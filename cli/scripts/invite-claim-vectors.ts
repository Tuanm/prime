// Makes api/witness/test/vectors/invite-claim.json: the cases every verifier of invites and claims (the CLI, the gateway, the witness) must
// agree on. Run it from cli/ (`bun scripts/invite-claim-vectors.ts`); cli/test/fleet-invite-vectors.test.ts fails when the file is not what
// this makes, and reads every case against the CLI's own checks. Everything is deterministic: the keys come from fixed seeds and Ed25519
// signatures are deterministic, so the file only changes when a rule does.
//
// File layout (all keys of an entry are base64url, as in the roster contract):
//   kat            keys and codes: RFC 8032 test 1, secrets -> invite keys, codes that parse and codes that do not (with the rule)
//   pop            proofs of possession: the fields, the key, and whether it verifies
//   chains[]       { name, note, chain: SignedEntry[], options?, expect }
//                    expect = { ok: true, head, maxAt, tenures, callers, invites }
//                           | { ok: false, code, failsAt, message }   failsAt: the first entry that is refused (the entries before it verify);
//                             `code` is the rule that refuses it, the same for every verifier; the message is the CLI's wording and is free for the others.
//   entries[]      { name, value, expect }   a lone value offered as a roster entry; held forms must be refused with code "held-form"
//   held           the held invite and claim (their own forms): valid ones, and the ways they are refused
//   witnessProofs  { name, fleetKey, fleet, incarnation, spub, proof, expect: { ok: true, kind: "claim", ... } | { ok: false, status, code } }   form 3
//
// `maxAt` is the latest `at` of any entry except a member's own key change (rotate-self), which is signed with the member's clock.

import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  base32Encode,
  deriveInviteKey,
  ed25519FromSeed,
  formatInviteCode,
  signHeldClaim,
  signHeldInvite,
  verifyHeldClaim,
  verifyHeldInvite,
} from "../src/fleet-invite.ts";
import {
  RosterError,
  checkEntryShape,
  entryBytes,
  entryHash,
  fleetKeyOf,
  ownerFingerprint,
  popBytes,
  signEntry,
  verifyChain,
  verifyPop,
  type OwnerKey,
  type PopFields,
  type RosterEntry,
  type SignedEntry,
  type VerifiedRoster,
} from "../src/fleet-roster.ts";

const sha = (s: string): Buffer => createHash("sha256").update(s).digest();
/** A key from a name: the same on every run. */
const keyOf = (name: string): OwnerKey => ed25519FromSeed(sha("prime-vectors/key/" + name));
const xpubOf = (name: string): string => sha("prime-vectors/xpub/" + name).toString("base64");
const secretOf = (name: string): Buffer => sha("prime-vectors/secret/" + name).subarray(0, 16);

const FLEET = "acme";
const INC = "inc-1";
const T0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;

const OWNER = keyOf("owner");
const OWNER2 = keyOf("owner2");
const FP = ownerFingerprint(OWNER.publicKey).replace(/-/g, "");

// ---- a raw chain builder: entries are made as given, so that what is wrong can be wrong in one place ----------------------------------

type Raw = {
  at?: number;
  op: string;
  device?: string | null;
  xpub?: string | null;
  spub?: string | null;
  role?: string | null;
  seqAt?: number | null;
  extra?: string | null;
};

class Chain {
  entries: SignedEntry[] = [];
  at = T0;
  constructor(readonly fleet = FLEET, readonly incarnation = INC) {}
  get head(): SignedEntry {
    return this.entries[this.entries.length - 1]!;
  }
  /** Add one entry as given, signed by `by` (the owner unless said). */
  push(f: Raw, by: OwnerKey = OWNER): SignedEntry {
    const entry = [
      "prime-roster-v1",
      this.fleet,
      this.incarnation,
      this.entries.length,
      this.entries.length === 0 ? null : entryHash(this.head),
      f.at ?? (this.at += 10),
      f.op,
      f.device ?? null,
      f.xpub ?? null,
      f.spub ?? null,
      f.role ?? null,
      f.seqAt ?? null,
      f.extra ?? null,
    ] as unknown as RosterEntry;
    const signed = { entry, sig: signEntry(entry, by.privateKeyPem) };
    this.entries.push(signed);
    return signed;
  }
  genesis(owner = OWNER): this {
    this.push({ op: "genesis", seqAt: 0, extra: owner.publicKey }, owner);
    return this;
  }
  add(device: string, role = "member", seqAt = 0): this {
    this.push({ op: "add", device, xpub: xpubOf(device), spub: keyOf(device).publicKey, role, seqAt });
    return this;
  }
  /** An invite by the owner, made from the key named `invite`. */
  invite(invite: string, f: { role?: string; at?: number; exp?: number; seqAt?: number | null; extra?: string | null; by?: OwnerKey; spub?: string; device?: string | null } = {}): this {
    const role = f.role ?? "member";
    const at = f.at ?? (this.at += 10);
    this.push(
      {
        at,
        op: "invite",
        spub: f.spub ?? keyOf("invite/" + invite).publicKey,
        role,
        device: f.device ?? null,
        seqAt: f.seqAt === undefined ? (role === "caller" ? null : 0) : f.seqAt,
        extra: f.extra === undefined ? "inv1:" + (f.exp ?? at + 10 * MIN) : f.extra,
      },
      f.by ?? OWNER,
    );
    return this;
  }
  /** The claim of the invite named `invite` by the machine named `device`. */
  claim(invite: string, device: string, f: ClaimOpts = {}): this {
    this.push(...claimRaw(this, invite, device, f));
    return this;
  }
  uninvite(invite: string, f: { by?: OwnerKey; extra?: string | null; role?: string | null; at?: number } = {}): this {
    this.push({ at: f.at, op: "uninvite", spub: keyOf("invite/" + invite).publicKey, extra: f.extra ?? null, role: f.role ?? null }, f.by ?? OWNER);
    return this;
  }
}

interface ClaimOpts {
  role?: string;
  at?: number;
  seqAt?: number | null;
  /** The key (name) the claim adds; default: the device's own. */
  key?: string;
  /** The key of the claim's own signature; default: the invite's. */
  signBy?: OwnerKey;
  /** The key that makes the pop; default: the claim's key. */
  popBy?: OwnerKey;
  /** What the pop covers instead of the claim's fields. */
  popFields?: Partial<PopFields>;
  label?: string;
  xpub?: string | null;
  deviceField?: string | null;
  spubField?: string;
  invitePubInExtra?: string;
  extra?: string;
  seqAtField?: number | null;
}

function claimRaw(chain: Chain, invite: string, device: string, f: ClaimOpts): [Raw, OwnerKey] {
  const inviteKey = keyOf("invite/" + invite);
  const role = f.role ?? "member";
  const key = keyOf(f.key ?? device);
  const spub = f.spubField ?? key.publicKey;
  const deviceField = f.deviceField !== undefined ? f.deviceField : role === "caller" ? null : device;
  const xpub = f.xpub !== undefined ? f.xpub : role === "caller" ? null : xpubOf(device);
  const invitePub = f.invitePubInExtra ?? inviteKey.publicKey;
  const label = role === "caller" && f.label !== undefined ? f.label : null;
  const fields: PopFields = { fleet: chain.fleet, incarnation: chain.incarnation, invitePub, device: deviceField, xpub, spub, role, label, ...f.popFields };
  const pop = cryptoSign(null, popBytes(fields), createPrivateKey((f.popBy ?? key).privateKeyPem)).toString("base64url");
  const extra = f.extra ?? "c1:" + invitePub + ":" + pop + (role === "caller" && f.label !== undefined ? ":" + f.label : "");
  return [
    {
      at: f.at,
      op: "claim",
      device: deviceField,
      xpub,
      spub,
      role,
      seqAt: f.seqAtField !== undefined ? f.seqAtField : role === "caller" ? null : (f.seqAt ?? 0),
      extra,
    },
    f.signBy ?? inviteKey,
  ];
}

/** genesis, and one member (dev-a): the start of most cases. */
const base = (): Chain => new Chain().genesis().add("dev-a");

// ---- the cases ------------------------------------------------------------------------------------------------------------------

interface OkCase {
  name: string;
  note: string;
  build: (c: Chain) => Chain | void;
  from?: () => Chain;
}
interface BadCase extends OkCase {
  code: string;
}

const ok: OkCase[] = [
  { name: "member-claim", note: "an invite and a claim: the claimed device is a member from the seqAt of the claim", build: (c) => c.invite("m1", { seqAt: 3 }).claim("m1", "dev-b", { seqAt: 3 }) },
  { name: "member-claim-later-seq", note: "a claim may be from a later snapshot than the invite was made at (the head moved)", build: (c) => c.invite("m1", { seqAt: 3 }).claim("m1", "dev-b", { seqAt: 9 }) },
  { name: "viewer-claim", note: "a viewer invite makes a viewer", build: (c) => c.invite("v1", { role: "viewer", seqAt: 2 }).claim("v1", "dev-v", { role: "viewer", seqAt: 2 }) },
  { name: "caller-claim", note: "a caller invite adds a caller key with its label, and no member", build: (c) => c.invite("c1", { role: "caller" }).claim("c1", "host", { role: "caller", label: "mac-mini", key: "host-caller" }) },
  { name: "caller-claim-no-label", note: "a caller claim without a label has the empty label", build: (c) => c.invite("c1", { role: "caller" }).claim("c1", "host", { role: "caller", key: "host-caller" }) },
  { name: "invite-with-witness", note: "an invite may name the witness a joiner posts to", build: (c) => c.invite("w1", { extra: "inv1:" + (T0 + 600_000) + ";https://witness.example.com:8443" }).claim("w1", "dev-b") },
  { name: "invite-one-hour", note: "an invite may last exactly one hour", build: (c) => c.invite("h1", { at: T0 + 1000, exp: T0 + 1000 + HOUR }).claim("h1", "dev-b", { at: T0 + 1001 }) },
  { name: "claim-at-expiry", note: "a claim dated exactly at the invite's end is in time", build: (c) => c.invite("e1", { at: T0 + 1000, exp: T0 + 1000 + 5 * MIN }).claim("e1", "dev-b", { at: T0 + 1000 + 5 * MIN }) },
  {
    name: "two-open-invites",
    note: "two invites may be open at once, and be used in either order while the times keep rising",
    build: (c) => c.invite("m1", { at: T0 + 1000 }).invite("m2", { at: T0 + 1001 }).claim("m2", "dev-c", { at: T0 + 1002 }).claim("m1", "dev-b", { at: T0 + 1003 }),
  },
  { name: "uninvite-open", note: "the owner withdraws an invite nobody used", build: (c) => c.invite("m1").uninvite("m1") },
  { name: "uninvite-after-expiry", note: "an uninvite is owner-signed and may be dated any time", build: (c) => c.invite("m1", { at: T0 + 1000 }).uninvite("m1", { at: T0 + 10 * HOUR }) },
  {
    name: "claimed-member-removed",
    note: "a member that came in by a claim is removed like any other",
    build: (c) => {
      c.invite("m1").claim("m1", "dev-b");
      c.push({ op: "remove", device: "dev-b", seqAt: 5 });
    },
  },
  {
    name: "claimed-member-rotates-itself",
    note: "a member that came in by a claim signs its own key change with the claimed key",
    build: (c) => {
      c.invite("m1").claim("m1", "dev-b");
      c.push({ op: "rotate-self", device: "dev-b", spub: keyOf("dev-b-2").publicKey, seqAt: 4 }, keyOf("dev-b"));
    },
  },
  {
    name: "member-clock-does-not-move-maxat",
    note: "a rotate-self is dated with the member's clock and does not count in maxAt: a far-future one does not stop the next invite",
    build: (c) => {
      c.push({ op: "rotate-self", device: "dev-a", spub: keyOf("dev-a-2").publicKey, seqAt: 1, at: T0 + 100 * HOUR }, keyOf("dev-a"));
      c.invite("m1", { at: T0 + 1000 }).claim("m1", "dev-b", { at: T0 + 1001 });
    },
  },
  {
    name: "claim-before-owner-rotate",
    note: "an invite that was used before the owner key changed stays used: the owner-rotate closes only the open ones",
    build: (c) => {
      c.invite("m1").claim("m1", "dev-b");
      c.push({ op: "owner-rotate", extra: OWNER2.publicKey });
    },
  },
  {
    name: "rotated-owner-invites",
    note: "an invite signed by the owner key an owner-rotate named is the owner's",
    build: (c) => {
      c.push({ op: "owner-rotate", extra: OWNER2.publicKey });
      c.invite("m1", { by: OWNER2 }).claim("m1", "dev-b");
    },
  },
  {
    name: "claim-after-uninvite-of-another",
    note: "the withdrawal of one invite does not touch another",
    build: (c) => c.invite("m1").invite("m2").uninvite("m1").claim("m2", "dev-b"),
  },
  {
    name: "other-fleet-name",
    note: "the chain of another fleet name verifies on its own (the fleet is part of everything signed)",
    from: () => new Chain("other", "inc-2").genesis().add("dev-a"),
    build: (c) => c.invite("m1").claim("m1", "dev-b"),
  },
];

const bad: BadCase[] = [
  // --- R1: the invite ---
  { name: "invite-role-owner", code: "invite-role", note: "an invite is for member, viewer or caller", build: (c) => c.invite("x", { role: "owner" }) },
  { name: "invite-no-role", code: "invite-role", note: "an invite names a role", build: (c) => { c.push({ op: "invite", spub: keyOf("invite/x").publicKey, role: null, seqAt: 0, extra: "inv1:" + (T0 + 600_000) }); } },
  { name: "invite-extra-garbage", code: "invite-extra", note: "the extra of an invite is inv1:<ms>", build: (c) => c.invite("x", { extra: "inv2:123" }) },
  { name: "invite-extra-http-witness", code: "invite-extra", note: "the witness an invite names is https", build: (c) => c.invite("x", { extra: "inv1:" + (T0 + 600_000) + ";http://witness.example.com" }) },
  { name: "invite-extra-null", code: "invite-extra", note: "an invite has an extra", build: (c) => { c.push({ op: "invite", spub: keyOf("invite/x").publicKey, role: "member", seqAt: 0, extra: null }); } },
  { name: "invite-expiry-before-at", code: "invite-expiry", note: "an invite ends after it is made", build: (c) => c.invite("x", { at: T0 + 1000, exp: T0 + 1000 }) },
  { name: "invite-expiry-too-long", code: "invite-expiry", note: "an invite lasts at most an hour", build: (c) => c.invite("x", { at: T0 + 1000, exp: T0 + 1000 + HOUR + 1 }) },
  { name: "invite-before-maxat", code: "invite-before-maxat", note: "an invite is not dated before an entry that came earlier", build: (c) => c.invite("x", { at: T0 + 1 }) },
  { name: "invite-device-named", code: "invite-fields", note: "an invite names no device", build: (c) => c.invite("x", { device: "dev-z" }) },
  { name: "invite-member-no-seqat", code: "invite-seqat", note: "an invite for a member has a seqAt", build: (c) => c.invite("x", { seqAt: null }) },
  { name: "invite-caller-with-seqat", code: "invite-seqat", note: "an invite for a caller has no seqAt", build: (c) => c.invite("x", { role: "caller", seqAt: 4 }) },
  { name: "invite-key-is-member-key", code: "invite-key-reused", note: "the invite key is no member's key", build: (c) => c.invite("x", { spub: keyOf("dev-a").publicKey }) },
  { name: "invite-key-is-genesis-owner", code: "invite-key-reused", note: "the invite key is not the owner's", build: (c) => c.invite("x", { spub: OWNER.publicKey }) },
  { name: "invite-key-is-current-owner", code: "invite-key-reused", note: "the invite key is not the current owner's, after an owner-rotate", build: (c) => { c.push({ op: "owner-rotate", extra: OWNER2.publicKey }); c.invite("x", { spub: OWNER2.publicKey, by: OWNER2 }); } },
  { name: "invite-key-is-earlier-invite", code: "invite-key-reused", note: "an invite key is made once", build: (c) => c.invite("x").invite("x") },
  { name: "invite-key-is-caller-key", code: "invite-key-reused", note: "the invite key is no caller's", build: (c) => { c.push({ op: "caller", spub: keyOf("some-caller").publicKey, extra: "mac" }); c.invite("x", { spub: keyOf("some-caller").publicKey }); } },
  { name: "invite-key-is-removed-callers-key", code: "invite-key-reused", note: "a key that was a caller's is never an invite key, removed or not", build: (c) => { c.push({ op: "caller", spub: keyOf("some-caller").publicKey, extra: "mac" }); c.push({ op: "caller-remove", spub: keyOf("some-caller").publicKey }); c.invite("x", { spub: keyOf("some-caller").publicKey }); } },
  { name: "invite-not-by-owner", code: "bad-signature", note: "an invite is the owner's signature", build: (c) => c.invite("x", { by: keyOf("stranger") }) },
  // --- R2, R3: the claim ---
  { name: "claim-of-unknown-invite", code: "claim-no-invite", note: "a claim names an invite an earlier entry made", build: (c) => c.claim("never-made", "dev-b") },
  { name: "claim-invite-not-yet", code: "claim-no-invite", note: "an invite made after the claim is not one the claim can name", build: (c) => c.claim("x", "dev-b").invite("x") },
  { name: "claim-signed-by-owner", code: "claim-bad-sig", note: "a claim is the invite key's signature, not the owner's", build: (c) => c.invite("x").claim("x", "dev-b", { signBy: OWNER }) },
  { name: "claim-signed-by-stranger", code: "claim-bad-sig", note: "a claim signed by a key that is not the invite's", build: (c) => c.invite("x").claim("x", "dev-b", { signBy: keyOf("stranger") }) },
  { name: "claim-pop-by-other-key", code: "claim-bad-pop", note: "the pop is the claim key's signature", build: (c) => c.invite("x").claim("x", "dev-b", { popBy: keyOf("stranger") }) },
  { name: "claim-pop-by-invite-key", code: "claim-bad-pop", note: "the invite key cannot make the pop (whoever saw the code can)", build: (c) => c.invite("x").claim("x", "dev-b", { popBy: keyOf("invite/x") }) },
  { name: "claim-pop-other-device", code: "claim-bad-pop", note: "the pop covers the device", build: (c) => c.invite("x").claim("x", "dev-b", { popFields: { device: "dev-q" } }) },
  { name: "claim-pop-other-xpub", code: "claim-bad-pop", note: "the pop covers the xpub", build: (c) => c.invite("x").claim("x", "dev-b", { popFields: { xpub: xpubOf("elsewhere") } }) },
  { name: "claim-pop-other-fleet", code: "claim-bad-pop", note: "the pop covers the fleet", build: (c) => c.invite("x").claim("x", "dev-b", { popFields: { fleet: "other" } }) },
  { name: "claim-pop-other-incarnation", code: "claim-bad-pop", note: "the pop covers the incarnation", build: (c) => c.invite("x").claim("x", "dev-b", { popFields: { incarnation: "inc-9" } }) },
  { name: "claim-pop-other-role", code: "claim-bad-pop", note: "the pop covers the role", build: (c) => c.invite("x", { role: "viewer" }).claim("x", "dev-b", { role: "viewer", popFields: { role: "member" } }) },
  { name: "caller-claim-pop-without-label", code: "claim-bad-pop", note: "the pop covers a caller's label", build: (c) => c.invite("x", { role: "caller" }).claim("x", "host", { role: "caller", label: "mac", popFields: { label: null } }) },
  // --- R4: once ---
  { name: "second-claim", code: "invite-used", note: "an invite is used once: a second claim refuses the whole chain", build: (c) => c.invite("x").claim("x", "dev-b").claim("x", "dev-c", { key: "dev-c" }) },
  { name: "second-claim-same-device", code: "invite-used", note: "an invite is used once, even by the same device", build: (c) => c.invite("x").claim("x", "dev-b").claim("x", "dev-b") },
  { name: "claim-after-uninvite", code: "invite-withdrawn", note: "a withdrawn invite is dead", build: (c) => c.invite("x").uninvite("x").claim("x", "dev-b") },
  // --- R5: the time ---
  { name: "claim-not-after-invite", code: "claim-before-invite", note: "a claim is dated after its invite", build: (c) => c.invite("x", { at: T0 + 1000 }).claim("x", "dev-b", { at: T0 + 1000 }) },
  { name: "claim-expired", code: "claim-expired", note: "a claim is dated within the invite", build: (c) => c.invite("x", { at: T0 + 1000, exp: T0 + 1000 + MIN }).claim("x", "dev-b", { at: T0 + 1000 + MIN + 1 }) },
  { name: "claim-before-maxat", code: "claim-before-maxat", note: "a claim is not dated before an entry that came earlier (the time only rises)", build: (c) => { c.invite("x", { at: T0 + 1000 }).push({ op: "caller", spub: keyOf("k").publicKey, extra: "k", at: T0 + 2000 }); c.claim("x", "dev-b", { at: T0 + 1500 }); } },
  { name: "claim-after-later-entry-past-expiry", code: "invite-dead", note: "an entry dated after the invite's end ends the invite for good: a claim dated in time but placed after it is refused", build: (c) => { c.invite("x", { at: T0 + 1000, exp: T0 + 1000 + MIN }).push({ op: "caller", spub: keyOf("k").publicKey, extra: "k", at: T0 + 1000 + 5 * MIN }); c.claim("x", "dev-b", { at: T0 + 1000 + 30_000 }); } },
  // --- R6: the role and what it brings ---
  { name: "claim-role-differs", code: "claim-role-mismatch", note: "a claim has the invite's role", build: (c) => c.invite("x", { role: "viewer" }).claim("x", "dev-b", { role: "member" }) },
  { name: "claim-role-owner", code: "claim-role", note: "a claim is never for the role owner", build: (c) => c.invite("x").claim("x", "dev-b", { role: "owner" }) },
  { name: "claim-caller-for-member-invite", code: "claim-role-mismatch", note: "a caller claim of a member invite", build: (c) => c.invite("x").claim("x", "host", { role: "caller", key: "host-caller" }) },
  { name: "claim-key-is-invite-key", code: "claim-spub-is-invite-key", note: "the claim's own key is not the invite key: whoever saw the code can make it", build: (c) => c.invite("x").claim("x", "dev-b", { key: "invite/x" }) },
  { name: "claim-key-is-member-key", code: "claim-key-reused", note: "the claim's key is no member's key", build: (c) => c.invite("x").claim("x", "dev-b", { key: "dev-a" }) },
  { name: "claim-key-is-owner-key", code: "claim-key-reused", note: "the claim's key is not the owner's", build: (c) => c.invite("x").claim("x", "dev-b", { spubField: OWNER.publicKey, popBy: OWNER }) },
  { name: "claim-key-is-another-invite-key", code: "claim-key-reused", note: "the claim's key is not any invite's", build: (c) => c.invite("x").invite("y").claim("x", "dev-b", { key: "invite/y" }) },
  { name: "claim-key-is-caller-key", code: "claim-key-reused", note: "the claim's key is no caller's", build: (c) => { c.push({ op: "caller", spub: keyOf("dev-b").publicKey, extra: "mac" }); c.invite("x").claim("x", "dev-b"); } },
  { name: "claim-device-is-member", code: "claim-device-live", note: "a device that is a member does not join again", build: (c) => c.invite("x").claim("x", "dev-a", { key: "dev-a-new" }) },
  { name: "claim-seqat-below-invite", code: "claim-seqat-low", note: "a claim is not from a snapshot before the one the invite was made at", build: (c) => c.invite("x", { seqAt: 5 }).claim("x", "dev-b", { seqAt: 4 }) },
  { name: "claim-member-no-device", code: "claim-fields", note: "the claim of a member invite names a device", build: (c) => c.invite("x").claim("x", "dev-b", { deviceField: null }) },
  { name: "claim-member-no-seqat", code: "claim-fields", note: "the claim of a member invite names a seqAt", build: (c) => c.invite("x").claim("x", "dev-b", { seqAtField: null }) },
  { name: "claim-member-no-xpub", code: "claim-fields", note: "the claim of a member invite names an xpub", build: (c) => c.invite("x").claim("x", "dev-b", { xpub: null }) },
  { name: "claim-bad-xpub", code: "claim-xpub", note: "the xpub of a claim is a member's key", build: (c) => c.invite("x").claim("x", "dev-b", { xpub: "not-a-key" }) },
  { name: "claim-caller-with-device", code: "claim-fields", note: "the claim of a caller invite names no device", build: (c) => c.invite("x", { role: "caller" }).claim("x", "host", { role: "caller", key: "host-caller", deviceField: "host" }) },
  { name: "claim-caller-with-seqat", code: "claim-fields", note: "the claim of a caller invite has no seqAt", build: (c) => c.invite("x", { role: "caller" }).claim("x", "host", { role: "caller", key: "host-caller", seqAtField: 3 }) },
  { name: "claim-member-with-label", code: "claim-fields", note: "only a caller claim has a label", build: (c) => c.invite("x").claim("x", "dev-b", { extra: "c1:" + keyOf("invite/x").publicKey + ":" + "A".repeat(86) + ":mine" }) },
  { name: "claim-extra-short", code: "claim-extra", note: "the extra of a claim is c1:<key>:<pop>", build: (c) => c.invite("x").claim("x", "dev-b", { extra: "c1:short" }) },
  { name: "claim-extra-label-chars", code: "claim-extra", note: "a caller label is letters, digits and . _ -", build: (c) => c.invite("x", { role: "caller" }).claim("x", "host", { role: "caller", key: "host-caller", extra: "c1:" + keyOf("invite/x").publicKey + ":" + "A".repeat(86) + ":has space" }) },
  // --- the role caller is no place in a fleet ---
  { name: "add-with-role-caller", code: "caller-role-misplaced", note: "an add never has the role caller", build: (c) => { c.push({ op: "add", device: "dev-b", xpub: xpubOf("dev-b"), spub: keyOf("dev-b").publicKey, role: "caller", seqAt: 0 }); } },
  { name: "role-change-to-caller", code: "caller-role-misplaced", note: "a role change never gives the role caller", build: (c) => { c.push({ op: "role", device: "dev-a", role: "caller", seqAt: 1 }); } },
  // --- R7: the withdrawal ---
  { name: "uninvite-unknown", code: "uninvite-no-invite", note: "an uninvite names an invite that was made", build: (c) => c.uninvite("never-made") },
  { name: "uninvite-claimed", code: "uninvite-claimed", note: "an invite that was used is not withdrawn: the owner removes the member", build: (c) => c.invite("x").claim("x", "dev-b").uninvite("x") },
  { name: "uninvite-twice", code: "uninvite-twice", note: "an invite is withdrawn once", build: (c) => c.invite("x").uninvite("x").uninvite("x") },
  { name: "uninvite-not-by-owner", code: "bad-signature", note: "an uninvite is the owner's signature", build: (c) => c.invite("x").uninvite("x", { by: keyOf("invite/x") }) },
  {
    name: "claim-after-owner-rotate",
    code: "invite-withdrawn",
    note: "an owner-rotate closes the open invites of the old owner: a claim of one after it is refused",
    build: (c) => {
      c.invite("m1");
      c.push({ op: "owner-rotate", extra: OWNER2.publicKey });
      c.claim("m1", "dev-b");
    },
  },
  {
    name: "uninvite-after-owner-rotate",
    code: "uninvite-twice",
    note: "an invite the owner-rotate closed is already withdrawn: an uninvite of it is refused",
    build: (c) => {
      c.invite("m1");
      c.push({ op: "owner-rotate", extra: OWNER2.publicKey });
      c.uninvite("m1", { by: OWNER2 });
    },
  },
  { name: "uninvite-with-extra", code: "uninvite-fields", note: "an uninvite names only the invite key", build: (c) => c.invite("x").uninvite("x", { extra: "why" }) },
  { name: "uninvite-with-role", code: "uninvite-fields", note: "an uninvite names only the invite key", build: (c) => c.invite("x").uninvite("x", { role: "member" }) },
  // --- the held forms are never entries ---
  {
    name: "held-invite-as-entry",
    code: "held-form",
    note: "a held invite signed by the owner, offered as an entry of the chain: refused by its tag",
    build: (c) => {
      c.invite("x");
      const form = ["prime-invite-held-v1", FLEET, INC, keyOf("invite/h").publicKey, "member", T0 + 600_000, null, T0, "auto"];
      c.entries.push({ entry: form as unknown as RosterEntry, sig: cryptoSign(null, entryBytes(form), createPrivateKey(OWNER.privateKeyPem)).toString("base64url") });
    },
  },
  {
    name: "held-claim-as-entry",
    code: "held-form",
    note: "a held claim offered as an entry of the chain: refused by its tag",
    build: (c) => {
      c.invite("x");
      const form = ["prime-claim-held-v1", FLEET, INC, keyOf("invite/x").publicKey, "dev-b", xpubOf("dev-b"), keyOf("dev-b").publicKey, "member", T0 + 20, null];
      c.entries.push({ entry: form as unknown as RosterEntry, sig: cryptoSign(null, entryBytes(form), createPrivateKey(keyOf("invite/x").privateKeyPem)).toString("base64url") });
    },
  },
  {
    name: "held-invite-padded-to-13",
    code: "held-form",
    note: "a held invite padded to 13 places is still its tag: refused",
    build: (c) => {
      const form = ["prime-invite-held-v1", FLEET, INC, keyOf("invite/h").publicKey, "member", T0 + 600_000, null, T0, "auto", null, null, null, null];
      c.entries.push({ entry: form as unknown as RosterEntry, sig: cryptoSign(null, entryBytes(form), createPrivateKey(OWNER.privateKeyPem)).toString("base64url") });
    },
  },
];

// ---- running them -------------------------------------------------------------------------------------------------------------------

const asJson = (v: VerifiedRoster): Record<string, unknown> => ({
  ok: true,
  head: v.head,
  maxAt: v.maxAt,
  tenures: v.tenures.map((t) => ({ device: t.device, xpub: t.xpub, spub: t.spub, role: t.role, from: t.from, until: t.until, n: t.n })),
  callers: v.callers.map((c) => ({ spub: c.spub, label: c.label, n: c.n })),
  invites: [...v.invites.values()].map((i) => ({ pub: i.pub, n: i.n, role: i.role, at: i.at, exp: i.exp, seqAt: i.seqAt, ...(i.witness !== undefined ? { witness: i.witness } : {}), ...(i.claimedBy !== undefined ? { claimedBy: i.claimedBy } : {}), ...(i.closedBy !== undefined ? { closedBy: i.closedBy } : {}) })),
});

function run(chain: unknown[]): { ok: true; v: VerifiedRoster } | { ok: false; code: string | undefined; message: string } {
  try {
    return { ok: true, v: verifyChain(chain) };
  } catch (err) {
    if (err instanceof RosterError) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

/** The first entry that is refused: the smallest prefix that fails. */
function failsAt(chain: unknown[]): number {
  for (let k = 1; k <= chain.length; k++) if (!run(chain.slice(0, k)).ok) return k - 1;
  return -1;
}

// ---- the witness's form 3 --------------------------------------------------------------------------------------------------------

function witnessProofs(): unknown[] {
  const out: unknown[] = [];
  const make = (invite: { role?: string; seqAt?: number | null; by?: OwnerKey; extra?: string | null; at?: number }, claim: ClaimOpts & { device?: string }): { fleetKey: string; c: Chain } => {
    const c = new Chain().genesis();
    c.invite("w", { at: invite.at ?? T0 + 1000, role: invite.role ?? "member", ...(invite.seqAt !== undefined ? { seqAt: invite.seqAt } : {}), ...(invite.by ? { by: invite.by } : {}), ...(invite.extra !== undefined ? { extra: invite.extra } : {}) });
    c.claim("w", claim.device ?? "dev-b", { at: T0 + 1001, ...claim });
    return { fleetKey: fleetKeyOf(c.entries[0]!.entry), c };
  };
  const push = (name: string, m: { fleetKey: string; c: Chain }, expect: Record<string, unknown>, change?: (p: Record<string, unknown>) => Record<string, unknown>, spub?: string): void => {
    const claim = m.c.entries[2]!;
    const proof = { genesis: m.c.entries[0]!.entry, invite: m.c.entries[1]!, entry: claim.entry, sig: claim.sig };
    out.push({ name, fleetKey: m.fleetKey, fleet: FLEET, incarnation: INC, spub: spub ?? (claim.entry[9] as string), proof: change ? change(proof) : proof, expect });
  };
  const A = (device: string, n: number, role = "member"): Record<string, unknown> => ({ ok: true, kind: "claim", owner: OWNER.publicKey, device, n, invite: keyOf("invite/w").publicKey, role });
  const R = (status: number, code: string): Record<string, unknown> => ({ ok: false, status, code });

  push("form3-member", make({}, {}), A("dev-b", 2));
  push("form3-viewer", make({ role: "viewer" }, { role: "viewer" }), A("dev-b", 2, "viewer"));
  push("form3-caller-invite", make({ role: "caller", seqAt: null }, { role: "caller", key: "host-caller", device: "host" }), R(401, "proof-role"));
  push("form3-role-differs", make({ role: "viewer" }, { role: "member" }), R(401, "proof-role"));
  push("form3-claim-key-is-invite-key", make({}, { key: "invite/w" }), R(401, "claim-spub-is-invite-key"));
  push("form3-bad-pop", make({}, { popBy: keyOf("stranger") }), R(401, "claim-bad-pop"));
  push("form3-claim-not-by-invite-key", make({}, { signBy: keyOf("stranger") }), R(401, "claim-bad-sig"));
  push("form3-invite-not-by-owner", make({ by: keyOf("stranger") }, {}), R(401, "invite-bad-sig"));
  {
    // The claim's extra names another invite key than the invite carried.
    const m = make({}, {});
    push("form3-invite-is-not-the-one-named", m, R(401, "proof-invite-mismatch"), (p) => ({ ...p, invite: new Chain().genesis().invite("other", { at: T0 + 1000 }).entries[1] }));
  }
  push("form3-claim-before-invite", make({ at: T0 + 2000 }, { at: T0 + 1001 }), R(401, "proof-order"), (p) => {
    // The order of entries is their `n`: a claim whose n is not above the invite's (signed again, so that only this is wrong).
    const claim = (p.entry as RosterEntry).slice() as RosterEntry;
    claim[3] = 1;
    return { ...p, entry: claim, sig: signEntry(claim, keyOf("invite/w").privateKeyPem) };
  });
  push("form3-held-invite-as-invite", make({}, {}), R(400, "held-form"), (p) => ({ ...p, invite: { entry: ["prime-invite-held-v1", FLEET, INC, keyOf("invite/w").publicKey, "member", T0 + 600_000, null, T0, "auto"], sig: (p.invite as SignedEntry).sig } }));
  push("form3-held-claim-as-entry", make({}, {}), R(400, "held-form"), (p) => ({ ...p, entry: ["prime-claim-held-v1", FLEET, INC, keyOf("invite/w").publicKey, "dev-b", xpubOf("dev-b"), keyOf("dev-b").publicKey, "member", T0 + 1001, null] }));
  {
    // A whole proof of another fleet, offered for this one: the entries are of the fleet "other".
    const other = new Chain("other", INC).genesis();
    other.invite("w", { at: T0 + 1000 }).claim("w", "dev-b", { at: T0 + 1001 });
    push("form3-other-fleet", { fleetKey: fleetKeyOf(other.entries[0]!.entry), c: other }, R(400, "proof-fleet"));
  }
  return out;
}

// ---- the file ---------------------------------------------------------------------------------------------------------------------------

export function buildVectors(): Record<string, unknown> {
  const chains: unknown[] = [];
  for (const c of ok) {
    const chain = c.from ? c.from() : base();
    c.build(chain);
    const r = run(chain.entries);
    if (!r.ok) throw new Error("vector " + c.name + " should verify: " + r.message);
    chains.push({ name: c.name, note: c.note, ...(chain.fleet !== FLEET ? { options: { fleet: chain.fleet } } : {}), chain: chain.entries, expect: asJson(r.v) });
  }
  for (const c of bad) {
    const chain = base();
    c.build(chain);
    const r = run(chain.entries);
    if (r.ok) throw new Error("vector " + c.name + " should be refused");
    if (r.code !== c.code) throw new Error("vector " + c.name + " is refused with the code " + r.code + " (" + r.message + "), not " + c.code);
    const at = failsAt(chain.entries);
    chains.push({ name: c.name, note: c.note, chain: chain.entries, expect: { ok: false, code: r.code, failsAt: at, message: r.message } });
  }

  const codes = ["alpha", "beta", "gamma"].map((n, i) => {
    const code = { fleet: ["acme", "a", "credio-2"][i]!, secret: secretOf(n), ownerFp: FP };
    return { fleet: code.fleet, secretHex: code.secret.toString("hex"), ownerFp: FP, code: formatInviteCode(code), secretBase32: base32Encode(code.secret), invitePub: deriveInviteKey(code).publicKey };
  });
  const goodCode = codes[0]!.code;
  const badCodes = [
    { name: "no-fingerprint", code: goodCode.slice(0, goodCode.indexOf("~")), error: "code-no-fp" },
    { name: "bad-fingerprint", code: goodCode.slice(0, goodCode.indexOf("~")) + "~SHORT", error: "code-fp" },
    { name: "wrong-prefix", code: goodCode.replace("pf1.", "pf2."), error: "code-form" },
    { name: "uppercase-fleet", code: goodCode.replace("acme", "ACME"), error: "code-fleet" },
    { name: "dot-in-fleet", code: goodCode.replace("acme.", "ac.me."), error: "code-form" },
    { name: "secret-too-short", code: goodCode.replace(/\.[A-Z2-7]{26}~/, ".ABCDEFGH~"), error: "code-secret" },
    { name: "secret-bad-alphabet", code: goodCode.replace(/\.[A-Z2-7]{26}~/, "." + "1".repeat(26) + "~"), error: "code-secret" },
    { name: "secret-not-canonical", code: goodCode.replace(/\.([A-Z2-7]{25})([A-Z2-7])~/, (_m, a: string, b: string) => "." + a + BASE32_NONCANON(b) + "~"), error: "code-noncanonical" },
  ];
  const popFields: PopFields = { fleet: FLEET, incarnation: INC, invitePub: keyOf("invite/x").publicKey, device: "dev-b", xpub: xpubOf("dev-b"), spub: keyOf("dev-b").publicKey, role: "member", label: null };
  const popOf = (f: PopFields, by: OwnerKey): string => cryptoSign(null, popBytes(f), createPrivateKey(by.privateKeyPem)).toString("base64url");
  const pops = [
    { name: "member", fields: popFields, pop: popOf(popFields, keyOf("dev-b")), valid: true },
    { name: "caller-with-label", fields: { ...popFields, device: null, xpub: null, role: "caller", label: "mac" }, pop: popOf({ ...popFields, device: null, xpub: null, role: "caller", label: "mac" }, keyOf("dev-b")), valid: true },
    { name: "other-key", fields: popFields, pop: popOf(popFields, keyOf("stranger")), valid: false },
    { name: "other-field", fields: { ...popFields, role: "viewer" }, pop: popOf(popFields, keyOf("dev-b")), valid: false },
  ];
  for (const p of pops) if (verifyPop(p.fields, p.pop, p.fields.spub) !== p.valid) throw new Error("pop vector " + p.name);

  // Lone values offered as roster entries.
  const heldForms = heldVectors();
  const entries = [
    { name: "held-invite", value: heldForms.invite.form, expect: { ok: false, code: "held-form" } },
    { name: "held-claim", value: heldForms.claim.form, expect: { ok: false, code: "held-form" } },
    { name: "held-invite-padded", value: [...heldForms.invite.form, null, null, null, null], expect: { ok: false, code: "held-form" } },
    { name: "held-tag-in-a-roster-entry", value: ["prime-invite-held-v1", ...new Array(12).fill(null)], expect: { ok: false, code: "held-form" } },
  ];
  for (const e of entries) {
    try {
      checkEntryShape(e.value);
      throw new Error("entry vector " + e.name + " should be refused");
    } catch (err) {
      if (!(err instanceof RosterError) || err.code !== "held-form") throw err;
    }
  }

  return {
    version: 1,
    about: "Shared vectors of invites and claims (made by cli/scripts/invite-claim-vectors.ts). See the header of that file for the layout.",
    constants: { inviteMaxMs: HOUR, popTag: "prime-claim-pop-v1", lateClaimGraceMs: 10 * MIN },
    keys: { owner: OWNER.publicKey, ownerFp: FP, owner2: OWNER2.publicKey },
    kat: {
      rfc8032Test1: {
        seedHex: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        publicHex: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        signatureOfEmptyHex: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
      },
      hkdf: { salt: "prime-fleet-invite-v1", info: "<fleet>\\n<FP26 without dashes, upper case>", length: 32 },
      codes,
      badCodes,
    },
    pop: pops,
    chains,
    entries,
    held: heldForms.cases,
    witnessProofs: witnessProofs(),
  };
}

function BASE32_NONCANON(ch: string): string {
  // The last character of a canonical secret has its last two bits zero: set one of them.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  return alphabet[alphabet.indexOf(ch) | 1]!;
}

function heldVectors(): { invite: ReturnType<typeof signHeldInvite>; claim: ReturnType<typeof signHeldClaim>; cases: unknown[] } {
  const invKey = keyOf("invite/h");
  const invite = signHeldInvite(OWNER, { fleet: FLEET, incarnation: INC, invitePub: invKey.publicKey, role: "member", expMs: T0 + 10 * MIN, label: null, createdAt: T0, gate: "auto" });
  const claim = signHeldClaim(invKey, { fleet: FLEET, incarnation: INC, invitePub: invKey.publicKey, device: "dev-b", xpub: xpubOf("dev-b"), role: "member", at: T0 + 1000, key: keyOf("dev-b") });
  const approve = signHeldInvite(OWNER, { fleet: FLEET, incarnation: INC, invitePub: invKey.publicKey, role: "caller", expMs: T0 + 10 * MIN, label: "mac", createdAt: T0, gate: "approve" });
  const callerClaim = signHeldClaim(invKey, { fleet: FLEET, incarnation: INC, invitePub: invKey.publicKey, device: null, xpub: null, role: "caller", at: T0 + 1000, label: "mac", key: keyOf("host-caller") });
  const cases: unknown[] = [];
  const inviteCase = (name: string, held: unknown, ownerPub: string, valid: boolean, note: string): void => {
    cases.push({ name, kind: "invite", note, held, ownerPub, expect: { valid } });
  };
  const claimCase = (name: string, held: unknown, valid: { sig: boolean; pop: boolean }, note: string): void => {
    cases.push({ name, kind: "claim", note, held, expect: valid });
  };
  inviteCase("invite-valid", invite, OWNER.publicKey, true, "a held invite signed by the owner");
  inviteCase("invite-approve-valid", approve, OWNER.publicKey, true, "a held invite with the gate approve");
  inviteCase("invite-other-owner", invite, OWNER2.publicKey, false, "signed by another key than the owner it is checked against");
  inviteCase("invite-field-changed", { form: invite.form.map((x, i) => (i === 8 ? "approve" : x)), sig: invite.sig }, OWNER.publicKey, false, "the gate changed after the signature");
  claimCase("claim-valid", claim, { sig: true, pop: true }, "a held claim: the invite key's signature and the claim key's pop");
  claimCase("claim-caller-valid", callerClaim, { sig: true, pop: true }, "a held claim of a caller with its label");
  claimCase("claim-spub-swapped", { form: claim.form.map((x, i) => (i === 6 ? keyOf("stranger").publicKey : x)), sig: claim.sig, pop: claim.pop }, { sig: false, pop: false }, "the claim's key swapped for another");
  claimCase("claim-pop-of-other-key", { form: claim.form, sig: claim.sig, pop: signHeldClaim(invKey, { fleet: FLEET, incarnation: INC, invitePub: invKey.publicKey, device: "dev-b", xpub: xpubOf("dev-b"), role: "member", at: T0 + 1000, key: keyOf("stranger") }).pop }, { sig: true, pop: false }, "the pop made by another key than the claim's");
  claimCase("claim-signed-by-owner", signHeldClaimBy(OWNER, claim), { sig: false, pop: true }, "the claim signed by the owner instead of the invite key");
  for (const c of cases as Array<{ kind: string; held: never; expect: unknown; name: string }>) {
    const got = c.kind === "invite" ? { valid: verifyHeldInvite(c.held, (c as unknown as { ownerPub: string }).ownerPub) } : verifyHeldClaim(c.held);
    if (JSON.stringify(got) !== JSON.stringify(c.expect)) throw new Error("held vector " + c.name + " is " + JSON.stringify(got));
  }
  return { invite, claim, cases };
}

function signHeldClaimBy(by: OwnerKey, claim: ReturnType<typeof signHeldClaim>): unknown {
  return { form: claim.form, sig: cryptoSign(null, Buffer.from(JSON.stringify(claim.form), "utf8"), createPrivateKey(by.privateKeyPem)).toString("base64url"), pop: claim.pop };
}

export const VECTORS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "api", "witness", "test", "vectors", "invite-claim.json");

export function vectorsText(): string {
  return JSON.stringify(buildVectors(), null, 1) + "\n";
}

if (import.meta.main) {
  writeFileSync(VECTORS_PATH, vectorsText());
  process.stdout.write("wrote " + VECTORS_PATH + "\n");
}
