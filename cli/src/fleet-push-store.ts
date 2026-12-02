// What a caller keeps on its own machine for `push` (design §2.4), all under `push/` beside the config file, `~/.prime/push/` by default (mode 0700):
//
//   <fleet>@<originId>.key          the per-caller secret K: 32 random bytes for one (gateway origin, fleet, incarnation), mode 0600. K names and
//                                   keys the chunk objects, so a copy of it only gives the same names. It never leaves this machine and is never logged.
//   <fleet>@<originId>.cache.jsonl  objects uploaded lately (objectId, cipherSha256, length, time): an optimisation, never trusted.
//   <fleet>@<originId>.stat.jsonl   what a file hashed to when it last had this size and mtime: an optimisation, never trusted.
//   <pushId>.json                   the resume file of one push: its epk secret, its identity and how far it got.
//
// `originId` is the first 16 hex digits of the SHA-256 of the gateway origin, so ports and odd host characters stay out of file names.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { besideConfig } from "./config.ts";

import { writeFileAtomic } from "./atomic-write.ts";

export class PushStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushStoreError";
  }
}

/** Objects uploaded longer ago than this are not trusted to still be there (the bucket keeps a chunk for 7 days). */
export const PUSH_REUSE_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000;
export const CACHE_MAX_LINES = 200_000;
/** A file whose mtime is this close to the time it was hashed may still be being written: its hash is not kept. */
const RACY_MS = 2000;

/** PRIME_PUSH_DIR, else `push` beside the config file (`--config`, PRIME_CONFIG): a scratch config keeps its own store; one kept in ~/.prime/push is copied over once (see `besideConfig`). */
export function pushHome(): string {
  const override = process.env.PRIME_PUSH_DIR;
  if (override && override.trim().length > 0) return override.trim();
  return besideConfig("push");
}

/** The origin as `new URL(origin).origin`, and the short id of it that names files. */
export function originOf(gateway: string): string {
  try {
    return new URL(gateway).origin;
  } catch {
    throw new PushStoreError("the gateway is not a URL: " + gateway);
  }
}
export function originId(gateway: string): string {
  return createHash("sha256").update(originOf(gateway), "utf8").digest("hex").slice(0, 16);
}

/** The private directory, made on first use. On POSIX a directory that is not ours, or a link, is refused. */
export function ensurePushDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new PushStoreError(dir + " is not a directory of its own");
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PushStoreError(dir + " is owned by another user");
  if ((st.mode & 0o077) !== 0) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      throw new PushStoreError(dir + " is open to other users (mode " + (st.mode & 0o777).toString(8) + ") and cannot be closed: chmod 700 " + dir);
    }
  }
}

/** A private file may be read only if it is a regular file of ours that group and others cannot read (POSIX). */
function checkPrivateFile(path: string): void {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink()) throw new PushStoreError(path + " is not a regular file");
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PushStoreError(path + " is owned by another user");
  if ((st.mode & 0o077) !== 0) throw new PushStoreError(`${path} is readable by others (mode ${(st.mode & 0o777).toString(8).padStart(3, "0")}); run: chmod 600 ${path}`);
}

/** Write a private file whole: a 0600 temp, flushed, renamed over the name. */
function writePrivate(path: string, text: string): void {
  writeFileAtomic(path, text, 0o600, { durable: true });
}

export interface StoreLocation {
  /** The private directory (default `~/.prime/push`). */
  dir: string;
  fleet: string;
  /** The gateway origin as configured. */
  origin: string;
}

const base = (loc: StoreLocation): string => join(loc.dir, `${loc.fleet}@${originId(loc.origin)}`);
export const keyFilePath = (loc: StoreLocation): string => base(loc) + ".key";
export const cacheFilePath = (loc: StoreLocation): string => base(loc) + ".cache.jsonl";
export const statFilePath = (loc: StoreLocation): string => base(loc) + ".stat.jsonl";

interface KeyFile {
  v: 1;
  fleet: string;
  origin: string;
  incarnation: string;
  k: string;
}

export interface CallerSecret {
  /** K: 32 bytes. */
  secret: Buffer;
  /** True when this call made it (the first push to this fleet, or a new incarnation). */
  created: boolean;
}

function readKeyFile(path: string, loc: StoreLocation): KeyFile | undefined {
  let text: string;
  try {
    checkPrivateFile(path);
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let v: Partial<KeyFile>;
  try {
    v = JSON.parse(text) as Partial<KeyFile>;
  } catch {
    throw new PushStoreError(path + " is not a push key file");
  }
  if (v.v !== 1 || typeof v.k !== "string" || typeof v.incarnation !== "string" || v.fleet !== loc.fleet || v.origin !== originOf(loc.origin)) {
    throw new PushStoreError(path + " is not the push key of " + loc.fleet + " at " + originOf(loc.origin));
  }
  if (Buffer.from(v.k, "base64url").length !== 32) throw new PushStoreError(path + " does not hold a 32-byte secret");
  return v as KeyFile;
}

/**
 * K for this (origin, fleet, incarnation): read from its file, or made on first use (the directory 0700, the file 0600, written whole and flushed
 * before it is renamed). A file for another incarnation is replaced by a new K, and the object cache (names made under the old K) is emptied: the
 * old objects are simply never reused, and expire after 7 days.
 */
export function loadOrCreateSecret(loc: StoreLocation, incarnation: string): CallerSecret {
  ensurePushDir(loc.dir);
  const path = keyFilePath(loc);
  const have = readKeyFile(path, loc);
  if (have && have.incarnation === incarnation) return { secret: Buffer.from(have.k, "base64url"), created: false };
  const secret = randomBytes(32);
  const file: KeyFile = { v: 1, fleet: loc.fleet, origin: originOf(loc.origin), incarnation, k: secret.toString("base64url") };
  writePrivate(path, JSON.stringify(file) + "\n");
  if (have) rmSync(cacheFilePath(loc), { force: true });
  return { secret, created: true };
}

// ---- line caches --------------------------------------------------------------------------------------------

/** Read the JSON lines of a private cache file; a missing file is empty and a line that is not JSON is skipped. */
function readLines(path: string): Array<Record<string, unknown>> {
  let text: string;
  try {
    checkPrivateFile(path);
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    // A cache that cannot be read safely is not used: it only costs time.
    return [];
  }
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (typeof v === "object" && v !== null && !Array.isArray(v)) out.push(v as Record<string, unknown>);
    } catch {
      // a torn or corrupt line
    }
  }
  return out;
}

function appendLines(path: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, lines.join("\n") + "\n");
  } finally {
    closeSync(fd);
  }
  if (process.platform !== "win32") {
    try {
      chmodSync(path, 0o600);
    } catch {
      // not ours to change
    }
  }
}

function rewrite(path: string, lines: readonly string[]): void {
  writePrivate(path, lines.length === 0 ? "" : lines.join("\n") + "\n");
}

export interface CachedObject {
  /** hex SHA-256 of the object bytes. */
  cipherSha256: string;
  cipherLen: number;
  uploadedAt: number;
}

/** Objects this caller uploaded, newest knowledge last. A hint: the gateway's `push-missing` and the primary's checks decide. */
export class ObjectCache {
  private readonly map = new Map<string, CachedObject>();
  private readonly fresh: string[] = [];
  private lines = 0;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    const rows = readLines(path);
    this.lines = rows.length;
    for (const r of rows) {
      if (typeof r.o === "string" && /^[0-9a-f]{64}$/.test(r.o) && typeof r.c === "string" && /^[0-9a-f]{64}$/.test(r.c) && Number.isSafeInteger(r.n) && Number.isSafeInteger(r.t)) {
        this.map.set(r.o, { cipherSha256: r.c, cipherLen: r.n as number, uploadedAt: r.t as number });
      }
    }
  }

  /** The record for an object, if it is younger than the reuse age. */
  present(objectId: string): CachedObject | undefined {
    const o = this.map.get(objectId);
    return o && this.now() - o.uploadedAt < PUSH_REUSE_MAX_AGE_MS && o.uploadedAt <= this.now() + 60_000 ? o : undefined;
  }

  record(objectId: string, cipherSha256: string, cipherLen: number): void {
    const o = { cipherSha256, cipherLen, uploadedAt: this.now() };
    this.map.set(objectId, o);
    this.fresh.push(JSON.stringify({ o: objectId, c: cipherSha256, n: cipherLen, t: o.uploadedAt }));
  }

  /** Forget an object the primary said is missing or corrupt. */
  forget(objectId: string): void {
    this.map.delete(objectId);
  }

  /** Write what was recorded; past the cap the file is rewritten with the newest half. */
  save(): void {
    if (this.fresh.length === 0) return;
    ensurePushDir(join(this.path, ".."));
    this.lines += this.fresh.length;
    if (this.lines >= CACHE_MAX_LINES) {
      const newest = [...this.map.entries()]
        .filter(([, o]) => this.now() - o.uploadedAt < PUSH_REUSE_MAX_AGE_MS)
        .sort((a, b) => a[1].uploadedAt - b[1].uploadedAt)
        .slice(-Math.floor(CACHE_MAX_LINES / 2));
      rewrite(this.path, newest.map(([o, v]) => JSON.stringify({ o, c: v.cipherSha256, n: v.cipherLen, t: v.uploadedAt })));
      this.lines = newest.length;
    } else {
      appendLines(this.path, this.fresh);
    }
    this.fresh.length = 0;
  }
}

/** A file's hash, kept against its size and mtime so a push of an unchanged tree does not read it again. */
export class StatCache {
  private readonly map = new Map<string, { size: number; mtimeMs: number; at: number; sha256: string }>();
  private readonly fresh: string[] = [];
  private lines = 0;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    const rows = readLines(path);
    this.lines = rows.length;
    for (const r of rows) {
      if (typeof r.p === "string" && Number.isSafeInteger(r.s) && typeof r.m === "number" && Number.isSafeInteger(r.t) && typeof r.h === "string" && /^[0-9a-f]{64}$/.test(r.h)) {
        this.map.set(r.p, { size: r.s as number, mtimeMs: r.m, at: r.t as number, sha256: r.h });
      }
    }
  }

  /** The hash of a file whose size and mtime are those it was hashed at, and which had settled then. */
  lookup(path: string, size: number, mtimeMs: number): string | undefined {
    const e = this.map.get(path);
    if (!e || e.size !== size || e.mtimeMs !== mtimeMs) return undefined;
    return e.mtimeMs + RACY_MS <= e.at ? e.sha256 : undefined;
  }

  record(path: string, size: number, mtimeMs: number, sha256: string): void {
    const at = this.now();
    this.map.set(path, { size, mtimeMs, at, sha256 });
    this.fresh.push(JSON.stringify({ p: path, s: size, m: mtimeMs, t: at, h: sha256 }));
  }

  save(): void {
    if (this.fresh.length === 0) return;
    ensurePushDir(join(this.path, ".."));
    this.lines += this.fresh.length;
    if (this.lines >= CACHE_MAX_LINES) {
      const newest = [...this.map.entries()].sort((a, b) => a[1].at - b[1].at).slice(-Math.floor(CACHE_MAX_LINES / 2));
      rewrite(this.path, newest.map(([p, v]) => JSON.stringify({ p, s: v.size, m: v.mtimeMs, t: v.at, h: v.sha256 })));
      this.lines = newest.length;
    } else {
      appendLines(this.path, this.fresh);
    }
    this.fresh.length = 0;
  }
}

// ---- the resume file ----------------------------------------------------------------------------------------

export interface ResumeFile {
  v: 1;
  fleet: string;
  origin: string;
  incarnation: string;
  pushId: string;
  /** The X25519 secret and public key of this push (b64u): answers are sealed to the public half. */
  epkSecret: string;
  epkPublic: string;
  createdAt: number;
  /** The push may be resumed until then (its manifest expires with it). */
  expiresAt: number;
  /** The real path of the source, and the destination as given. */
  src: string;
  dest: string;
  options: { delete: boolean; force: boolean; exclude: string[]; allowSecret: string[] };
  /** How far it got: `started` (nothing the primary holds), `applying` (the manifest is out and apply was sent). */
  phase: "started" | "applying";
  /** A device push that stopped on an anomaly (or left originals behind): the device keeps its backups until `--abort`, so this file is never pruned. */
  unacknowledged?: true;
  /** Once applying: the manifest's document, as the apply call names it, and what the result will say. */
  applying?: { doc: { ref: string; sha256: string; bytes: number } | { inline: string }; rootHash: string; summary: unknown };
}

const PUSH_ID = /^[A-Za-z0-9_-]{22}$/;
export const resumeFilePath = (dir: string, pushId: string): string => {
  if (!PUSH_ID.test(pushId)) throw new PushStoreError("a push id is 22 characters of base64url");
  return join(dir, pushId + ".json");
};

export function writeResume(dir: string, r: ResumeFile): void {
  ensurePushDir(dir);
  writePrivate(resumeFilePath(dir, r.pushId), JSON.stringify(r) + "\n");
}

export function readResume(dir: string, pushId: string): ResumeFile | undefined {
  const path = resumeFilePath(dir, pushId);
  try {
    checkPrivateFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let v: Partial<ResumeFile>;
  try {
    v = JSON.parse(readFileSync(path, "utf8")) as Partial<ResumeFile>;
  } catch {
    throw new PushStoreError(path + " is not a push resume file");
  }
  if (v.v !== 1 || v.pushId !== pushId || typeof v.epkSecret !== "string" || typeof v.epkPublic !== "string" || typeof v.src !== "string" || typeof v.dest !== "string" || !Number.isSafeInteger(v.expiresAt) || typeof v.fleet !== "string") {
    throw new PushStoreError(path + " is not a push resume file");
  }
  return v as ResumeFile;
}

export function removeResume(dir: string, pushId: string): void {
  rmSync(resumeFilePath(dir, pushId), { force: true });
}

/** Delete resume files that expired more than a day ago (a push cannot be resumed after its expiry), except those of a push the device still holds backups of. */
export function pruneResumes(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!/^[A-Za-z0-9_-]{22}\.json$/.test(n)) continue;
    try {
      const v = JSON.parse(readFileSync(join(dir, n), "utf8")) as { expiresAt?: unknown; unacknowledged?: unknown };
      if (v.unacknowledged === true) continue;
      if (typeof v.expiresAt === "number" && v.expiresAt + 24 * 60 * 60 * 1000 < now) rmSync(join(dir, n), { force: true });
    } catch {
      // not ours to judge
    }
  }
}
