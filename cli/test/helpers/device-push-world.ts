// A device with a push root, and a caller that builds real pushes with the primitives in src/push/: `DevicePush` (the code-mcp side) with the worker child
// run for real (`bun src/device-push-worker.ts`, the test hook), real envelopes, chunks, signatures and sealed answers. Nothing in the engine is mocked.

import { describe } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, lstatSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DevicePush, PUT_BYTES, type DevicePushOptions } from "../../src/device-push-serve.ts";
import { loadOrCreateCallerKey, type CallerKey } from "../../src/caller-key.ts";
import { type AnswerBody, newEpk, newPushId, openAnswer, type Epk } from "../../src/push/answer.ts";
import { encodeChunk, type DeviceScope } from "../../src/push/chunk.ts";
import { sealEnvelope } from "../../src/push/envelope.ts";
import {
  type ChunkRow,
  type DevicePlanAnswer,
  type Manifest,
  type ManifestEntry,
  type Plan,
  type PlanEntry,
  ZERO_ROSTER_HASH,
  checkDevicePlanAnswer,
  computeRootHash,
  encodePlan,
  sha256Hex,
  signManifest,
} from "../../src/push/format.ts";

export const DEVICE = "acme-dev";
export const WORKER_CMD = [process.execPath, "src/device-push-worker.ts"];

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Reply {
  /** The JSON-RPC response as it would cross the tunnel. */
  raw: unknown;
  status?: string;
  code?: string | null;
  have?: number;
  /** The signed and opened body, when the answer was sealed. */
  body?: AnswerBody & Record<string, any>;
  /** A clear JSON-RPC error. */
  rpc?: { code: number; message: string; data?: any };
}

export interface SendOptions {
  key: CallerKey;
  keyId?: string | undefined;
  fleet?: boolean;
  nonce?: string | undefined;
  noKey?: boolean;
  /** Change the body after it was signed (a gateway that alters a frame). */
  tamper?: (raw: string) => string;
}

/** What a caller talks to: the device in this process, or a real code-mcp behind a gateway. */
export interface Device {
  readonly deviceId: string;
  /** The reply key (b64url raw): the one answers are opened with. */
  replySpub(): string;
  /** Send one call as the tunnel hands it over, signed by `key` unless `noKey`. */
  send(request: unknown, opts: SendOptions): Promise<{ response: any; nonce: string }>;
}

export interface WorldOptions extends Partial<DevicePushOptions> {
  /** Files to put in the root before anything. */
  files?: Record<string, string | Buffer>;
}

export class World implements Device {
  readonly deviceId = DEVICE;
  readonly dir = mkdtempSync(join(tmpdir(), "dpush-"));
  readonly home = join(this.dir, "home");
  readonly root = join(this.dir, "root");
  readonly stateDir = join(this.dir, "cfg", "caller-auth");
  readonly callersFile = join(this.dir, "cfg", "callers.json");
  readonly logs: string[] = [];
  readonly replyKeyPair = generateKeyPairSync("ed25519");
  readonly caller: CallerKey;
  push!: DevicePush;
  private readonly options: WorldOptions;

  constructor(options: WorldOptions = {}) {
    this.options = options;
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.root, { recursive: true });
    mkdirSync(dirname(this.callersFile), { recursive: true });
    this.caller = loadOrCreateCallerKey(join(this.dir, "caller.pem"));
    for (const [path, content] of Object.entries(options.files ?? {})) this.write(path, content);
    this.start();
  }

  /** (Re)start the device: a new code-mcp over the same root and state. */
  start(extra: Partial<DevicePushOptions> = {}): DevicePush {
    this.push?.close();
    this.push = new DevicePush({
      deviceId: DEVICE,
      root: this.root,
      callersFile: this.callersFile,
      stateDir: this.stateDir,
      home: this.home,
      configDir: join(this.dir, "cfg"),
      replyKey: () => this.replyKeyPair.privateKey as KeyObject,
      log: (t) => this.logs.push(t),
      env: { ...process.env, NODE_ENV: "test", ...(this.options.env ?? {}) },
      workerCmd: WORKER_CMD,
      foldsCase: false,
      ...this.options,
      ...extra,
    });
    return this.push;
  }

  replySpub(): string {
    const der = this.replyKeyPair.publicKey.export({ format: "der", type: "spki" });
    return Buffer.from(der.subarray(der.length - 32)).toString("base64url");
  }

  async send(request: unknown, opts: SendOptions): Promise<{ response: any; nonce: string }> {
    const nonce = opts.nonce ?? randomBytes(16).toString("base64url");
    const response = await this.push.handle({
      request,
      ...(opts.noKey ? {} : { keyId: opts.keyId ?? opts.key.keyId }),
      ...(opts.fleet ? { fleet: true } : {}),
      nonce,
    });
    return { response, nonce };
  }

  abs(path: string): string {
    return join(this.root, ...path.split("/"));
  }

  write(path: string, content: string | Buffer): void {
    mkdirSync(dirname(this.abs(path)), { recursive: true });
    writeFileSync(this.abs(path), content);
  }

  read(path: string): string {
    return readFileSync(this.abs(path), "utf8");
  }

  exists(path: string): boolean {
    try {
      lstatSync(this.abs(path));
      return true;
    } catch {
      return false;
    }
  }

  link(path: string, target: string): void {
    mkdirSync(dirname(this.abs(path)), { recursive: true });
    symlinkSync(target, this.abs(path));
  }

  /** The files under the root (not `.prime-push`) as path → sha256, links as `-> target`. */
  tree(sub = ""): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (rel: string): void => {
      for (const name of readdirSync(this.abs(rel || "."), { withFileTypes: true })) {
        if (rel === "" && name.name === ".prime-push") continue;
        const r = rel === "" ? name.name : rel + "/" + name.name;
        if (name.isDirectory()) walk(r);
        else if (name.isSymbolicLink()) out[r] = "-> " + readlinkSafe(this.abs(r));
        else out[r] = sha256Hex(readFileSync(this.abs(r)));
      }
    };
    if (existsSync(this.abs(sub || "."))) walk(sub);
    return out;
  }

  /** A caller of the device: its own push id and epk. */
  client(callerKey: CallerKey = this.caller): Client {
    return new Client(this, this, callerKey);
  }

  /** Stops the device and removes its directory, after what a worker that ended still had to do has been done there. */
  async cleanup(): Promise<void> {
    this.push.close();
    await this.push.settled();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

function readlinkSafe(path: string): string {
  return require("node:fs").readlinkSync(path);
}

export interface PushFiles {
  [path: string]: string | Buffer | { link: string };
}

export interface PlanOptions {
  dest?: string;
  delete?: boolean;
  force?: boolean;
  /** Entries to leave out of the plan after the files are listed (a bad-actor caller). */
  mutatePlan?: (plan: Plan) => void;
  srcKind?: "file" | "dir";
}

interface Built {
  plan: Plan;
  planEnvelope: Buffer;
  files: PushFiles;
}

let counter = 0;

/** What a caller keeps for one push. */
export class Client {
  pushId = newPushId();
  epk: Epk = newEpk();
  pushKey = "";
  pushKeyId = "";
  /** The 32-byte secret K that names and keys the chunks. */
  readonly secret = randomBytes(32);
  last?: Built;
  answer?: DevicePlanAnswer;
  objects = new Map<string, Buffer>();
  chunkRows: ChunkRow[] = [];
  /** Every request (as sent) and response (as received): what the gateway sees. */
  readonly frames: Array<{ request: unknown; response: unknown }> = [];

  constructor(
    readonly world: World | undefined,
    readonly device: Device,
    readonly key: CallerKey,
  ) {}

  get scope(): DeviceScope {
    return { kind: "device", deviceId: this.device.deviceId, keyId: this.pushKeyId };
  }

  /** A call as the tunnel handler hands it to `DevicePush.handle`. */
  async raw(args: Record<string, unknown>, opts: Omit<SendOptions, "key"> = {}): Promise<{ response: any; nonce: string }> {
    const request = { jsonrpc: "2.0", id: ++counter, method: "tools/call", params: { name: "prime.push", arguments: { v: 1, pushId: this.pushId, epk: this.epk.publicB64u, ...args } } };
    const sent = await this.device.send(request, { key: this.key, ...opts });
    this.frames.push({ request, response: sent.response });
    return sent;
  }

  /** A call, with a sealed answer opened (and checked) the way the caller will. */
  async call(op: string, args: Record<string, unknown> = {}, opts: Parameters<Client["raw"]>[1] = {}): Promise<Reply> {
    const { response, nonce } = await this.raw({ op, ...args }, opts);
    if (response.error) return { raw: response, rpc: response.error };
    const sc = response.result?.structuredContent;
    if (!sc) throw new Error("no structured content: " + JSON.stringify(response));
    if (op === "put") return { raw: response, status: sc.status, code: sc.code, have: sc.have };
    const keyId = op === "hello" ? "" : this.pushKeyId;
    const opened = openAnswer(sc.sealed, {
      binding: { scope: { kind: "device", deviceId: this.device.deviceId, keyId }, pushId: this.pushId, op: op as any, member: this.device.deviceId, callNonce: nonce },
      epkSecret: this.epk.secret,
      memberSpub: this.device.replySpub(),
      clear: { status: sc.status, seq: sc.seq, code: sc.code },
    });
    return { raw: response, status: sc.status, code: sc.code, body: opened.answer as any };
  }

  async hello(): Promise<Reply> {
    const r = await this.call("hello");
    if (r.status === "ready") {
      this.pushKey = r.body!.pushKey;
      this.pushKeyId = r.body!.keyId;
    }
    return r;
  }

  // ---- building ---------------------------------------------------------------------------------------------------------------------------------

  /** Seal a document for the device. */
  seal(kind: "plan" | "manifest", docBytes: Uint8Array, scope: DeviceScope = this.scope): Buffer {
    return sealEnvelope({ kind, pushId: this.pushId, scope, recipients: [{ deviceId: this.device.deviceId, xpub: this.pushKey }], docBytes });
  }

  buildPlan(files: PushFiles, o: PlanOptions = {}): Built {
    const entries: PlanEntry[] = Object.entries(files).map(([path, v]) => {
      if (typeof v === "object" && !(v instanceof Buffer) && "link" in v) return { path, kind: "l", mode: null, size: Buffer.byteLength(v.link), sha256: sha256Hex(v.link) } as PlanEntry;
      const b = Buffer.from(v as string | Buffer);
      return { path, kind: "f", mode: 420, size: b.length, sha256: sha256Hex(b) } as PlanEntry;
    });
    const plan: Plan = {
      fleet: this.device.deviceId,
      incarnation: this.pushKeyId,
      pushId: this.pushId,
      createdAt: Date.now(),
      callerSpub: this.key.publicKey.toString("base64url"),
      epk: this.epk.publicB64u,
      dest: o.dest ?? "",
      srcKind: o.srcKind ?? "dir",
      delete: o.delete === true,
      force: o.force === true,
      entries,
      excluded: 0,
    };
    o.mutatePlan?.(plan);
    const planEnvelope = this.seal("plan", encodePlan(plan, this.scope));
    return { plan, planEnvelope, files };
  }

  /** hello (if not yet), the plan, and the device's answer to it (checked as the caller checks it). */
  async plan(files: PushFiles, o: PlanOptions & { waitMs?: number } = {}): Promise<Reply> {
    if (!this.pushKey) {
      const h = await this.hello();
      if (h.status !== "ready") return h;
    }
    this.last = this.buildPlan(files, o);
    const r = await this.call("plan", { doc: { inline: this.last.planEnvelope.toString("base64url") }, waitMs: o.waitMs ?? 20_000 });
    this.adopt(r);
    return r;
  }

  /** Check a `planned` reply as the caller checks the answer to a plan, and keep it for the manifest. */
  adopt(r: Reply): void {
    if (r.status === "planned") this.answer = checkDevicePlanAnswer(r.body, { plan: this.last!.plan, deviceId: this.device.deviceId });
  }

  /** Chunk the files (one chunk per file) into objects, and the manifest's rows. */
  chunk(files: PushFiles): { rows: ChunkRow[]; objects: Map<string, Buffer>; parts: Map<string, Array<[number, number, number]>> } {
    const rows: ChunkRow[] = [];
    const objects = new Map<string, Buffer>();
    const parts = new Map<string, Array<[number, number, number]>>();
    for (const path of Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      const v = files[path]!;
      if (typeof v === "object" && !(v instanceof Buffer)) continue;
      const plain = Buffer.from(v as string | Buffer);
      if (plain.length === 0) {
        parts.set(path, []);
        continue;
      }
      const c = encodeChunk({ scope: this.scope, secret: this.secret }, plain);
      let idx = rows.findIndex((r) => r.objectId === c.objectId);
      if (idx < 0) {
        rows.push({ objectId: c.objectId, codec: c.codec, cipherSha256: c.cipherSha256, cipherLen: c.cipherLen, plainSha256: c.plainSha256, plainLen: c.plainLen, chunkKey: Buffer.from(c.chunkKey).toString("base64url") });
        objects.set("c-" + c.objectId, c.object);
        idx = rows.length - 1;
      }
      parts.set(path, [[idx, 0, plain.length]]);
    }
    return { rows, objects, parts };
  }

  /** Send an object in slices, in order. Returns the last reply. */
  async putObject(name: string, bytes: Buffer, slice = PUT_BYTES): Promise<Reply> {
    let offset = 0;
    let r: Reply = { raw: null };
    while (offset < bytes.length) {
      const data = bytes.subarray(offset, offset + slice);
      r = await this.call("put", { name, offset, total: bytes.length, data: data.toString("base64url") });
      if (r.status !== "ok") return r;
      offset += data.length;
    }
    return r;
  }

  /**
   * The manifest for the last plan, from the device's answer: `ifMatch` of what the device saw, the deletes it offered (all of them, or `deletes`).
   * `mutate` changes it before it is signed.
   */
  buildManifest(o: { deletes?: Array<[string, string | null]>; mutate?: (m: Manifest) => void; signer?: CallerKey; expiresInMs?: number; createdAt?: number; keyId?: string } = {}): { manifest: Manifest; envelope: Buffer; objects: Map<string, Buffer> } {
    const built = this.last!;
    const { rows, objects, parts } = this.chunk(built.files);
    const verdicts = new Map(this.answer!.verdicts.map(([i, v, sha]) => [built.plan.entries[i]!.path, [v, sha] as const]));
    const used = new Set<number>();
    const entries: ManifestEntry[] = [];
    // Chunk rows in first-use order, as the decoder requires.
    const order: number[] = [];
    const sortedPaths = built.plan.entries.map((e) => e.path).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const path of sortedPaths) {
      const e = built.plan.entries.find((x) => x.path === path)!;
      const [verdict, current] = verdicts.get(path)!;
      if (verdict === "same" || verdict === "nested-repo") continue;
      const f = built.files[path]!;
      const p = parts.get(path);
      const remapped: Array<[number, number, number]> | null = e.kind === "l" ? null : (p ?? []).map(([ci, off, len]) => {
        if (!used.has(ci)) {
          used.add(ci);
          order.push(ci);
        }
        return [order.indexOf(ci), off, len] as [number, number, number];
      });
      entries.push({
        path,
        kind: e.kind as "f" | "l",
        mode: e.mode as 420 | 493 | null,
        size: e.size,
        sha256: e.sha256,
        target: e.kind === "l" ? (f as { link: string }).link : null,
        parts: remapped,
        ifMatch: built.plan.force && verdict !== "new" ? null : verdict === "new" || verdict === "invalid" ? "" : current,
      });
    }
    const chunks = order.map((i) => rows[i]!);
    const deletes = (o.deletes ?? this.answer!.deletes).map(([path, sha]) => ({ path, ifMatch: built.plan.force && sha === null ? null : sha === null ? null : sha }));
    deletes.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    const now = Date.now();
    const manifest: Manifest = {
      fleet: this.device.deviceId,
      incarnation: this.pushKeyId,
      pushId: this.pushId,
      nonce: randomBytes(16).toString("base64url"),
      createdAt: o.createdAt ?? now,
      expiresAt: (o.createdAt ?? now) + (o.expiresInMs ?? 60 * 60_000),
      callerSpub: (o.signer ?? this.key).publicKey.toString("base64url"),
      rosterN: 0,
      rosterHash: ZERO_ROSTER_HASH,
      dest: built.plan.dest,
      delete: built.plan.delete,
      force: built.plan.force,
      chunks,
      entries,
      deletes,
      rootHash: "",
    };
    manifest.rootHash = computeRootHash(manifest);
    o.mutate?.(manifest);
    // a forged path may change the order the format needs
    manifest.entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    manifest.rootHash = computeRootHash(manifest);
    const signed = signManifest((o.signer ?? this.key).privateKey, manifest, this.scope);
    const needed = new Map<string, Buffer>();
    for (const c of chunks) needed.set("c-" + c.objectId, objects.get("c-" + c.objectId)!);
    return { manifest, envelope: this.seal("manifest", signed), objects: needed };
  }

  /** Put every object the manifest needs (and any the device does not have yet). */
  async upload(objects: Map<string, Buffer>): Promise<void> {
    const have = new Set((this.answer?.have ?? []).map((h) => h[0]));
    for (const [name, bytes] of objects) {
      if (have.has(name)) continue;
      const r = await this.putObject(name, bytes);
      if (r.status !== "ok") throw new Error(`put ${name}: ${r.status} ${r.code}`);
    }
  }

  /** The whole push after a plan: manifest, objects, apply, and the device's final answer. */
  async applyPlanned(o: Parameters<Client["buildManifest"]>[0] & { waitMs?: number } = {}): Promise<Reply> {
    const m = this.buildManifest(o);
    await this.upload(m.objects);
    return this.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: o.waitMs ?? 30_000 });
  }

  /** hello, plan, and apply. */
  async push(files: PushFiles, o: PlanOptions & Parameters<Client["buildManifest"]>[0] = {}): Promise<Reply> {
    const p = await this.plan(files, o);
    if (p.status !== "planned") return p;
    return this.applyPlanned(o);
  }
}

export const hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/** Is a directory (or file) there? */
export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The device push is off on Windows (and these tests drive a POSIX file system, links and modes), so they run elsewhere. */
export const pdescribe: typeof describe = process.platform === "win32" ? (describe.skip as typeof describe) : describe;
