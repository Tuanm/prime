import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { rawPublicKey } from "../src/caller-key.ts";
import { AnswerError, answerSigMessage, newEpk, newPushId, openAnswer, sealAnswer, type AnswerBinding, type AnswerBody } from "../src/push/answer.ts";
import { sealBase } from "../src/push/hpke.ts";
import { zstdPack } from "../src/push/zstd.ts";

const agent = generateKeyPairSync("ed25519").privateKey;
const spub = rawPublicKey(agent).toString("base64url");
const epk = newEpk();
const binding: AnswerBinding = { fleet: "acme", incarnation: "inc1", pushId: "P".repeat(22), op: "apply", member: "m1", callNonce: "N".repeat(22) };
const answer: AnswerBody = { v: 1, pushId: binding.pushId, member: "m1", status: "published", seq: 412, code: null, root32: "ab".repeat(16) };
const clear = { status: "published", seq: 412, code: null };

const open = (sealed: string, over: Partial<Parameters<typeof openAnswer>[1]> = {}) => openAnswer(sealed, { binding, epkSecret: epk.secret, memberSpub: spub, clear, ...over });
const refused = (f: () => unknown, why?: RegExp) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(AnswerError);
    expect((e as AnswerError).code).toBe("unauthenticated");
    if (why) expect((e as AnswerError).message).toMatch(why);
    return;
  }
  throw new Error("expected the answer to be refused");
};

describe("answer sealing and signature", () => {
  test("seal and open round trip; the sealed form is b64u(enc).b64u(ct)", () => {
    const s = sealAnswer(binding, epk.publicB64u, answer, agent);
    expect(s.sealed).toMatch(/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]+$/);
    const o = open(s.sealed);
    expect(o.answer).toEqual(answer);
    expect(o.answerJson).toBe(JSON.stringify(answer));
  });

  test("the signed message is the documented array, with domain separation", () => {
    const msg = answerSigMessage(binding, "published", 412, '{"x":1}');
    expect(msg.toString()).toBe(JSON.stringify(["prime-push-answer-v1", "acme", "inc1", binding.pushId, "apply", "m1", binding.callNonce, "published", 412, createHash("sha256").update('{"x":1}').digest("hex")]));
    expect(answerSigMessage(binding, "running", null, "{}").toString()).toContain('"running",null,');
  });

  test("the signature binds fleet, incarnation, push, op, member, nonce, status, seq and the answer", () => {
    const base = answerSigMessage(binding, "published", 412, "{}");
    const variants: Buffer[] = [
      answerSigMessage({ ...binding, fleet: "other" }, "published", 412, "{}"),
      answerSigMessage({ ...binding, incarnation: "inc2" }, "published", 412, "{}"),
      answerSigMessage({ ...binding, pushId: "Q".repeat(22) }, "published", 412, "{}"),
      answerSigMessage({ ...binding, op: "status" }, "published", 412, "{}"),
      answerSigMessage({ ...binding, member: "m2" }, "published", 412, "{}"),
      answerSigMessage({ ...binding, callNonce: "M".repeat(22) }, "published", 412, "{}"),
      answerSigMessage(binding, "noop", 412, "{}"),
      answerSigMessage(binding, "published", 413, "{}"),
      answerSigMessage(binding, "published", null, "{}"),
      answerSigMessage(binding, "published", 412, '{"a":1}'),
    ];
    for (const v of variants) expect(v.equals(base)).toBe(false);
  });

  describe("an answer that is not the member's for this call is refused", () => {
    const s = sealAnswer(binding, epk.publicB64u, answer, agent);

    test("another call: any field of the binding (the HPKE info differs)", () => {
      for (const b of [{ ...binding, callNonce: "M".repeat(22) }, { ...binding, op: "status" as const }, { ...binding, member: "m2" }, { ...binding, pushId: "Q".repeat(22) }, { ...binding, fleet: "x" }, { ...binding, incarnation: "inc2" }]) {
        refused(() => open(s.sealed, { binding: b }), /does not open/);
      }
    });

    test("a replay of an old answer into a later poll (a new call nonce)", () => {
      refused(() => open(s.sealed, { binding: { ...binding, callNonce: newPushId() } }));
    });

    test("another push's epk", () => {
      refused(() => open(s.sealed, { epkSecret: newEpk().secret }));
    });

    test("a signature by another key (the roster's spub for that member is not the signer)", () => {
      refused(() => open(s.sealed, { memberSpub: rawPublicKey(generateKeyPairSync("ed25519").privateKey).toString("base64url") }), /signature/);
      refused(() => open(s.sealed, { memberSpub: "short" }));
    });

    test("a gateway that seals its own answer to epk (it knows epk's public half) cannot sign it", () => {
      const forgery = sealAnswer(binding, epk.publicB64u, { ...answer, status: "published", seq: 999 }, generateKeyPairSync("ed25519").privateKey);
      refused(() => open(forgery.sealed, { clear: { status: "published", seq: 999, code: null } }), /signature/);
    });

    test("the clear status, seq or code differs from the signed one", () => {
      refused(() => open(s.sealed, { clear: { ...clear, status: "noop" } }), /signature/);
      refused(() => open(s.sealed, { clear: { ...clear, seq: 413 } }), /signature/);
      refused(() => open(s.sealed, { clear: { ...clear, seq: null } }), /signature/);
      refused(() => open(s.sealed, { clear: { ...clear, code: "conflict" } }), /code/);
    });

    test("a signed answer whose body disagrees with what was signed (the agent's bug is not a loophole)", () => {
      // signed with status "running" over a body that says "published"
      const body = { ...answer, status: "published" };
      const json = JSON.stringify(body);
      const sig = cryptoSign(null, answerSigMessage(binding, "running", 412, json), agent).toString("base64url");
      const payload = Buffer.from(JSON.stringify([json, sig]));
      const { enc, ct } = sealBase(Buffer.from(epk.publicB64u, "base64url"), Buffer.from(`prime-push-answer-v1\n${binding.fleet}\n${binding.incarnation}\n${binding.pushId}\n${binding.op}\n${binding.member}\n${binding.callNonce}`), Buffer.alloc(0), zstdPack(payload));
      const sealed = enc.toString("base64url") + "." + ct.toString("base64url");
      refused(() => open(sealed, { clear: { status: "running", seq: 412, code: null } }), /clear status/);
    });

    test("a body that names another member or push", () => {
      refused(() => open(sealAnswer(binding, epk.publicB64u, { ...answer, member: "m2" }, agent).sealed), /another member/);
      refused(() => open(sealAnswer(binding, epk.publicB64u, { ...answer, pushId: "Q".repeat(22) }, agent).sealed), /another push/);
    });

    test("tampered or malformed sealed text", () => {
      const [enc, ct] = s.sealed.split(".") as [string, string];
      refused(() => open(enc + "." + (ct[0] === "A" ? "B" : "A") + ct.slice(1)));
      refused(() => open(ct + "." + enc));
      refused(() => open(enc));
      refused(() => open(""));
      refused(() => open(enc + "." + ct + "." + ct));
      refused(() => open(42 as unknown as string));
      refused(() => open(enc + ".!!!"));
    });
  });

  test("only the status, seq and code the agent signed are acted on: an answer with a code", () => {
    const refusedAnswer: AnswerBody = { v: 1, status: "refused", seq: null, code: "conflict", paths: ["a.txt"] };
    const s = sealAnswer(binding, epk.publicB64u, refusedAnswer, agent);
    const o = open(s.sealed, { clear: { status: "refused", seq: null, code: "conflict" } });
    expect(o.answer.code).toBe("conflict");
    refused(() => open(s.sealed, { clear: { status: "refused", seq: null, code: null } }), /code/);
  });

  test("sealing refuses an answer with no status, a bad seq or a bad epk", () => {
    expect(() => sealAnswer(binding, epk.publicB64u, { status: "" }, agent)).toThrow(AnswerError);
    expect(() => sealAnswer(binding, epk.publicB64u, { status: "x", seq: 1.5 }, agent)).toThrow(AnswerError);
    expect(() => sealAnswer(binding, "short", { status: "x" }, agent)).toThrow(AnswerError);
  });

  test("fresh ids are 22 characters of base64url", () => {
    expect(newPushId()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newPushId()).not.toBe(newPushId());
    expect(epkLen()).toBe(43);
  });
});

function epkLen(): number {
  return newEpk().publicB64u.length;
}
