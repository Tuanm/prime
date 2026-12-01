// Walk a local source for `push` and decide what is sent (design §2.11, "Caller filters, in order"):
//
//   1. `.git` entries, and nested repositories (a directory that holds a `.git`);
//   2. the source tree's own `.gitignore` rules, asked of git (`check-ignore --no-index`); without git the primary decides (a note says so);
//   3. `--exclude` globs;
//   4. what looks like a secret (by name, and by content for small files), unless `--allow-secret` matches;
//   5. special files (sockets, pipes, devices);
//   6. symlinks: an absolute target, or one that leaves the source root, is refused (`outside link`); any other is kept as a link.
//
// The walk never follows a link. Directories are not sent: an empty one is reported and skipped. What is left is the list of entries a plan is made
// of: paths relative to the source (dest-relative on the wire), with each file's size, mode and SHA-256.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix, sep } from "node:path";

import { globToRegExp, secretContentReason, secretPathReason, SCAN_MAX_BYTES, isAllowed } from "./fleet-secrets.ts";
import { checkLinkSet, checkLinkTarget, checkRelPath, isDotGitAlias, toWirePath, wireModeOf, type WireMode } from "./push/paths.ts";
import { comparePaths } from "./push/pack.ts";
import { sha256Hex } from "./push/format.ts";
import type { StatCache } from "./fleet-push-store.ts";

/** One thing the push will send: a file or a link. */
export interface LocalEntry {
  /** Relative to the source (and so to the destination), `/`-separated, NFC. */
  path: string;
  /** The file on this machine (for a link, the link itself). */
  abs: string;
  kind: "f" | "l";
  mode: WireMode;
  size: number;
  /** hex SHA-256 of the content (of the target text, for a link). */
  sha256: string;
  target: string | null;
  mtimeMs: number;
}

export interface SkippedPath {
  path: string;
  reason: string;
}

export interface Collected {
  srcKind: "file" | "dir";
  entries: LocalEntry[];
  skipped: SkippedPath[];
  /** How many paths `--exclude` dropped. */
  excluded: number;
  /** Things to tell the person once (git is missing, and so on). */
  notes: string[];
}

export class CollectError extends Error {
  constructor(
    readonly code: "not-found" | "unreadable" | "changed",
    message: string,
  ) {
    super(message);
    this.name = "CollectError";
  }
}

export interface CollectOptions {
  /** The real path of the source (the caller has already resolved it against the push roots). */
  src: string;
  exclude?: readonly string[];
  allowSecret?: readonly string[];
  /** The most a single file may be (bigger ones are skipped as `too big`). */
  fileBytes: number;
  statCache?: StatCache;
  /** Real paths that are never read from, wherever they turn up below the source (`~/.prime`, `~/.ssh`, `~/.gnupg`). */
  sensitive?: readonly string[];
  /** Which of these relative paths (a directory ends with `/`) the source's ignore rules leave out; undefined: it cannot be said. Replaced in tests. */
  ignored?: (root: string, paths: string[]) => Promise<Set<string> | undefined>;
  onProgress?: (files: number) => void;
  platform?: NodeJS.Platform;
}

const OUTSIDE = "outside link";

interface Candidate {
  rel: string;
  abs: string;
  name: string;
  isDir: boolean;
  isLink: boolean;
  isFile: boolean;
  size: number;
  mode: number;
  mtimeMs: number;
}

/** An `--exclude` glob as a test on a relative path: with no `/` it names a file or directory at any depth, like a `.gitignore` line; a trailing `/` means a directory. */
export function excludeMatcher(globs: readonly string[]): (rel: string, isDir: boolean) => boolean {
  const rules = globs
    .map((g) => g.trim())
    .filter((g) => g.length > 0)
    .map((raw) => {
      const dirOnly = raw.endsWith("/");
      const glob = raw.replace(/\/+$/, "").replace(/^\.\//, "");
      return { dirOnly, anywhere: !glob.includes("/"), re: globToRegExp(glob.replace(/^\//, "")), anchored: glob.startsWith("/") };
    });
  return (rel, isDir) =>
    rules.some((r) => {
      if (r.dirOnly && !isDir) return false;
      if (r.anywhere && !r.anchored) return r.re.test(basename(rel)) || r.re.test(rel);
      return r.re.test(rel);
    });
}

/** Whether `path` is `dir` or below it; a Windows path is compared without regard to case. */
function within(path: string, dir: string): boolean {
  const a = process.platform === "win32" ? path.toLowerCase() : path;
  const d = process.platform === "win32" ? dir.toLowerCase() : dir;
  return a === d || a.startsWith(d.endsWith(sep) ? d : d + sep);
}

async function candidates(dirAbs: string, dirRel: string, platform: NodeJS.Platform): Promise<{ list: Candidate[]; unreadable: boolean }> {
  let names: string[];
  try {
    names = await readdir(dirAbs);
  } catch {
    return { list: [], unreadable: true };
  }
  names.sort((a, b) => comparePaths(a, b));
  const list: Candidate[] = [];
  for (let i = 0; i < names.length; i += 32) {
    const group = names.slice(i, i + 32);
    const stats = await Promise.all(group.map((n) => lstat(join(dirAbs, n)).catch(() => undefined)));
    group.forEach((name, k) => {
      const st = stats[k];
      if (!st) return;
      const wire = toWirePath(name, platform === "win32" ? "\\" : sep);
      list.push({
        rel: dirRel === "" ? wire : dirRel + "/" + wire,
        abs: join(dirAbs, name),
        name,
        isDir: st.isDirectory(),
        isLink: st.isSymbolicLink(),
        isFile: st.isFile(),
        size: st.size,
        mode: st.mode,
        mtimeMs: st.mtimeMs,
      });
    });
  }
  return { list, unreadable: false };
}

/** Read and hash a file; for one small enough to look for secrets in, the text is checked too. The size it had must be the size it has. */
async function readAndHash(abs: string, size: number, scan: boolean): Promise<{ sha256: string; secret: string | null }> {
  if (scan) {
    const buf = readFileSync(abs);
    if (buf.length !== size) throw new CollectError("changed", `${abs}: it changed while it was read`);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    // A file with a NUL in it is binary: its text is not looked at.
    const secret = buf.includes(0) ? null : secretContentReason(buf.toString("utf8"));
    return { sha256, secret };
  }
  const hash = createHash("sha256");
  const handle = await open(abs, "r");
  try {
    const block = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(block, 0, block.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      hash.update(block.subarray(0, bytesRead));
    }
    if (total !== size) throw new CollectError("changed", `${abs}: it changed while it was read`);
  } finally {
    await handle.close();
  }
  return { sha256: hash.digest("hex"), secret: null };
}

/** The ignore rules of a source tree, asked of git against an empty repository of its own: the source need not be a repository. */
export function gitIgnoreAsker(): { ask: (root: string, paths: string[]) => Promise<Set<string> | undefined>; close: () => void } {
  let gitDir: string | undefined;
  let unavailable = false;
  const ensure = (): string => {
    if (gitDir === undefined) {
      gitDir = mkdtempSync(join(tmpdir(), "prime-push-git-"));
      writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      mkdirSync(join(gitDir, "objects"));
      mkdirSync(join(gitDir, "refs"));
    }
    return gitDir;
  };
  return {
    async ask(root, paths) {
      if (unavailable || paths.length === 0) return unavailable ? undefined : new Set();
      const env: Record<string, string> = { ...(process.env as Record<string, string>), GIT_OPTIONAL_LOCKS: "0" };
      for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[k];
      return new Promise((resolve) => {
        const child = spawn("git", ["--git-dir=" + ensure(), "--work-tree=" + root, "check-ignore", "--no-index", "--stdin", "-z"], { env, cwd: root, stdio: ["pipe", "pipe", "pipe"] });
        const out: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => out.push(c));
        child.stderr.on("data", () => undefined);
        child.stdin.on("error", () => undefined);
        child.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") unavailable = true;
          resolve(undefined);
        });
        child.on("close", (code) => {
          // 0: some are ignored, 1: none is; anything else is git failing.
          if (code === 0 || code === 1) resolve(new Set(Buffer.concat(out).toString("utf8").split("\0").filter((p) => p !== "")));
          else resolve(undefined);
        });
        child.stdin.end(paths.join("\0") + "\0");
      });
    },
    close() {
      if (gitDir) rmSync(gitDir, { recursive: true, force: true });
      gitDir = undefined;
    },
  };
}

/** Walk the source and apply the filters. */
export async function collect(opts: CollectOptions): Promise<Collected> {
  const platform = opts.platform ?? process.platform;
  const skipped: SkippedPath[] = [];
  const notes: string[] = [];
  let excluded = 0;
  const isExcluded = excludeMatcher(opts.exclude ?? []);
  const allow = opts.allowSecret ?? [];
  let asker: ReturnType<typeof gitIgnoreAsker> | undefined;
  const ignoredOf = opts.ignored ?? (async (root, paths) => (asker ??= gitIgnoreAsker()).ask(root, paths));
  let gitNoted = false;
  try {
    let rootStat;
    try {
      rootStat = await lstat(opts.src);
    } catch {
      throw new CollectError("not-found", `${opts.src} does not exist`);
    }
    const entries: LocalEntry[] = [];
    const links = new Map<string, LocalEntry>();
    let seen = 0;

    const consider = async (c: Candidate): Promise<"kept" | "dir" | "dropped"> => {
      if (c.name === ".git") return "dropped";
      const valid = checkRelPath(c.rel);
      if (!valid.ok) {
        skipped.push({ path: c.rel + (c.isDir ? "/" : ""), reason: isDotGitAlias(c.name) ? "invalid path: a .git name" : "invalid path: " + valid.reason });
        return "dropped";
      }
      if (c.isDir && (opts.sensitive ?? []).some((d) => within(c.abs, d))) {
        skipped.push({ path: c.rel + "/", reason: "sensitive directory" });
        return "dropped";
      }
      if (isExcluded(c.rel, c.isDir)) {
        excluded++;
        return "dropped";
      }
      if (c.isDir) return "dir";
      if (c.isLink) {
        let target: string;
        try {
          target = readlinkSync(c.abs);
        } catch {
          skipped.push({ path: c.rel, reason: "special file" });
          return "dropped";
        }
        if (platform === "win32") target = target.replace(/\\/g, "/");
        if (isAbsolute(target) || target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
          skipped.push({ path: c.rel, reason: OUTSIDE });
          return "dropped";
        }
        const resolved = posix.normalize(posix.join(posix.dirname(c.rel), target));
        if (resolved === ".." || resolved.startsWith("../")) {
          skipped.push({ path: c.rel, reason: OUTSIDE });
          return "dropped";
        }
        const ok = checkLinkTarget(c.rel, target);
        if (!ok.ok) {
          skipped.push({ path: c.rel, reason: /leaves the push root|leads out/.test(ok.reason) ? OUTSIDE : "invalid link: " + ok.reason });
          return "dropped";
        }
        const entry: LocalEntry = { path: c.rel, abs: c.abs, kind: "l", mode: null, size: Buffer.byteLength(target, "utf8"), sha256: sha256Hex(target), target, mtimeMs: c.mtimeMs };
        links.set(c.rel, entry);
        entries.push(entry);
        return "kept";
      }
      if (!c.isFile) {
        skipped.push({ path: c.rel, reason: "special file" });
        return "dropped";
      }
      const byName = secretPathReason(c.rel);
      if (byName !== null && !isAllowed(c.rel, allow)) {
        skipped.push({ path: c.rel, reason: "secret: " + byName });
        return "dropped";
      }
      if (c.size > opts.fileBytes) {
        skipped.push({ path: c.rel, reason: "too big" });
        return "dropped";
      }
      let sha256 = opts.statCache?.lookup(c.abs, c.size, c.mtimeMs);
      if (sha256 === undefined) {
        const read = await readAndHash(c.abs, c.size, c.size <= SCAN_MAX_BYTES && !isAllowed(c.rel, allow));
        if (read.secret !== null) {
          skipped.push({ path: c.rel, reason: "secret: " + read.secret });
          return "dropped";
        }
        sha256 = read.sha256;
        opts.statCache?.record(c.abs, c.size, c.mtimeMs, sha256);
      }
      entries.push({ path: c.rel, abs: c.abs, kind: "f", mode: wireModeOf(c.mode, platform), size: c.size, sha256, target: null, mtimeMs: c.mtimeMs });
      return "kept";
    };

    if (rootStat.isFile()) {
      const name = basename(opts.src);
      const c: Candidate = { rel: toWirePath(name, platform === "win32" ? "\\" : sep), abs: opts.src, name, isDir: false, isLink: false, isFile: true, size: rootStat.size, mode: rootStat.mode, mtimeMs: rootStat.mtimeMs };
      await consider(c);
      return { srcKind: "file", entries, skipped, excluded, notes };
    }
    if (!rootStat.isDirectory()) {
      skipped.push({ path: basename(opts.src), reason: "special file" });
      return { srcKind: "file", entries, skipped, excluded, notes };
    }

    // The directories, level by level: one question to git per level, not one per directory.
    let level: Array<{ abs: string; rel: string }> = [{ abs: opts.src, rel: "" }];
    const emptyDirs: string[] = [];
    while (level.length > 0) {
      const next: Array<{ abs: string; rel: string }> = [];
      const perDir = await Promise.all(level.map(async (d) => ({ d, ...(await candidates(d.abs, d.rel, platform)) })));
      const all: Candidate[] = [];
      for (const { d, list, unreadable } of perDir) {
        if (unreadable) {
          skipped.push({ path: d.rel === "" ? "." : d.rel + "/", reason: "unreadable" });
          continue;
        }
        if (list.length === 0 && d.rel !== "") emptyDirs.push(d.rel);
        for (const c of list) all.push(c);
      }
      // Nested repositories: a directory below the root that has a `.git` of its own is a boundary.
      const live: Candidate[] = [];
      for (const c of all) {
        if (c.isDir && c.name !== ".git") {
          const hasGit = (await lstat(join(c.abs, ".git")).then(() => true, () => false)) === true;
          if (hasGit) {
            skipped.push({ path: c.rel + "/", reason: "nested repository" });
            continue;
          }
        }
        if (c.name === ".git") continue;
        live.push(c);
      }
      const asked = live.filter((c) => c.name !== ".gitignore").map((c) => c.rel + (c.isDir ? "/" : ""));
      let ignored: Set<string> | undefined;
      if (asked.length > 0) {
        ignored = await ignoredOf(opts.src, asked);
        if (ignored === undefined && !gitNoted) {
          gitNoted = true;
          notes.push("git not found: the fleet's ignore rules are applied on the primary");
        }
      }
      for (const c of live) {
        const key = c.rel + (c.isDir ? "/" : "");
        if (ignored?.has(key)) {
          skipped.push({ path: key, reason: "ignored by .gitignore" });
          continue;
        }
        const verdict = await consider(c);
        if (verdict === "dir") next.push({ abs: c.abs, rel: c.rel });
        if (verdict === "kept") opts.onProgress?.(++seen);
      }
      level = next;
    }
    for (const d of emptyDirs) skipped.push({ path: d + "/", reason: "empty-dir" });

    // Links are judged together: a link that leads out through another link of the set is as outside as one that leads out itself.
    for (;;) {
      const verdict = checkLinkSet(new Map([...links].map(([p, e]) => [p, e.target!])));
      if (verdict.ok) break;
      const m = /link ("(?:[^"\\]|\\.)*")/.exec(verdict.reason);
      const offender = m ? (JSON.parse(m[1]!) as string) : links.keys().next().value!;
      links.delete(offender);
      const at = entries.findIndex((e) => e.path === offender);
      if (at >= 0) entries.splice(at, 1);
      skipped.push({ path: offender, reason: OUTSIDE });
    }

    entries.sort((a, b) => comparePaths(a.path, b.path));
    skipped.sort((a, b) => comparePaths(a.path, b.path));
    return { srcKind: "dir", entries, skipped, excluded, notes };
  } finally {
    asker?.close();
  }
}
