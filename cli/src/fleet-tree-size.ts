// How big a snapshot will be, before it is built.
//
// A publish used to build and seal its packs and only then find out that the gateway would not take them: a work tree
// with gigabytes of build output was packed again every round, to be refused every round. The size of what a snapshot
// would carry is read here from the object store instead: the stored size of the blobs a tree holds (the whole tree), or
// of the ones that differ from the last snapshot (the change). That is what git has already written for them (zlib, or
// the delta of a pack), so it is what the pack will weigh give or take, and reading it costs a listing and a batch of
// object headers, not a compression.
//
// Nothing here is exact and nothing here is trusted to refuse a publish by a small margin: the exact check is still the
// size of the sealed pack. A measure that fails says "unknown" (null), and the publish goes on as before.
import { spawn } from "node:child_process";

/** A directory (or file) of the tree and the stored bytes it holds. */
export interface DirSize {
  path: string;
  bytes: number;
}

export interface TreeMeasure {
  /** The stored size of the blobs, each object counted once. */
  bytes: number;
  files: number;
  /** The directories that hold most of it (see `topDirectories`). */
  top: DirSize[];
}

const GIT_TIMEOUT_MS = 120_000;

function git(gitDir: string, args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--git-dir=" + gitDir].concat(args), {
      env: { ...(process.env as Record<string, string>), GIT_DIR: gitDir, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), GIT_TIMEOUT_MS);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.stdin.on("error", () => undefined);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error("git " + args.join(" ") + " failed (" + code + "): " + Buffer.concat(err).toString().slice(0, 200)));
    });
    child.stdin.end(input);
  });
}

interface Listed {
  path: string;
  oid: string;
}

/** The stored size of each object, in the order asked; 0 for one the store does not have. Each is asked for once. */
async function storedSizes(gitDir: string, oids: string[]): Promise<number[]> {
  if (oids.length === 0) return [];
  const out = (await git(gitDir, ["cat-file", "--batch-check=%(objectsize:disk)"], oids.join("\n") + "\n")).toString("utf8").split("\n");
  return oids.map((_, i) => {
    const n = Number(out[i]);
    return Number.isFinite(n) && n >= 0 && /^\d+$/.test(out[i] ?? "") ? n : 0;
  });
}

/** Weigh the listed blobs. A blob that appears under several paths is stored once: it is charged to the first. */
async function weigh(gitDir: string, listed: Listed[]): Promise<TreeMeasure> {
  const first = new Map<string, number>();
  const oids: string[] = [];
  for (const [i, f] of listed.entries()) {
    if (first.has(f.oid)) continue;
    first.set(f.oid, i);
    oids.push(f.oid);
  }
  const sizes = await storedSizes(gitDir, oids);
  const sizeOf = new Map(oids.map((oid, i) => [oid, sizes[i]!] as const));
  const entries: DirSize[] = [];
  let bytes = 0;
  for (const [i, f] of listed.entries()) {
    const own = first.get(f.oid) === i ? sizeOf.get(f.oid)! : 0;
    bytes += own;
    entries.push({ path: f.path, bytes: own });
  }
  return { bytes, files: listed.length, top: topDirectories(entries) };
}

/** What a snapshot of this whole tree would weigh, or null when it cannot be told (the store lacks the tree, git fails). */
export async function measureTree(gitDir: string, tree: string): Promise<TreeMeasure | null> {
  try {
    const listing = (await git(gitDir, ["ls-tree", "-r", "-z", tree])).toString("utf8").split("\u0000");
    const listed: Listed[] = [];
    for (const row of listing) {
      const tab = row.indexOf("\t");
      if (tab < 0) continue;
      const [, type, oid] = row.slice(0, tab).split(" ");
      // A gitlink (a nested repository's commit) holds no blob.
      if (type === "blob" && oid) listed.push({ path: row.slice(tab + 1), oid });
    }
    return await weigh(gitDir, listed);
  } catch {
    return null;
  }
}

/** What the change from `base` (a commit) to `tree` would weigh: the blobs that are new or different. Null when it cannot be told. */
export async function measureChange(gitDir: string, base: string, tree: string): Promise<TreeMeasure | null> {
  try {
    const raw = (await git(gitDir, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", base + "^{tree}", tree])).toString("utf8").split("\u0000");
    const listed: Listed[] = [];
    let i = 0;
    while (i < raw.length) {
      // ":<old mode> <new mode> <old id> <new id> <status>" and then the path.
      const meta = raw[i]!;
      if (!meta.startsWith(":")) {
        i++;
        continue;
      }
      const path = raw[i + 1];
      i += 2;
      const [, newMode, , newId, status] = meta.slice(1).split(" ");
      if (path === undefined || status === "D" || newMode === "160000" || !newId || /^0+$/.test(newId)) continue;
      listed.push({ path, oid: newId });
    }
    return await weigh(gitDir, listed);
  } catch {
    return null;
  }
}

/** The files (blobs and nested repositories) a tree holds, or null when it cannot be told. */
export async function listFiles(gitDir: string, tree: string): Promise<string[] | null> {
  try {
    return (await git(gitDir, ["ls-tree", "-r", "--name-only", "-z", tree])).toString("utf8").split("\u0000").filter((p) => p !== "");
  } catch {
    return null;
  }
}

/** How many files (blobs) a tree holds, or null when it cannot be told. */
export async function countFiles(gitDir: string, tree: string): Promise<number | null> {
  return (await listFiles(gitDir, tree))?.length ?? null;
}

/**
 * The files (and nested repositories) that `base` (a commit) holds and `tree` does not, or null when it cannot be told. A file whose content is in the
 * new tree under another path is not lost, it moved: each deleted blob is matched with one added or changed blob of the same id (so a renamed tree
 * loses nothing, and 300 deleted files of which one is added again lose 299).
 */
export async function lostFiles(gitDir: string, base: string, tree: string): Promise<string[] | null> {
  try {
    const raw = (await git(gitDir, ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", base + "^{tree}", tree])).toString("utf8").split("\u0000");
    const deleted: Array<{ path: string; id: string }> = [];
    const arrived = new Map<string, number>();
    for (let i = 0; i + 1 < raw.length; i += 2) {
      // ":<old mode> <new mode> <old id> <new id> <status>" and then the path.
      const meta = raw[i]!;
      if (!meta.startsWith(":")) {
        i--;
        continue;
      }
      const [, , oldId, newId, status] = meta.slice(1).split(" ");
      const path = raw[i + 1]!;
      if (status === "D") deleted.push({ path, id: oldId! });
      else if (newId && !/^0+$/.test(newId)) arrived.set(newId, (arrived.get(newId) ?? 0) + 1);
    }
    const lost: string[] = [];
    for (const d of deleted) {
      const left = arrived.get(d.id) ?? 0;
      if (left > 0) arrived.set(d.id, left - 1);
      else lost.push(d.path);
    }
    return lost;
  } catch {
    return null;
  }
}

interface Node {
  bytes: number;
  children: Map<string, Node>;
}

/** The deepest a dominated chain is followed, so that a path is one a person can read at a glance. */
const NAME_DEPTH = 3;
/** A directory that holds this share of its parent is "the" content of it; a directory that holds this share of the parent is a part of a split. */
const DOMINANT = 0.9;
const MAJOR = 0.2;
/** What is not worth naming: less than this share of the whole. */
const NEGLIGIBLE = 0.01;

/**
 * The places that hold most of the bytes, largest first.
 *
 * A directory that holds nearly all of its parent is followed down (up to three names deep: `tools/app-a/target`
 * says more than `tools`); a directory split between several is named by its parts; the rest is not named.
 */
export function topDirectories(entries: readonly DirSize[], limit = 5): DirSize[] {
  const root: Node = { bytes: 0, children: new Map() };
  for (const e of entries) {
    if (e.bytes <= 0) continue;
    root.bytes += e.bytes;
    let node = root;
    for (const part of e.path.split("/")) {
      let next = node.children.get(part);
      if (!next) {
        next = { bytes: 0, children: new Map() };
        node.children.set(part, next);
      }
      next.bytes += e.bytes;
      node = next;
    }
  }
  if (root.bytes === 0) return [];
  const out: DirSize[] = [];
  const pick = (node: Node, path: string, depth: number): void => {
    if (node.children.size === 0) {
      out.push({ path, bytes: node.bytes });
      return;
    }
    const kids = [...node.children.entries()].sort((a, b) => b[1].bytes - a[1].bytes || (a[0] < b[0] ? -1 : 1));
    const [name, big] = kids[0]!;
    const join = (n: string): string => (path === "" ? n : path + "/" + n);
    if (big.bytes >= node.bytes * DOMINANT && depth < NAME_DEPTH) {
      pick(big, join(name), depth + 1);
      return;
    }
    const major = kids.filter(([, k]) => k.bytes >= node.bytes * MAJOR);
    // A directory split between several files is named itself (the files are what is in it); one split between folders, by the folders.
    if (major.length >= 2 && depth < 6 && !major.every(([, k]) => k.children.size === 0)) {
      for (const [n, k] of major) pick(k, join(n), depth + 1);
      return;
    }
    out.push({ path: path === "" ? "." : path, bytes: node.bytes });
  };
  pick(root, "", 0);
  return out
    .filter((d) => d.bytes >= root.bytes * NEGLIGIBLE)
    .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1))
    .slice(0, limit);
}

/** A size for people: `1.24 GiB`, `512 MiB`, `40 KiB`. */
export function formatBytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  let text = String(Math.round(value));
  if (i > 0 && value < 100) {
    text = value.toFixed(value >= 10 ? 1 : 2);
    if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  }
  return text + " " + units[i];
}

/** The directories as one line: `tools/app-a/target 604 MiB, app-b/target 591 MiB`. */
export function describeDirs(dirs: readonly DirSize[]): string {
  return dirs.map((d) => (d.path === "." ? "(spread over the whole tree)" : d.path) + " " + formatBytes(d.bytes)).join(", ");
}
