// The chunk object: one encrypted piece of a pushed file (or of a pack of small files), as it is stored in the bucket.
//
//   object       = "PPC1"(4) ‖ nonce(12) ‖ ct ‖ tag(16)
//   pt           = fmt(1) ‖ payload                 fmt 0x00 raw, 0x01 zstd (one frame per chunk, with its content size)
//   nonce        = HMAC-SHA256(chunkKey, "prime-push-nonce-v1" ‖ 0x00 ‖ SHA-256(pt))[0..12]
//   ct, tag      = AES-256-GCM(chunkKey, nonce, pt, AD)
//   AD           = "prime-push-chunk-v1" ‖ 0x00 ‖ objectIdRaw(32) ‖ u32be(plainLen) ‖ u8(fmt)
//   cipherSha256 = SHA-256(object)
//
// Naming and keys are keyed by the caller's secret K (so the gateway cannot test a guess at a chunk) and by the codec:
//
//   objectIdRaw = HMAC-SHA256(K, "prime-push-name-v1" ‖ 0 ‖ fleet ‖ 0 ‖ incarnation ‖ 0 ‖ codec ‖ 0 ‖ plainSha256)
//   chunkKey    = HMAC-SHA256(K, "prime-push-key-v1"  ‖ 0 ‖ fleet ‖ 0 ‖ incarnation ‖ 0 ‖ codec ‖ 0 ‖ plainSha256)
//
// In a device push the labels are "prime-push-dev-name-v1" and "prime-push-dev-key-v1", and the two slots after them are the device id and the push key id
// (the scope, below): a device chunk never has the name or key of a fleet chunk, for the same K and plaintext.
//
// A chunk key is thus unique to one plaintext and one codec, so the nonce (a function of the plaintext) can be deterministic: the same
// chunk always gives the same bytes, and two uploads of it are one object. A change of the zstd build changes the codec, hence the name.
//
// Decoding a zstd payload is bounded: the frame header is read first and must declare exactly `plainLen`, and the decoder is the node:zlib
// one with `maxOutputLength = plainLen`, and the payload must be exactly one frame. (Bun.zstdDecompressSync ignores that limit, so it is never used.)

import { createCipheriv, createDecipheriv, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const CHUNK_MAGIC = Buffer.from("PPC1", "latin1");
export const FMT_RAW = 0;
export const FMT_ZSTD = 1;
/** The most plaintext a chunk holds (the CDC maximum). */
export const MAX_PLAIN_BYTES = 8 * 1024 * 1024;
/** The most an object may be: a raw chunk of MAX_PLAIN_BYTES plus its header, tag and format byte, with room to spare. */
export const MAX_OBJECT_BYTES = MAX_PLAIN_BYTES + 64 * 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const NONCE_LABEL = Buffer.from("prime-push-nonce-v1", "utf8");
const AD_LABEL = Buffer.from("prime-push-chunk-v1", "utf8");
const ZSTD_LEVEL = 3;
/** A chunk is stored compressed only when that saves at least this much. */
const MIN_SAVING = 0.05;

/** What is already compressed: sending it through zstd only costs time. */
const COMPRESSED_EXTENSIONS = new Set(
  "zip gz tgz xz zst bz2 7z rar jar war whl jpg jpeg png gif webp heic avif mp3 mp4 m4a mov mkv webm woff woff2 pdf".split(" "),
);

export function isCompressedExtension(path: string): boolean {
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  if (dot < 0 || dot < slash) return false;
  return COMPRESSED_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

export class ChunkError extends Error {
  /** `chunk-corrupt`: the bytes are not what the manifest says. `bad-chunk`: the arguments are not a chunk at all. */
  constructor(
    readonly code: "chunk-corrupt" | "bad-chunk",
    message: string,
  ) {
    super(message);
    this.name = "ChunkError";
  }
}

// ---- codec, naming, keys ------------------------------------------------------

/** The codec id of what this build produces with zstd: it changes whenever the bundled zstd does (a dedup reset, by design). */
export function zstdCodecId(): string {
  const v = process.versions as Record<string, string | undefined>;
  return "zstd-" + (v.zstd ?? "bun-" + (v.bun ?? "unknown"));
}

const CODEC_RE = /^(?:raw|zstd-[0-9A-Za-z._+-]{1,64})$/;

function checkCodec(codec: string): number {
  if (!CODEC_RE.test(codec)) throw new ChunkError("bad-chunk", "unknown codec id");
  return codec === "raw" ? FMT_RAW : FMT_ZSTD;
}

// ---- scope -----------------------------------------------------------------------------
//
// What a push document, an envelope, an answer and a chunk name belong to: a fleet's incarnation, or one device and the push key of that device.
// It is defined here, in the leaf module, and re-exported by `format.ts`, so that no module of this directory imports another in a cycle.

export interface FleetScope {
  kind: "fleet";
  fleet: string;
  incarnation: string;
}
export interface DeviceScope {
  kind: "device";
  deviceId: string;
  /** The id of the device's push key (`KEY_ID_RE`). */
  keyId: string;
}
export type PushScope = FleetScope | DeviceScope;

/** A scope given either whole or, as every fleet caller does, as its two fields. */
export type ScopeSel = { scope: PushScope } | { fleet: string; incarnation: string; scope?: undefined };

export const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** A push key's id: `fleet-crypto.keyIdOf` of its public key, 12 characters of standard base64 (the one format of a key id in this directory). */
export const KEY_ID_RE = /^[A-Za-z0-9+/]{11}=$/;

export function scopeOf(sel: ScopeSel): PushScope {
  if (sel.scope) return sel.scope;
  return { kind: "fleet", fleet: sel.fleet, incarnation: sel.incarnation };
}

/** The two values of a scope that go in slots 1 and 2 of every document, label and info string. */
export function scopeSlots(scope: PushScope): [string, string] {
  return scope.kind === "fleet" ? [scope.fleet, scope.incarnation] : [scope.deviceId, scope.keyId];
}

/**
 * Why a scope cannot be used, or undefined. A fleet scope is not looked at here (each user of it has always checked, or not checked, its names
 * as it does); a device scope must be a device id and a key id, so that no slot can hold a separator.
 */
export function scopeProblem(scope: PushScope): string | undefined {
  if (scope.kind === "fleet") return undefined;
  if (typeof scope.deviceId !== "string" || !DEVICE_ID_RE.test(scope.deviceId)) return "the scope's device id";
  if (typeof scope.keyId !== "string" || !KEY_ID_RE.test(scope.keyId)) return "the scope's key id";
  return undefined;
}

export type NamingContext = {
  /** K: the caller's 32-byte secret for this (gateway, fleet, incarnation), or for this (device, origin, push key). */
  secret: Uint8Array;
} & ScopeSel;

const NAME_LABEL = { fleet: "prime-push-name-v1", device: "prime-push-dev-name-v1" } as const;
const KEY_LABEL = { fleet: "prime-push-key-v1", device: "prime-push-dev-key-v1" } as const;

function derive(which: "name" | "key", ctx: NamingContext, codec: string, plainSha256: Uint8Array): Buffer {
  if (ctx.secret.length !== 32) throw new ChunkError("bad-chunk", "the secret is 32 bytes");
  const scope = scopeOf(ctx);
  const problem = scopeProblem(scope);
  if (problem) throw new ChunkError("bad-chunk", problem);
  const [slot1, slot2] = scopeSlots(scope);
  const label = (which === "name" ? NAME_LABEL : KEY_LABEL)[scope.kind];
  if (plainSha256.length !== 32) throw new ChunkError("bad-chunk", "a plaintext hash is 32 bytes");
  const zero = Buffer.from([0]);
  return createHmac("sha256", ctx.secret)
    .update(label, "utf8")
    .update(zero)
    .update(slot1, "utf8")
    .update(zero)
    .update(slot2, "utf8")
    .update(zero)
    .update(codec, "utf8")
    .update(zero)
    .update(plainSha256)
    .digest();
}

export interface ChunkIdentity {
  objectIdRaw: Buffer;
  /** hex(objectIdRaw): the name in the bucket is `c/<fleet>/<objectId>`, in a URL `c-<objectId>`. */
  objectId: string;
  chunkKey: Buffer;
}

export function chunkIdentity(ctx: NamingContext, codec: string, plainSha256: Uint8Array): ChunkIdentity {
  checkCodec(codec);
  const objectIdRaw = derive("name", ctx, codec, plainSha256);
  return { objectIdRaw, objectId: objectIdRaw.toString("hex"), chunkKey: derive("key", ctx, codec, plainSha256) };
}

// ---- encode ---------------------------------------------------------------------

function chunkAd(objectIdRaw: Uint8Array, plainLen: number, fmt: number): Buffer {
  const tail = Buffer.alloc(5);
  tail.writeUInt32BE(plainLen, 0);
  tail[4] = fmt;
  return Buffer.concat([AD_LABEL, Buffer.from([0]), objectIdRaw, tail]);
}

function nonceFor(chunkKey: Uint8Array, pt: Uint8Array): Buffer {
  const ptHash = createHash("sha256").update(pt).digest();
  return createHmac("sha256", chunkKey).update(NONCE_LABEL).update(Buffer.from([0])).update(ptHash).digest().subarray(0, NONCE_BYTES);
}

export interface EncodedChunk {
  objectId: string;
  codec: string;
  fmt: number;
  /** The bytes to upload. */
  object: Buffer;
  cipherSha256: string;
  cipherLen: number;
  plainSha256: string;
  plainLen: number;
  chunkKey: Buffer;
}

export interface EncodeOptions {
  /** Try zstd. False for what is already compressed (see `isCompressedExtension`). */
  compress?: boolean;
}

export function encodeChunk(ctx: NamingContext, plain: Uint8Array, options: EncodeOptions = {}): EncodedChunk {
  if (plain.length === 0 || plain.length > MAX_PLAIN_BYTES) throw new ChunkError("bad-chunk", `a chunk is 1 to ${MAX_PLAIN_BYTES} bytes`);
  const plainSha256 = createHash("sha256").update(plain).digest();
  let fmt = FMT_RAW;
  let payload: Uint8Array = plain;
  if (options.compress !== false) {
    const packed = zstdCompressSync(plain, { params: { [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
    if (packed.length <= plain.length * (1 - MIN_SAVING)) {
      fmt = FMT_ZSTD;
      payload = packed;
    }
  }
  const codec = fmt === FMT_RAW ? "raw" : zstdCodecId();
  const id = chunkIdentity(ctx, codec, plainSha256);
  const pt = Buffer.concat([Buffer.from([fmt]), payload]);
  const nonce = nonceFor(id.chunkKey, pt);
  const cipher = createCipheriv("aes-256-gcm", id.chunkKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(chunkAd(id.objectIdRaw, plain.length, fmt));
  const object = Buffer.concat([CHUNK_MAGIC, nonce, cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
  return {
    objectId: id.objectId,
    codec,
    fmt,
    object,
    cipherSha256: createHash("sha256").update(object).digest("hex"),
    cipherLen: object.length,
    plainSha256: plainSha256.toString("hex"),
    plainLen: plain.length,
    chunkKey: id.chunkKey,
  };
}

// ---- decode ---------------------------------------------------------------------

interface FrameHeader {
  /** The content size the header declares. */
  declared: number;
  /** Where the first block header starts. */
  blocksAt: number;
  /** Whether a 4-byte content checksum follows the last block. */
  checksum: boolean;
}

function u32le(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
}

/** The header of a plain zstd frame that declares its content size; undefined for anything else (a skippable frame, a dictionary, no size). */
function readFrameHeader(frame: Uint8Array): FrameHeader | undefined {
  if (frame.length < 6) return undefined;
  if (u32le(frame, 0) !== 0xfd2fb528) return undefined;
  const descriptor = frame[4]!;
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  if ((descriptor & 0x08) !== 0) return undefined; // reserved bit
  const dictIdSize = [0, 1, 2, 4][descriptor & 0x03]!;
  if (dictIdSize !== 0) return undefined;
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]!;
  if (fcsSize === 0) return undefined;
  const at = 5 + (singleSegment ? 0 : 1);
  if (frame.length < at + fcsSize) return undefined;
  let declared: number;
  if (fcsSize === 1) declared = frame[at]!;
  else if (fcsSize === 2) declared = (frame[at]! | (frame[at + 1]! << 8)) + 256;
  else if (fcsSize === 4) declared = u32le(frame, at);
  else {
    const high = u32le(frame, at + 4);
    if (high > 0x1fffff) return undefined; // beyond 2^53
    declared = high * 2 ** 32 + u32le(frame, at);
  }
  return { declared, blocksAt: at + fcsSize, checksum: (descriptor & 0x04) !== 0 };
}

/**
 * The content size a zstd frame declares, from its header alone. Returns undefined when it declares none, is not a plain zstd frame,
 * or names a dictionary: such a payload is refused, not decoded.
 */
export function zstdDeclaredSize(frame: Uint8Array): number | undefined {
  return readFrameHeader(frame)?.declared;
}

/**
 * Whether `frame` is exactly one zstd frame: its blocks are walked from the header to the last one (and the checksum, if it has one), and
 * nothing may follow. A decoder accepts trailing bytes, and further frames; a payload that has them is not canonical and is refused.
 */
export function zstdIsSingleFrame(frame: Uint8Array): boolean {
  const header = readFrameHeader(frame);
  if (!header) return false;
  let at = header.blocksAt;
  for (;;) {
    if (at + 3 > frame.length) return false;
    const word = frame[at]! | (frame[at + 1]! << 8) | (frame[at + 2]! << 16);
    const last = (word & 1) === 1;
    const type = (word >> 1) & 3;
    const size = word >> 3;
    if (type === 3) return false; // reserved
    // An RLE block is one byte standing for `size` bytes; the others are `size` bytes long.
    at += 3 + (type === 1 ? 1 : size);
    if (at > frame.length) return false;
    if (last) break;
  }
  if (header.checksum) at += 4;
  return at === frame.length;
}

export interface DecodeInput {
  /** The stored bytes. */
  object: Uint8Array;
  /** From the signed manifest: the chunk's table row. */
  objectId: string;
  codec: string;
  chunkKey: Uint8Array;
  plainLen: number;
  plainSha256: string;
  cipherSha256: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Decode and verify a chunk. Everything it checks is something the signed manifest says: anything that does not match is `chunk-corrupt`. */
export function decodeChunk(input: DecodeInput): Buffer {
  const fmt = checkCodec(input.codec);
  if (!HEX64.test(input.objectId) || !HEX64.test(input.plainSha256) || !HEX64.test(input.cipherSha256)) throw new ChunkError("bad-chunk", "a hash or object id is not 64 hex digits");
  if (input.chunkKey.length !== 32) throw new ChunkError("bad-chunk", "a chunk key is 32 bytes");
  if (!Number.isSafeInteger(input.plainLen) || input.plainLen < 1 || input.plainLen > MAX_PLAIN_BYTES) throw new ChunkError("bad-chunk", "plainLen out of range");

  const object = input.object;
  if (object.length > MAX_OBJECT_BYTES) throw new ChunkError("chunk-corrupt", "the object is larger than a chunk can be");
  if (object.length < CHUNK_MAGIC.length + NONCE_BYTES + 1 + TAG_BYTES) throw new ChunkError("chunk-corrupt", "the object is too short");
  if (createHash("sha256").update(object).digest("hex") !== input.cipherSha256) throw new ChunkError("chunk-corrupt", "the object's hash is not the manifest's");
  if (!Buffer.from(object.subarray(0, 4)).equals(CHUNK_MAGIC)) throw new ChunkError("chunk-corrupt", "not a chunk object");

  const nonce = Buffer.from(object.subarray(4, 4 + NONCE_BYTES));
  const tag = Buffer.from(object.subarray(object.length - TAG_BYTES));
  const ct = object.subarray(4 + NONCE_BYTES, object.length - TAG_BYTES);
  const objectIdRaw = Buffer.from(input.objectId, "hex");
  let pt: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", input.chunkKey, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(chunkAd(objectIdRaw, input.plainLen, fmt));
    decipher.setAuthTag(tag);
    pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new ChunkError("chunk-corrupt", "the chunk does not open under its key and name");
  }
  if (pt.length < 1 || pt[0] !== fmt) throw new ChunkError("chunk-corrupt", "the format byte is not the codec's");
  // The nonce is a function of the plaintext, so a stored nonce that is not that function is not what an honest caller made.
  if (!timingSafeEqual(nonceFor(input.chunkKey, pt), nonce)) throw new ChunkError("chunk-corrupt", "the nonce is not the chunk's");

  const payload = pt.subarray(1);
  let plain: Buffer;
  if (fmt === FMT_RAW) {
    plain = Buffer.from(payload);
  } else {
    // A frame that does not declare exactly plainLen is refused before any byte is decoded.
    if (zstdDeclaredSize(payload) !== input.plainLen) throw new ChunkError("chunk-corrupt", "the zstd frame does not declare the manifest's length");
    try {
      plain = zstdDecompressSync(payload, { maxOutputLength: input.plainLen });
    } catch {
      throw new ChunkError("chunk-corrupt", "the zstd payload does not decode within its length");
    }
  }
  if (plain.length !== input.plainLen) throw new ChunkError("chunk-corrupt", "the decoded length is not the manifest's");
  if (fmt === FMT_ZSTD && !zstdIsSingleFrame(payload)) throw new ChunkError("chunk-corrupt", "the zstd payload is not exactly one frame");
  if (createHash("sha256").update(plain).digest("hex") !== input.plainSha256) throw new ChunkError("chunk-corrupt", "the plaintext's hash is not the manifest's");
  return plain;
}
