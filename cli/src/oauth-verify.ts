// Verification of the gateway's hosted-app OAuth access tokens on the device.
//
// Hosted MCP clients (ChatGPT web, Claude remote connectors, Gemini Apps) call
// the gateway with `Authorization: Bearer <access_token>`; the gateway forwards
// that exact token in the tunnel frame's `auth.token`. The device verifies the
// ES256 JWT against the gateway's published JWKS itself, so a compromised relay
// cannot simply claim a client was authorized.

export interface HostedClaims {
  iss: string;
  sub: string;
  aud?: string | string[];
  client_id: string;
  device_id: string;
  scope: string;
  iat: number;
  exp: number;
  jti?: string;
  nbf?: number;
}

type Jwk = Record<string, unknown> & { kid?: string };

export interface HostedAuthConfig {
  /** The gateway's JWKS URL (usually https://<gateway>/oauth/jwks.json). */
  jwksUrl?: string;
  /** Expected issuer; defaults to the origin of jwksUrl. */
  issuer?: string;
  deviceId: string;
  /** Clock/tests seam. */
  now?: () => number;
  /** Test seam: replaces the network fetch of the JWKS. */
  fetchJwks?: () => Promise<{ keys?: Jwk[] }>;
  /** Optional fixed public JWK instead of fetching a JWKS (pinned gateway key). */
  publicJwk?: Jwk;
}

export class HostedAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "HostedAuthError";
  }
}

const MAX_TOKEN_CHARS = 8 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_JWKS_KEYS = 32;
const MAX_JWK_CHARS = 8 * 1024;

/** Read a JSON response body with a hard byte cap (the timeout covers the body too). */
async function readJsonCapped(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS is too large");
  }
  if (!res.body) return {};
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function b64urlBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function b64urlText(value: string): string {
  return new TextDecoder().decode(b64urlBytes(value));
}

export function hostedClaimsOf(token: string): HostedClaims | undefined {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_CHARS) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    return JSON.parse(b64urlText(parts[1]!)) as HostedClaims;
  } catch {
    return undefined;
  }
}

/**
 * Verifies hosted OAuth access tokens against the gateway's JWKS. Keys are
 * cached for five minutes and refreshed immediately when an unknown `kid`
 * appears.
 */
export class HostedAuthVerifier {
  readonly config: HostedAuthConfig;
  private keys: { at: number; list: Jwk[] } | null = null;
  private lastAttemptAt = 0;
  private failure: { at: number; code: string; message: string } | null = null;

  constructor(config: HostedAuthConfig) {
    this.config = config;
  }

  private issuer(): string | undefined {
    if (this.config.issuer) return this.config.issuer;
    if (!this.config.jwksUrl) return undefined;
    try {
      const origin = new URL(this.config.jwksUrl).origin;
      return origin;
    } catch {
      return undefined;
    }
  }

  private async fetchKeys(refresh = false): Promise<Jwk[]> {
    if (this.config.publicJwk) return [this.config.publicJwk];
    const now = (this.config.now ?? Date.now)();
    if (!refresh && this.keys && now - this.keys.at < 5 * 60_000) return this.keys.list;
    if (this.failure && now - this.failure.at < 30_000) throw new HostedAuthError(this.failure.code, this.failure.message);
    // An unknown kid may force one refresh, but not one network request per call: a
    // gateway that forwards many bad tokens cannot make this device fetch without bound.
    if (refresh && this.lastAttemptAt > 0 && now - this.lastAttemptAt < 10_000 && this.keys) return this.keys.list;
    this.lastAttemptAt = now;
    try {
      let body: { keys?: Jwk[] };
      if (this.config.fetchJwks) body = await this.config.fetchJwks();
      else {
        if (!this.config.jwksUrl) throw new HostedAuthError("no-jwks", "no JWKS URL is configured for hosted OAuth verification");
        const res = await (globalThis.fetch)(this.config.jwksUrl, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS answered HTTP " + res.status);
        body = (await readJsonCapped(res, MAX_JWKS_BYTES)) as { keys?: Jwk[] };
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS is malformed");
      const list = Array.isArray(body.keys) ? body.keys : [];
      if (list.length === 0) throw new HostedAuthError("jwks-empty", "the gateway's JWKS lists no keys");
      if (list.length > MAX_JWKS_KEYS) throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS lists too many keys");
      for (const jwk of list) {
        if (!jwk || typeof jwk !== "object" || Array.isArray(jwk) || JSON.stringify(jwk).length > MAX_JWK_CHARS) {
          throw new HostedAuthError("jwks-unavailable", "the gateway's JWKS holds an invalid key");
        }
      }
      this.keys = { at: now, list };
      this.failure = null;
      return list;
    } catch (err) {
      const code = err instanceof HostedAuthError ? err.code : "jwks-unavailable";
      const message = err instanceof Error ? err.message : String(err);
      this.failure = { at: now, code, message };
      throw err instanceof HostedAuthError ? err : new HostedAuthError(code, message);
    }
  }

  private async verifySignature(token: string): Promise<void> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_CHARS) throw new HostedAuthError("malformed", "the token is too large or empty");
    const parts = token.split(".");
    if (parts.length !== 3) throw new HostedAuthError("malformed", "not a JWT");
    let header: { alg?: unknown; kid?: unknown };
    try {
      header = JSON.parse(b64urlText(parts[0]!)) as { alg?: unknown; kid?: unknown };
    } catch {
      throw new HostedAuthError("malformed", "token header is not JSON");
    }
    if (header.alg !== "ES256") throw new HostedAuthError("bad-alg", "unsupported token algorithm " + String(header.alg));
    const signature = b64urlBytes(parts[2]!);
    const data = new TextEncoder().encode(parts[0] + "." + parts[1]);
    const check = async (keys: Jwk[]): Promise<boolean> => {
      let candidates = keys.filter((k) => typeof header.kid !== "string" || !k.kid || k.kid === header.kid);
      if (candidates.length === 0) candidates = keys;
      for (const jwk of candidates) {
        try {
          const key = await crypto.subtle.importKey("jwk", jwk as any, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
          if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, data)) return true;
        } catch {}
      }
      return false;
    };
    let keys = await this.fetchKeys(false);
    if (await check(keys)) return;
    keys = await this.fetchKeys(true);
    if (await check(keys)) return;
    throw new HostedAuthError("bad-signature", "the token signature is not from the pinned gateway key");
  }

  async verify(token: string): Promise<HostedClaims> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_CHARS) throw new HostedAuthError("malformed", "the token is too large or empty");
    await this.verifySignature(token);
    const claims = hostedClaimsOf(token);
    if (!claims) throw new HostedAuthError("malformed", "token payload is not JSON");
    const now = (this.config.now ?? Date.now)();
    const expectedIssuer = this.issuer();
    if (expectedIssuer && claims.iss !== expectedIssuer) throw new HostedAuthError("wrong-issuer", "token issuer is not this gateway");
    if (typeof claims.exp !== "number" || claims.exp * 1000 + 60_000 < now) throw new HostedAuthError("expired", "the access token has expired");
    if (typeof claims.nbf === "number" && claims.nbf * 1000 - 60_000 > now) throw new HostedAuthError("not-yet-valid", "the access token is not valid yet");
    if (claims.device_id !== this.config.deviceId) throw new HostedAuthError("wrong-device", "the access token is for another device");
    const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
    if (!scopes.includes("mcp:device:" + this.config.deviceId)) throw new HostedAuthError("wrong-scope", "the access token lacks this device's scope");
    if (typeof claims.sub !== "string" || claims.sub.length === 0) throw new HostedAuthError("no-subject", "the access token names no subject");
    return claims;
  }
}
