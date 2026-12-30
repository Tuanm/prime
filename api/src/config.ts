// Cloudflare Worker configuration, read from env vars (wrangler secrets/vars).
// Mirrors the tunables of the Bun gateway so the two are operationally equivalent.

export interface FileLimits {
  maxUploadBytes: number; // per file
  maxExpiryMs: number; // longest lifetime
  maxPerDevice: number; // how many files one device may hold
  maxTotalBytes: number; // per-device bytes, counting expired-but-undeleted
}

export const FILE_LIMIT_DEFAULTS: FileLimits = {
  maxUploadBytes: 200 * 1024 * 1024, // 200 MiB
  maxExpiryMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  maxPerDevice: 5,
  maxTotalBytes: 500 * 1024 * 1024, // 500 MiB
};

export function fileLimits(env: Env): FileLimits {
  return {
    maxUploadBytes: num(env, "FILES_MAX_UPLOAD_BYTES", FILE_LIMIT_DEFAULTS.maxUploadBytes),
    maxExpiryMs: num(env, "FILES_MAX_EXPIRY_MS", FILE_LIMIT_DEFAULTS.maxExpiryMs),
    maxPerDevice: num(env, "FILES_MAX_PER_DEVICE", FILE_LIMIT_DEFAULTS.maxPerDevice),
    maxTotalBytes: num(env, "FILES_MAX_TOTAL_BYTES", FILE_LIMIT_DEFAULTS.maxTotalBytes),
  };
}

/**
 * The R2 billing model, and the monthly budget that caps it.
 *
 * R2 has no base fee: you pay for stored bytes and for operations. The numbers
 * below are Cloudflare's published Standard-class prices and monthly free
 * allowances (https://developers.cloudflare.com/r2/pricing/) - update them if
 * Cloudflare changes them. GB means 10^9 bytes, which is the conservative
 * reading: it makes a given byte count look larger, so the cap binds sooner.
 *
 * The budget is enforced by refusing an upload that would push the *projected*
 * month past the cap. Storage is really charged per GB-month while a file here
 * lives at most seven days, so charging a full month for every byte admitted is
 * deliberately pessimistic - that is what makes "under the budget" a guarantee
 * rather than an estimate.
 */
export interface R2Budget {
  budgetUsd: number;
  storageUsdPerGbMonth: number;
  classAUsdPerMillion: number;
  classBUsdPerMillion: number;
  freeStorageGb: number;
  freeClassA: number;
  freeClassB: number;
}

export const R2_PRICING = {
  storageUsdPerGbMonth: 0.015,
  classAUsdPerMillion: 4.5,
  classBUsdPerMillion: 0.36,
  freeStorageGb: 10,
  freeClassA: 1_000_000,
  freeClassB: 10_000_000,
};

export const R2_BUDGET_DEFAULT_USD = 5;

export function r2Budget(env: Env): R2Budget {
  return {
    budgetUsd: decimal(env, "R2_BUDGET_USD_MONTH", R2_BUDGET_DEFAULT_USD),
    ...R2_PRICING,
    // Overridable so the free allowance can be excluded deliberately (a test
    // needs a cap that a few hundred bytes can actually reach).
    freeStorageGb: decimal(env, "R2_FREE_STORAGE_GB", R2_PRICING.freeStorageGb),
  };
}

export interface R2Usage {
  bytes: number;
  classA: number;
  classB: number;
}

export interface R2Cost {
  storageUsd: number;
  classAUsd: number;
  classBUsd: number;
  totalUsd: number;
}

/** What a month at this usage would cost, free allowances deducted first. */
export function r2Cost(usage: R2Usage, budget: R2Budget): R2Cost {
  const storageUsd =
    Math.max(0, usage.bytes / 1e9 - budget.freeStorageGb) * budget.storageUsdPerGbMonth;
  const classAUsd =
    (Math.max(0, usage.classA - budget.freeClassA) / 1e6) * budget.classAUsdPerMillion;
  const classBUsd =
    (Math.max(0, usage.classB - budget.freeClassB) / 1e6) * budget.classBUsdPerMillion;
  return { storageUsd, classAUsd, classBUsd, totalUsd: storageUsd + classAUsd + classBUsd };
}

/** Bytes whose full-month storage alone would consume the budget. */
export function r2MaxBytes(budget: R2Budget): number {
  return Math.floor((budget.freeStorageGb + budget.budgetUsd / budget.storageUsdPerGbMonth) * 1e9);
}

/** Money to four decimals - cents are too coarse for file-sized costs. */
export function r2Round(usd: number): number {
  return Math.round(usd * 10000) / 10000;
}

/**
 * What the mailbox allows (src/mail-do.ts, src/mail-routes.ts). Every value is a var with a default.
 * For the four rate counters 0 turns the limit off; a size, count or retention of 0 is read as unset
 * (the default), so that no mistake can make a mailbox unbounded.
 */
export interface MailLimits {
  sendEnabled: boolean;
  sendPerHour: number;
  sendPerDay: number;
  sendGlobalPerDay: number;
  sendMaxRecipients: number;
  sendMaxBodyBytes: number;
  maxMessageBytes: number;
  maxBoxBytes: number;
  maxBoxMessages: number;
  inPerHour: number;
  retentionMs: number;
  viewMaxText: number;
}

export const MAIL_LIMIT_DEFAULTS = {
  sendPerHour: 10,
  sendPerDay: 30,
  sendGlobalPerDay: 100,
  sendMaxRecipients: 5,
  sendMaxBodyBytes: 131_072,
  maxMessageBytes: 5 * 1024 * 1024,
  maxBoxBytes: 64 * 1024 * 1024,
  maxBoxMessages: 1000,
  inPerHour: 120,
  retentionDays: 7,
  viewMaxText: 256 * 1024,
};

export function mailLimits(env: Env): MailLimits {
  const positive = (key: string, def: number): number => {
    const n = num(env, key, def);
    return n > 0 ? n : def;
  };
  // Never longer than the bucket's lifecycle (8 days) can honour: past 7 days a row would outlive its message.
  const days = Math.min(decimal(env, "MAIL_RETENTION_DAYS", MAIL_LIMIT_DEFAULTS.retentionDays), MAIL_LIMIT_DEFAULTS.retentionDays);
  return {
    // Fail closed: only an unset var or "on" leaves sending on.
    sendEnabled: (env.MAIL_SEND ?? "").trim() === "" || (env.MAIL_SEND ?? "").trim().toLowerCase() === "on",
    sendPerHour: num(env, "MAIL_SEND_PER_HOUR", MAIL_LIMIT_DEFAULTS.sendPerHour),
    sendPerDay: num(env, "MAIL_SEND_PER_DAY", MAIL_LIMIT_DEFAULTS.sendPerDay),
    sendGlobalPerDay: num(env, "MAIL_SEND_GLOBAL_PER_DAY", MAIL_LIMIT_DEFAULTS.sendGlobalPerDay),
    sendMaxRecipients: positive("MAIL_SEND_MAX_RECIPIENTS", MAIL_LIMIT_DEFAULTS.sendMaxRecipients),
    sendMaxBodyBytes: positive("MAIL_SEND_MAX_BODY_BYTES", MAIL_LIMIT_DEFAULTS.sendMaxBodyBytes),
    maxMessageBytes: positive("MAIL_MAX_MESSAGE_BYTES", MAIL_LIMIT_DEFAULTS.maxMessageBytes),
    maxBoxBytes: positive("MAIL_MAX_BOX_BYTES", MAIL_LIMIT_DEFAULTS.maxBoxBytes),
    maxBoxMessages: positive("MAIL_MAX_BOX_MESSAGES", MAIL_LIMIT_DEFAULTS.maxBoxMessages),
    inPerHour: num(env, "MAIL_IN_PER_HOUR", MAIL_LIMIT_DEFAULTS.inPerHour),
    retentionMs: Math.max(1, Math.round((days > 0 ? days : MAIL_LIMIT_DEFAULTS.retentionDays) * 86_400_000)),
    viewMaxText: positive("MAIL_VIEW_MAX_TEXT", MAIL_LIMIT_DEFAULTS.viewMaxText),
  };
}

/**
 * What the temporary mailboxes allow (src/mail-temp.ts). They are open to anyone who knows a name, so every bound is tighter
 * than a device's: a size, count or number of addresses of 0 is read as unset (the default), and only the hour counter can be
 * turned off.
 */
export interface MailTempLimits {
  enabled: boolean;
  maxAddresses: number;
  maxMessageBytes: number;
  maxBoxBytes: number;
  maxBoxMessages: number;
  inPerHour: number;
  /** How many addresses may be pushed out, an hour, to make room for new ones when the cap is reached (0 = no limit). */
  evictPerHour: number;
}

export const MAIL_TEMP_DEFAULTS = {
  maxAddresses: 200,
  maxMessageBytes: 2 * 1024 * 1024,
  maxBoxBytes: 16 * 1024 * 1024,
  maxBoxMessages: 100,
  inPerHour: 30,
  evictPerHour: 60,
};

export function mailTempLimits(env: Env): MailTempLimits {
  const positive = (key: string, def: number): number => {
    const n = num(env, key, def);
    return n > 0 ? n : def;
  };
  const device = mailLimits(env);
  return {
    // Fail closed: only an unset var or "on" leaves temporary addresses on.
    enabled: (env.MAIL_TEMP ?? "").trim() === "" || (env.MAIL_TEMP ?? "").trim().toLowerCase() === "on",
    maxAddresses: positive("MAIL_TEMP_MAX_ADDRESSES", MAIL_TEMP_DEFAULTS.maxAddresses),
    // Never above what a device's mailbox takes: the one inbound size limit still holds.
    maxMessageBytes: Math.min(positive("MAIL_TEMP_MAX_MESSAGE_BYTES", MAIL_TEMP_DEFAULTS.maxMessageBytes), device.maxMessageBytes),
    maxBoxBytes: positive("MAIL_TEMP_MAX_BOX_BYTES", MAIL_TEMP_DEFAULTS.maxBoxBytes),
    maxBoxMessages: positive("MAIL_TEMP_MAX_BOX_MESSAGES", MAIL_TEMP_DEFAULTS.maxBoxMessages),
    inPerHour: num(env, "MAIL_TEMP_IN_PER_HOUR", MAIL_TEMP_DEFAULTS.inPerHour),
    evictPerHour: num(env, "MAIL_TEMP_EVICT_PER_HOUR", MAIL_TEMP_DEFAULTS.evictPerHour),
  };
}

/** A file id: 32 lowercase hex chars - the same shape as a download ticket. */
export const FILE_ID_RE = /^[a-f0-9]{32}$/;

export function validFileId(id: string): boolean {
  return FILE_ID_RE.test(id);
}

export interface GatewayConfig {
  gatewayToken?: string; // client -> gateway auth for /mcp/*
  deviceToken?: string; // shared device -> gateway auth at WS connect (fallback)
  deviceTokens?: Map<string, string>; // per-device token map (preferred over deviceToken)
  adminToken?: string; // /devices endpoint auth (defaults to gatewayToken)
  /**
   * The fleet operator's credential. Not the gateway token: that is held by every machine and client that
   * calls the gateway, and whoever holds this one can admit members to, remove them from and delete any fleet.
   * Unset: no token runs fleets (the admin page, behind Access, and a fleet's owner device still do).
   */
  fleetOperatorToken?: string;
  /** FLEET_OPERATOR_SSO_ONLY: the operator is whoever Cloudflare Access names; FLEET_OPERATOR_TOKEN is not accepted. */
  fleetOperatorSsoOnly?: boolean;
  /** FLEET_OPERATOR_EMAILS: the Access identities that may operate; none listed = any identity Access admits. */
  fleetOperatorEmails?: string[];
  /** FLEET_OPERATOR_TOKEN is set, and to a value that is also the gateway token or the shared device token: it is not used. */
  fleetOperatorTokenRefused?: boolean;
  rateWindowMs: number;
  rateMax: number;
  timeoutMs: number;
  maxPendingPerDevice: number;
  maxBodyBytes: number;
  maxE2eeBytes: number;
  allowedOrigins: Set<string> | null; // WS origin whitelist (null = any)
  keepaliveTimeoutMs: number; // drop WS after this long without any frame
  pingIntervalMs: number; // expected keepalive cadence (used for alarms)
  pingMaxMisses: number;
  idleTimeoutMs: number;
  tunnelReplaceGraceMs: number; // allow an authenticated reconnect to take over a tunnel idle this long (default 5s)
  env: string; // "dev" | "prod" (informational)
}

export interface Env {
  /** One Durable Object per fleet: membership, invites, lease, head. */
  FLEET?: DurableObjectNamespace;
  GATEWAY_TOKEN?: string;
  DEVICE_TOKEN?: string;
  DEVICE_TOKENS?: string; // JSON map { deviceId: token } - per-device secrets (secret)
  ADMIN_TOKEN?: string;
  FLEET_OPERATOR_SSO_ONLY?: string; // "1"/"true": operator actions need an Access identity, not the shared token
  FLEET_OPERATOR_EMAILS?: string; // comma list of Access emails that may operate (empty = any Access admits)
  FLEET_SIGNED_INVITES?: string; // "on": invites that are entries of a signed roster, and their claims, are taken (held invites and uninvites never need it)
  FLEET_LEASE_MS?: string; // a fleet's lease when its operator has not set one (default 45000; held to 30000-180000)
  /** "0" stops a relayed call from being written to a fleet's audit log (one row each). */
  FLEET_AUDIT_RELAY?: string;
  /** Test seams, honoured only downwards (to 4 and 2 entries at the least) or as a delay: see fleet-audit.ts. */
  FLEET_AUDIT_KEEP?: string;
  FLEET_AUDIT_BATCH?: string;
  FLEET_AUDIT_ARCHIVE_DELAY_MS?: string;
  FLEET_LEASE_MIN_MS?: string; // lowers the 30000 floor (1000 at least): for a test that must see a lease run out in seconds
  FLEET_OPERATOR_TOKEN?: string; // who runs fleets as the operator, apart from GATEWAY_TOKEN (see GatewayConfig)
  // Keys the verifiers the gateway keeps instead of tokens (src/token-hash.ts).
  // A secret of at least 32 characters; without it no device token is checked.
  TOKEN_PEPPER?: string;
  /** OAuth 2.1 access/refresh token lifetimes (seconds); defaults 1 hour and 30 days. */
  OAUTH_ACCESS_TTL_S?: string;
  OAUTH_REFRESH_TTL_S?: string;
  OAUTH_REGISTER_RATE_MAX?: string; // dynamic client registrations per IP per minute (default 30)
  OAUTH_RATE_MAX?: string; // authorize/token/revoke/introspect requests per IP per minute (default 120)
  RATE_LIMIT_WINDOW_MS?: string;
  RATE_LIMIT_MAX?: string;
  ADMIN_RATE_MAX?: string; // admin requests per IP per window (default 600), counted before Access verification
  FLEET_RATE_MAX?: string; // fleet requests per IP per window (default 600), counted before credentials/registry work
  TIMEOUT_MS?: string;
  MAX_PENDING_PER_DEVICE?: string;
  MAX_BODY_BYTES?: string;
  E2EE_MAX_BODY_BYTES?: string; // larger cap for opaque E2EE envelopes (default 8 MiB)
  ALLOWED_ORIGINS?: string;
  KEEPALIVE_TIMEOUT_MS?: string;
  PING_INTERVAL_MS?: string;
  PING_MAX_MISSES?: string;
  SSE_IDLE_TIMEOUT_MS?: string; // close an SSE session after this long idle (default 120s)
  MAX_SSE_SESSIONS?: string; // cap concurrent SSE streams per device (default 32)
  IDLE_TIMEOUT_MS?: string;
  TUNNEL_REPLACE_GRACE_MS?: string; // authenticated re-connect may take over a tunnel idle this long (default 5s)
  ONLINE_TTL_MS?: string; // registry online-entry lifetime (default 150s)
  REGISTRY_REFRESH_MS?: string; // device -> registry re-register cadence (default 30s)
  ENVIRONMENT?: string;
  // Virtual (in-process) devices: ids handled by the gateway itself instead of
  // a WebSocket tunnel (see src/cloud-device.ts). VIRTUAL_DEVICE_IDS is a
  // comma-separated var; VIRTUAL_DEVICE_TOKENS is a JSON map { id: token } that
  // the RegistryDO merges into the device registry.
  VIRTUAL_DEVICE_IDS?: string;
  VIRTUAL_DEVICE_TOKENS?: string;
  // Optional Cloud-service bindings for the cloud device tools.
  DB?: D1Database;
  KV?: KVNamespace;
  // Temporary file storage limits (see src/files-do.ts).
  FILES_MAX_UPLOAD_BYTES?: string; // per-file upload cap (default 200 MiB)
  FILES_MAX_EXPIRY_MS?: string; // longest lifetime (default 7 days)
  FILES_MAX_PER_DEVICE?: string; // files a device may hold at once (default 5)
  R2_BUDGET_USD_MONTH?: string; // hard monthly R2 spend ceiling (default $5)
  R2_FREE_STORAGE_GB?: string; // assumed free storage allowance (default 10)
  FILES_MAX_TOTAL_BYTES?: string; // per-device bytes, expired-but-undeleted included (default 500 MiB)
  // Anonymous devices (POST /api/devices/anonymous, see src/anonymous.ts).
  MAX_DEVICES?: string; // registered + anonymous devices, virtual excluded (default 100)
  ANON_DEVICES?: string; // "off" disables anonymous registration (default on)
  ANON_RATE_LIMIT_MAX?: string; // relay requests per client IP per window, per anonymous device (default 30)
  ANON_CREATE_MAX?: string; // anonymous registrations per client IP per ANON_CREATE_WINDOW_MS (default 5)
  ANON_CREATE_WINDOW_MS?: string; // default 1 hour
  ANON_UNUSED_TTL_MS?: string; // delete an anonymous device that never connected after this long (default 1 hour)
  ANON_IDLE_TTL_MS?: string; // delete an anonymous device offline this long (default 7 days)
  ANON_AUTH_MAX_FAILURES?: string; // wrong-token attempts per anonymous device before it is locked (default 20)
  ANON_LEGACY_MAX_FAILURES?: string; // wrong codes from all addresses together before a six-character device is locked for everyone (default 200)
  ANON_AUTH_LOCK_MS?: string; // failure window and lock duration (default 10 minutes)
  // Limits on what a caller with no standing can ask of the fleet routes (see src/fleet-limits.ts).
  // Each is a count per client IP per minute; 0 turns that limit off.
  FLEET_INVITE_RATE_MAX?: string; // invite checks (default 30)
  FLEET_UNKNOWN_RATE_MAX?: string; // requests naming a device the gateway does not know (default 60)
  FLEET_BODY_MAX_BYTES?: string; // largest body a fleet route forwards to its object (default 65536)
  // Cloudflare rate-limit bindings: the same two limits kept across the whole location, not one isolate.
  // Optional; set the limit and period in wrangler.toml ([[ratelimits]]).
  FLEET_RL_INVITE?: RateLimit;
  FLEET_RL_UNKNOWN?: RateLimit;
  // The coding sandbox container (CodingSandbox DO) - shell/fs/jobs tools.
  CODING_SANDBOX: DurableObjectNamespace;
  DEVICES: DurableObjectNamespace;
  REGISTRY: DurableObjectNamespace;
  FILES: DurableObjectNamespace;
  // Object storage for file contents. Optional at the type level so the worker
  // can still be deployed - and /api/files answer 503 - before R2 is enabled.
  BUCKET?: R2Bucket;
  /** Where `push` keeps its objects: a bucket of its own (chunks under c/, documents under d/), with a lifecycle that expires them. Not the fleet sweep's. */
  PUSH_BUCKET?: R2Bucket;
  /** "on" turns push on; anything else (the default) answers 503 push-off. */
  FLEET_PUSH?: string;
  /** Presigned URLs need all of the key pair and the account's endpoint (PUSH_R2_ACCOUNT_HOST, or PUSH_R2_ACCOUNT_ID, which makes it); without them objects go through the Worker. */
  PUSH_R2_ACCESS_KEY_ID?: string;
  PUSH_R2_SECRET_ACCESS_KEY?: string;
  PUSH_R2_ACCOUNT_HOST?: string;
  PUSH_R2_ACCOUNT_ID?: string;
  PUSH_R2_BUCKET?: string; // the bucket's name in presigned URLs (default prime-push)
  PUSH_URL_TTL_S?: string; // how long a minted URL works (default 900)
  PUSH_REUSE_MAX_AGE_S?: string; // an object older than this is rewritten, not reused (default 432000, under the bucket's 7 days)
  PUSH_RATE_MAX?: string; // push requests per key per minute (default 120; 0 turns it off)
  // Mailbox (see src/mail-*.ts). MAIL_DOMAIN is a wrangler SECRET, never a var: a var is reset by a deploy that
  // does not name it, and a secret is also the kill switch (delete it and the feature is off).
  MAILBOX?: DurableObjectNamespace;
  /** Raw RFC 822 messages, in a bucket of its own with a lifecycle that expires them. */
  MAIL_BUCKET?: R2Bucket;
  /** Cloudflare Email Sending. Unrestricted on purpose: the gateway forces `from` to the caller's own alias. */
  MAIL_OUT?: SendEmail;
  MAIL_DOMAIN?: string;
  MAIL_ALIAS_KEY?: string; // optional secret keying alias derivation; default: derived from TOKEN_PEPPER
  MAIL_SEND?: string; // "on" (default) or anything else = outbound off
  MAIL_SEND_PER_HOUR?: string;
  MAIL_SEND_PER_DAY?: string;
  MAIL_SEND_GLOBAL_PER_DAY?: string;
  MAIL_SEND_MAX_RECIPIENTS?: string;
  MAIL_SEND_MAX_BODY_BYTES?: string;
  MAIL_MAX_MESSAGE_BYTES?: string;
  MAIL_MAX_BOX_BYTES?: string;
  MAIL_MAX_BOX_MESSAGES?: string;
  MAIL_IN_PER_HOUR?: string;
  MAIL_RETENTION_DAYS?: string; // fractional values are allowed (a test shrinks it)
  MAIL_VIEW_MAX_TEXT?: string;
  /** The registry of temporary mailboxes (src/mail-temp.ts). Without it temporary addresses are refused. */
  MAIL_TEMP_INDEX?: DurableObjectNamespace;
  MAIL_TEMP?: string; // "on" (default) or anything else = temporary addresses off
  MAIL_TEMP_MAX_ADDRESSES?: string;
  MAIL_TEMP_MAX_MESSAGE_BYTES?: string;
  MAIL_TEMP_MAX_BOX_BYTES?: string;
  MAIL_TEMP_MAX_BOX_MESSAGES?: string;
  MAIL_TEMP_IN_PER_HOUR?: string;
  MAIL_TEMP_EVICT_PER_HOUR?: string;
  // Cloudflare Access in front of /admin. ACCESS_TEAM_DOMAIN is the team
  // domain (e.g. "tuanm.cloudflareaccess.com") and ACCESS_AUD the admin
  // application's AUD tag; ADMIN_ACCESS is enforce (default), warn or off.
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ADMIN_ACCESS?: string;
}

export function num(env: Env, key: string, def: number): number {
  const raw = (env as unknown as Record<string, string | undefined>)[key];
  if (raw == null || raw === "") return def;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

/**
 * Like num(), but for values that are legitimately fractional - dollars and
 * gigabytes. parseInt would turn a $2.50 budget into $2.
 */
function decimal(env: Env, key: string, def: number): number {
  const raw = (env as unknown as Record<string, string | undefined>)[key];
  if (raw == null || raw === "") return def;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function parseDeviceTokens(raw: string | undefined): Map<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const m = new Map<string, string>();
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === "string" && validDeviceId(k) && v.length > 0) m.set(k, v);
    }
    return m.size ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Whether FLEET_OPERATOR_TOKEN is set to a value of its own: not the gateway token, nor the shared device token. */
function operatorTokenOk(env: Env): boolean {
  const t = env.FLEET_OPERATOR_TOKEN;
  return !!t && t !== env.GATEWAY_TOKEN && t !== env.DEVICE_TOKEN;
}

export function loadConfig(env: Env): GatewayConfig {
  return {
    gatewayToken: env.GATEWAY_TOKEN || undefined,
    deviceToken: env.DEVICE_TOKEN || undefined,
    deviceTokens: parseDeviceTokens(env.DEVICE_TOKENS),
    adminToken: env.ADMIN_TOKEN || env.GATEWAY_TOKEN || undefined,
    // The same value as a token that every client or device holds is not a credential of its own: it is
    // refused, so that setting the one secret to the other's value does not quietly bring the shared token
    // back as the operator's (the answer to a caller then says so: `fleetOperatorTokenRefused`).
    fleetOperatorToken: operatorTokenOk(env) ? env.FLEET_OPERATOR_TOKEN : undefined,
    fleetOperatorTokenRefused: !!env.FLEET_OPERATOR_TOKEN && !operatorTokenOk(env),
    fleetOperatorSsoOnly: /^(1|true|yes|on)$/i.test((env.FLEET_OPERATOR_SSO_ONLY ?? "").trim()),
    fleetOperatorEmails: (env.FLEET_OPERATOR_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),
    rateWindowMs: num(env, "RATE_LIMIT_WINDOW_MS", 60_000),
    rateMax: num(env, "RATE_LIMIT_MAX", 100),
    timeoutMs: num(env, "TIMEOUT_MS", 300_000),
    maxPendingPerDevice: num(env, "MAX_PENDING_PER_DEVICE", 100),
    maxBodyBytes: num(env, "MAX_BODY_BYTES", 1024 * 1024),
    maxE2eeBytes: num(env, "E2EE_MAX_BODY_BYTES", 8 * 1024 * 1024),
    allowedOrigins: env.ALLOWED_ORIGINS
      ? new Set(env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean))
      : null,
    keepaliveTimeoutMs: num(env, "KEEPALIVE_TIMEOUT_MS", 90_000),
    pingIntervalMs: num(env, "PING_INTERVAL_MS", 30_000),
    pingMaxMisses: num(env, "PING_MAX_MISSES", 2),
    idleTimeoutMs: num(env, "IDLE_TIMEOUT_MS", 120_000),
    tunnelReplaceGraceMs: num(env, "TUNNEL_REPLACE_GRACE_MS", 5_000),
    env: env.ENVIRONMENT || "dev",
  };
}

export interface AnonConfig {
  enabled: boolean;
  maxDevices: number;
  rateMax: number;
  createMax: number;
  createWindowMs: number;
  unusedTtlMs: number;
  idleTtlMs: number;
  authMaxFailures: number;
  /** Wrong codes, from every address together, before a device with a six-character code is locked for everyone. */
  legacyMaxFailures: number;
  authLockMs: number;
}

/** Anonymous-device policy. Every knob is a var so tests can shrink it. */
export function anonConfig(env: Env): AnonConfig {
  return {
    enabled: (env.ANON_DEVICES || "").trim().toLowerCase() !== "off",
    maxDevices: num(env, "MAX_DEVICES", 100),
    rateMax: num(env, "ANON_RATE_LIMIT_MAX", 30),
    createMax: num(env, "ANON_CREATE_MAX", 5),
    createWindowMs: num(env, "ANON_CREATE_WINDOW_MS", 60 * 60_000),
    unusedTtlMs: num(env, "ANON_UNUSED_TTL_MS", 60 * 60_000),
    idleTtlMs: num(env, "ANON_IDLE_TTL_MS", 7 * 24 * 60 * 60_000),
    authMaxFailures: num(env, "ANON_AUTH_MAX_FAILURES", 20),
  legacyMaxFailures: num(env, "ANON_LEGACY_MAX_FAILURES", 200),
    authLockMs: num(env, "ANON_AUTH_LOCK_MS", 10 * 60_000),
  };
}

/**
 * What a lock on an anonymous device is held against: the device and the address the wrong codes
 * came from (an IPv6 address by its /64, as a block is). A device id has no "|" in it, so the key
 * cannot be made to read as another device's. A lock held against the device alone would be a lever
 * for anyone who knew its id: twenty wrong codes would shut the right code out, too.
 */
export function anonLockKey(deviceId: string, ip: string): string {
  return deviceId + "|" + (ipBlockKey(ip) ?? "unknown");
}

/** The lock on a device against every address at once (see `anonLockKey` for one address). */
export function anonDeviceLockKey(deviceId: string): string {
  return deviceId + "|*";
}

/** Anonymous ids: "anon-" + 16 hex. Never produced by the admin UI's own ids. */
export const ANON_ID_RE = /^anon-[a-f0-9]{16}$/;

/**
 * The key a blocked address is stored under. IPv4 is exact; IPv6 is blocked by
 * its /64, because a single IPv6 host can pick a fresh address from its prefix
 * at will - blocking one address would be pointless. IPv4-mapped IPv6 collapses
 * to plain IPv4. Null when the address cannot be parsed.
 */
export function ipBlockKey(raw: string): string | null {
  const ip = (raw || "").trim().toLowerCase();
  if (!ip || ip === "unknown") return null;
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(ip);
  const v4 = mapped ? mapped[1] : ip;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (octets) {
    const parts = octets.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return "ipv4:" + parts.join(".");
  }
  if (!ip.includes(":")) return null;
  // Expand "::" to all eight hextets. An IPv4-mapped address written in hex
  // (::ffff:cb00:7107) is the same machine as ::ffff:203.0.113.7.
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const [head, tail] = halves;
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail !== undefined ? tail.split(":").filter(Boolean) : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (tail === undefined && missing !== 0) return null;
  if (tail !== undefined && missing < 0) return null;
  const groups = [...headParts, ...Array(tail !== undefined ? missing : 0).fill("0"), ...tailParts];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : Number.NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums.slice(0, 5).every((n) => n === 0) && nums[5] === 0xffff) {
    return `ipv4:${nums[6]! >> 8}.${nums[6]! & 255}.${nums[7]! >> 8}.${nums[7]! & 255}`;
  }
  return "ipv6:" + nums.slice(0, 4).map((n) => n.toString(16)).join(":") + "::/64";
}
/** The device code: digits and upper-case letters. */
export const ANON_TOKEN_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/**
 * 25 symbols of 36 are 129 bits: a code is held by a machine, never typed from memory, so there is no
 * reason for it to be short. Codes made when it was 6 characters are still good; only new ones are long.
 */
export const ANON_TOKEN_LENGTH = 25;

// deviceId character allowlist + length cap. Prevents path-traversal-flavored
// confusion in /mcp/{id} routing and bounds memory for spurious registrations.
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
export function validDeviceId(s: string): boolean {
  return DEVICE_ID_RE.test(s);
}

// Parse the VIRTUAL_DEVICE_IDS var into a set of valid device ids.
export function virtualDeviceIds(env: Env): Set<string> {
  const out = new Set<string>();
  for (const part of (env.VIRTUAL_DEVICE_IDS || "").split(",")) {
    const id = part.trim();
    if (validDeviceId(id)) out.add(id);
  }
  return out;
}

export function timingSafeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function extractToken(req: Request, url: URL, queryName: string): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (m) return m[1].trim();
  }
  const q = url.searchParams.get(queryName);
  if (q) return q;
  return null;
}

// Device credential: prefers X-Device-Token header, then ?token=, then
// Authorization Bearer, then ?auth=. The extension sends ?token= on /mcp and
// (after the client update) on /ws; the relay header is the canonical form.
export function extractDeviceToken(req: Request, url: URL): string | null {
  const h = req.headers.get("x-device-token");
  if (h) return h.trim();
  const t = url.searchParams.get("token");
  if (t) return t;
  return extractToken(req, url, "auth");
}

// Resolve the expected token for a device: per-device map first, then shared.
export function deviceTokenFor(cfg: GatewayConfig, deviceId: string): string | undefined {
  if (cfg.deviceTokens && cfg.deviceTokens.has(deviceId)) return cfg.deviceTokens.get(deviceId);
  return cfg.deviceToken;
}

// In per-device mode (map configured) an id NOT in the map must be rejected -
// otherwise an attacker could distinguish configured ids (401) from unknown
// ids (503), an existence oracle. Returns true when the id is authorized to
// exist at all (i.e. auth should be enforced, not skipped).
export function deviceKnown(cfg: GatewayConfig, deviceId: string): boolean {
  if (cfg.deviceTokens && cfg.deviceTokens.size > 0) return cfg.deviceTokens.has(deviceId);
  return true; // shared-token or open mode: any valid-format id is allowed
}
