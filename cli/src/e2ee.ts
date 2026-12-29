// End-to-end encrypted MCP envelopes for the local ZeroTrust tier.
//
// The client seals a JSON-RPC request with HPKE (RFC 9180, X25519 + AES-256-GCM)
// to the device's static X25519 key, signs the outer envelope with its Ed25519
// caller key, and sends it to the gateway. The gateway relays the opaque bytes;
// it never sees the request or the response. The device verifies the caller
// signature and the device binding, opens the envelope, executes the request,
// and seals + signs the reply back to the client's ephemeral key.
//
// Wire format (all short fields base64url):
//   request  = {"v":1,"kind":"req","deviceId":...,"clientKeyId":...,"epk":...,"enc":...,"ct":...,"nonce":...,"ts":...}
//   response = {"v":1,"kind":"res","enc":...,"ct":...}
//   info     = utf8("prime-e2ee-v1\nreq\n<deviceId>\n<clientKeyId>\n<nonce>\n<ts>")
//   info     = utf8("prime-e2ee-v1\nres\n<deviceId>\n<clientKeyId>\n<nonce>\n<ts>")
//   aad      = utf8("prime-e2ee-v1\n<kind>\n<deviceId>\n<clientKeyId>\n<nonce>\n<ts>\n<sha256(requestEnvelopeText)>")

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { dirname } from "node:path";
import { generateX25519Pair, openBase, sealBase, x25519PublicOf } from "./push/hpke.ts";
import { openKeyMode } from "./private-file.ts";
import { keyIdOf, parsePublicKey, publicKeyFromRaw, rawPublicKey } from "./caller-key.ts";
import { checkDeviceKey, pinnedDeviceKey } from "./device-pins.ts";

const B64URL = /^[A-Za-z0-9_-]+$/;
const INFO_PREFIX = "prime-e2ee-v1\n";
const AAD_PREFIX = "prime-e2ee-v1\n";
const IDENTITY_PREFIX = "prime-device-identity-v1\n";

export class E2eeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "E2eeError";
  }
}

export interface DeviceIdentity {
  v: 1;
  deviceId: string;
  /** Ed25519 identity/reply public key, base64url of the raw 32 bytes. */
  ed25519: string;
  /** X25519 encryption public key, base64url of the raw 32 bytes. */
  x25519: string;
  /** Ed25519 signature over `IDENTITY_PREFIX + deviceId + "\n" + ed25519 + "\n" + x25519`. */
  sig: string;
}

export function deviceIdentityMessage(deviceId: string, ed25519: string, x25519: string): Buffer {
  return Buffer.from(`${IDENTITY_PREFIX}${deviceId}\n${ed25519}\n${x25519}`, "utf8");
}

export function signDeviceIdentity(deviceId: string, ed25519PublicRaw: Buffer, x25519PublicRaw: Buffer, privateKey: Parameters<typeof cryptoSign>[2]): DeviceIdentity {
  const ed25519 = ed25519PublicRaw.toString("base64url");
  const x25519 = x25519PublicRaw.toString("base64url");
  const sig = cryptoSign(null, deviceIdentityMessage(deviceId, ed25519, x25519), privateKey).toString("base64url");
  return { v: 1, deviceId, ed25519, x25519, sig };
}

/** Check a device identity bundle's shape and self-signature. Returns parsed public keys. */
export function verifyDeviceIdentity(identity: unknown): { deviceId: string; ed25519: Buffer; x25519: Buffer; ed25519B64u: string; x25519B64u: string; keyId: string } | undefined {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) return undefined;
  const v = identity as Partial<DeviceIdentity>;
  if (v.v !== 1 || typeof v.deviceId !== "string" || typeof v.ed25519 !== "string" || typeof v.x25519 !== "string" || typeof v.sig !== "string") return undefined;
  if (!B64URL.test(v.ed25519) || !B64URL.test(v.x25519) || !B64URL.test(v.sig)) return undefined;
  const ed = Buffer.from(v.ed25519, "base64url");
  const x = Buffer.from(v.x25519, "base64url");
  const sig = Buffer.from(v.sig, "base64url");
  if (ed.length !== 32 || x.length !== 32 || sig.length !== 64) return undefined;
  try {
    const ok = cryptoVerify(null, deviceIdentityMessage(v.deviceId, v.ed25519, v.x25519), publicKeyFromRaw(ed), sig);
    if (!ok) return undefined;
  } catch {
    return undefined;
  }
  return { deviceId: v.deviceId, ed25519: ed, x25519: x, ed25519B64u: v.ed25519, x25519B64u: v.x25519, keyId: keyIdOf(ed) };
}

/** A device's X25519 encryption key, stored as PKCS#8 PEM beside the reply key. */
export interface DeviceX25519Key {
  secret: Buffer;
  publicB64u: string;
  keyId: string;
}

function readX25519File(file: string): DeviceX25519Key {
  const mode = openKeyMode(file);
  if (mode) throw new E2eeError("bad-key", `${file}: the key file is readable by others (mode ${mode}); run: chmod 600 ${file}`);
  const pem = readFileSync(file, "utf8");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "x25519") throw new E2eeError("bad-key", `${file}: not an X25519 key`);
  const jwk = key.export({ format: "jwk" }) as { d?: string };
  if (!jwk.d) throw new E2eeError("bad-key", `${file}: X25519 key has no private part`);
  const secret = Buffer.from(jwk.d, "base64url");
  const pub = Buffer.from(x25519PublicOf(secret));
  return { secret, publicB64u: pub.toString("base64url"), keyId: keyIdOf(pub) };
}

export function loadOrCreateX25519KeyFile(file: string): DeviceX25519Key {
  if (existsSync(file)) return readX25519File(file);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const pem = generateKeyPairSync("x25519").privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const scratch = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(scratch, pem, { mode: 0o600 });
    try {
      linkSync(scratch, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return readX25519File(file);
      try {
        writeFileSync(file, pem, { flag: "wx", mode: 0o600 });
      } catch (second) {
        if ((second as NodeJS.ErrnoException).code === "EEXIST") return readX25519File(file);
        throw second;
      }
    }
  } finally {
    rmSync(scratch, { force: true });
  }
  try {
    chmodSync(file, 0o600);
  } catch {}
  return readX25519File(file);
}

/** Raw public key bytes of an Ed25519 PEM/caller key object. */
export function ed25519PublicRawOf(key: { publicKey: Buffer }): Buffer {
  return key.publicKey;
}

export interface RequestEnvelope {
  v: 1;
  kind: "req";
  deviceId: string;
  clientKeyId: string;
  epk: string;
  enc: string;
  ct: string;
  nonce: string;
  ts: number;
}

export interface ResponseEnvelope {
  v: 1;
  kind: "res";
  enc: string;
  ct: string;
}

export interface SealedRequestState {
  deviceId: string;
  clientKeyId: string;
  nonce: string;
  ts: number;
  /** Client ephemeral X25519 secret, kept in memory until the response opens. */
  ephemeralSecret: Buffer;
  envelope: RequestEnvelope;
  envelopeText: string;
}

function envelopeInfo(kind: "req" | "res", deviceId: string, clientKeyId: string, nonce: string, ts: number): Buffer {
  return Buffer.from(`${INFO_PREFIX}${kind}\n${deviceId}\n${clientKeyId}\n${nonce}\n${ts}`, "utf8");
}

function envelopeAad(kind: "req" | "res", deviceId: string, clientKeyId: string, nonce: string, ts: number, requestText: string): Buffer {
  const digest = createHash("sha256").update(requestText, "utf8").digest("hex");
  return Buffer.from(`${AAD_PREFIX}${kind}\n${deviceId}\n${clientKeyId}\n${nonce}\n${ts}\n${digest}`, "utf8");
}

export function newE2eeNonce(): string {
  return randomBytes(16).toString("base64url");
}

export interface SealRequestInput {
  deviceId: string;
  /** Device X25519 public key as raw 32 bytes or base64/base64url; must be 32 bytes. */
  deviceX25519: string | Buffer;
  clientKeyId: string;
  requestText: string;
  now?: number;
  nonce?: string;
  ephemeralSecret?: Uint8Array;
}

export function sealE2eeRequest(input: SealRequestInput): SealedRequestState {
  let devicePub: Buffer;
  if (typeof input.deviceX25519 === "string") {
    const raw = input.deviceX25519.replace(/-/g, "+").replace(/_/g, "/");
    devicePub = Buffer.from(raw, "base64");
  } else devicePub = input.deviceX25519;
  if (devicePub.length !== 32) throw new E2eeError("bad-key", "device X25519 public key must be 32 bytes");
  if (!input.requestText) throw new E2eeError("bad-request", "request body is empty");
  const nonce = input.nonce ?? newE2eeNonce();
  if (!B64URL.test(nonce) || nonce.length < 16) throw new E2eeError("bad-nonce", "nonce must be base64url");
  const ts = input.now ?? Date.now();
  if (!Number.isSafeInteger(ts) || ts <= 0) throw new E2eeError("bad-ts", "ts must be milliseconds");
  const ephemeral = input.ephemeralSecret ? { secret: Buffer.from(input.ephemeralSecret), public: Buffer.from(x25519PublicOf(input.ephemeralSecret)) } : generateX25519Pair();
  const enc = ephemeral.public.toString("base64url");
  const info = envelopeInfo("req", input.deviceId, input.clientKeyId, nonce, ts);
  const aad = envelopeAad("req", input.deviceId, input.clientKeyId, nonce, ts, "");
  const { enc: hpkeEnc, ct } = sealBase(devicePub, info, aad, Buffer.from(input.requestText, "utf8"));
  const envelope: RequestEnvelope = {
    v: 1,
    kind: "req",
    deviceId: input.deviceId,
    clientKeyId: input.clientKeyId,
    epk: enc,
    enc: hpkeEnc.toString("base64url"),
    ct: ct.toString("base64url"),
    nonce,
    ts,
  };
  const envelopeText = JSON.stringify(envelope);
  return { deviceId: input.deviceId, clientKeyId: input.clientKeyId, nonce, ts, ephemeralSecret: Buffer.from(ephemeral.secret), envelope, envelopeText };
}

export function parseRequestEnvelope(text: string): RequestEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new E2eeError("malformed", "E2EE envelope is not JSON");
  }
  const e = parsed as Partial<RequestEnvelope>;
  if (!e || e.v !== 1 || e.kind !== "req" || typeof e.deviceId !== "string" || typeof e.clientKeyId !== "string" || typeof e.epk !== "string" || typeof e.enc !== "string" || typeof e.ct !== "string" || typeof e.nonce !== "string" || typeof e.ts !== "number") {
    throw new E2eeError("malformed", "not a prime E2EE request envelope");
  }
  if (![e.epk, e.enc, e.ct].every((s) => B64URL.test(s!)) || !B64URL.test(e.nonce)) throw new E2eeError("malformed", "invalid base64url fields in E2EE envelope");
  if (Buffer.from(e.epk!, "base64url").length !== 32 || Buffer.from(e.enc!, "base64url").length !== 32) throw new E2eeError("malformed", "invalid E2EE key length");
  if (!Number.isSafeInteger(e.ts) || e.ts! <= 0) throw new E2eeError("malformed", "invalid E2EE timestamp");
  return e as RequestEnvelope;
}

/** Open a request envelope with the device's X25519 secret. */
export function openE2eeRequest(envelopeText: string, deviceSecret: Uint8Array, expectedDeviceId?: string): { requestText: string; envelope: RequestEnvelope; epk: Buffer } {
  const envelope = parseRequestEnvelope(envelopeText);
  if (expectedDeviceId && envelope.deviceId !== expectedDeviceId) throw new E2eeError("wrong-device", "envelope is for another device");
  const info = envelopeInfo("req", envelope.deviceId, envelope.clientKeyId, envelope.nonce, envelope.ts);
  const aad = envelopeAad("req", envelope.deviceId, envelope.clientKeyId, envelope.nonce, envelope.ts, "");
  let plaintext: Buffer;
  try {
    plaintext = openBase(Buffer.from(envelope.enc, "base64url"), deviceSecret, info, aad, Buffer.from(envelope.ct, "base64url"));
  } catch {
    throw new E2eeError("bad-envelope", "the E2EE request does not open for this device");
  }
  return { requestText: plaintext.toString("utf8"), envelope, epk: Buffer.from(envelope.epk, "base64url") };
}

export function sealE2eeResponse(requestEnvelopeText: string, epk: string | Buffer, responseText: string): { envelope: ResponseEnvelope; envelopeText: string } {
  const request = parseRequestEnvelope(requestEnvelopeText);
  const epkBuf = typeof epk === "string" ? Buffer.from(epk, "base64url") : epk;
  if (epkBuf.length !== 32) throw new E2eeError("bad-key", "client ephemeral key must be 32 bytes");
  const info = envelopeInfo("res", request.deviceId, request.clientKeyId, request.nonce, request.ts);
  const aad = envelopeAad("res", request.deviceId, request.clientKeyId, request.nonce, request.ts, requestEnvelopeText);
  const { enc, ct } = sealBase(epkBuf, info, aad, Buffer.from(responseText, "utf8"));
  const envelope: ResponseEnvelope = { v: 1, kind: "res", enc: enc.toString("base64url"), ct: ct.toString("base64url") };
  return { envelope, envelopeText: JSON.stringify(envelope) };
}

export function openE2eeResponse(state: Pick<SealedRequestState, "deviceId" | "clientKeyId" | "nonce" | "ts" | "ephemeralSecret" | "envelopeText">, responseEnvelopeText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseEnvelopeText);
  } catch {
    throw new E2eeError("malformed", "E2EE response is not JSON");
  }
  const e = parsed as Partial<ResponseEnvelope>;
  if (!e || e.v !== 1 || e.kind !== "res" || typeof e.enc !== "string" || typeof e.ct !== "string" || !B64URL.test(e.enc) || !B64URL.test(e.ct)) {
    throw new E2eeError("malformed", "not a prime E2EE response envelope");
  }
  const info = envelopeInfo("res", state.deviceId, state.clientKeyId, state.nonce, state.ts);
  const aad = envelopeAad("res", state.deviceId, state.clientKeyId, state.nonce, state.ts, state.envelopeText);
  try {
    const plain = openBase(Buffer.from(e.enc, "base64url"), state.ephemeralSecret, info, aad, Buffer.from(e.ct, "base64url"));
    return plain.toString("utf8");
  } catch {
    throw new E2eeError("bad-envelope", "the E2EE response does not open for this request");
  }
}

/**
 * Fetch and verify a device's published identity bundle, pinning its Ed25519
 * reply key (TOFU or an existing / --expect-key pin) so a gateway cannot swap
 * in its own X25519 key.
 */
export async function fetchVerifiedDeviceIdentity(gateway: string, deviceId: string): Promise<DeviceIdentity & { x25519B64u: string; ed25519B64u: string; keyId: string }> {
  const res = await fetch(`${gateway.replace(/\/+$/, "")}/device/${encodeURIComponent(deviceId)}/identity`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new E2eeError("identity-unavailable", `device ${deviceId} has no E2EE identity (HTTP ${res.status})`);
  const body = (await res.json().catch(() => ({}))) as { identity?: unknown };
  const verified = verifyDeviceIdentity(body.identity);
  if (!verified) throw new E2eeError("bad-identity", `device ${deviceId}'s E2EE identity signature does not verify`);
  if (verified.deviceId !== deviceId) throw new E2eeError("wrong-device", `device ${deviceId} published an identity for ${verified.deviceId}`);
  let pinned: string | undefined;
  try {
    pinned = pinnedDeviceKey(gateway, deviceId);
  } catch (err) {
    throw new E2eeError("pins-unreadable", `cannot read device key pins: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (pinned !== undefined) {
    const raw = Buffer.from(pinned, "base64");
    if (keyIdOf(raw) !== verified.keyId) throw new E2eeError("key-changed", `device ${deviceId}'s E2EE identity key differs from the pinned reply key`);
  }
  let verdict: ReturnType<typeof checkDeviceKey>;
  try {
    verdict = checkDeviceKey(gateway, deviceId, verified.ed25519);
  } catch (err) {
    throw new E2eeError("pins-unreadable", `cannot pin device key: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (verdict === "changed" || verdict === "unexpected") throw new E2eeError("key-changed", `device ${deviceId}'s E2EE identity key is not the pinned key`);
  return { ...(body.identity as DeviceIdentity), x25519B64u: verified.x25519B64u, ed25519B64u: verified.ed25519B64u, keyId: verified.keyId };
}

export { createPublicKey, parsePublicKey, rawPublicKey, keyIdOf };
