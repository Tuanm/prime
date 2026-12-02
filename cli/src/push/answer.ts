// Answers: what the host agent says back to a caller, sealed so that the gateway cannot read it and signed so that it cannot forge it.
//
// Sealing (agent -> caller): the caller makes an X25519 key `epk` per push and sends it in every call.
//
//   sealedAnswer = b64u(enc) + "." + b64u(ct)
//   (enc, ct)    = HPKE.SealBase(pkR = epk, info, aad = "", pt = zstd(payload))
//   info         = utf8("prime-push-answer-v1\n" + fleet + "\n" + incarnation + "\n" + pushId + "\n" + op + "\n" + member + "\n" + callNonce)
//   payload      = utf8(JSON.stringify([answerJson, b64u(agentSig)]))      answerJson is the answer's JSON text, as a string
//   callNonce    = the nonce of the x-prime-call-sig of the call this answers
//
// Signature (the member's signing key, over what binds the answer to this call):
//
//   answerSigMsg = utf8(JSON.stringify(["prime-push-answer-v1", fleet, incarnation, pushId, op, member, callNonce, status, seq, hex(SHA-256(utf8(answerJson)))]))
//
// In a device scope the tag is "prime-push-dev-answer-v1" and slots 1 and 2 are the device id and the push key id; the member is the device id, and the
// key id is "" for the answer to `hello` (the caller does not know the key yet) and a key id for every other op, so an answer is bound to the key it was
// made under: one made for `hello` does not open as one for any other call, and one for a key does not open for another key.
//
// A caller accepts an answer only if it opens under its epk and the info of THIS call, the agent's signature verifies with the member's
// signing key from the verified roster, and the clear status, seq and code that came with it are the signed ones. Whether the reply that
// carried it was certified by the roster, and that the member is the one called, are the transport's checks (design §2.5.3, rules 1 and 2).

import { createHash, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { publicKeyFromRaw } from "../caller-key.ts";
import { generateX25519Pair, HpkeError, openBase, sealBase } from "./hpke.ts";
import { parseBounded, scopeOf, scopeSlots, type ScopeSel } from "./format.ts";
import { DEVICE_ID_RE, KEY_ID_RE } from "./chunk.ts";
import { zstdPack, zstdUnpack, ZstdError } from "./zstd.ts";

export const ANSWER_TAG = "prime-push-answer-v1";
export const DEV_ANSWER_TAG = "prime-push-dev-answer-v1";
const TAG = { fleet: ANSWER_TAG, device: DEV_ANSWER_TAG } as const;
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export type PushOp = "hello" | "plan" | "prefetch" | "apply" | "status" | "abort";

/** What an answer is bound to: the push, the operation, the member, and the call (its nonce). */
export type AnswerBinding = {
  pushId: string;
  op: PushOp;
  /** The member; in a device scope, the device id. */
  member: string;
  callNonce: string;
} & ScopeSel;

/** The fields every answer carries, signed. Other fields are the operation's (see `PlanAnswer`). */
export interface AnswerBody {
  status: string;
  seq?: number | null;
  code?: string | null;
  [field: string]: unknown;
}

/** What came in the clear next to the sealed answer. */
export interface ClearAnswerFields {
  status: string;
  seq: number | null;
  code: string | null;
}

export class AnswerError extends Error {
  constructor(
    /** `unauthenticated`: the answer is not one the member signed for this call. `bad-answer`: it is not an answer at all. */
    readonly code: "unauthenticated" | "bad-answer",
    message: string,
  ) {
    super(message);
    this.name = "AnswerError";
  }
}

export interface Epk {
  /** The X25519 secret key: kept in memory and in the resume file, never sent. */
  secret: Buffer;
  /** b64u of the raw 32-byte public key: what goes in every call as `epk`. */
  publicB64u: string;
}

export function newEpk(): Epk {
  const pair = generateX25519Pair();
  return { secret: pair.secret, publicB64u: pair.public.toString("base64url") };
}

/** A fresh push id (or call nonce): b64u of 16 random bytes. */
export function newPushId(): string {
  return randomBytes(16).toString("base64url");
}

/** Why a binding cannot be used, or undefined. Only a device scope is looked at: its member is its device id, and its key id is "" for `hello` and a key id for every other op. */
function bindingProblem(b: AnswerBinding): string | undefined {
  const scope = scopeOf(b);
  if (scope.kind === "fleet") return undefined;
  if (typeof scope.deviceId !== "string" || !DEVICE_ID_RE.test(scope.deviceId)) return "the scope's device id";
  if (b.member !== scope.deviceId) return "the member is not the scope's device";
  // The caller does not know the push key when it says hello, so that binding has no key id; every other binding has one.
  if (b.op === "hello") return scope.keyId === "" ? undefined : "the answer to hello has no key id";
  if (typeof scope.keyId !== "string" || !KEY_ID_RE.test(scope.keyId)) return "the scope's key id";
  return undefined;
}

function infoOf(b: AnswerBinding): Buffer {
  const scope = scopeOf(b);
  const [slot1, slot2] = scopeSlots(scope);
  return Buffer.from(`${TAG[scope.kind]}\n${slot1}\n${slot2}\n${b.pushId}\n${b.op}\n${b.member}\n${b.callNonce}`, "utf8");
}

/** The bytes the agent signs. `seq` is a number or null. */
export function answerSigMessage(b: AnswerBinding, status: string, seq: number | null, answerJson: string): Buffer {
  const scope = scopeOf(b);
  const [slot1, slot2] = scopeSlots(scope);
  return Buffer.from(
    JSON.stringify([TAG[scope.kind], slot1, slot2, b.pushId, b.op, b.member, b.callNonce, status, seq, createHash("sha256").update(answerJson, "utf8").digest("hex")]),
    "utf8",
  );
}

export interface SealedAnswer {
  /** `b64u(enc).b64u(ct)`. */
  sealed: string;
  answerJson: string;
  agentSig: string;
}

/** The agent's side: sign the answer with the member's signing key and seal it to the caller's `epk`. */
export function sealAnswer(binding: AnswerBinding, epkPublicB64u: string, answer: AnswerBody, signingKey: KeyObject): SealedAnswer {
  const problem = bindingProblem(binding);
  if (problem) throw new AnswerError("bad-answer", problem);
  if (typeof answer.status !== "string" || answer.status.length === 0) throw new AnswerError("bad-answer", "an answer has a status");
  const seq = answer.seq ?? null;
  if (seq !== null && !Number.isSafeInteger(seq)) throw new AnswerError("bad-answer", "seq is an integer or null");
  const epk = Buffer.from(epkPublicB64u, "base64url");
  if (epk.length !== 32) throw new AnswerError("bad-answer", "epk is 32 bytes");
  const answerJson = JSON.stringify(answer);
  const agentSig = cryptoSign(null, answerSigMessage(binding, answer.status, seq, answerJson), signingKey).toString("base64url");
  const payload = Buffer.from(JSON.stringify([answerJson, agentSig]), "utf8");
  if (payload.length > MAX_ANSWER_BYTES) throw new AnswerError("bad-answer", "the answer is too large");
  const { enc, ct } = sealBase(epk, infoOf(binding), Buffer.alloc(0), zstdPack(payload));
  return { sealed: enc.toString("base64url") + "." + ct.toString("base64url"), answerJson, agentSig };
}

export interface OpenAnswerInput {
  binding: AnswerBinding;
  /** The `epk` secret of this push. */
  epkSecret: Uint8Array;
  /** The member's signing key (b64u raw 32 bytes) from the caller's verified roster: a live, non-viewer tenure's `spub`. */
  memberSpub: string;
  /** What arrived in the clear. They are acted on only because they are equal to the signed ones. */
  clear: ClearAnswerFields;
}

export interface OpenedAnswer {
  answer: AnswerBody;
  answerJson: string;
}

const unauthenticated = (why: string): never => {
  throw new AnswerError("unauthenticated", why);
};

/** The caller's side. Throws `AnswerError("unauthenticated")` on any failure: the push stops, with no retry against a lying gateway. */
export function openAnswer(sealed: unknown, input: OpenAnswerInput): OpenedAnswer {
  const problem = bindingProblem(input.binding);
  if (problem) return unauthenticated(problem);
  if (typeof sealed !== "string") return unauthenticated("no sealed answer");
  const parts = sealed.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]{43}$/.test(parts[0]!) || !/^[A-Za-z0-9_-]+$/.test(parts[1]!)) return unauthenticated("a malformed sealed answer");
  let packed: Buffer;
  try {
    packed = openBase(Buffer.from(parts[0]!, "base64url"), input.epkSecret, infoOf(input.binding), Buffer.alloc(0), Buffer.from(parts[1]!, "base64url"));
  } catch (err) {
    return unauthenticated(err instanceof HpkeError ? "the answer does not open for this call" : "the answer is malformed");
  }
  let payload: Buffer;
  try {
    payload = zstdUnpack(packed, MAX_ANSWER_BYTES);
  } catch (err) {
    return unauthenticated(err instanceof ZstdError ? err.message : "the answer does not decode");
  }
  let pair: unknown;
  try {
    pair = parseBounded(payload, 2);
  } catch {
    return unauthenticated("the answer's payload is not JSON");
  }
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(pair[1])) return unauthenticated("the answer's payload is not [answer, signature]");
  const answerJson = pair[0];
  let spub: Buffer;
  try {
    spub = Buffer.from(input.memberSpub, "base64url");
  } catch {
    return unauthenticated("the member's signing key");
  }
  if (spub.length !== 32) return unauthenticated("the member's signing key is not 32 bytes");
  let verified = false;
  try {
    verified = cryptoVerify(null, answerSigMessage(input.binding, input.clear.status, input.clear.seq, answerJson), publicKeyFromRaw(spub), Buffer.from(pair[1], "base64url"));
  } catch {
    verified = false;
  }
  if (!verified) return unauthenticated("the agent's signature does not verify for this call");
  let answer: unknown;
  try {
    answer = parseBounded(Buffer.from(answerJson, "utf8"), 12);
  } catch {
    return unauthenticated("the signed answer is not JSON");
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return unauthenticated("the signed answer is not an object");
  const body = answer as AnswerBody;
  // The signature binds status and seq as given; the signed body must say the same, and the clear code must be the signed code.
  if (body.status !== input.clear.status) return unauthenticated("the clear status is not the signed one");
  if ((body.seq ?? null) !== input.clear.seq) return unauthenticated("the clear seq is not the signed one");
  if ((body.code ?? null) !== input.clear.code) return unauthenticated("the clear code is not the signed one");
  if (body.member !== undefined && body.member !== input.binding.member) return unauthenticated("the signed answer names another member");
  if (body.pushId !== undefined && body.pushId !== input.binding.pushId) return unauthenticated("the signed answer is for another push");
  return { answer: body, answerJson };
}
