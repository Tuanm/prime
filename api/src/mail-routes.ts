// Mail: the REST API under /api/mail, the inbound handler (Email Routing -> email()), and the daily retention pass.
//
// A device reads and sends mail with the credential it already has (the same check as /api/files: a registered, enabled,
// non-anonymous device). Its mailbox is the Durable Object named by its alias (src/mail-do.ts); the alias is looked up in the
// registry from the *authenticated* device id, never taken from the request, so one device cannot name another's box.
//
// MAIL_DOMAIN is a secret. Unset, the feature is off: the API answers 503 and email() refuses every message. That is the kill switch.

import type { Env } from "./config";
import { mailLimits } from "./config";
import { formatAddress, parseRecipient } from "./mail-address";
import { handleSend } from "./mail-send";
import { parseBody, type ParseBudget } from "./mail-mime";
import { authorizeDevice } from "./files-routes";
import { onDevicesChanged } from "./device-state";
import { clientIp } from "./rate-limit";
import type { MailMeta } from "./mail-do";

const NO_STORE = { "cache-control": "no-store" } as const;
/** The most of a message read from R2 to show its text. A longer one is shown from its first bytes, and says so. */
export const VIEW_MAX_BYTES = 4 * 1024 * 1024;
const FILTER_MAX = 200;

function jsonError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  const retry: Record<string, string> = typeof extra.retry_after === "number" ? { "retry-after": String(Math.ceil(extra.retry_after)) } : {};
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...retry },
  });
}

function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE } });
}

export interface MailRouteContext {
  request: Request;
  env: Env;
  url: URL;
  limiter: { allow(ip: string): boolean };
}

// ---- the registry and the box ---------------------------------------------------

function registryStub(env: Env): DurableObjectStub {
  return env.REGISTRY.get(env.REGISTRY.idFromName("global"));
}

async function callJson(stub: DurableObjectStub, url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await stub.fetch(url, init);
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {}
  return { status: response.status, body };
}

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// A device's alias changes only when the device is removed (and then it cannot sign in), so it is kept briefly per isolate.
const aliasCache = new Map<string, { alias: string; at: number }>();
const ALIAS_TTL_MS = 5_000;
const ALIAS_CACHE_MAX = 200;

/** Forget the aliases and the inbound answers this isolate has seen. Done when the admin routes change a device, and by tests. */
export function resetMailAliasCache(): void {
  aliasCache.clear();
  resolveCache.clear();
}
onDevicesChanged(resetMailAliasCache);

// What the registry said of an alias an inbound message was addressed to, for a few seconds: a run of mail to addresses nobody holds (a
// dictionary of words that happen to be ten base32 letters) must not each cost a request of the registry, which every device's sign-in
// also uses. An answer of "no" is kept too, and the cache is small, so a flood of made-up names cannot grow it.
const resolveCache = new Map<string, { at: number; ok: boolean }>();
const RESOLVE_TTL_MS = 10_000;
const RESOLVE_CACHE_MAX = 500;

/** Whether the alias is held by a device that may receive mail. Throws when the registry cannot say. */
async function aliasReceives(env: Env, alias: string): Promise<boolean> {
  const hit = resolveCache.get(alias);
  if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.ok;
  const resolved = await callJson(registryStub(env), "https://registry/mail/resolve?alias=" + alias);
  if (resolved.status !== 404 && resolved.status !== 200) throw new Error("registry unavailable: " + resolved.status);
  const ok = resolved.status === 200 && resolved.body.state === "ok";
  if (resolveCache.size >= RESOLVE_CACHE_MAX) resolveCache.clear();
  resolveCache.set(alias, { at: Date.now(), ok });
  return ok;
}

async function aliasFor(env: Env, deviceId: string): Promise<string | Response> {
  const hit = aliasCache.get(deviceId);
  if (hit && Date.now() - hit.at < ALIAS_TTL_MS) return hit.alias;
  const result = await callJson(registryStub(env), "https://registry/mail/provision", post({ deviceId }));
  if (result.status === 409) return jsonError(409, "mail-anonymous");
  // The device was removed after the credential was checked (the device map is kept a moment): it is a stranger now, not a missing page.
  if (result.status === 404 && result.body.error === "unknown device") return jsonError(401, "unauthorized");
  if (result.status !== 200 || typeof result.body.alias !== "string") {
    console.error("mail provision failed " + JSON.stringify({ status: result.status, error: typeof result.body.error === "string" ? result.body.error : undefined }));
    return result.status === 503 ? jsonError(503, "mail-off", { hint: String(result.body.error ?? "") }) : jsonError(result.status === 404 ? 404 : 502, "mail-unavailable");
  }
  if (aliasCache.size >= ALIAS_CACHE_MAX) aliasCache.clear();
  aliasCache.set(deviceId, { alias: result.body.alias, at: Date.now() });
  return result.body.alias;
}

function mailboxStub(env: Env, alias: string): DurableObjectStub {
  return env.MAILBOX!.get(env.MAILBOX!.idFromName(alias));
}

function boxCall(env: Env, alias: string) {
  const stub = mailboxStub(env, alias);
  return (path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers(init?.headers);
    headers.set("x-mail-alias", alias);
    return callJson(stub, "https://mailbox" + path, { ...init, headers });
  };
}

// ---- the API --------------------------------------------------------------------

const ID_RE = /^[1-9][0-9]{0,14}$/;

/** A non-negative integer query value: the number, null when absent, or false when it is not one. */
function intParam(url: URL, name: string): number | null | false {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return null;
  if (!/^[0-9]{1,15}$/.test(raw)) return false;
  return Number(raw);
}

/** The list filters the box understands, checked. A Response is a refusal. */
function listQuery(url: URL): URLSearchParams | Response {
  const out = new URLSearchParams();
  const dir = url.searchParams.get("dir");
  if (dir !== null && dir !== "in" && dir !== "out") return jsonError(400, "invalid dir");
  out.set("dir", dir ?? "in");
  for (const name of ["after", "before", "since", "limit"]) {
    const value = intParam(url, name);
    if (value === false) return jsonError(400, "invalid " + name);
    if (value !== null) out.set(name, String(value));
  }
  for (const name of ["from", "subject", "tag"]) {
    const value = url.searchParams.get(name);
    if (value === null || value === "") continue;
    if (value.length > FILTER_MAX) return jsonError(400, "invalid " + name);
    out.set(name, value);
  }
  const unseen = url.searchParams.get("unseen");
  if (unseen !== null && unseen !== "0" && unseen !== "1") return jsonError(400, "invalid unseen");
  if (unseen === "1") out.set("unseen", "1");
  return out;
}

/** The routes of /api/mail, or null when the path is not ours. */
export async function handleMail(ctx: MailRouteContext): Promise<Response | null> {
  const { request, env, url, limiter } = ctx;
  if (url.pathname !== "/api/mail" && !url.pathname.startsWith("/api/mail/")) return null;
  const path = url.pathname.replace(/\/+$/, "");

  if (!limiter.allow(clientIp(request))) return jsonError(429, "rate limited");

  // A browser says when a request was started by a page of another site; nothing here is for such a page, and a change (a send, a delete)
  // must never be made on a credential the browser attached by itself.
  if (request.method !== "GET" && request.method !== "HEAD" && request.headers.get("sec-fetch-site") === "cross-site") {
    request.body?.cancel().catch(() => {});
    return jsonError(403, "cross-site");
  }

  const auth = await authorizeDevice(env, request);
  if (auth instanceof Response) return auth;

  const domain = (env.MAIL_DOMAIN ?? "").trim().toLowerCase();
  if (!domain) return jsonError(503, "mail-off");
  if (!env.MAILBOX || !env.MAIL_BUCKET) return jsonError(503, "mail-off", { hint: "the MAILBOX and MAIL_BUCKET bindings are not configured" });

  const alias = await aliasFor(env, auth.deviceId);
  if (alias instanceof Response) return alias;
  const box = boxCall(env, alias);
  const limits = mailLimits(env);
  const method = request.method;

  if (path === "/api/mail") {
    if (method !== "GET") return jsonError(405, "method not allowed", { allow: "GET" });
    const info = await box("/info");
    if (info.status !== 200) return jsonError(502, "mail-unavailable");
    return jsonOk({
      address: formatAddress(alias, domain),
      alias,
      domain,
      usage: { count: info.body.count, bytes: info.body.bytes },
      limits: {
        max_message_bytes: limits.maxMessageBytes,
        max_box_bytes: limits.maxBoxBytes,
        max_box_messages: limits.maxBoxMessages,
        retention_days: Math.round((limits.retentionMs / 86_400_000) * 1000) / 1000,
        send_max_recipients: limits.sendMaxRecipients,
        send_max_body_bytes: limits.sendMaxBodyBytes,
        send_per_hour: limits.sendPerHour,
        send_per_day: limits.sendPerDay,
      },
      send: { enabled: limits.sendEnabled, left_hour: info.body.left_hour ?? null, left_day: info.body.left_day ?? null },
    });
  }

  if (path === "/api/mail/send") {
    return handleSend({
      request,
      env,
      alias,
      domain,
      limits,
      box: (p, body) => box(p, post(body)),
      registry: (p, body) => callJson(registryStub(env), "https://registry" + p, post(body)),
    });
  }

  if (path === "/api/mail/messages") {
    if (method === "GET") {
      const query = listQuery(url);
      if (query instanceof Response) return query;
      const listed = await box("/list?" + query.toString());
      if (listed.status !== 200) return jsonError(502, "mail-unavailable");
      return jsonOk(listed.body);
    }
    if (method === "DELETE") {
      const all = url.searchParams.get("all") === "1";
      const before = intParam(url, "before");
      const olderThan = intParam(url, "older_than");
      if (before === false || olderThan === false) return jsonError(400, "invalid before or older_than");
      const dir = url.searchParams.get("dir");
      if (dir !== null && dir !== "in" && dir !== "out") return jsonError(400, "invalid dir");
      if (!all && before === null && olderThan === null) return jsonError(400, "say what to delete", { hint: "all=1, before=<id> or older_than=<ms>" });
      const removed = await box("/delete-many", post({ ...(all ? { all: true } : {}), ...(before !== null ? { before } : {}), ...(olderThan !== null ? { older_than: olderThan } : {}), ...(dir ? { dir } : {}) }));
      if (removed.status !== 200) return jsonError(removed.status === 400 ? 400 : 502, String(removed.body.error ?? "mail-unavailable"));
      return jsonOk({ deleted: removed.body.deleted });
    }
    return jsonError(405, "method not allowed", { allow: "GET, DELETE" });
  }

  const match = /^\/api\/mail\/messages\/([^/]+)(\/raw)?$/.exec(path);
  if (match) {
    const id = match[1]!;
    const raw = match[2] !== undefined;
    if (!ID_RE.test(id)) return jsonError(400, "invalid message id");
    if (method === "DELETE" && !raw) {
      const removed = await box("/delete", post({ id: Number(id) }));
      if (removed.status === 404) return jsonError(404, "not-found");
      if (removed.status !== 200) return jsonError(502, "mail-unavailable");
      return jsonOk({ ok: true });
    }
    if (method !== "GET") return jsonError(405, "method not allowed", { allow: raw ? "GET" : "GET, DELETE" });

    const format = url.searchParams.get("format") ?? "meta";
    if (!raw && format !== "meta" && format !== "text") return jsonError(400, "invalid format");
    const reading = raw || format === "text";
    const found = await box(`/get?id=${id}${reading ? "&seen=1" : ""}`);
    if (found.status === 404) return jsonError(404, "not-found");
    if (found.status !== 200) return jsonError(502, "mail-unavailable");
    const message = found.body.message as MailMeta;
    const key = typeof found.body.r2_key === "string" ? found.body.r2_key : null;
    if (!reading) return jsonOk(message);

    // Sent messages keep no body.
    if (key === null) {
      if (raw) return jsonError(404, "no-body", { hint: "sent messages keep their metadata only" });
      return jsonOk({ ...message, text: "", attachments: [], truncated: false });
    }
    // The key is the box's own: never read one that is not under this alias.
    if (!key.startsWith(alias + "/")) return jsonError(500, "mail-unavailable");

    if (raw) {
      const object = await env.MAIL_BUCKET.get(key);
      if (!object) return jsonError(410, "gone");
      return new Response(object.body, {
        headers: {
          "content-type": "message/rfc822",
          "content-length": String(object.size),
          "content-disposition": 'attachment; filename="message.eml"',
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          ...NO_STORE,
        },
      });
    }

    const wanted = Math.min(message.size, VIEW_MAX_BYTES);
    const object = wanted === 0 ? null : await env.MAIL_BUCKET.get(key, { range: { offset: 0, length: wanted } });
    if (wanted > 0 && !object) return jsonError(410, "gone");
    const bytes = object ? new Uint8Array(await object.arrayBuffer()) : new Uint8Array(0);
    const budget: ParseBudget = { maxText: limits.viewMaxText, maxDepth: 8, maxParts: 100, inputTruncated: message.size > VIEW_MAX_BYTES };
    return jsonOk({ ...message, ...parseBody(bytes, budget) });
  }

  return jsonError(404, "not found");
}

// ---- inbound --------------------------------------------------------------------

/**
 * Handle one message from Email Routing. A message is stored or refused (a permanent SMTP error, with a reason that tells the
 * sender nothing about who has an address); it is never forwarded, answered or bounced by this code. Anything unexpected is thrown.
 * Measured on the live system: Cloudflare turns a thrown handler into a PERMANENT refusal (5xx, "likely unsolicited"), not a retry, so
 * the sender gets a bounce and the message is lost. Only a failure of ours can cause it.
 */
export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const domain = (env.MAIL_DOMAIN ?? "").trim().toLowerCase();
  if (!domain || !env.MAILBOX || !env.MAIL_BUCKET) {
    message.setReject("550 5.7.1 mail is not accepted here");
    return;
  }
  const limits = mailLimits(env);
  const to = parseRecipient(message.to, domain);
  if (!to.ok) {
    message.setReject(to.reason === "domain" ? "550 5.1.2 unknown domain" : "550 5.1.1 no such mailbox");
    return;
  }
  if (!Number.isSafeInteger(message.rawSize) || message.rawSize < 0 || message.rawSize > limits.maxMessageBytes) {
    message.setReject("552 5.3.4 message too large");
    return;
  }

  // An alias nobody holds (or has retired, or whose device is off) is refused here, before any mailbox object exists for it.
  if (!(await aliasReceives(env, to.alias))) {
    message.setReject("550 5.1.1 no such mailbox");
    return;
  }

  const query = new URLSearchParams({ size: String(message.rawSize), from: message.from, rcpt: message.to, tag: to.tag });
  const response = await mailboxStub(env, to.alias).fetch("https://mailbox/ingest?" + query.toString(), {
    method: "POST",
    headers: { "x-mail-alias": to.alias },
    body: message.rawSize === 0 ? undefined : message.raw,
  });
  if (response.status === 200) {
    await response.body?.cancel();
    return;
  }
  const failure = (await response.json().catch(() => ({}))) as { error?: unknown };
  if (response.status === 507) return message.setReject("552 5.2.2 mailbox full");
  if (response.status === 429) return message.setReject("550 5.7.1 too many messages, try later");
  if (response.status === 413) return message.setReject("552 5.3.4 message too large");
  // The address was retired after the registry's answer was cached.
  if (response.status === 410) return message.setReject("550 5.1.1 no such mailbox");
  // Not a refusal of the message but a failure of ours: thrown, so it shows in the logs (the sender is bounced all the same, see above).
  console.error("mail ingest failed " + JSON.stringify({ alias: to.alias, status: response.status, error: typeof failure.error === "string" ? failure.error : undefined }));
  throw new Error("mailbox answered " + response.status);
}

// ---- retention --------------------------------------------------------------------

/**
 * The daily pass: ask every mailbox to delete what is past its retention and re-arm its alarm. Each box does this by its own
 * alarm already; this is the net under a dead one.
 */
export async function sweepMail(env: Env): Promise<{ boxes: number; deleted: number; failed: number }> {
  const report = { boxes: 0, deleted: 0, failed: 0 };
  if (!env.MAILBOX) return report;
  const listed = await callJson(registryStub(env), "https://registry/mail/aliases");
  const aliases = Array.isArray(listed.body.aliases) ? (listed.body.aliases as unknown[]).filter((a): a is string => typeof a === "string") : [];
  for (const alias of aliases) {
    report.boxes++;
    try {
      const done = await boxCall(env, alias)("/gc", { method: "POST" });
      if (done.status === 200) report.deleted += Number(done.body.deleted) || 0;
      else report.failed++;
    } catch {
      report.failed++;
    }
  }
  return report;
}
