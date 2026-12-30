// Cloudflare Worker entry for the code-mcp gateway.
//
// Routing model:
//   GET  /admin                   -> admin UI (Cloudflare Access protected)
//   GET  /admin/api/devices       -> device registry (admin token)
//   POST /admin/api/devices       -> register/update a device (admin token)
//   DELETE /admin/api/devices/{id}-> remove a device (admin token)
//   GET  /devices                 -> online deviceIds (admin token)
//   POST /device/{deviceId}       -> gateway auth + rate limit -> DeviceDO
//        (/mcp/{deviceId} stays as an alias for older clients)
//   GET  /sse/{deviceId}          -> gateway auth + rate limit -> DeviceDO SSE stream
//   POST /messages/{deviceId}     -> SSE client->server leg (202 + stream response)
//   WS   /ws/{deviceId}           -> device auth + origin check -> DeviceDO upgrade
//   WS   /ws?deviceId=            -> legacy path -> DeviceDO upgrade
//   POST /api/devices/anonymous   -> create an anonymous device (generated id + 25-char code)
//   /admin/api/anonymous/{ref}... -> admin actions on anonymous devices, by opaque ref
//
// All device state (WebSocket + pending requests) lives in a DeviceDO keyed by
// deviceId, so every HTTP request finds the right tunnel regardless of which
// isolate handled it. The device registry is writable and lives in the
// RegistryDO (durable storage), seeded once from the DEVICE_TOKENS secret, so
// the admin UI can register devices at runtime without a redeploy. It keeps a
// verifier per device (src/token-hash.ts), never the token.

import { anonConfig, anonDeviceLockKey, anonLockKey, loadConfig, timingSafeEq, extractToken, extractDeviceToken, validDeviceId, virtualDeviceIds } from "./config";
import { fingerprint, isVerifier, pepperFrom, pepperMissingResponse, tokenVerifies } from "./token-hash";
import type { Env, GatewayConfig } from "./config";
import { RateLimiter, clientIp, clientKey } from "./rate-limit";
import { readBounded, readBoundedText } from "./body";
import { describeCall } from "./fleet-audit";
import { INVITE_CHECK_BODY_MAX, limitAsk } from "./fleet-limits";
import { ADMIN_HTML } from "./admin-ui";
import { LANDING_HTML } from "./landing-page";
import { HOME_HTML } from "./home-page";
import { JOIN_HTML } from "./join-page";
import { SECURITY_HTML } from "./security-page";
import { handleCloudMcp } from "./cloud-device";
import { handleFiles } from "./files-routes";
import { handleEmail, handleMail, sweepMail } from "./mail-routes";
import { handleMailAdmin } from "./mail-admin";
import { handleFleetRoutes, markSeen, operatorCredential } from "./fleets-routes";
import { keyFingerprintLong, LAST_GOOD_MAX_MS, LEASE_LINK_GRACE_MS, MAP_FAIL_CACHE_MS, onlineNow, validFleetId } from "./fleets";
import { sweepFleets } from "./fleet-sweep";
import { sendUsage, takeFleetR2 } from "./usage";
import { handleSandbox, handleSandboxDevicePage, verifyTicket } from "./sandbox";
import { deviceDisabled, invalidateDisabledCache } from "./device-state";
import { forwardCallerSig } from "./call-sig";
import { ipBlockKey } from "./config";
import { actorOf, emailAllowed, verifyAccessJwt, forwardableHeaders } from "./access";
import {
  handleOAuth,
  invalidateOAuthRevocationCache,
  oauthClaimsAllowDevice,
  oauthWwwAuthenticate,
  verifyOAuthAccessToken,
  type OAuthClaims,
} from "./oauth";
import { sandboxAsset } from "./sandbox-assets";

export { DeviceDO } from "./device-do";
export { RegistryDO } from "./registry-do";
export { CodingSandbox } from "./coding-sandbox";
export { FilesDO } from "./files-do";
export { FleetDO } from "./fleet-do";
export { MailboxDO } from "./mail-do";
export { MailTempIndexDO } from "./mail-temp-do";

const unauthorized = () => Response.json({ error: "unauthorized" }, { status: 401 });

// Per-isolate rate limiter. Configured once on first fetch (module scope is
// shared across requests within an isolate; a fresh isolate re-creates it).
let rateLimiter: RateLimiter | null = null;
let limiterWindowMs = 0;
let limiterMax = 0;

// Effective device->token map, backed by the RegistryDO (durable storage).
// Cached briefly per isolate; admin mutations invalidate the local cache and
// other isolates pick the change up within the TTL.
interface RegistrySnapshot {
  map: Map<string, string>; // deviceId -> token (registered, anonymous and virtual)
  anon: Set<string>; // which of those are anonymous
  locked: Map<string, number>; // (device, address) pairs, and devices, locked after too many wrong codes, and when each lock ends: see anonLockKey
  previous: Map<string, string>; // anonymous device -> the verifier of the code it had before it was made again, still good for a day
  buddies: Map<string, string>; // fleetId -> the token its clients present
  online: Set<string>; // which devices hold a tunnel right now
  paused: Set<string>; // the fleets the operator has paused
  rollCall: Map<string, number>; // the paused fleets that are in a roll-call, and when each window ends
  blocked: Set<string>; // address keys that reach nothing (see ipBlockKey)
  disabled: Set<string>; // devices the operator switched off
}
let mapCache: { at: number; snap: RegistrySnapshot } | null = null;
// The last registry read that was whole. A read that fails never replaces it, and never becomes an empty snapshot ("no device is registered" is an open
// gateway, and a failed read must not open one); it stands in for a failed read for `LAST_GOOD_MAX_MS`.
let lastGood: { at: number; snap: RegistrySnapshot } | null = null;
// When the registry was last found unreadable (a failed read is remembered for a moment, so an outage is not asked about by every request).
let failedAt: number | null = null;

/** The registry could not be read, and this isolate has no earlier read to go on: nothing can be said of who a device is. */
export class RegistryUnavailable extends Error {
  constructor() {
    super("the device registry could not be read");
  }
}

// What this isolate has served, sent on in batches: a write per request would
// cost more than it measures.
let gatewayHits = 0;
let gatewayHitsAt = 0;
function noteGatewayRequest(env: Env): void {
  gatewayHits += 1;
  const now = Date.now();
  if (gatewayHits < 200 && now - gatewayHitsAt < 60_000) return;
  const count = gatewayHits;
  const r2 = takeFleetR2();
  gatewayHits = 0;
  gatewayHitsAt = now;
  void sendUsage(env.REGISTRY.get(env.REGISTRY.idFromName("global")), {
    gatewayRequests: count,
    r2Writes: r2.writes,
    r2Reads: r2.reads,
  });
}

// The month's spend, as the registry last told this isolate. Cached for a
// moment: the budget is a monthly ceiling, not a per-request one.
let usageCache: { at: number; spentUsd: number; budgetUsd: number; over: boolean } | null = null;

async function fleetBudgetSpent(env: Env): Promise<{ over: boolean; spentUsd: number; budgetUsd: number }> {
  if (usageCache && Date.now() - usageCache.at < 30_000) {
    return { over: usageCache.over, spentUsd: usageCache.spentUsd, budgetUsd: usageCache.budgetUsd };
  }
  try {
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
    const res = await reg.fetch("https://registry/usage");
    if (res.ok) {
      const body = (await res.json()) as { spentUsd?: number; budgetUsd?: number; overBudget?: boolean };
      const spentUsd = Number(body.spentUsd ?? 0);
      const budgetUsd = Number(body.budgetUsd ?? 0);
      const over = body.overBudget === true || spentUsd >= budgetUsd;
      usageCache = { at: Date.now(), spentUsd, budgetUsd, over };
      return { over, spentUsd, budgetUsd };
    }
  } catch {}
  return { over: false, spentUsd: 0, budgetUsd: 0 };
}
const MAP_CACHE_TTL_MS = 2_000;

// Relay requests that authenticated as an anonymous device. Their lower
// budget (ANON_RATE_LIMIT_MAX per client IP per RATE_LIMIT_WINDOW_MS) is
// enforced by the device's DeviceDO, which every one of its requests reaches -
// so it holds globally, not per isolate. The forwarders mark the DO request.
const anonymousRequests = new WeakSet<Request>();
const oauthRequests = new WeakMap<Request, { token: string; claims: OAuthClaims }>();

function markAnonymous(headers: Headers, request: Request, cfg: GatewayConfig, env: Env): void {
  if (!anonymousRequests.has(request)) return;
  headers.set("x-anon-rate-max", String(anonConfig(env).rateMax));
  headers.set("x-anon-rate-window-ms", String(cfg.rateWindowMs));
  const cip = clientIp(request);
  headers.set("x-client-ip", cip && cip !== "unknown" ? cip : "unknown");
}

// The blocked address keys (see ipBlockKey) travel in the registry snapshot:
// one ask of the registry per request, not one per list the gateway checks.
// Changing them invalidates the snapshot.
async function effectiveBlockedSet(env: Env): Promise<Set<string>> {
  return (await effectiveSnapshot(env)).blocked;
}

function invalidateBlockedCache(): void {
  mapCache = null;
}

/** A device's tunnel origin, plus the address key blocking would use. */
async function originFor(env: Env, stub: DurableObjectStub): Promise<Response> {
  const r = await stub.fetch("https://device/origin");
  const body = (await r.json().catch(() => ({}))) as { online?: boolean; origin?: { ip?: string } | null };
  const origin = body.origin && typeof body.origin === "object" ? body.origin : null;
  const key = origin ? ipBlockKey(String(origin.ip || "")) : null;
  const blocked = key ? (await effectiveBlockedSet(env)).has(key) : false;
  return Response.json({ online: !!body.online, origin, block_key: key, blocked });
}

/** Drop this device's live tunnel. Called when it is disabled, removed or
 *  given a new token: an open socket authenticated with the old credential must
 *  not stay connected. */
async function kickDeviceTunnel(env: Env, deviceId: string): Promise<boolean> {
  try {
    const r = await env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch(new Request("https://device/disconnect", { method: "POST" }));
    if (!r.ok) return false;
    return ((await r.json()) as { hadTunnel?: boolean }).hadTunnel === true;
  } catch {
    return false;
  }
}

// Per-device auth mode must be driven ONLY by real (tunnel) device tokens.
// Anonymous devices do not count either: creating one must not flip an open
// gateway into per-device mode and lock out every unregistered device.
// The in-process virtual devices (e.g. the built-in "cloud" worker device) are a
// separate concern: they must NOT force every tunnel deviceId into per-device
// mode, or a gateway that is only running the cloud device would 401 any
// unregistered tunnel device (silently disabling open / shared-token access).
function hasNonVirtualDevice(snap: RegistrySnapshot, env: Env): boolean {
  const virt = virtualDeviceIds(env);
  for (const id of snap.map.keys()) if (!virt.has(id) && !snap.anon.has(id)) return true;
  return false;
}

// Always read the authoritative registry snapshot, bypassing the TTL cache. A read that fails (the registry errors, answers something that is not a
// device map, or cannot be reached) throws `RegistryUnavailable`, never an empty snapshot.
async function freshSnapshot(env: Env): Promise<RegistrySnapshot> {
  if (failedAt !== null && Date.now() - failedAt < MAP_FAIL_CACHE_MS) throw new RegistryUnavailable();
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const snap: RegistrySnapshot = {
    map: new Map(),
    anon: new Set(),
    locked: new Map(),
    previous: new Map(),
    buddies: new Map(),
    online: new Set(),
    paused: new Set(),
    rollCall: new Map(),
    blocked: new Set(),
    disabled: new Set(),
  };
  try {
    const r = await reg.fetch("https://registry/map");
    if (!r.ok) throw new RegistryUnavailable();
    {
      const j = (await r.json()) as {
        map?: Record<string, string>;
        anonymous?: string[];
        locked?: string[] | Record<string, number>;
        previous?: Record<string, string>;
        buddies?: Record<string, string>;
        online?: string[];
        paused?: string[];
        rollCall?: Record<string, number>;
        blocked?: string[];
        disabled?: string[];
      };
      // Not a device map (whatever else answers): the same as a registry that did not answer.
      if (!j || typeof j !== "object" || typeof j.map !== "object" || j.map === null) throw new RegistryUnavailable();
      for (const [id, tok] of Object.entries(j.map || {})) {
        if (typeof tok === "string" && tok.length > 0) snap.map.set(id, tok);
      }
      for (const id of j.anonymous || []) snap.anon.add(id);
      // A list of keys (an earlier registry) has no end to the lock: it is taken to last the whole window.
      if (Array.isArray(j.locked)) for (const key of j.locked) snap.locked.set(key, Date.now() + 600_000);
      else for (const [key, until] of Object.entries(j.locked || {})) if (typeof until === "number") snap.locked.set(key, until);
      for (const [id, v] of Object.entries(j.previous || {})) if (typeof v === "string" && v.length > 0) snap.previous.set(id, v);
      for (const [id, tok] of Object.entries(j.buddies || {})) {
        if (typeof tok === "string" && tok.length > 0) snap.buddies.set(id, tok);
      }
      for (const id of j.online || []) snap.online.add(id);
      for (const id of j.paused || []) snap.paused.add(id);
      for (const [id, until] of Object.entries(j.rollCall || {})) if (typeof until === "number" && Number.isFinite(until)) snap.rollCall.set(id, until);
      for (const key of j.blocked || []) if (typeof key === "string" && key) snap.blocked.add(key);
      for (const id of j.disabled || []) if (validDeviceId(id)) snap.disabled.add(id);
    }
  } catch {
    failedAt = Date.now();
    throw new RegistryUnavailable();
  }
  failedAt = null;
  lastGood = { at: Date.now(), snap };
  return snap;
}

/** A fresh read, cached; or, when the registry cannot be read now, the last good one (not cached: the next request asks again), or the error when there is none. */
async function readOrLastGood(env: Env): Promise<RegistrySnapshot> {
  try {
    const snap = await freshSnapshot(env);
    mapCache = { at: Date.now(), snap };
    return snap;
  } catch (err) {
    if (lastGood && Date.now() - lastGood.at <= LAST_GOOD_MAX_MS) return lastGood.snap;
    throw err;
  }
}

/**
 * Forget what this isolate has read of the registry (the device map and who is online). The next request reads it again.
 * For tests, which run many gateways one after another in one process and would otherwise be answered from the one before.
 */
export function resetRegistryCache(): void {
  mapCache = null;
  lastGood = null;
  failedAt = null;
  usageCache = null;
  offlineAt.clear();
  for (const key of Object.keys(scopedLimiters)) {
    scopedLimiters[key]?.limiter.stop();
    delete scopedLimiters[key];
  }
}

export async function effectiveSnapshot(env: Env): Promise<RegistrySnapshot> {
  if (mapCache && Date.now() - mapCache.at < MAP_CACHE_TTL_MS) return mapCache.snap;
  return readOrLastGood(env);
}

// Resolve the device -> token map for identity checks. A device registered via
// the admin UI moments ago may not be visible to every isolate yet because the
// TTL cache (MAP_CACHE_TTL_MS) is per-isolate and the admin mutation only
// invalidates the isolate that serviced it. Without a fresh read, a legitimate
// first connection right after registration would be spuriously 401'd (the
// gateway CI flake "Expected 101"). Re-reading the registry when the cached map
// would reject an unknown id closes that window; genuinely unknown ids are still
// 401, preserving the no-existence-oracle property.
async function resolveSnapshot(env: Env, deviceId: string): Promise<RegistrySnapshot> {
  let snap = await effectiveSnapshot(env);
  // Also re-read for an unknown id in open mode: it may be an anonymous device
  // created moments ago on another isolate, whose code must then be enforced.
  if (!snap.map.has(deviceId)) {
    try {
      snap = await freshSnapshot(env);
      mapCache = { at: Date.now(), snap };
    } catch {
      // The registry cannot be read now: what is known of it stands (an unknown device stays unknown).
    }
  }
  return snap;
}

interface DeviceAuth {
  denied: Response | null;
  expected?: string; // what the device's credential must match: a verifier, or the shared DEVICE_TOKEN (undefined in open mode)
  presented?: string; // the caller's credential in the same form as `expected`, once it matched
  anonymous: boolean;
  oauth?: OAuthClaims; // an OAuth 2.1 access token authorizes this call instead of a device token
}

/** 401 with the MCP OAuth challenge for a device endpoint, so hosted connectors can discover the authorization server. */
function unauthorizedForDevice(url: URL, deviceId?: string, alias: "device" | "mcp" = "device"): Response {
  const headers = new Headers({ "content-type": "application/json" });
  if (deviceId) headers.set("www-authenticate", oauthWwwAuthenticate(url.origin, deviceId, alias));
  return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers });
}

/** The bearer token when it looks like an OAuth JWT (three base64url parts); other Bearer tokens stay on the legacy paths. */
function oauthBearerToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!m) return null;
  const token = m[1]!.trim();
  return token.split(".").length === 3 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) ? token : null;
}

/** Verify a Bearer token when it is one of our OAuth JWTs; null when absent or not a valid token. */
async function oauthCaller(request: Request, env: Env, url: URL): Promise<{ token: string; claims: OAuthClaims } | null> {
  const token = oauthBearerToken(request);
  if (!token) return null;
  const claims = await verifyOAuthAccessToken(env, token, url.origin);
  if (!claims) return null;
  return { token, claims };
}

function oauthForDevice(caller: { token: string; claims: OAuthClaims } | null, deviceId: string, origin: string) {
  return caller && oauthClaimsAllowDevice(caller.claims, deviceId, origin) ? caller : null;
}

/**
 * The device-credential gate shared by POST /mcp, the SSE pair, downloads and
 * the WS upgrade - one copy, so the anonymous rules cannot drift between them.
 * Callers have already checked the gateway token, the IP limiter and the id
 * format.
 */
/**
 * Relay a call that addressed a fleet to the member that holds the lease.
 *
 * The caller proves it is a device, and that it is a member of the fleet.
 * The gateway then talks to the primary on the caller's behalf, because the
 * caller's own credential is not the primary's.
 *
 * When the primary is gone and no one has taken over yet, the call fails
 * rather than going somewhere that is not the fleet's state.
 */
async function relayToFleet(
  env: Env,
  request: Request,
  url: URL,
  cfg: GatewayConfig,
  fleetId: string,
  callerId: string,
  asBuddy = false,
): Promise<Response> {
  // A fleet has a token of its own, set by the operator: a client that
  // presents it reaches the fleet without being a member of it. The token
  // was checked before this was called.
  if (!asBuddy) {
    const auth = await authorizeDevice(callerId, request, url, cfg, env);
    if (auth.denied) return auth.denied;
    // The caller is alive: it just proved it. The note is for its own
    // bookkeeping and nothing waits on it, so the call does not either.
    void markSeen(env, callerId);
  }
  if (!env.FLEET) return Response.json({ error: "fleets are not enabled on this gateway" }, { status: 503 });
  // The name is checked before the Durable Object is touched: an unchecked
  // name would let a caller create an object per name, and every object
  // costs something to keep.
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(fleetId)) {
    return Response.json({ error: "invalid fleet id" }, { status: 400 });
  }
  const stub = env.FLEET.get(env.FLEET.idFromName(fleetId));
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("x-prime-caller", "device");
  headers.set("x-prime-device", callerId);
  headers.set("x-prime-fleet", fleetId);
  // The body is read before the fleet is asked, because the fleet's audit log is told what the call is - its method and
  // the tool's name, and how large it is - in the very question that asks who the primary is: no request of its own.
  // (Read before the membership check, which the answer to this question makes: the caller has proved it is a device, and the body
  // is held to the same cap as before, so a non-member costs one bounded read more than it did.)
  const relayE2ee = (request.headers.get("content-type") || "").toLowerCase().startsWith("application/vnd.prime.e2ee");
  const relayBody = await readBounded(request, relayE2ee ? cfg.maxE2eeBytes : cfg.maxBodyBytes);
  if (relayBody instanceof Response) return relayBody;
  // A member asks as itself; a fleet's own token has already been proved by
  // the gateway, so the fleet answers the gateway itself.
  const askHeaders = asBuddy ? adminHeaders(headers) : headers;
  if (asBuddy) askHeaders.set("x-prime-actor", "fleet-token");
  const info = await stub.fetch("https://fleet/primary?audit=" + encodeURIComponent(describeCall(relayBody)) + "&bytes=" + relayBody.byteLength, {
    method: "GET",
    headers: askHeaders,
  });
  if (!info.ok) return Response.json({ error: "no such fleet" }, { status: 404 });
  const body = (await info.json()) as { member?: boolean; role?: string; primary?: string | null; since?: number; linkDownSince?: number; primaryLabel?: string };
  if (!asBuddy && !body.member) return Response.json({ error: "not a member of this fleet" }, { status: 403 });
  // A viewer reads the fleet's state; it does not have the fleet's tools called.
  if (!asBuddy && body.role === "viewer") {
    return Response.json({ error: "a viewer cannot call the fleet's tools", hint: "ask the operator to admit this device as a member" }, { status: 403 });
  }
  // The lease outlives the space that holds it by design, so a primary whose tunnel is gone would be the answer for a while yet. The fleet
  // is told the link is down: it stamps when it was first found so, and past the grace (LEASE_LINK_GRACE_MS) takes the lease from the
  // holder, with the reason written, so that a connected member takes over on its next round. Within the grace the holder is kept
  // (a link that drops and comes back costs nothing) and the call says which member it is waiting for and how long its link has been down.
  let offline: { label: string; downSince: number | undefined } | undefined;
  if (body.primary) {
    const online = await deviceOnline(env, body.primary, typeof body.since === "number" ? body.since : undefined);
    if (!online || body.linkDownSince !== undefined) {
      const verdict = await reportHolderLink(env, fleetId, body.primary, online);
      if (!online) {
        if (verdict.vacated) {
          const again = await stub.fetch("https://fleet/primary", {
            method: "GET",
            headers: asBuddy ? adminHeaders(headers) : headers,
          });
          if (again.ok) {
            const next = (await again.json()) as { member?: boolean; primary?: string | null };
            if (!asBuddy && !next.member) return Response.json({ error: "not a member of this fleet" }, { status: 403 });
            body.primary = next.primary ?? null;
          }
        } else {
          offline = { label: body.primaryLabel ?? body.primary, downSince: verdict.linkDownSince ?? body.linkDownSince };
        }
      }
    }
  }
  if (offline) return holderOffline(offline.label, body.primary!, offline.downSince);
  if (!body.primary) {
    return Response.json(
      {
        error: "the fleet has no primary right now: none has taken over yet",
        hint: "the member that held the lease lost its link to the gateway and the lease was taken from it; a connected member takes over within a few seconds",
      },
      { status: 503 },
    );
  }

  // The gateway relays on the primary's behalf. It has proved the caller and
  // it learned the primary from the fleet's own lease, so it hands nobody's
  // token on: it keeps none to hand. The primary must still be a device this
  // gateway knows.
  const snap = await effectiveSnapshot(env);
  if (!snap.map.has(body.primary) && !cfg.deviceToken) {
    return Response.json({ error: "the fleet's primary is not registered on this gateway" }, { status: 503 });
  }

  const deviceStub = env.DEVICES.get(env.DEVICES.idFromName(body.primary));
  const doUrl = new URL(url);
  doUrl.pathname = "/mcp";
  doUrl.search = "";
  const relayHeaders = new Headers();
  relayHeaders.set("content-type", request.headers.get("content-type") || "application/json");
  relayHeaders.set("x-device-id", body.primary);
  const cip = clientIp(request);
  if (cip && cip !== "unknown") relayHeaders.set("x-client-ip", cip);
  const sid = request.headers.get("mcp-session-id");
  if (sid && /^[\x21-\x7e]{1,128}$/.test(sid)) relayHeaders.set("mcp-session-id", sid);
  forwardCallerSig(request, relayHeaders);
  if (relayE2ee) relayHeaders.set("x-prime-e2ee", "1");
  markAnonymous(relayHeaders, request, cfg, env);
  const relayed = await deviceStub.fetch(new Request(doUrl, { method: "POST", headers: relayHeaders, body: relayBody }));
  // A primary that cannot be reached is the fleet's problem, not the
  // caller's: say so, and say which member it was.
  if (relayed.status === 503) {
    const detail = await relayed.clone().text().catch(() => "");
    if (detail.includes("device offline")) return holderOffline(body.primaryLabel ?? body.primary, body.primary, body.linkDownSince);
  }
  return relayed;
}

/**
 * The verifier of the token a fleet answers to as a device, if it is a fleet at all.
 *
 * A fleet is reached under its own name: the operator gives it a token, and
 * a client that presents it talks to the fleet's primary without being a
 * member of the fleet. Nothing is returned for a name that is not a fleet,
 * so a device keeps its own route.
 */
async function fleetBuddyToken(env: Env, id: string): Promise<string | undefined> {
  // The verifier rides in the registry snapshot, which every request already
  // reads: looking a fleet up costs nothing extra.
  const snap = await effectiveSnapshot(env);
  return snap.buddies.get(id);
}

/** What the operator sees of a fleet's token: its fingerprint, or "" for none. */
async function buddyFingerprint(stored: string | undefined): Promise<string> {
  return isVerifier(stored) ? fingerprint(stored) : "";
}

/** Whether the request carries the fleet token this verifier was made from. */
async function tokenMatches(env: Env, request: Request, url: URL, verifier: string): Promise<boolean> {
  return tokenVerifies(env, "fleet", extractDeviceToken(request, url), verifier);
}

/**
 * The fleets a device is a member of.
 *
 * Membership lives in each fleet's own object, and the objects cannot be
 * enumerated, so the registry's list of fleets is walked.
 */
async function fleetsWithMember(env: Env, deviceId: string): Promise<string[]> {
  return (await fleetsWithMemberOrNull(env, deviceId)) ?? [];
}

/** The same, or null when the fleets could not all be asked (a decision that must not be made on a partial answer is not made). */
async function fleetsWithMemberOrNull(env: Env, deviceId: string): Promise<string[] | null> {
  const rosters = await fleetRosters(env);
  if (rosters === null) return null;
  return rosters.filter((r) => r.members.includes(deviceId)).map((r) => r.fleet);
}

/** What each fleet says of the devices it counts: its members, and the device that runs it. Null when a fleet could not be asked. */
async function fleetRosters(env: Env): Promise<Array<{ fleet: string; members: string[]; ownerDevice?: string }> | null> {
  if (!env.FLEET) return [];
  try {
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
    const listed = await reg.fetch("https://registry/fleets");
    if (!listed.ok) return null;
    const ids = ((await listed.json()) as { fleets?: string[] }).fleets ?? [];
    const out: Array<{ fleet: string; members: string[]; ownerDevice?: string }> = [];
    for (const id of ids) {
      const headers = new Headers({ "x-prime-caller": "admin", "x-prime-fleet": id });
      const stub = env.FLEET.get(env.FLEET.idFromName(id));
      const roster = await stub.fetch("https://fleet/members", { method: "GET", headers }).catch(() => null);
      if (!roster || !roster.ok) return null;
      const body = (await roster.json().catch(() => ({}))) as { members?: Array<{ deviceId?: string }>; ownerDevice?: string };
      out.push({
        fleet: id,
        members: (body.members ?? []).map((m) => m.deviceId).filter((d): d is string => typeof d === "string"),
        ...(typeof body.ownerDevice === "string" ? { ownerDevice: body.ownerDevice } : {}),
      });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * The devices that other fleets than `fleetId` depend on, and which fleets: a member, the device that runs a fleet (which need not be a member of
 * it), and the device that is a fleet's caller (the registry keeps which fleets an anonymous device is kept by). Null when it could not all be
 * read: a revocation is not decided on part of an answer. Read once for a request, however many devices it revokes.
 */
export async function otherFleetClaims(env: Env, fleetId: string): Promise<Map<string, string[]> | null> {
  const rosters = await fleetRosters(env);
  if (rosters === null) return null;
  const claims = new Map<string, string[]>();
  const claim = (device: string, fleet: string): void => {
    if (fleet === fleetId) return;
    const had = claims.get(device) ?? [];
    if (!had.includes(fleet)) claims.set(device, [...had, fleet]);
  };
  for (const r of rosters) {
    for (const d of r.members) claim(d, r.fleet);
    if (r.ownerDevice) claim(r.ownerDevice, r.fleet);
  }
  try {
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
    const kept = await reg.fetch("https://registry/anon/kept");
    if (!kept.ok) return null;
    const body = (await kept.json()) as { kept?: Record<string, unknown> };
    if (!body || typeof body.kept !== "object" || body.kept === null) return null;
    for (const [device, fleets] of Object.entries(body.kept)) {
      if (Array.isArray(fleets)) for (const f of fleets) if (typeof f === "string") claim(device, f);
    }
  } catch {
    return null;
  }
  return claims;
}

/**
 * Revoke a fleet's anonymous device at the gateway, as the operator's delete of it does: it is taken out of the registry, so its token stops
 * working at once, and its open tunnel is dropped. Only an anonymous device that no other fleet depends on (as a member, as the device that
 * runs it, or as its caller) is: the fleet's owner may not cut off a device that another fleet, or a person, relies on. A device the registry
 * does not list is already revoked; one the registry cannot be read for is not said to be (503).
 */
async function revokeAnonymousDevice(
  env: Env,
  deviceId: string,
  fleetId: string,
  claims?: Map<string, string[]> | null,
): Promise<{ ok: true; already?: true; tunnelDropped: boolean } | { ok: false; status: number; error: string }> {
  let snap: RegistrySnapshot;
  try {
    snap = await freshSnapshot(env);
  } catch {
    return { ok: false, status: 503, error: "the gateway cannot read its device registry right now: the device was not revoked, try again in a moment" };
  }
  if (!snap.map.has(deviceId)) return { ok: true, already: true, tunnelDropped: false };
  if (!snap.anon.has(deviceId)) {
    return { ok: false, status: 409, error: "that device is not an anonymous one: a fleet's owner revokes only the devices that joined it by an invite; the operator removes the others" };
  }
  const known = claims === undefined ? await otherFleetClaims(env, fleetId) : claims;
  if (known === null) return { ok: false, status: 503, error: "the gateway could not look at its other fleets: try again in a moment" };
  if ((known.get(deviceId) ?? []).length > 0) return { ok: false, status: 409, error: "that device is also used by another fleet (as a member, the device that runs it, or its caller): only the operator revokes it" };
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const removed = await reg.fetch(new Request("https://registry/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceId }) })).catch(() => null);
  if (!removed || !removed.ok) return { ok: false, status: 503, error: "the registry did not take the revocation: try again" };
  mapCache = null;
  invalidateDisabledCache();
  await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
  invalidateOAuthRevocationCache();
  return { ok: true, tunnelDropped: await kickDeviceTunnel(env, deviceId) };
}

/** Take a switched-off device out of the running in every fleet it is in. */
async function vacateInFleets(env: Env, deviceId: string): Promise<string[]> {
  if (!env.FLEET) return [];
  const vacated: string[] = [];
  for (const id of await fleetsWithMember(env, deviceId)) {
    const headers = new Headers({ "content-type": "application/json", "x-prime-caller": "admin", "x-prime-fleet": id });
    const stub = env.FLEET.get(env.FLEET.idFromName(id));
    const res = await stub
      .fetch("https://fleet/vacate", { method: "POST", headers, body: JSON.stringify({ deviceId }) })
      .catch(() => null);
    if (res && res.ok) {
      const body = (await res.json().catch(() => ({}))) as { vacated?: boolean };
      if (body.vacated) vacated.push(id);
    }
  }
  return vacated;
}

/**
 * Whether a device holds a tunnel right now.
 *
 * The answer rides in the registry snapshot every request already reads, so
 * this costs nothing: a primary whose tunnel is gone is not a primary anybody
 * can reach, and the fleet should not wait the rest of its lease to say so.
 */
const offlineAt = new Map<string, number>();
async function deviceOnline(env: Env, deviceId: string, since?: number): Promise<boolean> {
  return onlineNow(
    deviceId,
    async () => (await effectiveSnapshot(env)).online,
    async (notBefore) => {
      // A snapshot read a moment ago is as fresh as one read now (unless the device took its place after it).
      if (mapCache && Date.now() - mapCache.at < 250 && (notBefore === undefined || mapCache.at >= notBefore)) return mapCache.snap.online;
      return (await readOrLastGood(env)).online;
    },
    offlineAt,
    MAP_CACHE_TTL_MS,
    Date.now,
    since,
  );
}

/**
 * Tell the fleet what the gateway found of the lease holder's link, so that a holder that stays unreachable loses the lease (after
 * LEASE_LINK_GRACE_MS) with the reason written, and one that is back has its stamp cleared. Says whether the lease was taken, and
 * since when the link has been found down.
 */
async function reportHolderLink(env: Env, fleetId: string, holder: string, online: boolean): Promise<{ vacated: boolean; linkDownSince?: number }> {
  if (!env.FLEET) return { vacated: false };
  const stub = env.FLEET.get(env.FLEET.idFromName(fleetId));
  const headers = new Headers({ "content-type": "application/json", "x-prime-caller": "admin", "x-prime-fleet": fleetId, "x-prime-actor": "gateway" });
  const res = await stub.fetch("https://fleet/lease/link", { method: "POST", headers, body: JSON.stringify({ deviceId: holder, online }) }).catch(() => null);
  if (!res || !res.ok) return { vacated: false };
  const told = (await res.json().catch(() => ({}))) as { vacated?: boolean; linkDownSince?: number };
  return { vacated: told.vacated === true, ...(typeof told.linkDownSince === "number" ? { linkDownSince: told.linkDownSince } : {}) };
}

/** The refusal of a call whose primary is not connected: the first line names the member and says its link is down, and for how long. */
function holderOffline(label: string, primary: string, downSince: number | undefined): Response {
  const seconds = downSince !== undefined ? Math.max(0, Math.round((Date.now() - downSince) / 1000)) : undefined;
  return Response.json(
    {
      error:
        "the fleet's primary " + label + " is not connected: its link to the gateway is down" +
        (seconds !== undefined ? " (for " + seconds + " s)" : "") +
        "; the lease moves to a connected member once it has been down for " + LEASE_LINK_GRACE_MS / 1000 + " s",
      primary,
      linkUp: false,
      ...(downSince !== undefined ? { linkDownSince: downSince } : {}),
      hint: "start or repair that member's connection, or release its place: nothing else can answer until the lease moves",
    },
    { status: 503 },
  );
}

/**
 * The policy the public pages are served under.
 *
 * These pages are documents: they hold no user input and run no code, except
 * the one on /connect. So the default is nothing at all - no frames, no plugins,
 * no base tag, no forms - plus the two sources they actually use: their own
 * inline styles, and the web font. The script, on the page that has one, is
 * named by the hash of its own text, not by `unsafe-inline`.
 */
/**
 * The policy the public pages are served under.
 *
 * These pages are documents with one stylesheet and, on one of them, one script.
 * Neither is allowed by name: each is allowed by the hash of its own text, so a
 * style or a script that was not written here cannot run at all.
 */
const PAGE_CSP_HEAD =
  "default-src 'none'; img-src data:; connect-src https://api.github.com; font-src https://fonts.gstatic.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** sha256 of a piece of text, base64, in the shape a CSP wants it. */
async function cspHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let binary = "";
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return "'sha256-" + btoa(binary) + "'";
}

/** The policy for one page, with its own style and script named by hash. */
let pageCspCache: { html: string; csp: string } | null = null;
async function pageCsp(html: string): Promise<string> {
  if (pageCspCache && pageCspCache.html === html) return pageCspCache.csp;
  const parts: string[] = [];
  const style = /<style>([\s\S]*?)<\/style>/.exec(html);
  parts.push(
    style
      ? "style-src " + (await cspHash(style[1]!)) + " https://fonts.googleapis.com"
      : "style-src https://fonts.googleapis.com",
  );
  const script = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (script) parts.push("script-src " + (await cspHash(script[1]!)));
  const csp = PAGE_CSP_HEAD + "; " + parts.join("; ");
  pageCspCache = { html, csp };
  return csp;
}

/** The headers every public page is served with. */
async function pageHeaders(html: string, cache: string): Promise<Record<string, string>> {
  return {
    "content-type": "text/html; charset=utf-8",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": await pageCsp(html),
    "cache-control": cache,
  };
}

/** The same headers, but the gateway speaking for itself. */
function adminHeaders(headers: Headers): Headers {
  const out = new Headers(headers);
  out.set("x-prime-caller", "admin");
  out.delete("x-prime-device");
  return out;
}

/**
 * The operator's view of the fleets.
 *
 * Each fleet is its own object, so the list of them lives in the registry.
 * For each one the object is asked who is in it and who holds the lease; the
 * registry says which of them are connected.
 */
/** Every device id that some fleet counts as one of its own. */
async function fleetMemberIds(env: Env): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!env.FLEET) return ids;
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const listed = await reg.fetch("https://registry/fleets").catch(() => null);
  const fleetIds = listed ? (((await listed.json()) as { fleets?: string[] }).fleets ?? []) : [];
  await Promise.all(
    fleetIds.map(async (fleetId) => {
      const headers = new Headers();
      headers.set("x-prime-caller", "admin");
      headers.set("x-prime-fleet", fleetId);
      const stub = env.FLEET!.get(env.FLEET!.idFromName(fleetId));
      const roster = await stub.fetch("https://fleet/members", { method: "GET", headers }).catch(() => null);
      if (!roster || !roster.ok) return;
      const body = (await roster.json().catch(() => ({}))) as { members?: Array<{ deviceId?: string }> };
      for (const member of body.members ?? []) ids.add(String(member.deviceId ?? ""));
    }),
  );
  return ids;
}

/**
 * The anonymous devices that belong to nobody.
 *
 * A space joins a fleet as an anonymous device, so it would otherwise be listed
 * twice: once under the fleet that owns it, and once here, where it looks like a
 * stray. The fleet is where it belongs - this list is for the ones that belong
 * to no fleet at all. The id is used to decide that and never leaves the server;
 * the row still goes to the page by its opaque ref.
 */
async function adminAnon(env: Env, reg: DurableObjectStub): Promise<Response> {
  const [listed, inFleet] = await Promise.all([reg.fetch("https://registry/anon/list"), fleetMemberIds(env)]);
  if (!listed.ok) return listed;
  const body = (await listed.json()) as { devices?: Array<{ id?: string }> };
  // The totals stay as they are: a space is a device, whether or not it is in a
  // fleet. Only the list of stray devices changes.
  const devices = (body.devices ?? [])
    .filter((device) => !device.id || !inFleet.has(device.id))
    .map(({ id: _id, ...rest }) => rest);
  return Response.json({ ...body, devices });
}

async function adminFleets(env: Env): Promise<Response> {
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const listed = await reg.fetch("https://registry/fleets").catch(() => null);
  const ids = listed ? (((await listed.json()) as { fleets?: string[] }).fleets ?? []) : [];
  // Which devices are connected: the registry knows, and the admin list
  // already shows it.
  const full = await reg.fetch("https://registry/full").catch(() => null);
  const devices = full ? (((await full.json()) as { devices?: Array<{ deviceId?: string; online?: boolean }> }).devices ?? []) : [];
  const known = new Set(devices.map((d) => String(d.deviceId ?? "")));
  // The members of a fleet are often anonymous devices, and the device list
  // leaves those out. The registry says which of them are connected.
  const live = await reg.fetch("https://registry/online").catch(() => null);
  const liveBody = live ? ((await live.json()) as { online?: string[]; disabled?: string[] }) : {};
  const online = new Set(liveBody.online ?? []);
  const off = new Set(liveBody.disabled ?? []);
  const snapshot = await effectiveSnapshot(env);
  const fleets: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    if (!env.FLEET) break;
    const stub = env.FLEET.get(env.FLEET.idFromName(id));
    const headers = new Headers({ "content-type": "application/json" });
    headers.set("x-prime-caller", "admin");
    headers.set("x-prime-fleet", id);
    const info = await stub.fetch("https://fleet/reap", { method: "POST", headers }).catch(() => null);
    if (!info || !info.ok) continue;
    const body = (await info.json()) as { members?: string[]; lastActivity?: number; rosterSigned?: boolean; fences?: unknown[]; pendingRemoves?: unknown[]; meta?: { label?: string; disabled?: boolean } };
    // The registry's copy of "paused" is only a copy: put it right if it fell behind.
    if ((body.meta?.disabled === true) !== snapshot.paused.has(id)) void setFleetPaused(env, id, body.meta?.disabled === true);
    const roster = await stub.fetch("https://fleet/members", { method: "GET", headers }).catch(() => null);
    const rosterBody = roster && roster.ok ? ((await roster.json()) as { members?: Array<Record<string, unknown>> }) : {};
    const primary = await stub.fetch("https://fleet/primary", { method: "GET", headers: adminHeaders(headers) }).catch(() => null);
    const primaryBody = primary && primary.ok ? ((await primary.json()) as { primary?: string | null }) : {};
    // The spaces that asked to join and are waiting for the operator.
    const waiting = await stub.fetch("https://fleet/pending", { method: "GET", headers }).catch(() => null);
    const waitingBody = waiting && waiting.ok ? ((await waiting.json()) as { pending?: Array<Record<string, unknown>> }) : {};
    const pending = await Promise.all(
      (waitingBody.pending ?? []).map(async (p) => ({
        deviceId: String(p.deviceId ?? ""),
        label: typeof p.label === "string" ? p.label : undefined,
        requestedAt: typeof p.requestedAt === "number" ? p.requestedAt : 0,
        online: online.has(String(p.deviceId ?? "")),
        // A member that asks to have another key: the fingerprint of the key it offers, to compare with
        // what the member's own machine prints, which the operator approves or declines.
        ...(p.keyChange === true ? { keyChange: true, ...(typeof p.pubkey === "string" && p.pubkey ? { key: await keyFingerprintLong(p.pubkey) } : {}) } : {}),
      })),
    );
    const members = await Promise.all(
      (rosterBody.members ?? []).map(async (m) => ({
        deviceId: String(m.deviceId ?? ""),
        role: String(m.role ?? "member"),
        label: typeof m.label === "string" ? m.label : undefined,
        addedAt: typeof m.addedAt === "number" ? m.addedAt : 0,
        online: online.has(String(m.deviceId ?? "")),
        disabled: off.has(String(m.deviceId ?? "")),
        known: known.has(String(m.deviceId ?? "")),
        // The key snapshots are sealed for, as a fingerprint: a gateway that swapped a member's key for
        // its own keeps the device and changes only this, so it is where the operator can see it.
        ...(typeof m.pubkey === "string" && m.pubkey ? { key: await keyFingerprintLong(m.pubkey) } : {}),
        // How far the member says it has got. Informational: nothing in the gateway decides on `fetched`.
        ...(typeof m.applied === "number" ? { applied: m.applied } : {}),
        ...(typeof m.fetched === "number" ? { fetched: m.fetched } : {}),
      })),
    );
    fleets.push({
      fleet: id,
      label: body.meta?.label ?? "",
      disabled: body.meta?.disabled === true,
      // The members are what an owner-signed chain says: they are admitted and removed with the owner key, not here.
      rosterSigned: body.rosterSigned === true,
      // Removals that wait for the owner key: members fenced (until the fence lapses), and members that left and are still in the chain.
      fences: Array.isArray(body.fences) ? body.fences : [],
      pendingRemoves: Array.isArray(body.pendingRemoves) ? body.pendingRemoves : [],
      // Which token this fleet answers to as a device, if the operator set
      // one: a fingerprint, never the token.
      buddy: await buddyFingerprint(snapshot.buddies.get(id)),
      members,
      memberCount: members.length,
      primary: primaryBody.primary ?? null,
      pending,
      lastActivity: body.lastActivity ?? 0,
    });
  }
  return Response.json({ fleets });
}

/**
 * An action on a fleet, made by the operator.
 *
 * The operator acts for the fleet: the gateway passes itself as the caller,
 * so an operator can admit a member or clear a fleet away.
 */
/**
 * Tell the registry whether a fleet is paused.
 *
 * Best effort on purpose: the fleet object is the authority and still refuses a
 * paused fleet's calls by itself, so a missed write costs a woken object, not a
 * wrong answer. The operator's list heals a registry that fell behind.
 */
async function setFleetPaused(env: Env, fleetId: string, paused: boolean): Promise<void> {
  try {
    const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
    await reg.fetch("https://registry/fleet-paused?id=" + encodeURIComponent(fleetId) + "&paused=" + (paused ? "1" : "0"), { method: "POST" });
    mapCache = null;
  } catch {}
}

const INTERNAL_HEADERS = [
  "x-prime-actor",
  "x-prime-caller",
  "x-prime-fleet",
  "x-prime-oauth-token",
  "x-prime-e2ee",
];

async function adminFleetAction(env: Env, fleetId: string, step: string, body: Record<string, unknown>, actor?: string): Promise<Response> {
  if (!env.FLEET) return Response.json({ error: "fleets are not enabled on this gateway" }, { status: 503 });
  const stub = env.FLEET.get(env.FLEET.idFromName(fleetId));
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("x-prime-caller", "admin");
  headers.set("x-prime-fleet", fleetId);
  if (actor) headers.set("x-prime-actor", actor);
  const path = step === "delete" ? "delete" : step;
  const res = await stub.fetch("https://fleet/" + path, { method: "POST", headers, body: JSON.stringify(body) });
  const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    return Response.json(
      { error: String(answer.error ?? "the fleet refused"), ...(typeof answer.hint === "string" ? { hint: answer.hint } : {}), ...(answer.rosterSigned === true ? { rosterSigned: true } : {}) },
      { status: res.status },
    );
  }
  return Response.json(answer);
}

async function authorizeDevice(
  deviceId: string,
  request: Request,
  url: URL,
  cfg: GatewayConfig,
  env: Env,
  // A sandbox ticket for this device that the caller has already verified: it
  // stands in for the token, which a browser WebSocket cannot send.
  ticketVerified = false,
  // An OAuth 2.1 access token already verified by the entry: it authorizes this
  // device call in place of the legacy device token.
  oauth?: OAuthClaims,
): Promise<DeviceAuth> {
  // Without the pepper no token can be checked, so none is accepted - and the
  // refusal says why, instead of passing for an open gateway or a wrong token.
  // OAuth access tokens use their own ES256 signing key, not the token pepper.
  if (!oauth && pepperFrom(env) === null) return { denied: pepperMissingResponse(), anonymous: false };
  let snap = await effectiveSnapshot(env);
  if (!snap.map.has(deviceId)) {
    if (!oauth) {
      // An id the cache does not know is read again from the registry, in case it was made a moment ago
      // elsewhere (see resolveSnapshot). A caller that is making ids up would cost a registry read for
      // each, so each address is held to a few of them a minute. Only where an unknown id is always refused
      // (the registry has devices): a gateway with none is open, and every id is unknown there. A caller
      // that presents the one shared device token is exempt too: none of the devices of a gateway that
      // uses it is in the registry.
      const given = extractDeviceToken(request, url);
      const shared = !!cfg.deviceToken && !!given && timingSafeEq(given, cfg.deviceToken);
      if (!shared && hasNonVirtualDevice(snap, env)) {
        const limited = await limitAsk(env, "unknown-device", request);
        if (limited) return { denied: limited, anonymous: false };
      }
    }
    snap = await resolveSnapshot(env, deviceId);
  }
  const anonymous = snap.anon.has(deviceId);
  if (hasNonVirtualDevice(snap, env) && !snap.map.has(deviceId)) {
    return { denied: oauth ? unauthorizedForDevice(url, deviceId) : unauthorized(), anonymous };
  }
  if (oauth) {
    if (!oauthClaimsAllowDevice(oauth, deviceId, url.origin)) return { denied: unauthorizedForDevice(url, deviceId), anonymous: false };
    if (snap.disabled.has(deviceId)) {
      return { denied: Response.json({ error: "device disabled" }, { status: 403 }), anonymous, oauth };
    }
    return { denied: null, anonymous, oauth };
  }
  // Locked after too many wrong codes: that address is refused, the right code included, or the lock
  // would not stop it guessing. Only that address: another one, with the right code, is let in, so a
  // stranger's wrong codes cannot shut the member out. (A device with a six-character code can also be
  // locked against every address at once: see the registry.) The answer says how long is left.
  if (anonymous) {
    const until = Math.max(
      snap.locked.get(anonLockKey(deviceId, clientIp(request))) ?? 0,
      snap.locked.get(anonDeviceLockKey(deviceId)) ?? 0,
    );
    if (until > Date.now()) {
      const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
      return {
        denied: Response.json({ error: "too many failed attempts; try again later" }, { status: 429, headers: { "retry-after": String(seconds) } }),
        anonymous,
      };
    }
  }
  // The registry holds a verifier; the one shared DEVICE_TOKEN is an env secret
  // and compares as it is. `presented` is the caller's credential in the same
  // form as `expected`, for the Durable Object's own check on the upgrade.
  const stored = snap.map.get(deviceId);
  const expected = stored ?? cfg.deviceToken;
  const given = extractDeviceToken(request, url);
  let presented: string | undefined = given ?? undefined;
  if (expected !== undefined) {
    let match: boolean;
    if (stored !== undefined) {
      match = ticketVerified || (await tokenVerifies(env, "device", given, stored));
      // A device that was made again keeps the code it had for a day, so that what holds it can be given
      // the new one. It is the same device: the Durable Object is shown the current credential.
      const before = anonymous ? snap.previous.get(deviceId) : undefined;
      if (!match && before !== undefined) match = await tokenVerifies(env, "device", given, before);
      presented = match ? stored : undefined;
    } else {
      match = !!given && timingSafeEq(given, expected);
    }
    if (!match) {
      if (anonymous) {
        try {
          const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
          const r = await reg.fetch("https://registry/anon/fail?id=" + encodeURIComponent(deviceId) + "&ip=" + encodeURIComponent(clientIp(request)), { method: "POST" });
          const j = (await r.json()) as { locked?: boolean };
          if (j.locked) mapCache = null; // pick the lock up on the next request
        } catch {}
      }
      return { denied: unauthorizedForDevice(url, deviceId), expected, anonymous };
    }
  }
  // Read from the snapshot the credential was checked against: one ask.
  if (snap.disabled.has(deviceId)) {
    return { denied: Response.json({ error: "device disabled" }, { status: 403 }), expected, anonymous };
  }
  return { denied: null, expected, presented, anonymous };
}



/** Ask the registry to make an anonymous device's code again, and answer with what the device is to be given. */
async function rotateAnonymous(
  env: Env,
  url: URL,
  deviceId: string,
  ask: { proposed?: unknown; presented?: string; operator?: boolean; revoke_previous?: boolean; actor?: string },
): Promise<Response> {
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  const made = await reg.fetch(
    new Request("https://registry/anon/rotate?id=" + encodeURIComponent(deviceId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ask),
    }),
  );
  if (!made.ok) {
    // The registry's refusal is the answer, without the headers it had.
    return Response.json(await made.json().catch(() => ({ error: "refused" })), { status: made.status });
  }
  const { token, previousValidMs, repeated } = (await made.json()) as { token: string; previousValidMs: number; repeated?: boolean };
  mapCache = null;
  if (ask.revoke_previous === true) {
    await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
    invalidateOAuthRevocationCache();
  }
  const wsScheme = url.protocol === "https:" ? "wss:" : "ws:";
  return Response.json(
    {
      deviceId,
      token,
      connect_url: url.origin + "/device/" + encodeURIComponent(deviceId) + "?token=" + encodeURIComponent(token),
      ws_url: wsScheme + "//" + url.host + "/device/ws/" + encodeURIComponent(deviceId),
      anonymous: true,
      previous_valid_ms: previousValidMs,
      ...(repeated ? { repeated: true } : {}),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/** The per-isolate limit on everything else: null when the request may go on, else the 429 that says when to come back. */
function generalLimit(cfg: ReturnType<typeof loadConfig>, request: Request): Response | null {
  const verdict = getLimiter(cfg).check(clientKey(request));
  if (verdict.ok) return null;
  return Response.json(
    { error: "rate limited" },
    { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))) } },
  );
}

function getLimiter(cfg: ReturnType<typeof loadConfig>): RateLimiter {
  if (!rateLimiter || limiterWindowMs !== cfg.rateWindowMs || limiterMax !== cfg.rateMax) {
    if (rateLimiter) rateLimiter.stop();
    rateLimiter = new RateLimiter(cfg.rateWindowMs, cfg.rateMax);
    limiterWindowMs = cfg.rateWindowMs;
    limiterMax = cfg.rateMax;
  }
  return rateLimiter;
}

/** Admin and fleet calls have their own budget, so slow or refused credential checks cannot drain the relay budget. */
const scopedLimiters: Record<string, { limiter: RateLimiter; max: number; windowMs: number }> = {};
function scopedLimit(kind: "admin" | "fleet", cfg: ReturnType<typeof loadConfig>, env: Env, request: Request): Response | null {
  const max = Math.max(1, Number(kind === "admin" ? env.ADMIN_RATE_MAX : env.FLEET_RATE_MAX) || 600);
  const windowMs = cfg.rateWindowMs;
  let slot = scopedLimiters[kind];
  if (!slot || slot.max !== max || slot.windowMs !== windowMs) {
    slot?.limiter.stop();
    slot = { limiter: new RateLimiter(windowMs, max), max, windowMs };
    scopedLimiters[kind] = slot;
  }
  const verdict = slot.limiter.check(clientKey(request));
  if (verdict.ok) return null;
  return Response.json(
    { error: "rate limited" },
    { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))) } },
  );
}

// Shared authorization for the relay endpoints (POST /mcp, GET /sse, POST
// /messages). Every relay request must pass the same gates: gateway token,
// rate limit, valid deviceId, device credential, disabled + virtual checks.
// Returns null when authorized, else an error Response. The caller then forwards
// to the DeviceDO (which re-checks / records the client for defense in depth).
async function authorizeRelay(
  deviceId: string,
  request: Request,
  url: URL,
  cfg: GatewayConfig,
  env: Env,
): Promise<Response | null> {
  // Count before checking an OAuth bearer: verifying a JWT (and asking the registry about revocation)
  // is work a caller that proved nothing must not be able to repeat uncounted.
  const rateLimited = generalLimit(cfg, request);
  if (rateLimited) return rateLimited;
  const oauthCall = validDeviceId(deviceId) ? await oauthCaller(request, env, url) : null;
  const oauth = oauthForDevice(oauthCall, deviceId, url.origin);
  if (oauthCall && !oauth) return unauthorizedForDevice(url, deviceId);
  if (!oauth && cfg.gatewayToken) {
    const t = extractToken(request, url, "auth");
    if (!t || !timingSafeEq(t, cfg.gatewayToken)) return unauthorizedForDevice(url, validDeviceId(deviceId) ? deviceId : undefined);
  }
  if (!validDeviceId(deviceId)) {
    return Response.json({ error: "invalid deviceId" }, { status: 400 });
  }
  const auth = await authorizeDevice(deviceId, request, url, cfg, env, false, oauth?.claims);
  if (auth.denied) return auth.denied;
  if (auth.anonymous) anonymousRequests.add(request);
  if (oauth) oauthRequests.set(request, oauth);
  if (virtualDeviceIds(env).has(deviceId)) {
    // Virtual devices are in-process only (handleCloudMcp) - there is no tunnel
    // to stream over, so SSE cannot serve them (same as the WS upgrade).
    return Response.json({ error: "virtual device has no tunnel" }, { status: 400 });
  }
  return null;
}

/** Read a small JSON object for an admin action, without letting the body grow past the cap. */
async function readAdminJson(request: Request, max = 64 * 1024): Promise<Record<string, unknown> | Response> {
  const text = await readBoundedText(request, max);
  if (text instanceof Response) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ error: "invalid json" }, { status: 400 });
    return parsed as Record<string, unknown>;
  } catch {
    return Response.json({ error: "invalid json" }, { status: 400 });
  }
}

/** A 302 to another path on this host, keeping the query string. */
function redirectTo(url: URL, pathname: string): Response {
  const to = new URL(url);
  to.pathname = pathname;
  return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store" } });
}

const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    // The headers by which the Worker tells a Durable Object who is acting are the Worker's alone to set: one a
    // client sends is dropped here, so that no route can pass it on.
    if (INTERNAL_HEADERS.some((h) => request.headers.has(h))) {
      const headers = new Headers(request.headers);
      for (const h of INTERNAL_HEADERS) headers.delete(h);
      request = new Request(request, { headers });
    }
    const cfg = loadConfig(env);
    const url = new URL(request.url);
    // What the gateway is being asked for, for the monthly cost of it.
    noteGatewayRequest(env);

    // ---- Blocked addresses ----
    // A blocked address reaches nothing: not the MCP relay, not a tunnel, not
    // the file API. /admin is exempt on purpose - it is already gated by
    // Cloudflare Access, and blocking the operator's own address there would
    // leave no way to unblock it.
    if (!url.pathname.startsWith("/admin")) {
      const blockKey = ipBlockKey(clientIp(request));
      if (blockKey && (await effectiveBlockedSet(env)).has(blockKey)) {
        return Response.json({ error: "blocked", code: "blocked" }, { status: 403, headers: { "cache-control": "no-store" } });
      }
    }

    // ---- OAuth 2.1 broker (metadata, DCR, authorize, token, JWKS) ----
    const oauthResponse = await handleOAuth(request, env, url, cfg);
    if (oauthResponse) return oauthResponse;

    // ---- One canonical URL per page ----
    // "/files/", "/mcp/" and "/mcp/{device}/" used to answer 404/405 with no
    // page at all - easy to land on by typing or pasting a trailing slash.
    // Redirect them to the canonical path (308 keeps a POST a POST).
    // Only reads: a POST to /mcp/ is an MCP client's mistake and keeps its
    // existing answer ("invalid deviceId"), not a redirect.
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname.length > 1 && url.pathname.endsWith("/")) {
      const to = new URL(url);
      to.pathname = url.pathname.replace(/\/+$/, "") || "/";
      return new Response(null, { status: 308, headers: { location: to.toString(), "cache-control": "no-store" } });
    }

    // ---- Front page ----
    if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/" || url.pathname === "/index.html")) {
      return new Response(request.method === "HEAD" ? null : HOME_HTML, {
        headers: await pageHeaders(HOME_HTML, "public, max-age=300"),
      });
    }

    // ---- Anonymous device: make its code again ----
    // A device made when codes were six characters holds a code that can be guessed online by enough
    // addresses. It proves it holds that code and proposes a new 25-character one of its own making (so a
    // call whose answer was lost can be repeated); the old code goes on working for a day (the registry),
    // so that the space and the agent that hold it can be given the new one without a gap. Only the code
    // the device has now may ask: the one it replaced may only repeat a call that already succeeded.
    if (url.pathname === "/api/devices/anonymous/rotate") {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      if (cfg.gatewayToken) {
        const t = extractToken(request, url, "auth");
        if (!t || !timingSafeEq(t, cfg.gatewayToken)) return unauthorized();
      }
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;
      const deviceId = request.headers.get("x-prime-device") ?? "";
      if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const bodyText = await readBoundedText(request, 4096);
      if (bodyText instanceof Response) return bodyText;
      let proposed: unknown;
      try {
        const parsed: unknown = JSON.parse(bodyText || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ error: "invalid json" }, { status: 400 });
        proposed = (parsed as { proposed?: unknown }).proposed;
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const auth = await authorizeDevice(deviceId, request, url, cfg, env);
      if (auth.denied) return auth.denied;
      if (!auth.anonymous) return Response.json({ error: "only an anonymous device's code can be made again" }, { status: 400 });
      return rotateAnonymous(env, url, deviceId, { proposed, presented: extractDeviceToken(request, url) ?? "" });
    }

    // The operator's: no code of the device is needed, and a lock on the device does not hold it up. It
    // also clears the locks, so the new code is usable at once. FLEET_OPERATOR_TOKEN is the credential
    // (the gateway token is every client's, and is not an authority over devices).
    const operatorRotate = /^\/api\/devices\/anonymous\/([A-Za-z0-9_-]{1,64})\/rotate$/.exec(url.pathname);
    if (operatorRotate) {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;
      const operator = await operatorCredential(cfg, env, request, url);
      if (operator.kind === "refused") return operator.response;
      if (operator.kind === "none") {
        return Response.json({ error: "only the operator may make a device's code again this way" }, { status: 403 });
      }
      const deviceId = decodeURIComponent(operatorRotate[1]!);
      if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const bodyText = await readBoundedText(request, 4096);
      if (bodyText instanceof Response) return bodyText;
      let parsed: { proposed?: unknown; revoke_previous?: unknown };
      try {
        const value: unknown = JSON.parse(bodyText || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) return Response.json({ error: "invalid json" }, { status: 400 });
        parsed = value as { proposed?: unknown; revoke_previous?: unknown };
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      return rotateAnonymous(env, url, deviceId, { proposed: parsed.proposed, operator: true, revoke_previous: parsed.revoke_previous === true, ...(operator.kind === "access" ? { actor: operator.actor } : {}) });
    }

    // ---- Anonymous device registration ----
    // A client that has no registered device asks for one here: the gateway
    // picks an unused id and a 25-character code. Limits (per-IP creations, the
    // device cap) are enforced in the RegistryDO, so they hold across isolates.
    if (url.pathname === "/api/devices/anonymous") {
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
      if (cfg.gatewayToken) {
        const t = extractToken(request, url, "auth");
        if (!t || !timingSafeEq(t, cfg.gatewayToken)) return unauthorized();
      }
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;
      // A space that is about to join a fleet is a first-class device, not a
      // throwaway one, so the limit on how many anonymous devices one
      // address may make does not apply to it. The invite code is the proof:
      // it is single-use, it expires, and the fleet has its own limits.
      let exempt = false;
      // The body is a fleet and a code at most: more than that is not read.
      const asked = await readBoundedText(request, INVITE_CHECK_BODY_MAX);
      if (asked instanceof Response) return asked;
      try {
        const wanted = (() => {
          try {
            return JSON.parse(asked) as { fleet?: unknown; code?: unknown; invite?: unknown; proof?: unknown; ts?: unknown };
          } catch {
            return {} as { fleet?: unknown; code?: unknown; invite?: unknown; proof?: unknown; ts?: unknown };
          }
        })();
        const fleet = typeof wanted.fleet === "string" ? wanted.fleet : "";
        const code = typeof wanted.code === "string" ? wanted.code : "";
        // A code of the new form never reaches the gateway: the joiner proves it holds the invite key (`invite` is its public half,
        // `proof` a signature of it over the fleet and the time, see fleet-invite.ts) and the fleet checks the proof and the invite.
        const inviteKey = typeof wanted.invite === "string" ? wanted.invite : "";
        const proof = typeof wanted.proof === "string" ? wanted.proof : "";
        if (fleet && (code || (inviteKey && proof)) && env.FLEET && /^[a-z0-9][a-z0-9-]{0,31}$/.test(fleet)) {
          // This asks a fleet whether a code is good, so it is held to a few a minute for an address.
          const probeLimited = await limitAsk(env, "invite-check", request);
          if (probeLimited) return probeLimited;
          const stub = env.FLEET.get(env.FLEET.idFromName(fleet));
          const headers = new Headers({ "content-type": "application/json" });
          headers.set("x-prime-caller", "admin");
          // Said, so that an object this wakes knows whose it is (the log's files are named by it).
          headers.set("x-prime-fleet", fleet);
          const checked = await stub.fetch("https://fleet/invite-check", {
            method: "POST",
            headers,
            body: JSON.stringify(inviteKey && proof ? { invite: inviteKey, proof, ts: wanted.ts } : { code }),
          });
          exempt = checked.ok;
        }
      } catch {}
      const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
      const created = await reg.fetch("https://registry/anon/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ip: clientKey(request), exempt }),
      });
      if (created.status !== 201) return created;
      const { deviceId, token } = (await created.json()) as { deviceId: string; token: string };
      mapCache = null;
      const wsScheme = url.protocol === "https:" ? "wss:" : "ws:";
      return Response.json(
        {
          deviceId,
          token,
          connect_url: url.origin + "/device/" + encodeURIComponent(deviceId) + "?token=" + encodeURIComponent(token),
          ws_url: wsScheme + "//" + url.host + "/device/ws/" + encodeURIComponent(deviceId),
          anonymous: true,
          rate_limit: { max: anonConfig(env).rateMax, window_ms: cfg.rateWindowMs },
        },
        { status: 201, headers: { "cache-control": "no-store" } },
      );
    }

    // ---- Fleets ----
    // Membership and bootstrap. The Worker proves the credential here; the
    // Durable Object only ever sees an identity this Worker established.
    // ---- Fleets ----
    // A fleet costs the gateway money to run: the agents keep the objects awake
    // and the relays keep the requests coming. The budget is a monthly ceiling
    // the operator sets, and the fleets stop at it.
    if (url.pathname.startsWith("/fleets/") || url.pathname.startsWith("/api/fleets/") || url.pathname === "/fleets") {
      // Count every fleet request before Access/credential verification and the registry cache read.
      const fleetLimited = scopedLimit("fleet", cfg, env, request);
      if (fleetLimited) return fleetLimited;
      const budget = await fleetBudgetSpent(env);
      if (budget.over && !url.pathname.startsWith("/admin/")) {
        return Response.json(
          {
            error: "the gateway's monthly fleet budget is spent",
            code: "payment-required",
            spent_usd: budget.spentUsd,
            budget_usd: budget.budgetUsd,
            hint: "raise FLEET_MONTHLY_BUDGET_USD, or wait for the month to turn over",
          },
          { status: 402 },
        );
      }
      if (url.pathname === "/fleets") {
        // The fleets that exist, for the operator: the list lives in the
        // registry, because the fleet objects cannot be enumerated.
        if (request.method !== "GET") return Response.json({ error: "fleet id required" }, { status: 400 });
        const operator = await operatorCredential(cfg, env, request, url);
        if (operator.kind === "refused") return operator.response;
        if (operator.kind === "none") return Response.json({ error: "only the operator may list the fleets" }, { status: 403 });
        const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
        return reg.fetch("https://registry/fleets");
      }
      const fleetResponse = await handleFleetRoutes({
        request,
        env,
        url,
        cfg,
        unauthorized,
        authorizeDevice: async (deviceId) => {
          const auth = await authorizeDevice(deviceId, request, url, cfg, env);
          return auth.denied ? { ok: false as const, response: auth.denied } : { ok: true as const };
        },
        authorizeFleetToken: async (fleetId) => {
          // The token the fleet answers to under its own name, checked as the entry route checks it. A wrong one is held to the few
          // guesses an address gets at an unknown device a minute, and a fleet with no token (or none that exists) is answered the
          // same way, so that the limit does not say which fleets have one.
          if (pepperFrom(env) === null) return { ok: false as const, response: pepperMissingResponse() };
          const buddy = await fleetBuddyToken(env, fleetId);
          if (buddy && (await tokenMatches(env, request, url, buddy))) return { ok: true as const };
          return { ok: false as const, response: (await limitAsk(env, "unknown-device", request)) ?? unauthorized() };
        },
        deviceOnline: (deviceId: string, since?: number) => deviceOnline(env, deviceId, since),
        revokeAnonymous: (deviceId: string, fleetId: string, claims?: Map<string, string[]> | null) => revokeAnonymousDevice(env, deviceId, fleetId, claims),
        otherFleetClaims: (fleetId: string) => otherFleetClaims(env, fleetId),
        fleetPaused: async (fleetId: string) => (await effectiveSnapshot(env)).paused.has(fleetId),
        fleetRollCall: async (fleetId: string) => (await effectiveSnapshot(env)).rollCall.get(fleetId) ?? 0,
        registryChanged: invalidateBlockedCache,
      });
      if (fleetResponse) return fleetResponse;
    }

    // ---- Temporary files (REST API + pages) ----
    // Handled before the device routing because /files and /api/files are
    // self-contained: they authenticate with device Basic auth, not the gateway
    // token, and never touch a tunnel.
    const filesResponse = await handleFiles({
      request,
      env,
      url,
      cfg,
      limiter: getLimiter(cfg),
    });
    if (filesResponse) return filesResponse;

    // ---- Mail: the device's own inbox and outbox (REST; see src/mail-routes.ts) ----
    const mailResponse = await handleMail({ request, env, url, limiter: getLimiter(cfg) });
    if (mailResponse) return mailResponse;

    // ---- Admin: only for someone Cloudflare Access let through ----
    // The Access application at the edge is the first gate; this is the second.
    // ADMIN_ACCESS=enforce (default) refuses everything without a valid Access
    // JWT, so deleting or breaking the Access app closes the admin instead of
    // exposing it. "warn" allows with a log line (used while rolling this out),
    // "off" disables the check (local development and tests).
    // The page's own calls carry its origin. A request that a browser says came from another site (Origin, or
    // Sec-Fetch-Site) is refused before anything else, whatever the Access mode: the Access cookie rides along on
    // such a request, so a page elsewhere could otherwise act as whoever is signed in. A request that carries
    // neither header (a browser always sends one) is a script's, and is let through.
    if (url.pathname.startsWith("/admin/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const origin = request.headers.get("origin");
      const site = request.headers.get("sec-fetch-site");
      // A form on another site can only send these three types, and sends one even with nothing in it; the page
      // itself sends JSON, or nothing when it has no body.
      const formType = /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\b/i.test(request.headers.get("content-type") ?? "");
      if (formType || (origin !== null && origin !== url.origin) || (site !== null && site !== "same-origin" && site !== "none")) {
        return Response.json({ error: "cross-site request refused" }, { status: 403, headers: { "cache-control": "no-store" } });
      }
    }
    let adminActor: string | undefined; // who Access says is acting, for the fleet's record
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/api/")) {
      // Count before verifying an Access assertion (RSA verification is not free for forged tokens).
      const adminLimited = scopedLimit("admin", cfg, env, request);
      if (adminLimited) return adminLimited;
      // Admin calls may rotate, disable, delete or revoke OAuth clients/devices: do not let a cached
      // "not revoked" answer from this isolate outlive the change the next admin call makes.
      invalidateOAuthRevocationCache();
      const mode = (env.ADMIN_ACCESS ?? "enforce").trim().toLowerCase();
      if (mode !== "off") {
        const team = (env.ACCESS_TEAM_DOMAIN ?? "").trim();
        const aud = (env.ACCESS_AUD ?? "").trim();
        let verdict: { ok: boolean; reason?: string; email?: string; commonName?: string };
        if (!team || !aud) verdict = { ok: false, reason: "ACCESS_TEAM_DOMAIN / ACCESS_AUD are not configured" };
        else verdict = await verifyAccessJwt(request, { team, aud });
        // Only the listed identities operate, when FLEET_OPERATOR_EMAILS lists any.
        if (verdict.ok && !emailAllowed(cfg.fleetOperatorEmails, verdict.email)) verdict = { ok: false, reason: "this identity may not operate here" };
        // An identity with no name could not be recorded: a person's email or a service token's name is needed.
        if (verdict.ok && !actorOf(verdict)) verdict = { ok: false, reason: "the Access token names no one" };
        if (verdict.ok) adminActor = actorOf(verdict);
        if (!verdict.ok) {
          if (mode === "warn") {
            console.warn("admin: Access check failed (" + verdict.reason + ") - allowed because ADMIN_ACCESS=warn");
          } else {
            return Response.json(
              {
                error: "admin requires Cloudflare Access",
                reason: verdict.reason,
                hint: "This page and its API only answer requests Cloudflare Access has authenticated. Configure ACCESS_TEAM_DOMAIN and ACCESS_AUD for this Worker, or set ADMIN_ACCESS=off for local development.",
              },
              { status: 403, headers: { "cache-control": "no-store" } },
            );
          }
        }
      }
    }

    // ---- Admin UI ----
    // The page itself is gated by Cloudflare Access at the edge (policies:
    // allow the admin email + @tuanm.dev); the API below additionally requires
    // the admin token (defense in depth, also works for local dev).
    if (request.method === "GET" && url.pathname === "/admin") {
      return new Response(ADMIN_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'; base-uri 'none'",
        },
      });
    }

    // ---- Admin API (device registry) ----
    // Auth is delegated to Cloudflare Access at the edge (the Access app is
    // scoped to /admin*, so every request here already passed the policy
    // check). No worker-level admin token is required - the UI is the only
    // consumer and it lives behind the same Access app.
    if (url.pathname.startsWith("/admin/api/")) {
      const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));

      // ---- mail: the temporary mailboxes only the operator reads (src/mail-admin.ts) ----
      const mailAdmin = await handleMailAdmin({ request, env, url });
      if (mailAdmin) return mailAdmin;

      // ---- blocked addresses ----
      if (url.pathname === "/admin/api/blocked") {
        if (request.method === "GET") return reg.fetch("https://registry/blocked");
        const blockBody = await readAdminJson(request, 8192);
        if (blockBody instanceof Response) return blockBody;
        const ip = typeof blockBody.ip === "string" ? blockBody.ip : "";
        const blockIt = blockBody.blocked !== false;
        invalidateBlockedCache();
        return reg.fetch(new Request("https://registry/blocked", {
          method: blockIt ? "POST" : "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ip }),
        }));
      }

      // ---- anonymous devices, by opaque ref ----
      // The admin can see and act on them but never sees their id or code: the
      // ref is resolved to the real device here, server-side.
      if (request.method === "GET" && url.pathname === "/admin/api/anonymous") {
        return adminAnon(env, reg);
      }
      // Where an anonymous device's tunnel comes from (the admin's View dialog).
      const anonOriginRoute = /^\/admin\/api\/anonymous\/([a-f0-9]{24})\/origin$/.exec(url.pathname);
      if (anonOriginRoute && request.method === "GET") {
        const resolved = await reg.fetch("https://registry/anon/resolve?ref=" + anonOriginRoute[1]);
        if (!resolved.ok) return Response.json({ error: "not found" }, { status: 404 });
        const { deviceId } = (await resolved.json()) as { deviceId: string };
        return originFor(env, env.DEVICES.get(env.DEVICES.idFromName(deviceId)));
      }
      const anonRoute = /^\/admin\/api\/anonymous\/([a-f0-9]{24})(\/(state|clients|tools|rotate))?$/.exec(url.pathname);
      if (anonRoute) {
        const resolved = await reg.fetch("https://registry/anon/resolve?ref=" + anonRoute[1]);
        if (!resolved.ok) return Response.json({ error: "not found" }, { status: 404 });
        const { deviceId } = (await resolved.json()) as { deviceId: string };
        const action = anonRoute[3] || "";
        if (request.method === "DELETE" && action === "") {
          mapCache = null;
          invalidateDisabledCache();
          await reg.fetch(new Request("https://registry/remove", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId }),
          }));
          await kickDeviceTunnel(env, deviceId);
          await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
          return Response.json({ ok: true });
        }
        if (request.method === "POST" && action === "state") {
          const text = await readBoundedText(request, 8192);
          if (text instanceof Response) return text;
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return Response.json({ error: "invalid json" }, { status: 400 });
          }
          const disabled = !!(body as { disabled?: unknown })?.disabled;
          mapCache = null;
          invalidateDisabledCache();
          await reg.fetch(new Request("https://registry/setstate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId, disabled }),
          }));
          const dropped = disabled ? await kickDeviceTunnel(env, deviceId) : false;
          if (disabled) {
            await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
          }
          return Response.json({ ok: true, disabled, tunnelDropped: dropped });
        }
        if (request.method === "POST" && action === "rotate") {
          // The operator, proved by Access: a new code for the device, answered to the operator once.
          // The page never holds a device's id: it is given the code and when the old one ends, and no URL.
          // `revoke_previous`: the code it had stops now (the page's checkbox).
          const asked = await readAdminJson(request, 8192);
          if (asked instanceof Response) return asked;
          const made = await rotateAnonymous(env, url, deviceId, { operator: true, revoke_previous: asked.revoke_previous === true, ...(adminActor ? { actor: adminActor } : {}) });
          if (!made.ok) return made;
          const j = (await made.json()) as { token: string; previous_valid_ms: number };
          return Response.json({ ok: true, token: j.token, previous_valid_ms: j.previous_valid_ms }, { headers: { "cache-control": "no-store" } });
        }
        if (request.method === "GET" && action === "clients") {
          return env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch("https://device/clients");
        }
        if (request.method === "POST" && action === "tools") {
          // Same answer the registered-device Tools dialog gets, relayed by the
          // gateway itself: the operator is proved by Access, and the gateway
          // has no code to hand on.
          const disabled = await deviceDisabled(env, deviceId);
          if (disabled instanceof Response) return disabled;
          if (disabled) {
            return Response.json({ error: "device disabled" }, { status: 403 });
          }
          const headers = new Headers({ "content-type": "application/json", "x-device-id": deviceId });
          return env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch(new Request("https://device/mcp", {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
          }));
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }

      // ---- fleets ----
      // The operator's view of the fleets: who is in them, which member
      // holds the lease, and which of them are connected right now.
      // The log of a fleet that has been deleted (or the older part of one that is not): the files its object copied to the
      // bucket. Without `file` it lists them; with one it is the file's lines.
      if (request.method === "GET" && url.pathname.startsWith("/admin/api/audit-archive/")) {
        const id = url.pathname.slice("/admin/api/audit-archive/".length);
        if (!validFleetId(id)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
        if (!env.BUCKET) return Response.json({ error: "no bucket on this gateway" }, { status: 503 });
        const file = url.searchParams.get("file");
        if (file === null) {
          const listed = await env.BUCKET.list({ prefix: "audit/" + id + "/", limit: 1000 });
          return Response.json({ ok: true, files: listed.objects.map((o) => ({ name: o.key.slice(("audit/" + id + "/").length), bytes: o.size })), truncated: listed.truncated });
        }
        if (!/^\d{13}-\d{12}\.jsonl$/.test(file)) return Response.json({ error: "not a file of the log" }, { status: 400 });
        const got = await env.BUCKET.get("audit/" + id + "/" + file);
        if (!got) return Response.json({ error: "no such file" }, { status: 404 });
        return new Response(got.body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
      }

      if (request.method === "GET" && url.pathname === "/admin/api/fleets") {
        return await adminFleets(env);
      }
      if (url.pathname.startsWith("/admin/api/fleets/")) {
        const rest = url.pathname.slice("/admin/api/fleets/".length);
        const slash = rest.indexOf("/");
        const fleetId = slash === -1 ? rest : rest.slice(0, slash);
        const step = slash === -1 ? "" : rest.slice(slash + 1);
        if (!validFleetId(fleetId)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
        if (request.method === "POST" && step === "") {
          // A fleet is created here and nowhere else: the operator sets it
          // up, and the spaces join it afterwards.
          if (!env.FLEET) return Response.json({ error: "fleets are not enabled on this gateway" }, { status: 503 });
          const stub = env.FLEET.get(env.FLEET.idFromName(fleetId));
          const headers = new Headers({ "content-type": "application/json" });
          headers.set("x-prime-caller", "admin");
          headers.set("x-prime-fleet", fleetId);
          if (adminActor) headers.set("x-prime-actor", adminActor);
          const made = await stub.fetch("https://fleet/create", { method: "POST", headers, body: "{}" });
          const answer = (await made.json().catch(() => ({}))) as Record<string, unknown>;
          if (!made.ok) return Response.json({ error: String(answer.error ?? "could not create the fleet") }, { status: made.status });
          return Response.json(answer);
        }
        if (request.method === "DELETE" && step === "") {
          return await adminFleetAction(env, fleetId, "delete", {}, adminActor);
        }
        if (request.method === "GET" && step === "audit") {
          // What was done to the fleet, from the entry after `after`.
          if (!env.FLEET) return Response.json({ error: "fleets are not enabled on this gateway" }, { status: 503 });
          const stub = env.FLEET.get(env.FLEET.idFromName(fleetId));
          const asked = new URL("https://fleet/audit");
          for (const name of ["after", "limit", "tail"]) {
            const v = url.searchParams.get(name);
            if (v !== null) asked.searchParams.set(name, v);
          }
          return await stub.fetch(asked.toString(), { method: "GET", headers: { "x-prime-caller": "admin", "x-prime-fleet": fleetId } });
        }
        if (request.method === "POST" && step === "invite") {
          return await adminFleetAction(env, fleetId, "invite", {}, adminActor);
        }
        if (request.method === "POST" && step === "approve") {
          const body = await readAdminJson(request, 32 * 1024);
          if (body instanceof Response) return body;
          return await adminFleetAction(env, fleetId, "approve", { deviceId: String(body.deviceId ?? ""), ...(typeof body.key === "string" ? { key: body.key } : {}), ...(body.role !== undefined ? { role: body.role } : {}) }, adminActor);
        }
        if (request.method === "POST" && step === "remove") {
          const body = await readAdminJson(request, 32 * 1024);
          if (body instanceof Response) return body;
          return await adminFleetAction(env, fleetId, "remove", { deviceId: String(body.deviceId ?? ""), ...(body.keyChange === true ? { keyChange: true } : {}) }, adminActor);
        }
        if (request.method === "POST" && step === "reap") {
          return await adminFleetAction(env, fleetId, "reap", {}, adminActor);
        }
        if (request.method === "POST" && step === "buddy") {
          // The token a client presents to reach the fleet as a device.
          const body = await readAdminJson(request, 32 * 1024);
          if (body instanceof Response) return body;
          const token = typeof body.token === "string" ? body.token.trim() : "";
          mapCache = null;
          if (!env.REGISTRY) return Response.json({ error: "fleets are not enabled" }, { status: 503 });
          const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
          const res = await reg.fetch("https://registry/fleet-buddy?id=" + encodeURIComponent(fleetId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token }),
          });
          // The fleet's own record says it was done (that it was, never the token or anything made from it). Told after the
          // registry took it, and only when it did; a fleet that does not exist, or a note that fails, changes nothing of the answer.
          if (res.ok && env.FLEET) {
            await env.FLEET.get(env.FLEET.idFromName(fleetId))
              .fetch("https://fleet/note", {
                method: "POST",
                headers: { "content-type": "application/json", "x-prime-caller": "admin", "x-prime-fleet": fleetId, ...(adminActor ? { "x-prime-actor": adminActor } : {}) },
                body: JSON.stringify({ action: token ? "fleet-token-set" : "fleet-token-cleared" }),
              })
              .catch(() => null);
          }
          return new Response(res.body, { status: res.status, headers: res.headers });
        }
        if (request.method === "POST" && step === "meta") {
          const body = await readAdminJson(request, 32 * 1024);
          if (body instanceof Response) return body;
          const patch: Record<string, unknown> = {};
          if (typeof body.label === "string") patch.label = body.label;
          if (typeof body.disabled === "boolean") patch.disabled = body.disabled;
          // How long a place in the fleet lasts (a number, or null for the gateway's): the fleet checks the bounds.
          // Whatever it is, so that a value that is not a number (a string from a form) is refused by the fleet's bounds,
          // as it is on /fleets, and not taken for no change.
          if (body.leaseMs !== undefined) patch.leaseMs = body.leaseMs;
          const done = await adminFleetAction(env, fleetId, "meta", patch, adminActor);
          // The fleet object decided; the registry is told so the Worker can answer
          // for a paused fleet without waking the object.
          if (done.ok && typeof patch.disabled === "boolean") await setFleetPaused(env, fleetId, patch.disabled);
          return done;
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }

      if (request.method === "POST" && url.pathname === "/admin/api/fleet-sweep") {
        // The daily sweep of what fleets leave in the bucket, on request: ?dry=1 only counts.
        return Response.json({ ok: true, ...(await sweepFleets(env, { dryRun: url.searchParams.get("dry") === "1" })) });
      }
      if (request.method === "GET" && url.pathname === "/admin/api/usage") {
        // What the month has cost so far, against the budget it must not pass.
        const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
        const res = await reg.fetch("https://registry/usage");
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return Response.json({ ...body, ok: res.ok });
      }
      if (request.method === "GET" && url.pathname === "/admin/api/oauth/clients") {
        return reg.fetch("https://registry/oauth/clients");
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/admin/api/oauth/clients/")) {
        const clientId = url.pathname.slice("/admin/api/oauth/clients/".length);
        if (!/^[A-Za-z0-9_-]{8,128}$/.test(clientId)) return Response.json({ error: "invalid client id" }, { status: 400 });
        return reg.fetch("https://registry/oauth/revoke-client?id=" + encodeURIComponent(clientId), { method: "POST" });
      }
      if (request.method === "GET" && url.pathname === "/admin/api/devices") {
        return reg.fetch("https://registry/full");
      }
      if (request.method === "POST" && url.pathname === "/admin/api/devices") {
        const sent = await readBoundedText(request, 256 * 1024);
        if (sent instanceof Response) return sent;
        let peek: { deviceId?: unknown; replaces?: unknown } = {};
        try {
          const parsed: unknown = JSON.parse(sent);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) peek = parsed as { deviceId?: unknown; replaces?: unknown };
        } catch {}
        const wanted = typeof peek.deviceId === "string" ? peek.deviceId.trim() : "";
        // A fleet answers to its own name as a device, so a device cannot
        // take the name of a fleet.
        if (wanted) {
          try {
            const r = await reg.fetch("https://registry/name-taken?kind=device&id=" + encodeURIComponent(wanted));
            const answered = r.ok ? ((await r.json()) as { taken?: boolean }) : {};
            if (answered.taken) {
              return Response.json({ error: "a fleet already has that id", hint: "give the device another id" }, { status: 409 });
            }
          } catch {}
        }
        mapCache = null;
        const upstream = new Request("https://registry/upsert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: sent,
        });
        const res = await reg.fetch(upstream);
        // A new token must invalidate a tunnel opened with the old one. The
        // registry is the one that can tell: it compares the verifiers.
        const answer = (await res.json().catch(() => ({}))) as { rotated?: unknown; renamed?: unknown };
        if (res.ok) {
          const oldId = typeof peek.replaces === "string" ? peek.replaces.trim() : "";
          // Only an actual rename takes the old id away; a `replaces` naming an anonymous or unknown device is ignored.
          if (answer.renamed === true && oldId && oldId !== wanted && validDeviceId(oldId)) {
            // A rename removes the old device id; drop its tunnel and any OAuth
            // grants tied to it so they cannot reach a later device of that id.
            await kickDeviceTunnel(env, oldId);
            await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(oldId), { method: "POST" }).catch(() => null);
          }
          if (answer.rotated === true && validDeviceId(wanted)) {
            await kickDeviceTunnel(env, wanted);
            await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(wanted), { method: "POST" }).catch(() => null);
          }
        }
        return Response.json(answer, { status: res.status });
      }
      if (request.method === "GET" && url.pathname.startsWith("/admin/api/devices/") && url.pathname.endsWith("/origin")) {
        const deviceId = url.pathname.slice("/admin/api/devices/".length, -"/origin".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        return originFor(env, env.DEVICES.get(env.DEVICES.idFromName(deviceId)));
      }
      // The MCP sessions a device was opened with (clientInfo name and time, from
      // its own storage), with the relay clients seen in the last ten minutes
      // beside them. Read-only: the object lists, it does not prune.
      if (request.method === "GET" && url.pathname.startsWith("/admin/api/devices/") && url.pathname.endsWith("/sessions")) {
        const deviceId = url.pathname.slice("/admin/api/devices/".length, -"/sessions".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
        const sessions = (await (await stub.fetch("https://device/sessions")).json().catch(() => ({}))) as { sessions?: unknown };
        const clients = (await (await stub.fetch("https://device/clients")).json().catch(() => ({}))) as { clients?: unknown };
        return Response.json({ deviceId, sessions: sessions.sessions ?? [], clients: clients.clients ?? [] });
      }
      if (request.method === "GET" && url.pathname.startsWith("/admin/api/devices/") && url.pathname.endsWith("/clients")) {
        const deviceId = url.pathname.slice("/admin/api/devices/".length, -"/clients".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
        return stub.fetch("https://device/clients");
      }
      if (request.method === "POST" && url.pathname.startsWith("/admin/api/devices/") && url.pathname.endsWith("/tools")) {
        // A device's tools, for the operator's Tools dialog: relayed by the
        // gateway itself, which keeps no token to hand on. The operator is
        // proved by Access; a fleet member is an anonymous device and goes
        // the same way.
        const deviceId = url.pathname.slice("/admin/api/devices/".length, -"/tools".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        const disabled = await deviceDisabled(env, deviceId);
        if (disabled instanceof Response) return disabled;
        if (disabled) {
          return Response.json({ error: "device disabled" }, { status: 403 });
        }
        const map = await reg.fetch("https://registry/map");
        const known = map.ok ? ((await map.json()) as { map?: Record<string, string> }).map?.[deviceId] !== undefined : false;
        if (!known) return Response.json({ error: "no such device" }, { status: 404 });
        const headers = new Headers({ "content-type": "application/json", "x-device-id": deviceId });
        return env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch(new Request("https://device/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }));
      }
      if (request.method === "POST" && url.pathname.startsWith("/admin/api/devices/") && url.pathname.endsWith("/state")) {
        const deviceId = url.pathname.slice("/admin/api/devices/".length, -"/state".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        const text = await readBoundedText(request, 8192);
        if (text instanceof Response) return text;
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return Response.json({ error: "invalid json" }, { status: 400 });
        }
        const disabled = !!(body as { disabled?: unknown })?.disabled;
        mapCache = null;
        invalidateDisabledCache();
        const res = await reg.fetch(
          new Request("https://registry/setstate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId, disabled }),
          }),
        );
        const dropped = disabled ? await kickDeviceTunnel(env, deviceId) : false;
        if (disabled) {
          await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
        }
        if (!res.ok) return res;
        // A space that has been switched off must not keep driving its fleet:
        // the lease goes back, and the next member that asks takes its place.
        const vacated = disabled ? await vacateInFleets(env, deviceId) : [];
        const current = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        return Response.json({ ...current, ok: true, disabled, tunnelDropped: dropped, fleetsVacated: vacated });
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/admin/api/devices/")) {
        const deviceId = url.pathname.slice("/admin/api/devices/".length);
        if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
        mapCache = null;
        invalidateDisabledCache();
        const res = await reg.fetch(
          new Request("https://registry/remove", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deviceId }),
          }),
        );
        await kickDeviceTunnel(env, deviceId);
        await reg.fetch("https://registry/oauth/revoke-device?id=" + encodeURIComponent(deviceId), { method: "POST" }).catch(() => null);
        return res;
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // /devices - admin listing. NEVER public: it reveals which devices are
    // online. Requires the admin (or gateway) token; if no admin token is
    // configured the endpoint is hidden entirely (404), so a misconfigured
    // gateway does not silently leak the device roster.
    if (request.method === "GET" && url.pathname === "/devices") {
      if (!cfg.adminToken) return Response.json({ error: "not found" }, { status: 404 });
      const t = extractToken(request, url, "auth");
      if (!t || !timingSafeEq(t, cfg.adminToken)) return unauthorized();
      const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
      return reg.fetch("https://registry/devices");
    }

    // Fixed ticket grammar: no arbitrary path, URL, or upstream proxy target.
    const download = /^\/(?:device|mcp)\/([^/]+)\/download\/([a-f0-9]{64})$/.exec(url.pathname);
    if (download) {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      const denied = await authorizeRelay(download[1], request, url, cfg, env);
      if (denied) return denied;
      const token = request.headers.get("x-device-token");
      if (!token) return unauthorized();
      const target = new URL(request.url);
      target.pathname = "/download/" + download[2];
      target.search = "";
      const headers = new Headers({ "x-device-id": download[1], "x-device-token": token });
      markAnonymous(headers, request, cfg, env);
      return env.DEVICES.get(env.DEVICES.idFromName(download[1])).fetch(new Request(target, {
        method: "GET", headers, signal: request.signal,
      }));
    }

    // GET /connect: the Device Connect page. GET /connect/{deviceId}: the
    // Sandbox page for that device, which asks for its token. POST
    // /sandbox?ticket=1 mints the sandbox's WebSocket ticket.
    if (url.pathname === "/sandbox" && request.method === "GET" && url.searchParams.has("asset")) return sandboxAsset(url.searchParams.get("asset"));
    if (url.pathname === "/sandbox") return handleSandbox(request, env, url);
    if (url.pathname === "/mcp" && request.method === "POST" && url.searchParams.has("ticket")) return handleSandbox(request, env, url);
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/security") {
      return new Response(request.method === "HEAD" ? null : SECURITY_HTML, {
        headers: await pageHeaders(SECURITY_HTML, "no-store"),
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/join") {
      return new Response(request.method === "HEAD" ? null : JOIN_HTML, {
        headers: await pageHeaders(JOIN_HTML, "no-store"),
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && (url.pathname === "/connect" || url.pathname === "/mcp")) {
      if (url.pathname === "/mcp") return redirectTo(url, "/connect");
      if (url.searchParams.has("asset")) return sandboxAsset(url.searchParams.get("asset"));
      if (url.searchParams.has("frame") || url.searchParams.has("ticket")) return handleSandbox(request, env, url);
      return new Response(request.method === "HEAD" ? null : LANDING_HTML, {
        headers: await pageHeaders(LANDING_HTML, "no-store"),
      });
    }
    if ((request.method === "GET" || request.method === "HEAD") && /^\/connect\/[^/]+$/.test(url.pathname)) {
      return handleSandboxDevicePage(request, env, url);
    }
    // Old page links: /device/{id} (the sandbox page before the move),
    // /sandbox/{id} and /mcp/{id} all land on /connect/{id}. An invalid id is a
    // 404 for everyone; a non-HTML GET keeps the relay's 405 so MCP clients see
    // the endpoint they expect.
    const oldPage = (request.method === "GET" || request.method === "HEAD") ? /^\/(device|sandbox|mcp)\/([^/]+)$/.exec(url.pathname) : null;
    if (oldPage) {
      if (!validDeviceId(oldPage[2]!)) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      if ((request.headers.get("accept") || "").includes("text/html")) return redirectTo(url, "/connect/" + oldPage[2]);
    }

    // Public device identity bundle for E2EE clients: GET /device/{id}/identity.
    if (request.method === "GET" && /^\/device\/[^/]+\/identity$/.test(url.pathname)) {
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;
      const deviceId = url.pathname.slice("/device/".length, -"/identity".length);
      if (!validDeviceId(deviceId)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      return env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch(new Request("https://device/identity"));
    }

    // Non-POST on /device/{deviceId} (or the old /mcp/{deviceId}): this is a
    // POST-only JSON-RPC endpoint. Return a clear 405 instead of a bare 404 so
    // opening the URL in a browser gets an actionable message.
    if (request.method !== "POST" && (/^\/device\/[^/]*$/.test(url.pathname) || /^\/mcp\/[^/]*$/.test(url.pathname))) {
      return Response.json(
        { error: "method not allowed", hint: "POST JSON-RPC to this URL; GET/HEAD are not supported (Streamable HTTP)" },
        { status: 405 },
      );
    }

    // POST /device/{deviceId} (the old /mcp/{deviceId} alias stays for clients
    // that have not moved yet)
    if (request.method === "POST" && (/^\/device\/[^/]*$/.test(url.pathname) || /^\/mcp\/[^/]*$/.test(url.pathname))) {
      const alias: "device" | "mcp" = url.pathname.startsWith("/device/") ? "device" : "mcp";
      const deviceId = alias === "device" ? url.pathname.slice("/device/".length) : url.pathname.slice(5);
      if (!validDeviceId(deviceId)) {
        return Response.json({ error: "invalid deviceId" }, { status: 400 });
      }

      // Cheap per-isolate rate limit (global enforcement via CF edge rules), before verifying a bearer token
      // or asking the registry about it: a forged three-part token must still count.
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;

      // Hosted MCP connectors authorize with OAuth 2.1 (Authorization: Bearer
      // <access token>). Legacy clients keep using GATEWAY_TOKEN and the device
      // token exactly as before: only a token that verifies as our ES256 JWT
      // takes the OAuth path.
      const oauthCall = await oauthCaller(request, env, url);
      const oauth = oauthForDevice(oauthCall, deviceId, url.origin);
      if (oauthCall && !oauth) return unauthorizedForDevice(url, deviceId, alias);
      if (!oauth && cfg.gatewayToken) {
        const t = extractToken(request, url, "auth");
        if (!t || !timingSafeEq(t, cfg.gatewayToken)) return unauthorizedForDevice(url, deviceId, alias);
      }

      // A client may address a fleet instead of a device. The call goes to
      // the member that holds the lease, so a client talks to the fleet and
      // not to one machine that happens to be up. OAuth tokens are bound to a
      // single device, so they take the direct device path only.
      if (!oauth) {
        const fleetId = url.searchParams.get("fleet");
        if (fleetId) {
          return await relayToFleet(env, request, url, cfg, fleetId, deviceId);
        }

        // A fleet also answers to its own name, with the token the operator
        // gave it: the client does not have to be a member of the fleet.
        const buddy = await fleetBuddyToken(env, deviceId);
        if (buddy !== undefined) {
          if (pepperFrom(env) === null) return pepperMissingResponse();
          if (!buddy || !(await tokenMatches(env, request, url, buddy))) return unauthorizedForDevice(url, deviceId, alias);
          return await relayToFleet(env, request, url, cfg, deviceId, deviceId, true);
        }
      }

      const auth = await authorizeDevice(deviceId, request, url, cfg, env, false, oauth?.claims);
      if (auth.denied) return auth.denied;
      if (auth.anonymous) anonymousRequests.add(request);

      // Virtual devices (in-process, no tunnel): handle the MCP request right
      // here. Auth above already validated the gateway token and the device
      // credential (registered via VIRTUAL_DEVICE_TOKENS), so this is the same
      // trust boundary as a tunnel device - just without a WebSocket.
      if (virtualDeviceIds(env).has(deviceId)) {
        return handleCloudMcp(env, request);
      }

      const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
      // Rewrite the path to /mcp (the DO matches that) and add x-device-id so
      // the DO knows its device regardless of the URL.
      const doUrl = new URL(url);
      doUrl.pathname = "/mcp";
      // Keep the relay token (?token=) which the DO forwards to the device;
      // drop everything else (auth= etc.) from the forwarded URL.
      const relayTok = url.searchParams.get("token");
      doUrl.search = relayTok ? "?token=" + encodeURIComponent(relayTok) : "";
      const headers = new Headers();
      headers.set("content-type", request.headers.get("content-type") || "application/json");
      headers.set("x-device-id", deviceId);
      const cip = clientIp(request);
      if (cip && cip !== "unknown") headers.set("x-client-ip", cip);
      const xdt = request.headers.get("x-device-token");
      if (xdt) headers.set("x-device-token", xdt);
      // The MCP session (issued by the DO on initialize) tells clients apart.
      const sid = request.headers.get("mcp-session-id");
      if (sid && /^[\x21-\x7e]{1,128}$/.test(sid)) headers.set("mcp-session-id", sid);
      forwardCallerSig(request, headers);
      if (oauth) {
        // Forward the raw OAuth access token inside the tunnel frame so the
        // device can verify the authorization itself. The token is never
        // exposed as an HTTP authorization header to the device.
        headers.set("x-prime-oauth-token", oauth.token);
      } else {
        // Preserve auth params for the DO's own device-auth check.
        const t = extractToken(request, url, "auth");
        if (t) headers.set("x-auth-token", t);
      }
      // Local E2EE tiers send an opaque envelope to /device/{id} with the E2EE
      // media type; the gateway relays it without parsing JSON-RPC. The internal
      // marker is set by us and cannot be spoofed by a client.
      const e2eeBody = (request.headers.get("content-type") || "").toLowerCase().startsWith("application/vnd.prime.e2ee");
      if (e2eeBody) headers.set("x-prime-e2ee", "1");
      markAnonymous(headers, request, cfg, env);
      const body = await readBounded(request, e2eeBody ? cfg.maxE2eeBytes : cfg.maxBodyBytes);
      if (body instanceof Response) return body;
      const upstream = new Request(doUrl, { method: "POST", headers, body });
      return stub.fetch(upstream);
    }

    // ---- SSE transport ----------------------------------------------------
    // GET /sse/{deviceId} opens a server->client text/event-stream. The first
    // event tells the client the /messages POST endpoint, on which it then sends
    // JSON-RPC requests (responses arrive over the stream). Auth is identical to
    // POST /mcp; GET /sse?deviceId= is a legacy alias. Virtual devices have no
    // tunnel, so SSE cannot serve them (401/400 like the WS upgrade path).
    if (request.method === "GET" && (url.pathname.startsWith("/device/sse/") || url.pathname.startsWith("/sse/") || url.pathname === "/sse")) {
      const deviceId = url.pathname.startsWith("/device/sse/")
        ? url.pathname.slice("/device/sse/".length)
        : url.pathname.startsWith("/sse/")
        ? url.pathname.slice(5)
        : url.searchParams.get("deviceId") || "";
      const denied = await authorizeRelay(deviceId, request, url, cfg, env);
      if (denied) return denied;

      const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
      const doUrl = new URL(url);
      doUrl.pathname = "/sse";
      const headers = new Headers();
      headers.set("x-device-id", deviceId);
      const cip = clientIp(request);
      if (cip && cip !== "unknown") headers.set("x-client-ip", cip);
      const relayOauth = oauthRequests.get(request);
      if (relayOauth) headers.set("x-prime-oauth-token", relayOauth.token);
      else {
        const t = extractToken(request, url, "auth");
        if (t) headers.set("x-auth-token", t);
      }
      markAnonymous(headers, request, cfg, env);
      return stub.fetch(new Request(doUrl, { method: "GET", headers }));
    }

    // POST /messages/{deviceId}?session=... - the SSE client->server leg. A
    // POST is ACKed with 202; the JSON-RPC response is pushed over the stream.
    if (request.method === "POST" && (url.pathname.startsWith("/device/messages/") || url.pathname.startsWith("/messages/") || url.pathname === "/messages")) {
      const deviceId = url.pathname.startsWith("/device/messages/")
        ? url.pathname.slice("/device/messages/".length)
        : url.pathname.startsWith("/messages/")
        ? url.pathname.slice(10)
        : url.searchParams.get("deviceId") || "";
      const denied = await authorizeRelay(deviceId, request, url, cfg, env);
      if (denied) return denied;

      const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
      const doUrl = new URL(url);
      doUrl.pathname = "/messages";
      const headers = new Headers();
      headers.set("content-type", request.headers.get("content-type") || "application/json");
      headers.set("x-device-id", deviceId);
      const cip = clientIp(request);
      if (cip && cip !== "unknown") headers.set("x-client-ip", cip);
      const xdt = request.headers.get("x-device-token");
      if (xdt) headers.set("x-device-token", xdt);
      forwardCallerSig(request, headers);
      const relayOauth = oauthRequests.get(request);
      if (relayOauth) headers.set("x-prime-oauth-token", relayOauth.token);
      else {
        const t = extractToken(request, url, "auth");
        if (t) headers.set("x-auth-token", t);
      }
      const messagesE2ee = (request.headers.get("content-type") || "").toLowerCase().startsWith("application/vnd.prime.e2ee");
      if (messagesE2ee) headers.set("x-prime-e2ee", "1");
      markAnonymous(headers, request, cfg, env);
      const body = await readBounded(request, messagesE2ee ? cfg.maxE2eeBytes : cfg.maxBodyBytes);
      if (body instanceof Response) return body;
      return stub.fetch(new Request(doUrl, { method: "POST", headers, body }));
    }

    // WS upgrade: /device/ws/{deviceId} (preferred), /ws/{deviceId} (legacy) or /ws?deviceId=
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      // Probe gate: bound how many WS upgrades an IP can initiate, which also
      // caps the cost of the fresh-identity read for unknown ids below.
      const rateLimited = generalLimit(cfg, request);
      if (rateLimited) return rateLimited;
      // Origin whitelist applies to browser-style WS clients.
      if (cfg.allowedOrigins && cfg.allowedOrigins.size > 0) {
        const origin = request.headers.get("origin");
        if (origin && !cfg.allowedOrigins.has(origin)) {
          return Response.json({ error: "forbidden origin" }, { status: 403 });
        }
      }

      let deviceId: string;
      if (url.pathname.startsWith("/device/ws/")) {
        deviceId = url.pathname.slice("/device/ws/".length);
      } else if (url.pathname.startsWith("/ws/")) {
        deviceId = url.pathname.slice(4);
      } else if (url.pathname === "/ws" || url.pathname === "/device/ws") {
        deviceId = url.searchParams.get("deviceId") || "";
      } else {
        return Response.json({ error: "not found" }, { status: 404 });
      }
      if (!deviceId || !validDeviceId(deviceId)) {
        return Response.json({ error: "invalid deviceId" }, { status: 400 });
      }

      // Device auth at connect, checked BEFORE creating a DO instance:
      // an attacker must know the device's secret to claim its identity, so
      // hijacking / intercepting an in-use deviceId is impossible. Unknown
      // deviceIds get the same 401 (no existence oracle). The DO re-checks
      // the credential for defense in depth.
      // A Sandbox page connects with ?ticket= (a browser WebSocket cannot send
      // headers, and the device token must never sit in a URL). A valid ticket
      // stands in for the token; the DO then refuses its nonce a second time.
      if (pepperFrom(env) === null) return pepperMissingResponse();
      let ticketNonce: string | null = null;
      const ticket = url.searchParams.get("ticket");
      if (ticket) {
        const registered = (await resolveSnapshot(env, deviceId)).map.get(deviceId);
        const verdict = registered === undefined ? null : await verifyTicket(env, deviceId, ticket, registered);
        if (!verdict) return unauthorized();
        ticketNonce = verdict.nonce;
        url.searchParams.delete("ticket");
        request = new Request(url, { headers: request.headers, method: request.method });
      }

      // A verified ticket stands in for the token; the lock and the disabled
      // checks still run.
      const auth = await authorizeDevice(deviceId, request, url, cfg, env, ticketNonce !== null);
      if (auth.denied) return auth.denied;
      const expected = auth.expected;

      // Virtual devices are in-process only - they have no tunnel to upgrade.
      if (virtualDeviceIds(env).has(deviceId)) {
        return Response.json({ error: "virtual device has no tunnel" }, { status: 400 });
      }

      const stub = env.DEVICES.get(env.DEVICES.idFromName(deviceId));
      // Keep the upgrade headers; add x-device-id for the DO, and forward the
      // checked credential as x-auth-token + what it had to match as
      // x-expected-token, in the same form (a verifier, or the shared env
      // token), so the DO's defense-in-depth check matches the registry
      // without the DO ever seeing a stored token. A client cannot set either.
      const headers = forwardableHeaders(request.headers, { keepDeviceCredential: true });
      headers.delete("x-ticket-nonce");
      headers.delete("x-expected-token");
      headers.delete("x-auth-token");
      // Where this tunnel comes from (kept by the DO for the life of the tunnel):
      // the gateway owner can see which machine holds a device.
      headers.delete("x-tunnel-origin");
      {
        const cf = (request as unknown as { cf?: Record<string, unknown> }).cf || {};
        headers.set("x-tunnel-origin", JSON.stringify({
          ip: clientIp(request), country: cf.country, region: cf.region, city: cf.city,
          asn: cf.asn, as: cf.asOrganization, colo: cf.colo, ua: (request.headers.get("user-agent") || "").slice(0, 120), at: new Date().toISOString(),
        }));
      }
      if (ticketNonce) headers.set("x-ticket-nonce", ticketNonce);
      headers.set("x-device-id", deviceId);
      if (expected !== undefined) headers.set("x-expected-token", expected);
      if (auth.presented) headers.set("x-auth-token", auth.presented);
      const upstream = new Request(url, { headers, method: request.method });
      return stub.fetch(upstream);
    }

    return Response.json({ error: "not found" }, { status: 404 });
  },

  // Once a day (see [triggers] in wrangler.toml): clear away what fleets left in the bucket, and report what was cleared
  // in the log. What it counts of the bucket's operations is sent on with the usage, like any other.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        try {
          const report = await sweepFleets(env);
          console.log("fleet sweep " + JSON.stringify(report));
        } catch (error) {
          console.error("fleet sweep failed: " + (error instanceof Error ? error.message : String(error)));
        }
        try {
          const mail = await sweepMail(env);
          if (mail.boxes > 0) console.log("mail sweep " + JSON.stringify(mail));
        } catch (error) {
          console.error("mail sweep failed: " + (error instanceof Error ? error.message : String(error)));
        }
        const r2 = takeFleetR2();
        if (r2.writes > 0 || r2.reads > 0) {
          await sendUsage(env.REGISTRY.get(env.REGISTRY.idFromName("global")), { gatewayRequests: 0, r2Writes: r2.writes, r2Reads: r2.reads }).catch(() => undefined);
        }
      })(),
    );
  },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await worker.fetch(request, env);
    } catch (err) {
      // The registry says who a device is: with no read of it to go on, the answer is "try again", never a guess.
      if (err instanceof RegistryUnavailable) {
        return Response.json({ error: "the gateway cannot read its device registry right now: try again in a moment" }, { status: 503, headers: { "retry-after": "5", "cache-control": "no-store" } });
      }
      throw err;
    }
  },
  scheduled: worker.scheduled,
  // Mail from Email Routing (a catch-all rule that sends to this Worker). See src/mail-routes.ts.
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    await handleEmail(message, env);
  },
};
