// HPKE (RFC 9180) base mode, sender side only, for sealing a mailbox message to a device's X25519 mail key.
//
// The CLI opens these envelopes with the same suite as its push/E2EE code
// (cli/src/push/hpke.ts): DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-256-GCM.
// Workers expose X25519 through WebCrypto; the label and key schedule below are
// RFC 9180's, so a CLI using Node's crypto can open what this seals.

const KEM_X25519_HKDF_SHA256 = 0x0020;
const KDF_HKDF_SHA256 = 0x0001;
const AEAD_AES_256_GCM = 0x0002;
const NH = 32;
const NSECRET = 32;
const NN = 12;
const NT = 16;

const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);
const HPKE_V1 = encoder.encode("HPKE-v1");

export class HpkeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HpkeError";
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function i2osp(value: number, length: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** (8 * Math.min(length, 6))) throw new HpkeError("integer out of range");
  const out = new Uint8Array(length);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > 0; i--) {
    out[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return out;
}

function kemSuiteId(): Uint8Array {
  return concat(encoder.encode("KEM"), i2osp(KEM_X25519_HKDF_SHA256, 2));
}

function hpkeSuiteId(): Uint8Array {
  return concat(encoder.encode("HPKE"), i2osp(KEM_X25519_HKDF_SHA256, 2), i2osp(KDF_HKDF_SHA256, 2), i2osp(AEAD_AES_256_GCM, 2));
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data as BufferSource));
}

async function extract(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array> {
  return hmac(salt.length === 0 ? new Uint8Array(NH) : salt, ikm);
}

async function expand(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  if (length > 255 * NH) throw new HpkeError("expand length too large");
  const blocks: Uint8Array[] = [];
  let previous: Uint8Array = new Uint8Array(0);
  let done = 0;
  for (let i = 1; done < length; i++) {
    previous = await hmac(prk, concat(previous, info, new Uint8Array([i])));
    blocks.push(previous);
    done += previous.byteLength;
  }
  return concat(...blocks).subarray(0, length);
}

async function labeledExtract(suiteId: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Promise<Uint8Array> {
  return extract(salt, concat(HPKE_V1, suiteId, encoder.encode(label), ikm));
}

async function labeledExpand(suiteId: Uint8Array, prk: Uint8Array, label: string, info: Uint8Array, length: number): Promise<Uint8Array> {
  return expand(prk, concat(i2osp(length, 2), HPKE_V1, suiteId, encoder.encode(label), info), length);
}

function x25519(): AlgorithmIdentifier {
  // "X25519" is a WebCrypto algorithm in the Workers runtime and in Bun; the lib types predate it.
  return { name: "X25519" } as unknown as AlgorithmIdentifier;
}

async function dh(ephemeralPrivate: CryptoKey, recipientPublicRaw: Uint8Array): Promise<Uint8Array> {
  if (recipientPublicRaw.byteLength !== 32) throw new HpkeError("a public key is 32 bytes");
  let peer: CryptoKey;
  try {
    peer = await crypto.subtle.importKey("raw", recipientPublicRaw as BufferSource, x25519(), false, []);
  } catch {
    throw new HpkeError("the recipient key is not an X25519 key");
  }
  let bits: ArrayBuffer;
  try {
    bits = await crypto.subtle.deriveBits({ ...(x25519() as object), public: peer } as never, ephemeralPrivate, 256);
  } catch {
    throw new HpkeError("the key exchange failed");
  }
  const out = new Uint8Array(bits);
  if (out.every((b) => b === 0)) throw new HpkeError("the key exchange gave the all-zero value");
  return out;
}

export interface SealedHpke {
  /** Ephemeral public key, 32 bytes. */
  enc: Uint8Array;
  /** Ciphertext with the 16-byte tag. */
  ct: Uint8Array;
}

/** HPKE.SealBase with the push/mail suite (X25519, HKDF-SHA256, AES-256-GCM). */
export async function sealHpkeBase(recipientPublicRaw: Uint8Array, info: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Promise<SealedHpke> {
  if (recipientPublicRaw.byteLength !== 32) throw new HpkeError("a public key is 32 bytes");
  const pair = (await crypto.subtle.generateKey(x25519() as never, true, ["deriveBits"])) as CryptoKeyPair;
  const enc = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const shared = await dh(pair.privateKey, recipientPublicRaw);

  const kemSuite = kemSuiteId();
  const prk = await labeledExtract(kemSuite, EMPTY, "eae_prk", shared);
  const sharedSecret = await labeledExpand(kemSuite, prk, "shared_secret", concat(enc, recipientPublicRaw), NSECRET);

  const suite = hpkeSuiteId();
  const pskIdHash = await labeledExtract(suite, EMPTY, "psk_id_hash", EMPTY);
  const infoHash = await labeledExtract(suite, EMPTY, "info_hash", info);
  const context = concat(new Uint8Array([0x00]), pskIdHash, infoHash);
  const secret = await labeledExtract(suite, sharedSecret, "secret", EMPTY);
  const key = await labeledExpand(suite, secret, "key", context, 32);
  const nonce = await labeledExpand(suite, secret, "base_nonce", context, NN);

  const aesKey = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["encrypt"]);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource, tagLength: NT * 8 }, aesKey, plaintext as BufferSource));
  if (out.byteLength < NT) throw new HpkeError("ciphertext too short");
  return { enc, ct: out };
}
