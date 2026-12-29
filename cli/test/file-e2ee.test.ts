// Client-side files E2EE: key/content format unit tests and the CLI against a mock files gateway.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { safeDownloadName } from "../src/files";
import {
  decryptFileMeta,
  encryptFileMetaWithKey,
  encryptFileStream,
  fileCipherSize,
  fileResumeCipherOffset,
  FileE2eeDecryptor,
  FileE2eeError,
  FILE_E2EE_CHUNK_SIZE,
  loadOrCreateFileStorageKey,
  loadFileStorageKey,
} from "../src/file-e2ee";

const SCRATCH = mkdtempSync(join(tmpdir(), "prime-file-e2ee-test-"));
const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function streamOf(bytes: Uint8Array, chunk = 200_000): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out.push(Buffer.from(chunk));
  return Buffer.concat(out);
}

describe("files E2EE format", () => {
  test("download names are reduced to one plain file name", () => {
    expect(safeDownloadName("report.pdf", "id")).toBe("report.pdf");
    expect(safeDownloadName("../../etc/passwd", "id")).toBe("passwd");
    expect(safeDownloadName("a\\b\\c.txt", "id")).toBe("c.txt");
    expect(safeDownloadName("..", "id")).toBe("id");
    expect(safeDownloadName("", "id")).toBe("id");
    expect(safeDownloadName("..", "../evil")).toBe("evil");
    expect(safeDownloadName("", "..")).toBe("download");
    expect(safeDownloadName("bad\r\nname.txt", "id")).toBe("badname.txt");
  });

  test("the local key is created 0600, reloaded, and metadata round-trips only for its device and key", () => {
    const path = join(SCRATCH, "files.key");
    const key = loadOrCreateFileStorageKey(path);
    expect(key.length).toBe(32);
    expect(loadFileStorageKey(path).equals(key)).toBe(true);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const token = encryptFileMetaWithKey(key, "dev-1", { name: "idea.txt", content_type: "text/plain", size: 123 });
    expect(decryptFileMeta(key, "dev-1", token)).toEqual({ name: "idea.txt", content_type: "text/plain", size: 123 });
    expect(() => decryptFileMeta(key, "dev-2", token)).toThrow(FileE2eeError);
    const other = randomBytes(32);
    expect(() => decryptFileMeta(other, "dev-1", token)).toThrow(FileE2eeError);
    expect(() => loadFileStorageKey(join(SCRATCH, "absent.key"))).toThrow(FileE2eeError);
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      expect(() => loadFileStorageKey(path)).toThrow(/readable by others/);
      chmodSync(path, 0o600);
    }
  });

  test("stream encryption round-trips at exact and partial chunk boundaries, and opens only with the right key", async () => {
    for (const size of [1, 100, FILE_E2EE_CHUNK_SIZE - 1, FILE_E2EE_CHUNK_SIZE, FILE_E2EE_CHUNK_SIZE + 1, FILE_E2EE_CHUNK_SIZE * 2 + 333]) {
      const key = randomBytes(32);
      const plain = randomBytes(size);
      const cipher = await readAll(encryptFileStream(streamOf(plain), plain.length, key));
      expect(cipher.length).toBe(fileCipherSize(size));
      const decryptor = new FileE2eeDecryptor(key, size);
      const got: Buffer[] = [];
      for (let at = 0; at < cipher.length; at += 7777) got.push(...decryptor.feed(cipher.subarray(at, at + 7777)));
      decryptor.finish();
      expect(Buffer.concat(got).equals(plain)).toBe(true);
      expect(decryptor.written).toBe(size);
      const wrong = new FileE2eeDecryptor(randomBytes(32), size);
      expect(() => wrong.feed(cipher)).toThrow(FileE2eeError);
    }
  });

  test("streams that arrive in small pieces still open, and a changed source fails closed", async () => {
    const key = randomBytes(32);
    const size = FILE_E2EE_CHUNK_SIZE + 333;
    const plain = randomBytes(size);
    const cipher = await readAll(encryptFileStream(streamOf(plain, 150_000), size, key));
    const decryptor = new FileE2eeDecryptor(key, size);
    const got: Buffer[] = [];
    for (let at = 0; at < cipher.length; at += 4099) got.push(...decryptor.feed(cipher.subarray(at, at + 4099)));
    decryptor.finish();
    expect(Buffer.concat(got).equals(plain)).toBe(true);

    const empty = new FileE2eeDecryptor(key, 0);
    expect(() => empty.finish()).toThrow(FileE2eeError); // even a zero-length file still needs its authenticated header

    await expect(readAll(encryptFileStream(streamOf(plain.subarray(0, size - 5)), size, key))).rejects.toThrow(FileE2eeError);
    await expect(readAll(encryptFileStream(streamOf(Buffer.concat([plain, Buffer.from("extra")])), size, key))).rejects.toThrow(FileE2eeError);
  });

  test("tampering, truncation and corrupt metadata fail closed; a chunk-boundary resume opens the rest", async () => {
    const key = randomBytes(32);
    const size = FILE_E2EE_CHUNK_SIZE * 2 + 17;
    const plain = randomBytes(size);
    const cipher = await readAll(encryptFileStream(streamOf(plain), size, key));
    const bad = Buffer.from(cipher);
    bad[FILE_E2EE_CHUNK_SIZE + 200] ^= 0x01;
    const d = new FileE2eeDecryptor(key, size);
    const fed: Buffer[] = [];
    expect(() => {
      for (let at = 0; at < bad.length; at += 1000) fed.push(...d.feed(bad.subarray(at, at + 1000)));
      d.finish();
    }).toThrow(FileE2eeError);

    const short = cipher.subarray(0, cipher.length - 10);
    const d2 = new FileE2eeDecryptor(key, size);
    expect(() => d2.feed(short)).not.toThrow();
    expect(() => d2.finish()).toThrow(FileE2eeError);

    const offset = fileResumeCipherOffset(FILE_E2EE_CHUNK_SIZE);
    const d3 = new FileE2eeDecryptor(key, size, 1);
    const rest = d3.feed(cipher.subarray(offset));
    d3.finish();
    expect(Buffer.concat([plain.subarray(0, FILE_E2EE_CHUNK_SIZE), ...rest]).equals(plain)).toBe(true);
    expect(() => fileResumeCipherOffset(10)).toThrow(FileE2eeError);
  });
});

// ---- CLI integration -------------------------------------------------------------------------------------------------

interface Rec {
  id: string;
  name: string;
  size: number;
  content_type: string;
  created_at: number;
  expires_at: number;
  bytes: Uint8Array;
  e2ee_meta?: string;
}

function mockFilesGateway() {
  const records = new Map<string, Rec>();
  const seen: { method: string; path: string; range: string | null; e2ee: string | null; meta: string | null }[] = [];
  let counter = 0;
  const view = (r: Rec) => ({
    id: r.id,
    name: r.name,
    size: r.bytes.byteLength,
    content_type: r.content_type,
    created_at: new Date(r.created_at).toISOString(),
    expires_at: new Date(r.expires_at).toISOString(),
    expires_in_ms: r.expires_at - Date.now(),
    status: "ready",
    protected: false,
    ...(r.e2ee_meta ? { e2ee: true, e2ee_meta: r.e2ee_meta } : {}),
    download_url: "http://mock/api/files/" + r.id,
    page_url: "http://mock/files/" + r.id,
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({ method: req.method, path: url.pathname, range: req.headers.get("range"), e2ee: req.headers.get("x-prime-file-e2ee"), meta: req.headers.get("x-prime-file-e2ee-meta") });
      if (url.pathname === "/api/files" && req.method === "POST") {
        const body = new Uint8Array(await req.arrayBuffer());
        const id = createHash("md5").update("id" + ++counter).digest("hex");
        const now = Date.now();
        const rec: Rec = {
          id,
          name: url.searchParams.get("name") ?? "",
          size: body.length,
          content_type: req.headers.get("content-type") ?? "application/octet-stream",
          created_at: now,
          expires_at: now + 86_400_000,
          bytes: body,
          ...(req.headers.get("x-prime-file-e2ee-meta") ? { e2ee_meta: req.headers.get("x-prime-file-e2ee-meta")! } : {}),
        };
        records.set(id, rec);
        return Response.json({ ok: true, file: view(rec) }, { status: 201 });
      }
      if (url.pathname === "/api/files" && req.method === "GET") {
        return Response.json({ files: [...records.values()].map(view), usage: { count: records.size, bytes: 0 } });
      }
      const m = /^\/api\/files\/([a-f0-9]{32})$/.exec(url.pathname);
      if (m) {
        const rec = records.get(m[1]!);
        if (!rec) return Response.json({ error: "not found" }, { status: 404 });
        if (req.method === "DELETE") {
          records.delete(rec.id);
          return Response.json({ ok: true, removed: true });
        }
        const headers = new Headers({
          "content-type": rec.content_type,
          "content-disposition": `attachment; filename="${rec.name}"`,
          "x-content-type-options": "nosniff",
        });
        if (rec.e2ee_meta) {
          headers.set("x-prime-file-e2ee", "1");
          headers.set("x-prime-file-e2ee-meta", rec.e2ee_meta);
        }
        const range = /^bytes=(\d+)-$/.exec(req.headers.get("range") ?? "");
        if (range) {
          const start = Number(range[1]);
          const bytes = rec.bytes.slice(start);
          headers.set("content-range", `bytes ${start}-${rec.bytes.length - 1}/${rec.bytes.length}`);
          headers.set("content-length", String(bytes.length));
          return new Response(bytes, { status: 206, headers });
        }
        headers.set("content-length", String(rec.bytes.length));
        return new Response(rec.bytes, { status: 200, headers });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, records, seen };
}

async function prime(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    cwd: SCRATCH,
    env: { PATH: process.env.PATH ?? "", HOME: SCRATCH, PRIME_CONFIG: join(SCRATCH, "config.yaml"), NO_COLOR: "1", PRIME_GATEWAY_URL: "", PRIME_DEVICE_TOKEN: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out, err };
}

describe("prime files --e2ee through a gateway", () => {
  const gw = mockFilesGateway();
  afterAll(() => gw.server.stop(true));

  test("upload stores ciphertext, list opens metadata, download decrypts (including stdout and resume), and legacy stays plain", async () => {
    const keyPath = join(SCRATCH, "cli-file.key");
    const src = join(SCRATCH, "plain.txt");
    const plain = Buffer.concat([Buffer.from("PRIME-FILES-E2EE-MARKER\n"), randomBytes(FILE_E2EE_CHUNK_SIZE + 5000)]);
    writeFileSync(src, plain);
    const base = ["--gateway", "http://127.0.0.1:" + gw.server.port, "--device", "dev-1", "--token", "tok-1"];

    const up2 = await prime(["files", "upload", src, "--e2ee", "--e2ee-key-file", keyPath, ...base]);
    expect(up2.code).toBe(0);
    expect(up2.out).toContain("plain.txt");
    expect(up2.out).toContain("end-to-end encrypted");
    const rec = [...gw.records.values()][0]!;
    expect(rec.e2ee_meta).toBeTruthy();
    expect(rec.name.startsWith("encrypted-")).toBe(true);
    expect(Buffer.from(rec.bytes).includes(Buffer.from("PRIME-FILES-E2EE-MARKER"))).toBe(false);
    expect(rec.e2ee_meta!).not.toContain("plain.txt");
    expect(gw.seen[gw.seen.length - 1]!.e2ee).toBe("1");

    const list = await prime(["files", "list", "--e2ee-key-file", keyPath, ...base, "--json"]);
    expect(list.code).toBe(0);
    const parsed = JSON.parse(list.out) as { files: { name: string; size: number; e2ee: boolean; decrypted: boolean }[] };
    expect(parsed.files[0]).toMatchObject({ name: "plain.txt", size: plain.length, e2ee: true, decrypted: true });
    const listNoKey = await prime(["files", "list", "--e2ee-key-file", join(SCRATCH, "missing.key"), ...base]);
    expect(listNoKey.code).toBe(0);
    expect(listNoKey.out).toContain("e2ee (locked)");

    const outFile = join(SCRATCH, "download.bin");
    const down = await prime(["files", "download", "plain.txt", "-o", outFile, "--e2ee-key-file", keyPath, ...base]);
    expect(down.code).toBe(0);
    expect(readFileSync(outFile).equals(plain)).toBe(true);

    const stdout = await prime(["files", "download", rec.id, "-o", "-", "--e2ee-key-file", keyPath, ...base]);
    expect(stdout.code).toBe(0);
    expect(stdout.out).toContain("PRIME-FILES-E2EE-MARKER");

    // Resume from a whole chunk boundary: the first chunk is already on disk.
    const partial = join(SCRATCH, "partial.bin");
    writeFileSync(partial, plain.subarray(0, FILE_E2EE_CHUNK_SIZE));
    const resumed = await prime(["files", "download", rec.id, "-o", partial, "--resume", "--e2ee-key-file", keyPath, ...base]);
    expect(resumed.code).toBe(0);
    expect(readFileSync(partial).equals(plain)).toBe(true);
    expect(gw.seen[gw.seen.length - 1]!.range).toBe(`bytes=${fileResumeCipherOffset(FILE_E2EE_CHUNK_SIZE)}-`);

    // A legacy plaintext upload without --e2ee is still stored as sent and downloads as sent.
    const legacy = await prime(["files", "upload", src, "--name", "legacy.txt", ...base]);
    expect(legacy.code).toBe(0);
    const legacyRec = [...gw.records.values()].find((r) => r.name === "legacy.txt")!;
    expect(legacyRec.e2ee_meta).toBeUndefined();
    expect(Buffer.from(legacyRec.bytes).equals(plain)).toBe(true);
    const legacyDown = join(SCRATCH, "legacy-out.bin");
    const ld = await prime(["files", "download", "legacy.txt", "-o", legacyDown, ...base]);
    expect(ld.code).toBe(0);
    expect(readFileSync(legacyDown).equals(plain)).toBe(true);

    // Missing key fails closed for an encrypted download.
    const missing = await prime(["files", "download", rec.id, "-o", join(SCRATCH, "nope.bin"), "--e2ee-key-file", join(SCRATCH, "no.key"), ...base]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no files E2EE key");
  });

  test("stored and encrypted names never choose a path outside the output directory", async () => {
    const keyPath = join(SCRATCH, "traversal.key");
    const src = join(SCRATCH, "traversal-src.txt");
    writeFileSync(src, "traversal-check");
    const base = ["--gateway", "http://127.0.0.1:" + gw.server.port, "--device", "dev-1", "--token", "tok-1"];
    const suffix = process.pid + "-" + Date.now();
    const legacyLeaf = "escaped-legacy-" + suffix + ".txt";
    const legacyUp = await prime(["files", "upload", src, "--name", "../" + legacyLeaf, ...base]);
    expect(legacyUp.code).toBe(0);
    const legacyRec = [...gw.records.values()].find((r) => r.name === "../" + legacyLeaf)!;
    const legacyDown = await prime(["files", "download", legacyRec.id, ...base]);
    expect(legacyDown.code).toBe(0);
    expect(existsSync(join(SCRATCH, legacyLeaf))).toBe(true);
    expect(existsSync(join(SCRATCH, "..", legacyLeaf))).toBe(false);

    const e2eeLeaf = "escaped-e2ee-" + suffix + ".txt";
    const before = gw.records.size;
    const e2eeUp = await prime(["files", "upload", src, "--e2ee", "--name", "../" + e2eeLeaf, "--e2ee-key-file", keyPath, ...base]);
    expect(e2eeUp.code).toBe(0);
    expect(gw.records.size).toBe(before + 1);
    const e2eeRec = [...gw.records.values()].at(-1)!;
    const e2eeDown = await prime(["files", "download", e2eeRec.id, "--e2ee-key-file", keyPath, ...base]);
    expect(e2eeDown.code).toBe(0);
    expect(readFileSync(join(SCRATCH, e2eeLeaf), "utf8")).toBe("traversal-check");
    expect(existsSync(join(SCRATCH, "..", e2eeLeaf))).toBe(false);
  });
});
