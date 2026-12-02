// The envelope of a document (the plan or the manifest) that goes from the caller to the members.
//
//   envelope = ["prime-push-env-v1", kind, fleet, incarnation, pushId, wraps, b64u(nonce12), b64u(ct ‖ tag)]
//   kind     = "plan" | "manifest"
//   DK       = 32 random bytes per document
//   wraps    = [[deviceId, keyId, b64u(enc32), b64u(wct48)], ...] sorted by deviceId, one per recipient
//   (enc, wct) = HPKE.SealBase(pkR = the recipient's xpub, info, aad = utf8(kind), pt = DK)
//   info     = utf8("prime-push-wrap-v1\n" + fleet + "\n" + incarnation + "\n" + pushId + "\n" + deviceId + "\n" + keyId)
//   ct, tag  = AES-256-GCM(DK, nonce12, zstd(docBytes), AD = utf8(JSON.stringify(["prime-push-env-v1", kind, fleet, incarnation, pushId, wraps])))
//
// In a device scope the tags are "prime-push-dev-env-v1" and "prime-push-dev-wrap-v1", slots 1 and 2 are the device id and the push key id (12
// characters, as in a fleet), and there is exactly one wrap, `[deviceId, keyId, enc, wct]`, for that device and key.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { keyIdOf } from "../fleet-crypto.ts";
import { HpkeError, openBase, sealBase, x25519PublicOf } from "./hpke.ts";
import { DEVICE_ID_RE, KEY_ID_RE } from "./chunk.ts";
import { comparePaths } from "./pack.ts";
import { FormatError, LIMITS, parseBounded, scopeOf, scopeProblem, scopeSlots, type PushScope, type ScopeSel } from "./format.ts";
import { zstdPack, zstdUnpack, ZstdError } from "./zstd.ts";

export const ENVELOPE_TAG = "prime-push-env-v1";
export const DEV_ENVELOPE_TAG = "prime-push-dev-env-v1";
const ENV_TAG = { fleet: ENVELOPE_TAG, device: DEV_ENVELOPE_TAG } as const;
const WRAP_TAG = { fleet: "prime-push-wrap-v1", device: "prime-push-dev-wrap-v1" } as const;
export const MAX_WRAPS = 64;
export type EnvelopeKind = "plan" | "manifest";

const MAX_PLAINTEXT: Record<EnvelopeKind, number> = { plan: LIMITS.planBytes, manifest: LIMITS.manifestBytes };
/** The gateway's cap on a `d-` document. */
export const DOC_OBJECT_MAX = 32 * 1024 * 1024;

/** The inline limit: an envelope sent in the call's arguments is at most this long as the base64url string that is sent. */
export const INLINE_ENVELOPE_MAX = 512 * 1024;

/**
 * The most an envelope may be as stored (its JSON, with the body in base64url): what the gateway takes for a document, and what
 * `readEnvelope` takes. `sealEnvelope` refuses a larger one, so a caller fails before it uploads. The plaintext limits (plan 8 MiB,
 * manifest 32 MiB) still apply after decoding.
 */
export function maxEnvelopeBytes(_kind: EnvelopeKind): number {
  return DOC_OBJECT_MAX;
}

/** The envelope as it goes inline in a call, or undefined when that string is longer than the inline limit (it goes as a `d-` document). */
export function inlineEnvelope(envelope: Uint8Array): string | undefined {
  const text = Buffer.from(envelope).toString("base64url");
  return text.length <= INLINE_ENVELOPE_MAX ? text : undefined;
}

export class EnvelopeError extends Error {
  constructor(
    /** `not-wrapped-for-me`: the document is well formed but names no wrap for this device and key. `bad-doc`: it is not what it should be. */
    readonly code: "bad-doc" | "not-wrapped-for-me",
    message: string,
  ) {
    super(message);
    this.name = "EnvelopeError";
  }
}

const DEVICE_ID = DEVICE_ID_RE;
const KEY_ID = KEY_ID_RE;
const B64U_43 = /^[A-Za-z0-9_-]{43}$/;
const B64U_64 = /^[A-Za-z0-9_-]{64}$/;
const B64U_16 = /^[A-Za-z0-9_-]{16}$/;
const B64U_NONEMPTY = /^[A-Za-z0-9_-]+$/;

export interface Recipient {
  deviceId: string;
  /** The member's long-term X25519 public key from the verified roster: base64 of the raw 32 bytes, as stored. */
  xpub: string;
}

export type Wrap = [deviceId: string, keyId: string, enc: string, wct: string];

function wrapInfo(scope: PushScope, pushId: string, deviceId: string, keyId: string): Buffer {
  const [slot1, slot2] = scopeSlots(scope);
  return Buffer.from(`${WRAP_TAG[scope.kind]}\n${slot1}\n${slot2}\n${pushId}\n${deviceId}\n${keyId}`, "utf8");
}

function envelopeAd(kind: EnvelopeKind, scope: PushScope, pushId: string, wraps: readonly Wrap[]): Buffer {
  const [slot1, slot2] = scopeSlots(scope);
  return Buffer.from(JSON.stringify([ENV_TAG[scope.kind], kind, slot1, slot2, pushId, wraps]), "utf8");
}

/** The id of a recipient's key, a fleet member's or a device's push key: `keyIdOf`. */
function recipientKeyId(raw: Buffer): string {
  return keyIdOf(raw.toString("base64"));
}

function checkScope(scope: PushScope): void {
  const problem = scopeProblem(scope);
  if (problem) throw new EnvelopeError("bad-doc", problem);
}

export type SealEnvelopeInput = {
  kind: EnvelopeKind;
  pushId: string;
  recipients: readonly Recipient[];
  docBytes: Uint8Array;
} & ScopeSel;

/** Seal a document to every recipient. The result is the envelope's bytes (JSON); inline in a call it is sent as base64url. */
export function sealEnvelope(input: SealEnvelopeInput): Buffer {
  const { kind, pushId } = input;
  const scope = scopeOf(input);
  checkScope(scope);
  if (input.docBytes.length === 0 || input.docBytes.length > MAX_PLAINTEXT[kind]) throw new EnvelopeError("bad-doc", `a ${kind} is at most ${MAX_PLAINTEXT[kind]} bytes`);
  if (input.recipients.length === 0 || input.recipients.length > MAX_WRAPS) throw new EnvelopeError("bad-doc", `a document has 1 to ${MAX_WRAPS} recipients`);
  const dk = randomBytes(32);
  const wraps: Wrap[] = [];
  for (const r of input.recipients) {
    if (!DEVICE_ID.test(r.deviceId)) throw new EnvelopeError("bad-doc", "a recipient's device id");
    const raw = Buffer.from(r.xpub, "base64");
    if (raw.length !== 32) throw new EnvelopeError("bad-doc", "a recipient's xpub is not 32 bytes");
    const keyId = recipientKeyId(raw);
    if (scope.kind === "device" && (r.deviceId !== scope.deviceId || keyId !== scope.keyId)) throw new EnvelopeError("bad-doc", "the recipient is not the device and key of the scope");
    const { enc, ct } = sealBase(raw, wrapInfo(scope, pushId, r.deviceId, keyId), Buffer.from(kind, "utf8"), dk);
    wraps.push([r.deviceId, keyId, enc.toString("base64url"), ct.toString("base64url")]);
  }
  wraps.sort((a, b) => comparePaths(a[0], b[0]));
  for (let i = 1; i < wraps.length; i++) if (wraps[i]![0] === wraps[i - 1]![0]) throw new EnvelopeError("bad-doc", "a device is a recipient twice");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dk, nonce, { authTagLength: 16 });
  cipher.setAAD(envelopeAd(kind, scope, pushId, wraps));
  const body = Buffer.concat([cipher.update(zstdPack(input.docBytes)), cipher.final(), cipher.getAuthTag()]);
  const [slot1, slot2] = scopeSlots(scope);
  const envelope = Buffer.from(JSON.stringify([ENV_TAG[scope.kind], kind, slot1, slot2, pushId, wraps, nonce.toString("base64url"), body.toString("base64url")]), "utf8");
  if (envelope.length > maxEnvelopeBytes(kind)) {
    throw new EnvelopeError("bad-doc", `the sealed ${kind} is ${envelope.length} bytes, more than the ${maxEnvelopeBytes(kind)} that can be sent: it is too large`);
  }
  return envelope;
}

/**
 * `deviceId` is this member's device id, needed in a fleet scope; in a device scope the device is the scope's and `deviceId` is not read.
 * `secrets` are the member's X25519 secret keys, current first, then `previous`: the wrap is matched by key id (in a device scope, by the
 * scope's key id).
 */
export type OpenEnvelopeInput = {
  kind: EnvelopeKind;
  pushId: string;
  secrets: readonly Uint8Array[];
} & (
  | { fleet: string; incarnation: string; deviceId: string; scope?: undefined }
  | { scope: Extract<PushScope, { kind: "fleet" }>; deviceId: string }
  | { scope: Extract<PushScope, { kind: "device" }>; deviceId?: string }
);

export interface OpenedEnvelope {
  docBytes: Buffer;
  /** Every `(deviceId, keyId)` the document is wrapped to, for the check that each is a live non-viewer member. */
  recipients: Array<{ deviceId: string; keyId: string }>;
}

/** The parsed (not yet decrypted) wraps of an envelope, after the shape checks. */
export function readEnvelope(bytes: Uint8Array, expect: { kind: EnvelopeKind; pushId: string } & ScopeSel): { wraps: Wrap[]; nonce: Buffer; body: Buffer } {
  const scope = scopeOf(expect);
  checkScope(scope);
  if (bytes.length > maxEnvelopeBytes(expect.kind)) throw new EnvelopeError("bad-doc", "the envelope is too large");
  let v: unknown;
  try {
    v = parseBounded(bytes, 4);
  } catch (err) {
    throw new EnvelopeError("bad-doc", err instanceof FormatError ? err.message : "not JSON");
  }
  if (!Array.isArray(v) || v.length !== 8 || v[0] !== ENV_TAG[scope.kind]) throw new EnvelopeError("bad-doc", "not an envelope");
  const [, kind, slot1, slot2, pushId, wrapsRaw, nonceText, bodyText] = v as unknown[];
  const [want1, want2] = scopeSlots(scope);
  if (kind !== expect.kind || slot1 !== want1 || slot2 !== want2 || pushId !== expect.pushId) throw new EnvelopeError("bad-doc", "the envelope is for another document");
  if (!Array.isArray(wrapsRaw) || wrapsRaw.length < 1 || wrapsRaw.length > MAX_WRAPS) throw new EnvelopeError("bad-doc", "the number of wraps");
  const wraps: Wrap[] = [];
  for (const w of wrapsRaw) {
    if (!Array.isArray(w) || w.length !== 4) throw new EnvelopeError("bad-doc", "a wrap has 4 fields");
    const [deviceId, keyId, enc, wct] = w as unknown[];
    if (typeof deviceId !== "string" || !DEVICE_ID.test(deviceId) || typeof keyId !== "string" || !KEY_ID.test(keyId)) throw new EnvelopeError("bad-doc", "a wrap's device or key id");
    // In a device scope every wrap is the scope's own, and wraps are sorted without repeats: so there is exactly one.
    if (scope.kind === "device" && (deviceId !== scope.deviceId || keyId !== scope.keyId)) throw new EnvelopeError("bad-doc", "the wrap is for another device or key than the scope's");
    if (typeof enc !== "string" || !B64U_43.test(enc) || typeof wct !== "string" || !B64U_64.test(wct)) throw new EnvelopeError("bad-doc", "a wrap's key material");
    if (wraps.length > 0 && comparePaths(wraps[wraps.length - 1]![0], deviceId) >= 0) throw new EnvelopeError("bad-doc", "wraps are not sorted by device without repeats");
    wraps.push([deviceId, keyId, enc, wct]);
  }
  if (typeof nonceText !== "string" || !B64U_16.test(nonceText)) throw new EnvelopeError("bad-doc", "the nonce");
  if (typeof bodyText !== "string" || !B64U_NONEMPTY.test(bodyText)) throw new EnvelopeError("bad-doc", "the body");
  const body = Buffer.from(bodyText, "base64url");
  if (body.length < 17) throw new EnvelopeError("bad-doc", "the body is too short");
  return { wraps, nonce: Buffer.from(nonceText, "base64url"), body };
}

/**
 * Open an envelope as a member: find the wrap for this device and one of its keys, unwrap the document key, check the whole envelope's
 * associated data, decrypt and decode within the kind's size limit. `not-wrapped-for-me` when no wrap is for this device and a key it holds.
 */
export function openEnvelope(bytes: Uint8Array, input: OpenEnvelopeInput): OpenedEnvelope {
  const scope = scopeOf(input);
  const deviceId = scope.kind === "device" ? scope.deviceId : input.deviceId!;
  const { wraps, nonce, body } = readEnvelope(bytes, input);
  const mine = input.secrets.map((secret) => ({ secret, keyId: recipientKeyId(Buffer.from(x25519PublicOf(secret))) }));
  const wrap = wraps.find((w) => w[0] === deviceId && mine.some((m) => m.keyId === w[1]));
  if (!wrap) throw new EnvelopeError("not-wrapped-for-me", "the document is not wrapped for this device's key");
  const key = mine.find((m) => m.keyId === wrap[1])!;
  let dk: Buffer;
  try {
    dk = openBase(Buffer.from(wrap[2], "base64url"), key.secret, wrapInfo(scope, input.pushId, wrap[0], wrap[1]), Buffer.from(input.kind, "utf8"), Buffer.from(wrap[3], "base64url"));
  } catch (err) {
    throw new EnvelopeError("bad-doc", err instanceof HpkeError ? "the wrap does not open" : "the wrap is malformed");
  }
  if (dk.length !== 32) throw new EnvelopeError("bad-doc", "the document key is not 32 bytes");
  let packed: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", dk, nonce, { authTagLength: 16 });
    decipher.setAAD(envelopeAd(input.kind, scope, input.pushId, wraps));
    decipher.setAuthTag(body.subarray(body.length - 16));
    packed = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
  } catch {
    throw new EnvelopeError("bad-doc", "the document does not open");
  }
  let docBytes: Buffer;
  try {
    docBytes = zstdUnpack(packed, MAX_PLAINTEXT[input.kind]);
  } catch (err) {
    throw new EnvelopeError("bad-doc", err instanceof ZstdError ? err.message : "the document does not decode");
  }
  return { docBytes, recipients: wraps.map((w) => ({ deviceId: w[0], keyId: w[1] })) };
}
