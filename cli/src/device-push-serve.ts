// The device's side of `prime devices push` (code-mcp): the hidden tool `prime.push`, answered inside the tunnel handler next to the fleet push.
//
// What lives here: the gates every call passes, the keys, the per-push state and its async mutex, the objects of a push (`put`), the sealed answers,
// and the management of the worker child (`device-push-worker.ts`), which does everything that is slow or synchronous. code-mcp keeps the tunnel, the
// keys and `state.json`, and answers `running` to `plan` and `apply` until the child is done.
//
// Gates, in order, for every call (design §4.1): signed by a listed caller (not a fleet member's signature); not a fleet space; push on (no `push-root` that
// passes the checks, not `--disallowed-tools prime.push`, not `PRIME_DEVICE_PUSH=off`, not win32, recovery done); arguments of the right shape; owner.
// The tools allowlist is `CallerAuth`'s and has already run. A refusal before the arguments are known to be right is a clear JSON-RPC error with a fixed
// message (never a path); anything after is a sealed answer: nothing readable crosses the gateway.

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, constants as fsConstants, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { keyIdOf as callerKeyIdOf } from "./caller-key.ts";
import { fleetCallersPathFor } from "./fleet-callers.ts";
import { keyIdOf } from "./fleet-crypto.ts";
import { agentIsFresh } from "./push-inbox-writer.ts";
import { AnswerError, sealAnswer, type AnswerBinding, type PushOp } from "./push/answer.ts";
import { assertPushStagingDir, ensureStagingDir, freeBytes, listJournals, readJournal, removeStagingFile, stagingDirIfReal, stagingSubdir, type Journal } from "./push/apply-fs.ts";
import { EnvelopeError, openEnvelope } from "./push/envelope.ts";
import { FormatError, LIMITS, decodePlan, isHex64, isPushId, openManifestDoc, sha256Hex, type Plan } from "./push/format.ts";
import { MAX_OBJECT_BYTES, type DeviceScope } from "./push/chunk.ts";
import { x25519PublicOf } from "./push/hpke.ts";
import { assertRealDirInside, defaultRootAllowed, isInside } from "./push/paths.ts";
import { readRegularFileAsync } from "./push/safe-fs.ts";
import { defaultConfigPath } from "./config.ts";
import {
  PARENT_KILL_MS,
  PUSH_DIR,
  ensureGitDir,
  gitDirOf,
  ACK_KEEP_MS,
  isReservedPath,
  manifestBinOf,
  objectsDirOf,
  planAnswerOf,
  planBinOf,
  readJson,
  resultFileOf,
  stateFileOf,
  writeJson,
  type PlanFile,
  type RecoverReport,
  type ResultFile,
  type WorkerJob,
  type WorkerLine,
  type WorkerResult,
} from "./device-push-worker.ts";

export const DEVICE_PUSH_TOOL = "prime.push";
export const PUSH_KEY_FILE = "push-x25519.pem";
export const CAPS = ["push-dev1"];
/** The most one `put` carries, decoded. */
export const PUT_BYTES = 655_360;
export const DOC_MAX_BYTES = 32 * 1024 * 1024;
const INLINE_MAX = 512 * 1024;
const MAX_WAIT_MS = 50_000;
const HOUR_MS = 60 * 60_000;
const BUDGET_BASE = 64 * 1024 * 1024;
const FREE_MARGIN = 1024 * 1024 * 1024;
const TAKEOVER_IDLE_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 10 * 60_000;
const STATE_FLUSH_MS = 2000;
/** A put that took longer than this from its receipt to its reply is logged (the time only: no path, no name). */
const SLOW_PUT_MS = 5000;

// JSON-RPC codes of the clear refusals (gates 1 to 5). `-32001` is the one every caller refusal uses.
export const RPC_NOT_A_CALLER = -32001;
export const RPC_USE_FLEET_PUSH = -32002;
export const RPC_PUSH_OFF = -32003;
export const RPC_BUSY = -32004;
export const RPC_INVALID_ARGS = -32602;
export const RPC_INTERNAL = -32603;

export type PushOff = "windows" | "no-push-root" | "root-refused" | "disallowed" | "switched-off";

/**
 * Why a `--push-root` was refused, as a word a caller may be told (never the path): it is empty, missing, not a directory, unreadable, too broad (a filesystem root,
 * the home directory or a directory that holds it), a dot-directory or ~/Library, or one that holds the device's trust (its callers file, keys, config, state, binary,
 * activity log or channel dirs); `no-key` is a root that was fine but the push key could not be made.
 */
export type RootRefusal = "empty" | "missing" | "not-a-directory" | "unreadable" | "too-broad" | "dot-directory" | "trust-directory" | "no-key";

// ---- --push-root ------------------------------------------------------------------------------------------------------------------------------------

export interface RootContext {
  home: string;
  callersFile: string;
  stateDir: string;
  configDir: string;
  activityLog?: string | undefined;
  pushIn?: string | undefined;
  pushOut?: string | undefined;
  execPath: string;
  /** The script that runs, when this is not a compiled binary (`bun code-mcp.js`): its directory is the program's too. */
  scriptPath?: string;
}

/** The real path of `p`, or of its nearest existing ancestor with the rest put back: a path that does not exist yet is still compared. */
function realish(p: string): string {
  let current = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(p);
      tail.push(basename(current));
      current = parent;
    }
  }
}

const overlaps = (a: string, b: string): boolean => isInside(a, b) || isInside(b, a);

/** The script a non-compiled run executes (`Bun.main`), none in a compiled binary (its path is a virtual one) or outside Bun. */
function scriptPathOfBun(): string | undefined {
  const main = typeof Bun !== "undefined" ? Bun.main : undefined;
  if (!main || main.includes("$bunfs") || main.includes("~BUN") || !isAbsolute(main)) return undefined;
  return main;
}

/**
 * Whether `raw` may be a push root, and if so its real path. A refusal says why in words for the device's own log; it never reaches a caller. The root
 * is the one place a push writes, so it may not be a place that holds the device's trust: its callers file, keys, config, activity log, the channel dirs of
 * a fleet space, or the binary that runs.
 */
export function checkPushRoot(raw: string, ctx: RootContext): { ok: true; root: string } | { ok: false; why: string; kind: RootRefusal } {
  if (raw.trim() === "") return { ok: false, why: "--push-root is empty", kind: "empty" };
  let root: string;
  try {
    root = realpathSync(resolve(raw));
  } catch {
    return { ok: false, why: "--push-root does not exist", kind: "missing" };
  }
  try {
    if (!statSync(root).isDirectory()) return { ok: false, why: "--push-root is not a directory", kind: "not-a-directory" };
  } catch {
    return { ok: false, why: "--push-root cannot be read", kind: "unreadable" };
  }
  const home = realish(ctx.home);
  if (resolve(root, "..") === root) return { ok: false, why: "--push-root is a filesystem root", kind: "too-broad" };
  if (!defaultRootAllowed(root, home)) return { ok: false, why: "--push-root is the home directory or contains it", kind: "too-broad" };
  if (isInside(home, root)) {
    const first = root.slice(home.length + 1).split(sep)[0] ?? "";
    if (first.startsWith(".")) return { ok: false, why: "--push-root is a dot-directory of the home directory, or inside one", kind: "dot-directory" };
    if (first === "Library") return { ok: false, why: "--push-root is inside ~/Library", kind: "dot-directory" };
  }
  for (const dir of [join(home, ".prime"), join(home, ".ssh"), join(home, ".gnupg")]) {
    if (isInside(dir, root)) return { ok: false, why: `--push-root is inside ${dir}`, kind: "trust-directory" };
  }
  const guarded: Array<[string, string]> = [
    ["the callers file's directory", dirname(ctx.callersFile)],
    ["the caller state directory", ctx.stateDir],
    ["the config directory", ctx.configDir],
    ["the binary's directory", dirname(ctx.execPath)],
  ];
  if (ctx.scriptPath) guarded.push(["the program's directory", dirname(ctx.scriptPath)]);
  if (ctx.activityLog) guarded.push(["the activity log", ctx.activityLog]);
  if (ctx.pushIn) guarded.push(["--push-in", ctx.pushIn]);
  if (ctx.pushOut) guarded.push(["--push-out", ctx.pushOut]);
  for (const [what, path] of guarded) {
    if (overlaps(root, realish(path))) return { ok: false, why: `--push-root equals, contains or is inside ${what}`, kind: "trust-directory" };
  }
  return { ok: true, root };
}

// ---- the push key -------------------------------------------------------------------------------------------------------------------------------------

export interface PushKey {
  /** The raw 32-byte X25519 secret. */
  secret: Buffer;
  /** The public key as standard base64: what travels, in the form of a roster `xpub`. */
  pubB64: string;
  /** `fleet-crypto.keyIdOf(pubB64)`: 12 characters. */
  keyId: string;
}

function readPushKey(file: string): PushKey {
  for (let attempt = 0; ; attempt++) {
    try {
      const jwk = createPrivateKey(readFileSync(file, "utf8")).export({ format: "jwk" });
      if (jwk.kty !== "OKP" || jwk.crv !== "X25519" || typeof jwk.d !== "string") throw new Error("not an X25519 key");
      const secret = Buffer.from(jwk.d, "base64url");
      const pubB64 = Buffer.from(x25519PublicOf(secret)).toString("base64");
      return { secret, pubB64, keyId: keyIdOf(pubB64) };
    } catch (err) {
      // Another process may still be writing it: a short wait for it to be whole.
      if (attempt >= 20) throw new Error(`${file}: not a readable X25519 key (${err instanceof Error ? err.message : String(err)})`);
      Bun.sleepSync(25);
    }
  }
}

/**
 * The device's push key: made once, 0600, PKCS#8, with a hard link (or `O_EXCL`) so that two processes that start together end up with the same key.
 */
export function loadOrCreatePushKey(file: string, hooks: { link?: (existing: string, created: string) => void } = {}): PushKey {
  if (existsSync(file)) return readPushKey(file);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const pem = generateKeyPairSync("x25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const scratch = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(scratch, pem, { mode: 0o600 });
    try {
      (hooks.link ?? linkSync)(scratch, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return readPushKey(file);
      try {
        writeFileSync(file, pem, { flag: "wx", mode: 0o600 });
      } catch (second) {
        if ((second as NodeJS.ErrnoException).code === "EEXIST") return readPushKey(file);
        throw second;
      }
    }
  } finally {
    rmSync(scratch, { force: true });
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // no modes here
  }
  return readPushKey(file);
}

// ---- the state of one push ----------------------------------------------------------------------------------------------------------------------

export type PushPhase = "open" | "planning" | "planned" | "applying" | "done" | "rolled-back" | "aborted" | "anomaly";
const TERMINAL = new Set<PushPhase>(["done", "rolled-back", "aborted"]);
const PHASES = new Set<string>(["open", "planning", "planned", "applying", "done", "rolled-back", "aborted", "anomaly"]);

export interface UnfinishedPush {
  pushId: string;
  phase: string;
  backups: string;
  items: number;
  acknowledged: boolean;
}

interface Refused {
  op: "plan" | "apply";
  code: string;
  reason?: string;
  missing?: string[];
  names?: string[];
  paths?: string[];
  retryAfterMs?: number;
  detail?: string;
}

export interface PushState {
  v: 1;
  pushId: string;
  /** The caller's key id (`caller-key.keyIdOf`): the owner. */
  keyId: string;
  epk: string;
  pushKeyId: string;
  phase: PushPhase;
  budget: number;
  objects: Record<string, number>;
  lastAt: number;
  createdAt: number;
  /** The sha256 of the plan document as it came, to tell a re-sent plan from a new one. */
  planSha?: string;
  plan?: { dest: string; delete: boolean; force: boolean };
  /** When the child of the current phase was started. */
  jobAt?: number;
  lastRefusal?: Refused;
  /** The rollback left originals in `b/` (paths changed after the push wrote them): they stay until the push is acknowledged and a week has passed. */
  kept?: boolean;
  /** When the caller acknowledged an anomaly or kept backups (`abort`): only code-mcp writes this. */
  acknowledgedAt?: number;
}

function readState(root: string, pushId: string): PushState | undefined {
  const s = readJson<PushState>(stateFileOf(root, pushId));
  if (!s || s.v !== 1 || s.pushId !== pushId || !PHASES.has(s.phase) || typeof s.keyId !== "string" || typeof s.epk !== "string" || typeof s.budget !== "number") return undefined;
  if (typeof s.objects !== "object" || s.objects === null) return undefined;
  return s;
}

interface Part {
  total: number;
  have: number;
}

interface Session {
  state: PushState;
  mu: Mutex;
  parts: Map<string, Part>;
  /** Bytes of objects held (complete and partial). */
  used: number;
  progress: { phase: "scanning" | "staging" | "writing"; done: number; total: number };
  job?: JobHandle;
  flushedAt: number;
  dirty: boolean;
}

/** One at a time, in the order asked. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

interface Effective {
  phase: PushPhase;
  result?: ResultFile;
  journal?: Journal;
  /** For `planned` after a plan: the plan file; for `open` after a refused plan: the refusal. */
  plan?: PlanFile;
  /** The apply was refused with nothing written, and may be applied again. */
  retry?: boolean;
  /** The push was rolled back and some originals stay in `b/`. */
  kept?: boolean;
}

/**
 * The phase of a push, in the one order that never goes backwards (one writer per file): the journal's terminal phase, then `result.json`, then
 * `plan-answer.json` while `state.json` says `planning`, then `state.json`.
 */
export function effectivePhase(root: string, state: PushState): Effective {
  const journal = readJournal(gitDirOf(root), state.pushId);
  if (journal) {
    const result = readJson<ResultFile>(resultFileOf(root, state.pushId));
    switch (journal.phase) {
      case "published":
        return { phase: "done", journal, ...(result ? { result } : {}) };
      case "rolled-back":
        return { phase: "rolled-back", journal, ...(result ? { result } : {}), ...(result?.phase === "rolled-back-kept" ? { kept: true } : {}) };
      case "anomaly":
        return { phase: "anomaly", journal, ...(result ? { result } : {}) };
      default:
        return { phase: "applying", journal };
    }
  }
  const result = readJson<ResultFile>(resultFileOf(root, state.pushId));
  if (result && (state.phase === "applying" || state.phase === "planned")) {
    if (result.phase === "planned") return { phase: "planned", result, retry: true };
    if (state.phase === "applying") return result.phase === "rolled-back-kept" ? { phase: "rolled-back", result, kept: true } : { phase: result.phase, result };
  }
  if (state.phase === "planning") {
    const plan = readJson<PlanFile>(planAnswerOf(root, state.pushId));
    if (plan) return { phase: plan.ok ? "planned" : "open", plan };
  }
  return { phase: state.phase };
}

// ---- the worker child ---------------------------------------------------------------------------------------------------------------------------

interface JobHandle {
  kind: WorkerJob["job"];
  child: ChildProcess;
  startedAt: number;
  done: Promise<{ result?: WorkerResult; code: number | null }>;
  kill(): void;
}

const ENV_KEEP = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "NODE_ENV"];

/** The child's environment: nothing of this process's secrets (`PRIME_*` tokens among them); the test hooks only under test. */
export function workerEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ENV_KEEP) if (env[k] !== undefined) out[k] = env[k]!;
  if (env.NODE_ENV === "test") for (const [k, v] of Object.entries(env)) if (k.startsWith("PRIME_DEVICE_PUSH_TEST_") && v !== undefined) out[k] = v;
  return out;
}

export async function defaultWorkerCommand(env: Record<string, string | undefined>): Promise<string[]> {
  const hook = env.PRIME_DEVICE_PUSH_WORKER_CMD;
  if (hook && env.NODE_ENV === "test") {
    const argv = JSON.parse(hook) as unknown;
    if (Array.isArray(argv) && argv.length > 0 && argv.every((a) => typeof a === "string")) return argv as string[];
  }
  const { selfCommand } = await import("./code-mcp-host.ts");
  return [...selfCommand(), "__device-push-worker"];
}

// ---- the device ---------------------------------------------------------------------------------------------------------------------------------------

export interface DevicePushOptions {
  deviceId: string;
  /** `--push-root`, as given (undefined: push is off). */
  root: string | undefined;
  callersFile: string;
  /** `--caller-state`: where the push key lives, beside the reply key. */
  stateDir: string;
  activityLog?: string | undefined;
  pushIn?: string | undefined;
  pushOut?: string | undefined;
  disallowedTools?: readonly string[];
  /** The reply key, the one `CallerAuth` loaded. */
  replyKey: () => KeyObject | undefined;
  log: (text: string) => void;
  // For tests:
  now?: () => number;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
  execPath?: string;
  scriptPath?: string;
  /** Tests: the free bytes of the root's file system. */
  free?: () => number | undefined;
  configDir?: string;
  workerCmd?: string[];
  foldsCase?: boolean;
  /** Run no recovery at start (a test calls `recover()` itself). */
  noAutoRecover?: boolean;
}

export interface DevicePushCall {
  request: unknown;
  /** The key id of the caller that signed the call (`CallerAuth`'s admission), undefined when no listed key did. */
  keyId?: string | undefined;
  /** The signature was a fleet member's. */
  fleet?: boolean | undefined;
  /** The nonce of the call's signature: what an answer is bound to. */
  nonce?: string | undefined;
}

type DeviceOp = PushOp | "put";

interface Args {
  op: DeviceOp;
  pushId: string;
  epk: string;
  waitMs: number;
  doc?: { inline: string } | { ref: string; sha256: string; bytes: number };
  name?: string;
  offset?: number;
  total?: number;
  data?: string;
}

const B64U = /^[A-Za-z0-9_-]+$/;
const OBJECT_NAME = /^[cd]-[0-9a-f]{64}$/;

/** Whether a request is a call of the device push tool. */
export function isDevicePushCall(request: unknown): boolean {
  const r = request as { method?: unknown; params?: { name?: unknown } } | null;
  return !!r && typeof r === "object" && r.method === "tools/call" && r.params?.name === DEVICE_PUSH_TOOL;
}

const idOf = (request: unknown): unknown => {
  const r = request as { id?: unknown } | null;
  return r && typeof r === "object" && r.id !== undefined ? r.id : null;
};

const rpcError = (request: unknown, code: number, message: string, data: Record<string, unknown>): unknown => ({ jsonrpc: "2.0", id: idOf(request), error: { code, message, data } });

const textOf = (op: string, status: string, code: string | null): string => `push ${op}: ${status}${code ? " (" + code + ")" : ""}`;

function parseArgs(request: unknown): Args | undefined {
  const r = request as { params?: { arguments?: unknown } } | null;
  const a = r?.params?.arguments as Record<string, unknown> | undefined;
  if (!a || typeof a !== "object" || Array.isArray(a) || a.v !== 1) return undefined;
  const op = a.op as string;
  if (!["hello", "plan", "put", "apply", "status", "abort"].includes(op)) return undefined;
  if (!isPushId(a.pushId) || typeof a.epk !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(a.epk)) return undefined;
  let waitMs = 0;
  if (a.waitMs !== undefined) {
    if (typeof a.waitMs !== "number" || !Number.isInteger(a.waitMs) || a.waitMs < 0 || a.waitMs > MAX_WAIT_MS) return undefined;
    waitMs = a.waitMs;
  }
  const out: Args = { op: op as DeviceOp, pushId: a.pushId as string, epk: a.epk, waitMs };
  if (op === "plan" || op === "apply") {
    const d = a.doc as Record<string, unknown> | undefined;
    if (!d || typeof d !== "object") return undefined;
    if (typeof d.inline === "string") {
      if (d.inline.length === 0 || d.inline.length > INLINE_MAX || !B64U.test(d.inline)) return undefined;
      out.doc = { inline: d.inline };
    } else if (typeof d.ref === "string" && /^d-[0-9a-f]{64}$/.test(d.ref) && isHex64(d.sha256) && typeof d.bytes === "number" && Number.isInteger(d.bytes) && d.bytes > 0 && d.bytes <= DOC_MAX_BYTES) {
      out.doc = { ref: d.ref, sha256: d.sha256, bytes: d.bytes };
    } else return undefined;
  } else if (op === "put") {
    if (typeof a.name !== "string" || !OBJECT_NAME.test(a.name)) return undefined;
    if (typeof a.offset !== "number" || !Number.isSafeInteger(a.offset) || a.offset < 0) return undefined;
    if (typeof a.total !== "number" || !Number.isSafeInteger(a.total) || a.total < 1) return undefined;
    if (typeof a.data !== "string" || a.data.length === 0 || a.data.length > Math.ceil((PUT_BYTES * 4) / 3) + 4 || !B64U.test(a.data)) return undefined;
    out.name = a.name;
    out.offset = a.offset;
    out.total = a.total;
    out.data = a.data;
  }
  return out;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

export class DevicePush {
  private readonly o: DevicePushOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly platform: NodeJS.Platform;
  /** The real push root, or undefined when push is off for want of a good one. */
  readonly root: string | undefined;
  private readonly rootProblem: string | undefined;
  /** Why the root that was given was refused, in the words a caller may be told. */
  private readonly rootRefusal: RootRefusal | undefined;
  private readonly sessions = new Map<string, Session>();
  private readonly rootMutex = new Mutex();
  private key: PushKey | undefined;
  private recovered = false;
  private recoverJob: Promise<RecoverReport | undefined> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private folds: boolean | undefined;

  constructor(options: DevicePushOptions) {
    this.o = options;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    if (this.platform === "win32") this.rootProblem = "push is off on Windows";
    else if (options.root === undefined) this.rootProblem = "no --push-root";
    if (this.rootProblem === undefined) {
      const checked = checkPushRoot(options.root!, {
        home: options.home ?? homedir(),
        callersFile: options.callersFile,
        stateDir: options.stateDir,
        configDir: options.configDir ?? dirname(defaultConfigPath()),
        activityLog: options.activityLog,
        pushIn: options.pushIn,
        pushOut: options.pushOut,
        execPath: options.execPath ?? process.execPath,
        ...(options.scriptPath !== undefined || scriptPathOfBun() !== undefined ? { scriptPath: options.scriptPath ?? scriptPathOfBun()! } : {}),
      });
      if (checked.ok) this.root = checked.root;
      else {
        this.rootProblem = checked.why;
        this.rootRefusal = checked.kind;
        this.root = undefined;
        options.log(`push: device push is off: ${checked.why}`);
      }
    }
    if (this.root !== undefined) {
      try {
        this.key = loadOrCreatePushKey(join(options.stateDir, PUSH_KEY_FILE));
      } catch (err) {
        options.log(`push: the push key cannot be made (${errText(err)}); device push is off`);
        this.rootProblem = "no push key";
        this.rootRefusal = "no-key";
        this.root = undefined;
      }
    }
    if (this.root !== undefined && !options.noAutoRecover) this.startRecovery();
    else if (this.root !== undefined) this.recovered = true;
    if (this.root !== undefined) {
      this.timer = setInterval(() => void this.recover().catch(() => undefined), HOUR_MS);
      this.timer.unref?.();
    }
  }

  /** Whether the device offers push at all now (the root and the key are good). */
  get on(): boolean {
    return this.root !== undefined;
  }

  /** Whether start-up recovery has finished: until it has, every call is answered `busy`. */
  get recoveryDone(): boolean {
    return this.recovered;
  }

  private readonly folding = new Set<Promise<void>>();

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const s of this.sessions.values()) s.job?.kill();
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private async foldsCase(): Promise<boolean> {
    if (this.o.foldsCase !== undefined) return this.o.foldsCase;
    // Loaded when first needed: fleet-sync is large and a device that is never pushed to does not need it.
    this.folds ??= (await import("./fleet-sync.ts")).foldsCase(this.root!);
    return this.folds;
  }

  // ---- recovery ----------------------------------------------------------------------------------------------------------------------------------------

  private startRecovery(): void {
    if (!existsSync(join(gitDirOf(this.root!), "push"))) {
      this.recovered = true;
      return;
    }
    void this.recover().then(
      (report) => {
        if (report) this.recovered = true;
        else if (!this.closed) {
          this.retryTimer = setTimeout(() => this.startRecovery(), 30_000);
          this.retryTimer.unref?.();
        }
      },
      () => undefined,
    );
  }

  /** Recovery, then the prune, in the worker, under the root lock. Resolves to its report, or undefined when it did not run to the end. One at a time. */
  recover(): Promise<RecoverReport | undefined> {
    if (this.root === undefined) return Promise.resolve(undefined);
    this.recoverJob ??= (async () => {
      try {
        const handle = await this.spawnJob({ v: 1, job: "recover", root: this.root! });
        const out = await handle.done;
        if (out.result?.job === "recover") {
          this.recovered = true;
          for (const r of out.result.recovered) this.o.log(`push: recovery of ${r.pushId}: ${r.outcome}`);
          return { recovered: out.result.recovered, pruned: out.result.pruned } satisfies RecoverReport;
        }
        this.o.log(`push: recovery did not finish (exit ${out.code})`);
        return undefined;
      } catch (err) {
        this.o.log(`push: recovery failed (${errText(err)})`);
        return undefined;
      } finally {
        this.recoverJob = undefined;
      }
    })();
    return this.recoverJob;
  }

  private async spawnJob(job: WorkerJob, onProgress?: (p: Extract<WorkerLine, { progress: unknown }>["progress"]) => void): Promise<JobHandle> {
    const cmd = this.o.workerCmd ?? (await defaultWorkerCommand(this.env));
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: workerEnv(this.env) });
    let result: WorkerResult | undefined;
    let buffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        try {
          const parsed = JSON.parse(line) as WorkerLine;
          if ("result" in parsed) result = parsed.result;
          else if ("progress" in parsed) onProgress?.(parsed.progress);
        } catch {
          // not a line of ours
        }
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (text: string) => this.o.log(`push worker: ${text.trimEnd().slice(0, 500)}`));
    const done = new Promise<{ result?: WorkerResult; code: number | null }>((resolveDone) => {
      child.once("error", (err) => {
        this.o.log(`push: the worker could not start (${errText(err)})`);
        resolveDone({ code: null });
      });
      child.once("close", (code) => resolveDone({ ...(result ? { result } : {}), code }));
    });
    // The child enforces its own 30-minute deadline; this is for one that does not.
    const killer = setTimeout(() => child.kill("SIGKILL"), PARENT_KILL_MS);
    killer.unref?.();
    void done.then(() => clearTimeout(killer));
    child.stdin!.on("error", () => undefined);
    child.stdin!.end(JSON.stringify(job));
    return { kind: job.job, child, startedAt: this.now(), done, kill: () => child.kill("SIGKILL") };
  }

  // ---- sessions ------------------------------------------------------------------------------------------------------------------------------------------

  private session(pushId: string): Session | undefined {
    const known = this.sessions.get(pushId);
    if (known) return known;
    const state = readState(this.root!, pushId);
    if (!state) return undefined;
    const parts = new Map<string, Part>();
    let used = 0;
    try {
      for (const name of readdirSync(objectsDirOf(this.root!, pushId))) {
        const complete = OBJECT_NAME.test(name);
        const m = /^([cd]-[0-9a-f]{64})\.part$/.exec(name);
        const object = complete ? name : m?.[1];
        if (!object) continue;
        const size = statSync(join(objectsDirOf(this.root!, pushId), name)).size;
        used += size;
        parts.set(object, { total: state.objects[object] ?? (complete ? size : size), have: size });
      }
    } catch {
      // no objects yet
    }
    const s: Session = { state, mu: new Mutex(), parts, used, progress: { phase: "scanning", done: 0, total: 0 }, flushedAt: this.now(), dirty: false };
    this.sessions.set(pushId, s);
    return s;
  }

  /** The objects held, as they are on disk now. */
  private rescan(s: Session): void {
    const dir = objectsDirOf(this.root!, s.state.pushId);
    for (const [name, p] of [...s.parts]) {
      const file = join(dir, p.have === p.total ? name : name + ".part");
      if (!existsSync(file)) {
        s.used -= p.have;
        s.parts.delete(name);
      }
    }
  }

  private writeState(s: Session): void {
    s.state.objects = Object.fromEntries([...s.parts].map(([name, p]) => [name, p.total]));
    writeJson(stateFileOf(this.root!, s.state.pushId), s.state);
    s.flushedAt = this.now();
    s.dirty = false;
  }

  private touch(s: Session): void {
    s.state.lastAt = this.now();
    s.dirty = true;
  }

  /** Fold what the child (and the journal) say into `state.json`; a phase never goes backwards. Under the push's mutex. */
  private fold(s: Session, exited?: { code: number | null; hadResult: boolean }): void {
    const root = this.root!;
    const eff = effectivePhase(root, s.state);
    const st = s.state;
    const was = st.phase;
    if (was === "planning") {
      if (eff.phase === "planned" && eff.plan?.ok === true) {
        const body = eff.plan.body;
        const budget = Math.max(st.budget, Math.ceil(1.02 * body.changedBytes) + BUDGET_BASE);
        const free = this.freeOf(root);
        if (free !== undefined && free - FREE_MARGIN < budget) {
          st.phase = "open";
          st.lastRefusal = { op: "plan", code: "no-space" };
        } else {
          st.phase = "planned";
          st.budget = budget;
          delete st.lastRefusal;
        }
      } else if (eff.plan && !eff.plan.ok) {
        st.phase = "open";
        st.lastRefusal = { op: "plan", code: eff.plan.code, ...(eff.plan.reason ? { reason: eff.plan.reason } : {}), ...(eff.plan.retryAfterMs ? { retryAfterMs: eff.plan.retryAfterMs } : {}) };
        delete st.planSha;
      } else if (exited && !s.job) {
        st.phase = "open";
        st.lastRefusal = { op: "plan", code: "internal", detail: `the scan ended without an answer (exit ${exited.code})` };
        delete st.planSha;
      } else if (st.jobAt !== undefined && this.now() - st.jobAt > PARENT_KILL_MS && !s.job) {
        st.phase = "open";
        st.lastRefusal = { op: "plan", code: "timeout" };
        delete st.planSha;
      }
    } else if (was === "applying") {
      if (eff.retry === true && eff.result) {
        st.phase = "planned";
        const r = eff.result;
        st.lastRefusal = { op: "apply", code: r.code ?? "internal", ...(r.missing ? { missing: r.missing } : {}), ...(r.names ? { names: r.names } : {}), ...(r.paths ? { paths: r.paths } : {}), ...(r.reason ? { reason: r.reason } : {}), ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}) };
        removeStagingFile(resultFileOf(root, st.pushId));
        // The worker deleted a damaged object: what is held is what is on disk.
        this.rescan(s);
      } else if (eff.phase === "done" || eff.phase === "rolled-back" || eff.phase === "anomaly") {
        st.phase = eff.phase;
        if (eff.kept === true) st.kept = true;
      } else if (exited && !s.job && eff.phase === "applying" && !eff.journal) {
        st.phase = "planned";
        st.lastRefusal = { op: "apply", code: "internal", detail: `the apply ended without a result (exit ${exited.code})` };
      } else if (!eff.journal && !s.job && st.jobAt !== undefined && this.now() - st.jobAt > PARENT_KILL_MS) {
        st.phase = "planned";
        st.lastRefusal = { op: "apply", code: "timeout" };
      }
    } else if (was === "planned" && eff.retry === true) {
      // A result that says "again" was left by a worker and not yet folded.
    }
    if (st.phase !== was) {
      this.touch(s);
      // Called from a worker's exit as much as from a call: a state that cannot be written now (the root is gone, the disk is full) is logged, not thrown. The
      // phase is held in memory, and the next write or the next scan of the root repairs the file.
      try {
        this.writeState(s);
      } catch (err) {
        this.o.log(`push: the state of ${s.state.pushId} could not be written: ${errText(err)}`);
      }
    }
  }

  private async run<T>(s: Session, fn: () => Promise<T> | T): Promise<T> {
    return s.mu.run(fn);
  }

  /** Wait until the push is no longer planning or applying, or `waitMs` has passed. Never holds the push's mutex. */
  private async waitSettled(s: Session, waitMs: number): Promise<void> {
    const until = this.now() + waitMs;
    for (;;) {
      await this.run(s, () => this.fold(s));
      if (s.state.phase !== "planning" && s.state.phase !== "applying") return;
      const left = until - this.now();
      if (left <= 0) return;
      const tick = new Promise((r) => setTimeout(r, Math.min(250, left)));
      await Promise.race([s.job ? s.job.done : tick, tick]);
    }
  }

  // ---- the entry ------------------------------------------------------------------------------------------------------------------------------------------

  /** One `prime.push` call, after `CallerAuth` has admitted it. Returns the JSON-RPC response. */
  async handle(call: DevicePushCall): Promise<unknown> {
    const request = call.request;
    // 1. Signed by a listed caller, not as a fleet member.
    if (call.keyId === undefined || call.fleet === true || call.nonce === undefined) return rpcError(request, RPC_NOT_A_CALLER, "not-a-caller", { code: "not-a-caller" });
    // 3. A fleet space is pushed to with `prime fleets push`.
    if (existsSync(fleetCallersPathFor(this.o.callersFile)) || (this.o.pushOut !== undefined && agentIsFresh(this.o.pushOut, this.now()))) {
      return rpcError(request, RPC_USE_FLEET_PUSH, "use-fleet-push", { code: "use-fleet-push" });
    }
    // 4. Push is on.
    const off = this.pushOff();
    if (off) return rpcError(request, RPC_PUSH_OFF, "push-off", { code: "push-off", reason: off, ...(off === "root-refused" ? { rootRefusal: this.rootRefusal } : {}) });
    if (!this.recovered) return rpcError(request, RPC_BUSY, "busy", { code: "busy", retryAfterMs: 2000 });
    // 5. The arguments.
    const args = parseArgs(request);
    if (!args) return rpcError(request, RPC_INVALID_ARGS, `invalid arguments for ${DEVICE_PUSH_TOOL}`, { code: "bad-args" });
    const received = this.now();
    try {
      return await this.dispatch(call as DevicePushCall & { keyId: string; nonce: string }, args);
    } catch (err) {
      this.o.log(`push: ${args.op} ${args.pushId}: ${errText(err)}`);
      // An unexpected error crosses the gateway only sealed.
      try {
        return this.sealed(call as DevicePushCall & { nonce: string }, args, { status: "refused", code: "internal", detail: errText(err) });
      } catch {
        return rpcError(request, RPC_INTERNAL, "internal error", { code: "internal" });
      }
    } finally {
      const took = this.now() - received;
      if (args.op === "put" && took > SLOW_PUT_MS) this.o.log(`push: a put took ${took} ms from receipt to reply`);
    }
  }

  private pushOff(): PushOff | undefined {
    if (this.platform === "win32") return "windows";
    if (this.env.PRIME_DEVICE_PUSH === "off") return "switched-off";
    if (this.o.disallowedTools?.includes(DEVICE_PUSH_TOOL)) return "disallowed";
    if (this.root === undefined) return this.rootRefusal !== undefined ? "root-refused" : "no-push-root";
    return undefined;
  }

  private async dispatch(call: DevicePushCall & { keyId: string; nonce: string }, args: Args): Promise<unknown> {
    if (args.op === "hello") return this.rootMutex.run(() => this.hello(call, args));
    const s = this.session(args.pushId);
    if (!s) {
      if (args.op === "put") return this.clear(call, { status: "refused", code: "unknown-push", have: 0 });
      return this.sealed(call, args, { status: "refused", code: "unknown-push" });
    }
    // 6. Ownership: the caller key and the epk recorded at hello.
    // An abort or a status of a push from an earlier run (`--abort <pushId>`) may come from a caller that lost that run's `epk`: it is the caller's key that owns the
    // push, and the answer is sealed to the `epk` this call brings. Everything that changes what the push holds needs the epk too.
    const keyOnly = args.op === "abort" || args.op === "status";
    if (s.state.keyId !== call.keyId || (s.state.epk !== args.epk && !keyOnly)) return rpcError(call.request, RPC_NOT_A_CALLER, "not-a-caller", { code: "not-a-caller" });
    switch (args.op) {
      case "put":
        return this.put(call, args, s);
      case "plan":
        return this.plan(call, args, s);
      case "apply":
        return this.apply(call, args, s);
      case "status":
        return this.status(call, args, s);
      case "abort":
        return this.abort(call, args, s);
    }
    return rpcError(call.request, RPC_INVALID_ARGS, `invalid arguments for ${DEVICE_PUSH_TOOL}`, { code: "bad-args" });
  }

  // ---- answers ------------------------------------------------------------------------------------------------------------------------------------------

  private limitsBody(): { files: number; bytes: number; fileBytes: number; putBytes: number } {
    return { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes, putBytes: PUT_BYTES };
  }

  /** A clear answer (a `put`'s): status, code and `have`, never sealed. */
  private clear(call: DevicePushCall, body: { status: "ok" | "gap" | "refused"; code: string | null; have: number }): unknown {
    const code = body.code ?? null;
    return {
      jsonrpc: "2.0",
      id: idOf(call.request),
      result: { content: [{ type: "text", text: textOf("put", body.status, code) }], structuredContent: { v: 1, status: body.status, code, have: body.have }, isError: body.status === "refused" },
    };
  }

  /** A sealed answer: the body is signed by the reply key and sealed to the push's `epk`; the clear status and code must equal the signed ones. */
  private sealed(call: { request: unknown; nonce: string }, args: Args, body: { status: string; code?: string | null; [k: string]: unknown }, scopeKeyId?: string): unknown {
    const replyKey = this.o.replyKey();
    if (!replyKey) throw new Error("the reply key is not available");
    const s = this.sessions.get(args.pushId);
    const keyId = args.op === "hello" ? "" : (scopeKeyId ?? s?.state.pushKeyId ?? this.key?.keyId ?? "");
    const binding: AnswerBinding = { scope: { kind: "device", deviceId: this.o.deviceId, keyId }, pushId: args.pushId, op: args.op as PushOp, member: this.o.deviceId, callNonce: call.nonce };
    // `status` also says what else is left on this root (never for the push that is the subject).
    const left = args.op === "status" && body.unfinished === undefined ? this.unfinished().filter((u) => u.pushId !== args.pushId) : [];
    const full = { v: 1, pushId: args.pushId, member: this.o.deviceId, ...body, ...(left.length > 0 ? { unfinished: left } : {}), code: body.code ?? null };
    let out;
    try {
      out = sealAnswer(binding, args.epk, full, replyKey);
    } catch (err) {
      // An answer over the cap (`MAX_ANSWER_BYTES`) is a refusal for being too much: the plan names too many files. Any other fault of the binding is an
      // internal error (answered sealed, if it can be, by the caller of this).
      if (!(err instanceof AnswerError) || !/too large/.test(err.message)) throw err;
      return this.sealed(call, args, { status: "refused", code: "limits", reason: "dest has too many files for one plan: push a narrower dest" }, scopeKeyId);
    }
    const code = full.code;
    return {
      jsonrpc: "2.0",
      id: idOf(call.request),
      result: { content: [{ type: "text", text: textOf(args.op, body.status, code) }], structuredContent: { v: 1, status: body.status, code, seq: null, sealed: out.sealed }, isError: body.status === "refused" },
    };
  }

  // ---- hello ------------------------------------------------------------------------------------------------------------------------------------------------

  /**
   * The pushes on this root that did not end cleanly: a journal that is not at its end, an anomaly, and a rolled-back push whose originals stay in `b/`.
   * `acknowledged` says the caller has seen it (an abort); an acknowledged one no longer blocks a new push.
   */
  private unfinished(): UnfinishedPush[] {
    const root = this.root!;
    const { journals, unreadable } = listJournals(gitDirOf(root));
    const out: UnfinishedPush[] = [];
    const entry = (pushId: string, phase: string, items: number): UnfinishedPush => ({
      pushId,
      phase,
      backups: `${PUSH_DIR}/push/${pushId}/b`,
      items,
      acknowledged: typeof readJson<{ acknowledgedAt?: unknown }>(stateFileOf(root, pushId))?.acknowledgedAt === "number",
    });
    for (const j of journals) {
      if (j.phase === "published") continue;
      if (j.phase === "rolled-back") {
        if (readJson<ResultFile>(resultFileOf(root, j.pushId))?.phase === "rolled-back-kept") out.push(entry(j.pushId, "rolled-back-kept", j.items.length));
        continue;
      }
      out.push(entry(j.pushId, j.phase, j.items.length));
    }
    for (const id of unreadable) out.push(entry(id, "unreadable", 0));
    return out;
  }

  /** What stops a new push: an anomaly or a journal that is not at its end (and has no child at work), until it is acknowledged. */
  private blockers(): UnfinishedPush[] {
    return this.unfinished().filter((u) => (u.phase === "anomaly" || u.phase === "writing" || u.phase === "written" || u.phase === "rolling-back") && !u.acknowledged && !this.sessions.get(u.pushId)?.job);
  }

  private ensureKey(): PushKey {
    // Made at start; made again here if the file went missing since.
    if (!this.key || !existsSync(join(this.o.stateDir, PUSH_KEY_FILE))) this.key = loadOrCreatePushKey(join(this.o.stateDir, PUSH_KEY_FILE));
    return this.key;
  }

  private async hello(call: DevicePushCall & { keyId: string; nonce: string }, args: Args): Promise<unknown> {
    const root = this.root!;
    const key = this.ensureKey();
    ensureGitDir(root);
    const known = this.session(args.pushId);
    if (known) {
      if (known.state.keyId !== call.keyId || known.state.epk !== args.epk) return rpcError(call.request, RPC_NOT_A_CALLER, "not-a-caller", { code: "not-a-caller" });
      return this.sealed(call, args, this.helloBody(key));
    }
    // A push that did not end (an anomaly, a journal left half done) holds the root until the caller has looked at it: it is not retried.
    const stuck = this.blockers().filter((u) => u.pushId !== args.pushId);
    if (stuck.length > 0) return this.sealed(call, args, { status: "refused", code: "unfinished-push", retryAfterMs: null, pushKey: key.pubB64, keyId: key.keyId, unfinished: stuck });
    // One push per root: another that is open (or applying) holds it. One that was never planned (or planned and left) and has been idle for ten minutes with no
    // journal is taken over; nothing else is.
    for (const id of readdirSync(join(gitDirOf(root), "push"))) {
      if (!/^[A-Za-z0-9_-]{22}$/.test(id) || id === args.pushId) continue;
      const other = this.session(id);
      if (!other) continue;
      await this.run(other, () => this.fold(other));
      const eff = effectivePhase(root, other.state);
      if (TERMINAL.has(eff.phase) || eff.phase === "anomaly") continue;
      const idle = this.now() - other.state.lastAt;
      if ((eff.phase === "open" || eff.phase === "planned") && idle > TAKEOVER_IDLE_MS && !eff.journal && !other.job) {
        const real = stagingDirIfReal(gitDirOf(root), id);
        if (real) rmSync(real, { recursive: true, force: true });
        this.sessions.delete(id);
        continue;
      }
      // An open or planned push that is idle is released by the next hello after ten minutes of silence; the caller is told how long that is.
      const takeoverInMs = (eff.phase === "open" || eff.phase === "planned") && !eff.journal && !other.job ? Math.max(0, TAKEOVER_IDLE_MS - idle) : undefined;
      return this.sealed(call, args, { status: "refused", code: "busy", retryAfterMs: 5000, ...(takeoverInMs !== undefined ? { takeoverInMs } : {}) });
    }
    const now = this.now();
    const state: PushState = { v: 1, pushId: args.pushId, keyId: call.keyId, epk: args.epk, pushKeyId: key.keyId, phase: "open", budget: BUDGET_BASE, objects: {}, lastAt: now, createdAt: now };
    ensureStagingDir(gitDirOf(root), args.pushId);
    writeJson(stateFileOf(root, args.pushId), state);
    this.sessions.set(args.pushId, { state, mu: new Mutex(), parts: new Map(), used: 0, progress: { phase: "scanning", done: 0, total: 0 }, flushedAt: now, dirty: false });
    return this.sealed(call, args, this.helloBody(key));
  }

  private helloBody(key: PushKey): { status: string; code: null; [k: string]: unknown } {
    const free = this.freeOf(this.root!);
    return {
      status: "ready",
      code: null,
      deviceId: this.o.deviceId,
      pushKey: key.pubB64,
      keyId: key.keyId,
      root: this.root!,
      caps: CAPS,
      limits: this.limitsBody(),
      free: free ?? null,
      unfinished: this.unfinished(),
    };
  }

  // ---- put ------------------------------------------------------------------------------------------------------------------------------------------------------

  private async put(call: DevicePushCall & { keyId: string; nonce: string }, args: Args, s: Session): Promise<unknown> {
    return this.run(s, async () => {
      this.fold(s);
      const phase = s.state.phase;
      if (phase === "planning" || phase === "applying") return this.clear(call, { status: "refused", code: "busy", have: 0 });
      if (phase !== "open" && phase !== "planned") return this.clear(call, { status: "refused", code: "unknown-push", have: 0 });
      if (this.rekeyed(s)) return this.clear(call, { status: "refused", code: "device-rekeyed", have: 0 });
      const name = args.name!;
      const offset = args.offset!;
      const total = args.total!;
      const data = Buffer.from(args.data!, "base64url");
      if (data.length === 0 || data.length > PUT_BYTES) return this.clear(call, { status: "refused", code: "bad-doc", have: 0 });
      const cap = name.startsWith("d-") ? DOC_MAX_BYTES : MAX_OBJECT_BYTES;
      if (total > cap || offset + data.length > total) return this.clear(call, { status: "refused", code: "bad-doc", have: s.parts.get(name)?.have ?? 0 });
      let part = s.parts.get(name);
      if (part && part.total !== total) return this.clear(call, { status: "refused", code: "bad-doc", have: part.have });
      this.touch(s);
      // A slice held already (or inside what is held) changes nothing.
      if (part && offset + data.length <= part.have) return this.clear(call, { status: "ok", code: null, have: part.have });
      const have = part?.have ?? 0;
      if (offset !== have) return this.clear(call, { status: "gap", code: null, have });
      // The budget is for everything held: a slice past it is refused (`limits`), the first slice of an object that could never fit too.
      const first = part === undefined;
      if (s.used + data.length > s.state.budget || (first && total > s.state.budget - s.used)) return this.clear(call, { status: "refused", code: "limits", have });
      const dir = stagingSubdir(gitDirOf(this.root!), s.state.pushId, "o");
      const file = join(dir, name + ".part");
      const fh = await openFile(file, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0), 0o600);
      try {
        const st = await fh.stat();
        if (!st.isFile()) return this.clear(call, { status: "refused", code: "bad-doc", have });
        if (st.size !== have) return this.clear(call, { status: "gap", code: null, have: st.size });
        await fh.write(data, 0, data.length);
      } finally {
        await fh.close();
      }
      part ??= { total, have: 0 };
      part.have += data.length;
      s.parts.set(name, part);
      s.used += data.length;
      let flush = first;
      if (part.have === total) {
        // A `d-` object must hash to its own name; an object that does not is deleted.
        if (name.startsWith("d-") && (await hashFileAsync(file)) !== name.slice(2)) {
          try {
            assertRealDirInside(gitDirOf(this.root!), dir, "staging directory");
            rmSync(file, { force: true });
          } catch {}
          s.used -= part.have;
          s.parts.delete(name);
          this.writeState(s);
          return this.clear(call, { status: "refused", code: "chunk-corrupt", have: 0 });
        }
        renameSync(file, join(dir, name));
        flush = true;
      }
      if (flush || this.now() - s.flushedAt > STATE_FLUSH_MS) this.writeState(s);
      return this.clear(call, { status: "ok", code: null, have: part.have });
    });
  }

  // ---- plan ---------------------------------------------------------------------------------------------------------------------------------------------------

  private async docBytes(s: Session, doc: NonNullable<Args["doc"]>): Promise<Buffer> {
    if ("inline" in doc) return Buffer.from(doc.inline, "base64url");
    const part = s.parts.get(doc.ref);
    if (!part || part.have !== part.total || part.total !== doc.bytes || doc.ref.slice(2) !== doc.sha256) throw new FormatError("bad-doc", "the document is not held");
    const gitDir = gitDirOf(this.root!);
    assertPushStagingDir(gitDir, s.state.pushId);
    const objects = objectsDirOf(this.root!, s.state.pushId);
    assertRealDirInside(this.root!, objects, "staging directory");
    const body = await readRegularFileAsync(join(objects, doc.ref), DOC_MAX_BYTES);
    if (body.length !== doc.bytes || sha256Hex(body) !== doc.sha256) throw new FormatError("bad-doc", "the document is not the one that was named");
    return body;
  }

  private freeOf(dir: string): number | undefined {
    return this.o.free ? this.o.free() : freeBytes(dir);
  }

  /** The push key was made again since this push said hello: the documents sealed to the old one cannot be opened. */
  private rekeyed(s: Session): boolean {
    return s.state.pushKeyId !== this.ensureKey().keyId;
  }

  private scope(s: Session): DeviceScope {
    return { kind: "device", deviceId: this.o.deviceId, keyId: s.state.pushKeyId };
  }

  private docRefusal(err: unknown): string {
    if (err instanceof FormatError) return err.code === "bad-signature" ? "bad-signature" : "bad-doc";
    if (err instanceof EnvelopeError) return "bad-doc";
    return "bad-doc";
  }

  private async plan(call: DevicePushCall & { keyId: string; nonce: string }, args: Args, s: Session): Promise<unknown> {
    const root = this.root!;
    const early = await this.run(s, async (): Promise<unknown | undefined> => {
      this.fold(s);
      const phase = s.state.phase;
      if (phase === "aborted") return this.sealed(call, args, { status: "refused", code: "unknown-push" });
      if (phase === "done" || phase === "rolled-back" || phase === "anomaly") return this.terminalAnswer(call, args, s);
      if (phase === "applying") return this.sealed(call, args, { status: "refused", code: "busy", retryAfterMs: 5000 });
      if (this.rekeyed(s)) return this.sealed(call, args, { status: "refused", code: "device-rekeyed" });
      let docBytes: Buffer;
      try {
        docBytes = await this.docBytes(s, args.doc!);
      } catch (err) {
        return this.sealed(call, args, { status: "refused", code: this.docRefusal(err) });
      }
      const docSha = sha256Hex(docBytes);
      // The same document again: the stored answer, or still running.
      if (s.state.planSha === docSha && (phase === "planning" || phase === "planned")) return undefined;
      if (phase === "planning") return this.sealed(call, args, { status: "refused", code: "busy", retryAfterMs: 5000 });
      let plan: Plan;
      let planBytes: Buffer;
      try {
        const scope = this.scope(s);
        planBytes = openEnvelope(docBytes, { kind: "plan", pushId: args.pushId, scope, secrets: [this.ensureKey().secret] }).docBytes;
        plan = decodePlan(planBytes, scope);
      } catch (err) {
        this.o.log(`push: the plan ${args.pushId} was refused (${errText(err)})`);
        return this.sealed(call, args, { status: "refused", code: this.docRefusal(err) });
      }
      if (plan.pushId !== args.pushId || plan.epk !== args.epk) return this.sealed(call, args, { status: "refused", code: "bad-doc" });
      if (callerKeyIdOf(Buffer.from(plan.callerSpub, "base64url")) !== call.keyId) return this.sealed(call, args, { status: "refused", code: "not-a-caller" });
      if (plan.dest !== "" && isReservedPath(plan.dest)) return this.sealed(call, args, { status: "refused", code: "invalid-path" });
      // The plaintext plan is kept for the worker, 0600, and purged with the objects.
      writeFileSyncAtomic(planBinOf(root, args.pushId), planBytes);
      removeStagingFile(planAnswerOf(root, args.pushId));
      s.state.phase = "planning";
      s.state.planSha = docSha;
      s.state.plan = { dest: plan.dest, delete: plan.delete, force: plan.force };
      s.state.jobAt = this.now();
      delete s.state.lastRefusal;
      this.touch(s);
      this.writeState(s);
      s.progress = { phase: "scanning", done: 0, total: 0 };
      await this.startJob(s, { v: 1, job: "plan", root, pushId: args.pushId, deviceId: this.o.deviceId, keyId: s.state.pushKeyId, foldsCase: await this.foldsCase() });
      return undefined;
    });
    if (early !== undefined) return early;
    await this.waitSettled(s, args.waitMs);
    return this.run(s, () => this.answerFor(call, args, s));
  }

  /** Start the child of a plan or an apply, and fold what it leaves when it exits. Under the push's mutex. */
  private async startJob(s: Session, job: WorkerJob): Promise<void> {
    const handle = await this.spawnJob(job, (p) => {
      s.progress = p;
    });
    s.job = handle;
    // Nothing waits for this chain, so nothing may leave it as a rejection: an unhandled one ends the process (a host's `prime serve`, or a space's PID 1).
    const folding: Promise<void> = handle.done
      .then(async (out) => {
        // After close() (a test, a shutdown) the root may be gone: nothing is written for a job that was killed.
        if (this.closed) return;
        await s.mu.run(() => {
          if (s.job === handle) s.job = undefined;
          this.fold(s, { code: out.code, hadResult: out.result !== undefined });
        });
        // An apply that died with a journal that is not at its end is recovered by a worker of its own.
        if (job.job === "apply" && s.state.phase === "applying" && readJournal(gitDirOf(this.root!), s.state.pushId)) {
          await this.recover();
          await s.mu.run(() => this.fold(s));
        }
      })
      .catch((err: unknown) => {
        this.o.log(`push: after the worker of ${job.job} ${s.state.pushId}: ${errText(err)}`);
      })
      .finally(() => {
        this.folding.delete(folding);
      });
    this.folding.add(folding);
  }

  /** Resolves when what was left to do after the workers that ended has been done (a test removes the root after this, not before). */
  async settled(): Promise<void> {
    while (this.folding.size > 0) await Promise.allSettled([...this.folding]);
  }

  // ---- apply ----------------------------------------------------------------------------------------------------------------------------------------------------

  private async apply(call: DevicePushCall & { keyId: string; nonce: string }, args: Args, s: Session): Promise<unknown> {
    const root = this.root!;
    const early = await this.run(s, async (): Promise<unknown | undefined> => {
      this.fold(s);
      switch (s.state.phase) {
        case "applying":
          return undefined;
        case "done":
        case "rolled-back":
        case "anomaly":
          return this.terminalAnswer(call, args, s);
        case "aborted":
          return this.sealed(call, args, { status: "refused", code: "unknown-push" });
        case "open":
        case "planning":
          return this.sealed(call, args, { status: "refused", code: "bad-doc", reason: "the push has no plan" });
        case "planned":
          break;
      }
      if (this.rekeyed(s)) return this.sealed(call, args, { status: "refused", code: "device-rekeyed" });
      let docBytes: Buffer;
      try {
        docBytes = await this.docBytes(s, args.doc!);
      } catch (err) {
        return this.sealed(call, args, { status: "refused", code: this.docRefusal(err) });
      }
      let opened;
      try {
        const scope = this.scope(s);
        opened = openManifestDoc(openEnvelope(docBytes, { kind: "manifest", pushId: args.pushId, scope, secrets: [this.ensureKey().secret] }).docBytes, scope);
      } catch (err) {
        this.o.log(`push: the manifest ${args.pushId} was refused (${errText(err)})`);
        return this.sealed(call, args, { status: "refused", code: this.docRefusal(err) });
      }
      const m = opened.manifest;
      const signer = callerKeyIdOf(Buffer.from(m.callerSpub, "base64url"));
      if (signer !== call.keyId || signer !== s.state.keyId) return this.sealed(call, args, { status: "refused", code: "not-a-caller" });
      if (m.pushId !== args.pushId) return this.sealed(call, args, { status: "refused", code: "bad-doc" });
      const now = this.now();
      if (m.expiresAt <= now) return this.sealed(call, args, { status: "refused", code: "expired" });
      if (m.createdAt > now + CLOCK_SKEW_MS) return this.sealed(call, args, { status: "refused", code: "clock-skew", reason: "the clocks of the caller and of this device are to agree within 10 minutes" });
      const plan = s.state.plan;
      if (!plan || m.dest !== plan.dest || m.delete !== plan.delete || m.force !== plan.force) return this.sealed(call, args, { status: "refused", code: "bad-doc", reason: "the manifest is not for the plan" });
      writeFileSyncAtomic(manifestBinOf(root, args.pushId), opened.manifestBytes);
      removeStagingFile(resultFileOf(root, args.pushId));
      s.state.phase = "applying";
      s.state.jobAt = now;
      delete s.state.lastRefusal;
      this.touch(s);
      this.writeState(s);
      s.progress = { phase: "staging", done: 0, total: 0 };
      await this.startJob(s, { v: 1, job: "apply", root, pushId: args.pushId, deviceId: this.o.deviceId, keyId: s.state.pushKeyId, foldsCase: await this.foldsCase() });
      return undefined;
    });
    if (early !== undefined) return early;
    await this.waitSettled(s, args.waitMs);
    return this.run(s, () => this.answerFor(call, args, s));
  }

  // ---- status, abort -------------------------------------------------------------------------------------------------------------------------------------------

  private async status(call: DevicePushCall & { keyId: string; nonce: string }, args: Args, s: Session): Promise<unknown> {
    await this.waitSettled(s, args.waitMs);
    return this.run(s, () => {
      this.touch(s);
      return this.answerFor(call, args, s);
    });
  }

  private async abort(call: DevicePushCall & { keyId: string; nonce: string }, args: Args, s: Session): Promise<unknown> {
    const root = this.root!;
    const unfinished = await this.run(s, () => {
      this.fold(s);
      const eff = effectivePhase(root, s.state);
      return !s.job && eff.journal !== undefined && (eff.journal.phase === "writing" || eff.journal.phase === "written" || eff.journal.phase === "rolling-back");
    });
    // A journal that is not at its end, with no child running: recovery runs again, and says what became of it.
    let rerun = false;
    if (unfinished) {
      rerun = true;
      await this.recover();
      await this.run(s, () => this.fold(s));
    }
    return this.run(s, () => {
      this.fold(s);
      switch (s.state.phase) {
        case "open":
        case "planned":
        case "planning": {
          s.job?.kill();
          s.job = undefined;
          const dir = stagingDirIfReal(gitDirOf(root), s.state.pushId);
          if (dir) {
            for (const n of ["o", "s", "b"]) rmSync(join(dir, n), { recursive: true, force: true });
            for (const n of ["plan.bin", "manifest.bin", "plan-answer.json", "result.json"]) rmSync(join(dir, n), { force: true });
          }
          s.parts.clear();
          s.used = 0;
          s.state.phase = "aborted";
          this.touch(s);
          this.writeState(s);
          return this.sealed(call, args, { status: "aborted", code: null });
        }
        case "applying":
          return this.answerFor(call, args, s);
        case "aborted":
          return this.sealed(call, args, { status: "aborted", code: null });
        default:
          return this.terminalAnswer(call, args, s, rerun);
      }
    });
  }

  // ---- what a push says of itself ----------------------------------------------------------------------------------------------------------------------

  private haveList(s: Session): Array<[string, number]> {
    return [...s.parts].filter(([, p]) => p.have === p.total).map(([name, p]): [string, number] => [name, p.total]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }

  /** The recorded end of a push that is over: applied, or why not. */
  private terminalAnswer(call: { request: unknown; nonce: string }, args: Args, s: Session, newlyRecovered = false): unknown {
    const root = this.root!;
    const eff = effectivePhase(root, s.state);
    const r = eff.result ?? readJson<ResultFile>(resultFileOf(root, s.state.pushId));
    const j = eff.journal ?? readJournal(gitDirOf(root), s.state.pushId);
    const abortOp = args.op === "abort";
    if (s.state.phase === "done" || eff.phase === "done") {
      const files = r?.files ?? (j ? { written: j.items.filter((i) => i.kind !== "x").length, deleted: j.items.filter((i) => i.kind === "x").length, unchanged: 0 } : { written: 0, deleted: 0, unchanged: 0 });
      return this.sealed(call, args, { status: "applied", code: null, files, rootHash: r?.rootHash ?? (j ? j.root : ""), dirsRemoved: r?.dirsRemoved ?? 0 });
    }
    const backups = `${PUSH_DIR}/push/${s.state.pushId}/b`;
    const anomaly = s.state.phase === "anomaly" || eff.phase === "anomaly";
    const kept = !anomaly && (s.state.kept === true || eff.kept === true);
    // An anomaly the recovery of this very abort has just found is news to the caller: it is told, and acknowledges it with the next abort.
    if (abortOp && anomaly && newlyRecovered && s.state.acknowledgedAt === undefined) {
      return this.sealed(call, args, { status: "anomaly", code: "host-write-anomaly", backups });
    }
    if (abortOp && (anomaly || kept)) {
      // The caller has looked at it: the push stops blocking the root, and its originals stay for a week more. Only this process writes the time.
      if (s.state.acknowledgedAt === undefined) {
        s.state.acknowledgedAt = this.now();
        this.touch(s);
        this.writeState(s);
      }
      return this.sealed(call, args, { status: "acknowledged", code: null, backups, pruneAfter: s.state.acknowledgedAt + ACK_KEEP_MS });
    }
    if (anomaly) {
      return this.sealed(call, args, { status: "refused", code: "host-write-anomaly", backups, ...(s.state.acknowledgedAt !== undefined ? { acknowledged: true } : {}) });
    }
    if (s.state.phase === "aborted") return this.sealed(call, args, { status: "aborted", code: null });
    const code = r?.code ?? "interrupted";
    return this.sealed(call, args, {
      status: r?.status === "refused" ? "refused" : "rolled-back",
      code,
      ...(r?.missing ? { missing: r.missing } : {}),
      ...(r?.names ? { names: r.names } : {}),
      ...(r?.paths ? { paths: r.paths } : {}),
      ...(r?.reason ? { reason: r.reason } : {}),
      ...(r?.detail ? { detail: r.detail } : {}),
      ...(kept ? { backups, kept: r?.kept ?? [], ...(s.state.acknowledgedAt !== undefined ? { acknowledged: true } : {}) } : {}),
    });
  }

  private answerFor(call: { request: unknown; nonce: string }, args: Args, s: Session): unknown {
    const root = this.root!;
    this.fold(s);
    const st = s.state;
    const refused = st.lastRefusal;
    switch (st.phase) {
      case "open": {
        if (refused) return this.sealed(call, args, { status: "refused", code: refused.code, ...(refused.reason ? { reason: refused.reason } : {}), ...(refused.detail ? { detail: refused.detail } : {}), ...(refused.retryAfterMs ? { retryAfterMs: refused.retryAfterMs } : {}) });
        return this.sealed(call, args, { status: "open", code: null });
      }
      case "planning":
        return this.sealed(call, args, { status: "running", code: null, phase: "scanning", done: s.progress.phase === "scanning" ? s.progress.done : 0, total: s.progress.phase === "scanning" ? s.progress.total : 0 });
      case "applying":
        return this.sealed(call, args, { status: "running", code: null, phase: s.progress.phase === "scanning" ? "staging" : s.progress.phase, done: s.progress.done, total: s.progress.total });
      case "planned": {
        if (refused && refused.op === "apply") {
          return this.sealed(call, args, {
            status: "refused",
            code: refused.code,
            ...(refused.missing ? { missing: refused.missing } : {}),
            ...(refused.names ? { names: refused.names } : {}),
            ...(refused.paths ? { paths: refused.paths } : {}),
            ...(refused.reason ? { reason: refused.reason } : {}),
            ...(refused.detail ? { detail: refused.detail } : {}),
            ...(refused.retryAfterMs ? { retryAfterMs: refused.retryAfterMs } : {}),
          });
        }
        const plan = readJson<PlanFile>(planAnswerOf(root, st.pushId));
        if (!plan || !plan.ok) return this.sealed(call, args, { status: "refused", code: "internal" });
        const b = plan.body;
        const free = this.freeOf(root);
        return this.sealed(call, args, {
          status: "planned",
          code: null,
          dest: b.dest,
          verdicts: b.verdicts,
          deletes: b.deletes,
          keptSecret: b.keptSecret,
          held: b.held,
          have: this.haveList(s),
          limits: this.limitsBody(),
          free: free ?? null,
        });
      }
      default:
        return this.terminalAnswer(call, args, s);
    }
  }
}

// ---- small helpers ---------------------------------------------------------------------------------------------------------------------------------------

function writeFileSyncAtomic(file: string, bytes: Buffer): void {
  // plan.bin and manifest.bin hold the decrypted documents (paths and chunk keys): 0600, whole or not at all.
  // Re-verify the staging directory chain right before writing, and open the scratch file no-follow/exclusive.
  const pushIdDir = dirname(file);
  assertPushStagingDir(dirname(dirname(pushIdDir)), basename(pushIdDir));
  const scratch = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = openSync(scratch, fd, 0o600);
    try {
      writeSync(handle, bytes);
    } finally {
      closeSync(handle);
    }
    renameSync(scratch, file);
  } catch (err) {
    rmSync(scratch, { force: true });
    throw err;
  }
}

async function hashFileAsync(file: string): Promise<string> {
  const hash = createHash("sha256");
  const fh = await openFile(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > DOC_MAX_BYTES) throw new Error("not a regular document file");
    const buf = Buffer.alloc(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > DOC_MAX_BYTES) throw new Error("document file too large");
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hash.digest("hex");
}

