// `push`, the caller's side (design §2): copy a local file or directory into the primary's work dir of a fleet, and report success only once a
// fleet snapshot that holds it has been published.
//
//   hello      the primary says it is there, which roster it holds, and what it takes
//   plan       the entries go to the primary sealed; it says which are new, changed or the same, and what a mirror would delete
//   upload     chunks are encrypted under this caller's secret and put in the gateway's push store (the missing ones only)
//   apply      the manifest, signed by this machine's caller key and sealed to every member that is not a viewer
//   status     long-polled until the primary says published, or why not
//
// Every answer is verified before it is acted on (design §2.5.3): the reply must be certified by the member that was called, the answer inside
// must verify under that member's signing key from the roster this machine verified, and each bound field must be what was asked. An answer that
// is not authentic stops the push: there is no retry against a gateway that lies.
//
// The calls to the primary and the routes of the gateway's push store are behind two small interfaces (`PushCaller`, `PushGateway`) so that the
// whole of it runs in-process against a real primary engine in tests.

import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";

import type { CallerKey } from "./caller-key.ts";
import { deletedPercent, isMassDeletion } from "./fleet-mass-delete.ts";
import { PushError, asPushError, describeHeld, describeRefusal, retryableGateway } from "./fleet-push-messages.ts";
import { collect, protectedByRules, type Collected, type LocalEntry, type SkippedPath } from "./fleet-push-collect.ts";
import {
  ObjectCache,
  StatCache,
  cacheFilePath,
  loadOrCreateSecret,
  originOf,
  pruneResumes,
  readResume,
  removeResume,
  statFilePath,
  writeResume,
  type ResumeFile,
} from "./fleet-push-store.ts";
import { entryHash, liveMembers, type VerifiedRoster } from "./fleet-roster.ts";
import { rosterHeadWire } from "./fleet-push-apply.ts";
import { AnswerError, newEpk, newPushId, openAnswer, type AnswerBody, type Epk, type PushOp } from "./push/answer.ts";
import { encodeChunk, isCompressedExtension, type EncodedChunk, type NamingContext } from "./push/chunk.ts";
import { chunkFile } from "./push/cdc.ts";
import { inlineEnvelope, sealEnvelope, type Recipient } from "./push/envelope.ts";
import {
  LIMITS,
  PlanAnswerError,
  checkPlanAnswer,
  computeRootHash,
  encodePlan,
  openManifestDoc,
  sha256Hex,
  signManifest,
  type ChunkRow,
  type Manifest,
  type ManifestDelete,
  type ManifestEntry,
  type Plan,
  type PlanAnswer,
  type PlanEntry,
} from "./push/format.ts";
import { PushGateway, PushGatewayError, PushTransportError, type MintedPut } from "./push/gateway.ts";
import { SMALL_FILE_BYTES, comparePaths, planPacks, readExact, type PackPlan } from "./push/pack.ts";
import { checkDest } from "./push/paths.ts";

export { PushError } from "./fleet-push-messages.ts";

// ---- what the caller of this module supplies ------------------------------------------------------------------------------

/** One `prime.fleet-push` call, answered: the structured content of the reply, the nonce of the call's signature and the member it was for. */
export interface PushCallResult {
  structured: Record<string, unknown>;
  nonce: string;
  member: string;
}

/** What to tell of an answer that could not be believed: a question that only reads acted on nothing, any other step may have been done. */
function unverifiedHint(op: PushOp, applySent: boolean): string {
  // (a status asked after the apply was sent is about a push that may be done)
  return op === "hello" || (op === "status" && !applySent)
    ? "Nothing was acted on. The gateway may have changed the answer; the push stopped."
    : "The gateway may have changed the answer, and the step may have been done: look at what is in the fleet before you push again (the push can be resumed with --resume).";
}

/** The tool call to the fleet's primary. The reply must already be certified by the member (`requireCertified`): this module opens what is inside. */
export interface PushCaller {
  call(args: Record<string, unknown>, options: { timeoutMs: number; fresh: boolean }): Promise<PushCallResult>;
  /** The primary may have moved: ask which member runs the next call. */
  resetMember(): void;
}

export interface PushProgress {
  /** The push this is about (it changes when the push starts over under a new id). */
  pushId: string;
  phase: "scan" | "plan" | "upload" | "apply" | "done";
  message: string;
  bytesDone: number;
  bytesTotal: number;
}

export interface PushDeps {
  fleet: string;
  /** The gateway origin this machine is configured with (names the files under `~/.prime/push`). */
  gatewayOrigin: string;
  caller: PushCaller;
  gateway: PushGateway;
  callerKey: CallerKey;
  /** The fleet's roster as this machine verifies it against the owner it pinned; `fresh` reads it again. Throws a `PushError` that says what to run. */
  roster(fresh: boolean): Promise<VerifiedRoster>;
  /** `~/.prime/push` (a test's own directory). */
  storeDir: string;
  /** The real path of a source: the caller applies the push-root rules here (`serve`), or the sensitive-directory rule (the CLI). */
  resolveSrc(src: string): string;
  onProgress?: (p: PushProgress) => void;
  note?: (text: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Replaced in tests: how long a status call waits at the primary (default 25 s, then 110 s once an answer came back in time). */
  waitMs?: { initial: number; max: number };
  /** Replaced in tests: how long to wait between tries of a `roster-stale`. */
  rosterWaitMs?: number;
  /** Tests: hooks between the steps, to stop a push where an interruption would. */
  hooks?: { afterBatch?: (batch: number) => void | Promise<void>; afterApplySent?: () => void | Promise<void> };
  /** `PRIME_PUSH_TRANSPORT` (`worker` sends through the gateway's own route whatever it offers). */
  transport?: string;
  /** False for a surface that has no `--allow-secret` (default true). */
  allowSecret?: boolean;
  /** Real paths that are never read from, wherever they turn up below a source. */
  sensitive?: readonly string[];
  /** Replaced in tests: how many chunk objects go to the store between two looks at what it already has (default 64). */
  batchObjects?: number;
}

export interface PushRequest {
  src: string;
  dest: string;
  delete?: boolean;
  dryRun?: boolean;
  exclude?: readonly string[];
  force?: boolean;
  allowSecret?: readonly string[];
  /** Continue the push with this id (from its resume file). */
  resume?: string;
}

/** A file of the fleet that a mirror left alone: `kept-untracked` is a file the fleet does not track (design §2.10). */
export interface KeptPath {
  path: string;
  reason: "kept-untracked";
}

export interface PushResult {
  ok: true;
  pushId: string;
  status: "published" | "noop" | "dry-run";
  seq: number | null;
  member: string;
  rootHash: string;
  files: { added: number; changed: number; deleted: number; unchanged: number; skipped: number };
  skipped: SkippedPath[];
  /** With `--delete`: the files under dest that the push left alone because the fleet does not track them (dest-prefixed; at most 1000, `keptMore` counts the rest). */
  kept: KeptPath[];
  keptMore?: number;
  /** With a dry run: what would change (at most 500 rows). */
  changes?: Array<{ path: string; action: "add" | "change" | "delete" }>;
  bytes: { total: number; changedPlain: number; sent: number; reused: number };
  chunks: { total: number; uploaded: number; reused: number };
  transport: "stream" | "presigned";
  durationMs: number;
  dryRun: boolean;
  verified: true;
  notes?: string[];
}

// ---- constants ------------------------------------------------------------------------------------------------------------

const CALL_SLACK_MS = 15_000;
const PUT_TIMEOUT_MS = 120_000;
const API_TIMEOUT_MS = 60_000;
const UPLOADS_AT_ONCE = 6;
const BATCH_OBJECTS = 64;
const BATCH_BYTES = 48 * 1024 * 1024;
const PREFETCH_REFS = 1500;
const DEFAULT_EXPIRY_MS = LIMITS.defaultExpirySpanMs;
const WAIT_FIRST_MS = 25_000;
const WAIT_LONG_MS = 110_000;
const MAX_RESTARTS = 2;
const MAX_RETRY_AFTER_MS = 60_000;
/** All the waiting for a primary whose places are taken, in one call: two minutes, not five times the longest it may ask for. */
const MAX_BUSY_WAIT_MS = 2 * 60_000;
/** How often a `hello` that was answered with no certificate is asked again (1.5 s, 3 s and 6 s apart). */
const HELLO_UNCERTIFIED_RETRIES = 3;
/** Failures after which the primary is not asked to let a push go: it could not be reached, or what it said is not believed. */
const NOT_REACHED = new Set(["timeout", "network", "offline", "unauthorized", "unauthenticated", "gateway-error", "rate-limited", "bucket-unavailable", "fleet-unreachable", "paused", "roster-stale", "not-pinned"]);
/** An answer that is still `pending` after this many calls, or this long, is not waited for any more (the space is not answering). */
const MAX_PENDING_CALLS = 400;
const MAX_PENDING_MS = 10 * 60_000;
/** Failures after which a push may be resumed: they say nothing about the push itself. */
const RESUMABLE = new Set(["timeout", "network", "offline", "unauthorized", "gateway-error", "rate-limited", "bucket-unavailable", "fleet-unreachable", "paused", "error", "held"]);

/** The push must start over under a new id (the primary's ledger, or the push's own expiry, says so). */
class Restart extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** What an answer, once verified, says. `signed` is false only for what the space itself says (it is certified, and never a success). */
interface Verified {
  status: string;
  code: string | null;
  seq: number | null;
  body: Record<string, unknown>;
  member: string;
  retryAfterMs?: number;
  signed: boolean;
}

interface ChunkSource {
  kind: "pack" | "range";
  /** pack: the files in it, in order. range: the file and the byte range. */
  pack?: { index: number; files: Array<{ entry: LocalEntry; offset: number }>; length: number };
  range?: { abs: string; offset: number; length: number };
}

interface UploadedChunk {
  row: ChunkRow;
  source: ChunkSource;
}

type PartRef = [objectId: string, offset: number, length: number];

// ---- the push ----------------------------------------------------------------------------------------------------------------

export class PushRun {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly started: number;
  private roster!: VerifiedRoster;
  private pushId = "";
  private epk!: Epk;
  private createdAt = 0;
  private expiresAt = 0;
  private waitMs: number;
  private readonly waitCap: number;
  private member = "";
  private mode: "stream" | "presigned" = "stream";
  private sticky = false;
  private r2Failures = 0;
  private r2Rejections = 0;
  private readonly noted = new Set<string>();
  private secret!: NamingContext;
  private objects!: ObjectCache;
  private stats!: StatCache;
  private prefetching: Promise<void> | undefined;
  private prefetchRefs: Array<[string, string, number]> = [];
  private bytesDone = 0;
  private bytesTotal = 0;
  // What this push has sent.
  private uploaded = 0;
  private reused = 0;
  private sentBytes = 0;
  private reusedBytes = 0;

  constructor(
    private readonly deps: PushDeps,
    private readonly req: PushRequest,
  ) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.started = this.now();
    this.waitMs = deps.waitMs?.initial ?? WAIT_FIRST_MS;
    this.waitCap = deps.waitMs?.max ?? WAIT_LONG_MS;
    this.sticky = (deps.transport ?? "").trim().toLowerCase() === "worker";
    if (req.resume === undefined) this.newIdentity();
    else this.pushId = req.resume;
  }

  /** The id of this push (known once `run` has started: a resumed push keeps its own). */
  get id(): string {
    return this.pushId;
  }

  private note(text: string): void {
    if (this.noted.has(text)) return;
    this.noted.add(text);
    this.deps.note?.(text);
  }

  private progress(phase: PushProgress["phase"], message: string): void {
    this.deps.onProgress?.({ pushId: this.pushId, phase, message, bytesDone: this.bytesDone, bytesTotal: this.bytesTotal });
  }

  // ---- identity and resume --------------------------------------------------------------------------------------------------

  /** Whether an apply was sent for this push: after that, only a verified answer of the primary ends it for good. */
  private applySent = false;
  /** Whether a call that opens a session on the primary (plan, prefetch) was made for this push. */
  private sessionOpened = false;

  private newIdentity(): void {
    this.applySent = false;
    this.sessionOpened = false;
    this.pushId = newPushId();
    this.epk = newEpk();
    this.createdAt = this.now();
    this.expiresAt = this.createdAt + DEFAULT_EXPIRY_MS;
  }

  private resumeFile(src: string, dest: string, phase: ResumeFile["phase"], applying?: ResumeFile["applying"]): ResumeFile {
    return {
      v: 1,
      fleet: this.deps.fleet,
      origin: originOf(this.deps.gatewayOrigin),
      incarnation: this.roster.incarnation,
      pushId: this.pushId,
      epkSecret: this.epk.secret.toString("base64url"),
      epkPublic: this.epk.publicB64u,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      src,
      dest,
      options: { delete: this.req.delete === true, force: this.req.force === true, exclude: [...(this.req.exclude ?? [])], allowSecret: [...(this.req.allowSecret ?? [])] },
      phase,
      ...(applying ? { applying } : {}),
    };
  }

  // ---- entry ------------------------------------------------------------------------------------------------------------------

  async run(): Promise<PushResult> {
    const { deps, req } = this;
    // The id is known from the first moment (a surface that gives up waiting early can still say which push to resume).
    this.progress("scan", "starting");
    this.roster = await deps.roster(false);
    this.checkCaller();
    pruneResumes(deps.storeDir, this.now());

    let src: string;
    let destTyped: string;
    let resumed: ResumeFile | undefined;
    if (req.resume !== undefined) {
      resumed = readResume(deps.storeDir, req.resume);
      if (!resumed) throw new PushError("no-such-push", `there is no push ${req.resume} to resume on this machine`, "It was finished, or it was started on another machine.");
      if (resumed.fleet !== deps.fleet || resumed.origin !== originOf(deps.gatewayOrigin)) throw new PushError("no-such-push", `push ${req.resume} was not made for ${deps.fleet} at this gateway`);
      if (this.now() >= resumed.expiresAt) {
        removeResume(deps.storeDir, resumed.pushId);
        throw new PushError("expired", `push ${req.resume} has expired and cannot be resumed`, "Run the push again; what was uploaded is not sent twice.");
      }
      if (resumed.incarnation !== this.roster.incarnation) {
        removeResume(deps.storeDir, resumed.pushId);
        throw new PushError("expired", `push ${req.resume} is from an earlier incarnation of the fleet`, "Run the push again.");
      }
      // The source is judged again by the rules of the surface that resumes it (the push roots of `prime serve`, the sensitive places): a resume file is
      // not a way around them. A push that is only waited for reads nothing, so its source is not asked about.
      src = resumed.phase === "applying" ? resumed.src : deps.resolveSrc(resumed.src);
      destTyped = resumed.dest;
      if (req.src !== undefined && req.src !== "" && deps.resolveSrc(req.src) !== src) throw new PushError("usage", `push ${req.resume} was of ${src}, not of ${req.src}`);
      this.req.delete = resumed.options.delete;
      this.req.force = resumed.options.force;
      this.req.exclude = resumed.options.exclude;
      // `--allow-secret` is the command line's: a surface that has no such option (the tool of `prime serve`) does not take it from a resume file.
      this.req.allowSecret = deps.allowSecret === false ? [] : resumed.options.allowSecret;
      this.pushId = resumed.pushId;
      this.epk = { secret: Buffer.from(resumed.epkSecret, "base64url"), publicB64u: resumed.epkPublic };
      this.createdAt = resumed.createdAt;
      this.expiresAt = resumed.expiresAt;
    } else {
      src = deps.resolveSrc(req.src);
      destTyped = req.dest;
    }
    const k = loadOrCreateSecret({ dir: deps.storeDir, fleet: deps.fleet, origin: deps.gatewayOrigin }, this.roster.incarnation);
    this.secret = { secret: k.secret, fleet: deps.fleet, incarnation: this.roster.incarnation };
    const loc = { dir: deps.storeDir, fleet: deps.fleet, origin: deps.gatewayOrigin };
    this.objects = new ObjectCache(cacheFilePath(loc), this.now);
    this.stats = new StatCache(statFilePath(loc), this.now);

    try {
      // A push that was already applying is only waited for: its files are the primary's now.
      if (resumed?.phase === "applying" && resumed.applying) {
        try {
          return await this.finish(resumed.applying.doc, resumed.applying.rootHash, resumed.applying.summary as ReturnType<PushRun["summaryOf"]>, src, destTyped);
        } catch (err) {
          if (!(err instanceof PushError) || !["bad-doc", "chunk-missing", "chunk-corrupt", "not-wrapped-for-me"].includes(err.code)) throw err;
          this.note("the documents of the interrupted push are gone: sending them again");
          // The source is read again from here on: it is judged by the rules of this surface first, as a push that starts is.
          src = deps.resolveSrc(resumed.src);
        }
      }
      for (let round = 0; ; round++) {
        try {
          return await this.attempt(src, destTyped);
        } catch (err) {
          // A push that ends before its apply was sent leaves a session on the primary (which holds one of its few places): it is told to let it go.
          if (!this.applySent && !(err instanceof PushError && NOT_REACHED.has(err.code))) await this.letGo();
          if (err instanceof Restart && round < MAX_RESTARTS) {
            this.note(`the push starts over under a new id (${err.why})`);
            removeResume(deps.storeDir, this.pushId);
            this.newIdentity();
            continue;
          }
          if (err instanceof Restart) throw new PushError(err.why, `the push could not be applied (${err.why})`, "Try again in a few minutes.");
          throw err;
        }
      }
    } catch (err) {
      const e = asPushError(err, deps.fleet);
      // What ended for good (a refusal, a conflict, a file that changed) leaves nothing to resume. What was cut short (the network, the primary
      // moving, a failure nobody expected) keeps its file, so that `--resume` carries on from where it stopped.
      // After the apply was sent, only a verified answer that ends the push (a refusal, an abort) forgets it: a forged or unreadable answer says nothing
      // about whether the primary applied it, so --resume and --abort must still know the push.
      if (err instanceof PushError && !RESUMABLE.has(err.code) && (err.final || !this.applySent)) removeResume(deps.storeDir, this.pushId);
      else if (this.pushId !== "" && readResume(deps.storeDir, this.pushId) !== undefined) e.pushId = this.pushId;
      throw e;
    } finally {
      try {
        this.objects.save();
        this.stats.save();
      } catch {
        // the caches are a hint
      }
    }
  }

  /** The caller key must be one of the roster's callers. */
  private checkCaller(): void {
    const spub = this.deps.callerKey.publicKey.toString("base64url");
    if (!this.roster.callers.some((c) => c.spub === spub)) {
      throw new PushError(
        "not-a-caller",
        `this machine's caller key (${this.deps.callerKey.keyId}) is not a caller of ${this.deps.fleet}`,
        `The owner adds it: prime fleets roster add-caller ${this.deps.fleet} --key ${this.deps.callerKey.publicKeyB64}`,
      );
    }
  }

  private recipients(): Recipient[] {
    const out: Recipient[] = [];
    for (const t of liveMembers(this.roster)) {
      if (t.role === "viewer") continue;
      if (t.xpub === null) throw new PushError("roster", `the roster has no encryption key for ${t.device}`);
      out.push({ deviceId: t.device, xpub: t.xpub });
    }
    if (out.length === 0) throw new PushError("roster", "the fleet has no member to push to");
    return out;
  }

  // ---- the destination --------------------------------------------------------------------------------------------------------

  /** `dest` and the entry name for a source, as `cp` would map them (design §2.6). */
  private destination(srcKind: "file" | "dir", typed: string, srcBase: string): { dest: string; entry: string | null; alt?: { dest: string } } {
    // A person on Windows writes the destination as the system does: `site\img` is `site/img` (a backslash is never part of a name on the fleet).
    if (process.platform === "win32") typed = typed.replace(/\\/g, "/");
    const slash = typed.endsWith("/");
    let d = typed.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (d === ".") d = "";
    const check = checkDest(d);
    if (!check.ok) throw new PushError("usage", `the destination ${JSON.stringify(typed)} is not a path inside the work dir: ${check.reason}`);
    if (srcKind === "dir") return { dest: d, entry: null };
    if (slash || d === "") return { dest: d, entry: srcBase };
    const at = d.lastIndexOf("/");
    return { dest: at < 0 ? "" : d.slice(0, at), entry: d.slice(at + 1), alt: { dest: d } };
  }

  // ---- the whole push ---------------------------------------------------------------------------------------------------------

  private async attempt(srcReal: string, destTyped: string): Promise<PushResult> {
    const { deps, req } = this;
    if (!req.dryRun) writeResume(deps.storeDir, this.resumeFile(srcReal, destTyped, "started"));

    // 1. hello: the primary is there, and holds a roster this machine has verified.
    this.progress("plan", "asking the primary");
    const ready = await this.hello();
    const limits = ready.limits;

    // 1b. the gateway's push routes answer (push is on, every member can take it, this key is a caller).
    await this.preflight();

    // 2. look at the source.
    let kind: "file" | "dir";
    try {
      kind = statSync(srcReal).isDirectory() ? "dir" : "file";
    } catch {
      throw new PushError("not-found", `${srcReal} does not exist`);
    }
    if (kind === "file" && req.delete) throw new PushError("usage", "--delete mirrors a directory: it cannot be used with a single file");
    this.progress("scan", "reading " + srcReal);
    let scanned = 0;
    const collected = await collect({
      src: srcReal,
      exclude: req.exclude ?? [],
      allowSecret: req.allowSecret ?? [],
      fileBytes: Math.min(limits.fileBytes, LIMITS.fileBytes),
      statCache: this.stats,
      ...(deps.sensitive ? { sensitive: deps.sensitive } : {}),
      onProgress: (n) => {
        scanned = n;
        if (n % 200 === 0) this.progress("scan", `${n} files`);
      },
    }).catch((err: unknown) => {
      if (err instanceof Error && err.name === "CollectError") throw new PushError("source", err.message);
      throw err;
    });
    void scanned;
    for (const n of collected.notes) this.note(n);

    // 3. plan.
    const dest = this.destination(kind, destTyped, kind === "file" ? basename(srcReal) : "");
    let entries = this.localEntries(collected, dest.entry);
    this.checkLimits(entries, limits);
    this.progress("plan", `planning ${entries.length} files`);
    let planned = await this.plan(entries, kind, dest.dest, collected.excluded);
    // `cp a.txt docs` with `docs/` there: the file goes into the directory, under its own name (one new plan decides).
    if (kind === "file" && dest.alt && planned.answer.verdicts.some(([, v]) => v === "type-conflict")) {
      entries = this.localEntries(collected, basename(srcReal));
      planned = await this.plan(entries, kind, dest.alt.dest, collected.excluded);
    }

    // 4. what the primary said.
    const byRule = req.delete === true ? await protectedByRules({ src: srcReal, exclude: req.exclude ?? [], paths: planned.answer.deletes.map(([p]) => p) }) : new Set<string>();
    const sorted = this.sortOut(planned.plan, planned.answer, entries, collected, byRule);
    this.bytesTotal = sorted.send.reduce((n, e) => n + e.entry.size, 0);
    const summary = this.summaryOf(sorted, collected, planned.answer.dest.kind);
    // A push that deletes most of the fleet's files is only sent with --force (the primary refuses it otherwise): said now, before anything is uploaded.
    const held = planned.answer.held;
    if (held !== undefined && req.force !== true && isMassDeletion(held, sorted.deletes.length)) {
      const said = `this push would delete ${sorted.deletes.length} of the ${held} files the fleet holds (${deletedPercent(held, sorted.deletes.length)}%)`;
      if (!req.dryRun) throw new PushError("limits", said, "If that is what is meant, send it with --force; otherwise check the source directory.");
      summary.notes.push(`${said}: it needs --force, or the primary refuses it`);
    }
    if (req.dryRun) {
      this.progress("done", "dry run");
      await this.letGo();
      return this.resultOf(summary, "dry-run", null, "", true);
    }
    if (sorted.send.length === 0 && sorted.deletes.length === 0) {
      this.progress("done", "nothing to push");
      removeResume(deps.storeDir, this.pushId);
      await this.letGo();
      return this.resultOf(summary, "noop", null, "", false);
    }

    // 5. upload what the primary does not have.
    const chunks = await this.upload(sorted.send.map((s) => s.entry));
    // 6. the manifest.
    const built = this.buildManifest(planned.plan.dest, sorted, chunks);
    const doc = await this.sendManifest(built.signed);
    this.progress("apply", "asking the primary to apply it");
    writeResume(deps.storeDir, this.resumeFile(srcReal, destTyped, "applying", { doc, rootHash: built.manifest.rootHash, summary }));
    await deps.hooks?.afterApplySent?.();
    return this.finish(doc, built.manifest.rootHash, summary, srcReal, destTyped, { built, chunks, sorted });
  }

  // ---- hello, the gateway, the answers ---------------------------------------------------------------------------------------------

  private async hello(): Promise<{ limits: { files: number; bytes: number; fileBytes: number; chunkedLimit: number } }> {
    const r = await this.exchange("hello", {}, { fresh: true });
    this.mustBe(r, "ready", "hello");
    const head = r.body.rosterHead as { n?: unknown; hash?: unknown } | undefined;
    if (!head || typeof head.n !== "number" || typeof head.hash !== "string") throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: it names no roster head`);
    await this.requireHead(head.n, head.hash, r.member);
    const caps = Array.isArray(r.body.caps) ? r.body.caps : [];
    if (!caps.includes("push1")) throw new PushError("push-unavailable", `${r.member} does not offer push yet (it may still be starting: wait a minute and run the push again), or it runs an old prime`, `prime update on ${r.member}`);
    const l = (r.body.limits ?? {}) as Record<string, unknown>;
    const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : d);
    return { limits: { files: num(l.files, LIMITS.entries), bytes: num(l.bytes, LIMITS.bytes), fileBytes: num(l.fileBytes, LIMITS.fileBytes), chunkedLimit: num(l.chunkedLimit, 0) } };
  }

  /** The primary's roster head must be one of the chain this machine verified (read again once if it is not there yet). */
  private async requireHead(n: number, hash: string, member: string): Promise<void> {
    if (this.chainHas(n, hash)) return;
    this.roster = await this.deps.roster(true);
    if (this.chainHas(n, hash)) return;
    throw new PushError(
      "roster-stale",
      `${member} holds a roster that this machine has not verified (entry ${n}): the gateway may be withholding part of it, or ${member} was given another roster`,
      "Nothing was sent. Pin the owner again if the fleet was recreated: prime fleets roster pin-caller " + this.deps.fleet + " --owner <fingerprint>",
    );
  }

  private chainHas(n: number, hash: string): boolean {
    const e = this.roster.entries[n];
    return e !== undefined && Buffer.from(entryHash(e), "base64url").toString("hex") === hash;
  }

  /** One cheap question to the push store, so that "push is off", "a member lacks push1" and "an old gateway" are said before anything is read or hashed. */
  private async preflight(): Promise<void> {
    try {
      await this.retry(() => this.deps.gateway.missing(["c-" + "0".repeat(64)], { timeoutMs: API_TIMEOUT_MS }));
    } catch (err) {
      throw asPushError(err, this.deps.fleet);
    }
  }

  private mustBe(r: Verified, status: string, op: string): void {
    if (r.status === status) return;
    this.fail(r, op);
  }

  /** An answer that is not the one expected: say why. */
  private fail(r: Verified, op: string): never {
    if (r.status === "refused" || r.code !== null) {
      const code = r.code ?? "refused";
      const d = describeRefusal(code, r.retryAfterMs !== undefined ? { ...r.body, retryAfterMs: r.retryAfterMs } : r.body, r.member, this.deps.fleet);
      const refusal = new PushError(code, d.message, d.hint, r.body);
      // Only a refusal the member's agent signed ends the push for good: what the space says for itself (limits, busy, push-unavailable) is vouched for by
      // the certificate alone, and may be wrong about a push that was in fact published.
      refusal.final = r.status === "refused" && r.signed;
      throw refusal;
    }
    throw new PushError("unexpected", `${r.member} answered ${op} with ${r.status}, which this machine does not know what to do with`);
  }

  // ---- the call to the primary ------------------------------------------------------------------------------------------------

  /** Make one call and verify its answer. `pending`, `busy`, a primary that moved and a relay that timed out are tried again, a few times. */
  private async exchange(op: PushOp, extra: Record<string, unknown>, options: { fresh?: boolean; waitMs?: number } = {}): Promise<Verified> {
    // From here on the primary may have the push: what ends it unclearly is not forgotten (its resume file stays).
    if (op === "apply") this.applySent = true;
    if (op === "plan" || op === "prefetch") this.sessionOpened = true;
    let tries = 0;
    let unavailable = 0;
    let pendings = 0;
    let busyWaited = 0;
    let uncertified = 0;
    let pendingSince: number | undefined;
    for (;;) {
      await this.prefetching;
      const waitMs = op === "abort" ? 0 : (options.waitMs ?? this.waitMs);
      const args = { v: 1, op, pushId: this.pushId, epk: this.epk.publicB64u, waitMs, ...extra };
      let reply: PushCallResult;
      try {
        reply = await this.deps.caller.call(args, { timeoutMs: waitMs + CALL_SLACK_MS, fresh: options.fresh === true });
      } catch (err) {
        const e = err as Error & { code?: number; name: string };
        if (e.name === "UnauthenticatedReplyError") {
          // The first question to a space that has only just started is answered before its member's agent has certified the space's reply key; it is read-only,
          // so it is asked again (a few seconds in all). Nothing else is: a step that may have run is not sent again for want of a certificate.
          if (op === "hello" && (err as { reason?: string }).reason === "no-certificate" && ++uncertified <= HELLO_UNCERTIFIED_RETRIES) {
            this.note(`${this.member ?? "the primary"} is still starting: asking again`);
            await this.sleep(1500 * 2 ** (uncertified - 1));
            continue;
          }
          throw new PushError("unauthenticated", e.message, (err as { hint?: string }).hint);
        }
        if (e.name === "TimeoutError") {
          this.waitMs = Math.min(this.waitMs, WAIT_FIRST_MS);
          if (++tries <= 5) continue;
          throw new PushError("timeout", "the fleet's primary did not answer in time", "Run the push again; it resumes where it stopped.");
        }
        if (e.name === "OfflineError") {
          if (++tries <= 5) {
            await this.sleep(Math.min(2000 * tries, 8000));
            continue;
          }
          // What the gateway said names the member that holds the lease and its link (client.ts): the push says it as it is.
          throw new PushError("offline", e.message || "the fleet's primary is not reachable right now", (err as { hint?: string }).hint ?? "Another member takes over when the lease runs out: run the push again in a moment.");
        }
        if (e.name === "AuthError") throw new PushError("unauthorized", e.message, (err as { hint?: string }).hint);
        if (e.name === "McpError") {
          if (e.code === -32001) throw new PushError("refused", `the fleet's primary does not take this machine's calls: ${e.message}`, "The owner adds this machine as a caller: prime fleets roster add-caller");
          if (e.code === -32601 || e.code === -32602 || /unknown tool/i.test(e.message)) {
            throw new PushError("push-unavailable", "the fleet's primary runs a tool server that does not know push", "prime update on that member (and its spaces)");
          }
        }
        throw err;
      }
      if (reply.structured.answer !== undefined && this.spubOf(reply.member) === undefined) this.roster = await this.deps.roster(true);
      const v = this.verify(op, reply);
      this.member = v.member;
      if (!v.signed) {
        if (v.status === "pending") {
          pendingSince ??= this.now();
          if (++pendings > MAX_PENDING_CALLS || this.now() - pendingSince > MAX_PENDING_MS) {
            throw new PushError("timeout", "the fleet's primary did not answer in time", "Run the push again; it resumes where it stopped.");
          }
          await this.sleep(200);
          continue;
        }
        if (v.code === "busy") {
          const wait = v.retryAfterMs !== undefined ? Math.max(1000, v.retryAfterMs) : Math.min(1000 * 2 ** (tries), 8000);
          if (tries < 5 && busyWaited + wait <= MAX_BUSY_WAIT_MS) {
            tries++;
            busyWaited += wait;
            await this.sleep(wait);
            continue;
          }
        }
        if (v.code === "push-unavailable") {
          if (++unavailable <= 2) {
            await this.sleep(2000);
            continue;
          }
        }
        this.fail(v, op);
      }
      // Every place of the primary is taken by other pushes: it says when one frees up, and this waits for that (a few times, and never more than a minute at once).
      if (v.status === "refused" && v.code === "busy" && v.retryAfterMs !== undefined && tries < 5 && busyWaited + Math.max(1000, v.retryAfterMs) <= MAX_BUSY_WAIT_MS) {
        tries++;
        busyWaited += Math.max(1000, v.retryAfterMs);
        await this.sleep(Math.max(1000, v.retryAfterMs));
        continue;
      }
      if (v.status === "refused" && v.code === "not-primary" && ++tries <= 5) {
        this.deps.caller.resetMember();
        await this.sleep(Math.min(1000 * tries, 5000));
        continue;
      }
      if (op === "status") this.waitMs = Math.min(this.waitCap, WAIT_LONG_MS);
      return v;
    }
  }

  /** Open and check an answer: the member, the push, the signature under the roster's key for that member, and the clear fields against the signed ones. */
  private verify(op: PushOp, r: PushCallResult): Verified {
    const sc = r.structured;
    const status = typeof sc.status === "string" ? sc.status : "";
    const clear = { status, seq: typeof sc.seq === "number" ? sc.seq : null, code: typeof sc.code === "string" ? sc.code : null };
    const bad = (why: string): never => {
      throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: ${why}`, unverifiedHint(op, this.applySent));
    };
    if (status === "") bad("it has no status");
    if (sc.pushId !== undefined && sc.pushId !== this.pushId) bad("it is for another push");
    if (sc.member !== undefined && sc.member !== r.member) bad("it names another member than the one called");
    const retryAfterMs = typeof sc.retryAfterMs === "number" && Number.isFinite(sc.retryAfterMs) && sc.retryAfterMs >= 0 ? Math.min(sc.retryAfterMs, 60_000) : undefined;
    if (sc.answer === undefined) {
      // What the member's space says for itself: certified, never signed by the agent, and never a success.
      const spaceOnly = status === "pending" || (status === "refused" && (clear.code === "push-unavailable" || clear.code === "busy" || clear.code === "limits"));
      if (!spaceOnly) bad("it carries no signature of the member's agent");
      return { status, code: clear.code, seq: null, body: {}, member: r.member, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), signed: false };
    }
    const spub = this.spubOf(r.member);
    if (spub === undefined) bad(`${r.member} is not a live member of the roster this machine verified`);
    try {
      const opened = openAnswer(sc.answer, {
        binding: { fleet: this.deps.fleet, incarnation: this.roster.incarnation, pushId: this.pushId, op, member: r.member, callNonce: r.nonce },
        epkSecret: this.epk.secret,
        memberSpub: spub!,
        clear,
      });
      const body = opened.answer as AnswerBody as Record<string, unknown>;
      return { status, code: clear.code, seq: clear.seq, body, member: r.member, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), signed: true };
    } catch (err) {
      if (err instanceof AnswerError) throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: ${err.message}`, unverifiedHint(op, this.applySent));
      throw err;
    }
  }

  private spubOf(member: string): string | undefined {
    const t = liveMembers(this.roster).find((m) => m.device === member && m.role !== "viewer");
    return t?.spub ?? undefined;
  }

  // ---- gateway routes with the retry policy -----------------------------------------------------------------------------------------

  private async retry<T>(fn: () => Promise<T>, max = 5): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (attempt >= max || !retryableGateway(err)) throw err;
        // (a gateway's retry-after is honoured, up to a minute: a longer one is not waited out inside a push)
        const after = err instanceof PushGatewayError && err.retryAfterS ? Math.min(err.retryAfterS * 1000, MAX_RETRY_AFTER_MS) : 0;
        await this.sleep(Math.max(after, 1000 * 2 ** (attempt - 1)));
      }
    }
  }

  // ---- the plan --------------------------------------------------------------------------------------------------------------------

  private localEntries(c: Collected, entryName: string | null): LocalEntry[] {
    if (c.srcKind === "file" && entryName !== null) return c.entries.map((e) => ({ ...e, path: entryName }));
    return c.entries;
  }

  private checkLimits(entries: LocalEntry[], limits: { files: number; bytes: number }): void {
    const files = Math.min(limits.files, LIMITS.entries);
    if (entries.length > files) throw new PushError("limits", `${entries.length} files is more than a push may hold (${files})`, "Push a smaller directory, or use --exclude.");
    const total = entries.reduce((n, e) => n + e.size, 0);
    const bytes = Math.min(limits.bytes, LIMITS.bytes);
    if (total > bytes) throw new PushError("limits", `${mib(total)} is more than a push may hold (${mib(bytes)})`, "Push a smaller directory, or use --exclude.");
  }

  private async plan(entries: LocalEntry[], srcKind: "file" | "dir", dest: string, excluded: number): Promise<{ plan: Plan; answer: PlanAnswer }> {
    const planEntries: PlanEntry[] = entries.map((e) => ({ path: e.path, kind: e.kind, mode: e.mode, size: e.size, sha256: e.sha256 }));
    const plan: Plan = {
      fleet: this.deps.fleet,
      incarnation: this.roster.incarnation,
      pushId: this.pushId,
      createdAt: this.now(),
      callerSpub: this.deps.callerKey.publicKey.toString("base64url"),
      epk: this.epk.publicB64u,
      dest,
      srcKind,
      delete: this.req.delete === true,
      force: this.req.force === true,
      entries: planEntries,
      excluded,
    };
    let envelope = sealEnvelope({ kind: "plan", fleet: plan.fleet, incarnation: plan.incarnation, pushId: this.pushId, recipients: this.recipients(), docBytes: encodePlan(plan) });
    for (let attempt = 0; ; attempt++) {
      const inline = inlineEnvelope(envelope);
      const doc = inline !== undefined ? { inline } : await this.putDoc(envelope);
      const r = await this.exchange("plan", { doc });
      if (r.status === "retry" && attempt < 5) {
        await this.sleep(r.retryAfterMs ?? 2000);
        continue;
      }
      if (r.status === "refused" && r.code === "not-wrapped-for-me" && attempt < 1) {
        this.roster = await this.deps.roster(true);
        envelope = sealEnvelope({ kind: "plan", fleet: plan.fleet, incarnation: plan.incarnation, pushId: this.pushId, recipients: this.recipients(), docBytes: encodePlan(plan) });
        continue;
      }
      if (r.status === "refused" && r.code === "roster-stale" && attempt < 1) {
        const h = r.body.rosterHead as { n?: number; hash?: string } | undefined;
        if (h && typeof h.n === "number" && typeof h.hash === "string") await this.requireHead(h.n, h.hash, r.member).catch(() => undefined);
        this.roster = await this.deps.roster(true);
        envelope = sealEnvelope({ kind: "plan", fleet: plan.fleet, incarnation: plan.incarnation, pushId: this.pushId, recipients: this.recipients(), docBytes: encodePlan(plan) });
        continue;
      }
      this.mustBe(r, "planned", "plan");
      let answer: PlanAnswer;
      try {
        answer = checkPlanAnswer(r.body, { plan, member: r.member, rosterHasHead: (n, h) => this.chainHas(n, h) });
      } catch (err) {
        if (err instanceof PlanAnswerError && err.code === "roster-stale") {
          const h = r.body.rosterHead as { n: number; hash: string };
          await this.requireHead(h.n, h.hash, r.member);
          answer = checkPlanAnswer(r.body, { plan, member: r.member, rosterHasHead: (n, hh) => this.chainHas(n, hh) });
        } else if (err instanceof PlanAnswerError) {
          throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: ${err.message}`, "Nothing was uploaded or signed for this plan.");
        } else throw err;
      }
      return { plan, answer };
    }
  }

  /** What the primary's verdicts make of the plan: what is sent, what is the same, what is left out and why, what a mirror deletes. */
  private sortOut(
    plan: Plan,
    answer: PlanAnswer,
    entries: LocalEntry[],
    collected: Collected,
    byRule: ReadonlySet<string>,
  ): { send: Array<{ entry: LocalEntry; ifMatch: string | null; action: "add" | "change" }>; deletes: ManifestDelete[]; kept: KeptPath[]; keptMore: number; protectedDeletes: number; unchanged: number; skipped: SkippedPath[]; conflicts: string[] } {
    const force = this.req.force === true;
    const send: Array<{ entry: LocalEntry; ifMatch: string | null; action: "add" | "change" }> = [];
    const skipped: SkippedPath[] = [...collected.skipped];
    const conflicts: string[] = [];
    let unchanged = 0;
    const verdicts = new Map(answer.verdicts.map(([i, v, sha]) => [i, { v, sha }] as const));
    entries.forEach((entry, i) => {
      const { v, sha } = verdicts.get(i)!;
      const shown = (plan.dest === "" ? "" : plan.dest + "/") + entry.path;
      switch (v) {
        case "same":
          unchanged++;
          break;
        case "new":
          send.push({ entry, ifMatch: force ? null : "", action: "add" });
          break;
        case "changed":
          if (sha === null && !force) throw new PushError("unauthenticated", `unauthenticated answer from ${this.member}: a changed file with no current hash`);
          send.push({ entry, ifMatch: force ? null : sha, action: "change" });
          break;
        case "ignored":
          skipped.push({ path: shown, reason: "ignored by the fleet" });
          break;
        case "secret":
          skipped.push({ path: shown, reason: "secret: the fleet's secret rules" });
          break;
        case "nested-repo":
          skipped.push({ path: shown, reason: "nested repository" });
          break;
        case "invalid":
          skipped.push({ path: shown, reason: "invalid path for the fleet" });
          break;
        case "type-conflict":
          if (force) send.push({ entry, ifMatch: null, action: "change" });
          else conflicts.push(shown);
          break;
      }
    });
    if (conflicts.length > 0) {
      throw new PushError(
        "type-conflict",
        `${conflicts.length === 1 ? conflicts[0] : conflicts.length + " paths"} exist${conflicts.length === 1 ? "s" : ""} on the fleet as something of another kind (a file where a directory is, or the reverse)${conflicts.length > 1 ? ": " + conflicts.slice(0, 5).join(", ") : ""}`,
        "Pass --force to replace them (a replaced directory is backed up on the primary's host).",
      );
    }
    let deletes: ManifestDelete[] = [];
    let protectedDeletes = 0;
    if (this.req.delete === true) {
      // The primary says what is tracked under dest and is not in the plan; the plan holds only what this machine sent. A path this machine left out
      // (excluded, ignored, unreadable, too big ...) is not "gone from the source", so it is not deleted: the signed manifest names the deletes, and
      // these are not among them.
      const guarded = collected.protectedPaths;
      const isProtected = (path: string): boolean => byRule.has(path) || guarded.some((g) => g === "" || path === g || path.startsWith(g + "/"));
      const wanted = answer.deletes.filter(([path]) => !isProtected(path));
      protectedDeletes = answer.deletes.length - wanted.length;
      deletes = wanted.map(([path, sha]) => ({ path, ifMatch: force ? null : sha })).sort((a, b) => comparePaths(a.path, b.path));
    }
    // What a mirror leaves alone because the fleet does not track it (the primary says so; it is not a decision of this machine).
    const keptPrefix = plan.dest === "" ? "" : plan.dest + "/";
    const kept: KeptPath[] = this.req.delete === true ? (answer.kept ?? []).map(([path, reason]) => ({ path: keptPrefix + path, reason })) : [];
    const keptMore = this.req.delete === true ? (answer.keptMore ?? 0) : 0;
    return { send, deletes, kept, keptMore, protectedDeletes, unchanged, skipped, conflicts };
  }

  private summaryOf(
    sorted: { send: Array<{ entry: LocalEntry; action: "add" | "change" }>; deletes: ManifestDelete[]; kept: KeptPath[]; keptMore: number; protectedDeletes: number; unchanged: number; skipped: SkippedPath[] },
    collected: Collected,
    _destKind: unknown,
  ): { files: PushResult["files"]; skipped: SkippedPath[]; kept?: KeptPath[]; keptMore?: number; changes: NonNullable<PushResult["changes"]>; bytes: { total: number; changedPlain: number }; notes: string[] } {
    void _destKind;
    const changes: NonNullable<PushResult["changes"]> = [
      ...sorted.send.map((s) => ({ path: s.entry.path, action: s.action })),
      ...sorted.deletes.map((d) => ({ path: d.path, action: "delete" as const })),
    ].slice(0, 500);
    return {
      files: {
        added: sorted.send.filter((s) => s.action === "add").length,
        changed: sorted.send.filter((s) => s.action === "change").length,
        deleted: sorted.deletes.length,
        unchanged: sorted.unchanged,
        skipped: sorted.skipped.length,
      },
      skipped: sorted.skipped,
      kept: sorted.kept,
      ...(sorted.keptMore > 0 ? { keptMore: sorted.keptMore } : {}),
      changes,
      bytes: { total: collected.entries.reduce((n, e) => n + e.size, 0), changedPlain: sorted.send.reduce((n, s) => n + s.entry.size, 0) },
      notes: [
        ...collected.notes,
        ...(sorted.protectedDeletes > 0 ? [`${sorted.protectedDeletes} file${sorted.protectedDeletes === 1 ? "" : "s"} on the fleet at paths this machine left out were not deleted by --delete`] : []),
      ],
    };
  }

  private resultOf(summary: ReturnType<PushRun["summaryOf"]>, status: PushResult["status"], seq: number | null, rootHash: string, dryRun: boolean, chunks?: number): PushResult {
    return {
      ok: true,
      pushId: this.pushId,
      status,
      seq,
      member: this.member,
      rootHash,
      files: summary.files,
      skipped: summary.skipped,
      kept: summary.kept ?? [],
      ...(summary.keptMore ? { keptMore: summary.keptMore } : {}),
      ...(dryRun ? { changes: summary.changes } : {}),
      bytes: { total: summary.bytes.total, changedPlain: summary.bytes.changedPlain, sent: this.sentBytes, reused: this.reusedBytes },
      chunks: { total: chunks ?? this.uploaded + this.reused, uploaded: this.uploaded, reused: this.reused },
      transport: this.mode,
      durationMs: this.now() - this.started,
      dryRun,
      verified: true,
      ...(summary.notes.length > 0 ? { notes: summary.notes } : {}),
    };
  }

  // ---- documents --------------------------------------------------------------------------------------------------------------------

  /** Put a sealed document in the push store as a `d-` object and name it as a call does. */
  private async putDoc(envelope: Buffer): Promise<{ ref: string; sha256: string; bytes: number }> {
    const sha256 = createHash("sha256").update(envelope).digest("hex");
    const name = "d-" + randomBytes(32).toString("hex");
    const gw = this.deps.gateway;
    const minted = await this.retry(() => gw.urls(this.pushId, [{ op: "put", name, bytes: envelope.length, sha256 }], { timeoutMs: API_TIMEOUT_MS }));
    this.mode = minted.mode;
    const item = minted.items[0];
    if (!item || item.present === true || item.method !== "PUT") throw new PushError("gateway", "the gateway gave no way to put the document");
    await this.putWithFallback(item, name, envelope, sha256, false);
    return { ref: name, sha256, bytes: envelope.length };
  }

  // ---- the upload -------------------------------------------------------------------------------------------------------------------

  private async upload(entries: LocalEntry[]): Promise<{ rows: Map<string, UploadedChunk>; parts: Map<string, PartRef[]>; packPlan: PackPlan }> {
    const rows = new Map<string, UploadedChunk>();
    const parts = new Map<string, PartRef[]>();
    const files = entries.filter((e) => e.kind === "f");
    const small = files.filter((e) => e.size < SMALL_FILE_BYTES);
    const big = files.filter((e) => e.size >= SMALL_FILE_BYTES);
    for (const e of files) parts.set(e.path, []);
    const packPlan = planPacks(small.map((e) => ({ path: e.path, size: e.size })));
    const byPath = new Map(entries.map((e) => [e.path, e]));
    this.bytesDone = 0;
    this.progress("upload", "preparing the upload");

    let batch: Array<{ chunk: EncodedChunk; plain: Buffer; source: ChunkSource }> = [];
    let batchBytes = 0;
    let batches = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const todo = batch;
      batch = [];
      batchBytes = 0;
      await this.sendBatch(todo.map((t) => ({ chunk: t.chunk, plain: t.plain })));
      await this.deps.hooks?.afterBatch?.(++batches);
    };
    const add = async (chunk: EncodedChunk, plain: Buffer, source: ChunkSource): Promise<void> => {
      if (!rows.has(chunk.objectId)) {
        rows.set(chunk.objectId, {
          row: { objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") },
          source,
        });
        batch.push({ chunk, plain, source });
        batchBytes += chunk.cipherLen;
        if (batch.length >= (this.deps.batchObjects ?? BATCH_OBJECTS) || batchBytes >= BATCH_BYTES) await flush();
      }
    };

    // Small files, in packs.
    const filesOfPack = new Map<number, Array<{ entry: LocalEntry; offset: number }>>();
    for (const pf of packPlan.files) {
      if (pf.parts.length === 0) continue;
      const [index, offset] = pf.parts[0]!;
      const list = filesOfPack.get(index) ?? [];
      list.push({ entry: byPath.get(pf.path)!, offset });
      filesOfPack.set(index, list);
    }
    for (let index = 0; index < packPlan.packs.length; index++) {
      const members = filesOfPack.get(index) ?? [];
      const plain = await this.readPack(members, packPlan.packs[index]!);
      const chunk = encodeChunk(this.secret, plain, { compress: true });
      for (const m of members) {
        const list = parts.get(m.entry.path)!;
        list.push([chunk.objectId, m.offset, m.entry.size]);
      }
      await add(chunk, plain, { kind: "pack", pack: { index, files: members, length: packPlan.packs[index]! } });
    }
    // Empty files have no parts; a link has none either.
    // Big files, cut by content.
    for (const e of big) {
      const hash = createHash("sha256");
      let offset = 0;
      for await (const piece of chunkFile(e.abs)) {
        hash.update(piece);
        const plain = Buffer.from(piece);
        const chunk = encodeChunk(this.secret, plain, { compress: !isCompressedExtension(e.path) });
        parts.get(e.path)!.push([chunk.objectId, 0, plain.length]);
        await add(chunk, plain, { kind: "range", range: { abs: e.abs, offset, length: plain.length } });
        offset += plain.length;
      }
      if (offset !== e.size || hash.digest("hex") !== e.sha256) throw new PushError("changed", `${e.path} changed while it was being pushed`, "Run the push again.");
    }
    await flush();
    await this.flushPrefetch(true);
    return { rows, parts, packPlan };
  }

  private async readPack(members: Array<{ entry: LocalEntry; offset: number }>, length: number): Promise<Buffer> {
    const data = Buffer.allocUnsafe(length);
    for (const m of members) {
      let bytes: Buffer;
      try {
        bytes = await readExact(m.entry.abs, m.entry.size);
      } catch (err) {
        throw new PushError("changed", `${m.entry.path} changed while it was being pushed`, "Run the push again.", { cause: String(err) });
      }
      if (sha256Hex(bytes) !== m.entry.sha256) throw new PushError("changed", `${m.entry.path} changed while it was being pushed`, "Run the push again.");
      data.set(bytes, m.offset);
    }
    return data;
  }

  /** The bytes of a chunk again, from where they came from (to re-send an object the primary could not use). */
  private async rebuild(u: UploadedChunk): Promise<Buffer> {
    const s = u.source;
    if (s.kind === "pack") return this.readPack(s.pack!.files, s.pack!.length);
    const r = s.range!;
    const handle = await open(r.abs, "r");
    try {
      const out = Buffer.allocUnsafe(r.length);
      let got = 0;
      while (got < r.length) {
        const { bytesRead } = await handle.read(out, got, r.length - got, r.offset + got);
        if (bytesRead === 0) throw new PushError("changed", `${r.abs} changed while it was being pushed`, "Run the push again.");
        got += bytesRead;
      }
      return out;
    } finally {
      await handle.close();
    }
  }

  /** Put a batch of chunk objects in the store: those the store lacks (or holds stale) only. */
  private async sendBatch(batch: Array<{ chunk: EncodedChunk; plain: Buffer }>): Promise<void> {
    const gw = this.deps.gateway;
    const asked = batch.filter((b) => this.objects.present(b.chunk.objectId)?.cipherSha256 !== b.chunk.cipherSha256);
    let missing = new Set<string>();
    if (asked.length > 0) {
      const names = asked.map((b) => "c-" + b.chunk.objectId);
      const answer = await this.retry(() => gw.missing(names, { timeoutMs: API_TIMEOUT_MS }));
      missing = new Set([...answer.missing, ...answer.stale]);
    }
    const toPut = batch.filter((b) => missing.has("c-" + b.chunk.objectId));
    for (const b of batch) {
      if (!toPut.includes(b)) {
        this.reused++;
        this.reusedBytes += b.chunk.cipherLen;
        this.bytesDone += b.chunk.plainLen;
      }
    }
    if (toPut.length > 0) {
      const minted = await this.retry(() =>
        gw.urls(
          this.pushId,
          toPut.map((b) => ({ op: "put" as const, name: "c-" + b.chunk.objectId, bytes: b.chunk.cipherLen, sha256: b.chunk.cipherSha256 })),
          { timeoutMs: API_TIMEOUT_MS },
        ),
      );
      this.mode = minted.mode;
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const i = next++;
          if (i >= toPut.length) return;
          const b = toPut[i]!;
          const item = minted.items[i]!;
          if (item.present === true) {
            this.reused++;
            this.reusedBytes += b.chunk.cipherLen;
          } else {
            if (item.method !== "PUT") throw new PushError("gateway", "the gateway gave no way to put an object");
            const outcome = await this.putWithFallback(item, "c-" + b.chunk.objectId, b.chunk.object, b.chunk.cipherSha256, false);
            if (outcome === "stored") {
              this.uploaded++;
              this.sentBytes += b.chunk.cipherLen;
              this.objects.record(b.chunk.objectId, b.chunk.cipherSha256, b.chunk.cipherLen);
              this.prefetchRefs.push(["c-" + b.chunk.objectId, b.chunk.cipherSha256, b.chunk.cipherLen]);
            } else {
              this.reused++;
              this.reusedBytes += b.chunk.cipherLen;
            }
          }
          this.bytesDone += b.chunk.plainLen;
          this.progress("upload", `uploaded ${this.uploaded} chunks`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, toPut.length) }, worker));
    }
    this.objects.save();
    void this.flushPrefetch(false);
  }

  /**
   * Tell the primary which objects are up, so that it can start fetching them (a hint: nothing depends on the answer). It is one call at a time,
   * and no other call is made while it runs: the primary keeps one answer for each push, and a hint must not take the place of one that is waited for.
   */
  private flushPrefetch(all: boolean): Promise<void> {
    if (this.prefetching) return all ? this.prefetching.then(() => this.flushPrefetch(true)) : Promise.resolve();
    if (this.prefetchRefs.length === 0 || (!all && this.prefetchRefs.length < 8)) return Promise.resolve();
    const refs = this.prefetchRefs.splice(0, PREFETCH_REFS);
    this.prefetching = this.deps.caller
      .call({ v: 1, op: "prefetch", pushId: this.pushId, epk: this.epk.publicB64u, waitMs: 0, refs }, { timeoutMs: CALL_SLACK_MS, fresh: false })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.prefetching = undefined;
      });
    return all ? this.prefetching.then(() => this.flushPrefetch(true)) : Promise.resolve();
  }

  /** One object to the store, as the minted URL says, with the fallbacks of design §2.8.5. */
  private async putWithFallback(minted: MintedPut, name: string, body: Buffer, sha256: string, replace: boolean): Promise<"stored" | "present"> {
    const gw = this.deps.gateway;
    let m = this.sticky ? this.streamUrl(minted, name) : minted;
    let mismatched = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.retry(() => gw.put(m, body, sha256, { timeoutMs: PUT_TIMEOUT_MS, replace }), m.kind === "r2" ? 1 : 5);
      } catch (err) {
        // The store received other bytes than were sent (a damaged transfer): once more, and then it is the caller's to be told.
        if (err instanceof PushGatewayError && err.code === "body-mismatch" && !mismatched) {
          mismatched = true;
          continue;
        }
        if (m.kind === "r2") {
          if (err instanceof PushTransportError && ++this.r2Failures >= 2) {
            this.useStream("the object store did not answer");
            m = this.streamUrl(minted, name);
            continue;
          }
          if (err instanceof PushGatewayError && err.status === 403) {
            if (attempt === 0) {
              // An expired URL: one new one.
              const again = await this.retry(() => gw.urls(this.pushId, [{ op: "put", name, bytes: body.length, sha256, replace }], { timeoutMs: API_TIMEOUT_MS }));
              const item = again.items[0];
              if (item?.present === true) return "present";
              if (item && item.method === "PUT") {
                m = item;
                continue;
              }
            }
            if (++this.r2Rejections >= 3) {
              this.useStream("the object store refused the signed URLs");
              m = this.streamUrl(minted, name);
              continue;
            }
          }
        }
        throw err;
      }
    }
  }

  private useStream(why: string): void {
    this.sticky = true;
    this.note(`${why}: sending through the gateway instead`);
  }

  private streamUrl(like: MintedPut, name: string): MintedPut {
    if (like.kind === "gateway") return like;
    this.mode = "stream";
    return { name, method: "PUT", url: new URL(`${this.deps.gatewayOrigin.replace(/\/+$/, "")}/fleets/${this.deps.fleet}/push-obj/${name}`), kind: "gateway", headers: {} };
  }

  // ---- the manifest -----------------------------------------------------------------------------------------------------------------

  private buildManifest(
    dest: string,
    sorted: { send: Array<{ entry: LocalEntry; ifMatch: string | null }>; deletes: ManifestDelete[] },
    up: { rows: Map<string, UploadedChunk>; parts: Map<string, PartRef[]> },
  ): { manifest: Manifest; signed: Buffer } {
    // The chunk table in first-use order: uploads finish in any order, so the indices are given out here, walking the entries.
    const order = new Map<string, number>();
    const table: ChunkRow[] = [];
    const entries: ManifestEntry[] = sorted.send
      .map((s) => s.entry)
      .sort((a, b) => comparePaths(a.path, b.path))
      .map((e) => {
        const ifMatch = sorted.send.find((s) => s.entry === e)!.ifMatch;
        if (e.kind === "l") return { path: e.path, kind: "l" as const, mode: null, size: e.size, sha256: e.sha256, target: e.target, parts: null, ifMatch };
        const partRefs = (up.parts.get(e.path) ?? []).map(([objectId, offset, length]) => {
          let index = order.get(objectId);
          if (index === undefined) {
            index = table.length;
            order.set(objectId, index);
            table.push(up.rows.get(objectId)!.row);
          }
          return [index, offset, length] as [number, number, number];
        });
        return { path: e.path, kind: "f" as const, mode: e.mode, size: e.size, sha256: e.sha256, target: null, parts: partRefs, ifMatch };
      });
    const createdAt = this.now();
    const manifest: Manifest = {
      fleet: this.deps.fleet,
      incarnation: this.roster.incarnation,
      pushId: this.pushId,
      nonce: randomBytes(16).toString("base64url"),
      createdAt,
      expiresAt: Math.min(this.expiresAt, createdAt + LIMITS.maxExpirySpanMs),
      callerSpub: this.deps.callerKey.publicKey.toString("base64url"),
      rosterN: this.roster.head.n,
      rosterHash: rosterHeadWire(this.roster.head).hash,
      dest,
      delete: this.req.delete === true,
      force: this.req.force === true,
      chunks: table,
      entries,
      deletes: sorted.deletes,
      rootHash: "",
    };
    manifest.rootHash = computeRootHash(manifest);
    const signed = signManifest(this.deps.callerKey.privateKey, manifest);
    try {
      // What the primary will check, checked here first: a manifest that this machine would refuse is not sent.
      openManifestDoc(signed);
    } catch (err) {
      throw new PushError("limits", `the push's manifest is not acceptable: ${(err as Error).message}`);
    }
    this.signedDoc = signed;
    this.builtManifest = manifest;
    return { manifest, signed };
  }
  private signedDoc: Buffer | undefined;
  private builtManifest: Manifest | undefined;

  /** Seal the signed manifest to the members that are not viewers, and put it where the apply call names it. */
  private async sendManifest(signed: Buffer): Promise<{ ref: string; sha256: string; bytes: number } | { inline: string }> {
    const envelope = sealEnvelope({ kind: "manifest", fleet: this.deps.fleet, incarnation: this.roster.incarnation, pushId: this.pushId, recipients: this.recipients(), docBytes: signed });
    const inline = inlineEnvelope(envelope);
    return inline !== undefined ? { inline } : this.putDoc(envelope);
  }

  // ---- apply and status -------------------------------------------------------------------------------------------------------------

  private async finish(
    doc: { ref: string; sha256: string; bytes: number } | { inline: string },
    rootHash: string,
    summary: ReturnType<PushRun["summaryOf"]>,
    srcReal: string,
    destTyped: string,
    live?: { built: { manifest: Manifest; signed: Buffer }; chunks: { rows: Map<string, UploadedChunk> }; sorted: unknown },
  ): Promise<PushResult> {
    void srcReal;
    void destTyped;
    let current = doc;
    let recovered = false;
    let rewraps = 0;
    let waits = 0;
    let unknowns = 0;
    let resends = 0;
    let r = await this.exchange("apply", { doc: current });
    for (;;) {
      if (this.now() > this.expiresAt + 60_000) throw new PushError("expired", "the push expired before the primary published it", "Run the push again.");
      switch (r.status) {
        case "published":
        case "noop": {
          if (r.seq === null) throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: published, but with no snapshot`);
          // The id of a push is bound to its content by the ledger: an answer that does not say which content it is for cannot be told from one for
          // another push that used the same id, so it is not taken as this push's success.
          const root32 = r.body.root32;
          if (rootHash !== "") {
            if (typeof root32 !== "string") throw new PushError("unauthenticated", `unauthenticated answer from ${r.member}: published, but it does not say which push it is for`);
            if (root32 !== rootHash.slice(0, 32)) throw new Restart("pushid-reused");
          }
          this.progress("done", `published as snapshot ${r.seq}`);
          removeResume(this.deps.storeDir, this.pushId);
          return this.resultOf(summary, r.status === "noop" ? "noop" : "published", r.seq, rootHash, false, live?.built.manifest.chunks.length);
        }
        case "accepted":
        case "running": {
          const phase = typeof r.body.phase === "string" ? r.body.phase : "applying";
          const bytes = typeof r.body.bytes === "number" ? r.body.bytes : 0;
          this.progress("apply", `${r.member}: ${phase}${bytes > 0 ? ` (${mib(bytes)})` : ""}${r.code ? " [" + r.code + "]" : ""}`);
          r = await this.exchange("status", {});
          continue;
        }
        case "retry": {
          if (++resends > 8) {
            const d = describeRefusal(r.code ?? "retry", r.body, r.member, this.deps.fleet);
            throw new PushError(r.code ?? "retry", r.code === "push-waiting" ? d.message : `${r.member} could not finish the push (${r.code ?? "retry"})`, d.hint ?? "Run the push again.");
          }
          await this.sleep(r.retryAfterMs ?? 2000);
          r = await this.exchange("apply", { doc: current });
          continue;
        }
        case "unknown": {
          if (++unknowns > 3) throw new PushError("unknown", `${r.member} does not know this push`, "Run the push again.");
          r = await this.exchange("apply", { doc: current });
          continue;
        }
        case "aborted": {
          const aborted = new PushError("aborted", "the push was aborted");
          aborted.final = true;
          throw aborted;
        }
        case "held": {
          // The primary has written the push and cannot say yet whether a snapshot holds it: it is not published, and the primary holds it.
          const code = r.code ?? "held";
          const d = describeHeld(code, r.member, this.deps.fleet);
          throw new PushError("held", d.message, d.hint, r.body);
        }
        case "refused": {
          const code = r.code ?? "refused";
          if (code === "ledger-broken") throw new Restart("ledger-broken");
          if (code === "pushid-reused" || code === "replayed") throw new Restart(code);
          if (code === "expired" && this.now() < this.expiresAt) throw new Restart("expired");
          if (code === "roster-stale" || code === "not-wrapped-for-me") {
            const head = r.body.rosterHead as { n?: unknown; hash?: unknown } | undefined;
            const mine = this.roster.head.n;
            const theirs = head && typeof head.n === "number" ? head.n : undefined;
            // The primary is behind this machine's roster: it catches up within half a minute, and nothing needs sealing again.
            if (code === "roster-stale" && theirs !== undefined && theirs < mine && this.chainHas(theirs, String(head!.hash)) && waits < 6) {
              waits++;
              this.progress("apply", `${r.member} has not seen the newest roster yet: waiting`);
              await this.sleep(this.deps.rosterWaitMs ?? 10_000);
              r = await this.exchange("apply", { doc: current });
              continue;
            }
            if (this.signedDoc !== undefined && rewraps < 1) {
              rewraps++;
              this.roster = await this.deps.roster(true);
              // The primary may hold a newer roster than this machine had: it must be one of the chain, then the manifest is sealed to the members of it.
              if (theirs !== undefined && head && typeof head.hash === "string") await this.requireHead(theirs, head.hash, r.member);
              current = await this.sendManifest(this.signedDoc);
              r = await this.exchange("apply", { doc: current });
              continue;
            }
          }
          if ((code === "chunk-missing" || code === "chunk-corrupt") && !recovered && live !== undefined) {
            recovered = true;
            const names = Array.isArray(r.body.names) ? r.body.names.filter((n): n is string => typeof n === "string" && /^c-[0-9a-f]{64}$/.test(n)) : [];
            if (names.length > 0) {
              this.progress("upload", `sending ${names.length} objects again`);
              const changed = await this.resend(names, live.chunks.rows);
              if (changed) {
                const rebuilt = this.rebuildManifest(live.built.manifest, live.chunks.rows);
                current = await this.sendManifest(rebuilt);
                rootHash = this.builtManifest!.rootHash;
              }
              r = await this.exchange("apply", { doc: current });
              continue;
            }
          }
          this.fail(r, "apply");
          break;
        }
        default:
          this.fail(r, "apply");
      }
    }
  }

  /** Put the named objects in the store again, in place of what is there (the primary could not use it). True when an object's bytes turned out different. */
  private async resend(names: string[], rows: Map<string, UploadedChunk>): Promise<boolean> {
    let changed = false;
    for (const name of names) {
      const u = rows.get(name.slice(2));
      if (!u) throw new PushError("chunk-missing", "the primary asked for an object this push does not have");
      const plain = await this.rebuild(u);
      const chunk = encodeChunk(this.secret, plain, { compress: u.row.codec !== "raw" });
      if (chunk.plainSha256 !== u.row.plainSha256) throw new PushError("changed", "a file changed while it was being pushed", "Run the push again.");
      if (chunk.objectId !== u.row.objectId || chunk.cipherSha256 !== u.row.cipherSha256) {
        // The same bytes encoded differently (another codec): the manifest names the new object, and is signed again.
        changed = true;
        u.row = { objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") };
      }
      this.objects.forget(chunk.objectId);
      const minted = await this.retry(() => this.deps.gateway.urls(this.pushId, [{ op: "put", name: "c-" + chunk.objectId, bytes: chunk.cipherLen, sha256: chunk.cipherSha256, replace: true }], { timeoutMs: API_TIMEOUT_MS }));
      const item = minted.items[0];
      if (!item || item.present === true || item.method !== "PUT") throw new PushError("gateway", "the gateway gave no way to put an object again");
      await this.putWithFallback(item, "c-" + chunk.objectId, chunk.object, chunk.cipherSha256, true);
    }
    return changed;
  }

  private rebuildManifest(old: Manifest, rows: Map<string, UploadedChunk>): Buffer {
    const chunks = old.chunks.map((c) => rows.get(c.objectId)?.row ?? c);
    const manifest: Manifest = { ...old, nonce: randomBytes(16).toString("base64url"), chunks };
    manifest.rootHash = computeRootHash(manifest);
    const signed = signManifest(this.deps.callerKey.privateKey, manifest);
    openManifestDoc(signed);
    this.signedDoc = signed;
    this.builtManifest = manifest;
    return signed;
  }

  /** Tell the primary that this push will not go on, so that the place it holds is free at once (best effort: the primary lets it go by itself after a few minutes). */
  private async letGo(): Promise<void> {
    if (!this.sessionOpened) return;
    this.sessionOpened = false;
    try {
      await this.exchange("abort", {});
    } catch {
      // not worth failing for
    }
  }

  // ---- abort ------------------------------------------------------------------------------------------------------------------------

  /** Stop a push: the primary purges its session and staging (and puts back what was written but not published), and the resume file goes. */
  async abort(pushId: string): Promise<{ pushId: string; status: string; seq: number | null; member: string }> {
    const { deps } = this;
    this.roster = await deps.roster(false);
    this.checkCaller();
    const file = readResume(deps.storeDir, pushId);
    if (!file) throw new PushError("no-such-push", `there is no push ${pushId} to abort on this machine`);
    this.pushId = file.pushId;
    this.epk = { secret: Buffer.from(file.epkSecret, "base64url"), publicB64u: file.epkPublic };
    this.expiresAt = file.expiresAt;
    let r: Verified;
    try {
      r = await this.exchange("abort", {});
    } catch (err) {
      throw asPushError(err, deps.fleet);
    }
    if (r.status === "published") {
      removeResume(deps.storeDir, pushId);
      return { pushId, status: "published", seq: r.seq, member: r.member };
    }
    if (r.status === "running" || r.status === "accepted" || r.status === "held") {
      // Too late to stop it: the primary has written it and is publishing (or holding) it. It is not forgotten here.
      return { pushId, status: r.status === "held" ? "held" : "running", seq: null, member: r.member };
    }
    if (r.status !== "aborted") this.fail(r, "abort");
    removeResume(deps.storeDir, pushId);
    return { pushId, status: "aborted", seq: null, member: r.member };
  }
}

function mib(n: number): string {
  return (n / (1024 * 1024)).toFixed(1) + " MiB";
}

/** Run a push. */
export async function pushToFleet(deps: PushDeps, req: PushRequest): Promise<PushResult> {
  return new PushRun(deps, req).run();
}

export async function abortPush(deps: PushDeps, pushId: string): Promise<{ pushId: string; status: string; seq: number | null; member: string }> {
  return new PushRun(deps, { src: "", dest: "" }).abort(pushId);
}

