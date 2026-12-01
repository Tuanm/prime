import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { fleetMemberTarget, keyIdOf, rawPublicKey, signCall, type CallerKey } from "../src/caller-key";
import { INBOX_BACKLOG_MAX, JOB_MAX_BYTES, Outbox, PushAdmission, ensureHostDir, parseJob, podmanUidMap, pushCallArgs, scanInbox, type PushJob } from "../src/push/agent-channel";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "push-channel-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PID = "A".repeat(22);
const jobText = (over: Partial<PushJob> = {}): string => JSON.stringify({ v: 1, op: "status", raw: "{}", callerSig: "x", at: 1, ...over });

function inbox(): { state: string; dir: string } {
  const state = join(tmp(), "secret.state");
  const dir = join(state, "push-in");
  mkdirSync(dir, { recursive: true });
  return { state, dir };
}

describe("the inbox of a space", () => {
  test("a job is read and removed", () => {
    const { state, dir } = inbox();
    writeFileSync(join(dir, `${PID}.status.1.json`), jobText());
    const scan = scanInbox(state);
    expect(scan.jobs.map((j) => j.name)).toEqual([`${PID}.status.1.json`]);
    expect(existsSync(join(dir, `${PID}.status.1.json`))).toBe(false);
  });

  test("a job that is a link is refused and its target is not read", () => {
    const { state, dir } = inbox();
    const secret = join(tmp(), "secret.txt");
    writeFileSync(secret, jobText());
    symlinkSync(secret, join(dir, `${PID}.status.1.json`));
    const scan = scanInbox(state);
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped[0]?.reason).toContain("not a regular file");
    // The target is still there: only the link was removed.
    expect(readFileSync(secret, "utf8")).toBe(jobText());
  });

  test("a push-in that is a link is not read", () => {
    const root = tmp();
    const state = join(root, "secret.state");
    mkdirSync(state, { recursive: true });
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, `${PID}.status.1.json`), jobText());
    symlinkSync(elsewhere, join(state, "push-in"));
    const scan = scanInbox(state);
    expect(scan.jobs).toEqual([]);
    expect(existsSync(join(elsewhere, `${PID}.status.1.json`))).toBe(true);
  });

  test("a state directory that is a link is not read", () => {
    const root = tmp();
    const real = join(root, "real.state");
    mkdirSync(join(real, "push-in"), { recursive: true });
    writeFileSync(join(real, "push-in", `${PID}.status.1.json`), jobText());
    symlinkSync(real, join(root, "secret.state"));
    expect(scanInbox(join(root, "secret.state")).jobs).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a named pipe is refused without blocking", () => {
    const { state, dir } = inbox();
    execFileSync("mkfifo", [join(dir, `${PID}.status.1.json`)], { timeout: 10_000 });
    const scan = scanInbox(state);
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped[0]?.reason).toContain("not a regular file");
  });

  test.skipIf(process.platform === "win32")("an inbox that the space swaps for a link while it is read stops the scan, and nothing outside it is removed", () => {
    const { state, dir } = inbox();
    writeFileSync(join(dir, `${PID}.status.1.json`), jobText());
    writeFileSync(join(dir, `${PID}.status.2.json`), jobText());
    const outside = mkdtempSync(join(tmpdir(), "push-outside-"));
    const decoy = join(outside, `${PID}.status.2.json`);
    writeFileSync(decoy, "not the agent's to remove");
    let first = true;
    const scan = scanInbox(state, {
      beforeOpen: () => {
        if (!first) return;
        first = false;
        renameSync(dir, dir + ".real");
        symlinkSync(outside, dir);
      },
    });
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped.some((s) => s.reason.includes("replaced"))).toBe(true);
    expect(existsSync(decoy)).toBe(true);
    rmSync(outside, { recursive: true, force: true });
  });

  test("an oversize file and a bad name are not taken as jobs", () => {
    const { state, dir } = inbox();
    writeFileSync(join(dir, `${PID}.status.2.json`), "x".repeat(JOB_MAX_BYTES + 1));
    writeFileSync(join(dir, "not-a-job.json"), jobText());
    writeFileSync(join(dir, `${PID}.status.3.json.tmp`), jobText());
    const scan = scanInbox(state);
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped.map((s) => s.name)).toEqual([`${PID}.status.2.json`]);
    // What is not a job's name is left alone (a writer's temp file).
    expect(existsSync(join(dir, "not-a-job.json"))).toBe(true);
    expect(existsSync(join(dir, `${PID}.status.3.json.tmp`))).toBe(true);
  });

  test("a file of another owner is skipped and nothing is read", () => {
    const { state, dir } = inbox();
    writeFileSync(join(dir, `${PID}.status.1.json`), jobText());
    const me = process.getuid?.();
    if (me === undefined) return;
    const scan = scanInbox(state, { uid: me + 1 });
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped[0]?.reason).toContain("wrong owner");
  });

  test("a body that is not a job is skipped", () => {
    const { state, dir } = inbox();
    writeFileSync(join(dir, `${PID}.status.1.json`), "{not json");
    writeFileSync(join(dir, `${PID}.status.2.json`), jobText({ op: "zap" as never }));
    const scan = scanInbox(state);
    expect(scan.jobs).toEqual([]);
    expect(scan.skipped.length).toBe(2);
  });

  test("the backlog is capped", () => {
    const { state, dir } = inbox();
    for (let i = 0; i < INBOX_BACKLOG_MAX + 3; i++) writeFileSync(join(dir, `${PID}.status.${i}.json`), jobText());
    const scan = scanInbox(state);
    expect(scan.jobs.length).toBe(INBOX_BACKLOG_MAX);
    expect(scan.overflow).toBe(true);
  });

  test("the host makes push-in itself, private, and refuses a link in its place", () => {
    const root = tmp();
    const dir = join(root, "x.state", "push-in");
    ensureHostDir(dir);
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
    const other = join(root, "other");
    mkdirSync(other);
    symlinkSync(other, join(root, "y"));
    expect(() => ensureHostDir(join(root, "y"))).toThrow();
  });
});

describe("the uid map of a rootless podman", () => {
  const info = (over: Record<string, unknown>) => ({ host: { security: { rootless: true }, idMappings: { uidmap: [{ container_id: 0, host_id: 1000, size: 1 }, { container_id: 1, host_id: 100000, size: 65536 }] }, ...over } });
  test("the default rootless mapping is accepted", () => {
    expect(podmanUidMap(info({}), 1000)).toEqual({ ok: true });
  });
  test("a mapping to another user, a keep-id mapping, a wide map, no map and rootful are refused", () => {
    expect(podmanUidMap(info({}), 1001).ok).toBe(false);
    expect(podmanUidMap(info({ idMappings: { uidmap: [{ container_id: 0, host_id: 1, size: 1000 }, { container_id: 1000, host_id: 0, size: 1 }] } }), 1000).ok).toBe(false);
    expect(podmanUidMap(info({ idMappings: { uidmap: [{ container_id: 0, host_id: 1000, size: 5 }] } }), 1000).ok).toBe(false);
    expect(podmanUidMap(info({ idMappings: {} }), 1000).ok).toBe(false);
    expect(podmanUidMap(info({ idMappings: { uidmap: [{ container_id: 1, host_id: 1000, size: 1 }] } }), 1000).ok).toBe(false);
    expect(podmanUidMap({ host: { security: { rootless: false } } }, 1000).ok).toBe(false);
    expect(podmanUidMap(null, 1000).ok).toBe(false);
  });
});

function callerKey(): CallerKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKey = rawPublicKey(privateKey);
  return { privateKey, publicKey, keyId: keyIdOf(publicKey), publicKeyB64: publicKey.toString("base64") };
}

describe("a job's caller signature is checked by the agent against its own roster", () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "prime.fleet-push", arguments: { v: 1, op: "status", pushId: PID, epk: "B".repeat(43) } } });
  const entry = (k: CallerKey) => ({ keyId: k.keyId, pub: k.publicKeyB64, label: "laptop", addedAt: "" });

  test("a good call is admitted once", () => {
    const k = callerKey();
    const adm = new PushAdmission("acme", "m1");
    const sig = signCall(k, fleetMemberTarget("acme", "m1"), body, { now: Date.now() + 50 });
    const first = adm.admit({ raw: body, callerSig: sig }, [entry(k)]);
    expect(first.ok).toBe(true);
    expect(adm.admit({ raw: body, callerSig: sig }, [entry(k)])).toEqual({ ok: false, failure: "replay" });
  });

  test("a signature that is invalid, for another member or another body, or of a key the roster does not list, is refused", () => {
    const k = callerKey();
    const other = callerKey();
    const adm = new PushAdmission("acme", "m1");
    const now = Date.now() + 50;
    expect(adm.admit({ raw: body, callerSig: signCall(k, fleetMemberTarget("acme", "m2"), body, { now }) }, [entry(k)])).toEqual({ ok: false, failure: "bad-signature" });
    expect(adm.admit({ raw: body + " ", callerSig: signCall(k, fleetMemberTarget("acme", "m1"), body, { now }) }, [entry(k)])).toEqual({ ok: false, failure: "bad-signature" });
    expect(adm.admit({ raw: body, callerSig: signCall(other, fleetMemberTarget("acme", "m1"), body, { now }) }, [entry(k)])).toEqual({ ok: false, failure: "unknown-key" });
    expect(adm.admit({ raw: body, callerSig: "v1.garbage" }, [entry(k)])).toEqual({ ok: false, failure: "malformed" });
  });

  test("a call signed before the agent started, or long ago, or ahead of the clock, is refused", () => {
    const k = callerKey();
    let clock = Date.now();
    const adm = new PushAdmission("acme", "m1", () => clock);
    const old = signCall(k, fleetMemberTarget("acme", "m1"), body, { now: clock - 1000 });
    expect(adm.admit({ raw: body, callerSig: old }, [entry(k)])).toEqual({ ok: false, failure: "replay" });
    const stale = signCall(k, fleetMemberTarget("acme", "m1"), body, { now: clock - 6 * 60_000 });
    expect(adm.admit({ raw: body, callerSig: stale }, [entry(k)])).toEqual({ ok: false, failure: "stale" });
    clock += 1;
    const ahead = signCall(k, fleetMemberTarget("acme", "m1"), body, { now: clock + 2 * 60_000 });
    expect(adm.admit({ raw: body, callerSig: ahead }, [entry(k)])).toEqual({ ok: false, failure: "ahead" });
  });

  test("the arguments of a push call are checked", () => {
    expect(pushCallArgs(JSON.parse(body))?.op).toBe("status");
    expect(pushCallArgs({ method: "tools/call", params: { name: "bash", arguments: {} } })).toBeUndefined();
    const bad = JSON.parse(body);
    bad.params.arguments.pushId = "short";
    expect(pushCallArgs(bad)).toBeUndefined();
    const withDoc = JSON.parse(body);
    withDoc.params.arguments.doc = { ref: "d-" + "a".repeat(64), sha256: "b".repeat(64), bytes: 10 };
    withDoc.params.arguments.waitMs = 999_999;
    const parsed = pushCallArgs(withDoc);
    expect(parsed?.waitMs).toBe(120_000);
    expect(parsed?.doc).toEqual({ ref: "d-" + "a".repeat(64), sha256: "b".repeat(64), bytes: 10 });
    withDoc.params.arguments.doc = { ref: "../x", sha256: "b".repeat(64), bytes: 10 };
    expect(pushCallArgs(withDoc)).toBeUndefined();
  });

  test("a job's text must be a job", () => {
    expect(parseJob(jobText())?.op).toBe("status");
    expect(parseJob("[]")).toBeUndefined();
    expect(parseJob(jobText({ callerSig: "x".repeat(300) }))).toBeUndefined();
  });
});

describe("the outbox of the agent", () => {
  test("answers and the heartbeat are written under the secret directory only", () => {
    const secret = join(tmp(), "secret");
    mkdirSync(secret);
    const out = new Outbox(secret, () => 1234);
    out.beat("26.12.0", 99);
    out.answer(PID, { nonce: "n".repeat(22), op: "status", status: "running", seq: null, code: null, answer: "a.b" });
    expect(JSON.parse(readFileSync(join(secret, "push-out", "agent.json"), "utf8"))).toEqual({ v: 1, pid: 99, version: "26.12.0", at: 1234 });
    expect(JSON.parse(readFileSync(join(secret, "push-out", `${PID}.json`), "utf8")).status).toBe("running");
    expect(() => out.answer("../escape", { nonce: "n", op: "status", status: "x", seq: null, code: null, answer: "" })).toThrow();
  });

  test("a push-out that the space replaced with a link is refused", () => {
    const root = tmp();
    const secret = join(root, "secret");
    mkdirSync(secret);
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(secret, "push-out"));
    const out = new Outbox(secret);
    expect(() => out.beat("x")).toThrow();
    chmodSync(secret, 0o700);
  });
});
