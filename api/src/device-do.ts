// DeviceDO - one Durable Object instance per deviceId.
//
// WHY Durable Objects: a Cloudflare Worker runs many isolates with no shared
// memory. A device's WebSocket is pinned to the isolate that accepted it, so a
// plain-Worker design would fail to find the socket when an HTTP /mcp request
// lands on a different isolate. Durable Objects give every deviceId a
// deterministic, single instance (idFromName(deviceId)) that owns BOTH the
// WebSocket AND the pending-request registry - so every /mcp and /ws request
// routes to the same colocated object. This is the canonical Cloudflare pattern
// for stateful WebSocket servers (see workers-chat-demo).
//
// WebSocket Hibernation: state.acceptWebSocket() lets the DO hibernate when
// idle (free), waking on messages - ideal for a fleet of long-lived device
// tunnels. Pending HTTP requests keep the object alive while awaiting the
// device reply, so setTimeout for the request timeout is safe.

import { DownloadRelay } from "./download-relay";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config";
import { ipBlockKey, validDeviceId, timingSafeEq, extractToken } from "./config";
import { HitMeter, meterStorage, sendUsage } from "./usage";
import type { TunnelRequest, TunnelMessage } from "./protocol";
import { CALL_RAW_ONLY, REPLY_SIG_HEADER, callerSigOf, decodeBody, replySigOf } from "./call-sig";

// Per-device token lookup (parsed once per DO instance).
function perDeviceToken(env: Env, deviceId: string): string | undefined {
  const raw = env.DEVICE_TOKENS;
  if (!raw) return undefined;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const v = obj[deviceId];
    return typeof v === "string" && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

type PendingEntry =
  | { kind: "http"; deviceId: string; resolve: (res: Response) => void; timer: ReturnType<typeof setTimeout> }
  | { kind: "sse"; deviceId: string; sessionId: string; clientId: unknown; timer: ReturnType<typeof setTimeout> };

interface SseSession {
  sessionId: string;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  timer: ReturnType<typeof setTimeout> | null;
  inbound: number;
}

const CLIENT_TTL_MS = 600_000; // relay clients shown for the last 10 min
const MAX_TRACKED_CLIENTS = 2_000; // cap distinct relay-client IPs (memory guard)
const SSE_IDLE_TIMEOUT_MS = 120_000; // close an SSE session with no activity (stream-spam guard)
const MAX_SSE_SESSIONS = 32; // cap concurrent SSE streams per device (memory guard)
const MAX_IDENTITY_BYTES = 16 * 1024; // a signed E2EE identity is a few hundred bytes; keep a frame from storing megabytes
const MAX_SESSIONS = 500; // stored client session names per device; older alerts are evicted with their row
const SESSION_INDEX_KEY = "session-index";

export class DeviceDO extends DurableObject<Env> {
  private ws: WebSocket | null = null;
  private downloads: DownloadRelay;
  private lastRegistryAt = 0; // last time we refreshed the registry online marker
  private clients = new Map<string, { ip: string; name?: string; lastSeen: number; count: number }>();
  private pending = new Map<string, PendingEntry>();
  private lastSeen = 0;
  private keepaliveTimeoutMs = 90_000;
  private tunnelReplaceGraceMs = 5_000; // authenticated re-connect may take over a tunnel idle this long
  private maxPending = 100;
  private timeoutMs = 30_000;
  private maxBodyBytes = 1024 * 1024;
  private maxE2eeBytes = 8 * 1024 * 1024;
  private sseSessions = new Map<string, SseSession>();
  private sseIdleTimeoutMs = SSE_IDLE_TIMEOUT_MS;
  private maxSseSessions = MAX_SSE_SESSIONS;
  private deviceToken?: string;
  private perDeviceToken: string | null = null;
  private deviceId = "";
  // Anonymous devices' relay budget, per client IP. Kept here because every
  // relay request for a device reaches this one instance, so the count is
  // global - a per-isolate limiter in the entry is spread across isolates.
  private anonBuckets = new Map<string, { count: number; resetAt: number }>();
  private anonSweepAt = 0;
  private static readonly MAX_ANON_BUCKETS = 1_000;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Restore configuration (env bindings are stable across hibernation).
    this.keepaliveTimeoutMs = num(env.KEEPALIVE_TIMEOUT_MS, 90_000);
    this.tunnelReplaceGraceMs = num(env.TUNNEL_REPLACE_GRACE_MS, 5_000);
    this.maxPending = num(env.MAX_PENDING_PER_DEVICE, 100);
    this.timeoutMs = num(env.TIMEOUT_MS, 30_000);
    this.downloads = new DownloadRelay((frame) => {
      if (!this.ws || this.ws.readyState !== 1) throw new Error("device offline");
      this.ws.send(JSON.stringify(frame));
    }, this.timeoutMs);
    this.maxBodyBytes = num(env.MAX_BODY_BYTES, 1024 * 1024);
    this.maxE2eeBytes = num(env.E2EE_MAX_BODY_BYTES, 8 * 1024 * 1024);
    this.sseIdleTimeoutMs = num(env.SSE_IDLE_TIMEOUT_MS, SSE_IDLE_TIMEOUT_MS);
    this.maxSseSessions = num(env.MAX_SSE_SESSIONS, MAX_SSE_SESSIONS);
    this.deviceToken = env.DEVICE_TOKEN || undefined;
    this.perDeviceToken = null;
    // Restore a live WebSocket after hibernation wake: class fields are reset
    // when the object is thawed, so re-attach from ctx.getWebSockets().
    // During the grace window after a replacement the replaced socket can still be listed, so the current
    // tunnel is the one accepted last (`acc` in its attachment), not the first listed.
    type Attachment = { deviceId?: string; lastSeen?: number; origin?: unknown; caps?: unknown[]; acc?: number };
    let current: { socket: WebSocket; meta: Attachment | undefined } | undefined;
    for (const socket of this.ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment?.() as Attachment | undefined;
      if (!current || (meta?.acc ?? 0) >= (current.meta?.acc ?? 0)) current = { socket, meta };
    }
    if (current) {
      this.ws = current.socket;
      const meta = current.meta;
      if (meta?.deviceId) this.deviceId = meta.deviceId;
      if (meta?.origin !== undefined) this.tunnelOrigin = meta.origin;
      if (Array.isArray(meta?.caps)) this.deviceCaps = new Set(meta.caps.filter((c): c is string => typeof c === "string"));
      if (meta?.lastSeen) this.lastSeen = meta.lastSeen;
      if (meta?.acc) this.acceptedAt = meta.acc;
    }
  }

  /** Whether a request of an anonymous device's client may go on; when not, the time left of the window (ms), so Retry-After is the wait that is needed, not the whole window. */
  private allowAnon(ip: string, max: number, windowMs: number): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = Date.now();
    if (this.anonBuckets.size >= DeviceDO.MAX_ANON_BUCKETS && now - this.anonSweepAt > 10_000) {
      this.anonSweepAt = now;
      for (const [k, v] of this.anonBuckets) if (now > v.resetAt) this.anonBuckets.delete(k);
    }
    // IPv6 is counted by /64 (one subscriber rotates addresses at will); IPv4-mapped addresses by their IPv4.
    let key = ipBlockKey(ip) ?? ip;
    if (this.anonBuckets.size >= DeviceDO.MAX_ANON_BUCKETS && !this.anonBuckets.has(key)) {
      // Never evict a live key on insertion (that would reset another caller's count); new keys share one overflow budget.
      key = "\u0000overflow";
    }
    const bucket = this.anonBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      this.anonBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return { ok: true };
    }
    if (bucket.count >= max) return { ok: false, retryAfterMs: bucket.resetAt - now };
    bucket.count++;
    return { ok: true };
  }

  // ---- fetch(): all requests for this deviceId route here ----------------

  /** What this object served this month, sent on in batches. */
  private readonly meter = new HitMeter((add) => {
    sendUsage(this.env.REGISTRY.get(this.env.REGISTRY.idFromName("global")), add);
  });

  /** This object's storage, with the rows it reads and writes counted. */
  private metered?: DurableObjectStorage;
  private get storage(): DurableObjectStorage {
    return (this.metered ??= meterStorage(this.ctx.storage, this.meter));
  }

  async fetch(request: Request): Promise<Response> {
    this.meter.hit();
    return this.meter.busy(() => this.serve(request));
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal device auth + identity: the worker entry sets these headers so
    // the DO can enforce per-device auth and know which device it is without
    // trusting the path (the DO id is the device, but keep it explicit).
    this.deviceId = request.headers.get("x-device-id") || url.searchParams.get("deviceId") || "";
    const authToken =
      request.headers.get("x-auth-token") || extractToken(request, url, "auth");

    // WebSocket upgrade: /ws (device tunnel)
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      // A Sandbox ticket (see sandbox.ts) is single-use: the entry passes its
      // nonce, and a nonce seen before is refused even within its 30 s life.
      const nonce = request.headers.get("x-ticket-nonce");
      if (nonce) {
        const key = "ticket:" + nonce;
        if (await this.storage.get(key)) return Response.json({ error: "ticket already used" }, { status: 401 });
        await this.storage.put(key, Date.now() + 60_000);
        const all = await this.storage.list<number>({ prefix: "ticket:" });
        for (const [k, exp] of all) if (exp < Date.now()) await this.storage.delete(k);
      }
      return this.handleUpgrade(request, url, authToken);
    }

    // Public device identity bundle (Ed25519 reply key + X25519 encryption key),
    // published by the device in its register frame. Clients verify its
    // self-signature and pin the Ed25519 key before encrypting to it.
    if (request.method === "GET" && url.pathname === "/identity") {
      let identity = this.deviceIdentity;
      if (identity == null) {
        try {
          identity = (await this.storage.get<unknown>("device-identity")) ?? null;
        } catch {}
      }
      return identity == null ? Response.json({ error: "no identity" }, { status: 404 }) : Response.json({ identity });
    }

    // Internal: where this device's tunnel comes from (IP, country, city, ASN,
    // user agent, when). Empty when nothing is connected.
    if (request.method === "GET" && url.pathname === "/origin") {
      let origin: unknown = this.tunnelOrigin;
      if (origin === null) {
        try {
          const meta = this.ws?.deserializeAttachment?.() as { origin?: unknown } | undefined;
          origin = meta?.origin ?? null;
        } catch {}
      }
      return Response.json({ online: !!this.ws, origin: origin ?? null });
    }

    // Internal: drop this device's tunnel (the admin disabled it, removed it, or
    // gave it a new token). Detach first, so webSocketClose cannot unregister a
    // tunnel that a reconnecting device installs straight after.
    if (request.method === "POST" && url.pathname === "/disconnect") {
      // A hibernated object has no this.ws in memory, but its sockets still
      // exist: close everything the hibernation API knows about.
      const live = [ ...(this.ctx.getWebSockets?.() ?? []) ];
      if (this.ws && !live.includes(this.ws)) live.push(this.ws);
      this.ws = null;
      for (const socket of live) {
        try {
          socket.close(4001, "device disabled or credential changed");
        } catch {}
      }
      if (live.length) {
        this.failDevice("device disabled or credential changed");
        await this.unregisterFromRegistry();
      }
      return Response.json({ ok: true, hadTunnel: live.length > 0 });
    }

    // Internal (the entry asks before issuing a Sandbox ticket): is a live
    // tunnel attached? Stale sockets do not count - a reconnect may replace them.
    if (request.method === "GET" && url.pathname === "/online") {
      const live = !!this.ws && Date.now() - this.lastSeen <= this.tunnelReplaceGraceMs;
      return Response.json({ online: live });
    }

    // The entry marks relay requests for an anonymous device with its limit
    // (it builds these headers itself; a client cannot set them).
    const anonMax = Number(request.headers.get("x-anon-rate-max") || 0);
    if (anonMax > 0) {
      const windowMs = Number(request.headers.get("x-anon-rate-window-ms") || 60_000) || 60_000;
      const allowed = this.allowAnon(request.headers.get("x-client-ip") || "unknown", anonMax, windowMs);
      if (!allowed.ok) {
        return Response.json(
          {
            error: "rate limited",
            hint: "anonymous devices allow " + anonMax + " requests per " + Math.round(windowMs / 1000) + "s; register the device for more",
          },
          { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil(allowed.retryAfterMs / 1000))) } },
        );
      }
    }

    const download = /^\/download\/([a-f0-9]{64})$/.exec(url.pathname);
    if (request.method === "GET" && download) {
      if (!this.ws || this.ws.readyState !== 1) return Response.json({ error: "device offline" }, { status: 503 });
      const token = request.headers.get("x-device-token");
      if (!token) return Response.json({ error: "unauthorized" }, { status: 401 });
      const response = await this.downloads.start(download[1], token, request.signal);
      if (response.status !== 200 || !response.body) return response;
      // Workers only preserves Content-Length for known-length stream bodies.
      // FixedLengthStream also independently enforces the declared byte count.
      const fixed = new FixedLengthStream(Number(response.headers.get("content-length")));
      this.ctx.waitUntil(response.body.pipeTo(fixed.writable).catch(() => {}));
      return new Response(fixed.readable, { status: response.status, headers: response.headers });
    }

    // HTTP relay: POST /mcp (JSON-RPC body)
    if (request.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/")) {
      const response = await this.handleMcp(request);
      // A session issued on initialize goes back to the client, which then
      // sends it on every request (MCP Streamable HTTP) - that is how the
      // device can tell two clients behind one IP apart.
      const sid = this.issuedSessions.get(request);
      if (!sid || response.status !== 200) return response;
      const withSid = new Response(response.body, response);
      // Mcp-Session-Id is the name the MCP Streamable HTTP transport (and every
      // client SDK) sends back; without it a client is just "the last client on
      // this IP" and two clients would share one identity.
      withSid.headers.set("mcp-session-id", sid);
      withSid.headers.append("access-control-expose-headers", "mcp-session-id");
      return withSid;
    }

    // SSE transport: GET /sse opens a server->client stream, POST /messages
    // carries client->server JSON-RPC. Both are reached from index.ts (which
    // rewrites /sse/{id} -> /sse and /messages/{id} -> /messages after auth).
    if (request.method === "GET" && url.pathname === "/sse") {
      return this.handleSse(request);
    }
    if (request.method === "POST" && url.pathname === "/messages") {
      return this.handleMessages(request);
    }

    // Admin: relay clients seen for this device (recent, TTL-swept).
    if (request.method === "GET" && url.pathname === "/clients") {
      const now = Date.now();
      const list: Array<{ ip: string; name?: string; lastSeen: number; count: number }> = [];
      for (const [key, c] of this.clients) {
        if (now - c.lastSeen > CLIENT_TTL_MS) this.clients.delete(key);
        else list.push(c);
      }
      list.sort((a, b) => b.lastSeen - a.lastSeen);
      return Response.json({ clients: list });
    }

    // Admin: the MCP sessions this device has been opened with - the clientInfo
    // name each client gave on initialize, and when (see clientTag). Read-only:
    // nothing is pruned or rewritten, so an entry past pruneSessions' week is
    // still shown for as long as it is stored. Oldest first.
    if (request.method === "GET" && url.pathname === "/sessions") {
      const stored = await this.storage.list<unknown>({ prefix: "sess:" });
      const sessions: Array<{ sid: string; name: string | null; at: number | null; raw?: unknown }> = [];
      for (const [key, value] of stored) {
        const v = value as { name?: unknown; at?: unknown } | null;
        const name = v && typeof v === "object" && typeof v.name === "string" ? v.name : null;
        const at = v && typeof v === "object" && typeof v.at === "number" ? v.at : null;
        // Anything not in the shape clientTag writes is shown as it is, not dropped.
        sessions.push(name === null && at === null ? { sid: key.slice("sess:".length), name, at, raw: value } : { sid: key.slice("sess:".length), name, at });
      }
      sessions.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      return Response.json({ sessions });
    }

    return Response.json({ error: "not found" }, { status: 404 });
  }

  // ---- WebSocket lifecycle -------------------------------------------------

  private async handleUpgrade(request: Request, url: URL, authToken: string | null): Promise<Response> {
    // Device auth at connect time (defense in depth; the worker entry already
    // checked). The worker forwards what the credential had to match as
    // x-expected-token and the checked credential as x-auth-token, in the same
    // form: the registry's verifier for a registered device, or the shared env
    // token. Fall back to the env-based per-device / shared token when absent
    // (legacy paths).
    const expectedHeader = request.headers.get("x-expected-token");
    if (this.deviceId) this.perDeviceToken = perDeviceToken(this.env, this.deviceId) ?? null;
    const expected = expectedHeader ?? this.perDeviceToken ?? this.deviceToken;
    if (expected && (!authToken || !timingSafeEq(authToken, expected))) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    // A deviceId may only have ONE live tunnel. If an existing ws is attached
    // (including after hibernation wake), a duplicate connection is 409 UNLESS the
    // existing tunnel is stale (no frame for tunnelReplaceGraceMs). A stale socket
    // means the device silently dropped (network blip, laptop sleep, SW restart) and
    // its reconnect must take over immediately rather than wait ~90s for the
    // keepalive alarm - that is what made reconnect take a few minutes. Auth is
    // already enforced above, so only the same device principal can replace its
    // own stale tunnel.
    if (this.ws) {
      const now = Date.now();
      const stale = now - this.lastSeen > this.tunnelReplaceGraceMs;
      if (!stale) {
        // Genuinely concurrent live duplicate - keep the single-tunnel guarantee.
        return Response.json({ error: "deviceId already in use" }, { status: 409 });
      }
      // Detach before closing so the old socket webSocketClose cannot clear the
      // socket this request is about to install, then replace it.
      this.failDevice("device tunnel replaced");
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, "replaced by new connection");
      } catch {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: the object can sleep between messages.
    this.ctx.acceptWebSocket(server);
    this.ws = server;
    this.lastSeen = Date.now();
    let origin: unknown = null;
    try { origin = JSON.parse(request.headers.get("x-tunnel-origin") || "null"); } catch {}
    this.tunnelOrigin = origin;
    this.deviceCaps = new Set(); // a new connection says again what it can do
    this.acceptedAt = Date.now();
    server.serializeAttachment({ deviceId: this.deviceId, lastSeen: this.lastSeen, origin, acc: this.acceptedAt });
    this.traceTunnel(server, "connected");

    // App-layer register ack (client expects {type:"registered"}).
    server.send(JSON.stringify({ type: "registered", deviceId: this.deviceId }));
    // Report to the global registry so /devices works across isolates.
    try {
      const reg = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("global"));
      await reg.fetch(
        "https://registry/register?id=" + encodeURIComponent(this.deviceId),
        { method: "POST" },
      );
      this.lastRegistryAt = Date.now();
    } catch {}
    this.scheduleKeepaliveCheck();

    return new Response(null, { status: 101, webSocket: client });
  }

  // Hibernation callbacks -----------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.meter.busy(() => this.onMessage(ws, message));
  }

  private async onMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (ws !== this.ws) return;
    this.lastSeen = Date.now();
    // The registry TTL-sweeps its online entries; re-register periodically so
    // a long-lived tunnel stays "online" in the admin UI (throttled - the
    // keepalive every 25s keeps this cheap).
    const refresh = this.maybeRefreshRegistry();
    if (refresh) this.ctx.waitUntil(refresh);
    try {
      // Rewriting the attachment must not drop the tunnel's origin.
      ws.serializeAttachment({ deviceId: this.deviceId, lastSeen: this.lastSeen, origin: this.tunnelOrigin, caps: [...this.deviceCaps], acc: this.acceptedAt });
    } catch {}
    this.scheduleKeepaliveCheck();

    let msg: TunnelMessage | { type: string; deviceId?: string };
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if ("type" in msg && typeof msg.type === "string" && msg.type.startsWith("download-")) {
      this.downloads.frame(msg as unknown as Record<string, unknown>);
      return;
    }

    // Any well-formed frame proves liveness (HTTP/2-tunnel safe).
    this.lastSeen = Date.now();

    if ("id" in msg && typeof msg.id === "string" && ("response" in msg || "responseText" in msg || "result" in msg || "error" in msg)) {
      // Anti cross-device response: the pending id must belong to THIS device
      // (it always does - the DO owns one device - but verify the entry).
      this.resolveFromDevice(msg.id, msg as TunnelMessage);
      return;
    }

    if ("type" in msg && (msg as { type: string }).type === "keepalive") {
      this.traceTunnel(ws, "keepalive");
      try {
        ws.send(JSON.stringify({ type: "keepalive-ack" }));
      } catch {}
      return;
    }

    if ("type" in msg && (msg as { type: string }).type === "register") {
      const requested = String((msg as { deviceId?: unknown }).deviceId || "").trim();
      if (!validDeviceId(requested)) return;
      // The device is bound to this DO's id; allow re-register of the SAME id
      // (the extension sends register on every connect), reject different ids
      // (a rebind would require moving to another DO - not allowed).
      if (requested !== this.deviceId) {
        try {
          ws.send(JSON.stringify({ type: "error", error: "deviceId mismatch" }));
        } catch {}
        return;
      }
      this.deviceCaps = capabilitiesOf((msg as { capabilities?: unknown }).capabilities);
      const identity = (msg as { identity?: unknown }).identity;
      if (identity && typeof identity === "object" && !Array.isArray(identity)) {
        let size = Number.POSITIVE_INFINITY;
        try {
          size = JSON.stringify(identity).length;
        } catch {}
        if (size <= MAX_IDENTITY_BYTES) {
          this.deviceIdentity = identity;
          try {
            await this.storage.put("device-identity", identity);
          } catch {}
        }
      }
      try {
        ws.serializeAttachment({ deviceId: this.deviceId, lastSeen: this.lastSeen, origin: this.tunnelOrigin, caps: [...this.deviceCaps], acc: this.acceptedAt });
      } catch {}
      try {
        ws.send(JSON.stringify({ type: "registered", deviceId: this.deviceId }));
      } catch {}
      return;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    const isLive = this.ws === ws;
    if (isLive) this.ws = null;
    // Only a close of the LIVE tunnel means the device went away. A socket we
    // force-closed to replace it must not unregister/clear the fresh tunnel that
    // already took its place (that would remove the registry entry until the next
    // re-register, up to REGISTRY_REFRESH_MS).
    if (isLive) {
      this.failDevice("device disconnected");
      await this.unregisterFromRegistry();
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const isLive = this.ws === ws;
    if (isLive) this.ws = null;
    if (isLive) {
      this.failDevice("device error");
      await this.unregisterFromRegistry();
    }
  }

  /** With TRACE_DEVICES (comma-separated ids) set, log where this device's
   *  tunnel comes from - for the gateway owner, via wrangler tail. */
  private traceTunnel(ws: WebSocket, what: string): void {
    const ids = (this.env as unknown as { TRACE_DEVICES?: string }).TRACE_DEVICES;
    if (!ids) return;
    let meta: { deviceId?: string; origin?: unknown } | null = null;
    try { meta = ws.deserializeAttachment() as { deviceId?: string; origin?: unknown }; } catch {}
    const id = meta?.deviceId || this.deviceId;
    const wanted = ids.split(",").map((s) => s.trim());
    if (!id || !(wanted.includes("*") || wanted.includes(id))) return;
    console.log(JSON.stringify({ trace: "tunnel", what, deviceId: id, origin: meta?.origin ?? null }));
  }

  /**
   * Tell the registry this device is connected, at most every REGISTRY_REFRESH_MS.
   *
   * The promise is returned on purpose: the callers hand it to waitUntil. A
   * Durable Object may be evicted the moment the event that woke it is done, and
   * a fetch that is only kicked off - never awaited - can be cut off with it,
   * which leaves a connected device looking offline in the list until it next
   * speaks.
   */
  private maybeRefreshRegistry(): Promise<void> | null {
    const now = Date.now();
    const intervalMs = parseInt(this.env.REGISTRY_REFRESH_MS || "30000", 10) || 30000;
    if (now - this.lastRegistryAt < intervalMs) return null;
    this.lastRegistryAt = now;
    return this.env.REGISTRY
      .get(this.env.REGISTRY.idFromName("global"))
      .fetch("https://registry/register?id=" + encodeURIComponent(this.deviceId), { method: "POST" })
      .then(() => {})
      .catch(() => {});
  }

  // Salt for client ids, so a device cannot map an id back to an IP address by
  // hashing candidate addresses. Kept in storage: a hibernating object loses
  // its memory, and a new salt would give every client a new id.
  private clientSalt: string | null = null;
  private async salt(): Promise<string> {
    if (this.clientSalt) return this.clientSalt;
    let v = await this.storage.get<string>("client-salt");
    if (!v) { v = crypto.randomUUID(); await this.storage.put("client-salt", v); }
    this.clientSalt = v;
    return v;
  }

  /** Where the current tunnel came from (IP, geo, UA): kept with the socket. */
  private tunnelOrigin: unknown = null;
  /** What the device said it can do in its register frame (kept with the socket, so a woken object still knows). */
  private deviceCaps = new Set<string>();
  /** Public identity bundle from the device's register frame (persisted in DO storage). */
  private deviceIdentity: unknown = null;
  private acceptedAt = 0; // when the current tunnel was accepted
  private issuedSessions = new WeakMap<Request, string>();
  private sessionNames = new Map<string, string>();
  private sessionIndex: string[] | null = null;
  private sessionIndexLoading: Promise<string[]> | null = null;

  /** The persisted order of stored `sess:` ids (oldest first), loaded once and kept bounded. */
  private loadSessionIndex(): Promise<string[]> {
    if (this.sessionIndex) return Promise.resolve(this.sessionIndex);
    this.sessionIndexLoading ??= (async () => {
      const stored = await this.storage.get<unknown>(SESSION_INDEX_KEY);
      let index: string[] = Array.isArray(stored) ? stored.filter((s): s is string => typeof s === "string") : [];
      let fromRows = false;
      if (!Array.isArray(stored)) {
        // Seed once from rows written before the index existed, oldest first, keeping the newest MAX_SESSIONS.
        const all = await this.storage.list<{ at?: number }>({ prefix: "sess:" });
        const entries = [...all]
          .map(([key, value]) => ({ sid: key.slice("sess:".length), at: value && typeof value.at === "number" ? value.at : 0 }))
          .sort((a, b) => a.at - b.at);
        const drop = entries.slice(0, Math.max(0, entries.length - MAX_SESSIONS));
        if (drop.length) await this.storage.delete(drop.map((e) => "sess:" + e.sid));
        index = entries.slice(-MAX_SESSIONS).map((e) => e.sid);
        fromRows = true;
      } else if (index.length > MAX_SESSIONS) {
        index = index.slice(-MAX_SESSIONS);
        fromRows = true;
      }
      if (fromRows) await this.storage.put(SESSION_INDEX_KEY, index);
      this.sessionIndex = index;
      return index;
    })();
    return this.sessionIndexLoading;
  }

  /** The calling MCP client, for the device: a stable id and its name. Session
   *  names live in storage as well as memory - they must survive hibernation. */
  private async clientTag(request: Request, body?: unknown): Promise<{ id: string; name: string }> {
    const ip = request.headers.get("x-client-ip") || "unknown";
    const m = (body || {}) as { method?: string; params?: { clientInfo?: { name?: unknown } } };
    const given = m.method === "initialize" && typeof m.params?.clientInfo?.name === "string" ? m.params.clientInfo.name.slice(0, 64) : "";
    let sid = request.headers.get("mcp-session-id") || "";
    if (!sid && m.method === "initialize") {
      sid = crypto.randomUUID();
      this.issuedSessions.set(request, sid);
    }
    if (sid && given) {
      const index = await this.loadSessionIndex();
      const existing = index.indexOf(sid);
      if (existing >= 0) index.splice(existing, 1);
      index.push(sid);
      while (index.length > MAX_SESSIONS) {
        const old = index.shift()!;
        this.sessionNames.delete(old);
        await this.storage.delete("sess:" + old);
      }
      if (this.sessionNames.size >= MAX_SESSIONS && !this.sessionNames.has(sid)) {
        this.sessionNames.delete(this.sessionNames.keys().next().value!);
      }
      this.sessionNames.set(sid, given);
      await this.storage.put("sess:" + sid, { name: given, at: Date.now() });
      await this.storage.put(SESSION_INDEX_KEY, index);
      if (Math.random() < 0.05) await this.pruneSessions();
    } else if (sid && !this.sessionNames.has(sid)) {
      const stored = await this.storage.get<{ name: string; at: number }>("sess:" + sid);
      if (stored && typeof stored.name === "string") this.sessionNames.set(sid, stored.name);
    }
    const name = (sid && this.sessionNames.get(sid)) || given || this.clients.get(ip)?.name || "client";
    const key = sid ? "s|" + sid : "ip|" + ip + "|" + name;
    let h = 0x811c9dc5;
    const s = (await this.salt()) + "|" + key;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return { id: h.toString(16).padStart(8, "0"), name };
  }

  /** Forget session names unused for a week (sessions come and go with clients). */
  private async pruneSessions(): Promise<void> {
    const all = await this.storage.list<{ at: number }>({ prefix: "sess:", limit: MAX_SESSIONS + 100 });
    const old = [...all].filter(([, v]) => !v || Date.now() - (v.at || 0) > 7 * 86_400_000).map(([k]) => k);
    if (old.length) {
      const drop = old.slice(0, 128);
      await this.storage.delete(drop);
      if (this.sessionIndex) {
        const dead = new Set(drop.map((k) => k.slice("sess:".length)));
        this.sessionIndex = this.sessionIndex.filter((sid) => !dead.has(sid));
        await this.storage.put(SESSION_INDEX_KEY, this.sessionIndex);
      }
    }
  }

  private recordClient(request: Request, body: unknown): void {
    try {
      const ip = request.headers.get("x-client-ip") || "unknown";
      const now = Date.now();
      let name: string | undefined;
      const m = (body || {}) as { method?: string; params?: { clientInfo?: { name?: string } } };
      if (
        m.method === "initialize" &&
        m.params &&
        m.params.clientInfo &&
        typeof m.params.clientInfo.name === "string"
      ) {
        name = m.params.clientInfo.name.slice(0, 64);
      }
      const existing = this.clients.get(ip);
      if (existing) {
        existing.lastSeen = now;
        existing.count += 1;
        if (name) existing.name = name;
      } else {
        // Bound the map: a flood of distinct client IPs (botnet) must not grow
        // it without limit before the TTL sweep runs. Evict the least recently
        // seen entry when over the cap.
        if (this.clients.size >= MAX_TRACKED_CLIENTS) {
          let oldestKey: string | null = null;
          let oldestSeen = Infinity;
          for (const [k, c] of this.clients) {
            if (c.lastSeen < oldestSeen) { oldestSeen = c.lastSeen; oldestKey = k; }
          }
          if (oldestKey !== null) this.clients.delete(oldestKey);
        }
        this.clients.set(ip, { ip, name, lastSeen: now, count: 1 });
      }
    } catch {}
  }

  private async unregisterFromRegistry(): Promise<void> {
    try {
      const reg = this.env.REGISTRY.get(this.env.REGISTRY.idFromName("global"));
      await reg.fetch(
        "https://registry/unregister?id=" + encodeURIComponent(this.deviceId),
        { method: "POST" },
      );
    } catch {}
  }

  // Keepalive watchdog: use an alarm so stale sockets are dropped even while
  // the DO is hibernated. Alarms wake the object; timers would not fire while
  // asleep.
  private scheduleKeepaliveCheck(): void {
    const deadline = Date.now() + this.keepaliveTimeoutMs;
    this.storage.setAlarm(deadline).catch(() => {});
  }

  async alarm(): Promise<void> {
    return this.meter.alarm(() => this.onAlarm());
  }

  private async onAlarm(): Promise<void> {
    if (!this.ws) return;
    if (Date.now() - this.lastSeen > this.keepaliveTimeoutMs) {
      try {
        this.ws.close(1011, "keepalive timeout");
      } catch {}
      this.ws = null;
      this.failDevice("keepalive timeout");
      return;
    }
    // The registry sweeps its online entries, and a tunnel that is open but
    // quiet - a space doing its work and nothing else - sends nothing for the
    // message path to refresh from. The alarm says it here, so a connected
    // device never goes "offline" in the list while it is connected.
    await this.maybeRefreshRegistry();
    this.scheduleKeepaliveCheck();
  }

  // ---- HTTP relay: POST /mcp -------------------------------------------------

  private async handleMcp(request: Request): Promise<Response> {
    if (!this.deviceId || !validDeviceId(this.deviceId)) {
      return Response.json({ error: "invalid deviceId" }, { status: 400 });
    }
    const e2ee = request.headers.get("x-prime-e2ee") === "1";
    const oauthToken = request.headers.get("x-prime-oauth-token") || undefined;
    // NOTE: the device token is NOT checked here - it only gates the WS upgrade
    // (handleUpgrade). The /mcp relay is authenticated by the gateway token in
    // the worker entry; requiring the device token here would break clients that
    // legitimately use only the gateway token. The DO's job is device-liveness,
    // budget, and relay.
    if (!this.ws || this.ws.readyState !== 1) {
      return Response.json({ error: "device offline" }, { status: 503 });
    }
    if (this.pending.size >= this.maxPending) {
      return Response.json({ error: "device busy" }, { status: 503 });
    }

    // Body cap: enforce our own limit (Workers default allows 100MB; we cap).
    const maxBody = e2ee ? this.maxE2eeBytes : this.maxBodyBytes;
    const length = Number(request.headers.get("content-length") || 0);
    if (length > maxBody) {
      return Response.json({ error: "payload too large" }, { status: 413 });
    }
    let raw: string;
    let exact: string | null;
    try {
      const bytes = await request.arrayBuffer();
      // the cap is in bytes, as at the entry (a multi-byte body is not shorter for being fewer characters)
      if (bytes.byteLength > maxBody) return Response.json({ error: "payload too large" }, { status: 413 });
      ({ text: raw, exact } = decodeBody(bytes));
    } catch {
      return Response.json({ error: "invalid body" }, { status: 400 });
    }
    let body: unknown;
    if (e2ee) {
      // Opaque E2EE envelope: the gateway never parses the inner JSON-RPC.
      if (!raw) return Response.json({ error: "invalid body" }, { status: 400 });
      body = undefined;
    } else {
      try {
        body = JSON.parse(raw);
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
    }

    // Track relay clients (admin "Clients" view): keyed by client IP, with
    // the MCP client name captured from initialize when present.
    this.recordClient(request, body);

    // Relay token (device-side auth, opaque to the gateway) - same as Bun.
    const relayToken =
      request.headers.get("x-device-token") || new URL(request.url).searchParams.get("token") || undefined;

    const id = crypto.randomUUID();
    const tunnelReq = this.callFrame(id, body, relayToken, await this.clientTag(request, body), request, exact, e2ee ? (exact ?? raw) : undefined);
    const frame = JSON.stringify(tunnelReq);
    if (!frameFits(frame)) return frameTooLarge();

    return new Promise<Response>((resolve) => {
      const timer = setTimeout(() => this.expirePending(id), this.timeoutMs);
      this.pending.set(id, { kind: "http", deviceId: this.deviceId, resolve, timer });

      try {
        const ws = this.ws;
        if (!ws || ws.readyState !== 1) {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(Response.json({ error: "device offline" }, { status: 503 }));
          return;
        }
        ws.send(frame);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(Response.json({ error: "device send failed" }, { status: 502 }));
      }
    });
  }

  // ---- SSE transport: GET /sse + POST /messages --------------------------
  //
  // Legacy MCP "HTTP with SSE" transport. index.ts authenticates each request
  // (gateway token + device token + rate limit + disabled/virtual checks) and
  // rewrites the path to /sse or /messages before calling here. This DO already
  // owns the device tunnel (this.ws) and the pending-request registry, so the
  // SSE stream reuses both: POST /messages sends a tunnel request, and the
  // device's response is pushed onto the open SSE stream instead of an HTTP body.

  private async handleSse(request: Request): Promise<Response> {
    if (!this.deviceId || !validDeviceId(this.deviceId)) {
      return Response.json({ error: "invalid deviceId" }, { status: 400 });
    }
    if (this.sseSessions.size >= this.maxSseSessions) {
      return Response.json({ error: "too many streams" }, { status: 503 });
    }
    // The stream is only useful while the device tunnel is up; reject eagerly so
    // a client does not hold a dead stream open (parity with /mcp's 503).
    if (!this.ws || this.ws.readyState !== 1) {
      return Response.json({ error: "device offline" }, { status: 503 });
    }

    const sessionId = crypto.randomUUID();
    const sess: SseSession = { sessionId, controller: null, timer: null, inbound: 0 };
    const rs = new ReadableStream<Uint8Array>({
      start: (controller) => {
        sess.controller = controller;
      },
      cancel: () => {
        // Client went away (or the response was aborted): drop the session.
        this.closeSession(sessionId, null);
      },
    });
    this.sseSessions.set(sessionId, sess);
    this.resetSessionIdle(sess);

    // First event tells the client where to POST JSON-RPC messages. Standard
    // MCP clients resolve it against their SSE URL (new URL(data, base)).
    const endpoint = "/messages/" + encodeURIComponent(this.deviceId) + "?session=" + encodeURIComponent(sessionId);
    this.pushSseFrame(sess, "endpoint", endpoint);

    return new Response(rs, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    });
  }

  private async handleMessages(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("session") || request.headers.get("mcp-session-id") || "";
    if (!sessionId || !this.sseSessions.has(sessionId)) {
      return Response.json({ error: "unknown session" }, { status: 400 });
    }
    const e2ee = request.headers.get("x-prime-e2ee") === "1";

    const maxBody = e2ee ? this.maxE2eeBytes : this.maxBodyBytes;
    const length = Number(request.headers.get("content-length") || 0);
    if (length > maxBody) {
      return Response.json({ error: "payload too large" }, { status: 413 });
    }
    let raw: string;
    let exact: string | null;
    try {
      const bytes = await request.arrayBuffer();
      // the cap is in bytes, as at the entry (a multi-byte body is not shorter for being fewer characters)
      if (bytes.byteLength > maxBody) return Response.json({ error: "payload too large" }, { status: 413 });
      ({ text: raw, exact } = decodeBody(bytes));
    } catch {
      return Response.json({ error: "invalid body" }, { status: 400 });
    }
    let body: unknown;
    if (e2ee) {
      if (!raw) return Response.json({ error: "invalid body" }, { status: 400 });
      body = undefined;
    } else {
      try {
        body = JSON.parse(raw);
      } catch {
        return Response.json({ error: "invalid json" }, { status: 400 });
      }
    }

    this.recordClient(request, body);

    const obj = (body && typeof body === "object" ? body : {}) as { id?: unknown };
    const clientId = obj.id ?? null;

    if (!this.ws || this.ws.readyState !== 1) {
      return Response.json({ error: "device offline" }, { status: 503 });
    }
    if (this.pending.size >= this.maxPending) {
      return Response.json({ error: "device busy" }, { status: 503 });
    }

    const relayToken =
      request.headers.get("x-device-token") || url.searchParams.get("token") || undefined;

    const id = crypto.randomUUID();
    const tunnelReq = this.callFrame(id, body, relayToken, await this.clientTag(request, body), request, exact, e2ee ? (exact ?? raw) : undefined);
    const frame = JSON.stringify(tunnelReq);
    if (!frameFits(frame)) return frameTooLarge();
    const sess = this.sseSessions.get(sessionId)!;
    this.resetSessionIdle(sess);
    const timer = setTimeout(() => this.expirePending(id), this.timeoutMs);
    this.pending.set(id, { kind: "sse", deviceId: this.deviceId, sessionId, clientId, timer });
    try {
      this.ws.send(frame);
    } catch {
      clearTimeout(timer);
      this.pending.delete(id);
      return Response.json({ error: "device send failed" }, { status: 502 });
    }
    // Accepted: the JSON-RPC response arrives asynchronously over the SSE stream.
    return new Response(null, { status: 202 });
  }

  // The frame that carries a call to the device. A signed call carries its body as sent (`raw`) and the
  // signature; a device that says it reads the call from `raw` alone (`call-raw-only`) is not also sent the parsed
  // copy, which would double the frame and with escapes triple it. Every other call is sent as it always was.
  private callFrame(
    id: string,
    body: unknown,
    token: string | undefined,
    client: TunnelRequest["client"],
    request: Request,
    exact: string | null,
    e2ee?: string,
  ): TunnelRequest {
    const oauthToken = request.headers.get("x-prime-oauth-token") || undefined;
    const auth = oauthToken ? { token: oauthToken } : undefined;
    if (e2ee !== undefined) {
      // E2EE envelope: carry the exact outer bytes for the caller signature and
      // no plaintext request; the device opens the envelope itself.
      const callerSig = callerSigOf(request.headers);
      return {
        id,
        ...(callerSig ? { callerSig } : {}),
        e2ee,
        ...(auth ? { auth } : {}),
        ...(token ? { token } : {}),
        client,
      };
    }
    const signed = signedCall(request, exact);
    const rawOnly = signed.raw !== undefined && this.deviceCaps.has(CALL_RAW_ONLY);
    return {
      id,
      ...(!rawOnly && { request: body as NonNullable<TunnelRequest["request"]> }),
      ...(token && { token }),
      client,
      ...(auth ? { auth } : {}),
      ...signed,
    };
  }

  private expirePending(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.kind === "http") {
      entry.resolve(Response.json({ error: "timeout" }, { status: 504 }));
    } else {
      const sess = this.sseSessions.get(entry.sessionId);
      if (sess) this.pushSseError(sess, entry.clientId, -32603, "timeout");
    }
  }

  private pushSseMessage(sess: SseSession, msg: TunnelMessage): boolean {
    const payload = jsonRpcPayload(msg);
    if (payload === null) return true; // notification acknowledged - no frame
    // An unknown field line is ignored by an event-stream client: a reply signature rides in one.
    const sig = replySigOf((msg as { replySig?: unknown }).replySig);
    // The text the device signed goes out as it is when one line holds it (JSON.stringify makes one line).
    const text = (msg as { responseText?: unknown }).responseText;
    const data = typeof text === "string" && !/[\r\n]/.test(text) && ("response" in msg || parses(text)) ? text : JSON.stringify(payload);
    return this.pushSseFrame(sess, "message", data, sig === undefined ? undefined : REPLY_SIG_HEADER + ": " + sig);
  }

  private pushSseError(sess: SseSession, id: unknown, code: number, message: string): boolean {
    const payload = { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
    return this.pushSseFrame(sess, "message", JSON.stringify(payload));
  }

  private pushSseFrame(sess: SseSession, event: string, data: string, field?: string): boolean {
    if (!sess.controller) return false;
    const frame = "event: " + event + "\n" + (field ? field + "\n" : "") + "data: " + data + "\n\n";
    try {
      sess.controller.enqueue(new TextEncoder().encode(frame));
      return true;
    } catch {
      this.closeSession(sess.sessionId, null);
      return false;
    }
  }

  private resetSessionIdle(sess: SseSession): void {
    if (sess.timer) clearTimeout(sess.timer);
    sess.timer = setTimeout(() => this.closeSession(sess.sessionId, null), this.sseIdleTimeoutMs);
  }

  private closeSession(sessionId: string, err: { code: number; message: string } | null): void {
    const sess = this.sseSessions.get(sessionId);
    if (!sess) return;
    this.sseSessions.delete(sessionId);
    if (sess.timer) clearTimeout(sess.timer);
    // Drop any in-flight requests bound to this session.
    for (const [id, e] of this.pending) {
      if (e.kind === "sse" && e.sessionId === sessionId) {
        clearTimeout(e.timer);
        this.pending.delete(id);
      }
    }
    if (err) this.pushSseFrame(sess, "message", JSON.stringify({ jsonrpc: "2.0", id: null, error: err }));
    if (sess.controller) {
      try {
        sess.controller.close();
      } catch {}
    }
  }

  private resolveFromDevice(id: string, msg: TunnelMessage): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    // entry.deviceId === this.deviceId always (DO owns one device).
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (entry.kind === "http") {
      entry.resolve(toJsonRpcResponse(msg));
    } else {
      const sess = this.sseSessions.get(entry.sessionId);
      if (sess) {
        this.resetSessionIdle(sess);
        this.pushSseMessage(sess, msg);
      }
    }
  }

  private failDevice(reason: string): void {
    this.downloads.failAll(reason);
    const victims = [...this.pending.values()];
    this.pending.clear();
    for (const v of victims) {
      clearTimeout(v.timer);
      if (v.kind === "http") {
        try {
          v.resolve(Response.json({ error: reason }, { status: 503 }));
        } catch {}
      } else {
        const sess = this.sseSessions.get(v.sessionId);
        if (sess) this.pushSseError(sess, v.clientId, -32603, reason);
      }
    }
    // The device tunnel is gone: every open SSE stream is now unserviceable and
    // must be closed (in-flight requests were already errored above).
    for (const sid of [...this.sseSessions.keys()]) this.closeSession(sid, null);
  }
}

function num(raw: string | undefined, def: number): number {
  if (raw == null || raw === "") return def;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

// Shared: extract the JSON-RPC payload from a tunnel message. Returns null when
// the message is a notification acknowledgement (bare {} or response:null) -
// the client expects no response body, so callers end the exchange silently.
// A device that signs its answer may send only `responseText`, the text it signed,
// without the parsed `response` beside it (which would double a large answer in the frame).
function jsonRpcPayload(msg: TunnelMessage): unknown | null {
  const text = (msg as { responseText?: unknown }).responseText;
  const response = "response" in msg ? msg.response : text === undefined || typeof text !== "string" ? undefined : readText(text);
  if (response !== null && response !== undefined) {
    // Bare {} = notification acknowledged by a legacy device client (it has no
    // response body for notifications). Real tool responses always carry the
    // full JSON-RPC envelope, so a key-less object is unambiguous.
    if (typeof response === "object" && Object.keys(response as unknown as Record<string, unknown>).length === 0) {
      return null;
    }
    return response;
  }
  if ("error" in msg && msg.error) {
    return { jsonrpc: "2.0", id: null, error: { code: -32603, message: String(msg.error) } };
  }
  // response:null (or no response) = notification acknowledged - no body.
  return null;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// The text a device sent as its answer, parsed; an unreadable one is an error the caller can be told of.
function readText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32603, message: "the device sent an answer that is not JSON" } };
  }
}

// A signed call's answer: the device's signature goes back as a header, and the text it signed
// is the body byte for byte. Without `responseText` (a device that does not send it) the body is
// the response serialised, which is what the device serialised to sign it.
function toJsonRpcResponse(msg: TunnelMessage): Response {
  const payload = jsonRpcPayload(msg);
  if (payload === null) return new Response(null, { status: 204 });
  const sig = replySigOf((msg as { replySig?: unknown }).replySig);
  const text = (msg as { responseText?: unknown }).responseText;
  // text that is the only answer and is not JSON was turned into an error above: send that, not the text
  if (typeof text === "string" && !("response" in msg) && !parses(text)) return Response.json(payload);
  if (sig === undefined && typeof text !== "string") return Response.json(payload);
  const headers = new Headers({ "content-type": "application/json" });
  if (sig !== undefined) headers.set(REPLY_SIG_HEADER, sig);
  return new Response(typeof text === "string" ? text : JSON.stringify(payload), { headers });
}

// The most one tunnel message may be: the platform closes a WebSocket that is sent a larger one
// (32 MiB for messages a Durable Object or a Worker receives; the device's library has its own).
// A signed call carries its body twice (raw and the parsed request), and with escapes that is up to
// three times its size, so a body the entry accepted can still be too big for a frame.
export const TUNNEL_FRAME_MAX = 32 * 1024 * 1024 - 64 * 1024;
export function frameFits(frame: string): boolean {
  // UTF-16 length is at most the byte length and a character is at most 3 bytes
  if (frame.length * 3 <= TUNNEL_FRAME_MAX) return true;
  if (frame.length > TUNNEL_FRAME_MAX) return false;
  return new TextEncoder().encode(frame).byteLength <= TUNNEL_FRAME_MAX;
}
function frameTooLarge(): Response {
  return Response.json(
    { error: "payload too large", reason: "frame", hint: "a signed call travels twice, as sent and as parsed: send a smaller call or split it" },
    { status: 413 },
  );
}

/** The capabilities a device lists in its register frame: short strings, a few of them. */
function capabilitiesOf(v: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(v)) for (const c of v.slice(0, 16)) if (typeof c === "string" && c.length <= 64) out.add(c);
  return out;
}

/** What a client's signature adds to a tunnel frame: nothing for an unsigned call. */
function signedCall(request: Request, exact: string | null): { raw?: string; callerSig?: string } {
  const callerSig = callerSigOf(request.headers);
  if (callerSig === undefined) return {};
  return { callerSig, ...(exact !== null && { raw: exact }) };
}
