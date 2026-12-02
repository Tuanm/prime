// What `prime fleets join --code -` leaves behind on a machine, against the gateway's own fleet object (see helpers/in-process-gateway.ts): the member's space
// lets this machine's key call it, the agent is a login service, a second run changes nothing, and what fails says the command that is left.
// The service manager and the agent are stand-ins (`useAgentReadiness`): nothing is installed or started.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OPERATOR_TOKEN, inProcessGateway, type InProcessGateway } from "./helpers/in-process-gateway";
import { claimWait, fleetsCreate, fleetsInvite, fleetsJoin, fleetKeyFile, fleetsStatus } from "../src/fleets";
import { readCallers, loadOrCreateCallerKey } from "../src/caller-key";
import { CliError } from "../src/errors";
import { FleetTrust, forgetRosterAnswers } from "../src/fleet-trust";
import { generateOwnerKey, normalizeFingerprint, ownerFingerprint, verifyChain } from "../src/fleet-roster";
import { noteRosterRefusal } from "../src/fleet-refusal";
import { clearPublishFailure, recordHeadroom, recordKept, recordPublishFailure } from "../src/fleet-publish-notes";
import { writePushBlock } from "../src/fleet-push-block";
import { useAgentReadiness } from "../src/spaces";
import { fleetAgentDir, writeAgentState, type ReadyAgentDeps } from "../src/fleet-daemon";
import { usePrompts } from "../src/prompt";
import type { Ctx } from "../src/context";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let gw: InProcessGateway;
let dir: string;
const saved: Record<string, string | undefined> = {};
const out: string[] = [];
const notes: string[] = [];
// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");
const said = (): string => plain(out.join("\n"));
const noted = (): string => plain(notes.join("\n"));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ready-join-"));
  for (const name of ["HOME", "PRIME_CALLER_KEY", "PRIME_FLEET_OWNERS", "PRIME_FLEET_OPERATOR_TOKEN", "PRIME_FLEET_WITNESS", "PRIME_WITNESS_ADMIN_TOKEN"]) saved[name] = process.env[name];
  process.env.HOME = join(dir, "home");
  process.env.PRIME_FLEET_OWNERS = join(dir, "fleet-owners.json");
  delete process.env.PRIME_FLEET_OPERATOR_TOKEN;
  delete process.env.PRIME_FLEET_WITNESS;
  delete process.env.PRIME_WITNESS_ADMIN_TOKEN;
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  gw = inProcessGateway();
  gw.install();
  forgetRosterAnswers();
  out.length = 0;
  notes.length = 0;
  claimWait.pollMs = 5;
  // The operator's machine has its caller key; every other machine of a test has its own (set where it acts).
  process.env.PRIME_CALLER_KEY = join(dir, "operator-caller.pem");
});
afterEach(() => {
  gw.uninstall();
  useAgentReadiness();
  usePrompts({ interactive: () => false });
});

interface Machine {
  config: Ctx["config"];
  configPath: string;
  ownerKey: (fleet: string) => string;
  callerKey: string;
}
let machines = 0;
function machine(devices: Array<{ deviceId: string; token: string }> = [], spaces: Record<string, unknown> = {}): Machine {
  const name = "m" + ++machines;
  const root = join(dir, name);
  const config = { defaults: { gateway: gw.url, fleet_operator_token: OPERATOR_TOKEN }, devices: Object.fromEntries(devices.map((d) => [d.deviceId, { token: d.token }])), spaces, codeMcp: {} } as unknown as Ctx["config"];
  return { config, configPath: join(root, "config.yaml"), ownerKey: (fleet) => join(root, "owner-" + fleet + ".pem"), callerKey: join(root, "caller.pem") };
}
function ctxOf(m: Machine, sub: string, positionals: string[], flags: Record<string, string | boolean | string[]> = {}): Ctx {
  return {
    config: m.config,
    configPath: m.configPath,
    json: false,
    quiet: false,
    verbose: false,
    color: false,
    out: (l: string) => void out.push(l),
    note: (l: string) => void notes.push(l),
    parsed: { positionals: ["fleets", sub, ...positionals], flags: new Map(Object.entries({ "owner-key": m.ownerKey(positionals[0] ?? "acme"), ...flags })), help: false },
  } as unknown as Ctx;
}
const codeOf = (): string => [...said().matchAll(/(pf1\.\S+)/g)].pop()![1]!;
const opsOf = (fleet: string): string[] => ((gw.world(fleet).data.get("roster") ?? []) as Array<{ entry: any[] }>).map((e) => e.entry[6] as string);

/** A fleet made by the operator, and an invite for `role`. */
async function fleetWithInvite(flags: Record<string, string | boolean> = {}): Promise<{ fleet: string; code: string }> {
  const dev = gw.device();
  const op = machine([dev]);
  await fleetsCreate(ctxOf(op, "create", ["acme"]));
  gw.setHead("acme", 3);
  out.length = 0;
  await fleetsInvite(ctxOf(op, "invite", ["acme"], flags));
  return { fleet: "acme", code: codeOf() };
}

/** What a machine with a space in the fleet has before it joins: the space (its device on the gateway, a secret directory), as `spaces create` made it. */
function memberMachine(fleet: string): { m: Machine; secretDir: string; keyFile: string } {
  const dev = gw.device();
  const secretDir = join(dir, "secret-" + ++machines);
  mkdirSync(secretDir, { recursive: true });
  const m = machine([dev], { s1: { id: "space-1", fleet, gateway: gw.url, gateway_device: dev.deviceId, remote_token: dev.token, secret_dir: secretDir } });
  m.callerKey = join(dir, "caller-" + machines + ".pem");
  // a member's machine is not the operator's: it speaks as its space's device
  delete (m.config.defaults as { fleet_operator_token?: string }).fleet_operator_token;
  return { m, secretDir, keyFile: fleetKeyFile(m.configPath, fleet, "s1") };
}

/** A service manager that remembers: the first install makes it installed. */
function manager(over: Partial<ReadyAgentDeps> = {}): { deps: ReadyAgentDeps; calls: string[] } {
  const calls: string[] = [];
  let installed = false;
  const deps: ReadyAgentDeps = {
    env: {},
    platform: "linux",
    uid: () => 1000,
    userManager: () => true,
    boundTo: () => undefined,
    installed: () => installed,
    install: async () => {
      calls.push("install");
      installed = true;
      return "/home/u/.config/systemd/user/prime-fleet-agent.service";
    },
    running: async () => true,
    ensure: async () => void calls.push("ensure"),
    // never the real one
    cleanup: () => void calls.push("cleanup"),
    ...over,
  };
  return { deps, calls };
}

const join_ = async (m: Machine, code: string, flags: Record<string, string | boolean> = {}): Promise<void> => {
  usePrompts({ interactive: () => false, secret: async () => code });
  process.env.PRIME_CALLER_KEY = m.callerKey;
  await fleetsJoin(ctxOf(m, "join", [], { code: "-", space: "s1", ...flags }));
};

describe("a member that joins with a code is ready to call and to serve", () => {
  test("★ the space lets this machine's key call it, the agent is installed as a login service, and the member is in the roster once", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, secretDir, keyFile } = memberMachine(fleet);
    const svc = manager();
    useAgentReadiness(svc.deps);
    await join_(m, code);
    expect(opsOf(fleet)).toEqual(["genesis", "caller", "invite", "claim"]);
    // pinned to the owner from the code, and so let in
    expect(FleetTrust.ownerPinned(keyFile)).toBeDefined();
    expect(readCallers(join(secretDir, "callers.json")).map((c) => c.keyId)).toEqual([loadOrCreateCallerKey().keyId]);
    expect(svc.calls).toEqual(["install"]);
    expect(noted()).toContain("installed the fleet agent as a login service");
    expect(noted()).toContain("this machine's caller key is allowed in the space");
    expect(said()).toContain("joined fleet");
  });

  test("★ run again with the same code: the claim is its own and nothing is signed again, the key is there once, and the service is not installed twice", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, secretDir } = memberMachine(fleet);
    const svc = manager();
    useAgentReadiness(svc.deps);
    await join_(m, code);
    out.length = 0;
    notes.length = 0;
    await join_(m, code);
    expect(opsOf(fleet)).toEqual(["genesis", "caller", "invite", "claim"]);
    expect(readCallers(join(secretDir, "callers.json"))).toHaveLength(1);
    expect(svc.calls).toEqual(["install", "ensure"]);
    expect(noted()).not.toContain("installed the fleet agent");
    expect(said()).toContain("joined fleet");
  });

  test("a code that another machine used is still refused, whatever this machine did before", async () => {
    const { fleet, code } = await fleetWithInvite();
    useAgentReadiness(manager().deps);
    const first = memberMachine(fleet);
    await join_(first.m, code);
    const second = memberMachine(fleet);
    await expect(join_(second.m, code)).rejects.toThrow("this code was used by device");
    expect(existsSync(join(second.secretDir, "callers.json"))).toBe(false);
    // and it leaves nothing of the member's behind: no key file was made to find out
    expect(existsSync(second.keyFile)).toBe(false);
  });

  test("--no-enrol and --no-service leave the callers file and the service out; the join itself is whole", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, secretDir } = memberMachine(fleet);
    const svc = manager();
    useAgentReadiness(svc.deps);
    await join_(m, code, { "no-enrol": true, "no-service": true });
    expect(opsOf(fleet)).toEqual(["genesis", "caller", "invite", "claim"]);
    expect(existsSync(join(secretDir, "callers.json"))).toBe(false);
    expect(svc.calls).toEqual(["ensure"]);
    expect(noted()).toContain("not as a login service (--no-service was given)");
  });

  test("a service that cannot be installed does not undo the join: the line says what is left to run, and the agent is started by hand", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, secretDir } = memberMachine(fleet);
    const svc = manager({
      install: async () => {
        throw new CliError("systemctl --user enable failed");
      },
    });
    useAgentReadiness(svc.deps);
    await join_(m, code);
    expect(opsOf(fleet)).toContain("claim");
    expect(noted()).toContain("the fleet agent runs, but not as a login service: systemctl --user enable failed");
    expect(noted()).toContain("prime fleets agent install");
    expect(svc.calls).toEqual(["cleanup", "ensure"]);
    expect(existsSync(join(secretDir, "callers.json"))).toBe(true);
  });

  test("an agent that does not start is said with its command, and the command still ends well: running it again starts it", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m } = memberMachine(fleet);
    let up = false;
    const svc = manager({
      running: async () => up,
      ensure: async () => {
        if (!up) throw new CliError("the fleet agent did not start");
      },
    });
    useAgentReadiness(svc.deps);
    await join_(m, code);
    expect(said()).toContain("joined fleet");
    expect(noted()).toContain("the fleet agent did not start");
    expect(noted()).toContain("prime fleets agent start");
    up = true;
    notes.length = 0;
    await join_(m, code);
    expect(noted()).not.toContain("did not start");
    expect(opsOf("acme").filter((o) => o === "claim")).toHaveLength(1);
  });

  test("a space of another fleet is not made ready by this join", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, secretDir } = memberMachine("elsewhere");
    const svc = manager();
    useAgentReadiness(svc.deps);
    await join_(m, code);
    expect(opsOf(fleet)).toContain("claim");
    expect(existsSync(join(secretDir, "callers.json"))).toBe(false);
    expect(svc.calls).toEqual([]);
  });
});

describe("the same join run again finds what an earlier run or an earlier fleet left", () => {
  const trustOf = (keyFile: string): Record<string, unknown> => JSON.parse(readFileSync(keyFile + ".trust.json", "utf8"));
  const editTrust = (keyFile: string, change: (t: Record<string, unknown>) => void): void => {
    const t = trustOf(keyFile);
    change(t);
    writeFileSync(keyFile + ".trust.json", JSON.stringify(t) + "\n");
  };

  test("what this fleet's membership knows stays (the owner pinned, what was taken in); the owner key of the code is the one pinned", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    editTrust(keyFile, (t) => void (t.sealedFrom = 3));
    await join_(m, code);
    expect(trustOf(keyFile).sealedFrom).toBe(3);
    expect(noted()).not.toContain("earlier fleet");
  });

  test("★ the owner key pinned is another than the code's: nothing is changed, and the command that replaces the pin is the one printed", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    const other = normalizeFingerprint(ownerFingerprint(generateOwnerKey().publicKey));
    editTrust(keyFile, (t) => {
      t.ownerFp = other;
      delete t.rosterHead;
      delete t.rosterHeadSeenAt;
    });
    const err = await join_(m, code).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(err?.message).toContain("this machine pinned the owner key " + other + " for the fleet acme");
    expect(err?.message).toContain("nothing was changed");
    expect(err?.hint).toContain("prime fleets trust pin acme --space s1 --owner ");
    expect(trustOf(keyFile).ownerFp).toBe(other);
  });

  test("★ the same owner key and another fleet of the name: what that fleet left is dropped, with a line, and this fleet's incarnation is learnt", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    const incarnation = verifyChain((gw.world(fleet).data.get("roster") ?? []) as never[], { fleet }).incarnation;
    expect(trustOf(keyFile).incarnation).toBe(incarnation);
    editTrust(keyFile, (t) => {
      t.incarnation = "an-older-fleet";
      t.sealedFrom = 9;
    });
    notes.length = 0;
    await join_(m, code);
    expect(noted()).toContain("an earlier fleet named acme");
    const after = trustOf(keyFile);
    expect(after.incarnation).toBe(incarnation);
    expect(after.sealedFrom).toBeUndefined();
    expect(after.ownerFp).toBeDefined();
  });
});

describe("a roster the agent did not accept is said by `prime fleets status`", () => {
  test("★ the words, the keys this machine holds, and the command that asks the operator to sign them", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    const device = (m.config.spaces as Record<string, { gateway_device: string }>).s1!.gateway_device;
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("ROSTER REFUSED");
    noteRosterRefusal(keyFile, { fleet, device, code: "m3-other-xpub", message: "the fleet's roster was refused: the roster names another key (xpub) than this member's for its device " + device });
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).toContain("ROSTER REFUSED");
    expect(said()).toContain("the roster names another key (xpub) than this member's for its device " + device);
    expect(said()).toContain("prime fleets approve " + fleet + " --member " + device + " --key ");
    expect(said()).toContain("--signing-key ");
    expect(said()).toContain("--rotate");
    // as data
    out.length = 0;
    const ctx = ctxOf(m, "status", [fleet], { space: "s1" });
    (ctx as { json: boolean }).json = true;
    const printed: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((t: string) => void printed.push(String(t))) as never;
    try {
      await fleetsStatus(ctx);
    } finally {
      process.stdout.write = write;
    }
    expect(JSON.parse(printed.join("\n")).rosterRefused).toMatchObject({ fleet, device, space: "s1", code: "m3-other-xpub" });
  });
});

describe("a space whose link is down is said by `prime fleets status`", () => {
  test("the words, with the DNS told apart, and as data; nothing when the agent saw no problem or is not there", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    const agent = (links?: Array<{ space: string; since: string; dns?: boolean }>): void => {
      mkdirSync(fleetAgentDir(m.configPath), { recursive: true });
      writeAgentState(m.configPath, { pid: process.pid, started_at: new Date().toISOString(), config_path: m.configPath, updated_at: new Date().toISOString(), ...(links ? { links } : {}) });
    };
    const status = async (json = false): Promise<string> => {
      out.length = 0;
      const ctx = ctxOf(m, "status", [fleet], { space: "s1" });
      if (!json) {
        await fleetsStatus(ctx);
        return said();
      }
      (ctx as { json: boolean }).json = true;
      const printed: string[] = [];
      const write = process.stdout.write;
      process.stdout.write = ((t: string) => void printed.push(String(t))) as never;
      try {
        await fleetsStatus(ctx);
      } finally {
        process.stdout.write = write;
      }
      return printed.join("\n");
    };
    expect(await status()).not.toContain("link down");
    agent([]);
    expect(await status()).not.toContain("link down");
    agent([{ space: "s1", since: "2026-01-01T00:00:00.000Z", dns: true }]);
    const text = await status();
    expect(text).toContain("link down (dns)");
    expect(text).toContain("s1 runs but has had no link to the gateway since 2026-01-01T00:00:00.000Z");
    expect(JSON.parse(await status(true)).linkDown).toEqual({ space: "s1", since: "2026-01-01T00:00:00.000Z", dns: true });
    agent([{ space: "s1", since: "2026-01-01T00:00:00.000Z" }]);
    expect(await status()).toMatch(/link down\s/);
    expect(await status()).not.toContain("(dns)");
    agent([{ space: "other", since: "2026-01-01T00:00:00.000Z", dns: true }]);
    expect(await status()).not.toContain("link down");
  });
});

describe("a publish that is blocked is said by `prime fleets status`", () => {
  test("★ the block, since when, the sizes, the biggest directories, the unpublished changes and the way out; as data too; a publish that went through ends it", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("PUBLISH BLOCKED");
    const MB = 1024 * 1024;
    const top = [{ path: "tools/app-a/target", bytes: 604 * MB }, { path: "app-b/target", bytes: 591 * MB }];
    recordPublishFailure(keyFile, { reason: "too-big", message: "this snapshot is 1241 MB, and the gateway takes at most 512 MB for one", bytes: 1241 * MB, cap: 512 * MB, whole: true, top }, Date.now() - 2 * 3600_000);
    recordHeadroom(keyFile, { bytes: 430 * MB, cap: 512 * MB, top });
    recordKept(keyFile, { how: "promotion", to: "/srv/local-change-1", moved: 4, bytes: 2048, sample: ["a.txt"] });
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    const text = said();
    expect(text).toMatch(/PUBLISH BLOCKED since \S+ \(2 h ago\): tree 1.21 GiB stored > cap 512 MiB/);
    expect(text).toContain("holds unpublished changes since");
    expect(text).toContain("keeps the lease");
    expect(text).toContain("tools/app-a/target  604 MiB");
    expect(text).toContain("to fix: move or remove");
    expect(text).toContain("TREE NEAR THE CAP");
    expect(text).toContain("MOVED ASIDE");
    expect(text).toContain("4 paths (2 KiB) in /srv/local-change-1  [promotion]");
    // It comes before the role and the keys: it is the first thing said after the fleet's own line.
    expect(text.indexOf("PUBLISH BLOCKED")).toBeLessThan(text.indexOf("role:"));
    // as data
    const ctx = ctxOf(m, "status", [fleet], { space: "s1" });
    (ctx as { json: boolean }).json = true;
    const printed: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((t: string) => void printed.push(String(t))) as never;
    try {
      await fleetsStatus(ctx);
    } finally {
      process.stdout.write = write;
    }
    const json = JSON.parse(printed.join("\n"));
    expect(json.publishBlocked).toMatchObject({ reason: "too-big", space: "s1", bytes: 1241 * MB, cap: 512 * MB, whole: true });
    expect(json.publishBlocked.top[0]).toEqual({ path: "tools/app-a/target", bytes: 604 * MB });
    expect(json.publishBlocked.hint).toContain("move or remove");
    expect(json.treeHeadroom).toMatchObject({ level: "near", space: "s1" });
    expect(json.movedAside[0]).toMatchObject({ how: "promotion", moved: 4, space: "s1" });
    // A publish that went through clears the block (and only the block).
    expect(clearPublishFailure(keyFile)).toBeDefined();
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("PUBLISH BLOCKED");
    expect(said()).toContain("TREE NEAR THE CAP");
  });
});

describe("a push that holds a space is said by `prime fleets status`", () => {
  test("★ the reason, the push, and the command that clears it; nothing when it is over; and as data", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("PUSH HELD");
    const pushId = "q".repeat(22);
    writePushBlock(keyFile, { reason: "host-write-anomaly", detail: "a directory was swapped for a link", pushId });
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).toContain("PUSH HELD");
    expect(said()).toContain("host-write-anomaly");
    expect(said()).toContain("prime fleets push " + fleet + " --clear " + pushId + " --space s1");
    const ctx = ctxOf(m, "status", [fleet], { space: "s1" });
    (ctx as { json: boolean }).json = true;
    const printed: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((t: string) => void printed.push(String(t))) as never;
    try {
      await fleetsStatus(ctx);
    } finally {
      process.stdout.write = write;
    }
    expect(JSON.parse(printed.join("\n")).pushHeld).toMatchObject({ space: "s1", reason: "host-write-anomaly", pushId });
    writePushBlock(keyFile, undefined);
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("PUSH HELD");
  });

  test("★ a blocked publish and a hold for a push at once: both are said, and the hold is said to win the lease", async () => {
    const { fleet, code } = await fleetWithInvite();
    const { m, keyFile } = memberMachine(fleet);
    useAgentReadiness(manager().deps);
    await join_(m, code);
    recordPublishFailure(keyFile, { reason: "failing", message: "the gateway said no", since: Date.now() - 3600_000, rounds: 9 });
    writePushBlock(keyFile, { reason: "ledger-full", detail: "the fleet's push ledger is full", pushId: "r".repeat(22) });
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    const text = said();
    expect(text).toContain("PUBLISH BLOCKED");
    expect(text).toContain("PUSH HELD");
    expect(text).toContain("the hold wins");
    // Once only the hold is left, the line about the lease is not said.
    clearPublishFailure(keyFile);
    out.length = 0;
    await fleetsStatus(ctxOf(m, "status", [fleet], { space: "s1" }));
    expect(said()).not.toContain("the hold wins");
  });
});

describe("a machine that only calls the fleet", () => {
  test("★ its own caller key is in the roster and the owner is pinned; no service and no space are made for it; the same command again changes nothing and says what to try", async () => {
    const { fleet, code } = await fleetWithInvite({ caller: true });
    const m = machine([]);
    m.config = { ...m.config, defaults: { gateway: gw.url } } as never;
    m.callerKey = join(dir, "caller-only.pem");
    const svc = manager();
    useAgentReadiness(svc.deps);
    usePrompts({ interactive: () => false, secret: async () => code });
    process.env.PRIME_CALLER_KEY = m.callerKey;
    await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" }));
    const chain = verifyChain((gw.world(fleet).data.get("roster") ?? []) as never[], { fleet });
    expect(chain.callers.map((c) => c.label)).toContain("mac");
    expect(chain.callers.some((c) => Buffer.from(c.spub, "base64url").equals(loadOrCreateCallerKey().publicKey))).toBe(true);
    expect(said()).toContain("this machine may call the fleet");
    expect(svc.calls).toEqual([]);
    const ops = opsOf(fleet);
    // The gateway names no device for a caller's claim, so this machine's own cannot be told from another's: the code is said to be used, and the hint says what to try.
    const again = await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" })).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(again?.message).toContain("this code was used by a caller key");
    expect(again?.hint).toContain("it is in the fleet already (try: prime tools call fleet:" + fleet + ".<tool> '<json>')");
    expect(opsOf(fleet)).toEqual(ops);
    expect(svc.calls).toEqual([]);
  });
});
