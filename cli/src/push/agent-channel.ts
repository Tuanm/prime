// The agent's side of the channel between a space and its host (design §2.9.2). The space is not trusted: it writes jobs into a directory it
// controls, and the host only ever reads them as something that may be hostile (a link, a named pipe, an oversize file, another user's file)
// and answers into a directory the space can read and not write.
//
//   inbox  <secretDir>.state/push-in/   space-writable. The host makes it (mode 0700), lstat-checks it, reads each job with O_NOFOLLOW from a
//                                       regular file of at most JOB_MAX_BYTES owned by this user, and unlinks it after lstat says it is still that file.
//   outbox <secretDir>/push-out/        host-only (the space mounts the secret directory read-only). `agent.json` says the agent is alive;
//                                       `<pushId>.json` holds the latest answer, sealed and signed: nothing in it is plaintext.
//
// What a job is worth is not decided by who wrote it: the caller's signature on its raw frame is verified against the agent's own roster
// (`PushAdmission`), with a nonce set and a floor, so a forged job from another process in the space is refused whichever uid wrote it.

import { constants, chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../atomic-write.ts";
import { MAX_SKEW_MS } from "../caller-auth.ts";
import { fleetMemberTarget, parseCallSig, verifyCallSignature, type CallerEntry } from "../caller-key.ts";
import { FLEET_FUTURE_MS } from "../fleet-callers.ts";
import { isPushId } from "./format.ts";
import type { PushOp } from "./answer.ts";

/** A job file is at most this long (the call body is capped at 1 MiB by the relay, and the job wraps it). */
export const JOB_MAX_BYTES = Math.floor(1.1 * 1024 * 1024);
/** More waiting than this and the space is told `busy`. */
export const INBOX_BACKLOG_MAX = 32;
/** `<pushId>.<op>.<seq>.json` */
export const JOB_NAME = /^[A-Za-z0-9_-]{22}\.[a-z]+\.\d{1,6}\.json$/;
export const OPS: readonly PushOp[] = ["hello", "plan", "prefetch", "apply", "status", "abort"];

export const PUSH_IN = "push-in";
export const PUSH_OUT = "push-out";

/** A job as the space writes it. `op` and `at` are for the file's name and for logs: nothing is decided by them. */
export interface PushJob {
  v: 1;
  op: PushOp;
  raw: string;
  callerSig: string;
  at: number;
}

/** The job in a file's text, or undefined when it is not one. */
export function parseJob(text: string): PushJob | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const j = v as Record<string, unknown>;
  if (j.v !== 1 || typeof j.raw !== "string" || typeof j.callerSig !== "string" || typeof j.at !== "number" || !OPS.includes(j.op as PushOp)) return undefined;
  if (j.callerSig.length > 256 || j.raw.length > JOB_MAX_BYTES) return undefined;
  return { v: 1, op: j.op as PushOp, raw: j.raw, callerSig: j.callerSig, at: j.at };
}

/** The user the agent runs as; undefined on Windows, which has no uids (the owner is not checked there). */
export function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

export class ChannelError extends Error {}

/** Make a host-owned directory: mode 0700, a real directory (not a link), owned by `uid`. Throws `ChannelError` for anything else. */
export function ensureHostDir(dir: string, uid: number | undefined = currentUid()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new ChannelError(dir + " is not a directory of its own");
  if (uid !== undefined && st.uid !== uid) throw new ChannelError(dir + " is owned by another user");
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows has no modes.
  }
}

export interface Skipped {
  name: string;
  reason: string;
}

export interface InboxScan {
  jobs: Array<{ name: string; job: PushJob }>;
  skipped: Skipped[];
  /** More jobs waiting than `INBOX_BACKLOG_MAX`: the rest are left for the next scan. */
  overflow: boolean;
}

export interface ScanOptions {
  /** The user the agent runs as; a job owned by another is skipped. undefined: not checked (Windows). */
  uid?: number | undefined;
  max?: number;
  /** Tests: called with each job's name before it is opened (a space that acts at that moment). */
  beforeOpen?: (name: string) => void;
}

const O_NONBLOCK = (constants as Record<string, number>).O_NONBLOCK ?? 0;

/**
 * Read the jobs that wait in `<state>/push-in`. `stateDir` is `<secretDir>.state`. The state directory and `push-in` must each be a real
 * directory (a link there is the space pointing the host somewhere); then every name that is a job's is lstat-checked, opened with O_NOFOLLOW,
 * fstat-checked (a regular file of at most JOB_MAX_BYTES, owned by `uid`), read, and unlinked only if lstat still says it is that file.
 * A name that is a job's and is refused is removed (it would hold the backlog for ever); a name that is not (a writer's temp file) is left alone.
 */
export function scanInbox(stateDir: string, options: ScanOptions = {}): InboxScan {
  const out: InboxScan = { jobs: [], skipped: [], overflow: false };
  const uid = "uid" in options ? options.uid : currentUid();
  const max = options.max ?? INBOX_BACKLOG_MAX;
  const dir = join(stateDir, PUSH_IN);
  let inbox: { dev: number; ino: number };
  try {
    for (const d of [stateDir, dir]) {
      const st = lstatSync(d);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        out.skipped.push({ name: d, reason: "not a directory of its own" });
        return out;
      }
    }
    const st = lstatSync(dir);
    inbox = { dev: Number(st.dev), ino: Number(st.ino) };
  } catch {
    return out;
  }
  // The space may swap the directory for a link after it was checked: every file name below goes through the path, so before anything is removed the
  // directory is looked at again, and the scan stops when it is not the one that was checked. (A removal is of a file whose name must match a job's.)
  let swapped = false;
  const inboxIsStill = (): boolean => {
    if (swapped) return false;
    try {
      const now = lstatSync(dir);
      if (now.isDirectory() && !now.isSymbolicLink() && Number(now.dev) === inbox.dev && Number(now.ino) === inbox.ino) return true;
    } catch {
      // gone
    }
    swapped = true;
    out.skipped.push({ name: dir, reason: "was replaced while it was read" });
    return false;
  };
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (swapped) break;
    if (!JOB_NAME.test(name)) continue;
    if (out.jobs.length >= max) {
      out.overflow = true;
      break;
    }
    const file = join(dir, name);
    const refuse = (reason: string): void => {
      out.skipped.push({ name, reason });
      try {
        if (!inboxIsStill()) return;
        const st = lstatSync(file);
        if (!st.isDirectory()) unlinkSync(file);
      } catch {
        // gone already
      }
    };
    let before;
    try {
      before = lstatSync(file);
    } catch {
      continue;
    }
    if (!before.isFile()) {
      refuse("not a regular file");
      continue;
    }
    if (before.size > JOB_MAX_BYTES) {
      refuse("too large");
      continue;
    }
    options.beforeOpen?.(name);
    if (!inboxIsStill()) break;
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | O_NONBLOCK);
    } catch {
      refuse("cannot be opened without following a link");
      continue;
    }
    let text: string | undefined;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > JOB_MAX_BYTES) refuse("not a regular file of a job's size");
      else if (st.dev !== before.dev || st.ino !== before.ino) refuse("replaced while it was opened");
      else if (uid !== undefined && st.uid !== uid) refuse("wrong owner (uid " + st.uid + ")");
      else {
        const buf = Buffer.alloc(st.size);
        let got = 0;
        while (got < buf.length) {
          const n = readSync(fd, buf, got, buf.length - got, got);
          if (n === 0) break;
          got += n;
        }
        text = buf.subarray(0, got).toString("utf8");
      }
    } finally {
      closeSync(fd);
    }
    if (text === undefined) continue;
    // Only the file that was read is removed.
    try {
      if (!inboxIsStill()) continue;
      const after = lstatSync(file);
      if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
        out.skipped.push({ name, reason: "changed after it was read" });
        continue;
      }
      unlinkSync(file);
    } catch {
      continue;
    }
    const job = parseJob(text);
    if (!job) {
      out.skipped.push({ name, reason: "not a job" });
      continue;
    }
    out.jobs.push({ name, job });
  }
  return out;
}

// ---- the uid map of a rootless podman -------------------------------------------------------------------------------------------

/**
 * Whether `podman info --format json` says this is a rootless podman with its default user namespace: container root is the invoking user
 * (`{container_id: 0, host_id: uid, size: 1}`), so a file written by code-mcp (container uid 0) is owned by the agent's uid and a file
 * written by any other container uid (a subuid) is not.
 */
export function podmanUidMap(info: unknown, uid: number): { ok: true } | { ok: false; reason: string } {
  const host = (info as { host?: { security?: { rootless?: unknown }; idMappings?: { uidmap?: unknown } } } | null)?.host;
  if (host?.security?.rootless !== true) return { ok: false, reason: "podman is not rootless" };
  const map = host.idMappings?.uidmap;
  if (!Array.isArray(map)) return { ok: false, reason: "podman does not say its uid map" };
  const root = map.find((e) => e && typeof e === "object" && (e as { container_id?: unknown }).container_id === 0) as { host_id?: unknown; size?: unknown } | undefined;
  if (!root) return { ok: false, reason: "container root is not mapped" };
  if (root.host_id !== uid || root.size !== 1) return { ok: false, reason: "container root is not mapped to this user alone (a keep-id or custom mapping)" };
  return { ok: true };
}

// ---- admission: the caller's signature on a job's frame -------------------------------------------------------------------------

const NONCE_LIMIT = 4096;

export interface Admitted {
  keyId: string;
  nonce: string;
  ts: number;
  request: unknown;
}

export type AdmitFailure = "malformed" | "stale" | "ahead" | "replay" | "unknown-key" | "bad-signature" | "bad-body";

/**
 * Re-verifies, for the host agent, what the space's tool server admitted: a call signed by a caller of the fleet's roster for
 * `fleet:<id>@<this member>`, fresh, not run before (a nonce set of ten minutes), and made after the agent started (`floorTs`: nonces do not
 * survive a restart, so an earlier call could be played again). The floor rises to the time of any nonce forgotten to make room.
 */
export class PushAdmission {
  private floorTs: number;
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly fleet: string,
    private readonly member: string,
    private readonly now: () => number = Date.now,
  ) {
    this.floorTs = this.now() - 1;
  }

  /** `callers` are the keys the agent's own verified roster lets call a primary (`callersOfRoster`). */
  admit(job: Pick<PushJob, "raw" | "callerSig">, callers: readonly CallerEntry[]): { ok: true; call: Admitted } | { ok: false; failure: AdmitFailure } {
    const parsed = parseCallSig(job.callerSig);
    if (!parsed) return { ok: false, failure: "malformed" };
    const now = this.now();
    if (Math.abs(now - parsed.ts) > MAX_SKEW_MS) return { ok: false, failure: "stale" };
    if (parsed.ts - now > FLEET_FUTURE_MS) return { ok: false, failure: "ahead" };
    if (parsed.ts <= this.floorTs) return { ok: false, failure: "replay" };
    const entry = callers.find((c) => c.keyId === parsed.keyId);
    if (!entry) return { ok: false, failure: "unknown-key" };
    if (!verifyCallSignature(parsed, Buffer.from(entry.pub, "base64"), fleetMemberTarget(this.fleet, this.member), job.raw)) return { ok: false, failure: "bad-signature" };
    for (const [k, ts] of this.seen) {
      if (ts + MAX_SKEW_MS >= now) break;
      this.seen.delete(k);
    }
    const key = parsed.keyId + "." + parsed.nonce;
    if (this.seen.has(key)) return { ok: false, failure: "replay" };
    let request: unknown;
    try {
      request = JSON.parse(job.raw.charCodeAt(0) === 0xfeff ? job.raw.slice(1) : job.raw);
    } catch {
      return { ok: false, failure: "bad-body" };
    }
    this.seen.set(key, parsed.ts);
    if (this.seen.size > NONCE_LIMIT) {
      const oldest = this.seen.entries().next().value;
      if (oldest) {
        this.seen.delete(oldest[0]);
        this.floorTs = Math.max(this.floorTs, oldest[1]);
      }
    }
    return { ok: true, call: { keyId: parsed.keyId, nonce: parsed.nonce, ts: parsed.ts, request } };
  }
}

/** The arguments of a `prime.fleet-push` tools/call, as far as the channel can say; the engine checks the rest. */
export interface PushCallArgs {
  v: 1;
  op: PushOp;
  pushId: string;
  epk: string;
  waitMs?: number;
  doc?: { ref: string; sha256: string; bytes: number } | { inline: string };
  refs?: Array<[string, string, number]>;
}

export const PUSH_TOOL = "prime.fleet-push";

/** The arguments of a request that calls `prime.fleet-push`, or undefined when it is some other request or the arguments are not well formed. */
export function pushCallArgs(request: unknown): PushCallArgs | undefined {
  const r = request as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
  if (!r || r.method !== "tools/call" || r.params?.name !== PUSH_TOOL) return undefined;
  const a = r.params.arguments as Record<string, unknown> | undefined;
  if (!a || typeof a !== "object" || a.v !== 1 || !OPS.includes(a.op as PushOp) || !isPushId(a.pushId)) return undefined;
  if (typeof a.epk !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(a.epk)) return undefined;
  const out: PushCallArgs = { v: 1, op: a.op as PushOp, pushId: a.pushId as string, epk: a.epk };
  if (a.waitMs !== undefined) {
    if (typeof a.waitMs !== "number" || !Number.isFinite(a.waitMs) || a.waitMs < 0) return undefined;
    out.waitMs = Math.min(a.waitMs, 120_000);
  }
  if (a.doc !== undefined) {
    const d = a.doc as Record<string, unknown> | null;
    if (d && typeof d.inline === "string") out.doc = { inline: d.inline };
    else if (d && typeof d.ref === "string" && /^d-[0-9a-f]{64}$/.test(d.ref) && typeof d.sha256 === "string" && /^[0-9a-f]{64}$/.test(d.sha256) && typeof d.bytes === "number" && Number.isSafeInteger(d.bytes) && d.bytes > 0) {
      out.doc = { ref: d.ref, sha256: d.sha256, bytes: d.bytes };
    } else return undefined;
  }
  if (a.refs !== undefined) {
    if (!Array.isArray(a.refs) || a.refs.length > 50_000) return undefined;
    const refs: Array<[string, string, number]> = [];
    for (const row of a.refs) {
      if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || !/^c-[0-9a-f]{64}$/.test(row[0]) || typeof row[1] !== "string" || !/^[0-9a-f]{64}$/.test(row[1]) || !Number.isSafeInteger(row[2]) || (row[2] as number) < 1) return undefined;
      refs.push([row[0], row[1], row[2] as number]);
    }
    out.refs = refs;
  }
  return out;
}

// ---- outbox -------------------------------------------------------------------------------------------------------------------

/** What `agent.json` says: the agent is there. The space answers `push-unavailable` when it is absent or older than this. */
export const AGENT_FRESH_MS = 30_000;
export const AGENT_BEAT_MS = 5_000;

export interface OutAnswer {
  v: 1;
  /** The nonce of the call it answers: a long-poll takes only its own call's answer. */
  nonce: string;
  op: PushOp;
  status: string;
  seq: number | null;
  code: string | null;
  retryAfterMs?: number;
  /** The sealed answer, as `sealAnswer` made it. */
  answer: string;
  at: number;
}

/** Writes the host's side of the channel, in `<secretDir>/push-out`, atomically. */
export class Outbox {
  readonly dir: string;

  constructor(
    secretDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.dir = join(secretDir, PUSH_OUT);
  }

  /** The directory is made once, and is never a link. */
  ensure(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o755 });
    const st = lstatSync(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new ChannelError(this.dir + " is not a directory of its own");
  }

  beat(version: string, pid: number = process.pid): void {
    this.ensure();
    writeFileAtomic(join(this.dir, "agent.json"), JSON.stringify({ v: 1, pid, version, at: this.now() }), 0o644);
  }

  answer(pushId: string, body: Omit<OutAnswer, "v" | "at">): void {
    if (!isPushId(pushId)) throw new RangeError("push id");
    this.ensure();
    const text = JSON.stringify({ v: 1, ...body, at: this.now() } satisfies OutAnswer);
    writeFileAtomic(join(this.dir, pushId + ".json"), text, 0o644);
  }

  /** Remove the answers older than `maxAgeMs` (a long-poll that did not take its answer is long gone). */
  prune(maxAgeMs: number): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^[A-Za-z0-9_-]{22}\.json$/.test(name)) continue;
      try {
        const st = lstatSync(join(this.dir, name));
        if (st.isFile() && this.now() - st.mtimeMs > maxAgeMs) unlinkSync(join(this.dir, name));
      } catch {
        // gone
      }
    }
  }
}
