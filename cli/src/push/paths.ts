// Paths in a push: what a wire path may be, where a link may point, and how to write under a root without being led out of it.
//
// The rules are the ones the primary applies (design §4.5); the caller pre-checks with the same functions.
//
//  1. UTF-8 and NFC. No NUL, no backslash, not absolute, no empty, `.` or `..` segment. Segment <= 255 bytes, path <= 4096 bytes, depth <= 64.
//  2. No `.git` segment, in any case.
//  3. Names that collide when case is folded are refused where the file system folds case.
//  4. The parent chain is checked as `verifyDirChain` does it.
//  5. Links: relative target only, `..` only at the start and no more than the link is deep, never followed.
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
// Code points an HFS+ file system ignores when it compares names (git's is_hfs_dotgit): `.g\u200cit` is `.git` there.
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Whether a path segment is `.git` or something a file system would treat as it: any case; HFS+ ignorable code points inside; on NTFS
 * trailing dots and spaces (`.git.`, `.git `), the 8.3 short name `GIT~1`, and a stream suffix (`.git::$INDEX_ALLOCATION`).
 */
export function isDotGitAlias(segment: string): boolean {
  const folded = segment.replace(HFS_IGNORABLE, "").toLowerCase();
  const base = folded.split(":")[0]!.replace(/[. ]+$/, "");
  return base === ".git" || base === "git~1";
}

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
    if (isDotGitAlias(s)) return refuse(".git segment");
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
 * Whether a link at `linkPath` (dest-relative) with this target is one that can stay inside the push root.
 *
 * The target is a string of at most 1024 bytes: UTF-8, NFC, no NUL or backslash, not absolute, no trailing `/`, and already normalised: no
 * empty or `.` segment. `..` may only be a leading run (`../../a/b` is fine, `a/../b` is not: `a/..` is not nothing when `a` is itself a
 * link), and at most as many as the link's depth, the number of directory segments of its own path. The segments after that pass the rules
 * of a path's segments, `.git` aliases included. Links also have to be resolved together (`checkLinkSet`). What a link resolves to on disk
 * is never followed.
 */
export function checkLinkTarget(linkPath: string, target: unknown): PathVerdict {
  if (typeof target !== "string" || target.length === 0) return refuse("empty link target");
  if (!wellFormed(target)) return refuse("link target is not valid UTF-8");
  if (target.normalize("NFC") !== target) return refuse("link target is not NFC");
  if (target.includes("\0") || target.includes("\\")) return refuse("link target contains NUL or a backslash");
  if (Buffer.byteLength(target, "utf8") > MAX_LINK_TARGET_BYTES) return refuse("link target is longer than 1024 bytes");
  if (target.startsWith("/") || DRIVE.test(target)) return refuse("absolute link target");
  if (target.endsWith("/")) return refuse("link target ends with a slash");
  const at = checkRelPath(linkPath);
  if (!at.ok) return at;
  const depth = linkPath.split("/").length - 1;
  let ups = 0;
  let descended = false;
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") return refuse("link target is not normalised");
    if (segment === "..") {
      if (descended) return refuse("link target goes up after going down");
      if (++ups > depth) return refuse("link target leaves the push root");
      continue;
    }
    descended = true;
    if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_BYTES) return refuse("a segment of the link target is longer than 255 bytes");
    if (isDotGitAlias(segment)) return refuse("link target names .git");
  }
  return OK;
}

/** The most substitutions of links by their targets one resolution may make (the system's SYMLOOP_MAX). */
export const MAX_LINK_HOPS = 40;

/**
 * The links of a push resolved together, lexically, from each link's own directory. Whenever the path so far is itself a link of the set,
 * its target is substituted and resolution goes on, up to MAX_LINK_HOPS substitutions. Refused (with the reason) if a resolution leaves the
 * root, loops, or needs more substitutions than that. `links` maps a dest-relative link path to its target.
 */
export function checkLinkSet(links: ReadonlyMap<string, string>): PathVerdict {
  for (const start of links.keys()) {
    const queue = links.get(start)!.split("/");
    const stack = start.split("/").slice(0, -1);
    let hops = 0;
    while (queue.length > 0) {
      const segment = queue.shift()!;
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (stack.length === 0) return refuse(`link ${JSON.stringify(start)} leads out of the push root`);
        stack.pop();
        continue;
      }
      stack.push(segment);
      const target = links.get(stack.join("/"));
      if (target !== undefined) {
        if (++hops > MAX_LINK_HOPS) return refuse(`link ${JSON.stringify(start)} loops or is more than ${MAX_LINK_HOPS} links deep`);
        stack.pop();
        queue.unshift(...target.split("/"));
      }
    }
  }
  return OK;
}

/**
 * A path in one set that is the same as, inside, or a parent of a path in the other (in either direction), or undefined.
 * Used so that nothing is written below something that is deleted, nor deleted below something that is written.
 */
export function findPathConflict(a: readonly string[], b: readonly string[]): [string, string] | undefined {
  const inA = new Set(a);
  const inB = new Set(b);
  for (const q of b) {
    if (inA.has(q)) return [q, q];
    for (let slash = q.indexOf("/"); slash >= 0; slash = q.indexOf("/", slash + 1)) {
      const parent = q.slice(0, slash);
      if (inA.has(parent)) return [parent, q];
    }
  }
  for (const p of a) {
    for (let slash = p.indexOf("/"); slash >= 0; slash = p.indexOf("/", slash + 1)) {
      const parent = p.slice(0, slash);
      if (inB.has(parent)) return [p, parent];
    }
  }
  return undefined;
}

/**
 * The key paths share when a file system that folds case takes them for one name. APFS folds with the full case folding of Unicode, not just lower case:
 * the sharp s is `ss` (and so is the capital sharp s), the final sigma is the sigma, the long s is `s`, ligatures are their letters, the micro sign is mu.
 * Lower-casing, upper-casing (which expands those) and lower-casing again gets all of them; canonical equivalence is taken out before and after. The dotless
 * i is the one letter this would take for another that APFS keeps apart (it upper-cases to `I`), so it keeps its own key.
 */
export const foldKey = (path: string): string =>
  path
    .normalize("NFD")
    .split("\u0131")
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase().normalize("NFD"))
    .join("\u0131");

/**
 * Paths that are one name where the file system folds case (and, on macOS, normalization). A path is taken with every directory above it: `Sub` and `sub/x`
 * clash (the file `Sub` would be the parent of `sub/x`), and so do `Dir/a` and `dir/b` (two spellings of one new parent: both files would land in one of
 * them). Each group is the input paths that have one folded name, as the path or as a directory above it, spelled in two or more ways.
 */
export function findFoldCollisions(paths: readonly string[]): string[][] {
  const spellings = new Map<string, Set<string>>();
  const users = new Map<string, Set<string>>();
  for (const p of paths) {
    let folded = "";
    let spelled = "";
    for (const segment of p.split("/")) {
      folded = folded === "" ? foldKey(segment) : `${folded}/${foldKey(segment)}`;
      spelled = spelled === "" ? segment : `${spelled}/${segment}`;
      const names = spellings.get(folded);
      if (names) names.add(spelled);
      else spellings.set(folded, new Set([spelled]));
      const who = users.get(folded);
      if (who) who.add(p);
      else users.set(folded, new Set([p]));
    }
  }
  const out: string[][] = [];
  for (const [key, names] of spellings) if (names.size > 1) out.push([...users.get(key)!]);
  return out;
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
/**
 * Check that `path` is an existing real directory (not a symlink) whose real path lies at/under `base`.
 * Used for the host-only staging tree (`.prime-push/...`), which sits inside a directory the space can write.
 */
export function assertRealDirInside(base: string, path: string, what = "staging directory"): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch {
    throw new PathError("escape", `ENOENT: ${what} is missing (${path})`);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new PathError("escape", `${what} is not a real directory (${path})`);
  let real: string;
  let root: string;
  try {
    real = realpathSync(path);
    root = realpathSync(base);
  } catch {
    throw new PathError("escape", `${what} cannot be resolved (${path})`);
  }
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new PathError("escape", `${what} resolves outside its root (${path})`);
  }
}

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
