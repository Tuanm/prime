import { afterAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawPublicKey } from "../src/caller-key.ts";
import { collect, type LocalEntry } from "../src/fleet-push-collect.ts";
import { PushError } from "../src/fleet-push-messages.ts";
import {
  buildManifest,
  checkLimits,
  localEntries,
  mib,
  type BuildManifestInput,
  destinationOf,
  planObjects,
  readChunkSource,
  sortAnswer,
  type PlannedObject,
  type SortableAnswer,
  type SortOptions,
} from "../src/push/build.ts";
import { decodeChunk, isCompressedExtension, type NamingContext } from "../src/push/chunk.ts";
import { LIMITS, ZERO_ROSTER_HASH, openManifestDoc, type PushScope } from "../src/push/format.ts";
import { SMALL_FILE_BYTES } from "../src/push/pack.ts";
import { tryLink } from "./helpers/push-caller-world.ts";

const dirs: string[] = [];
/** Whether this machine lets the test make a symbolic link (a Windows account without the right cannot). */
const CAN_LINK = ((): boolean => {
  const d = mkdtempSync(join(tmpdir(), "push-build-probe-"));
  try {
    writeFileSync(join(d, "t"), "x");
    return tryLink("t", join(d, "l"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "push-build-"));
  dirs.push(d);
  return d;
}

const sha = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");

function seeded(seed: number, n: number): Buffer {
  const out = Buffer.allocUnsafe(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

/** The entries of a real directory, as the caller collects them. */
async function entriesOf(files: Record<string, string | Buffer>, links: Record<string, string> = {}): Promise<{ src: string; entries: LocalEntry[] }> {
  const src = tmp();
  for (const [rel, data] of Object.entries(files)) {
    const abs = join(src, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, data);
  }
  if (CAN_LINK) for (const [rel, target] of Object.entries(links)) tryLink(target, join(src, rel));
  const collected = await collect({ src, fileBytes: LIMITS.fileBytes, ignored: async () => new Set() });
  return { src, entries: collected.entries };
}

const entry = (path: string, over: Partial<LocalEntry> = {}): LocalEntry => ({ path, abs: "/nowhere/" + path, kind: "f", mode: 0o644 as LocalEntry["mode"], size: 1, sha256: sha(path), target: null, mtimeMs: 0, ...over });

// ---- destinationOf ---------------------------------------------------------------------------------------------------------

describe("destinationOf", () => {
  test("a directory source goes to the destination, as typed or cleaned", () => {
    const cases: Array<[string, string]> = [
      ["", ""],
      [".", ""],
      ["./", ""],
      ["/", ""],
      ["site", "site"],
      ["site/", "site"],
      ["/site/img/", "site/img"],
      ["./././site", "site"],
    ];
    for (const [typed, dest] of cases) expect(destinationOf("dir", typed, "")).toEqual({ dest, entry: null });
  });

  test("a file source: an empty or slash-ended destination is a directory for the file's own name", () => {
    expect(destinationOf("file", "", "a.txt")).toEqual({ dest: "", entry: "a.txt" });
    expect(destinationOf("file", ".", "a.txt")).toEqual({ dest: "", entry: "a.txt" });
    expect(destinationOf("file", "docs/", "a.txt")).toEqual({ dest: "docs", entry: "a.txt" });
  });

  test("a file source: a destination without a trailing slash names the file, and offers the directory reading as the alternative", () => {
    expect(destinationOf("file", "renamed.txt", "a.txt")).toEqual({ dest: "", entry: "renamed.txt", alt: { dest: "renamed.txt" } });
    expect(destinationOf("file", "docs/renamed.txt", "a.txt")).toEqual({ dest: "docs", entry: "renamed.txt", alt: { dest: "docs/renamed.txt" } });
    expect(destinationOf("file", "/docs/x/y", "a.txt")).toEqual({ dest: "docs/x", entry: "y", alt: { dest: "docs/x/y" } });
  });

  test("a destination outside the root is a usage error", () => {
    for (const typed of ["../x", "a/../../x", "a/.git", ".git/x"]) {
      expect(() => destinationOf("dir", typed, "")).toThrow(PushError);
      try {
        destinationOf("dir", typed, "");
      } catch (err) {
        expect((err as PushError).code).toBe("usage");
      }
    }
  });

  test("on Windows a backslash separates; elsewhere it is not a separator", () => {
    expect(destinationOf("dir", "site\\img", "", "win32")).toEqual({ dest: "site/img", entry: null });
    expect(destinationOf("file", "site\\img\\", "a", "win32")).toEqual({ dest: "site/img", entry: "a" });
    expect(() => destinationOf("dir", "site\\img", "", "linux")).toThrow(/backslash/);
  });
});

// ---- localEntries and checkLimits ------------------------------------------------------------------------------------------

describe("localEntries", () => {
  const dirC = { srcKind: "dir", entries: [entry("a/b.txt")] } as never;
  const fileC = { srcKind: "file", entries: [entry("a.txt")] } as never;
  test("a single file takes the name it is given; a directory's entries are as collected", () => {
    expect(localEntries(fileC, "renamed.txt").map((e) => e.path)).toEqual(["renamed.txt"]);
    expect(localEntries(fileC, null).map((e) => e.path)).toEqual(["a.txt"]);
    expect(localEntries(dirC, "ignored").map((e) => e.path)).toEqual(["a/b.txt"]);
  });
});

describe("checkLimits", () => {
  const es = [entry("a", { size: 10 }), entry("b", { size: 20 })];
  test("within the smaller of the other side's limits and the format's, nothing is said", () => {
    expect(() => checkLimits(es, { files: 2, bytes: 30 })).not.toThrow();
  });
  test("too many files, or too many bytes, is limits, naming the number", () => {
    for (const [limits, text] of [[{ files: 1, bytes: 1e9 }, "2 files is more than a push may hold (1)"], [{ files: 9, bytes: 29 }, "is more than a push may hold"]] as const) {
      try {
        checkLimits(es, limits);
        throw new Error("unreachable");
      } catch (err) {
        expect((err as PushError).code).toBe("limits");
        expect((err as PushError).message).toContain(text);
      }
    }
  });
  test("the format's own limits cap what the other side says", () => {
    expect(() => checkLimits(es, { files: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER })).not.toThrow();
    const many = Array.from({ length: LIMITS.entries + 1 }, (_, i) => entry(`f${i}`));
    expect(() => checkLimits(many, { files: Number.MAX_SAFE_INTEGER, bytes: Number.MAX_SAFE_INTEGER })).toThrow(PushError);
    expect(() => checkLimits([entry("big", { size: LIMITS.bytes + 1 })], { files: 9, bytes: Number.MAX_SAFE_INTEGER })).toThrow(/more than a push may hold/);
  });
  test("mib is one decimal", () => {
    expect(mib(1024 * 1024 * 1.25)).toBe("1.3 MiB");
  });
});

// ---- sortAnswer ------------------------------------------------------------------------------------------------------------

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const opts = (over: Partial<SortOptions> = {}): SortOptions => ({ force: false, delete: false, byRule: new Set(), member: "acme-1", ...over });
const plan = { dest: "site" };
const none = { skipped: [], protectedPaths: [] as string[] };

describe("sortAnswer: verdicts", () => {
  const entries = ["new", "same", "changed", "ignored", "secret", "nested", "invalid"].map((n) => entry(n));
  const answer: SortableAnswer = {
    verdicts: [
      [0, "new", null],
      [1, "same", SHA_A],
      [2, "changed", SHA_B],
      [3, "ignored", null],
      [4, "secret", null],
      [5, "nested-repo", null],
      [6, "invalid", null],
    ],
    deletes: [],
  };

  test("new and changed are sent with their conditions; same is counted; the rest are skipped with a reason and the shown path", () => {
    const s = sortAnswer(plan, answer, entries, none, opts());
    expect(s.send.map((x) => [x.entry.path, x.ifMatch, x.action])).toEqual([
      ["new", "", "add"],
      ["changed", SHA_B, "change"],
    ]);
    expect(s.unchanged).toBe(1);
    expect(s.skipped).toEqual([
      { path: "site/ignored", reason: "ignored by the fleet" },
      { path: "site/secret", reason: "secret: the fleet's secret rules" },
      { path: "site/nested", reason: "nested repository" },
      { path: "site/invalid", reason: "invalid path for the fleet" },
    ]);
    expect(s.deletes).toEqual([]);
    expect(s.tooLarge).toBe(0);
  });

  test("with an empty dest the shown path has no prefix, and a device's answer says device", () => {
    const s = sortAnswer({ dest: "" }, answer, entries, none, opts({ target: "device" }));
    expect(s.skipped[0]).toEqual({ path: "ignored", reason: "ignored by the device" });
    expect(s.skipped[1]!.reason).toBe("secret: the device's secret rules");
  });

  test("force sends new and changed without a condition, and a changed file needs no hash", () => {
    const s = sortAnswer(plan, { verdicts: [[0, "new", null], [1, "changed", null]], deletes: [] }, entries.slice(0, 2), none, opts({ force: true }));
    expect(s.send.map((x) => x.ifMatch)).toEqual([null, null]);
  });

  test("a verdict that is not handled is refused, not dropped", () => {
    expect(() => sortAnswer(plan, { verdicts: [[0, "bogus" as never, null]], deletes: [] }, [entry("x")], none, opts())).toThrow(/unauthenticated answer from acme-1: unknown verdict "bogus"/);
  });

  test("a changed file with no current hash is an unauthenticated answer, naming the member", () => {
    expect(() => sortAnswer(plan, { verdicts: [[0, "changed", null]], deletes: [] }, [entry("x")], none, opts())).toThrow(/unauthenticated answer from acme-1: a changed file with no current hash/);
  });

  test("the skipped paths of the collection come first", () => {
    const s = sortAnswer(plan, { verdicts: [[0, "ignored", null]], deletes: [] }, [entry("x")], { skipped: [{ path: ".env", reason: "secret" }], protectedPaths: [] }, opts());
    expect(s.skipped.map((x) => x.path)).toEqual([".env", "site/x"]);
  });

  test("a type conflict is refused, and with force it is replaced", () => {
    const one: SortableAnswer = { verdicts: [[0, "type-conflict", null]], deletes: [] };
    let err: unknown;
    try {
      sortAnswer(plan, one, [entry("x")], none, opts());
    } catch (e) {
      err = e;
    }
    expect((err as PushError).code).toBe("type-conflict");
    expect((err as PushError).message).toContain("site/x exists on the fleet");
    expect((err as PushError).hint).toContain("backed up on the primary's host");
    const forced = sortAnswer(plan, one, [entry("x")], none, opts({ force: true }));
    expect(forced.send.map((x) => [x.ifMatch, x.action])).toEqual([[null, "change"]]);
    // A device has no backup to promise.
    try {
      sortAnswer(plan, one, [entry("x")], none, opts({ target: "device" }));
    } catch (e) {
      err = e;
    }
    expect((err as PushError).message).toContain("on the device");
    expect((err as PushError).hint).toBe("Pass --force to replace them.");
  });

  test("many type conflicts are counted and the first five named", () => {
    const es = Array.from({ length: 7 }, (_, i) => entry(`d${i}`));
    const verdicts = es.map((_, i) => [i, "type-conflict", null] as const);
    try {
      sortAnswer(plan, { verdicts, deletes: [] }, es, none, opts());
      throw new Error("unreachable");
    } catch (e) {
      expect((e as PushError).message).toContain("7 paths exist on the fleet");
      expect((e as PushError).message).toContain("site/d0, site/d1, site/d2, site/d3, site/d4");
      expect((e as PushError).message).not.toContain("site/d5");
    }
  });

  test("a device's limits verdict is refused with the paths, and with force it is written over without a condition", () => {
    const es = [entry("big"), entry("ok")];
    const ans: SortableAnswer = { verdicts: [[0, "limits", null], [1, "new", null]], deletes: [] };
    let err: unknown;
    try {
      sortAnswer(plan, ans, es, none, opts({ target: "device" }));
    } catch (e) {
      err = e;
    }
    expect((err as PushError).code).toBe("limits");
    expect((err as PushError).message).toBe("site/big on the device is too large to compare");
    const forced = sortAnswer(plan, ans, es, none, opts({ target: "device", force: true }));
    expect(forced.send.map((x) => [x.entry.path, x.ifMatch, x.action])).toEqual([
      ["big", null, "change"],
      ["ok", null, "add"],
    ]);
  });
});

describe("sortAnswer: deletes", () => {
  const empty: SortableAnswer["verdicts"] = [];
  const cands: SortableAnswer["deletes"] = [
    ["old.txt", SHA_A],
    ["keep/a.txt", SHA_B],
    ["keep/deep/b.txt", SHA_B],
    ["rule.txt", SHA_A],
    ["zeta.txt", SHA_A],
    ["Alpha.txt", SHA_A],
  ];

  test("without --delete nothing is deleted and nothing is kept", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: cands, kept: [["u", "kept-untracked"]], keptMore: 3 }, [], none, opts());
    expect(s.deletes).toEqual([]);
    expect(s.protectedDeletes).toBe(0);
    expect(s.kept).toEqual([]);
    expect(s.keptMore).toBe(0);
  });

  test("--delete drops protectedPaths ∪ byRule, counts them, and sorts the rest by UTF-8 bytes with the hash as the condition", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: cands }, [], { skipped: [], protectedPaths: ["keep"] }, opts({ delete: true, byRule: new Set(["rule.txt"]) }));
    expect(s.deletes).toEqual([
      { path: "Alpha.txt", ifMatch: SHA_A },
      { path: "old.txt", ifMatch: SHA_A },
      { path: "zeta.txt", ifMatch: SHA_A },
    ]);
    expect(s.protectedDeletes).toBe(3);
  });

  test("a protected path covers itself and what is under it, not a sibling that shares a prefix", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: [["keep", SHA_A], ["keep/x", SHA_A], ["keeper", SHA_A]] }, [], { skipped: [], protectedPaths: ["keep"] }, opts({ delete: true }));
    expect(s.deletes.map((d) => d.path)).toEqual(["keeper"]);
    expect(s.protectedDeletes).toBe(2);
  });

  test("the empty protected path means the whole source was left out: nothing is deleted", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: cands }, [], { skipped: [], protectedPaths: [""] }, opts({ delete: true }));
    expect(s.deletes).toEqual([]);
    expect(s.protectedDeletes).toBe(cands.length);
  });

  test("byRule alone protects; protectedPaths alone protects", () => {
    const d: SortableAnswer["deletes"] = [["a", SHA_A], ["b", SHA_A]];
    expect(sortAnswer(plan, { verdicts: empty, deletes: d }, [], none, opts({ delete: true, byRule: new Set(["a"]) })).deletes.map((x) => x.path)).toEqual(["b"]);
    expect(sortAnswer(plan, { verdicts: empty, deletes: d }, [], { skipped: [], protectedPaths: ["b"] }, opts({ delete: true })).deletes.map((x) => x.path)).toEqual(["a"]);
  });

  test("force deletes without a condition", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: [["a", SHA_A]] }, [], none, opts({ delete: true, force: true }));
    expect(s.deletes).toEqual([{ path: "a", ifMatch: null }]);
  });

  test("a candidate with no hash is kept and counted unless the push is forced", () => {
    const d: SortableAnswer["deletes"] = [["huge.bin", null], ["a", SHA_A]];
    const s = sortAnswer(plan, { verdicts: empty, deletes: d }, [], none, opts({ delete: true }));
    expect(s.deletes).toEqual([{ path: "a", ifMatch: SHA_A }]);
    expect(s.tooLarge).toBe(1);
    const f = sortAnswer(plan, { verdicts: empty, deletes: d }, [], none, opts({ delete: true, force: true }));
    expect(f.deletes).toEqual([{ path: "a", ifMatch: null }, { path: "huge.bin", ifMatch: null }]);
    expect(f.tooLarge).toBe(0);
  });

  test("a protected candidate with no hash is protected, not too large", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: [["huge.bin", null]] }, [], { skipped: [], protectedPaths: ["huge.bin"] }, opts({ delete: true }));
    expect(s.protectedDeletes).toBe(1);
    expect(s.tooLarge).toBe(0);
  });

  test("what the other side keeps is shown under dest, and the overflow count passes", () => {
    const s = sortAnswer(plan, { verdicts: empty, deletes: [], kept: [["u.txt", "kept-untracked"]], keptMore: 4 }, [], none, opts({ delete: true }));
    expect(s.kept).toEqual([{ path: "site/u.txt", reason: "kept-untracked" }]);
    expect(s.keptMore).toBe(4);
    const root = sortAnswer({ dest: "" }, { verdicts: empty, deletes: [], kept: [["u.txt", "kept-untracked"]] }, [], none, opts({ delete: true }));
    expect(root.kept).toEqual([{ path: "u.txt", reason: "kept-untracked" }]);
  });
});

// ---- planObjects -----------------------------------------------------------------------------------------------------------

const secret: NamingContext = { secret: Buffer.alloc(32, 7), fleet: "acme", incarnation: "inc1" };

async function collectObjects(entries: LocalEntry[], ctx = secret): Promise<{ objects: PlannedObject[]; result: Awaited<ReturnType<typeof planObjects>> }> {
  const objects: PlannedObject[] = [];
  const result = await planObjects(entries, ctx, async (o) => {
    objects.push(o);
  });
  return { objects, result };
}

describe("planObjects", () => {
  test("small files share packs in path order; each file's part points into a pack at its offset; empty files and links have no parts", async () => {
    const { entries } = await entriesOf({ "b.txt": "bbb", "a.txt": "aaaa", "d/c.txt": "cc", "empty.txt": "" }, { "ln": "a.txt" });
    const { objects, result } = await collectObjects(entries);
    expect(objects.length).toBe(1);
    expect(objects[0]!.source.kind).toBe("pack");
    expect(result.packPlan.packs).toEqual([9]);
    expect(objects[0]!.plain.toString()).toBe("aaaabbbcc");
    const id = objects[0]!.chunk.objectId;
    expect(result.parts.get("a.txt")).toEqual([[id, 0, 4]]);
    expect(result.parts.get("b.txt")).toEqual([[id, 4, 3]]);
    expect(result.parts.get("d/c.txt")).toEqual([[id, 7, 2]]);
    expect(result.parts.get("empty.txt")).toEqual([]);
    if (CAN_LINK) expect(result.parts.has("ln")).toBe(false);
    // The chunk is a real one: it opens under the same naming context.
    const c = objects[0]!.chunk;
    const opened = decodeChunk({ object: c.object, objectId: id, codec: c.codec, chunkKey: c.chunkKey, plainLen: c.plainLen, plainSha256: c.plainSha256, cipherSha256: c.cipherSha256 });
    expect(opened.toString()).toBe("aaaabbbcc");
  });

  test("a big file is cut by content: the parts cover it in order and the chunks join to its bytes", async () => {
    const data = seeded(11, 5 * 1024 * 1024 + 123);
    expect(data.length).toBeGreaterThan(SMALL_FILE_BYTES);
    const { entries } = await entriesOf({ "big.bin": data, "small.txt": "hi" });
    const { objects, result } = await collectObjects(entries);
    const parts = result.parts.get("big.bin")!;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(([, offset]) => offset === 0)).toBe(true);
    expect(parts.reduce((n, p) => n + p[2], 0)).toBe(data.length);
    const byId = new Map(objects.map((o) => [o.chunk.objectId, o]));
    const joined = Buffer.concat(parts.map(([id]) => byId.get(id)!.plain));
    expect(joined.equals(data)).toBe(true);
    // One pack for the small file, then the file's own chunks.
    expect(objects[0]!.source.kind).toBe("pack");
    expect(objects.slice(1).every((o) => o.source.kind === "range")).toBe(true);
  });

  test("packs are compressed when that helps; a big file is compressed unless its extension says it already is", async () => {
    const text = (n: number): Buffer => Buffer.from("the same line again and again\n".repeat(n));
    const packed = await collectObjects((await entriesOf({ "a.txt": text(2000) })).entries);
    expect(packed.objects[0]!.source.kind).toBe("pack");
    expect(packed.objects[0]!.chunk.codec).not.toBe("raw");
    expect(packed.objects[0]!.chunk.object.length).toBeLessThan(text(2000).length);
    const big = text(20_000);
    expect(big.length).toBeGreaterThan(SMALL_FILE_BYTES);
    expect(isCompressedExtension("x.zip")).toBe(true);
    expect(isCompressedExtension("x.bin")).toBe(false);
    const plainExt = await collectObjects((await entriesOf({ "x.bin": big })).entries);
    const zipExt = await collectObjects((await entriesOf({ "x.zip": big })).entries);
    expect(plainExt.objects.every((o) => o.source.kind === "range" && o.chunk.codec !== "raw")).toBe(true);
    expect(zipExt.objects.every((o) => o.source.kind === "range" && o.chunk.codec === "raw")).toBe(true);
  });

  test("the same content gives the same object names in the same scope, and other ones in another", async () => {
    const { entries } = await entriesOf({ "a.txt": "same bytes" });
    const a = await collectObjects(entries);
    const b = await collectObjects(entries);
    expect(b.objects[0]!.chunk.objectId).toBe(a.objects[0]!.chunk.objectId);
    const dev = await collectObjects(entries, { secret: Buffer.alloc(32, 7), scope: { kind: "device", deviceId: "acme-dev", keyId: "RMmU/hIkdXk=" } });
    expect(dev.objects[0]!.chunk.objectId).not.toBe(a.objects[0]!.chunk.objectId);
  });

  test("an object is awaited before the next is made (a sender's back-pressure holds)", async () => {
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 3; i++) files[`f${i}.bin`] = seeded(100 + i, SMALL_FILE_BYTES + 1000);
    const { entries } = await entriesOf(files);
    let open = 0;
    let max = 0;
    let seen = 0;
    await planObjects(entries, secret, async () => {
      open++;
      max = Math.max(max, open);
      await new Promise((r) => setTimeout(r, 5));
      open--;
      seen++;
    });
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(max).toBe(1);
  });

  test("a small file that changed after it was collected is refused", async () => {
    const { src, entries } = await entriesOf({ "a.txt": "before" });
    writeFileSync(join(src, "a.txt"), "after!");
    await expect(collectObjects(entries)).rejects.toMatchObject({ code: "changed" });
  });

  test("a big file that changed after it was collected is refused", async () => {
    const data = seeded(5, SMALL_FILE_BYTES + 10);
    const { src, entries } = await entriesOf({ "big.bin": data });
    const changed = Buffer.from(data);
    changed[100] ^= 0xff;
    writeFileSync(join(src, "big.bin"), changed);
    await expect(collectObjects(entries)).rejects.toMatchObject({ code: "changed" });
  });
});

describe("readChunkSource", () => {
  test("reads a pack and a range again, and refuses a file that has changed", async () => {
    const big = seeded(21, 3 * 1024 * 1024);
    const { src, entries } = await entriesOf({ "a.txt": "aaa", "b.txt": "bb", "big.bin": big });
    const { objects } = await collectObjects(entries);
    for (const o of objects) expect((await readChunkSource(o.source)).equals(o.plain)).toBe(true);
    writeFileSync(join(src, "a.txt"), "xxx");
    const pack = objects.find((o) => o.source.kind === "pack")!;
    await expect(readChunkSource(pack.source)).rejects.toMatchObject({ code: "changed" });
    writeFileSync(join(src, "big.bin"), Buffer.alloc(10));
    const range = objects.find((o) => o.source.kind === "range")!;
    await expect(readChunkSource(range.source)).rejects.toMatchObject({ code: "changed" });
  });
});

// ---- buildManifest ---------------------------------------------------------------------------------------------------------

const callerKey = generateKeyPairSync("ed25519").privateKey;
const callerPub = rawPublicKey(callerKey);
const pushId = "Q".repeat(22);
const ROSTER = { n: 3, hash: "c".repeat(64) };
const fleetScope: PushScope = { kind: "fleet", fleet: "acme", incarnation: "inc1" };
const deviceScope: PushScope = { kind: "device", deviceId: "acme-dev-1", keyId: "RMmU/hIkdXk=" };

async function uploaded(files: Record<string, string | Buffer>, links: Record<string, string> = {}, ctx: Parameters<typeof planObjects>[1] = secret) {
  const { entries } = await entriesOf(files, links);
  const rows = new Map<string, { row: import("../src/push/format.ts").ChunkRow }>();
  const { parts } = await planObjects(entries, ctx, async ({ chunk }) => {
    rows.set(chunk.objectId, {
      row: { objectId: chunk.objectId, codec: chunk.codec, cipherSha256: chunk.cipherSha256, cipherLen: chunk.cipherLen, plainSha256: chunk.plainSha256, plainLen: chunk.plainLen, chunkKey: chunk.chunkKey.toString("base64url") },
    });
  });
  return { entries, rows, parts };
}

const base = (over: Pick<BuildManifestInput, "sorted" | "uploaded"> & Partial<BuildManifestInput>): BuildManifestInput => ({
  pushId,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_000_000_000 + 3_600_000,
  callerPublicKey: callerPub,
  callerPrivateKey: callerKey,
  dest: "site",
  delete: false,
  force: false,
  ...over,
});

describe("buildManifest", () => {
  test("a fleet manifest: the chunk table is in first-use order, entries are in path order, the roster and slots are the fleet's, and it opens for its scope", async () => {
    const up = await uploaded({ "z.txt": "zz", "a.txt": "aa", "ln.txt": "x" }, { "link": "a.txt" });
    // `send` is out of path order, with a different condition on each, so that a condition taken by position would show.
    const send = [...up.entries].reverse().map((entry, i) => ({ entry, ifMatch: ["", SHA_A, SHA_B, "d".repeat(64)][i % 4]! }));
    expect(new Set(send.map((s) => s.ifMatch)).size).toBeGreaterThan(1);
    const { manifest, signed } = buildManifest(fleetScope, base({ roster: ROSTER, delete: true, sorted: { send, deletes: [{ path: "gone", ifMatch: SHA_B }] }, uploaded: up }));
    expect(manifest.fleet).toBe("acme");
    expect(manifest.incarnation).toBe("inc1");
    expect(manifest.rosterN).toBe(3);
    expect(manifest.rosterHash).toBe(ROSTER.hash);
    expect(manifest.entries.map((e) => e.path)).toEqual((CAN_LINK ? ["a.txt", "ln.txt", "z.txt", "link"] : ["a.txt", "ln.txt", "z.txt"]).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    if (CAN_LINK) expect(manifest.entries.find((e) => e.kind === "l")).toMatchObject({ path: "link", target: "a.txt", parts: null, mode: null });
    // The pack is the only chunk; every file's part points at table index 0.
    expect(manifest.chunks.length).toBe(1);
    for (const e of manifest.entries.filter((x) => x.kind === "f")) expect(e.parts!.every((p) => p[0] === 0)).toBe(true);
    expect(manifest.deletes).toEqual([{ path: "gone", ifMatch: SHA_B }]);
    // The conditions follow their entries, not their positions.
    for (const s of send) expect(manifest.entries.find((e) => e.path === s.entry.path)!.ifMatch).toBe(s.ifMatch);
    const opened = openManifestDoc(signed, fleetScope);
    expect(opened.manifest.rootHash).toBe(manifest.rootHash);
    expect(() => openManifestDoc(signed, deviceScope)).toThrow();
    expect(() => openManifestDoc(signed, { kind: "fleet", fleet: "acme", incarnation: "other" })).toThrow();
  });

  test("chunk indices are given out walking the entries in path order, not the order of upload", async () => {
    // Three big files, each its own chunk(s); the table must follow path order.
    const files: Record<string, Buffer> = { "c.bin": seeded(1, SMALL_FILE_BYTES + 5), "a.bin": seeded(2, SMALL_FILE_BYTES + 5), "b.bin": seeded(3, SMALL_FILE_BYTES + 5) };
    const up = await uploaded(files);
    const send = [...up.entries].reverse().map((entry) => ({ entry, ifMatch: "" }));
    const { manifest } = buildManifest(fleetScope, base({ roster: ROSTER, sorted: { send, deletes: [] }, uploaded: up }));
    expect(manifest.entries.map((e) => e.path)).toEqual(["a.bin", "b.bin", "c.bin"]);
    expect(manifest.entries.map((e) => e.parts![0]![0])).toEqual([0, 1, 2]);
    expect(manifest.chunks.map((c) => c.objectId)).toEqual(manifest.entries.map((e) => up.parts.get(e.path)![0]![0]));
  });

  test("a device manifest: the device's slots and tags, and a zero roster; it opens for its scope only", async () => {
    const dctx = { secret: Buffer.alloc(32, 7), scope: deviceScope };
    const up = await uploaded({ "a.txt": "aa" }, {}, dctx);
    const send = up.entries.map((entry) => ({ entry, ifMatch: "" }));
    const { manifest, signed } = buildManifest(deviceScope, base({ dest: "", sorted: { send, deletes: [] }, uploaded: up }));
    expect(manifest.fleet).toBe("acme-dev-1");
    expect(manifest.incarnation).toBe("RMmU/hIkdXk=");
    expect(manifest.rosterN).toBe(0);
    expect(manifest.rosterHash).toBe(ZERO_ROSTER_HASH);
    expect(openManifestDoc(signed, deviceScope).manifest.rootHash).toBe(manifest.rootHash);
    expect(() => openManifestDoc(signed)).toThrow();
    expect(() => openManifestDoc(signed, { kind: "device", deviceId: "acme-dev-2", keyId: deviceScope.kind === "device" ? deviceScope.keyId : "" })).toThrow();
    expect(() => openManifestDoc(signed, { kind: "device", deviceId: "acme-dev-1", keyId: "AAAAAAAAAAA=" })).toThrow();
  });

  test("a fleet needs a roster head and a device must not have one", async () => {
    const up = await uploaded({ "a.txt": "aa" });
    const sorted = { send: up.entries.map((entry) => ({ entry, ifMatch: "" })), deletes: [] };
    expect(() => buildManifest(fleetScope, base({ sorted, uploaded: up }))).toThrow(/roster/);
    expect(() => buildManifest(deviceScope, base({ roster: ROSTER, sorted, uploaded: up }))).toThrow(/no roster/);
  });

  test("the manifest's expiry is the push's, and never more than the longest span after creation", async () => {
    const up = await uploaded({ "a.txt": "aa" });
    const sorted = { send: up.entries.map((entry) => ({ entry, ifMatch: "" })), deletes: [] };
    const short = buildManifest(fleetScope, base({ roster: ROSTER, sorted, uploaded: up }));
    expect(short.manifest.expiresAt).toBe(1_700_000_000_000 + 3_600_000);
    const long = buildManifest(fleetScope, base({ roster: ROSTER, expiresAt: 1_700_000_000_000 + 10 * LIMITS.maxExpirySpanMs, sorted, uploaded: up }));
    expect(long.manifest.expiresAt).toBe(1_700_000_000_000 + LIMITS.maxExpirySpanMs);
  });

  test("a manifest this machine would refuse is not returned: limits", async () => {
    const up = await uploaded({ "a.txt": "aa" });
    // A delete that is also an entry is not a manifest anyone accepts.
    const sorted = { send: up.entries.map((entry) => ({ entry, ifMatch: "" })), deletes: [{ path: "a.txt", ifMatch: SHA_A }] };
    try {
      buildManifest(fleetScope, base({ roster: ROSTER, delete: true, sorted, uploaded: up }));
      throw new Error("unreachable");
    } catch (err) {
      expect(err).toBeInstanceOf(PushError);
      expect((err as PushError).code).toBe("limits");
      expect((err as PushError).message).toContain("the push's manifest is not acceptable");
    }
  });

  test("each build has its own nonce, so the same inputs sign differently", async () => {
    const up = await uploaded({ "a.txt": "aa" });
    const sorted = { send: up.entries.map((entry) => ({ entry, ifMatch: "" })), deletes: [] };
    const a = buildManifest(fleetScope, base({ roster: ROSTER, sorted, uploaded: up }));
    const b = buildManifest(fleetScope, base({ roster: ROSTER, sorted, uploaded: up }));
    expect(a.manifest.nonce).not.toBe(b.manifest.nonce);
    expect(a.manifest.rootHash).toBe(b.manifest.rootHash);
  });
});
