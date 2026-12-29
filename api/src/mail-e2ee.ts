// Client-held mailbox encryption: a message stored for a device that registered
// a mail key is sealed to that X25519 key before it reaches R2. The gateway can
// still read a message while it receives it from Email Routing (the SMTP
// boundary), but it keeps only ciphertext and cannot read it back later.
//
// Envelope: JSON {v:1, kind:"mail-e2ee", keyId, epk, ct}; epk and ct are base64url.
// HPKE base mode, info = aad = utf8("prime-mail-e2ee-v1\n" + keyId).
// The CLI (src/mail-e2ee.ts) opens it with the same RFC 9180 suite.

import { sealHpkeBase } from "./hpke";

const B64URL = /^[A-Za-z0-9_-]+$/;
const INFO_PREFIX = "prime-mail-e2ee-v1\n";

export interface MailE2eeEnvelope {
  v: 1;
  kind: "mail-e2ee";
  keyId: string;
  epk: string;
  ct: string;
}

export function base64urlOf(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlToBytes(value: string): Uint8Array | undefined {
  if (!B64URL.test(value)) return undefined;
  let text = value.replace(/-/g, "+").replace(/_/g, "/");
  while (text.length % 4) text += "=";
  try {
    const bin = atob(text);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

/** Parse a base64url raw 32-byte X25519 public key and return its bytes and key id. */
export function parseMailPublicKey(value: unknown): { raw: Uint8Array; keyId: string } | undefined {
  if (typeof value !== "string" || !B64URL.test(value) || value.length !== 43) return undefined;
  const raw = base64urlToBytes(value);
  if (!raw || raw.byteLength !== 32 || base64urlOf(raw) !== value) return undefined;
  return { raw, keyId: value };
}

export function mailEnvelopeInfo(keyId: string): Uint8Array {
  return new TextEncoder().encode(INFO_PREFIX + keyId);
}

/** Seal the raw RFC 822 bytes of a message to a device's mail key. */
export async function sealMailEnvelope(raw: Uint8Array, keyId: string, publicRaw: Uint8Array): Promise<string> {
  const info = mailEnvelopeInfo(keyId);
  const { enc, ct } = await sealHpkeBase(publicRaw, info, info, raw);
  const envelope: MailE2eeEnvelope = {
    v: 1,
    kind: "mail-e2ee",
    keyId,
    epk: base64urlOf(enc),
    ct: base64urlOf(ct),
  };
  return JSON.stringify(envelope);
}

/** Whether stored bytes look like one of our client-held envelopes (used only for defensive checks/tests). */
export function parseMailEnvelope(text: string): MailE2eeEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const e = parsed as Partial<MailE2eeEnvelope> | null;
  if (!e || e.v !== 1 || e.kind !== "mail-e2ee" || typeof e.keyId !== "string" || typeof e.epk !== "string" || typeof e.ct !== "string") return undefined;
  if (!B64URL.test(e.epk) || !B64URL.test(e.ct) || !B64URL.test(e.keyId)) return undefined;
  const keyId = base64urlToBytes(e.keyId);
  const epk = base64urlToBytes(e.epk);
  const ct = base64urlToBytes(e.ct);
  if (!keyId || keyId.byteLength !== 32 || base64urlOf(keyId) !== e.keyId) return undefined;
  if (!epk || epk.byteLength !== 32 || !ct || ct.byteLength < 16) return undefined;
  return e as MailE2eeEnvelope;
}
