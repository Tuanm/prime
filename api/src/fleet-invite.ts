/**
 * The held forms of an invite and of a claim, and the proof that gets a device registered for a fleet.
 *
 * In chain mode an invite and its claim are entries of the roster (fleet-roster.ts). In held mode the owner's machine keeps the invite in
 * a record of its own and the joiner's claim waits at the gateway until the owner signs an ordinary `add`. The held forms have other tags
 * and another number of places than an entry (9 and 10, an entry has 13), so none of them can be appended to a chain by anyone: the shape
 * check of an entry refuses them by tag, and the gateway refuses a pub that is both a chain invite and a held one.
 *
 *   held invite   ["prime-invite-held-v1", fleet, incarnation, invitePub, role, expMs, label|null, createdAt, gate]   signed by the owner key
 *   held claim    ["prime-claim-held-v1", fleet, incarnation, invitePub, device|null, xpub|null, spub, role, at, label|null]   signed by the invite
 *                 key, and a `pop` (the proof of possession of the claim's own key, the same as a chain claim's) beside it
 *
 * Both signatures are Ed25519 over utf8(JSON.stringify(form)), base64url of the raw 64 bytes. The gateway keeps no secret and holds no key
 * that can make either: it checks them.
 */

import { RosterRefusal, type PopFields, fromB64url, verifyBytes, verifyPop } from "./fleet-roster";

export const HELD_INVITE_TAG = "prime-invite-held-v1";
export const HELD_CLAIM_TAG = "prime-claim-held-v1";

export type HeldGate = "auto" | "approve";
export type HeldRole = "member" | "viewer" | "caller";

/** ["prime-invite-held-v1", fleet, incarnation, invitePub, role, expMs, label|null, createdAt, gate] */
export type HeldInviteForm = [tag: string, fleet: string, incarnation: string, invitePub: string, role: HeldRole, expMs: number, label: string | null, createdAt: number, gate: HeldGate];
/** ["prime-claim-held-v1", fleet, incarnation, invitePub, device|null, xpub|null, spub, role, at, label|null] */
export type HeldClaimForm = [tag: string, fleet: string, incarnation: string, invitePub: string, device: string | null, xpub: string | null, spub: string, role: HeldRole, at: number, label: string | null];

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

const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64 = /^[A-Za-z0-9_-]{86}$/;
const TOKEN_RE = /^[A-Za-z0-9._~:+=/-]{1,128}$/;
const XPUB_RE = /^[A-Za-z0-9+/]{43}=$/;
const LABEL_RE = /^[A-Za-z0-9._-]{0,60}$/;
const roleOk = (r: unknown): r is HeldRole => r === "member" || r === "viewer" || r === "caller";
const intOk = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const bad = (message: string, code: string): RosterRefusal => new RosterRefusal(message, 400, { code });

const formBytes = (form: readonly unknown[]): Uint8Array => new TextEncoder().encode(JSON.stringify(form));

/** A held invite from a request: both parts of the right form (not that the signature is right: `heldInviteSigned`). */
export function parseHeldInvite(value: unknown): HeldInvite {
  const v = value as { form?: unknown; sig?: unknown } | null;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad("a held invite is {form, sig}", "held-invite-shape");
  const f = v.form;
  if (!Array.isArray(f) || f.length !== 9 || f[0] !== HELD_INVITE_TAG) throw bad("a held invite has 9 places and begins with " + HELD_INVITE_TAG, "held-invite-shape");
  if (typeof f[1] !== "string" || !TOKEN_RE.test(f[1]) || typeof f[2] !== "string" || !TOKEN_RE.test(f[2])) throw bad("the fleet and incarnation of a held invite are names", "held-invite-shape");
  if (typeof f[3] !== "string" || !B64URL_32.test(f[3])) throw bad("the invite key of a held invite is a key (base64url of 32 bytes)", "held-invite-shape");
  if (!roleOk(f[4])) throw bad("a held invite is for the role member, viewer or caller", "held-invite-shape");
  if (!intOk(f[5]) || !intOk(f[7])) throw bad("the times of a held invite are milliseconds", "held-invite-shape");
  if (f[6] !== null && (typeof f[6] !== "string" || !LABEL_RE.test(f[6]))) throw bad("the label of a held invite is up to 60 letters, digits, . _ -", "held-invite-shape");
  if (f[8] !== "auto" && f[8] !== "approve") throw bad("the gate of a held invite is auto or approve", "held-invite-shape");
  if (typeof v.sig !== "string" || !B64URL_64.test(v.sig)) throw bad("a signature is base64url of 64 bytes", "held-invite-shape");
  return { form: f as HeldInviteForm, sig: v.sig };
}

/** Whether the owner key `ownerPub` signed this held invite. */
export const heldInviteSigned = (h: HeldInvite, ownerPub: string): Promise<boolean> => verifyBytes(formBytes(h.form), h.sig, ownerPub);

/** A held claim from a request: the form of it (not that the signatures are right: `heldClaimSigned`). */
export function parseHeldClaim(value: unknown): HeldClaim {
  const v = value as { form?: unknown; sig?: unknown; pop?: unknown } | null;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw bad("a held claim is {form, sig, pop}", "held-claim-shape");
  const f = v.form;
  if (!Array.isArray(f) || f.length !== 10 || f[0] !== HELD_CLAIM_TAG) throw bad("a held claim has 10 places and begins with " + HELD_CLAIM_TAG, "held-claim-shape");
  if (typeof f[1] !== "string" || !TOKEN_RE.test(f[1]) || typeof f[2] !== "string" || !TOKEN_RE.test(f[2])) throw bad("the fleet and incarnation of a held claim are names", "held-claim-shape");
  if (typeof f[3] !== "string" || !B64URL_32.test(f[3]) || typeof f[6] !== "string" || !B64URL_32.test(f[6])) throw bad("the keys of a held claim are keys (base64url of 32 bytes)", "held-claim-shape");
  if (!roleOk(f[7])) throw bad("a held claim is for the role member, viewer or caller", "held-claim-shape");
  if (f[7] === "caller") {
    if (f[4] !== null || f[5] !== null) throw bad("the held claim of a caller names no device and no key (xpub)", "held-claim-shape");
  } else if (typeof f[4] !== "string" || !TOKEN_RE.test(f[4]) || typeof f[5] !== "string" || !XPUB_RE.test(f[5])) {
    throw bad("the held claim of a member or viewer names a device and a key (xpub)", "held-claim-shape");
  }
  if (!intOk(f[8])) throw bad("the time of a held claim is milliseconds", "held-claim-shape");
  if (f[9] !== null && (typeof f[9] !== "string" || !LABEL_RE.test(f[9]))) throw bad("the label of a held claim is up to 60 letters, digits, . _ -", "held-claim-shape");
  if (typeof v.sig !== "string" || !B64URL_64.test(v.sig) || typeof v.pop !== "string" || !B64URL_64.test(v.pop)) throw bad("a signature and a proof are base64url of 64 bytes", "held-claim-shape");
  return { form: f as HeldClaimForm, sig: v.sig, pop: v.pop };
}

/** The fields the pop of a held claim covers (the form's, but for its time). */
export function popFieldsOfHeld(c: HeldClaim): PopFields {
  const [, fleet, incarnation, invitePub, device, xpub, spub, role, , label] = c.form;
  return { fleet, incarnation, invitePub, device, xpub, spub, role, label };
}

/** Whether the held claim is signed by the invite key it names, and its pop by the key it adds. */
export async function heldClaimSigned(c: HeldClaim): Promise<{ sig: boolean; pop: boolean }> {
  const [sig, pop] = await Promise.all([verifyBytes(formBytes(c.form), c.sig, c.form[3]), verifyPop(popFieldsOfHeld(c), c.pop, c.form[6])]);
  return { sig, pop };
}

// ---- the registration proof --------------------------------------------------------------------------

/** What the invite key signs to have an anonymous device registered for a fleet (the gateway exempts it from its usual limit): `["prime-invite-register-v1", fleet, invitePub, ts]`. */
export const registerProofBytes = (fleet: string, invitePub: string, ts: number): Uint8Array => formBytes(["prime-invite-register-v1", fleet, invitePub, ts]);

/** Whether `proof` is the invite key's signature over the registration proof of this fleet and time. */
export function registerProofHolds(fleet: string, invitePub: string, ts: number, proof: string): Promise<boolean> {
  if (!B64URL_32.test(invitePub) || fromB64url(proof, 64) === null) return Promise.resolve(false);
  return verifyBytes(registerProofBytes(fleet, invitePub, ts), proof, invitePub);
}

// ---- the revocation of a device ----------------------------------------------------------------------

/**
 * What the owner key signs to have a device of its fleet revoked at the gateway (its token stops working): `["prime-revoke-device-v1", fleet,
 * deviceId, ts]`. A fleet whose roster the owner key signs takes a revocation only on it: the owner device's token alone is not enough.
 */
export const revokeDeviceBytes = (fleet: string, deviceId: string, ts: number): Uint8Array => formBytes(["prime-revoke-device-v1", fleet, deviceId, ts]);

/** Whether `sig` is the signature of the owner key `ownerPub` over the revocation of this device from this fleet at this time. */
export function revokeDeviceHolds(fleet: string, deviceId: string, ts: number, sig: string, ownerPub: string): Promise<boolean> {
  if (!B64URL_32.test(ownerPub) || fromB64url(sig, 64) === null) return Promise.resolve(false);
  return verifyBytes(revokeDeviceBytes(fleet, deviceId, ts), sig, ownerPub);
}
