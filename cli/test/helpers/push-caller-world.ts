// The caller of a push, run against the agent's real engine (test/helpers/push-world.ts): the tool call is signed with a real caller key and handed to
// the engine as the space would hand it, the answer is read from the outbox as the space's long-poll reads it, and the objects go through the world's
// fake object store. What is not real is only the relay and the reply certificate, which `certified` stands in for.

import { createPrivateKey, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { loadOrCreateSignKey } from "../../src/fleet-agent.ts";
import { sealAnswer } from "../../src/push/answer.ts";
import { fleetMemberTarget, parseCallSig, signCall } from "../../src/caller-key.ts";
import { UnauthenticatedReplyError } from "../../src/client.ts";
import { type PushCaller, type PushCallResult, type PushDeps } from "../../src/fleet-push.ts";
import { PushGateway } from "../../src/push/gateway.ts";
import { FLEET, INCARNATION, MEMBER, PushWorld } from "./push-world.ts";

export const GW = "http://fake";

export interface Meddle {
  /** Change what the engine answered before the caller sees it (the gateway's hand). */
  answer?: (op: string, structured: Record<string, unknown>) => Record<string, unknown>;
  /** Say that the reply is not certified by the member. */
  uncertified?: (op: string) => boolean | "no-certificate";
  /** Make the call fail. */
  fail?: (op: string, args: Record<string, unknown>) => Error | undefined;
}

export class InProcessCaller implements PushCaller {
  calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  resets = 0;
  private n = 0;
  constructor(
    private readonly w: PushWorld,
    public meddle: Meddle = {},
  ) {}

  resetMember(): void {
    this.resets++;
  }

  async call(args: Record<string, unknown>): Promise<PushCallResult> {
    const op = String(args.op);
    this.calls.push({ op, args });
    const failure = this.meddle.fail?.(op, args);
    if (failure) throw failure;
    const raw = JSON.stringify({ jsonrpc: "2.0", id: ++this.n, method: "tools/call", params: { name: "prime.fleet-push", arguments: args } });
    const callerSig = signCall(this.w.callerKey, fleetMemberTarget(FLEET, MEMBER), raw);
    const nonce = parseCallSig(callerSig)!.nonce;
    await this.w.engine.handleJob({ v: 1, op: op as never, raw, callerSig, at: Date.now() }, "test");
    const uncertified = this.meddle.uncertified?.(op);
    if (uncertified === "no-certificate") throw new UnauthenticatedReplyError(`${MEMBER} answered without a certificate: its space is not certified yet (it may still be starting)`, undefined, "no-certificate");
    if (uncertified) throw new UnauthenticatedReplyError(`unauthenticated answer from ${MEMBER}: no member of the owner's roster vouches for it`, undefined, "not-vouched");
    const pushId = String(args.pushId);
    const out = this.w.outAnswer(pushId);
    let structured: Record<string, unknown>;
    if (!out || out.nonce !== nonce) structured = { v: 1, pushId, member: MEMBER, status: "pending", code: "pending", retryAfterMs: 2000 };
    else {
      structured = { v: 1, pushId, member: MEMBER, status: out.status, ...(typeof out.seq === "number" ? { seq: out.seq } : {}), ...(typeof out.code === "string" ? { code: out.code } : {}), answer: out.answer };
    }
    if (this.meddle.answer) structured = this.meddle.answer(op, structured);
    return { structured, nonce, member: MEMBER };
  }
}

export interface CallerWorld {
  deps: PushDeps;
  caller: InProcessCaller;
  storeDir: string;
  /** A directory to make sources in. */
  srcRoot: string;
  src(rel: string, files: Record<string, string | Buffer>): string;
  cleanup(): void;
}

/** What a `PushDeps` needs, wired to a `PushWorld`. */
export function callerWorld(w: PushWorld, over: Partial<PushDeps> = {}): CallerWorld {
  const dir = mkdtempSync(join(tmpdir(), "push-caller-"));
  const storeDir = join(dir, "push-store");
  const srcRoot = join(dir, "src");
  mkdirSync(srcRoot, { recursive: true });
  const caller = new InProcessCaller(w);
  const deps: PushDeps = {
    fleet: FLEET,
    gatewayOrigin: GW,
    caller,
    gateway: new PushGateway({
      gateway: GW,
      fleet: FLEET,
      signer: { keyId: w.callerKey.keyId, privateKey: w.callerKey.privateKey },
      authHeaders: { "x-prime-device": "laptop", "x-device-token": "t" },
      fetch: w.store.fetch,
    }),
    callerKey: w.callerKey,
    roster: async () => w.roster,
    storeDir,
    resolveSrc: (s) => realpathSync(s),
    sleep: async () => undefined,
    waitMs: { initial: 1500, max: 1500 },
    rosterWaitMs: 1,
    ...over,
  };
  return {
    deps,
    caller,
    storeDir,
    srcRoot,
    src(rel, files) {
      const root = join(srcRoot, rel);
      mkdirSync(root, { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), content);
      }
      return root;
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Make a link, or say that this machine cannot (Windows without developer mode or elevation refuses a file link). A link to a directory is a
 * junction there: it needs no privilege, and a real path resolves through it the same way.
 */
export function tryLink(target: string, path: string, kind: "file" | "dir" = "file"): boolean {
  try {
    if (process.platform === "win32") symlinkSync(target, path, kind === "dir" ? "junction" : "file");
    else symlinkSync(target, path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "UNKNOWN") return false;
    throw err;
  }
}

/** A path that exists on every machine and is in no push root. */
export const ELSEWHERE = process.execPath;

/** A caller whose answers to `op` are genuinely signed by the member's agent key, saying `body`; every other op goes to the real engine. */
export function signedAs(w: PushWorld, c: CallerWorld, op: string, body: Record<string, unknown>): PushCaller {
  const inner = c.caller;
  const key = createPrivateKey(loadOrCreateSignKey(w.paths.keyFile).privateKey);
  return {
    resetMember: () => undefined,
    async call(args) {
      if (args.op !== op) return inner.call(args);
      const nonce = randomBytes(16).toString("base64url");
      const sealed = sealAnswer({ fleet: FLEET, incarnation: INCARNATION, pushId: String(args.pushId), op: op as never, member: MEMBER, callNonce: nonce }, String(args.epk), body as never, key);
      return {
        structured: { v: 1, pushId: args.pushId, member: MEMBER, status: body.status, ...(body.seq !== undefined ? { seq: body.seq } : {}), ...(body.code !== undefined ? { code: body.code } : {}), ...(body.retryAfterMs !== undefined ? { retryAfterMs: body.retryAfterMs } : {}), answer: sealed.sealed },
        nonce,
        member: MEMBER,
      };
    },
  };
}
