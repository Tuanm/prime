// HPKE (RFC 9180), base mode, for the push wire formats.
//
// The suite push uses is DHKEM(X25519, HKDF-SHA256) 0x0020, HKDF-SHA256 0x0001 and AES-256-GCM 0x0002. ChaCha20-Poly1305 is not
// available in Bun's node:crypto, so it is not used. AES-128-GCM (0x0001) is implemented as well, only because the RFC's own
// test vectors (appendix A.1) use it: the key schedule is the same, and passing them proves the KEM, the KDF and the schedule.
//
// LabeledExtract and LabeledExpand are built directly on HMAC-SHA256 (RFC 5869's Extract and Expand as separate steps). Node's
// hkdfSync always runs both, so it cannot compute a standalone Expand over an existing PRK.

import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { KeyObject } from "node:crypto";

export const KEM_X25519_HKDF_SHA256 = 0x0020;
export const KDF_HKDF_SHA256 = 0x0001;
export const AEAD_AES_128_GCM = 0x0001;
export const AEAD_AES_256_GCM = 0x0002;

const NH = 32; // HKDF-SHA256 output
const NSECRET = 32; // KEM shared secret
const NN = 12; // AES-GCM nonce
const NT = 16; // AES-GCM tag
const NPK = 32; // X25519 public key
const NSK = 32;
const MODE_BASE = 0;

export type AeadId = typeof AEAD_AES_128_GCM | typeof AEAD_AES_256_GCM;

const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export class HpkeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HpkeError";
  }
}

function i2osp(value: number, length: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * Math.min(length, 6))) throw new HpkeError("integer out of range");
  const out = Buffer.alloc(length);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
}

const text = (s: string): Buffer => Buffer.from(s, "utf8");
const HPKE_V1 = text("HPKE-v1");

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** RFC 5869 Extract. An empty salt is a string of NH zero bytes. */
function extract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  return hmac(salt.length === 0 ? Buffer.alloc(NH) : salt, ikm);
}

/** RFC 5869 Expand over an existing PRK. */
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  if (length > 255 * NH) throw new HpkeError("expand length too large");
  const blocks: Buffer[] = [];
  let previous: Buffer = Buffer.alloc(0);
  for (let i = 1; Buffer.concat(blocks).length < length; i++) {
    previous = hmac(prk, Buffer.concat([previous, info, Buffer.from([i])]));
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function kemSuiteId(): Buffer {
  return Buffer.concat([text("KEM"), i2osp(KEM_X25519_HKDF_SHA256, 2)]);
}

function hpkeSuiteId(aead: AeadId): Buffer {
  return Buffer.concat([text("HPKE"), i2osp(KEM_X25519_HKDF_SHA256, 2), i2osp(KDF_HKDF_SHA256, 2), i2osp(aead, 2)]);
}

/** LabeledExtract(salt, label, ikm) of RFC 9180 section 4. */
export function labeledExtract(suiteId: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Buffer {
  return extract(salt, Buffer.concat([HPKE_V1, suiteId, text(label), ikm]));
}

/** LabeledExpand(prk, label, info, L) of RFC 9180 section 4: usable on any PRK, not only on one this module extracted. */
export function labeledExpand(suiteId: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number): Buffer {
  return expand(prk, Buffer.concat([i2osp(length, 2), HPKE_V1, suiteId, text(label), info]), length);
}

export const kemSuite = (): Buffer => kemSuiteId();
export const hpkeSuite = (aead: AeadId): Buffer => hpkeSuiteId(aead);

// ---- X25519 ------------------------------------------------------------------

function privateFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== NSK) throw new HpkeError("a private key is 32 bytes");
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, raw]), format: "der", type: "pkcs8" });
}

function publicFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== NPK) throw new HpkeError("a public key is 32 bytes");
  return createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, raw]), format: "der", type: "spki" });
}

function publicRaw(key: KeyObject): Buffer {
  const der = key.export({ format: "der", type: "spki" }) as Buffer;
  return Buffer.from(der.subarray(der.length - NPK));
}

/** The raw 32-byte public key of a raw 32-byte X25519 private key. */
export function x25519PublicOf(secret: Uint8Array): Buffer {
  return publicRaw(createPublicKey(privateFromRaw(secret)));
}

export interface X25519Pair {
  secret: Buffer;
  public: Buffer;
}

export function generateX25519Pair(): X25519Pair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const der = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return { secret: Buffer.from(der.subarray(der.length - NSK)), public: publicRaw(publicKey) };
}

function dh(secret: Uint8Array, peerPublic: Uint8Array): Buffer {
  let out: Buffer;
  try {
    out = diffieHellman({ privateKey: privateFromRaw(secret), publicKey: publicFromRaw(peerPublic) });
  } catch (err) {
    if (err instanceof HpkeError) throw err;
    throw new HpkeError("the key exchange failed");
  }
  // RFC 9180 section 7.1.4: the all-zero output (a low-order point) is refused.
  if (timingSafeEqual(out, Buffer.alloc(out.length))) throw new HpkeError("the key exchange gave the all-zero value");
  return out;
}

/** DeriveKeyPair of RFC 9180 section 7.1.3 for X25519. */
export function deriveKeyPair(ikm: Uint8Array): X25519Pair {
  const suite = kemSuiteId();
  const prk = labeledExtract(suite, Buffer.alloc(0), "dkp_prk", ikm);
  const secret = labeledExpand(suite, prk, "sk", Buffer.alloc(0), NSK);
  return { secret, public: x25519PublicOf(secret) };
}

function extractAndExpand(dhValue: Uint8Array, kemContext: Uint8Array): Buffer {
  const suite = kemSuiteId();
  const prk = labeledExtract(suite, Buffer.alloc(0), "eae_prk", dhValue);
  return labeledExpand(suite, prk, "shared_secret", kemContext, NSECRET);
}

// ---- key schedule and contexts ----------------------------------------------

function aeadKeyLength(aead: AeadId): number {
  if (aead === AEAD_AES_128_GCM) return 16;
  if (aead === AEAD_AES_256_GCM) return 32;
  throw new HpkeError("unsupported AEAD");
}

export interface HpkeSecrets {
  key: Buffer;
  baseNonce: Buffer;
  exporterSecret: Buffer;
  keyScheduleContext: Buffer;
  secret: Buffer;
}

/** KeySchedule of RFC 9180 section 5.1 in base mode (no PSK). */
export function keySchedule(aead: AeadId, sharedSecret: Uint8Array, info: Uint8Array): HpkeSecrets {
  const suite = hpkeSuiteId(aead);
  const empty = Buffer.alloc(0);
  const pskIdHash = labeledExtract(suite, empty, "psk_id_hash", empty);
  const infoHash = labeledExtract(suite, empty, "info_hash", info);
  const keyScheduleContext = Buffer.concat([Buffer.from([MODE_BASE]), pskIdHash, infoHash]);
  const secret = labeledExtract(suite, sharedSecret, "secret", empty);
  return {
    key: labeledExpand(suite, secret, "key", keyScheduleContext, aeadKeyLength(aead)),
    baseNonce: labeledExpand(suite, secret, "base_nonce", keyScheduleContext, NN),
    exporterSecret: labeledExpand(suite, secret, "exp", keyScheduleContext, NH),
    keyScheduleContext,
    secret,
  };
}

/** A sender or receiver context: one key, with a counter in the nonce. */
export class HpkeContext {
  private seq = 0;
  constructor(
    private readonly aead: AeadId,
    private readonly secrets: HpkeSecrets,
  ) {}

  private nonce(): Buffer {
    if (this.seq >= 2 ** 48) throw new HpkeError("message limit reached");
    const mask = i2osp(this.seq, NN);
    const out = Buffer.from(this.secrets.baseNonce);
    for (let i = 0; i < NN; i++) out[i] = out[i]! ^ mask[i]!;
    return out;
  }

  private algorithm(): "aes-128-gcm" | "aes-256-gcm" {
    return this.aead === AEAD_AES_128_GCM ? "aes-128-gcm" : "aes-256-gcm";
  }

  seal(aad: Uint8Array, plaintext: Uint8Array): Buffer {
    const cipher = createCipheriv(this.algorithm(), this.secrets.key, this.nonce(), { authTagLength: NT });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this.seq++;
    return ct;
  }

  open(aad: Uint8Array, ciphertext: Uint8Array): Buffer {
    if (ciphertext.length < NT) throw new HpkeError("the ciphertext is too short");
    try {
      const decipher = createDecipheriv(this.algorithm(), this.secrets.key, this.nonce(), { authTagLength: NT });
      decipher.setAAD(aad);
      decipher.setAuthTag(Buffer.from(ciphertext.subarray(ciphertext.length - NT)));
      const pt = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - NT)), decipher.final()]);
      this.seq++;
      return pt;
    } catch {
      throw new HpkeError("the message does not open");
    }
  }

  /** The secret export interface of RFC 9180 section 5.3. */
  export(exporterContext: Uint8Array, length: number): Buffer {
    return labeledExpand(hpkeSuiteId(this.aead), this.secrets.exporterSecret, "sec", exporterContext, length);
  }
}

// ---- base mode ---------------------------------------------------------------

/** SetupBaseS with a fixed ephemeral key: for the test vectors only. Production code calls `sealBase`. */
export function setupBaseSender(aead: AeadId, recipientPublic: Uint8Array, info: Uint8Array, ephemeralSecret?: Uint8Array): { enc: Buffer; context: HpkeContext; secrets: HpkeSecrets; sharedSecret: Buffer } {
  const eph = ephemeralSecret ? { secret: Buffer.from(ephemeralSecret), public: x25519PublicOf(ephemeralSecret) } : generateX25519Pair();
  const enc = eph.public;
  const sharedSecret = extractAndExpand(dh(eph.secret, recipientPublic), Buffer.concat([enc, recipientPublic]));
  const secrets = keySchedule(aead, sharedSecret, info);
  return { enc, context: new HpkeContext(aead, secrets), secrets, sharedSecret };
}

export function setupBaseReceiver(aead: AeadId, enc: Uint8Array, recipientSecret: Uint8Array, info: Uint8Array): HpkeContext {
  if (enc.length !== NPK) throw new HpkeError("enc is 32 bytes");
  const recipientPublic = x25519PublicOf(recipientSecret);
  const sharedSecret = extractAndExpand(dh(recipientSecret, enc), Buffer.concat([enc, recipientPublic]));
  return new HpkeContext(aead, keySchedule(aead, sharedSecret, info));
}

/** Single-shot SealBase with the push suite (AES-256-GCM): the message is sealed to `recipientPublic`. */
export function sealBase(recipientPublic: Uint8Array, info: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): { enc: Buffer; ct: Buffer } {
  const sender = setupBaseSender(AEAD_AES_256_GCM, recipientPublic, info);
  return { enc: sender.enc, ct: sender.context.seal(aad, plaintext) };
}

/** Single-shot OpenBase with the push suite. Throws `HpkeError` if the info, the aad, the key or the bytes are not the ones sealed. */
export function openBase(enc: Uint8Array, recipientSecret: Uint8Array, info: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Buffer {
  return setupBaseReceiver(AEAD_AES_256_GCM, enc, recipientSecret, info).open(aad, ciphertext);
}

/** Random bytes, here so that callers that need a doc key or a nonce do not import node:crypto for it. */
export const randomKey = (bytes = 32): Buffer => randomBytes(bytes);
