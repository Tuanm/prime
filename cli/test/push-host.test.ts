// The two halves of the channel between a space and its host, the capabilities a space may say, and what the agent records of the ledger.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CALLER_REFUSED_CODE, parseCallSig } from "../src/caller-key.ts";
import { IgnoreFilter } from "../src/fleet-ignore.ts";
import { FLEET_PUSH_MIN_ENTRYPOINT, capsOfSpace, mayOfferPush, offersPush, observeTaken, pushEnabled, startPushChannel, warmPushCaps } from "../src/fleet-push-host.ts";
import { PUSH_CAP, MEMBER_CAPS, capsBody } from "../src/fleet-transport.ts";
import { mergeFleetState, readFleetState, updateFleetState } from "../src/fleets.ts";
import { parseCodeMcpArgs, toCodeMcpArgv } from "../src/code-mcp-options.ts";
import { INBOX_BACKLOG_MAX, PUSH_IN, PUSH_OUT } from "../src/push/agent-channel.ts";
import { agentIsFresh, runPushCall, writeJob, isPushCall, type PushCall } from "../src/push-inbox-writer.ts";
import { ENTRYPOINT_VERSION, entrypointScript, ensureSpaceAuth } from "../src/spaces.ts";
import { FLEET, MEMBER, PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "push-host-"));
  dirs.push(d);
  return d;
}
const worlds: PushWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.PRIME_FLEET_PUSH;
});

const PID = "AAAAAAAAAAAAAAAAAAAAAA";
const EPK = "A".repeat(43);

/** A signed call as the tool server has it after `CallerAuth.admit`. */
function callOf(w: PushWorld, op: "hello" | "status" = "hello", waitMs = 0): PushCall & { raw: string; callerSig: string } {
  const b = { pushId: PID, epk: { publicB64u: EPK, secret: Buffer.alloc(32) } };
  const { job } = w.job(op, b.pushId, b.epk, { waitMs });
  return { request: JSON.parse(job.raw), keyId: w.callerKey.keyId, fleet: true, raw: job.raw, callerSig: job.callerSig, member: MEMBER };
}

function agentBeat(outDir: string, at: number): void {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "agent.json"), JSON.stringify({ v: 1, pid: 1, version: "t", at }));
}

describe("the tool server's side: a signed call becomes a job, and the host's answer is the reply", () => {
  function dirs2() {
    const root = scratch();
    return { inDir: join(root, "state", PUSH_IN), outDir: join(root, "secret", PUSH_OUT) };
  }

  test("the job is the raw frame and its signature, and the answer for this call's nonce is returned", async () => {
    const w = new PushWorld();
    worlds.push(w);
    const d = dirs2();
    agentBeat(d.outDir, Date.now());
    const call = callOf(w, "hello", 5000);
    const nonce = parseCallSig(call.callerSig)!.nonce;
    let slept = 0;
    const reply = (await runPushCall(d, { ...call }, {
      pollMs: 1,
      sleep: async () => {
        slept++;
        const jobs = readdirSync(d.inDir).filter((n) => n.endsWith(".json"));
        if (jobs.length > 0 && slept === 2) {
          // The host reads the job, and writes an answer for another call first, then this one's.
          const job = JSON.parse(readFileSync(join(d.inDir, jobs[0]!), "utf8"));
          expect(job).toMatchObject({ v: 1, op: "hello", raw: call.raw, callerSig: call.callerSig });
          expect(jobs[0]).toMatch(new RegExp(`^${PID}\\.hello\\.\\d+\\.json$`));
          writeFileSync(join(d.outDir, PID + ".json"), JSON.stringify({ v: 1, nonce: "someone-else", op: "hello", status: "ready", seq: null, code: null, answer: "x", at: Date.now() }));
        }
        if (slept === 4) writeFileSync(join(d.outDir, PID + ".json"), JSON.stringify({ v: 1, nonce, op: "hello", status: "ready", seq: 7, code: null, answer: "sealed.answer", at: Date.now() }));
      },
    })) as { result: { structuredContent: Record<string, unknown>; content: Array<{ text: string }> }; id: unknown };
    expect(reply.result.structuredContent).toEqual({ v: 1, pushId: PID, member: MEMBER, status: "ready", seq: 7, answer: "sealed.answer" });
    expect(reply.result.content[0]!.text).toBe("push hello: ready");
    expect(reply.id).toBe((call.request as { id: number }).id);
  });

  test("no answer within the wait is pending, and a call that is not signed for the fleet's member is refused", async () => {
    const w = new PushWorld();
    worlds.push(w);
    const d = dirs2();
    agentBeat(d.outDir, Date.now());
    let now = Date.now();
    const call = callOf(w, "status", 300);
    const reply = (await runPushCall(d, call, { now: () => now, sleep: async (ms) => void (now += ms), pollMs: 100 })) as { result: { structuredContent: { status: string; code: string } } };
    expect(reply.result.structuredContent).toMatchObject({ status: "pending", code: "pending" });
    for (const bad of [{ keyId: undefined }, { fleet: false }, { raw: undefined }, { callerSig: undefined }]) {
      const out = (await runPushCall(d, { ...call, ...bad } as PushCall)) as { error: { code: number } };
      expect(out.error.code).toBe(CALLER_REFUSED_CODE);
    }
    const nonsense = (await runPushCall(d, { ...call, request: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "prime.fleet-push", arguments: { v: 2 } } } })) as { error: { code: number } };
    expect(nonsense.error.code).toBe(-32602);
    expect(isPushCall(call.request)).toBe(true);
    expect(isPushCall({ method: "tools/call", params: { name: "bash" } })).toBe(false);
  });

  test("an agent that is not beating, or beats too long ago, is push-unavailable, and so is a space whose inbox is not a directory", async () => {
    const w = new PushWorld();
    worlds.push(w);
    const d = dirs2();
    const call = callOf(w);
    const code = async () => ((await runPushCall(d, call)) as { result: { structuredContent: { code: string } } }).result.structuredContent.code;
    expect(await code()).toBe("push-unavailable");
    agentBeat(d.outDir, Date.now() - 60_000);
    expect(agentIsFresh(d.outDir, Date.now())).toBe(false);
    expect(await code()).toBe("push-unavailable");
    agentBeat(d.outDir, Date.now());
    expect(agentIsFresh(d.outDir, Date.now())).toBe(true);
    mkdirSync(join(d.inDir, ".."), { recursive: true });
    writeFileSync(d.inDir, "a file where the inbox should be");
    expect(await code()).toBe("push-unavailable");
  });

  test("a full inbox is busy, a job that is too large is refused, and a job is never written under a name the host would take for a half-written one", () => {
    const d = dirs2();
    for (let i = 0; i < INBOX_BACKLOG_MAX; i++) {
      expect(writeJob(d.inDir, PID, "status", { raw: "{}", callerSig: "s" }, 1)).toMatchObject({ ok: true });
    }
    expect(writeJob(d.inDir, PID, "status", { raw: "{}", callerSig: "s" }, 1)).toEqual({ ok: false, code: "busy" });
    const d2 = dirs2();
    expect(writeJob(d2.inDir, PID, "apply", { raw: "x".repeat(1_200_000), callerSig: "s" }, 1)).toEqual({ ok: false, code: "limits" });
    expect(readdirSync(d2.inDir)).toEqual([]);
    expect(statSync(d2.inDir).isDirectory()).toBe(true);
  });
});

describe("the whole channel: the tool server writes, the agent answers, the caller opens the answer", () => {
  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("hello goes through the real inbox and outbox", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const channel = startPushChannel(w.loop, "test", { env: w.env, pollMs: 20, offered: () => true });
    expect(channel).toBeDefined();
    try {
      expect(statSync(join(w.stateDir, PUSH_IN)).mode & 0o777).toBe(0o700);
      expect(agentIsFresh(join(w.secretDir, PUSH_OUT), Date.now())).toBe(true);
      const b = w.build([{ path: "a.txt", content: "a\n" }]);
      const { job } = w.job("hello", b.pushId, b.epk, { waitMs: 5000 });
      const reply = (await runPushCall(
        { inDir: join(w.stateDir, PUSH_IN), outDir: join(w.secretDir, PUSH_OUT) },
        { request: JSON.parse(job.raw), keyId: w.callerKey.keyId, fleet: true, raw: job.raw, callerSig: job.callerSig, member: MEMBER },
        { pollMs: 20 },
      )) as { result: { structuredContent: { status: string; answer: string; seq?: number; code?: string } } };
      const sc = reply.result.structuredContent;
      expect(sc.status).toBe("ready");
      const opened = w.open(b, "hello", { nonce: parseCallSig(job.callerSig)!.nonce, status: sc.status, seq: sc.seq ?? null, code: sc.code ?? null, answer: sc.answer, at: 0 });
      expect(opened.answer).toMatchObject({ status: "ready", member: MEMBER, caps: ["push1"] });
      // The job was taken from the inbox.
      expect(readdirSync(join(w.stateDir, PUSH_IN))).toEqual([]);
    } finally {
      channel!.stop();
    }
  });

  // The channel is served, and podman asked about, only where pushes are applied (not on Windows).
  test.skipIf(process.platform === "win32")("a job written by anything else in the space, with no good signature, is taken and dropped without an answer", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const channel = startPushChannel(w.loop, "test", { env: w.env, pollMs: 20, offered: () => true })!;
    try {
      const b = w.build([{ path: "a.txt", content: "a\n" }]);
      const { job } = w.job("hello", b.pushId, b.epk);
      writeJob(join(w.stateDir, PUSH_IN), b.pushId, "hello", { raw: job.raw.replace("hello", "abort"), callerSig: job.callerSig }, Date.now());
      for (let i = 0; i < 50 && readdirSync(join(w.stateDir, PUSH_IN)).length > 0; i++) await Bun.sleep(20);
      expect(readdirSync(join(w.stateDir, PUSH_IN))).toEqual([]);
      expect(existsSync(join(w.secretDir, PUSH_OUT, b.pushId + ".json"))).toBe(false);
    } finally {
      channel.stop();
    }
  });

  test("PRIME_FLEET_PUSH=off: the inbox is not served and agent.json is not kept, but the engine that settles journals is there", async () => {
    const w = new PushWorld();
    worlds.push(w);
    process.env.PRIME_FLEET_PUSH = "off";
    expect(pushEnabled()).toBe(false);
    const channel = startPushChannel(w.loop, "test", { env: w.env, offered: () => true });
    expect(channel?.engine).toBeDefined();
    expect(existsSync(join(w.stateDir, PUSH_IN))).toBe(false);
    expect(existsSync(join(w.secretDir, PUSH_OUT, "agent.json"))).toBe(false);
    channel!.stop();
  });
});

describe("whether a space may say push1", () => {
  const podmanInfo = (map: unknown, rootless = true) => ({ host: { security: { rootless }, idMappings: { uidmap: map } } });
  const base = { entrypoint: ENTRYPOINT_VERSION, entrypointNow: ENTRYPOINT_VERSION, rootful: false, uid: 1000, platform: "linux" } as const;

  test("Apple's container is offered push on the caller signature alone; rootless podman only with the default map", () => {
    expect(mayOfferPush({ ...base, runtime: "apple" })).toEqual({ ok: true });
    expect(mayOfferPush({ ...base, runtime: "podman", podmanInfo: podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }, { container_id: 1, host_id: 100000, size: 65536 }]) })).toEqual({ ok: true });
    for (const info of [podmanInfo([{ container_id: 0, host_id: 1001, size: 1 }]), podmanInfo([{ container_id: 0, host_id: 1000, size: 65536 }]), podmanInfo([]), podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }], false), undefined]) {
      expect(mayOfferPush({ ...base, runtime: "podman", podmanInfo: info }).ok).toBe(false);
    }
  });

  test("an old entrypoint, rootful, docker and no uid are not offered", () => {
    expect(mayOfferPush({ ...base, runtime: "apple", entrypoint: ENTRYPOINT_VERSION - 1 }).ok).toBe(false);
    expect(mayOfferPush({ ...base, runtime: "apple", entrypoint: undefined }).ok).toBe(false);
    expect(mayOfferPush({ ...base, runtime: "apple", rootful: true }).ok).toBe(false);
    expect(mayOfferPush({ ...base, runtime: "docker" }).ok).toBe(false);
    expect(mayOfferPush({ ...base, runtime: "podman", uid: undefined, podmanInfo: podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }]) }).ok).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a fleet space made with entrypoint 4 still says push1 under entrypoint 5: only one older than the minimum is refused", () => {
    expect(FLEET_PUSH_MIN_ENTRYPOINT).toBe(4);
    expect(ENTRYPOINT_VERSION).toBeGreaterThan(FLEET_PUSH_MIN_ENTRYPOINT);
    const apple = { kind: "apple" as const, bin: "container" };
    expect(offersPush({ space: { entrypoint: FLEET_PUSH_MIN_ENTRYPOINT }, runtime: apple })).toBe(true);
    expect(capsOfSpace({ space: { entrypoint: FLEET_PUSH_MIN_ENTRYPOINT }, runtime: apple })).toContain(PUSH_CAP);
    expect(offersPush({ space: { entrypoint: FLEET_PUSH_MIN_ENTRYPOINT - 1 }, runtime: apple })).toBe(false);
  });

  test.skipIf(process.platform === "win32")("the inbox and the capability are one answer: what does not say push1 is not served", () => {
    const space = { entrypoint: ENTRYPOINT_VERSION };
    expect(offersPush({ space, runtime: { kind: "apple", bin: "container" } })).toBe(true);
    for (const loop of [
      { space, runtime: { kind: "docker" as const, bin: "docker" } },
      { space: { entrypoint: FLEET_PUSH_MIN_ENTRYPOINT - 1 }, runtime: { kind: "apple" as const, bin: "container" } },
      { space: {} },
      { space, runtime: { kind: "podman" as const, bin: "podman" } },
    ]) {
      expect(offersPush(loop)).toBe(false);
      expect(capsOfSpace(loop)).not.toContain(PUSH_CAP);
    }
    process.env.PRIME_FLEET_PUSH = "off";
    expect(offersPush({ space, runtime: { kind: "apple", bin: "container" } })).toBe(false);
    delete process.env.PRIME_FLEET_PUSH;
  });

  // Nothing is offered on Windows (see the test below), so what this asks for is the other platforms'.
  test.skipIf(process.platform === "win32")("a space's capabilities carry push1 only when it may, and the kill switch takes it out of every ask", () => {
    const apple = { space: { entrypoint: ENTRYPOINT_VERSION }, runtime: { kind: "apple" as const, bin: "container" } };
    expect(capsOfSpace({ space: { ...apple.space }, runtime: apple.runtime })).toEqual(MEMBER_CAPS);
    expect(capsOfSpace({ space: { entrypoint: 1 }, runtime: apple.runtime })).not.toContain(PUSH_CAP);
    expect(capsOfSpace({ space: {} })).not.toContain(PUSH_CAP);
    process.env.PRIME_FLEET_PUSH = "off";
    expect(capsOfSpace({ space: { ...apple.space }, runtime: apple.runtime })).not.toContain(PUSH_CAP);
    expect(capsBody(capsOfSpace({ space: { ...apple.space }, runtime: apple.runtime })).caps).not.toContain(PUSH_CAP);
    delete process.env.PRIME_FLEET_PUSH;
    // A bootstrap that does not name the capabilities of a space (a command's) never says push1.
    expect(capsBody().caps).not.toContain(PUSH_CAP);
    expect(capsBody(capsOfSpace({ space: { ...apple.space }, runtime: apple.runtime })).caps).toContain(PUSH_CAP);
  });

  test("nothing is offered on Windows, whatever the runtime says", () => {
    const info = podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }]);
    for (const runtime of ["apple", "podman", "docker"] as const) expect(mayOfferPush({ ...base, runtime, podmanInfo: info, platform: "win32" }).ok).toBe(false);
  });

  test("a space's capabilities never carry push1 on Windows", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const apple = { space: { entrypoint: ENTRYPOINT_VERSION }, runtime: { kind: "apple" as const, bin: "container" } };
      expect(capsOfSpace(apple)).not.toContain(PUSH_CAP);
      expect(capsOfSpace({ space: apple.space, runtime: { kind: "podman" as const, bin: "podman" } })).not.toContain(PUSH_CAP);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  test("podman on a platform other than Linux is not offered, whatever its map says", () => {
    const info = podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }]);
    expect(mayOfferPush({ ...base, runtime: "podman", uid: 1000, podmanInfo: info, platform: "linux" }).ok).toBe(true);
    expect(mayOfferPush({ ...base, runtime: "podman", uid: 1000, podmanInfo: info, platform: "darwin" }).ok).toBe(false);
  });

  // The channel is served, and podman asked about, only where pushes are applied (not on Windows).
  test.skipIf(process.platform === "win32")("podman is asked once, in the background, and what it said is used without waiting for it", async () => {
    const loop = { space: { entrypoint: ENTRYPOINT_VERSION }, runtime: { kind: "podman" as const, bin: "podman" } };
    let asked = 0;
    let release: (v: unknown) => void = () => {};
    const slow = (): Promise<unknown> => {
      asked++;
      return new Promise((r) => (release = r));
    };
    const first = warmPushCaps(loop, Date.now(), slow);
    void warmPushCaps(loop, Date.now(), slow);
    expect(asked).toBe(1);
    expect(capsOfSpace(loop)).not.toContain(PUSH_CAP);
    release(podmanInfo([{ container_id: 0, host_id: 1000, size: 1 }]));
    await first;
    await warmPushCaps(loop, Date.now(), slow);
    expect(asked).toBe(1);
  });
});

describe("the space's entrypoint", () => {
  test("passes the push flags only to an image that lists them, and the version was raised so that fleet spaces are recreated", () => {
    expect(ENTRYPOINT_VERSION).toBeGreaterThanOrEqual(3);
    const script = entrypointScript({ id: "i", name: "n", port: 1, container: "c", image: "x", token: "t", expose: true, fleet: FLEET, gateway: "https://gw.example", gateway_device: "dev" } as never);
    expect(script).toContain("*'--push-in <dir>'*) set -- \"$@\" --push-in /run/prime-state/push-in --push-out /run/prime/push-out;;");
  });

  test("the tool server takes --push-in and --push-out, and a config file may name them", () => {
    const opts = { "push-in": "/run/prime-state/push-in", "push-out": "/run/prime/push-out" };
    expect(parseCodeMcpArgs(["--push-in", opts["push-in"], "--push-out", opts["push-out"]]).options).toEqual(opts);
    expect(toCodeMcpArgv(opts)).toEqual(["--push-in", opts["push-in"], "--push-out", opts["push-out"]]);
  });

  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("the host makes the inbox in the state directory it mounts into the space", () => {
    const root = scratch();
    const secret = join(root, "secret");
    mkdirSync(secret);
    ensureSpaceAuth({ note: () => undefined } as never, secret, { enrol: false });
    const inbox = join(secret + ".state", PUSH_IN);
    expect(statSync(inbox).isDirectory()).toBe(true);
    expect(statSync(inbox).mode & 0o777).toBe(0o700);
  });
});

describe("the push ledger a member records", () => {
  const HOUR = 3_600_000;
  const pid = (n: string) => n.padEnd(22, "_");
  const root = "ab".repeat(16);

  test("what a snapshot lists is recorded as it is taken in, and a snapshot that was not opened changes nothing", () => {
    const w = new PushWorld();
    worlds.push(w);
    const entry = [pid("one"), 5, Date.now() + HOUR, root] as [string, number, number, string];
    updateFleetState(w.configPath, FLEET, "a", { seq: 1, base: "c1" });
    observeTaken(w.loop, { seq: 5, pushes: [entry] });
    expect(w.state().pushLedger).toEqual({ seq: 5, pushes: [entry] });
    // Not known (the snapshot was not opened): what is recorded stays.
    observeTaken(w.loop, { seq: 6 });
    expect(w.state().pushLedger).toEqual({ seq: 5, pushes: [entry] });
    // A snapshot that lost an entry that had not expired latches the loss.
    observeTaken(w.loop, { seq: 7, pushes: [] });
    expect(w.state().pushLedger?.brokenAt).toBeDefined();
  });

  test("a writer that read the state before a newer ledger was recorded does not put the older one back", () => {
    const old = { seq: 3, pushes: [] };
    const newer = { seq: 5, pushes: [[pid("x"), 5, Date.now() + HOUR, root]] as Array<[string, number, number, string]> };
    expect(mergeFleetState({ pushLedger: newer }, { pushLedger: old }).pushLedger).toEqual(newer);
    expect(mergeFleetState({ pushLedger: old }, { pushLedger: newer }).pushLedger).toEqual(newer);
    expect(mergeFleetState({ pushLedger: newer }, {}).pushLedger).toEqual(newer);
    // A loss that was latched stays latched.
    const latched = { ...newer, brokenAt: 123 };
    expect(mergeFleetState({ pushLedger: latched }, { pushLedger: newer }).pushLedger).toEqual(latched);
    // A state with no ledger stays without one.
    expect("pushLedger" in mergeFleetState({}, {})).toBe(false);
  });

  test("the state file keeps the ledger across reads and writes", () => {
    const w = new PushWorld();
    worlds.push(w);
    const entry = [pid("kept"), 2, Date.now() + HOUR, root] as [string, number, number, string];
    updateFleetState(w.configPath, FLEET, "a", { pushLedger: { seq: 2, pushes: [entry] } });
    updateFleetState(w.configPath, FLEET, "a", { seq: 2 });
    expect(readFleetState(w.configPath, FLEET, "a").pushLedger?.pushes).toEqual([entry]);
  });
});

describe("git's ignore rules, asked strictly", () => {
  test("an answer is given for every path, and a path git cannot decide on is an error where the lenient question says 'not ignored'", async () => {
    const work = scratch();
    const answered = new IgnoreFilter(work, work, { runner: async (_args, input) => Buffer.from(String(input).split("\u0000").filter((p) => p === "x.log").map((p) => p + "\u0000").join("")) });
    expect([...(await answered.checkIgnored(["x.log", "y.txt"]))]).toEqual([["x.log", true], ["y.txt", false]]);
    const failing = new IgnoreFilter(work, work, {
      runner: async (args) => {
        if (args[0] === "check-ignore") throw new Error("git refused");
        return Buffer.alloc(0);
      },
    });
    await expect(failing.checkIgnored(["x"])).rejects.toThrow("cannot say whether");
    expect(await failing.isIgnored("x")).toBe(false);
    failing.close();
    await expect(failing.checkIgnored(["x"])).rejects.toThrow("closed");
    chmodSync(work, 0o700);
  });
});
