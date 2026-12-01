// The client of the gateway's push routes: push-urls, push-missing, push-obj and push-del.
//
// Every route needs two proofs: a transport credential (the device's, or the fleet's own token: `authHeaders`) and the push signature,
//
//   x-prime-push-sig: v1.<keyId>.<tsMs>.<nonce>.<sig>        sig = Ed25519(callSigMessage("push:" + fleet + "/" + route, ts, nonce, sha256hex(sigBody)))
// route is `urls`, `missing`, `del`, `obj-put` or `obj-get`: a signature for one route is of no use on another.
//
// where `sigBody` is the request body text for the JSON routes, `{"name","sha256","bytes"}` (that key order) for a push-obj PUT and
// `{"name"}` for a push-obj GET. Nothing is retried here, and every call has an explicit timeout: what to retry, and when to fall back from
// presigned URLs to the Worker, is the push core's decision.
//
// Every URL the gateway hands out is checked (see urls.ts) before a byte is sent to it, requests are made with `redirect: "error"`, and
// only allowlisted headers go out.

import { createHash, randomBytes, sign as cryptoSign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { callSigMessage, CALL_SIG_VERSION } from "../caller-key.ts";
import { MAX_OBJECT_BYTES } from "./chunk.ts";
import { allowedHeaders, assertPushUrl, sha256HexToBase64, UrlRefused, type UrlKind, type UrlPolicy } from "./urls.ts";

export const PUSH_SIG_HEADER = "x-prime-push-sig";
export const PUSH_REPLACE_HEADER = "x-prime-replace";
export const PUSH_SHA_HEADER = "x-prime-sha256";
/** What a push signature is bound to, besides the fleet. */
export type PushRoute = "urls" | "missing" | "del" | "obj-put" | "obj-get";
const ROUTE_OF = { "push-urls": "urls", "push-missing": "missing", "push-del": "del" } as const;
export const MAX_URL_ITEMS = 256;
export const MAX_DEL_NAMES = 16;
/** Largest `c-` and `d-` objects the gateway takes. */
export const MAX_PUT_BYTES = { c: MAX_OBJECT_BYTES, d: 32 * 1024 * 1024 } as const;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

const NAME_RE = /^([cd])-[0-9a-f]{64}$/;
const PUSH_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const FLEET_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The key that signs a push request: a caller's key, or a member's signing key. `keyId` is the 22-character id of its public key. */
export interface PushSigner {
  keyId: string;
  privateKey: KeyObject;
}

export interface PushGatewayConfig {
  /** The gateway's origin, no trailing slash. */
  gateway: string;
  fleet: string;
  signer: PushSigner;
  /** The transport credential's headers: `{"x-prime-device", "x-device-token"}` for a device, or the fleet token's. */
  authHeaders: Record<string, string>;
  bucket?: string;
  testHosts?: readonly string[];
  /** Replaced in tests. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** A refusal or failure from the gateway (or the store behind a URL it gave): `status` and the `code` of its JSON error body. */
export class PushGatewayError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfterS?: number,
    readonly detail?: unknown,
    /** Whether the body said a string `code` (JSON) or the store did (XML): a gateway with push answers every error that way. */
    readonly coded: boolean = true,
  ) {
    super(message);
    this.name = "PushGatewayError";
  }
  /**
   * The gateway has no push routes (an older one): a 404 whose body is not JSON, or is JSON with no string `code`. A 404 with a code
   * (`not-found`) is a gateway that has push and does not have that object.
   */
  get oldGateway(): boolean {
    return this.status === 404 && !this.coded;
  }
}

/** The request did not get an answer: the network, a refused redirect, or the timeout. */
export class PushTransportError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
  ) {
    super(message);
    this.name = "PushTransportError";
  }
}

export type UrlRequest = { op: "put"; name: string; bytes: number; sha256: string; replace?: boolean } | { op: "get"; name: string };

export interface MintedPut {
  name: string;
  present?: false;
  method: "PUT";
  url: URL;
  kind: UrlKind;
  /** Only the allowlisted headers the gateway offered. */
  headers: Record<string, string>;
}
export interface MintedGet {
  name: string;
  present?: false;
  method: "GET";
  url: URL;
  kind: UrlKind;
  headers: Record<string, string>;
}
export interface Present {
  name: string;
  present: true;
}
export type Minted = MintedPut | MintedGet | Present;

export interface UrlsResult {
  mode: "presigned" | "stream";
  ttlS: number;
  items: Minted[];
}

export interface MissingResult {
  missing: string[];
  stale: string[];
}

export interface CallOptions {
  /** Required: how long this one call may take. */
  timeoutMs: number;
}

export class PushGateway {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly policy: UrlPolicy;

  constructor(private readonly cfg: PushGatewayConfig) {
    if (!FLEET_RE.test(cfg.fleet)) throw new RangeError("not a fleet name");
    this.fetchImpl = cfg.fetch ?? fetch;
    this.now = cfg.now ?? Date.now;
    this.policy = { gatewayOrigin: cfg.gateway, fleet: cfg.fleet, bucket: cfg.bucket, testHosts: cfg.testHosts };
  }

  /** The header value for a body that is signed for one route: made fresh (its nonce is new) for every request. */
  sigHeader(route: PushRoute, sigBody: string): string {
    const ts = String(this.now());
    const nonce = randomBytes(16).toString("base64url");
    const bodyHash = createHash("sha256").update(sigBody, "utf8").digest("hex");
    const sig = cryptoSign(null, callSigMessage("push:" + this.cfg.fleet + "/" + route, ts, nonce, bodyHash), this.cfg.signer.privateKey).toString("base64url");
    return [CALL_SIG_VERSION, this.cfg.signer.keyId, ts, nonce, sig].join(".");
  }

  private route(path: string): string {
    return `${this.cfg.gateway}/fleets/${this.cfg.fleet}/${path}`;
  }

  private async send(url: string, init: { method: string; headers: Record<string, string>; body?: Uint8Array | string }, timeoutMs: number): Promise<Response> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a positive number");
    try {
      return await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const name = (err as { name?: string }).name;
      const timedOut = name === "TimeoutError" || name === "AbortError";
      throw new PushTransportError(timedOut ? `the request timed out after ${timeoutMs} ms` : `the request failed: ${(err as Error).message}`, timedOut);
    }
  }

  private async json(res: Response): Promise<unknown> {
    const text = await readLimited(res, MAX_JSON_BYTES).then((b) => b.toString("utf8"));
    if (res.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new PushGatewayError("the gateway's answer is not JSON", res.status, "bad-response");
      }
    }
    throw errorFrom(res, text);
  }

  private async post(path: "push-urls" | "push-missing" | "push-del", body: unknown, opts: CallOptions): Promise<unknown> {
    const text = JSON.stringify(body);
    const res = await this.send(
      this.route(path),
      { method: "POST", headers: { ...this.cfg.authHeaders, "content-type": "application/json", accept: "application/json", [PUSH_SIG_HEADER]: this.sigHeader(ROUTE_OF[path], text) }, body: text },
      opts.timeoutMs,
    );
    return this.json(res);
  }

  /** `push-urls`: ask for presigned (or push-obj) URLs. Each URL in the answer is checked against the allowlist before it is returned. */
  async urls(pushId: string, items: readonly UrlRequest[], opts: CallOptions): Promise<UrlsResult> {
    if (!PUSH_ID_RE.test(pushId)) throw new RangeError("a push id is 22 characters of base64url");
    if (items.length === 0 || items.length > MAX_URL_ITEMS) throw new RangeError(`1 to ${MAX_URL_ITEMS} items`);
    for (const it of items) {
      const m = NAME_RE.exec(it.name);
      if (!m) throw new RangeError("an object name is c-<64 hex> or d-<64 hex>");
      if (it.op === "put") {
        if (!/^[0-9a-f]{64}$/.test(it.sha256)) throw new RangeError("sha256 is 64 hex digits");
        if (!Number.isSafeInteger(it.bytes) || it.bytes < 1 || it.bytes > MAX_PUT_BYTES[m[1] as "c" | "d"]) throw new RangeError("an object's size is out of range");
        if (it.replace && m[1] !== "c") throw new RangeError("replace is for chunk objects only");
      }
    }
    const body = {
      v: 1,
      pushId,
      items: items.map((it) => (it.op === "put" ? { op: "put", name: it.name, bytes: it.bytes, sha256: it.sha256, replace: it.replace === true } : { op: "get", name: it.name })),
    };
    const reply = (await this.post("push-urls", body, opts)) as Record<string, unknown> | null;
    if (!reply || typeof reply !== "object" || reply.v !== 1 || (reply.mode !== "presigned" && reply.mode !== "stream") || !Array.isArray(reply.items) || reply.items.length !== items.length) {
      throw new PushGatewayError("the gateway's push-urls answer is malformed", 200, "bad-response");
    }
    const ttlS = typeof reply.ttlS === "number" && Number.isFinite(reply.ttlS) ? reply.ttlS : 0;
    const out: Minted[] = [];
    reply.items.forEach((raw: unknown, i) => {
      const want = items[i]!;
      const it = raw as Record<string, unknown> | null;
      if (!it || typeof it !== "object" || it.name !== want.name) throw new PushGatewayError("the gateway answered for another object than the one asked", 200, "bad-response");
      if (it.present === true) {
        if (want.op !== "put" || want.replace === true) throw new PushGatewayError("the gateway says present where a mint was needed", 200, "bad-response");
        out.push({ name: want.name, present: true });
        return;
      }
      const method = want.op === "put" ? "PUT" : "GET";
      if (it.method !== method) throw new PushGatewayError("the gateway gave another method than the one asked", 200, "bad-response");
      const checked = assertPushUrl(it.url, want.name, this.policy);
      out.push({ name: want.name, method, url: checked.url, kind: checked.kind, headers: allowedHeaders(checked.kind, it.headers) } as Minted);
    });
    return { mode: reply.mode, ttlS, items: out };
  }

  /** `push-missing`: which of these chunk names are missing or stale. Names in neither list are present and fresh. */
  async missing(names: readonly string[], opts: CallOptions): Promise<MissingResult> {
    if (names.length === 0 || names.length > MAX_URL_ITEMS) throw new RangeError(`1 to ${MAX_URL_ITEMS} names`);
    for (const n of names) if (!NAME_RE.test(n)) throw new RangeError("an object name is c-<64 hex> or d-<64 hex>");
    const reply = (await this.post("push-missing", { v: 1, names }, opts)) as Record<string, unknown> | null;
    const asked = new Set(names);
    const list = (v: unknown): string[] => {
      if (!Array.isArray(v) || v.some((n) => typeof n !== "string" || !asked.has(n))) throw new PushGatewayError("the gateway's push-missing answer is malformed", 200, "bad-response");
      return v as string[];
    };
    if (!reply || typeof reply !== "object" || reply.v !== 1) throw new PushGatewayError("the gateway's push-missing answer is malformed", 200, "bad-response");
    return { missing: list(reply.missing), stale: list(reply.stale ?? []) };
  }

  /** `push-del`: delete `d-` documents (members only). */
  async del(names: readonly string[], opts: CallOptions): Promise<number> {
    if (names.length === 0 || names.length > MAX_DEL_NAMES) throw new RangeError(`1 to ${MAX_DEL_NAMES} names`);
    for (const n of names) if (!/^d-[0-9a-f]{64}$/.test(n)) throw new RangeError("only d- documents are deleted");
    const reply = (await this.post("push-del", { v: 1, names }, opts)) as Record<string, unknown> | null;
    if (!reply || typeof reply.deleted !== "number") throw new PushGatewayError("the gateway's push-del answer is malformed", 200, "bad-response");
    return reply.deleted;
  }

  /**
   * Put an object where a minted URL says. `sha256` is the hex SHA-256 of `body` (the cipherSha256 of a chunk, or the hash of a document):
   * the headers that carry it are made from it here, not taken from the gateway's offer.
   * Returns `"stored"`, or `"present"` when the Worker says a fresh object with that name was already there.
   */
  async put(minted: MintedPut, body: Uint8Array, sha256: string, opts: CallOptions & { replace?: boolean }): Promise<"stored" | "present"> {
    const m = NAME_RE.exec(minted.name);
    if (!m) throw new RangeError("an object name is c-<64 hex> or d-<64 hex>");
    if (body.length < 1 || body.length > MAX_PUT_BYTES[m[1] as "c" | "d"]) throw new RangeError("an object's size is out of range");
    if (createHash("sha256").update(body).digest("hex") !== sha256) throw new RangeError("sha256 is not the hash of the body");
    const headers: Record<string, string> = { "content-length": String(body.length) };
    if (minted.kind === "r2") {
      headers["x-amz-checksum-sha256"] = sha256HexToBase64(sha256);
      // A signed Content-MD5 is the gateway's fallback when the store does not take the checksum header: send it if offered.
      if (minted.headers["content-md5"]) headers["content-md5"] = minted.headers["content-md5"];
      const res = await this.send(minted.url.toString(), { method: "PUT", headers, body }, opts.timeoutMs);
      const text = await readLimited(res, 64 * 1024).then((b) => b.toString("utf8"));
      if (!res.ok) throw errorFrom(res, text);
      return "stored";
    }
    headers[PUSH_SHA_HEADER] = sha256;
    const sigBody = JSON.stringify({ name: minted.name, sha256, bytes: body.length });
    const sendHeaders: Record<string, string> = { ...this.cfg.authHeaders, ...headers, [PUSH_SIG_HEADER]: this.sigHeader("obj-put", sigBody), "content-type": "application/octet-stream" };
    if (opts.replace) sendHeaders[PUSH_REPLACE_HEADER] = "1";
    const res = await this.send(minted.url.toString(), { method: "PUT", headers: sendHeaders, body }, opts.timeoutMs);
    const text = await readLimited(res, 64 * 1024).then((b) => b.toString("utf8"));
    if (!res.ok) throw errorFrom(res, text);
    try {
      return (JSON.parse(text) as { present?: unknown }).present === true ? "present" : "stored";
    } catch {
      return "stored";
    }
  }

  /** Get an object (members only), reading at most `maxBytes`: a longer body is an error, not a long download. */
  async get(minted: MintedGet, maxBytes: number, opts: CallOptions): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes");
    let headers: Record<string, string> = {};
    if (minted.kind === "gateway") headers = { ...this.cfg.authHeaders, [PUSH_SIG_HEADER]: this.sigHeader("obj-get", JSON.stringify({ name: minted.name })) };
    const res = await this.send(minted.url.toString(), { method: "GET", headers }, opts.timeoutMs);
    if (!res.ok) throw errorFrom(res, await readLimited(res, 64 * 1024).then((b) => b.toString("utf8")));
    return readLimited(res, maxBytes, true);
  }
}

function errorFrom(res: Response, text: string): PushGatewayError {
  let code = `http-${res.status}`;
  let message = `the gateway answered ${res.status}`;
  let detail: unknown;
  let coded = false;
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (typeof j.code === "string") {
      coded = true;
      if (/^[A-Za-z0-9-]{1,64}$/.test(j.code)) code = j.code;
    }
    if (typeof j.error === "string") message = j.error.slice(0, 300);
    detail = j;
  } catch {
    // Not JSON: the store behind a presigned URL answers in XML. Its code word, if any, is kept.
    const xml = /<Code>([A-Za-z]{1,64})<\/Code>/.exec(text);
    if (xml) {
      code = xml[1]!;
      coded = true;
    }
  }
  const retry = Number(res.headers.get("retry-after"));
  return new PushGatewayError(message, res.status, code, Number.isFinite(retry) && retry > 0 ? retry : undefined, detail, coded);
}

/** Read a body up to `max` bytes. Past it: with `strict` an error, otherwise the rest is dropped. */
async function readLimited(res: Response, max: number, strict = false): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (strict && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new PushGatewayError(`the object is larger than the ${max} bytes expected`, res.status, "too-big");
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        if (strict) throw new PushGatewayError(`the object is larger than the ${max} bytes expected`, res.status, "too-big");
        break;
      }
      parts.push(Buffer.from(value));
    }
  } catch (err) {
    if (err instanceof PushGatewayError) throw err;
    throw new PushTransportError(`the response body failed: ${(err as Error).message}`, (err as { name?: string }).name === "TimeoutError");
  }
  return Buffer.concat(parts);
}

export { UrlRefused };
