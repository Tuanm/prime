// The owner-signed, hash-chained roster of a fleet: who its members are, with which keys, since
// which snapshot, written by the fleet's owner and checked by every member.
//
// The gateway keeps the roster and cannot be trusted with it: left to itself it could add a key of its
// own, so that the primary seals the next snapshot for it, or swap a member's key. So the changes are
// entries signed by an Ed25519 key the operator holds (the owner key), chained by hash from a genesis
// entry that names that key. A member pins the key's fingerprint when it joins, checks the whole chain
// from the genesis, and accepts a sender only for the snapshots the chain says it was a member for.
//
// The forms are fixed by api/witness/README.md ("Exact forms"), which the witness also reads:
//
//   entry = ["prime-roster-v1", fleet, incarnation, n, prevHash|null, at, op, device|null, xpub|null,
//            spub|null, role|null, seqAt|null, extra|null]
//
// every element a string of at most 256 characters, a safe integer or null; the signature is Ed25519
// over utf8(JSON.stringify(entry)), as base64url of the raw 64 bytes; public keys that are Ed25519
// (`spub`, the genesis `extra`) are base64url of the raw 32 bytes. An entry is always re-serialised from
// the parsed array, never hashed or signed as stored text.
//
// A chain can also hold an owner-signed `invite` (the public half of a key that only the invite code's secret can make), a `claim` signed
// with that key by the joiner, and an `uninvite`: see fleet-invite.ts for the code and the keys, and `verifyChain` for the rules (R1-R8).
// Held invites and held claims are other forms, with other tags and another number of places: they are never entries of a chain.

import { createHash, randomBytes, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { writeFileAtomic } from "./atomic-write.ts";
import { publicKeyFromRaw, rawPublicKey } from "./caller-key.ts";

export const ROSTER_TAG = "prime-roster-v1";

export type RosterOp = "genesis" | "add" | "remove" | "rotate" | "rotate-self" | "role" | "caller" | "caller-remove" | "owner-rotate" | "invite" | "claim" | "uninvite";
export type RosterRole = "owner" | "member" | "viewer";
/** The roles an entry may name: `caller` only on an invite and on a claim of one, where it is no place in the fleet but a key that may call it. */
export type EntryRole = RosterRole | "caller";

/** One entry, in the order of the contract: see the header. */
export type RosterEntry = [
  tag: string,
  fleet: string,
  incarnation: string,
  n: number,
  prevHash: string | null,
  at: number,
  op: RosterOp,
  device: string | null,
  xpub: string | null,
  spub: string | null,
  role: string | null,
  seqAt: number | null,
  extra: string | null,
];

export interface SignedEntry {
  entry: RosterEntry;
  /** base64url of the raw 64-byte signature. */
  sig: string;
}

/**
 * A chain, entry or key that is not what it must be: the message says which and why. `code` is the short name of the rule that
 * refused it (the shared vectors of the invite forms list one for every refusal); it is not set for the older rules.
 */
export class RosterError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const OPS: ReadonlySet<string> = new Set(["genesis", "add", "remove", "rotate", "rotate-self", "role", "caller", "caller-remove", "owner-rotate", "invite", "claim", "uninvite"]);
const ROLES: ReadonlySet<string> = new Set(["owner", "member", "viewer"]);
const INVITE_ROLES: ReadonlySet<string> = new Set(["member", "viewer", "caller"]);
/** The tags of the held invite and the held claim (fleet-invite.ts): forms that are signed like an entry and are never one. */
const HELD_TAGS: ReadonlySet<string> = new Set(["prime-invite-held-v1", "prime-claim-held-v1"]);
const XPUB_RE = /^[A-Za-z0-9+/]{43}=$/;
/** `inv1:<expMs>`, and after a ";" the origin of the witness the joiner posts to. */
const INVITE_EXTRA_RE = /^inv1:(\d{1,15})(?:;(https:\/\/[A-Za-z0-9.-]{1,200}(?::\d{1,5})?))?$/;
/** `c1:<invitePub>:<pop>`, and for a caller `:<label>` (the label, when there is one, is part of what the pop signs). */
const CLAIM_EXTRA_RE = /^c1:([A-Za-z0-9_-]{43}):([A-Za-z0-9_-]{86})(?::([A-Za-z0-9._-]{0,60}))?$/;
/** How long an invite may be valid, at most. */
export const INVITE_MAX_MS = 3_600_000;
/** The domain of the proof of possession of a claim (see `popBytes`). */
export const POP_TAG = "prime-claim-pop-v1";
const TOKEN_RE = /^[A-Za-z0-9._~:+=/-]{1,128}$/;
const B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_64_RE = /^[A-Za-z0-9_-]{86}$/;
const FIELD_MAX = 256;

// The places of the elements of an entry.
const N = 3;
const PREV = 4;
const OP = 6;
const DEVICE = 7;
const XPUB = 8;
const SPUB = 9;
const ROLE = 10;
const SEQ_AT = 11;
const EXTRA = 12;

// ---- encoding ------------------------------------------------------------------

const b64u = (bytes: Buffer): string => bytes.toString("base64url");

/** What is hashed and signed of an entry: the array as JSON, as UTF-8. */
export function entryBytes(entry: readonly unknown[]): Buffer {
  return Buffer.from(JSON.stringify(entry), "utf8");
}

/** Check that `value` is an entry of the form the contract fixes (not that it is right: see `verifyChain`). */
export function checkEntryShape(value: unknown): RosterEntry {
  if (Array.isArray(value) && typeof value[0] === "string" && HELD_TAGS.has(value[0])) {
    throw new RosterError("this is a held " + (value[0] === "prime-invite-held-v1" ? "invite" : "claim") + ", a form of its own that the owner signs for its own records: it is never an entry of a roster", "held-form");
  }
  if (!Array.isArray(value) || value.length !== 13) throw new RosterError("a roster entry has 13 elements");
  for (const v of value) {
    const ok = v === null || (typeof v === "string" && v.length <= FIELD_MAX) || (typeof v === "number" && Number.isSafeInteger(v));
    if (!ok) throw new RosterError("a roster entry holds only strings of at most 256 characters, integers and null");
  }
  const e = value as unknown[];
  if (e[0] !== ROSTER_TAG) throw new RosterError("not a roster entry (its tag is not " + ROSTER_TAG + ")");
  if (typeof e[1] !== "string" || !TOKEN_RE.test(e[1])) throw new RosterError("the fleet in an entry is not a name");
  if (typeof e[2] !== "string" || !TOKEN_RE.test(e[2])) throw new RosterError("the incarnation in an entry is not a name");
  if (typeof e[N] !== "number" || e[N] < 0) throw new RosterError("n is a position, not below 0");
  if (e[PREV] !== null && typeof e[PREV] !== "string") throw new RosterError("prevHash is a hash or null");
  if (typeof e[5] !== "number" || e[5] < 0) throw new RosterError("at is a time in milliseconds");
  if (typeof e[OP] !== "string" || !OPS.has(e[OP])) throw new RosterError("unknown operation " + JSON.stringify(e[OP]));
  if (e[DEVICE] !== null && (typeof e[DEVICE] !== "string" || !TOKEN_RE.test(e[DEVICE]))) throw new RosterError("device is not a name");
  if (e[SPUB] !== null && (typeof e[SPUB] !== "string" || !B64URL_32_RE.test(e[SPUB]))) throw new RosterError("spub is not a base64url Ed25519 key of 32 bytes");
  if (e[ROLE] !== null && (typeof e[ROLE] !== "string" || !(ROLES.has(e[ROLE]) || e[ROLE] === "caller"))) throw new RosterError("role is owner, member or viewer");
  if (e[SEQ_AT] !== null && (typeof e[SEQ_AT] !== "number" || e[SEQ_AT] < 0)) throw new RosterError("seqAt is a sequence");
  if (e[ROLE] === "caller" && e[OP] !== "invite" && e[OP] !== "claim") {
    throw new RosterError("the role caller is only for an invite and the claim of one: a caller key is not a place in the fleet", "caller-role-misplaced");
  }
  checkInviteForms(e as unknown as RosterEntry);
  return value as RosterEntry;
}

/** The parts of an invite, a claim and an uninvite that are fixed by their form (what the chain does with them is `verifyChain`'s). */
function checkInviteForms(e: RosterEntry): void {
  const op = e[OP];
  if (op !== "invite" && op !== "claim" && op !== "uninvite") return;
  const role = e[ROLE];
  if (op === "invite") {
    if (e[DEVICE] !== null || e[XPUB] !== null) throw new RosterError("an invite names no device and no key (xpub): the joiner brings them", "invite-fields");
    if (e[SPUB] === null) throw new RosterError("an invite has no invite key (spub)", "invite-fields");
    if (role === null || !INVITE_ROLES.has(role as string)) throw new RosterError("an invite is for the role member, viewer or caller", "invite-role");
    if (e[EXTRA] === null || !INVITE_EXTRA_RE.test(e[EXTRA])) throw new RosterError("the extra of an invite is inv1:<expiry in ms> and, optionally, ;<https origin of the witness>", "invite-extra");
    if (role === "caller" ? e[SEQ_AT] !== null : e[SEQ_AT] === null) throw new RosterError("the seqAt of an invite is a sequence for a member or viewer and nothing for a caller", "invite-seqat");
    return;
  }
  if (op === "uninvite") {
    if (e[DEVICE] !== null || e[XPUB] !== null || role !== null || e[SEQ_AT] !== null || e[EXTRA] !== null) throw new RosterError("an uninvite names only the invite key (spub)", "uninvite-fields");
    if (e[SPUB] === null) throw new RosterError("an uninvite names the invite key (spub)", "uninvite-fields");
    return;
  }
  // claim
  const extra = e[EXTRA] === null ? null : CLAIM_EXTRA_RE.exec(e[EXTRA]);
  if (extra === null) throw new RosterError("the extra of a claim is c1:<invite key>:<proof of possession>, and for a caller :<label>", "claim-extra");
  if (role === null || !INVITE_ROLES.has(role as string)) throw new RosterError("a claim is for the role member, viewer or caller", "claim-role");
  if (e[SPUB] === null) throw new RosterError("a claim has no key (spub)", "claim-fields");
  if (role === "caller") {
    if (e[DEVICE] !== null || e[XPUB] !== null || e[SEQ_AT] !== null) throw new RosterError("the claim of a caller invite names no device, key (xpub) or seqAt: it adds a key that may call the fleet", "claim-fields");
  } else {
    if (e[DEVICE] === null || e[XPUB] === null || e[SEQ_AT] === null) throw new RosterError("the claim of a member or viewer invite names a device, a key (xpub) and a seqAt", "claim-fields");
    if (!XPUB_RE.test(e[XPUB] as string)) throw new RosterError("the key (xpub) of a claim is not a member's key (base64 of 32 bytes)", "claim-xpub");
    if (extra[3] !== undefined) throw new RosterError("only the claim of a caller invite has a label", "claim-fields");
  }
}

/** The pieces of a claim's extra, or null: the invite key, the proof of possession and the label of a caller (null when there is none). */
export function parseClaimExtra(extra: string | null): { invitePub: string; pop: string; label: string | null } | null {
  const m = extra === null ? null : CLAIM_EXTRA_RE.exec(extra);
  return m === null ? null : { invitePub: m[1]!, pop: m[2]!, label: m[3] ?? null };
}

/** The pieces of an invite's extra, or null: when it expires, and the witness it names. */
export function parseInviteExtra(extra: string | null): { exp: number; witness?: string } | null {
  const m = extra === null ? null : INVITE_EXTRA_RE.exec(extra);
  if (m === null) return null;
  const exp = Number(m[1]);
  return Number.isSafeInteger(exp) ? { exp, ...(m[2] !== undefined ? { witness: m[2] } : {}) } : null;
}

/** What a claim's key signs to show it holds the private half (it is of no other form, so no signature of another kind can stand for it). */
export interface PopFields {
  fleet: string;
  incarnation: string;
  invitePub: string;
  device: string | null;
  xpub: string | null;
  spub: string;
  role: string;
  label: string | null;
}

export function popBytes(f: PopFields): Buffer {
  return Buffer.from(JSON.stringify([POP_TAG, f.fleet, f.incarnation, f.invitePub, f.device, f.xpub, f.spub, f.role, f.label]), "utf8");
}

/** Whether `pop` (base64url) is the signature of the key `spub` over these fields. */
export function verifyPop(f: PopFields, pop: string, spub: string): boolean {
  if (!B64URL_32_RE.test(spub) || !B64URL_64_RE.test(pop)) return false;
  try {
    return cryptoVerify(null, popBytes(f), publicKeyFromRaw(Buffer.from(spub, "base64url")), Buffer.from(pop, "base64url"));
  } catch {
    return false;
  }
}

/** The entry for a signed one read from the gateway or a file: both parts of a form that can be checked, or an error. */
export function checkSigned(value: unknown): SignedEntry {
  const v = value as { entry?: unknown; sig?: unknown } | null;
  if (typeof v !== "object" || v === null) throw new RosterError("a signed entry is {entry, sig}");
  const entry = checkEntryShape(v.entry);
  if (typeof v.sig !== "string" || !B64URL_64_RE.test(v.sig)) throw new RosterError("a signature is base64url of 64 bytes");
  return { entry, sig: v.sig };
}

/** The signature an Ed25519 private key (PEM) makes over an entry. */
export function signEntry(entry: RosterEntry, privateKeyPem: string): string {
  return b64u(cryptoSign(null, entryBytes(entry), createPrivateKey(privateKeyPem)));
}

/** Whether `sig` is `pub`'s signature over the entry. */
export function verifyEntry(entry: RosterEntry, sig: string, pubB64u: string): boolean {
  if (!B64URL_32_RE.test(pubB64u) || !B64URL_64_RE.test(sig)) return false;
  try {
    return cryptoVerify(null, entryBytes(entry), publicKeyFromRaw(Buffer.from(pubB64u, "base64url")), Buffer.from(sig, "base64url"));
  } catch {
    return false;
  }
}

/** What the entry after this one carries as its `prevHash`: the entry's bytes, then the 64 raw bytes of its signature. */
export function entryHash(signed: SignedEntry): string {
  return b64u(createHash("sha256").update(entryBytes(signed.entry)).update(Buffer.from(signed.sig, "base64url")).digest());
}

/** The name of a fleet's roster at the witness: the hash of the genesis entry alone (43 characters). */
export function fleetKeyOf(genesis: RosterEntry): string {
  return b64u(createHash("sha256").update(entryBytes(genesis)).digest());
}

/** An entry with its fixed places filled; what is not given is null. */
export function makeEntry(f: {
  fleet: string;
  incarnation: string;
  n: number;
  prevHash: string | null;
  at: number;
  op: RosterOp;
  device?: string | null;
  xpub?: string | null;
  spub?: string | null;
  role?: string | null;
  seqAt?: number | null;
  extra?: string | null;
}): RosterEntry {
  return checkEntryShape([
    ROSTER_TAG,
    f.fleet,
    f.incarnation,
    f.n,
    f.prevHash,
    f.at,
    f.op,
    f.device ?? null,
    f.xpub ?? null,
    f.spub ?? null,
    f.role ?? null,
    f.seqAt ?? null,
    f.extra ?? null,
  ]);
}

// ---- the owner key ------------------------------------------------------------------

export interface OwnerKey {
  /** PEM (PKCS#8) of the private key. */
  privateKeyPem: string;
  /** base64url of the raw 32-byte public key. */
  publicKey: string;
}

/** A new owner key: Ed25519, made by node:crypto, never printed. */
export function generateOwnerKey(): OwnerKey {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: b64u(rawPublicKey(pair.publicKey)),
  };
}

/** The key behind a private key PEM. */
export function ownerKeyFromPem(privateKeyPem: string): OwnerKey {
  let key;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw new RosterError("the owner key file is not an Ed25519 private key in PEM");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new RosterError("the owner key file is not an Ed25519 key");
  return { privateKeyPem, publicKey: b64u(rawPublicKey(createPublicKey(key))) };
}

/** Read an owner key file; a missing file is an error that says where it looked. */
export function readOwnerKey(file: string): OwnerKey {
  if (!existsSync(file)) throw new RosterError("there is no owner key at " + file + " (this machine is not the fleet's operator, or the key was kept elsewhere: --owner-key <file>)");
  return ownerKeyFromPem(readFileSync(file, "utf8"));
}

/** Make an owner key file (mode 0600, written whole or not at all); an existing one is never replaced. */
export function createOwnerKeyFile(file: string): OwnerKey {
  if (existsSync(file)) throw new RosterError("there is already an owner key at " + file + ": it is not replaced (it is the fleet's authority)");
  const key = generateOwnerKey();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // The file is made whole and put in place only if nothing is there: two runs at once do not replace each other's key.
  const tmp = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  writeFileSync(tmp, key.privateKeyPem, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new RosterError("there is already an owner key at " + file + ": it is not replaced (it is the fleet's authority)");
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
  return key;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * What a person compares: the first 26 base32 characters (130 bits) of the sha256 of the raw public key, in groups of
 * five (the last of six). Two machines printing the same one hold the same key.
 */
export function ownerFingerprint(publicKeyB64u: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKeyB64u, "base64url")).digest();
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const byte of digest) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      out += BASE32[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
    if (out.length >= 26) break;
  }
  return [out.slice(0, 5), out.slice(5, 10), out.slice(10, 15), out.slice(15, 20), out.slice(20)].join("-");
}

/** A fingerprint as typed: without dashes, spaces or case. */
export function normalizeFingerprint(text: string): string {
  return text.replace(/[\s-]/g, "").toUpperCase();
}

/** Whether `text` is a fingerprint of this form (it may be typed in any case, with or without the dashes). */
export function isFingerprint(text: string): boolean {
  return /^[A-Z2-7]{26}$/.test(normalizeFingerprint(text));
}

// ---- verification ----------------------------------------------------------------------

/** The period a key held a device's place, in the sequences of the fleet's snapshots: `from` to `until`, both included. */
export interface Tenure {
  device: string;
  xpub: string | null;
  spub: string | null;
  role: RosterRole;
  from: number;
  /** null while the key still holds the place. */
  until: number | null;
  /** The entry (its position in the chain) that began it. */
  n: number;
}

export interface CallerKey {
  spub: string;
  label: string;
  n: number;
}

/** An invite the chain holds, and what became of it. */
export interface InviteInfo {
  /** The entry that made it. */
  n: number;
  /** The invite key (base64url of the raw 32 bytes): what the code's secret derives. */
  pub: string;
  role: "member" | "viewer" | "caller";
  at: number;
  /** When it ends, as the owner signed it (ms). */
  exp: number;
  /** For a member or viewer: the head sequence the owner read; a claim is at or above it. null for a caller. */
  seqAt: number | null;
  /** The origin of the witness the owner named for the joiner, if it did. */
  witness?: string;
  /** The claim that used it: the entry, and the device (null for a caller key). */
  claimedBy?: { n: number; device: string | null };
  /** The entry that withdrew it (an uninvite). */
  closedBy?: number;
}

export interface VerifiedRoster {
  fleet: string;
  incarnation: string;
  /** The fleet's name at the witness. */
  fleetKey: string;
  /** The key that signs the chain now (the genesis one, unless it was rotated). */
  owner: string;
  /** The key that made the genesis. */
  genesisOwner: string;
  head: { n: number; hash: string };
  entries: SignedEntry[];
  tenures: Tenure[];
  callers: CallerKey[];
  /** The invites the chain holds, by invite key, with what became of each. */
  invites: Map<string, InviteInfo>;
  /** The latest `at` of any entry but a member's own key change (see `verifyChain`): an invite or a claim is not earlier. */
  maxAt: number;
  /** Every key the chain has used: the owners', the members' and callers' signing keys, the invite keys. A claim's signing key is none of these. */
  usedKeys: ReadonlySet<string>;
}

export interface VerifyOptions {
  /** The fingerprint the member pinned: the genesis must name this key. */
  ownerFp?: string;
  /** What the member has verified before: a chain that does not contain this entry at this place is a rollback or a fork. */
  pinned?: { n: number; hash: string };
  /** The fleet and incarnation it must be for. */
  fleet?: string;
  incarnation?: string;
}

function need<T>(value: T | null, what: string, op: string, n: number): T {
  if (value === null) throw new RosterError("entry " + n + " (" + op + ") has no " + what);
  return value;
}

/**
 * Check a whole chain from its genesis and return what it says.
 *
 * Every entry has the next `n`, names the hash of the one before (entry and signature), belongs to the fleet and
 * incarnation of the genesis, and is signed by the owner key (the genesis' own, or the one an `owner-rotate`
 * named), except `rotate-self`, which the device signs with the key it holds the place with. An entry that
 * does something that cannot be done (adds a device that is there, removes one that is not) is refused.
 */
export function verifyChain(chain: unknown[], options: VerifyOptions = {}): VerifiedRoster {
  if (chain.length === 0) throw new RosterError("the roster has no entries");
  const entries = chain.map((c) => checkSigned(c));
  const genesis = entries[0]!;
  const g = genesis.entry;
  if (g[N] !== 0 || g[OP] !== "genesis" || g[PREV] !== null) throw new RosterError("the roster does not begin with a genesis entry (n 0, no previous)");
  const genesisOwner = g[EXTRA];
  if (genesisOwner === null || !B64URL_32_RE.test(genesisOwner)) throw new RosterError("the genesis entry does not name an owner key");
  if (!verifyEntry(g, genesis.sig, genesisOwner)) throw new RosterError("the genesis entry is not signed by the owner key it names");
  if (options.ownerFp !== undefined && normalizeFingerprint(options.ownerFp) !== normalizeFingerprint(ownerFingerprint(genesisOwner))) {
    throw new RosterError("this roster is made by the owner key " + ownerFingerprint(genesisOwner) + ", not the one this member pinned (" + options.ownerFp + ")");
  }
  const fleet = g[1];
  const incarnation = g[2];
  if (options.fleet !== undefined && options.fleet !== fleet) throw new RosterError("this roster is of the fleet " + fleet + ", not " + options.fleet);
  if (options.incarnation !== undefined && options.incarnation !== incarnation) {
    throw new RosterError("this roster is of an earlier fleet that had the name " + fleet + " (incarnation " + incarnation + "), not of this one");
  }

  let owner = genesisOwner;
  const tenures: Tenure[] = [];
  const live = new Map<string, Tenure>();
  const callers = new Map<string, CallerKey>();
  const invites = new Map<string, InviteInfo>();
  // Every key that has stood for something in the chain: an owner key, a member's or a caller's, an invite's. An invite and a claim
  // bring keys that none of those may be: a key that everybody who saw a code can make must never be a member's.
  const usedKeys = new Set<string>([genesisOwner]);
  // The latest `at` so far. An invite and a claim are not earlier than it, so an entry that comes after an invite's expiry ends it for good.
  // A member's own key change (rotate-self) is signed with the member's clock, which is no one's to push the others' with: it is left out.
  let maxAt = g[5] as number;
  const hashes: string[] = [entryHash(genesis)];

  for (let i = 1; i < entries.length; i++) {
    const { entry: e, sig } = entries[i]!;
    const op = e[OP] as RosterOp;
    if (e[N] !== i) throw new RosterError("entry " + i + " says it is entry " + e[N] + ": the chain is out of order or has a gap");
    if (e[PREV] !== hashes[i - 1]) throw new RosterError("entry " + i + " does not follow entry " + (i - 1) + " (its previous hash differs): the chain was changed");
    if (e[1] !== fleet || e[2] !== incarnation) throw new RosterError("entry " + i + " is of another fleet or incarnation than the genesis");
    if (op === "genesis") throw new RosterError("entry " + i + " is a second genesis");

    const device = e[DEVICE];
    const current = device !== null ? live.get(device) : undefined;
    // Who signs: the owner, but a member may change its own signing key.
    let signer: string | null;
    if (op === "rotate-self") signer = current?.spub ?? null;
    else if (op === "claim") {
      // R2, R3: a claim is signed by the key of an invite that came before it.
      const named = parseClaimExtra(e[EXTRA])!.invitePub;
      if (!invites.has(named)) throw new RosterError("entry " + i + " (claim) names an invite key that no earlier entry made an invite of", "claim-no-invite");
      signer = named;
    } else signer = owner;
    if (signer === null || !verifyEntry(e, sig, signer)) {
      throw new RosterError(
        "entry " + i + " (" + op + ") is not signed by " + (op === "rotate-self" ? "the key the device holds its place with" : op === "claim" ? "the invite key it names" : "the owner key"),
        op === "claim" ? "claim-bad-sig" : "bad-signature",
      );
    }
    const at = e[5] as number;

    switch (op) {
      case "add": {
        const d = need(device, "device", op, i);
        const role = need(e[ROLE], "role", op, i);
        const xpub = need(e[XPUB], "key (xpub)", op, i);
        const from = need(e[SEQ_AT], "seqAt", op, i);
        if (live.has(d)) throw new RosterError("entry " + i + " adds " + d + ", which is already a member");
        const t: Tenure = { device: d, xpub, spub: e[SPUB], role: role as RosterRole, from, until: null, n: i };
        live.set(d, t);
        tenures.push(t);
        if (e[SPUB] !== null) usedKeys.add(e[SPUB]);
        break;
      }
      case "remove": {
        const d = need(device, "device", op, i);
        const until = need(e[SEQ_AT], "seqAt", op, i);
        if (current === undefined) throw new RosterError("entry " + i + " removes " + d + ", which is not a member");
        if (until < current.from) throw new RosterError("entry " + i + " removes " + d + " from before it was added");
        current.until = until;
        live.delete(d);
        break;
      }
      case "rotate":
      case "rotate-self": {
        const d = need(device, "device", op, i);
        const from = need(e[SEQ_AT], "seqAt", op, i);
        if (current === undefined) throw new RosterError("entry " + i + " changes the key of " + d + ", which is not a member");
        if (from < current.from) throw new RosterError("entry " + i + " changes the key of " + d + " from before it was added");
        const spub = op === "rotate-self" ? need(e[SPUB], "signing key (spub)", op, i) : e[SPUB];
        const xpub = op === "rotate-self" ? current.xpub : need(e[XPUB], "key (xpub)", op, i);
        if (op === "rotate-self" && e[XPUB] !== null && e[XPUB] !== current.xpub) throw new RosterError("entry " + i + " (rotate-self) changes the key snapshots are sealed for, which only the owner may");
        current.until = from;
        const t: Tenure = { device: d, xpub, spub, role: current.role, from, until: null, n: i };
        live.set(d, t);
        tenures.push(t);
        if (spub !== null) usedKeys.add(spub);
        break;
      }
      case "role": {
        const d = need(device, "device", op, i);
        const role = need(e[ROLE], "role", op, i);
        const from = need(e[SEQ_AT], "seqAt", op, i);
        if (current === undefined) throw new RosterError("entry " + i + " changes the role of " + d + ", which is not a member");
        if (from < current.from) throw new RosterError("entry " + i + " changes the role of " + d + " from before it was added");
        current.until = from;
        const t: Tenure = { ...current, role: role as RosterRole, from, until: null, n: i };
        live.set(d, t);
        tenures.push(t);
        break;
      }
      case "caller": {
        const key = need(e[SPUB], "key (spub)", op, i);
        callers.set(key, { spub: key, label: e[EXTRA] ?? "", n: i });
        usedKeys.add(key);
        break;
      }
      case "caller-remove": {
        const key = need(e[SPUB], "key (spub)", op, i);
        if (!callers.delete(key)) throw new RosterError("entry " + i + " removes a caller key that was not added");
        break;
      }
      case "owner-rotate": {
        const next = need(e[EXTRA], "new owner key (extra)", op, i);
        if (!B64URL_32_RE.test(next)) throw new RosterError("entry " + i + " names a new owner key that is not a key");
        owner = next;
        usedKeys.add(next);
        // The invites the old owner signed that nobody used end here: a new owner key is a decision about who may let machines in.
        for (const inv of invites.values()) if (inv.claimedBy === undefined && inv.closedBy === undefined) inv.closedBy = i;
        break;
      }
      case "invite": {
        // R1
        const pub = need(e[SPUB], "invite key (spub)", op, i);
        const role = e[ROLE] as InviteInfo["role"];
        const x = parseInviteExtra(e[EXTRA])!;
        if (!(at < x.exp && x.exp <= at + INVITE_MAX_MS)) {
          throw new RosterError("entry " + i + " (invite) ends at " + x.exp + ", and an invite lasts more than 0 and at most " + INVITE_MAX_MS / 60_000 + " minutes from the time it was signed (" + at + ")", "invite-expiry");
        }
        if (at < maxAt) throw new RosterError("entry " + i + " (invite) is dated " + at + ", before an earlier entry (" + maxAt + "): an invite is not earlier than what came before it", "invite-before-maxat");
        if (usedKeys.has(pub)) throw new RosterError("entry " + i + " (invite) has an invite key that is already a key of this fleet (an owner's, a member's, a caller's or another invite's)", "invite-key-reused");
        invites.set(pub, { n: i, pub, role, at, exp: x.exp, seqAt: e[SEQ_AT] as number | null, ...(x.witness !== undefined ? { witness: x.witness } : {}) });
        usedKeys.add(pub);
        break;
      }
      case "claim": {
        const { invitePub, pop, label } = parseClaimExtra(e[EXTRA])!;
        const inv = invites.get(invitePub)!;
        const spub = need(e[SPUB], "key (spub)", op, i);
        const role = e[ROLE] as InviteInfo["role"];
        // R3 the proof that the claim's key is held by the one who made the claim.
        if (!verifyPop({ fleet, incarnation, invitePub, device, xpub: e[XPUB], spub, role, label }, pop, spub)) {
          throw new RosterError("entry " + i + " (claim) does not carry the proof that its key (spub) is held by the one who claims", "claim-bad-pop");
        }
        // R4 once, and not after the owner withdrew it.
        if (inv.claimedBy !== undefined) {
          throw new RosterError("entry " + i + " (claim) uses an invite that entry " + inv.claimedBy.n + " already used" + (inv.claimedBy.device !== null ? " (" + inv.claimedBy.device + ")" : ""), "invite-used");
        }
        if (inv.closedBy !== undefined) throw new RosterError("entry " + i + " (claim) uses an invite that entry " + inv.closedBy + " withdrew", "invite-withdrawn");
        // R5 within the time the owner signed, and not after an entry that is later than it.
        if (at <= inv.at) throw new RosterError("entry " + i + " (claim) is dated " + at + ", not after its invite (" + inv.at + ")", "claim-before-invite");
        if (at > inv.exp) throw new RosterError("entry " + i + " (claim) is dated " + at + ", after its invite ended (" + inv.exp + ")", "claim-expired");
        if (at < maxAt) {
          throw new RosterError(
            maxAt > inv.exp
              ? "entry " + i + " (claim) uses an invite that ended at " + inv.exp + ": an entry dated " + maxAt + " came after that"
              : "entry " + i + " (claim) is dated " + at + ", before an earlier entry (" + maxAt + ")",
            maxAt > inv.exp ? "invite-dead" : "claim-before-maxat",
          );
        }
        // R6 the role, and what it brings.
        if (role !== inv.role) throw new RosterError("entry " + i + " (claim) is for the role " + role + ", and its invite is for " + inv.role, "claim-role-mismatch");
        if (spub === invitePub) throw new RosterError("entry " + i + " (claim) has the invite key as its own key (spub): the key a code makes is known to whoever saw the code", "claim-spub-is-invite-key");
        if (usedKeys.has(spub)) throw new RosterError("entry " + i + " (claim) has a key (spub) that is already a key of this fleet (an owner's, a member's, a caller's or an invite's)", "claim-key-reused");
        if (role === "caller") {
          callers.set(spub, { spub, label: label ?? "", n: i });
          inv.claimedBy = { n: i, device: null };
        } else {
          const d = need(device, "device", op, i);
          const from = need(e[SEQ_AT], "seqAt", op, i);
          if (live.has(d)) throw new RosterError("entry " + i + " (claim) adds " + d + ", which is already a member", "claim-device-live");
          if (from < (inv.seqAt ?? 0)) throw new RosterError("entry " + i + " (claim) is from the snapshot " + from + ", before the one its invite was made at (" + inv.seqAt + ")", "claim-seqat-low");
          const t: Tenure = { device: d, xpub: need(e[XPUB], "key (xpub)", op, i), spub, role: role as RosterRole, from, until: null, n: i };
          live.set(d, t);
          tenures.push(t);
          inv.claimedBy = { n: i, device: d };
        }
        usedKeys.add(spub);
        break;
      }
      case "uninvite": {
        // R7
        const pub = need(e[SPUB], "invite key (spub)", op, i);
        const inv = invites.get(pub);
        if (inv === undefined) throw new RosterError("entry " + i + " (uninvite) names an invite key that no earlier entry made an invite of", "uninvite-no-invite");
        if (inv.claimedBy !== undefined) {
          throw new RosterError("entry " + i + " (uninvite) names an invite that entry " + inv.claimedBy.n + " already used" + (inv.claimedBy.device !== null ? " (" + inv.claimedBy.device + ")" : ""), "uninvite-claimed");
        }
        if (inv.closedBy !== undefined) throw new RosterError("entry " + i + " (uninvite) names an invite that entry " + inv.closedBy + " already withdrew", "uninvite-twice");
        inv.closedBy = i;
        break;
      }
    }
    if (op !== "rotate-self" && at > maxAt) maxAt = at;
    hashes.push(entryHash(entries[i]!));
  }

  const head = { n: entries.length - 1, hash: hashes[hashes.length - 1]! };
  if (options.pinned) {
    const at = options.pinned.n;
    if (at >= entries.length) {
      throw new RosterError("this roster has " + entries.length + " entries, but this member has seen " + (at + 1) + ": the gateway is showing an older roster (a rollback)");
    }
    if (hashes[at] !== options.pinned.hash) {
      throw new RosterError("this roster does not contain the entry " + at + " this member has seen: it is another history (a fork or a rollback)");
    }
  }
  return {
    fleet,
    incarnation,
    fleetKey: fleetKeyOf(g),
    owner,
    genesisOwner,
    head,
    entries,
    tenures,
    callers: [...callers.values()],
    invites,
    maxAt,
    usedKeys,
  };
}

// ---- what a verified roster says -----------------------------------------------------------

const covers = (t: Tenure, seq: number): boolean => seq >= t.from && (t.until === null || seq <= t.until);

/** The tenures that hold at snapshot `seq`: who the members were, with which keys. */
export function membersAt(v: VerifiedRoster, seq: number): Tenure[] {
  return v.tenures.filter((t) => covers(t, seq));
}

/**
 * Whether a snapshot at `seq` may be from the member that holds the X25519 key `xpub`: the chain says that key was
 * a member's (not a viewer's) at that snapshot.
 */
export function mayPublishAt(v: VerifiedRoster, xpub: string, seq: number): boolean {
  return v.tenures.some((t) => t.xpub === xpub && t.role !== "viewer" && covers(t, seq));
}

/**
 * Whether a checkpoint for snapshot `seq` signed by the signing key `spub` is one the chain stands behind: a tenure of that key
 * covers `seq`. A key the chain removed (or replaced by a rotation) counts for what it saw up to the entry that ended its
 * place, and for nothing after it (see the witness contract).
 */
export function mayCheckpointAt(v: VerifiedRoster, spub: string, seq: number): boolean {
  return v.tenures.some((t) => t.spub === spub && covers(t, seq));
}

/** Who may be sealed for now: the live members of the chain, whatever their role (a viewer reads). */
export function liveMembers(v: VerifiedRoster): Tenure[] {
  return v.tenures.filter((t) => t.until === null);
}

// ---- the chain a member keeps ------------------------------------------------------------------

/** Where a member keeps the chain it last verified, beside its key file. */
export function rosterCacheFile(keyFile: string): string {
  return keyFile + ".roster.json";
}

/** What a member kept (not trusted: it is checked again with `verifyChain` before it is used). */
export function readRosterCache(keyFile: string): SignedEntry[] {
  const file = rosterCacheFile(keyFile);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown };
    if (!Array.isArray(raw.entries)) return [];
    return raw.entries.map((e) => checkSigned(e));
  } catch {
    return [];
  }
}

export function writeRosterCache(keyFile: string, entries: SignedEntry[]): void {
  writeFileAtomic(rosterCacheFile(keyFile), JSON.stringify({ v: 1, entries }), 0o600);
}

// ---- the invite that carries the owner key ---------------------------------------------------------

/**
 * An invite code as the operator prints it: the gateway's code, and after a "~" the fingerprint of the owner key the
 * member pins. Only the code goes to the gateway; the fingerprint never does.
 */
export function parseInviteCode(text: string): { code: string; ownerFp?: string } {
  const at = text.lastIndexOf("~");
  // A code of the new form (fleet-invite.ts) is nothing without the fingerprint: it is what the invite key is made from.
  if (at < 0 && text.trim().startsWith("pf1.")) throw new RosterError("this invite code has no owner key fingerprint: a code that starts with pf1. ends with ~ and the 26 letters and digits of the operator's key", "pf1-needs-fp");
  if (at < 0) return { code: text.trim() };
  const fp = text.slice(at + 1);
  if (!isFingerprint(fp)) throw new RosterError("the part of the invite after \"~\" is not an owner key fingerprint (26 letters and digits)");
  return { code: text.slice(0, at).trim(), ownerFp: normalizeFingerprint(fp) };
}

/** The code the operator hands out: the gateway's, and the owner key's fingerprint. */
export function inviteWithOwner(code: string, ownerPublicKey: string): string {
  return code + "~" + ownerFingerprint(ownerPublicKey);
}
