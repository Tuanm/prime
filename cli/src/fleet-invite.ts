// Invites a fleet's owner signs, and the claims that use them.
//
// A code is `pf1.<fleet>.<S>~<FP>`: S is 16 random bytes the operator's machine makes and prints once (base32), FP is the fingerprint of the
// fleet's genesis owner key. S makes a key that nobody else can make (`deriveInviteKey`); its public half is what the owner signs into the
// roster as an invite. Whoever holds S can sign ONE claim with it that names the keys of the machine that joins; every member, the gateway
// and the witness check claim -> invite -> owner, and the gateway never holds S, so it cannot make an admission.
//
// There are two ways a claim reaches the fleet. In chain mode the invite and the claim are entries of the roster (fleet-roster.ts holds the
// rules). In held mode the owner's machine keeps the invite in a record of its own and the joiner's claim waits there until the owner signs
// an ordinary `add`: the held invite and the held claim have forms of their own, with their own tags and another number of places, so that
// none of them can ever be appended to a chain by anyone (`checkEntryShape` refuses them by tag).
//
// What is signed, and by whom:
//   invite entry, held invite   the owner key
//   claim entry, held claim     the invite key (made from S, held by the joiner for seconds)
//   proof of possession (pop)   the claim's own key (a member's signing key, or a caller's key), over `popBytes`
//   registration proof          the invite key, to get an anonymous device registered for this fleet (`registerProofBytes`)

import { createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

import { publicKeyFromRaw, rawPublicKey } from "./caller-key.ts";
import {
  isFingerprint,
  makeEntry,
  normalizeFingerprint,
  ownerFingerprint,
  popBytes,
  signEntry,
  type InviteInfo,
  type OwnerKey,
  type PopFields,
  type RosterEntry,
  type SignedEntry,
  type VerifiedRoster,
} from "./fleet-roster.ts";

/** A code, a held form or a claim that is not what it must be: `code` names the rule. */
export class InviteError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const b64u = (bytes: Buffer): string => bytes.toString("base64url");
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64 = /^[A-Za-z0-9_-]{86}$/;

// ---- Ed25519 from a seed ---------------------------------------------------------------------------

/** PKCS#8 of an Ed25519 private key is this prefix and the 32-byte seed (RFC 8032, section 5.1.5): node and Bun read it as it is. */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** The Ed25519 key a 32-byte seed makes (RFC 8032): the private key as PEM, so that `signEntry` signs with it, and the public key. */
export function ed25519FromSeed(seed: Buffer): OwnerKey {
  if (seed.length !== 32) throw new InviteError("an Ed25519 seed is 32 bytes", "seed-length");
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  return { privateKeyPem: key.export({ type: "pkcs8", format: "pem" }).toString(), publicKey: b64u(rawPublicKey(createPublicKey(key))) };
}

// ---- base32 ----------------------------------------------------------------------------------------

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 without padding. */
export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/** The bytes of a base32 text of `bytes` bytes; the bits after them are zero (one text for one value), or it is refused. */
export function base32Decode(text: string, bytes: number): Buffer {
  const chars = Math.ceil((bytes * 8) / 5);
  if (text.length !== chars || !/^[A-Z2-7]+$/.test(text)) throw new InviteError("the secret of a code is " + chars + " letters and digits (A-Z, 2-7)", "code-secret");
  const out = Buffer.alloc(bytes);
  let bits = 0;
  let acc = 0;
  let at = 0;
  for (const ch of text) {
    acc = (acc << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out[at++] = (acc >> (bits - 8)) & 255;
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) throw new InviteError("the secret of a code is not canonical (its last bits are not zero): it was mistyped or altered", "code-noncanonical");
  return out;
}

// ---- the code --------------------------------------------------------------------------------------

export const CODE_PREFIX = "pf1";
const SECRET_BYTES = 16;
/** What a gateway's fleet id looks like: no dot, which is what lets the code be split. */
const FLEET_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface InviteCode {
  fleet: string;
  /** S: 16 bytes. */
  secret: Buffer;
  /** The genesis owner's fingerprint: 26 upper-case letters and digits, no dashes. */
  ownerFp: string;
}

/** A new secret. */
export function newSecret(): Buffer {
  return randomBytes(SECRET_BYTES);
}

export function formatInviteCode(c: InviteCode): string {
  return CODE_PREFIX + "." + c.fleet + "." + base32Encode(c.secret) + "~" + normalizeFingerprint(c.ownerFp);
}

/** The parts of a code as it is typed or pasted (spaces and a line end around it are ignored); anything that is not one is refused, with the rule. */
export function parseInviteCodeV1(text: string): InviteCode {
  const trimmed = text.trim();
  const tilde = trimmed.lastIndexOf("~");
  if (tilde < 0) throw new InviteError("this invite code has no owner key fingerprint after a ~", "code-no-fp");
  const fp = trimmed.slice(tilde + 1);
  if (!isFingerprint(fp)) throw new InviteError("the part of the code after \"~\" is not an owner key fingerprint (26 letters and digits)", "code-fp");
  const parts = trimmed.slice(0, tilde).split(".");
  if (parts.length !== 3 || parts[0] !== CODE_PREFIX) throw new InviteError("an invite code is pf1.<fleet>.<secret>~<fingerprint>", "code-form");
  const fleet = parts[1]!;
  if (!FLEET_ID.test(fleet)) throw new InviteError("the fleet in the code is not a fleet's name", "code-fleet");
  return { fleet, secret: base32Decode(parts[2]!.toUpperCase(), SECRET_BYTES), ownerFp: normalizeFingerprint(fp) };
}

const HKDF_SALT = Buffer.from("prime-fleet-invite-v1", "utf8");

/**
 * The key a code makes: Ed25519 from the seed HKDF-SHA256 gives (ikm S, salt "prime-fleet-invite-v1", info fleet + "\n" + FP). Only what the
 * code holds goes in, so a joiner can name the public key before it has a device or has read the roster; the incarnation is bound by the
 * owner's signature on the invite.
 */
export function deriveInviteKey(c: InviteCode): OwnerKey {
  const seed = Buffer.from(hkdfSync("sha256", c.secret, HKDF_SALT, Buffer.from(c.fleet + "\n" + normalizeFingerprint(c.ownerFp), "utf8"), 32));
  return ed25519FromSeed(seed);
}

// ---- entries of a chain ----------------------------------------------------------------------------

/** Where in a chain an entry goes. */
export interface Position {
  fleet: string;
  incarnation: string;
  n: number;
  prevHash: string | null;
}

const sign = (entry: RosterEntry, key: OwnerKey): SignedEntry => ({ entry, sig: signEntry(entry, key.privateKeyPem) });

/** The positions after a chain: the next entry's. */
export function positionAfter(v: VerifiedRoster): Position {
  return { fleet: v.fleet, incarnation: v.incarnation, n: v.head.n + 1, prevHash: v.head.hash };
}

export interface InviteFields {
  at: number;
  role: "member" | "viewer" | "caller";
  /** The invite key (public). */
  invitePub: string;
  /** When it ends (ms): after `at`, at most an hour. */
  expMs: number;
  /** The head sequence the owner read; null for a caller. */
  seqAt: number | null;
  /** The https origin of the witness a joiner posts to. */
  witness?: string;
}

/** The owner's invite: an entry of the chain. */
export function signInvite(owner: OwnerKey, pos: Position, f: InviteFields): SignedEntry {
  return sign(
    makeEntry({ ...pos, at: f.at, op: "invite", spub: f.invitePub, role: f.role, seqAt: f.seqAt, extra: "inv1:" + f.expMs + (f.witness !== undefined ? ";" + f.witness : "") }),
    owner,
  );
}

/** The owner's withdrawal of an invite nobody has used. */
export function signUninvite(owner: OwnerKey, pos: Position, f: { at: number; invitePub: string }): SignedEntry {
  return sign(makeEntry({ ...pos, at: f.at, op: "uninvite", spub: f.invitePub }), owner);
}

export interface ClaimFields {
  at: number;
  invitePub: string;
  role: "member" | "viewer" | "caller";
  /** The machine that joins (null for a caller), its X25519 key (base64, as the roster holds it; null for a caller), and the sequence it is a member from. */
  device: string | null;
  xpub: string | null;
  seqAt: number | null;
  /** The key the claim adds: a member's signing key, or a caller's key. Its private half signs the proof of possession. */
  key: OwnerKey;
  /** A caller's label. */
  label?: string;
}

/** The pop of a claim: what the claim's own key signs. */
function popOf(pos: Position, f: ClaimFields): string {
  const fields: PopFields = { fleet: pos.fleet, incarnation: pos.incarnation, invitePub: f.invitePub, device: f.device, xpub: f.xpub, spub: f.key.publicKey, role: f.role, label: f.role === "caller" ? (f.label ?? null) : null };
  return b64u(cryptoSign(null, popBytes(fields), createPrivateKey(f.key.privateKeyPem)));
}

/** The joiner's claim: an entry of the chain, signed by the invite key. */
export function signChainClaim(inviteKey: OwnerKey, pos: Position, f: ClaimFields): SignedEntry {
  const label = f.role === "caller" && f.label !== undefined ? ":" + f.label : "";
  return sign(
    makeEntry({ ...pos, at: f.at, op: "claim", device: f.device, xpub: f.xpub, spub: f.key.publicKey, role: f.role, seqAt: f.seqAt, extra: "c1:" + f.invitePub + ":" + popOf(pos, f) + label }),
    inviteKey,
  );
}

/** How far from its own clock a joiner takes the gateway's. */
export const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The time a claim is dated: the gateway's clock when it said one (a machine whose clock is fast would be refused), but never before what
 * the chain already holds, and after the invite. Refused (with the window) when that is past the invite's end.
 */
export function pickClaimAt(f: { now: number; gatewayNow?: number; maxAt: number; invite: Pick<InviteInfo, "at" | "exp"> }): number {
  // A gateway's clock that is far from this machine's is not taken: a claim dated ahead moves the time of the whole fleet's roster forward and ends
  // the invites that end sooner.
  const clock = f.gatewayNow === undefined ? f.now : Math.min(Math.max(f.gatewayNow, f.now - CLOCK_SKEW_MS), f.now + CLOCK_SKEW_MS);
  const at = Math.max(clock, f.maxAt, f.invite.at + 1);
  if (at > f.invite.exp) throw new InviteError("this invite ended at " + f.invite.exp + " (it was " + at + " by the time this claim could be dated)", "claim-window-closed");
  return at;
}

// ---- held forms ------------------------------------------------------------------------------------

export const HELD_INVITE_TAG = "prime-invite-held-v1";
export const HELD_CLAIM_TAG = "prime-claim-held-v1";

/** ["prime-invite-held-v1", fleet, incarnation, invitePub, role, expMs, label|null, createdAt, gate] */
export type HeldInviteForm = [tag: string, fleet: string, incarnation: string, invitePub: string, role: string, expMs: number, label: string | null, createdAt: number, gate: "auto" | "approve"];
/** ["prime-claim-held-v1", fleet, incarnation, invitePub, device|null, xpub|null, spub, role, at, label|null] */
export type HeldClaimForm = [tag: string, fleet: string, incarnation: string, invitePub: string, device: string | null, xpub: string | null, spub: string, role: string, at: number, label: string | null];

export interface HeldInvite {
  form: HeldInviteForm;
  /** The owner's signature (base64url of 64 bytes) over the JSON of the form. */
  sig: string;
}
export interface HeldClaim {
  form: HeldClaimForm;
  /** The invite key's signature over the JSON of the form. */
  sig: string;
  /** The claim key's proof of possession (see `popBytes`). */
  pop: string;
}

const formBytes = (form: readonly unknown[]): Buffer => Buffer.from(JSON.stringify(form), "utf8");
const verifyUnder = (form: readonly unknown[], sig: string, pub: string): boolean => {
  if (!B64URL_32.test(pub) || !B64URL_64.test(sig)) return false;
  try {
    return cryptoVerify(null, formBytes(form), publicKeyFromRaw(Buffer.from(pub, "base64url")), Buffer.from(sig, "base64url"));
  } catch {
    return false;
  }
};

const TOKEN_RE = /^[A-Za-z0-9._~:+=/-]{1,128}$/;
const XPUB_RE = /^[A-Za-z0-9+/]{43}=$/;
const LABEL_RE = /^[A-Za-z0-9._-]{0,60}$/;
const roleOk = (r: unknown): boolean => r === "member" || r === "viewer" || r === "caller";
const intOk = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A held invite from a gateway or a file: both parts of the right form (not that the signature is right: `verifyHeldInvite`). */
export function checkHeldInvite(value: unknown): HeldInvite {
  const v = value as { form?: unknown; sig?: unknown } | null;
  if (typeof v !== "object" || v === null) throw new InviteError("a held invite is {form, sig}", "held-invite-shape");
  const f = v.form;
  if (!Array.isArray(f) || f.length !== 9 || f[0] !== HELD_INVITE_TAG) throw new InviteError("a held invite has 9 places and begins with " + HELD_INVITE_TAG, "held-invite-shape");
  if (typeof f[1] !== "string" || !TOKEN_RE.test(f[1]) || typeof f[2] !== "string" || !TOKEN_RE.test(f[2])) throw new InviteError("the fleet and incarnation of a held invite are names", "held-invite-shape");
  if (typeof f[3] !== "string" || !B64URL_32.test(f[3])) throw new InviteError("the invite key of a held invite is a key (base64url of 32 bytes)", "held-invite-shape");
  if (!roleOk(f[4])) throw new InviteError("a held invite is for the role member, viewer or caller", "held-invite-shape");
  if (!intOk(f[5]) || !intOk(f[7])) throw new InviteError("the times of a held invite are milliseconds", "held-invite-shape");
  if (f[6] !== null && (typeof f[6] !== "string" || !LABEL_RE.test(f[6]))) throw new InviteError("the label of a held invite is up to 60 letters, digits, . _ -", "held-invite-shape");
  if (f[8] !== "auto" && f[8] !== "approve") throw new InviteError("the gate of a held invite is auto or approve", "held-invite-shape");
  if (typeof v.sig !== "string" || !B64URL_64.test(v.sig)) throw new InviteError("a signature is base64url of 64 bytes", "held-invite-shape");
  return { form: f as HeldInviteForm, sig: v.sig };
}

export function signHeldInvite(owner: OwnerKey, f: { fleet: string; incarnation: string; invitePub: string; role: "member" | "viewer" | "caller"; expMs: number; label?: string | null; createdAt: number; gate: "auto" | "approve" }): HeldInvite {
  const form: HeldInviteForm = [HELD_INVITE_TAG, f.fleet, f.incarnation, f.invitePub, f.role, f.expMs, f.label ?? null, f.createdAt, f.gate];
  return checkHeldInvite({ form, sig: b64u(cryptoSign(null, formBytes(form), createPrivateKey(owner.privateKeyPem))) });
}

/** Whether the owner key `ownerPub` signed this held invite. */
export function verifyHeldInvite(h: HeldInvite, ownerPub: string): boolean {
  return verifyUnder(h.form, h.sig, ownerPub);
}

/** A held claim from a gateway: the form of it (not that the signatures are right: `verifyHeldClaim`). */
export function checkHeldClaim(value: unknown): HeldClaim {
  const v = value as { form?: unknown; sig?: unknown; pop?: unknown } | null;
  if (typeof v !== "object" || v === null) throw new InviteError("a held claim is {form, sig, pop}", "held-claim-shape");
  const f = v.form;
  if (!Array.isArray(f) || f.length !== 10 || f[0] !== HELD_CLAIM_TAG) throw new InviteError("a held claim has 10 places and begins with " + HELD_CLAIM_TAG, "held-claim-shape");
  if (typeof f[1] !== "string" || !TOKEN_RE.test(f[1]) || typeof f[2] !== "string" || !TOKEN_RE.test(f[2])) throw new InviteError("the fleet and incarnation of a held claim are names", "held-claim-shape");
  if (typeof f[3] !== "string" || !B64URL_32.test(f[3]) || typeof f[6] !== "string" || !B64URL_32.test(f[6])) throw new InviteError("the keys of a held claim are keys (base64url of 32 bytes)", "held-claim-shape");
  if (!roleOk(f[7])) throw new InviteError("a held claim is for the role member, viewer or caller", "held-claim-shape");
  if (f[7] === "caller") {
    if (f[4] !== null || f[5] !== null) throw new InviteError("the held claim of a caller names no device and no key (xpub)", "held-claim-shape");
  } else if (typeof f[4] !== "string" || !TOKEN_RE.test(f[4]) || typeof f[5] !== "string" || !XPUB_RE.test(f[5])) {
    throw new InviteError("the held claim of a member or viewer names a device and a key (xpub)", "held-claim-shape");
  }
  if (!intOk(f[8])) throw new InviteError("the time of a held claim is milliseconds", "held-claim-shape");
  if (f[9] !== null && (typeof f[9] !== "string" || !LABEL_RE.test(f[9]))) throw new InviteError("the label of a held claim is up to 60 letters, digits, . _ -", "held-claim-shape");
  if (typeof v.sig !== "string" || !B64URL_64.test(v.sig) || typeof v.pop !== "string" || !B64URL_64.test(v.pop)) throw new InviteError("a signature and a proof are base64url of 64 bytes", "held-claim-shape");
  return { form: f as HeldClaimForm, sig: v.sig, pop: v.pop };
}

/** The fields the pop of a held claim covers (the form's, but for its time). */
export function popFieldsOfHeld(c: HeldClaim): PopFields {
  const [, fleet, incarnation, invitePub, device, xpub, spub, role, , label] = c.form;
  return { fleet, incarnation, invitePub, device, xpub, spub, role, label };
}

export function signHeldClaim(inviteKey: OwnerKey, f: { fleet: string; incarnation: string; invitePub: string; device: string | null; xpub: string | null; role: "member" | "viewer" | "caller"; at: number; label?: string | null; key: OwnerKey }): HeldClaim {
  const form: HeldClaimForm = [HELD_CLAIM_TAG, f.fleet, f.incarnation, f.invitePub, f.device, f.xpub, f.key.publicKey, f.role, f.at, f.label ?? null];
  const pop = b64u(cryptoSign(null, popBytes(popFieldsOfHeld({ form, sig: "", pop: "" })), createPrivateKey(f.key.privateKeyPem)));
  return checkHeldClaim({ form, sig: b64u(cryptoSign(null, formBytes(form), createPrivateKey(inviteKey.privateKeyPem))), pop });
}

/** Whether the held claim is signed by the invite key it names, and its pop by the key it adds. */
export function verifyHeldClaim(c: HeldClaim): { sig: boolean; pop: boolean } {
  const pop = (() => {
    const fields = popFieldsOfHeld(c);
    if (!B64URL_32.test(fields.spub) || !B64URL_64.test(c.pop)) return false;
    try {
      return cryptoVerify(null, popBytes(fields), publicKeyFromRaw(Buffer.from(fields.spub, "base64url")), Buffer.from(c.pop, "base64url"));
    } catch {
      return false;
    }
  })();
  return { sig: verifyUnder(c.form, c.sig, c.form[3]), pop };
}

// ---- what a member checks of the code it joined with (M1) ---------------------------------------------

/**
 * The invite a code names, in the chain a joiner read: the chain must hold an invite made with the key this code derives (so a gateway that
 * shows another chain, for another fleet or owner, has nothing to show). `v` was verified against the fingerprint of the code.
 */
export function inviteInChain(v: VerifiedRoster, code: InviteCode): InviteInfo {
  const pub = deriveInviteKey(code).publicKey;
  const inv = v.invites.get(pub);
  if (inv === undefined) throw new InviteError("the fleet's roster holds no invite made by this code", "m1-no-invite");
  return inv;
}

/** The held invite a code names: signed by the chain's current owner, for this fleet, and carrying the key the code derives. */
export function heldInviteForCode(v: VerifiedRoster, code: InviteCode, held: unknown): HeldInvite {
  const h = checkHeldInvite(held);
  const pub = deriveInviteKey(code).publicKey;
  if (h.form[1] !== v.fleet || h.form[2] !== v.incarnation) throw new InviteError("this held invite is of another fleet or incarnation", "m1-held-fleet");
  if (h.form[3] !== pub) throw new InviteError("this held invite does not carry the key this code derives", "m1-held-key");
  if (!verifyHeldInvite(h, v.owner)) throw new InviteError("this held invite is not signed by the fleet's owner key", "m1-held-sig");
  return h;
}

/** After a joiner's claim was answered: the chain's entry `n` must be this machine's own claim (its device, and the invite it used). */
export function confirmOwnClaim(v: VerifiedRoster, f: { invitePub: string; device: string | null }): number {
  const inv = v.invites.get(f.invitePub);
  const by = inv?.claimedBy;
  if (inv === undefined || by === undefined) throw new InviteError("the fleet's roster does not hold this machine's claim", "claim-missing");
  if (by.device !== f.device) throw new InviteError("the invite was used by " + (by.device ?? "a caller key") + " (entry " + by.n + "), not by this machine", "invite-used-by-other");
  return by.n;
}

// ---- the registration proof --------------------------------------------------------------------------

/** What the invite key signs to have an anonymous device registered for a fleet (the gateway exempts it from its usual limit): `["prime-invite-register-v1", fleet, invitePub, ts]`. */
export function registerProofBytes(fleet: string, invitePub: string, ts: number): Buffer {
  return formBytes(["prime-invite-register-v1", fleet, invitePub, ts]);
}

export function signRegisterProof(inviteKey: OwnerKey, fleet: string, ts: number): string {
  return b64u(cryptoSign(null, registerProofBytes(fleet, inviteKey.publicKey, ts), createPrivateKey(inviteKey.privateKeyPem)));
}

export function verifyRegisterProof(fleet: string, invitePub: string, ts: number, proof: string): boolean {
  if (!B64URL_32.test(invitePub) || !B64URL_64.test(proof)) return false;
  try {
    return cryptoVerify(null, registerProofBytes(fleet, invitePub, ts), publicKeyFromRaw(Buffer.from(invitePub, "base64url")), Buffer.from(proof, "base64url"));
  } catch {
    return false;
  }
}

/** The fingerprint a code carries for an owner key (as the chain's genesis names it). */
export const codeFingerprint = (genesisOwnerPub: string): string => normalizeFingerprint(ownerFingerprint(genesisOwnerPub));

// ---- the revocation of a device ----------------------------------------------------------------------

/** What the owner key signs to have a device of its fleet revoked at the gateway: `["prime-revoke-device-v1", fleet, deviceId, ts]` (the gateway checks the same bytes). */
export function revokeDeviceBytes(fleet: string, deviceId: string, ts: number): Buffer {
  return formBytes(["prime-revoke-device-v1", fleet, deviceId, ts]);
}

export function signRevokeDevice(ownerKey: OwnerKey, fleet: string, deviceId: string, ts: number): string {
  return b64u(cryptoSign(null, revokeDeviceBytes(fleet, deviceId, ts), createPrivateKey(ownerKey.privateKeyPem)));
}
