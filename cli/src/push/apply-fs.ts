// What the host does to disk for a push (design §2.9.3 steps 7 to 10, and rollback): staging in a host-only directory, a journal, and the
// checked renames into the work tree. The work tree is writable by the space, so it is treated as hostile ground: nothing is staged or backed up
// in it, every ancestor of a target is looked at again immediately before each rename, and what a rename left behind is compared with what was
// meant (by device and inode). A mismatch stops everything and destroys nothing (`HostWriteAnomaly`).
//
//   <gitDir>/push/<pushId>.journal      the journal (fsynced)
//   <gitDir>/push/<pushId>/c/<objectId> staged ciphertext
//   <gitDir>/push/<pushId>/s/<n>        staged plaintext (a file, or a link made ready)
//   <gitDir>/push/<pushId>/b/<n>        what a write moved out of the way

import { createHash } from "node:crypto";
import { constants, chmodSync, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, statfsSync, symlinkSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";

import { writeFileAtomic } from "../atomic-write.ts";
import { LIMITS, sha256Hex, type ManifestEntry } from "./format.ts";
import { PathError, assertRealDirInside, checkLinkTarget, checkRelPath, ensureDirChain, inspectDirChain, verifyDirChain, type DirIdentity } from "./paths.ts";
import { readRegularFileSync } from "./safe-fs.ts";

/**
 * `rolling-back` is written before the first undo: a journal in it is one whose rollback was started and may not have ended, so recovery runs the
 * rollback again (it is safe to repeat) and never takes the push for one that is waiting to be published.
 */
export type Phase = "writing" | "written" | "rolling-back" | "published" | "rolled-back" | "anomaly";

/** One path a push changes. `rel` is relative to the work tree (the push's `dest` joined on). */
export interface JournalItem {
  rel: string;
  /** `f` a file, `l` a link, `x` a deletion. */
  kind: "f" | "l" | "x";
  /** The hash of what was written: the file's content, or the link's target. null for a deletion. */
  newSha256: string | null;
  target: string | null;
  mode: number | null;
  /** The name under b/ of what was moved out of the way, or null. */
  backup: string | null;
  /** The name under s/ of the staged file (or link). */
  staged: string | null;
  /** (dev, ino) of what was at the target before, and of what was staged: recorded under the lock. */
  old: { dev: number; ino: number } | null;
  /** The hash of what was there (a file's content, a link's target), taken with `old`: a file replaced by another that got the freed inode number is not the one that was checked. */
  oldSha256?: string;
  stagedId: { dev: number; ino: number } | null;
  oldWasDir?: boolean;
}

export interface Journal {
  v: 1;
  pushId: string;
  phase: Phase;
  /** The ledger entry of the push: id, expiry and the first 32 characters of its root hash. */
  exp: number;
  root: string;
  /** The member's own X25519 public key (base64): the identity a snapshot's `senderPublicKey` is compared with when a crash is resolved. */
  publisher: string;
  /** The head's sequence the files were written on top of: a head past it that does not list the push has moved without it. */
  builtOn: number;
  /** The `d-` documents to delete once the push is published. */
  docs: string[];
  items: JournalItem[];
  /** The sequence it was published at, once it was. */
  seq?: number;
  /** Why it is held (an anomaly's detail, or the ledger being full). */
  note?: string;
  startedAt: number;
}

export const pushRoot = (gitDir: string): string => join(gitDir, "push");
export const pushDir = (gitDir: string, pushId: string): string => join(pushRoot(gitDir), pushId);
export const journalPath = (gitDir: string, pushId: string): string => join(pushRoot(gitDir), pushId + ".journal");

/** Make (if needed) and verify a real directory under the staging tree, never following a symlink in the chain. */
export function ensureStagingDir(gitDir: string, pushId?: string): string {
  const root = dirname(gitDir);
  const made = (path: string): void => {
    try {
      lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      mkdirSync(path, { mode: 0o700 });
    }
    assertRealDirInside(root, path, "staging directory");
  };
  made(gitDir);
  const push = pushRoot(gitDir);
  made(push);
  if (pushId === undefined) return push;
  const pd = pushDir(gitDir, pushId);
  made(pd);
  return pd;
}

/** The real push directory if the whole staging chain is real, else null (never deletes or writes through a symlink). */
export function stagingDirIfReal(gitDir: string, pushId: string): string | null {
  const root = dirname(gitDir);
  try {
    assertRealDirInside(root, gitDir, "staging directory");
    assertRealDirInside(root, pushRoot(gitDir), "staging directory");
    const pd = pushDir(gitDir, pushId);
    const st = lstatSync(pd);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    assertRealDirInside(root, pd, "staging directory");
    return pd;
  } catch {
    return null;
  }
}

/** Remove a root file of a push (state/result/plan-answer/journal...) only if its staging directory chain is real. */
export function removeStagingFile(file: string): void {
  const pushIdDir = dirname(file);
  const gitDir = dirname(dirname(pushIdDir));
  const dir = stagingDirIfReal(gitDir, basename(pushIdDir));
  if (!dir) return;
  rmSync(join(dir, basename(file)), { force: true });
}

/** Remove a push's journal only if push/ is real, never through a symlink. */
export function removeJournalFile(gitDir: string, pushId: string): void {
  const root = dirname(gitDir);
  try {
    assertRealDirInside(root, gitDir, "staging directory");
    assertRealDirInside(root, pushRoot(gitDir), "staging directory");
  } catch {
    return;
  }
  rmSync(journalPath(gitDir, pushId), { force: true });
}

/** Verify that gitDir, push/ and push/<id> are real directories (do not create any of them). */
export function assertPushStagingDir(gitDir: string, pushId: string): string {
  const root = dirname(gitDir);
  assertRealDirInside(root, gitDir, "staging directory");
  const push = pushRoot(gitDir);
  assertRealDirInside(root, push, "staging directory");
  const pd = pushDir(gitDir, pushId);
  assertRealDirInside(root, pd, "staging directory");
  return pd;
}

/** Verify the push directory chain (creating missing real directories), then make/verify a subdirectory inside it. */
export function stagingSubdir(gitDir: string, pushId: string, sub: string): string {
  const pd = ensureStagingDir(gitDir, pushId);
  const root = dirname(gitDir);
  const dir = join(pd, sub);
  try {
    lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(dir, { mode: 0o700 });
  }
  assertRealDirInside(root, dir, "staging directory");
  return dir;
}

export class HostWriteAnomaly extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostWriteAnomaly";
  }
}

/** A push that cannot be written as it is: a path is in the way, or the content at a target is not what the caller expected. */
export class PushConflict extends Error {
  constructor(
    readonly code: "conflict" | "invalid-path" | "no-space",
    message: string,
    readonly paths: string[] = [],
  ) {
    super(message);
    this.name = "PushConflict";
  }
}

const JOURNAL_MAX_BYTES = 64 * 1024 * 1024;
const JOURNAL_PHASES = new Set<Phase>(["writing", "written", "rolling-back", "published", "rolled-back", "anomaly"]);
const HEX64 = /^[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isUid = (v: unknown): v is { dev: number; ino: number } =>
  isRecord(v) && typeof v.dev === "number" && Number.isInteger(v.dev) && v.dev >= 0 && typeof v.ino === "number" && Number.isInteger(v.ino) && v.ino >= 0;

function parseJournalItem(raw: unknown): JournalItem | undefined {
  if (!isRecord(raw)) return undefined;
  const rel = raw.rel;
  // Kept as a non-empty bounded string here: recovery's oddJournalPath judges whether it is a path a push may
  // write (invalid ones are held as anomalies, as before). The write/rollback paths check it again before use.
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 4096) return undefined;
  const kind = raw.kind;
  if (kind !== "f" && kind !== "l" && kind !== "x") return undefined;
  const newSha256 = raw.newSha256;
  if (kind === "x" ? newSha256 !== null : typeof newSha256 !== "string" || !HEX64.test(newSha256)) return undefined;
  const target = raw.target;
  if (kind === "l" ? typeof target !== "string" || !checkLinkTarget(rel, target).ok : target !== null) return undefined;
  const mode = raw.mode;
  if (mode !== null && (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777)) return undefined;
  const backup = raw.backup;
  if (backup !== null && (typeof backup !== "string" || !/^b\d{1,9}$/.test(backup))) return undefined;
  const staged = raw.staged;
  if (staged !== null && (typeof staged !== "string" || !/^\d{1,9}$/.test(staged))) return undefined;
  const old = raw.old;
  if (old !== null && !isUid(old)) return undefined;
  const stagedId = raw.stagedId;
  if (stagedId !== null && !isUid(stagedId)) return undefined;
  const oldSha256 = raw.oldSha256;
  if (oldSha256 !== undefined && (typeof oldSha256 !== "string" || !HEX64.test(oldSha256))) return undefined;
  const oldWasDir = raw.oldWasDir;
  if (oldWasDir !== undefined && typeof oldWasDir !== "boolean") return undefined;
  return {
    rel,
    kind,
    newSha256: newSha256 as string | null,
    target: target as string | null,
    mode: mode as number | null,
    backup: backup as string | null,
    staged: staged as string | null,
    old: old === null ? null : { dev: (old as { dev: number }).dev, ino: (old as { ino: number }).ino },
    ...(oldSha256 !== undefined ? { oldSha256: oldSha256 as string } : {}),
    ...(oldWasDir !== undefined ? { oldWasDir: oldWasDir as boolean } : {}),
    stagedId: stagedId === null ? null : { dev: (stagedId as { dev: number }).dev, ino: (stagedId as { ino: number }).ino },
  };
}

/** Parse a journal on disk with every field checked: recovery acts on it, and the space can write in the staging tree. */
export function readJournal(gitDir: string, pushId: string): Journal | undefined {
  try {
    const root = dirname(gitDir);
    assertRealDirInside(root, gitDir, "staging directory");
    assertRealDirInside(root, pushRoot(gitDir), "staging directory");
    const text = readRegularFileSync(journalPath(gitDir, pushId), JOURNAL_MAX_BYTES).toString("utf8");
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw.v !== 1 || raw.pushId !== pushId) return undefined;
    if (typeof raw.phase !== "string" || !JOURNAL_PHASES.has(raw.phase as Phase)) return undefined;
    if (typeof raw.exp !== "number" || !Number.isFinite(raw.exp)) return undefined;
    if (typeof raw.root !== "string" || !/^[0-9a-f]{32}$/.test(raw.root)) return undefined;
    if (typeof raw.publisher !== "string" || raw.publisher.length > 256) return undefined;
    if (typeof raw.builtOn !== "number" || !Number.isInteger(raw.builtOn) || raw.builtOn < 0) return undefined;
    if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt)) return undefined;
    if (!Array.isArray(raw.docs) || raw.docs.length > 10_000 || !raw.docs.every((d) => typeof d === "string" && d.length <= 256)) return undefined;
    if (!Array.isArray(raw.items) || raw.items.length > 2 * LIMITS.entries) return undefined;
    const items: JournalItem[] = [];
    for (const rawItem of raw.items) {
      const item = parseJournalItem(rawItem);
      if (!item) return undefined;
      items.push(item);
    }
    const dest = raw.dest;
    if (dest !== undefined && typeof dest !== "string") return undefined;
    const seq = raw.seq;
    if (seq !== undefined && (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0)) return undefined;
    const note = raw.note;
    if (note !== undefined && (typeof note !== "string" || note.length > 4096)) return undefined;
    return {
      v: 1,
      pushId,
      phase: raw.phase as Phase,
      exp: raw.exp,
      root: raw.root,
      publisher: raw.publisher,
      builtOn: raw.builtOn,
      docs: raw.docs as string[],
      items,
      startedAt: raw.startedAt,
      ...(dest !== undefined ? { dest } : {}),
      ...(seq !== undefined ? { seq } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The journal is written whole, atomically and durably: a reader sees the old phase or the new one. */
export function writeJournal(gitDir: string, journal: Journal): void {
  ensureStagingDir(gitDir);
  writeFileAtomic(journalPath(gitDir, journal.pushId), JSON.stringify(journal), 0o600, { durable: true });
}

/**
 * What the pushes whose files are written (and wait to be published) delete on purpose: the paths of their deletions, and (with a trailing `/`) the
 * directories they replace. The publish does not count these as files the work dir lost.
 */
export function ownDeletesOf(journals: readonly Journal[]): string[] {
  const out: string[] = [];
  for (const j of journals) {
    if (j.phase !== "written") continue;
    for (const i of j.items) {
      if (i.kind === "x") out.push(i.rel);
      else if (i.oldWasDir === true) out.push(i.rel + "/");
    }
  }
  return out;
}

/** Every journal of a space, by push id. A journal that cannot be read is reported as `unreadable`: it is never taken for none. */
export function listJournals(gitDir: string): { journals: Journal[]; unreadable: string[]; dirError: string | undefined } {
  const out = { journals: [] as Journal[], unreadable: [] as string[], dirError: undefined as string | undefined };
  let names: string[];
  try {
    names = readdirSync(pushRoot(gitDir));
  } catch (err) {
    // No directory yet is no journal; a directory that cannot be read is not "none".
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") out.dirError = err instanceof Error ? err.message : String(err);
    return out;
  }
  for (const name of names) {
    const m = /^([A-Za-z0-9_-]{22})\.journal$/.exec(name);
    if (!m) continue;
    const j = readJournal(gitDir, m[1]!);
    if (j) out.journals.push(j);
    else out.unreadable.push(m[1]!);
  }
  return out;
}

/** Remove a push's staging and backups (and its journal when `journal`). */
export function purgePush(gitDir: string, pushId: string, options: { journal?: boolean } = {}): void {
  try {
    const root = dirname(gitDir);
    assertRealDirInside(root, gitDir, "staging directory");
    assertRealDirInside(root, pushRoot(gitDir), "staging directory");
  } catch {
    return;
  }
  try {
    assertPushStagingDir(gitDir, pushId);
    rmSync(pushDir(gitDir, pushId), { recursive: true, force: true });
  } catch {
    // Missing is nothing to remove; a symlinked chain is refusal to delete through it.
  }
  if (options.journal) rmSync(journalPath(gitDir, pushId), { force: true });
}

/** Whether staging can share a file system with the work tree (the default layout does). */
export function sameFilesystem(gitDir: string, work: string): boolean {
  try {
    return statSync(gitDir).dev === statSync(work).dev;
  } catch {
    return false;
  }
}

/** Free bytes under `dir` (Node's statfs), or undefined when it cannot be told. */
export function freeBytes(dir: string): number | undefined {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return undefined;
  }
}

// ---- staging ----------------------------------------------------------------------------------

export interface StagedEntry {
  name: string;
  id: { dev: number; ino: number };
}

/**
 * Stage a file's content into `s/<n>`: the parts are written in order from `chunk(index)` (the decoded plaintext of a chunk), fsynced, and the
 * result's size and sha256 are checked against the manifest. The file is made `O_EXCL` in a directory that only the host can write.
 */
export function stageFile(gitDir: string, pushId: string, n: number, entry: ManifestEntry, chunk: (index: number) => Buffer): StagedEntry {
  const dir = stagingSubdir(gitDir, pushId, "s");
  const file = join(dir, String(n));
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const hash = createHash("sha256");
  let size = 0;
  try {
    for (const [index, offset, length] of entry.parts ?? []) {
      const plain = chunk(index);
      const part = plain.subarray(offset, offset + length);
      if (part.length !== length) throw new PushConflict("invalid-path", `a part of ${entry.path} runs past its chunk`);
      hash.update(part);
      size += part.length;
      let at = 0;
      while (at < part.length) at += writeSync(fd, part, at, part.length - at);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (size !== entry.size || hash.digest("hex") !== entry.sha256) throw new PushConflict("invalid-path", `${entry.path}: the staged content is not the manifest's`);
  const st = lstatSync(file);
  return { name: String(n), id: { dev: Number(st.dev), ino: Number(st.ino) } };
}

/** Make a link ready in `s/<n>`. */
export function stageLink(gitDir: string, pushId: string, n: number, target: string): StagedEntry {
  const dir = stagingSubdir(gitDir, pushId, "s");
  const file = join(dir, String(n));
  symlinkSync(target, file);
  const st = lstatSync(file);
  return { name: String(n), id: { dev: Number(st.dev), ino: Number(st.ino) } };
}

// ---- if-match ----------------------------------------------------------------------------------

export interface Existing {
  kind: "absent" | "file" | "link" | "dir" | "other";
  sha256?: string;
  id?: { dev: number; ino: number };
  mode?: number;
}

/**
 * What is at `abs` now (lstat, never following), hashed when it is a file or a link. With `hash: false` only the identity and the kind are looked at (nothing is
 * read: a check that compares inodes does not have to read a file of any size).
 */
export function lookAt(abs: string, options: { hash?: boolean } = {}): Existing {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw err;
  }
  const id = { dev: Number(st.dev), ino: Number(st.ino) };
  if (options.hash === false) return { kind: st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", id, mode: st.mode };
  if (st.isSymbolicLink()) return { kind: "link", sha256: sha256Hex(readlinkSync(abs)), id };
  if (st.isDirectory()) return { kind: "dir", id };
  if (!st.isFile()) return { kind: "other", id };
  const hash = createHash("sha256");
  // O_NONBLOCK: a file the space swapped for a named pipe between the lstat and the open must not hang the agent (the open of a pipe with no writer
  // never returns otherwise); what was opened is looked at again with fstat and must be the regular file the lstat saw.
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Gone, or turned into a link, between the lstat and the open: it is not the file that was looked at.
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    if (code === "ELOOP" || code === "ENXIO") return { kind: "other", id };
    throw err;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || Number(opened.dev) !== id.dev || Number(opened.ino) !== id.ino) return { kind: "other", id };
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return { kind: "file", sha256: hash.digest("hex"), id, mode: st.mode };
}

/** Whether what is there satisfies an `ifMatch` ("" = must not exist; a hash; null = accept anything: only with force). */
export function matches(existing: Existing, ifMatch: string | null): boolean {
  if (ifMatch === null) return true;
  if (ifMatch === "") return existing.kind === "absent";
  return (existing.kind === "file" || existing.kind === "link") && existing.sha256 === ifMatch;
}

// ---- the write ------------------------------------------------------------------------------------

export interface WriteContext {
  work: string;
  gitDir: string;
  journal: Journal;
  /** Called before each item (tests make the space move a directory here). */
  beforeItem?: (item: JournalItem) => void;
  /** Called immediately before the parent chain is looked at for the rename of an item, and immediately after the rename (tests make the space swap a parent here). */
  beforeRename?: (item: JournalItem) => void;
  afterRename?: (item: JournalItem) => void;
}

const abs = (work: string, rel: string): string => join(work, ...rel.split("/"));

function sameId(a: { dev: number; ino: number } | undefined, b: { dev: number; ino: number } | null | undefined): boolean {
  return a !== undefined && b !== null && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function backupPath(gitDir: string, pushId: string, name: string): string {
  if (!/^b\d{1,9}$/.test(name)) throw new HostWriteAnomaly("the journal names a backup that is not a backup name");
  return join(pushDir(gitDir, pushId), "b", name);
}

/** Everything in `item.rel` below this check must stay inside the real work tree. */
function requireInside(real: string, work: string, what: string): void {
  const root = realpathSync(work);
  if (!(real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) throw new PushConflict("invalid-path", `${what} resolves outside the work tree`);
}

/**
 * Write every item of the journal into the work tree, in order (files and deletions by path, links last: the caller orders them). Each rename
 * is preceded by a look at the whole parent chain, and followed by a look at what the target and the backup are now: when they are not the
 * inodes that were recorded, `HostWriteAnomaly` is thrown at once and nothing is removed.
 */
export function writeItems(ctx: WriteContext): void {
  const { work, gitDir, journal } = ctx;
  stagingSubdir(gitDir, journal.pushId, "b");
  for (const item of journal.items) {
    if (!checkRelPath(item.rel).ok) throw new HostWriteAnomaly(`${item.rel}: the journal names a path no push may write`);
    ctx.beforeItem?.(item);
    const target = abs(work, item.rel);
    if (item.kind === "x") {
      ctx.beforeRename?.(item);
      const chainX = verifyDirChain(work, item.rel);
      moveAside(ctx, item, target);
      ctx.afterRename?.(item);
      checkChainAfter(work, item, chainX);
      continue;
    }
    const chain = ensureDirChain(work, item.rel);
    if (item.staged === null || !/^\d{1,9}$/.test(item.staged)) throw new HostWriteAnomaly(`${item.rel}: the journal names no staged file`);
    const staged = join(pushDir(gitDir, journal.pushId), "s", item.staged);
    if (item.kind === "f") chmodSync(staged, item.mode ?? 0o644);
    // Immediately before the rename: the whole chain again, identity included.
    ctx.beforeRename?.(item);
    verifyDirChain(work, item.rel, chain);
    moveAside(ctx, item, target);
    verifyDirChain(work, item.rel, chain);
    renameSync(staged, target);
    ctx.afterRename?.(item);
    // And after it: a parent swapped for a link in the moment between the check and the rename puts the right inode in the wrong place.
    checkChainAfter(work, item, chain);
    // After it: the target must be the staged inode.
    const now = lookAt(target, { hash: false });
    const expected = item.stagedId;
    if (now.kind === "absent" || (expected !== null && expected !== undefined && !sameId(now.id, expected))) {
      throw new HostWriteAnomaly(`${item.rel} is not the file that was staged (it was replaced during the rename)`);
    }
    if (item.kind === "l") {
      // A link must not lead out of the work tree, whatever it names.
      let real: string | undefined;
      try {
        real = realpathSync(target);
      } catch {
        real = undefined;
      }
      if (real !== undefined) requireInside(real, work, item.rel);
    }
  }
}

/** The parent chain after a rename: the very directories that were checked before it. Anything else means the file may have gone somewhere else. */
function checkChainAfter(work: string, item: JournalItem, chain: readonly DirIdentity[]): void {
  try {
    verifyDirChain(work, item.rel, chain);
  } catch (err) {
    if (err instanceof PathError) throw new HostWriteAnomaly(`${item.rel}: a parent directory was replaced during the rename (${err.message})`);
    throw err;
  }
}

/** Move what is at the target (if anything) into b/, and check the inode that went there is the one recorded. */
function moveAside(ctx: WriteContext, item: JournalItem, target: string): void {
  const now = lookAt(target);
  if (now.kind === "absent") {
    if (item.old !== null) throw new HostWriteAnomaly(`${item.rel} was there when the push was checked and is gone now`);
    return;
  }
  if (item.old === null || !sameId(now.id, item.old) || (item.oldSha256 !== undefined && now.sha256 !== item.oldSha256)) {
    throw new HostWriteAnomaly(`${item.rel} is not the file that was checked: it was replaced since`);
  }
  if (item.backup === null) throw new HostWriteAnomaly(`${item.rel} exists and has no backup recorded`);
  const to = backupPath(ctx.gitDir, ctx.journal.pushId, item.backup);
  renameSync(target, to);
  const back = lookAt(to, { hash: false });
  if (!sameId(back.id, item.old)) throw new HostWriteAnomaly(`${item.rel}: the backup is not the file that was moved`);
}

// ---- rollback --------------------------------------------------------------------------------------

export interface RollbackOptions {
  /** Tests: called after the parents of an item were looked at, before it is touched. */
  beforeItem?: (item: JournalItem) => void;
  /** Tests: called right after an original was put back, before the parents are looked at again. */
  afterRestore?: (item: JournalItem) => void;
}

/**
 * Put a backup back at `target`, replacing what is there. The parent chain is looked at again right before the rename, and once more right after it:
 * a parent swapped for a link in between (the race that cannot be closed without `renameat`) leaves the space's own file in a host directory, which is
 * then an anomaly the operator is told of, not a rollback that went well.
 */
function restoreBackup(backup: string, target: string, verify: () => void, replacing: boolean, rel: string, afterRename?: () => void): void {
  verify();
  const st = lstatSync(backup);
  if (st.isDirectory() && replacing) unlinkSync(target);
  // Staging and backups are on the work tree's file system (the apply is refused before it writes anything otherwise): a rename never crosses devices.
  renameSync(backup, target);
  afterRename?.();
  verify();
  const back = lookAt(target, { hash: false });
  if (!sameId(back.id, { dev: Number(st.dev), ino: Number(st.ino) })) throw new HostWriteAnomaly(`${rel}: what was put back is not the original (the path was replaced during the rename)`);
}

/**
 * Undo a push from whatever state it stopped in, item by item in reverse. A file this push wrote is removed or put back only if it still has
 * the content this push gave it: anything else at that path is somebody's later work and is left alone. A deletion is undone only if the path
 * is still empty. Safe to run again after a crash in the middle of it.
 *
 * The work tree is the space's: before anything is removed or renamed for an item, every parent directory is looked at (not a link, inside the real
 * work tree) and looked at again right before the operation. A parent that is a link or is gone while a backup waits throws `HostWriteAnomaly`
 * and nothing more is touched: the space has pointed the host somewhere else, and an operator decides.
 */
export function rollbackItems(gitDir: string, work: string, journal: Journal, options: RollbackOptions = {}): { restored: number; kept: string[] } {
  let restored = 0;
  const kept: string[] = [];
  for (const item of [...journal.items].reverse()) {
    if (!checkRelPath(item.rel).ok) throw new HostWriteAnomaly(`${item.rel}: the journal names a path no push may write`);
    const target = abs(work, item.rel);
    const backup = item.backup !== null ? backupPath(gitDir, journal.pushId, item.backup) : undefined;
    const hasBackup = backup !== undefined && existsSync(backup);
    let parents: { chain: DirIdentity[]; missing: number };
    try {
      parents = inspectDirChain(work, item.rel);
    } catch (err) {
      if (err instanceof PathError) throw new HostWriteAnomaly(`${item.rel}: not undone, a parent directory is not a directory of the work tree any more (${err.message})`);
      throw err;
    }
    if (parents.missing > 0) {
      if (hasBackup) throw new HostWriteAnomaly(`${item.rel}: not undone, a parent directory is gone and the original is kept aside`);
      continue;
    }
    const verify = (): void => {
      try {
        verifyDirChain(work, item.rel, parents.chain);
      } catch (err) {
        if (err instanceof PathError) throw new HostWriteAnomaly(`${item.rel}: not undone, a parent directory was replaced meanwhile (${err.message})`);
        throw err;
      }
    };
    options.beforeItem?.(item);
    let now: Existing;
    try {
      now = lookAt(target);
    } catch {
      kept.push(item.rel);
      continue;
    }
    // The original, untouched (the write had not reached this item): there is nothing to undo.
    if (item.old !== null && sameId(now.id, item.old)) continue;
    if (item.kind === "x") {
      if (hasBackup && now.kind === "absent") {
        restoreBackup(backup!, target, verify, false, item.rel, () => options.afterRestore?.(item));
        restored++;
      }
      continue;
    }
    const ours = (now.kind === "file" || now.kind === "link") && now.sha256 === item.newSha256;
    if (!ours) {
      // Nothing of ours is there: either it was not written yet (put back what was moved aside, if it was), or somebody has changed it since.
      if (now.kind === "absent" && hasBackup) {
        restoreBackup(backup!, target, verify, false, item.rel, () => options.afterRestore?.(item));
        restored++;
      } else if (now.kind !== "absent" && hasBackup) kept.push(item.rel);
      continue;
    }
    if (hasBackup) {
      // The original replaces what was written in one step: there is no moment at which the path holds neither.
      restoreBackup(backup!, target, verify, true, item.rel, () => options.afterRestore?.(item));
    } else {
      verify();
      unlinkSync(target);
      options.afterRestore?.(item);
      verify();
    }
    restored++;
  }
  return { restored, kept };
}

/** Flush the directories a journal's items are in, so that renames are on disk (a platform that cannot flush a directory relies on the rest). */
export function fsyncDirsOf(work: string, journal: Journal): void {
  const dirs = new Set<string>();
  for (const i of journal.items) dirs.add(dirname(abs(work, i.rel)));
  for (const d of dirs) {
    try {
      const fd = openSync(d, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // not flushable here
    }
  }
}

/** The items a manifest turns into, in the order they are written: files and deletions by path, links last. `dest` is joined on. */
export function orderItems(items: JournalItem[]): JournalItem[] {
  const byPath = (a: JournalItem, b: JournalItem): number => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel));
  return [...items.filter((i) => i.kind !== "l").sort(byPath), ...items.filter((i) => i.kind === "l").sort(byPath)];
}

export function joinDest(dest: string, path: string): string {
  return dest === "" ? path : dest + "/" + path;
}

