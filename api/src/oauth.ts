// OAuth 2.1 broker for Prime Gateway.
//
// The gateway is both the OAuth authorization server and the MCP protected
// resource for a device endpoint (`/device/<id>` or `/mcp/<id>`). Hosted MCP
// clients (ChatGPT, Claude connectors, Gemini Apps/Enterprise) can therefore
// authorize a user with standard OAuth 2.1 (authorization code + PKCE S256,
// optional DCR) and call the device with `Authorization: Bearer <access_token>`.
//
// The access token is a short-lived ES256 JWT signed by a key kept in the
// global RegistryDO and advertised at /oauth/jwks.json. The token is bound to
// one device (`device_id` claim and `mcp:device:<id>` scope); the legacy device
// token / ?token= path remains untouched for older clients.

import type { Env } from "./config";
import { timingSafeEq, validDeviceId } from "./config";
import { actorOf, emailAllowed, verifyAccessJwt } from "./access";
import { readBoundedText } from "./body";
import { RateLimiter, clientKey } from "./rate-limit";
import { pepperFrom, tokenVerifies } from "./token-hash";

const ACCESS_TTL_DEFAULT_S = 60 * 60;
const REFRESH_TTL_DEFAULT_S = 30 * 24 * 60 * 60;
const B64URL = /^[A-Za-z0-9_-]+$/;

interface OAuthClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post";
  secret_hash?: string;
  grant_types: string[];
  response_types: string[];
  issued_at: number;
}

export interface OAuthClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  client_id: string;
  device_id: string;
  scope: string;
  iat: number;
  /** Issue time in milliseconds, so a device credential rotation can cut off older tokens without waiting a second. */
  iat_ms?: number;
  exp: number;
  jti: string;
  nbf?: number;
}

interface OAuthSigningKey {
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
  kid: string;
}

function b64urlFromBytes(bytes: Uint8Array): string {
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesFromB64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function randomToken(bytes: number): string {
  const out = new Uint8Array(bytes);
  crypto.getRandomValues(out);
  return b64urlFromBytes(out);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256B64url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return b64urlFromBytes(new Uint8Array(digest));
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
};

function oauthError(error: string, description?: string, status = 400): Response {
  return json({ error, ...(description ? { error_description: description } : {}) }, status, CORS_HEADERS);
}

function registry(env: Env): DurableObjectStub {
  return env.REGISTRY.get(env.REGISTRY.idFromName("global"));
}

async function registryJson<T>(env: Env, path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await registry(env).fetch("https://registry" + path, init);
  let body: unknown = {};
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body: body as T };
}

/** The signing key, cached per Worker environment object for this isolate. */
const keyCache = new WeakMap<object, { key: OAuthSigningKey; at: number }>();
const verifyKeyCache = new WeakMap<object, { kid: string; key: CryptoKey }>();
const KEY_CACHE_TTL_MS = 5 * 60_000;

// The revocation check is one global Durable Object read per access token otherwise, on every MCP call.
// A short per-isolate cache keeps the hot path local; a revocation through this isolate clears it at once,
// and another isolate sees it within the short negative TTL.
const revocationCache = new Map<string, { revoked: boolean; until: number }>();
const REVOCATION_CACHE_MAX = 2_000;
const REVOCATION_NEGATIVE_TTL_DEFAULT_MS = 2_000;
const REVOCATION_POSITIVE_TTL_MS = 30_000;

/** Forget cached revocation answers (after this isolate revokes a client, device or token). */
export function invalidateOAuthRevocationCache(): void {
  revocationCache.clear();
}

function cacheRevocation(key: string, revoked: boolean, ttlMs: number): void {
  if (ttlMs <= 0) return;
  if (!revocationCache.has(key) && revocationCache.size >= REVOCATION_CACHE_MAX) {
    const oldest = revocationCache.keys().next().value;
    if (oldest !== undefined) revocationCache.delete(oldest);
  }
  revocationCache.set(key, { revoked, until: Date.now() + ttlMs });
}

async function oauthSigningKey(env: Env): Promise<OAuthSigningKey> {
  const now = Date.now();
  const cached = keyCache.get(env);
  if (cached && now - cached.at < KEY_CACHE_TTL_MS) return cached.key;
  const { status, body } = await registryJson<OAuthSigningKey & { error?: string }>(env, "/oauth/key", { method: "GET" });
  if (status !== 200 || !body || !body.privateJwk || !body.publicJwk) throw new Error("oauth signing key unavailable");
  keyCache.set(env, { key: body, at: now });
  return body;
}

async function signAccessToken(env: Env, claims: OAuthClaims): Promise<string> {
  const key = await oauthSigningKey(env);
  const header = { alg: "ES256", typ: "at+jwt", kid: key.kid };
  const head = b64urlFromBytes(new TextEncoder().encode(JSON.stringify(header)));
  const payload = b64urlFromBytes(new TextEncoder().encode(JSON.stringify(claims)));
  const cryptoKey = await crypto.subtle.importKey("jwk", key.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, new TextEncoder().encode(head + "." + payload));
  return head + "." + payload + "." + b64urlFromBytes(new Uint8Array(sig));
}

/** Verify an access token issued by this gateway. Null for anything malformed, forged, expired, revoked, or from another issuer. */
export async function verifyOAuthAccessToken(
  env: Env,
  token: string,
  origin: string,
  now = Date.now(),
  opts: { checkRevocation?: boolean } = {},
): Promise<OAuthClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return null;
  let header: { alg?: unknown; kid?: unknown };
  let payload: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[0]!))) as { alg?: unknown; kid?: unknown };
    payload = JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[1]!)));
  } catch {
    return null;
  }
  if (!header || header.alg !== "ES256") return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  let key: OAuthSigningKey;
  try {
    key = await oauthSigningKey(env);
  } catch {
    return null;
  }
  if (typeof header.kid === "string" && header.kid !== key.kid) return null;
  try {
    let cached = verifyKeyCache.get(env);
    if (!cached || cached.kid !== key.kid) {
      const cryptoKey = await crypto.subtle.importKey("jwk", key.publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      cached = { kid: key.kid, key: cryptoKey };
      verifyKeyCache.set(env, cached);
    }
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      cached.key,
      bytesFromB64url(parts[2]!),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    if (!ok) return null;
  } catch {
    return null;
  }
  const claims = payload as Partial<OAuthClaims>;
  if (claims.iss !== origin) return null;
  if (typeof claims.exp !== "number" || claims.exp * 1000 + 60_000 < now) return null;
  if (typeof claims.nbf === "number" && claims.nbf * 1000 - 60_000 > now) return null;
  if (typeof claims.sub !== "string" || typeof claims.device_id !== "string" || typeof claims.scope !== "string" || typeof claims.client_id !== "string") return null;
  if (!validDeviceId(claims.device_id)) return null;
  const jti = typeof claims.jti === "string" ? claims.jti : "";
  if (opts.checkRevocation !== false && (jti || claims.client_id)) {
    const params = new URLSearchParams();
    if (jti) params.set("jti", jti);
    params.set("cid", claims.client_id);
    const issuedMs = typeof claims.iat_ms === "number" && Number.isFinite(claims.iat_ms) ? claims.iat_ms : typeof claims.iat === "number" ? claims.iat * 1000 : Number.NaN;
    if (validDeviceId(claims.device_id) && Number.isFinite(issuedMs)) {
      params.set("did", claims.device_id);
      params.set("iat_ms", String(issuedMs));
    }
    const query = params.toString();
    const rawTtl = (env as unknown as { OAUTH_REVOCATION_CACHE_MS?: string }).OAUTH_REVOCATION_CACHE_MS;
    const negativeTtl = rawTtl === undefined ? REVOCATION_NEGATIVE_TTL_DEFAULT_MS : Math.max(0, Math.min(30_000, Number(rawTtl) || 0));
    const cached = negativeTtl > 0 ? revocationCache.get(query) : undefined;
    if (cached && cached.until > now) {
      if (cached.revoked) return null;
    } else {
      if (cached) revocationCache.delete(query);
      try {
        const check = await registryJson<{ revoked?: boolean }>(env, "/oauth/revoked?" + query);
        if (check.status !== 200 || check.body.revoked === true) {
          if (check.status === 200 && check.body.revoked === true) cacheRevocation(query, true, REVOCATION_POSITIVE_TTL_MS);
          return null;
        }
        cacheRevocation(query, false, negativeTtl);
      } catch {
        return null;
      }
    }
  }
  return claims as OAuthClaims;
}

export function oauthScopeHasDevice(scope: string, deviceId: string): boolean {
  return scope.split(/\s+/).some((s) => s === "mcp:device:" + deviceId);
}

export function oauthClaimsAllowDevice(claims: OAuthClaims, deviceId: string, origin: string): boolean {
  if (claims.device_id !== deviceId) return false;
  if (!oauthScopeHasDevice(claims.scope, deviceId)) return false;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return aud.some((value) => {
    if (value === origin) return true;
    try {
      const u = new URL(value);
      if (u.origin !== origin) return false;
      const path = u.pathname.replace(/\/+$/, "");
      return path === "/device/" + deviceId || path === "/mcp/" + deviceId;
    } catch {
      return value === "device:" + deviceId;
    }
  });
}

export function oauthProtectedResourceUrl(origin: string, deviceId?: string, alias: "device" | "mcp" = "device"): string {
  return origin + "/.well-known/oauth-protected-resource" + (deviceId ? `/${alias}/${encodeURIComponent(deviceId)}` : "");
}

export function oauthWwwAuthenticate(origin: string, deviceId?: string, alias: "device" | "mcp" = "device"): string {
  return `Bearer resource_metadata="${oauthProtectedResourceUrl(origin, deviceId, alias)}"`;
}

function deviceIdFromResource(resource: string | null, origin: string): string | undefined {
  if (!resource) return undefined;
  try {
    const url = new URL(resource);
    if (url.origin !== origin) return undefined;
    const m = /^\/(?:device|mcp)\/([^/]+)\/?$/.exec(url.pathname);
    if (!m) return undefined;
    const id = decodeURIComponent(m[1]!);
    return validDeviceId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function deviceIdFromScope(scope: string): string | undefined {
  let found: string | undefined;
  for (const part of scope.split(/\s+/).filter(Boolean)) {
    const m = /^mcp:device:(.+)$/.exec(part);
    if (!m) continue;
    const id = m[1]!;
    if (!validDeviceId(id)) return undefined;
    if (found !== undefined && found !== id) return undefined;
    found = id;
  }
  return found;
}

function protectedResourceMetadata(restPath: string, url: URL): Response {
  const origin = url.origin;
  const clean = restPath.replace(/^\/+/, "").replace(/\/+$/, "");
  const m = /^(?:device|mcp)\/([^/]+)$/.exec(clean);
  let id: string | undefined;
  if (m) {
    try {
      id = decodeURIComponent(m[1]!);
    } catch {
      id = undefined;
    }
  }
  const valid = id !== undefined && validDeviceId(id) ? id : undefined;
  const resource = valid ? origin + "/" + clean : origin + "/";
  const scopes = valid ? ["mcp:device:" + valid, "offline_access"] : ["mcp", "offline_access"];
  return json(
    {
      resource,
      authorization_servers: [origin],
      scopes_supported: scopes,
      bearer_methods_supported: ["header"],
      resource_name: "Prime Gateway",
      ...(valid ? { resource_documentation: origin + "/" } : {}),
    },
    200,
    CORS_HEADERS,
  );
}

function authorizationServerMetadata(url: URL): Response {
  const origin = url.origin;
  return json(
    {
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      registration_endpoint: origin + "/oauth/register",
      revocation_endpoint: origin + "/oauth/revoke",
      introspection_endpoint: origin + "/oauth/introspect",
      jwks_uri: origin + "/oauth/jwks.json",
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      scopes_supported: ["mcp", "offline_access"],
      authorization_response_iss_parameter_supported: true,
    },
    200,
    CORS_HEADERS,
  );
}

function basicDeviceCredentials(request: Request): { deviceId: string; token: string } | undefined {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return undefined;
  try {
    const decoded = atob(m[1]!.trim());
    const colon = decoded.indexOf(":");
    if (colon <= 0) return undefined;
    return { deviceId: decoded.slice(0, colon), token: decoded.slice(colon + 1) };
  } catch {
    return undefined;
  }
}

async function authorizeOwner(
  request: Request,
  env: Env,
  cfg: { fleetOperatorEmails?: string[] },
  deviceId: string,
): Promise<{ ok: true; subject: string } | { ok: false; response: Response }> {
  const mode = (env.ADMIN_ACCESS ?? "enforce").trim().toLowerCase();
  if (mode === "off") return { ok: true, subject: "local-owner" };
  const basic = basicDeviceCredentials(request);
  if (basic) {
    if (basic.deviceId === deviceId && pepperFrom(env) !== null) {
      try {
        const res = await registry(env).fetch("https://registry/map");
        if (res.ok) {
          const snap = (await res.json()) as { map?: Record<string, string>; disabled?: string[] };
          const verifier = snap.map?.[deviceId];
          if (verifier && !(snap.disabled ?? []).includes(deviceId) && (await tokenVerifies(env, "device", basic.token, verifier))) {
            return { ok: true, subject: "device:" + deviceId };
          }
        }
      } catch {}
    }
    return { ok: false, response: json({ error: "access_denied", error_description: "the device id and token do not authorize this device" }, 401, { ...CORS_HEADERS, "www-authenticate": 'Basic realm="Prime OAuth", charset="UTF-8"' }) };
  }
  const team = (env.ACCESS_TEAM_DOMAIN ?? "").trim();
  const aud = (env.ACCESS_AUD ?? "").trim();
  if (team && aud) {
    const verdict = await verifyAccessJwt(request, { team, aud });
    if (verdict.ok) {
      if (!emailAllowed(cfg.fleetOperatorEmails, verdict.email)) {
        return { ok: false, response: json({ error: "access_denied", error_description: "this identity may not authorize connectors" }, 403, CORS_HEADERS) };
      }
      return { ok: true, subject: actorOf(verdict) ?? "access:unknown" };
    }
  }
  // No Access cookie and no device Basic credentials yet: ask the browser for
  // the device's own id + token (HTTP Basic). Cloudflare Access, when configured
  // on this path, has already authenticated the operator before reaching here.
  return {
    ok: false,
    response: json(
      { error: "login_required", error_description: "sign in through Cloudflare Access, or enter the device id and token for HTTP Basic authentication" },
      401,
      { ...CORS_HEADERS, "www-authenticate": 'Basic realm="Prime OAuth", charset="UTF-8"' },
    ),
  };
}

/** Hosted MCP connector callback hosts the operator already expects: their redirects go through after login. Every other redirect origin asks for explicit approval. */
const TRUSTED_REDIRECT_HOSTS = new Set([
  "chatgpt.com", "chat.openai.com",
  "claude.ai", "claude.com",
  "gemini.google.com", "aistudio.google.com",
  "copilot.microsoft.com",
  "cursor.com", "cursor.sh", "perplexity.ai", "deepseek.com", "grok.com", "x.ai",
]);

function oauthRedirectTrusted(redirectUri: string): boolean {
  try {
    const u = new URL(redirectUri);
    if (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]") return true;
    if (u.protocol !== "https:") return false;
    return TRUSTED_REDIRECT_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function consentPage(input: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  deviceId: string;
  scope: string;
  state: string | null;
  resource: string | null;
  codeChallenge: string;
  cancelHref: string;
}): Response {
  const hidden = (name: string, value: string) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
  const fields = [
    hidden("response_type", "code"),
    hidden("client_id", input.clientId),
    hidden("redirect_uri", input.redirectUri),
    hidden("code_challenge", input.codeChallenge),
    hidden("code_challenge_method", "S256"),
    hidden("scope", input.scope),
    ...(input.state !== null ? [hidden("state", input.state)] : []),
    ...(input.resource !== null ? [hidden("resource", input.resource)] : []),
  ].join("\n        ");
  const body = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="no-referrer">
    <title>Authorize - Prime</title>
    <style>
      body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #111; background: #fff; margin: 40px auto; padding: 0 16px; max-width: 560px; font-size: 13px; line-height: 1.55; }
      h1 { font-size: 18px; margin: 0 0 16px; }
      .box { border: 1px solid #111; padding: 16px; margin: 16px 0; }
      .field { margin: 6px 0; word-break: break-all; }
      .label { color: #666; display: inline-block; min-width: 90px; }
      .warn { color: #b91c1c; }
      button, a.btn { font: inherit; padding: 8px 16px; border: 1px solid #111; background: #111; color: #fff; text-decoration: none; cursor: pointer; display: inline-block; }
      a.btn { background: #fff; color: #111; margin-left: 10px; }
      .actions { margin-top: 18px; }
    </style>
  </head>
  <body>
    <h1>Authorize a connector</h1>
    <p>This application asks to call a device through this gateway. Only approve it if you started this connection and know the application.</p>
    <div class="box">
      <div class="field"><span class="label">Application</span>${escapeHtml(input.clientName)}</div>
      <div class="field"><span class="label">Device</span>${escapeHtml(input.deviceId)}</div>
      <div class="field"><span class="label">Scope</span>${escapeHtml(input.scope)}</div>
      <div class="field"><span class="label">Redirect</span>${escapeHtml(input.redirectUri)}</div>
      <div class="field warn">The authorization code will be sent to the redirect address above, which is not a known connector host.</div>
    </div>
    <form method="POST" action="/oauth/authorize">
        ${fields}
      <div class="actions">
        <button type="submit">Authorize</button>
        <a class="btn" href="${escapeHtml(input.cancelHref)}">Cancel</a>
      </div>
    </form>
  </body>
</html>`;
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

async function handleAuthorize(request: Request, env: Env, url: URL, cfg: { fleetOperatorEmails?: string[] }): Promise<Response> {
  let q: URLSearchParams;
  if (request.method === "GET") {
    q = url.searchParams;
  } else if (request.method === "POST") {
    // The consent form posts back here. Refuse cross-site posts before anything else; the
    // Access cookie or cached Basic credentials are otherwise attached by the browser itself.
    const site = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");
    if ((site !== null && site !== "same-origin" && site !== "none") || (origin !== null && origin !== url.origin)) {
      request.body?.cancel().catch(() => {});
      return oauthError("invalid_request", "cross-site request refused", 403);
    }
    const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") {
      request.body?.cancel().catch(() => {});
      return oauthError("invalid_request", "expected a form submission", 415);
    }
    const body = await readBoundedText(request, 64 * 1024);
    if (body instanceof Response) return oauthError("invalid_request", "request too large", 413);
    q = new URLSearchParams(body);
  } else {
    return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST", ...CORS_HEADERS });
  }
  const responseType = q.get("response_type") ?? "";
  const clientId = q.get("client_id") ?? "";
  const redirectUri = q.get("redirect_uri") ?? "";
  if (responseType !== "code") return oauthError("unsupported_response_type", "response_type must be code");
  if (!clientId) return oauthError("invalid_request", "client_id is required");
  if (!redirectUri) return oauthError("invalid_request", "redirect_uri is required");
  const client = await registryJson<OAuthClientRecord | { error?: string }>(env, "/oauth/client?id=" + encodeURIComponent(clientId));
  if (client.status !== 200 || !("redirect_uris" in client.body)) return oauthError("invalid_client", "unknown client_id");
  const record = client.body;
  if (!Array.isArray(record.redirect_uris) || !record.redirect_uris.includes(redirectUri)) return oauthError("invalid_redirect_uri", "redirect_uri is not registered for this client");

  const state = q.get("state");
  const redirectError = (error: string, description: string): Response => {
    const target = new URL(redirectUri);
    target.searchParams.set("error", error);
    target.searchParams.set("error_description", description);
    if (state !== null) target.searchParams.set("state", state);
    target.searchParams.set("iss", url.origin);
    return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
  };

  const codeChallenge = q.get("code_challenge") ?? "";
  const codeChallengeMethod = q.get("code_challenge_method") ?? "";
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || codeChallengeMethod !== "S256") {
    return redirectError("invalid_request", "PKCE S256 code_challenge is required");
  }
  const resource = q.get("resource");
  const requestedScope = (q.get("scope") ?? "").trim();
  const fromResource = deviceIdFromResource(resource, url.origin);
  const fromScope = deviceIdFromScope(requestedScope);
  if (resource && !fromResource && resource !== url.origin && resource !== url.origin + "/") {
    return redirectError("invalid_target", "resource must be this gateway or one of its device endpoints");
  }
  if (fromResource && fromScope && fromResource !== fromScope) return redirectError("invalid_scope", "scope and resource name different devices");
  const deviceId = fromResource ?? fromScope;
  if (!deviceId) return redirectError("invalid_scope", "a device scope (mcp:device:<id>) or /device/<id> resource is required");
  if (!validDeviceId(deviceId)) return redirectError("invalid_scope", "invalid device id");

  const allowed = new Set(["mcp", "offline_access", "mcp:device:" + deviceId]);
  const scopes = requestedScope ? requestedScope.split(/\s+/).filter(Boolean) : ["mcp:device:" + deviceId];
  if (scopes.some((s) => !allowed.has(s))) return redirectError("invalid_scope", "unsupported scope requested");
  if (!scopes.includes("mcp:device:" + deviceId)) scopes.push("mcp:device:" + deviceId);

  const owner = await authorizeOwner(request, env, cfg, deviceId);
  if (!owner.ok) return owner.response;

  if (request.method === "GET" && !oauthRedirectTrusted(redirectUri)) {
    const cancel = new URL(redirectUri);
    cancel.searchParams.set("error", "access_denied");
    cancel.searchParams.set("error_description", "the user declined");
    if (state !== null) cancel.searchParams.set("state", state);
    cancel.searchParams.set("iss", url.origin);
    const shownName = typeof record.client_name === "string"
      ? record.client_name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 120)
      : "";
    return consentPage({
      clientName: shownName || "OAuth application",
      clientId,
      redirectUri,
      deviceId,
      scope: scopes.join(" "),
      state,
      resource,
      codeChallenge,
      cancelHref: cancel.toString(),
    });
  }

  const code = randomToken(32);
  const codeHash = await sha256Hex(code);
  const expiresAt = Date.now() + 60_000;
  const stored = await registryJson<{ ok?: boolean; error?: string }>(env, "/oauth/code", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code_hash: codeHash,
      record: {
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: scopes.join(" "),
        device_id: deviceId,
        subject: owner.subject,
        code_challenge: codeChallenge,
        resource: resource && resource !== url.origin + "/" ? resource.replace(/\/+$/, "") : url.origin + "/device/" + deviceId,
        expires_at: expiresAt,
        iss: url.origin,
      },
    }),
  });
  if (stored.status !== 200) return json({ error: "server_error" }, 500);
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state !== null) target.searchParams.set("state", state);
  target.searchParams.set("iss", url.origin);
  return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
}

function parseClientBasic(request: Request): { clientId?: string; secret?: string } {
  const auth = request.headers.get("authorization") ?? "";
  const m = /^Basic\s+(.+)$/i.exec(auth.trim());
  if (!m) return {};
  try {
    const decoded = atob(m[1]!.trim());
    const colon = decoded.indexOf(":");
    if (colon < 0) return {};
    return { clientId: decodeURIComponent(decoded.slice(0, colon)), secret: decodeURIComponent(decoded.slice(colon + 1)) };
  } catch {
    return {};
  }
}

async function readTokenBody(request: Request): Promise<Record<string, string>> {
  const text = await readBoundedText(request, 32 * 1024);
  if (text instanceof Response) throw new Error("token request body too large");
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  new URLSearchParams(text).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

async function clientAuthenticated(request: Request, env: Env, body: Record<string, string>): Promise<{ ok: true; client: OAuthClientRecord } | { ok: false; response: Response }> {
  const basic = parseClientBasic(request);
  const clientId = basic.clientId ?? body.client_id ?? "";
  if (!clientId) return { ok: false, response: oauthError("invalid_client", "client_id is required", 401) };
  const found = await registryJson<OAuthClientRecord | { error?: string }>(env, "/oauth/client?id=" + encodeURIComponent(clientId));
  if (found.status !== 200 || !("redirect_uris" in found.body)) return { ok: false, response: oauthError("invalid_client", "unknown client", 401) };
  const client = found.body;
  if (client.token_endpoint_auth_method !== "none") {
    const given = basic.secret ?? body.client_secret ?? "";
    const hash = given ? await sha256Hex(given) : "";
    if (!given || !client.secret_hash || !timingSafeEq(hash, client.secret_hash)) {
      return { ok: false, response: oauthError("invalid_client", "client authentication failed", 401) };
    }
  }
  return { ok: true, client };
}

async function issueTokens(
  env: Env,
  origin: string,
  fields: { client_id: string; subject: string; scope: string; device_id: string; resource: string },
  now = Date.now(),
): Promise<Response> {
  const accessTtl = Math.max(60, Number(env.OAUTH_ACCESS_TTL_S ?? ACCESS_TTL_DEFAULT_S) || ACCESS_TTL_DEFAULT_S);
  const refreshTtl = Math.max(3600, Number(env.OAUTH_REFRESH_TTL_S ?? REFRESH_TTL_DEFAULT_S) || REFRESH_TTL_DEFAULT_S);
  const iat = Math.floor(now / 1000);
  const claims: OAuthClaims = {
    iss: origin,
    sub: fields.subject,
    aud: fields.resource,
    client_id: fields.client_id,
    device_id: fields.device_id,
    scope: fields.scope,
    iat,
    iat_ms: now,
    exp: iat + accessTtl,
    jti: randomToken(16),
  };
  let accessToken: string;
  try {
    accessToken = await signAccessToken(env, claims);
  } catch {
    return oauthError("server_error", "token signing key unavailable", 500);
  }
  const refresh = "or_" + randomToken(32);
  const refreshHash = await sha256Hex(refresh);
  const stored = await registryJson<{ ok?: boolean }>(env, "/oauth/refresh", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token_hash: refreshHash,
      record: {
        client_id: fields.client_id,
        subject: fields.subject,
        scope: fields.scope,
        device_id: fields.device_id,
        resource: fields.resource,
        expires_at: now + refreshTtl * 1000,
      },
    }),
  });
  if (stored.status !== 200) return oauthError("server_error", "could not store refresh token", 500);
  return json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: refresh,
      scope: fields.scope,
    },
    200,
    CORS_HEADERS,
  );
}

async function handleToken(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST", ...CORS_HEADERS });
  let body: Record<string, string>;
  try {
    body = await readTokenBody(request);
  } catch {
    return oauthError("invalid_request", "unreadable body");
  }
  const authed = await clientAuthenticated(request, env, body);
  if (!authed.ok) return authed.response;
  const client = authed.client;
  const grant = body.grant_type ?? "";

  if (grant === "authorization_code") {
    const code = body.code ?? "";
    const redirectUri = body.redirect_uri ?? "";
    const verifier = body.code_verifier ?? "";
    if (!code) return oauthError("invalid_request", "code is required");
    if (!redirectUri) return oauthError("invalid_request", "redirect_uri is required");
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError("invalid_request", "PKCE code_verifier is required");
    const verifierHash = await sha256B64url(verifier);
    const consumed = await registryJson<{ record?: Record<string, unknown>; error?: string }>(env, "/oauth/code/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code_hash: await sha256Hex(code),
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_verifier_hash: verifierHash,
        iss: url.origin,
      }),
    });
    if (consumed.status !== 200 || !consumed.body.record) return oauthError("invalid_grant", "authorization code is invalid or expired");
    const rec = consumed.body.record;
    if (rec.client_id !== client.client_id) return oauthError("invalid_grant", "code was issued to another client");
    if (rec.redirect_uri !== redirectUri) return oauthError("invalid_grant", "redirect_uri does not match");
    if (rec.iss !== url.origin) return oauthError("invalid_grant", "code was issued by another issuer");
    const expectedChallenge = typeof rec.code_challenge === "string" ? rec.code_challenge : "";
    if (!expectedChallenge || !timingSafeEq(verifierHash, expectedChallenge)) return oauthError("invalid_grant", "PKCE verification failed");
    const deviceId = typeof rec.device_id === "string" ? rec.device_id : "";
    if (!validDeviceId(deviceId)) return oauthError("invalid_grant", "invalid device binding");
    const fields = {
      client_id: client.client_id,
      subject: typeof rec.subject === "string" ? rec.subject : "unknown",
      scope: typeof rec.scope === "string" ? rec.scope : "mcp:device:" + deviceId,
      device_id: deviceId,
      resource: typeof rec.resource === "string" ? rec.resource : url.origin + "/device/" + deviceId,
    };
    return issueTokens(env, url.origin, fields);
  }

  if (grant === "refresh_token") {
    const refresh = body.refresh_token ?? "";
    if (!refresh) return oauthError("invalid_request", "refresh_token is required");
    const consumed = await registryJson<{ record?: Record<string, unknown>; error?: string }>(env, "/oauth/refresh/consume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token_hash: await sha256Hex(refresh), client_id: client.client_id }),
    });
    if (consumed.status !== 200 || !consumed.body.record) return oauthError("invalid_grant", "refresh token is invalid or expired");
    const rec = consumed.body.record;
    if (rec.client_id !== client.client_id) return oauthError("invalid_grant", "refresh token belongs to another client");
    const deviceId = typeof rec.device_id === "string" ? rec.device_id : "";
    if (!validDeviceId(deviceId)) return oauthError("invalid_grant", "invalid device binding");
    return issueTokens(env, url.origin, {
      client_id: client.client_id,
      subject: typeof rec.subject === "string" ? rec.subject : "unknown",
      scope: typeof rec.scope === "string" ? rec.scope : "mcp:device:" + deviceId,
      device_id: deviceId,
      resource: typeof rec.resource === "string" ? rec.resource : url.origin + "/device/" + deviceId,
    });
  }

  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
}

const registerLimiters = new WeakMap<object, RateLimiter>();

function registerLimited(env: Env, request: Request): boolean {
  let limiter = registerLimiters.get(env);
  if (!limiter) {
    const max = Math.max(1, Number(env.OAUTH_REGISTER_RATE_MAX ?? 30) || 30);
    limiter = new RateLimiter(60_000, max);
    registerLimiters.set(env, limiter);
  }
  return !limiter.allow(clientKey(request));
}

const oauthLimiters = new WeakMap<object, RateLimiter>();

function oauthLimited(env: Env, request: Request): boolean {
  let limiter = oauthLimiters.get(env);
  if (!limiter) {
    const max = Math.max(1, Number(env.OAUTH_RATE_MAX ?? 120) || 120);
    limiter = new RateLimiter(60_000, max);
    oauthLimiters.set(env, limiter);
  }
  return !limiter.allow(clientKey(request));
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST", ...CORS_HEADERS });
  if (registerLimited(env, request)) return oauthError("temporarily_unavailable", "too many client registrations from this address", 429);
  const rawBody = await readBoundedText(request, 32 * 1024);
  if (rawBody instanceof Response) return oauthError("invalid_request", "registration body too large", 413);
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return oauthError("invalid_request", "invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return oauthError("invalid_request", "invalid JSON");
  const forwarded = await registry(env).fetch("https://registry/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await forwarded.text();
  return new Response(text, {
    status: forwarded.status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS },
  });
}

async function handleRevoke(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST", ...CORS_HEADERS });
  let body: Record<string, string>;
  try {
    body = await readTokenBody(request);
  } catch {
    return oauthError("invalid_request", "unreadable body");
  }
  if (!body.token) return oauthError("invalid_request", "token is required");
  const authed = await clientAuthenticated(request, env, body);
  if (!authed.ok) return authed.response;
  if (body.token.startsWith("or_")) {
    await registryJson(env, "/oauth/refresh/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token_hash: await sha256Hex(body.token), client_id: authed.client.client_id }),
    });
  } else if (body.token.split(".").length === 3) {
    const claims = await verifyOAuthAccessToken(env, body.token, url.origin, Date.now(), { checkRevocation: false });
    // Only the client a token belongs to may revoke it (public clients have no secret, but the id is still bound to the token).
    if (claims && claims.client_id === authed.client.client_id && typeof claims.jti === "string" && claims.jti) {
      await registryJson(env, "/oauth/revoke-access", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jti: claims.jti, exp: claims.exp }),
      });
      invalidateOAuthRevocationCache();
    }
  }
  return new Response(null, { status: 200, headers: { "cache-control": "no-store", ...CORS_HEADERS } });
}

async function handleIntrospect(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST", ...CORS_HEADERS });
  let body: Record<string, string>;
  try {
    body = await readTokenBody(request);
  } catch {
    return oauthError("invalid_request", "unreadable body");
  }
  if (!body.token) return oauthError("invalid_request", "token is required");
  const authed = await clientAuthenticated(request, env, body);
  if (!authed.ok) return authed.response;
  if (body.token.split(".").length !== 3) return json({ active: false }, 200, CORS_HEADERS);
  const claims = await verifyOAuthAccessToken(env, body.token, url.origin);
  if (!claims || claims.client_id !== authed.client.client_id) return json({ active: false }, 200, CORS_HEADERS);
  return json(
    {
      active: true,
      scope: claims.scope,
      client_id: claims.client_id,
      username: claims.sub,
      token_type: "Bearer",
      exp: claims.exp,
      iat: claims.iat,
      sub: claims.sub,
      aud: claims.aud,
      iss: claims.iss,
      device_id: claims.device_id,
      jti: claims.jti,
    },
    200,
    CORS_HEADERS,
  );
}

async function handleJwks(env: Env): Promise<Response> {
  try {
    const key = await oauthSigningKey(env);
    return json({ keys: [key.publicJwk] }, 200, { ...CORS_HEADERS, "cache-control": "public, max-age=300" });
  } catch {
    return json({ error: "server_error", error_description: "signing key unavailable" }, 500, CORS_HEADERS);
  }
}

/**
 * Handle OAuth metadata and broker endpoints. Returns null for routes this
 * module does not own.
 */
export async function handleOAuth(
  request: Request,
  env: Env,
  url: URL,
  cfg: { fleetOperatorEmails?: string[] } = {},
): Promise<Response | null> {
  const path = url.pathname;

  // The broker endpoints touch Durable Object state; bound how often one address
  // can make those calls (metadata and JWKS stay free and cacheable).
  if ((path === "/oauth/authorize" || path === "/oauth/token" || path === "/oauth/revoke" || path === "/oauth/introspect") && request.method !== "OPTIONS" && oauthLimited(env, request)) {
    return json({ error: "temporarily_unavailable", error_description: "too many OAuth requests from this address" }, 429, { ...CORS_HEADERS, "retry-after": "60" });
  }

  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD", ...CORS_HEADERS });
    const rest = path.slice("/.well-known/oauth-protected-resource".length);
    const res = protectedResourceMetadata(rest, url);
    return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }

  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD", ...CORS_HEADERS });
    const res = authorizationServerMetadata(url);
    return request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }

  if (path === "/oauth/jwks.json") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405, { allow: "GET, HEAD", ...CORS_HEADERS });
    if (request.method === "HEAD") return new Response(null, { status: 200, headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS } });
    return handleJwks(env);
  }

  if (path === "/oauth/register") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return handleRegister(request, env);
  }

  if (path === "/oauth/authorize") {
    return handleAuthorize(request, env, url, cfg);
  }

  if (path === "/oauth/token") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return handleToken(request, env, url);
  }

  if (path === "/oauth/revoke") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return handleRevoke(request, env, url);
  }

  if (path === "/oauth/introspect") {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    return handleIntrospect(request, env, url);
  }

  return null;
}
