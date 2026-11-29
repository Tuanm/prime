// The shared vectors of invites and claims (witness/test/vectors/invite-claim.json, made by the CLI's script): the gateway's checks of
// a chain (`parseSigned` for the form and `extend` for the rules) must give every case the answer the file says: the same chain, or the
// same refusal, at the same entry, with the same code. The CLI and the witness read the same file.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { type ChainState, type SignedEntry, RosterRefusal, begin, extend, parseSigned } from "../src/fleet-roster";

interface Vectors {
  pop: Array<{ name: string; fields: any; pop: string; valid: boolean }>;
  chains: Array<{ name: string; chain: SignedEntry[]; options?: { fleet?: string }; expect: Record<string, any> & { ok: boolean; code?: string; failsAt?: number } }>;
  entries: Array<{ name: string; value: unknown; expect: { ok: false; code: string } }>;
  held: Array<{ name: string; kind: "invite" | "claim"; held: unknown; ownerPub?: string; expect: Record<string, boolean> }>;
}

const vectors = JSON.parse(readFileSync(new URL("../witness/test/vectors/invite-claim.json", import.meta.url), "utf8")) as Vectors;

/** What the gateway does with a chain it is shown one entry at a time: the form, then the rules. Throws what the entry that is refused is refused with. */
async function fold(chain: SignedEntry[], fleet?: string): Promise<{ state: ChainState; failedAt?: number; refusal?: RosterRefusal }> {
  const g = parseSigned(chain[0]);
  let state = await begin(g, fleet ?? String(g.entry[1]), String(g.entry[2]));
  for (let i = 1; i < chain.length; i++) {
    try {
      state = await extend(state, parseSigned(chain[i]));
    } catch (error) {
      if (error instanceof RosterRefusal) return { state, failedAt: i, refusal: error };
      throw error;
    }
  }
  return { state };
}

describe("the gateway reads every chain of the shared vectors as the CLI does", () => {
  test("the file has the cases", () => {
    expect(vectors.chains.filter((c) => c.expect.ok)).toHaveLength(18);
    expect(vectors.chains.filter((c) => !c.expect.ok)).toHaveLength(69);
  });

  for (const v of vectors.chains.filter((c) => c.expect.ok)) {
    test("accepted: " + v.name, async () => {
      const { state, failedAt, refusal } = await fold(v.chain, v.options?.fleet);
      expect(failedAt, refusal?.message).toBeUndefined();
      expect(state.head).toEqual(v.expect.head);
      expect(state.maxAt).toBe(v.expect.maxAt);
      // The members the chain says now: the tenures that have not ended.
      expect([...state.live.values()].map((t) => ({ device: t.device, xpub: t.xpub, spub: t.spub, role: t.role, from: t.from, n: t.n })).sort((a, b) => a.n - b.n)).toEqual(
        (v.expect.tenures as Array<Record<string, unknown>>).filter((t) => t.until === null).map(({ until: _until, ...t }) => t),
      );
      expect([...state.callers.entries()].map(([spub, label]) => ({ spub, label })).sort((a, b) => a.spub.localeCompare(b.spub))).toEqual(
        (v.expect.callers as Array<{ spub: string; label: string }>).map(({ spub, label }) => ({ spub, label })).sort((a, b) => a.spub.localeCompare(b.spub)),
      );
      expect([...state.invites.values()].map((i) => ({ ...i }))).toEqual(v.expect.invites);
    });
  }

  for (const v of vectors.chains.filter((c) => !c.expect.ok)) {
    test("refused: " + v.name + " (" + v.expect.code + " at " + v.expect.failsAt + ")", async () => {
      const at = v.expect.failsAt!;
      // The entries before it are taken.
      expect((await fold(v.chain.slice(0, at), v.options?.fleet)).failedAt).toBeUndefined();
      // The one that is refused is refused at once, with the rule's name.
      const got = await fold(v.chain.slice(0, at + 1), v.options?.fleet);
      expect(got.failedAt, "the gateway took an entry the vector refuses").toBe(at);
      expect(got.refusal!.extra?.code, got.refusal!.message).toBe(v.expect.code);
    });
  }

  test("a held form is no entry of a chain, alone or in a chain", () => {
    for (const e of vectors.entries) {
      let code: string | undefined;
      try {
        parseSigned({ entry: e.value, sig: "x".repeat(86) });
      } catch (error) {
        code = error instanceof RosterRefusal ? error.extra?.code : undefined;
      }
      expect(code, e.name).toBe(e.expect.code);
    }
  });

  test("a trusted fold of the accepted chains gives the state the checked one does", async () => {
    const { foldTrusted } = await import("../src/fleet-roster");
    for (const v of vectors.chains.filter((c) => c.expect.ok)) {
      const g = v.chain[0]!.entry;
      const folded = await foldTrusted(v.chain, v.options?.fleet ?? String(g[1]), String(g[2]));
      expect(folded!.head, v.name).toEqual(v.expect.head);
      expect(folded!.maxAt, v.name).toBe(v.expect.maxAt);
    }
  });
});

describe("proofs of possession and held forms of the shared vectors", () => {
  test("a proof of possession verifies or does not, as the file says", async () => {
    const { verifyPop } = await import("../src/fleet-roster");
    for (const p of vectors.pop) expect(await verifyPop(p.fields, p.pop, p.fields.spub), p.name).toBe(p.valid);
  });

  test("a held invite is the owner's and a held claim is the invite key's and its own key's", async () => {
    const { heldClaimSigned, heldInviteSigned, parseHeldClaim, parseHeldInvite } = await import("../src/fleet-invite");
    for (const h of vectors.held) {
      const got = h.kind === "invite" ? { valid: await heldInviteSigned(parseHeldInvite(h.held), h.ownerPub!) } : await heldClaimSigned(parseHeldClaim(h.held));
      expect(got, h.name).toEqual(h.expect);
    }
  });
});
