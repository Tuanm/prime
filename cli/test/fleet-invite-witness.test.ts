// What the witness is given for a member that joined with a code (form 3), and what a member says it can read.
import { describe, expect, test } from "bun:test";

import { generateMemberKeyPair, type MemberKeyPair } from "../src/fleet-crypto";
import { deriveInviteKey, positionAfter, signChainClaim, signInvite } from "../src/fleet-invite";
import { entryHash, generateOwnerKey, makeEntry, normalizeFingerprint, ownerFingerprint, signEntry, verifyChain, type OwnerKey, type SignedEntry, type VerifiedRoster } from "../src/fleet-roster";
import { CAP_NAME, INVITE_CAP, MEMBER_CAPS } from "../src/fleet-transport";
import { postCheckpoint, proofFor } from "../src/fleet-witness";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const MIN = 60_000;
const T0 = 1_700_000_000_000;
const owner = generateOwnerKey();
const ownerFp = normalizeFingerprint(ownerFingerprint(owner.publicKey));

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

describe("what the witness is given for a member that joined with a code (form 3)", () => {
  const claimed = (): { chain: Chain; key: OwnerKey; inviteKey: OwnerKey } => {
    const chain = new Chain().add("dev-a", pairOf());
    const inv = chain.invite(2);
    const pair = pairOf();
    chain.claim(inv.key, "dev-b", pair, inv.at + 100);
    return { chain, key: { privateKeyPem: pair.sign!.privateKey, publicKey: pair.sign!.publicKey }, inviteKey: inv.key };
  };

  test("★ the genesis, the owner's invite and the claim: form 3", () => {
    const { chain, key, inviteKey } = claimed();
    const proof = proofFor(chain.v, key.publicKey)!;
    expect(proof.genesis).toEqual(chain.entries[0]!.entry);
    expect(proof.invite).toEqual(chain.entries[2]);
    expect(proof.entry).toEqual(chain.entries[3]!.entry);
    expect(proof.sig).toBe(chain.entries[3]!.sig);
    expect(proof.entry[12]).toContain(inviteKey.publicKey);
    // An added member still has form 1 (no invite in it), and a key nobody holds has none.
    expect(proofFor(chain.v, chain.entries[1]!.entry[9] as string)!.invite).toBeUndefined();
    expect(proofFor(chain.v, generateOwnerKey().publicKey)).toBeUndefined();
  });

  test("a claim of a caller invite is no member: no proof", () => {
    const chain = new Chain().add("dev-a", pairOf());
    const key = deriveInviteKey({ fleet: "x", secret: Buffer.alloc(16, 5), ownerFp });
    const at = (chain.at += 10);
    chain.entries.push(signInvite(owner, positionAfter(chain.v), { at, role: "caller", invitePub: key.publicKey, expMs: at + MIN, seqAt: null }));
    const callerKey = generateOwnerKey();
    chain.entries.push(signChainClaim(key, positionAfter(chain.v), { at: at + 10, invitePub: key.publicKey, role: "caller", device: null, xpub: null, seqAt: null, key: callerKey, label: "mac" }));
    expect(proofFor(chain.v, callerKey.publicKey)).toBeUndefined();
  });

  test("the owner's rotate with the same keys (the repair of a squatted slot) is form 1, and a rotate-self of the claimed key is form 2 naming it", () => {
    const { chain, key } = claimed();
    chain.push({ op: "rotate", device: "dev-b", xpub: chain.entries[3]!.entry[8] as string, spub: key.publicKey, seqAt: 2 });
    const reproved = proofFor(chain.v, key.publicKey)!;
    expect(reproved.invite).toBeUndefined();
    expect(reproved.entry[6]).toBe("rotate");
    expect(reproved.genesis).toBeDefined();

    const next = generateOwnerKey();
    const { chain: c2, key: k2 } = claimed();
    c2.push({ op: "rotate-self", device: "dev-b", spub: next.publicKey, seqAt: 3 }, k2);
    const form2 = proofFor(c2.v, next.publicKey)!;
    expect(form2.by).toBe(k2.publicKey);
    expect(form2.entry[6]).toBe("rotate-self");
  });

  test("the proof goes to the witness in the checkpoint's post, with the invite in it, and fits the witness's size", async () => {
    const { chain, key } = claimed();
    const bodies: Array<Record<string, unknown>> = [];
    const fetcher = (async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ stored: true });
    }) as unknown as typeof fetch;
    await postCheckpoint("https://w.example", chain.v, { publicKey: key.publicKey, privateKey: key.privateKeyPem }, 4, "hash-1", T0, fetcher);
    const proof = bodies[0]!.proof as { invite: SignedEntry; genesis: unknown; entry: unknown };
    expect(proof.invite).toEqual(chain.entries[2]!);
    expect(JSON.stringify(bodies[0]).length).toBeLessThan(4096);
  });
});

describe("what a member says it can read", () => {
  test("★ it lists invite1: a roster with invites is one it verifies", () => {
    expect(INVITE_CAP).toBe("invite1");
    expect(MEMBER_CAPS).toContain("invite1");
    expect(CAP_NAME.test(INVITE_CAP)).toBe(true);
  });
});
