// Client-side encryption for `prime files upload --e2ee`.
//
// The gateway stores only an encrypted stream and an opaque metadata envelope;
// this machine holds the 32-byte master key (beside the config by default) and
// decrypts downloads and listing metadata locally.
//
// Content format (all integers big-endian):
//   header = utf8("prime-file-e2ee-v1\n") ‖ u64(plaintext length)
//   frame  = nonce(12 bytes) ‖ AES-256-GCM(contentKey, nonce, plaintext chunk, AD)
//   chunks are FILE_CHUNK_SIZE bytes, except the last (1..FILE_CHUNK_SIZE)
//   AD     = utf8("prime-file-e2ee-v1\n<chunk index>\n<total plaintext length>")
//
// Metadata envelope (base64url JSON in X-Prime-File-E2EE-Meta):
//   {"v":1,"nonce":b64u,"ct":b64u} where ct is AES-256-GCM(metaKey, nonce,
//   JSON({name, content_type, size}), AD = "prime-file-meta-v1\n<deviceId>").

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { besideConfig } from "./config.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { openKeyMode } from "./private-file.ts";

export const FILE_E2EE_HEADER = "x-prime-file-e2ee";
export const FILE_E2EE_META_HEADER = "x-prime-file-e2ee-meta";
export const FILE_E2EE_MAGIC = Buffer.from("prime-file-e2ee-v1\n", "utf8");
export const FILE_E2EE_HEADER_LEN = FILE_E2EE_MAGIC.length + 8;
export const FILE_E2EE_CHUNK_SIZE = 1024 * 1024;
export const FILE_E2EE_FRAME_OVERHEAD = 12 + 16;

export class FileE2eeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "FileE2eeError";
  }
}

export interface FileE2eeMeta {
  name: string;
  content_type: string;
  size: number;
}

export function fileStorageKeyPath(explicit?: string): string {
  if (explicit !== undefined && explicit !== "") return resolve(explicit);
  const env = process.env.PRIME_FILE_E2EE_KEY;
  if (env && env.trim() !== "") return resolve(env.trim());
  return besideConfig("file-e2ee.key");
}

function decodeKey(text: string, path: string): Buffer {
  const compact = text.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(compact)) throw new FileE2eeError("bad-key", `${path}: not a 32-byte base64url key`);
  const key = Buffer.from(compact, "base64url");
  if (key.length !== 32) throw new FileE2eeError("bad-key", `${path}: not a 32-byte base64url key`);
  return key;
}

export function loadFileStorageKey(path: string): Buffer {
  if (!existsSync(path)) throw new FileE2eeError("no-key", `no files E2EE key at ${path}`);
  const mode = openKeyMode(path);
  if (mode) throw new FileE2eeError("bad-key", `${path}: the key file is readable by others (mode ${mode}); run: chmod 600 ${path}`);
  return decodeKey(readFileSync(path, "utf8"), path);
}

/** Load the key, making one on first use (0600, race-safe). */
export function loadOrCreateFileStorageKey(path: string): Buffer {
  if (existsSync(path)) return loadFileStorageKey(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const body = key.toString("base64url") + "\n";
  const scratch = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(scratch, body, { mode: 0o600 });
    try {
      linkSync(scratch, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return loadFileStorageKey(path);
      try {
        writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      } catch (second) {
        if ((second as NodeJS.ErrnoException).code === "EEXIST") return loadFileStorageKey(path);
        throw second;
      }
    }
  } finally {
    rmSync(scratch, { force: true });
  }
  try {
    chmodSync(path, 0o600);
  } catch {}
  return decodeKey(body, path);
}

export function writeFileStorageKey(path: string, key: Buffer): void {
  if (key.length !== 32) throw new FileE2eeError("bad-key", "a files E2EE key is 32 bytes");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, key.toString("base64url") + "\n", 0o600);
  try {
    chmodSync(path, 0o600);
  } catch {}
}

function subkey(master: Buffer, label: string): Buffer {
  return createHmac("sha256", master).update(label).digest();
}
const contentKeyOf = (master: Buffer): Buffer => subkey(master, "prime-file-content-v1");
const metaKeyOf = (master: Buffer): Buffer => subkey(master, "prime-file-meta-v1");

function metaAad(deviceId: string): Buffer {
  return Buffer.from(`prime-file-meta-v1\n${deviceId}`, "utf8");
}

export function encryptFileMetaWithKey(master: Buffer, deviceId: string, meta: FileE2eeMeta): string {
  if (!deviceId || typeof meta.name !== "string" || typeof meta.content_type !== "string" || !Number.isSafeInteger(meta.size) || meta.size < 0) {
    throw new FileE2eeError("bad-meta", "invalid files E2EE metadata");
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", metaKeyOf(master), nonce, { authTagLength: 16 });
  cipher.setAAD(metaAad(deviceId));
  const ct = Buffer.concat([cipher.update(JSON.stringify(meta), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return Buffer.from(JSON.stringify({ v: 1, nonce: nonce.toString("base64url"), ct: ct.toString("base64url") }), "utf8").toString("base64url");
}

export function decryptFileMeta(master: Buffer, deviceId: string, token: string): FileE2eeMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new FileE2eeError("bad-meta", "the files E2EE metadata is not valid");
  }
  const e = parsed as { v?: unknown; nonce?: unknown; ct?: unknown } | null;
  if (!e || e.v !== 1 || typeof e.nonce !== "string" || typeof e.ct !== "string") throw new FileE2eeError("bad-meta", "not a files E2EE metadata envelope");
  const nonce = Buffer.from(e.nonce, "base64url");
  const ct = Buffer.from(e.ct, "base64url");
  if (nonce.length !== 12 || ct.length < 17) throw new FileE2eeError("bad-meta", "invalid files E2EE metadata envelope");
  let plain: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", metaKeyOf(master), nonce, { authTagLength: 16 });
    decipher.setAAD(metaAad(deviceId));
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    throw new FileE2eeError("bad-meta", "the files E2EE metadata does not open with this key");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(plain);
  } catch {
    throw new FileE2eeError("bad-meta", "the decrypted files metadata is not JSON");
  }
  const m = raw as Partial<FileE2eeMeta> | null;
  if (!m || typeof m.name !== "string" || typeof m.content_type !== "string" || !Number.isSafeInteger(m.size) || (m.size as number) < 0) {
    throw new FileE2eeError("bad-meta", "the decrypted files metadata is malformed");
  }
  return { name: m.name, content_type: m.content_type, size: m.size as number };
}

export function fileCipherSize(plainSize: number): number {
  if (!Number.isSafeInteger(plainSize) || plainSize < 0) throw new FileE2eeError("bad-size", "invalid file size");
  if (plainSize === 0) return FILE_E2EE_HEADER_LEN;
  const full = Math.floor(plainSize / FILE_E2EE_CHUNK_SIZE);
  const rest = plainSize % FILE_E2EE_CHUNK_SIZE;
  return FILE_E2EE_HEADER_LEN + full * (FILE_E2EE_CHUNK_SIZE + FILE_E2EE_FRAME_OVERHEAD) + (rest > 0 ? rest + FILE_E2EE_FRAME_OVERHEAD : 0);
}

function chunkAad(index: number, totalSize: number): Buffer {
  return Buffer.from(`prime-file-e2ee-v1\n${index}\n${totalSize}`, "utf8");
}

function chunkPlainLength(totalSize: number, index: number): number {
  const start = index * FILE_E2EE_CHUNK_SIZE;
  return Math.min(FILE_E2EE_CHUNK_SIZE, totalSize - start);
}

/** Encrypt a byte stream of known plaintext length into the framed ciphertext format. */
export function encryptFileStream(source: ReadableStream<Uint8Array>, totalSize: number, master: Buffer): ReadableStream<Uint8Array> {
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) throw new FileE2eeError("bad-size", "E2EE files must be non-empty");
  const key = contentKeyOf(master);
  const reader = source.getReader();
  const header = Buffer.alloc(FILE_E2EE_HEADER_LEN);
  FILE_E2EE_MAGIC.copy(header, 0);
  header.writeBigUInt64BE(BigInt(totalSize), FILE_E2EE_MAGIC.length);
  let headerSent = false;
  let index = 0;
  let read = 0;
  let buffer = Buffer.alloc(FILE_E2EE_CHUNK_SIZE);
  let filled = 0;
  let pending = Buffer.alloc(0);
  let sourceDone = false;
  let ended = false;

  const sealChunk = (plain: Buffer): Buffer => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(chunkAad(index, totalSize));
    const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    index++;
    return Buffer.concat([nonce, ct]);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(new Uint8Array(header));
        return;
      }
      while (!ended) {
        if (filled === FILE_E2EE_CHUNK_SIZE) {
          const frame = sealChunk(buffer);
          buffer = Buffer.alloc(FILE_E2EE_CHUNK_SIZE);
          filled = 0;
          controller.enqueue(new Uint8Array(frame));
          return;
        }
        if (sourceDone) {
          if (filled > 0) {
            if (read !== totalSize) {
              controller.error(new FileE2eeError("size-mismatch", `file changed while encrypting: read ${read} of ${totalSize} bytes`));
              return;
            }
            const frame = sealChunk(buffer.subarray(0, filled));
            filled = 0;
            buffer = Buffer.alloc(0);
            ended = true;
            controller.enqueue(new Uint8Array(frame));
            controller.close();
            return;
          }
          if (read !== totalSize) {
            controller.error(new FileE2eeError("size-mismatch", `file changed while encrypting: read ${read} of ${totalSize} bytes`));
            return;
          }
          ended = true;
          controller.close();
          return;
        }
        if (pending.length > 0) {
          const room = FILE_E2EE_CHUNK_SIZE - filled;
          const take = Math.min(room, pending.length);
          pending.copy(buffer, filled, 0, take);
          filled += take;
          read += take;
          pending = pending.subarray(take);
          if (read > totalSize) {
            void reader.cancel().catch(() => {});
            controller.error(new FileE2eeError("size-mismatch", "the file grew while it was being encrypted"));
            return;
          }
          continue;
        }
        const next = await reader.read();
        if (next.done) {
          sourceDone = true;
        } else if (next.value && next.value.byteLength > 0) {
          pending = Buffer.from(next.value);
        }
      }
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => {});
    },
  });
}

/** Streaming decryptor for a downloaded ciphertext file. */
export class FileE2eeDecryptor {
  private readonly key: Buffer;
  private chunks: (Buffer | undefined)[] = [];
  private readIndex = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private headerChecked = false;
  private chunkIndex: number;
  private readonly totalChunks: number;
  private plainWritten = 0;

  constructor(
    master: Buffer,
    private readonly totalSize: number,
    startChunkIndex = 0,
  ) {
    this.key = contentKeyOf(master);
    this.chunkIndex = startChunkIndex;
    this.totalChunks = Math.ceil(totalSize / FILE_E2EE_CHUNK_SIZE);
    this.headerChecked = startChunkIndex > 0;
    this.plainWritten = startChunkIndex * FILE_E2EE_CHUNK_SIZE;
  }

  get written(): number {
    return this.plainWritten;
  }

  get complete(): boolean {
    return this.headerChecked && this.chunkIndex >= this.totalChunks;
  }

  private append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const copy = Buffer.from(chunk);
    this.chunks.push(copy);
    this.bufferedBytes += copy.length;
  }

  private dropChunk(): void {
    this.chunks[this.readIndex] = undefined;
    this.readIndex++;
    this.headOffset = 0;
    if (this.readIndex >= 64 && this.readIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.readIndex);
      this.readIndex = 0;
    }
  }

  /**
   * Consume exactly `length` buffered bytes. A frame that sits inside one incoming chunk is returned as a
   * view (no copy); only a frame split over chunks is copied once, so a file streamed in small pieces
   * stays linear instead of re-copying its buffer on every chunk.
   */
  private take(length: number): Buffer | null {
    if (this.bufferedBytes < length) return null;
    if (length === 0) return Buffer.alloc(0);
    const first = this.chunks[this.readIndex]!;
    const available = first.length - this.headOffset;
    if (available >= length) {
      const out = first.subarray(this.headOffset, this.headOffset + length);
      this.headOffset += length;
      this.bufferedBytes -= length;
      if (this.headOffset === first.length) this.dropChunk();
      return out;
    }
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = this.chunks[this.readIndex]!;
      const take = Math.min(chunk.length - this.headOffset, length - written);
      chunk.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      if (this.headOffset === chunk.length) this.dropChunk();
    }
    this.bufferedBytes -= length;
    return out;
  }

  feed(chunk: Uint8Array): Buffer[] {
    this.append(chunk);
    const out: Buffer[] = [];
    if (!this.headerChecked) {
      if (this.bufferedBytes < FILE_E2EE_HEADER_LEN) return out;
      const header = this.take(FILE_E2EE_HEADER_LEN)!;
      const observed = header.subarray(0, FILE_E2EE_MAGIC.length);
      if (!observed.equals(FILE_E2EE_MAGIC)) throw new FileE2eeError("bad-envelope", "not a prime files E2EE stream");
      const declared = Number(header.readBigUInt64BE(FILE_E2EE_MAGIC.length));
      if (declared !== this.totalSize) throw new FileE2eeError("bad-envelope", "the files E2EE stream length does not match its metadata");
      this.headerChecked = true;
    }
    while (this.chunkIndex < this.totalChunks) {
      const plainLen = chunkPlainLength(this.totalSize, this.chunkIndex);
      const frameLen = 12 + plainLen + 16;
      if (this.bufferedBytes < frameLen) break;
      const frame = this.take(frameLen)!;
      const nonce = frame.subarray(0, 12);
      const ct = frame.subarray(12, frameLen);
      try {
        const decipher = createDecipheriv("aes-256-gcm", this.key, nonce, { authTagLength: 16 });
        decipher.setAAD(chunkAad(this.chunkIndex, this.totalSize));
        decipher.setAuthTag(ct.subarray(ct.length - 16));
        const plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
        if (plain.length !== plainLen) throw new Error("wrong chunk length");
        out.push(plain);
        this.plainWritten += plain.length;
      } catch (err) {
        if (err instanceof FileE2eeError) throw err;
        throw new FileE2eeError("bad-envelope", "the files E2EE stream does not open with this key");
      }
      this.chunkIndex++;
    }
    if (this.complete && this.bufferedBytes > 0) throw new FileE2eeError("bad-envelope", "unexpected trailing bytes in the files E2EE stream");
    return out;
  }

  finish(): void {
    if (!this.complete) throw new FileE2eeError("bad-envelope", "the files E2EE stream ended early");
  }
}

/** Resume offset in the ciphertext for a plaintext offset that is a whole number of chunks. */
export function fileResumeCipherOffset(plainOffset: number): number {
  if (plainOffset === 0) return 0;
  if (plainOffset % FILE_E2EE_CHUNK_SIZE !== 0) {
    throw new FileE2eeError("bad-resume", `an encrypted download can resume only at a ${FILE_E2EE_CHUNK_SIZE}-byte chunk boundary; download it again without --resume`);
  }
  return FILE_E2EE_HEADER_LEN + (plainOffset / FILE_E2EE_CHUNK_SIZE) * (FILE_E2EE_CHUNK_SIZE + FILE_E2EE_FRAME_OVERHEAD);
}
