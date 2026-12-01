// The space's half of the push channel (design §2.9.1, §2.9.2): a signed `prime.fleet-push` call that the tool server admitted is written as a job
// into the inbox the host reads, and the call waits for the host's answer in the outbox and returns it. The space never decides anything about the push:
// it cannot open the documents, its answers say nothing the host did not sign, and its own statuses (`push-unavailable`, `busy`, `pending`) are
// plain refusals the caller treats as retry-able.
//
// Kept apart from code-mcp.ts so that it can be tested without starting a tool server.

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

import { CALLER_REFUSED_CODE, parseCallSig } from "./caller-key.ts";
import { AGENT_FRESH_MS, INBOX_BACKLOG_MAX, JOB_MAX_BYTES, PUSH_TOOL, pushCallArgs } from "./push/agent-channel.ts";

export interface PushChannelDirs {
  /** `--push-in`: where the space writes jobs (the host reads them). */
  inDir: string;
  /** `--push-out`: where the host writes answers and `agent.json` (the space reads them). */
  outDir: string;
}

export interface PushCall {
  /** What `CallerAuth.admit` said: the request, the key that signed it, and whether the signature was for the fleet's member. */
  request: unknown;
  keyId?: string;
  fleet?: boolean;
  raw?: string;
  callerSig?: string;
  /** This device's id, for the answers the space makes itself. */
  member: string;
}

export interface PushWriterOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often the outbox is looked at. */
  pollMs?: number;
}

const ANSWER_MAX_BYTES = 256 * 1024;
const MAX_WAIT_MS = 120_000;

/** Whether a request is a call of the push tool (whatever else is true of it). */
export function isPushCall(request: unknown): boolean {
  const r = request as { method?: unknown; params?: { name?: unknown } } | null;
  return !!r && typeof r === "object" && r.method === "tools/call" && r.params?.name === PUSH_TOOL;
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function idOf(request: unknown): unknown {
  const r = request as { id?: unknown } | null;
  return r && typeof r === "object" && r.id !== undefined ? r.id : null;
}

function result(request: unknown, structured: Record<string, unknown>, summary: string): unknown {
  return {
    jsonrpc: "2.0",
    id: idOf(request),
    result: { content: [{ type: "text", text: summary }], structuredContent: structured, isError: structured.status === "refused" },
  };
}

function refusal(request: unknown, pushId: string, member: string, code: string, status: "refused" | "pending" = "refused"): unknown {
  return result(request, { v: 1, pushId, member, status, code, retryAfterMs: 2000 }, `push ${status}: ${code}`);
}

/** Is the agent there? `agent.json` is rewritten every few seconds by the host; one that is older than `AGENT_FRESH_MS`, or missing, says no. */
export function agentIsFresh(outDir: string, now: number): boolean {
  try {
    const text = readSmall(join(outDir, "agent.json"), 4096);
    if (text === undefined) return false;
    const at = (JSON.parse(text) as { at?: unknown }).at;
    return typeof at === "number" && Math.abs(now - at) < AGENT_FRESH_MS;
  } catch {
    return false;
  }
}

/** A regular file's text, at most `max` bytes, read without following a link; undefined when it is anything else. */
function readSmall(file: string, max: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

let counter = 0;

/** Write one job: a temporary file the host's scan leaves alone, renamed to `<pushId>.<op>.<n>.json` once it is whole. */
export function writeJob(inDir: string, pushId: string, op: string, job: { raw: string; callerSig: string }, now: number): { ok: true; name: string } | { ok: false; code: string } {
  mkdirSync(inDir, { recursive: true });
  const dir = lstatSync(inDir);
  if (!dir.isDirectory() || dir.isSymbolicLink()) return { ok: false, code: "push-unavailable" };
  let waiting = 0;
  try {
    for (const name of readdirSync(inDir)) if (name.endsWith(".json")) waiting++;
  } catch {
    return { ok: false, code: "push-unavailable" };
  }
  if (waiting >= INBOX_BACKLOG_MAX) return { ok: false, code: "busy" };
  const text = JSON.stringify({ v: 1, op, raw: job.raw, callerSig: job.callerSig, at: now });
  if (Buffer.byteLength(text) > JOB_MAX_BYTES) return { ok: false, code: "limits" };
  counter = (counter + 1) % 1_000_000;
  const name = `${pushId}.${op}.${counter}.json`;
  const tmp = join(inDir, `.tmp-${process.pid}-${counter}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(inDir, name));
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // gone
    }
    throw err;
  }
  return { ok: true, name };
}

/** The answer in `<outDir>/<pushId>.json` if it is the one for this call (`nonce`), as the structured content of the reply. */
function takeAnswer(outDir: string, pushId: string, nonce: string, member: string): Record<string, unknown> | undefined {
  const text = readSmall(join(outDir, pushId + ".json"), ANSWER_MAX_BYTES);
  if (text === undefined) return undefined;
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (a.v !== 1 || a.nonce !== nonce || typeof a.status !== "string" || typeof a.answer !== "string") return undefined;
  return {
    v: 1,
    pushId,
    member,
    status: a.status,
    ...(typeof a.seq === "number" ? { seq: a.seq } : {}),
    ...(typeof a.code === "string" ? { code: a.code } : {}),
    ...(typeof a.retryAfterMs === "number" ? { retryAfterMs: a.retryAfterMs } : {}),
    answer: a.answer,
  };
}

/**
 * Run a `prime.fleet-push` call: the job is written, and the reply is the host's answer when it comes within `min(waitMs, 120 s)`, else `pending`.
 * Returns the JSON-RPC response for the call.
 */
export async function runPushCall(dirs: PushChannelDirs, call: PushCall, options: PushWriterOptions = {}): Promise<unknown> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const args = pushCallArgs(call.request);
  if (!args) return { jsonrpc: "2.0", id: idOf(call.request), error: { code: -32602, message: "invalid arguments for " + PUSH_TOOL } };
  // Only a call signed for this fleet's member is run: the raw frame and its signature are what the host verifies again.
  if (call.keyId === undefined || call.fleet !== true || typeof call.raw !== "string" || typeof call.callerSig !== "string") {
    return { jsonrpc: "2.0", id: idOf(call.request), error: { code: CALLER_REFUSED_CODE, message: PUSH_TOOL + " is called with a signature for the fleet's member" } };
  }
  if (!agentIsFresh(dirs.outDir, now())) return refusal(call.request, args.pushId, call.member, "push-unavailable");
  const nonce = parseCallSig(call.callerSig)?.nonce;
  if (nonce === undefined) return refusal(call.request, args.pushId, call.member, "push-unavailable");
  let wrote: ReturnType<typeof writeJob>;
  try {
    wrote = writeJob(dirs.inDir, args.pushId, args.op, { raw: call.raw, callerSig: call.callerSig }, now());
  } catch {
    return refusal(call.request, args.pushId, call.member, "push-unavailable");
  }
  if (!wrote.ok) return refusal(call.request, args.pushId, call.member, wrote.code);
  const waitMs = Math.min(args.waitMs ?? 0, MAX_WAIT_MS);
  const deadline = now() + waitMs;
  const pollMs = options.pollMs ?? 100;
  for (;;) {
    const answer = takeAnswer(dirs.outDir, args.pushId, nonce, call.member);
    if (answer) return result(call.request, answer, `push ${args.op}: ${String(answer.status)}${typeof answer.code === "string" ? " (" + answer.code + ")" : ""}`);
    if (now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
  }
  // Nothing yet: the call is not lost, the caller asks again. If the host went away meanwhile it is told so.
  if (!agentIsFresh(dirs.outDir, now())) return refusal(call.request, args.pushId, call.member, "push-unavailable");
  return refusal(call.request, args.pushId, call.member, "pending", "pending");
}
