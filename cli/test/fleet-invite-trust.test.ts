// What a member does with a roster that holds invites: a claim added late (M2), keys that are not its own (M3), and a kept chain read again.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateMemberKeyPair, type MemberKeyPair } from "../src/fleet-crypto";
import { deriveInviteKey, positionAfter, signChainClaim, signInvite } from "../src/fleet-invite";
import { entryHash, generateOwnerKey, makeEntry, normalizeFingerprint, ownerFingerprint, readRosterCache, rosterCacheFile, signEntry, verifyChain, writeRosterCache, type OwnerKey, type SignedEntry, type VerifiedRoster } from "../src/fleet-roster";
import { FleetTrust, HEAD_SEEN_WRITE_MS, LATE_CLAIM_GRACE_MS, RosterRefusedError, checkOwnKeys, forgetIncarnationAnswers, forgetRosterAnswers, ownKeysOf } from "../src/fleet-trust";
import type { FleetCredentials } from "../src/fleet-transport";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const MIN = 60_000;
const T0 = 1_700_000_000_000;
const owner = generateOwnerKey();
const ownerFp = normalizeFingerprint(ownerFingerprint(owner.publicKey));

const roots: string[] = [];
const keyFileOf = (): string => {
  const root = mkdtempSync(join(tmpdir(), "prime-invite-trust-"));
  roots.push(root);
  return join(root, "member.key");
};

class Chain {
  entries: SignedEntry[] = [];
  at = T0;
  constructor() {
    this.push({ op: "genesis", seqAt: 0, extra: owner.publicKey });
  }
  get v(): VerifiedRoster {
    return verifyChain(this.entries);
  }
  push(f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at"> & { at?: number }, by: OwnerKey = owner): SignedEntry {
    const last = this.entries[this.entries.length - 1];
    const entry = makeEntry({ fleet: "x", incarnation: "inc-1", n: this.entries.length, prevHash: last ? entryHash(last) : null, ...f, at: f.at ?? (this.at += 10) });
    const signed = { entry, sig: signEntry(entry, by.privateKeyPem) };
    this.entries.push(signed);
    return signed;
  }
  add(device: string, pair: MemberKeyPair, seqAt = 0): this {
    this.push({ op: "add", device, xpub: pair.publicKey, spub: pair.sign!.publicKey, role: "member", seqAt });
    return this;
  }
  invite(secretByte: number, ttl = 10 * MIN): { key: OwnerKey; at: number; exp: number } {
    const key = deriveInviteKey({ fleet: "x", secret: Buffer.alloc(16, secretByte), ownerFp });
    const at = (this.at += 10);
    this.entries.push(signInvite(owner, positionAfter(this.v), { at, role: "member", invitePub: key.publicKey, expMs: at + ttl, seqAt: 0 }));
    return { key, at, exp: at + ttl };
  }
  claim(key: OwnerKey, device: string, pair: MemberKeyPair, at: number): void {
    this.entries.push(signChainClaim(key, positionAfter(this.v), { at, invitePub: key.publicKey, role: "member", device, xpub: pair.publicKey, seqAt: 0, key: { privateKeyPem: pair.sign!.privateKey, publicKey: pair.sign!.publicKey } }));
  }
}

/** A member's key pair, with the signing key it makes with it. */
function pairOf(): MemberKeyPair {
  const pair = generateMemberKeyPair();
  const sign = generateOwnerKey();
  return { ...pair, sign: { publicKey: sign.publicKey, privateKey: sign.privateKeyPem } };
}

const creds = (deviceId = "dev-a"): FleetCredentials => ({ gateway: "http://fake", deviceId, deviceToken: "t", timeoutMs: 2000 });

/** A gateway that serves a roster (and the part after `after`), counting what it was asked. */
function serveRoster(get: () => SignedEntry[] | undefined): { asked: string[]; restore: () => void } {
  const asked: string[] = [];
  const g = globalThis as { fetch: unknown };
  const before = g.fetch;
  g.fetch = async (url: string) => {
    const u = new URL(url);
    asked.push(u.pathname + u.search);
    const entries = get();
    if (entries === undefined) return Response.json({ error: "no" }, { status: 404 });
    const after = u.searchParams.has("after") ? Number(u.searchParams.get("after")) : -1;
    return Response.json({ ok: true, mode: "signed", entries: entries.filter((e) => (e.entry[3] as number) > after) });
  };
  return { asked, restore: () => void (g.fetch = before) };
}

let restore: Array<() => void> = [];
beforeEach(() => {
  forgetRosterAnswers();
  forgetIncarnationAnswers();
  // The first sight of a signed roster says so on stderr: not what is looked at here.
});
afterEach(() => {
  setSystemTime();
  for (const r of restore.splice(0)) r();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("M2: a claim that is added after its invite ended, in a quiet fleet", () => {
  // genesis, a member, an invite that is the head. The gateway then adds the claim, dated in time: an honest fleet could have; a gateway that held it back too.
  const world = (): { chain: Chain; withClaim: SignedEntry[]; head: SignedEntry[]; exp: number; keyFile: string } => {
    const chain = new Chain().add("dev-a", pairOf());
    const inv = chain.invite(1);
    const head = chain.entries.slice();
    chain.claim(inv.key, "dev-b", pairOf(), inv.exp - 1000);
    return { chain, head, withClaim: chain.entries.slice(), exp: inv.exp, keyFile: keyFileOf() };
  };
  const look = async (keyFile: string, entries: SignedEntry[]): Promise<VerifiedRoster | null> => {
    const s = serveRoster(() => entries);
    restore.push(s.restore);
    forgetRosterAnswers();
    try {
      return await FleetTrust.beside(keyFile).verifiedRoster(creds(), "x");
    } finally {
      s.restore();
    }
  };

  test("★ the member saw the invite as the head, and saw it still the head after the invite ended and the grace: the claim is refused as added late", async () => {
    const w = world();
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    setSystemTime(w.exp - 5 * MIN);
    expect((await look(w.keyFile, w.head))!.head.n).toBe(2);
    // The invite ends; the member looks again once the grace is over (the look is written: ten minutes passed since the last).
    setSystemTime(w.exp + LATE_CLAIM_GRACE_MS + MIN);
    expect((await look(w.keyFile, w.head))!.head.n).toBe(2);
    expect(JSON.parse(readFileSync(w.keyFile + ".trust.json", "utf8")).rosterHeadSeenAt).toBe(w.exp + LATE_CLAIM_GRACE_MS + MIN);
    // Then the claim arrives.
    setSystemTime(w.exp + LATE_CLAIM_GRACE_MS + 2 * MIN);
    const err = await look(w.keyFile, w.withClaim).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RosterRefusedError);
    expect((err as Error).message).toContain("the claim was held back and added late");
    expect((err as Error).message).toContain("entry 3 claims the invite of entry 2");
    // Nothing moved: the head this member holds is still the invite.
    expect(FleetTrust.beside(w.keyFile).rosterHead!.n).toBe(2);
  });

  test("the same chain is taken by a member that saw the head only before the invite ended (it was not looking when the claim could be held back)", async () => {
    const w = world();
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    setSystemTime(w.exp - 5 * MIN);
    await look(w.keyFile, w.head);
    setSystemTime(w.exp + LATE_CLAIM_GRACE_MS + 2 * MIN);
    expect((await look(w.keyFile, w.withClaim))!.head.n).toBe(3);
    expect(FleetTrust.beside(w.keyFile).rosterHead!.n).toBe(3);
  });

  test("and by one that saw the head again within the grace after the end", async () => {
    const w = world();
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    setSystemTime(w.exp - 5 * MIN);
    await look(w.keyFile, w.head);
    setSystemTime(w.exp + 5 * MIN); // within ten minutes of the end
    await look(w.keyFile, w.head);
    setSystemTime(w.exp + 6 * MIN);
    expect((await look(w.keyFile, w.withClaim))!.head.n).toBe(3);
  });

  test("★ the invite may be as new as the claim: a gateway that kept showing the chain without it, after it ended, is caught when both come together", async () => {
    const w = world();
    const before = w.chain.entries.slice(0, 2); // genesis and the member: the chain as it was shown while the invite was held back
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    setSystemTime(w.exp - 5 * MIN);
    expect((await look(w.keyFile, before))!.head.n).toBe(1);
    setSystemTime(w.exp + LATE_CLAIM_GRACE_MS + MIN);
    expect((await look(w.keyFile, before))!.head.n).toBe(1);
    setSystemTime(w.exp + LATE_CLAIM_GRACE_MS + 2 * MIN);
    const err = await look(w.keyFile, w.withClaim).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RosterRefusedError);
    expect((err as Error).message).toContain("entry 3 claims the invite of entry 2");
    expect(FleetTrust.beside(w.keyFile).rosterHead!.n).toBe(1);
  });

  test("and the same two entries are taken by a member that looked at the older head only while the invite could still be open, or that has never looked", async () => {
    const w = world();
    const before = w.chain.entries.slice(0, 2);
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    setSystemTime(w.exp - 5 * MIN);
    await look(w.keyFile, before);
    setSystemTime(w.exp + 3 * LATE_CLAIM_GRACE_MS);
    expect((await look(w.keyFile, w.withClaim))!.head.n).toBe(3);
    const fresh = keyFileOf();
    FleetTrust.pinOwner(fresh, ownerFp);
    expect((await look(fresh, w.withClaim))!.head.n).toBe(3);
  });

  test("the time the head was seen again is written once in ten minutes, and again when the head moves", async () => {
    const w = world();
    FleetTrust.pinOwner(w.keyFile, ownerFp);
    const seenOnDisk = (): number | undefined => JSON.parse(readFileSync(w.keyFile + ".trust.json", "utf8")).rosterHeadSeenAt;
    setSystemTime(T0 + 1_000);
    await look(w.keyFile, w.head);
    expect(seenOnDisk()).toBe(T0 + 1_000);
    setSystemTime(T0 + 1_000 + HEAD_SEEN_WRITE_MS - 1);
    await look(w.keyFile, w.head);
    expect(seenOnDisk()).toBe(T0 + 1_000); // not rewritten
    setSystemTime(T0 + 1_000 + HEAD_SEEN_WRITE_MS);
    await look(w.keyFile, w.head);
    expect(seenOnDisk()).toBe(T0 + 1_000 + HEAD_SEEN_WRITE_MS);
    setSystemTime(T0 + 2_000 + HEAD_SEEN_WRITE_MS);
    await look(w.keyFile, w.withClaim);
    expect(seenOnDisk()).toBe(T0 + 2_000 + HEAD_SEEN_WRITE_MS);
  });
});

describe("M3: the roster names this member's own keys for its device", () => {
  test("★ another key (xpub) or another signing key (spub) for this device is refused, the member's own (or the pair before it) is taken", async () => {
    const mine = pairOf();
    const theirs = pairOf();
    const chain = new Chain().add("dev-a", mine).add("dev-b", theirs);
    const own = ownKeysOf(mine);
    const v = chain.v;
    expect(() => checkOwnKeys(v, "dev-a", own)).not.toThrow();
    expect(() => checkOwnKeys(v, "dev-c", own)).not.toThrow(); // a device with no place is not judged

    const otherX = new Chain().add("dev-a", { ...mine, publicKey: theirs.publicKey });
    try {
      checkOwnKeys(otherX.v, "dev-a", own);
      throw new Error("accepted");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("m3-other-xpub");
    }
    const otherS = new Chain().add("dev-a", { ...mine, sign: theirs.sign });
    try {
      checkOwnKeys(otherS.v, "dev-a", own);
      throw new Error("accepted");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("m3-other-spub");
      expect((err as Error).message).toContain("another signing key (spub) than this member's");
    }

    // A rotation in the middle: the roster still names the pair before.
    const rotated: MemberKeyPair = { ...pairOf(), previous: mine };
    expect(() => checkOwnKeys(chain.v, "dev-a", ownKeysOf(rotated))).not.toThrow();
    expect(() => checkOwnKeys(chain.v, "dev-a", ownKeysOf({ ...pairOf() }))).toThrow("another key (xpub)");
  });

  test("★ a member that is handed the roster through its trust refuses one that gives its device's place to other keys", async () => {
    const mine = pairOf();
    const keyFile = keyFileOf();
    const chain = new Chain().add("dev-a", pairOf());
    const s = serveRoster(() => chain.entries);
    restore.push(s.restore);
    FleetTrust.pinOwner(keyFile, ownerFp);
    await expect(FleetTrust.beside(keyFile).verifiedRoster(creds("dev-a"), "x", ownKeysOf(mine))).rejects.toThrow("the roster names another key (xpub) than this member's for its device dev-a");
    forgetRosterAnswers();
    const good = new Chain().add("dev-a", mine);
    s.restore();
    const s2 = serveRoster(() => good.entries);
    restore.push(s2.restore);
    expect((await FleetTrust.beside(keyFile).verifiedRoster(creds("dev-a"), "x", ownKeysOf(mine)))!.head.n).toBe(1);
    // With no keys given, nothing is judged (a caller that has none).
    forgetRosterAnswers();
    expect((await FleetTrust.beside(keyFile).verifiedRoster(creds("dev-a"), "x"))!.head.n).toBe(1);
  });

  test("the keys of a pair are its public key and its signing key, and those of the pair before it", () => {
    const old = pairOf();
    const now = { ...pairOf(), previous: old };
    expect(ownKeysOf(now)).toEqual({ xpubs: [now.publicKey, old.publicKey], spubs: [now.sign!.publicKey, old.sign!.publicKey] });
    expect(ownKeysOf(generateMemberKeyPair())).toEqual({ xpubs: [expect.any(String)], spubs: [] });
  });
});

describe("a kept chain is read again, asking only for what came after it", () => {
  test("★ the first look reads all of it and keeps it; the next asks for the entries after the kept head, and a look that finds nothing new still counts as a look", async () => {
    const keyFile = keyFileOf();
    FleetTrust.pinOwner(keyFile, ownerFp);
    const chain = new Chain().add("dev-a", pairOf()).add("dev-b", pairOf());
    const s = serveRoster(() => chain.entries);
    restore.push(s.restore);
    setSystemTime(T0);
    expect((await FleetTrust.beside(keyFile).refreshRoster(creds(), "x"))!.head.n).toBe(2);
    expect(s.asked).toEqual(["/fleets/x/roster"]);
    expect(readRosterCache(keyFile)).toHaveLength(3);

    chain.add("dev-c", pairOf());
    setSystemTime(T0 + HEAD_SEEN_WRITE_MS);
    expect((await FleetTrust.beside(keyFile).refreshRoster(creds(), "x"))!.head.n).toBe(3);
    expect(s.asked.at(-1)).toBe("/fleets/x/roster?after=2");
    expect(readRosterCache(keyFile)).toHaveLength(4);

    setSystemTime(T0 + 2 * HEAD_SEEN_WRITE_MS);
    expect((await FleetTrust.beside(keyFile).refreshRoster(creds(), "x"))!.head.n).toBe(3);
    expect(s.asked.at(-1)).toBe("/fleets/x/roster?after=3");
    expect(JSON.parse(readFileSync(keyFile + ".trust.json", "utf8")).rosterHeadSeenAt).toBe(T0 + 2 * HEAD_SEEN_WRITE_MS);
  });

  test("what was kept is not trusted: a cached chain that was changed, or that the gateway's does not continue, is dropped and the whole chain is read", async () => {
    const keyFile = keyFileOf();
    FleetTrust.pinOwner(keyFile, ownerFp);
    const chain = new Chain().add("dev-a", pairOf());
    const s = serveRoster(() => chain.entries);
    restore.push(s.restore);
    await FleetTrust.beside(keyFile).refreshRoster(creds(), "x");
    // The kept file now holds another history of the same length (the one that was kept is gone).
    const other = new Chain().add("dev-z", pairOf());
    writeRosterCache(keyFile, other.entries);
    chain.add("dev-b", pairOf());
    const got = await FleetTrust.beside(keyFile).refreshRoster(creds(), "x");
    expect(got!.head.n).toBe(2);
    expect(s.asked.at(-2)).toBe("/fleets/x/roster?after=1");
    expect(s.asked.at(-1)).toBe("/fleets/x/roster");
    expect(readRosterCache(keyFile).map((e) => e.entry[7])).toEqual([null, "dev-a", "dev-b"]);
    expect(rosterCacheFile(keyFile)).toBe(keyFile + ".roster.json");
  });

  test("a gateway that now says there is no signed roster is refused, as for any look", async () => {
    const keyFile = keyFileOf();
    FleetTrust.pinOwner(keyFile, ownerFp);
    const chain = new Chain().add("dev-a", pairOf());
    let serve: SignedEntry[] | undefined = chain.entries;
    const s = serveRoster(() => serve);
    restore.push(s.restore);
    await FleetTrust.beside(keyFile).refreshRoster(creds(), "x");
    serve = undefined;
    await expect(FleetTrust.beside(keyFile).refreshRoster(creds(), "x")).rejects.toBeInstanceOf(RosterRefusedError);
  });
});
