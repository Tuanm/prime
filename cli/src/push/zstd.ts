// zstd for the documents (plans, manifests, answers): one frame, level 3, and a bounded decode.
//
// The decode never trusts the frame: it must declare its content size, that size must be within the caller's limit, and the decoder is
// node:zlib's with `maxOutputLength` set to that size (Bun.zstdDecompressSync ignores such a limit, so it is never used).

import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { zstdDeclaredSize, zstdIsSingleFrame } from "./chunk.ts";

export class ZstdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZstdError";
  }
}

export function zstdPack(data: Uint8Array): Buffer {
  return zstdCompressSync(data, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } });
}

/** Decode a frame that declares its size, if that size is at most `maxBytes`. Throws `ZstdError` otherwise. */
export function zstdUnpack(frame: Uint8Array, maxBytes: number): Buffer {
  const declared = zstdDeclaredSize(frame);
  if (declared === undefined) throw new ZstdError("the zstd frame declares no content size");
  if (declared > maxBytes) throw new ZstdError("the zstd frame declares more than the limit");
  let out: Buffer;
  try {
    out = zstdDecompressSync(frame, { maxOutputLength: declared });
  } catch {
    throw new ZstdError("the zstd frame does not decode within its declared size");
  }
  if (out.length !== declared) throw new ZstdError("the decoded size is not the declared one");
  if (!zstdIsSingleFrame(frame)) throw new ZstdError("the zstd data is not exactly one frame");
  return out;
}
