import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPacks, comparePaths, PACK_BYTES, PackError, planPacks, readExact, SMALL_FILE_BYTES, type SmallFile } from "../src/push/pack.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("small-file packs", () => {
  test("files are ordered by the UTF-8 bytes of their path, not by UTF-16 code units", () => {
    // U+FF5E sorts before U+1F600 in UTF-8, after it in UTF-16
    const a = "\uff5e.txt";
    const b = "\u{1f600}.txt";
    expect([a, b].sort()[0]).toBe(b);
    expect(comparePaths(a, b)).toBeLessThan(0);
    const plan = planPacks([
      { path: b, size: 10 },
      { path: "z", size: 10 },
      { path: a, size: 10 },
      { path: "a/b", size: 10 },
      { path: "A", size: 10 },
    ]);
    expect(plan.files.map((f) => f.path)).toEqual(["A", "a/b", "z", a, b]);
  });

  test("deterministic: the same files in any order give the same plan", () => {
    const files: SmallFile[] = Array.from({ length: 200 }, (_, i) => ({ path: `d${i % 7}/f${i}.txt`, size: 1000 + ((i * 7919) % 200_000) }));
    const a = planPacks(files);
    const b = planPacks([...files].reverse());
    expect(b).toEqual(a);
  });

  test("a file is never split; a new pack starts once the current is at least 2 MiB", () => {
    const files: SmallFile[] = Array.from({ length: 60 }, (_, i) => ({ path: `f${String(i).padStart(3, "0")}`, size: 200_000 }));
    const plan = planPacks(files);
    for (const f of plan.files) expect(f.parts.length).toBe(1);
    // 200_000 * 11 = 2.2 MB >= 2 MiB (2_097_152) after 11 files; the 11th file crosses the line, the 12th starts pack 1
    expect(plan.files[10]!.parts[0]![0]).toBe(0);
    expect(plan.files[11]!.parts[0]![0]).toBe(1);
    expect(plan.packs[0]).toBe(2_200_000);
    for (const [i, len] of plan.packs.entries()) {
      if (i < plan.packs.length - 1) expect(len).toBeGreaterThanOrEqual(PACK_BYTES);
      expect(len).toBeLessThan(PACK_BYTES + SMALL_FILE_BYTES);
    }
    // ranges tile each pack exactly
    const byPack = new Map<number, Array<[number, number]>>();
    for (const f of plan.files) {
      const [p, off, len] = f.parts[0]!;
      byPack.set(p, [...(byPack.get(p) ?? []), [off, len]]);
    }
    for (const [p, ranges] of byPack) {
      let at = 0;
      for (const [off, len] of ranges) {
        expect(off).toBe(at);
        at += len;
      }
      expect(at).toBe(plan.packs[p]!);
    }
  });

  test("empty files take no space and have no parts; a lone file makes one pack", () => {
    const plan = planPacks([
      { path: "empty", size: 0 },
      { path: "one", size: 5 },
    ]);
    expect(plan.files.find((f) => f.path === "empty")!.parts).toEqual([]);
    expect(plan.packs).toEqual([5]);
    expect(planPacks([{ path: "e", size: 0 }]).packs).toEqual([]);
    expect(planPacks([])).toEqual({ files: [], packs: [] });
  });

  test("a file that is not small, or a path listed twice, is refused", () => {
    expect(() => planPacks([{ path: "big", size: SMALL_FILE_BYTES }])).toThrow(PackError);
    expect(() => planPacks([{ path: "neg", size: -1 }])).toThrow(PackError);
    expect(() => planPacks([{ path: "d", size: 1 }, { path: "d", size: 2 }])).toThrow(PackError);
    expect(planPacks([{ path: "ok", size: SMALL_FILE_BYTES - 1 }]).packs).toEqual([SMALL_FILE_BYTES - 1]);
  });

  test("building packs puts every file's bytes at its range, one pack at a time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "push-pack-"));
    dirs.push(dir);
    const files: SmallFile[] = [];
    const contents = new Map<string, Buffer>();
    for (let i = 0; i < 40; i++) {
      const size = 1 + ((i * 104729) % 150_000);
      const path = `f${String(i).padStart(2, "0")}.bin`;
      const bytes = Buffer.alloc(size, i + 1);
      writeFileSync(join(dir, path), bytes);
      files.push({ path, size });
      contents.set(path, bytes);
    }
    const plan = planPacks(files);
    const packs: Buffer[] = [];
    for await (const p of buildPacks(plan, (path, size) => readExact(join(dir, path), size))) {
      expect(p.index).toBe(packs.length);
      packs.push(p.data);
    }
    expect(packs.length).toBe(plan.packs.length);
    for (const f of plan.files) {
      const [p, off, len] = f.parts[0]!;
      expect(packs[p]!.subarray(off, off + len).equals(contents.get(f.path)!)).toBe(true);
    }
  });

  test("a file that changed length since it was listed is refused, not packed torn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "push-pack-"));
    dirs.push(dir);
    writeFileSync(join(dir, "f"), "0123456789");
    await expect(readExact(join(dir, "f"), 5)).rejects.toThrow(/longer/);
    await expect(readExact(join(dir, "f"), 20)).rejects.toThrow(/shorter/);
    expect((await readExact(join(dir, "f"), 10)).toString()).toBe("0123456789");
    const plan = planPacks([{ path: "f", size: 10 }]);
    await expect((async () => { for await (const _ of buildPacks(plan, async () => Buffer.alloc(3))) void _; })()).rejects.toThrow(PackError);
  });
});
