// Content-defined chunking for big files: FastCDC (Xia et al., 2016) with normalized chunking level 2 and a 32-bit gear hash.
//
//   fp = (fp << 1) + GEAR[byte]       GEAR[i] = first 4 bytes, big endian, of SHA-256("prime-push-gear-v1" ‖ u8(i))
//   MIN 512 KiB, AVG 2 MiB, MAX 8 MiB
//   MASK_S (used below AVG): 23 high bits.   MASK_L (used from AVG on): 19 high bits.
//
// A chunk ends after the first byte at which `fp & mask === 0`, looking only from MIN bytes into the chunk (the hash starts at zero
// there), or at MAX. The cut points depend only on the bytes, never on how the input was split into reads, so the same file always
// gives the same chunks, and an insertion moves the cuts near it and little else.
//
// Streaming: `FastCdc` holds at most MAX bytes of the chunk being found. Nothing here holds a whole file.

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export const CDC_MIN = 512 * 1024;
export const CDC_AVG = 2 * 1024 * 1024;
export const CDC_MAX = 8 * 1024 * 1024;

export interface CdcOptions {
  min: number;
  /** A power of two. */
  avg: number;
  max: number;
}

export const DEFAULT_CDC: CdcOptions = { min: CDC_MIN, avg: CDC_AVG, max: CDC_MAX };

const GEAR = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  const digest = createHash("sha256").update("prime-push-gear-v1").update(Buffer.from([i])).digest();
  GEAR[i] = digest.readInt32BE(0);
}

/** The gear table entry for a byte value (exported so that a test can pin the table). */
export function gearOf(byte: number): number {
  return GEAR[byte & 0xff]! >>> 0;
}

/** The mask with `bits` high bits set, as a signed 32-bit integer for `&`. */
function highMask(bits: number): number {
  if (bits < 1 || bits > 32) throw new RangeError("mask bits out of range");
  return (0xffffffff << (32 - bits)) | 0;
}

export function cdcMasks(avg: number): { small: number; large: number } {
  const bits = Math.log2(avg);
  if (!Number.isInteger(bits) || bits < 3) throw new RangeError("avg must be a power of two");
  return { small: highMask(bits + 2), large: highMask(bits - 2) };
}

/** Streaming chunker: `push` the bytes as they are read, then `finish`. Each call returns the chunks that are complete. */
export class FastCdc {
  private readonly min: number;
  private readonly avg: number;
  private readonly max: number;
  private readonly maskS: number;
  private readonly maskL: number;
  private readonly buf: Buffer;
  private len = 0;
  /** Where the scan stands in `buf` and the hash there: the scan is resumed, never repeated. */
  private pos: number;
  private fp = 0;

  constructor(options: CdcOptions = DEFAULT_CDC) {
    if (!(options.min > 0 && options.min < options.avg && options.avg < options.max)) throw new RangeError("need 0 < min < avg < max");
    this.min = options.min;
    this.avg = options.avg;
    this.max = options.max;
    const masks = cdcMasks(options.avg);
    this.maskS = masks.small;
    this.maskL = masks.large;
    this.buf = Buffer.allocUnsafe(this.max);
    this.pos = this.min;
  }

  /** Bytes held back, waiting for the next cut. At most MAX. */
  get pending(): number {
    return this.len;
  }

  /** The cut (chunk length) found in `buf[0..len)`, or -1 when more bytes are needed. A chunk of MAX bytes is always cut. */
  private scan(): number {
    const buf = this.buf;
    const gear = GEAR;
    const end = Math.min(this.len, this.max);
    let i = this.pos;
    let fp = this.fp;
    const normal = Math.min(this.avg, end);
    const maskS = this.maskS;
    for (; i < normal; i++) {
      fp = ((fp << 1) + gear[buf[i]!]!) | 0;
      if ((fp & maskS) === 0) {
        this.pos = this.min;
        this.fp = 0;
        return i + 1;
      }
    }
    const maskL = this.maskL;
    for (; i < end; i++) {
      fp = ((fp << 1) + gear[buf[i]!]!) | 0;
      if ((fp & maskL) === 0) {
        this.pos = this.min;
        this.fp = 0;
        return i + 1;
      }
    }
    if (end >= this.max) {
      this.pos = this.min;
      this.fp = 0;
      return this.max;
    }
    this.pos = i;
    this.fp = fp;
    return -1;
  }

  private cut(length: number, out: Buffer[]): void {
    out.push(Buffer.from(this.buf.subarray(0, length)));
    this.buf.copyWithin(0, length, this.len);
    this.len -= length;
  }

  push(data: Uint8Array): Buffer[] {
    const out: Buffer[] = [];
    let offset = 0;
    while (offset < data.length) {
      const take = Math.min(this.max - this.len, data.length - offset);
      this.buf.set(data.subarray(offset, offset + take), this.len);
      this.len += take;
      offset += take;
      // Cut as often as the held bytes allow: after a cut the rest of them are the start of the next chunk.
      for (;;) {
        if (this.len <= this.min) break;
        const length = this.scan();
        if (length < 0) break;
        this.cut(length, out);
      }
    }
    return out;
  }

  /** The end of the input: what is held is the last chunk (it may be shorter than MIN). */
  finish(): Buffer[] {
    const out: Buffer[] = [];
    while (this.len > 0) {
      const length = this.len > this.min ? this.scan() : -1;
      this.cut(length < 0 ? this.len : length, out);
    }
    this.pos = this.min;
    this.fp = 0;
    return out;
  }
}

/** Chunk an async byte source. */
export async function* cdcChunks(source: AsyncIterable<Uint8Array>, options: CdcOptions = DEFAULT_CDC): AsyncGenerator<Buffer> {
  const cdc = new FastCdc(options);
  for await (const piece of source) {
    for (const chunk of cdc.push(piece)) yield chunk;
  }
  for (const chunk of cdc.finish()) yield chunk;
}

/**
 * Read a file in blocks (1 MiB by default), never the whole of it at once. Every block is a view of one buffer that is reused for the
 * next read: a consumer must copy what it keeps (`FastCdc.push` does).
 */
export async function* readBlocks(path: string, blockBytes = 1024 * 1024): AsyncGenerator<Buffer> {
  const handle = await open(path, "r");
  try {
    const block = Buffer.allocUnsafe(blockBytes);
    for (;;) {
      const { bytesRead } = await handle.read(block, 0, blockBytes, null);
      if (bytesRead === 0) return;
      yield block.subarray(0, bytesRead);
    }
  } finally {
    await handle.close();
  }
}

/** The chunks of a file, in order. */
export function chunkFile(path: string, options: CdcOptions = DEFAULT_CDC): AsyncGenerator<Buffer> {
  return cdcChunks(readBlocks(path), options);
}
