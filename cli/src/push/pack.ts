// Small files travel in shared packs, not as chunks of their own and not through content-defined chunking.
//
// Files below SMALL_FILE_BYTES (256 KiB) are taken in ascending order of the UTF-8 bytes of their dest-relative path and appended
// to the current pack. A new pack starts once the current one has reached PACK_BYTES (2 MiB). A file is never split: its `parts`
// is one `[pack, offset, length]` (or none, for an empty file). A pack is therefore at most PACK_BYTES + SMALL_FILE_BYTES - 1,
// well inside the 8 MiB a chunk may be. Packs are unique to a push, so no dedup between pushes is claimed for them.

import { open } from "node:fs/promises";

export const SMALL_FILE_BYTES = 256 * 1024;
export const PACK_BYTES = 2 * 1024 * 1024;

export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PackError";
  }
}

export interface SmallFile {
  /** Dest-relative path: the sort key, and what `read` is asked for. */
  path: string;
  size: number;
}

/** Where a file's bytes are: a pack (by its index in this plan) and the range in it. `parts` is the manifest's form: one part, or none for an empty file. */
export interface PackedFile {
  path: string;
  size: number;
  parts: Array<[pack: number, offset: number, length: number]>;
}

export interface PackPlan {
  files: PackedFile[];
  /** The byte length of each pack, by index. */
  packs: number[];
}

/** Compare paths as UTF-8 bytes (not as UTF-16 code units, which order some characters differently). */
export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function planPacks(files: readonly SmallFile[]): PackPlan {
  const sorted = [...files].sort((a, b) => comparePaths(a.path, b.path));
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i]!;
    if (!Number.isSafeInteger(f.size) || f.size < 0 || f.size >= SMALL_FILE_BYTES) throw new PackError(`${f.path}: not a small file (${f.size} bytes)`);
    if (i > 0 && sorted[i - 1]!.path === f.path) throw new PackError(`${f.path}: listed twice`);
  }
  const placed: PackedFile[] = [];
  const packs: number[] = [];
  let current = -1;
  let used = 0;
  for (const f of sorted) {
    if (f.size === 0) {
      placed.push({ path: f.path, size: 0, parts: [] });
      continue;
    }
    if (current < 0 || used >= PACK_BYTES) {
      current = packs.length;
      packs.push(0);
      used = 0;
    }
    placed.push({ path: f.path, size: f.size, parts: [[current, used, f.size]] });
    used += f.size;
    packs[current] = used;
  }
  return { files: placed, packs };
}

/** Read exactly `size` bytes of a file; a file that grew or shrank since it was listed is an error (the push never sends a torn file). */
export async function readExact(path: string, size: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const out = Buffer.allocUnsafe(size);
    let got = 0;
    while (got < size) {
      const { bytesRead } = await handle.read(out, got, size - got, got);
      if (bytesRead === 0) throw new PackError(`${path}: shorter than the ${size} bytes listed (it changed during the push)`);
      got += bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, size);
    if (extra.bytesRead > 0) throw new PackError(`${path}: longer than the ${size} bytes listed (it changed during the push)`);
    return out;
  } finally {
    await handle.close();
  }
}

export interface BuiltPack {
  index: number;
  data: Buffer;
}

/**
 * Build the packs of a plan one at a time, in order, holding one pack (about 2 MiB) at once. `read(path, size)` returns a file's bytes
 * and must return exactly `size` of them.
 */
export async function* buildPacks(plan: PackPlan, read: (path: string, size: number) => Promise<Uint8Array>): AsyncGenerator<BuiltPack> {
  const byPack: PackedFile[][] = plan.packs.map(() => []);
  for (const f of plan.files) if (f.parts.length > 0) byPack[f.parts[0]![0]]!.push(f);
  for (let index = 0; index < plan.packs.length; index++) {
    const data = Buffer.allocUnsafe(plan.packs[index]!);
    for (const f of byPack[index]!) {
      const [, offset, length] = f.parts[0]!;
      const bytes = await read(f.path, f.size);
      if (bytes.length !== length) throw new PackError(`${f.path}: read ${bytes.length} bytes, expected ${length}`);
      data.set(bytes, offset);
    }
    yield { index, data };
  }
}
