// The caller's build steps that a fleet push and a device push share: where a source lands, what an answer makes of a plan, how the entries are
// cut into chunk objects, and the signed manifest that names them. They are pure of the transport: nothing here talks to a gateway, a primary
// or a device, and nothing here holds a push's state.

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

import { PushError } from "../fleet-push-messages.ts";
import type { Collected, LocalEntry, SkippedPath } from "../fleet-push-collect.ts";
import { chunkFile } from "./cdc.ts";
import { encodeChunk, isCompressedExtension, type EncodedChunk, type NamingContext } from "./chunk.ts";
import { sha256Hex, type ManifestDelete, type Plan } from "./format.ts";
import { SMALL_FILE_BYTES, comparePaths, planPacks, readExact, type PackPlan } from "./pack.ts";
import { checkDest } from "./paths.ts";

// ---- the destination ---------------------------------------------------------------------------------------------------------

/** `dest` and the entry name for a source, as `cp` would map them (design §2.6). */
export function destinationOf(
  srcKind: "file" | "dir",
  typed: string,
  srcBase: string,
  platform: NodeJS.Platform = process.platform,
): { dest: string; entry: string | null; alt?: { dest: string } } {
  // A person on Windows writes the destination as the system does: `site\img` is `site/img` (a backslash is never part of a name on the target).
  if (platform === "win32") typed = typed.replace(/\\/g, "/");
  const slash = typed.endsWith("/");
  let d = typed.replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (d === ".") d = "";
  const check = checkDest(d);
  if (!check.ok) throw new PushError("usage", `the destination ${JSON.stringify(typed)} is not a path inside the work dir: ${check.reason}`);
  if (srcKind === "dir") return { dest: d, entry: null };
  if (slash || d === "") return { dest: d, entry: srcBase };
  const at = d.lastIndexOf("/");
  return { dest: at < 0 ? "" : d.slice(0, at), entry: d.slice(at + 1), alt: { dest: d } };
}

// ---- the answer to a plan ----------------------------------------------------------------------------------------------------

export interface KeptPath {
  path: string;
  reason: string;
}

export interface SendEntry {
  entry: LocalEntry;
  ifMatch: string | null;
  action: "add" | "change";
}

export interface Sorted {
  send: SendEntry[];
  deletes: ManifestDelete[];
  kept: KeptPath[];
  keptMore: number;
  protectedDeletes: number;
  unchanged: number;
  skipped: SkippedPath[];
  conflicts: string[];
}

/** The part of a checked plan answer that decides what is sent: the fleet's answer and a device's both have it. */
export interface SortableAnswer {
  verdicts: ReadonlyArray<readonly [index: number, verdict: string, sha: string | null]>;
  deletes: ReadonlyArray<readonly [path: string, sha: string]>;
  kept?: ReadonlyArray<readonly [path: string, reason: string]>;
  keptMore?: number;
}

export interface SortOptions {
  force: boolean;
  /** `--delete`: the answer's deletes are candidates, and the kept paths are said. */
  delete: boolean;
  /** Paths the exclude rules cover (`protectedByRules`): never deleted. */
  byRule: ReadonlySet<string>;
  /** Who answered, for the message of an answer that cannot be right. */
  member: string;
  /** What the other side is called in what is said to the person: "fleet" (the default) or "device". */
  target?: "fleet" | "device";
}

/**
 * What the verdicts of an answer make of the plan: what is sent, what is the same, what is left out and why, and what a mirror deletes. A path
 * that this machine left out of the plan (`collected.protectedPaths`, or an exclude rule in `byRule`) is never deleted: it is not "gone from the
 * source".
 */
export function sortAnswer(plan: Pick<Plan, "dest">, answer: SortableAnswer, entries: LocalEntry[], collected: Pick<Collected, "skipped" | "protectedPaths">, opts: SortOptions): Sorted {
  const { force } = opts;
  const target = opts.target ?? "fleet";
  const send: SendEntry[] = [];
  const skipped: SkippedPath[] = [...collected.skipped];
  const conflicts: string[] = [];
  let unchanged = 0;
  const verdicts = new Map(answer.verdicts.map(([i, v, sha]) => [i, { v, sha }] as const));
  entries.forEach((entry, i) => {
    const { v, sha } = verdicts.get(i)!;
    const shown = (plan.dest === "" ? "" : plan.dest + "/") + entry.path;
    switch (v) {
      case "same":
        unchanged++;
        break;
      case "new":
        send.push({ entry, ifMatch: force ? null : "", action: "add" });
        break;
      case "changed":
        if (sha === null && !force) throw new PushError("unauthenticated", `unauthenticated answer from ${opts.member}: a changed file with no current hash`);
        send.push({ entry, ifMatch: force ? null : sha, action: "change" });
        break;
      case "ignored":
        skipped.push({ path: shown, reason: `ignored by the ${target}` });
        break;
      case "secret":
        skipped.push({ path: shown, reason: `secret: the ${target}'s secret rules` });
        break;
      case "nested-repo":
        skipped.push({ path: shown, reason: "nested repository" });
        break;
      case "invalid":
        skipped.push({ path: shown, reason: `invalid path for the ${target}` });
        break;
      case "type-conflict":
        if (force) send.push({ entry, ifMatch: null, action: "change" });
        else conflicts.push(shown);
        break;
    }
  });
  if (conflicts.length > 0) {
    throw new PushError(
      "type-conflict",
      `${conflicts.length === 1 ? conflicts[0] : conflicts.length + " paths"} exist${conflicts.length === 1 ? "s" : ""} on the ${target} as something of another kind (a file where a directory is, or the reverse)${conflicts.length > 1 ? ": " + conflicts.slice(0, 5).join(", ") : ""}`,
      target === "fleet" ? "Pass --force to replace them (a replaced directory is backed up on the primary's host)." : "Pass --force to replace them.",
    );
  }
  let deletes: ManifestDelete[] = [];
  let protectedDeletes = 0;
  if (opts.delete) {
    // The other side says what is tracked under dest and is not in the plan; the plan holds only what this machine sent. A path this machine left out
    // (excluded, ignored, unreadable, too big ...) is not "gone from the source", so it is not deleted: the signed manifest names the deletes, and
    // these are not among them.
    const guarded = collected.protectedPaths;
    const isProtected = (path: string): boolean => opts.byRule.has(path) || guarded.some((g) => g === "" || path === g || path.startsWith(g + "/"));
    const wanted = answer.deletes.filter(([path]) => !isProtected(path));
    protectedDeletes = answer.deletes.length - wanted.length;
    deletes = wanted.map(([path, sha]) => ({ path, ifMatch: force ? null : sha })).sort((a, b) => comparePaths(a.path, b.path));
  }
  // What a mirror leaves alone because the other side does not track it (it says so; it is not a decision of this machine).
  const keptPrefix = plan.dest === "" ? "" : plan.dest + "/";
  const kept: KeptPath[] = opts.delete ? (answer.kept ?? []).map(([path, reason]) => ({ path: keptPrefix + path, reason })) : [];
  const keptMore = opts.delete ? (answer.keptMore ?? 0) : 0;
  return { send, deletes, kept, keptMore, protectedDeletes, unchanged, skipped, conflicts };
}

// ---- the objects -------------------------------------------------------------------------------------------------------------

/** Where the plain bytes of a chunk came from, so that they can be read again. */
export interface ChunkSource {
  kind: "pack" | "range";
  /** pack: the files in it, in order. range: the file and the byte range. */
  pack?: { index: number; files: Array<{ entry: LocalEntry; offset: number }>; length: number };
  range?: { abs: string; offset: number; length: number };
}

/** `[objectId, offset in the chunk's plain bytes, length]`: a slice of a file's content. */
export type PartRef = [objectId: string, offset: number, length: number];

export interface PlannedObject {
  chunk: EncodedChunk;
  plain: Buffer;
  source: ChunkSource;
}

/**
 * Cut the entries into chunk objects: files under `SMALL_FILE_BYTES` go together in packs, the others are cut by content. Each object is handed to
 * `emit` as it is made (a chunk that two files share is emitted each time it is met: `emit` decides what to do with a repeat) and is awaited, so that
 * a caller can send in batches without the whole source in memory. Returns where each file's content is: its `parts`, in order.
 */
export async function planObjects(
  entries: LocalEntry[],
  secret: NamingContext,
  emit: (object: PlannedObject) => Promise<void>,
): Promise<{ parts: Map<string, PartRef[]>; packPlan: PackPlan }> {
  const parts = new Map<string, PartRef[]>();
  const files = entries.filter((e) => e.kind === "f");
  const small = files.filter((e) => e.size < SMALL_FILE_BYTES);
  const big = files.filter((e) => e.size >= SMALL_FILE_BYTES);
  for (const e of files) parts.set(e.path, []);
  const packPlan = planPacks(small.map((e) => ({ path: e.path, size: e.size })));
  const byPath = new Map(entries.map((e) => [e.path, e]));

  // Small files, in packs.
  const filesOfPack = new Map<number, Array<{ entry: LocalEntry; offset: number }>>();
  for (const pf of packPlan.files) {
    if (pf.parts.length === 0) continue;
    const [index, offset] = pf.parts[0]!;
    const list = filesOfPack.get(index) ?? [];
    list.push({ entry: byPath.get(pf.path)!, offset });
    filesOfPack.set(index, list);
  }
  for (let index = 0; index < packPlan.packs.length; index++) {
    const members = filesOfPack.get(index) ?? [];
    const plain = await readPack(members, packPlan.packs[index]!);
    const chunk = encodeChunk(secret, plain, { compress: true });
    for (const m of members) {
      const list = parts.get(m.entry.path)!;
      list.push([chunk.objectId, m.offset, m.entry.size]);
    }
    await emit({ chunk, plain, source: { kind: "pack", pack: { index, files: members, length: packPlan.packs[index]! } } });
  }
  // Empty files have no parts; a link has none either.
  // Big files, cut by content.
  for (const e of big) {
    const hash = createHash("sha256");
    let offset = 0;
    for await (const piece of chunkFile(e.abs)) {
      hash.update(piece);
      const plain = Buffer.from(piece);
      const chunk = encodeChunk(secret, plain, { compress: !isCompressedExtension(e.path) });
      parts.get(e.path)!.push([chunk.objectId, 0, plain.length]);
      await emit({ chunk, plain, source: { kind: "range", range: { abs: e.abs, offset, length: plain.length } } });
      offset += plain.length;
    }
    if (offset !== e.size || hash.digest("hex") !== e.sha256) throw new PushError("changed", `${e.path} changed while it was being pushed`, "Run the push again.");
  }
  return { parts, packPlan };
}

/** The plain bytes of a pack: its files at their offsets, each checked against the hash it was planned with. */
export async function readPack(members: Array<{ entry: LocalEntry; offset: number }>, length: number): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length);
  for (const m of members) {
    let bytes: Buffer;
    try {
      bytes = await readExact(m.entry.abs, m.entry.size);
    } catch (err) {
      throw new PushError("changed", `${m.entry.path} changed while it was being pushed`, "Run the push again.", { cause: String(err) });
    }
    if (sha256Hex(bytes) !== m.entry.sha256) throw new PushError("changed", `${m.entry.path} changed while it was being pushed`, "Run the push again.");
    data.set(bytes, m.offset);
  }
  return data;
}

/** The plain bytes of a chunk again, from where they came from (to send an object again that the other side could not use). */
export async function readChunkSource(s: ChunkSource): Promise<Buffer> {
  if (s.kind === "pack") return readPack(s.pack!.files, s.pack!.length);
  const r = s.range!;
  const handle = await open(r.abs, "r");
  try {
    const out = Buffer.allocUnsafe(r.length);
    let got = 0;
    while (got < r.length) {
      const { bytesRead } = await handle.read(out, got, r.length - got, r.offset + got);
      if (bytesRead === 0) throw new PushError("changed", `${r.abs} changed while it was being pushed`, "Run the push again.");
      got += bytesRead;
    }
    return out;
  } finally {
    await handle.close();
  }
}
