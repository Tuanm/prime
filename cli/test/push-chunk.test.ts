import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import {
  ChunkError,
  chunkIdentity,
  decodeChunk,
  encodeChunk,
  FMT_RAW,
  FMT_ZSTD,
  isCompressedExtension,
  MAX_PLAIN_BYTES,
  zstdCodecId,
  zstdDeclaredSize,
  zstdIsSingleFrame,
  type DecodeInput,
  type NamingContext,
  type PushScope,
} from "../src/push/chunk.ts";
import { zstdPack, zstdUnpack, ZstdError } from "../src/push/zstd.ts";

const K = Buffer.alloc(32, 7);
const ctx: NamingContext = { secret: K, fleet: "acme", incarnation: "inc1" };
const text = (n: number): Buffer => Buffer.from("the quick brown fox jumps over the lazy dog\n".repeat(Math.ceil(n / 44))).subarray(0, n);

function inputOf(e: ReturnType<typeof encodeChunk>): DecodeInput {
  return { object: e.object, objectId: e.objectId, codec: e.codec, chunkKey: e.chunkKey, plainLen: e.plainLen, plainSha256: e.plainSha256, cipherSha256: e.cipherSha256 };
}

/** What an attacker who holds a chunk key can make: a well-formed, correctly encrypted object around any payload. */
function forge(ctxIn: NamingContext, plain: Buffer, payload: Buffer, fmt: number, plainLenClaimed: number): DecodeInput {
  const plainSha256 = createHash("sha256").update(plain).digest();
  const codec = fmt === FMT_RAW ? "raw" : zstdCodecId();
  const id = chunkIdentity(ctxIn, codec, plainSha256);
  const pt = Buffer.concat([Buffer.from([fmt]), payload]);
  const nonce = createHmac("sha256", id.chunkKey).update("prime-push-nonce-v1").update(Buffer.from([0])).update(createHash("sha256").update(pt).digest()).digest().subarray(0, 12);
  const len = Buffer.alloc(5);
  len.writeUInt32BE(plainLenClaimed, 0);
  len[4] = fmt;
  const c = createCipheriv("aes-256-gcm", id.chunkKey, nonce, { authTagLength: 16 });
  c.setAAD(Buffer.concat([Buffer.from("prime-push-chunk-v1"), Buffer.from([0]), id.objectIdRaw, len]));
  const object = Buffer.concat([Buffer.from("PPC1"), nonce, c.update(pt), c.final(), c.getAuthTag()]);
  return { object, objectId: id.objectId, codec, chunkKey: id.chunkKey, plainLen: plainLenClaimed, plainSha256: plainSha256.toString("hex"), cipherSha256: createHash("sha256").update(object).digest("hex") };
}

describe("chunk object", () => {
  test("a compressible chunk round-trips as zstd, with its content size in the frame", () => {
    const plain = text(300_000);
    const e = encodeChunk(ctx, plain);
    expect(e.fmt).toBe(FMT_ZSTD);
    expect(e.codec).toBe(zstdCodecId());
    expect(e.codec.startsWith("zstd-")).toBe(true);
    expect(e.object.length).toBeLessThan(plain.length / 2);
    expect(e.cipherLen).toBe(e.object.length);
    expect(e.object.subarray(0, 4).toString()).toBe("PPC1");
    expect(decodeChunk(inputOf(e)).equals(plain)).toBe(true);
  });

  test("the zstd frame carries its content size", () => {
    const plain = text(100_000);
    const frame = zstdCompressSync(plain, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });
    expect(zstdDeclaredSize(frame)).toBe(100_000);
    // a frame made without a content size says none
    const noFcs = zstdCompressSync(plain, { params: { [zlibConstants.ZSTD_c_contentSizeFlag]: 0 } });
    expect(zstdDeclaredSize(noFcs)).toBeUndefined();
    expect(zstdDeclaredSize(Buffer.from("not zstd at all"))).toBeUndefined();
    expect(zstdDeclaredSize(Buffer.alloc(3))).toBeUndefined();
  });

  test("incompressible data and compress:false are stored raw", () => {
    const noise = randomBytes(200_000);
    const a = encodeChunk(ctx, noise);
    expect(a.fmt).toBe(FMT_RAW);
    expect(a.codec).toBe("raw");
    expect(decodeChunk(inputOf(a)).equals(noise)).toBe(true);
    const b = encodeChunk(ctx, text(100_000), { compress: false });
    expect(b.fmt).toBe(FMT_RAW);
    expect(decodeChunk(inputOf(b)).equals(text(100_000))).toBe(true);
  });

  test("the bytes are deterministic, and a different plaintext gives a different nonce", () => {
    const a = encodeChunk(ctx, text(50_000));
    const b = encodeChunk(ctx, text(50_000));
    expect(a.object.equals(b.object)).toBe(true);
    expect(a.objectId).toBe(b.objectId);
    expect(a.cipherSha256).toBe(b.cipherSha256);
    const c = encodeChunk(ctx, text(50_001));
    expect(c.object.subarray(4, 16).equals(a.object.subarray(4, 16))).toBe(false);
    expect(c.objectId).not.toBe(a.objectId);
  });

  test("naming: K, fleet, incarnation and codec each change the name and the key", () => {
    const h = createHash("sha256").update("x").digest();
    const base = chunkIdentity(ctx, "raw", h);
    expect(base.objectId).toMatch(/^[0-9a-f]{64}$/);
    expect(base.objectId).toBe(base.objectIdRaw.toString("hex"));
    expect(base.chunkKey.equals(base.objectIdRaw)).toBe(false);
    const others = [
      chunkIdentity({ ...ctx, secret: Buffer.alloc(32, 8) }, "raw", h),
      chunkIdentity({ ...ctx, fleet: "acme2" }, "raw", h),
      chunkIdentity({ ...ctx, incarnation: "inc2" }, "raw", h),
      chunkIdentity(ctx, zstdCodecId(), h),
      chunkIdentity(ctx, "raw", createHash("sha256").update("y").digest()),
    ];
    for (const o of others) {
      expect(o.objectId).not.toBe(base.objectId);
      expect(o.chunkKey.equals(base.chunkKey)).toBe(false);
    }
    // the fields are separated: ("a","bc") is not ("ab","c")
    const x = chunkIdentity({ ...ctx, fleet: "a", incarnation: "bc" }, "raw", h);
    const y = chunkIdentity({ ...ctx, fleet: "ab", incarnation: "c" }, "raw", h);
    expect(x.objectId).not.toBe(y.objectId);
    expect(() => chunkIdentity(ctx, "gzip", h)).toThrow(ChunkError);
    expect(() => chunkIdentity({ ...ctx, secret: Buffer.alloc(16) }, "raw", h)).toThrow(ChunkError);
  });

  test("a different zstd codec id gives new names for the same plaintext", () => {
    const h = createHash("sha256").update("p").digest();
    expect(chunkIdentity(ctx, "zstd-aaaa", h).objectId).not.toBe(chunkIdentity(ctx, "zstd-bbbb", h).objectId);
  });

  describe("tampering is detected", () => {
    const plain = text(80_000);
    const e = encodeChunk(ctx, plain);

    test("every region of the object", () => {
      for (const at of [0, 5, 20, Math.floor(e.object.length / 2), e.object.length - 1]) {
        const bad = Buffer.from(e.object);
        bad[at] = bad[at]! ^ 0x01;
        // the hash check catches it first; with the hash recomputed, the AEAD (or magic or nonce) does
        const hashOnly = () => decodeChunk({ ...inputOf(e), object: bad });
        expect(hashOnly).toThrow(ChunkError);
        const rehashed = () => decodeChunk({ ...inputOf(e), object: bad, cipherSha256: createHash("sha256").update(bad).digest("hex") });
        expect(rehashed).toThrow(ChunkError);
      }
      expect(() => decodeChunk({ ...inputOf(e), object: e.object.subarray(0, e.object.length - 1) })).toThrow(ChunkError);
    });

    test("the associated data: object id, plainLen and fmt", () => {
      const other = encodeChunk(ctx, text(70_000));
      // a chunk decoded under another chunk's name
      expect(() => decodeChunk({ ...inputOf(e), objectId: other.objectId })).toThrow(ChunkError);
      // a wrong plainLen
      expect(() => decodeChunk({ ...inputOf(e), plainLen: e.plainLen - 1 })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), plainLen: e.plainLen + 1 })).toThrow(ChunkError);
      // a wrong format byte (the codec says raw for a zstd chunk)
      expect(() => decodeChunk({ ...inputOf(e), codec: "raw" })).toThrow(ChunkError);
      const raw = encodeChunk(ctx, text(70_000), { compress: false });
      expect(() => decodeChunk({ ...inputOf(raw), codec: zstdCodecId() })).toThrow(ChunkError);
    });

    test("the manifest's hashes and key", () => {
      expect(() => decodeChunk({ ...inputOf(e), plainSha256: "0".repeat(64) })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), cipherSha256: "0".repeat(64) })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), chunkKey: Buffer.alloc(32, 1) })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), chunkKey: Buffer.alloc(31, 1) })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), objectId: "xyz" })).toThrow(ChunkError);
    });

    test("swapping two objects between their rows is refused (each row binds its own object)", () => {
      const a = encodeChunk(ctx, text(60_000));
      const b = encodeChunk(ctx, Buffer.from("different content ".repeat(4000)));
      expect(() => decodeChunk({ ...inputOf(a), object: b.object, cipherSha256: b.cipherSha256 })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(b), object: a.object, cipherSha256: a.cipherSha256 })).toThrow(ChunkError);
    });

    test("a stored nonce that is not the plaintext's is refused even if the AEAD opens", () => {
      // an attacker with the key encrypts the same pt under a different nonce
      const plainX = text(40_000);
      const good = forge(ctx, plainX, plainX, FMT_RAW, plainX.length);
      expect(decodeChunk(good).equals(plainX)).toBe(true);
      const id = chunkIdentity(ctx, "raw", createHash("sha256").update(plainX).digest());
      const nonce = Buffer.alloc(12, 9);
      const len = Buffer.alloc(5);
      len.writeUInt32BE(plainX.length, 0);
      len[4] = 0;
      const c = createCipheriv("aes-256-gcm", id.chunkKey, nonce, { authTagLength: 16 });
      c.setAAD(Buffer.concat([Buffer.from("prime-push-chunk-v1"), Buffer.from([0]), id.objectIdRaw, len]));
      const object = Buffer.concat([Buffer.from("PPC1"), nonce, c.update(Buffer.concat([Buffer.from([0]), plainX])), c.final(), c.getAuthTag()]);
      expect(() => decodeChunk({ ...good, object, cipherSha256: createHash("sha256").update(object).digest("hex") })).toThrow(/nonce/);
    });
  });

  describe("decompression bombs are refused", () => {
    // 64 MiB of zeros compresses to a few KiB.
    const big = Buffer.alloc(64 * 1024 * 1024);
    const bombFrame = zstdCompressSync(big, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });

    test("the frame declares more than the manifest's plainLen", () => {
      expect(bombFrame.length).toBeLessThan(10_000);
      const claimed = 1000;
      // the plain the (lying) manifest row hashes does not matter: the frame is refused before decoding
      const input = forge(ctx, Buffer.alloc(claimed), bombFrame, FMT_ZSTD, claimed);
      expect(() => decodeChunk(input)).toThrow(/declare/);
    });

    test("the frame declares no content size", () => {
      const noFcs = zstdCompressSync(Buffer.alloc(1_000_000), { params: { [zlibConstants.ZSTD_c_contentSizeFlag]: 0 } });
      const input = forge(ctx, Buffer.alloc(1000), noFcs, FMT_ZSTD, 1000);
      expect(() => decodeChunk(input)).toThrow(/declare/);
    });

    test("a first frame that is honest and a second that is a bomb: the output bound stops it", () => {
      const plain = text(2000);
      const honest = zstdCompressSync(plain, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });
      expect(zstdDeclaredSize(honest)).toBe(2000);
      const input = forge(ctx, plain, Buffer.concat([honest, bombFrame]), FMT_ZSTD, plain.length);
      expect(() => decodeChunk(input)).toThrow(ChunkError);
    });

    test("a raw chunk whose payload is longer than plainLen is refused", () => {
      const plain = text(1000);
      const input = forge(ctx, plain, Buffer.concat([plain, plain]), FMT_RAW, 1000);
      expect(() => decodeChunk(input)).toThrow(ChunkError);
    });

    test("a plainLen above the chunk maximum is refused outright", () => {
      const e = encodeChunk(ctx, text(1000));
      expect(() => decodeChunk({ ...inputOf(e), plainLen: MAX_PLAIN_BYTES + 1 })).toThrow(ChunkError);
      expect(() => decodeChunk({ ...inputOf(e), plainLen: 0 })).toThrow(ChunkError);
    });

    test("the decoder is node:zlib's, never Bun's, which ignores a length limit", async () => {
      const dir = join(import.meta.dir, "..", "src", "push");
      for (const file of readdirSync(dir)) {
        const code = readFileSync(join(dir, file), "utf8")
          .split("\n")
          .filter((l) => !l.trimStart().startsWith("//"))
          .join("\n");
        expect(code).not.toMatch(/Bun\.zstdDecompress/);
      }
      const chunk = readFileSync(join(dir, "chunk.ts"), "utf8");
      expect(chunk).toMatch(/zstdDecompressSync\(payload, \{ maxOutputLength: input\.plainLen \}\)/);
    });
  });

  test("encode rejects empty and oversize input; the compressed-extension list", () => {
    expect(() => encodeChunk(ctx, Buffer.alloc(0))).toThrow(ChunkError);
    expect(() => encodeChunk(ctx, Buffer.alloc(MAX_PLAIN_BYTES + 1))).toThrow(ChunkError);
    expect(isCompressedExtension("a/b/photo.JPG")).toBe(true);
    expect(isCompressedExtension("pkg.tar.gz")).toBe(true);
    expect(isCompressedExtension("src/main.ts")).toBe(false);
    expect(isCompressedExtension("dir.zip/readme")).toBe(false);
    expect(isCompressedExtension("noext")).toBe(false);
  });

  test("a chunk of the maximum size round-trips", () => {
    const plain = Buffer.alloc(MAX_PLAIN_BYTES, 0x61);
    const e = encodeChunk(ctx, plain);
    expect(decodeChunk(inputOf(e)).equals(plain)).toBe(true);
    const noise = randomBytes(MAX_PLAIN_BYTES);
    const n = encodeChunk(ctx, noise);
    expect(n.fmt).toBe(FMT_RAW);
    expect(n.cipherLen).toBeLessThanOrEqual(MAX_PLAIN_BYTES + 64 * 1024);
    expect(decodeChunk(inputOf(n)).equals(noise)).toBe(true);
  });
});

describe("exactly one zstd frame", () => {
  const skippable = Buffer.concat([Buffer.from("502a4d18", "hex"), Buffer.from([4, 0, 0, 0]), Buffer.from("junk")]);
  const frameOf = (data: Buffer, params: Record<number, number> = {}) => zstdCompressSync(data, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3, ...params } });

  test("real frames of every shape are one frame: tiny, repetitive, noisy, multi-block, with a checksum", () => {
    for (const data of [Buffer.from("x"), Buffer.alloc(100_000, 7), randomBytes(50_000), randomBytes(600_000), text(1_000_000), Buffer.alloc(3_000_000, 0)]) {
      expect(zstdIsSingleFrame(frameOf(data))).toBe(true);
      expect(zstdIsSingleFrame(frameOf(data, { [zlibConstants.ZSTD_c_checksumFlag]: 1 }))).toBe(true);
    }
  });

  test("anything after the frame is refused: a byte, a second frame, a skippable frame, a cut frame", () => {
    const f = frameOf(text(5000));
    expect(zstdIsSingleFrame(f)).toBe(true);
    expect(zstdIsSingleFrame(Buffer.concat([f, Buffer.from([0])]))).toBe(false);
    expect(zstdIsSingleFrame(Buffer.concat([f, f]))).toBe(false);
    expect(zstdIsSingleFrame(Buffer.concat([f, skippable]))).toBe(false);
    expect(zstdIsSingleFrame(Buffer.concat([skippable, f]))).toBe(false);
    expect(zstdIsSingleFrame(f.subarray(0, f.length - 1))).toBe(false);
    expect(zstdIsSingleFrame(Buffer.alloc(0))).toBe(false);
    const withSum = frameOf(text(5000), { [zlibConstants.ZSTD_c_checksumFlag]: 1 });
    expect(zstdIsSingleFrame(withSum.subarray(0, withSum.length - 2))).toBe(false);
  });

  test("a document or answer with a trailing skippable frame (which a decoder skips) is refused", () => {
    const data = Buffer.from("a document of some length ".repeat(40));
    const packed = zstdPack(data);
    expect(zstdUnpack(packed, 10_000).equals(data)).toBe(true);
    expect(() => zstdUnpack(Buffer.concat([packed, skippable]), 10_000)).toThrow(/exactly one frame/);
    expect(() => zstdUnpack(Buffer.concat([packed, packed]), 10_000)).toThrow(ZstdError);
  });

  test("a chunk whose payload has a trailing skippable frame is chunk-corrupt", () => {
    const plain = text(20_000);
    const frame = frameOf(plain);
    const good = forge(ctx, plain, frame, FMT_ZSTD, plain.length);
    expect(decodeChunk(good).equals(plain)).toBe(true);
    const bad = forge(ctx, plain, Buffer.concat([frame, skippable]), FMT_ZSTD, plain.length);
    expect(() => decodeChunk(bad)).toThrow(/exactly one frame/);
  });
});

describe("the output bound is what stops a bomb (measured in a fresh process)", () => {
  // The bomb: an honest first frame that declares plainLen, followed by frames that inflate to 768 MiB. With node:zlib's
  // maxOutputLength the decode stops at plainLen; without it the whole 768 MiB would be produced before any check could refuse it.
  const dir = mkdtempSync(join(tmpdir(), "push-bomb-"));
  const bomb = zstdCompressSync(Buffer.alloc(256 * 1024 * 1024), { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });

  function run(script: string, input: unknown): { ok: boolean; maxRssMiB: number; message: string } {
    const inputPath = join(dir, "in.json");
    writeFileSync(inputPath, JSON.stringify(input));
    const scriptPath = join(dir, "run.ts");
    writeFileSync(scriptPath, script);
    const r = spawnSync(process.execPath, [scriptPath, inputPath], { encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: dir } });
    const last = r.stdout.trim().split("\n").pop() ?? "{}";
    return JSON.parse(last);
  }

  // The peak resident memory of the child, in MiB, as the platform measures it for that process alone. On Linux, getrusage's maxrss of a
  // child counts what its parent held when it was forked (so a big test process gives a big number for a small child); VmHWM of
  // /proc/self/status starts from the child's own address space. Elsewhere maxRSS is the child's own, in KiB.
  const PEAK = `import { readFileSync } from "node:fs";
    function peakMiB() {
      if (process.platform === "linux") {
        const m = /^VmHWM:\\s+(\\d+) kB/m.exec(readFileSync("/proc/self/status", "utf8"));
        if (m) return Number(m[1]) / 1024;
      }
      return process.resourceUsage().maxRSS / 1024;
    }`;

  const srcUrl = (name: string): string => new URL(`../src/push/${name}`, import.meta.url).href;

  test("decodeChunk: peak memory stays small", () => {
    const plain = text(4000);
    const honest = frameOf2(plain);
    const payload = Buffer.concat([honest, bomb, bomb, bomb]);
    expect(payload.length).toBeLessThan(100_000);
    const input = forge(ctx, plain, payload, FMT_ZSTD, plain.length);
    const out = run(
      `${PEAK}
       import { decodeChunk } from ${JSON.stringify(srcUrl("chunk.ts"))};
       const j = JSON.parse(readFileSync(process.argv[2], "utf8"));
       let ok = true, message = "";
       try { decodeChunk({ ...j, object: Buffer.from(j.object, "base64"), chunkKey: Buffer.from(j.chunkKey, "base64") }); } catch (e) { ok = false; message = e.message; }
       console.log(JSON.stringify({ ok, message, maxRssMiB: peakMiB() }));`,
      { ...input, object: Buffer.from(input.object).toString("base64"), chunkKey: Buffer.from(input.chunkKey).toString("base64") },
    );
    expect(out.ok).toBe(false);
    console.log(`bounded decode peak RSS ${out.maxRssMiB.toFixed(0)} MiB`);
    expect(out.maxRssMiB).toBeLessThan(100);
  });

  test("zstdUnpack: peak memory stays small", () => {
    const honest = frameOf2(Buffer.from("tiny"));
    const out = run(
      `${PEAK}
       import { zstdUnpack } from ${JSON.stringify(srcUrl("zstd.ts"))};
       const j = JSON.parse(readFileSync(process.argv[2], "utf8"));
       let ok = true, message = "";
       try { zstdUnpack(Buffer.from(j.frame, "base64"), 1000); } catch (e) { ok = false; message = e.message; }
       console.log(JSON.stringify({ ok, message, maxRssMiB: peakMiB() }));`,
      { frame: Buffer.concat([honest, bomb, bomb, bomb]).toString("base64") },
    );
    expect(out.ok).toBe(false);
    console.log(`bounded decode peak RSS ${out.maxRssMiB.toFixed(0)} MiB`);
    expect(out.maxRssMiB).toBeLessThan(100);
  });

  test("the harness measures what it claims: unbounded decoding of the same bomb does take that memory", () => {
    const out = run(
      `${PEAK}
       import { zstdDecompressSync } from "node:zlib";
       const j = JSON.parse(readFileSync(process.argv[2], "utf8"));
       let n = 0;
       try { n = zstdDecompressSync(Buffer.from(j.frame, "base64")).length; } catch (e) {}
       console.log(JSON.stringify({ ok: n > 0, message: String(n), maxRssMiB: peakMiB() }));`,
      { frame: Buffer.concat([bomb, bomb, bomb]).toString("base64") },
    );
    expect(out.ok).toBe(true);
    expect(out.maxRssMiB).toBeGreaterThan(500);
    rmSync(dir, { recursive: true, force: true });
  });
});

function frameOf2(data: Buffer): Buffer {
  return zstdCompressSync(data, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });
}

describe("device scope naming", () => {
  const keyId = "K".repeat(11) + "=";
  const dctx: NamingContext = { secret: K, scope: { kind: "device", deviceId: "dev-1", keyId } };
  const h = createHash("sha256").update("x").digest();
  const hmac = (label: string, slot1: string, slot2: string, codec: string): string => {
    const zero = Buffer.from([0]);
    return createHmac("sha256", K).update(label).update(zero).update(slot1).update(zero).update(slot2).update(zero).update(codec).update(zero).update(h).digest("hex");
  };

  test("the labels and the slots are the documented ones", () => {
    const id = chunkIdentity(dctx, "raw", h);
    expect(id.objectId).toBe(hmac("prime-push-dev-name-v1", "dev-1", keyId, "raw"));
    expect(id.chunkKey.toString("hex")).toBe(hmac("prime-push-dev-key-v1", "dev-1", keyId, "raw"));
    // the fleet's, in the same function, as before
    expect(chunkIdentity(ctx, "raw", h).objectId).toBe(hmac("prime-push-name-v1", "acme", "inc1", "raw"));
    expect(chunkIdentity({ secret: K, scope: { kind: "fleet", fleet: "acme", incarnation: "inc1" } }, "raw", h).objectId).toBe(chunkIdentity(ctx, "raw", h).objectId);
  });

  test("a device chunk's name and key are never a fleet chunk's, for the same K and plaintext, whatever the slots", () => {
    const device = chunkIdentity(dctx, "raw", h);
    // the fleet with the very same two slot values
    const fleet = chunkIdentity({ secret: K, scope: { kind: "fleet", fleet: "dev-1", incarnation: keyId } }, "raw", h);
    expect(device.objectId).not.toBe(fleet.objectId);
    expect(device.chunkKey.equals(fleet.chunkKey)).toBe(false);
    const plain = text(5000);
    const d = encodeChunk(dctx, plain);
    const f = encodeChunk({ secret: K, fleet: "dev-1", incarnation: keyId }, plain);
    expect(d.objectId).not.toBe(f.objectId);
    expect(d.object.equals(f.object)).toBe(false);
  });

  test("the device id, the key id, the secret and the codec each change the name and the key", () => {
    const base = chunkIdentity(dctx, "raw", h);
    const device = (deviceId: string, kid: string): NamingContext => ({ secret: K, scope: { kind: "device", deviceId, keyId: kid } });
    const others = [
      chunkIdentity(device("dev-2", keyId), "raw", h),
      chunkIdentity(device("dev-1", "L".repeat(11) + "="), "raw", h),
      chunkIdentity({ ...dctx, secret: Buffer.alloc(32, 8) }, "raw", h),
      chunkIdentity(dctx, zstdCodecId(), h),
    ];
    for (const o of others) {
      expect(o.objectId).not.toBe(base.objectId);
      expect(o.chunkKey.equals(base.chunkKey)).toBe(false);
    }
  });

  test("a scope that is not a device id and a key id is refused", () => {
    const device = (deviceId: string, kid: string): PushScope => ({ kind: "device", deviceId, keyId: kid });
    for (const scope of [device("", keyId), device("a b", keyId), device("a\0b", keyId), device("x".repeat(129), keyId), device("dev-1", "short"), device("dev-1", "K".repeat(22)), device("dev-1", "")]) {
      expect(() => chunkIdentity({ secret: K, scope }, "raw", h)).toThrow(ChunkError);
    }
  });

  test("a device chunk round trips through the decoder, which needs no scope", () => {
    for (const plain of [text(10_000), randomBytes(2000)]) {
      const e = encodeChunk(dctx, plain);
      expect(decodeChunk(inputOf(e)).equals(plain)).toBe(true);
    }
  });
});
