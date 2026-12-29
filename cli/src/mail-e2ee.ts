// Local mailbox keyring and client-side opening of messages the gateway sealed
// to this device's mail key. The keyring lives beside the config (0600) and can
// hold several X25519 keys so `rotate` keeps older messages readable:
//   {"v":1,"current":"<b64u public key>","keys":{"<b64u public key>":"<b64u raw secret>"}}

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { besideConfig } from "./config.ts";
import { openBase, x25519PublicOf } from "./push/hpke.ts";
import { openKeyMode } from "./private-file.ts";

const B64URL = /^[A-Za-z0-9_-]+$/;
const INFO_PREFIX = "prime-mail-e2ee-v1\n";

export class MailE2eeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "MailE2eeError";
  }
}

export interface MailKeyring {
  v: 1;
  current: string;
  keys: Record<string, string>;
}

export function mailKeysPath(explicit?: string): string {
  if (explicit !== undefined && explicit.trim() !== "") return resolve(explicit.trim());
  const env = process.env.PRIME_MAIL_KEYS;
  if (env && env.trim() !== "") return resolve(env.trim());
  return besideConfig("mail-keys.json");
}

function emptyKeyring(): MailKeyring {
  return { v: 1, current: "", keys: {} };
}

export function loadMailKeyring(path: string): MailKeyring {
  if (!existsSync(path)) return emptyKeyring();
  const mode = openKeyMode(path);
  if (mode) throw new MailE2eeError("bad-keyring", `${path}: the keyring is readable by others (mode ${mode}); run: chmod 600 ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new MailE2eeError("bad-keyring", `${path}: not valid JSON`);
  }
  const r = parsed as Partial<MailKeyring> | null;
  if (!r || r.v !== 1 || typeof r.current !== "string" || !r.keys || typeof r.keys !== "object" || Array.isArray(r.keys)) {
    throw new MailE2eeError("bad-keyring", `${path}: not a mail keyring`);
  }
  const keys: Record<string, string> = Object.create(null);
  for (const [id, secret] of Object.entries(r.keys)) {
    if (!B64URL.test(id) || typeof secret !== "string" || !B64URL.test(secret)) throw new MailE2eeError("bad-keyring", `${path}: malformed key`);
    const secretBytes = Buffer.from(secret, "base64url");
    if (secretBytes.length !== 32) throw new MailE2eeError("bad-keyring", `${path}: malformed key`);
    const expectedId = x25519PublicOf(secretBytes).toString("base64url");
    if (expectedId !== id) throw new MailE2eeError("bad-keyring", `${path}: key id does not match its secret`);
    keys[id] = secret;
  }
  if (r.current && !keys[r.current]) throw new MailE2eeError("bad-keyring", `${path}: current key is missing`);
  return { v: 1, current: r.current, keys };
}

function saveMailKeyring(path: string, keyring: MailKeyring): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, JSON.stringify(keyring, null, 2) + "\n", 0o600);
}

function addKey(keyring: MailKeyring): string {
  const secret = randomBytes(32);
  const id = x25519PublicOf(secret).toString("base64url");
  keyring.keys[id] = secret.toString("base64url");
  keyring.current = id;
  return id;
}

/** Load the keyring, making a current key if it has none. */
export function ensureMailKeyring(path: string): MailKeyring {
  const keyring = loadMailKeyring(path);
  if (!keyring.current) {
    addKey(keyring);
    saveMailKeyring(path, keyring);
  }
  return keyring;
}

/** Add a fresh key and make it current; the old keys stay for messages already sealed to them. */
export function rotateMailKeyring(path: string): { keyring: MailKeyring; keyId: string; previous: string } {
  const keyring = loadMailKeyring(path);
  const previous = keyring.current;
  const keyId = addKey(keyring);
  saveMailKeyring(path, keyring);
  return { keyring, keyId, previous };
}

export interface MailEnvelope {
  v: 1;
  kind: "mail-e2ee";
  keyId: string;
  epk: string;
  ct: string;
}

export function parseMailEnvelope(text: string): MailEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new MailE2eeError("bad-envelope", "the encrypted message is not JSON");
  }
  const e = parsed as Partial<MailEnvelope> | null;
  if (!e || e.v !== 1 || e.kind !== "mail-e2ee" || typeof e.keyId !== "string" || typeof e.epk !== "string" || typeof e.ct !== "string") {
    throw new MailE2eeError("bad-envelope", "not a prime encrypted message");
  }
  if (!B64URL.test(e.keyId) || !B64URL.test(e.epk) || !B64URL.test(e.ct)) throw new MailE2eeError("bad-envelope", "invalid fields in the encrypted message");
  const keyIdBytes = Buffer.from(e.keyId, "base64url");
  if (keyIdBytes.length !== 32 || keyIdBytes.toString("base64url") !== e.keyId) throw new MailE2eeError("bad-envelope", "invalid mail key id in the encrypted message");
  if (Buffer.from(e.epk, "base64url").length !== 32) throw new MailE2eeError("bad-envelope", "invalid ephemeral key in the encrypted message");
  if (Buffer.from(e.ct, "base64url").length < 16) throw new MailE2eeError("bad-envelope", "invalid ciphertext in the encrypted message");
  return e as MailEnvelope;
}

/** Open a mail envelope with the matching key from the keyring. Returns the raw RFC 822 bytes. */
export function openMailEnvelope(text: string, keyring: MailKeyring): { bytes: Buffer; keyId: string } {
  const envelope = parseMailEnvelope(text);
  const secretText = Object.hasOwn(keyring.keys, envelope.keyId) ? keyring.keys[envelope.keyId] : undefined;
  if (!secretText) {
    throw new MailE2eeError("no-key", `the message is sealed to mail key ${envelope.keyId}, which is not in this keyring`);
  }
  const secret = Buffer.from(secretText, "base64url");
  const info = Buffer.from(INFO_PREFIX + envelope.keyId, "utf8");
  try {
    const bytes = openBase(
      Buffer.from(envelope.epk, "base64url"),
      secret,
      info,
      info,
      Buffer.from(envelope.ct, "base64url"),
    );
    return { bytes, keyId: envelope.keyId };
  } catch {
    throw new MailE2eeError("bad-envelope", "the encrypted message does not open with this mail key");
  }
}
