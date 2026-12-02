// The canonical encodings of the push documents (the plan and the manifest), the manifest's signature, and the caller's checks on a plan answer.
//
// A document is a fixed-position JSON array of strings, safe integers and null. Its bytes are `utf8(JSON.stringify(value))`, taken from the
// parsed value again (never from the bytes received), so that what is signed and what is checked are one thing. A decoder refuses anything
// that is not exactly the shape below, and nothing here trusts a field it has not looked at.

import { createHash, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { publicKeyFromRaw } from "../caller-key.ts";
import { comparePaths } from "./pack.ts";
import { DEVICE_ID_RE, KEY_ID_RE, MAX_OBJECT_BYTES, MAX_PLAIN_BYTES, scopeProblem, scopeSlots, type PushScope } from "./chunk.ts";
import { checkDest, checkLinkTarget, checkRelPath, checkLinkSet, findPathConflict } from "./paths.ts";

export const PLAN_TAG = "prime-push-plan-v1";
export const MANIFEST_TAG = "prime-push-v1";
export const MANIFEST_SIG_TAG = "prime-push-manifest-v1";
export const DEV_PLAN_TAG = "prime-push-dev-plan-v1";
export const DEV_MANIFEST_TAG = "prime-push-dev-v1";
export const DEV_MANIFEST_SIG_TAG = "prime-push-dev-manifest-v1";

export { scopeOf, scopeSlots, scopeProblem } from "./chunk.ts";
export type { DeviceScope, FleetScope, PushScope, ScopeSel } from "./chunk.ts";

const TAGS = {
  fleet: { plan: PLAN_TAG, manifest: MANIFEST_TAG, manifestSig: MANIFEST_SIG_TAG },
  device: { plan: DEV_PLAN_TAG, manifest: DEV_MANIFEST_TAG, manifestSig: DEV_MANIFEST_SIG_TAG },
} as const;

/** A device manifest has no roster: its roster slot is always `[0, ZERO_ROSTER_HASH]`. */
export const ZERO_ROSTER_HASH = "0".repeat(64);

/** Appendix A. */
export const LIMITS = {
  entries: 20_000,
  bytes: 512 * 1024 * 1024,
  fileBytes: 256 * 1024 * 1024,
  chunks: 50_000,
  planBytes: 8 * 1024 * 1024,
  manifestBytes: 32 * 1024 * 1024,
  maxExpirySpanMs: 24 * 60 * 60 * 1000,
  defaultExpirySpanMs: 6 * 60 * 60 * 1000,
  /** A chunked snapshot may be this much of the gateway's limit: wholeBytes × 1.1 <= limit. */
  wholeMargin: 1.1,
} as const;

export class FormatError extends Error {
  constructor(
    readonly code: "bad-doc" | "bad-signature",
    message: string,
  ) {
    super(message);
    this.name = "FormatError";
  }
}

const bad = (message: string): never => {
  throw new FormatError("bad-doc", message);
};

// ---- primitives -------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/;
const B64U_22 = /^[A-Za-z0-9_-]{22}$/;
const B64U_43 = /^[A-Za-z0-9_-]{43}$/;
const B64U_86 = /^[A-Za-z0-9_-]{86}$/;
const FLEET = /^[a-z0-9][a-z0-9-]{0,31}$/;
const INCARNATION = /^[A-Za-z0-9._~:+=/-]{1,128}$/;
const CODEC = /^(?:raw|zstd-[0-9A-Za-z._+-]{1,64})$/;

export const isHex64 = (v: unknown): v is string => typeof v === "string" && HEX64.test(v);
export const isPushId = (v: unknown): v is string => typeof v === "string" && B64U_22.test(v);

const isInt = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const isStr = (v: unknown): v is string => typeof v === "string";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The bytes of a canonical value. */
export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

/**
 * Parse JSON from bytes, refusing a nesting deeper than `maxDepth` before the parser sees it (a document of 32 MiB of `[` must not
 * be handed to a recursive parser).
 */
export function parseBounded(bytes: Uint8Array, maxDepth = 8): unknown {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      if (++depth > maxDepth) bad("the document nests too deeply");
    } else if (c === 0x5d || c === 0x7d) depth--;
  }
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return bad("not JSON");
  }
}

// ---- entries ------------------------------------------------------------------------

export type EntryKind = "f" | "l" | "d";
export type WireMode = 420 | 493 | null;
/** `[chunkIndex, offset, length]` into the manifest's chunk table. */
export type Part = [chunkIndex: number, offset: number, length: number];

/** A plan entry: what the caller means to send. `sha256` is null only for a directory; a link's is the hash of its target. */
export interface PlanEntry {
  path: string;
  kind: EntryKind;
  mode: WireMode;
  size: number;
  sha256: string | null;
}

export type SrcKind = "file" | "dir";

export interface Plan {
  fleet: string;
  incarnation: string;
  pushId: string;
  createdAt: number;
  /** b64u raw 32 bytes. */
  callerSpub: string;
  /** b64u raw 32 bytes: the per-push X25519 key the answers are sealed to. */
  epk: string;
  dest: string;
  srcKind: SrcKind;
  delete: boolean;
  force: boolean;
  entries: PlanEntry[];
  /** How many paths the caller dropped before planning. */
  excluded: number;
}

/** One row of the chunk table. */
export interface ChunkRow {
  objectId: string;
  codec: string;
  cipherSha256: string;
  cipherLen: number;
  plainSha256: string;
  plainLen: number;
  /** b64u of the 32-byte chunk key. */
  chunkKey: string;
}

/** A manifest entry. `ifMatch`: a hash, "" for "must not exist", or null for "accept anything" (only with force). */
export interface ManifestEntry {
  path: string;
  kind: "f" | "l";
  mode: WireMode;
  size: number;
  sha256: string | null;
  target: string | null;
  parts: Part[] | null;
  ifMatch: string | null;
}

export interface ManifestDelete {
  path: string;
  ifMatch: string | null;
}

export interface Manifest {
  fleet: string;
  incarnation: string;
  pushId: string;
  nonce: string;
  createdAt: number;
  expiresAt: number;
  callerSpub: string;
  rosterN: number;
  rosterHash: string;
  dest: string;
  delete: boolean;
  force: boolean;
  chunks: ChunkRow[];
  entries: ManifestEntry[];
  deletes: ManifestDelete[];
  rootHash: string;
}

/**
 * Slots 1 and 2 and the push id. A fleet's are the fleet and the incarnation, a device's the device id and the push key id. When `scope` is given
 * the document must also be for exactly that scope.
 */
function checkHeader(kind: PushScope["kind"], slot1: unknown, slot2: unknown, pushId: unknown, scope?: PushScope): void {
  if (kind === "fleet") {
    if (!isStr(slot1) || !FLEET.test(slot1)) bad("the fleet is not a fleet's name");
    if (!isStr(slot2) || !INCARNATION.test(slot2)) bad("the incarnation is not a name");
  } else {
    if (!isStr(slot1) || !DEVICE_ID_RE.test(slot1)) bad("the device id is not a device's name");
    if (!isStr(slot2) || !KEY_ID_RE.test(slot2)) bad("the key id is not a key id");
  }
  if (!isPushId(pushId)) bad("the push id is not 22 characters of base64url");
  if (scope) {
    const [want1, want2] = scopeSlots(scope);
    if (slot1 !== want1 || slot2 !== want2) bad("the document is for another scope");
  }
}

/** The scope a decoder or encoder works in (a fleet's when none is given), after the check that a given one is usable. */
function scopeKind(scope: PushScope | undefined): PushScope["kind"] {
  if (!scope) return "fleet";
  const problem = scopeProblem(scope);
  if (problem) bad(problem);
  return scope.kind;
}

/** An encoder given a scope writes that scope's slots: the document's own must be the same, or the bytes would say something else. */
function checkEncodeScope(slot1: string, slot2: string, scope: PushScope | undefined): void {
  if (!scope) return;
  scopeKind(scope);
  const [want1, want2] = scopeSlots(scope);
  if (slot1 !== want1 || slot2 !== want2) bad("the document is not for the scope it is encoded in");
}

function flagsOf(v: unknown): [boolean, boolean] {
  if (!Array.isArray(v) || v.length !== 2) return bad("flags are [delete, force]");
  for (const f of v) if (f !== 0 && f !== 1) bad("a flag is 0 or 1");
  return [v[0] === 1, v[1] === 1];
}

function modeOf(v: unknown): WireMode {
  if (v === 420 || v === 493 || v === null) return v;
  return bad("a mode is 420, 493 or null");
}

function pathOf(v: unknown): string {
  const verdict = checkRelPath(v);
  if (!verdict.ok) bad(`path ${JSON.stringify(v)}: ${verdict.reason}`);
  return v as string;
}

function destOf(v: unknown): string {
  const verdict = checkDest(v);
  if (!verdict.ok) bad(`dest: ${verdict.reason}`);
  return v as string;
}

/** Entries sorted by UTF-8 bytes of the path, with no duplicate, and none that is the parent directory of another. */
function checkPathSet(paths: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (let i = 0; i < paths.length; i++) {
    const p = paths[i]!;
    if (i > 0 && comparePaths(paths[i - 1]!, p) >= 0) bad(`${what} are not in ascending order without duplicates`);
    seen.add(p);
  }
  for (const p of paths) {
    for (let slash = p.indexOf("/"); slash >= 0; slash = p.indexOf("/", slash + 1)) {
      if (seen.has(p.slice(0, slash))) bad(`${what}: "${p.slice(0, slash)}" is both a file and a directory`);
    }
  }
}

// ---- plan ------------------------------------------------------------------------------

/**
 * `scope` is the scope the plan is for; none means a fleet's, whose slots are the plan's own. In a device scope the plan's `fleet` and
 * `incarnation` fields hold the device id and the push key id (slots 1 and 2), and they must be the scope's.
 */
export function encodePlan(plan: Plan, scope?: PushScope): Buffer {
  const kind = scopeKind(scope);
  checkEncodeScope(plan.fleet, plan.incarnation, scope);
  return canonicalBytes([
    TAGS[kind].plan,
    plan.fleet,
    plan.incarnation,
    plan.pushId,
    plan.createdAt,
    plan.callerSpub,
    plan.epk,
    plan.dest,
    plan.srcKind,
    [plan.delete ? 1 : 0, plan.force ? 1 : 0],
    plan.entries.map((e) => [e.path, e.kind, e.mode, e.size, e.sha256]),
    plan.excluded,
  ]);
}

/**
 * `scope`: the scope the plan must be for. None means a fleet's (any fleet: the primary checks which). A plan of the other scope is `bad-doc`;
 * with a scope given, one for another fleet, device or key is too.
 */
export function decodePlan(bytes: Uint8Array, scope?: PushScope): Plan {
  const kind = scopeKind(scope);
  if (bytes.length > LIMITS.planBytes) bad("the plan is too large");
  const v = parseBounded(bytes);
  if (!Array.isArray(v) || v.length !== 12 || v[0] !== TAGS[kind].plan) return bad("not a plan");
  const [, fleet, incarnation, pushId, createdAt, callerSpub, epk, dest, srcKind, flags, entriesRaw, excluded] = v as unknown[];
  checkHeader(kind, fleet, incarnation, pushId, scope);
  if (!isInt(createdAt)) bad("createdAt");
  if (!isStr(callerSpub) || !B64U_43.test(callerSpub)) bad("callerSpub");
  if (!isStr(epk) || !B64U_43.test(epk)) bad("epk");
  if (srcKind !== "file" && srcKind !== "dir") bad("srcKind");
  if (!isInt(excluded)) bad("excluded");
  const [del, force] = flagsOf(flags);
  if (!Array.isArray(entriesRaw) || entriesRaw.length > LIMITS.entries) return bad("too many entries");
  const entries: PlanEntry[] = [];
  let total = 0;
  for (const raw of entriesRaw) {
    if (!Array.isArray(raw) || raw.length !== 5) return bad("an entry is [path, kind, mode, size, sha256]");
    const [path, kind, mode, size, sha256] = raw as unknown[];
    pathOf(path);
    if (kind !== "f" && kind !== "l" && kind !== "d") bad("an entry kind is f, l or d");
    modeOf(mode);
    if (!isInt(size, 0, LIMITS.fileBytes)) bad("an entry's size is out of range");
    if (kind === "f") {
      if (!isHex64(sha256)) bad("a file's sha256 is 64 hex digits");
    } else if (kind === "l") {
      // A link's size is the byte length of its target and its sha256 the hash of the target, as in the manifest.
      if (!isHex64(sha256)) bad("a link's sha256 is the hash of its target");
      if (mode !== null) bad("a link has no mode");
    } else {
      if (sha256 !== null || mode !== null) bad("a directory has no sha256 or mode");
      if (size !== 0) bad("a directory has size 0");
    }
    total += size as number;
    entries.push({ path: path as string, kind: kind as EntryKind, mode: mode as WireMode, size: size as number, sha256: sha256 as string | null });
  }
  if (total > LIMITS.bytes) bad("the plan is larger than the limit");
  // Plan entries are in the caller's order: the verdicts are by index. Duplicates are still refused.
  if (new Set(entries.map((e) => e.path)).size !== entries.length) bad("a path is listed twice");
  const plan: Plan = {
    fleet: fleet as string,
    incarnation: incarnation as string,
    pushId: pushId as string,
    createdAt: createdAt as number,
    callerSpub: callerSpub as string,
    epk: epk as string,
    dest: destOf(dest),
    srcKind: srcKind as SrcKind,
    delete: del,
    force,
    entries,
    excluded: excluded as number,
  };
  return plan;
}

// ---- manifest ----------------------------------------------------------------------------

/** hex(SHA-256(utf8(JSON.stringify([dest, entries' [path, kind, mode, size, sha256, target], deletes' paths])))). */
export function computeRootHash(m: Pick<Manifest, "dest" | "entries" | "deletes">): string {
  return sha256Hex(canonicalBytes([m.dest, m.entries.map((e) => [e.path, e.kind, e.mode, e.size, e.sha256, e.target]), m.deletes.map((d) => d.path)]));
}

function manifestArray(m: Manifest, kind: PushScope["kind"]): unknown[] {
  return [
    TAGS[kind].manifest,
    m.fleet,
    m.incarnation,
    m.pushId,
    m.nonce,
    m.createdAt,
    m.expiresAt,
    m.callerSpub,
    [m.rosterN, m.rosterHash],
    m.dest,
    [m.delete ? 1 : 0, m.force ? 1 : 0],
    m.chunks.map((c) => [c.objectId, c.codec, c.cipherSha256, c.cipherLen, c.plainSha256, c.plainLen, c.chunkKey]),
    m.entries.map((e) => [e.path, e.kind, e.mode, e.size, e.sha256, e.target, e.parts, e.ifMatch]),
    m.deletes.map((d) => [d.path, d.ifMatch]),
    m.rootHash,
  ];
}

function checkEncodeManifest(m: Manifest, scope: PushScope | undefined): PushScope["kind"] {
  const kind = scopeKind(scope);
  checkEncodeScope(m.fleet, m.incarnation, scope);
  if (kind === "device" && (m.rosterN !== 0 || m.rosterHash !== ZERO_ROSTER_HASH)) bad("a device manifest has no roster");
  return kind;
}

/** `scope` as for `encodePlan`; in a device scope the roster is `[0, "0"×64]`. */
export function encodeManifest(m: Manifest, scope?: PushScope): Buffer {
  return canonicalBytes(manifestArray(m, checkEncodeManifest(m, scope)));
}

function ifMatchOf(v: unknown, force: boolean): string | null {
  if (v === null) {
    if (!force) bad("an unconditional write (ifMatch null) needs force");
    return null;
  }
  if (v === "" || isHex64(v)) return v;
  return bad("ifMatch is a sha256, \"\" or null");
}

/** `scope` as for `decodePlan`. */
export function decodeManifest(bytes: Uint8Array, scope?: PushScope): Manifest {
  const kind = scopeKind(scope);
  if (bytes.length > LIMITS.manifestBytes) bad("the manifest is too large");
  return manifestFromValue(parseBounded(bytes), kind, scope);
}

function manifestFromValue(v: unknown, kind: PushScope["kind"], scope: PushScope | undefined): Manifest {
  if (!Array.isArray(v) || v.length !== 15 || v[0] !== TAGS[kind].manifest) return bad("not a manifest");
  const [, fleet, incarnation, pushId, nonce, createdAt, expiresAt, callerSpub, roster, dest, flags, chunksRaw, entriesRaw, deletesRaw, rootHash] = v as unknown[];
  checkHeader(kind, fleet, incarnation, pushId, scope);
  if (!isStr(nonce) || !B64U_22.test(nonce)) bad("the nonce is 22 characters of base64url");
  if (!isInt(createdAt) || !isInt(expiresAt)) bad("createdAt or expiresAt");
  if ((expiresAt as number) <= (createdAt as number) || (expiresAt as number) > (createdAt as number) + LIMITS.maxExpirySpanMs) bad("expiresAt is not within 24 hours after createdAt");
  if (!isStr(callerSpub) || !B64U_43.test(callerSpub)) bad("callerSpub");
  if (!Array.isArray(roster) || roster.length !== 2 || !isInt(roster[0]) || !isHex64(roster[1])) bad("the roster head is [n, hash]");
  if (kind === "device" && ((roster as unknown[])[0] !== 0 || (roster as unknown[])[1] !== ZERO_ROSTER_HASH)) bad("a device manifest has no roster");
  const [del, force] = flagsOf(flags);

  if (!Array.isArray(chunksRaw) || chunksRaw.length > LIMITS.chunks) return bad("too many chunks");
  const chunks: ChunkRow[] = [];
  for (const raw of chunksRaw) {
    if (!Array.isArray(raw) || raw.length !== 7) return bad("a chunk row has 7 fields");
    const [objectId, codec, cipherSha256, cipherLen, plainSha256, plainLen, chunkKey] = raw as unknown[];
    if (!isHex64(objectId) || !isHex64(cipherSha256) || !isHex64(plainSha256)) bad("a chunk hash is 64 hex digits");
    if (!isStr(codec) || !CODEC.test(codec)) bad("a chunk codec");
    if (!isInt(cipherLen, 1, MAX_OBJECT_BYTES) || !isInt(plainLen, 1, MAX_PLAIN_BYTES)) bad("a chunk length is out of range");
    if (!isStr(chunkKey) || !B64U_43.test(chunkKey)) bad("a chunk key is 43 characters of base64url");
    chunks.push({ objectId: objectId as string, codec: codec as string, cipherSha256: cipherSha256 as string, cipherLen: cipherLen as number, plainSha256: plainSha256 as string, plainLen: plainLen as number, chunkKey: chunkKey as string });
  }

  if (!Array.isArray(entriesRaw) || entriesRaw.length > LIMITS.entries) return bad("too many entries");
  const entries: ManifestEntry[] = [];
  let nextNewChunk = 0;
  let total = 0;
  for (const raw of entriesRaw) {
    if (!Array.isArray(raw) || raw.length !== 8) return bad("an entry has 8 fields");
    const [path, kind, mode, size, sha256, target, parts, ifMatch] = raw as unknown[];
    pathOf(path);
    if (kind !== "f" && kind !== "l") return bad("an entry kind is f or l");
    modeOf(mode);
    if (!isInt(size, 0, LIMITS.fileBytes)) bad("an entry's size is out of range");
    let checkedParts: Part[] | null = null;
    if (kind === "f") {
      if (!isHex64(sha256)) bad("a file's sha256 is 64 hex digits");
      if (target !== null) bad("a file has no link target");
      if (!Array.isArray(parts)) return bad("a file has parts");
      checkedParts = [];
      let sum = 0;
      for (const p of parts) {
        if (!Array.isArray(p) || p.length !== 3 || !isInt(p[0], 0, chunks.length - 1) || !isInt(p[1]) || !isInt(p[2], 1)) return bad("a part is [chunk, offset, length]");
        const chunk = chunks[p[0] as number]!;
        if ((p[1] as number) + (p[2] as number) > chunk.plainLen) bad("a part runs past its chunk");
        // Chunks are numbered in first-use order.
        if (p[0] === nextNewChunk) nextNewChunk++;
        else if ((p[0] as number) > nextNewChunk) bad("chunks are not in first-use order");
        sum += p[2] as number;
        checkedParts.push([p[0] as number, p[1] as number, p[2] as number]);
      }
      if (sum !== size) bad("a file's parts do not add up to its size");
      total += size as number;
    } else {
      const verdict = checkLinkTarget(path as string, target);
      if (!verdict.ok) bad(`link ${JSON.stringify(path)}: ${verdict.reason}`);
      if (parts !== null) bad("a link has no parts");
      if (mode !== null) bad("a link has no mode");
      // A link's size is the byte length of its target, and its hash is the hash of the target's bytes: what `ifMatch` compares.
      if (size !== Buffer.byteLength(target as string, "utf8")) bad("a link's size is not the length of its target");
      if (sha256 !== sha256Hex(target as string)) bad("a link's sha256 is not the hash of its target");
    }
    entries.push({ path: path as string, kind: kind as "f" | "l", mode: mode as WireMode, size: size as number, sha256: sha256 as string | null, target: target as string | null, parts: checkedParts, ifMatch: ifMatchOf(ifMatch, force) });
  }
  if (nextNewChunk !== chunks.length) bad("a chunk is not used by any file");
  if (total > LIMITS.bytes) bad("the push is larger than the limit");
  checkPathSet(entries.map((e) => e.path), "entries");
  const links = new Map(entries.filter((e) => e.kind === "l").map((e) => [e.path, e.target!] as const));
  const set = checkLinkSet(links);
  if (!set.ok) bad(set.reason);

  if (!Array.isArray(deletesRaw) || deletesRaw.length > LIMITS.entries) return bad("too many deletes");
  const deletes: ManifestDelete[] = [];
  for (const raw of deletesRaw) {
    if (!Array.isArray(raw) || raw.length !== 2) return bad("a delete is [path, ifMatch]");
    pathOf(raw[0]);
    deletes.push({ path: raw[0] as string, ifMatch: ifMatchOf(raw[1], force) });
  }
  checkPathSet(deletes.map((d) => d.path), "deletes");
  if (deletes.length > 0 && !del) bad("deletes without the delete flag");
  const conflict = findPathConflict(entries.map((e) => e.path), deletes.map((d) => d.path));
  if (conflict) bad(`${JSON.stringify(conflict[0])} is written and ${JSON.stringify(conflict[1])} is deleted: one is the same as or inside the other`);

  const manifest: Manifest = {
    fleet: fleet as string,
    incarnation: incarnation as string,
    pushId: pushId as string,
    nonce: nonce as string,
    createdAt: createdAt as number,
    expiresAt: expiresAt as number,
    callerSpub: callerSpub as string,
    rosterN: (roster as unknown[])[0] as number,
    rosterHash: (roster as unknown[])[1] as string,
    dest: destOf(dest),
    delete: del,
    force,
    chunks,
    entries,
    deletes,
    rootHash: rootHash as string,
  };
  if (!isHex64(rootHash) || computeRootHash(manifest) !== rootHash) bad("the root hash is not the one of the entries");
  return manifest;
}

// ---- signature ---------------------------------------------------------------------------

/** What the caller signs: the domain, the push's identity, and the hash of the manifest's canonical bytes. */
export function manifestSigMessageFor(scope: PushScope, pushId: string, manifestBytes: Uint8Array): Buffer {
  const [slot1, slot2] = scopeSlots(scope);
  return Buffer.concat([Buffer.from(`${TAGS[scope.kind].manifestSig}\n${slot1}\n${slot2}\n${pushId}\n`, "utf8"), createHash("sha256").update(manifestBytes).digest()]);
}

/** A fleet manifest's signature message. */
export function manifestSigMessage(fleet: string, incarnation: string, pushId: string, manifestBytes: Uint8Array): Buffer {
  return manifestSigMessageFor({ kind: "fleet", fleet, incarnation }, pushId, manifestBytes);
}

/** The scope of a manifest that has been checked against `scope` (or, with none, a fleet's own slots). */
function manifestScope(m: Manifest, kind: PushScope["kind"]): PushScope {
  return kind === "fleet" ? { kind, fleet: m.fleet, incarnation: m.incarnation } : { kind, deviceId: m.fleet, keyId: m.incarnation };
}

/**
 * The document that is wrapped and stored: `[manifest, b64u(sig)]`, signed by the caller's key (`privateKey` is its Ed25519 key). `scope` as
 * for `encodeManifest`: the signature is over that scope's domain.
 */
export function signManifest(privateKey: KeyObject, manifest: Manifest, scope?: PushScope): Buffer {
  const kind = checkEncodeManifest(manifest, scope);
  const bytes = canonicalBytes(manifestArray(manifest, kind));
  const sig = cryptoSign(null, manifestSigMessageFor(manifestScope(manifest, kind), manifest.pushId, bytes), privateKey);
  return canonicalBytes([manifestArray(manifest, kind), sig.toString("base64url")]);
}

export interface OpenedManifest {
  manifest: Manifest;
  /** The canonical bytes that were signed. */
  manifestBytes: Buffer;
}

/**
 * Open a manifest document: the shape is checked, the signature is verified with the `callerSpub` the manifest itself names, and the bytes
 * that were signed are re-made from the parsed value. Whether that key is a caller of the fleet, the signer of the apply call, the fleet and
 * the incarnation, the expiry and the wraps are the primary's to check (design §2.7): this is the part that needs no roster.
 *
 * `scope`: with none, a fleet manifest of any fleet; a device manifest is `bad-doc` (its tag is another). With a scope, the manifest must be for
 * exactly that scope (`bad-doc` otherwise), and the signature is checked over that scope's domain.
 */
export function openManifestDoc(doc: Uint8Array, scope?: PushScope): OpenedManifest {
  const kind = scopeKind(scope);
  if (doc.length > LIMITS.manifestBytes + 1024) bad("the document is too large");
  const v = parseBounded(doc);
  if (!Array.isArray(v) || v.length !== 2 || !isStr(v[1]) || !B64U_86.test(v[1])) return bad("a manifest document is [manifest, signature]");
  const manifest = manifestFromValue(v[0], kind, scope);
  const manifestBytes = encodeManifest(manifest, scope);
  let ok = false;
  try {
    ok = cryptoVerify(
      null,
      manifestSigMessageFor(manifestScope(manifest, kind), manifest.pushId, manifestBytes),
      publicKeyFromRaw(Buffer.from(manifest.callerSpub, "base64url")),
      Buffer.from(v[1], "base64url"),
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new FormatError("bad-signature", "the manifest's signature does not verify");
  return { manifest, manifestBytes };
}

// ---- plan answer: the caller's checks -------------------------------------------------------

export const VERDICTS = ["new", "same", "changed", "ignored", "secret", "type-conflict", "invalid", "nested-repo"] as const;
export type Verdict = (typeof VERDICTS)[number];
/**
 * What a device says of an entry: the fleet's, except `ignored` and `secret` (the caller decides those before it sends a plan), and `limits`, which only
 * a device says: a file at dest larger than `LIMITS.fileBytes`, which it did not hash. A fleet answer with `limits` is refused.
 */
export const DEVICE_VERDICTS = ["new", "same", "changed", "type-conflict", "invalid", "nested-repo", "limits"] as const;
export type DeviceVerdict = (typeof DEVICE_VERDICTS)[number];

export interface PlanAnswer {
  v: 1;
  pushId: string;
  member: string;
  rosterHead: { n: number; hash: string };
  headSeq: number;
  dest: { kind: "dir" | "file" | null };
  verdicts: Array<[index: number, verdict: Verdict, currentSha256: string | null]>;
  deletes: Array<[path: string, sha256: string]>;
  /** With a mirror (`delete`): the files under dest that the push leaves alone because the fleet does not track them (dest-relative), at most 1000; `keptMore` counts the rest. */
  kept?: Array<[path: string, reason: "kept-untracked"]>;
  keptMore?: number;
  /** How many files the fleet holds: said when the push deletes more than `MASS_DELETE_MIN` of them, so the caller can tell a mass deletion from a clean-up. */
  held?: number;
  projected: { wholeBytes: number; limit: number; ok: boolean };
  limits: { files: number; bytes: number; fileBytes: number };
}

export interface PlanCheckContext {
  /** The plan the caller sent. */
  plan: Plan;
  /** The member the call was signed for. */
  member: string;
  /** Whether a roster head `(n, hash)` is in the caller's own freshly verified chain. */
  rosterHasHead: (n: number, hash: string) => boolean;
}

export class PlanAnswerError extends Error {
  constructor(
    readonly code: "bad-plan-answer" | "roster-stale",
    message: string,
  ) {
    super(message);
    this.name = "PlanAnswerError";
  }
}

const refusePlan = (message: string): never => {
  throw new PlanAnswerError("bad-plan-answer", message);
};

/** Every index 0..entries-1 appears exactly once in `verdicts`, with a known verdict. */
function checkVerdicts(a: Record<string, unknown>, plan: Plan, allowed: readonly string[]): Array<[number, string, string | null]> {
  const n = plan.entries.length;
  if (!Array.isArray(a.verdicts) || a.verdicts.length !== n) return refusePlan("verdicts do not cover every entry exactly once");
  const covered = new Array<boolean>(n).fill(false);
  const verdicts: Array<[number, string, string | null]> = [];
  for (const row of a.verdicts) {
    if (!Array.isArray(row) || row.length !== 3) return refusePlan("a verdict is [index, verdict, sha256]");
    const [index, verdict, sha] = row as unknown[];
    if (!isInt(index, 0, n - 1) || covered[index]) return refusePlan("a verdict index is out of range or repeated");
    if (typeof verdict !== "string" || !allowed.includes(verdict)) return refusePlan("an unknown verdict");
    if (sha !== null && !isHex64(sha)) return refusePlan("a verdict's sha256");
    covered[index] = true;
    verdicts.push([index, verdict, sha as string | null]);
  }
  return verdicts;
}

/** Every `deletes` path is a valid dest-relative path, appears once, is inside no other delete, and is not one of the plan's entries or above or below one. */
function checkDeletes(a: Record<string, unknown>, plan: Plan, nullSha: boolean): Array<[string, string | null]> {
  if (!Array.isArray(a.deletes)) return refusePlan("deletes");
  const seen = new Set<string>();
  const deletes: Array<[string, string | null]> = [];
  for (const row of a.deletes) {
    if (!Array.isArray(row) || row.length !== 2 || !isStr(row[0]) || !(isHex64(row[1]) || (nullSha && row[1] === null))) return refusePlan("a delete is [path, sha256]");
    const p = row[0];
    // Paths are relative to `dest`, so "under dest" is exactly "a valid relative path": no `..`, nothing absolute, no `.git`.
    if (!checkRelPath(p).ok) return refusePlan(`a delete is outside the destination: ${JSON.stringify(p)}`);
    if (seen.has(p)) return refusePlan("a delete is listed twice");
    seen.add(p);
    deletes.push([p, row[1]]);
  }
  for (const [p] of deletes) {
    for (let slash = p.indexOf("/"); slash >= 0; slash = p.indexOf("/", slash + 1)) {
      if (seen.has(p.slice(0, slash))) return refusePlan(`a delete is inside another delete: ${JSON.stringify(p)}`);
    }
  }
  const clash = findPathConflict(plan.entries.map((e) => e.path), deletes.map((d) => d[0]));
  if (clash) return refusePlan(`a delete is one of the pushed entries or is above or below one: ${JSON.stringify(clash[1])}`);
  return deletes;
}

/**
 * The checks the caller makes on a (signed) plan answer before it acts on it:
 *  - every index 0..entries-1 appears exactly once in `verdicts`, with a known verdict;
 *  - every `deletes` path is a valid dest-relative path (so under `dest`), is not one of the plan's entries, and appears once;
 *  - `member` is the member that was called;
 *  - `rosterHead` is in the caller's verified chain (otherwise `roster-stale`: refetch the chain once, then refuse).
 * Returns the answer, typed.
 */
export function checkPlanAnswer(value: unknown, ctx: PlanCheckContext): PlanAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refusePlan("the answer is not an object");
  const a = value as Record<string, unknown>;
  if (a.v !== 1) refusePlan("unknown answer version");
  if (a.pushId !== ctx.plan.pushId) refusePlan("the answer is for another push");
  if (a.member !== ctx.member) refusePlan("the answer is from another member than the one called");
  const head = a.rosterHead as { n?: unknown; hash?: unknown } | undefined;
  if (!head || !isInt(head.n) || !isHex64(head.hash)) refusePlan("the roster head is missing");
  if (!ctx.rosterHasHead((head as { n: number }).n, (head as { hash: string }).hash)) throw new PlanAnswerError("roster-stale", "the primary's roster is not one this machine has verified");
  if (!isInt(a.headSeq)) refusePlan("headSeq");
  const dest = a.dest as { kind?: unknown } | undefined;
  if (!dest || (dest.kind !== "dir" && dest.kind !== "file" && dest.kind !== null)) refusePlan("dest.kind");
  const projected = a.projected as { wholeBytes?: unknown; limit?: unknown; ok?: unknown } | undefined;
  if (!projected || !isInt(projected.wholeBytes) || !isInt(projected.limit) || typeof projected.ok !== "boolean") refusePlan("the projected size");
  const limits = a.limits as { files?: unknown; bytes?: unknown; fileBytes?: unknown } | undefined;
  if (!limits || !isInt(limits.files) || !isInt(limits.bytes) || !isInt(limits.fileBytes)) refusePlan("the limits");

  const verdicts = checkVerdicts(a, ctx.plan, VERDICTS) as PlanAnswer["verdicts"];
  const deletes = checkDeletes(a, ctx.plan, false) as PlanAnswer["deletes"];
  // What the mirror leaves alone is only said to the person: it is checked for shape, and it changes nothing that is written.
  let kept: Array<[string, "kept-untracked"]> | undefined;
  if (a.kept !== undefined) {
    if (!Array.isArray(a.kept) || a.kept.length > 1000) return refusePlan("kept");
    kept = [];
    for (const row of a.kept) {
      if (!Array.isArray(row) || row.length !== 2 || !isStr(row[0]) || row[1] !== "kept-untracked" || !checkRelPath(row[0]).ok) return refusePlan("a kept path is [path, \"kept-untracked\"]");
      kept.push([row[0], "kept-untracked"]);
    }
  }
  if (a.keptMore !== undefined && !isInt(a.keptMore)) return refusePlan("keptMore");
  if (a.held !== undefined && !isInt(a.held)) return refusePlan("held");
  return {
    v: 1,
    pushId: a.pushId as string,
    member: a.member as string,
    rosterHead: { n: head!.n as number, hash: head!.hash as string },
    headSeq: a.headSeq as number,
    dest: { kind: dest!.kind as "dir" | "file" | null },
    verdicts,
    deletes,
    ...(kept !== undefined ? { kept } : {}),
    ...(typeof a.keptMore === "number" ? { keptMore: a.keptMore } : {}),
    ...(typeof a.held === "number" ? { held: a.held } : {}),
    projected: { wholeBytes: projected!.wholeBytes as number, limit: projected!.limit as number, ok: projected!.ok as boolean },
    limits: { files: limits!.files as number, bytes: limits!.bytes as number, fileBytes: limits!.fileBytes as number },
  };
}

// ---- plan answer in a device scope -------------------------------------------------------------

const OBJECT_NAME = /^[cd]-[0-9a-f]{64}$/;

export interface DevicePlanAnswer {
  v: 1;
  pushId: string;
  member: string;
  dest: { kind: "dir" | "file" | null };
  verdicts: Array<[index: number, verdict: DeviceVerdict, currentSha256: string | null]>;
  /** The files under dest the device proposes to delete. A null sha is a file too large to hash (`LIMITS.fileBytes`): the caller deletes it only with force. */
  deletes: Array<[path: string, sha256: string | null]>;
  /** How many secret-named files only in dest the device left out of `deletes`. */
  keptSecret: number;
  /** How many files and links the device holds under dest. */
  held: number;
  /** The objects already complete on the device for this push: `[name, bytes]`. */
  have: Array<[name: string, bytes: number]>;
  limits: { files: number; bytes: number; fileBytes: number; putBytes?: number };
  /** The free bytes under the push root, or null when the device cannot say. */
  free: number | null;
}

export interface DevicePlanCheckContext {
  /** The plan the caller sent. */
  plan: Plan;
  /** The device that was called: the answer's `member`. */
  deviceId: string;
}

/**
 * The checks the caller makes on the (signed) answer to a device `plan` before it acts on it: the verdicts and deletes are checked as for a
 * fleet's (`checkPlanAnswer`) but over the device's verdicts (`DEVICE_VERDICTS`) and with a delete's sha allowed to be null, the member is the device
 * that was called, and `keptSecret`, `held`, `have`, `limits` and `free` have their shapes. There is no
 * roster and no sequence number in a device scope.
 */
export function checkDevicePlanAnswer(value: unknown, ctx: DevicePlanCheckContext): DevicePlanAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refusePlan("the answer is not an object");
  const a = value as Record<string, unknown>;
  if (a.v !== 1) refusePlan("unknown answer version");
  if (a.pushId !== ctx.plan.pushId) refusePlan("the answer is for another push");
  if (a.member !== ctx.deviceId) refusePlan("the answer is from another device than the one called");
  const dest = a.dest as { kind?: unknown } | undefined;
  if (!dest || (dest.kind !== "dir" && dest.kind !== "file" && dest.kind !== null)) refusePlan("dest.kind");
  if (!isInt(a.held)) refusePlan("held");
  if (!isInt(a.keptSecret)) refusePlan("keptSecret");
  const limits = a.limits as { files?: unknown; bytes?: unknown; fileBytes?: unknown; putBytes?: unknown } | undefined;
  if (!limits || !isInt(limits.files) || !isInt(limits.bytes) || !isInt(limits.fileBytes) || (limits.putBytes !== undefined && !isInt(limits.putBytes))) refusePlan("the limits");
  if (a.free !== null && !isInt(a.free)) refusePlan("free");
  // At most one object per chunk, and the two documents (the plan and the manifest) that go as `d-` objects.
  if (!Array.isArray(a.have) || a.have.length > LIMITS.chunks + 2) return refusePlan("have");
  const names = new Set<string>();
  const have: DevicePlanAnswer["have"] = [];
  for (const row of a.have) {
    if (!Array.isArray(row) || row.length !== 2 || !isStr(row[0]) || !OBJECT_NAME.test(row[0]) || !isInt(row[1])) return refusePlan("an object held is [name, bytes]");
    if (names.has(row[0])) return refusePlan("an object is held twice");
    names.add(row[0]);
    have.push([row[0], row[1]]);
  }
  const verdicts = checkVerdicts(a, ctx.plan, DEVICE_VERDICTS) as DevicePlanAnswer["verdicts"];
  const deletes = checkDeletes(a, ctx.plan, true);
  return {
    v: 1,
    pushId: a.pushId as string,
    member: a.member as string,
    dest: { kind: dest!.kind as "dir" | "file" | null },
    verdicts,
    deletes,
    keptSecret: a.keptSecret as number,
    held: a.held as number,
    have,
    limits: { files: limits!.files as number, bytes: limits!.bytes as number, fileBytes: limits!.fileBytes as number, ...(limits!.putBytes !== undefined ? { putBytes: limits!.putBytes as number } : {}) },
    free: a.free as number | null,
  };
}

// ---- projected size ----------------------------------------------------------------------------

/**
 * The estimate of the next whole-tree pack: the last whole size (sealed, compressed) plus the plaintext bytes of the new and changed files.
 * Nothing is subtracted for what is replaced or deleted: those are plaintext sizes, not comparable with a compressed one.
 */
export function projectedWholeBytes(lastWholeBytes: number, newOrChangedPlainBytes: number): number {
  return lastWholeBytes + newOrChangedPlainBytes;
}

/** Whether a whole tree of this size still fits the chunked snapshot limit, with the margin: wholeBytes × 1.1 <= limit. */
export function wholeFits(wholeBytes: number, chunkedLimit: number): boolean {
  return wholeBytes * LIMITS.wholeMargin <= chunkedLimit;
}
