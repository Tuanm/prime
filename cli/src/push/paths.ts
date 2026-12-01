// Paths in a push: what a wire path may be, where a link may point, and how to write under a root without being led out of it.
//
// The rules are the ones the primary applies (design §4.5); the caller pre-checks with the same functions.
//
//  1. UTF-8 and NFC. No NUL, no backslash, not absolute, no empty, `.` or `..` segment. Segment <= 255 bytes, path <= 4096 bytes, depth <= 64.
//  2. No `.git` segment, in any case.
//  3. Names that collide when case is folded are refused where the file system folds case.
//  4. The parent chain is checked as `verifyDirChain` does it.
//  5. Links: relative target only, resolving inside the push root, never followed.
//
// Bun has no openat/renameat, so a check and the rename that follows it are not atomic. What is done about it: every ancestor is
// lstat-ed right before the use, its (dev, ino) is compared with the one seen when the directory was made or first checked, and
// its realpath must still lie inside the root. A swap in the microseconds between is the documented residual (design §4.3).

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";

export const MAX_PATH_BYTES = 4096;
export const MAX_SEGMENT_BYTES = 255;
export const MAX_DEPTH = 64;
export const MAX_LINK_TARGET_BYTES = 1024;

export class PathError extends Error {
  /** `invalid-path` for a path or link the rules refuse; `escape` when what is on disk leads out of the root. */
  constructor(
    readonly code: "invalid-path" | "escape",
    message: string,
  ) {
    super(message);
    this.name = "PathError";
  }
}

export type PathVerdict = { ok: true } | { ok: false; reason: string };

const OK: PathVerdict = { ok: true };
const refuse = (reason: string): PathVerdict => ({ ok: false, reason });

function wellFormed(s: string): boolean {
  // A lone surrogate does not survive UTF-8: it would be another path on the wire than the one that was checked.
  return Buffer.from(s, "utf8").toString("utf8") === s;
}

const DRIVE = /^[A-Za-z]:/;

/** Whether `p` is a path the rules let through: dest-relative, `/`-separated, NFC. The empty string is not a path (see `checkDest` for dest). */
export function checkRelPath(p: unknown): PathVerdict {
  if (typeof p !== "string") return refuse("not a string");
  if (p.length === 0) return refuse("empty");
  if (!wellFormed(p)) return refuse("not valid UTF-8");
  if (p.normalize("NFC") !== p) return refuse("not NFC");
  if (p.includes("\0")) return refuse("contains NUL");
  if (p.includes("\\")) return refuse("contains a backslash");
  if (p.startsWith("/") || DRIVE.test(p)) return refuse("absolute");
  if (Buffer.byteLength(p, "utf8") > MAX_PATH_BYTES) return refuse("longer than 4096 bytes");
  const segments = p.split("/");
  if (segments.length > MAX_DEPTH) return refuse("deeper than 64");
  for (const s of segments) {
    if (s === "") return refuse("empty segment");
    if (s === "." || s === "..") return refuse(`"${s}" segment`);
    if (Buffer.byteLength(s, "utf8") > MAX_SEGMENT_BYTES) return refuse("a segment is longer than 255 bytes");
    if (s.toLowerCase() === ".git") return refuse(".git segment");
  }
  return OK;
}

export function assertRelPath(p: unknown): string {
  const v = checkRelPath(p);
  if (!v.ok) throw new PathError("invalid-path", `${typeof p === "string" ? JSON.stringify(p) : "path"}: ${v.reason}`);
  return p as string;
}

/** The destination: a relative path like any other, or "" for the root of the work dir. */
export function checkDest(p: unknown): PathVerdict {
  if (p === "") return OK;
  return checkRelPath(p);
}

/** A native relative path (`a\b` on Windows) as a wire path: `/`-separated and NFC. The result is not checked. */
export function toWirePath(native: string, separator: string = sep): string {
  return (separator === "/" ? native : native.split(separator).join("/")).normalize("NFC");
}

/** Whether `child` is `parent` or inside it, by name only (nothing on disk is looked at). */
export function isInside(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  if (c === p) return true;
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

/**
 * Whether a link at `linkPath` (dest-relative) with this target stays inside the push root: a relative target, no NUL or backslash,
 * and the `..` segments never climb above the root. (What the link then resolves to on disk is not followed, ever.)
 */
export function checkLinkTarget(linkPath: string, target: unknown): PathVerdict {
  if (typeof target !== "string" || target.length === 0) return refuse("empty link target");
  if (!wellFormed(target)) return refuse("link target is not valid UTF-8");
  if (target.includes("\0") || target.includes("\\")) return refuse("link target contains NUL or a backslash");
  if (Buffer.byteLength(target, "utf8") > MAX_LINK_TARGET_BYTES) return refuse("link target is longer than 1024 bytes");
  if (target.startsWith("/") || DRIVE.test(target)) return refuse("absolute link target");
  const at = checkRelPath(linkPath);
  if (!at.ok) return at;
  // The link's own directory, as a depth below the root; each segment of the target moves it.
  let depth = linkPath.split("/").length - 1;
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      depth--;
      if (depth < 0) return refuse("link target leaves the push root");
    } else {
      depth++;
    }
  }
  return OK;
}

/** Paths that are one name where the file system folds case (and, on macOS, normalization). Each group is two or more of the input. */
export function findFoldCollisions(paths: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const key = p.normalize("NFD").toLowerCase();
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  return [...groups.values()].filter((g) => new Set(g).size > 1);
}

// ---- modes -------------------------------------------------------------------------

export type WireMode = 420 | 493 | null;

/** The mode a caller puts in a plan entry: 0755 when any execute bit is set, else 0644; null on Windows, where a mode means nothing. */
export function wireModeOf(fsMode: number, platform: NodeJS.Platform = process.platform): WireMode {
  if (platform === "win32") return null;
  return (fsMode & 0o111) !== 0 ? 493 : 420;
}

/** The file mode to give a written file: the entry's own, or (null) the destination's current one, or 0644 for a new file. */
export function fileModeFor(entryMode: unknown, destCurrentMode?: number): number {
  if (entryMode === 420) return 0o644;
  if (entryMode === 493) return 0o755;
  if (entryMode === null) return destCurrentMode === undefined ? 0o644 : destCurrentMode & 0o777;
  throw new PathError("invalid-path", "a mode is 420, 493 or null");
}

// ---- push roots (caller side, `prime serve`) -----------------------------------------

/** What a push may never read from: the places a person keeps credentials and this tool's own state. */
export function sensitiveDirectories(home: string): string[] {
  return [join(home, ".prime"), join(home, ".ssh"), join(home, ".gnupg")];
}

/** Whether a real (symlink-free) path is at or under a sensitive directory. */
export function isSensitive(realPath: string, home: string): boolean {
  return sensitiveDirectories(home).some((d) => isInside(d, realPath));
}

/**
 * Whether a directory may be the default push root: not a filesystem root, not the home directory and not an ancestor of it.
 * (A client that starts `prime serve` in `/` or `$HOME` would otherwise let every caller read the machine.)
 */
export function defaultRootAllowed(root: string, home: string): boolean {
  const r = resolve(root);
  const parsed = resolve(r, "..");
  if (parsed === r) return false; // a filesystem root
  return !isInside(r, home);
}

/**
 * `src` as a real path that is a push root or inside one; throws `PathError("escape")` otherwise. `src` is resolved against `cwd`,
 * and symlinks are followed once, here: the walk that follows never follows a link.
 */
export function resolveSource(src: string, roots: readonly string[], cwd: string = process.cwd()): string {
  let real: string;
  try {
    real = realpathSync(isAbsolute(src) ? src : resolve(cwd, src));
  } catch {
    throw new PathError("invalid-path", "the source does not exist");
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (isInside(realRoot, real)) return real;
  }
  throw new PathError("escape", "the source is outside the push roots");
}

// ---- writing under a root (primary side) ----------------------------------------------

export interface DirIdentity {
  path: string;
  dev: number;
  ino: number;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path) as Stats;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw err;
  }
}

function requireInsideRoot(realRoot: string, dir: string): void {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    throw new PathError("escape", `${dir}: cannot be resolved`);
  }
  if (!(real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep))) throw new PathError("escape", `${dir}: resolves outside the root`);
}

/**
 * The ancestors of `rel` (not `rel` itself) under `root`, each looked at with lstat: every one that exists must be a real directory, not
 * a link, and must resolve inside the real root. Returns the identities of those that exist and the number of path segments that are still to be made.
 */
export function inspectDirChain(root: string, rel: string): { chain: DirIdentity[]; missing: number } {
  assertRelPath(rel);
  const realRoot = realpathSync(root);
  const segments = rel.split("/").slice(0, -1);
  const chain: DirIdentity[] = [];
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!);
    const st = lstatOrNull(current);
    if (st === null) return { chain, missing: segments.length - i };
    if (!st.isDirectory()) throw new PathError("escape", `${current}: is not a directory (a link or a file is in the way)`);
    requireInsideRoot(realRoot, current);
    chain.push({ path: current, dev: Number(st.dev), ino: Number(st.ino) });
  }
  return { chain, missing: 0 };
}

/**
 * Make the missing ancestors of `rel` under `root`, one at a time, checking each after it is made (a directory, not a link, inside the root).
 * Returns the identity of the whole chain, for `verifyDirChain` right before the file is put in place.
 */
export function ensureDirChain(root: string, rel: string): DirIdentity[] {
  const { chain, missing } = inspectDirChain(root, rel);
  if (missing > 0) {
    const realRoot = realpathSync(root);
    const segments = rel.split("/").slice(0, -1);
    let current = chain.length > 0 ? chain[chain.length - 1]!.path : realRoot;
    for (const segment of segments.slice(segments.length - missing)) {
      current = join(current, segment);
      try {
        mkdirSync(current, { mode: 0o755 });
      } catch (err) {
        // Someone made it first (a process in the space): fine if it is a real directory, which the check below decides.
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const st = lstatOrNull(current);
      if (st === null || !st.isDirectory()) throw new PathError("escape", `${current}: is not a directory after it was made`);
      requireInsideRoot(realRoot, current);
      chain.push({ path: current, dev: Number(st.dev), ino: Number(st.ino) });
    }
  }
  return chain;
}

/**
 * The check made immediately before a rename into `root/rel`: the whole parent chain is looked at again, and (when `expected` is given)
 * every directory is the very one seen before, by (dev, ino).
 */
export function verifyDirChain(root: string, rel: string, expected?: readonly DirIdentity[]): DirIdentity[] {
  const { chain, missing } = inspectDirChain(root, rel);
  if (missing > 0) throw new PathError("escape", `${rel}: a parent directory is gone`);
  if (expected) {
    if (expected.length !== chain.length) throw new PathError("escape", `${rel}: the parent chain changed`);
    for (let i = 0; i < chain.length; i++) {
      const a = chain[i]!;
      const b = expected[i]!;
      if (a.path !== b.path || a.dev !== b.dev || a.ino !== b.ino) throw new PathError("escape", `${a.path}: was replaced (it is not the directory that was checked)`);
    }
  }
  return chain;
}
