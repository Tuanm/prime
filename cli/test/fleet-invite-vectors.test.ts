// The shared vectors of invites and claims (api/witness/test/vectors/invite-claim.json, made by scripts/invite-claim-vectors.ts): the CLI's checks
// must give each case its answer, and the file must be what the script makes (a rule that changes changes the vectors, and the gateway and the
// witness read the same file).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { VECTORS_PATH, vectorsText } from "../scripts/invite-claim-vectors";
import { InviteError, base32Encode, deriveInviteKey, ed25519FromSeed, formatInviteCode, parseInviteCodeV1, verifyHeldClaim, verifyHeldInvite } from "../src/fleet-invite";
import { RosterError, checkEntryShape, fleetKeyOf, parseClaimExtra, verifyChain, verifyEntry, verifyPop, type PopFields, type RosterEntry, type SignedEntry } from "../src/fleet-roster";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

interface Vectors {
  kat: {
    rfc8032Test1: { seedHex: string; publicHex: string; signatureOfEmptyHex: string };
    codes: Array<{ fleet: string; secretHex: string; ownerFp: string; code: string; secretBase32: string; invitePub: string }>;
    badCodes: Array<{ name: string; code: string; error: string }>;
  };
  pop: Array<{ name: string; fields: PopFields; pop: string; valid: boolean }>;
  chains: Array<{ name: string; chain: unknown[]; options?: { fleet?: string }; expect: Record<string, unknown> & { ok: boolean; code?: string; failsAt?: number } }>;
  entries: Array<{ name: string; value: unknown; expect: { ok: false; code: string } }>;
  held: Array<{ name: string; kind: "invite" | "claim"; held: never; ownerPub?: string; expect: Record<string, boolean> }>;
  witnessProofs: Array<{ name: string; fleetKey: string; fleet: string; incarnation: string; spub: string; proof: { genesis: RosterEntry; invite: SignedEntry; entry: RosterEntry; sig: string }; expect: Record<string, unknown> & { ok: boolean } }>;
}

const vectors = JSON.parse(readFileSync(VECTORS_PATH, "utf8")) as Vectors;

describe("the vectors file", () => {
  test("is what scripts/invite-claim-vectors.ts makes", () => {
    // (A checkout that turns line ends into the platform's still holds the same file.)
    expect(readFileSync(VECTORS_PATH, "utf8").replace(/\r\n/g, "\n")).toBe(vectorsText());
  });

  test("has the cases the gateway and the witness need: every refusal code, the held forms, the form 3 proofs", () => {
    const codes = new Set(vectors.chains.filter((c) => !c.expect.ok).map((c) => c.expect.code));
    for (const code of [
      "invite-role", "invite-extra", "invite-expiry", "invite-before-maxat", "invite-fields", "invite-seqat", "invite-key-reused", "bad-signature",
      "claim-no-invite", "claim-bad-sig", "claim-bad-pop", "invite-used", "invite-withdrawn", "claim-before-invite", "claim-expired", "claim-before-maxat", "invite-dead",
      "claim-role-mismatch", "claim-role", "claim-spub-is-invite-key", "claim-key-reused", "claim-device-live", "claim-seqat-low", "claim-fields", "claim-xpub", "claim-extra",
      "caller-role-misplaced", "uninvite-no-invite", "uninvite-claimed", "uninvite-twice", "uninvite-fields", "held-form",
    ]) {
      expect(codes.has(code), code).toBe(true);
    }
    expect(vectors.entries.length).toBeGreaterThanOrEqual(4);
    expect(vectors.witnessProofs.filter((w) => w.expect.ok)).toHaveLength(2);
  });
});

describe("keys and codes", () => {
  test("RFC 8032 test 1: the key a raw seed makes", () => {
    const k = vectors.kat.rfc8032Test1;
    expect(Buffer.from(ed25519FromSeed(Buffer.from(k.seedHex, "hex")).publicKey, "base64url").toString("hex")).toBe(k.publicHex);
  });

  test("a secret, a fleet and a fingerprint make the code and the invite key the file says", () => {
    for (const c of vectors.kat.codes) {
      const code = { fleet: c.fleet, secret: Buffer.from(c.secretHex, "hex"), ownerFp: c.ownerFp };
      expect(base32Encode(code.secret)).toBe(c.secretBase32);
      expect(formatInviteCode(code)).toBe(c.code);
      expect(deriveInviteKey(parseInviteCodeV1(c.code)).publicKey).toBe(c.invitePub);
    }
  });

  test("what is not a code is refused with the rule the file names", () => {
    for (const c of vectors.kat.badCodes) {
      try {
        parseInviteCodeV1(c.code);
        throw new Error(c.name + " was accepted");
      } catch (err) {
        expect(err instanceof InviteError ? err.code : String(err), c.name).toBe(c.error);
      }
    }
  });

  test("proofs of possession verify or do not, as the file says", () => {
    for (const p of vectors.pop) expect(verifyPop(p.fields, p.pop, p.fields.spub), p.name).toBe(p.valid);
  });
});

describe("chains", () => {
  test("each verifies to the state the file says, or is refused at the entry and with the code it says", () => {
    for (const v of vectors.chains) {
      if (v.expect.ok) {
        const got = verifyChain(v.chain, v.options ?? {});
        expect(got.head, v.name).toEqual(v.expect.head as never);
        expect(got.maxAt, v.name).toBe(v.expect.maxAt as number);
        expect(got.tenures.map((t) => ({ device: t.device, xpub: t.xpub, spub: t.spub, role: t.role, from: t.from, until: t.until, n: t.n })), v.name).toEqual(v.expect.tenures as never);
        expect(got.callers, v.name).toEqual(v.expect.callers as never);
        expect([...got.invites.values()].map((i) => ({ ...i })), v.name).toEqual(v.expect.invites as never);
      } else {
        const at = v.expect.failsAt as number;
        expect(() => verifyChain(v.chain.slice(0, at), v.options ?? {}), v.name + " (the entries before it)").not.toThrow();
        let err: unknown;
        try {
          verifyChain(v.chain.slice(0, at + 1), v.options ?? {});
        } catch (e) {
          err = e;
        }
        expect(err, v.name).toBeInstanceOf(RosterError);
        expect((err as RosterError).code, v.name).toBe(v.expect.code as string);
        expect((err as RosterError).message, v.name).toBe(v.expect.message as string);
      }
    }
  });

  test("a held form is no roster entry, whether alone or as an entry of a chain", () => {
    for (const e of vectors.entries) {
      try {
        checkEntryShape(e.value);
        throw new Error(e.name + " was accepted");
      } catch (err) {
        expect((err as RosterError).code, e.name).toBe(e.expect.code);
      }
    }
  });
});

describe("held forms", () => {
  test("a held invite is the owner's, a held claim is the invite key's and its own key's, as the file says", () => {
    for (const h of vectors.held) {
      const got = h.kind === "invite" ? { valid: verifyHeldInvite(h.held, h.ownerPub!) } : verifyHeldClaim(h.held);
      expect(got, h.name).toEqual(h.expect as never);
    }
  });
});

// ---- the witness's form 3, read with a checker written here from the design, not from the code that made the file -------------------------------

const ownerOf = (genesis: RosterEntry): string => genesis[12] as string;
const HELD = new Set(["prime-invite-held-v1", "prime-claim-held-v1"]);

function form3(w: Vectors["witnessProofs"][number]): Record<string, unknown> {
  const { proof } = w;
  const refuse = (status: number, code: string): Record<string, unknown> => ({ ok: false, status, code });
  for (const e of [proof.genesis, proof.invite.entry, proof.entry]) if (Array.isArray(e) && HELD.has(e[0] as string)) return refuse(400, "held-form");
  const g = proof.genesis;
  const inv = proof.invite.entry;
  const claim = proof.entry;
  for (const e of [g, inv, claim]) if (e[1] !== w.fleet || e[2] !== w.incarnation) return refuse(400, "proof-fleet");
  if (fleetKeyOf(g) !== w.fleetKey) return refuse(400, "proof-genesis");
  const owner = ownerOf(g);
  if (inv[6] !== "invite" || claim[6] !== "claim" || claim[9] !== w.spub) return refuse(400, "proof-shape");
  if (inv[10] !== "member" && inv[10] !== "viewer") return refuse(401, "proof-role");
  if (claim[10] !== inv[10]) return refuse(401, "proof-role");
  const x = parseClaimExtra(claim[12] as string);
  if (x === null || x.invitePub !== inv[9]) return refuse(401, "proof-invite-mismatch");
  if ((claim[3] as number) <= (inv[3] as number)) return refuse(401, "proof-order");
  if (!verifyEntry(inv, proof.invite.sig, owner)) return refuse(401, "invite-bad-sig");
  if (!verifyEntry(claim, proof.sig, x.invitePub)) return refuse(401, "claim-bad-sig");
  const fields: PopFields = { fleet: claim[1] as string, incarnation: claim[2] as string, invitePub: x.invitePub, device: claim[7] as string, xpub: claim[8] as string, spub: claim[9] as string, role: claim[10] as string, label: null };
  if (!verifyPop(fields, x.pop, fields.spub)) return refuse(401, "claim-bad-pop");
  if (claim[9] === x.invitePub) return refuse(401, "claim-spub-is-invite-key");
  return { ok: true, kind: "claim", owner, device: claim[7], n: claim[3], invite: x.invitePub, role: claim[10] };
}

describe("witness proofs (form 3)", () => {
  test("a reader written from the design gives every case the answer the file says (the statuses are the witness's)", () => {
    for (const w of vectors.witnessProofs) {
      const got = form3(w);
      expect(got, w.name).toEqual(w.expect as never);
    }
  });
});
