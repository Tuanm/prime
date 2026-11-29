// The code of an invite, the key it makes, and the forms that carry a claim: what a joiner and an owner do with them.
import { describe, expect, test } from "bun:test";
import { createPublicKey, hkdfSync, sign as cryptoSign, verify as cryptoVerify, createPrivateKey } from "node:crypto";

import {
  CLOCK_SKEW_MS,
  HELD_CLAIM_TAG,
  HELD_INVITE_TAG,
  InviteError,
  base32Decode,
  base32Encode,
  checkHeldClaim,
  checkHeldInvite,
  confirmOwnClaim,
  deriveInviteKey,
  ed25519FromSeed,
  formatInviteCode,
  heldInviteForCode,
  inviteInChain,
  newSecret,
  parseInviteCodeV1,
  pickClaimAt,
  positionAfter,
  signChainClaim,
  signHeldClaim,
  signHeldInvite,
  signInvite,
  signRegisterProof,
  verifyHeldClaim,
  verifyHeldInvite,
  verifyRegisterProof,
} from "../src/fleet-invite";
import { RosterError, checkEntryShape, entryHash, generateOwnerKey, makeEntry, normalizeFingerprint, ownerFingerprint, parseInviteCode, signEntry, verifyChain, type OwnerKey, type SignedEntry } from "../src/fleet-roster";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const codeOf = (fleet = "acme", owner: OwnerKey = generateOwnerKey()): { code: ReturnType<typeof parseInviteCodeV1>; owner: OwnerKey } => ({
  code: { fleet, secret: newSecret(), ownerFp: normalizeFingerprint(ownerFingerprint(owner.publicKey)) },
  owner,
});

describe("an Ed25519 key from a raw seed", () => {
  // RFC 8032, section 7.1, TEST 1.
  const SEED = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
  const PUB = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";

  test("the PKCS#8 of prefix + seed imports in this runtime, and gives the RFC public key and signature", () => {
    const key = ed25519FromSeed(SEED);
    expect(Buffer.from(key.publicKey, "base64url").toString("hex")).toBe(PUB);
    const sig = cryptoSign(null, Buffer.alloc(0), createPrivateKey(key.privateKeyPem));
    expect(sig.toString("hex")).toBe("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b");
    expect(cryptoVerify(null, Buffer.alloc(0), createPublicKey(createPrivateKey(key.privateKeyPem)), sig)).toBe(true);
  });

  test("a seed is 32 bytes", () => {
    expect(() => ed25519FromSeed(Buffer.alloc(31))).toThrow(InviteError);
    expect(() => ed25519FromSeed(Buffer.alloc(33))).toThrow("an Ed25519 seed is 32 bytes");
  });
});

describe("base32", () => {
  test("RFC 4648 vectors, without padding", () => {
    for (const [plain, coded] of [["f", "MY"], ["fo", "MZXQ"], ["foo", "MZXW6"], ["foob", "MZXW6YQ"], ["fooba", "MZXW6YTB"], ["foobar", "MZXW6YTBOI"]] as const) {
      expect(base32Encode(Buffer.from(plain))).toBe(coded);
      expect(base32Decode(coded, plain.length).toString()).toBe(plain);
    }
  });

  test("16 bytes are 26 characters whose last two bits are zero; another last character is not the same secret and is refused", () => {
    const text = base32Encode(Buffer.alloc(16, 0xff));
    expect(text).toHaveLength(26);
    expect(text.endsWith("4")).toBe(true); // 125 bits of ones, then the last three bits 111 and two zero bits: 11100
    expect(base32Decode(text, 16).equals(Buffer.alloc(16, 0xff))).toBe(true);
    const altered = text.slice(0, 25) + "5"; // 11101: one of the two unused bits set
    expect(() => base32Decode(altered, 16)).toThrow("not canonical");
    try {
      base32Decode(altered, 16);
    } catch (err) {
      expect((err as InviteError).code).toBe("code-noncanonical");
    }
  });

  test("wrong length and wrong alphabet", () => {
    expect(() => base32Decode("ABC", 16)).toThrow("26 letters and digits");
    expect(() => base32Decode("1".repeat(26), 16)).toThrow("26 letters and digits");
    expect(() => base32Decode("a".repeat(26), 16)).toThrow(InviteError);
  });
});

describe("the code", () => {
  test("it is pf1.<fleet>.<secret>~<fingerprint>, and parses back to what made it", () => {
    const { code } = codeOf("credio-2");
    const text = formatInviteCode(code);
    expect(text).toMatch(/^pf1\.credio-2\.[A-Z2-7]{26}~[A-Z2-7]{26}$/);
    const back = parseInviteCodeV1(text);
    expect(back.fleet).toBe("credio-2");
    expect(back.secret.equals(code.secret)).toBe(true);
    expect(back.ownerFp).toBe(code.ownerFp);
  });

  test("it is read as it is pasted: spaces and a line end around it, a fingerprint in groups, any case of the letters", () => {
    const { code } = codeOf();
    const text = formatInviteCode(code);
    const spaced = "  " + text.slice(0, text.indexOf("~") + 1) + code.ownerFp.match(/.{1,5}/g)!.join("-") + " \n";
    expect(parseInviteCodeV1(spaced).secret.equals(code.secret)).toBe(true);
    expect(parseInviteCodeV1(text.replace(/\.[A-Z2-7]{26}~/, (m) => m.toLowerCase())).secret.equals(code.secret)).toBe(true);
  });

  test("what is not a code is refused, each with its rule", () => {
    const { code } = codeOf();
    const text = formatInviteCode(code);
    const refused = (value: string): string => {
      try {
        parseInviteCodeV1(value);
        return "accepted";
      } catch (err) {
        return err instanceof InviteError ? err.code : "other: " + String(err);
      }
    };
    expect(refused(text.slice(0, text.indexOf("~")))).toBe("code-no-fp");
    expect(refused(text.slice(0, text.indexOf("~") + 1) + "ABC")).toBe("code-fp");
    expect(refused(text.replace("pf1.", "pf2."))).toBe("code-form");
    expect(refused(text.replace("acme", "ac.me"))).toBe("code-form");
    expect(refused(text.replace("acme", "ACME"))).toBe("code-fleet");
    expect(refused(text.replace(/\.[A-Z2-7]{26}~/, ".SHORT~"))).toBe("code-secret");
    expect(refused(text)).toBe("accepted");
  });

  test("an older code (p1_) goes through parseInviteCode as before; a pf1 code without its fingerprint is refused there with its own code", () => {
    expect(parseInviteCode("p1_abc")).toEqual({ code: "p1_abc" });
    expect(parseInviteCode("p1_abc~" + "A".repeat(26))).toEqual({ code: "p1_abc", ownerFp: "A".repeat(26) });
    try {
      parseInviteCode("pf1.acme." + "A".repeat(26));
      throw new Error("accepted");
    } catch (err) {
      expect((err as RosterError).code).toBe("pf1-needs-fp");
      expect((err as Error).message).toContain("ends with ~");
    }
  });
});

describe("the key a code makes", () => {
  test("it is the HKDF-SHA256 seed of the code's secret, salted and bound to the fleet and the fingerprint, as an Ed25519 key", () => {
    const { code } = codeOf("acme");
    const seed = Buffer.from(hkdfSync("sha256", code.secret, Buffer.from("prime-fleet-invite-v1"), Buffer.from("acme\n" + code.ownerFp), 32));
    expect(deriveInviteKey(code).publicKey).toBe(ed25519FromSeed(seed).publicKey);
  });

  test("a known secret gives a known key (worked out apart, with HKDF and Ed25519 of another library)", () => {
    const key = deriveInviteKey({ fleet: "acme", secret: Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"), ownerFp: "A".repeat(26) });
    expect(key.publicKey).toBe("fDlyIafE-JLR2D7XIokACc41y5yerENWLvZCQLA28RY");
  });

  test("the fleet, the fingerprint and the secret each change it; the case and dashes of the fingerprint do not", () => {
    const base = { fleet: "acme", secret: Buffer.alloc(16, 1), ownerFp: "A".repeat(26) };
    const pub = (c: typeof base): string => deriveInviteKey(c).publicKey;
    expect(pub({ ...base, fleet: "acme2" })).not.toBe(pub(base));
    expect(pub({ ...base, ownerFp: "B".repeat(26) })).not.toBe(pub(base));
    expect(pub({ ...base, secret: Buffer.alloc(16, 2) })).not.toBe(pub(base));
    expect(pub({ ...base, ownerFp: "aaaaa-aaaaa-aaaaa-aaaaa-aaaaaa" })).toBe(pub(base));
  });
});

describe("what a joiner dates its claim", () => {
  const invite = { at: 1_000, exp: 600_000 };
  test("the gateway's clock when it gave one, never before the chain's latest entry or the invite", () => {
    expect(pickClaimAt({ now: 5_000, gatewayNow: 4_000, maxAt: 100, invite })).toBe(4_000);
    expect(pickClaimAt({ now: 5_000, maxAt: 100, invite })).toBe(5_000);
    expect(pickClaimAt({ now: 5_000, gatewayNow: 4_000, maxAt: 4_500, invite })).toBe(4_500);
    expect(pickClaimAt({ now: 10, gatewayNow: 10, maxAt: 0, invite })).toBe(1_001);
  });

  test("★ a gateway's clock that is far from this machine's is not taken: it would date the claim ahead and end the invites that end sooner", () => {
    expect(pickClaimAt({ now: 1_000_000, gatewayNow: 1_000_000 + 4 * 60_000, maxAt: 0, invite: { at: 1_000, exp: 100_000_000 } })).toBe(1_000_000 + 4 * 60_000);
    expect(pickClaimAt({ now: 1_000_000, gatewayNow: 1_000_000 + 30 * 60_000, maxAt: 0, invite: { at: 1_000, exp: 100_000_000 } })).toBe(1_000_000 + CLOCK_SKEW_MS);
    expect(pickClaimAt({ now: 1_000_000, gatewayNow: 1_000_000 - 30 * 60_000, maxAt: 0, invite: { at: 1_000, exp: 100_000_000 } })).toBe(1_000_000 - CLOCK_SKEW_MS);
  });

  test("an invite that has ended is not claimed: the window closed", () => {
    try {
      pickClaimAt({ now: 700_000, maxAt: 0, invite });
      throw new Error("dated");
    } catch (err) {
      expect((err as InviteError).code).toBe("claim-window-closed");
    }
  });
});

describe("the held invite and the held claim", () => {
  const owner = generateOwnerKey();
  const invKey = ed25519FromSeed(Buffer.alloc(32, 3));
  const member = generateOwnerKey();
  const xpub = Buffer.alloc(32, 9).toString("base64");
  const invite = signHeldInvite(owner, { fleet: "acme", incarnation: "inc-1", invitePub: invKey.publicKey, role: "member", expMs: 10_000, label: null, createdAt: 1_000, gate: "auto" });
  const claim = signHeldClaim(invKey, { fleet: "acme", incarnation: "inc-1", invitePub: invKey.publicKey, device: "dev-b", xpub, role: "member", at: 2_000, key: member });

  test("a held invite is signed by the owner over its form, and checks only against the owner key", () => {
    expect(invite.form[0]).toBe(HELD_INVITE_TAG);
    expect(invite.form).toHaveLength(9);
    expect(verifyHeldInvite(invite, owner.publicKey)).toBe(true);
    expect(verifyHeldInvite(invite, generateOwnerKey().publicKey)).toBe(false);
    expect(verifyHeldInvite({ form: invite.form.map((x, i) => (i === 8 ? "approve" : x)) as never, sig: invite.sig }, owner.publicKey)).toBe(false);
  });

  test("a held claim has the invite key's signature and the claim key's own proof", () => {
    expect(claim.form[0]).toBe(HELD_CLAIM_TAG);
    expect(claim.form).toHaveLength(10);
    expect(verifyHeldClaim(claim)).toEqual({ sig: true, pop: true });
    const swapped = { ...claim, form: claim.form.map((x, i) => (i === 6 ? generateOwnerKey().publicKey : x)) as never };
    expect(verifyHeldClaim(swapped)).toEqual({ sig: false, pop: false });
  });

  test("neither is a roster entry: each is refused by its tag with the code held-form, whatever its length or signature", () => {
    for (const form of [invite.form, claim.form, [...invite.form, null, null, null, null], ["prime-claim-held-v1", ...new Array(12).fill(null)]]) {
      try {
        checkEntryShape(form);
        throw new Error("accepted");
      } catch (err) {
        expect((err as RosterError).code).toBe("held-form");
        expect((err as Error).message).toContain("never an entry of a roster");
      }
    }
  });

  test("their shapes are checked when they come from a gateway", () => {
    expect(checkHeldInvite(JSON.parse(JSON.stringify(invite)))).toEqual(invite);
    expect(checkHeldClaim(JSON.parse(JSON.stringify(claim)))).toEqual(claim);
    expect(() => checkHeldInvite({ form: [...invite.form, 1], sig: invite.sig })).toThrow("9 places");
    expect(() => checkHeldInvite({ form: invite.form.map((x, i) => (i === 8 ? "yes" : x)), sig: invite.sig })).toThrow("auto or approve");
    expect(() => checkHeldClaim({ ...claim, form: claim.form.slice(0, 9) })).toThrow("10 places");
    expect(() => checkHeldClaim({ ...claim, pop: "short" })).toThrow("base64url of 64 bytes");
    expect(() => checkHeldClaim({ ...claim, form: claim.form.map((x, i) => (i === 5 ? "nope" : x)) })).toThrow("key (xpub)");
  });

  test("a joiner takes a held invite for its code only when the chain's owner signed it for this fleet, with the key the code derives", () => {
    const code = { fleet: "acme", secret: Buffer.alloc(16, 5), ownerFp: normalizeFingerprint(ownerFingerprint(owner.publicKey)) };
    const key = deriveInviteKey(code);
    const chain = new TestChain(owner);
    const v = verifyChain(chain.entries);
    const held = signHeldInvite(owner, { fleet: "acme", incarnation: "inc-1", invitePub: key.publicKey, role: "member", expMs: 10_000, createdAt: 1_000, gate: "auto" });
    expect(heldInviteForCode(v, code, held).form[3]).toBe(key.publicKey);
    const code_of = (e: () => unknown): string => {
      try {
        e();
        return "accepted";
      } catch (err) {
        return (err as InviteError).code;
      }
    };
    expect(code_of(() => heldInviteForCode(v, code, signHeldInvite(generateOwnerKey(), { fleet: "acme", incarnation: "inc-1", invitePub: key.publicKey, role: "member", expMs: 10_000, createdAt: 1_000, gate: "auto" })))).toBe("m1-held-sig");
    expect(code_of(() => heldInviteForCode(v, code, invite))).toBe("m1-held-key");
    expect(code_of(() => heldInviteForCode(v, code, signHeldInvite(owner, { fleet: "acme", incarnation: "inc-9", invitePub: key.publicKey, role: "member", expMs: 10_000, createdAt: 1_000, gate: "auto" })))).toBe("m1-held-fleet");
  });
});

/** A small chain: the genesis of `owner` for acme / inc-1. */
class TestChain {
  entries: SignedEntry[] = [];
  at = 1_000;
  constructor(readonly owner: OwnerKey) {
    this.push({ op: "genesis", seqAt: 0, extra: owner.publicKey });
  }
  push(f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at">, by: OwnerKey = this.owner): SignedEntry {
    const last = this.entries[this.entries.length - 1];
    const entry = makeEntry({ fleet: "acme", incarnation: "inc-1", n: this.entries.length, prevHash: last ? entryHash(last) : null, at: (this.at += 10), ...f });
    const signed = { entry, sig: signEntry(entry, by.privateKeyPem) };
    this.entries.push(signed);
    return signed;
  }
}

describe("a joiner checks the chain it joined by", () => {
  const owner = generateOwnerKey();
  const memberKey = generateOwnerKey();
  const xpub = Buffer.alloc(32, 7).toString("base64");

  test("the chain must hold the invite of its code (M1), and after the claim the entry must be this machine's own", () => {
    const { code } = codeOf("acme", owner);
    const inviteKey = deriveInviteKey(code);
    const chain = new TestChain(owner);
    expect(() => inviteInChain(verifyChain(chain.entries), code)).toThrow("holds no invite made by this code");
    const v0 = verifyChain(chain.entries);
    const invite = signInvite(owner, positionAfter(v0), { at: 1_100, role: "member", invitePub: inviteKey.publicKey, expMs: 1_100 + 600_000, seqAt: 0 });
    chain.entries.push(invite);
    const v1 = verifyChain(chain.entries);
    expect(inviteInChain(v1, code).role).toBe("member");
    // Another code (another secret) names another invite.
    expect(() => inviteInChain(v1, { ...code, secret: newSecret() })).toThrow(InviteError);

    const claim = signChainClaim(inviteKey, positionAfter(v1), { at: 1_200, invitePub: inviteKey.publicKey, role: "member", device: "dev-b", xpub, seqAt: 0, key: memberKey });
    chain.entries.push(claim);
    const v2 = verifyChain(chain.entries);
    expect(confirmOwnClaim(v2, { invitePub: inviteKey.publicKey, device: "dev-b" })).toBe(2);
    expect(() => confirmOwnClaim(v2, { invitePub: inviteKey.publicKey, device: "dev-c" })).toThrow("not by this machine");
    expect(() => confirmOwnClaim(v1, { invitePub: inviteKey.publicKey, device: "dev-b" })).toThrow("does not hold this machine's claim");
  });
});

describe("the proof that gets an anonymous device registered for a fleet", () => {
  test("it is the invite key's signature over its own domain, for this fleet and time", () => {
    const key = ed25519FromSeed(Buffer.alloc(32, 4));
    const proof = signRegisterProof(key, "acme", 123_456);
    expect(verifyRegisterProof("acme", key.publicKey, 123_456, proof)).toBe(true);
    expect(verifyRegisterProof("other", key.publicKey, 123_456, proof)).toBe(false);
    expect(verifyRegisterProof("acme", key.publicKey, 123_457, proof)).toBe(false);
    expect(verifyRegisterProof("acme", ed25519FromSeed(Buffer.alloc(32, 5)).publicKey, 123_456, proof)).toBe(false);
    // No other domain's signature is one: the owner's roster signature over the same bytes of another form does not pass.
    expect(verifyRegisterProof("acme", key.publicKey, 123_456, signEntry(["x"] as never, key.privateKeyPem))).toBe(false);
  });
});
