// What the host does to disk for a push (design §2.9.3 steps 7 to 10, and rollback): staging in a host-only directory, a journal, and the
// checked renames into the work tree. The work tree is writable by the space, so it is treated as hostile ground: nothing is staged or backed up
// in it, every ancestor of a target is looked at again immediately before each rename, and what a rename left behind is compared with what was
// meant (by device and inode). A mismatch stops everything and destroys nothing (`HostWriteAnomaly`).
//
//   <gitDir>/push/<pushId>.journal      the journal (fsynced)
//   <gitDir>/push/<pushId>/c/<objectId> staged ciphertext
//   <gitDir>/push/<pushId>/s/<n>        staged plaintext (a file, or a link made ready)
//   <gitDir>/push/<pushId>/b/<n>        what a write moved out of the way

import { createHash, randomBytes } from "node:crypto";
import { constants, chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, statfsSync, symlinkSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import { writeFileAtomic } from "../atomic-write.ts";
import { sha256Hex, type ManifestEntry } from "./format.ts";
import { ensureDirChain, verifyDirChain } from "./paths.ts";

export type Phase = "writing" | "written" | "published" | "rolled-back" | "anomaly";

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

export function readJournal(gitDir: string, pushId: string): Journal | undefined {
  try {
    const j = JSON.parse(readFileSync(journalPath(gitDir, pushId), "utf8")) as Journal;
    if (j.v !== 1 || j.pushId !== pushId || !Array.isArray(j.items)) return undefined;
    return j;
  } catch {
    return undefined;
  }
}

/** The journal is written whole, atomically and durably: a reader sees the old phase or the new one. */
export function writeJournal(gitDir: string, journal: Journal): void {
  mkdirSync(pushRoot(gitDir), { recursive: true, mode: 0o700 });
  writeFileAtomic(journalPath(gitDir, journal.pushId), JSON.stringify(journal), 0o600, { durable: true });
}

/** Every journal of a space, by push id. A journal that cannot be read is reported as `unreadable`: it is never taken for none. */
export function listJournals(gitDir: string): { journals: Journal[]; unreadable: string[] } {
  const out = { journals: [] as Journal[], unreadable: [] as string[] };
  let names: string[];
  try {
    names = readdirSync(pushRoot(gitDir));
  } catch {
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
  rmSync(pushDir(gitDir, pushId), { recursive: true, force: true });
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
  const dir = join(pushDir(gitDir, pushId), "s");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  const dir = join(pushDir(gitDir, pushId), "s");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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

/** What is at `abs` now (lstat, never following), hashed when it is a file or a link. */
export function lookAt(abs: string): Existing {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw err;
  }
  const id = { dev: Number(st.dev), ino: Number(st.ino) };
  if (st.isSymbolicLink()) return { kind: "link", sha256: sha256Hex(readlinkSync(abs)), id };
  if (st.isDirectory()) return { kind: "dir", id };
  if (!st.isFile()) return { kind: "other", id };
  const hash = createHash("sha256");
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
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
  /** True when staging cannot share a file system with the work tree: files are copied into a temp in the verified directory. */
  crossFs: boolean;
  /** Called before each item (tests make the space move a directory here). */
  beforeItem?: (item: JournalItem) => void;
}

const abs = (work: string, rel: string): string => join(work, ...rel.split("/"));

function sameId(a: { dev: number; ino: number } | undefined, b: { dev: number; ino: number } | null | undefined): boolean {
  return a !== undefined && b !== null && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

function backupPath(gitDir: string, pushId: string, name: string): string {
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
  mkdirSync(join(pushDir(gitDir, journal.pushId), "b"), { recursive: true, mode: 0o700 });
  for (const item of journal.items) {
    ctx.beforeItem?.(item);
    const target = abs(work, item.rel);
    if (item.kind === "x") {
      verifyDirChain(work, item.rel);
      moveAside(ctx, item, target);
      continue;
    }
    const chain = ensureDirChain(work, item.rel);
    const staged = join(pushDir(gitDir, journal.pushId), "s", item.staged!);
    let source = staged;
    let temp: string | undefined;
    if (ctx.crossFs) {
      // Another file system: the staged file is copied into a temp of a random name made O_EXCL in the verified directory, then renamed.
      temp = join(dirname(target), ".prime-push-" + randomBytes(8).toString("hex"));
      if (item.kind === "f") {
        verifyDirChain(work, item.rel, chain);
        const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, item.mode ?? 0o644);
        try {
          const content = readFileSync(staged);
          let at = 0;
          while (at < content.length) at += writeSync(fd, content, at, content.length - at);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } else {
        symlinkSync(item.target!, temp);
      }
      source = temp;
    }
    if (item.kind === "f" && !ctx.crossFs) chmodSync(staged, item.mode ?? 0o644);
    // Immediately before the rename: the whole chain again, identity included.
    verifyDirChain(work, item.rel, chain);
    moveAside(ctx, item, target);
    verifyDirChain(work, item.rel, chain);
    renameSync(source, target);
    // After it: the target must be the staged inode (a temp has its own, taken now).
    const now = lookAt(target);
    const expected = ctx.crossFs ? undefined : item.stagedId;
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

/** Move what is at the target (if anything) into b/, and check the inode that went there is the one recorded. */
function moveAside(ctx: WriteContext, item: JournalItem, target: string): void {
  const now = lookAt(target);
  if (now.kind === "absent") {
    if (item.old !== null) throw new HostWriteAnomaly(`${item.rel} was there when the push was checked and is gone now`);
    return;
  }
  if (item.old === null || !sameId(now.id, item.old)) throw new HostWriteAnomaly(`${item.rel} is not the file that was checked: it was replaced since`);
  if (item.backup === null) throw new HostWriteAnomaly(`${item.rel} exists and has no backup recorded`);
  const to = backupPath(ctx.gitDir, ctx.journal.pushId, item.backup);
  if (ctx.crossFs && now.kind === "file") {
    copyFileSync(target, to, constants.COPYFILE_EXCL);
    if (lookAt(to).sha256 !== now.sha256) throw new HostWriteAnomaly(`${item.rel}: the backup is not a copy of what was there`);
    if (item.kind === "x") unlinkSync(target);
    return;
  }
  renameSync(target, to);
  const back = lookAt(to);
  if (!sameId(back.id, item.old)) throw new HostWriteAnomaly(`${item.rel}: the backup is not the file that was moved`);
}

// ---- rollback --------------------------------------------------------------------------------------

/**
 * Undo a push from whatever state it stopped in, item by item in reverse. A file this push wrote is removed or put back only if it still has
 * the content this push gave it: anything else at that path is somebody's later work and is left alone. A deletion is undone only if the path
 * is still empty. Safe to run again after a crash in the middle of it.
 */
export function rollbackItems(gitDir: string, work: string, journal: Journal): { restored: number; kept: string[] } {
  let restored = 0;
  const kept: string[] = [];
  for (const item of [...journal.items].reverse()) {
    const target = abs(work, item.rel);
    const backup = item.backup !== null ? backupPath(gitDir, journal.pushId, item.backup) : undefined;
    const hasBackup = backup !== undefined && existsSync(backup);
    let now: Existing;
    try {
      now = lookAt(target);
    } catch {
      kept.push(item.rel);
      continue;
    }
    if (item.kind === "x") {
      if (hasBackup && now.kind === "absent") {
        renameSync(backup!, target);
        restored++;
      }
      continue;
    }
    const ours = (now.kind === "file" || now.kind === "link") && now.sha256 === item.newSha256;
    if (!ours) {
      // Nothing of ours is there: either it was not written yet (put back what was moved aside, if it was), or somebody has changed it since.
      if (now.kind === "absent" && hasBackup) {
        renameSync(backup!, target);
        restored++;
      } else if (now.kind !== "absent" && hasBackup) kept.push(item.rel);
      continue;
    }
    unlinkSync(target);
    if (hasBackup) renameSync(backup!, target);
    restored++;
  }
  return { restored, kept };
}

/** The items a manifest turns into, in the order they are written: files and deletions by path, links last. `dest` is joined on. */
export function orderItems(items: JournalItem[]): JournalItem[] {
  const byPath = (a: JournalItem, b: JournalItem): number => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel));
  return [...items.filter((i) => i.kind !== "l").sort(byPath), ...items.filter((i) => i.kind === "l").sort(byPath)];
}

export function joinDest(dest: string, path: string): string {
  return dest === "" ? path : dest + "/" + path;
}

