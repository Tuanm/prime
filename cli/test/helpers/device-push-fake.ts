// A device for the caller of a push to talk to: it holds a file map under a root, a push key and a reply key, and speaks the `prime.push` wire (hello, plan,
// put, apply, status, abort) with the real envelopes, chunks, manifests and sealed answers of src/push/. What is fake is the file system (a map), the
// worker child (the plan and the apply run inline) and the gateway (a function call). Each frame is recorded as the gateway would see it.

import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { McpError } from "../../src/errors.ts";
import { loadOrCreateCallerKey, keyIdOf as callerKeyIdOf, type CallerKey } from "../../src/caller-key.ts";
import type { DeviceCallResult, DevicePushCaller, DevicePushDeps } from "../../src/device-push.ts";
import { keyIdOf } from "../../src/fleet-crypto.ts";
import { secretPathReason } from "../../src/fleet-secrets.ts";
import { sealAnswer, type AnswerBinding } from "../../src/push/answer.ts";
import { decodeChunk, type DeviceScope } from "../../src/push/chunk.ts";
import { openEnvelope } from "../../src/push/envelope.ts";
import { LIMITS, decodePlan, openManifestDoc, sha256Hex, type DevicePlanAnswer, type Manifest, type Plan } from "../../src/push/format.ts";
import { generateX25519Pair, x25519PublicOf } from "../../src/push/hpke.ts";

export const DEVICE = "acme-dev";
export const ROOT = "/root/work";
export const GW = "http://fake";

export const sha = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");

interface Obj {
  total: number;
  parts: Buffer[];
  have: number;
}

interface Push {
  pushId: string;
  keyId: string;
  epk: string;
  phase: "open" | "planned" | "applying" | "done" | "rolled-back" | "aborted" | "anomaly" | "acknowledged";
  objects: Map<string, Obj>;
  plan?: Plan;
  planSha?: string;
  result?: Record<string, unknown>;
  runningPolls: number;
}

export interface FakeOptions {
  files?: Record<string, string | Buffer>;
  /** Paths whose size is over the device's `fileBytes`: they are not hashed (verdict `limits`, delete sha null). */
  big?: string[];
  /** How many status polls say `running` after an apply (and the apply itself answers `running`). */
  runningPolls?: number;
  /** The hello's `unfinished`. */
  unfinished?: Array<{ pushId: string; phase: string; backups: string; items: number }>;
}

export interface Frame {
  op: string;
  /** The arguments exactly as they crossed the gateway. */
  args: Record<string, unknown>;
  /** The structured reply exactly as it crossed the gateway. */
  reply: Record<string, unknown>;
}

export class FakeDevice {
  readonly files = new Map<string, Buffer>();
  readonly big: Set<string>;
  readonly pushSecret: Buffer;
  readonly pushKey: string;
  readonly keyId: string;
  readonly replyKeys = generateKeyPairSync("ed25519");
  readonly pushes = new Map<string, Push>();
  readonly frames: Frame[] = [];
  readonly ops: string[] = [];
  /** Every put as `[name, offset, length]`, in arrival order. */
  readonly puts: Array<{ name: string; offset: number; length: number }> = [];
  applies = 0;
  runningPolls: number;
  /** The first `n` hellos answer `busy` (another push holds the root). */
  busyHellos = 0;
  /** The first `n` aborts answer `busy`, sealed as the device seals any answer. */
  busyAborts = 0;
  /** With a busy hello: the time the device says is left before it frees the root of an idle push. */
  busyTakeoverInMs: number | undefined = undefined;
  /** Change the body of the hello answer (a device that lies). */
  tweakHello: ((body: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** The first apply finds one object missing (the caller must send it again). */
  dropOnce = false;
  unfinished: NonNullable<FakeOptions["unfinished"]>;
  /** A push in phase `anomaly` blocks every hello with `unfinished-push` until it is acknowledged. */
  blocked: Array<{ pushId: string; phase: string; backups: string; items: number }> = [];
  /** How the device words the answer that a push did not finish: `busy` with no time to wait, or `unfinished-push`. */
  blockedAs: "busy" | "unfinished-push" = "unfinished-push";
  /** Paths (relative to dest) that are inside a repository below dest: their verdict is `nested-repo`. */
  nested = new Set<string>();
  /** Whether the answer that a push did not finish names the device's push key (so that a caller with no record of the push can still abort it). */
  namesKey = true;
  /** What the plan answer says it holds under dest (a lie, when set). */
  heldOverride: number | undefined;
  /** The plan answer lists an object that is held in part, with how much of it is held. */
  partialHave = false;
  /** The next apply is rolled back, with originals it could not put back. */
  keptOnApply = false;
  /** The next apply is rolled back with nothing left behind. */
  rolledBackOnApply = false;
  /** The code the device gives a rollback. */
  rollbackCode = "interrupted";
  kept = false;
  /** The next apply finds the root changing under it. */
  anomalyOnApply = false;
  /** The next abort of a push that stopped on an anomaly finds another one (it is not acknowledged). */
  anomalyOnAbort = false;

  constructor(
    readonly allowed: CallerKey,
    opts: FakeOptions = {},
    /** Replace the device's push key (a re-keyed device). */
    secret?: Buffer,
  ) {
    for (const [p, c] of Object.entries(opts.files ?? {})) this.files.set(p, Buffer.from(c));
    this.big = new Set(opts.big ?? []);
    this.runningPolls = opts.runningPolls ?? 0;
    this.unfinished = opts.unfinished ?? [];
    this.pushSecret = secret ?? generateX25519Pair().secret;
    this.pushKey = Buffer.from(x25519PublicOf(this.pushSecret)).toString("base64");
    this.keyId = keyIdOf(this.pushKey);
  }

  get replySpub(): Buffer {
    return Buffer.from(this.replyKeys.publicKey.export({ format: "jwk" }).x!, "base64url");
  }

  list(): string[] {
    return [...this.files.keys()].sort();
  }

  read(path: string): string | undefined {
    return this.files.get(path)?.toString();
  }

  private scope(): DeviceScope {
    return { kind: "device", deviceId: DEVICE, keyId: this.keyId };
  }

  // ---- the wire ------------------------------------------------------------------------------------------------------------

  /** One call, as the device answers it. `callerKeyId` is the key the call was signed with. */
  handle(args: Record<string, unknown>, nonce: string, callerKeyId = this.allowed.keyId): DeviceCallResult {
    const op = String(args.op);
    this.ops.push(op);
    const replyKey: KeyObject = this.replyKeys.privateKey;
    let structured: Record<string, unknown>;
    if (callerKeyId !== this.allowed.keyId) throw new Error("not-a-caller");
    if (op === "put") structured = this.put(args);
    else {
      const pushId = String(args.pushId);
      let p = this.pushes.get(pushId);
      let body: { status: string; code?: string | null; [k: string]: unknown };
      if (op === "hello") {
        const fresh = !p;
        if (!p) {
          p = { pushId, keyId: callerKeyId, epk: String(args.epk), phase: "open", objects: new Map(), runningPolls: 0 };
          this.pushes.set(pushId, p);
        }
        if (this.blocked.length > 0) {
          if (fresh) this.pushes.delete(pushId);
          {
            const named = this.namesKey ? { pushKey: this.pushKey, keyId: this.keyId } : {};
            body = this.blockedAs === "busy" ? { status: "refused", code: "busy", retryAfterMs: null, unfinished: this.blocked, ...named } : { status: "busy", code: "unfinished-push", retryAfterMs: null, unfinished: this.blocked, ...named };
          }
        } else if (this.busyHellos > 0) {
          this.busyHellos--;
          this.pushes.delete(pushId);
          body = { status: "refused", code: "busy", retryAfterMs: 5000, ...(this.busyTakeoverInMs !== undefined ? { takeoverInMs: this.busyTakeoverInMs } : {}) };
        } else
        body = { status: "ready", code: null, deviceId: DEVICE, pushKey: this.pushKey, keyId: this.keyId, root: ROOT, caps: ["push-dev1"], limits: { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes, putBytes: 655_360 }, free: 10 ** 12, unfinished: this.unfinished };
        if (this.tweakHello && body.status === "ready") body = this.tweakHello(body) as typeof body;
      } else if (!p) body = { status: "refused", code: "unknown-push" };
      else if (op === "plan") body = this.plan(p, args);
      else if (op === "apply") body = this.apply(p, args);
      else if (op === "status") body = this.status(p);
      else if (op === "abort" && this.busyAborts > 0) {
        this.busyAborts--;
        body = { status: "refused", code: "busy", retryAfterMs: 5000 };
      } else if (op === "abort") body = this.abort(p);
      else body = { status: "refused", code: "bad-doc" };
      const binding: AnswerBinding = { scope: { kind: "device", deviceId: DEVICE, keyId: op === "hello" ? "" : this.keyId }, pushId, op: op as never, member: DEVICE, callNonce: nonce };
      const sealed = sealAnswer(binding, String(args.epk), { v: 1, pushId, member: DEVICE, ...body, code: body.code ?? null }, replyKey);
      structured = { v: 1, status: body.status, code: body.code ?? null, seq: null, sealed: sealed.sealed };
    }
    this.frames.push({ op, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown>, reply: JSON.parse(JSON.stringify(structured)) as Record<string, unknown> });
    return { structured, nonce, replyKey: this.replySpub };
  }

  private put(args: Record<string, unknown>): Record<string, unknown> {
    const p = this.pushes.get(String(args.pushId));
    const reply = (status: string, code: string | null, have: number): Record<string, unknown> => ({ v: 1, status, code, have });
    if (!p || (p.phase !== "open" && p.phase !== "planned")) return reply("refused", p ? "busy" : "unknown-push", 0);
    const name = String(args.name);
    const offset = args.offset as number;
    const total = args.total as number;
    const data = Buffer.from(String(args.data), "base64url");
    let o = p.objects.get(name);
    if (o && o.total !== total) return reply("refused", "bad-doc", o.have);
    if (o && offset + data.length <= o.have) return reply("ok", null, o.have);
    const have = o?.have ?? 0;
    if (offset !== have) return reply("gap", null, have);
    o ??= { total, parts: [], have: 0 };
    o.parts.push(data);
    o.have += data.length;
    p.objects.set(name, o);
    this.puts.push({ name, offset, length: data.length });
    if (o.have === total && name.startsWith("d-") && sha(Buffer.concat(o.parts)) !== name.slice(2)) {
      p.objects.delete(name);
      return reply("refused", "chunk-corrupt", 0);
    }
    return reply("ok", null, o.have);
  }

  private docBytes(p: Push, doc: { inline?: string; ref?: string }): Buffer {
    if (doc.inline !== undefined) return Buffer.from(doc.inline, "base64url");
    const o = p.objects.get(String(doc.ref))!;
    return Buffer.concat(o.parts);
  }

  private under(dest: string): string[] {
    const prefix = dest === "" ? "" : dest + "/";
    return this.list().filter((f) => f.startsWith(prefix));
  }

  private plan(p: Push, args: Record<string, unknown>): { status: string; code?: string | null; [k: string]: unknown } {
    const scope = this.scope();
    const docBytes = this.docBytes(p, args.doc as { inline?: string; ref?: string });
    const sha1 = sha256Hex(docBytes);
    let plan: Plan;
    try {
      plan = decodePlan(openEnvelope(docBytes, { kind: "plan", pushId: p.pushId, scope, secrets: [this.pushSecret] }).docBytes, scope);
    } catch {
      return { status: "refused", code: "bad-doc" };
    }
    if (callerKeyIdOf(Buffer.from(plan.callerSpub, "base64url")) !== p.keyId) return { status: "refused", code: "not-a-caller" };
    p.plan = plan;
    p.planSha = sha1;
    p.phase = "planned";
    const at = (e: { path: string }): string => (plan.dest === "" ? "" : plan.dest + "/") + e.path;
    const verdicts: DevicePlanAnswer["verdicts"] = plan.entries.map((e, i) => {
      const path = at(e);
      if (this.under(path).some((f) => f !== path)) return [i, "type-conflict", null];
      if (this.nested.has(e.path)) return [i, "nested-repo", null];
      const cur = this.files.get(path);
      if (cur === undefined) return [i, "new", null];
      if (this.big.has(path)) return [i, "limits", null];
      return sha(cur) === e.sha256 ? [i, "same", sha(cur)] : [i, "changed", sha(cur)];
    });
    const wanted = new Set(plan.entries.map(at));
    const deletes: Array<[string, string | null]> = [];
    let keptSecret = 0;
    if (plan.delete) {
      for (const f of this.under(plan.dest)) {
        if (wanted.has(f) || f.startsWith(".prime-push")) continue;
        const rel = plan.dest === "" ? f : f.slice(plan.dest.length + 1);
        if (secretPathReason(f) !== null && !plan.force) {
          keptSecret++;
          continue;
        }
        deletes.push([rel, this.big.has(f) ? null : sha(this.files.get(f)!)]);
      }
    }
    const have: Array<[string, number]> = [...p.objects].filter(([, o]) => this.partialHave ? o.have > 0 : o.have === o.total).map(([n, o]): [string, number] => [n, o.have]);
    const kind = plan.dest === "" ? "dir" : this.files.has(plan.dest) ? "file" : this.under(plan.dest).length > 0 ? "dir" : null;
    return { status: "planned", code: null, dest: { kind }, verdicts, deletes, keptSecret, held: this.heldOverride ?? this.under(plan.dest).length, have, limits: { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes, putBytes: 655_360 }, free: 10 ** 12 };
  }

  private apply(p: Push, args: Record<string, unknown>): { status: string; code?: string | null; [k: string]: unknown } {
    if (p.phase === "applying") return this.status(p);
    if (p.phase === "done" || p.phase === "rolled-back") return this.terminal(p);
    if (p.phase !== "planned" || !p.plan) return { status: "refused", code: "bad-doc" };
    const scope = this.scope();
    let manifest: Manifest;
    try {
      manifest = openManifestDoc(openEnvelope(this.docBytes(p, args.doc as { inline?: string; ref?: string }), { kind: "manifest", pushId: p.pushId, scope, secrets: [this.pushSecret] }).docBytes, scope).manifest;
    } catch {
      return { status: "refused", code: "bad-doc" };
    }
    if (callerKeyIdOf(Buffer.from(manifest.callerSpub, "base64url")) !== p.keyId) return { status: "refused", code: "not-a-caller" };
    if (this.anomalyOnApply) {
      this.anomalyOnApply = false;
      p.phase = "anomaly";
      const backups = `.prime-push/push/${p.pushId}/b`;
      this.blocked.push({ pushId: p.pushId, phase: "anomaly", backups, items: 2 });
      return { status: "refused", code: "host-write-anomaly", backups };
    }
    if (this.keptOnApply) {
      this.keptOnApply = false;
      p.phase = "rolled-back";
      this.kept = true;
      return { status: "rolled-back", code: this.rollbackCode, backups: `.prime-push/push/${p.pushId}/b`, kept: ["a.txt", "dir/b.txt"] };
    }
    if (this.rolledBackOnApply) {
      this.rolledBackOnApply = false;
      p.phase = "rolled-back";
      return { status: "rolled-back", code: this.rollbackCode };
    }
    if (this.dropOnce) {
      this.dropOnce = false;
      const first = [...p.objects.keys()].find((n) => n.startsWith("c-"));
      if (first) p.objects.delete(first);
    }
    // The objects.
    const missing: string[] = [];
    const corrupt: string[] = [];
    const plain = new Map<string, Buffer>();
    for (const row of manifest.chunks) {
      const name = "c-" + row.objectId;
      const o = p.objects.get(name);
      if (!o || o.have !== o.total) {
        missing.push(name);
        continue;
      }
      try {
        plain.set(row.objectId, decodeChunk({ object: Buffer.concat(o.parts), objectId: row.objectId, codec: row.codec, chunkKey: Buffer.from(row.chunkKey, "base64url"), plainLen: row.plainLen, plainSha256: row.plainSha256, cipherSha256: row.cipherSha256 }));
      } catch {
        corrupt.push(name);
        p.objects.delete(name);
      }
    }
    if (missing.length > 0) return { status: "refused", code: "chunk-missing", missing };
    if (corrupt.length > 0) return { status: "refused", code: "chunk-corrupt", names: corrupt };
    const at = (path: string): string => (manifest.dest === "" ? "" : manifest.dest + "/") + path;
    const conflicts: string[] = [];
    const writes = new Map<string, Buffer>();
    for (const e of manifest.entries) {
      const path = at(e.path);
      const cur = this.files.get(path);
      if (e.ifMatch !== null && (e.ifMatch === "" ? cur !== undefined : cur === undefined || sha(cur) !== e.ifMatch)) conflicts.push(path);
      if (e.kind === "l") writes.set(path, Buffer.from(e.target ?? ""));
      else {
        const parts = (e.parts ?? []).map(([i, offset, length]) => plain.get(manifest.chunks[i]!.objectId)!.subarray(offset, offset + length));
        writes.set(path, Buffer.concat(parts));
      }
    }
    for (const d of manifest.deletes) {
      const path = at(d.path);
      const cur = this.files.get(path);
      if (d.ifMatch !== null && (cur === undefined || sha(cur) !== d.ifMatch)) conflicts.push(path);
    }
    if (conflicts.length > 0) return { status: "refused", code: "conflict", paths: conflicts };
    for (const [path, c] of writes) this.files.set(path, c);
    for (const d of manifest.deletes) this.files.delete(at(d.path));
    this.applies++;
    p.result = { files: { written: writes.size, deleted: manifest.deletes.length, unchanged: 0 }, rootHash: manifest.rootHash.slice(0, 32), dirsRemoved: 0 };
    p.objects.clear();
    if (this.runningPolls > 0) {
      p.phase = "applying";
      p.runningPolls = this.runningPolls;
      return { status: "running", code: null, phase: "writing", done: 0, total: writes.size };
    }
    p.phase = "done";
    return this.terminal(p);
  }

  private terminal(p: Push): { status: string; code?: string | null; [k: string]: unknown } {
    if (p.phase === "done") return { status: "applied", code: null, ...(p.result as object) };
    if (p.phase === "aborted") return { status: "aborted", code: null };
    return { status: "refused", code: "interrupted" };
  }

  private status(p: Push): { status: string; code?: string | null; [k: string]: unknown } {
    if (p.phase === "applying") {
      if (--p.runningPolls > 0) return { status: "running", code: null, phase: "writing", done: 1, total: 2 };
      p.phase = "done";
    }
    if (p.phase === "planned" && p.plan) return { status: "open", code: null };
    if (p.phase === "open") return { status: "open", code: null };
    return this.terminal(p);
  }

  private abort(p: Push): { status: string; code?: string | null; [k: string]: unknown } {
    if (p.phase === "anomaly") {
      const held = this.blocked.find((b) => b.pushId === p.pushId);
      if (this.anomalyOnAbort) {
        this.anomalyOnAbort = false;
        return { status: "anomaly", code: null, backups: held?.backups ?? "" };
      }
      this.blocked = this.blocked.filter((b) => b.pushId !== p.pushId);
      p.phase = "acknowledged";
      return { status: "acknowledged", code: null, backups: held?.backups ?? "", pruneAfter: "7 days" };
    }
    if (p.phase === "acknowledged") return { status: "acknowledged", code: null, backups: `.prime-push/push/${p.pushId}/b`, pruneAfter: "7 days" };
    if (p.phase === "rolled-back" && this.kept) {
      p.phase = "acknowledged";
      return { status: "acknowledged", code: null, backups: `.prime-push/push/${p.pushId}/b`, pruneAfter: "7 days" };
    }
    if (p.phase === "done") return this.terminal(p);
    if (p.phase === "applying") return { status: "running", code: null, phase: "writing", done: 0, total: 0 };
    p.phase = "aborted";
    p.objects.clear();
    return { status: "aborted", code: null };
  }
}

// ---- the caller's side of the world ----------------------------------------------------------------------------------------

export interface Meddle {
  /** Make the call fail (the transport, the gateway, a clear refusal). */
  fail?: (op: string, args: Record<string, unknown>, n: number) => Error | undefined;
  /** Lose the answer: the device has acted on the call (it ran against the device), and then the transport fails. */
  lose?: (op: string, args: Record<string, unknown>, n: number) => Error | undefined;
  /** Change what the device answered (the gateway's hand), before the caller sees it. */
  answer?: (op: string, result: DeviceCallResult, args: Record<string, unknown>) => DeviceCallResult;
}

export class FakeCaller implements DevicePushCaller {
  calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  /** How many calls are being answered at once, and the most there were. */
  inflight = 0;
  maxInflight = 0;
  /** How long a call takes on the wire. */
  delayMs = 3;
  constructor(
    readonly device: FakeDevice,
    public meddle: Meddle = {},
    private readonly callerKeyId?: string,
  ) {}

  async call(args: Record<string, unknown>): Promise<DeviceCallResult> {
    const op = String(args.op);
    this.calls.push({ op, args });
    this.inflight++;
    this.maxInflight = Math.max(this.maxInflight, this.inflight);
    try {
      // A little time on the wire, so that calls made at once overlap.
      await new Promise((r) => setTimeout(r, this.delayMs));
      const failure = this.meddle.fail?.(op, args, this.calls.length);
      if (failure) throw failure;
      let out: DeviceCallResult;
      try {
        out = this.device.handle(args, randomBytes(16).toString("base64url"), this.callerKeyId);
      } catch (err) {
        if ((err as { message?: string }).message === "not-a-caller") throw new McpError(-32001, "not-a-caller", { reason: "invalid" });
        throw err;
      }
      const lost = this.meddle.lose?.(op, args, this.calls.length);
      if (lost) throw lost;
      return this.meddle.answer ? this.meddle.answer(op, out, args) : out;
    } finally {
      this.inflight--;
    }
  }
}

export interface CallerWorld {
  deps: DevicePushDeps;
  device: FakeDevice;
  caller: FakeCaller;
  storeDir: string;
  srcRoot: string;
  notes: string[];
  src(rel: string, files: Record<string, string | Buffer>): string;
  cleanup(): void;
  /** A clock the tests move: `sleep` advances it. */
  clock: { now: number; slept: number[] };
}

/** A `DevicePushDeps` wired to a `FakeDevice`. */
export function callerWorld(opts: FakeOptions = {}, over: Partial<DevicePushDeps> = {}): CallerWorld {
  const dir = mkdtempSync(join(tmpdir(), "dpush-caller-"));
  const storeDir = join(dir, "push-store");
  const srcRoot = join(dir, "src");
  mkdirSync(srcRoot, { recursive: true });
  const callerKey = loadOrCreateCallerKey(join(dir, "caller.pem"));
  const device = new FakeDevice(callerKey, opts);
  const caller = new FakeCaller(device);
  const clock = { now: Date.now(), slept: [] as number[] };
  const notes: string[] = [];
  const deps: DevicePushDeps = {
    deviceId: DEVICE,
    gatewayOrigin: GW,
    caller,
    callerKey,
    storeDir,
    resolveSrc: (s) => s,
    note: (t) => notes.push(t),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.slept.push(ms);
      clock.now += ms;
    },
    waitMs: { initial: 1000, max: 1000 },
    ...over,
  };
  return {
    deps,
    device,
    caller,
    storeDir,
    srcRoot,
    notes,
    clock,
    src(rel, files) {
      const root = join(srcRoot, rel);
      for (const [p, c] of Object.entries(files)) {
        const abs = join(root, p);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, c);
      }
      mkdirSync(root, { recursive: true });
      return root;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export { chmodSync, symlinkSync };
