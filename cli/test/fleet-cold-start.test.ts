// A space that has only just started: its reply key is made at start, its agent looks every second until the key is certified, a restarted agent keeps the
// last roster it wrote, and the caller of a push asks its first question again when it was answered with no certificate.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CallerAuth } from "../src/caller-auth.ts";
import { loadOrCreateCallerKey } from "../src/caller-key.ts";
import { FleetCallersWriter, startFleetCallers, type CallersLoop } from "../src/fleet-callers-agent.ts";
import { readFleetCallers, replyKeyFileOf } from "../src/fleet-callers.ts";
import { PushError, pushToFleet } from "../src/fleet-push.ts";
import { type RosterEntry, type SignedEntry, entryHash, generateOwnerKey, makeEntry, signEntry, verifyChain } from "../src/fleet-roster.ts";
import { spaceCallerStateDir } from "../src/spaces.ts";
import { callerWorld } from "./helpers/push-caller-world.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cold-start-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("the space's reply key", () => {
  test("is made when the tool server starts, so that it exists before the first call", () => {
    const secret = join(scratch(), "secret");
    const state = spaceCallerStateDir(secret);
    mkdirSync(state, { recursive: true });
    const auth = new CallerAuth({ mode: "enforce", deviceId: "space-1", callersFile: join(secret, "callers.json"), stateDir: state });
    expect(existsSync(replyKeyFileOf(secret))).toBe(false);
    auth.warmReplyKey();
    expect(existsSync(replyKeyFileOf(secret))).toBe(true);
    // the same key signs the replies
    const before = readFileSync(replyKeyFileOf(secret), "utf8");
    expect(auth.replySig({ nonce: "n", raw: "{}" }, "{}")).toBeDefined();
    expect(readFileSync(replyKeyFileOf(secret), "utf8")).toBe(before);
  });

  test("the tool server calls it at start (the script itself is not run by a test: its wiring is read)", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "code-mcp.ts"), "utf8");
    expect(source).toMatch(/if \(callerAuthMode !== "off"\) callerAuth\.warmReplyKey\(\);/);
  });

  test("a state directory that cannot be written is said once, and does not stop the server", () => {
    const root = scratch();
    // a file where the directory should be
    const state = join(root, "state");
    writeFileSync(state, "not a directory");
    const said: string[] = [];
    const auth = new CallerAuth({ mode: "enforce", deviceId: "space-1", callersFile: join(root, "callers.json"), stateDir: state, log: (t) => said.push(t) });
    auth.warmReplyKey();
    auth.warmReplyKey();
    expect(said.filter((t) => /replies are not signed/.test(t)).length).toBe(1);
  });
});

describe("the agent's look at a space's file", () => {
  const loopOf = (secret: string, keyFile: string): CallersLoop => ({ fleet: "acme", creds: { gateway: "http://127.0.0.1:1", deviceId: "dev-a", deviceToken: "t", timeoutMs: 200 }, primary: false, paths: { keyFile }, space: { secret_dir: secret } }) as unknown as CallersLoop;

  test("looks every second while the space has no certificate, though its tick is a minute, and certifies the key as soon as it exists", async () => {
    const root = scratch();
    const secret = join(root, "secret");
    mkdirSync(secret, { recursive: true });
    const sign = generateOwnerKey();
    const keyFile = join(root, "member-key.json");
    writeFileSync(keyFile, JSON.stringify({ publicKey: "x", privateKey: "y", sign: { publicKey: sign.publicKey, privateKey: sign.privateKeyPem } }), { mode: 0o600 });
    const file = join(secret, "fleet-callers.json");
    const stop = startFleetCallers(loopOf(secret, keyFile), () => undefined, 60_000, 60_000);
    try {
      const until = async (ok: () => boolean, ms: number) => {
        for (let i = 0; i < ms / 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
        return ok();
      };
      expect(await until(() => readFleetCallers(file).file !== undefined, 1500)).toBe(true);
      expect(readFleetCallers(file).file?.replyCert).toBeUndefined();
      // the space makes its key
      loadOrCreateCallerKey(replyKeyFileOf(secret));
      const at = Date.now();
      expect(await until(() => readFleetCallers(file).file?.replyCert !== undefined, 3500)).toBe(true);
      expect(Date.now() - at).toBeLessThan(3500);
    } finally {
      stop();
    }
  });

  test("a restarted agent keeps the callers its last roster read listed (and not the claim that the space is the primary), until it has read the roster again", () => {
    const root = scratch();
    const file = join(root, "fleet-callers.json");
    const caller = loadOrCreateCallerKey(join(root, "c.pem"));
    const first = new FleetCallersWriter(file, "acme");
    first.setRoster({ open: true });
    first.update(true);
    const written = JSON.parse(readFileSync(file, "utf8"));
    const listed = [{ pub: caller.publicKeyB64, label: "x", addedAt: "" }];
    const put = (over: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ ...written, roster: "signed", primarySince: Date.now() - 60_000, callers: listed, rosterVerifiedAt: Date.now() - 1_000, ...over }));
    // as the agent wrote it after reading a signed roster: the caller listed, the space the primary
    put({});
    new FleetCallersWriter(file, "acme").update(false);
    const now = readFleetCallers(file).file!;
    expect(now.roster).toBe("signed");
    expect(now.callers.length).toBe(1);
    expect(now.primary).toBe(false);
    // a file for another fleet, one whose roster was verified long ago, or one that does not say when (an older agent's) is not carried over
    for (const over of [{ fleet: "other" }, { rosterVerifiedAt: Date.now() - 2 * 60 * 60_000 }, { rosterVerifiedAt: undefined }, { rosterVerifiedAt: Date.now() + 60_000 }, { roster: "open" }]) {
      put(over);
      new FleetCallersWriter(file, "acme").update(false);
      expect(readFleetCallers(file).file!.callers).toEqual([]);
    }
  });

  test("restarts do not make a roster newer: its time is when it was read, and renewals of the file do not move it", () => {
    const file = join(scratch(), "fleet-callers.json");
    const owner = generateOwnerKey();
    const member = generateOwnerKey();
    const entries: SignedEntry[] = [];
    const add = (f: Record<string, unknown>) => {
      const prev = entries[entries.length - 1];
      const e: RosterEntry = makeEntry({ ...(f as object), fleet: "acme", incarnation: "inc-1", n: entries.length, prevHash: prev ? entryHash(prev) : null, at: 1_700_000_000_000 + entries.length } as never);
      entries.push({ entry: e, sig: signEntry(e, owner.privateKeyPem) });
    };
    add({ op: "genesis", seqAt: 0, extra: owner.publicKey });
    add({ op: "add", device: "dev-x", xpub: Buffer.from("dev-x").toString("base64"), spub: member.publicKey, role: "member", seqAt: 0 });
    const verified = verifyChain(entries, { fleet: "acme" });
    const T0 = 10_000_000_000;
    let now = T0;
    const w = new FleetCallersWriter(file, "acme", () => undefined, () => now);
    w.setRoster(verified);
    w.update(true);
    expect(readFleetCallers(file).file!.rosterVerifiedAt).toBe(T0);
    // the roster cannot be read again, and the file is renewed for 59 minutes
    for (let i = 0; i < 59 * 3; i++) {
      now += 20_000;
      w.update(true);
    }
    expect(readFleetCallers(file).file!.rosterVerifiedAt).toBe(T0);
    expect(readFleetCallers(file).file!.callers.length).toBe(1);
    // the agent restarts, and is up for an hour more without reading it: the list is not believed for another hour from the restart
    const again = new FleetCallersWriter(file, "acme", () => undefined, () => now);
    expect(readFleetCallers(file).file!.callers.length).toBe(1);
    now += 60 * 60_000 - 60_000;
    again.update(true);
    expect(readFleetCallers(file).file!.callers).toEqual([]);
  });
});

describe("the first question of a push, to a space that has just started", () => {
  async function setup() {
    const w = new PushWorld();
    await w.firstSnapshot();
    const c = callerWorld(w);
    cleanups.push(() => {
      c.cleanup();
      w.close();
    });
    const slept: number[] = [];
    c.deps.sleep = async (ms) => void slept.push(ms);
    return { w, c, slept };
  }

  test("asked again when it was answered with no certificate; the push then goes through", async () => {
    const { c, slept } = await setup();
    let n = 0;
    c.caller.meddle.uncertified = (op) => (op === "hello" && ++n === 1 ? "no-certificate" : false);
    const r = await pushToFleet(c.deps, { src: c.src("cold1", { "a.txt": "A\n" }), dest: "" });
    expect(r.status).toBe("published");
    expect(c.caller.calls.filter((x) => x.op === "hello").length).toBe(2);
    expect(slept[0]).toBe(1500);
  });

  test("not asked more than three times more, and then the error says the member is starting", async () => {
    const { c, slept } = await setup();
    c.caller.meddle.uncertified = (op) => (op === "hello" ? "no-certificate" : false);
    const err = (await pushToFleet(c.deps, { src: c.src("cold2", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("unauthenticated");
    expect(err.message).toContain("without a certificate");
    expect(c.caller.calls.filter((x) => x.op === "hello").length).toBe(4);
    expect(slept).toEqual([1500, 3000, 6000]);
  });

  test("a certificate that no member vouches for is final at once; so is a missing one for any other step", async () => {
    const forged = await setup();
    forged.c.caller.meddle.uncertified = (op) => op === "hello";
    const err = (await pushToFleet(forged.c.deps, { src: forged.c.src("cold3", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("unauthenticated");
    expect(forged.c.caller.calls.filter((x) => x.op === "hello").length).toBe(1);
    const plan = await setup();
    plan.c.caller.meddle.uncertified = (op) => (op === "plan" ? "no-certificate" : false);
    const err2 = (await pushToFleet(plan.c.deps, { src: plan.c.src("cold4", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err2.code).toBe("unauthenticated");
    expect(plan.c.caller.calls.filter((x) => x.op === "plan").length).toBe(1);
  });
});
