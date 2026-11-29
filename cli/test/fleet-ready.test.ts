// A machine that has joined a fleet is ready to call and to serve: its agent runs as a login service, its space lets its own key call it, and the agent
// reads the roster again every ten minutes, with its own keys checked. Nothing here installs a service or starts an agent: every manager is a stand-in.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { readCallers, loadOrCreateCallerKey, keyIdOf } from "../src/caller-key.ts";
import { CliError } from "../src/errors.ts";
import { FleetCallersWriter, FLEET_ROSTER_RECHECK_MS, ownKeysOfFile, recheckRoster, refreshFleetCallers, startFleetCallers, type CallersLoop } from "../src/fleet-callers-agent.ts";
import { readFleetCallers } from "../src/fleet-callers.ts";
import { SettingsPendingError, applyRosterEvent, readyFleetAgent, serviceSkipReason, type ReadyAgentDeps } from "../src/fleet-daemon.ts";
import { agentMayEnrolHost, enrolHostCaller, memberIsPinned } from "../src/fleet-enrol.ts";
import { parseFleetEvent } from "../src/fleet-events.ts";
import { generateMemberKeyPair, keyFingerprintOf, type MemberKeyPair } from "../src/fleet-crypto.ts";
import { entryHash, generateOwnerKey, makeEntry, normalizeFingerprint, ownerFingerprint, signEntry, type SignedEntry } from "../src/fleet-roster.ts";
import { FleetTrust, HEAD_SEEN_WRITE_MS, forgetRosterAnswers } from "../src/fleet-trust.ts";
import { enrolFleetSpace, readyFleetMachine, useAgentReadiness } from "../src/spaces.ts";
import { readRosterRefusal, noteRosterRefusal } from "../src/fleet-refusal.ts";
import { rosterRefusals } from "../src/fleet-daemon.ts";
import { rosterMembers } from "../src/fleet-agent.ts";
import { saveConfig } from "../src/config.ts";
import { fleetKeyFile, fleetsAgent } from "../src/fleets.ts";
import type { Ctx } from "../src/context.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const MIN = 60_000;
const roots: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "prime-ready-"));
  roots.push(d);
  return d;
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const name of ["PRIME_CALLER_KEY", "PRIME_FLEET_ENROL_HOST", "PRIME_FLEET_AGENT_SERVICE"]) saved[name] = process.env[name];
  // The key of this machine's callers is a file of the test's own, never the real one.
  process.env.PRIME_CALLER_KEY = join(scratch(), "host-caller.pem");
  delete process.env.PRIME_FLEET_ENROL_HOST;
  delete process.env.PRIME_FLEET_AGENT_SERVICE;
  forgetRosterAnswers();
});
afterEach(() => {
  setSystemTime();
  useAgentReadiness();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

// ---- the login service -----------------------------------------------------------------------------------------------

/** A machine on which a service can be installed, and what it was asked to do. */
function machine(over: Partial<ReadyAgentDeps> = {}): { deps: ReadyAgentDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: ReadyAgentDeps = {
    env: {},
    platform: "linux",
    uid: () => 1000,
    userManager: () => true,
    boundTo: () => undefined,
    installed: () => false,
    install: async () => (calls.push("install"), "/home/u/.config/systemd/user/prime-fleet-agent.service"),
    running: async () => true,
    ensure: async () => void calls.push("ensure"),
    // never the real one
    cleanup: () => undefined,
    ...over,
  };
  return { deps, calls };
}

describe("the fleet agent as a login service, once a machine has a space in a fleet", () => {
  // resolved, as a configuration path is (a service definition's path is compared as the file system names it)
  const CONFIG = resolve("/home/u/.prime/config.yaml");

  test("★ none is installed: it is installed and started by the manager, and nothing else starts the agent", async () => {
    const m = machine();
    expect(await readyFleetAgent(CONFIG, m.deps)).toEqual({ service: "installed", where: expect.stringContaining("prime-fleet-agent.service") });
    expect(m.calls).toEqual(["install"]);
  });

  test("the manager's agent does not come up in time: the agent is started here", async () => {
    const m = machine({ running: async () => false });
    expect((await readyFleetAgent(CONFIG, m.deps)).service).toBe("installed");
    expect(m.calls).toEqual(["install", "ensure"]);
  });

  test("★ one that is installed for this configuration is left as it is (a second join does not install it again)", async () => {
    const m = machine({ installed: () => true, boundTo: () => CONFIG });
    expect(await readyFleetAgent(CONFIG, m.deps)).toEqual({ service: "present" });
    expect(m.calls).toEqual(["ensure"]);
  });

  test("★ every way of saying no leaves the service out and starts the agent as it always was", async () => {
    const no: Array<[string, Partial<ReadyAgentDeps>, string]> = [
      ["--no-service", { noService: true }, "--no-service"],
      ["the environment", { env: { PRIME_FLEET_AGENT_SERVICE: "0" } }, "PRIME_FLEET_AGENT_SERVICE=0"],
      ["the configuration", { configDefault: false }, "defaults.fleet_agent_service"],
      ["root", { uid: () => 0 }, "root"],
      ["no systemd user manager", { userManager: () => false }, "no systemd user manager"],
      ["a platform with no login service", { platform: "freebsd" }, "freebsd"],
    ];
    for (const [what, over, reason] of no) {
      const m = machine(over);
      const out = await readyFleetAgent(CONFIG, m.deps);
      expect(out, what).toMatchObject({ service: "skipped" });
      expect((out as { reason: string }).reason, what).toContain(reason);
      expect(m.calls, what).toEqual(["ensure"]);
    }
    // the same machine, with nothing said: it gets the service
    expect((await readyFleetAgent(CONFIG, machine().deps)).service).toBe("installed");
  });

  test("root is the only user that is refused by its id, and Windows has no user manager to ask", () => {
    expect(serviceSkipReason({ platform: "darwin", uid: () => 0 })).toMatchObject({ asked: false });
    expect(serviceSkipReason({ platform: "darwin", uid: () => 501, env: {} })).toBeUndefined();
    expect(serviceSkipReason({ platform: "win32", env: {} })).toBeUndefined();
    expect(serviceSkipReason({ platform: "linux", uid: () => 1000, userManager: () => true, env: { PRIME_FLEET_AGENT_SERVICE: "off" } })).toMatchObject({ asked: true });
  });

  test("a service that runs another configuration is not moved: a warning outcome, and the agent is started", async () => {
    const m = machine({ boundTo: () => "/srv/other/config.yaml" });
    const out = await readyFleetAgent(CONFIG, m.deps);
    expect(out).toMatchObject({ service: "failed" });
    expect((out as { reason: string }).reason).toContain("/srv/other/config.yaml");
    expect(m.calls).toEqual(["ensure"]);
  });

  test("an install that fails leaves the agent running by hand, says why, and takes away what it left (the next join tries again)", async () => {
    let cleaned = 0;
    const m = machine({
      cleanup: () => void cleaned++,
      install: async () => {
        throw new CliError("systemctl --user restart failed", "Is a systemd user session running?");
      },
    });
    const out = await readyFleetAgent(CONFIG, m.deps);
    expect(out).toEqual({ service: "failed", reason: "systemctl --user restart failed" });
    expect(m.calls).toEqual(["ensure"]);
    expect(cleaned).toBe(1);
  });

  test("an agent that does not start is the caller's to report", async () => {
    const m = machine({
      installed: () => true,
      boundTo: () => CONFIG,
      ensure: async () => {
        throw new CliError("the fleet agent did not start");
      },
    });
    await expect(readyFleetAgent(CONFIG, m.deps)).rejects.toThrow("the fleet agent did not start");
  });
});

describe("what a join says about the service and the agent", () => {
  const ctxOf = (defaults: Record<string, unknown> = {}): { ctx: Ctx; notes: string[] } => {
    const notes: string[] = [];
    // eslint-disable-next-line no-control-regex
    const plain = (t: string): string => t.replace(/\u001b\[[0-9;]*m/g, "");
    const ctx = { config: { defaults, devices: {}, spaces: {}, codeMcp: {} }, configPath: resolve("/home/u/.prime/config.yaml"), note: (t: string) => void notes.push(plain(t)), json: false, quiet: false } as unknown as Ctx;
    return { ctx, notes };
  };

  test("an install is one line that says how to take it away; a service that is there says nothing", async () => {
    const m = machine();
    const { ctx, notes } = ctxOf();
    useAgentReadiness(m.deps);
    await readyFleetMachine(ctx);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("installed the fleet agent as a login service");
    expect(notes[0]).toContain("prime fleets agent uninstall");
    const there = machine({ installed: () => true, boundTo: () => ctx.configPath });
    useAgentReadiness(there.deps);
    notes.length = 0;
    await readyFleetMachine(ctx);
    expect(notes).toEqual([]);
  });

  test("a machine that cannot have the service is told the one command that is left; a failed install too", async () => {
    const { ctx, notes } = ctxOf();
    useAgentReadiness(machine({ uid: () => 0 }).deps);
    await readyFleetMachine(ctx);
    expect(notes.join("\n")).toContain("not as a login service (this runs as root");
    expect(notes.join("\n")).toContain("prime fleets agent install");
    notes.length = 0;
    useAgentReadiness(machine({ boundTo: () => "/srv/other/config.yaml" }).deps);
    await readyFleetMachine(ctx);
    expect(notes.join("\n")).toContain("runs /srv/other/config.yaml");
    expect(notes.join("\n")).toContain("to make it one once that is put right: prime fleets agent install");
  });

  test("the saved default and the flag leave the service out", async () => {
    const m = machine();
    useAgentReadiness(m.deps);
    await readyFleetMachine(ctxOf({ fleet_agent_service: false }).ctx);
    await readyFleetMachine(ctxOf().ctx, { noService: true });
    expect(m.calls).toEqual(["ensure", "ensure"]);
  });

  test("an agent that does not start is a yellow line with the command that starts it, and not a failure of the join", async () => {
    const { ctx, notes } = ctxOf();
    useAgentReadiness(
      machine({
        installed: () => true,
        boundTo: () => ctx.configPath,
        ensure: async () => {
          throw new CliError("the fleet agent did not start");
        },
      }).deps,
    );
    await readyFleetMachine(ctx);
    expect(notes.join("\n")).toContain("the fleet agent did not start");
    expect(notes.join("\n")).toContain("prime fleets agent start");
    notes.length = 0;
    useAgentReadiness(
      machine({
        installed: () => true,
        boundTo: () => ctx.configPath,
        ensure: async () => {
          throw new SettingsPendingError("the manager cannot be reached");
        },
      }).deps,
    );
    await readyFleetMachine(ctx);
    expect(notes.join("\n")).toContain("settings pending");
    expect(notes.join("\n")).not.toContain("prime fleets agent start");
  });
});

// ---- the host's key in a space ---------------------------------------------------------------------------------------

const ownerFp = normalizeFingerprint(ownerFingerprint(generateOwnerKey().publicKey));

describe("this machine's own caller key in the space of a fleet it is a member of", () => {
  const space = (): { ctx: Ctx; notes: string[]; secretDir: string; keyFile: string } => {
    const root = scratch();
    const notes: string[] = [];
    // eslint-disable-next-line no-control-regex
    const ctx = { configPath: join(root, "config.yaml"), note: (t: string) => void notes.push(t.replace(/\u001b\[[0-9;]*m/g, "")) } as unknown as Ctx;
    const secretDir = join(root, "spaces", "s1");
    mkdirSync(secretDir, { recursive: true });
    return { ctx, notes, secretDir, keyFile: fleetKeyFile(ctx.configPath, "acme", "s1") };
  };
  const hostKeyId = (): string => loadOrCreateCallerKey().keyId;

  test("★ a member that is pinned to the fleet's owner gets the host key in its callers file, once", () => {
    const s = space();
    FleetTrust.pinOwner(s.keyFile, ownerFp);
    expect(enrolFleetSpace(s.ctx, { fleet: "acme", name: "s1", secretDir: s.secretDir })).toBe("enrolled");
    const entries = readCallers(join(s.secretDir, "callers.json"));
    expect(entries.map((e) => e.keyId)).toEqual([hostKeyId()]);
    expect(entries[0]!.label).toBe("host");
    expect(s.notes.join("\n")).toContain("this machine's caller key is allowed in the space");
    // a second join of the same space adds nothing and says nothing
    s.notes.length = 0;
    expect(enrolFleetSpace(s.ctx, { fleet: "acme", name: "s1", secretDir: s.secretDir })).toBe("left");
    expect(readCallers(join(s.secretDir, "callers.json"))).toHaveLength(1);
    expect(s.notes).toEqual([]);
  });

  test("a member that is not pinned yet is left to its agent, and --no-enrol leaves it to the operator", () => {
    const s = space();
    expect(enrolFleetSpace(s.ctx, { fleet: "acme", name: "s1", secretDir: s.secretDir })).toBe("skipped");
    expect(existsSync(join(s.secretDir, "callers.json"))).toBe(false);
    FleetTrust.pinOwner(s.keyFile, ownerFp);
    expect(enrolFleetSpace(s.ctx, { fleet: "acme", name: "s1", secretDir: s.secretDir, noEnrol: true })).toBe("skipped");
    expect(existsSync(join(s.secretDir, "callers.json"))).toBe(false);
    expect(memberIsPinned(s.keyFile)).toBe(true);
  });

  test("a callers file that is there is not touched (a key that was revoked stays revoked), and a file that cannot be written is said, with the command", () => {
    const s = space();
    FleetTrust.pinOwner(s.keyFile, ownerFp);
    writeFileSync(join(s.secretDir, "callers.json"), JSON.stringify({ version: 1, callers: [] }));
    expect(enrolFleetSpace(s.ctx, { fleet: "acme", name: "s1", secretDir: s.secretDir })).toBe("left");
    expect(readFileSync(join(s.secretDir, "callers.json"), "utf8")).toBe(JSON.stringify({ version: 1, callers: [] }));
    const blocked = space();
    FleetTrust.pinOwner(blocked.keyFile, ownerFp);
    writeFileSync(join(blocked.secretDir, "x"), "a file where a directory should be");
    expect(enrolFleetSpace(blocked.ctx, { fleet: "acme", name: "s1", secretDir: join(blocked.secretDir, "x") })).toBe("skipped");
    expect(blocked.notes.join("\n")).toContain("was not allowed in the space");
    expect(blocked.notes.join("\n")).toContain("prime devices allow-caller --space s1 --self");
  });

  test("the env that stops the agent, and the file helper, read as they say", () => {
    expect(agentMayEnrolHost({})).toBe(true);
    for (const off of ["0", "false", "off", "no", " 0 "]) expect(agentMayEnrolHost({ PRIME_FLEET_ENROL_HOST: off })).toBe(false);
    const file = join(scratch(), "callers.json");
    expect(enrolHostCaller(file)).toBe(true);
    expect(enrolHostCaller(file)).toBe(false);
    expect(keyIdOf(loadOrCreateCallerKey().publicKey)).toBe(hostKeyId());
  });
});

// ---- the agent ------------------------------------------------------------------------------------------------------

/** A member's key pair with the signing key it makes with it, written as the agent keeps it. */
function memberKeys(keyFile: string): MemberKeyPair {
  const pair = generateMemberKeyPair();
  const sign = generateOwnerKey();
  const full = { ...pair, sign: { publicKey: sign.publicKey, privateKey: sign.privateKeyPem } };
  mkdirSync(join(keyFile, ".."), { recursive: true });
  writeFileSync(keyFile, JSON.stringify(full), { mode: 0o600 });
  return full;
}

const memberKeysOf = (keyFile: string): MemberKeyPair => JSON.parse(readFileSync(keyFile, "utf8")) as MemberKeyPair;

class Chain {
  entries: SignedEntry[] = [];
  readonly owner = generateOwnerKey();
  constructor(readonly fleet = "acme") {
    this.push({ op: "genesis", seqAt: 0, extra: this.owner.publicKey });
  }
  push(f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at">): this {
    const last = this.entries[this.entries.length - 1];
    const entry = makeEntry({ ...f, fleet: this.fleet, incarnation: "inc-1", n: this.entries.length, prevHash: last ? entryHash(last) : null, at: 1_700_000_000_000 + this.entries.length });
    this.entries.push({ entry, sig: signEntry(entry, this.owner.privateKeyPem) });
    return this;
  }
  member(device: string, pair: { publicKey: string; sign?: { publicKey: string } }): this {
    return this.push({ op: "add", device, xpub: pair.publicKey, spub: pair.sign!.publicKey, role: "member", seqAt: 0 });
  }
  get fp(): string {
    return normalizeFingerprint(ownerFingerprint(this.owner.publicKey));
  }
}

/** A gateway that serves a roster, and says what it was asked. */
function gatewayOf(get: () => SignedEntry[]): { url: string; asked: string[]; stop: () => void } {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const u = new URL(req.url);
      asked.push(u.pathname + u.search);
      if (u.pathname !== "/fleets/acme/roster") return Response.json({ error: "no" }, { status: 404 });
      const after = u.searchParams.has("after") ? Number(u.searchParams.get("after")) : -1;
      return Response.json({ ok: true, mode: "signed", entries: get().filter((e) => (e.entry[3] as number) > after) });
    },
  });
  return { url: "http://127.0.0.1:" + server.port, asked, stop: () => server.stop(true) };
}

function loopOf(url: string, over: { primary?: boolean; deviceId?: string } = {}): { loop: CallersLoop; secret: string; keyFile: string; file: string } {
  const secret = scratch();
  const keyFile = join(scratch(), "member.key");
  const loop = { fleet: "acme", creds: { gateway: url, deviceId: over.deviceId ?? "dev-a", deviceToken: "t", timeoutMs: 2000 }, primary: over.primary ?? false, paths: { keyFile }, space: { secret_dir: secret } } as unknown as CallersLoop;
  return { loop, secret, keyFile, file: join(secret, "fleet-callers.json") };
}

describe("the agent lets this machine's key into the space of a member that enforces, and only its own", () => {
  test("★ when the member has an owner pinned and there is no callers file, the host key is added, once per agent; a file that is there is not touched", async () => {
    const l = loopOf("http://127.0.0.1:1");
    FleetTrust.pinOwner(l.keyFile, ownerFp);
    const said: string[] = [];
    await refreshFleetCallers(l.loop, (t) => said.push(t));
    const callers = join(l.secret, "callers.json");
    expect(readCallers(callers).map((e) => e.keyId)).toEqual([loadOrCreateCallerKey().keyId]);
    expect(said.join("\n")).toContain("caller key is allowed in the space");
    // somebody removes the file: this agent does not make it again (it looked once)
    rmSync(callers);
    await refreshFleetCallers(l.loop);
    expect(existsSync(callers)).toBe(false);
    // another agent run (a new writer) finds a file that is there, and leaves it alone
    writeFileSync(callers, JSON.stringify({ version: 1, callers: [] }));
    const again = loopOf("http://127.0.0.1:1");
    FleetTrust.pinOwner(again.keyFile, ownerFp);
    writeFileSync(join(again.secret, "callers.json"), JSON.stringify({ version: 1, callers: [] }));
    await refreshFleetCallers(again.loop);
    expect(readFileSync(join(again.secret, "callers.json"), "utf8")).toBe(JSON.stringify({ version: 1, callers: [] }));
  });

  test("a member that has pinned nothing, and PRIME_FLEET_ENROL_HOST=0, add no key", async () => {
    const none = loopOf("http://127.0.0.1:1");
    await refreshFleetCallers(none.loop);
    expect(existsSync(join(none.secret, "callers.json"))).toBe(false);
    process.env.PRIME_FLEET_ENROL_HOST = "0";
    const off = loopOf("http://127.0.0.1:1");
    FleetTrust.pinOwner(off.keyFile, ownerFp);
    await refreshFleetCallers(off.loop);
    expect(existsSync(join(off.secret, "callers.json"))).toBe(false);
  });
});

describe("M3 in the agent: the roster must name this member's own keys for its device", () => {
  test("★ a roster that gives the device's place to other keys lists nobody; the member's own keys are let through", async () => {
    const chain = new Chain();
    const other = generateMemberKeyPair();
    chain.member("dev-a", { publicKey: other.publicKey, sign: { publicKey: generateOwnerKey().publicKey } });
    const g = gatewayOf(() => chain.entries);
    try {
      const l = loopOf(g.url, { primary: true });
      memberKeys(l.keyFile);
      FleetTrust.pinOwner(l.keyFile, chain.fp);
      await refreshFleetCallers(l.loop);
      expect(readFleetCallers(l.file).file).toMatchObject({ roster: "refused", callers: [] });
      expect(readFleetCallers(l.file).file!.note).toContain("names another key (xpub) than this member's for its device dev-a");
      // kept for `prime fleets status`: the words name the key the roster has and the one this member holds
      const kept = readRosterRefusal(l.keyFile)!;
      expect(kept).toMatchObject({ fleet: "acme", device: "dev-a", code: "m3-other-xpub" });
      expect(kept.message).toContain("the roster has key " + keyFingerprintOf(other.publicKey));
      expect(kept.message).toContain("this member holds " + keyFingerprintOf(memberKeysOf(l.keyFile).publicKey));

      // the same machine, whose own keys are the ones the roster names
      const good = new Chain();
      const l2 = loopOf(g.url, { primary: true });
      const mine = memberKeys(l2.keyFile);
      good.member("dev-a", mine);
      chain.entries = good.entries;
      FleetTrust.pinOwner(l2.keyFile, good.fp);
      forgetRosterAnswers();
      await refreshFleetCallers(l2.loop);
      expect(readFleetCallers(l2.file).file).toMatchObject({ roster: "signed" });
      expect(readRosterRefusal(l2.keyFile)).toBeUndefined();
      // a roster that is accepted again takes the kept refusal away
      noteRosterRefusal(l2.keyFile, { fleet: "acme", device: "dev-a", message: "old" });
      forgetRosterAnswers();
      l2.loop.callersWriter!.markStale();
      await refreshFleetCallers(l2.loop);
      expect(readRosterRefusal(l2.keyFile)).toBeUndefined();
    } finally {
      g.stop();
    }
  });

  test("a key file that is not there says nothing about the member's keys", () => {
    expect(ownKeysOfFile(join(scratch(), "none.key"))).toBeUndefined();
    const keyFile = join(scratch(), "k");
    const pair = memberKeys(keyFile);
    expect(ownKeysOfFile(keyFile)).toEqual({ xpubs: [pair.publicKey], spubs: [pair.sign!.publicKey] });
  });
});

describe("the roster is read again every ten minutes, whatever the space is doing", () => {
  test("★ an idle replica looks: `?after` the chain it kept, and the time it last saw the head moves on", async () => {
    const chain = new Chain();
    const keys = { publicKey: "", sign: { publicKey: "" } };
    const l = loopOf("http://127.0.0.1:1", { primary: false });
    const mine = memberKeys(l.keyFile);
    Object.assign(keys, mine);
    chain.member("dev-a", mine);
    const g = gatewayOf(() => chain.entries);
    try {
      l.loop.creds.gateway = g.url;
      FleetTrust.pinOwner(l.keyFile, chain.fp);
      const T0 = 1_800_000_000_000;
      setSystemTime(T0);
      await recheckRoster(l.loop);
      const seen = (): number => JSON.parse(readFileSync(l.keyFile + ".trust.json", "utf8")).rosterHeadSeenAt;
      expect(seen()).toBe(T0);
      expect(g.asked.at(-1)).toBe("/fleets/acme/roster");
      setSystemTime(T0 + HEAD_SEEN_WRITE_MS);
      await recheckRoster(l.loop);
      expect(g.asked.at(-1)).toBe("/fleets/acme/roster?after=1");
      expect(seen()).toBe(T0 + HEAD_SEEN_WRITE_MS);
      // what it learnt is what the space is told (a replica is not the primary, so it lists callers but is not believed)
      l.loop.callersWriter!.update(false);
      expect(readFleetCallers(l.file).file).toMatchObject({ roster: "signed", primary: false });
    } finally {
      g.stop();
    }
  });

  test("a roster that is refused on a look lists nobody and is said; a gateway that cannot be reached leaves what was verified", async () => {
    const chain = new Chain();
    const l = loopOf("http://127.0.0.1:1");
    chain.member("dev-a", memberKeys(l.keyFile));
    let served = chain.entries;
    const g = gatewayOf(() => served);
    try {
      l.loop.creds.gateway = g.url;
      FleetTrust.pinOwner(l.keyFile, chain.fp);
      const said: string[] = [];
      await recheckRoster(l.loop, (t) => said.push(t));
      l.loop.callersWriter!.update(false);
      expect(readFleetCallers(l.file).file).toMatchObject({ roster: "signed" });
      // another owner's chain from now on
      served = new Chain().member("dev-a", memberKeys(join(scratch(), "x"))).member("dev-b", memberKeys(join(scratch(), "y"))).entries;
      await recheckRoster(l.loop, (t) => said.push(t));
      l.loop.callersWriter!.update(false);
      expect(readFleetCallers(l.file).file).toMatchObject({ roster: "refused", callers: [] });
      expect(said.join("\n")).toContain("the fleet's roster was refused");
    } finally {
      g.stop();
    }
    // the gateway is gone: the network is not a refusal
    const keep = loopOf("http://127.0.0.1:1");
    const c2 = new Chain().member("dev-a", memberKeys(keep.keyFile));
    const g2 = gatewayOf(() => c2.entries);
    keep.loop.creds.gateway = g2.url;
    FleetTrust.pinOwner(keep.keyFile, c2.fp);
    await recheckRoster(keep.loop);
    g2.stop();
    await recheckRoster(keep.loop);
    keep.loop.callersWriter!.update(false);
    expect(readFleetCallers(keep.file).file).toMatchObject({ roster: "signed" });
  });

  test("★ the agent's own timer does it: with the interval it is given, a space that is not the primary and has nothing to pull still looks", async () => {
    const chain = new Chain();
    const l = loopOf("http://127.0.0.1:1");
    chain.member("dev-a", memberKeys(l.keyFile));
    const g = gatewayOf(() => chain.entries);
    l.loop.creds.gateway = g.url;
    FleetTrust.pinOwner(l.keyFile, chain.fp);
    // no tick of its own during the test: only the recheck can ask the gateway
    const stop = startFleetCallers(l.loop, () => undefined, 60_000, 25);
    try {
      for (let i = 0; i < 100 && g.asked.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      expect(g.asked.filter((a) => a.startsWith("/fleets/acme/roster")).length).toBeGreaterThanOrEqual(2);
      expect(g.asked.some((a) => a.includes("after="))).toBe(true);
    } finally {
      stop();
      g.stop();
    }
    expect(FLEET_ROSTER_RECHECK_MS).toBe(10 * MIN);
  });
});

describe("M3 on the pull and publish paths, and where a refusal is shown", () => {
  test("★ a member's trust judges the roster against its own keys, as the agent's pull and publish do; a trust that only looks does not", async () => {
    const chain = new Chain();
    chain.member("dev-a", { publicKey: generateMemberKeyPair().publicKey, sign: { publicKey: generateOwnerKey().publicKey } });
    const g = gatewayOf(() => chain.entries);
    try {
      const creds = { gateway: g.url, deviceId: "dev-a", deviceToken: "t", timeoutMs: 2000 };
      const keyFile = join(scratch(), "member.key");
      memberKeys(keyFile);
      FleetTrust.pinOwner(keyFile, chain.fp);
      await expect(FleetTrust.forMember(keyFile).verifiedRoster(creds, "acme")).rejects.toThrow("names another key (xpub) than this member's for its device dev-a");
      forgetRosterAnswers();
      await expect(FleetTrust.forMember(keyFile).refreshRoster(creds, "acme")).rejects.toThrow("names another key (xpub)");
      // a command that only looks (a listing, the operator's) has no keys to hold it to
      forgetRosterAnswers();
      expect((await FleetTrust.beside(keyFile).verifiedRoster(creds, "acme"))!.head.n).toBe(1);
      // a member whose key file is not there has nothing to be held to
      forgetRosterAnswers();
      expect((await FleetTrust.forMember(join(scratch(), "none.key")).verifiedRoster(creds, "acme", undefined))).not.toBeUndefined();
    } finally {
      g.stop();
    }
  });

  test("★ the primary's publish refuses to seal for a roster that names other keys for it", async () => {
    const chain = new Chain();
    const other = generateMemberKeyPair();
    chain.member("dev-a", { publicKey: other.publicKey, sign: { publicKey: generateOwnerKey().publicKey } });
    const g = gatewayOf(() => chain.entries);
    try {
      const creds = { gateway: g.url, deviceId: "dev-a", deviceToken: "t", timeoutMs: 2000 };
      const keyFile = join(scratch(), "member.key");
      const mine = memberKeys(keyFile);
      FleetTrust.pinOwner(keyFile, chain.fp);
      await expect(rosterMembers(creds, "acme", keyFile, mine.publicKey, 1, [{ deviceId: "dev-a", pubkey: other.publicKey }])).rejects.toThrow("names another key (xpub) than this member's");
    } finally {
      g.stop();
    }
  });

  test("★ `prime fleets agent` says the roster of a space that was refused, with the words and the command; one that is fine says nothing", async () => {
    const root = scratch();
    const configPath = join(root, "config.yaml");
    const config = { defaults: {}, devices: {}, spaces: { s1: { id: "space-1", fleet: "acme", gateway: "http://x", gateway_device: "dev-a" }, s2: { id: "space-2", fleet: "acme" } }, codeMcp: {} } as never;
    saveConfig(configPath, config);
    const keyFile = fleetKeyFile(configPath, "acme", "s1");
    memberKeys(keyFile);
    expect(rosterRefusals(configPath)).toEqual([]);
    noteRosterRefusal(keyFile, { fleet: "acme", device: "dev-a", code: "m3-other-spub", message: "the fleet's roster was refused: the roster names another signing key (spub) than this member's for its device dev-a" });
    expect(rosterRefusals(configPath).map((r) => r.space)).toEqual(["s1"]);
    const lines: string[] = [];
    // eslint-disable-next-line no-control-regex
    const ctx = { config, configPath, json: false, quiet: false, out: (t: string) => void lines.push(t.replace(/\u001b\[[0-9;]*m/g, "")), note: () => undefined, parsed: { positionals: ["fleets", "agent", "status"], flags: new Map(), help: false } } as unknown as Ctx;
    await fleetsAgent(ctx);
    const said = lines.join("\n");
    expect(said).toContain("ROSTER REFUSED");
    expect(said).toContain("another signing key (spub)");
    expect(said).toContain("prime fleets approve acme --member dev-a --key ");
    const printed: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((t: string) => void printed.push(String(t))) as never;
    try {
      (ctx as { json: boolean }).json = true;
      await fleetsAgent(ctx);
    } finally {
      process.stdout.write = write;
    }
    expect(JSON.parse(printed.join("")).roster_refused).toMatchObject([{ space: "s1", fleet: "acme", code: "m3-other-spub" }]);
  });
});

describe("a roster event", () => {
  test("is a known event; the number is a hint that is read only when it is a plain count", () => {
    expect(parseFleetEvent(JSON.stringify({ type: "roster", n: 7 }))).toEqual({ type: "roster", n: 7 });
    expect(parseFleetEvent(JSON.stringify({ type: "roster" }))).toEqual({ type: "roster" });
    expect(parseFleetEvent(JSON.stringify({ type: "roster", n: -1 }))).toEqual({ type: "roster" });
    expect(parseFleetEvent(JSON.stringify({ type: "roster", n: "7" }))).toEqual({ type: "roster" });
    expect(parseFleetEvent(JSON.stringify({ type: "something-else" }))).toBeUndefined();
  });

  test("★ drops what was read of the roster, so a fleet that had none (kept for minutes) is asked again at once", async () => {
    const chain = new Chain();
    let signed = false;
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        asked.push(new URL(req.url).pathname);
        return Response.json(signed ? { ok: true, mode: "signed", entries: chain.entries } : { ok: true, mode: "open", entries: [] });
      },
    });
    try {
      const creds = { gateway: "http://127.0.0.1:" + server.port, deviceId: "dev-a", deviceToken: "t", timeoutMs: 2000 };
      const keyFile = join(scratch(), "k");
      expect(await FleetTrust.beside(keyFile).verifiedRoster(creds, "acme")).toBeNull();
      signed = true;
      // the open answer is believed for minutes
      expect(await FleetTrust.beside(keyFile).verifiedRoster(creds, "acme")).toBeNull();
      expect(asked).toHaveLength(1);
      const loop = { callersWriter: new FleetCallersWriter(join(scratch(), "fleet-callers.json"), "acme") };
      loop.callersWriter.setRoster({ open: true });
      applyRosterEvent(loop);
      expect((await FleetTrust.beside(keyFile).verifiedRoster(creds, "acme"))!.head.n).toBe(0);
      expect(asked).toHaveLength(2);
      expect(loop.callersWriter.wantsRoster(true)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("makes the space read its roster at its next look, not when the time is up", () => {
    let now = 1_000_000;
    const w = new FleetCallersWriter(join(scratch(), "fleet-callers.json"), "acme", () => undefined, () => now);
    w.setRoster({ open: true });
    w.update(true);
    expect(w.wantsRoster(true)).toBe(false);
    w.markStale();
    expect(w.wantsRoster(true)).toBe(true);
    now += 1;
  });
});
