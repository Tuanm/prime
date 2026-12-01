import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CDC_AVG, CDC_MAX, CDC_MIN, cdcChunks, cdcMasks, chunkFile, FastCdc, gearOf, type CdcOptions } from "../src/push/cdc.ts";

/** A reproducible byte stream (xorshift32). */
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

function chunkAll(data: Uint8Array, pieceBytes: number, options?: CdcOptions): Buffer[] {
  const cdc = options ? new FastCdc(options) : new FastCdc();
  const out: Buffer[] = [];
  for (let at = 0; at < data.length; at += pieceBytes) out.push(...cdc.push(data.subarray(at, Math.min(data.length, at + pieceBytes))));
  out.push(...cdc.finish());
  return out;
}

/** The algorithm written out plainly over a whole buffer, as a reference for the streaming one. */
function reference(data: Uint8Array, o: CdcOptions): number[] {
  const masks = cdcMasks(o.avg);
  const cuts: number[] = [];
  let start = 0;
  while (start < data.length) {
    const n = Math.min(data.length - start, o.max);
    let cut = n;
    if (n > o.min) {
      let fp = 0;
      cut = n;
      for (let i = o.min; i < n; i++) {
        fp = ((fp << 1) + gearOf(data[start + i]!)) | 0;
        if ((fp & (i < o.avg ? masks.small : masks.large)) === 0) {
          cut = i + 1;
          break;
        }
      }
    }
    cuts.push(cut);
    start += cut;
  }
  return cuts;
}

const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("FastCDC constants", () => {
  test("gear table entries and masks are pinned", () => {
    // first 4 bytes, big endian, of SHA-256("prime-push-gear-v1" ‖ u8(i))
    expect(createHash("sha256").update("prime-push-gear-v1").update(Buffer.from([0])).digest().readUInt32BE(0)).toBe(gearOf(0));
    expect([gearOf(0), gearOf(1), gearOf(255)]).toEqual([450592570, 2578497628, 865128669]);
    // 23 and 19 high bits, as signed 32-bit integers
    expect(cdcMasks(CDC_AVG)).toEqual({ small: -512, large: -8192 });
    expect((cdcMasks(CDC_AVG).small >>> 0).toString(16)).toBe("fffffe00");
    expect((cdcMasks(CDC_AVG).large >>> 0).toString(16)).toBe("ffffe000");
    expect([CDC_MIN, CDC_AVG, CDC_MAX]).toEqual([512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024]);
  });
});

describe("FastCDC boundaries", () => {
  // Pinned: any change to the gear table, the masks or the scan changes these, and so every chunk name ever pushed.
  const vectors: Array<{ seed: number; size: number; lengths: number[] }> = [
    { seed: 1, size: 24 * 1024 * 1024, lengths: [2299759, 2139589, 2307790, 2121828, 2506573, 2208422, 2692875, 991551, 892701, 2452841, 2555712, 1996183] },
    { seed: 2, size: 20 * 1024 * 1024 + 12345, lengths: [2185671, 2557803, 2561395, 1576764, 1595100, 2643580, 2100590, 2193031, 911641, 2149231, 509059] },
    {
      seed: 3,
      size: 40 * 1024 * 1024,
      lengths: [2132319, 2183044, 1088732, 652085, 2288400, 2266829, 2222916, 1922619, 2150896, 2229253, 2428297, 2666971, 2199361, 2737349, 3392697, 2504766, 2251308, 2120603, 2504595],
    },
  ];

  for (const v of vectors) {
    test(`seed ${v.seed}: pinned boundaries, and the streaming scan agrees with the plain one`, () => {
      const data = seeded(v.seed, v.size);
      const chunks = chunkAll(data, 1024 * 1024);
      expect(chunks.map((c) => c.length)).toEqual(v.lengths);
      expect(reference(data, { min: CDC_MIN, avg: CDC_AVG, max: CDC_MAX })).toEqual(v.lengths);
      expect(Buffer.concat(chunks).equals(data)).toBe(true);
    });
  }

  test("bounds: every chunk is within MIN..MAX except possibly the last, which is within 1..MAX", () => {
    const chunks = chunkAll(seeded(9, 48 * 1024 * 1024), 4 * 1024 * 1024);
    chunks.forEach((c, i) => {
      expect(c.length).toBeLessThanOrEqual(CDC_MAX);
      if (i < chunks.length - 1) expect(c.length).toBeGreaterThanOrEqual(CDC_MIN);
    });
    const mean = (48 * 1024 * 1024) / chunks.length;
    expect(mean).toBeGreaterThan(1.5 * 1024 * 1024);
    expect(mean).toBeLessThan(3 * 1024 * 1024);
  });

  test("data with no cut point is cut at MAX", () => {
    const chunks = chunkAll(Buffer.alloc(20 * 1024 * 1024, 0x41), 3 * 1024 * 1024);
    expect(chunks.every((c) => c.length <= CDC_MAX)).toBe(true);
    expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(20 * 1024 * 1024);
    // constant bytes give a constant hash: either every chunk is MAX or every chunk is MIN+1; in both cases the same size repeats
    expect(new Set(chunks.slice(0, -1).map((c) => c.length)).size).toBe(1);
  });

  test("the same chunks however the input is split into reads", () => {
    const data = seeded(4, 12 * 1024 * 1024);
    const whole = chunkAll(data, data.length).map(sha);
    for (const piece of [1024 * 1024, 65_537, 7_777_777, 123_457]) expect(chunkAll(data, piece).map(sha)).toEqual(whole);
  });

  test("small parameters: one-byte reads agree with the plain scan", () => {
    const o: CdcOptions = { min: 256, avg: 1024, max: 4096 };
    const data = seeded(5, 200_000);
    expect(chunkAll(data, 1, o).map((c) => c.length)).toEqual(reference(data, o));
    expect(chunkAll(data, 999, o).map((c) => c.length)).toEqual(reference(data, o));
  });

  test("it never holds more than MAX bytes", () => {
    const cdc = new FastCdc();
    const data = seeded(6, 30 * 1024 * 1024);
    let worst = 0;
    for (let at = 0; at < data.length; at += 1024 * 1024) {
      cdc.push(data.subarray(at, at + 1024 * 1024));
      worst = Math.max(worst, cdc.pending);
    }
    expect(worst).toBeLessThanOrEqual(CDC_MAX);
  });

  test("empty input has no chunks; a short input is one chunk", () => {
    expect(chunkAll(Buffer.alloc(0), 10)).toEqual([]);
    const small = seeded(7, 1000);
    const c = chunkAll(small, 100);
    expect(c.length).toBe(1);
    expect(c[0]!.equals(small)).toBe(true);
    const exactMin = seeded(8, CDC_MIN);
    expect(chunkAll(exactMin, CDC_MIN).length).toBe(1);
  });

  test("an insertion changes only the chunks around it", () => {
    const base = seeded(11, 40 * 1024 * 1024);
    const at = 17 * 1024 * 1024 + 321;
    const edited = Buffer.concat([base.subarray(0, at), Buffer.from([0x5a]), base.subarray(at)]);
    const before = new Set(chunkAll(base, 1024 * 1024).map(sha));
    const after = chunkAll(edited, 1024 * 1024).map(sha);
    const changed = after.filter((h) => !before.has(h)).length;
    expect(after.length).toBeGreaterThan(10);
    expect(changed).toBeLessThanOrEqual(2);
    // a deletion and an overwrite behave alike
    const cut = Buffer.concat([base.subarray(0, at), base.subarray(at + 1000)]);
    expect(chunkAll(cut, 1024 * 1024).map(sha).filter((h) => !before.has(h)).length).toBeLessThanOrEqual(2);
    const over = Buffer.from(base);
    over.fill(0x33, at, at + 5000);
    expect(chunkAll(over, 1024 * 1024).map(sha).filter((h) => !before.has(h)).length).toBeLessThanOrEqual(2);
  });

  test("invalid parameters are refused", () => {
    expect(() => new FastCdc({ min: 10, avg: 100, max: 1000 })).toThrow(); // avg not a power of two
    expect(() => new FastCdc({ min: 100, avg: 64, max: 1000 })).toThrow();
  });
});

describe("FastCDC over files and async sources", () => {
  test("chunkFile reads a file in blocks and agrees with the in-memory chunking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "push-cdc-"));
    dirs.push(dir);
    const data = seeded(12, 15 * 1024 * 1024 + 7);
    const path = join(dir, "big.bin");
    writeFileSync(path, data);
    const got: string[] = [];
    for await (const c of chunkFile(path)) got.push(sha(c));
    expect(got).toEqual(chunkAll(data, 1024 * 1024).map(sha));
    const empty = join(dir, "empty");
    writeFileSync(empty, "");
    const none: Buffer[] = [];
    for await (const c of chunkFile(empty)) none.push(c);
    expect(none).toEqual([]);
  });

  test("cdcChunks over an async iterable", async () => {
    const data = seeded(13, 6 * 1024 * 1024);
    async function* source() {
      for (let at = 0; at < data.length; at += 100_000) yield data.subarray(at, at + 100_000);
    }
    const got: Buffer[] = [];
    for await (const c of cdcChunks(source())) got.push(c);
    expect(got.map(sha)).toEqual(chunkAll(data, 1024 * 1024).map(sha));
  });
});

describe("FastCDC throughput (reported, not gating)", () => {
  test("MiB/s on random data", () => {
    const data = seeded(14, 128 * 1024 * 1024);
    const started = performance.now();
    const chunks = chunkAll(data, 1024 * 1024);
    const seconds = (performance.now() - started) / 1000;
    const rate = 128 / seconds;
    console.log(`FastCDC: ${rate.toFixed(0)} MiB/s over 128 MiB, ${chunks.length} chunks, mean ${(128 / chunks.length).toFixed(2)} MiB (target >= 300 MiB/s)`);
    // Only a sanity floor: a slow CI machine must not fail the suite over speed.
    expect(rate).toBeGreaterThan(20);
  });
});
