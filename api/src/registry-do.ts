// RegistryDO - a SINGLE shared instance that tracks:
//   1. the device -> token map (writable: the admin UI registers devices here;
//      seeded once from the DEVICE_TOKENS secret on first run), and
//   2. which deviceIds are currently online.
//
// A plain Worker cannot enumerate devices or hold shared state across
// isolates, so both the roster and the device registry live in this one
// Durable Object. Everything is persisted to durable storage so it survives
// restarts. The online set is TTL-swept (devices that died without a clean
// unregister).

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config";
import { readJsonObject } from "./do-body";
import { FleetCreationAllowance, ROLL_CALL_MS, validFleetId } from "./fleets";
import {
  ANON_ID_RE,
  ANON_TOKEN_ALPHABET,
  ANON_TOKEN_LENGTH,
  FILE_ID_RE,
  anonConfig,
  mailLimits,
  anonDeviceLockKey,
  anonLockKey,
  ipBlockKey,
  r2Budget,
  r2Cost,
  r2MaxBytes,
  r2Round,
  timingSafeEq,
  validDeviceId,
  virtualDeviceIds,
} from "./config";
import { bucketBytes, costOf, HitMeter, meterStorage, monthlyBudget, projectMonth, ZERO_USAGE, type UsageCounts } from "./usage";
import { aliasKey, pickAlias } from "./mail-address";
import { fingerprint, isVerifier, pepperFrom, pepperMissingResponse, verifierFor, type TokenKind } from "./token-hash";

const ONLINE_TTL_DEFAULT_MS = 150_000; // longer than keepalive timeout; swept on read
const TOKEN_MAX = 256; // token length cap (sanity bound)
const UNMIGRATED = "unmigrated"; // served in place of a value that is not a verifier yet

/** fileId -> owning deviceId, for /files/{id} downloads that carry only an id. */
interface FileIndexEntry {
  deviceId: string;
  expiresAt: number;
}

interface DeviceRec {
  seenAt: number;
}

/**
 * An anonymous device: created by POST /api/devices/anonymous with a generated
 * id and a 25-character device code (older ones are 6). Its id and token live in `tokens` like any
 * other device, so every auth path treats it the same; this record is what makes
 * it anonymous. `ref` is a separate random handle - the admin UI addresses the
 * device by it, so the admin never sees (or can change) the id or the token.
 */
interface AnonRec {
  ref: string;
  createdAt: number;
  lastSeenAt: number | null; // null until it first connects
  /** Made with a 25-character code. Absent on a device made when codes were six (see LEGACY_PENDING_TTL_MS). */
  long?: true;
  /**
   * The fleets that list a key this device presented as a caller (see fleet-do.ts `callerDevices`). Such a device is how a machine that only
   * calls a fleet reaches the gateway; it never opens a tunnel, so it would be collected as idle after a week, and that machine would lose its
   * way in without a word. It is kept while any fleet says it is a caller, and collected as any other when none does.
   */
  keptBy?: string[];
}

/**
 * How long a device made with a six-character code may wait for its first connection. A code of that
 * length is no longer issued; one that is still waiting to be used is refused (the device is
 * collected) after this, whatever ANON_UNUSED_TTL_MS says. An hour is what an invite lives at most, and
 * the default for a device that is never used, so a deployment on the defaults sees no change: it only
 * keeps a raised ANON_UNUSED_TTL_MS from keeping a short code waiting for days. A device that has
 * connected (a member of a fleet, or a machine in use) keeps its code until it is made again.
 */
export const LEGACY_PENDING_TTL_MS = 60 * 60_000;

/** The misses of single addresses that are kept: a miss with one in the window is never dropped to make room. */
const MAX_MISS_KEYS = 10_000;
/** Locks against single addresses kept for one device, and in all. */
const MAX_LOCKED_ADDRESSES = 20;
const MAX_LOCKS = 500;
/** How long the code a device had stays good after it is made again. */
export const ROTATE_GRACE_MS = 24 * 60 * 60_000;

/** How often the bucket is listed to learn how much it holds. */
const STORAGE_MEASURE_EVERY_MS = 6 * 60 * 60_000;
const STORAGE_MEASURE_RETRY_MS = 10 * 60_000;

/** Persist an anonymous device's lastSeenAt at most this often (it re-registers every 30s). */
const ANON_SEEN_PERSIST_MS = 5 * 60_000;
/** How many fleets may keep one device. */
const MAX_KEPT_BY = 16;

function randomHex(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomBase64Url(bytes: number): string {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return b64urlBytes(a);
}

function b64urlBytes(a: Uint8Array): string {
  let text = "";
  for (const b of a) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** An OAuth redirect URI: HTTPS anywhere, or HTTP only on loopback (RFC 8252 / OAuth 2.1 native apps). */
function isOAuthRedirectUri(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return false;
}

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

type OAuthJwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

interface OAuthSigningKey {
  privateJwk: OAuthJwk;
  publicJwk: OAuthJwk;
  kid: string;
}

/** Unbiased device code: rejection-sample bytes into the 36-symbol alphabet. */
function randomDeviceCode(): string {
  const n = ANON_TOKEN_ALPHABET.length; // 36
  const limit = 256 - (256 % n); // 252: bytes at or above it would bias the low symbols
  let out = "";
  while (out.length < ANON_TOKEN_LENGTH) {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < limit && out.length < ANON_TOKEN_LENGTH) out += ANON_TOKEN_ALPHABET[b % n];
    }
  }
  return out;
}

/**
 * What the account has spent this month, and what it is holding.
 *
 * `bytes` is deliberately *not* reset when the month rolls over: bytes admitted
 * last month are still stored, and still billed, this month. Keeping it as a
 * standing ceiling means the storage bound holds across the boundary instead of
 * resetting to zero while the data is still there. Operation counts are
 * per-month, which is how R2 bills them.
 */
interface R2BudgetState {
  month: string; // UTC "YYYY-MM", the month classA/classB belong to
  bytes: number; // live bytes admitted and not yet released
  classA: number;
  classB: number;
}

/** The month a count belongs to: 2026-11. The same shape the usage meter uses. */
function monthKey(now: number = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class RegistryDO extends DurableObject<Env> {
  private online = new Map<string, DeviceRec>();
  // deviceId -> verifier of its token (authoritative; see token-hash.ts). A value
  // that is not a verifier can only be one waiting for TOKEN_PEPPER to be
  // migrated: it is kept, but never served and never matched.
  private tokens = new Map<string, string>();
  private virtual = new Set<string>(); // in-process devices: always online, never swept
  private disabled = new Set<string>(); // deactivated devices: rejected at /mcp + /ws
  private blockedIps = new Set<string>(); // addresses refused everywhere (see ipBlockKey)
  private fileIndex = new Map<string, FileIndexEntry>(); // global: fileId -> device
  private budget: R2BudgetState = { month: monthKey(), bytes: 0, classA: 0, classB: 0 };
  private onlineTtlMs = ONLINE_TTL_DEFAULT_MS;
  private anon = new Map<string, AnonRec>(); // deviceId -> record (persisted)
  private anonCreates = new Map<string, number[]>(); // client IP -> recent creation times (memory)
  private anonFailures = new Map<string, number[]>(); // anonLockKey(device, address) -> recent wrong-token times (memory)
  private anonLockedUntil = new Map<string, number>(); // anonLockKey(device, address), or anonDeviceLockKey(device) -> lock expiry (memory)
  private anonDeviceMisses = new Map<string, number[]>(); // deviceId -> recent wrong-token times from every address (memory; kept for six-character codes)
  private prevTokens = new Map<string, { verifier: string; until: number }>(); // deviceId -> the code it had before it was made again, valid until then (persisted)
  private fleetCreates = new FleetCreationAllowance();
  private fleets = new Set<string>(); // the fleets that exist (persisted)
  private fleetBuddies = new Map<string, string>(); // fleetId -> verifier of its token (persisted)
  // The fleets the operator has paused. The fleet object is the authority on this;
  // the registry keeps a copy so the Worker can answer for a paused fleet without
  // waking the object, which is the whole point of pausing one.
  private pausedFleets = new Set<string>(); // fleetId (persisted)
  // The paused fleets whose operator has opened a roll-call, and when each window ends (persisted). The Worker reads it
  // from the snapshot, so a paused fleet's object is reached only inside a window.
  private rollCalls = new Map<string, number>();
  // Mail (src/mail-routes.ts): which alias is whose. The alias is derived (src/mail-address.ts) and kept here, so that the
  // map, not the derivation, is what is true: a rotated pepper changes nothing already given out.
  private mailAliases = new Map<string, string>(); // alias -> deviceId (persisted)
  private mailAliasOf = new Map<string, string>(); // deviceId -> alias (from the above)
  private mailRetired = new Map<string, number>(); // alias -> when it was retired; never given out again (persisted)
  private mailSendDay: { day: string; count: number } = { day: "", count: 0 }; // every device's sends today (persisted)

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const ttl = parseInt(env.ONLINE_TTL_MS || "", 10);
    if (Number.isFinite(ttl) && ttl > 0) this.onlineTtlMs = ttl;
    // Warm from durable storage on wake (hibernation restores memory too, but
    // this covers cold starts after eviction). Seed the device map from the
    // DEVICE_TOKENS secret the first time the object is created.
    this.ctx.blockConcurrencyWhile(async () => {
      try {
        const savedFleets = (await this.storage.get<string[]>("fleets")) || [];
        for (const id of savedFleets) if (validFleetId(id)) this.fleets.add(id);
      } catch {}
      try {
        const paused = (await this.storage.get<string[]>("paused_fleets")) || [];
        for (const id of paused) if (validFleetId(id)) this.pausedFleets.add(id);
      } catch {}
      try {
        const aliases = (await this.storage.get<Record<string, string>>("mail-aliases")) || {};
        for (const [alias, id] of Object.entries(aliases)) {
          if (typeof id === "string" && validDeviceId(id)) {
            this.mailAliases.set(alias, id);
            this.mailAliasOf.set(id, alias);
          }
        }
        const retired = (await this.storage.get<Record<string, number>>("mail-retired")) || {};
        for (const [alias, at] of Object.entries(retired)) if (typeof at === "number") this.mailRetired.set(alias, at);
        const day = await this.storage.get<{ day: string; count: number }>("mail-send-day");
        if (day && typeof day.day === "string" && Number.isFinite(day.count)) this.mailSendDay = { day: day.day, count: Math.max(0, day.count) };
      } catch {}
      try {
        const calls = (await this.storage.get<Record<string, number>>("roll_call_fleets")) || {};
        const now = Date.now();
        for (const [id, until] of Object.entries(calls)) if (validFleetId(id) && typeof until === "number" && until > now) this.rollCalls.set(id, until);
      } catch {}
      try {
        const buddies = (await this.storage.get<Record<string, string>>("fleet_buddies")) || {};
        for (const [id, token] of Object.entries(buddies)) {
          if (validFleetId(id) && typeof token === "string" && token.length > 0) this.fleetBuddies.set(id, token);
        }
        if (await this.migrate(this.fleetBuddies, "fleet")) await this.persistFleetBuddies();
      } catch {}
      try {
        const saved = (await this.storage.get<string[]>("online")) || [];
        const now = Date.now();
        for (const id of saved) {
          if (validDeviceId(id)) this.online.set(id, { seenAt: now });
        }
      } catch {}
      try {
        const saved = (await this.storage.get<Record<string, string>>("device_tokens")) || {};
        for (const [id, tok] of Object.entries(saved)) {
          if (validDeviceId(id) && typeof tok === "string" && tok.length > 0) this.tokens.set(id, tok);
        }
        // A value that is not a verifier yet becomes one here, and is written
        // back before the first answer leaves this object.
        if (await this.migrate(this.tokens, "device")) await this.persistTokens();
        // The seeds are secrets; what is stored from them is their verifiers.
        // Without a pepper nothing can be hashed, so nothing is seeded yet.
        const peppered = pepperFrom(this.env) !== null;
        if (peppered && this.tokens.size === 0 && this.env.DEVICE_TOKENS) {
          try {
            const seed = JSON.parse(this.env.DEVICE_TOKENS) as Record<string, unknown>;
            for (const [id, tok] of Object.entries(seed)) {
              if (typeof tok === "string" && validDeviceId(id) && tok.length > 0) {
                this.tokens.set(id, await verifierFor(this.env, "device", tok));
              }
            }
            if (this.tokens.size > 0) await this.persistTokens();
          } catch {}
        }
        // Virtual devices: merge their tokens unconditionally (they may be the
        // only entries on a fresh registry) and mark them always-online. Only a
        // verifier that differs is a change worth writing.
        if (peppered && this.env.VIRTUAL_DEVICE_TOKENS) {
          try {
            const seed = JSON.parse(this.env.VIRTUAL_DEVICE_TOKENS) as Record<string, unknown>;
            let changed = false;
            for (const [id, tok] of Object.entries(seed)) {
              if (typeof tok === "string" && validDeviceId(id) && tok.length > 0) {
                const verifier = await verifierFor(this.env, "device", tok);
                if (this.tokens.get(id) !== verifier) {
                  this.tokens.set(id, verifier);
                  changed = true;
                }
              }
            }
            if (changed) await this.persistTokens();
          } catch {}
        }
        for (const id of virtualDeviceIds(this.env)) {
          this.virtual.add(id);
          this.online.set(id, { seenAt: Date.now() });
        }
        this.blockedIps = new Set((await this.storage.get<string[]>("blocked-ips")) || []);
      const savedDisabled = (await this.storage.get<string[]>("disabled")) || [];
        for (const id of savedDisabled) {
          if (validDeviceId(id)) this.disabled.add(id);
        }
        const savedBudget = (await this.storage.get<R2BudgetState>("r2_budget")) || null;
        if (savedBudget && typeof savedBudget.month === "string") {
          this.budget = {
            month: savedBudget.month,
            bytes: Math.max(0, Number(savedBudget.bytes) || 0),
            classA: Math.max(0, Number(savedBudget.classA) || 0),
            classB: Math.max(0, Number(savedBudget.classB) || 0),
          };
        }
        const savedPrev = (await this.storage.get<Record<string, { verifier: string; until: number }>>("device_tokens_prev")) || {};
        for (const [id, p] of Object.entries(savedPrev)) {
          if (validDeviceId(id) && p && typeof p.verifier === "string" && typeof p.until === "number") this.prevTokens.set(id, p);
        }
        const savedAnon = (await this.storage.get<Record<string, AnonRec>>("anon_devices")) || {};
        for (const [id, rec] of Object.entries(savedAnon)) {
          // An anonymous record without its token is debris from a partial write.
          if (validDeviceId(id) && this.tokens.has(id) && rec && typeof rec.ref === "string") this.anon.set(id, rec);
        }
        const savedIndex = (await this.storage.get<Record<string, FileIndexEntry>>("file_index")) || {};
        const now = Date.now();
        for (const [fileId, entry] of Object.entries(savedIndex)) {
          if (entry && validDeviceId(entry.deviceId) && entry.expiresAt > now) this.fileIndex.set(fileId, entry);
        }
      } catch {}
    });
  }

  /** Its own hits and busy time, kept in memory and folded into the month in batches. */
  private readonly meter = new HitMeter((add) => {
    this.addUsage(add).catch(() => {});
  });

  /** This object's storage, with the rows it reads and writes counted. */
  private metered?: DurableObjectStorage;
  private get storage(): DurableObjectStorage {
    return (this.metered ??= meterStorage(this.ctx.storage, this.meter));
  }

  async fetch(request: Request): Promise<Response> {
    // The metering routes are the meter itself: counting them would be a tail
    // chasing itself.
    if (request.url.includes("/usage-add")) return this.serve(request);
    this.meter.hit();
    return this.meter.busy(() => this.serve(request));
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // ---- OAuth 2.1 broker state -------------------------------------------------
    // Registration, one-time authorization codes, rotating refresh tokens, and
    // the gateway's ES256 signing key all live in this object so they are shared
    // across every Worker isolate (and survive isolate eviction).

    if (request.method === "GET" && path === "/oauth/key") {
      const key = await this.oauthSigningKey();
      return Response.json(key, { headers: { "cache-control": "no-store" } });
    }

    if (request.method === "POST" && path === "/oauth/register") {
      await this.pruneOAuth();
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "invalid_request", error_description: "invalid JSON" }, { status: 400 });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ error: "invalid_request", error_description: "invalid JSON" }, { status: 400 });
      }
      const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirects.length === 0 || redirects.length > 10 || !redirects.every(isOAuthRedirectUri)) {
        return Response.json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be 1 to 10 absolute https or loopback URLs" }, { status: 400 });
      }
      const clientCount = await this.storage.list({ prefix: "oauth_client:", limit: RegistryDO.MAX_OAUTH_CLIENTS + 1 });
      if (clientCount.size >= RegistryDO.MAX_OAUTH_CLIENTS) {
        // Never push out a working connector to make room for a new registration: the public endpoint could
        // otherwise be used to evict every real client at will.
        return Response.json(
          { error: "temporarily_unavailable", error_description: "the registration limit is reached; ask the operator to remove unused clients" },
          { status: 503, headers: { "retry-after": "3600", "cache-control": "no-store" } },
        );
      }
      const name = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 120) : "OAuth client";
      const requestedAuth = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
      const authMethod = requestedAuth === "client_secret_basic" || requestedAuth === "client_secret_post" ? requestedAuth : "none";
      const clientId = "pc_" + randomBase64Url(18);
      const issuedAt = Math.floor(Date.now() / 1000);
      const record: OAuthClientRecord = {
        client_id: clientId,
        client_name: name,
        redirect_uris: redirects.map((u) => String(u)),
        token_endpoint_auth_method: authMethod,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        issued_at: issuedAt,
      };
      let secret: string | undefined;
      if (authMethod !== "none") {
        secret = "ps_" + randomBase64Url(32);
        record.secret_hash = await sha256Hex(secret);
      }
      await this.storage.put("oauth_client:" + clientId, record);
      return Response.json(
        {
          ...record,
          ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
        },
        { status: 201, headers: { "cache-control": "no-store" } },
      );
    }

    if (request.method === "GET" && path === "/oauth/client") {
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return Response.json({ error: "invalid_client" }, { status: 400 });
      const record = await this.storage.get<OAuthClientRecord>("oauth_client:" + id);
      return record ? Response.json(record, { headers: { "cache-control": "no-store" } }) : Response.json({ error: "invalid_client" }, { status: 404 });
    }

    if (request.method === "POST" && path === "/oauth/code") {
      await this.pruneOAuth();
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "invalid_request" }, { status: 400 });
      const hash = typeof body.code_hash === "string" ? body.code_hash : "";
      const record = body.record;
      if (!/^[a-f0-9]{64}$/.test(hash) || !record || typeof record !== "object") return Response.json({ error: "invalid_request" }, { status: 400 });
      await this.storage.put("oauth_code:" + hash, record);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && path === "/oauth/code/consume") {
      const body = (await readJsonObject(request)) as {
        code_hash?: unknown;
        client_id?: unknown;
        redirect_uri?: unknown;
        code_verifier_hash?: unknown;
        iss?: unknown;
      } | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const hash = typeof body.code_hash === "string" ? body.code_hash : "";
      if (!/^[a-f0-9]{64}$/.test(hash) || typeof body.client_id !== "string" || typeof body.redirect_uri !== "string" || typeof body.code_verifier_hash !== "string" || typeof body.iss !== "string") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const key = "oauth_code:" + hash;
      const record = await this.storage.get<Record<string, unknown>>(key);
      if (!record) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const expires = Number((record as { expires_at?: unknown }).expires_at);
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        await this.storage.delete(key);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      // Validate before consuming: a wrong client, redirect or verifier must not burn a code that is still usable by its owner.
      const challenge = typeof record.code_challenge === "string" ? record.code_challenge : "";
      if (
        record.client_id !== body.client_id ||
        record.redirect_uri !== body.redirect_uri ||
        record.iss !== body.iss ||
        !challenge ||
        !timingSafeEq(body.code_verifier_hash, challenge)
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      await this.storage.delete(key);
      return Response.json({ record });
    }

    if (request.method === "POST" && path === "/oauth/refresh") {
      await this.pruneOAuth();
      const body = (await readJsonObject(request)) as { token_hash?: unknown; record?: unknown } | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "invalid_request" }, { status: 400 });
      const hash = typeof body.token_hash === "string" ? body.token_hash : "";
      if (!/^[a-f0-9]{64}$/.test(hash) || !body.record || typeof body.record !== "object") return Response.json({ error: "invalid_request" }, { status: 400 });
      await this.storage.put("oauth_refresh:" + hash, body.record);
      const clientId = (body.record as { client_id?: unknown }).client_id;
      if (typeof clientId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(clientId)) await this.indexRefreshToken(clientId, hash);
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && path === "/oauth/refresh/consume") {
      await this.pruneOAuth();
      const body = (await readJsonObject(request)) as { token_hash?: unknown; client_id?: unknown } | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const hash = typeof body.token_hash === "string" ? body.token_hash : "";
      if (!/^[a-f0-9]{64}$/.test(hash) || typeof body.client_id !== "string") return Response.json({ error: "invalid_grant" }, { status: 400 });
      const key = "oauth_refresh:" + hash;
      const record = await this.storage.get<Record<string, unknown>>(key);
      if (!record) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const expires = Number((record as { expires_at?: unknown }).expires_at);
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        await this.storage.delete(key);
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      // Only the client that owns the refresh token may consume it; a mismatch leaves it untouched for its owner.
      if (record.client_id !== body.client_id) return Response.json({ error: "invalid_grant" }, { status: 400 });
      await this.storage.delete(key);
      return Response.json({ record });
    }

    if (request.method === "POST" && path === "/oauth/refresh/revoke") {
      const body = (await readJsonObject(request)) as { token_hash?: unknown; client_id?: unknown } | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ ok: true, revoked: false });
      const hash = typeof body.token_hash === "string" ? body.token_hash : "";
      const clientId = typeof body.client_id === "string" ? body.client_id : "";
      if (!/^[a-f0-9]{64}$/.test(hash) || !clientId) return Response.json({ ok: true, revoked: false });
      const key = "oauth_refresh:" + hash;
      const record = await this.storage.get<Record<string, unknown>>(key);
      const owner = record && typeof record.client_id === "string" ? record.client_id : "";
      if (!record || owner !== clientId) return Response.json({ ok: true, revoked: false });
      await this.storage.delete(key);
      return Response.json({ ok: true, revoked: true });
    }

    if (request.method === "POST" && path === "/oauth/revoke-access") {
      const body = (await readJsonObject(request)) as { jti?: unknown; exp?: unknown } | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "invalid_request" }, { status: 400 });
      const jti = typeof body.jti === "string" ? body.jti : "";
      const exp = Number(body.exp);
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(jti) || !Number.isFinite(exp)) return Response.json({ error: "invalid_request" }, { status: 400 });
      const until = Math.max(Date.now(), exp * 1000) + 60_000;
      await this.storage.put("oauth_revoked:" + jti, { until });
      return Response.json({ ok: true, until });
    }

    if (request.method === "GET" && path === "/oauth/revoked") {
      const now = Date.now();
      const check = async (key: string): Promise<boolean> => {
        const rec = await this.storage.get<{ until?: number }>(key);
        if (!rec) return false;
        if (!(Number(rec.until) > now)) {
          await this.storage.delete(key);
          return false;
        }
        return true;
      };
      const jti = url.searchParams.get("jti") || "";
      if (/^[A-Za-z0-9_-]{8,128}$/.test(jti) && (await check("oauth_revoked:" + jti))) {
        return Response.json({ revoked: true });
      }
      const clientId = url.searchParams.get("cid") || "";
      if (/^[A-Za-z0-9_-]{8,128}$/.test(clientId) && (await check("oauth_revoked:client:" + clientId))) {
        return Response.json({ revoked: true });
      }
      // Access tokens issued for a device before its credential was rotated, disabled or removed.
      const deviceId = url.searchParams.get("did") || "";
      const issuedMs = Number(url.searchParams.get("iat_ms") || 0);
      if (validDeviceId(deviceId) && Number.isFinite(issuedMs) && issuedMs > 0) {
        const rec = await this.storage.get<{ at?: number; until?: number }>("oauth_revoked:device:" + deviceId);
        if (rec && Number(rec.until) > now && Number(rec.at) >= issuedMs) {
          return Response.json({ revoked: true });
        }
      }
      return Response.json({ revoked: false });
    }

    if (request.method === "GET" && path === "/oauth/clients") {
      const rows = await this.storage.list<Record<string, unknown>>({ prefix: "oauth_client:" });
      const clients = [...rows.values()]
        .filter((r) => r && typeof r.client_id === "string")
        .map((r) => ({
          client_id: r.client_id,
          client_name: r.client_name,
          redirect_uris: r.redirect_uris,
          token_endpoint_auth_method: r.token_endpoint_auth_method,
          issued_at: r.issued_at,
        }));
      return Response.json({ clients }, { headers: { "cache-control": "no-store" } });
    }

    if (request.method === "POST" && path === "/oauth/revoke-client") {
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return Response.json({ error: "invalid_client" }, { status: 400 });
      const clientKey = "oauth_client:" + id;
      const existed = (await this.storage.get<unknown>(clientKey)) !== undefined;
      if (existed) {
        await this.storage.delete(clientKey);
        // A revoked client's access tokens are stateless JWTs, and its id is never reused: deny it permanently rather than
        // guessing how long an access token issued under an earlier configuration could still live.
        await this.storage.put("oauth_revoked:client:" + id, { until: Number.MAX_SAFE_INTEGER });
      }
      let revokedRefresh = 0;
      try {
        revokedRefresh = await this.deleteRefreshTokens((rec) => rec.client_id === id);
        await this.storage.delete("oauth_refresh_index:" + id);
      } catch {}
      return Response.json({ ok: true, removed: existed, revokedRefresh }, { headers: { "cache-control": "no-store" } });
    }

    if (request.method === "POST" && path === "/oauth/revoke-device") {
      const id = url.searchParams.get("id") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const now = Date.now();
      const accessTtlMs = Math.max(60, Number(this.env.OAUTH_ACCESS_TTL_S ?? 3600) || 3600) * 1000;
      await this.storage.put("oauth_revoked:device:" + id, { at: now, until: now + accessTtlMs + 60_000 });
      let removed = 0;
      try {
        removed = await this.deleteRefreshTokens((rec) => rec.device_id === id);
      } catch {}
      return Response.json({ ok: true, removed });
    }

    if (request.method === "POST" && path === "/register") {
      const id = url.searchParams.get("id") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const now = Date.now();
      this.online.set(id, { seenAt: now });
      await this.persist();
      const rec = this.anon.get(id);
      if (rec) {
        const stale = rec.lastSeenAt === null || now - rec.lastSeenAt > ANON_SEEN_PERSIST_MS;
        rec.lastSeenAt = now;
        if (stale) await this.persistAnon();
      }
      return Response.json({ ok: true, deviceId: id });
    }

    if (request.method === "POST" && path === "/unregister") {
      const id = url.searchParams.get("id") || "";
      this.online.delete(id);
      await this.persist();
      return Response.json({ ok: true, deviceId: id });
    }

    // The fleets that exist. The list lives here so the operator can see
    // them: each fleet is its own object, and there is no way to enumerate
    // objects.
    // ---- what the gateway has used this month ----
    //
    // The counts are added by whoever made them: the Worker adds the requests
    // it served, each Durable Object adds the requests it served and how long
    // it was busy, and the fleet routes add the R2 calls they made.
    // They are added in batches, because a write per request would itself cost
    // more than it measures.
    if (request.method === "POST" && path === "/usage-add") {
      const body = (await readJsonObject(request)) as Partial<UsageCounts>;
      const add: Partial<UsageCounts> = {};
      for (const key of ["gatewayRequests", "doRequests", "doActiveMs", "r2Writes", "r2Reads", "doRowsWritten", "doRowsRead"] as const) {
        const value = Number((body as Record<string, unknown>)[key] ?? 0);
        if (Number.isFinite(value) && value > 0) add[key] = Math.floor(value);
      }
      await this.addUsage(add);
      return Response.json({ ok: true });
    }
    if (request.method === "GET" && path === "/usage") {
      // Answered from the last measure of the bucket; the listing that renews it runs in an alarm (see
      // `measureStorage`), so that what the guard asks for is never held up by it.
      const measured = await this.readMeasure();
      await this.armMeasure(measured);
      const counts = await this.readUsage(monthKey(), measured ?? {});
      const cost = costOf(counts);
      const budget = monthlyBudget(this.env as unknown as Record<string, string | undefined>);
      // Where the month is going, said before the budget stops the fleets and not after.
      const projection = projectMonth(counts, budget);
      return Response.json({
        month: monthKey(),
        counts,
        cost,
        budgetUsd: budget,
        spentUsd: cost.total,
        // How the figure for the bucket was got: when, and whether the listing was cut short (it is then "at least").
        r2MeasuredAt: measured?.at ?? null,
        r2StoredTruncated: measured?.truncated === true,
        remainingUsd: Math.round((budget - cost.total) * 100) / 100,
        overBudget: cost.total >= budget,
        projectedUsd: projection ? projection.usd : null,
        projectionWarning: projection?.warn === true,
        ...(projection?.warn
          ? {
              warning:
                "at this month's pace the bill reaches $" + projection.usd.toFixed(2) + ", past the $" + budget.toFixed(2) +
                " budget: the fleets will be stopped before the month ends unless it is raised (FLEET_MONTHLY_BUDGET_USD) or the load falls",
            }
          : {}),
      });
    }

    if (request.method === "GET" && path === "/fleets") {
      return Response.json({ fleets: [...this.fleets].sort() });
    }
    if (request.method === "POST" && (path === "/fleet-add" || path === "/fleet-remove")) {
      const id = url.searchParams.get("id") || "";
      if (!validFleetId(id)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
      if (path === "/fleet-add") this.fleets.add(id);
      else {
        this.fleets.delete(id);
        // A fleet that is gone keeps no device.
        let freed = false;
        for (const rec of this.anon.values()) {
          if (rec.keptBy?.includes(id)) {
            rec.keptBy = rec.keptBy.filter((f) => f !== id);
            if (rec.keptBy.length === 0) delete rec.keptBy;
            freed = true;
          }
        }
        if (freed) await this.persistAnon();
        // A fleet that no longer exists cannot be reached as a device.
        if (this.fleetBuddies.delete(id)) await this.persistFleetBuddies();
        // ...and a fleet that is gone is not paused: the name may be made again.
        if (this.pausedFleets.delete(id)) await this.persistPaused();
        if (this.rollCalls.delete(id)) await this.persistRollCalls();
      }
      await this.persistFleets();
      return Response.json({ ok: true, fleets: this.fleets.size });
    }

    // Whether the fleet is paused, as the operator last said. The Worker reads it
    // from the snapshot and answers for a paused fleet itself.
    if (request.method === "POST" && path === "/fleet-paused") {
      const id = url.searchParams.get("id") || "";
      if (!validFleetId(id)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
      const want = url.searchParams.get("paused") === "1";
      const had = this.pausedFleets.has(id);
      if (want && !had) this.pausedFleets.add(id);
      if (!want && had) this.pausedFleets.delete(id);
      if (want !== had) await this.persistPaused();
      // A window belongs to one pause: resuming (or pausing again) ends it.
      if (want !== had && this.rollCalls.delete(id)) await this.persistRollCalls();
      return Response.json({ ok: true, paused: want });
    }

    // The operator has opened a roll-call on a paused fleet: its members' keys are noted for `ms` from now. The window is
    // short and bounded here too, so that a caller of this route cannot open one longer than the fleet's object would. It is
    // given as a length and not as a time: the object that opened it and this one keep their own clocks, and the window must
    // not be refused because the two do not agree to the second (it is counted from here, after the round trip). A caller of an
    // earlier build also sends `until`, which is ignored.
    if (request.method === "POST" && path === "/fleet-roll-call") {
      const id = url.searchParams.get("id") || "";
      if (!validFleetId(id)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
      const asked = url.searchParams.get("ms");
      let until: number;
      if (asked !== null) {
        const ms = Number(asked);
        if (!Number.isSafeInteger(ms) || ms <= 0 || ms > ROLL_CALL_MS) {
          return Response.json({ error: "ms must be a whole number of milliseconds, at most " + ROLL_CALL_MS }, { status: 400 });
        }
        until = Date.now() + ms;
      } else {
        // A caller of an earlier build gives only the end, and it is held to the earlier rule: soon, and not far off.
        const given = Number(url.searchParams.get("until"));
        const now = Date.now();
        if (!Number.isSafeInteger(given) || given <= now || given > now + ROLL_CALL_MS + 60_000) {
          return Response.json({ error: "ms is a whole number of milliseconds, at most " + ROLL_CALL_MS }, { status: 400 });
        }
        until = given;
      }
      this.rollCalls.set(id, until);
      await this.persistRollCalls();
      return Response.json({ ok: true, until });
    }

    // Whether an id is already spoken for. A fleet is reached as a device
    // under its own name, so the two namespaces must not overlap.
    if (request.method === "GET" && path === "/name-taken") {
      const id = url.searchParams.get("id") || "";
      const kind = url.searchParams.get("kind") || "";
      if (kind === "fleet") {
        return Response.json({ taken: this.tokens.has(id) || this.anon.has(id), by: "device" });
      }
      if (kind === "device") {
        const byFleet = this.fleets.has(id) || this.fleetBuddies.has(id);
        return Response.json({ taken: byFleet, by: byFleet ? "fleet" : "" });
      }
      return Response.json({ error: "kind is fleet or device" }, { status: 400 });
    }

    // A fleet may be reached as a device: the operator gives it a token, and
    // a client that presents it talks to the fleet's primary. The token is
    // kept here, with the device tokens, because this is where the gateway
    // looks when it is deciding who is calling.
    if (request.method === "GET" && path === "/fleet-buddies") {
      return Response.json({ buddies: RegistryDO.verifiersOnly(this.fleetBuddies) });
    }
    if (request.method === "POST" && path === "/fleet-buddy") {
      const id = url.searchParams.get("id") || "";
      if (!validFleetId(id)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
      const body = (await readJsonObject(request)) as { token?: unknown };
      const token = typeof body.token === "string" ? body.token.trim() : "";
      if (token === "") {
        this.fleetBuddies.delete(id);
        await this.persistFleetBuddies();
        return Response.json({ ok: true, cleared: true });
      }
      if (token.length < 8 || token.length > 256 || !/^[\x21-\x7e]+$/.test(token)) {
        return Response.json({ error: "a token is 8 to 256 printable characters" }, { status: 400 });
      }
      if (pepperFrom(this.env) === null) return pepperMissingResponse();
      this.fleetBuddies.set(id, await verifierFor(this.env, "fleet", token));
      await this.persistFleetBuddies();
      return Response.json({ ok: true });
    }

    // A device may create only a few fleets an hour. The counter lives here
    // because this object is the one shared by every device: a counter kept
    // in the fleet's own object would be fresh for every new fleet, and so
    // would never count anything.
    if (request.method === "POST" && path === "/fleet-created") {
      const id = url.searchParams.get("id") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      return Response.json({ ok: true, count: this.fleetCreates.record(id) });
    }

    if (request.method === "GET" && path === "/fleet-count") {
      const id = url.searchParams.get("id") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      return Response.json({ count: this.fleetCreates.count(id) });
    }

    if (request.method === "GET" && path === "/devices") {
      this.sweep();
      // Anonymous ids are never shown to an operator.
      return Response.json({ devices: [...this.online.keys()].filter((id) => !this.anon.has(id)) });
    }

    // ---- device registry (admin UI) ----

    // A device that proves itself to the fleet is still in use, even though
    // it never opens a tunnel. Without this it would be collected as unused
    // and the fleet would lose its members.
    if (request.method === "POST" && path === "/anon/seen") {
      const id = url.searchParams.get("id") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const rec = this.anon.get(id);
      if (!rec) return Response.json({ ok: true, seen: false });
      rec.lastSeenAt = Date.now();
      await this.persistAnon();
      return Response.json({ ok: true, seen: true });
    }

    // A fleet says whether an anonymous device is the device of one of its callers (set at the claim, taken back when the key leaves the roster).
    if (request.method === "POST" && path === "/anon/keep") {
      const id = url.searchParams.get("id") || "";
      const fleet = url.searchParams.get("fleet") || "";
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      if (!validFleetId(fleet)) return Response.json({ error: "invalid fleet id" }, { status: 400 });
      const rec = this.anon.get(id);
      if (!rec) return Response.json({ ok: true, kept: false });
      const on = url.searchParams.get("on") === "1";
      const had = rec.keptBy ?? [];
      const next = on ? [...new Set([...had, fleet])].slice(-MAX_KEPT_BY) : had.filter((f) => f !== fleet);
      if (next.length !== had.length || next.some((f, i) => f !== had[i])) {
        if (next.length > 0) rec.keptBy = next;
        else delete rec.keptBy;
        await this.persistAnon();
      }
      return Response.json({ ok: true, kept: next.length > 0 });
    }

    // Which fleets keep each anonymous device as their caller's (a fleet that is another's is a reason not to cut the device off).
    if (request.method === "GET" && path === "/anon/kept") {
      const kept: Record<string, string[]> = {};
      for (const [id, rec] of this.anon) if (rec.keptBy && rec.keptBy.length > 0) kept[id] = [...rec.keptBy];
      return Response.json({ kept });
    }

    // ---- mail (src/mail-routes.ts). Reached only through the REGISTRY binding, never from outside. ----

    if (request.method === "POST" && path === "/mail/provision") {
      const body = (await readJsonObject(request)) as { deviceId?: unknown };
      const id = String(body.deviceId ?? "");
      if (!validDeviceId(id) || !this.tokens.has(id)) return Response.json({ error: "unknown device" }, { status: 404 });
      // A box is for a device someone registered: an anonymous one costs nothing to make, and a virtual one has no owner.
      if (this.anon.has(id) || this.virtual.has(id)) return Response.json({ error: "mail-anonymous" }, { status: 409 });
      const have = this.mailAliasOf.get(id);
      if (have) return Response.json({ alias: have });
      const key = await aliasKey(this.env);
      if (key === null) return pepperMissingResponse();
      const alias = await pickAlias(key, id, (a) => this.mailAliases.has(a) || this.mailRetired.has(a));
      // The derivation awaits: look again, as another request for this device (or its removal) may have run meanwhile.
      const meanwhile = this.mailAliasOf.get(id);
      if (meanwhile) return Response.json({ alias: meanwhile });
      if (!this.tokens.has(id)) return Response.json({ error: "unknown device" }, { status: 404 });
      this.mailAliases.set(alias, id);
      this.mailAliasOf.set(id, alias);
      await this.persistMailAliases();
      return Response.json({ alias });
    }

    if (request.method === "GET" && path === "/mail/resolve") {
      const alias = url.searchParams.get("alias") || "";
      const id = this.mailAliases.get(alias);
      if (!id) return Response.json({ state: this.mailRetired.has(alias) ? "retired" : "unknown" }, { status: 404 });
      return Response.json({ deviceId: id, state: this.disabled.has(id) ? "disabled" : "ok" });
    }

    // The aliases that have a mailbox to look after, for the daily retention pass.
    if (request.method === "GET" && path === "/mail/aliases") {
      return Response.json({ aliases: [...this.mailAliases.keys()] });
    }

    // Every device's sends in a day, against MAIL_SEND_GLOBAL_PER_DAY. A negative n gives recipients back.
    if (request.method === "POST" && path === "/mail/send-admit") {
      const body = (await readJsonObject(request)) as { n?: unknown };
      const n = Number(body.n);
      if (!Number.isSafeInteger(n) || n === 0 || Math.abs(n) > 100) return Response.json({ error: "invalid n" }, { status: 400 });
      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      if (this.mailSendDay.day !== day) this.mailSendDay = { day, count: 0 };
      const cap = mailLimits(this.env).sendGlobalPerDay;
      if (n > 0 && cap > 0 && this.mailSendDay.count + n > cap) {
        const retry = Math.max(1, Math.ceil((Date.parse(day) + 86_400_000 - now) / 1000));
        return Response.json({ error: "send-limit-global", retry_after: retry }, { status: 429 });
      }
      this.mailSendDay.count = Math.max(0, this.mailSendDay.count + n);
      await this.storage.put("mail-send-day", this.mailSendDay);
      return Response.json({ ok: true, remainingToday: cap > 0 ? Math.max(0, cap - this.mailSendDay.count) : null });
    }

    if (request.method === "GET" && path === "/map") {
      // Expire anonymous devices here too: this is what the entry authenticates
      // against, so a deleted one stops working within the cache TTL.
      await this.gcAnon();
      const now = Date.now();
      return Response.json({
        map: RegistryDO.verifiersOnly(this.tokens),
        anonymous: [...this.anon.keys()],
        online: [...this.online.keys()],
        // Each is a device and the address that was locked out of it (see `anonLockKey`).
        // key -> when the lock ends, so that the Worker can say when to come back.
        locked: Object.fromEntries([...this.anonLockedUntil].filter(([, until]) => until > now)),
        // The codes devices had before they were made again, still good for a while.
        previous: Object.fromEntries([...this.prevTokens].filter(([, p]) => p.until > now).map(([id, p]) => [id, p.verifier])),
        buddies: RegistryDO.verifiersOnly(this.fleetBuddies),
        paused: [...this.pausedFleets],
        // fleetId -> when its roll-call window ends: only the windows still open.
        rollCall: Object.fromEntries([...this.rollCalls].filter(([id, until]) => until > now && this.pausedFleets.has(id))),
        // Read on every request the Worker gates, so they come in the same
        // answer instead of an ask of their own each.
        blocked: [...this.blockedIps].sort(),
        disabled: [...this.disabled],
      });
    }

    // ---- anonymous devices ----

    if (request.method === "POST" && path === "/anon/create") {
      const policy = anonConfig(this.env);
      if (!policy.enabled) return Response.json({ error: "anonymous devices are disabled" }, { status: 403 });
      const body = (await readJsonObject(request)) as { ip?: unknown; exempt?: unknown };
      const ip = String(body.ip || "unknown").slice(0, 64);
      const now = Date.now();
      await this.gcAnon();

      // Per-IP creation limit, held here so it is global rather than per isolate.
      // A device that is about to join a fleet is exempt: the Worker has
      // checked the invite, and the fleet has limits of its own.
      const recent = body.exempt === true ? [] : (this.anonCreates.get(ip) || []).filter((t) => now - t < policy.createWindowMs);
      if (recent.length >= policy.createMax) {
        const retry = Math.max(1, policy.createWindowMs - (now - recent[0]));
        return Response.json(
          { error: "rate limited", retry_after_ms: retry },
          { status: 429, headers: { "retry-after": String(Math.ceil(retry / 1000)) } },
        );
      }
      if (this.deviceCount() >= policy.maxDevices) {
        return Response.json({ error: "device limit reached", max_devices: policy.maxDevices }, { status: 503 });
      }

      let id = "";
      do id = "anon-" + randomHex(8);
      while (this.tokens.has(id) || this.virtual.has(id));
      if (pepperFrom(this.env) === null) return pepperMissingResponse();
      // The code is answered once, here; what is kept is its verifier.
      const token = randomDeviceCode();
      this.tokens.set(id, await verifierFor(this.env, "device", token));
      this.anon.set(id, { ref: randomHex(12), createdAt: now, lastSeenAt: null, long: true });
      recent.push(now);
      this.anonCreates.set(ip, recent);
      this.pruneCreates(now, policy.createWindowMs);
      // Token first: an anonymous record without a token is discarded on load,
      // the reverse would be a device nobody can see.
      await this.persistTokens();
      await this.persistAnon();
      return Response.json({ deviceId: id, token }, { status: 201 });
    }

    if (request.method === "GET" && path === "/anon/list") {
      this.sweep();
      await this.gcAnon();
      const policy = anonConfig(this.env);
      const now = Date.now();
      const devices = [...this.anon.entries()]
        .map(([id, rec]) => ({
          // The id is for the gateway, which needs it to tell a fleet's space
          // from a stray; it is stripped before the list reaches a page.
          id,
          ref: rec.ref,
          online: this.online.has(id),
          disabled: this.disabled.has(id),
          // Whether any address is locked out of it right now.
          locked: this.lockedOut(id, now),
          createdAt: rec.createdAt,
          lastSeenAt: rec.lastSeenAt,
        }))
        .sort((a, b) => a.createdAt - b.createdAt);
      return Response.json({ devices, count: this.deviceCount(), max_devices: policy.maxDevices });
    }

    // Internal only (the entry never exposes it): ref -> id, so the admin API
    // can act on an anonymous device without the UI ever holding the id.
    if (request.method === "GET" && path === "/anon/resolve") {
      const ref = url.searchParams.get("ref") || "";
      for (const [id, rec] of this.anon) {
        if (rec.ref === ref) return Response.json({ deviceId: id });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }

    // A wrong device code for an anonymous device.
    //
    // Two locks, for two attackers. Too many misses from one address lock that address out of the device
    // for the window: a stranger's wrong codes lock the stranger, never the member whose code is right.
    // And a device whose code is still the old six characters (about 31 bits, so guessable online by
    // enough addresses, each with a count of its own) is also locked for everyone when the misses from all
    // addresses together pass a ceiling: addresses are cheap (a /48 is 65,536 of the blocks counted), the
    // device's code is not. A 25-character code has no such ceiling: it cannot be guessed, and a lock for
    // everyone would hand a stranger the lever back. Enforced here, globally, rather than per isolate.
    if (request.method === "POST" && path === "/anon/fail") {
      const id = url.searchParams.get("id") || "";
      const rec = this.anon.get(id);
      if (!rec) return Response.json({ locked: false });
      const policy = anonConfig(this.env);
      const now = Date.now();
      const key = anonLockKey(id, url.searchParams.get("ip") || "");
      let deviceLocked = false;
      if (rec.long !== true) {
        const all = (this.anonDeviceMisses.get(id) || []).filter((t) => now - t < policy.authLockMs);
        all.push(now);
        this.anonDeviceMisses.set(id, all);
        if (all.length >= policy.legacyMaxFailures) {
          this.anonLockedUntil.set(anonDeviceLockKey(id), now + policy.authLockMs);
          // What the device-wide lock covers, the per-address ones need not say.
          this.dropAddressLocks(id);
          deviceLocked = true;
        }
      }
      // The misses of one address. Nothing with a miss in the window is ever forgotten to make room: when
      // the map is full of such entries a new address is not tracked on its own, and its misses count only
      // in the device's total above (which is why that total is kept for the codes that can be guessed).
      let addressLocked = false;
      const known = this.anonFailures.get(key);
      if (known !== undefined || this.anonFailures.size < MAX_MISS_KEYS || this.pruneFailures(now, policy.authLockMs) < MAX_MISS_KEYS) {
        const misses = (known || []).filter((t) => now - t < policy.authLockMs);
        misses.push(now);
        // Re-inserted, so the oldest in the map is the one that has been quiet longest.
        this.anonFailures.delete(key);
        this.anonFailures.set(key, misses);
        if (misses.length >= policy.authMaxFailures) {
          this.anonLockedUntil.set(key, now + policy.authLockMs);
          addressLocked = true;
          this.capLocks(id, rec.long !== true, now, policy.authLockMs);
        }
      }
      return Response.json({ locked: deviceLocked || addressLocked || (this.anonLockedUntil.get(anonDeviceLockKey(id)) || 0) > now });
    }

    // A device is made again: it is given a new 25-character code, and the code it had keeps working for a
    // day, so that everything that holds it (a space, the agent) can be given the new one without a gap.
    //
    // The new code is the caller's own proposal, so that a call whose answer was lost can be made again
    // with the same proposal and be told it has succeeded, without a second code replacing the first (and
    // the original code dropping at once). Only the CURRENT code may ask: the one it replaced, which works
    // for the day, may not, or whoever held it could take the device and the owner's new code would die
    // when the day ended. The one thing the replaced code may do is repeat a call that already succeeded.
    // The operator (the Worker says so, having checked its credential) needs no code and is not held up
    // by a lock: it clears the locks, which a stranger who knows the id may have been holding.
    if (request.method === "POST" && path === "/anon/rotate") {
      const id = url.searchParams.get("id") || "";
      if (!this.anon.has(id) || !this.tokens.has(id)) return Response.json({ error: "not an anonymous device" }, { status: 404 });
      if (pepperFrom(this.env) === null) return pepperMissingResponse();
      const body = (await readJsonObject(request)) as { proposed?: unknown; presented?: unknown; operator?: unknown; revoke_previous?: unknown };
      const operator = body.operator === true;
      // For the operator only: the code the device had stops working now, not in a day. For a device whose code
      // has leaked or been taken, a day of grace is a day for whoever holds it. (A migration keeps the day.)
      const revoke = operator && body.revoke_previous === true;
      let proposed = typeof body.proposed === "string" ? body.proposed : undefined;
      if (proposed === undefined) {
        // Only the operator may leave the code to the gateway: a device's call must be repeatable.
        if (!operator) return Response.json({ error: "propose a code: 25 characters of 0-9 and A-Z" }, { status: 400 });
        proposed = randomDeviceCode();
      }
      if (proposed.length !== ANON_TOKEN_LENGTH || ![...proposed].every((c) => ANON_TOKEN_ALPHABET.includes(c))) {
        return Response.json({ error: "the code must be " + ANON_TOKEN_LENGTH + " characters of 0-9 and A-Z" }, { status: 400 });
      }
      // Everything that waits is done before anything is read or set, so that two asks at once cannot both pass.
      const proposedV = await verifierFor(this.env, "device", proposed);
      const presentedV = typeof body.presented === "string" && body.presented ? await verifierFor(this.env, "device", body.presented) : "";
      const now = Date.now();
      const current = this.tokens.get(id)!;
      const before = this.prevTokens.get(id);
      const isCurrent = presentedV !== "" && timingSafeEq(presentedV, current);
      const isBefore = presentedV !== "" && before !== undefined && before.until > now && timingSafeEq(presentedV, before.verifier);
      if (timingSafeEq(proposedV, current) && (operator || isCurrent || isBefore)) {
        // Done already: the same proposal, repeated. Nothing changes, but for the operator asking for the old
        // code to stop now: that it does (this is also how a revocation whose answer was lost is finished).
        if (revoke && before) {
          this.prevTokens.delete(id);
          try {
            await this.persistPrevTokens(true);
          } catch {
            this.prevTokens.set(id, before);
            return Response.json({ error: "could not store the change; nothing was changed" }, { status: 503 });
          }
          return Response.json({ deviceId: id, token: proposed, previousValidMs: 0, repeated: true });
        }
        return Response.json({ deviceId: id, token: proposed, previousValidMs: before && before.until > now ? before.until - now : 0, repeated: true });
      }
      if (!operator && !isCurrent) {
        return Response.json(
          { error: isBefore ? "this code has been replaced; use the new one" : "not the device's code" },
          { status: isBefore ? 409 : 401 },
        );
      }
      if (revoke) this.prevTokens.delete(id);
      else this.prevTokens.set(id, { verifier: current, until: now + ROTATE_GRACE_MS });
      this.tokens.set(id, proposedV);
      try {
        // Previous first: a code that was replaced and not kept would be a device nobody can use.
        await this.persistPrevTokens(true);
        await this.persistTokens(true);
      } catch {
        // Nothing is said to be done that is not stored: after an eviction the object would hold the old code
        // alone, and the caller would hold a new one. What was changed in memory is put back, and so is
        // what may have been stored of it.
        this.tokens.set(id, current);
        if (before) this.prevTokens.set(id, before);
        else this.prevTokens.delete(id);
        await this.persistPrevTokens();
        return Response.json({ error: "could not store the new code; nothing was changed. Try again." }, { status: 503, headers: { "retry-after": "5" } });
      }
      if (operator) this.forgetLocks(id);
      return Response.json({ deviceId: id, token: proposed, previousValidMs: revoke ? 0 : ROTATE_GRACE_MS });
    }

    // Addresses refused at the edge of the Worker (both devices and MCP clients).
    if (path === "/blocked") {
      if (request.method === "GET") return Response.json({ ips: [...this.blockedIps].sort() });
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const given = typeof (body as { ip?: unknown })?.ip === "string" ? String((body as { ip: string }).ip) : "";
      const key = ipBlockKey(given);
      if (!key) return Response.json({ error: "not a usable address" }, { status: 400 });
      if (request.method === "POST") this.blockedIps.add(key);
      else if (request.method === "DELETE") this.blockedIps.delete(key);
      else return Response.json({ error: "method not allowed" }, { status: 405 });
      await this.storage.put("blocked-ips", [...this.blockedIps]);
      return Response.json({ ok: true, key, blocked: this.blockedIps.has(key) });
    }

    if (request.method === "GET" && path === "/disabled") {
      return Response.json({ disabled: [...this.disabled] });
    }

    // ---- file index ----
    // A download URL carries only a file id, but the metadata lives in the
    // per-device FilesDO, so this global map resolves id -> device. Entries
    // expire with their file, so a lookup after expiry returns 404 and drops
    // the entry rather than leaking it forever.

    if (request.method === "POST" && path === "/file-index") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const { fileId, deviceId, expiresAt } = (body || {}) as {
        fileId?: unknown;
        deviceId?: unknown;
        expiresAt?: unknown;
      };
      const id = String(fileId || "");
      const owner = String(deviceId || "");
      const expires = Number(expiresAt);
      if (!FILE_ID_RE.test(id)) return Response.json({ error: "invalid fileId" }, { status: 400 });
      if (!validDeviceId(owner)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      if (!Number.isFinite(expires)) return Response.json({ error: "invalid expiresAt" }, { status: 400 });
      this.fileIndex.set(id, { deviceId: owner, expiresAt: expires });
      if (this.fileIndex.size > 1000) {
        const now = Date.now();
        for (const [key, entry] of this.fileIndex) if (entry.expiresAt <= now) this.fileIndex.delete(key);
      }
      await this.persistFileIndex();
      return Response.json({ ok: true });
    }

    if (request.method === "POST" && path === "/file-unindex") {
      let id = url.searchParams.get("id") || "";
      if (!id) {
        try {
          id = String(((await request.json()) as { fileId?: unknown }).fileId || "");
        } catch {}
      }
      const removed = this.fileIndex.delete(id);
      if (removed) await this.persistFileIndex();
      return Response.json({ ok: true, removed });
    }

    if (request.method === "GET" && path === "/file-lookup") {
      const id = url.searchParams.get("id") || "";
      if (!FILE_ID_RE.test(id)) return Response.json({ error: "invalid fileId" }, { status: 400 });
      const entry = this.fileIndex.get(id);
      if (!entry) return Response.json({ error: "not found" }, { status: 404 });
      if (entry.expiresAt <= Date.now()) {
        this.fileIndex.delete(id);
        await this.persistFileIndex();
        return Response.json({ error: "expired" }, { status: 404 });
      }
      return Response.json({ deviceId: entry.deviceId });
    }

    // ---- R2 monthly budget ----
    // A hard ceiling on what the gateway will let this account spend on R2. The
    // entry asks before an upload, so one device cannot run up the bill, and the
    // bytes are released again when a file is deleted or expires.

    if (request.method === "GET" && path === "/budget") {
      this.rollBudgetMonth();
      return Response.json(this.budgetStatus());
    }

    if (request.method === "POST" && path === "/budget/admit") {
      const body = (await readJsonObject(request)) as { bytes?: unknown; classA?: unknown };
      const wantBytes = Math.max(0, Number(body.bytes) || 0);
      const wantOps = Math.max(0, Number(body.classA) || 0);
      this.rollBudgetMonth();
      const budget = r2Budget(this.env);
      const projected = r2Cost(
        {
          bytes: this.budget.bytes + wantBytes,
          classA: this.budget.classA + wantOps,
          classB: this.budget.classB,
        },
        budget,
      );
      if (projected.totalUsd > budget.budgetUsd) {
        return Response.json(
          { error: "monthly R2 budget would be exceeded", projected_usd: r2Round(projected.totalUsd), ...this.budgetStatus() },
          { status: 507 },
        );
      }
      this.budget.bytes += wantBytes;
      this.budget.classA += wantOps;
      await this.persistBudget();
      return Response.json({ ok: true, ...this.budgetStatus() });
    }

    if (request.method === "POST" && path === "/budget/release") {
      const body = (await readJsonObject(request)) as { bytes?: unknown; classA?: unknown };
      const freed = Math.max(0, Number(body.bytes) || 0);
      this.budget.bytes = Math.max(0, this.budget.bytes - freed);
      this.budget.classA += Math.max(0, Number(body.classA) || 0);
      await this.persistBudget();
      return Response.json({ ok: true, ...this.budgetStatus() });
    }

    if (request.method === "POST" && path === "/budget/ops") {
      const body = (await readJsonObject(request)) as { classA?: unknown; classB?: unknown };
      this.rollBudgetMonth();
      this.budget.classA += Math.max(0, Number(body.classA) || 0);
      this.budget.classB += Math.max(0, Number(body.classB) || 0);
      await this.persistBudget();
      return Response.json({ ok: true, ...this.budgetStatus() });
    }

    // Deactivate/activate a device (persisted). Disabled devices are rejected
    // with 403 by the gateway entry before any request reaches a tunnel/DO.
    if (request.method === "POST" && path === "/setstate") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const { deviceId, disabled } = (body || {}) as { deviceId?: unknown; disabled?: unknown };
      const id = String(deviceId || "").trim();
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      const dis = disabled === true || disabled === "true";
      if (dis) this.disabled.add(id);
      else this.disabled.delete(id);
      await this.persistDisabled();
      return Response.json({ ok: true, deviceId: id, disabled: dis });
    }

    // The devices that are connected right now.
    //
    // The device list leaves the anonymous devices out, because their ids
    // are not shown; the fleet view needs to know whether the members of a
    // fleet are connected, so it asks for them here.
    if (request.method === "GET" && path === "/online") {
      this.sweep();
      return Response.json({ online: [...this.online.keys()], disabled: [...this.disabled] });
    }

    if (request.method === "GET" && path === "/full") {
      this.sweep();
      await this.gcAnon();
      const devices = await this.deviceList();
      return Response.json({ devices, count: this.deviceCount(), max_devices: anonConfig(this.env).maxDevices });
    }

    if (request.method === "POST" && path === "/upsert") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
      const { deviceId, token, replaces } = (body || {}) as { deviceId?: unknown; token?: unknown; replaces?: unknown };
      const id = String(deviceId || "").trim();
      const tok = String(token || "").trim();
      const old = String(replaces || "").trim();
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      // A rename (id changed in the UI) replaces a registered device in one step,
      // so it still works with the registry full.
      const renaming = old !== "" && old !== id && this.tokens.has(old) && !this.anon.has(old) && !this.virtual.has(old);
      // A rename may come without a token: the device keeps the one it has.
      // Anything else needs a token to store.
      if (tok.length > TOKEN_MAX || (!tok && !renaming)) {
        return Response.json({ error: "token must be 1-" + TOKEN_MAX + " chars" }, { status: 400 });
      }
      // The anonymous namespace is the gateway's: an admin-made "anon-..." device
      // would be indistinguishable from one, and overwriting a live anonymous
      // device would hijack it.
      if (ANON_ID_RE.test(id) || this.anon.has(id)) {
        return Response.json({ error: "device ids starting with anon- are reserved for anonymous devices" }, { status: 400 });
      }
      if (tok && pepperFrom(this.env) === null) return pepperMissingResponse();
      await this.gcAnon();
      const max = anonConfig(this.env).maxDevices;
      if (!this.tokens.has(id) && !renaming && this.deviceCount() >= max) {
        return Response.json({ error: "device limit reached (" + max + " devices, registered and anonymous)", max_devices: max }, { status: 409 });
      }
      const before = this.tokens.get(id);
      const stored = tok ? await verifierFor(this.env, "device", tok) : (this.tokens.get(old) as string);
      this.tokens.set(id, stored);
      if (renaming) {
        this.tokens.delete(old);
        this.online.delete(old);
        // The mailbox is named by its alias, so it follows the device untouched; only the owner changes. A device the new id
        // replaced loses its own box.
        await this.retireMailAlias(id);
        await this.moveMailAlias(old, id);
        if (this.disabled.delete(old)) await this.persistDisabled();
        await this.persist();
      }
      await this.persistTokens();
      this.sweep();
      // Whether a device that was here now answers to another token: the
      // entry drops a tunnel the old token opened.
      const rotated = before !== undefined && before !== stored;
      return Response.json({ ok: true, rotated, renamed: renaming, devices: await this.deviceList() });
    }

    if (request.method === "POST" && path === "/remove") {
      let id = "";
      try {
        const body = (await request.json()) as { deviceId?: unknown };
        id = String((body && body.deviceId) || "").trim();
      } catch {
        id = url.searchParams.get("id") || "";
      }
      if (!validDeviceId(id)) return Response.json({ error: "invalid deviceId" }, { status: 400 });
      await this.removeDevice(id);
      this.sweep();
      return Response.json({ ok: true, devices: await this.deviceList() });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  }

  /** Devices that count against MAX_DEVICES: registered and anonymous, not virtual. */
  private deviceCount(): number {
    let n = 0;
    for (const id of this.tokens.keys()) if (!this.virtual.has(id)) n++;
    return n;
  }

  private async persistMailAliases(): Promise<void> {
    await this.storage.put("mail-aliases", Object.fromEntries(this.mailAliases));
    await this.storage.put("mail-retired", Object.fromEntries(this.mailRetired));
  }

  /** A renamed device keeps its mailbox: the alias now answers to the new id. */
  private async moveMailAlias(from: string, to: string): Promise<void> {
    const alias = this.mailAliasOf.get(from);
    if (!alias) return;
    this.mailAliasOf.delete(from);
    this.mailAliasOf.set(to, alias);
    this.mailAliases.set(alias, to);
    await this.persistMailAliases();
  }

  /**
   * A removed device's alias is retired for good (so a later device with the same id cannot be handed its mail) and its mailbox
   * is emptied. The purge runs after the answer; if it fails, the mailbox's own retention still ends the mail.
   */
  private async retireMailAlias(id: string): Promise<void> {
    const alias = this.mailAliasOf.get(id);
    if (!alias) return;
    this.mailAliasOf.delete(id);
    this.mailAliases.delete(alias);
    this.mailRetired.set(alias, Date.now());
    await this.persistMailAliases();
    const ns = this.env.MAILBOX;
    if (ns) {
      this.ctx.waitUntil(
        ns
          .get(ns.idFromName(alias))
          .fetch("https://mailbox/purge", { method: "POST", headers: { "x-mail-alias": alias } })
          .then((r) => {
            if (!r.ok) console.error("mail purge failed " + JSON.stringify({ alias, status: r.status }));
            return r.body?.cancel();
          })
          .catch(() => console.error("mail purge failed " + JSON.stringify({ alias }))),
      );
    }
  }

  private async removeDevice(id: string): Promise<void> {
    await this.retireMailAlias(id);
    this.tokens.delete(id);
    const hadPrev = this.prevTokens.delete(id);
    this.online.delete(id);
    this.disabled.delete(id);
    const wasAnon = this.anon.delete(id);
    this.forgetLocks(id);
    if (hadPrev) await this.persistPrevTokens();
    await this.persistTokens();
    await this.persist();
    await this.persistDisabled();
    if (wasAnon) await this.persistAnon();
  }

  /**
   * Delete anonymous devices nobody is using: never connected within
   * ANON_UNUSED_TTL_MS of creation, or offline for ANON_IDLE_TTL_MS. Without
   * this, abandoned `prime connect` runs would fill the device cap for good.
   */
  private async gcAnon(): Promise<void> {
    if (this.anon.size === 0) return;
    const policy = anonConfig(this.env);
    const now = Date.now();
    this.sweep();
    const doomed: string[] = [];
    for (const [id, rec] of this.anon) {
      if (this.online.has(id)) continue;
      // The device of a fleet's caller never connects and is used when its machine calls, which may be once a month.
      if (rec.keptBy !== undefined && rec.keptBy.length > 0) continue;
      const age = rec.lastSeenAt === null ? now - rec.createdAt : now - rec.lastSeenAt;
      const ttl = rec.lastSeenAt === null ? (rec.long ? policy.unusedTtlMs : Math.min(policy.unusedTtlMs, LEGACY_PENDING_TTL_MS)) : policy.idleTtlMs;
      if (age > ttl) doomed.push(id);
    }
    for (const id of doomed) {
      this.prevTokens.delete(id);
      this.tokens.delete(id);
      this.online.delete(id);
      this.disabled.delete(id);
      this.anon.delete(id);
      this.forgetLocks(id);
    }
    // A code that was replaced stops working when its day is over; the device then has only a long one.
    let rotated = false;
    for (const [id, p] of this.prevTokens) {
      if (p.until > now) continue;
      this.prevTokens.delete(id);
      const rec = this.anon.get(id);
      if (rec) rec.long = true;
      rotated = true;
    }
    if (rotated) {
      await this.persistPrevTokens();
      await this.persistAnon();
    }
    if (doomed.length) {
      await this.persistPrevTokens();
      await this.persistTokens();
      await this.persist();
      await this.persistDisabled();
      await this.persistAnon();
    }
    for (const [id, until] of this.anonLockedUntil) if (until <= now) this.anonLockedUntil.delete(id);
  }

  /** Whether any address is locked out of the device. */
  private lockedOut(id: string, now: number): boolean {
    const prefix = id + "|";
    for (const [key, until] of this.anonLockedUntil) if (until > now && key.startsWith(prefix)) return true;
    return false;
  }

  /** Forget every miss and lock held against a device that is gone. */
  private forgetLocks(id: string): void {
    const prefix = id + "|";
    for (const key of [...this.anonFailures.keys()]) if (key.startsWith(prefix)) this.anonFailures.delete(key);
    for (const key of [...this.anonLockedUntil.keys()]) if (key.startsWith(prefix)) this.anonLockedUntil.delete(key);
    this.anonDeviceMisses.delete(id);
  }

  /**
   * Drop the misses that have aged out of the window, and say how many are left. Only those: an entry
   * with a miss inside the window is never dropped to make room (see `/anon/fail`). Looked at once a
   * second at most, so a full map costs a scan a second and not one for each miss.
   */
  private lastMissPrune = 0;
  private pruneFailures(now: number, windowMs: number): number {
    if (now - this.lastMissPrune >= 1000 || now < this.lastMissPrune) {
      this.lastMissPrune = now;
      for (const [key, times] of this.anonFailures) {
        if (!times.some((t) => now - t < windowMs)) this.anonFailures.delete(key);
      }
    }
    return this.anonFailures.size;
  }

  /** Forget the locks held against single addresses of a device. */
  private dropAddressLocks(id: string): void {
    const prefix = id + "|";
    const wide = anonDeviceLockKey(id);
    for (const key of [...this.anonLockedUntil.keys()]) if (key.startsWith(prefix) && key !== wide) this.anonLockedUntil.delete(key);
  }

  /**
   * Bound the locks held. They all ride in every answer of `/map`, and each costs an attacker only
   * the misses that make it. Past a few locked addresses for one device, a device with a short code is
   * locked for everyone (the address locks are then redundant and dropped); a long code's oldest locks are
   * let go, which costs nothing, since it cannot be guessed. The whole is capped too.
   */
  private capLocks(id: string, legacy: boolean, now: number, lockMs: number): void {
    const prefix = id + "|";
    const wide = anonDeviceLockKey(id);
    const mine = [...this.anonLockedUntil].filter(([key]) => key.startsWith(prefix) && key !== wide);
    if (mine.length > MAX_LOCKED_ADDRESSES) {
      if (legacy) {
        this.anonLockedUntil.set(wide, now + lockMs);
        this.dropAddressLocks(id);
      } else {
        mine.sort((a, b) => a[1] - b[1]);
        for (const [key] of mine.slice(0, mine.length - MAX_LOCKED_ADDRESSES)) this.anonLockedUntil.delete(key);
      }
    }
    if (this.anonLockedUntil.size > MAX_LOCKS) {
      const soonest = [...this.anonLockedUntil].filter(([key]) => !key.endsWith("|*")).sort((a, b) => a[1] - b[1]);
      for (const [key] of soonest.slice(0, this.anonLockedUntil.size - MAX_LOCKS)) this.anonLockedUntil.delete(key);
    }
  }

  /** Bound the per-IP creation map: drop IPs with nothing left in the window. */
  private pruneCreates(now: number, windowMs: number): void {
    if (this.anonCreates.size < 1000) return;
    for (const [ip, times] of this.anonCreates) {
      if (!times.some((t) => now - t < windowMs)) this.anonCreates.delete(ip);
    }
  }

  private async persistAnon(): Promise<void> {
    try {
      await this.storage.put("anon_devices", Object.fromEntries(this.anon));
    } catch {}
  }

  private sweep(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, rec] of this.online) {
      if (this.virtual.has(id)) continue; // virtual devices never go stale
      if (now - rec.seenAt > this.onlineTtlMs) {
        this.online.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist().catch(() => {});
  }

  private async persist(): Promise<void> {
    try {
      await this.storage.put("online", [...this.online.keys()]);
    } catch {}
  }

  /** This month's counts, kept as one small record, and what the bucket holds as last measured. */
  private async readUsage(month: string, measured?: { bytes?: number }): Promise<UsageCounts> {
    const saved = (await this.storage.get<Partial<UsageCounts> & { doMinutes?: number }>("usage:" + month)) ?? {};
    // Minutes were how busy time was once guessed: a minute with a request in
    // it counted as sixty seconds, many times what is billed. They are dropped.
    const { doMinutes: _minutes, ...counts } = saved;
    const stored = measured ?? (await this.storage.get<{ bytes?: number }>("r2storage"));
    return { ...ZERO_USAGE, ...counts, r2StoredBytes: Math.max(0, Number(stored?.bytes) || 0) };
  }

  /**
   * What the bucket holds, measured now and then rather than at every change: the bytes go up with a
   * publish and down with an eviction, in several places, and a count kept in step with all of them
   * would drift. A listing of the bucket does not, and costs a few Class A calls (counted) a day.
   *
   * It runs in this object's alarm, and not in the request that found it due: that request is the
   * guard's, which every fleet call waits on, and a listing is up to twenty calls to the bucket. The
   * first ask of the guard that finds the figure missing or old sets the alarm for now; the alarm
   * lists, and sets the next for six hours on (ten minutes on when the listing failed).
   */
  private measureArmed = false;
  private async readMeasure(): Promise<{ bytes?: number; at?: number; truncated?: boolean } | undefined> {
    return this.storage.get<{ bytes?: number; at?: number; truncated?: boolean }>("r2storage");
  }

  private async armMeasure(measured: { at?: number } | undefined): Promise<void> {
    if (!this.env.BUCKET || this.measureArmed) return;
    const now = Date.now();
    if (typeof measured?.at === "number" && now - measured.at < STORAGE_MEASURE_EVERY_MS) return;
    // A listing that failed is tried again in a few minutes, not by every ask of the guard.
    if (now >= this.measureFailedAt && now - this.measureFailedAt < STORAGE_MEASURE_RETRY_MS) return;
    await this.setMeasureAlarm(now);
  }

  private async setMeasureAlarm(at: number): Promise<void> {
    const s = this.storage as unknown as { setAlarm?: (at: number) => Promise<void> };
    try {
      await s.setAlarm?.(at);
      this.measureArmed = true;
    } catch {
      // Not set: the next ask of the guard tries again.
    }
  }

  private measureFailedAt = 0;
  async alarm(): Promise<void> {
    return this.meter.alarm(async () => {
      this.measureArmed = false;
      const bucket = this.env.BUCKET;
      if (!bucket) return;
      const now = Date.now();
      let next = now + STORAGE_MEASURE_EVERY_MS;
      try {
        const measured = await bucketBytes(bucket);
        // Written even when the measure is short (a bucket past the cap): the size is at least this.
        await this.storage.put("r2storage", { bytes: measured.bytes, at: now, truncated: measured.truncated });
        await this.addUsage({ r2Writes: measured.calls });
      } catch {
        // A bucket that cannot be listed is not measured: the guard keeps the last figure, or none.
        this.measureFailedAt = now;
        next = now + STORAGE_MEASURE_RETRY_MS;
      }
      await this.setMeasureAlarm(next);
    });
  }

  private async addUsage(add: Partial<UsageCounts>): Promise<void> {
    const month = monthKey();
    const counts = await this.readUsage(month);
    for (const key of Object.keys(add) as Array<keyof UsageCounts>) {
      if (key === "r2StoredBytes") continue; // a measure, kept apart (see `measureStorage`)
      counts[key] = (counts[key] ?? 0) + (add[key] ?? 0);
    }
    const { r2StoredBytes: _gauge, ...record } = counts;
    await this.storage.put("usage:" + month, record);
    // The month that is over is dropped: it cannot be spent against again, and
    // keeping every month for ever would be its own small bill.
    try {
      const last = await this.storage.get<number>("usageMonth");
      if (last !== undefined && last !== new Date().getUTCMonth()) {
        // Only the previous month is known by name here; prune anything older.
        const keep = new Set([month]);
        const older = await this.storage.list<Partial<UsageCounts>>({ prefix: "usage:" });
        for (const key of older.keys()) {
          if (!keep.has(key.slice("usage:".length))) await this.storage.delete(key);
        }
      }
      await this.storage.put("usageMonth", new Date().getUTCMonth());
    } catch {}
  }

  private async persistFleetBuddies(): Promise<void> {
    try {
      await this.storage.put("fleet_buddies", Object.fromEntries(this.fleetBuddies));
    } catch {}
  }

  private async persistPaused(): Promise<void> {
    try {
      await this.storage.put("paused_fleets", [...this.pausedFleets]);
    } catch {}
  }

  private async persistRollCalls(): Promise<void> {
    try {
      await this.storage.put("roll_call_fleets", Object.fromEntries(this.rollCalls));
    } catch {}
  }

  private async persistFleets(): Promise<void> {
    try {
      await this.storage.put("fleets", [...this.fleets]);
    } catch {}
  }

  /**
   * Replace every value in the map that is not yet a verifier by its verifier.
   * Returns whether anything changed. Without a pepper nothing is touched: the
   * values stay as stored, unserved and unmatched, until the secret is set.
   */
  private async migrate(map: Map<string, string>, kind: TokenKind): Promise<boolean> {
    if (pepperFrom(this.env) === null) return false;
    let changed = false;
    for (const [id, value] of map) {
      if (isVerifier(value)) continue;
      map.set(id, await verifierFor(this.env, kind, value));
      changed = true;
    }
    return changed;
  }

  /**
   * A map as it may leave this object: verifiers as they are, and anything else
   * (a value still waiting for TOKEN_PEPPER) as a placeholder no token matches.
   * The id stays listed, so a registry that cannot be checked yet still reads
   * as one that has devices - never as an open gateway.
   */
  private static verifiersOnly(map: Map<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [id, value] of map) out[id] = isVerifier(value) ? value : UNMIGRATED;
    return out;
  }

  /** The registered devices as the admin page sees them: a fingerprint, never a token. */
  private async deviceList(): Promise<Array<{ deviceId: string; fingerprint: string; online: boolean; virtual: boolean; disabled: boolean }>> {
    const out = [];
    for (const [deviceId, stored] of this.tokens) {
      if (this.anon.has(deviceId)) continue;
      out.push({
        deviceId,
        fingerprint: isVerifier(stored) ? await fingerprint(stored) : "",
        online: this.online.has(deviceId),
        virtual: this.virtual.has(deviceId),
        disabled: this.disabled.has(deviceId),
      });
    }
    return out;
  }

  /** `strict`: a failure to store is thrown, for the caller that must not say it is done when it is not. */
  private async persistPrevTokens(strict = false): Promise<void> {
    try {
      await this.storage.put("device_tokens_prev", Object.fromEntries(this.prevTokens));
    } catch (err) {
      if (strict) throw err;
    }
  }

  private async persistTokens(strict = false): Promise<void> {
    try {
      await this.storage.put("device_tokens", Object.fromEntries(this.tokens));
    } catch (err) {
      if (strict) throw err;
    }
  }

  private async persistDisabled(): Promise<void> {
    try {
      await this.storage.put("disabled", [...this.disabled]);
    } catch {}
  }

  /** Reset the per-month operation counters, keeping the standing byte count. */
  private rollBudgetMonth(): void {
    const key = monthKey();
    if (this.budget.month !== key) {
      this.budget = { month: key, bytes: this.budget.bytes, classA: 0, classB: 0 };
    }
  }

  private budgetStatus(): Record<string, unknown> {
    const budget = r2Budget(this.env);
    const cost = r2Cost(
      { bytes: this.budget.bytes, classA: this.budget.classA, classB: this.budget.classB },
      budget,
    );
    return {
      month: this.budget.month,
      bytes: this.budget.bytes,
      max_bytes: r2MaxBytes(budget),
      class_a_ops: this.budget.classA,
      class_b_ops: this.budget.classB,
      budget_usd: budget.budgetUsd,
      cost_usd: r2Round(cost.totalUsd),
      remaining_usd: r2Round(Math.max(0, budget.budgetUsd - cost.totalUsd)),
      breakdown: {
        storage_usd: r2Round(cost.storageUsd),
        class_a_usd: r2Round(cost.classAUsd),
        class_b_usd: r2Round(cost.classBUsd),
      },
    };
  }

  private async persistBudget(): Promise<void> {
    await this.storage.put("r2_budget", this.budget);
  }

  /** Maximum dynamic client registrations kept. At the cap a new registration is refused; existing clients are never evicted. */
  private static readonly MAX_OAUTH_CLIENTS = 500;
  /** Active refresh tokens kept per client; issuing another retires the oldest. */
  private static readonly MAX_REFRESH_PER_CLIENT = 20;
  private lastOAuthPruneAt = 0;
  private oauthPruneCursor: Record<string, string | undefined> = {};

  /** Remember a newly issued refresh hash for its client and retire the oldest beyond the per-client cap. */
  private async indexRefreshToken(clientId: string, hash: string): Promise<void> {
    const key = "oauth_refresh_index:" + clientId;
    const raw = await this.storage.get<{ hashes?: unknown }>(key);
    const hashes = Array.isArray(raw?.hashes)
      ? raw!.hashes.filter((h): h is string => typeof h === "string" && /^[a-f0-9]{64}$/.test(h) && h !== hash)
      : [];
    hashes.push(hash);
    while (hashes.length > RegistryDO.MAX_REFRESH_PER_CLIENT) {
      const old = hashes.shift()!;
      const rec = await this.storage.get<Record<string, unknown>>("oauth_refresh:" + old);
      if (rec && rec.client_id === clientId) await this.storage.delete("oauth_refresh:" + old);
    }
    await this.storage.put(key, { hashes });
  }

  /** Delete matching refresh rows in bounded pages (never one unbounded list of every token). */
  private async deleteRefreshTokens(match: (rec: Record<string, unknown>) => boolean): Promise<number> {
    let removed = 0;
    let start: string | undefined;
    for (let page = 0; page < 100; page++) {
      const rows = await this.storage.list<Record<string, unknown>>({ prefix: "oauth_refresh:", limit: 400, ...(start ? { startAfter: start } : {}) });
      if (rows.size === 0) break;
      const keys = [...rows.keys()];
      for (const [key, rec] of rows) {
        if (rec && match(rec)) {
          await this.storage.delete(key);
          removed++;
        }
      }
      start = keys[keys.length - 1];
      if (keys.length < 400 || !start) break;
    }
    return removed;
  }

  /** Remove expired OAuth codes/refresh tokens/revocations in bounded pages. Runs at most every five minutes per object. */
  private async pruneOAuth(now = Date.now()): Promise<void> {
    if (now - this.lastOAuthPruneAt < 5 * 60_000) return;
    this.lastOAuthPruneAt = now;
    try {
      for (const prefix of ["oauth_code:", "oauth_refresh:", "oauth_revoked:"]) {
        const start = this.oauthPruneCursor[prefix];
        const rows = await this.storage.list<Record<string, unknown>>({ prefix, limit: 500, ...(start ? { startAfter: start } : {}) });
        const remove: string[] = [];
        for (const [key, rec] of rows) {
          if (key.startsWith("oauth_code:") || key.startsWith("oauth_refresh:")) {
            const expires = Number(rec && (rec as { expires_at?: unknown }).expires_at);
            if (!Number.isFinite(expires) || expires <= now) remove.push(key);
          } else if (key.startsWith("oauth_revoked:")) {
            const until = Number(rec && (rec as { until?: unknown }).until);
            if (!Number.isFinite(until) || until <= now) remove.push(key);
          }
        }
        for (const key of remove) await this.storage.delete(key);
        const keys = [...rows.keys()];
        this.oauthPruneCursor[prefix] = keys.length >= 500 ? keys[keys.length - 1] : undefined;
      }
    } catch {}
  }

  /**
   * The gateway's OAuth access-token signing key (ES256 / P-256). It is made
   * once per gateway and kept in durable storage so every isolate signs and
   * verifies with the same key across restarts.
   */
  private oauthKey: OAuthSigningKey | null = null;
  private async oauthSigningKey(): Promise<OAuthSigningKey> {
    if (this.oauthKey) return this.oauthKey;
    const saved = await this.storage.get<OAuthSigningKey>("oauth_signing_key");
    if (saved && saved.privateJwk && saved.publicJwk && typeof saved.kid === "string") {
      this.oauthKey = saved;
      return saved;
    }
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const privateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(publicJwk)));
    const kid = b64urlBytes(new Uint8Array(digest).slice(0, 12));
    const pub = { ...publicJwk, kid, alg: "ES256", use: "sig" } as OAuthJwk;
    const priv = { ...privateJwk, kid, alg: "ES256", use: "sig" } as OAuthJwk;
    const made = { privateJwk: priv, publicJwk: pub, kid };
    await this.storage.put("oauth_signing_key", made);
    this.oauthKey = made;
    return made;
  }

  private async persistFileIndex(): Promise<void> {
    try {
      await this.storage.put("file_index", Object.fromEntries(this.fileIndex));
    } catch {}
  }
}
