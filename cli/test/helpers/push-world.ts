// A member of a fleet with a space that takes pushes, and a caller that builds real pushes with the primitives in src/push/: the agent's side of
// `push` (src/fleet-push-apply.ts) run against a fake gateway that stores snapshots, and a fake object store for chunks and documents.
//
// Nothing is mocked inside the engine: the roster is a real signed chain, the call signatures are real, the plan, the manifest, the chunks and the
// envelopes are made by the code the caller will use, and the answers are opened the way the caller opens them.

import { createPrivateKey, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fleetMemberTarget, loadOrCreateCallerKey, parseCallSig, signCall, type CallerKey } from "../../src/caller-key.ts";
import { loadOrCreateKeyPair, loadOrCreateSignKey, type MemberPaths } from "../../src/fleet-agent.ts";
import { type OwnerKey, type SignedEntry, entryHash, generateOwnerKey, makeEntry, signEntry, verifyChain, type VerifiedRoster, type RosterEntry } from "../../src/fleet-roster.ts";
import { PushEngine, rosterHeadWire, type PushEnv } from "../../src/fleet-push-apply.ts";
import { Mutex, makePushEnv, type PushLoop } from "../../src/fleet-push-host.ts";
import { fleetKeyFile, fleetStateDir, readFleetState } from "../../src/fleets.ts";
import { NestedRepoCache } from "../../src/fleet-sync.ts";
import { Outbox, PushAdmission, type PushJob } from "../../src/push/agent-channel.ts";
import { type AnswerBody, type PushOp, newEpk, newPushId, openAnswer, type Epk } from "../../src/push/answer.ts";
import { encodeChunk, type EncodedChunk } from "../../src/push/chunk.ts";
import { sealEnvelope } from "../../src/push/envelope.ts";
import { PushGateway } from "../../src/push/gateway.ts";
import { type ChunkRow, type Manifest, type ManifestEntry, type Plan, type PlanEntry, computeRootHash, encodePlan, sha256Hex, signManifest } from "../../src/push/format.ts";
import { spaceStateDir } from "../../src/spaces.ts";
import { FakeGateway, credsFor, useFakeGateway } from "../fleet-fake-gateway.ts";

export const FLEET = "acme";
export const MEMBER = "dev-a";
export const INCARNATION = "incarnation-1";
const GW = "http://fake";
const HOUR = 60 * 60 * 1000;

/** The gateway's object store for pushes, as `fetch` sees it: `push-urls`, `push-missing`, `push-del` and `push-obj`. */
export class PushStore {
  objects = new Map<string, Buffer>();
  deleted: string[] = [];
  gets: string[] = [];
  /** Names whose reading fails with this status (404: not stored). */
  failGet = new Map<string, number>();
  /** The next reads of this many objects are answered with other bytes (a store that gives back what was not stored). */
  corrupt = new Set<string>();
  /** While set, reading an object waits for it (a download that takes a while). */
  gate: Promise<void> | undefined;
  fetch = (async (input: string, init: { method?: string; body?: string | Uint8Array }): Promise<Response> => {
    const url = new URL(input);
    const rest = url.pathname.split("/").filter(Boolean).slice(2);
    const action = rest[0];
    const method = init.method ?? "GET";
    const json = (v: unknown, status = 200): Response => Response.json(v, { status });
    if (action === "push-urls" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { items: Array<{ op: string; name: string; replace?: boolean }> };
      return json({
        v: 1,
        mode: "stream",
        ttlS: 600,
        items: body.items.map((it) =>
          it.op === "put" && this.objects.has(it.name) && !it.replace
            ? { name: it.name, present: true }
            : { name: it.name, method: it.op === "put" ? "PUT" : "GET", url: `${GW}/fleets/${FLEET}/push-obj/${it.name}`, headers: {} },
        ),
      });
    }
    if (action === "push-missing" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { names: string[] };
      return json({ v: 1, missing: body.names.filter((n) => !this.objects.has(n)), stale: [] });
    }
    if (action === "push-del" && method === "POST") {
      const body = JSON.parse(String(init.body)) as { names: string[] };
      let n = 0;
      for (const name of body.names) {
        this.deleted.push(name);
        if (this.objects.delete(name)) n++;
      }
      return json({ v: 1, deleted: n });
    }
    if (action === "push-obj") {
      const name = rest[1]!;
      if (method === "GET") {
        this.gets.push(name);
        if (this.gate) await this.gate;
        const status = this.failGet.get(name);
        if (status !== undefined) return json({ error: "no such object", code: status === 404 ? "not-found" : "error" }, status);
        const o = this.objects.get(name);
        if (!o) return json({ error: "no such object", code: "not-found" }, 404);
        const body = this.corrupt.has(name) ? Buffer.concat([o.subarray(0, o.length - 1), Buffer.from([o[o.length - 1]! ^ 1])]) : o;
        return new Response(body, { headers: { "content-length": String(body.length) } });
      }
      if (method === "PUT") {
        this.objects.set(name, Buffer.from(init.body as Uint8Array));
        return json({ ok: true });
      }
    }
    return json({ error: "no route" }, 404);
  }) as unknown as typeof fetch;
}

export interface Pushed {
  path: string;
  content: string | Buffer;
  mode?: 420 | 493 | null;
  /** The hash the caller saw there, "" for "must not exist", null for anything (force). Default: "". */
  ifMatch?: string | null;
  link?: string;
}

export interface BuiltPush {
  pushId: string;
  epk: Epk;
  plan: Plan;
  manifest: Manifest;
  planDoc: Buffer;
  manifestDoc: Buffer;
  chunks: EncodedChunk[];
  rows: ChunkRow[];
}

export class PushWorld {
  readonly root = mkdtempSync(join(tmpdir(), "push-world-"));
  readonly gateway = new FakeGateway();
  readonly store = new PushStore();
  readonly configPath = join(this.root, "cfg", "config.json");
  readonly work = join(this.root, "work");
  readonly secretDir = join(this.root, "secret");
  readonly stateDir = spaceStateDir(this.secretDir);
  readonly gitDir = fleetStateDir(this.configPath, FLEET, "a");
  readonly paths: MemberPaths;
  readonly owner: OwnerKey = generateOwnerKey();
  readonly callerKey: CallerKey;
  /** Another caller the roster names (a second device of the fleet's owner). */
  readonly otherCaller: CallerKey;
  readonly roster: VerifiedRoster;
  readonly loop: PushLoop & { primary: boolean };
  /** Whether the space may take pushes (what the member would say as `push1`). */
  offers = true;
  readonly env: PushEnv;
  engine: PushEngine;
  readonly admission: PushAdmission;
  /** Whether the member says it holds the lease. */
  primary = true;
  secret = randomBytes(32);
  private n = 0;

  constructor(overrides: Partial<PushEnv> = {}, options: { files?: Record<string, string> } = {}) {
    mkdirSync(this.work, { recursive: true });
    mkdirSync(this.secretDir, { recursive: true });
    mkdirSync(this.gitDir, { recursive: true });
    for (const [name, text] of Object.entries(options.files ?? { "README.md": "hello\n", ".gitignore": "*.log\n" })) {
      mkdirSync(join(this.work, name, ".."), { recursive: true });
      writeFileSync(join(this.work, name), text);
    }
    this.paths = { work: this.work, gitDir: this.gitDir, keyFile: fleetKeyFile(this.configPath, FLEET, "a"), nested: new NestedRepoCache(this.work) };
    const pem = join(this.root, "caller.pem");
    writeFileSync(pem, generateOwnerKey().privateKeyPem, { mode: 0o600 });
    chmodSync(pem, 0o600);
    this.callerKey = loadOrCreateCallerKey(pem);
    const pem2 = join(this.root, "caller2.pem");
    writeFileSync(pem2, generateOwnerKey().privateKeyPem, { mode: 0o600 });
    chmodSync(pem2, 0o600);
    this.otherCaller = loadOrCreateCallerKey(pem2);
    const pair = loadOrCreateKeyPair(this.paths.keyFile);
    const sign = loadOrCreateSignKey(this.paths.keyFile);
    this.gateway.seed(MEMBER, pair.publicKey);
    this.gateway.incarnation = INCARNATION;
    this.roster = this.chain(pair.publicKey, sign.publicKey);
    useFakeGateway(this.gateway);
    this.loop = {
      configPath: this.configPath,
      name: "a",
      fleet: FLEET,
      creds: credsFor(MEMBER),
      paths: this.paths,
      space: { secret_dir: this.secretDir },
      primary: true,
      exclusive: new Mutex(),
    };
    this.env = makePushEnv(this.loop, "test", {
      roster: async () => this.roster,
      incarnation: async () => INCARNATION,
      isPrimary: () => this.primary,
      offered: () => this.offers,
      gateway: () =>
        new PushGateway({
          gateway: GW,
          fleet: FLEET,
          signer: { keyId: "k", privateKey: createPrivateKey(sign.privateKey) },
          authHeaders: { "x-prime-device": MEMBER, "x-device-token": "t" },
          fetch: this.store.fetch,
        }),
      ...overrides,
    });
    this.admission = new PushAdmission(FLEET, MEMBER);
    this.engine = new PushEngine(this.env, this.admission, { outbox: new Outbox(this.secretDir) });
  }

  private chain(xpub: string, spub: string): VerifiedRoster {
    const entries: SignedEntry[] = [];
    const add = (f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at">): void => {
      const prev = entries[entries.length - 1];
      const e: RosterEntry = makeEntry({ ...f, fleet: FLEET, incarnation: INCARNATION, n: entries.length, prevHash: prev ? entryHash(prev) : null, at: 1_700_000_000_000 + entries.length });
      entries.push({ entry: e, sig: signEntry(e, this.owner.privateKeyPem) });
    };
    add({ op: "genesis", seqAt: 0, extra: this.owner.publicKey });
    add({ op: "add", device: MEMBER, xpub, spub, role: "member", seqAt: 0 });
    add({ op: "caller", spub: this.callerKey.publicKey.toString("base64url"), extra: "laptop" });
    add({ op: "caller", spub: this.otherCaller.publicKey.toString("base64url"), extra: "desktop" });
    return verifyChain(entries, { fleet: FLEET });
  }

  /** The agent is started again: a new engine over the same store, work tree and journals. */
  restart(): PushEngine {
    this.engine = new PushEngine(this.env, this.admission, { outbox: new Outbox(this.secretDir) });
    return this.engine;
  }

  /** The member publishes the work tree as snapshot 1 (and is the fleet's primary). */
  async firstSnapshot(): Promise<void> {
    await this.env.publish([]);
  }

  state() {
    return readFleetState(this.configPath, FLEET, "a");
  }

  // ---- the caller ------------------------------------------------------------------------------------------------

  /** Build a push: chunks (stored in the object store), the plan and the manifest, sealed for the member. */
  build(files: Pushed[], options: { dest?: string; delete?: boolean; force?: boolean; deletes?: Array<{ path: string; ifMatch: string | null }>; expiresAt?: number; createdAt?: number; pushId?: string; recipients?: Array<{ deviceId: string; xpub: string }>; manifestCaller?: CallerKey; planEpk?: string } = {}): BuiltPush {
    const pushId = options.pushId ?? newPushId();
    const epk = newEpk();
    const dest = options.dest ?? "";
    const ctx = { secret: this.secret, fleet: FLEET, incarnation: INCARNATION };
    const rows: ChunkRow[] = [];
    const chunks: EncodedChunk[] = [];
    const entries: ManifestEntry[] = [];
    const planEntries: PlanEntry[] = [];
    const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    for (const f of sorted) {
      const wire = f.mode === undefined ? 420 : f.mode;
      if (f.link !== undefined) {
        const sha = sha256Hex(f.link);
        planEntries.push({ path: f.path, kind: "l", mode: null, size: Buffer.byteLength(f.link), sha256: sha });
        entries.push({ path: f.path, kind: "l", mode: null, size: Buffer.byteLength(f.link), sha256: sha, target: f.link, parts: null, ifMatch: f.ifMatch === undefined ? "" : f.ifMatch });
        continue;
      }
      const plain = Buffer.from(f.content);
      const sha = sha256Hex(plain);
      planEntries.push({ path: f.path, kind: "f", mode: wire, size: plain.length, sha256: sha });
      if (plain.length === 0) {
        entries.push({ path: f.path, kind: "f", mode: wire, size: 0, sha256: sha, target: null, parts: [], ifMatch: f.ifMatch === undefined ? "" : f.ifMatch });
        continue;
      }
      const chunk = encodeChunk(ctx, plain);
      chunks.push(chunk);
      this.store.objects.set("c-" + chunk.objectId, chunk.object);
      rows.push({ objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") });
      entries.push({ path: f.path, kind: "f", mode: wire, size: plain.length, sha256: sha, target: null, parts: [[rows.length - 1, 0, plain.length]], ifMatch: f.ifMatch === undefined ? "" : f.ifMatch });
    }
    const createdAt = options.createdAt ?? Date.now();
    const callerSpub = this.callerKey.publicKey.toString("base64url");
    const manifestCaller = options.manifestCaller ?? this.callerKey;
    const plan: Plan = { fleet: FLEET, incarnation: INCARNATION, pushId, createdAt, callerSpub, epk: options.planEpk ?? epk.publicB64u, dest, srcKind: "dir", delete: options.delete === true, force: options.force === true, entries: planEntries, excluded: 0 };
    const deletes = options.deletes ?? [];
    const manifest: Manifest = {
      fleet: FLEET,
      incarnation: INCARNATION,
      pushId,
      nonce: randomBytes(16).toString("base64url"),
      createdAt,
      expiresAt: options.expiresAt ?? createdAt + 6 * HOUR,
      callerSpub: manifestCaller.publicKey.toString("base64url"),
      rosterN: this.roster.head.n,
      rosterHash: rosterHeadWire(this.roster.head).hash,
      dest,
      delete: options.delete === true,
      force: options.force === true,
      chunks: rows,
      entries,
      deletes,
      rootHash: "",
    };
    manifest.rootHash = computeRootHash(manifest);
    const pair = loadOrCreateKeyPair(this.paths.keyFile);
    const recipients = options.recipients ?? [{ deviceId: MEMBER, xpub: pair.publicKey }];
    const planDoc = sealEnvelope({ kind: "plan", fleet: FLEET, incarnation: INCARNATION, pushId, recipients, docBytes: encodePlan(plan) });
    const manifestDoc = sealEnvelope({ kind: "manifest", fleet: FLEET, incarnation: INCARNATION, pushId, recipients, docBytes: signManifest(manifestCaller.privateKey, manifest) });
    return { pushId, epk, plan, manifest, planDoc, manifestDoc, chunks, rows };
  }

  /** Put a document in the object store and name it as a call does. */
  stored(doc: Buffer): { ref: string; sha256: string; bytes: number } {
    const sha256 = sha256Hex(doc);
    this.store.objects.set("d-" + sha256, doc);
    return { ref: "d-" + sha256, sha256, bytes: doc.length };
  }

  /** The job the space would have written for this call (a real signature over the raw frame). */
  job(op: PushOp, pushId: string, epk: Epk, extra: Record<string, unknown> = {}, sign: { key?: CallerKey; target?: string; now?: number; nonce?: string } = {}): { job: PushJob; nonce: string } {
    const raw = JSON.stringify({ jsonrpc: "2.0", id: ++this.n, method: "tools/call", params: { name: "prime.fleet-push", arguments: { v: 1, op, pushId, epk: epk.publicB64u, ...extra } } });
    const callerSig = signCall(sign.key ?? this.callerKey, sign.target ?? fleetMemberTarget(FLEET, MEMBER), raw, { ...(sign.now !== undefined ? { now: sign.now } : {}), ...(sign.nonce !== undefined ? { nonce: sign.nonce } : {}) });
    return { job: { v: 1, op, raw, callerSig, at: Date.now() }, nonce: parseCallSig(callerSig)!.nonce };
  }

  /** Make a call, let the agent handle it, and open its answer as the caller does. */
  async call(op: PushOp, b: { pushId: string; epk: Epk }, extra: Record<string, unknown> = {}, sign: Parameters<PushWorld["job"]>[4] = {}): Promise<{ status: string; code: string | null; seq: number | null; answer: AnswerBody } | undefined> {
    const { job, nonce } = this.job(op, b.pushId, b.epk, extra, sign);
    await this.engine.handleJob(job, "test");
    const out = this.outAnswer(b.pushId);
    if (!out || out.nonce !== nonce) return undefined;
    return this.open(b, op, out);
  }

  outAnswer(pushId: string): { nonce: string; status: string; seq: number | null; code: string | null; answer: string; at: number } | undefined {
    const file = join(this.secretDir, "push-out", pushId + ".json");
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8"));
  }

  open(b: { pushId: string; epk: Epk }, op: PushOp, out: NonNullable<ReturnType<PushWorld["outAnswer"]>>, member = MEMBER, spub?: string) {
    const sign = loadOrCreateSignKey(this.paths.keyFile);
    const opened = openAnswer(out.answer, {
      binding: { fleet: FLEET, incarnation: INCARNATION, pushId: b.pushId, op, member, callNonce: out.nonce },
      epkSecret: b.epk.secret,
      memberSpub: spub ?? sign.publicKey,
      clear: { status: out.status, seq: out.seq, code: out.code },
    });
    return { status: out.status, code: out.code, seq: out.seq, answer: opened.answer };
  }

  /** Plan, upload nothing more (the chunks are in the store), apply, and wait for the end: the last answer. */
  async push(files: Pushed[], options: Parameters<PushWorld["build"]>[1] = {}, apply: { ref?: boolean } = {}) {
    const b = this.build(files, options);
    const planDoc = apply.ref ? this.stored(b.planDoc) : { inline: b.planDoc.toString("base64url") };
    const plan = await this.call("plan", b, { doc: planDoc });
    const doc = apply.ref ? this.stored(b.manifestDoc) : { inline: b.manifestDoc.toString("base64url") };
    const applied = await this.call("apply", b, { doc });
    const done = await this.settle(b);
    return { b, plan, applied, done };
  }

  /** Ask for `status` until the push is neither accepted nor running. */
  async settle(b: { pushId: string; epk: Epk }, rounds = 40) {
    let last: Awaited<ReturnType<PushWorld["call"]>>;
    for (let i = 0; i < rounds; i++) {
      last = await this.call("status", b, { waitMs: 2500 });
      if (last && last.status !== "accepted" && last.status !== "running") return last;
      if (last && last.status === "running" && last.code !== undefined && last.code !== null && last.code !== "postponed") return last;
      if (last && last.status === "running" && last.code === "postponed") return last;
    }
    return last;
  }

  read(path: string): string {
    return readFileSync(join(this.work, path), "utf8");
  }

  list(dir = ""): string[] {
    return readdirSync(join(this.work, dir)).sort();
  }

  close(): void {
    this.env.close?.();
    (globalThis as { __restoreFetch?: () => void }).__restoreFetch?.();
    try {
      rmSync(this.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch (err) {
      // Windows holds a directory while a process that was stopped a moment ago lets go of it; the temp directory is the system's to clean.
      if (process.platform !== "win32") throw err;
    }
  }
}

