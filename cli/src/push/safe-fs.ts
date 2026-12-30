// Regular-file reads for the host-only push staging area: no symlink following, no blocking on FIFOs, and a hard
// byte cap. The staging tree sits in a directory a sandboxed space can write, so every read is treated as hostile.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { open as openAsync } from "node:fs/promises";

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const CHUNK = 1024 * 1024;

/** Read a regular file at most `maxBytes` long. Throws on a symlink, FIFO/device, oversized file or read error. */
export function readRegularFileSync(file: string, maxBytes: number): Buffer {
  const fd = openSync(file, READ_FLAGS);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if (st.size > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, maxBytes)));
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** Async version, for the host process that must not block its event loop. */
export async function readRegularFileAsync(file: string, maxBytes: number): Promise<Buffer> {
  const fh = await openAsync(file, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if (st.size > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, maxBytes)));
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error(`${file} is larger than ${maxBytes} bytes`);
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close();
  }
}

export const SAFE_READ_FLAGS = READ_FLAGS;
