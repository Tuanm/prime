// `push` to one device or exposed space, the caller's side: copy a local file or directory into the device's push root (an exposed space's /root/work),
// and report success only once the device says it has applied it.
//
//   hello      the device says it is there, which push key it holds, where its root is and what it takes
//   plan       the entries go to the device sealed to its push key; it says which are new, changed or the same, and what a mirror would delete
//   put        chunk objects, encrypted under this caller's secret, in ordered slices (up to 4 objects at once); the device keeps them under its root
//   apply      the manifest, signed by this machine's caller key and sealed to the device's push key
//   status     long-polled until the device says it has applied the push, or why it has not
//
// Every call is a `prime.push` tool call signed by the caller key, and every reply must be signed by the device's reply key, the one pinned for it
// (`requireSignedReply`: an unsigned or badly signed reply is refused, pinned or not). Every answer but a `put`'s is sealed to this push's `epk` and signed
// again inside; each bound field is checked. An answer that is not authentic stops the push: there is no retry against a gateway that lies.
//
// What is the same as for a fleet comes from `push/build.ts` (the destination, what an answer makes of a plan, the objects, the manifest). The calls to the
// device are behind one small interface (`DevicePushCaller`) so that the whole of it runs in-process against a device engine in tests.

import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { basename } from "node:path";

import type { CallerKey } from "./caller-key.ts";
import { DeviceReplyError, RateLimitedError } from "./client.ts";
import { CliError, HttpError, McpError, NetworkError, OfflineError, TimeoutError, AuthError, UsageError } from "./errors.ts";
import { deletedPercent, isMassDeletion } from "./fleet-mass-delete.ts";
import { keyIdOf } from "./fleet-crypto.ts";
import { collect, protectedByRules, type Collected, type LocalEntry, type SkippedPath } from "./fleet-push-collect.ts";
import { PushError } from "./fleet-push-messages.ts";
import {
  StatCache,
  loadOrCreateSecret,
  originOf,
  pruneResumes,
  readResume,
  removeResume,
  statFilePath,
  writeResume,
  type ResumeFile,
} from "./fleet-push-store.ts";
import type { PushProgress } from "./fleet-push.ts";
import { AnswerError, newEpk, newPushId, openAnswer, type Epk, type PushOp } from "./push/answer.ts";
import { buildManifest, checkLimits, destinationOf, localEntries, planObjects, readChunkSource, sortAnswer, type ChunkSource, type PartRef, type PlannedObject } from "./push/build.ts";
import { encodeChunk, type DeviceScope, type NamingContext } from "./push/chunk.ts";
import { inlineEnvelope, sealEnvelope } from "./push/envelope.ts";
import {
  LIMITS,
  PlanAnswerError,
  checkDevicePlanAnswer,
  encodePlan,
  isPushId,
  type ChunkRow,
  type DevicePlanAnswer,
    type Plan,
  type PlanEntry,
} from "./push/format.ts";

export { PushError } from "./fleet-push-messages.ts";

/** The tool every call is to. */
export const DEVICE_PUSH_TOOL = "prime.push";

// ---- what the caller of this module supplies ------------------------------------------------------------------------------

/** One `prime.push` call, answered: the structured content of the reply, the nonce of the call's signature and the reply key that signed it. */
export interface DeviceCallResult {
  structured: Record<string, unknown>;
  nonce: string;
  /** The raw 32-byte public key of the device's reply key, the one that signed the reply (already checked against the pin). */
  replyKey: Buffer;
}

/**
 * The tool call to the device, through a client that requires every reply to be signed by the pinned reply key and that throws a `RateLimitedError` on a 429.
 * Failures of the transport and of the device's refusals are thrown as the client's own errors (`McpError`, `OfflineError`, `TimeoutError`, ...).
 */
export interface DevicePushCaller {
  call(args: Record<string, unknown>, options: { timeoutMs: number }): Promise<DeviceCallResult>;
}

export interface DevicePushDeps {
  deviceId: string;
  /** The gateway origin this machine is configured with (names the files under `~/.prime/push`). */
  gatewayOrigin: string;
  caller: DevicePushCaller;
  callerKey: CallerKey;
  /** `~/.prime/push` (a test's own directory). */
  storeDir: string;
  /** The real path of a source: the caller applies the push-root rules here (`serve`), or the sensitive-directory rule (the CLI). */
  resolveSrc(src: string): string;
  onProgress?: (p: PushProgress) => void;
  note?: (text: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Replaced in tests: how long a status call waits at the device (default 25 s, then 50 s once an answer came back in time). */
  waitMs?: { initial: number; max: number };
  /** False for a surface that has no `--allow-secret` (default true). */
  allowSecret?: boolean;
  /** Real paths that are never read from, wherever they turn up below a source. */
  sensitive?: readonly string[];
  /** Objects in flight at once (default and most: 4). */
  concurrency?: number;
  /** Tests: hooks between the steps, to stop a push where an interruption would. */
  hooks?: { afterObject?: (name: string) => void | Promise<void>; afterApplySent?: () => void | Promise<void> };
}

export interface DevicePushRequest {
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

export interface UnfinishedPush {
  pushId: string;
  phase: string;
  backups: string;
  items: number;
  /** Someone cleared it with `--abort`: its backups are kept until the device prunes them. */
  acknowledged: boolean;
}

export interface DevicePushResult {
  ok: true;
  pushId: string;
  device: string;
  dest: string;
  status: "applied" | "noop" | "dry-run";
  files: { added: number; changed: number; deleted: number; unchanged: number; skipped: number };
  skipped: SkippedPath[];
  /** With `--delete`: what the push left alone. `protected`: left out of this push (a rule, or something this machine could not send); `secret`: secret-named files only on the device; `tooLarge`: too large for the device to check, deleted only with `--force`. */
  kept: { protected: number; secret: number; tooLarge: number };
  /** With a dry run: what would change (at most 500 rows). */
  changes?: Array<{ path: string; action: "add" | "change" | "delete" }>;
  bytes: { total: number; changedPlain: number; sent: number };
  objects: { total: number; sent: number; resumed: number };
  /** Pushes the device holds that did not finish (a crash left them): where their backups are. */
  unfinished: UnfinishedPush[];
  durationMs: number;
  /** How the uploads went: the calls that put a slice of an object, the slowest of them, the rate of the upload (MiB sent per minute, 0 when nothing was sent), and how often the slice was made smaller because puts were slow. */
  timing: { puts: number; slowestPutMs: number; mibPerMin: number; slicesReduced: number; failedAttempts: number; slowestFailureMs: number };
  dryRun: boolean;
  verified: true;
  /** What a person is told once (the delete warning, git missing, ...). */
  notes?: string[];
}

// ---- constants ------------------------------------------------------------------------------------------------------------

const CALL_SLACK_MS = 15_000;
const WAIT_FIRST_MS = 25_000;
const WAIT_LONG_MS = 50_000;
/** The device refuses a longer wait than this. */
const MAX_WAIT_MS = 50_000;
const PUT_BYTES = 655_360;
/** A slice on a lossy link can take minutes; it is sent again (it is idempotent) only after this. */
const PUT_TIMEOUT_MS = 300_000;
/** The slice follows the link: what it carries in SLICE_SECONDS, between the floor and what the device takes. The link is fast when that is a whole slice of what the device takes: only then more than a little is in the air. */
const SLICE_SECONDS = 2;
const MIN_SLICE_BYTES = 128 * 1024;
/** Until a put has come back fast, no more than this is in the air (one slice at least): parallel flows on a lossy link add no goodput, only connection set-ups and resets. */
const SLOW_IN_FLIGHT_BYTES = 512 * 1024;
const SLOW_IN_FLIGHT_PUTS = 2;
const OBJECTS_AT_ONCE = 4;
const MAX_RESTARTS = 1;
const MAX_TRIES = 5;
const MAX_RETRY_AFTER_MS = 60_000;
/** No call of the push answered for this long, and the connection keeps failing: the push is given up (it can be resumed, and nothing was aborted). */
const NETWORK_GIVE_UP_MS = 10 * 60_000;
/** Until the first call of a run has been answered, a failing connection is tried for this long only: a gateway that cannot be reached at all is said so soon. */
const FIRST_ANSWER_MS = 60_000;
/** All the waiting for a device that is busy, in one call: two minutes. */
const MAX_BUSY_WAIT_MS = 2 * 60_000;
/** No progress for this long, under a gateway that keeps saying 429: the push is given up (it can be resumed). */
const RATE_LIMIT_GIVE_UP_MS = 10 * 60_000;
/** The share of the gateway's limit that is used once it has said 429 (the window is the gateway's, not this machine's: a margin). */
const RATE_SHARE = 0.9;
/** A plan or an apply that is still `running` after this long is not waited for any more (the device's own limit is 30 minutes). */
const MAX_RUNNING_MS = 40 * 60_000;
const DEFAULT_EXPIRY_MS = LIMITS.defaultExpirySpanMs;
const OBJECT_NAME = /^[cd]-[0-9a-f]{64}$/;
/** Failures after which the device is not asked to let a push go: it could not be reached, or what it said is not believed. */
const NOT_REACHED = new Set(["timeout", "network", "offline", "unauthorized", "unauthenticated", "key-mismatch", "rate-limited", "device-too-old", "not-a-caller", "tool-not-allowed", "use-fleet-push", "push-off"]);
/** Failures after which a push may be resumed: they say nothing about the push itself. */
const RESUMABLE = new Set(["timeout", "network", "offline", "unauthorized", "rate-limited", "error"]);

/** The push must start over under a new id. */
class Restart extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** The device is busy: wait this long and ask again. */
class Busy extends Error {
  constructor(readonly retryAfterMs: number | undefined) {
    super("busy");
  }
}

/** What an answer, once verified, says. */
interface Verified {
  status: string;
  code: string | null;
  body: Record<string, unknown>;
  retryAfterMs?: number;
}

interface Ready {
  pushKey: string;
  keyId: string;
  root: string;
  limits: { files: number; bytes: number; fileBytes: number; putBytes: number };
  unfinished: UnfinishedPush[];
}

interface UploadedChunk {
  row: ChunkRow;
  source: ChunkSource;
}

interface Summary {
  dest: string;
  files: DevicePushResult["files"];
  skipped: SkippedPath[];
  kept: DevicePushResult["kept"];
  changes: NonNullable<DevicePushResult["changes"]>;
  bytes: { total: number; changedPlain: number };
  notes: string[];
}

/** Whether a push to a device is turned off on this machine: `PRIME_DEVICE_PUSH=off`. */
export function devicePushDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PRIME_DEVICE_PUSH ?? "").trim().toLowerCase() === "off";
}

/** What a person is told of an answer that could not be believed: a question that only reads acted on nothing, any other step may have been done. */
function unverifiedHint(op: PushOp | "put", applySent: boolean): string {
  return op === "hello" || (op === "status" && !applySent)
    ? "Nothing was acted on. The gateway may have changed the answer; the push stopped."
    : "The gateway may have changed the answer, and the step may have been done: look at what is in the device's root before you push again (the push can be resumed with --resume).";
}

const list = (v: unknown, max = 8): string => {
  const items = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  if (items.length === 0) return "";
  return items.slice(0, max).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "");
};

const HOLDING = new WeakSet<PushError>();

/** Whether the device keeps backups of the push this error ended: it stays known on this machine until `--abort` clears it. */
export function holdsBackups(e: PushError): boolean {
  return HOLDING.has(e);
}

/** The sentence for a code a device (or the caller) refuses with. */
export function describeDeviceRefusal(code: string, body: Record<string, unknown>, device: string, key?: string): { message: string; hint?: string } {
  const paths = list(body.paths);
  switch (code) {
    case "not-a-caller":
      return { message: `this machine's caller key${key ? ` (${key})` : ""} is not allowed to push to ${device}`, hint: `On the device's host: prime devices allow-caller <key> --space <name> --tools <the tools it may use>,prime.push` };
    case "tool-not-allowed":
      return { message: `${device} does not let this machine's key use the push tool`, hint: "On the device's host, allow it: prime devices allow-caller <key> --space <name> --tools <the tools it may use>,prime.push" };
    case "use-fleet-push":
      return { message: `${device} is a member of a fleet: it is pushed to as the fleet`, hint: "prime fleets push <fleet> <src> <dest>" };
    case "push-off": {
      const reason = typeof body.reason === "string" ? body.reason : "";
      const why: Record<string, string> = {
        windows: "a Windows device does not take pushes",
        "no-push-root": "it was started without a push root",
        "root-refused": "the push root it was started with was refused",
        disallowed: "its tools list leaves out prime.push",
        "switched-off": "it was started with PRIME_DEVICE_PUSH=off",
      };
      const own = (table: Record<string, string>, key: unknown): string | undefined => (typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
      const message = `${device} does not take pushes${own(why, reason) ? ": " + own(why, reason) : ""}`;
      if (reason === "no-push-root") return { message, hint: "A host device takes pushes only when started with --push-root <dir>; a space takes them after prime spaces upgrade." };
      if (reason === "root-refused") {
        const kinds: Record<string, string> = {
          empty: "it is empty",
          missing: "it does not exist",
          "not-a-directory": "it is not a directory",
          unreadable: "it cannot be read",
          "too-broad": "it is a filesystem root, the home directory, or a directory that holds it",
          "dot-directory": "it is a dot-directory or the Library directory of the home directory, or inside one",
          "trust-directory": "it is, holds or is inside a directory that holds the device's trust (its callers file, keys, config, state or program)",
          "no-key": "the device could not make its push key",
        };
        const kind = own(kinds, body.rootRefusal);
        return { message: `${message}${kind ? ": " + kind : ""}`, hint: "On the device's host: its log says `push: device push is off` and why. Start it with another --push-root <dir> (a plain directory that is not the config, callers or state dir)." };
      }
      return { message };
    }
    case "device-too-old":
      return {
        message: `${device} runs a prime that does not know push to a device`,
        hint: "For a space: `prime update`, then `prime spaces upgrade <name>` on its host. For a host device: `prime update`, and start it with --push-root <dir>.",
      };
    case "busy": {
      const after = typeof body.retryAfterMs === "number" ? Math.ceil(body.retryAfterMs / 1000) : undefined;
      // A push that was started and left (open or planned, nothing put for a while) is released by the device itself once it has been idle for ten minutes.
      const frees = typeof body.takeoverInMs === "number" && Number.isFinite(body.takeoverInMs) && body.takeoverInMs >= 0 ? Math.max(1, Math.ceil(body.takeoverInMs / 60_000)) : undefined;
      const hint = frees !== undefined ? `The push that holds it is idle (it may have been cut short): the device frees the root for a new push in about ${frees} min if nothing more arrives from it. Run this push again then.` : after !== undefined ? `Try again in about ${after} seconds.` : "Try again in a moment.";
      return { message: `${device} is busy with another push`, hint };
    }
    case "unknown-push":
      return { message: `${device} does not know this push (it was purged or the device was recreated)` };
    case "outside-root":
      return { message: `the destination is outside ${device}'s push root`, hint: "Name a path under the root, or one relative to it." };
    case "invalid-path":
      return { message: `${device} refused a path of the push as unsafe or not allowed${paths ? ": " + paths : ""}` };
    case "type-conflict":
      return { message: `${paths || "a path"} exist${paths ? "" : "s"} on ${device} as something of another kind`, hint: "Pass --force to replace them." };
    case "limits": {
      const reason = typeof body.reason === "string" ? body.reason : "the push is over one of the device's limits";
      return { message: reason };
    }
    case "no-space":
      return { message: `${device} has not enough free disk space for this push` };
    case "staging-cross-fs":
      return { message: `${device} cannot stage a push on the disk its root is on`, hint: "The push needs its staging on the same filesystem as the root: look at the mounts of the device." };
    case "chunk-missing":
      return { message: `${device} is missing part of the push` };
    case "chunk-corrupt":
      return { message: `${device} found part of the push damaged` };
    case "conflict":
      return { message: `files on ${device} changed since the plan${paths ? ": " + paths : ""}`, hint: "Push again to see them, or pass --force to overwrite them." };
    case "expired":
      return { message: "the push expired before it was applied", hint: `The clocks of this machine and ${device} should agree to within a few minutes.` };
    case "clock-skew":
      return { message: `the clocks of this machine and ${device} differ by more than 10 minutes`, hint: "Set the time of the machine that is ahead (NTP), and push again." };
    case "bad-doc":
      return { message: `${device} could not read the push's documents` };
    case "bad-signature":
      return { message: `${device} does not accept this push's signature` };
    case "host-write-anomaly": {
      const backups = typeof body.backups === "string" ? body.backups : "";
      const abort = typeof body.pushId === "string" && body.pushId !== "" ? ` Then clear it with \`prime devices push ${device} --abort ${body.pushId}\`: until then the device takes no other push.` : "";
      return {
        message: `${device} found its root changing under the push; the push was stopped part way`,
        hint: (backups ? `The files it had overwritten are in ${backups} under the root: look at the device before you push again.` : "Look at the device before you push again.") + abort,
      };
    }
    case "unfinished-push": {
      const held = Array.isArray(body.unfinished) ? (body.unfinished as unknown[]).filter((u): u is Record<string, unknown> => typeof u === "object" && u !== null && typeof (u as { pushId?: unknown }).pushId === "string") : [];
      const first = held[0];
      if (!first) return { message: `a push on ${device} did not finish: after checking what it left, run \`prime devices push ${device} --abort <pushId>\`` };
      const id = String(first.pushId).slice(0, 64);
      const phase = typeof first.phase === "string" && first.phase !== "" ? ` (${first.phase.slice(0, 32)})` : "";
      const where = typeof first.backups === "string" && first.backups !== "" ? `: its originals are in ${first.backups.slice(0, 200)} under the push root;` : ";";
      return { message: `a push on ${device} did not finish${phase}${where} after checking them, run \`prime devices push ${device} --abort ${id}\`${held.length > 1 ? ` (${held.length - 1} more push${held.length === 2 ? "" : "es"} did not finish either)` : ""}` };
    }
    case "interrupted":
      return { message: `the push was interrupted on ${device} and rolled back` };
    case "internal":
      return { message: `${device} failed to apply the push` };
    default:
      return { message: `${device} refused the push (${code})` };
  }
}

/** One at a time, in the order asked. */
interface CallOptions {
  /** A call that is not worth waiting for (letting a push go): two attempts, and a busy device is not waited for. */
  bestEffort?: boolean;
}

function progressPhase(op: PushOp | "put"): PushProgress["phase"] {
  return op === "put" ? "upload" : op === "apply" || op === "status" ? "apply" : "plan";
}

/** The puts that are in the air: a put waits until it fits under the caps (bytes and number), and the only put that is in the air always goes. */
class ByteGate {
  private bytes = 0;
  private puts = 0;
  private waiting: Array<() => void> = [];
  async acquire(n: number, cap: () => { bytes: number; puts: number }): Promise<void> {
    while (this.puts > 0 && (this.bytes + n > cap().bytes || this.puts + 1 > cap().puts)) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.bytes += n;
    this.puts++;
  }
  release(n: number): void {
    this.bytes -= n;
    this.puts--;
    const wake = this.waiting;
    this.waiting = [];
    for (const f of wake) f();
  }
}

class Gate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly size: number) {}
  async acquire(): Promise<void> {
    if (this.active < this.size) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

/**
 * Keeps the calls under the gateway's limit once it has said 429: at most `RATE_SHARE` of its max in any window (a sliding window, so stricter than the
 * gateway's fixed one). Before the first 429 nothing is held back.
 */
class Pacer {
  private max: number | undefined;
  private windowMs = 60_000;
  private stamps: number[] = [];
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  /** A slow link: the calls are kept under the usual limit of the gateway from now on, before it has said 429 (retries count too: each attempt takes a place). */
  arm(): void {
    if (this.max === undefined) this.max = Math.max(1, Math.floor(RATE_SHARE * 30));
  }

  limited(e: RateLimitedError): void {
    const known = e.max ?? (this.max !== undefined ? Math.round(this.max / RATE_SHARE) : 30);
    this.max = Math.max(1, Math.floor(RATE_SHARE * known));
    this.windowMs = e.windowMs ?? this.windowMs;
  }

  take(): Promise<void> {
    if (this.max === undefined) return Promise.resolve();
    const run = this.chain.then(async () => {
      for (;;) {
        const t = this.now();
        this.stamps = this.stamps.filter((s) => t - s < this.windowMs);
        if (this.stamps.length < (this.max ?? 1)) {
          this.stamps.push(t);
          return;
        }
        await this.sleep(Math.max(1, this.stamps[0]! + this.windowMs - t));
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** A destination as the device's root sees it: an absolute one under the root loses the root's prefix, any other absolute one is outside it. */
export function destRelativeToRoot(typed: string, root: string): string {
  const absolute = typed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(typed) || typed.startsWith("\\\\");
  if (!absolute) return typed;
  const slash = typed.endsWith("/");
  const t = typed.replace(/\/+$/, "") || "/";
  const r = root.replace(/\/+$/, "");
  if (t === r) return "";
  if (r !== "" && t.startsWith(r + "/")) return t.slice(r.length + 1) + (slash ? "/" : "");
  throw new PushError("outside-root", `the destination ${JSON.stringify(typed)} is outside the device's push root`, "Name a path under the root, or one relative to it.");
}

// ---- the push ----------------------------------------------------------------------------------------------------------------

export class DevicePushRun {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly started: number;
  private readonly pacer: Pacer;
  private pushId = "";
  private epk!: Epk;
  private createdAt = 0;
  private expiresAt = 0;
  private waitMs: number;
  private readonly waitCap: number;
  private keyId = "";
  private pushKey = "";
  private putBytes = PUT_BYTES;
  /** The size of a slice now: it follows how long the puts take. */
  private slice = PUT_BYTES;
  private goodput: number | undefined;
  /** The attempts that ended in a failed connection, and how long the slowest of them took to fail (a connect that waits for SYN retransmits shows here). */
  private failedAttempts = 0;
  private slowestFailureMs = 0;
  private slicesReduced = 0;
  /** Whether any call of this run has been answered. */
  private answered = false;
  /** A call was lost on this run (reset, 502, timeout): little is in the air from then on. */
  private lossy = false;
  private readonly putGate = new ByteGate();
  private scope: DeviceScope | undefined;
  private secret!: NamingContext;
  private stats!: StatCache;
  private bytesDone = 0;
  private bytesTotal = 0;
  private lastProgressAt: number;
  // What this push has sent.
  private sentObjects = 0;
  private resumedObjects = 0;
  private totalObjects = 0;
  private sentBytes = 0;
  /** The put calls that were answered, the slowest of them (ms), and when the first of them was sent. */
  private putCalls = 0;
  private slowestPutMs = 0;
  private firstPutAt: number | undefined;
  private unfinished: UnfinishedPush[] = [];
  private readonly noted = new Set<string>();
  private applySent = false;
  private sessionOpened = false;

  constructor(
    private readonly deps: DevicePushDeps,
    private readonly req: DevicePushRequest,
  ) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.started = this.now();
    this.lastProgressAt = this.started;
    this.pacer = new Pacer(this.now, this.sleep);
    this.waitMs = Math.min(MAX_WAIT_MS, deps.waitMs?.initial ?? WAIT_FIRST_MS);
    this.waitCap = Math.min(MAX_WAIT_MS, deps.waitMs?.max ?? WAIT_LONG_MS);
    if (req.resume === undefined) this.newIdentity();
    else this.pushId = req.resume;
  }

  /** The id of this push (known once `run` has started: a resumed push keeps its own). */
  get id(): string {
    return this.pushId;
  }

  private get fleetName(): string {
    return "d." + this.deps.deviceId;
  }

  private note(text: string): void {
    if (this.noted.has(text)) return;
    this.noted.add(text);
    this.deps.note?.(text);
  }

  private progress(phase: PushProgress["phase"], message: string): void {
    this.deps.onProgress?.({ pushId: this.pushId, phase, message, bytesDone: this.bytesDone, bytesTotal: this.bytesTotal });
  }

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
      fleet: this.fleetName,
      origin: originOf(this.deps.gatewayOrigin),
      incarnation: this.keyId,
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

  async run(): Promise<DevicePushResult> {
    const { deps, req } = this;
    this.progress("scan", "starting");
    pruneResumes(deps.storeDir, this.now());
    this.stats = new StatCache(statFilePath({ dir: deps.storeDir, fleet: this.fleetName, origin: deps.gatewayOrigin }), this.now);

    let src: string;
    let destTyped: string;
    let resumed: ResumeFile | undefined;
    if (req.resume !== undefined) {
      resumed = readResume(deps.storeDir, req.resume);
      if (!resumed) throw new PushError("no-such-push", `there is no push ${req.resume} to resume on this machine`, "It was finished, or it was started on another machine.");
      if (resumed.fleet !== this.fleetName || resumed.origin !== originOf(deps.gatewayOrigin)) {
        throw new PushError("no-such-push", `push ${req.resume} was not made for ${deps.deviceId} at this gateway`);
      }
      if (this.now() >= resumed.expiresAt) {
        removeResume(deps.storeDir, resumed.pushId);
        throw new PushError("expired", `push ${req.resume} has expired and cannot be resumed`, "Run the push again; what was sent is not lost, but the device holds it only until it is purged.");
      }
      // The source is judged again by the rules of the surface that resumes it: a resume file is not a way around them. A push that is only waited for reads
      // nothing, so its source is not asked about.
      src = resumed.phase === "applying" ? resumed.src : deps.resolveSrc(resumed.src);
      destTyped = resumed.dest;
      if (req.src !== undefined && req.src !== "" && deps.resolveSrc(req.src) !== src) throw new PushError("usage", `push ${req.resume} was of ${src}, not of ${req.src}`);
      this.req.delete = resumed.options.delete;
      this.req.force = resumed.options.force;
      this.req.exclude = resumed.options.exclude;
      this.req.allowSecret = deps.allowSecret === false ? [] : resumed.options.allowSecret;
      this.pushId = resumed.pushId;
      this.epk = { secret: Buffer.from(resumed.epkSecret, "base64url"), publicB64u: resumed.epkPublic };
      this.createdAt = resumed.createdAt;
      this.expiresAt = resumed.expiresAt;
    } else {
      src = deps.resolveSrc(req.src);
      destTyped = req.dest;
    }

    try {
      for (let round = 0; ; round++) {
        try {
          if (resumed?.phase === "applying" && resumed.applying && round === 0) return await this.resumeApplying(resumed);
          return await this.attempt(src, destTyped);
        } catch (err) {
          // A push that ends before its apply was sent leaves a session on the device: it is told to let it go.
          if (!this.applySent && !(err instanceof PushError && NOT_REACHED.has(err.code))) await this.letGo();
          if (err instanceof Restart && round < MAX_RESTARTS) {
            this.note(`the push starts over under a new id (${err.why})`);
            removeResume(deps.storeDir, this.pushId);
            this.newIdentity();
            src = deps.resolveSrc(resumed?.src ?? req.src);
            resumed = undefined;
            continue;
          }
          if (err instanceof Restart) throw new PushError(err.why, `the push could not be applied (${err.why})`, "Try again in a few minutes.");
          throw err;
        }
      }
    } catch (err) {
      const e = this.asPushError(err);
      // What ended for good (a refusal, a conflict, a file that changed) leaves nothing to resume. What was cut short keeps its file, so that `--resume`
      // carries on from where it stopped. After the apply was sent, only a verified answer that ends the push forgets it: an answer that cannot be
      // believed says nothing about whether the device applied it, so --resume and --abort must still know the push.
      // A push that stopped on an anomaly stays known on this machine too: its --abort is how the device is cleared, and the device only takes it from the caller that made the push.
      const keepsBackups = holdsBackups(e);
      if (keepsBackups) this.holdResume();
      if (!(RESUMABLE.has(e.code) && !e.final) && !keepsBackups && (e.final || !this.applySent)) removeResume(deps.storeDir, this.pushId);
      else if (this.pushId !== "" && this.safeReadResume() !== undefined) e.pushId = this.pushId;
      throw e;
    } finally {
      try {
        this.stats.save();
      } catch {
        // the cache is a hint
      }
    }
  }

  private safeReadResume(): ResumeFile | undefined {
    try {
      return readResume(this.deps.storeDir, this.pushId);
    } catch {
      return undefined;
    }
  }

  /** The device holds backups of this push until it is aborted: its resume file is not pruned meanwhile. */
  private holdResume(): void {
    const file = this.safeReadResume();
    if (!file || file.unacknowledged === true) return;
    try {
      writeResume(this.deps.storeDir, { ...file, unacknowledged: true });
    } catch {
      // the file stays as it was: the abort still works from the caller key
    }
  }

  /** The push key id a refusal of hello names, when it names one that is the id of the key it names. */
  private keyOfRefusal(err: PushError): string | undefined {
    const d = err.detail ?? {};
    return typeof d.pushKey === "string" && typeof d.keyId === "string" && /^[A-Za-z0-9+/]{43}=$/.test(d.pushKey) && keyIdOf(d.pushKey) === d.keyId ? d.keyId : undefined;
  }

  /** Any failure as a `PushError` that says what to do. */
  private asPushError(err: unknown): PushError {
    if (err instanceof PushError) return err;
    if (err instanceof AnswerError) return new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: ${err.message}`, unverifiedHint("apply", this.applySent));
    const e = err as Error & { code?: string; hint?: string };
    if (e instanceof TimeoutError) return new PushError("timeout", e.message, e.hint ?? "Run the push again; it resumes where it stopped.");
    if (e instanceof OfflineError) return new PushError("offline", e.message, e.hint);
    if (e instanceof NetworkError) return new PushError("network", e.message, e.hint ?? "Check your network, and run the push again; it resumes where it stopped.");
    if (e instanceof AuthError) return new PushError("unauthorized", e.message, e.hint);
    const message = err instanceof Error ? err.message : String(err);
    return new PushError("error", message, e.hint);
  }

  // ---- hello, the answers ------------------------------------------------------------------------------------------------------

  private async hello(): Promise<Ready> {
    const r = await this.exchange("hello", {});
    this.mustBe(r, "ready", "hello");
    const b = r.body;
    const device = this.deps.deviceId;
    const bad = (why: string): never => {
      throw new PushError("unauthenticated", `unauthenticated answer from ${device}: ${why}`, unverifiedHint("hello", false));
    };
    if (b.deviceId !== device) bad("it is from another device than the one called");
    if (typeof b.pushKey !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(b.pushKey) || Buffer.from(b.pushKey, "base64").length !== 32) bad("its push key is not a key");
    if (typeof b.keyId !== "string" || keyIdOf(b.pushKey as string) !== b.keyId) bad("its push key id is not the id of its push key");
    const caps = Array.isArray(b.caps) ? b.caps : [];
    if (!caps.includes("push-dev1")) throw new PushError("device-too-old", `${device} does not offer push to a device`, describeDeviceRefusal("device-too-old", {}, device).hint);
    if (typeof b.root !== "string" || b.root === "") bad("it names no root");
    const l = (b.limits ?? {}) as Record<string, unknown>;
    const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : d);
    const unfinished: UnfinishedPush[] = [];
    for (const u of Array.isArray(b.unfinished) ? b.unfinished : []) {
      const x = u as Record<string, unknown>;
      if (x && typeof x.pushId === "string" && typeof x.phase === "string" && typeof x.backups === "string") {
        unfinished.push({ pushId: x.pushId.slice(0, 64), phase: x.phase.slice(0, 32), backups: x.backups.slice(0, 200), items: typeof x.items === "number" ? x.items : 0, acknowledged: x.acknowledged === true });
      }
    }
    return {
      pushKey: b.pushKey as string,
      keyId: b.keyId as string,
      root: b.root as string,
      limits: { files: num(l.files, LIMITS.entries), bytes: num(l.bytes, LIMITS.bytes), fileBytes: num(l.fileBytes, LIMITS.fileBytes), putBytes: Math.min(num(l.putBytes, PUT_BYTES), PUT_BYTES) },
      unfinished: unfinished.slice(0, 50),
    };
  }

  private mustBe(r: Verified, status: string, op: string): void {
    if (r.status === status) return;
    this.fail(r, op);
  }

  /** The pushes this machine started to this device and has not finished (their resume files), newest first: a busy device may be held by one of them. */
  private ownUnfinished(): string[] {
    try {
      const out: Array<{ id: string; at: number }> = [];
      for (const name of readdirSync(this.deps.storeDir)) {
        const id = /^([A-Za-z0-9_-]{22})\.json$/.exec(name)?.[1];
        if (!id || id === this.pushId) continue;
        const file = readResume(this.deps.storeDir, id);
        if (file && file.fleet === this.fleetName && file.origin === originOf(this.deps.gatewayOrigin)) out.push({ id, at: file.createdAt });
      }
      return out.sort((a, b) => b.at - a.at).map((x) => x.id);
    } catch {
      return [];
    }
  }

  /** The hint of a busy device, with the push of this machine that may be holding it: carry it on, or let it go. */
  private busyHint(hint: string | undefined): string | undefined {
    const [id] = this.ownUnfinished();
    if (id === undefined) return hint;
    const d = this.deps.deviceId;
    return [hint, `This machine has an unfinished push to ${d} (${id}): \`prime devices push ${d} --resume ${id}\` carries it on, or \`prime devices push ${d} --abort ${id}\` lets it go and frees the root.`].filter((x): x is string => x !== undefined && x !== "").join(" ");
  }

  /** An answer that is not the one expected: say why. Every answer here is signed and verified, so a refusal ends the push. */
  private fail(r: Verified, op: string): never {
    if (r.status === "refused" || r.status === "rolled-back" || r.code !== null) {
      const code = r.code ?? (r.status === "rolled-back" ? "interrupted" : "refused");
      const d = describeDeviceRefusal(code, { ...r.body, ...(r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}), ...(code === "host-write-anomaly" ? { pushId: this.pushId } : {}) }, this.deps.deviceId);
      // A rollback that left originals behind (whatever stopped the push: a timeout, an internal error, an interruption) says where they are, which, and how to clear it.
      const backups = r.status === "rolled-back" && typeof r.body.backups === "string" && r.body.backups !== "" ? r.body.backups.slice(0, 200) : "";
      let { message, hint } = d;
      if (code === "busy" && op === "hello") hint = this.busyHint(hint);
      if (backups) {
        const kept = Array.isArray(r.body.kept) ? r.body.kept.filter((k): k is string => typeof k === "string") : [];
        message += ", but some originals could not be put back";
        hint = [
          hint,
          `They are in ${backups} under the push root${kept.length > 0 ? ` (kept: ${list(kept)})` : ""}: look at them, then run \`prime devices push ${this.deps.deviceId} --abort ${this.pushId}\`. The device keeps them for 7 days after that.`,
        ]
          .filter((x): x is string => x !== undefined && x !== "")
          .join(" ");
      }
      const err = new PushError(code, message, hint, r.body);
      // What the device answered ends the push, whatever the code says: a rollback and a timeout of the device are not a push that can be carried on.
      err.final = true;
      // The device keeps backups of a push that stopped on an anomaly, or that it rolled back leaving originals behind: only these.
      if (code === "host-write-anomaly" || backups !== "") HOLDING.add(err);
      throw err;
    }
    throw new PushError("unexpected", `${this.deps.deviceId} answered ${op} with ${r.status}, which this machine does not know what to do with`);
  }

  // ---- the call to the device -------------------------------------------------------------------------------------------------

  /** One call, with the pacing, the 429 policy and the mapping of what a device or the transport says. */
  private async callDevice(args: Record<string, unknown>, timeoutMs: number, op: PushOp | "put", options: CallOptions = {}): Promise<DeviceCallResult> {
    return (await this.callTimed(args, timeoutMs, op, options)).reply;
  }

  /**
   * One call, and how long the attempt that answered took (on the wire: not the pacer's wait, a 429's sleep or a back-off).
   *
   * Calls are idempotent on the device (a put by its offset, the rest by §4.7: a repeat of hello, plan, apply, status or abort answers what the first did), so a call
   * whose answer was lost (a reset, a closed socket, a 502 or a timeout) is made again. On a lossy path these come in runs, so the retries are bounded by time and
   * not by a count: until `NETWORK_GIVE_UP_MS` have passed without any call answered, counted from the start of this call at the earliest (a long scan is not a stall);
   * until a first call was answered at all, only `FIRST_ANSWER_MS` (a gateway that cannot be reached at all is said so soon); a best-effort call (letting a push go) twice.
   */
  private async callTimed(args: Record<string, unknown>, timeoutMs: number, op: PushOp | "put", options: CallOptions = {}): Promise<{ reply: DeviceCallResult; attemptMs: number }> {
    const began = this.now();
    let tries = 0;
    let lost = 0;
    for (;;) {
      await this.pacer.take();
      const sentAt = this.now();
      try {
        if (op === "put") this.firstPutAt ??= sentAt;
        const reply = await this.deps.caller.call(args, { timeoutMs });
        const done = this.now();
        this.lastProgressAt = done;
        this.answered = true;
        if (op === "put") {
          this.putCalls++;
          this.slowestPutMs = Math.max(this.slowestPutMs, done - sentAt);
        }
        return { reply, attemptMs: done - sentAt };
      } catch (err) {
        const quiet = (): number => Math.max(this.lastProgressAt, began);
        if (err instanceof RateLimitedError) {
          this.pacer.limited(err);
          // Letting a push go is not worth a wait for the gateway's window: one try.
          if (options.bestEffort) throw new PushError("rate-limited", `the gateway is limiting the calls to ${this.deps.deviceId}`);
          const wait = Math.min(Math.max(err.retryAfterMs, 1000), RATE_LIMIT_GIVE_UP_MS);
          // Not after a wait that would take it past the time it gives up: it stops there, where the push can be resumed.
          if (this.now() + wait - this.lastProgressAt > RATE_LIMIT_GIVE_UP_MS) {
            throw new PushError("rate-limited", `the gateway kept limiting the calls to ${this.deps.deviceId} for ${Math.round(RATE_LIMIT_GIVE_UP_MS / 60_000)} minutes`, "Run the push again later; it resumes where it stopped (--resume). A registered device is allowed more.");
          }
          // A 429 was refused at the gateway and never forwarded: the same call is made again after the wait it names (the time left of the window).
          await this.sleep(wait);
          continue;
        }
        if (err instanceof DeviceReplyError) {
          const keyProblem = err.reason === "key-changed" || err.reason === "key-unexpected";
          throw new PushError(keyProblem ? "key-mismatch" : "unauthenticated", err.message, keyProblem ? err.hint : (err.hint ?? unverifiedHint(op, this.applySent)));
        }
        if (err instanceof McpError) throw this.rpcFailure(err);
        // A gateway that answers with a refusal of the request itself (not found, a method it does not take, a body too large) says the same to every attempt:
        // that is the end of this push, which is not resumable into it. Before the apply was sent, the device is told to let the push go (it keeps nothing of it).
        // After it, a gateway's word is not the device's: the apply may have run, so the push stays known here, for --resume to ask the device.
        // A put the gateway says has an "invalid body" was cut on its way in (the gateway could not read all of it): that is a lost connection, and is tried again.
        const cut = op === "put" && err instanceof HttpError && err.status === 400 && /: invalid body$/.test(err.message);
        if (err instanceof HttpError && !cut && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 425) {
          const e = new PushError(
            "gateway-refused",
            err.message,
            this.applySent ? `The gateway refused a call after the apply was sent, so the apply may have run: run the push again with --resume ${this.pushId} to see its result.` : (err.hint ?? "The gateway did not accept the request."),
          );
          e.final = !this.applySent;
          throw e;
        }
        // 5xx (a failure of the gateway or of the leg to the device) and 408/425 are tried again like a lost connection.
        if (err instanceof NetworkError || err instanceof TimeoutError || err instanceof HttpError) {
          const timedOut = err instanceof TimeoutError;
          this.failedAttempts++;
          // Retries take places of the gateway's limit as any call does, and a link that drops calls is not given more than a little in the air.
          this.lossy = true;
          this.pacer.arm();
          this.slowestFailureMs = Math.max(this.slowestFailureMs, this.now() - sentAt);
          const budget = this.answered ? NETWORK_GIVE_UP_MS : FIRST_ANSWER_MS;
          if (!options.bestEffort || lost < 1) {
            if (this.now() - quiet() <= budget) {
              const wait = Math.min(2000 * Math.min(++lost, 4), 8000);
              this.progress(progressPhase(op), timedOut ? `${this.deps.deviceId} did not answer in time (${lost}), trying again in ${wait / 1000} s` : `the connection failed (${lost}), trying again in ${wait / 1000} s`);
              await this.sleep(wait);
              continue;
            }
          }
          if (timedOut) throw new PushError("timeout", `${this.deps.deviceId} did not answer in time`, "Run the push again; it resumes where it stopped.");
          throw new PushError("network", err.message, err.hint ?? "Check your network, and run the push again; it resumes where it stopped.");
        }
        if (err instanceof OfflineError) {
          if (++tries <= MAX_TRIES && !options.bestEffort) {
            await this.sleep(Math.min(2000 * tries, 8000));
            continue;
          }
          throw new PushError("offline", err.message || `${this.deps.deviceId} is not reachable right now`, err.hint ?? "Start the device, and run the push again; it resumes where it stopped.");
        }
        if (err instanceof AuthError) throw new PushError("unauthorized", err.message, err.hint);
        if (err instanceof PushError || err instanceof Busy) throw err;
        // Any other failure of the gateway (a CliError) is not a verdict of the device: the push is not given up for it (the device keeps what it was sent, and
        // --resume carries on), and the device is not told to let it go. Its own words and hint are kept. What is not a CliError is a bug here: it is not hidden.
        if (err instanceof CliError) throw new PushError("network", err.message, err.hint ?? "Run the push again; it resumes where it stopped.");
        throw err;
      }
    }
  }

  /** What may be in the air: all the flights' worth once a put has come back fast, a little until then. */
  private inFlightCap(): { bytes: number; puts: number } {
    return !this.lossy && this.goodput !== undefined && this.slice >= this.putBytes ? { bytes: Number.POSITIVE_INFINITY, puts: Number.POSITIVE_INFINITY } : { bytes: SLOW_IN_FLIGHT_BYTES, puts: SLOW_IN_FLIGHT_PUTS };
  }

  /** The slice follows the goodput of the puts (a smoothed value): what the link carries in two seconds, never under 128 KiB or over what the device takes. */
  private adaptSlice(ms: number, bytes: number): void {
    // A short slice (the end of an object) says how long a call takes, not what the link carries: it is not taken for the goodput once there is one.
    if (bytes < Math.min(MIN_SLICE_BYTES, this.putBytes) && this.goodput !== undefined) return;
    const goodput = bytes / (Math.max(ms, 1) / 1000);
    this.goodput = this.goodput === undefined ? goodput : (this.goodput + goodput) / 2;
    const next = Math.min(this.putBytes, Math.max(MIN_SLICE_BYTES, Math.floor(this.goodput * SLICE_SECONDS)));
    if (next < this.slice) {
      this.slicesReduced++;
      this.note("the link to the device looks slow: the upload is sent in smaller pieces, one or two at a time");
    }
    if (next < this.putBytes) this.pacer.arm();
    this.slice = next;
  }

  /** The rate of the upload so far, in MiB per minute (0 until a slice was sent and some time has passed). */
  private mibPerMin(): number {
    if (this.firstPutAt === undefined) return 0;
    const minutes = (this.now() - this.firstPutAt) / 60_000;
    return minutes > 0 ? this.sentBytes / (1024 * 1024) / minutes : 0;
  }

  private timing(): DevicePushResult["timing"] {
    return { puts: this.putCalls, slowestPutMs: this.slowestPutMs, mibPerMin: Math.round(this.mibPerMin() * 100) / 100, slicesReduced: this.slicesReduced, failedAttempts: this.failedAttempts, slowestFailureMs: this.slowestFailureMs };
  }

  /** What a JSON-RPC error of the device (a refusal before the push's own answers) means. */
  private rpcFailure(err: McpError): Error {
    const device = this.deps.deviceId;
    const data = (err.data ?? {}) as { code?: unknown; reason?: unknown; retryAfterMs?: unknown };
    const key = this.deps.callerKey.keyId;
    const refuse = (code: string, extra: Record<string, unknown> = {}): PushError => {
      const d = describeDeviceRefusal(code, extra, device, key);
      const e = new PushError(code, d.message, d.hint);
      e.final = true;
      return e;
    };
    if (err.code === -32001) return refuse(data.reason === "tool-not-allowed" ? "tool-not-allowed" : "not-a-caller");
    if (err.code === -32601 || /unknown tool/i.test(err.message)) return refuse("device-too-old");
    if (err.code === -32002) return refuse("use-fleet-push");
    if (err.code === -32003) return refuse("push-off", { reason: data.reason, rootRefusal: (data as { rootRefusal?: unknown }).rootRefusal });
    // A device held by a push that did not finish: nothing to wait for.
    if (err.code === -32004 && (data.code === "unfinished-push" || data.reason === "unfinished-push")) {
      const d = describeDeviceRefusal("unfinished-push", err.data as Record<string, unknown>, device);
      const e = new PushError("unfinished-push", d.message, d.hint, err.data as Record<string, unknown>);
      e.final = true;
      return e;
    }
    if (err.code === -32004) return new Busy(typeof data.retryAfterMs === "number" ? data.retryAfterMs : undefined);
    if (err.code === -32602) {
      const e = new PushError("device-too-old", `${device} did not accept the arguments of the push`, "Both ends should run the same prime: `prime update` here and on the device's host.");
      e.final = true;
      return e;
    }
    if (err.code === -32603) return refuse("internal");
    return err;
  }

  /** Make one call and verify its answer. A busy device is waited for, a few times. */
  private async exchange(op: PushOp, extra: Record<string, unknown>, options: CallOptions & { waitMs?: number } = {}): Promise<Verified> {
    // From here on the device may have the push: what ends it unclearly is not forgotten (its resume file stays).
    if (op === "apply") this.applySent = true;
    if (op === "plan") this.sessionOpened = true;
    // Only the time bounds the waiting for a busy device (two minutes in all): a count of tries would end it after 25 s of 5-second waits.
    let busyWaited = 0;
    for (;;) {
      const waits = op === "plan" || op === "apply" || op === "status";
      const waitMs = waits ? (options.waitMs ?? this.waitMs) : 0;
      const args = { v: 1, op, pushId: this.pushId, epk: this.epk.publicB64u, ...(waits ? { waitMs } : {}), ...extra };
      let reply: DeviceCallResult;
      try {
        reply = await this.callDevice(args, waitMs + CALL_SLACK_MS, op, { bestEffort: options.bestEffort });
      } catch (err) {
        if (err instanceof Busy) {
          const wait = Math.min(Math.max(1000, err.retryAfterMs ?? 2000), MAX_RETRY_AFTER_MS);
          if (!options.bestEffort && busyWaited + wait <= MAX_BUSY_WAIT_MS) {
            busyWaited += wait;
            this.progress("plan", `${this.deps.deviceId} is busy with another push, waiting`);
            await this.sleep(wait);
            continue;
          }
          const d = describeDeviceRefusal("busy", { retryAfterMs: err.retryAfterMs }, this.deps.deviceId);
          throw new PushError("busy", d.message, op === "hello" ? this.busyHint(d.hint) : d.hint);
        }
        throw err;
      }
      const v = this.verify(op, reply);
      if (v.status === "refused" && v.code === "busy") {
        const wait = Math.min(Math.max(1000, v.retryAfterMs ?? 2000), MAX_RETRY_AFTER_MS);
        if (!options.bestEffort && busyWaited + wait <= MAX_BUSY_WAIT_MS) {
          busyWaited += wait;
          this.progress("plan", `${this.deps.deviceId} is busy with another push, waiting`);
          await this.sleep(wait);
          continue;
        }
      }
      if (op === "status") this.waitMs = Math.min(this.waitCap, WAIT_LONG_MS);
      return v;
    }
  }

  /** Open and check an answer: the device, the push, the key it is sealed for, the signature under the reply key, and the clear fields against the signed ones. */
  private verify(op: PushOp, r: DeviceCallResult): Verified {
    const device = this.deps.deviceId;
    const sc = r.structured;
    const status = typeof sc.status === "string" ? sc.status : "";
    const bad = (why: string): never => {
      throw new PushError("unauthenticated", `unauthenticated answer from ${device}: ${why}`, unverifiedHint(op, this.applySent));
    };
    if (status === "") bad("it has no status");
    // A device has no sequence numbers: an answer that carries one was not made by a device.
    if (sc.seq !== undefined && sc.seq !== null) bad("it carries a sequence number");
    if (sc.pushId !== undefined && sc.pushId !== this.pushId) bad("it is for another push");
    const clear = { status, seq: null, code: typeof sc.code === "string" ? sc.code : null };
    const keyId = op === "hello" ? "" : this.keyId;
    try {
      const opened = openAnswer(sc.sealed, {
        binding: { scope: { kind: "device", deviceId: device, keyId }, pushId: this.pushId, op, member: device, callNonce: r.nonce },
        epkSecret: this.epk.secret,
        memberSpub: r.replyKey.toString("base64url"),
        clear,
      });
      const body = opened.answer as Record<string, unknown>;
      // A device held by a push that did not finish says `busy`, with no time to wait: that one is never waited for.
      const unfinished = clear.code === "unfinished-push" || body.reason === "unfinished-push" || (clear.code === "busy" && body.retryAfterMs === null && Array.isArray(body.unfinished));
      if (unfinished) return { status, code: "unfinished-push", body };
      if (body.pushId !== undefined && body.pushId !== this.pushId) bad("it is for another push");
      if (body.member !== undefined && body.member !== device) bad("it names another device than the one called");
      const retryAfterMs = typeof body.retryAfterMs === "number" && Number.isFinite(body.retryAfterMs) && body.retryAfterMs >= 0 ? Math.min(body.retryAfterMs, MAX_RETRY_AFTER_MS) : undefined;
      return { status, code: clear.code, body, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    } catch (err) {
      if (err instanceof AnswerError) return bad(err.message);
      throw err;
    }
  }

  /** The clear answer to a `put`: status, code and `have`. The reply was signed by the pinned key, and is bound to the call by that signature. */
  private verifyPut(r: DeviceCallResult): { status: "ok" | "gap" | "refused"; code: string | null; have: number } {
    const sc = r.structured;
    const device = this.deps.deviceId;
    const status = sc.status;
    if ((status !== "ok" && status !== "gap" && status !== "refused") || sc.v !== 1 || typeof sc.have !== "number" || !Number.isSafeInteger(sc.have) || sc.have < 0 || (sc.code !== null && typeof sc.code !== "string")) {
      throw new PushError("unauthenticated", `unauthenticated answer from ${device}: not an answer to a put`, unverifiedHint("put", false));
    }
    return { status, code: sc.code as string | null, have: sc.have };
  }

  // ---- the whole push ---------------------------------------------------------------------------------------------------------

  private async attempt(srcReal: string, destTyped: string): Promise<DevicePushResult> {
    const { deps, req } = this;

    // 1. hello: the device is there, and says which key it takes pushes with.
    this.progress("plan", "asking the device");
    const ready = await this.hello();
    this.useDevice(ready);
    this.unfinished = ready.unfinished;
    if (this.safeReadResume() !== undefined && this.safeReadResume()!.incarnation !== ready.keyId) throw new Restart("device-rekeyed");
    const k = loadOrCreateSecret({ dir: deps.storeDir, fleet: this.fleetName, origin: deps.gatewayOrigin }, ready.keyId);
    this.secret = { secret: k.secret, scope: this.scope! };
    if (!req.dryRun) writeResume(deps.storeDir, this.resumeFile(srcReal, destTyped, "started"));

    // 2. look at the source.
    let kind: "file" | "dir";
    try {
      kind = statSync(srcReal).isDirectory() ? "dir" : "file";
    } catch {
      throw new PushError("not-found", `${srcReal} does not exist`);
    }
    if (kind === "file" && req.delete) throw new PushError("usage", "--delete mirrors a directory: it cannot be used with a single file");
    this.progress("scan", "reading " + srcReal);
    const collected = await collect({
      src: srcReal,
      exclude: req.exclude ?? [],
      allowSecret: req.allowSecret ?? [],
      fileBytes: Math.min(ready.limits.fileBytes, LIMITS.fileBytes),
      statCache: this.stats,
      ...(deps.sensitive ? { sensitive: deps.sensitive } : {}),
      onProgress: (n) => {
        if (n % 200 === 0) this.progress("scan", `${n} files`);
      },
    }).catch((err: unknown) => {
      if (err instanceof Error && err.name === "CollectError") throw new PushError("source", err.message);
      throw err;
    });
    for (const n of collected.notes) this.note(n);

    // 3. plan.
    const typed = destRelativeToRoot(destTyped, ready.root);
    const dest = destinationOf(kind, typed, kind === "file" ? basename(srcReal) : "");
    this.checkDestName(dest.dest);
    let entries = localEntries(collected, dest.entry);
    checkLimits(entries, ready.limits);
    this.progress("plan", `planning ${entries.length} files`);
    let planned = await this.plan(entries, kind, dest.dest, collected.excluded);
    // `cp a.txt docs` with `docs/` there: the file goes into the directory, under its own name (one new plan decides).
    if (kind === "file" && dest.alt && planned.answer.verdicts.some(([, v]) => v === "type-conflict")) {
      this.checkDestName(dest.alt.dest);
      entries = localEntries(collected, basename(srcReal));
      planned = await this.plan(entries, kind, dest.alt.dest, collected.excluded);
    }

    // 4. what the device said.
    const answer = planned.answer;
    const byRule = req.delete === true ? await protectedByRules({ src: srcReal, exclude: req.exclude ?? [], paths: answer.deletes.map(([p]) => p) }) : new Set<string>();
    const sorted = sortAnswer(planned.plan, answer, entries, collected, { force: req.force === true, delete: req.delete === true, byRule, member: deps.deviceId, target: "device" });
    this.bytesTotal = sorted.send.reduce((n, e) => n + e.entry.size, 0);
    const summary = this.summaryOf(planned.plan.dest, sorted, collected, answer);
    if (req.delete) {
      for (const w of this.deleteWarnings(planned.plan.dest)) {
        summary.notes.push(w);
        this.note(w);
      }
    }
    // A push that deletes most of what the push could touch is only sent with --force: said now, before anything is uploaded. What the push leaves alone (a
    // path it left out, a file too large to check, a secret-named file) is not counted as held: it cannot be deleted, so it must not dilute the share.
    if (req.delete === true && req.force !== true) {
      const untouchable = answer.deletes.length - sorted.deletes.length + answer.keptSecret;
      const held = Math.max(sorted.deletes.length, answer.held - untouchable);
      if (isMassDeletion(held, sorted.deletes.length)) {
        const said = `this push would delete ${sorted.deletes.length} of the ${held} files it could touch under ${planned.plan.dest === "" ? "the push root" : planned.plan.dest} on ${deps.deviceId} (${deletedPercent(held, sorted.deletes.length)}%)`;
        if (!req.dryRun) throw new PushError("limits", said, "If that is what is meant, send it with --force; otherwise check the source directory.");
        summary.notes.push(`${said}: it needs --force`);
      }
    }
    if (req.dryRun) {
      this.progress("done", "dry run");
      await this.letGo();
      return this.resultOf(summary, "dry-run", true);
    }
    if (sorted.send.length === 0 && sorted.deletes.length === 0) {
      this.progress("done", "nothing to push");
      removeResume(deps.storeDir, this.pushId);
      await this.letGo();
      return this.resultOf(summary, "noop", false);
    }

    // 5. send what the device does not have.
    const have = new Map(answer.have);
    const chunks = await this.upload(
      sorted.send.map((s) => s.entry),
      have,
    );
    // 6. the manifest.
    const built = buildManifest(this.scope!, {
      pushId: this.pushId,
      createdAt: this.now(),
      expiresAt: this.expiresAt,
      callerPublicKey: deps.callerKey.publicKey,
      callerPrivateKey: deps.callerKey.privateKey,
      dest: planned.plan.dest,
      delete: req.delete === true,
      force: req.force === true,
      sorted,
      uploaded: chunks,
    });
    const doc = await this.sendDoc("manifest", built.signed, have);
    this.progress("apply", "asking the device to apply it");
    writeResume(deps.storeDir, this.resumeFile(srcReal, destTyped, "applying", { doc, rootHash: built.manifest.rootHash, summary }));
    // From here the file says "applying": what ends the push before the answer is read leaves the device's session as it is (it is resumed, not purged).
    this.applySent = true;
    await deps.hooks?.afterApplySent?.();
    return this.finish(doc, built.manifest.rootHash, summary, { rows: chunks.rows, nObjects: built.manifest.chunks.length });
  }

  /** A push that was applying is only waited for: its files are the device's now. */
  private async resumeApplying(resumed: ResumeFile): Promise<DevicePushResult> {
    const applying = resumed.applying!;
    this.applySent = true;
    this.progress("apply", "asking the device where the push is");
    const ready = await this.hello();
    this.useDevice(ready);
    this.unfinished = ready.unfinished;
    if (resumed.incarnation !== ready.keyId) throw new Restart("device-rekeyed");
    return this.finish(applying.doc, applying.rootHash, applying.summary as Summary, undefined);
  }

  private useDevice(ready: Ready): void {
    this.keyId = ready.keyId;
    this.pushKey = ready.pushKey;
    this.putBytes = ready.limits.putBytes;
    this.slice = Math.min(this.slice, this.putBytes);
    this.scope = { kind: "device", deviceId: this.deps.deviceId, keyId: ready.keyId };
  }

  private checkDestName(dest: string): void {
    if (dest.split("/")[0]!.toLowerCase() === ".prime-push") throw new PushError("invalid-path", ".prime-push is the device's own and cannot be a destination");
  }

  /** Deletes on a device cannot be undone: there is no snapshot. */
  private deleteWarnings(dest: string): string[] {
    const out = [`deletes on ${this.deps.deviceId} cannot be undone: there is no snapshot. Check with --dry-run.`];
    if (dest === "") out.push(`with a destination of "" this mirrors the whole push root of ${this.deps.deviceId}`);
    return out;
  }

  // ---- the plan ---------------------------------------------------------------------------------------------------------------

  private async plan(entries: LocalEntry[], srcKind: "file" | "dir", dest: string, excluded: number): Promise<{ plan: Plan; answer: DevicePlanAnswer }> {
    const scope = this.scope!;
    const planEntries: PlanEntry[] = entries.map((e) => ({ path: e.path, kind: e.kind, mode: e.mode, size: e.size, sha256: e.sha256 }));
    const plan: Plan = {
      fleet: scope.deviceId,
      incarnation: scope.keyId,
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
    const envelope = sealEnvelope({ kind: "plan", scope, pushId: this.pushId, recipients: [{ deviceId: scope.deviceId, xpub: this.pushKey }], docBytes: encodePlan(plan, scope) });
    const doc = await this.docRef(envelope, new Map());
    let r = await this.exchange("plan", { doc });
    const began = this.now();
    // The scan runs in a child of the device: `running` until it is done, then the stored answer.
    while (r.status === "running") {
      this.progressOf(r, "scanning the destination");
      if (this.now() - began > MAX_RUNNING_MS) throw new PushError("timeout", `${this.deps.deviceId} did not finish looking at the destination in time`, "Run the push again.");
      r = await this.exchange("status", {});
    }
    if (r.status === "refused" && r.code === "unknown-push") throw new Restart("unknown-push");
    this.mustBe(r, "planned", "plan");
    try {
      return { plan, answer: checkDevicePlanAnswer(r.body, { plan, deviceId: this.deps.deviceId }) };
    } catch (err) {
      if (err instanceof PlanAnswerError) throw new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: ${err.message}`, "Nothing was uploaded or signed for this plan.");
      throw err;
    }
  }

  private progressOf(r: Verified, what: string): void {
    const phase = typeof r.body.phase === "string" ? r.body.phase : what;
    const done = typeof r.body.done === "number" ? r.body.done : 0;
    const total = typeof r.body.total === "number" ? r.body.total : 0;
    this.progress("apply", `${this.deps.deviceId}: ${phase}${total > 0 ? ` (${done} of ${total})` : ""}`);
  }

  private summaryOf(dest: string, sorted: ReturnType<typeof sortAnswer>, collected: Collected, answer: DevicePlanAnswer): Summary {
    const changes: Summary["changes"] = [
      ...sorted.send.map((s) => ({ path: s.entry.path, action: s.action })),
      ...sorted.deletes.map((d) => ({ path: d.path, action: "delete" as const })),
    ].slice(0, 500);
    const notes = [...collected.notes];
    if (sorted.protectedDeletes > 0) notes.push(`${sorted.protectedDeletes} file${sorted.protectedDeletes === 1 ? "" : "s"} on the device at paths this machine left out were not deleted by --delete`);
    if (sorted.tooLarge > 0) notes.push(`${sorted.tooLarge} file${sorted.tooLarge === 1 ? "" : "s"} on the device too large to check were kept: --force deletes them`);
    if (answer.keptSecret > 0) notes.push(`${answer.keptSecret} secret-named file${answer.keptSecret === 1 ? "" : "s"} only on the device were kept`);
    return {
      dest,
      files: {
        added: sorted.send.filter((s) => s.action === "add").length,
        changed: sorted.send.filter((s) => s.action === "change").length,
        deleted: sorted.deletes.length,
        unchanged: sorted.unchanged,
        skipped: sorted.skipped.length,
      },
      skipped: sorted.skipped.map((k) => (k.reason === "nested repository" ? { ...k, reason: "nested repository on the device" } : k)),
      kept: { protected: sorted.protectedDeletes, secret: answer.keptSecret, tooLarge: sorted.tooLarge },
      changes,
      bytes: { total: collected.entries.reduce((n, e) => n + e.size, 0), changedPlain: sorted.send.reduce((n, s) => n + s.entry.size, 0) },
      notes,
    };
  }

  private resultOf(summary: Summary, status: DevicePushResult["status"], dryRun: boolean): DevicePushResult {
    return {
      ok: true,
      pushId: this.pushId,
      device: this.deps.deviceId,
      dest: summary.dest,
      status,
      files: summary.files,
      skipped: summary.skipped,
      kept: summary.kept,
      ...(dryRun ? { changes: summary.changes } : {}),
      bytes: { total: summary.bytes.total, changedPlain: summary.bytes.changedPlain, sent: this.sentBytes },
      objects: { total: this.totalObjects, sent: this.sentObjects, resumed: this.resumedObjects },
      unfinished: this.unfinished,
      durationMs: this.now() - this.started,
      timing: this.timing(),
      dryRun,
      verified: true,
      ...(summary.notes.length > 0 ? { notes: summary.notes } : {}),
    };
  }

  // ---- documents and objects --------------------------------------------------------------------------------------------------

  /** The doc an envelope is named as in a call: inline when it fits, otherwise a `d-` object that was put. */
  private async docRef(envelope: Buffer, have: ReadonlyMap<string, number>): Promise<{ inline: string } | { ref: string; sha256: string; bytes: number }> {
    const inline = inlineEnvelope(envelope);
    if (inline !== undefined) return { inline };
    const sha256 = createHash("sha256").update(envelope).digest("hex");
    const name = "d-" + sha256;
    await this.putObject(name, envelope, have);
    return { ref: name, sha256, bytes: envelope.length };
  }

  private async sendDoc(kind: "manifest", signed: Buffer, have: ReadonlyMap<string, number>): Promise<{ inline: string } | { ref: string; sha256: string; bytes: number }> {
    const envelope = sealEnvelope({ kind, scope: this.scope!, pushId: this.pushId, recipients: [{ deviceId: this.deps.deviceId, xpub: this.pushKey }], docBytes: signed });
    return this.docRef(envelope, have);
  }

  /** Send the objects of the entries the device does not hold yet: at most 4 at once, the slices of one in order. */
  private async upload(entries: LocalEntry[], have: ReadonlyMap<string, number>): Promise<{ rows: Map<string, UploadedChunk>; parts: Map<string, PartRef[]> }> {
    const rows = new Map<string, UploadedChunk>();
    this.bytesDone = 0;
    this.progress("upload", "preparing the upload");
    const gate = new Gate(Math.max(1, Math.min(this.deps.concurrency ?? OBJECTS_AT_ONCE, OBJECTS_AT_ONCE)));
    const flights = new Set<Promise<void>>();
    let failure: unknown;
    const add = async ({ chunk, source }: PlannedObject): Promise<void> => {
      if (rows.has(chunk.objectId)) return;
      rows.set(chunk.objectId, {
        row: { objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") },
        source,
      });
      this.totalObjects++;
      if (failure !== undefined) throw failure;
      const name = "c-" + chunk.objectId;
      if (have.get(name) === chunk.cipherLen) {
        this.resumedObjects++;
        this.bytesDone += chunk.plainLen;
        return;
      }
      await gate.acquire();
      if (failure !== undefined) {
        gate.release();
        throw failure;
      }
      const flight: Promise<void> = this.putObject(name, chunk.object, have)
        .then(() => {
          this.sentObjects++;
          this.bytesDone += chunk.plainLen;
          this.progress("upload", `sent ${this.sentObjects} objects, ${this.mibPerMin().toFixed(1)} MiB/min, slowest put ${this.slowestPutMs} ms${this.failedAttempts > 0 ? `, ${this.failedAttempts} failed attempts (slowest ${this.slowestFailureMs} ms)` : ""}`);
          return this.deps.hooks?.afterObject?.(name);
        })
        .catch((err: unknown) => {
          failure ??= err;
        })
        .finally(() => {
          gate.release();
          flights.delete(flight);
        });
      flights.add(flight);
    };
    let planned: Awaited<ReturnType<typeof planObjects>>;
    try {
      planned = await planObjects(entries, this.secret, add);
    } catch (err) {
      await Promise.allSettled([...flights]);
      throw failure ?? err;
    }
    await Promise.all([...flights]);
    if (failure !== undefined) throw failure;
    return { rows, parts: planned.parts };
  }

  /** One object, in slices in order. A slice that is held already is a no-op; a `gap` says where the device is, and the next slice starts there. */
  private async putObject(name: string, bytes: Buffer, have: ReadonlyMap<string, number>): Promise<void> {
    const total = bytes.length;
    // The device lists what it holds of an object: all of it, or the start of it, which the first slice carries on from.
    const held = have.get(name);
    let offset = held !== undefined && held > 0 && held <= total ? held : 0;
    let gaps = 0;
    while (offset < total) {
      const slice = bytes.subarray(offset, Math.min(total, offset + this.slice));
      await this.putGate.acquire(slice.length, () => this.inFlightCap());
      let reply: DeviceCallResult;
      let attemptMs: number;
      try {
        ({ reply, attemptMs } = await this.callTimed({ v: 1, op: "put", pushId: this.pushId, epk: this.epk.publicB64u, name, offset, total, data: slice.toString("base64url") }, PUT_TIMEOUT_MS, "put").catch((err: unknown) => {
          if (err instanceof Busy) throw new PushError("busy", `${this.deps.deviceId} is busy with this push's plan or apply: no objects can be put now`);
          throw err;
        }));
      } finally {
        this.putGate.release(slice.length);
      }
      this.adaptSlice(attemptMs, slice.length);
      const r = this.verifyPut(reply);
      if (r.status === "refused") {
        if (r.code === "unknown-push") throw new Restart("unknown-push");
        const code = r.code ?? "refused";
        const d = describeDeviceRefusal(code, {}, this.deps.deviceId);
        const e = new PushError(code, d.message, d.hint);
        e.final = true;
        throw e;
      }
      if (r.status === "gap") {
        if (++gaps > MAX_TRIES || r.have > total) throw new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: it does not say where an object stands`, unverifiedHint("put", false));
        offset = r.have;
        continue;
      }
      // ok: the device holds at least what was sent.
      if (r.have < offset + slice.length || r.have > total) throw new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: it holds less of an object than was sent`, unverifiedHint("put", false));
      offset = r.have;
      this.sentBytes += slice.length;
    }
  }

  // ---- apply and status -------------------------------------------------------------------------------------------------------

  private async finish(
    doc: { inline: string } | { ref: string; sha256: string; bytes: number },
    rootHash: string,
    summary: Summary,
    live: { rows: Map<string, UploadedChunk>; nObjects: number } | undefined,
  ): Promise<DevicePushResult> {
    let current = doc;
    let recovered = false;
    let replays = 0;
    const began = this.now();
    let r = await this.exchange("apply", { doc: current });
    for (;;) {
      if (this.now() > this.expiresAt + 60_000) throw new PushError("expired", "the push expired before the device applied it", "Run the push again.");
      switch (r.status) {
        case "applied": {
          const root = r.body.rootHash;
          // The id of a push is its own, and a device answers `applied` to any apply of a push that is done: the answer must say which content it is for.
          if (typeof root !== "string" || root === "" || (rootHash !== "" && rootHash.slice(0, root.length) !== root)) {
            throw new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: applied, but it does not say which push it is for`, unverifiedHint("apply", true));
          }
          const f = r.body.files as { written?: unknown; deleted?: unknown; unchanged?: unknown } | undefined;
          if (!f || typeof f.written !== "number" || typeof f.deleted !== "number") {
            throw new PushError("unauthenticated", `unauthenticated answer from ${this.deps.deviceId}: applied, but it does not say what it wrote`, unverifiedHint("apply", true));
          }
          this.progress("done", "applied");
          removeResume(this.deps.storeDir, this.pushId);
          return this.resultOf(summary, "applied", false);
        }
        case "running": {
          this.progressOf(r, "applying");
          if (this.now() - began > MAX_RUNNING_MS) throw new PushError("timeout", `${this.deps.deviceId} has not finished the apply in time`, "Wait, and look at it with --resume; the device rolls an apply back by itself after 30 minutes.");
          r = await this.exchange("status", {});
          continue;
        }
        case "planned": {
          // The apply did not start, or ended with no result: it is asked for again (the device's answer to an apply is idempotent).
          if (++replays > 3) throw new PushError("unexpected", `${this.deps.deviceId} does not start the apply`, "Run the push again.");
          r = await this.exchange("apply", { doc: current });
          continue;
        }
        case "aborted": {
          const aborted = new PushError("aborted", "the push was aborted");
          aborted.final = true;
          throw aborted;
        }
        case "refused": {
          const code = r.code ?? "refused";
          if (code === "unknown-push") throw new Restart("unknown-push");
          if ((code === "chunk-missing" || code === "chunk-corrupt") && !recovered && live !== undefined) {
            recovered = true;
            const named = code === "chunk-missing" ? r.body.missing : r.body.names;
            const names = Array.isArray(named) ? named.filter((n): n is string => typeof n === "string" && OBJECT_NAME.test(n)) : [];
            if (names.length > 0) {
              this.progress("upload", `sending ${names.length} objects again`);
              await this.resend(names, live.rows);
              r = await this.exchange("apply", { doc: current });
              continue;
            }
          }
          this.fail(r, "apply");
          break;
        }
        default:
          // `rolled-back` and the rest: the device says why, and nothing was changed (or, for an anomaly, what is where).
          this.fail(r, "apply");
      }
    }
  }

  /** Put the named objects again, from the start: the device could not find them, or found them damaged (and deleted them). */
  private async resend(names: string[], rows: Map<string, UploadedChunk>): Promise<void> {
    const gate = new Gate(OBJECTS_AT_ONCE);
    let failure: unknown;
    await Promise.all(
      names.map(async (name) => {
        await gate.acquire();
        try {
          if (failure !== undefined) return;
          const u = rows.get(name.slice(2));
          if (!u) throw new PushError("chunk-missing", "the device asked for an object this push does not have");
          // The plain bytes are read again from the source, so a file that changed since is caught (the object is the same, or the push stops).
          const plain = await readChunkSource(u.source);
          const chunk = encodeChunk(this.secret, plain, { compress: u.row.codec !== "raw" });
          if (chunk.objectId !== u.row.objectId || chunk.cipherSha256 !== u.row.cipherSha256) throw new PushError("changed", "a file changed while it was being pushed", "Run the push again.");
          await this.putObject(name, chunk.object, new Map());
        } catch (err) {
          failure ??= err;
        } finally {
          gate.release();
        }
      }),
    );
    if (failure !== undefined) throw failure;
  }

  /** Tell the device that this push will not go on, so that its staging is purged at once (best effort: it is purged by the device after a day). */
  private async letGo(): Promise<void> {
    if (!this.sessionOpened) return;
    this.sessionOpened = false;
    try {
      await this.exchange("abort", {}, { bestEffort: true });
    } catch {
      // not worth failing for
    }
  }

  // ---- abort ------------------------------------------------------------------------------------------------------------------

  /**
   * Stop a push: the device purges its staging (and puts back what was written but not finished), and the resume file goes. A push that stopped on an anomaly
   * (or left originals behind) is acknowledged: the device keeps its backups. It works without the resume file too: the device takes the abort of a push from the
   * caller key that made it, with any epk, and the answer is sealed to a new one.
   */
  async abort(pushId: string): Promise<{ pushId: string; status: string; device: string; backups?: string; pruneAfter?: string | number }> {
    const { deps } = this;
    if (!isPushId(pushId)) throw new UsageError(`"${pushId}" is not a push id: it is 22 characters of letters, digits, - and _`);
    const file = readResume(deps.storeDir, pushId);
    if (file && (file.fleet !== this.fleetName || file.origin !== originOf(deps.gatewayOrigin))) throw new PushError("no-such-push", `push ${pushId} was not made for ${deps.deviceId} at this gateway`);
    if (file) {
      this.pushId = file.pushId;
      this.epk = { secret: Buffer.from(file.epkSecret, "base64url"), publicB64u: file.epkPublic };
      this.expiresAt = file.expiresAt;
      this.applySent = file.phase === "applying";
    } else {
      // The hello is for a push of its own (the device may hold another's): only then is the push to abort named.
      this.pushId = newPushId();
      this.epk = newEpk();
      this.applySent = true;
    }
    try {
      let ready: Ready | undefined;
      try {
        ready = await this.hello();
      } catch (err) {
        // A device held by a push that did not finish refuses every hello, this push's own too. The abort is how it is cleared, so it goes on with the key the push
        // was made under: the one in its resume file, or the one the refusal names. The answer is checked as any other.
        if (!(err instanceof PushError && err.code === "unfinished-push")) throw err;
        const named = this.keyOfRefusal(err);
        const keyId = file?.incarnation ?? named;
        if (keyId === undefined) {
          throw new PushError("unfinished-push", err.message, "This machine has no record of that push and the device did not name its key, so it cannot be cleared from here: run the abort on the machine that made the push.");
        }
        this.keyId = keyId;
      }
      if (ready) this.useDevice(ready);
      // The hello made a push of its own on the device (it was not blocked), and an open push holds the root: it is let go before anything else.
      if (ready && !file) await this.exchange("abort", {});
      if (ready && file && file.incarnation !== ready.keyId) {
        // The device has another push key: it is not the device that held this push, and holds nothing of it.
        removeResume(deps.storeDir, pushId);
        return { pushId, status: "aborted", device: deps.deviceId };
      }
      this.pushId = pushId;
      const r = await this.exchange("abort", {});
      if (r.status === "refused" && r.code === "unknown-push") {
        if (!file) throw new PushError("no-such-push", `neither this machine nor ${deps.deviceId} knows a push ${pushId} to abort`);
        removeResume(deps.storeDir, pushId);
        return { pushId, status: "aborted", device: deps.deviceId };
      }
      if (r.status === "applied") {
        removeResume(deps.storeDir, pushId);
        return { pushId, status: "applied", device: deps.deviceId };
      }
      if (r.status === "running") return { pushId, status: "running", device: deps.deviceId };
      const backups = typeof r.body.backups === "string" ? { backups: r.body.backups.slice(0, 200) } : {};
      // The device took note of the anomaly and lets the push go; the files it had overwritten stay where they are.
      if (r.status === "acknowledged") {
        removeResume(deps.storeDir, pushId);
        const pa = r.body.pruneAfter;
        return { pushId, status: "acknowledged", device: deps.deviceId, ...backups, ...(typeof pa === "string" || typeof pa === "number" ? { pruneAfter: pa } : {}) };
      }
      // Recovery found an anomaly just now: nothing is acknowledged yet, so the push stays known here, and aborting again acknowledges it.
      if (r.status === "anomaly" || (r.status === "refused" && r.code === "host-write-anomaly")) return { pushId, status: "anomaly", device: deps.deviceId, ...backups };
      if (r.status === "rolled-back") {
        removeResume(deps.storeDir, pushId);
        return { pushId, status: "rolled-back", device: deps.deviceId };
      }
      if (r.status !== "aborted") this.fail(r, "abort");
      removeResume(deps.storeDir, pushId);
      return { pushId, status: "aborted", device: deps.deviceId };
    } catch (err) {
      throw this.asPushError(err);
    }
  }
}

/** Run a push. */
export async function pushToDevice(deps: DevicePushDeps, req: DevicePushRequest): Promise<DevicePushResult> {
  return new DevicePushRun(deps, req).run();
}

export async function abortDevicePush(deps: DevicePushDeps, pushId: string): Promise<{ pushId: string; status: string; device: string; backups?: string; pruneAfter?: string | number }> {
  return new DevicePushRun(deps, { src: "", dest: "" }).abort(pushId);
}
