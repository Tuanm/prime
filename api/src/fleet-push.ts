// The gateway's side of `push`: what lets a machine that is not a member copy files into a fleet's primary.
//
// The gateway only keeps ciphertext. These routes say who may put an object into a dedicated bucket (PUSH_BUCKET) and who may read one back,
// and nothing here can open one:
//
//   push-urls     the URLs to PUT objects to (and GET them from), minted only for the objects that are missing or stale
//   push-missing  which of a list of objects are missing or stale
//   push-obj      one object, through the Worker, for a gateway that has no presigning credentials (and for a device that cannot reach the store)
//   push-del      a member takes the documents of a finished push away
//
// Every route is proved twice. The transport proves a device (its credential) or the fleet itself (its own token). The request is then signed
// with a key the owner-signed roster lists: a caller's, or a member's signing key, for the target push:<fleet>/<route> (so that what was signed
// for one route is refused at another). The fleet's object says which key that is and whether it is live
// (`/push-auth`); this file checks the signature, the clock, the rate and what the key may do. Nothing is stored, and no body is read, for a
// request that has not passed.
//
// R2 keys are `c/<fleet>/<objectId>` (chunks, kept 7 days by the bucket's lifecycle) and `d/<fleet>/<docId>` (documents, 2 days); the names
// in URLs are `c-<id>` and `d-<id>`.

import type { Env } from "./config";
import { num } from "./config";
import type { FleetDeps } from "./fleets-routes";
import { markSeen } from "./fleets-routes";
import { budgetAdmit, budgetRelease } from "./files-routes";
import { readBounded } from "./body";
import { RateLimiter, clientKey } from "./rate-limit";
import { countFleetR2 } from "./usage";
import { verifyBytes } from "./fleet-roster";
import { presignUrl, sha256Hex } from "./s3-presign";

/** What a member says (in `caps`) when its build can take part in a push. */
export const PUSH_CAP = "push1";
export const PUSH_SIG_HEADER = "x-prime-push-sig";
export const PUSH_ACTIONS: ReadonlySet<string> = new Set(["push-urls", "push-missing", "push-obj", "push-del"]);

const MIB = 1024 * 1024;
/** The most a chunk object weighs (a chunk of 8 MiB, its codec header and its tag, and a margin), and a document. */
export const CHUNK_OBJECT_MAX = 8 * MIB + 64 * 1024;
export const DOC_OBJECT_MAX = 32 * MIB;
export const MAX_ITEMS = 256;
export const MAX_DELETES = 16;
const SKEW_MS = 5 * 60_000;
const RATE_WINDOW_MS = 60_000;
const RATE_DEFAULT_MAX = 120;
const URL_TTL_DEFAULT_S = 900;
/** An object older than this is rewritten by the next push that needs it, so that none is near the bucket's 7 days when a push relies on it. */
const REUSE_MAX_AGE_DEFAULT_S = 5 * 24 * 3600;
const HEAD_GROUP = 16;
const PUSH_RETRY_MS = 60_000;

const NAME_RE = /^([cd])-([0-9a-f]{64})$/;
const PUSH_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** The R2 endpoint of an account, in the default, EU and FedRAMP jurisdictions. */
export const R2_HOST_RE = /^[0-9a-f]{32}(\.(eu|fedramp))?\.r2\.cloudflarestorage\.com$/;

// ---- answers -----------------------------------------------------------------------------------------------------------------------------

function fail(status: number, code: string, error: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return Response.json({ error, code, ...extra }, { status, headers: { "cache-control": "no-store", ...headers } });
}

/**
 * The code a refusal that came from elsewhere is given when it names none, by its status. The only 503 the credential check gives is the one for a
 * gateway with no token pepper (`pepperMissingResponse`).
 */
const codeOfStatus = (status: number): string => (status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 429 ? "rate-limited" : status === 503 ? "pepper-missing" : "error");

/**
 * A refusal that came from elsewhere (the credential check, which answers `{error}` and no code), made one of ours: JSON with a string `code`,
 * the status and the `retry-after` it had. What is not JSON is replaced by JSON that says the same.
 */
async function coded(res: Response): Promise<Response> {
  const status = res.status >= 400 ? res.status : 401;
  const retry = res.headers.get("retry-after");
  const headers: Record<string, string> = retry ? { "retry-after": retry } : {};
  let detail: Record<string, unknown> | null = null;
  if ((res.headers.get("content-type") ?? "").includes("application/json")) {
    const parsed: unknown = await res.clone().json().catch(() => null);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>;
  }
  if (detail && typeof detail.code === "string") return res;
  const { error, code: _code, ...rest } = detail ?? {};
  return fail(status, codeOfStatus(status), typeof error === "string" ? error : status === 401 ? "unauthorized" : "the request was refused", rest, headers);
}

const pausedAnswer = (): Response =>
  fail(409, "paused", "the fleet is paused", { paused: true, retryAfterMs: PUSH_RETRY_MS }, { "retry-after": String(PUSH_RETRY_MS / 1000) });

// ---- configuration -----------------------------------------------------------------------------------------------------------------------

interface PushConfig {
  bucketName: string;
  /** Present only when all three of the credentials are set (and the host is an R2 endpoint): URLs are then presigned. */
  presign: { accessKeyId: string; secretAccessKey: string; host: string } | null;
  ttlS: number;
  reuseMaxAgeMs: number;
  rateMax: number;
}

/** Whether pushing is turned on: only the exact value `on` does it. */
export function pushOn(env: Env): boolean {
  return (env.FLEET_PUSH ?? "").trim().toLowerCase() === "on";
}

function configOf(env: Env): PushConfig {
  const accessKeyId = (env.PUSH_R2_ACCESS_KEY_ID ?? "").trim();
  const secretAccessKey = (env.PUSH_R2_SECRET_ACCESS_KEY ?? "").trim();
  const account = (env.PUSH_R2_ACCOUNT_ID ?? "").trim().toLowerCase();
  const host = (env.PUSH_R2_ACCOUNT_HOST ?? "").trim().toLowerCase() || (account ? account + ".r2.cloudflarestorage.com" : "");
  let presign: PushConfig["presign"] = null;
  if (accessKeyId && secretAccessKey && host) {
    if (R2_HOST_RE.test(host)) presign = { accessKeyId, secretAccessKey, host };
    else console.warn("push: PUSH_R2_ACCOUNT_HOST is not an R2 endpoint, so objects go through the Worker");
  }
  const ttl = num(env, "PUSH_URL_TTL_S", URL_TTL_DEFAULT_S);
  const reuse = num(env, "PUSH_REUSE_MAX_AGE_S", REUSE_MAX_AGE_DEFAULT_S);
  const rate = num(env, "PUSH_RATE_MAX", RATE_DEFAULT_MAX);
  return {
    bucketName: (env.PUSH_R2_BUCKET ?? "").trim() || "prime-push",
    presign,
    ttlS: Math.min(Math.max(ttl, 30), 7 * 24 * 3600),
    reuseMaxAgeMs: (reuse > 0 ? reuse : REUSE_MAX_AGE_DEFAULT_S) * 1000,
    rateMax: rate,
  };
}

// ---- who is asking -----------------------------------------------------------------------------------------------------------------------

/** The meaning of the key that signed a request, as the fleet's object gave it. */
interface Signer {
  kind: "caller" | "member";
  member: string | null;
  keyId: string;
}

interface Verdict {
  found?: boolean;
  kind?: "caller" | "member";
  spub?: string;
  member?: string;
  viewer?: boolean;
  deviceOk?: boolean;
  paused?: boolean;
  lacking?: unknown;
}

interface Transport {
  via: "device" | "fleet";
  /** The device named, "" for the fleet's own token. */
  device: string;
}

/** The credential of the transport: a device's, or the fleet's own token (the name of the fleet as the device). */
async function transportOf(deps: FleetDeps, fleetId: string): Promise<Transport | Response> {
  const claimed = deps.request.headers.get("x-prime-device") ?? "";
  if (!claimed) return fail(401, "unauthorized", "unauthorized");
  if (claimed === fleetId) {
    if (!deps.authorizeFleetToken) return fail(401, "unauthorized", "unauthorized");
    const proved = await deps.authorizeFleetToken(fleetId);
    if (!proved.ok) return coded(proved.response);
    return { via: "fleet", device: "" };
  }
  const verdict = await deps.authorizeDevice(claimed);
  if (!verdict.ok) return coded(verdict.response);
  // The device is alive: it just proved it (a device that only ever talks to the fleet would otherwise be collected as unused).
  await markSeen(deps.env, claimed);
  return { via: "device", device: claimed };
}

interface ParsedSig {
  keyId: string;
  ts: number;
  tsText: string;
  nonce: string;
  sig: string;
}

const B64URL = /^[A-Za-z0-9_-]+$/;

/** `v1.<keyId 22>.<tsMs>.<nonce 22>.<sig 86>`, as the call signature is written. */
export function parsePushSig(header: string | null): ParsedSig | null {
  if (!header) return null;
  const parts = header.trim().split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const [, keyId, tsText, nonce, sig] = parts as [string, string, string, string, string];
  if (keyId.length !== 22 || nonce.length !== 22 || sig.length !== 86) return null;
  if (!B64URL.test(keyId) || !B64URL.test(nonce) || !B64URL.test(sig) || !/^\d{1,16}$/.test(tsText)) return null;
  return { keyId, ts: Number(tsText), tsText, nonce, sig };
}

/** The routes a push signature is made for: each is signed for its own, so what was signed for one is refused at another. */
export type PushRoute = "urls" | "missing" | "del" | "obj-put" | "obj-get";

/** What a push signature is made over: the call signature's message, for the target `push:<fleet>/<route>` (which no call can have). */
export function pushSigMessage(fleetId: string, route: PushRoute, ts: string, nonce: string, bodySha256Hex: string): Uint8Array {
  return new TextEncoder().encode(`prime-call-v1\npush:${fleetId}/${route}\n${ts}\n${nonce}\n${bodySha256Hex}`);
}

const limiters = new Map<string, RateLimiter>();
function limiterFor(max: number, table: Map<string, RateLimiter> = limiters): RateLimiter {
  const key = String(max);
  let limiter = table.get(key);
  if (!limiter) {
    // A changed limit is a new window; the old one is let go.
    for (const [k, l] of table) {
      l.stop();
      table.delete(k);
    }
    limiter = new RateLimiter(RATE_WINDOW_MS, max);
    table.set(key, limiter);
  }
  return limiter;
}
const preLimiters = new Map<string, RateLimiter>();

interface Proved {
  signer: Signer;
  /** The non-viewer members that do not say they can push. */
  lacking: string[];
}

/**
 * The second proof. `route` is the one the request hit, which the signature must have been made for. `sigBody` is what it covers: the body as it
 * was sent, or what the route names (see each route).
 * Answers the refusal, or who signed.
 */
async function proveSignature(deps: FleetDeps, fleetId: string, route: PushRoute, t: Transport, sigBody: string | Uint8Array): Promise<Proved | Response> {
  const parsed = parsePushSig(deps.request.headers.get(PUSH_SIG_HEADER));
  if (!parsed) return fail(403, "bad-push-sig", "the request carries no valid " + PUSH_SIG_HEADER);
  if (Math.abs(Date.now() - parsed.ts) > SKEW_MS) return fail(403, "bad-push-sig", "the signature is more than five minutes from the gateway's clock");
  // Cheap limiter before the fleet's object is woken: a syntactically valid header with a made-up key id must not
  // make every attempt cost a Durable Object round trip (the per-key limit below runs only after the lookup).
  const pushCfg = configOf(deps.env);
  if (pushCfg.rateMax > 0) {
    // A coarser budget than the per-key one: several keys from one address are normal, but a flood of made-up
    // key ids must not reach the object at all.
    const preMax = Math.max(pushCfg.rateMax * 4, pushCfg.rateMax + 10);
    const pre = limiterFor(preMax, preLimiters).check("pre:" + clientKey(deps.request) + ":" + fleetId);
    if (!pre.ok) {
      const seconds = Math.max(1, Math.ceil(pre.retryAfterMs / 1000));
      return fail(429, "rate-limited", "too many push requests from this address", { retryAfterMs: seconds * 1000 }, { "retry-after": String(seconds) });
    }
  }
  const namespace = deps.env.FLEET;
  if (!namespace) return fail(503, "fleet-unreachable", "fleets are not enabled on this gateway");
  const headers = new Headers({ "content-type": "application/json", "x-prime-caller": "device", "x-prime-device": t.device, "x-prime-fleet": fleetId });
  let verdict: Verdict;
  try {
    const res = await namespace.get(namespace.idFromName(fleetId)).fetch("https://fleet/push-auth", { method: "POST", headers, body: JSON.stringify({ keyId: parsed.keyId, via: t.via }) });
    if (!res.ok) return fail(503, "fleet-unreachable", "the fleet could not be asked: try again", {}, { "retry-after": "5" });
    verdict = (await res.json()) as Verdict;
  } catch {
    return fail(503, "fleet-unreachable", "the fleet could not be asked: try again", {}, { "retry-after": "5" });
  }
  const lacking = Array.isArray(verdict.lacking) ? verdict.lacking.filter((m): m is string => typeof m === "string") : [];
  if (verdict.found !== true || typeof verdict.spub !== "string" || (verdict.kind !== "caller" && verdict.kind !== "member")) {
    return fail(403, "not-a-caller", "this key is not a caller or a member of the fleet's signed roster");
  }
  const digest = await sha256Hex(typeof sigBody === "string" ? new TextEncoder().encode(sigBody) : sigBody);
  if (!(await verifyBytes(pushSigMessage(fleetId, route, parsed.tsText, parsed.nonce, digest), parsed.sig, verdict.spub))) {
    return fail(403, "bad-push-sig", "the signature does not verify");
  }
  // A device other than the one that holds the key is not let use it, though the key is good.
  if (verdict.deviceOk !== true) return fail(403, "not-a-caller", "this key does not belong to the device that made the request");
  // The fleet's own word that it is paused, for a gateway whose registry copy has not heard yet.
  if (verdict.paused === true) return pausedAnswer();
  if (verdict.viewer === true) return fail(403, "viewer", "a viewer does not take part in a push");
  const max = configOf(deps.env).rateMax;
  if (max > 0) {
    const allowed = limiterFor(max).check(fleetId + ":" + parsed.keyId);
    if (!allowed.ok) {
      const seconds = Math.max(1, Math.ceil(allowed.retryAfterMs / 1000));
      return fail(429, "rate-limited", "too many push requests from this key", { retryAfterMs: seconds * 1000 }, { "retry-after": String(seconds) });
    }
  }
  return { signer: { kind: verdict.kind, member: verdict.kind === "member" ? (verdict.member ?? null) : null, keyId: parsed.keyId }, lacking };
}

/** A push is refused while a member that works on the fleet's files cannot take part in it. */
function capGate(lacking: string[]): Response | null {
  if (lacking.length === 0) return null;
  return fail(409, "members-lack-cap", lacking.join(", ") + " runs a prime without push: upgrade it or remove it from the fleet", { members: lacking });
}

// ---- the bucket --------------------------------------------------------------------------------------------------------------------------

const keyOf = (fleetId: string, name: string): string => name[0] + "/" + fleetId + "/" + name.slice(2);
const limitOf = (name: string): number => (name[0] === "c" ? CHUNK_OBJECT_MAX : DOC_OBJECT_MAX);

type State = "missing" | "stale" | "fresh";

/** Whether each object is in the bucket, and how old: looked up a few at a time. Throws when the bucket cannot say. */
async function states(bucket: R2Bucket, fleetId: string, names: string[], reuseMaxAgeMs: number): Promise<Map<string, State>> {
  const out = new Map<string, State>();
  for (let at = 0; at < names.length; at += HEAD_GROUP) {
    const group = names.slice(at, at + HEAD_GROUP);
    const found = await Promise.all(
      group.map(async (name) => {
        countFleetR2("read");
        const o = await bucket.head(keyOf(fleetId, name));
        if (o === null) return "missing" as const;
        return Date.now() - o.uploaded.getTime() > reuseMaxAgeMs ? ("stale" as const) : ("fresh" as const);
      }),
    );
    group.forEach((name, i) => out.set(name, found[i]!));
  }
  return out;
}

const bucketUnavailable = (): Response => fail(503, "bucket-unavailable", "the bucket could not be asked: try again", {}, { "retry-after": "5" });

// ---- bodies ------------------------------------------------------------------------------------------------------------------------------

async function readJson(deps: FleetDeps, max: number): Promise<{ text: Uint8Array } | Response> {
  const declared = Number(deps.request.headers.get("content-length") ?? 0);
  if (declared > max) return fail(413, "body-too-big", "the body is too big for this route", { limit: max });
  const read = await readBounded(deps.request, max);
  if (read instanceof Response) return fail(413, "body-too-big", "the body is too big for this route", { limit: max });
  return { text: new Uint8Array(read) };
}

function parseObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const badRequest = (error: string): Response => fail(400, "bad-request", error);

// ---- the routes --------------------------------------------------------------------------------------------------------------------------

/** The route at `action` (push-urls, push-missing, push-obj/<name>, push-del): the answer, always JSON for an error. */
export async function handleFleetPush(deps: FleetDeps, fleetId: string, action: string): Promise<Response> {
  const res = await route(deps, fleetId, action);
  // A body that was not read (a refusal came first) is let go, so that the runtime does not log a stream left behind.
  if (!deps.request.bodyUsed && deps.request.body && !deps.request.body.locked) await deps.request.body.cancel().catch(() => {});
  return res;
}

async function route(deps: FleetDeps, fleetId: string, action: string): Promise<Response> {
  const { env, request } = deps;
  if (!pushOn(env)) return fail(503, "push-off", "push is turned off on this gateway");
  const parts = action.split("/");
  const head = parts[0]!;
  const method = request.method;
  const allowed = head === "push-obj" ? ["PUT", "GET"] : ["POST"];
  if (!allowed.includes(method)) return fail(405, "method-not-allowed", head + " takes " + allowed.join(" or "), {}, { allow: allowed.join(", ") });
  if (!env.PUSH_BUCKET) return fail(503, "bucket-unavailable", "push storage is not configured on this gateway");
  if (head !== "push-obj" && parts.length !== 1) return fail(404, "no-such-route", "no such fleet action");

  const transport = await transportOf(deps, fleetId);
  if (transport instanceof Response) return transport;
  // A paused fleet is answered before its object is woken. The check is on the head of the action: `push-obj/<name>` is not in any list by its whole.
  if (deps.fleetPaused && (await deps.fleetPaused(fleetId))) return pausedAnswer();

  const config = configOf(env);
  switch (head) {
    case "push-urls":
      return pushUrls(deps, fleetId, transport, config, env.PUSH_BUCKET);
    case "push-missing":
      return pushMissing(deps, fleetId, transport, config, env.PUSH_BUCKET);
    case "push-del":
      return pushDel(deps, fleetId, transport, env.PUSH_BUCKET);
    default:
      return pushObj(deps, fleetId, parts[1], transport, config, env.PUSH_BUCKET);
  }
}

/** `names` of a request: distinct, and each a chunk or a document of this fleet. */
function checkNames(raw: unknown, max: number, only?: "c" | "d"): string[] | Response {
  if (!Array.isArray(raw) || raw.length === 0) return badRequest("names is a list of object names");
  if (raw.length > max) return fail(413, "too-many-items", "at most " + max + " names in one request", { limit: max });
  const seen = new Set<string>();
  for (const n of raw) {
    const m = typeof n === "string" ? NAME_RE.exec(n) : null;
    if (!m) return badRequest("a name is c-<64 hex> or d-<64 hex>");
    if (only && m[1] !== only) return badRequest("only " + only + "- names are taken here");
    seen.add(n as string);
  }
  return [...seen];
}

async function pushMissing(deps: FleetDeps, fleetId: string, t: Transport, config: PushConfig, bucket: R2Bucket): Promise<Response> {
  const body = await readJson(deps, 64 * 1024);
  if (body instanceof Response) return body;
  const proved = await proveSignature(deps, fleetId, "missing", t, body.text);
  if (proved instanceof Response) return proved;
  const gated = capGate(proved.lacking);
  if (gated) return gated;
  const asked = parseObject(body.text);
  if (!asked || asked.v !== 1) return badRequest("the body is {v:1, names:[...]}");
  const names = checkNames(asked.names, MAX_ITEMS);
  if (names instanceof Response) return names;
  let found: Map<string, State>;
  try {
    found = await states(bucket, fleetId, names, config.reuseMaxAgeMs);
  } catch {
    return bucketUnavailable();
  }
  return Response.json({ v: 1, missing: names.filter((n) => found.get(n) === "missing"), stale: names.filter((n) => found.get(n) === "stale") }, { headers: { "cache-control": "no-store" } });
}

interface Item {
  op: "put" | "get";
  name: string;
  bytes: number;
  sha256: string;
  replace: boolean;
}

function checkItems(raw: unknown): Item[] | Response {
  if (!Array.isArray(raw) || raw.length === 0) return badRequest("items is a list of puts and gets");
  if (raw.length > MAX_ITEMS) return fail(413, "too-many-items", "at most " + MAX_ITEMS + " items in one request", { limit: MAX_ITEMS });
  const items: Item[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const it = r !== null && typeof r === "object" ? (r as Record<string, unknown>) : null;
    if (!it || (it.op !== "put" && it.op !== "get")) return badRequest("an item's op is put or get");
    const name = typeof it.name === "string" && NAME_RE.test(it.name) ? it.name : null;
    if (!name) return badRequest("a name is c-<64 hex> or d-<64 hex>");
    if (seen.has(name)) return badRequest("a name is in the list once");
    seen.add(name);
    if (it.op === "get") {
      items.push({ op: "get", name, bytes: 0, sha256: "", replace: false });
      continue;
    }
    if (typeof it.bytes !== "number" || !Number.isSafeInteger(it.bytes) || it.bytes < 1) return badRequest("a put says how many bytes it is");
    if (it.bytes > limitOf(name)) return fail(413, "object-too-big", name[0] === "c" ? "a chunk object is at most 8 MiB and its framing" : "a document is at most 32 MiB", { name, limit: limitOf(name) });
    if (typeof it.sha256 !== "string" || !SHA256_RE.test(it.sha256)) return badRequest("a put says the sha256 of its bytes (64 lowercase hex)");
    if (it.replace !== undefined && typeof it.replace !== "boolean") return badRequest("replace is true or false");
    // Honoured for chunks only: a document that exists is never written over.
    items.push({ op: "put", name, bytes: it.bytes, sha256: it.sha256, replace: it.replace === true && name[0] === "c" });
  }
  return items;
}

/** The account's storage budget, asked for these bytes and writes: null to go on, or the 507 (code `budget`) to answer. */
async function admit(env: Env, bytes: number, writes: number): Promise<Response | null> {
  const refused = await budgetAdmit(env, bytes, writes);
  if (!refused) return null;
  const detail = (await refused.json().catch(() => ({}))) as Record<string, unknown>;
  return fail(refused.status, "budget", typeof detail.error === "string" ? detail.error : "the gateway's storage budget is spent", detail);
}

const base64 = (hex: string): string => {
  let bin = "";
  for (let i = 0; i < hex.length; i += 2) bin += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(bin);
};

async function pushUrls(deps: FleetDeps, fleetId: string, t: Transport, config: PushConfig, bucket: R2Bucket): Promise<Response> {
  const body = await readJson(deps, 256 * 1024);
  if (body instanceof Response) return body;
  const proved = await proveSignature(deps, fleetId, "urls", t, body.text);
  if (proved instanceof Response) return proved;
  const gated = capGate(proved.lacking);
  if (gated) return gated;
  const asked = parseObject(body.text);
  if (!asked || asked.v !== 1) return badRequest("the body is {v:1, pushId, items:[...]}");
  if (typeof asked.pushId !== "string" || !PUSH_ID_RE.test(asked.pushId)) return badRequest("pushId is 22 characters of base64url");
  const items = checkItems(asked.items);
  if (items instanceof Response) return items;
  // Only a member reads: what a caller put there is for the primary, and a caller has no business with a document that is not its own.
  if (items.some((i) => i.op === "get") && (proved.signer.kind !== "member" || proved.signer.member === null)) {
    return fail(403, "get-not-allowed", "only a member of the fleet may read objects");
  }

  // A fresh object is not written again, so no URL is made for it: an object under a name is only ever replaced by the bytes it already has.
  const puts = items.filter((i) => i.op === "put");
  let found = new Map<string, State>();
  try {
    if (puts.length > 0) found = await states(bucket, fleetId, puts.map((i) => i.name), config.reuseMaxAgeMs);
  } catch {
    return bucketUnavailable();
  }
  // Presigned, the bytes go to the store without passing here, so this is where they are admitted. Through the Worker each PUT is admitted
  // for its own bytes by push-obj (which a caller may reach without asking for a URL), so they are not counted here as well.
  const minted = puts.filter((i) => found.get(i.name) !== "fresh" || i.replace);
  if (config.presign && minted.length > 0) {
    const refused = await admit(deps.env, minted.reduce((n, i) => n + i.bytes, 0), minted.length);
    if (refused) return refused;
  }

  const origin = deps.url.origin;
  const streamUrl = (name: string): string => origin + "/fleets/" + fleetId + "/push-obj/" + name;
  const out: Array<Record<string, unknown>> = [];
  for (const item of items) {
    if (item.op === "put" && found.get(item.name) === "fresh" && !item.replace) {
      out.push({ name: item.name, present: true });
      continue;
    }
    const method = item.op === "put" ? "PUT" : "GET";
    const headers: Record<string, string> =
      item.op === "put"
        ? config.presign
          ? { "content-length": String(item.bytes), "x-amz-checksum-sha256": base64(item.sha256) }
          : { "content-length": String(item.bytes), "x-prime-sha256": item.sha256 }
        : {};
    let url: string;
    if (config.presign) {
      url = await presignUrl({
        method,
        host: config.presign.host,
        path: "/" + config.bucketName + "/" + keyOf(fleetId, item.name),
        headers: item.op === "put" ? headers : undefined,
        accessKeyId: config.presign.accessKeyId,
        secretAccessKey: config.presign.secretAccessKey,
        region: "auto",
        service: "s3",
        now: new Date(),
        expiresS: config.ttlS,
      });
    } else {
      url = streamUrl(item.name);
    }
    out.push({ name: item.name, method, url, ...(Object.keys(headers).length > 0 ? { headers } : {}) });
  }
  return Response.json({ v: 1, mode: config.presign ? "presigned" : "stream", ttlS: config.ttlS, items: out }, { headers: { "cache-control": "no-store" } });
}

async function pushDel(deps: FleetDeps, fleetId: string, t: Transport, bucket: R2Bucket): Promise<Response> {
  const body = await readJson(deps, 8 * 1024);
  if (body instanceof Response) return body;
  const proved = await proveSignature(deps, fleetId, "del", t, body.text);
  if (proved instanceof Response) return proved;
  if (proved.signer.kind !== "member") return fail(403, "not-a-member", "only a member of the fleet may delete documents");
  const asked = parseObject(body.text);
  if (!asked || asked.v !== 1) return badRequest("the body is {v:1, names:[...]}");
  const names = checkNames(asked.names, MAX_DELETES, "d");
  if (names instanceof Response) return names;
  try {
    countFleetR2("write");
    await bucket.delete(names.map((n) => keyOf(fleetId, n)));
  } catch {
    return bucketUnavailable();
  }
  return Response.json({ v: 1, deleted: names.length }, { headers: { "cache-control": "no-store" } });
}

async function pushObj(deps: FleetDeps, fleetId: string, name: string | undefined, t: Transport, config: PushConfig, bucket: R2Bucket): Promise<Response> {
  const { request } = deps;
  if (!name || !NAME_RE.test(name)) return badRequest("a name is c-<64 hex> or d-<64 hex>");
  const key = keyOf(fleetId, name);

  if (request.method === "GET") {
    const proved = await proveSignature(deps, fleetId, "obj-get", t, JSON.stringify({ name }));
    if (proved instanceof Response) return proved;
    if (proved.signer.kind !== "member") return fail(403, "get-not-allowed", "only a member of the fleet may read objects");
    let obj: R2ObjectBody | null;
    try {
      countFleetR2("read");
      obj = await bucket.get(key);
    } catch {
      return bucketUnavailable();
    }
    if (!obj) return fail(404, "not-found", "no such object");
    return new Response(obj.body, { headers: { "content-type": "application/octet-stream", "content-length": String(obj.size), "cache-control": "no-store" } });
  }

  // PUT: what the sender says about the body is checked before any of it is read.
  const sha256 = (request.headers.get("x-prime-sha256") ?? "").toLowerCase();
  if (!SHA256_RE.test(sha256)) return badRequest("x-prime-sha256 is the sha256 of the body (64 hex)");
  const lengthText = request.headers.get("content-length");
  if (lengthText === null || !/^\d{1,12}$/.test(lengthText) || Number(lengthText) < 1) {
    return fail(411, "length-required", "the body's length is said in content-length");
  }
  const length = Number(lengthText);
  if (length > limitOf(name)) return fail(413, "object-too-big", name[0] === "c" ? "a chunk object is at most 8 MiB and its framing" : "a document is at most 32 MiB", { name, limit: limitOf(name) });

  const proved = await proveSignature(deps, fleetId, "obj-put", t, JSON.stringify({ name, sha256, bytes: length }));
  if (proved instanceof Response) return proved;
  const gated = capGate(proved.lacking);
  if (gated) return gated;
  const replace = name[0] === "c" && request.headers.get("x-prime-replace") === "1";

  let state: State | undefined;
  try {
    state = (await states(bucket, fleetId, [name], config.reuseMaxAgeMs)).get(name);
  } catch {
    return bucketUnavailable();
  }
  // A fresh object stays as it is, and the body is dropped unread.
  if (state === "fresh" && !replace) return Response.json({ v: 1, name, present: true }, { headers: { "cache-control": "no-store" } });

  const mismatch = (): Response => fail(400, "body-mismatch", "the body is not the object whose sha256 and length were named: nothing was stored", { name });
  const stored = (): Response => Response.json({ v: 1, ok: true, name, bytes: length }, { headers: { "cache-control": "no-store" } });
  const body = request.body;
  if (!body) return badRequest("the object is the body of the request");
  // Admitted for its own bytes, and given back if nothing is stored: a caller that goes through the Worker needs no URL first.
  const refused = await admit(deps.env, length, 1);
  if (refused) return refused;

  if (typeof (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream !== "function") {
    // A runtime that cannot give the bucket a stream of a known length (not the Workers one): the body is held, and checked here.
    const read = await readBounded(request, length);
    if (read instanceof Response || read.byteLength !== length || (await sha256Hex(new Uint8Array(read))) !== sha256) {
      await budgetRelease(deps.env, length);
      return mismatch();
    }
    try {
      countFleetR2("write");
      await bucket.put(key, read, { sha256, httpMetadata: { contentType: "application/octet-stream" } });
    } catch {
      await budgetRelease(deps.env, length);
      return bucketUnavailable();
    }
    return stored();
  }
  const fixed = new FixedLengthStream(length);
  const copying = body.pipeTo(fixed.writable);
  countFleetR2("write");
  try {
    await Promise.all([bucket.put(key, fixed.readable, { sha256, httpMetadata: { contentType: "application/octet-stream" } }), copying]);
  } catch (error) {
    // A body that is not the object it names, or not as long as it said, or that broke off: the bucket kept nothing of it, and left what was
    // under the name as it was. Anything else the bucket says is its own trouble, to be tried again.
    await budgetRelease(deps.env, length);
    if (/checksum|sha-?256|digest|too many bytes|fewer bytes|FixedLengthStream/i.test(String(error))) return mismatch();
    return bucketUnavailable();
  }
  return stored();
}
