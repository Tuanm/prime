// The caller of a device push (src/device-push.ts) against the device side as it is (src/device-push-serve.ts, the worker child run for real): real envelopes,
// chunks, signatures and sealed answers on both sides, in one process. Only the transport between them is replaced.

import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { REPLY_SIG_HEADER, verifyReplySig } from "../src/caller-auth.ts";
import { CALL_SIG_HEADER, CallSigner, signCall } from "../src/caller-key.ts";
import { loadOrCreateX25519KeyFile, openE2eeResponse, sealE2eeRequest } from "../src/e2ee.ts";
import { GatewayClient } from "../src/client.ts";
import { checkDeviceKey } from "../src/device-pins.ts";
import { ClientDeviceCaller } from "../src/device-push-cli.ts";
import { ACK_KEEP_MS, PUSH_DIR, gitDirOf, pushDirOf, stateFileOf, writeJson } from "../src/device-push-worker.ts";
import { writeJournal } from "../src/push/apply-fs.ts";
import { sha256Hex } from "../src/push/format.ts";
import { TunnelDevice, writeTree } from "./helpers/device-push-tunnel.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

import { McpError, NetworkError, TimeoutError } from "../src/errors.ts";
import { PushError } from "../src/fleet-push-messages.ts";
import { abortDevicePush, pushToDevice, type DeviceCallResult, type DevicePushCaller, type DevicePushDeps } from "../src/device-push.ts";
import { DEVICE, World, pdescribe } from "./helpers/device-push-world.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A base64url string with one byte in the middle changed (the last character can carry bits that decode to nothing, so it is not the one to change). */
function flipMiddleByte(text: string): string {
  const bytes = Buffer.from(text, "base64url");
  bytes[bytes.length >> 1] ^= 1;
  return bytes.toString("base64url");
}

/** What `prime devices push` has of a device: the call crosses to the device side and its answer comes back, signed by its reply key. */
class Through implements DevicePushCaller {
  calls: Array<Record<string, unknown>> = [];
  /** Cut a call short (the gateway answers nothing) when this says so. */
  cut?: (op: string, n: number) => boolean;
  /** Change the call after it was signed (a gateway that alters a frame), for the ops this says so for. */
  tamper?: (op: string) => ((raw: string) => string) | undefined;
  /** Change the answer on its way back (a gateway that alters a reply). */
  alter?: (op: string, structured: Record<string, unknown>) => Record<string, unknown>;
  /** Every call and answer, as the gateway sees them. */
  readonly wire: string[] = [];
  constructor(private readonly w: World) {}
  async call(args: Record<string, unknown>): Promise<DeviceCallResult> {
    this.calls.push(args);
    if (this.cut?.(String(args.op), this.calls.filter((c) => c.op === args.op).length)) throw new TimeoutError("no answer");
    const request = { jsonrpc: "2.0", id: this.calls.length, method: "tools/call", params: { name: "prime.push", arguments: args } };
    const tamper = this.tamper?.(String(args.op));
    this.wire.push(JSON.stringify(request));
    const { response, nonce } = await this.w.send(request, { key: this.w.caller, ...(tamper ? { tamper } : {}) });
    this.wire.push(JSON.stringify(response));
    if (response.error) throw new McpError(response.error.code, response.error.message, response.error.data);
    const structured = this.alter ? this.alter(String(args.op), response.result.structuredContent) : response.result.structuredContent;
    return { structured, nonce, replyKey: Buffer.from(this.w.replySpub(), "base64url") };
  }
}

interface Rig {
  w: World;
  through: Through;
  deps: DevicePushDeps;
  src(files: Record<string, string | Buffer>): string;
  stored(): string[];
}

function rig(files: Record<string, string> = {}, over: Partial<DevicePushDeps> = {}): Rig {
  // A call that is cut is tried again until ten minutes have passed: the wait is not real, the clock of both sides runs on by what was slept.
  let slept = 0;
  const w = new World({ files, now: () => Date.now() + slept });
  const dir = mkdtempSync(join(tmpdir(), "dpush-e2e-"));
  cleanups.push(async () => {
    await w.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const through = new Through(w);
  const storeDir = join(dir, "store");
  return {
    w,
    through,
    storeDir,
    deps: {
      deviceId: DEVICE,
      gatewayOrigin: "https://gw.acme.test",
      caller: through,
      callerKey: w.caller,
      storeDir,
      resolveSrc: (s: string) => s,
      waitMs: { initial: 5000, max: 5000 },
      now: () => Date.now() + slept,
      sleep: async (ms: number) => {
        slept += ms;
      },
      ...over,
    },
    src(f: Record<string, string | Buffer>): string {
      const root = join(dir, "src" + Math.random().toString(36).slice(2));
      mkdirSync(root, { recursive: true });
      for (const [p, c] of Object.entries(f)) {
        mkdirSync(dirname(join(root, p)), { recursive: true });
        writeFileSync(join(root, p), c);
      }
      return root;
    },
    stored: () => (existsSync(storeDir) ? readdirSync(storeDir).filter((n) => n.endsWith(".json")) : []),
  } as Rig & { storeDir: string };
}

pdescribe("push to a device, end to end", () => {
  test("a directory arrives, byte for byte, and the device's own answer is what is reported", async () => {
    const r = rig();
    const big = randomBytes(1_500_000);
    const src = r.src({ "a.txt": "A\n", "sub/b.txt": "B\n", "big.bin": big, "empty.txt": "" });
    const res = await pushToDevice(r.deps, { src, dest: "site" });
    expect(res.status).toBe("applied");
    expect(res.files).toMatchObject({ added: 4 });
    expect(r.w.read("site/a.txt")).toBe("A\n");
    expect(r.w.read("site/sub/b.txt")).toBe("B\n");
    expect(r.w.read("site/empty.txt")).toBe("");
    expect(createHash("sha256").update(readFileSync(r.w.abs("site/big.bin"))).digest("hex")).toBe(createHash("sha256").update(big).digest("hex"));
    expect(r.stored()).toEqual([]);
    const again = await pushToDevice(r.deps, { src, dest: "site" });
    expect(again.status).toBe("noop");
  });

  test("a changed file is replaced, a file only on the device goes with --delete and stays without it", async () => {
    const r = rig({ "site/a.txt": "old\n", "site/gone.txt": "g\n" });
    const src = r.src({ "a.txt": "new\n" });
    const kept = await pushToDevice(r.deps, { src, dest: "site" });
    expect(kept.status).toBe("applied");
    expect(r.w.read("site/a.txt")).toBe("new\n");
    expect(r.w.exists("site/gone.txt")).toBe(true);
    const src2 = r.src({ "a.txt": "newer\n" });
    const dry = await pushToDevice(r.deps, { src: src2, dest: "site", delete: true, dryRun: true });
    expect(dry.status).toBe("dry-run");
    expect(r.w.read("site/a.txt")).toBe("new\n");
    expect(r.w.exists("site/gone.txt")).toBe(true);
    const done = await pushToDevice(r.deps, { src: src2, dest: "site", delete: true });
    expect(done.status).toBe("applied");
    expect(r.w.exists("site/gone.txt")).toBe(false);
    expect(r.w.read("site/a.txt")).toBe("newer\n");
  });

  test("a single file lands under the destination, or as the name given", async () => {
    const r = rig({ "docs/keep.txt": "k\n" });
    const src = r.src({ "one.txt": "1\n" });
    expect((await pushToDevice(r.deps, { src: join(src, "one.txt"), dest: "docs" })).status).toBe("applied");
    expect(r.w.read("docs/one.txt")).toBe("1\n");
    expect((await pushToDevice(r.deps, { src: join(src, "one.txt"), dest: "docs/two.txt" })).status).toBe("applied");
    expect(r.w.read("docs/two.txt")).toBe("1\n");
    expect(r.w.read("docs/keep.txt")).toBe("k\n");
  });

  test("a push cut short goes on from where it stopped: what the device holds is not sent again, and the result is the same", async () => {
    const r = rig();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = randomBytes(700_000);
    const src = r.src(files);
    r.through.cut = (op, n) => op === "put" && n > 4;
    const e = await pushToDevice(r.deps, { src, dest: "" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e).toBeInstanceOf(PushError);
    expect(e!.pushId).toBeDefined();
    expect(r.stored()).toHaveLength(1);
    expect(r.w.exists("f0.bin")).toBe(false);
    const sentBefore = r.through.calls.filter((c) => c.op === "put").length;
    r.through.cut = undefined;
    const res = await pushToDevice(r.deps, { src, dest: "", resume: e!.pushId! });
    expect(res.status).toBe("applied");
    expect(res.pushId).toBe(e!.pushId!);
    for (let i = 0; i < 6; i++) expect(createHash("sha256").update(readFileSync(r.w.abs(`f${i}.bin`))).digest("hex")).toBe(createHash("sha256").update(files[`f${i}.bin`]!).digest("hex"));
    expect(r.stored()).toEqual([]);
    // 6 objects of ~700 KB: two slices each; the whole push is 12 puts, and the second run made fewer than that
    expect(r.through.calls.filter((c) => c.op === "put").length - sentBefore).toBeLessThan(12);
  });

  test("a file changed on the device since the plan is not overwritten: the device says so and the push is not reported as applied", async () => {
    const r = rig({ "site/a.txt": "old\n" });
    const src = r.src({ "a.txt": "new\n" });
    let raced = false;
    r.deps.hooks = {
      afterObject: () => {
        if (!raced) {
          raced = true;
          r.w.write("site/a.txt", "someone else\n");
        }
      },
    };
    const res = await pushToDevice(r.deps, { src, dest: "site" }).then((x) => x, (x: unknown) => x as PushError);
    expect(r.w.read("site/a.txt")).toBe("someone else\n");
    expect(res).toBeInstanceOf(PushError);
    expect((res as PushError).code).toBe("conflict");
    expect((res as PushError).message).toContain("a.txt");
  });

  test("a device started without a push root refuses with its reason, and nothing is kept or written", async () => {
    const r = rig();
    r.w.start({ root: undefined });
    const e = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n" }), dest: "" }).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(PushError);
    expect((e as PushError).code).toBe("push-off");
    expect((e as PushError).message).toContain("without a push root");
    expect(r.stored()).toEqual([]);
  });

  test("a push the device was left holding is let go by `abort`, and its resume file goes", async () => {
    const r = rig();
    const src = r.src({ "a.txt": "A\n", "b.bin": randomBytes(100_000) });
    r.through.cut = (op) => op === "apply";
    const e = await pushToDevice(r.deps, { src, dest: "" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e!.pushId).toBeDefined();
    expect(r.stored()).toHaveLength(1);
    r.through.cut = undefined;
    const out = await abortDevicePush(r.deps, e!.pushId!);
    expect(out.status).toBe("aborted");
    expect(r.stored()).toEqual([]);
    expect(r.w.exists("a.txt")).toBe(false);
  });

  test("a symlink and a mode arrive as they are", async () => {
    const r = rig();
    const src = r.src({ "run.sh": "#!/bin/sh\n" });
    const fs = require("node:fs") as typeof import("node:fs");
    fs.chmodSync(join(src, "run.sh"), 0o755);
    fs.symlinkSync("run.sh", join(src, "link"));
    const res = await pushToDevice(r.deps, { src, dest: "bin" });
    expect(res.status).toBe("applied");
    expect(fs.readlinkSync(r.w.abs("bin/link"))).toBe("run.sh");
    expect(fs.statSync(r.w.abs("bin/run.sh")).mode & 0o777).toBe(0o755);
  });
});

// ---- a push the device holds, cleared from this side ----------------------------------------------------------------------

/** What the device's recovery leaves after an apply that found its root changing: the session in applying, a journal in anomaly, and the originals in b/. */
function plantAnomaly(r: Rig, pushId: string): void {
  r.w.push.close();
  mkdirSync(join(pushDirOf(r.w.root, pushId), "b"), { recursive: true });
  writeFileSync(join(pushDirOf(r.w.root, pushId), "b", "b0"), "the original");
  const state = JSON.parse(readFileSync(stateFileOf(r.w.root, pushId), "utf8"));
  writeJson(stateFileOf(r.w.root, pushId), { ...state, phase: "applying", jobAt: Date.now() });
  writeJournal(gitDirOf(r.w.root), { v: 1, pushId, phase: "anomaly", exp: Date.now() + 3_600_000, root: "0".repeat(32), publisher: "", builtOn: 0, docs: [], items: [], startedAt: Date.now(), note: "a parent was replaced" } as never);
  r.w.start({ noAutoRecover: true });
}

async function stopped(r: Rig): Promise<PushError> {
  r.through.cut = (op) => op === "apply";
  const e = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n", "b.bin": randomBytes(50_000) }), dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
  r.through.cut = undefined;
  expect(e).toBeInstanceOf(PushError);
  expect(e!.pushId).toBeDefined();
  return e!;
}

pdescribe("a device held by a push that did not finish", () => {
  test("a new push stops on the real refusal: the push id and the backups, no waiting, nothing written", async () => {
    const r = rig();
    const e = await stopped(r);
    plantAnomaly(r, e.pushId!);
    const slept: number[] = [];
    const calls = r.through.calls.length;
    const blocked = await pushToDevice({ ...r.deps, sleep: async (ms) => void slept.push(ms) }, { src: r.src({ "c.txt": "C\n" }), dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(blocked).toBeInstanceOf(PushError);
    expect(blocked!.code).toBe("unfinished-push");
    expect(blocked!.message).toBe(`a push on ${DEVICE} did not finish (anomaly): its originals are in ${PUSH_DIR}/push/${e.pushId}/b under the push root; after checking them, run \`prime devices push ${DEVICE} --abort ${e.pushId}\``);
    expect(slept).toEqual([]);
    expect(r.through.calls.length - calls).toBe(1);
    expect(r.w.exists("site/c.txt")).toBe(false);
  });

  test("--abort with the resume file acknowledges it, keeps b/ and the resume file goes; the device takes pushes again and lists it as acknowledged", async () => {
    const r = rig();
    const e = await stopped(r);
    plantAnomaly(r, e.pushId!);
    const out = await abortDevicePush(r.deps, e.pushId!);
    expect(out).toMatchObject({ status: "acknowledged", backups: `${PUSH_DIR}/push/${e.pushId}/b` });
    const ackedAt = JSON.parse(readFileSync(stateFileOf(r.w.root, e.pushId!), "utf8")).acknowledgedAt as number;
    expect(out.pruneAfter).toBe(ackedAt + ACK_KEEP_MS);
    expect(r.stored()).toEqual([]);
    expect(readFileSync(join(pushDirOf(r.w.root, e.pushId!), "b", "b0"), "utf8")).toBe("the original");
    const again = await abortDevicePush(r.deps, e.pushId!);
    expect(again).toMatchObject({ status: "acknowledged", pruneAfter: out.pruneAfter });
    const res = await pushToDevice(r.deps, { src: r.src({ "c.txt": "C\n" }), dest: "site" });
    expect(res.status).toBe("applied");
    expect(res.unfinished).toEqual([{ pushId: e.pushId!, phase: "anomaly", backups: `${PUSH_DIR}/push/${e.pushId}/b`, items: 0, acknowledged: true }]);
  });

  test("--abort with no resume file works: the refusal names the device's key and the same caller key owns the push", async () => {
    const r = rig();
    const e = await stopped(r);
    plantAnomaly(r, e.pushId!);
    rmSync(join((r.deps as unknown as { storeDir: string }).storeDir, e.pushId + ".json"));
    const out = await abortDevicePush(r.deps, e.pushId!);
    expect(out.status).toBe("acknowledged");
    expect(out.backups).toBe(`${PUSH_DIR}/push/${e.pushId}/b`);
    expect((await pushToDevice(r.deps, { src: r.src({ "d.txt": "D\n" }), dest: "site" })).status).toBe("applied");
  });

  test("a push id the device does not hold is no-such-push, even with no resume file", async () => {
    const r = rig();
    const e = await abortDevicePush(r.deps, "N".repeat(22)).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("no-such-push");
  });
});

// ---- what a gateway can see and change ------------------------------------------------------------------------------------

pdescribe("a gateway between the caller and the device", () => {
  const FILES = { "plans/q3-budget-final.txt": "CONTENT-SAMPLE-alpha-0123456789-the-end", "deep-module/inner-handler.ts": "export const handler = () => 'beta-sample-9876543210-zzzz';" };
  const leaks = (wire: string[], files: Record<string, string>): string[] => {
    const text = wire.join("\n");
    const probes = new Set<string>();
    for (const [path, content] of Object.entries(files)) {
      probes.add(path);
      for (const seg of path.split("/")) if (seg.length >= 6) probes.add(seg);
      probes.add(sha256Hex(content));
      const bytes = Buffer.from(content);
      for (let i = 0; i + 16 <= bytes.length; i++) probes.add(bytes.subarray(i, i + 16).toString("latin1"));
    }
    return [...probes].filter((p) => text.includes(p));
  };

  test("the frames of a push hold no path and no 16 bytes of content, on success and on the error paths", async () => {
    const r = rig({ "site/plans/old-notes.txt": "something that was here before" });
    const src = r.src(FILES);
    expect((await pushToDevice(r.deps, { src, dest: "site", delete: true })).status).toBe("applied");
    // a conflict, a type conflict and a refusal of the device
    r.w.write("conflict/plans/q3-budget-final.txt", "x");
    const raced = r.src({ ...FILES });
    r.deps.hooks = { afterObject: () => r.w.write("site2/plans/q3-budget-final.txt", "changed behind its back") };
    r.w.write("site2/plans/q3-budget-final.txt", "first");
    await pushToDevice(r.deps, { src: raced, dest: "site2" }).catch(() => undefined);
    r.deps.hooks = undefined;
    r.w.write("site3/plans", "a file where a directory goes");
    await pushToDevice(r.deps, { src, dest: "site3" }).catch(() => undefined);
    expect(r.through.wire.length).toBeGreaterThan(20);
    expect(leaks(r.through.wire, FILES)).toEqual([]);
  });

  test("an answer altered on its way back is refused as unauthenticated: nothing is acted on", async () => {
    const r = rig({ "site/keep.txt": "k" });
    const before = r.w.tree();
    r.through.alter = (op, sc) => (op === "plan" ? { ...sc, sealed: flipMiddleByte(String(sc.sealed)) } : sc);
    const e = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n" }), dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("unauthenticated");
    expect(r.w.tree()).toEqual(before);
  });
});

// ---- the whole stack: GatewayClient with its reply check, a real code-mcp behind a gateway frame --------------------------------

const tunnels: TunnelDevice[] = [];
afterAll(() => {
  for (const t of tunnels) t.stop();
});

pdescribe("through the client and a real code-mcp", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.PRIME_DEVICE_KEYS;
  });

  async function stack(): Promise<{ d: TunnelDevice; deps: DevicePushDeps; stats: { strip: boolean; tamper: ((raw: string) => string) | undefined }; storeDir: string }> {
    const d = new TunnelDevice();
    tunnels.push(d);
    await d.start();
    const dir = mkdtempSync(join(tmpdir(), "dpush-stack-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    process.env.PRIME_DEVICE_KEYS = join(dir, "pins.json");
    const stats: { strip: boolean; tamper: ((raw: string) => string) | undefined } = { strip: false, tamper: undefined };
    // What the gateway does with a call: the raw body and the call signature go to the device in one frame; the reply and its signature come back.
    globalThis.fetch = (async (_url: string | URL, init?: RequestInit) => {
      const raw = String(init?.body);
      const callerSig = (init?.headers as Record<string, string>)[CALL_SIG_HEADER];
      const m = await d.frame({ request: JSON.parse(raw), raw: stats.tamper ? stats.tamper(raw) : raw, ...(callerSig ? { callerSig } : {}) });
      const text = typeof m.responseText === "string" ? m.responseText : JSON.stringify(m.response);
      const headers: Record<string, string> = {};
      if (typeof m.replySig === "string" && !stats.strip) headers[REPLY_SIG_HEADER] = m.replySig;
      return new Response(text, { headers });
    }) as unknown as typeof fetch;
    const gateway = "https://gw.test";
    await d.ping();
    // the key the device answers with is pinned, as `connect --expect-key` and a first signed call do
    checkDeviceKey(gateway, "laptop", Buffer.from(d.replySpub(), "base64url"));
    const client = new GatewayClient({ deviceId: "laptop", gateway, timeoutMs: 60_000 }, { signer: new CallSigner({ path: join(d.dir, "caller.pem") }), notice: () => undefined });
    const storeDir = join(dir, "store");
    return { d, stats, storeDir, deps: { deviceId: "laptop", gatewayOrigin: gateway, caller: new ClientDeviceCaller(client), callerKey: d.caller, storeDir, resolveSrc: (x: string) => x, waitMs: { initial: 5000, max: 5000 } } };
  }

  test("a push arrives with every reply signed by the pinned key and nothing readable on the wire; a reply the gateway strips the signature from is refused", async () => {
    const { d, deps, stats } = await stack();
    const dir = mkdtempSync(join(tmpdir(), "dpush-stack-src-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const FILES = { "plans/q3-budget-final.txt": "CONTENT-SAMPLE-alpha-0123456789-the-end", "deep-module/inner-handler.ts": "export const handler = () => 'beta-sample-9876543210-zzzz';" };
    writeTree(dir, FILES);
    const res = await pushToDevice(deps, { src: dir, dest: "site" });
    expect(res.status).toBe("applied");
    expect(readFileSync(join(d.root, "site", "plans", "q3-budget-final.txt"), "utf8")).toBe(FILES["plans/q3-budget-final.txt"]);
    const text = d.wire.join("\n");
    for (const probe of ["q3-budget-final", "inner-handler", sha256Hex(FILES["plans/q3-budget-final.txt"]), "CONTENT-SAMPLE-alpha"]) expect(text.includes(probe)).toBe(false);
    // the same push again, with the signatures stripped on the way back: nothing is believed
    stats.strip = true;
    writeFileSync(join(dir, "extra.txt"), "x\n");
    const e = await pushToDevice(deps, { src: dir, dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("unauthenticated");
    expect(existsSync(join(d.root, "site", "extra.txt"))).toBe(false);
  });

  test("an E2EE-wrapped prime.push call reaches the hidden push handler and its sealed answer opens", async () => {
    const { d } = await stack();
    await d.ping();
    const x = loadOrCreateX25519KeyFile(join(d.stateDir, "device-x25519.pem"));
    const inner = JSON.stringify({
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: { name: "prime.push", arguments: { v: 1, op: "hello", pushId: randomBytes(16).toString("base64url"), epk: randomBytes(32).toString("base64url"), waitMs: 0 } },
    });
    const sealed = sealE2eeRequest({ deviceId: "laptop", deviceX25519: x.publicB64u, clientKeyId: d.caller.keyId, requestText: inner });
    const sig = signCall(d.caller, "device:laptop", sealed.envelopeText);
    const reply = await d.frame({ e2ee: sealed.envelopeText, callerSig: sig });
    expect(typeof reply.responseText).toBe("string");
    const nonce = sig.split(".")[3]!;
    const pub = verifyReplySig(reply.replySig, nonce, sealed.envelopeText, reply.responseText);
    expect(pub?.toString("base64url")).toBe(d.replySpub());
    const opened = JSON.parse(openE2eeResponse(sealed, reply.responseText)) as { result?: { structuredContent?: { v?: number; status?: string } }; error?: unknown };
    expect(opened.error).toBeUndefined();
    expect(opened.result?.structuredContent?.v).toBe(1);
    expect(typeof opened.result?.structuredContent?.status).toBe("string");
  });

  test("a call the gateway alters after it was signed is refused by the device, and the root is as it was", async () => {
    const { d, deps, stats } = await stack();
    const dir = mkdtempSync(join(tmpdir(), "dpush-stack-src-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeTree(dir, { "a.txt": "A\n" });
    stats.tamper = (raw) => raw.replace('"op":"plan"', '"op":"plan" ');
    const e = await pushToDevice(deps, { src: dir, dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e).toBeInstanceOf(PushError);
    expect(["not-a-caller", "unauthenticated"]).toContain(e!.code);
    expect(existsSync(join(d.root, "site"))).toBe(false);
  });
});

/** The call runs on the device, which acts on it, and then the answer is lost: the transport fails after the device did what it was asked. */
class Lossy extends Through {
  lose?: (op: string, n: number) => boolean;
  private readonly counts = new Map<string, number>();
  async call(args: Record<string, unknown>): Promise<DeviceCallResult> {
    const out = await super.call(args);
    const op = String(args.op);
    const n = (this.counts.get(op) ?? 0) + 1;
    this.counts.set(op, n);
    if (this.lose?.(op, n)) throw new NetworkError("cannot reach the gateway: read ECONNRESET (after the device answered)");
    return out;
  }
}

function lossyRig(files: Record<string, string> = {}) {
  const r = rig(files);
  const l = new Lossy(r.w);
  r.deps.caller = l;
  return { ...r, l };
}

const opsOf = (l: Through): string[] => l.calls.map((c) => String(c.op));

// Every call the caller makes again after a lost answer meets the real device (and its worker): what §4.7 says of a repeat is what happens.
pdescribe("the answer is lost after the device acted", () => {
  for (const op of ["hello", "plan", "apply"]) {
    test(`${op}: asked again, the device answers what it did, and the push ends applied once`, async () => {
      const r = lossyRig();
      r.l.lose = (o, n) => o === op && n === 1;
      const big = randomBytes(800_000);
      const res = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n", "b.bin": big }), dest: "site" });
      expect(res.status).toBe("applied");
      expect(opsOf(r.l).filter((o) => o === op).length).toBeGreaterThanOrEqual(2);
      expect(r.w.read("site/a.txt")).toBe("A\n");
      expect(readFileSync(r.w.abs("site/b.bin")).equals(big)).toBe(true);
      expect(r.stored()).toEqual([]);
    });
  }

  test("put: every other slice is answered and lost; the device answers ok for what it holds, and nothing is counted twice", async () => {
    const r = lossyRig();
    r.l.lose = (o, n) => o === "put" && n % 2 === 1;
    const big = randomBytes(2_000_000);
    const res = await pushToDevice(r.deps, { src: r.src({ "b.bin": big }), dest: "site" });
    expect(res.status).toBe("applied");
    expect(readFileSync(r.w.abs("site/b.bin")).equals(big)).toBe(true);
    expect(res.timing.failedAttempts).toBeGreaterThan(0);
    // the bytes that were sent are the bytes of the objects, once
    const objects = new Map<string, number>();
    for (const c of r.l.calls) if (c.op === "put") objects.set(String(c.name), Number(c.total));
    expect(res.bytes.sent).toBe([...objects.values()].reduce((a, b) => a + b, 0));
  });

  test("apply answered and lost, then the status polls reset for a while: still applied once", async () => {
    const r = lossyRig();
    r.l.lose = (o, n) => (o === "apply" && n === 1) || (o === "status" && n <= 3);
    const res = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n" }), dest: "site" });
    expect(res.status).toBe("applied");
    expect(r.w.read("site/a.txt")).toBe("A\n");
  });

  test("abort (a dry run letting its push go): answered and lost, the dry run is not failed by it", async () => {
    const r = lossyRig();
    r.l.lose = (o, n) => o === "abort" && n === 1;
    const res = await pushToDevice(r.deps, { src: r.src({ "a.txt": "A\n" }), dest: "site", dryRun: true });
    expect(res.status).toBe("dry-run");
    expect(opsOf(r.l).filter((o) => o === "abort").length).toBe(2);
  });

  test("--abort answered and lost: asked again, the device says aborted again", async () => {
    const r = lossyRig();
    r.l.lose = (o, n) => o === "put" && n >= 2;
    const e = await pushToDevice(r.deps, { src: r.src({ "b.bin": randomBytes(2_000_000) }), dest: "site" }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("network");
    r.l.lose = undefined;
    // (the abort that is lost and made again is the second one of the run)
    let seen = 0;
    r.l.lose = (o) => o === "abort" && ++seen === 1;
    const done = await abortDevicePush(r.deps, e!.pushId!);
    expect(done.status).toBe("aborted");
    expect(seen).toBe(2);
    expect(r.stored()).toEqual([]);
  });
});
