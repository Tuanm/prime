// The size of a snapshot, read from the object store before its packs are built, and where the bytes are.
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describeDirs, formatBytes, measureChange, measureTree, topDirectories } from "../src/fleet-tree-size";
import { snapshot } from "../src/fleet-sync";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const KB = 1024;
const MB = 1024 * KB;

function world(): { work: string; gitDir: string } {
  const root = mkdtempSync(join(tmpdir(), "fleet-size-"));
  roots.push(root);
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  return { work, gitDir: join(root, "meta") };
}

function put(work: string, rel: string, bytes: number): void {
  const file = join(work, rel);
  mkdirSync(dirname(file), { recursive: true });
  // Incompressible, so that the stored size is about the size of the file.
  writeFileSync(file, randomBytes(bytes));
}

describe("the directories that hold most of a tree", () => {
  test("★ a chain that holds nearly everything is followed down, and a split directory is named by its parts", () => {
    // The shape of the tree that stopped a fleet: two build directories, each under a plain folder, beside a few small files.
    const entries = [
      { path: "tools/app-a/target/debug/a.rlib", bytes: 400 * MB },
      { path: "tools/app-a/target/debug/b.rlib", bytes: 204 * MB },
      { path: "app-b/target/debug/c.rlib", bytes: 591 * MB },
      { path: "app-b/build.log", bytes: 10 * KB },
      { path: "notes.md", bytes: 2 * KB },
    ];
    const top = topDirectories(entries);
    expect(top.map((d) => d.path)).toEqual(["tools/app-a/target", "app-b/target/debug"]);
    expect(top[0]!.bytes).toBe(604 * MB);
    expect(top[1]!.bytes).toBe(591 * MB);
  });

  test("the biggest comes first, at most `limit` are named, and what is under 1% is not", () => {
    const entries = [10, 9, 8, 7].map((n, i) => ({ path: "d" + i + "/f", bytes: n * MB }));
    entries.push({ path: "tiny/f", bytes: 1 });
    expect(topDirectories(entries, 3).map((d) => d.path)).toEqual(["d0/f", "d1/f", "d2/f"]);
    expect(topDirectories(entries).map((d) => d.path)).toEqual(["d0/f", "d1/f", "d2/f", "d3/f"]);
    expect(topDirectories([{ path: "a", bytes: 0 }])).toEqual([]);
    expect(topDirectories([])).toEqual([]);
  });

  test("files spread over a tree with no one place in it are said so", () => {
    const entries = Array.from({ length: 30 }, (_, i) => ({ path: "a" + i + "/b" + i + "/f", bytes: MB }));
    expect(topDirectories(entries)).toEqual([{ path: ".", bytes: 30 * MB }]);
    expect(describeDirs([{ path: ".", bytes: 3 * MB }])).toBe("(spread over the whole tree) 3 MiB");
  });

  test("sizes are said for people", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(512 * MB)).toBe("512 MiB");
    expect(formatBytes(1.24 * 1024 * MB)).toBe("1.24 GiB");
    expect(formatBytes(43.7 * MB)).toBe("43.7 MiB");
  });
});

describe("measuring a snapshot before it is packed", () => {
  test("★ the whole tree weighs what its blobs are stored at, and names where the bytes are", async () => {
    const { work, gitDir } = world();
    put(work, "src/main.rs", 10 * KB);
    put(work, "cache/blob.bin", 600 * KB);
    put(work, "cache/more.bin", 300 * KB);
    const snap = await snapshot({ work, gitDir, treeOnly: true });
    const m = await measureTree(gitDir, snap.tree);
    expect(m).not.toBeNull();
    expect(m!.files).toBe(3);
    expect(m!.bytes).toBeGreaterThan(900 * KB);
    expect(m!.bytes).toBeLessThan(950 * KB);
    expect(m!.top[0]!.path).toBe("cache");
    // near what a whole-tree pack really is
    const whole = await snapshot({ work, gitDir, wantFull: true });
    expect(Math.abs(whole.pack.length - m!.bytes)).toBeLessThan(40 * KB);
  });

  test("the change weighs only the blobs that are new or different, and nothing for a deletion", async () => {
    const { work, gitDir } = world();
    put(work, "keep.bin", 200 * KB);
    put(work, "gone.bin", 100 * KB);
    const first = await snapshot({ work, gitDir, treeOnly: true });
    expect((await measureChange(gitDir, first.commit, first.tree))!.bytes).toBe(0);
    rmSync(join(work, "gone.bin"));
    put(work, "new/blob.bin", 50 * KB);
    const second = await snapshot({ work, gitDir, treeOnly: true, base: first.commit });
    const m = await measureChange(gitDir, first.commit, second.tree);
    expect(m!.files).toBe(1);
    expect(m!.bytes).toBeGreaterThan(50 * KB);
    expect(m!.bytes).toBeLessThan(55 * KB);
    expect(m!.top.map((d) => d.path)).toEqual(["new/blob.bin"]);
  });

  test("the same content under two names is stored, and counted, once", async () => {
    const { work, gitDir } = world();
    const body = randomBytes(100 * KB);
    mkdirSync(join(work, "a"));
    mkdirSync(join(work, "b"));
    writeFileSync(join(work, "a", "x"), body);
    writeFileSync(join(work, "b", "y"), body);
    const snap = await snapshot({ work, gitDir, treeOnly: true });
    const m = await measureTree(gitDir, snap.tree);
    expect(m!.files).toBe(2);
    expect(m!.bytes).toBeLessThan(105 * KB);
  });

  test("a tree or base the store does not have is unknown, not an error", async () => {
    const { work, gitDir } = world();
    put(work, "f", 10);
    await snapshot({ work, gitDir, treeOnly: true });
    expect(await measureTree(gitDir, "1".repeat(40))).toBeNull();
    expect(await measureChange(gitDir, "2".repeat(40), "1".repeat(40))).toBeNull();
  });
});
