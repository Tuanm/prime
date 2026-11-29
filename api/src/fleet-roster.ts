/**
 * The owner-signed roster of a fleet, as the gateway checks it.
 *
 * A fleet's members are kept by the gateway, which is the one party that cannot be trusted with them: left to itself it
 * could add a key of its own so that the primary seals the next snapshot for it, or swap a member's key. So a fleet can
 * be put under a chain of entries signed by an Ed25519 key the operator holds (the owner key), each naming the hash of
 * the one before, from a genesis entry that names the key. The members check the chain themselves (cli/src/fleet-roster.ts);
 * the gateway checks it too, so that what it keeps is a chain a member will accept, and it applies the changes the
 * chain says to the member list it serves to the older members.
 *
 * The forms are fixed by api/witness/README.md ("Exact forms"), which the witness reads too, and are the same as the CLI's:
 *
 *   entry = ["prime-roster-v1", fleet, incarnation, n, prevHash|null, at, op, device|null, xpub|null,
 *            spub|null, role|null, seqAt|null, extra|null]
 *
 * every element a string of at most 256 characters, a safe integer or null; the signature is Ed25519 over
 * utf8(JSON.stringify(entry)), as base64url of the raw 64 bytes; the Ed25519 keys (`spub`, the genesis `extra`) are
 * base64url of the raw 32 bytes. Nothing is hashed or signed as stored text: the array is parsed and written again.
 *
 * What is decided here is only whether an entry may follow the chain (shape, position, hash, signer, and that it does
 * something that can be done). Whether the fleet's own state agrees with it (a request that is waiting, a fence) is the
 * object's to decide.
 *
 * A chain can also hold an owner-signed `invite` (the public half of a key only the invite code's secret can make), the
 * `claim` of it, signed by that key, and an `uninvite`. The rules (R1-R8 of the design) are the CLI's `verifyChain`'s, and
 * the shared vectors (witness/test/vectors/invite-claim.json) hold both to the same answers, with the same code for each
 * refusal. The held forms of an invite and of a claim are other forms, never entries (see fleet-invite.ts).
 */

export const ROSTER_TAG = "prime-roster-v1";
/** The most entries a fleet's chain may hold. There is no compaction: a fleet that reaches it is put under a new genesis. */
export const ROSTER_MAX_ENTRIES = 1000;

export type Scalar = string | number | null;
export type RosterEntry = Scalar[];

export interface SignedEntry {
  entry: RosterEntry;
  /** base64url of the raw 64-byte signature. */
  sig: string;
}

export type RosterOp = "genesis" | "add" | "remove" | "rotate" | "rotate-self" | "role" | "caller" | "caller-remove" | "owner-rotate" | "invite" | "claim" | "uninvite";
export type RosterRole = "owner" | "member" | "viewer";
/** What an invite is for, and the claim of it: `caller` is no place in the fleet but a key that may call it. */
export type InviteRole = "member" | "viewer" | "caller";

/** An entry the chain cannot take: what is wrong with it, and the status to answer. */
export class RosterRefusal extends Error {
  constructor(
    message: string,
    readonly status = 400,
    /** A code a member reads instead of the words, and what goes with it (`head`, ...). */
    readonly extra?: { code: string } & Record<string, string | number>,
  ) {
    super(message);
  }
}

const OPS: ReadonlySet<string> = new Set(["genesis", "add", "remove", "rotate", "rotate-self", "role", "caller", "caller-remove", "owner-rotate", "invite", "claim", "uninvite"]);
const ROLES: ReadonlySet<string> = new Set(["owner", "member", "viewer", "caller"]);
const INVITE_ROLES: ReadonlySet<string> = new Set(["member", "viewer", "caller"]);
/** The tags of the held invite and the held claim: forms that are signed like an entry and are never one. */
const HELD_TAGS: ReadonlySet<string> = new Set(["prime-invite-held-v1", "prime-claim-held-v1"]);
/** `inv1:<expMs>`, and after a ";" the https origin of the witness the joiner posts to. */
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
const XPUB_RE = /^[A-Za-z0-9+/]{43}=$/;

// The places of the elements of an entry.
export const N = 3;
export const PREV = 4;
export const OP = 6;
export const DEVICE = 7;
export const XPUB = 8;
export const SPUB = 9;
export const ROLE = 10;
export const SEQ_AT = 11;
export const EXTRA = 12;

const text = new TextEncoder();

/** What is hashed and signed of an entry. */
export const entryBytes = (entry: readonly unknown[]): Uint8Array => text.encode(JSON.stringify(entry));

export function fromB64url(s: string, bytes: number): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    if (bin.length !== bytes) return null;
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export const toB64url = (bytes: ArrayBuffer | Uint8Array): string => {
  let s = "";
  for (const b of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** A refusal of a form, with the short name of the rule (the shared vectors list one for every refusal). */
const refuse = (message: string, code: string, status = 400): RosterRefusal => new RosterRefusal(message, status, { code });

/** The entry and signature of a body, or why it is not one. Only the form is checked here. */
export function parseSigned(value: unknown): SignedEntry {
  const v = value as { entry?: unknown; sig?: unknown } | null;
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new RosterRefusal("a signed entry is {entry, sig}");
  const e = v.entry;
  if (Array.isArray(e) && typeof e[0] === "string" && HELD_TAGS.has(e[0])) {
    throw refuse("this is a held " + (e[0] === "prime-invite-held-v1" ? "invite" : "claim") + ", a form of its own that the owner signs for its own records: it is never an entry of a roster", "held-form");
  }
  if (!Array.isArray(e) || e.length !== 13) throw new RosterRefusal("a roster entry has 13 elements");
  for (const x of e) {
    const ok = x === null || (typeof x === "string" && x.length <= 256) || (typeof x === "number" && Number.isSafeInteger(x));
    if (!ok) throw new RosterRefusal("a roster entry holds only strings of at most 256 characters, integers and null");
  }
  if (e[0] !== ROSTER_TAG) throw new RosterRefusal("not a roster entry (its tag is not " + ROSTER_TAG + ")");
  if (typeof e[1] !== "string" || !TOKEN_RE.test(e[1])) throw new RosterRefusal("the fleet in an entry is not a name");
  if (typeof e[2] !== "string" || !TOKEN_RE.test(e[2])) throw new RosterRefusal("the incarnation in an entry is not a name");
  if (typeof e[N] !== "number" || e[N] < 0) throw new RosterRefusal("n is a position, not below 0");
  if (e[PREV] !== null && (typeof e[PREV] !== "string" || !B64URL_32_RE.test(e[PREV]))) throw new RosterRefusal("prevHash is a hash or null");
  if (typeof e[5] !== "number" || e[5] < 0) throw new RosterRefusal("at is a time in milliseconds");
  if (typeof e[OP] !== "string" || !OPS.has(e[OP])) throw new RosterRefusal("unknown operation " + JSON.stringify(e[OP]));
  if (e[DEVICE] !== null && (typeof e[DEVICE] !== "string" || !TOKEN_RE.test(e[DEVICE]))) throw new RosterRefusal("device is not a name");
  if (e[SPUB] !== null && (typeof e[SPUB] !== "string" || !B64URL_32_RE.test(e[SPUB]))) throw new RosterRefusal("spub is not a base64url Ed25519 key of 32 bytes");
  if (e[ROLE] !== null && (typeof e[ROLE] !== "string" || !ROLES.has(e[ROLE]))) throw new RosterRefusal("role is owner, member or viewer");
  if (e[SEQ_AT] !== null && (typeof e[SEQ_AT] !== "number" || e[SEQ_AT] < 0)) throw new RosterRefusal("seqAt is a sequence");
  if (e[ROLE] === "caller" && e[OP] !== "invite" && e[OP] !== "claim") {
    throw refuse("the role caller is only for an invite and the claim of one: a caller key is not a place in the fleet", "caller-role-misplaced");
  }
  checkInviteForms(e as RosterEntry);
  if (e[XPUB] !== null && (typeof e[XPUB] !== "string" || !XPUB_RE.test(e[XPUB]))) throw new RosterRefusal("xpub is not a member's key");
  if (typeof v.sig !== "string" || !B64URL_64_RE.test(v.sig)) throw new RosterRefusal("a signature is base64url of 64 bytes");
  return { entry: e as RosterEntry, sig: v.sig };
}

/** The parts of an invite, a claim and an uninvite that are fixed by their form (what the chain does with them is `extend`'s). */
function checkInviteForms(e: RosterEntry): void {
  const op = e[OP];
  if (op !== "invite" && op !== "claim" && op !== "uninvite") return;
  const role = e[ROLE];
  if (op === "invite") {
    if (e[DEVICE] !== null || e[XPUB] !== null) throw refuse("an invite names no device and no key (xpub): the joiner brings them", "invite-fields");
    if (e[SPUB] === null) throw refuse("an invite has no invite key (spub)", "invite-fields");
    if (role === null || !INVITE_ROLES.has(role as string)) throw refuse("an invite is for the role member, viewer or caller", "invite-role");
    if (e[EXTRA] === null || !INVITE_EXTRA_RE.test(e[EXTRA] as string)) throw refuse("the extra of an invite is inv1:<expiry in ms> and, optionally, ;<https origin of the witness>", "invite-extra");
    if (role === "caller" ? e[SEQ_AT] !== null : e[SEQ_AT] === null) throw refuse("the seqAt of an invite is a sequence for a member or viewer and nothing for a caller", "invite-seqat");
    return;
  }
  if (op === "uninvite") {
    if (e[DEVICE] !== null || e[XPUB] !== null || role !== null || e[SEQ_AT] !== null || e[EXTRA] !== null) throw refuse("an uninvite names only the invite key (spub)", "uninvite-fields");
    if (e[SPUB] === null) throw refuse("an uninvite names the invite key (spub)", "uninvite-fields");
    return;
  }
  const extra = e[EXTRA] === null ? null : CLAIM_EXTRA_RE.exec(e[EXTRA] as string);
  if (extra === null) throw refuse("the extra of a claim is c1:<invite key>:<proof of possession>, and for a caller :<label>", "claim-extra");
  if (role === null || !INVITE_ROLES.has(role as string)) throw refuse("a claim is for the role member, viewer or caller", "claim-role");
  if (e[SPUB] === null) throw refuse("a claim has no key (spub)", "claim-fields");
  if (role === "caller") {
    if (e[DEVICE] !== null || e[XPUB] !== null || e[SEQ_AT] !== null) throw refuse("the claim of a caller invite names no device, key (xpub) or seqAt: it adds a key that may call the fleet", "claim-fields");
  } else {
    if (e[DEVICE] === null || e[XPUB] === null || e[SEQ_AT] === null) throw refuse("the claim of a member or viewer invite names a device, a key (xpub) and a seqAt", "claim-fields");
    if (!XPUB_RE.test(e[XPUB] as string)) throw refuse("the key (xpub) of a claim is not a member's key (base64 of 32 bytes)", "claim-xpub");
    if (extra[3] !== undefined) throw refuse("only the claim of a caller invite has a label", "claim-fields");
  }
}

/** The pieces of a claim's extra, or null: the invite key, the proof of possession and the label of a caller (null when there is none). */
export function parseClaimExtra(extra: string | null): { invitePub: string; pop: string; label: string | null } | null {
  const m = extra === null ? null : CLAIM_EXTRA_RE.exec(extra);
  return m === null ? null : { invitePub: m[1]!, pop: m[2]!, label: m[3] ?? null };
}

/** The pieces of an invite's extra, or null: when it ends, and the witness it names. */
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

export function popBytes(f: PopFields): Uint8Array {
  return text.encode(JSON.stringify([POP_TAG, f.fleet, f.incarnation, f.invitePub, f.device, f.xpub, f.spub, f.role, f.label]));
}

/** Whether `sig` (base64url of 64 bytes) is the Ed25519 signature of the key `pub` (base64url of 32) over these bytes. */
export async function verifyBytes(message: Uint8Array, sig: string, pub: string): Promise<boolean> {
  const key = fromB64url(pub, 32);
  const signature = fromB64url(sig, 64);
  if (!key || !signature) return false;
  try {
    const imported = await crypto.subtle.importKey("raw", key as BufferSource, "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", imported, signature as BufferSource, message as BufferSource);
  } catch {
    return false;
  }
}

/** Whether `pop` is the signature of the key `spub` over these fields. */
export const verifyPop = (f: PopFields, pop: string, spub: string): Promise<boolean> => verifyBytes(popBytes(f), pop, spub);

/** Whether `sig` is the Ed25519 signature of the key `pub` (base64url of 32 raw bytes) over the entry. */
export const verifyEntry = (entry: RosterEntry, sig: string, pub: string): Promise<boolean> => verifyBytes(entryBytes(entry), sig, pub);

/** What the entry after this one carries as its prevHash: sha256 of the entry's bytes and the 64 raw bytes of its signature. */
export async function entryHash(signed: SignedEntry): Promise<string> {
  const body = entryBytes(signed.entry);
  const signature = fromB64url(signed.sig, 64) ?? new Uint8Array(0);
  const joined = new Uint8Array(body.length + signature.length);
  joined.set(body, 0);
  joined.set(signature, body.length);
  return toB64url(await crypto.subtle.digest("SHA-256", joined));
}

/** The name of the fleet's roster at the witness: the hash of the genesis entry alone. */
export async function fleetKeyOf(genesis: RosterEntry): Promise<string> {
  return toB64url(await crypto.subtle.digest("SHA-256", entryBytes(genesis) as BufferSource));
}

/** The period a key held a device's place, in the sequences of the fleet's snapshots. */
export interface Tenure {
  device: string;
  xpub: string | null;
  spub: string | null;
  role: RosterRole;
  from: number;
  n: number;
}

/** An invite the chain holds, and what became of it. */
export interface InviteInfo {
  /** The entry that made it. */
  n: number;
  /** The invite key (base64url of the raw 32 bytes): what the code's secret derives. */
  pub: string;
  role: InviteRole;
  at: number;
  /** When it ends, as the owner signed it (ms). */
  exp: number;
  /** For a member or viewer: the head sequence the owner read; a claim is at or above it. null for a caller. */
  seqAt: number | null;
  /** The origin of the witness the owner named for the joiner, if it did. */
  witness?: string;
  /** The claim that used it: the entry, and the device (null for a caller key). */
  claimedBy?: { n: number; device: string | null };
  /** The entry that withdrew it: an uninvite, or an owner-rotate. */
  closedBy?: number;
}

/** What a chain says now. */
export interface ChainState {
  fleet: string;
  incarnation: string;
  /** The key that signs the chain now (the genesis one, unless it was rotated). */
  owner: string;
  genesisOwner: string;
  head: { n: number; hash: string };
  /** The devices that are members, with the key each holds its place with. */
  live: Map<string, Tenure>;
  /** Caller keys (spub), by label. */
  callers: Map<string, string>;
  /** The invites the chain holds, by invite key, with what became of each. */
  invites: Map<string, InviteInfo>;
  /**
   * Every key that has stood for something in the chain: an owner key, a member's or a caller's, an invite's. An invite and a claim
   * bring keys that none of those may be: a key that everybody who saw a code can make must never be a member's.
   */
  usedKeys: Set<string>;
  /**
   * The latest `at` of any entry but a member's own key change (rotate-self), which is signed with the member's clock, and is no
   * one's to push the others' with. An invite or a claim is not earlier than it, so an entry after an invite's end ends it for good.
   */
  maxAt: number;
}

/** The state a genesis entry starts: it must name an owner key and be signed by it. */
export async function begin(signed: SignedEntry, fleet: string, incarnation: string): Promise<ChainState> {
  const g = signed.entry;
  if (g[N] !== 0 || g[OP] !== "genesis" || g[PREV] !== null) throw new RosterRefusal("the roster begins with a genesis entry (n 0, no previous)", 409);
  const owner = g[EXTRA];
  if (typeof owner !== "string" || !B64URL_32_RE.test(owner)) throw new RosterRefusal("the genesis entry does not name an owner key");
  if (g[1] !== fleet) throw new RosterRefusal("the genesis entry is of another fleet (" + String(g[1]) + ")");
  // Bound to this fleet object, so that the chain of an earlier fleet of the name cannot be put under this one.
  if (g[2] !== incarnation) throw new RosterRefusal("the genesis entry is of another incarnation of this fleet than this one (" + incarnation + ")");
  if (!(await verifyEntry(g, signed.sig, owner))) throw new RosterRefusal("the genesis entry is not signed by the owner key it names", 401);
  return {
    fleet,
    incarnation,
    owner,
    genesisOwner: owner,
    head: { n: 0, hash: await entryHash(signed) },
    live: new Map(),
    callers: new Map(),
    invites: new Map(),
    usedKeys: new Set([owner]),
    maxAt: g[5] as number,
  };
}

const needStr = (value: Scalar, what: string, op: string): string => {
  if (typeof value !== "string") throw new RosterRefusal("the " + op + " entry has no " + what);
  return value;
};
const needNum = (value: Scalar, what: string, op: string): number => {
  if (typeof value !== "number") throw new RosterRefusal("the " + op + " entry has no " + what);
  return value;
};

/** Who an invite was claimed by, as the words of a refusal say it. */
const byWords = (c: { n: number; device: string | null }): string => "entry " + c.n + (c.device !== null ? " (" + c.device + ")" : "");

/**
 * The state after one more entry, or a refusal: it has the next position, names the hash of the head, is of this fleet and
 * incarnation, is signed by the owner key (or, for a rotate-self, by the key the device holds its place with; for a claim, by the
 * invite key it names), and does something that can be done (adds a device that is not there, removes one that is; uses an invite
 * once, inside the time the owner signed). `trusted` skips the signatures, for an entry that was checked when it was stored.
 */
export async function extend(state: ChainState, signed: SignedEntry, trusted = false): Promise<ChainState> {
  const e = signed.entry;
  const op = e[OP] as RosterOp;
  if (op === "genesis") throw new RosterRefusal("a roster has one genesis entry", 409);
  if (e[N] !== state.head.n + 1) throw new RosterRefusal("the entry says it is entry " + String(e[N]) + ", and the next is " + (state.head.n + 1), 409);
  if (e[PREV] !== state.head.hash) throw new RosterRefusal("the entry does not follow the head of the roster (its previous hash differs)", 409);
  if (e[1] !== state.fleet || e[2] !== state.incarnation) throw new RosterRefusal("the entry is of another fleet or incarnation than the genesis");

  const device = e[DEVICE] as string | null;
  const current = device !== null ? state.live.get(device) : undefined;
  const at = e[5] as number;
  let signer: string | null;
  if (op === "rotate-self") signer = current?.spub ?? null;
  else if (op === "claim") {
    // R2, R3: a claim is signed by the key of an invite that came before it.
    const named = parseClaimExtra(e[EXTRA] as string | null)?.invitePub ?? "";
    if (!state.invites.has(named)) throw refuse("the claim names an invite key that no earlier entry made an invite of", "claim-no-invite", 409);
    signer = named;
  } else signer = state.owner;
  if (!trusted && (signer === null || !(await verifyEntry(e, signed.sig, signer)))) {
    throw refuse(
      "the entry (" + op + ") is not signed by " + (op === "rotate-self" ? "the key the device holds its place with" : op === "claim" ? "the invite key it names" : "the owner key"),
      op === "claim" ? "claim-bad-sig" : "bad-signature",
      401,
    );
  }

  const live = new Map(state.live);
  const callers = new Map(state.callers);
  let invites = state.invites;
  let usedKeys = state.usedKeys;
  // Copied when first changed: a chain is folded often, and most entries touch neither.
  const ownInvites = (): Map<string, InviteInfo> => (invites === state.invites ? (invites = new Map([...invites].map(([k, v]) => [k, { ...v }]))) : invites);
  const ownUsed = (): Set<string> => (usedKeys === state.usedKeys ? (usedKeys = new Set(usedKeys)) : usedKeys);
  let owner = state.owner;
  switch (op) {
    case "add": {
      const d = needStr(device, "device", op);
      const role = needStr(e[ROLE], "role", op);
      const xpub = needStr(e[XPUB], "key (xpub)", op);
      const from = needNum(e[SEQ_AT], "seqAt", op);
      const spub = needStr(e[SPUB], "signing key (spub)", op);
      if (live.has(d)) throw new RosterRefusal("the entry adds " + d + ", which is a member already", 409);
      live.set(d, { device: d, xpub, spub, role: role as RosterRole, from, n: e[N] as number });
      ownUsed().add(spub);
      break;
    }
    case "remove": {
      const d = needStr(device, "device", op);
      const until = needNum(e[SEQ_AT], "seqAt", op);
      if (current === undefined) throw new RosterRefusal("the entry removes " + d + ", which is not a member", 409);
      if (until < current.from) throw new RosterRefusal("the entry removes " + d + " from before it was added");
      live.delete(d);
      break;
    }
    case "rotate":
    case "rotate-self": {
      const d = needStr(device, "device", op);
      const from = needNum(e[SEQ_AT], "seqAt", op);
      if (current === undefined) throw new RosterRefusal("the entry changes the key of " + d + ", which is not a member", 409);
      if (from < current.from) throw new RosterRefusal("the entry changes the key of " + d + " from before it was added");
      const spub = needStr(e[SPUB], "signing key (spub)", op);
      let xpub: string | null;
      if (op === "rotate-self") {
        if (e[XPUB] !== null && e[XPUB] !== current.xpub) throw new RosterRefusal("a rotate-self does not change the key snapshots are sealed for, which only the owner may", 409);
        xpub = current.xpub;
      } else {
        xpub = needStr(e[XPUB], "key (xpub)", op);
      }
      live.set(d, { device: d, xpub, spub, role: current.role, from, n: e[N] as number });
      ownUsed().add(spub);
      break;
    }
    case "role": {
      const d = needStr(device, "device", op);
      const role = needStr(e[ROLE], "role", op);
      const from = needNum(e[SEQ_AT], "seqAt", op);
      if (current === undefined) throw new RosterRefusal("the entry changes the role of " + d + ", which is not a member", 409);
      if (from < current.from) throw new RosterRefusal("the entry changes the role of " + d + " from before it was added");
      live.set(d, { ...current, role: role as RosterRole, from, n: e[N] as number });
      break;
    }
    case "caller": {
      const key = needStr(e[SPUB], "key (spub)", op);
      callers.set(key, typeof e[EXTRA] === "string" ? e[EXTRA] : "");
      ownUsed().add(key);
      break;
    }
    case "caller-remove": {
      const key = needStr(e[SPUB], "key (spub)", op);
      if (!callers.delete(key)) throw new RosterRefusal("the entry removes a caller key that was not added", 409);
      break;
    }
    case "owner-rotate": {
      const next = needStr(e[EXTRA], "new owner key (extra)", op);
      if (typeof next !== "string" || !B64URL_32_RE.test(next)) throw new RosterRefusal("the entry names a new owner key that is not a key");
      owner = next;
      ownUsed().add(next);
      // R7b: the invites the old owner signed that nobody used end here: a new owner key is a decision about who may let machines in.
      for (const inv of ownInvites().values()) if (inv.claimedBy === undefined && inv.closedBy === undefined) inv.closedBy = e[N] as number;
      break;
    }
    case "invite": {
      // R1 (the form is parseSigned's)
      const pub = needStr(e[SPUB], "invite key (spub)", op);
      const role = e[ROLE] as InviteRole;
      const x = parseInviteExtra(e[EXTRA] as string | null)!;
      if (!(at < x.exp && x.exp <= at + INVITE_MAX_MS)) {
        throw refuse("the invite ends at " + x.exp + ", and an invite lasts more than 0 and at most " + INVITE_MAX_MS / 60_000 + " minutes from the time it was signed (" + at + ")", "invite-expiry");
      }
      if (at < state.maxAt) throw refuse("the invite is dated " + at + ", before an earlier entry (" + state.maxAt + "): an invite is not earlier than what came before it", "invite-before-maxat");
      if (state.usedKeys.has(pub)) throw refuse("the invite key is already a key of this fleet (an owner's, a member's, a caller's or another invite's)", "invite-key-reused");
      ownInvites().set(pub, { n: e[N] as number, pub, role, at, exp: x.exp, seqAt: e[SEQ_AT] as number | null, ...(x.witness !== undefined ? { witness: x.witness } : {}) });
      ownUsed().add(pub);
      break;
    }
    case "claim": {
      const { invitePub, pop, label } = parseClaimExtra(e[EXTRA] as string | null)!;
      const inv = state.invites.get(invitePub)!;
      const spub = needStr(e[SPUB], "key (spub)", op);
      const role = e[ROLE] as InviteRole;
      // R3 the proof that the claim's key is held by the one who made the claim.
      if (!trusted && !(await verifyPop({ fleet: state.fleet, incarnation: state.incarnation, invitePub, device, xpub: e[XPUB] as string | null, spub, role, label }, pop, spub))) {
        throw refuse("the claim does not carry the proof that its key (spub) is held by the one who claims", "claim-bad-pop", 401);
      }
      // R4 once, and not after the owner withdrew it.
      if (inv.claimedBy !== undefined) throw refuse("the claim uses an invite that " + byWords(inv.claimedBy) + " already used", "invite-used", 409);
      if (inv.closedBy !== undefined) throw refuse("the claim uses an invite that entry " + inv.closedBy + " withdrew", "invite-withdrawn", 409);
      // R5 within the time the owner signed, and not after an entry that is later than it.
      if (at <= inv.at) throw refuse("the claim is dated " + at + ", not after its invite (" + inv.at + ")", "claim-before-invite");
      if (at > inv.exp) throw refuse("the claim is dated " + at + ", after its invite ended (" + inv.exp + ")", "claim-expired");
      if (at < state.maxAt) {
        throw state.maxAt > inv.exp
          ? refuse("the claim uses an invite that ended at " + inv.exp + ": an entry dated " + state.maxAt + " came after that", "invite-dead", 409)
          : refuse("the claim is dated " + at + ", before an earlier entry (" + state.maxAt + ")", "claim-before-maxat");
      }
      // R6 the role, and what it brings.
      if (role !== inv.role) throw refuse("the claim is for the role " + role + ", and its invite is for " + inv.role, "claim-role-mismatch");
      if (spub === invitePub) throw refuse("the claim has the invite key as its own key (spub): the key a code makes is known to whoever saw the code", "claim-spub-is-invite-key");
      if (state.usedKeys.has(spub)) throw refuse("the claim has a key (spub) that is already a key of this fleet (an owner's, a member's, a caller's or an invite's)", "claim-key-reused");
      if (role === "caller") {
        callers.set(spub, label ?? "");
        ownInvites().get(invitePub)!.claimedBy = { n: e[N] as number, device: null };
      } else {
        const d = needStr(device, "device", op);
        const from = needNum(e[SEQ_AT], "seqAt", op);
        if (live.has(d)) throw refuse("the claim adds " + d + ", which is a member already", "claim-device-live", 409);
        if (from < (inv.seqAt ?? 0)) throw refuse("the claim is from the snapshot " + from + ", before the one its invite was made at (" + inv.seqAt + ")", "claim-seqat-low");
        live.set(d, { device: d, xpub: needStr(e[XPUB], "key (xpub)", op), spub, role: role as RosterRole, from, n: e[N] as number });
        ownInvites().get(invitePub)!.claimedBy = { n: e[N] as number, device: d };
      }
      ownUsed().add(spub);
      break;
    }
    case "uninvite": {
      // R7
      const pub = needStr(e[SPUB], "invite key (spub)", op);
      const inv = state.invites.get(pub);
      if (inv === undefined) throw refuse("the uninvite names an invite key that no earlier entry made an invite of", "uninvite-no-invite", 409);
      if (inv.claimedBy !== undefined) throw refuse("the uninvite names an invite that " + byWords(inv.claimedBy) + " already used", "uninvite-claimed", 409);
      if (inv.closedBy !== undefined) throw refuse("the uninvite names an invite that entry " + inv.closedBy + " already withdrew", "uninvite-twice", 409);
      ownInvites().get(pub)!.closedBy = e[N] as number;
      break;
    }
  }
  return {
    ...state,
    owner,
    live,
    callers,
    invites,
    usedKeys,
    maxAt: op !== "rotate-self" && at > state.maxAt ? at : state.maxAt,
    head: { n: e[N] as number, hash: await entryHash(signed) },
  };
}

/** The state a whole stored chain says. The signatures were checked when the entries were stored. */
export async function foldTrusted(entries: SignedEntry[], fleet: string, incarnation: string): Promise<ChainState | null> {
  if (entries.length === 0) return null;
  let state = await begin(entries[0]!, fleet, incarnation);
  for (let i = 1; i < entries.length; i++) state = await extend(state, entries[i]!, true);
  return state;
}
