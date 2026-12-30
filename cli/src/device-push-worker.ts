// The child process of a device push (`prime __device-push-worker`): everything that is slow or synchronous runs here, never on code-mcp's
// event loop. It scans the destination for a plan, applies a verified manifest under a journal, and recovers and prunes what earlier runs left.
//
// Who writes what (one writer per file): this process writes only the journal (`push/<id>.journal`), the atomic `plan-answer.json` of a plan job and the
// atomic `result.json` of an apply or a recover job. code-mcp alone writes `state.json`. The worker gets no key: it is given job files and paths, and the
// push's public scope (device id and push key id), and runs with a cleared environment. It is not a security boundary (same uid): it gives robustness.
//
//   <root>/.prime-push/.gitignore            "*"
//   <root>/.prime-push/lock                  the root lock (a dir-lock), held by the child for a plan, an apply and a recovery
//   <root>/.prime-push/push/<id>/            state.json, plan.bin, plan-answer.json, manifest.bin, result.json, o/<name>[.part], s/, b/
//   <root>/.prime-push/push/<id>.journal
//
// stdin carries one job as JSON; stdout carries JSON lines, `{"progress":…}` and finally `{"result":…}`; stderr is the device's log.

import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic-write.ts";
import { LockBusyError, withDirLock } from "./dir-lock.ts";
import { MASS_DELETE_MIN, isMassDeletion } from "./fleet-mass-delete.ts";
import { secretPathReason } from "./fleet-secrets.ts";
import {
  HostWriteAnomaly,
  PushConflict,
  ensureStagingDir,
  assertPushStagingDir,
  stagingDirIfReal,
  removeJournalFile,
  freeBytes,
  fsyncDirsOf,
  joinDest,
  listJournals,
  lookAt,
  matches,
  orderItems,
  readJournal,
  rollbackItems,
  sameFilesystem,
  stageFile,
  stageLink,
  writeItems,
  writeJournal,
  type Existing,
  type Journal,
  type JournalItem,
} from "./push/apply-fs.ts";
import { ChunkError, MAX_OBJECT_BYTES, decodeChunk, type DeviceScope } from "./push/chunk.ts";
import { readRegularFileSync } from "./push/safe-fs.ts";
import { FormatError, LIMITS, decodeManifest, decodePlan, sha256Hex, type DeviceVerdict, type Manifest, type Plan } from "./push/format.ts";
import { PathError, assertRealDirInside, checkRelPath, fileModeFor, findFoldCollisions, inspectDirChain, isDotGitAlias } from "./push/paths.ts";

// ---- layout and constants (shared with device-push-serve.ts) ----------------------------------------------------------------------

export const PUSH_DIR = ".prime-push";
/** The root lock is never broken for age while its holder could still run: longer than the child's own deadline (a new container has a new hostname, so a left lock is judged by age). */
export const LOCK_STALE_MS = 2 * 60 * 60_000;
/** The child's own limit: it rolls back, releases the lock and exits. */
export const CHILD_DEADLINE_MS = 30 * 60_000;
/** code-mcp kills a child it still owns after this. */
export const PARENT_KILL_MS = 35 * 60_000;
/** A finished push's files, and a push that went nowhere, are kept this long before the prune. */
export const KEEP_MS = 24 * 60 * 60_000;
/** How long an acknowledged anomaly (its backups) is kept. */
export const ACK_KEEP_MS = 7 * 24 * 3_600_000;
/** The most entries a scan looks at. */
const WALK_BUDGET = 2_000_000;

export const gitDirOf = (root: string): string => join(root, PUSH_DIR);
export const lockPathOf = (root: string): string => join(gitDirOf(root), "lock");
export const pushDirOf = (root: string, pushId: string): string => join(gitDirOf(root), "push", pushId);
export const stateFileOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "state.json");
export const planBinOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "plan.bin");
export const manifestBinOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "manifest.bin");
export const planAnswerOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "plan-answer.json");
export const resultFileOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "result.json");
export const objectsDirOf = (root: string, pushId: string): string => join(pushDirOf(root, pushId), "o");

/**
 * `.prime-push` is reserved under any name a file system takes for it: any case, and the letters it folds to (the long s is `s` on APFS, the Kelvin sign
 * is `k`): the compatibility form is lower-cased, as the file system folds.
 */
export const isReservedSegment = (segment: string): boolean => segment.normalize("NFKC").toLowerCase() === PUSH_DIR;
export const isReservedPath = (rel: string): boolean => isReservedSegment(rel.split("/")[0] ?? "");

function ensureRealDir(root: string, path: string): void {
  try {
    lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(path, { mode: 0o700 });
  }
  assertRealDirInside(root, path, "staging directory");
}

/** Make `.prime-push` (0700, with a `.gitignore` of `*` so that no enclosing repo takes the staging) and `push/` in it. */
export function ensureGitDir(root: string): string {
  const dir = gitDirOf(root);
  ensureRealDir(root, dir);
  ensureRealDir(root, join(dir, "push"));
  const ignore = join(dir, ".gitignore");
  const st = (() => {
    try {
      return lstatSync(ignore);
    } catch {
      return null;
    }
  })();
  if (!st) {
    try {
      writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return dir;
}

/** Write a small JSON file atomically, 0600, after re-verifying the staging chain it sits in. */
export function writeJson(file: string, value: unknown): void {
  const pushIdDir = dirname(file);
  const pushRoot = dirname(pushIdDir);
  const gitDir = dirname(pushRoot);
  assertPushStagingDir(gitDir, basename(pushIdDir));
  writeFileAtomic(file, JSON.stringify(value), 0o600);
}

export function readJson<T>(file: string): T | undefined {
  try {
    const pushIdDir = dirname(file);
    const dir = stagingDirIfReal(dirname(dirname(pushIdDir)), basename(pushIdDir));
    if (!dir) return undefined;
    return JSON.parse(readRegularFileSync(join(dir, basename(file)), 16 * 1024 * 1024).toString("utf8")) as T;
  } catch {
    return undefined;
  }
}

// ---- jobs and results -----------------------------------------------------------------------------------------------------------------

export interface WorkerJob {
  v: 1;
  job: "plan" | "apply" | "recover";
  root: string;
  pushId?: string;
  foldsCase?: boolean;
  /** The push's public scope: the device id and the push key id (12 characters). No key is ever given to the worker. */
  deviceId?: string;
  keyId?: string;
}

/** What code-mcp reads from `plan-answer.json`: the plan's verdicts, or why there are none. */
export type PlanFile =
  | { ok: true; body: { dest: { kind: "dir" | "file" | null }; verdicts: Array<[number, DeviceVerdict, string | null]>; deletes: Array<[string, string | null]>; keptSecret: number; held: number; changedBytes: number } }
  | { ok: false; code: string; reason?: string; retryAfterMs?: number };

/**
 * `result.json`. `phase` is what the push has become: `done`, `rolled-back` (final, with the code), `anomaly` (held for a person), or `planned` (nothing was
 * written and the push may be applied again: an object was missing or damaged, or the lock was busy).
 */
export interface ResultFile {
  /** `rolled-back-kept`: rolled back, and the originals of paths somebody changed since stay in `b/` (listed in `kept`). */
  phase: "done" | "rolled-back" | "rolled-back-kept" | "anomaly" | "planned";
  status: "applied" | "refused" | "rolled-back" | "anomaly";
  code?: string;
  files?: { written: number; deleted: number; unchanged: number };
  rootHash?: string;
  dirsRemoved?: number;
  missing?: string[];
  names?: string[];
  paths?: string[];
  reason?: string;
  retryAfterMs?: number;
  /** The unexpected error's text: it goes into the sealed answer and the log only. */
  detail?: string;
  /** For `rolled-back-kept`: the paths whose originals stay (at most `KEPT_LISTED`). */
  kept?: string[];
}

/** At most this many kept paths are named in a result. */
export const KEPT_LISTED = 1000;

export interface RecoverReport {
  recovered: Array<{ pushId: string; outcome: "rolled-back" | "done" | "anomaly" }>;
  pruned: string[];
}

export type WorkerResult = { job: "plan" | "apply"; ok: boolean; code?: string } | ({ job: "recover" } & RecoverReport);
export type WorkerLine = { progress: { phase: "scanning" | "staging" | "writing"; done: number; total: number } } | { result: WorkerResult };

export interface WorkerOptions {
  emit?: (line: WorkerLine) => void;
  now?: () => number;
  /** How long the child may run (default `CHILD_DEADLINE_MS`). */
  deadlineMs?: number;
  /** How long to wait for the root lock. */
  lockWaitMs?: number;
  lockStaleMs?: number;
  /** Tests: called before item `index` of `count` is written (kill the process, sleep: a slow file system). */
  beforeItem?: (index: number, count: number) => void;
  /** Tests: called after the journal says `written`, before it says `published`. */
  afterWritten?: () => void;
  /** Tests: called after each file or entry of a scan (a slow file system). */
  scanTick?: () => void;
  /** Tests: the plan scan's own time limit. */
  planDeadlineMs?: number;
  /** Tests: the free bytes and the file system check. */
  free?: () => number | undefined;
  crossFs?: boolean;
}

const nowOf = (o: WorkerOptions): number => (o.now ?? Date.now)();

class Limits extends Error {}
class Deadline extends Error {
  constructor() {
    super("the apply ran past its deadline");
  }
}

// ---- looking at the destination ----------------------------------------------------------------------------------------------------------

type Look = Existing & { big?: boolean };

/** What is at `abs`, hashed unless it is a file larger than `LIMITS.fileBytes` (then only `big` is said: nothing is read). */
function look(abs: string): Look {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw err;
  }
  if (st.isFile() && st.size > LIMITS.fileBytes) return { kind: "file", id: { dev: Number(st.dev), ino: Number(st.ino) }, mode: st.mode, big: true };
  return lookAt(abs);
}

const absOf = (root: string, rel: string): string => (rel === "" ? root : join(root, ...rel.split("/")));

/** Caches of what is on disk, per scan: a directory with a real chain, and a directory that holds a `.git`. */
export class Tree {
  private readonly chains = new Map<string, boolean>();
  private readonly repos = new Map<string, boolean>();
  private readonly listings = new Map<string, Set<string> | undefined>();
  /** `exists` says whether the file system finds a path at all (tests: a file system that folds case, on one that does not). */
  constructor(
    readonly root: string,
    private readonly exists: (abs: string) => boolean = (abs) => {
      try {
        lstatSync(abs);
        return true;
      } catch {
        return false;
      }
    },
  ) {}

  /** The parents of `rel` are real directories inside the root (no link on the way). A parent that does not exist is fine. */
  chainOk(rel: string): boolean {
    const slash = rel.lastIndexOf("/");
    const parent = slash < 0 ? "" : rel.slice(0, slash);
    const known = this.chains.get(parent);
    if (known !== undefined) return known;
    let ok = true;
    try {
      inspectDirChain(this.root, parent === "" ? "x" : parent + "/x");
    } catch (err) {
      if (!(err instanceof PathError)) throw err;
      ok = false;
    }
    this.chains.set(parent, ok);
    return ok;
  }

  /**
   * `rel`, or some directory strictly below `dest` on the way to it, holds a `.git`: a repository of its own. The repository that holds dest
   * (or that dest is the top of) is the one being pushed into, not a nested one.
   */
  inNestedRepo(rel: string, dest: string): boolean {
    const segments = rel.split("/");
    const from = dest === "" ? 0 : dest.split("/").length;
    let prefix = "";
    for (let i = 0; i < segments.length; i++) {
      prefix = prefix === "" ? segments[i]! : prefix + "/" + segments[i]!;
      if (i + 1 > from && this.hasGit(prefix)) return true;
    }
    return false;
  }

  hasGit(dirRel: string): boolean {
    const known = this.repos.get(dirRel);
    if (known !== undefined) return known;
    // Any spelling of `.git` that a file system might take for it, as the walk of the delete candidates sees it.
    const listed = this.names(dirRel);
    const has = (listed !== undefined && [...listed].some(isDotGitAlias)) || existsSync(join(absOf(this.root, dirRel), ".git"));
    this.repos.set(dirRel, has);
    return has;
  }

  /** The names in a directory (cached), undefined when it cannot be listed. */
  names(dirRel: string): Set<string> | undefined {
    if (this.listings.has(dirRel)) return this.listings.get(dirRel);
    let names: Set<string> | undefined;
    try {
      names = new Set(readdirSync(absOf(this.root, dirRel)));
    } catch {
      names = undefined;
    }
    this.listings.set(dirRel, names);
    return names;
  }

  /**
   * On a file system that folds case: every part of the path that exists has exactly these letters. A part that is found under another spelling (`Site` for
   * `site`, `.prime-puſh` for `.prime-push`) is another file's name, and nothing is written below it; where a part is not there, the rest is new.
   */
  exactCase(rel: string): boolean {
    const segments = rel.split("/");
    let dir = "";
    for (const seg of segments) {
      const here = dir === "" ? seg : dir + "/" + seg;
      const names = this.names(dir);
      if (names?.has(seg) !== true) {
        // Not listed under this spelling: if the file system finds it all the same, it is listed under another.
        return !this.exists(absOf(this.root, here));
      }
      dir = here;
    }
    return true;
  }
}

/**
 * Every regular file and link under `destRel`, as root-relative paths, without entering `.git`, a repository below dest or `.prime-push` (at the root).
 * Nothing is followed. `onFile` returns nothing; at most `WALK_BUDGET` entries are looked at (`Limits` after that).
 */
function walkFiles(root: string, destRel: string, onFile: (rel: string) => void, tick?: () => void): void {
  const stack: string[] = [destRel];
  let visited = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(absOf(root, dir), { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") continue;
      throw err;
    }
    if (dir !== destRel && entries.some((e) => isDotGitAlias(e.name))) continue;
    for (const e of entries) {
      if (++visited > WALK_BUDGET) throw new Limits("the destination has too many entries to look at");
      tick?.();
      if (isDotGitAlias(e.name)) continue;
      if (dir === "" && isReservedSegment(e.name)) continue;
      const rel = dir === "" ? e.name : dir + "/" + e.name;
      if (e.isDirectory()) stack.push(rel);
      else if (e.isFile() || e.isSymbolicLink()) onFile(rel);
    }
  }
}

function countHeld(root: string, destRel: string): number {
  let n = 0;
  walkFiles(root, destRel, () => n++);
  return n;
}

// ---- plan ------------------------------------------------------------------------------------------------------------------------------------

function planScan(job: WorkerJob, plan: Plan, o: WorkerOptions): PlanFile {
  const root = job.root;
  const dest = plan.dest;
  if (dest !== "" && isReservedPath(dest)) return { ok: false, code: "invalid-path", reason: "the destination is reserved" };
  const tree = new Tree(root);
  // The destination may be a file; what is above it is real directories.
  if (dest !== "" && !tree.chainOk(dest)) return { ok: false, code: "invalid-path", reason: "a link or a file is in the way of the destination" };
  if (job.foldsCase === true && dest !== "" && !tree.exactCase(dest)) return { ok: false, code: "invalid-path", reason: "the destination is there under other letters" };
  const planDeadline = nowOf(o) + (o.planDeadlineMs ?? CHILD_DEADLINE_MS);
  const rel = (p: string): string => joinDest(dest, p);
  const folded = job.foldsCase === true ? new Set(findFoldCollisions(plan.entries.map((e) => rel(e.path))).flat()) : new Set<string>();
  const verdicts: Array<[number, DeviceVerdict, string | null]> = [];
  o.emit?.({ progress: { phase: "scanning", done: 0, total: plan.entries.length } });
  plan.entries.forEach((e, i) => {
    o.scanTick?.();
    if (nowOf(o) > planDeadline) throw new Limits("the scan took too long: push a narrower dest");
    if (i > 0 && i % 500 === 0) o.emit?.({ progress: { phase: "scanning", done: i, total: plan.entries.length } });
    const path = rel(e.path);
    let verdict: DeviceVerdict;
    let current: string | null = null;
    try {
      if (isReservedPath(path) || !checkRelPath(path).ok || folded.has(path) || !tree.chainOk(path)) verdict = "invalid";
      else if (job.foldsCase === true && !tree.exactCase(path)) verdict = "invalid";
      else if (tree.inNestedRepo(path, dest)) verdict = "nested-repo";
      else {
        const now = look(absOf(root, path));
        if (now.kind === "absent") verdict = "new";
        else if (now.big === true) verdict = e.kind === "f" ? "limits" : "type-conflict";
        else {
          const sameKind = (e.kind === "f" && now.kind === "file") || (e.kind === "l" && now.kind === "link") || (e.kind === "d" && now.kind === "dir");
          if (!sameKind) verdict = "type-conflict";
          else if (e.kind === "d") verdict = "same";
          else {
            current = now.sha256 ?? null;
            verdict = now.sha256 === e.sha256 ? "same" : "changed";
          }
        }
      }
    } catch {
      // A path that cannot be looked at (permissions) is not one that can be written either.
      verdict = "invalid";
      current = null;
    }
    verdicts.push([i, verdict, current]);
  });

  const destAbs = absOf(root, dest);
  const d = lookAt(destAbs, { hash: false });
  const kind: "dir" | "file" | null = d.kind === "dir" ? "dir" : d.kind === "absent" ? null : "file";

  const deletes: Array<[string, string | null]> = [];
  let keptSecret = 0;
  let held = 0;
  if (plan.delete && kind === "dir") {
    const entrySet = new Set(plan.entries.map((e) => e.path));
    // The directories above entries, once: a file is "above" an entry only if it is one of these.
    const above = new Set<string>();
    for (const p of entrySet) for (let slash = p.lastIndexOf("/"); slash > 0; slash = p.lastIndexOf("/", slash - 1)) above.add(p.slice(0, slash));
    // A path is the plan's own when it is an entry, is inside one, or is above one: `checkDevicePlanAnswer` refuses a delete that is any of those.
    const covered = (local: string): boolean => {
      if (entrySet.has(local)) return true;
      for (let slash = local.indexOf("/"); slash >= 0; slash = local.indexOf("/", slash + 1)) if (entrySet.has(local.slice(0, slash))) return true;
      return above.has(local);
    };
    const prefix = dest === "" ? "" : dest + "/";
    let seen = 0;
    walkFiles(
      root,
      dest,
      (full) => {
        held++;
        const local = full.slice(prefix.length);
        if (!checkRelPath(local).ok || covered(local)) return;
        // A secret-named file is never offered for deletion unless the push is forced: it may exist only here.
        if (plan.force !== true && secretPathReason(full) !== null) {
          keptSecret++;
          return;
        }
        let now: Look;
        try {
          now = look(absOf(root, full));
        } catch {
          return;
        }
        if (now.kind !== "file" && now.kind !== "link") return;
        deletes.push([local, now.big === true ? null : (now.sha256 ?? null)]);
        if (deletes.length > LIMITS.entries) throw new Limits("the destination holds more files to delete than a push can name");
      },
      () => {
        o.scanTick?.();
        if (nowOf(o) > planDeadline) throw new Limits("the scan took too long: push a narrower dest");
        if (++seen % 1000 === 0) o.emit?.({ progress: { phase: "scanning", done: seen, total: 0 } });
      },
    );
    deletes.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
  }
  // What the push will have to send: the plaintext bytes of what is new, changed, or (forced) too big to compare.
  const changedBytes = verdicts.reduce((n, [i, v]) => (v === "new" || v === "changed" || v === "limits" ? n + plan.entries[i]!.size : n), 0);
  return { ok: true, body: { dest: { kind }, verdicts, deletes, keptSecret, held, changedBytes } };
}

/** The plan job: writes `plan-answer.json` and returns. */
export async function runPlanJob(job: WorkerJob, o: WorkerOptions = {}): Promise<WorkerResult> {
  const pushId = job.pushId!;
  const answerFile = planAnswerOf(job.root, pushId);
  const finish = (file: PlanFile): WorkerResult => {
    writeJson(answerFile, file);
    return { job: "plan", ok: file.ok, ...(file.ok ? {} : { code: file.code }) };
  };
  let plan: Plan;
  try {
    assertPushStagingDir(gitDirOf(job.root), pushId);
    plan = decodePlan(readRegularFileSync(planBinOf(job.root, pushId), LIMITS.planBytes), scopeOf(job));
  } catch (err) {
    return finish({ ok: false, code: "bad-doc", reason: err instanceof FormatError ? err.message : "the plan cannot be read" });
  }
  try {
    return await withDirLock(
      lockPathOf(job.root),
      () => {
        try {
          return finish(planScan(job, plan, o));
        } catch (err) {
          if (err instanceof Limits) return finish({ ok: false, code: "limits", reason: err.message });
          throw err;
        }
      },
      { waitMs: o.lockWaitMs ?? 120_000, staleMs: o.lockStaleMs ?? LOCK_STALE_MS },
    );
  } catch (err) {
    if (err instanceof LockBusyError) return finish({ ok: false, code: "busy", retryAfterMs: 5000 });
    throw err;
  }
}

function scopeOf(job: WorkerJob): DeviceScope {
  if (!job.deviceId || !job.keyId) throw new Error("the job names no device scope");
  return { kind: "device", deviceId: job.deviceId, keyId: job.keyId };
}

// ---- apply -------------------------------------------------------------------------------------------------------------------------------------

type DeviceJournal = Journal & { dest?: string };

/** An apply that stops before it writes anything, or refuses. */
class Refusal extends Error {
  constructor(
    readonly result: Omit<ResultFile, "phase" | "status"> & { code: string },
    readonly retry = false,
  ) {
    super(result.code);
  }
}

function hashFile(file: string): { size: number; sha256: string } | undefined {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_OBJECT_BYTES) return undefined;
    const hash = createHash("sha256");
    const buf = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      size += n;
      if (size > MAX_OBJECT_BYTES) return undefined;
      hash.update(buf.subarray(0, n));
    }
    return { size, sha256: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/** The directories a push's deletions emptied, deepest first, never `dest` itself (nor the root). Returns how many were removed. */
function removeEmptiedDirs(root: string, dest: string, journal: Journal): number {
  const dirs = new Set<string>();
  for (const item of journal.items) {
    if (item.kind !== "x") continue;
    let rel = item.rel;
    for (;;) {
      const slash = rel.lastIndexOf("/");
      if (slash < 0) break;
      rel = rel.slice(0, slash);
      if (dest !== "" ? !rel.startsWith(dest + "/") : false) break;
      dirs.add(rel);
    }
  }
  let removed = 0;
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    const abs = absOf(root, dir);
    try {
      if (!lstatSync(abs).isDirectory()) continue;
      rmdirSync(abs);
      removed++;
    } catch {
      // not empty, gone, or not ours to remove
    }
  }
  return removed;
}

/** Remove what a push staged: its objects, staging, backups and the plaintext documents. State, result and the journal stay until the prune. */
function purgeStaging(root: string, pushId: string, keepBackups = false): void {
  const dir = stagingDirIfReal(gitDirOf(root), pushId);
  if (!dir) return;
  for (const name of keepBackups ? ["o", "s"] : ["o", "s", "b"]) rmSync(join(dir, name), { recursive: true, force: true });
  for (const name of ["plan.bin", "manifest.bin"]) rmSync(join(dir, name), { force: true });
}

const filesOfJournal = (j: Journal): { written: number; deleted: number } => ({ written: j.items.filter((i) => i.kind !== "x").length, deleted: j.items.filter((i) => i.kind === "x").length });

/**
 * Put a push's files back. `rolling-back` is written first so that a crash in the middle is never taken for a push waiting to be finished. `anomaly`: it
 * could not be done (the journal says so). `kept`: some paths were changed after the push wrote them, so their originals stay in `b/`.
 */
function undo(root: string, journal: DeviceJournal, log: (text: string) => void): { outcome: "ok" | "kept" | "anomaly"; kept: string[] } {
  const gitDir = gitDirOf(root);
  try {
    if (journal.phase !== "rolling-back") {
      journal.phase = "rolling-back";
      writeJournal(gitDir, journal);
    }
    const out = rollbackItems(gitDir, root, journal);
    if (out.kept.length > 0) log(`device push ${journal.pushId}: left ${out.kept.length} path(s) that were changed after the push wrote them`);
    journal.phase = "rolled-back";
    writeJournal(gitDir, journal);
    return { outcome: out.kept.length > 0 ? "kept" : "ok", kept: out.kept.slice(0, KEPT_LISTED) };
  } catch (err) {
    holdAnomaly(root, journal, "the push could not be put back: " + errText(err), log);
    return { outcome: "anomaly", kept: [] };
  }
}

function holdAnomaly(root: string, journal: DeviceJournal, note: string, log: (text: string) => void): void {
  journal.phase = "anomaly";
  journal.note = note;
  try {
    writeJournal(gitDirOf(root), journal);
  } catch (err) {
    log(`device push ${journal.pushId}: the journal could not be marked (${errText(err)})`);
  }
  log(`device push ${journal.pushId}: host write anomaly: ${note}; nothing was purged (the originals are in ${PUSH_DIR}/push/${journal.pushId}/b)`);
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

const unfinishedOf = (pushId: string): string => `${PUSH_DIR}/push/${pushId}/b`;

/**
 * The apply job: opens the (already verified) manifest, checks and stages everything, writes under the journal and records the result in
 * `result.json`. The journal is the source of truth; the result is what code-mcp answers from when there is no journal word.
 */
export async function runApplyJob(job: WorkerJob, o: WorkerOptions = {}, log: (text: string) => void = () => undefined): Promise<WorkerResult> {
  const root = job.root;
  const pushId = job.pushId!;
  const startedAt = nowOf(o);
  const deadlineAt = startedAt + (o.deadlineMs ?? CHILD_DEADLINE_MS);
  const checkDeadline = (): void => {
    if (nowOf(o) > deadlineAt) throw new Deadline();
  };
  const finish = (r: ResultFile): WorkerResult => {
    writeJson(resultFileOf(root, pushId), r);
    return { job: "apply", ok: r.status === "applied", ...(r.code ? { code: r.code } : {}) };
  };
  try {
    return await withDirLock(
      lockPathOf(root),
      () => {
        try {
          return applyLocked(job, o, log, checkDeadline, finish);
        } catch (err) {
          if (err instanceof Refusal) {
            // An object that is missing, or a lock that was busy: nothing was written and the push may be applied again.
            return finish(err.retry ? { phase: "planned", status: "refused", ...err.result } : { phase: "rolled-back", status: "refused", ...err.result });
          }
          throw err;
        }
      },
      { waitMs: o.lockWaitMs ?? 120_000, staleMs: o.lockStaleMs ?? LOCK_STALE_MS },
    );
  } catch (err) {
    if (err instanceof LockBusyError) return finish({ phase: "planned", status: "refused", code: "busy", retryAfterMs: 5000 });
    if (err instanceof Deadline) {
      // Past the deadline before the journal: nothing was written; the staging goes and the push is rolled back as one that ran out of time.
      purgeStaging(root, pushId);
      return finish({ phase: "rolled-back", status: "rolled-back", code: "timeout" });
    }
    log(`device push ${pushId}: apply: ${errText(err)}`);
    return finish({ phase: "rolled-back", status: "refused", code: "internal", detail: errText(err) });
  }
}

function applyLocked(job: WorkerJob, o: WorkerOptions, log: (text: string) => void, checkDeadline: () => void, finish: (r: ResultFile) => WorkerResult): WorkerResult {
  const root = job.root;
  const pushId = job.pushId!;
  const gitDir = gitDirOf(root);
  const scope = scopeOf(job);
  let manifest: Manifest;
  try {
    assertPushStagingDir(gitDir, pushId);
    manifest = decodeManifest(readRegularFileSync(manifestBinOf(root, pushId), LIMITS.manifestBytes), scope);
  } catch (err) {
    throw new Refusal({ code: "bad-doc", reason: err instanceof FormatError ? err.message : "the manifest cannot be read" });
  }
  const dest = manifest.dest;
  const rel = (p: string): string => joinDest(dest, p);
  const tree = new Tree(root);

  // 2. Objects: complete, with the length and hash the manifest says.
  const missing: string[] = [];
  const corrupt: string[] = [];
  const objects = objectsDirOf(root, pushId);
  const objectsOk = (() => {
    try {
      assertPushStagingDir(gitDir, pushId);
      assertRealDirInside(root, objects, "staging directory");
      return true;
    } catch {
      return false;
    }
  })();
  for (const c of manifest.chunks) {
    const name = "c-" + c.objectId;
    const file = join(objects, name);
    let size: number | undefined;
    if (objectsOk) {
      try {
        const st = lstatSync(file);
        size = st.isFile() ? st.size : undefined;
      } catch {
        size = undefined;
      }
    }
    if (size === undefined) {
      if (missing.length < 1000) missing.push(name);
      continue;
    }
    if (size !== c.cipherLen || hashFile(file)?.sha256 !== c.cipherSha256) {
      if (objectsOk) rmSync(file, { force: true });
      corrupt.push(name);
    }
  }
  if (missing.length > 0 || corrupt.length > 0) {
    throw new Refusal(corrupt.length > 0 ? { code: "chunk-corrupt", names: corrupt, ...(missing.length > 0 ? { missing } : {}) } : { code: "chunk-missing", missing }, true);
  }
  checkDeadline();

  // 3. Checks before any write.
  if ((o.crossFs ?? !sameFilesystem(gitDir, root)) === true) throw new Refusal({ code: "staging-cross-fs" });
  const total = manifest.entries.reduce((n, e) => n + e.size, 0);
  const free = o.free ? o.free() : freeBytes(gitDir);
  if (free !== undefined && free < 2 * total) throw new Refusal({ code: "no-space" });
  const allRels = [...manifest.entries.map((e) => rel(e.path)), ...manifest.deletes.map((d) => rel(d.path))];
  if (job.foldsCase === true && findFoldCollisions(allRels).length > 0) throw new Refusal({ code: "invalid-path", reason: "two paths are one name on this file system" });
  const badPaths = allRels.filter((p) => isReservedPath(p) || !checkRelPath(p).ok || tree.inNestedRepo(p, dest) || !tree.chainOk(p) || (job.foldsCase === true && !tree.exactCase(p)));
  if (badPaths.length > 0) throw new Refusal({ code: "invalid-path", paths: badPaths.slice(0, 50) });

  // Every delete: a file or a link, still under dest, not secret-named unless forced; what is there is the file the caller saw.
  const deletes: Array<{ rel: string; now: Look }> = [];
  const conflicts: string[] = [];
  const invalid: string[] = [];
  for (const d of manifest.deletes) {
    const r = rel(d.path);
    if (!manifest.force && secretPathReason(r) !== null) {
      invalid.push(d.path);
      continue;
    }
    const now = look(absOf(root, r));
    if (now.kind === "absent") {
      if (d.ifMatch !== "" && d.ifMatch !== null) conflicts.push(d.path);
      continue;
    }
    if (now.kind !== "file" && now.kind !== "link") {
      invalid.push(d.path);
      continue;
    }
    if (now.big === true ? d.ifMatch !== null : !matches(now, d.ifMatch)) {
      conflicts.push(d.path);
      continue;
    }
    deletes.push({ rel: r, now });
  }
  if (invalid.length > 0) throw new Refusal({ code: "invalid-path", paths: invalid.slice(0, 50) });
  if (deletes.length > MASS_DELETE_MIN && !manifest.force) {
    const held = countHeld(root, dest);
    if (isMassDeletion(held, deletes.length)) {
      throw new Refusal({ code: "limits", reason: `the push would delete ${deletes.length} of the ${held} files under the destination: send it with --force if that is meant` });
    }
  }
  checkDeadline();

  // 4. Stage.
  o.emit?.({ progress: { phase: "staging", done: 0, total: manifest.entries.length } });
  const cache = new Map<number, Buffer>();
  const chunk = (index: number): Buffer => {
    const hit = cache.get(index);
    if (hit) return hit;
    checkDeadline();
    const row = manifest.chunks[index]!;
    if (!objectsOk) throw new Refusal({ code: "bad-doc", reason: "the staging objects directory is not available" });
    const plain = decodeChunk({
      object: readRegularFileSync(join(objects, "c-" + row.objectId), MAX_OBJECT_BYTES),
      objectId: row.objectId,
      codec: row.codec,
      chunkKey: Buffer.from(row.chunkKey, "base64url"),
      plainLen: row.plainLen,
      plainSha256: row.plainSha256,
      cipherSha256: row.cipherSha256,
    });
    cache.clear();
    cache.set(index, plain);
    return plain;
  };
  const staged: Array<{ entry: Manifest["entries"][number]; name: string; id: { dev: number; ino: number } }> = [];
  try {
    manifest.entries.forEach((entry, n) => {
      const st = entry.kind === "f" ? stageFile(gitDir, pushId, n, entry, chunk) : stageLink(gitDir, pushId, n, entry.target!);
      staged.push({ entry, name: st.name, id: st.id });
      if (n % 200 === 199) o.emit?.({ progress: { phase: "staging", done: n + 1, total: manifest.entries.length } });
    });
  } catch (err) {
    clearStaged(root, pushId);
    if (err instanceof ChunkError) throw new Refusal({ code: "chunk-corrupt" });
    if (err instanceof PushConflict) throw new Refusal({ code: err.code === "conflict" ? "chunk-corrupt" : err.code });
    throw err;
  }

  // 5. If-match on every entry, and what is there is recorded.
  const items: JournalItem[] = [];
  let backups = 0;
  try {
    for (const { entry, name, id } of staged) {
      const r = rel(entry.path);
      const now = look(absOf(root, r));
      if (now.kind === "dir" || now.kind === "other") {
        // A directory (or anything not a file or a link) is never replaced: it may hold what is only on this machine.
        invalid.push(entry.path);
        continue;
      }
      if (now.big === true ? entry.ifMatch !== null : !matches(now, entry.ifMatch)) {
        conflicts.push(entry.path);
        continue;
      }
      items.push({
        rel: r,
        kind: entry.kind,
        newSha256: entry.kind === "f" ? entry.sha256 : sha256Hex(entry.target!),
        target: entry.target,
        mode: entry.kind === "f" ? fileModeFor(entry.mode, now.kind === "file" ? now.mode : undefined) : null,
        backup: now.kind === "absent" ? null : "b" + backups++,
        staged: name,
        old: now.kind === "absent" ? null : now.id!,
        ...(now.sha256 !== undefined ? { oldSha256: now.sha256 } : {}),
        stagedId: id,
      });
    }
    for (const d of deletes) {
      items.push({ rel: d.rel, kind: "x", newSha256: null, target: null, mode: null, backup: "b" + backups++, staged: null, old: d.now.id!, ...(d.now.sha256 !== undefined ? { oldSha256: d.now.sha256 } : {}), stagedId: null });
    }
  } catch (err) {
    clearStaged(root, pushId);
    throw err;
  }
  if (invalid.length > 0) {
    clearStaged(root, pushId);
    throw new Refusal({ code: "type-conflict", paths: invalid.slice(0, 50) });
  }
  if (conflicts.length > 0) {
    clearStaged(root, pushId);
    throw new Refusal({ code: "conflict", paths: conflicts.slice(0, 50) });
  }
  checkDeadline();

  // 6. Journal (fsynced), then the write.
  const journal: DeviceJournal = {
    v: 1,
    pushId,
    phase: "writing",
    exp: manifest.expiresAt,
    root: manifest.rootHash.slice(0, 32),
    publisher: "",
    builtOn: 0,
    docs: [],
    items: orderItems(items),
    startedAt: nowOf(o),
    dest,
  };
  writeJournal(gitDir, journal);
  o.emit?.({ progress: { phase: "writing", done: 0, total: journal.items.length } });
  let index = 0;
  try {
    writeItems({
      work: root,
      gitDir,
      journal,
      beforeItem: () => {
        checkDeadline();
        o.beforeItem?.(index, journal.items.length);
        if (++index % 100 === 0) o.emit?.({ progress: { phase: "writing", done: index, total: journal.items.length } });
      },
    });
    fsyncDirsOf(root, journal);
  } catch (err) {
    if (err instanceof HostWriteAnomaly) {
      holdAnomaly(root, journal, err.message, log);
      return finish(anomalyResult(pushId));
    }
    const undone = undo(root, journal, log);
    if (undone.outcome === "anomaly") return finish(anomalyResult(pushId));
    purgeStaging(root, pushId, undone.outcome === "kept");
    const code =
      err instanceof Deadline ? "timeout" : err instanceof PushConflict ? (err.code === "conflict" ? "invalid-path" : err.code) : (err as NodeJS.ErrnoException).code === "ENOSPC" ? "no-space" : /outside|escape|resolves/.test(errText(err)) ? "invalid-path" : "internal";
    log(`device push ${pushId}: rolled back (${errText(err)})`);
    return finish({ phase: undone.outcome === "kept" ? "rolled-back-kept" : "rolled-back", status: "rolled-back", code, ...(undone.outcome === "kept" ? { kept: undone.kept } : {}), ...(code === "internal" ? { detail: errText(err) } : {}) });
  }
  journal.phase = "written";
  writeJournal(gitDir, journal);
  o.afterWritten?.();
  return publish(root, journal, dest, finish, manifest.rootHash);
}

function anomalyResult(pushId: string): ResultFile {
  return { phase: "anomaly", status: "anomaly", code: "host-write-anomaly", reason: unfinishedOf(pushId) };
}

function clearStaged(root: string, pushId: string): void {
  const dir = stagingDirIfReal(gitDirOf(root), pushId);
  if (!dir) return;
  rmSync(join(dir, "s"), { recursive: true, force: true });
}

/** `written` → `published`: the emptied directories go, the journal says so, and the plaintext is purged. */
function publish(root: string, journal: DeviceJournal, dest: string | undefined, finish: (r: ResultFile) => WorkerResult, rootHash: string | undefined): WorkerResult {
  const dirsRemoved = dest === undefined ? 0 : removeEmptiedDirs(root, dest, journal);
  journal.phase = "published";
  writeJournal(gitDirOf(root), journal);
  const counts = filesOfJournal(journal);
  const plan = readJson<PlanFile>(planAnswerOf(root, journal.pushId));
  const unchanged = plan?.ok === true ? plan.body.verdicts.filter((v) => v[1] === "same").length : 0;
  purgeStaging(root, journal.pushId);
  return finish({ phase: "done", status: "applied", files: { ...counts, unchanged }, ...(rootHash ? { rootHash } : {}), dirsRemoved });
}

// ---- recovery and prune -------------------------------------------------------------------------------------------------------------------------

/** What a journal that is not at its end becomes after recovery. */
function recoverOne(root: string, journal: DeviceJournal, log: (text: string) => void): "rolled-back" | "done" | "anomaly" {
  const pushId = journal.pushId;
  const write = (r: ResultFile): void => {
    try {
      ensureStagingDir(gitDirOf(root), pushId);
      writeJson(resultFileOf(root, pushId), r);
    } catch (err) {
      log(`device push ${pushId}: the result could not be written (${errText(err)})`);
    }
  };
  if (journal.phase === "writing" || journal.phase === "rolling-back") {
    const undone = undo(root, journal, log);
    if (undone.outcome === "anomaly") {
      write(anomalyResult(pushId));
      return "anomaly";
    }
    purgeStaging(root, pushId, undone.outcome === "kept");
    write(undone.outcome === "kept" ? { phase: "rolled-back-kept", status: "rolled-back", code: "interrupted", kept: undone.kept } : { phase: "rolled-back", status: "rolled-back", code: "interrupted" });
    return "rolled-back";
  }
  if (journal.phase === "written") {
    const dirsRemoved = journal.dest === undefined ? 0 : removeEmptiedDirs(root, journal.dest, journal);
    journal.phase = "published";
    writeJournal(gitDirOf(root), journal);
    purgeStaging(root, pushId);
    write({ phase: "done", status: "applied", files: { ...filesOfJournal(journal), unchanged: 0 }, dirsRemoved });
    return "done";
  }
  return journal.phase === "anomaly" ? "anomaly" : journal.phase === "published" ? "done" : "rolled-back";
}

/** Was the push rolled back with originals left in `b/` (the result says so, or `b/` is not empty when a rolled-back push has no result)? */
function keptOf(root: string, pushId: string): boolean {
  const result = readJson<ResultFile>(resultFileOf(root, pushId));
  if (result !== undefined) return result.phase === "rolled-back-kept";
  try {
    return readdirSync(join(pushDirOf(root, pushId), "b")).length > 0;
  } catch {
    return false;
  }
}

/** A path in a journal that no push of this device writes: not a valid relative path, in the reserved area, or inside a repository below dest. */
function oddJournalPath(journal: DeviceJournal, tree: Tree): string | undefined {
  const dest = journal.dest ?? "";
  if (dest !== "" && (isReservedPath(dest) || !checkRelPath(dest).ok)) return dest;
  for (const item of journal.items) {
    if (isReservedPath(item.rel) || !checkRelPath(item.rel).ok || tree.inNestedRepo(item.rel, dest)) return item.rel;
  }
  return undefined;
}

/** The ids of pushes under `push/`. */
function pushIdsOf(gitDir: string): string[] {
  try {
    return readdirSync(join(gitDir, "push"))
      .map((n) => (/^[A-Za-z0-9_-]{22}$/.test(n) ? n : /^([A-Za-z0-9_-]{22})\.journal$/.exec(n)?.[1]))
      .filter((n): n is string => n !== undefined)
      .filter((n, i, all) => all.indexOf(n) === i);
  } catch {
    return [];
  }
}

const mtimeOf = (file: string): number | undefined => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
};

/**
 * Recovery, then the prune, under the root lock. Recovery first: a `writing` or `rolling-back` journal is put back, a `written` one is finished. The prune then
 * removes a push directory only when it has no journal and has been idle for more than a day, or its journal is `published` or `rolled-back` and more than
 * a day old. `anomaly`, `writing`, `written` and `rolling-back` pushes are never pruned: their backups are all there is to go on.
 */
export async function runRecoverJob(job: WorkerJob, o: WorkerOptions = {}, log: (text: string) => void = () => undefined): Promise<WorkerResult> {
  const root = job.root;
  const gitDir = gitDirOf(root);
  const report: RecoverReport = { recovered: [], pruned: [] };
  if (!existsSync(join(gitDir, "push"))) return { job: "recover", ...report };
  const now = nowOf(o);
  await withDirLock(
    lockPathOf(root),
    () => {
      const { journals, unreadable } = listJournals(gitDir);
      const tree = new Tree(root);
      for (const journal of journals) {
        if (journal.phase === "published" || journal.phase === "rolled-back" || journal.phase === "anomaly") {
          // A crash between `published` and the purge leaves staging and no result: both are made good. Backups of paths that were changed after the push wrote
          // them stay until the prune: they are the originals.
          if (journal.phase !== "anomaly" && existsSync(pushDirOf(root, journal.pushId))) {
            const kept = journal.phase === "rolled-back" && keptOf(root, journal.pushId);
            purgeStaging(root, journal.pushId, kept);
            if (!existsSync(resultFileOf(root, journal.pushId))) {
              writeJson(resultFileOf(root, journal.pushId), journal.phase === "published" ? ({ phase: "done", status: "applied", files: { ...filesOfJournal(journal), unchanged: 0 } } satisfies ResultFile) : ({ phase: kept ? "rolled-back-kept" : "rolled-back", status: "rolled-back", code: "interrupted" } satisfies ResultFile));
            }
          }
          continue;
        }
        // A journal is what this device wrote; one that names a path it never writes (a reserved or nested one) was put there by someone else, and is
        // held as it is, not carried out.
        const odd = oddJournalPath(journal as DeviceJournal, tree);
        if (odd !== undefined) {
          holdAnomaly(root, journal as DeviceJournal, "the journal names a path that no push writes", log);
          try {
            writeJson(resultFileOf(root, journal.pushId), anomalyResult(journal.pushId));
          } catch (err) {
            log(`device push ${journal.pushId}: the result could not be written (${errText(err)})`);
          }
          report.recovered.push({ pushId: journal.pushId, outcome: "anomaly" });
          continue;
        }
        const outcome = recoverOne(root, journal as DeviceJournal, log);
        report.recovered.push({ pushId: journal.pushId, outcome });
      }
      const unreadableSet = new Set(unreadable);
      for (const pushId of pushIdsOf(gitDir)) {
        if (unreadableSet.has(pushId)) continue;
        const journal = readJournal(gitDir, pushId);
        const dir = pushDirOf(root, pushId);
        const journalAt = mtimeOf(join(gitDir, "push", pushId + ".journal"));
        if (journal === undefined) {
          const idle = mtimeOf(join(dir, "state.json")) ?? mtimeOf(dir);
          if (idle !== undefined && now - idle > KEEP_MS) {
            const real = stagingDirIfReal(gitDir, pushId);
            if (real) rmSync(real, { recursive: true, force: true });
            report.pruned.push(pushId);
          }
          continue;
        }
        // An anomaly is kept for good; one the caller has acknowledged (an abort) is kept for a week more, and then goes with its backups.
        const kept = journal.phase === "anomaly" || (journal.phase === "rolled-back" && keptOf(root, pushId));
        const acked = kept ? readJson<{ acknowledgedAt?: unknown }>(stateFileOf(root, pushId))?.acknowledgedAt : undefined;
        if (typeof acked === "number" && now - acked > ACK_KEEP_MS) {
          const real = stagingDirIfReal(gitDir, pushId);
          if (real) rmSync(real, { recursive: true, force: true });
          removeJournalFile(gitDir, pushId);
          report.pruned.push(pushId);
          continue;
        }
        if ((journal.phase === "published" || (journal.phase === "rolled-back" && !kept)) && journalAt !== undefined && now - journalAt > KEEP_MS) {
          const real = stagingDirIfReal(gitDir, pushId);
          if (real) rmSync(real, { recursive: true, force: true });
          removeJournalFile(gitDir, pushId);
          report.pruned.push(pushId);
        }
      }
    },
    { waitMs: o.lockWaitMs ?? 40 * 60_000, staleMs: o.lockStaleMs ?? LOCK_STALE_MS },
  );
  return { job: "recover", ...report };
}

// ---- entry ------------------------------------------------------------------------------------------------------------------------------------------

const isTest = (env: Record<string, string | undefined>): boolean => env.NODE_ENV === "test";

/** Options the test hooks of the environment ask for (only when `NODE_ENV=test`): a slow file system, a kill, a short deadline. */
export function testOptions(env: Record<string, string | undefined> = process.env): WorkerOptions {
  if (!isTest(env)) return {};
  const o: WorkerOptions = {};
  const slow = Number(env.PRIME_DEVICE_PUSH_TEST_SLOW_MS ?? 0);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  if (slow > 0) {
    o.beforeItem = () => Atomics.wait(nap, 0, 0, slow);
    o.scanTick = () => Atomics.wait(nap, 0, 0, Math.max(1, Math.floor(slow / 50)));
  }
  const dieAfter = env.PRIME_DEVICE_PUSH_TEST_DIE_AFTER;
  if (dieAfter !== undefined && dieAfter !== "") {
    const k = Number(dieAfter);
    const slowBefore = o.beforeItem;
    o.beforeItem = (i, n) => {
      slowBefore?.(i, n);
      if (i === k) process.kill(process.pid, "SIGKILL");
    };
  }
  if (env.PRIME_DEVICE_PUSH_TEST_DIE_AT === "written") o.afterWritten = () => process.kill(process.pid, "SIGKILL");
  if (env.PRIME_DEVICE_PUSH_TEST_DEADLINE_MS) o.deadlineMs = Number(env.PRIME_DEVICE_PUSH_TEST_DEADLINE_MS);
  if (env.PRIME_DEVICE_PUSH_TEST_PLAN_DEADLINE_MS) o.planDeadlineMs = Number(env.PRIME_DEVICE_PUSH_TEST_PLAN_DEADLINE_MS);
  if (env.PRIME_DEVICE_PUSH_TEST_FREE) o.free = () => Number(env.PRIME_DEVICE_PUSH_TEST_FREE);
  if (env.PRIME_DEVICE_PUSH_TEST_CROSSFS === "1") o.crossFs = true;
  if (env.PRIME_DEVICE_PUSH_TEST_LOCK_WAIT_MS) o.lockWaitMs = Number(env.PRIME_DEVICE_PUSH_TEST_LOCK_WAIT_MS);
  return o;
}

/** Validate a job read from stdin. */
export function parseJob(text: string): WorkerJob {
  const v = JSON.parse(text) as Record<string, unknown>;
  const ok =
    v && typeof v === "object" && v.v === 1 && (v.job === "plan" || v.job === "apply" || v.job === "recover") && typeof v.root === "string" && v.root.length > 0 &&
    (v.job === "recover" || (typeof v.pushId === "string" && /^[A-Za-z0-9_-]{22}$/.test(v.pushId) && typeof v.deviceId === "string" && typeof v.keyId === "string"));
  if (!ok) throw new Error("not a device push job");
  return v as unknown as WorkerJob;
}

export async function runJob(job: WorkerJob, o: WorkerOptions, log: (text: string) => void): Promise<WorkerResult> {
  switch (job.job) {
    case "plan":
      return runPlanJob(job, o);
    case "apply":
      return runApplyJob(job, o, log);
    case "recover":
      return runRecoverJob(job, o, log);
  }
}

/**
 * The child's whole life: read the job from `stdin`, run it, print the result. The hidden route `prime __device-push-worker` calls this; so does the test
 * hook (`bun src/device-push-worker.ts`). Returns the exit code.
 */
export async function deviceWorkerMain(stdin: string, out: (text: string) => void = (t) => process.stdout.write(t), env: Record<string, string | undefined> = process.env): Promise<number> {
  const emit = (line: WorkerLine): void => {
    try {
      out(JSON.stringify(line) + "\n");
    } catch {
      // code-mcp is gone (a host device's child outlives it): the files carry the result
    }
  };
  let job: WorkerJob;
  try {
    job = parseJob(stdin);
  } catch (err) {
    console.error(`device push worker: ${errText(err)}`);
    return 2;
  }
  try {
    const result = await runJob(job, { ...testOptions(env), emit }, (t) => console.error(t));
    emit({ result });
    return 0;
  } catch (err) {
    console.error(`device push worker: ${job.job}: ${errText(err)}`);
    // A plan job that failed leaves a refusal behind; an apply job's catch-all is in runApplyJob.
    if (job.job === "plan" && job.pushId) {
      try {
        writeJson(planAnswerOf(job.root, job.pushId), { ok: false, code: "internal", reason: errText(err) } satisfies PlanFile);
      } catch {
        // nothing more can be done
      }
    }
    return 1;
  }
}

if (import.meta.main) {
  // Never die on a closed stdout: a host device's child lives on after code-mcp.
  process.stdout.on("error", () => undefined);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const code = await deviceWorkerMain(Buffer.concat(chunks).toString("utf8"));
  process.exit(code);
}
