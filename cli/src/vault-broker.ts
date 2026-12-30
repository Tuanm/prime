// Host-side vault broker.
//
// The vault key and raw secrets never enter a space.  A single broker per host
// runs on demand (started by prime spaces), keeps only the scopes registered by
// the host CLI, and exposes an allowlisted HTTP tool over a per-space token.
// The control channel is a Unix socket (host-only); the HTTP listener binds to
// the space's private gateway address, never to a public interface.

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isNonPublicAddress as isPrivateAddress } from "./private-address.ts";
import { createHmac, randomBytes } from "node:crypto";

export interface BrokerScope {
  values?: Record<string, string>;
  secrets: Record<string, { value: string; hosts: string[] }>;
  codes: Record<string, { secret: string; digits: number; period: number; algorithm: string; hosts: string[] }>;
}

// Bump when a broker change must not be served by an already-running process
// from an older prime binary.
const BROKER_PROTOCOL = 2;

export interface BrokerState {
  pid: number;
  socket: string;
  token: string;
  started_at: string;
  protocol?: number;
}

interface ListenerInfo {
  bind: string;
  port: number;
  server: ReturnType<typeof Bun.serve>;
  tokens: Set<string>;
  unix?: string;
}

const IDLE_MS = Math.max(1_000, Number(process.env.PRIME_BROKER_IDLE_MS) || 10 * 60_000);
// A host CLI can crash between registering a scope and unregistering it. Bound
// how long an abandoned scope can keep secrets in broker memory.
const SCOPE_TTL_MS = Math.max(1_000, Number(process.env.PRIME_BROKER_SCOPE_TTL_MS) || 24 * 60 * 60_000);
const MAX_BODY = 1_000_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DANGEROUS_METHODS = new Set(["CONNECT", "TRACE"]);

function brokerDir(configPath: string): string {
  return dirname(configPath);
}

function brokerStatePath(configPath: string): string {
  return join(brokerDir(configPath), "broker.json");
}

function brokerSocketPath(configPath: string): string {
  return join(brokerDir(configPath), "broker.sock");
}

function randomToken(): string {
  return randomBytes(24).toString("hex");
}

function base32(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

function totpNow(entry: { secret: string; digits: number; period: number; algorithm: string }, now = Date.now()): string {
  const period = entry.period || 30;
  const counter = Math.floor(now / 1000 / period);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac((entry.algorithm || "SHA1").toLowerCase(), base32(entry.secret)).update(buffer).digest();
  const offset = digest[digest.length - 1]! & 0xf;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  const digits = entry.digits || 6;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

function hostAllowed(host: string, allowed: string[]): boolean {
  const target = host.toLowerCase();
  return allowed.some((entry) => {
    const rule = entry.toLowerCase();
    return target === rule || target.endsWith("." + rule);
  });
}

function substitute(value: unknown, mapping: Map<string, string>): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const [placeholder, secret] of mapping) text = text.split(placeholder).join(secret);
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, mapping));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = substitute(item, mapping);
    return out;
  }
  return value;
}

function usedPlaceholders(value: unknown, present: Set<string>, out = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    for (const placeholder of present) if (value.includes(placeholder)) out.add(placeholder);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) usedPlaceholders(item, present, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) usedPlaceholders(item, present, out);
  }
  return out;
}

function redact(value: unknown, secrets: string[], placeholders: string[]): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) if (secret.length > 0) text = text.split(secret).join("***");
    for (const placeholder of placeholders) text = text.split(placeholder).join("***");
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets, placeholders));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redact(item, secrets, placeholders);
    return out;
  }
  return value;
}

/** Start the broker process; used by the hidden CLI command. */
export async function brokerMain(): Promise<void> {
  const dir = process.env.PRIME_BROKER_DIR;
  if (!dir) throw new Error("PRIME_BROKER_DIR is required");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const socketPath = join(dir, "broker.sock");
  const statePath = join(dir, "broker.json");
  rmSync(statePath, { force: true });
  rmSync(socketPath, { force: true });

  const controlToken = randomToken();
  const scopes = new Map<string, { scope: BrokerScope; bind: string; port: number; listenerKey: string; expires: number }>();
  const rate = new Map<string, { count: number; start: number }>();
  const listeners = new Map<string, ListenerInfo>();
  const stats = { requests: 0, startedAt: Date.now() };
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (scopes.size > 0) return;
    idleTimer = setTimeout(() => shutdown(), IDLE_MS);
    (idleTimer as any).unref?.();
  };

  const shutdown = () => {
    for (const listener of listeners.values()) {
      try {
        listener.server.stop(true);
      } catch {}
    }
    try {
      control.stop(true);
    } catch {}
    rmSync(statePath, { force: true });
    rmSync(socketPath, { force: true });
    process.exit(0);
  };

  const auth = (req: Request) => req.headers.get("x-broker-control") === controlToken;

  const control = Bun.serve({
    unix: socketPath,
    fetch: async (req) => {
      if (!auth(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      let body: any;
      try {
        body = await req.json();
      } catch {
        return Response.json({ error: "invalid JSON" }, { status: 400 });
      }
      if (body?.op === "status") {
        return Response.json({
          ok: true,
          pid: process.pid,
          started_at: new Date(stats.startedAt).toISOString(),
          scopes: scopes.size,
          listeners: [...listeners.values()].map((l) => ({ bind: l.bind, port: l.port, tokens: l.tokens.size })),
          requests: stats.requests,
        });
      }
      if (body?.op === "shutdown") {
        setTimeout(() => shutdown(), 10);
        return Response.json({ ok: true });
      }
      if (body?.op === "register") {
        const token = String(body.token ?? "");
        const unix = typeof body.unix === "string" && body.unix.length > 0 ? body.unix : undefined;
        const bind = unix ? "unix" : String(body.bind ?? "");
        const port = unix ? 0 : Number(body.port);
        if (!token || (!unix && (!bind || !Number.isInteger(port) || port < 1 || port > 65535))) {
          return Response.json({ error: "invalid register" }, { status: 400 });
        }
        if (!unix && bind !== "127.0.0.1" && bind !== "0.0.0.0" && !isPrivateAddress(bind)) {
          return Response.json({ error: "bind address must be private" }, { status: 400 });
        }
        const key = unix ? "unix:" + unix : bind + ":" + port;
        let listener = listeners.get(key);
        if (!listener) {
          const handler = async (req: Request) => {
            if (req.method !== "POST" || new URL(req.url).pathname !== "/http") return Response.json({ error: "not found" }, { status: 404 });
            const tokenHeader = req.headers.get("x-prime-broker-token") ?? "";
            const registration = scopes.get(tokenHeader);
            if (!registration) return Response.json({ error: "unauthorized" }, { status: 401 });
            const now = Date.now();
            if (registration.expires < now) return Response.json({ error: "scope expired" }, { status: 401 });
            registration.expires = now + SCOPE_TTL_MS;
            const bucket = rate.get(tokenHeader);
            if (!bucket || now - bucket.start >= 60_000) rate.set(tokenHeader, { count: 1, start: now });
            else if (++bucket.count > 120) return Response.json({ error: "broker rate limit exceeded" }, { status: 429 });
            const declared = Number(req.headers.get("content-length") ?? "0");
            if (Number.isFinite(declared) && declared > 64_000) return Response.json({ error: "request too large" }, { status: 413 });
            return httpTool(req, registration.scope);
          };
          let server: ReturnType<typeof Bun.serve>;
          try {
            server = unix ? Bun.serve({ unix, fetch: handler }) : Bun.serve({ hostname: bind, port, fetch: handler });
          } catch (err) {
            return Response.json({ error: "cannot bind " + (unix ?? bind + ":" + port) + ": " + (err instanceof Error ? err.message : String(err)) }, { status: 500 });
          }
          listener = { bind: unix ?? bind, port, server, tokens: new Set(), ...(unix ? { unix } : {}) };
          listeners.set(key, listener);
        }
        listener.tokens.add(token);
        scopes.set(token, { scope: body.scope as BrokerScope, bind: unix ?? bind, port, listenerKey: key, expires: Date.now() + SCOPE_TTL_MS });
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        return Response.json({ ok: true });
      }
      if (body?.op === "unregister") {
        const token = String(body.token ?? "");
        const registration = scopes.get(token);
        if (registration) {
          scopes.delete(token);
          const listener = listeners.get(registration.listenerKey);
          listener?.tokens.delete(token);
          if (listener && listener.tokens.size === 0) {
            try {
              listener.server.stop(true);
            } catch {}
            if (listener.unix) rmSync(listener.unix, { force: true });
            listeners.delete(registration.listenerKey);
          }
        }
        if (scopes.size === 0) scheduleIdle();
        return Response.json({ ok: true });
      }
      return Response.json({ error: "unknown op" }, { status: 400 });
    },
  });
  try {
    chmodSync(socketPath, 0o600);
  } catch {}
  const state: BrokerState = { pid: process.pid, socket: socketPath, token: controlToken, started_at: new Date(stats.startedAt).toISOString(), protocol: BROKER_PROTOCOL };
  writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
  chmodSync(statePath, 0o600);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  scheduleIdle();
  const prune = setInterval(() => {
    const now = Date.now();
    for (const [token, registration] of scopes) {
      if (registration.expires >= now) continue;
      scopes.delete(token);
      const listener = listeners.get(registration.listenerKey);
      if (!listener) continue;
      listener.tokens.delete(token);
      if (listener.tokens.size > 0) continue;
      try {
        listener.server.stop(true);
      } catch {}
      if (listener.unix) rmSync(listener.unix, { force: true });
      listeners.delete(registration.listenerKey);
    }
    if (scopes.size === 0) scheduleIdle();
  }, Math.min(60_000, Math.max(1_000, Math.floor(SCOPE_TTL_MS / 4))));
  (prune as any).unref?.();
  await new Promise<void>(() => {});
}

const MAX_REQUEST_BODY = 64_000;

/** Read a JSON request without trusting content-length (chunked bodies bypass it). */
async function readJsonBody(req: Request): Promise<{ ok: true; body: any } | { ok: false; status: number; error: string }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY) return { ok: false, status: 413, error: "request too large" };
  if (!req.body) return { ok: true, body: {} };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_REQUEST_BODY) {
        try { await reader.cancel(); } catch {}
        return { ok: false, status: 413, error: "request too large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "invalid request body" };
  }
  let body: any;
  try {
    body = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8"));
  } catch {
    return { ok: false, status: 400, error: "invalid JSON" };
  }
  return { ok: true, body };
}

interface PinnedAddress {
  address: string;
  family: number;
}

/**
 * One HTTPS request whose DNS answer is the one already validated: the socket connects to the pinned address and
 * still sends the real hostname for SNI and certificate verification. Response bytes are capped as they arrive.
 */
function pinnedHttps(
  target: URL,
  hostname: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  addresses: PinnedAddress[],
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = (value: { status: number; headers: Record<string, string>; body: Buffer }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = httpsRequest(
      {
        hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        lookup: ((_host: string, options: unknown, callback: (...args: unknown[]) => void) => {
          const all = options && typeof options === "object" && (options as { all?: boolean }).all === true;
          if (all) callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
          else callback(null, addresses[0]!.address, addresses[0]!.family);
        }) as never,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          responseHeaders[key] = Array.isArray(value) ? value.join(", ") : String(value);
        }
        if (status >= 300 && status < 400) {
          res.resume();
          succeed({ status, headers: responseHeaders, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_BODY) {
            fail(new Error("response too large"));
            req.destroy();
            res.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => succeed({ status, headers: responseHeaders, body: Buffer.concat(chunks, total) }));
        res.on("error", fail);
      },
    );
    req.on("error", fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function httpTool(req: Request, scope: BrokerScope): Promise<Response> {
  const parsed = await readJsonBody(req);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
  const body = parsed.body;
  const method = String(body?.method ?? "GET").toUpperCase();
  if (DANGEROUS_METHODS.has(method)) return Response.json({ error: "method not allowed" }, { status: 400 });
  const secretPlaceholders = new Set(Object.keys(scope.secrets));
  const codePlaceholders = new Set(Object.keys(scope.codes));
  const usedSecrets = usedPlaceholders(body, secretPlaceholders);
  const usedCodes = usedPlaceholders(body, codePlaceholders);
  if (usedSecrets.size === 0 && usedCodes.size === 0) {
    return Response.json({ error: "no vault secret/code is used; use local tools for non-secret requests" }, { status: 400 });
  }

  const mapping = new Map<string, string>();
  const currentCodes: string[] = [];
  for (const placeholder of usedSecrets) mapping.set(placeholder, scope.secrets[placeholder]!.value);
  for (const placeholder of usedCodes) {
    const code = totpNow(scope.codes[placeholder]!);
    currentCodes.push(code);
    mapping.set(placeholder, code);
  }
  const substituted = substitute(body, mapping) as any;
  let target: URL;
  try {
    target = new URL(String(substituted.url));
  } catch {
    return Response.json({ error: "invalid url" }, { status: 400 });
  }
  // A secret must never travel over cleartext.
  if (target.protocol !== "https:") {
    return Response.json({ error: "secrets/codes require an https url" }, { status: 400 });
  }
  // Every used secret/code must individually allow the final target host. A
  // union check would let one allowed secret carry another secret to the wrong
  // host.
  for (const placeholder of usedSecrets) {
    const hosts = scope.secrets[placeholder]!.hosts;
    if (hosts.length === 0 || !hostAllowed(target.hostname, hosts)) {
      return Response.json({ error: "host is not allowed for the used secret/code" }, { status: 403 });
    }
  }
  for (const placeholder of usedCodes) {
    const hosts = scope.codes[placeholder]!.hosts;
    if (hosts.length === 0 || !hostAllowed(target.hostname, hosts)) {
      return Response.json({ error: "host is not allowed for the used secret/code" }, { status: 403 });
    }
  }
  const startedAt = Date.now();
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  let resolved: PinnedAddress[];
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    resolved = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(() => reject(new Error("dns timeout")), Math.min(5000, REQUEST_TIMEOUT_MS));
      }),
    ]);
  } catch {
    return Response.json({ error: "cannot resolve host" }, { status: 502 });
  } finally {
    if (dnsTimer !== undefined) clearTimeout(dnsTimer);
  }
  // Every answer must be public, and the request is pinned to the validated answers below so a second
  // lookup cannot swap in a private address (DNS rebinding).
  if (resolved.length === 0) return Response.json({ error: "cannot resolve host" }, { status: 502 });
  if (resolved.some((entry) => isPrivateAddress(entry.address))) {
    return Response.json({ error: "private addresses are not allowed" }, { status: 403 });
  }
  const headers: Record<string, string> = {};
  if (substituted.headers && typeof substituted.headers === "object") {
    for (const [key, value] of Object.entries(substituted.headers as Record<string, unknown>)) {
      if (typeof value === "string" && !/^(host|content-length|transfer-encoding)$/i.test(key)) headers[key] = value;
    }
  }
  let result: { status: number; headers: Record<string, string>; body: Buffer };
  try {
    result = await pinnedHttps(
      target,
      hostname,
      method,
      headers,
      method === "GET" || method === "HEAD" ? undefined : typeof substituted.body === "string" ? substituted.body : JSON.stringify(substituted.body ?? ""),
      resolved,
      Math.max(1000, REQUEST_TIMEOUT_MS - (Date.now() - startedAt)),
    );
  } catch (error) {
    if (error instanceof Error && error.message === "response too large") return Response.json({ error: "response too large" }, { status: 502 });
    return Response.json({ error: "upstream request failed" }, { status: 502 });
  }
  if (result.status >= 300 && result.status < 400) return Response.json({ error: "redirects are not followed" }, { status: 502 });
  const text = result.body.toString("utf8");
  const secretValues = [...usedSecrets].map((placeholder) => scope.secrets[placeholder]!.value);
  const redacted = redact({ status: result.status, headers: result.headers, body: text }, [...secretValues, ...currentCodes], [...usedSecrets, ...usedCodes]);
  return Response.json(redacted);
}

// ---- host CLI helpers ------------------------------------------------------

export function readBrokerState(configPath: string): BrokerState | undefined {
  const file = brokerStatePath(configPath);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BrokerState;
    if (!parsed.pid || !parsed.socket || !parsed.token) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function control(configPath: string, body: unknown, timeoutMs = 1000): Promise<any> {
  const state = readBrokerState(configPath);
  if (!state) throw new Error("broker is not running");
  const response = await fetch("http://broker/control", {
    method: "POST",
    unix: state.socket,
    headers: { "content-type": "application/json", "x-broker-control": state.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  } as RequestInit & { unix: string });
  return response.json();
}

/** Ensure the single host broker is running; returns its metadata. */
export async function ensureBroker(configPath: string): Promise<BrokerState> {
  const existing = readBrokerState(configPath);
  if (existing && pidAlive(existing.pid) && existsSync(existing.socket)) {
    if (existing.protocol === BROKER_PROTOCOL) {
      try {
        await control(configPath, { op: "status" }, 800);
        return existing;
      } catch {}
    }
    // An older broker (or an unresponsive one) must not keep serving after a
    // security fix lands in the host binary.
    try {
      await control(configPath, { op: "shutdown" }, 800);
    } catch {}
    for (let i = 0; i < 20 && existsSync(existing.socket); i++) await Bun.sleep(25);
    if (pidAlive(existing.pid)) {
      try { process.kill(existing.pid, "SIGTERM"); } catch {}
    }
  }
  rmSync(brokerStatePath(configPath), { force: true });
  rmSync(brokerSocketPath(configPath), { force: true });
  const dir = brokerDir(configPath);
  const brokerEnv: Record<string, string | undefined> = { PRIME_BROKER_DIR: dir };
  // The broker needs almost nothing from the caller's environment. Copying all
  // of it would silently hand it unrelated credentials (cloud tokens, etc.).
  const inherited = new Set([
    "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE",
    "TERM", "NO_COLOR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "no_proxy", "all_proxy",
    "PRIME_BROKER_IDLE_MS", "PRIME_BROKER_SCOPE_TTL_MS",
  ]);
  for (const key of inherited) {
    const value = process.env[key];
    if (value !== undefined) brokerEnv[key] = value;
  }
  const child = Bun.spawn({
    cmd: [process.execPath, "__vault-broker"],
    env: brokerEnv,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  (child as any).unref?.();
  const deadline = Date.now() + 3000;
  for (;;) {
    const state = readBrokerState(configPath);
    if (state && pidAlive(state.pid)) return state;
    if (Date.now() > deadline) throw new Error("the vault broker did not start");
    await Bun.sleep(50);
  }
}

export async function registerBrokerScope(
  configPath: string,
  token: string,
  bind: string | undefined,
  port: number | undefined,
  scope: BrokerScope,
  unix?: string,
): Promise<void> {
  const result = await control(configPath, { op: "register", token, bind, port, scope, unix }, 3000);
  if (!result?.ok) throw new Error(result?.error ?? "broker registration failed");
}

export async function unregisterBrokerScope(configPath: string, token: string | undefined): Promise<void> {
  if (!token) return;
  try {
    await control(configPath, { op: "unregister", token }, 800);
  } catch {}
}

export async function brokerStatus(configPath: string): Promise<{ running: boolean; pid?: number; socket?: string; started_at?: string; scopes?: number; listeners?: unknown; requests?: number }> {
  const state = readBrokerState(configPath);
  if (!state || !pidAlive(state.pid)) return { running: false };
  try {
    const result = await control(configPath, { op: "status" }, 800);
    return { running: true, pid: state.pid, socket: state.socket, started_at: result.started_at, scopes: result.scopes, listeners: result.listeners, requests: result.requests };
  } catch {
    return { running: false, pid: state.pid, socket: state.socket };
  }
}
