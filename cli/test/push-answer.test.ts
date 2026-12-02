import { describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { rawPublicKey } from "../src/caller-key.ts";
import { keyIdOf } from "../src/fleet-crypto.ts";
import { AnswerError, answerSigMessage, newEpk, newPushId, openAnswer, sealAnswer, type AnswerBinding, type AnswerBody } from "../src/push/answer.ts";
import type { PushScope } from "../src/push/format.ts";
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

describe("device scope answers", () => {
  const keyId = keyIdOf(Buffer.alloc(32, 4).toString("base64"));
  const scopeOf = (k: string, id = "anon-0123456789ab"): PushScope => ({ kind: "device", deviceId: id, keyId: k });
  const dbind = (over: Partial<AnswerBinding> = {}): AnswerBinding => ({ scope: scopeOf(keyId), pushId: "P".repeat(22), op: "plan", member: "anon-0123456789ab", callNonce: "N".repeat(22), ...over }) as AnswerBinding;
  const dbody: AnswerBody = { v: 1, pushId: "P".repeat(22), member: "anon-0123456789ab", status: "planned", code: null, seq: null, held: 3 };
  const dclear = { status: "planned", seq: null, code: null };
  const dopen = (sealed: string, b: AnswerBinding, over: Partial<Parameters<typeof openAnswer>[1]> = {}) => openAnswer(sealed, { binding: b, epkSecret: epk.secret, memberSpub: spub, clear: dclear, ...over });

  test("seal and open round trip", () => {
    const b = dbind();
    const s = sealAnswer(b, epk.publicB64u, dbody, agent);
    expect(dopen(s.sealed, b).answer).toEqual(dbody);
  });

  test("the signed message is the documented array under the device domain", () => {
    const msg = answerSigMessage(dbind(), "planned", null, '{"x":1}');
    expect(msg.toString()).toBe(JSON.stringify(["prime-push-dev-answer-v1", "anon-0123456789ab", keyId, "P".repeat(22), "plan", "anon-0123456789ab", "N".repeat(22), "planned", null, createHash("sha256").update('{"x":1}').digest("hex")]));
    // and it is not the fleet's for the same fields
    expect(msg.equals(answerSigMessage({ fleet: "anon-0123456789ab", incarnation: keyId, pushId: "P".repeat(22), op: "plan", member: "anon-0123456789ab", callNonce: "N".repeat(22) }, "planned", null, '{"x":1}'))).toBe(false);
  });

  test("the answer is bound to the key id, the device, the push, the call and the op", () => {
    const b = dbind();
    const s = sealAnswer(b, epk.publicB64u, dbody, agent);
    for (const other of [
      dbind({ scope: scopeOf(keyIdOf(Buffer.alloc(32, 5).toString("base64"))) }),
      dbind({ scope: scopeOf(keyId, "dev-2"), member: "dev-2" }),
      dbind({ pushId: "Q".repeat(22) }),
      dbind({ callNonce: "M".repeat(22) }),
      dbind({ op: "apply" }),
    ]) refused(() => dopen(s.sealed, other), /does not open/);
    // the signature, too, is over the key id: the same sealed text with a body signed for another key
    const forged = sealAnswer(dbind({ scope: scopeOf(keyIdOf(Buffer.alloc(32, 5).toString("base64"))) }), epk.publicB64u, dbody, agent);
    refused(() => dopen(forged.sealed, b), /does not open/);
  });

  test("an answer bound to op plan will not open as apply", () => {
    const s = sealAnswer(dbind({ op: "plan" }), epk.publicB64u, dbody, agent);
    refused(() => dopen(s.sealed, dbind({ op: "apply" })), /does not open/);
    refused(() => dopen(s.sealed, dbind({ op: "status" })), /does not open/);
  });

  test("a device answer does not open under a fleet binding, and the reverse", () => {
    const s = sealAnswer(dbind(), epk.publicB64u, dbody, agent);
    refused(() => dopen(s.sealed, { fleet: "anon-0123456789ab", incarnation: keyId, pushId: "P".repeat(22), op: "plan", member: "anon-0123456789ab", callNonce: "N".repeat(22) }), /does not open/);
    const f = sealAnswer(binding, epk.publicB64u, answer, agent);
    refused(() => dopen(f.sealed, dbind()), /does not open/);
  });

  /** An answer made by hand, as a malicious or buggy agent could: signed and sealed under exactly the binding fields given. */
  const handSeal = (f: { slot1: string; slot2: string; pushId: string; op: string; member: string; callNonce: string }, status = "planned"): string => {
    const json = JSON.stringify({ ...dbody, status });
    const msg = Buffer.from(JSON.stringify(["prime-push-dev-answer-v1", f.slot1, f.slot2, f.pushId, f.op, f.member, f.callNonce, status, null, createHash("sha256").update(json).digest("hex")]));
    const sig = cryptoSign(null, msg, agent).toString("base64url");
    const info = Buffer.from(`prime-push-dev-answer-v1\n${f.slot1}\n${f.slot2}\n${f.pushId}\n${f.op}\n${f.member}\n${f.callNonce}`);
    const { enc, ct } = sealBase(Buffer.from(epk.publicB64u, "base64url"), info, Buffer.alloc(0), zstdPack(Buffer.from(JSON.stringify([json, sig]))));
    return enc.toString("base64url") + "." + ct.toString("base64url");
  };
  const fields = { slot1: "anon-0123456789ab", slot2: keyId, pushId: "P".repeat(22), op: "plan", member: "anon-0123456789ab", callNonce: "N".repeat(22) };

  test("the hand-made well-formed answer for a good binding opens (the harness is sound)", () => {
    expect(dopen(handSeal(fields), dbind()).answer.status).toBe("planned");
  });

  test("hello has an empty key id, and only hello does", () => {
    const hello = dbind({ op: "hello", scope: scopeOf("") });
    const s = sealAnswer(hello, epk.publicB64u, dbody, agent);
    expect(dopen(s.sealed, hello).answer).toEqual(dbody);
    // a hello with a key id, or another op with none, is no binding: refused when sealing and when opening
    for (const b of [dbind({ op: "hello", scope: scopeOf(keyId) }), dbind({ op: "plan", scope: scopeOf("") })]) {
      expect(() => sealAnswer(b, epk.publicB64u, dbody, agent)).toThrow(AnswerError);
      refused(() => dopen(s.sealed, b), /key id/);
    }
  });

  test("an answer made by hand for a binding that is not allowed is refused when opened, though it is signed and sealed correctly", () => {
    // op plan with no key id: it would open under the info that is made from this binding, were the binding not refused first
    const noKey = { ...fields, slot2: "" };
    const forbidden = handSeal(noKey);
    refused(() => dopen(forbidden, dbind({ scope: scopeOf("") })), /key id/);
    // and it does not open for the proper binding either, since the info differs
    refused(() => dopen(forbidden, dbind()), /does not open/);
    // hello with a key id
    const helloKeyed = handSeal({ ...fields, op: "hello" });
    refused(() => dopen(helloKeyed, dbind({ op: "hello" })), /key id/);
    // a member that is not the device
    const otherMember = handSeal({ ...fields, member: "anon-other" });
    refused(() => dopen(otherMember, dbind({ member: "anon-other" })), /member/);
  });

  test("an empty key id is for hello only, the member is the device, and the key id is a 12-character base64 id", () => {
    const bad = (b: AnswerBinding) => {
      expect(() => sealAnswer(b, epk.publicB64u, dbody, agent)).toThrow(AnswerError);
      refused(() => dopen("x.y", b));
    };
    for (const op of ["plan", "apply", "status", "abort", "prefetch"] as const) bad(dbind({ op, scope: scopeOf("") }));
    bad(dbind({ member: "dev-2" }));
    bad(dbind({ scope: scopeOf("short") }));
    bad(dbind({ scope: scopeOf("K".repeat(22)) }));
    bad(dbind({ scope: scopeOf(keyId, "bad id"), member: "bad id" }));
  });

  test("a signature by another key, and a changed clear status, still refuse", () => {
    const b = dbind();
    const s = sealAnswer(b, epk.publicB64u, dbody, agent);
    refused(() => dopen(s.sealed, b, { memberSpub: rawPublicKey(generateKeyPairSync("ed25519").privateKey).toString("base64url") }), /signature/);
    refused(() => dopen(s.sealed, b, { clear: { ...dclear, status: "applied" } }), /signature/);
    refused(() => dopen(s.sealed, b, { clear: { ...dclear, seq: 1 } }), /signature/);
    refused(() => dopen(sealAnswer(b, epk.publicB64u, { ...dbody, member: "dev-2" }, agent).sealed, b), /another member/);
  });

  test("a fixed binding, body and signing key give the same signature message and signature: the device format does not drift", () => {
    const fixedKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 5)]), format: "der", type: "pkcs8" });
    const b = dbind({ scope: scopeOf("RMmU/hIkdXk=") , pushId: "Q".repeat(22) });
    expect(createHash("sha256").update(answerSigMessage(b, "planned", null, "{}")).digest("hex")).toBe("5b1b0df150bd3ed8535fa6cf91761e9b3d601e71c0ebaaed715444599196765d");
    const sealed = sealAnswer(b, Buffer.alloc(32, 9).toString("base64url"), { v: 1, status: "planned", seq: null, code: null, held: 3 }, fixedKey);
    expect(sealed.agentSig).toBe("-c5zjghKzUd-pE58a4ofI7yOitWwua8Jq2rmxXyfGEjDI18jg_c49d1FZUhsiJZiI0zqgDTHqqkqafOmsARDDw");
  });
});
