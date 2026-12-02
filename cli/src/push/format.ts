// The canonical encodings of the push documents (the plan and the manifest), the manifest's signature, and the caller's checks on a plan answer.
//
// A document is a fixed-position JSON array of strings, safe integers and null. Its bytes are `utf8(JSON.stringify(value))`, taken from the
// parsed value again (never from the bytes received), so that what is signed and what is checked are one thing. A decoder refuses anything
// that is not exactly the shape below, and nothing here trusts a field it has not looked at.

import { createHash, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { publicKeyFromRaw } from "../caller-key.ts";
import { comparePaths } from "./pack.ts";
import { MAX_OBJECT_BYTES, MAX_PLAIN_BYTES } from "./chunk.ts";
import { checkDest, checkLinkTarget, checkRelPath, checkLinkSet, findPathConflict } from "./paths.ts";

export const PLAN_TAG = "prime-push-plan-v1";
export const MANIFEST_TAG = "prime-push-v1";
export const MANIFEST_SIG_TAG = "prime-push-manifest-v1";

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

function checkHeader(fleet: unknown, incarnation: unknown, pushId: unknown): void {
  if (!isStr(fleet) || !FLEET.test(fleet)) bad("the fleet is not a fleet's name");
  if (!isStr(incarnation) || !INCARNATION.test(incarnation)) bad("the incarnation is not a name");
  if (!isPushId(pushId)) bad("the push id is not 22 characters of base64url");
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

export function encodePlan(plan: Plan): Buffer {
  return canonicalBytes([
    PLAN_TAG,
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

export function decodePlan(bytes: Uint8Array): Plan {
  if (bytes.length > LIMITS.planBytes) bad("the plan is too large");
  const v = parseBounded(bytes);
  if (!Array.isArray(v) || v.length !== 12 || v[0] !== PLAN_TAG) return bad("not a plan");
  const [, fleet, incarnation, pushId, createdAt, callerSpub, epk, dest, srcKind, flags, entriesRaw, excluded] = v as unknown[];
  checkHeader(fleet, incarnation, pushId);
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

function manifestArray(m: Manifest): unknown[] {
  return [
    MANIFEST_TAG,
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

export function encodeManifest(m: Manifest): Buffer {
  return canonicalBytes(manifestArray(m));
}

function ifMatchOf(v: unknown, force: boolean): string | null {
  if (v === null) {
    if (!force) bad("an unconditional write (ifMatch null) needs force");
    return null;
  }
  if (v === "" || isHex64(v)) return v;
  return bad("ifMatch is a sha256, \"\" or null");
}

export function decodeManifest(bytes: Uint8Array): Manifest {
  if (bytes.length > LIMITS.manifestBytes) bad("the manifest is too large");
  return manifestFromValue(parseBounded(bytes));
}

function manifestFromValue(v: unknown): Manifest {
  if (!Array.isArray(v) || v.length !== 15 || v[0] !== MANIFEST_TAG) return bad("not a manifest");
  const [, fleet, incarnation, pushId, nonce, createdAt, expiresAt, callerSpub, roster, dest, flags, chunksRaw, entriesRaw, deletesRaw, rootHash] = v as unknown[];
  checkHeader(fleet, incarnation, pushId);
  if (!isStr(nonce) || !B64U_22.test(nonce)) bad("the nonce is 22 characters of base64url");
  if (!isInt(createdAt) || !isInt(expiresAt)) bad("createdAt or expiresAt");
  if ((expiresAt as number) <= (createdAt as number) || (expiresAt as number) > (createdAt as number) + LIMITS.maxExpirySpanMs) bad("expiresAt is not within 24 hours after createdAt");
  if (!isStr(callerSpub) || !B64U_43.test(callerSpub)) bad("callerSpub");
  if (!Array.isArray(roster) || roster.length !== 2 || !isInt(roster[0]) || !isHex64(roster[1])) bad("the roster head is [n, hash]");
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
export function manifestSigMessage(fleet: string, incarnation: string, pushId: string, manifestBytes: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(`${MANIFEST_SIG_TAG}\n${fleet}\n${incarnation}\n${pushId}\n`, "utf8"), createHash("sha256").update(manifestBytes).digest()]);
}

/** The document that is wrapped and stored: `[manifest, b64u(sig)]`, signed by the caller's key (`privateKey` is its Ed25519 key). */
export function signManifest(privateKey: KeyObject, manifest: Manifest): Buffer {
  const bytes = encodeManifest(manifest);
  const sig = cryptoSign(null, manifestSigMessage(manifest.fleet, manifest.incarnation, manifest.pushId, bytes), privateKey);
  return canonicalBytes([manifestArray(manifest), sig.toString("base64url")]);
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
 */
export function openManifestDoc(doc: Uint8Array): OpenedManifest {
  if (doc.length > LIMITS.manifestBytes + 1024) bad("the document is too large");
  const v = parseBounded(doc);
  if (!Array.isArray(v) || v.length !== 2 || !isStr(v[1]) || !B64U_86.test(v[1])) return bad("a manifest document is [manifest, signature]");
  const manifest = manifestFromValue(v[0]);
  const manifestBytes = encodeManifest(manifest);
  let ok = false;
  try {
    ok = cryptoVerify(
      null,
      manifestSigMessage(manifest.fleet, manifest.incarnation, manifest.pushId, manifestBytes),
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

  const n = ctx.plan.entries.length;
  if (!Array.isArray(a.verdicts) || a.verdicts.length !== n) return refusePlan("verdicts do not cover every entry exactly once");
  const covered = new Array<boolean>(n).fill(false);
  const verdicts: PlanAnswer["verdicts"] = [];
  for (const row of a.verdicts) {
    if (!Array.isArray(row) || row.length !== 3) return refusePlan("a verdict is [index, verdict, sha256]");
    const [index, verdict, sha] = row as unknown[];
    if (!isInt(index, 0, n - 1) || covered[index]) return refusePlan("a verdict index is out of range or repeated");
    if (!(VERDICTS as readonly unknown[]).includes(verdict)) return refusePlan("an unknown verdict");
    if (sha !== null && !isHex64(sha)) return refusePlan("a verdict's sha256");
    covered[index] = true;
    verdicts.push([index, verdict as Verdict, sha as string | null]);
  }

  if (!Array.isArray(a.deletes)) return refusePlan("deletes");
  const seen = new Set<string>();
  const deletes: PlanAnswer["deletes"] = [];
  for (const row of a.deletes) {
    if (!Array.isArray(row) || row.length !== 2 || !isStr(row[0]) || !isHex64(row[1])) return refusePlan("a delete is [path, sha256]");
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
  const clash = findPathConflict(ctx.plan.entries.map((e) => e.path), deletes.map((d) => d[0]));
  if (clash) return refusePlan(`a delete is one of the pushed entries or is above or below one: ${JSON.stringify(clash[1])}`);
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
