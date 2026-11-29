// A roster chain that holds invites and claims, made with the builders a machine uses (fleet-invite.ts): what it says, what each rule refuses (with the
// code and the words), and what 26.11.53 makes of such a chain (it refuses every operation it does not know, and reads the ones it does).
import { describe, expect, test } from "bun:test";

import { deriveInviteKey, positionAfter, signChainClaim, signInvite, signUninvite, type ClaimFields } from "../src/fleet-invite";
import { RosterError, checkEntryShape, entryHash, generateOwnerKey, makeEntry, ownerFingerprint, signEntry, verifyChain, type OwnerKey, type RosterEntry, type SignedEntry, type VerifiedRoster } from "../src/fleet-roster";
import { applyTestTimeout } from "./setup";
import { verifyChain as verifyChain2653 } from "./fixtures/fleet-roster-26.11.53";

applyTestTimeout();

const owner = generateOwnerKey();
const XPUB = Buffer.alloc(32, 7).toString("base64");
const inviteKeyOf = (name: string): OwnerKey => deriveInviteKey({ fleet: "acme", secret: Buffer.alloc(16, name.charCodeAt(0)), ownerFp: ownerFingerprint(owner.publicKey).replace(/-/g, "") });

class Chain {
  entries: SignedEntry[] = [];
  at = 10_000;
  constructor() {
    this.push({ op: "genesis", seqAt: 0, extra: owner.publicKey });
  }
  get v(): VerifiedRoster {
    return verifyChain(this.entries);
  }
  push(f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at"> & { at?: number }, by: OwnerKey = owner): SignedEntry {
    const last = this.entries[this.entries.length - 1];
    const entry = makeEntry({ fleet: "acme", incarnation: "inc-1", n: this.entries.length, prevHash: last ? entryHash(last) : null, ...f, at: f.at ?? (this.at += 10) });
    const signed = { entry, sig: signEntry(entry, by.privateKeyPem) };
    this.entries.push(signed);
    return signed;
  }
  add(device: string, seqAt = 0, role = "member"): this {
    this.push({ op: "add", device, xpub: XPUB, spub: generateOwnerKey().publicKey, role, seqAt });
    return this;
  }
  /** An invite, signed as the owner's machine makes it. */
  invite(name: string, f: { role?: "member" | "viewer" | "caller"; seqAt?: number | null; ttl?: number; at?: number } = {}): { pub: string; at: number; exp: number } {
    const role = f.role ?? "member";
    const at = f.at ?? (this.at += 10);
    const exp = at + (f.ttl ?? 600_000);
    const key = inviteKeyOf(name);
    this.entries.push(signInvite(owner, positionAfter(this.v), { at, role, invitePub: key.publicKey, expMs: exp, seqAt: f.seqAt === undefined ? (role === "caller" ? null : 0) : f.seqAt }));
    return { pub: key.publicKey, at, exp };
  }
  claim(name: string, f: Partial<ClaimFields> & { key?: OwnerKey } = {}): OwnerKey {
    const inviteKey = inviteKeyOf(name);
    const role = f.role ?? "member";
    const key = f.key ?? generateOwnerKey();
    this.entries.push(
      signChainClaim(inviteKey, positionAfter(this.v), {
        at: f.at ?? (this.at += 10),
        invitePub: inviteKey.publicKey,
        role,
        device: role === "caller" ? null : (f.device ?? "dev-b"),
        xpub: role === "caller" ? null : (f.xpub ?? XPUB),
        seqAt: role === "caller" ? null : (f.seqAt ?? 0),
        key,
        ...(f.label !== undefined ? { label: f.label } : {}),
      }),
    );
    return key;
  }
}

const refused = (chain: SignedEntry[]): RosterError => {
  try {
    verifyChain(chain);
  } catch (err) {
    if (err instanceof RosterError) return err;
    throw err;
  }
  throw new Error("the chain was accepted");
};

describe("an invite and its claim", () => {
  test("a member that claims is a member from the snapshot it names, with the keys it brought", () => {
    const c = new Chain().add("dev-a");
    c.invite("m", { seqAt: 3 });
    const key = c.claim("m", { device: "dev-b", seqAt: 4 });
    const v = c.v;
    expect(v.tenures.find((t) => t.device === "dev-b")).toEqual({ device: "dev-b", xpub: XPUB, spub: key.publicKey, role: "member", from: 4, until: null, n: 3 });
    const inv = v.invites.get(inviteKeyOf("m").publicKey)!;
    expect(inv.claimedBy).toEqual({ n: 3, device: "dev-b" });
    expect(inv.seqAt).toBe(3);
    expect(v.maxAt).toBe(c.at);
  });

  test("a viewer invite makes a viewer, and a caller invite makes a caller key and no member", () => {
    const c = new Chain().add("dev-a");
    c.invite("v", { role: "viewer", seqAt: 1 });
    c.claim("v", { role: "viewer", device: "dev-v", seqAt: 1 });
    c.invite("c", { role: "caller" });
    const key = c.claim("c", { role: "caller", label: "mac-mini" });
    expect(c.v.tenures.find((t) => t.device === "dev-v")!.role).toBe("viewer");
    expect(c.v.callers).toEqual([{ spub: key.publicKey, label: "mac-mini", n: 5 }]);
    expect(c.v.tenures.map((t) => t.device).sort()).toEqual(["dev-a", "dev-v"]);
  });

  test("the owner can remove a member that claimed, and the member can change its own signing key", () => {
    const c = new Chain().add("dev-a");
    c.invite("m");
    const key = c.claim("m", { device: "dev-b" });
    const next = generateOwnerKey();
    c.push({ op: "rotate-self", device: "dev-b", spub: next.publicKey, seqAt: 2 }, key);
    expect(c.v.tenures.filter((t) => t.device === "dev-b").map((t) => [t.spub, t.until])).toEqual([[key.publicKey, 2], [next.publicKey, null]]);
    c.push({ op: "remove", device: "dev-b", seqAt: 3 });
    expect(c.v.tenures.filter((t) => t.device === "dev-b" && t.until === null)).toEqual([]);
  });

  test("a withdrawn invite that nobody used, and a new one after it", () => {
    const c = new Chain().add("dev-a");
    const inv = c.invite("m");
    c.entries.push(signUninvite(owner, positionAfter(c.v), { at: (c.at += 10), invitePub: inv.pub }));
    expect(c.v.invites.get(inv.pub)!.closedBy).toBe(3);
    c.invite("n");
    c.claim("n");
    expect(c.v.tenures).toHaveLength(2);
  });
});

describe("what each rule refuses, in its own words", () => {
  test("R1 an invite of more than an hour, or of none; an invite dated before an earlier entry; an invite key that is any key of the fleet", () => {
    const base = (): Chain => new Chain().add("dev-a");
    let c = base();
    c.invite("m", { ttl: 3_600_000 });
    expect(c.v.invites.size).toBe(1); // an hour is allowed ...
    c = base();
    c.invite("m", { ttl: 3_600_001 }); // ... the next millisecond is not (the builder signs it, the chain refuses it)
    // The builder's own verification of the head is what throws: the invite is the last entry.
    expect(() => c.v).toThrow(RosterError);
    expect(refused(c.entries).code).toBe("invite-expiry");
    expect(refused(c.entries).message).toBe("entry 2 (invite) ends at " + (c.entries[2]!.entry[5] as number + 3_600_001) + ", and an invite lasts more than 0 and at most 60 minutes from the time it was signed (" + c.entries[2]!.entry[5] + ")");
    c = base();
    c.invite("m", { at: 5 });
    expect(refused(c.entries).code).toBe("invite-before-maxat");
    c = base();
    const dev = c.entries[1]!.entry[9] as string;
    c.push({ op: "invite", spub: dev, role: "member", seqAt: 0, extra: "inv1:" + (c.at + 1000) });
    expect(refused(c.entries).code).toBe("invite-key-reused");
  });

  test("R4 the second claim of an invite refuses the whole chain, and a claim of a withdrawn one", () => {
    const c = new Chain().add("dev-a");
    const inv = c.invite("m");
    c.claim("m", { device: "dev-b" });
    const ok = c.entries.slice();
    c.claim("m", { device: "dev-c" });
    const err = refused(c.entries);
    expect(err.code).toBe("invite-used");
    expect(err.message).toBe("entry 4 (claim) uses an invite that entry 3 already used (dev-b)");
    expect(verifyChain(ok).invites.get(inv.pub)!.claimedBy!.device).toBe("dev-b");

    const w = new Chain();
    const inv2 = w.invite("m");
    w.entries.push(signUninvite(owner, positionAfter(w.v), { at: (w.at += 10), invitePub: inv2.pub }));
    w.claim("m");
    expect(refused(w.entries).code).toBe("invite-withdrawn");
  });

  test("R5 a claim dated after the invite's end, or after an entry that came later than that end", () => {
    const c = new Chain().add("dev-a");
    const inv = c.invite("m", { ttl: 60_000 });
    const ok = c.entries.slice();
    c.claim("m", { at: inv.exp + 1 });
    expect(refused(c.entries).code).toBe("claim-expired");
    // Any later entry dated after the end ends the invite for good, whatever the claim says it is dated.
    const late = new Chain().add("dev-a");
    const inv2 = late.invite("m", { ttl: 60_000 });
    late.push({ op: "caller", spub: generateOwnerKey().publicKey, extra: "later", at: inv2.exp + 5 * 60_000 });
    late.claim("m", { at: inv2.exp - 1_000 });
    const err = refused(late.entries);
    expect(err.code).toBe("invite-dead");
    expect(err.message).toContain("an entry dated " + (inv2.exp + 5 * 60_000) + " came after that");
    // The same claim, in time and in place, is taken.
    const fine = verifyChain([...ok, signChainClaim(inviteKeyOf("m"), positionAfter(verifyChain(ok)), { at: inv.exp, invitePub: inv.pub, role: "member", device: "dev-b", xpub: XPUB, seqAt: 0, key: generateOwnerKey() })]);
    expect(fine.tenures.some((t) => t.device === "dev-b")).toBe(true);
  });

  test("R6 the claim's key is never the invite key (known to whoever saw the code), never a key the fleet has", () => {
    const c = new Chain().add("dev-a");
    c.invite("m");
    c.claim("m", { key: inviteKeyOf("m") });
    const err = refused(c.entries);
    expect(err.code).toBe("claim-spub-is-invite-key");
    expect(err.message).toContain("the key a code makes is known to whoever saw the code");

    const d = new Chain().add("dev-a");
    d.invite("m");
    d.claim("m", { key: owner });
    expect(refused(d.entries).code).toBe("claim-key-reused");

    const e = new Chain().add("dev-a");
    e.invite("m");
    e.claim("m", { device: "dev-a" });
    expect(refused(e.entries).code).toBe("claim-device-live");
  });

  test("R6 the claim is from a snapshot at or after the invite's, and has the invite's role", () => {
    const c = new Chain().add("dev-a");
    c.invite("m", { seqAt: 5 });
    c.claim("m", { seqAt: 4 });
    expect(refused(c.entries).code).toBe("claim-seqat-low");
    const d = new Chain().add("dev-a");
    d.invite("v", { role: "viewer", seqAt: 0 });
    d.claim("v", { role: "member" });
    expect(refused(d.entries).message).toBe("entry 3 (claim) is for the role member, and its invite is for viewer");
  });

  test("the role caller is no place in the fleet: an add or a role change with it is refused with its own words", () => {
    const c = new Chain().add("dev-a");
    for (const op of [{ op: "add" as const, device: "dev-b", xpub: XPUB, spub: generateOwnerKey().publicKey, role: "caller", seqAt: 0 }, { op: "role" as const, device: "dev-a", role: "caller", seqAt: 1 }]) {
      try {
        c.push(op as never);
        throw new Error("accepted");
      } catch (err) {
        expect((err as RosterError).code).toBe("caller-role-misplaced");
        expect((err as Error).message).toContain("a caller key is not a place in the fleet");
      }
    }
    expect(c.v.tenures).toHaveLength(1); // and the same chain with a member add is taken
    c.add("dev-b");
    expect(c.v.tenures).toHaveLength(2);
  });

  test("R7 an uninvite of an invite that was used says who used it, so the owner knows to remove the member", () => {
    const c = new Chain().add("dev-a");
    const inv = c.invite("m");
    c.claim("m", { device: "dev-b" });
    c.entries.push(signUninvite(owner, positionAfter(c.v), { at: (c.at += 10), invitePub: inv.pub }));
    const err = refused(c.entries);
    expect(err.code).toBe("uninvite-claimed");
    expect(err.message).toBe("entry 4 (uninvite) names an invite that entry 3 already used (dev-b)");
  });

  test("★ an owner-rotate closes the open invites of the old owner; a used one stays used", () => {
    const c = new Chain().add("dev-a");
    const open = c.invite("o");
    c.invite("u");
    c.claim("u", { device: "dev-b" });
    const next = generateOwnerKey();
    c.push({ op: "owner-rotate", extra: next.publicKey });
    expect(c.v.invites.get(open.pub)!.closedBy).toBe(5);
    expect(c.v.invites.get(inviteKeyOf("u").publicKey)!.closedBy).toBeUndefined();
    const ok = c.entries.slice();
    c.claim("o", { device: "dev-c" });
    const err = refused(c.entries);
    expect(err.code).toBe("invite-withdrawn");
    expect(err.message).toBe("entry 6 (claim) uses an invite that entry 5 withdrew");
    // The new owner's own invite is claimable; the one the rotate closed is withdrawn for good.
    const d = verifyChain(ok);
    expect(d.owner).toBe(next.publicKey);
    const e = new Chain().add("dev-a");
    const inv = e.invite("o");
    e.push({ op: "owner-rotate", extra: next.publicKey });
    e.entries.push(signUninvite(next, positionAfter(e.v), { at: (e.at += 10), invitePub: inv.pub }));
    expect(refused(e.entries).code).toBe("uninvite-twice");
  });

  test("a claim is bound to its place: the same claim does not stand in another chain, another incarnation, or after another entry", () => {
    const c = new Chain().add("dev-a");
    c.invite("m");
    c.claim("m", { device: "dev-b" });
    const claim = c.entries[3]!;
    // After another entry (its previous hash names the invite, not the entry that is there now).
    const d = new Chain().add("dev-a");
    d.invite("m");
    d.push({ op: "caller", spub: generateOwnerKey().publicKey, extra: "x" });
    expect(() => verifyChain([...d.entries, { ...claim, entry: [...claim.entry.slice(0, 3), 4, ...claim.entry.slice(4)] as RosterEntry }])).toThrow(RosterError);
    // In a fleet of another incarnation: the claim's entry names inc-1.
    expect(() => verifyChain(c.entries, { incarnation: "inc-2" })).toThrow("an earlier fleet");
  });
});

describe("what 26.11.53 makes of these chains", () => {
  test("it refuses a chain with an invite, a claim or an uninvite by name (the new verifier takes the same chain)", () => {
    const c = new Chain().add("dev-a");
    const ownerFp = ownerFingerprint(owner.publicKey);
    verifyChain2653(c.entries.slice(), { ownerFp });
    const inv = c.invite("m");
    expect(() => verifyChain2653(c.entries.slice(), { ownerFp })).toThrow('unknown operation "invite"');
    c.claim("m");
    expect(() => verifyChain2653(c.entries.slice(), { ownerFp })).toThrow('unknown operation "invite"');
    expect(verifyChain(c.entries, { ownerFp }).head.n).toBe(3);
    const u = new Chain().add("dev-a");
    const inv2 = u.invite("m");
    expect(inv2.pub).toBe(inv.pub);
    u.entries.splice(2); // back to genesis and the add
    u.entries.push(signUninvite(owner, positionAfter(u.v), { at: (u.at += 10), invitePub: inv.pub }));
    expect(() => verifyChain2653(u.entries.slice(), { ownerFp })).toThrow('unknown operation "uninvite"');
    expect(refused(u.entries).code).toBe("uninvite-no-invite"); // (this chain has no invite: the new verifier has its own words)
  });

  test("it refuses the role caller even on an add, and the new verifier refuses it with its own words", () => {
    const c = new Chain().add("dev-a");
    const raw = ["prime-roster-v1", "acme", "inc-1", 2, entryHash(c.entries[1]!), 99_999, "add", "dev-b", XPUB, generateOwnerKey().publicKey, "caller", 0, null] as unknown as RosterEntry;
    const bad = [...c.entries, { entry: raw, sig: signEntry(raw, owner.privateKeyPem) }];
    expect(() => verifyChain2653(bad, {})).toThrow("role is owner, member or viewer");
    expect(() => checkEntryShape(raw)).toThrow("the role caller is only for an invite and the claim of one");
  });

  test("it reads the chains that the one-step commands make with the old operations only: the same tenures in both", () => {
    // The owner's self-join through a held invite is one plain add; `secure` is genesis, adds and a caller entry.
    const c = new Chain().add("dev-a").add("dev-b", 3, "viewer");
    c.push({ op: "caller", spub: generateOwnerKey().publicKey, extra: "operator@host" });
    c.push({ op: "role", device: "dev-b", role: "member", seqAt: 5 });
    const ownerFp = ownerFingerprint(owner.publicKey);
    const old = verifyChain2653(c.entries.slice(), { ownerFp });
    const now = verifyChain(c.entries, { ownerFp });
    expect(now.head).toEqual(old.head);
    expect(now.tenures).toEqual(old.tenures);
    expect(now.callers).toEqual(old.callers);
    expect(now.invites.size).toBe(0);
  });
});

describe("what a chain with a claim says to a member that reads only the tenures", () => {
  test("a claimed member is sealed for and may publish from the snapshot it names, like an added one", async () => {
    const { liveMembers, mayCheckpointAt, mayPublishAt, membersAt } = await import("../src/fleet-roster");
    const c = new Chain().add("dev-a");
    c.invite("m", { seqAt: 2 });
    const key = c.claim("m", { device: "dev-b", seqAt: 3 });
    const v = c.v;
    expect(liveMembers(v).map((t) => t.device).sort()).toEqual(["dev-a", "dev-b"]);
    expect(mayPublishAt(v, XPUB, 3)).toBe(true);
    expect(membersAt(v, 2).map((t) => t.device)).toEqual(["dev-a"]);
    expect(mayCheckpointAt(v, key.publicKey, 3)).toBe(true);
    expect(mayCheckpointAt(v, key.publicKey, 2)).toBe(false);
    // Another claim's key (a member that did not claim here) is none of these.
    expect(mayCheckpointAt(v, generateOwnerKey().publicKey, 3)).toBe(false);
  });
});
