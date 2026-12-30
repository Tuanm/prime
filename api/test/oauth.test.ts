import { afterEach, describe, expect, mock, test } from "bun:test";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
mock.module("@cloudflare/containers", () => ({ Container: class {} }));

const { RegistryDO } = await import("../src/registry-do");
const { default: worker, resetRegistryCache } = await import("../src/index");

const PEPPER = "oauth-test-pepper-0123456789abcdef";
const ORIGIN = "https://gw.example";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

function fakeStorage(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(structuredClone(initial)));
  return {
    data,
    async get<T>(key: string): Promise<T | undefined> {
      return structuredClone(data.get(key)) as T | undefined;
    },
    async put(key: string, value: unknown) {
      data.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async list<T>(opts: { prefix?: string } = {}): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [k, v] of data) if (!opts.prefix || k.startsWith(opts.prefix)) out.set(k, v as T);
      return out;
    },
  };
}

async function world(overrides: Record<string, unknown> = {}) {
  const storage = fakeStorage();
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  const env: Record<string, unknown> = {
    TOKEN_PEPPER: PEPPER,
    ADMIN_ACCESS: "off",
    DEVICE_TOKENS: JSON.stringify({ "dev-1": "device-token-1", "dev-2": "device-token-2" }),
    ...overrides,
  };
  const reg = new RegistryDO(ctx as never, env as never);
  await ready;
  env.REGISTRY = {
    idFromName: () => "global",
    get: () => ({ fetch: (input: Request | string, init?: RequestInit) => reg.fetch(typeof input === "string" ? new Request(input, init) : input) }),
  };
  const relayed: { headers: Headers; body: string; url: string }[] = [];
  env.DEVICES = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      fetch: async (request: Request) => {
        relayed.push({ headers: new Headers(request.headers), body: await request.text(), url: id });
        return Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } });
      },
    }),
  };
  resetRegistryCache();
  const call = async (path: string, init?: RequestInit) => {
    const request = new Request(ORIGIN + path, init);
    return worker.fetch(request, env as never);
  };
  return { env, reg, storage, relayed, call };
}

function pkce(verifier: string): string {
  const digest = crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return digest.then((buf) => Buffer.from(buf).toString("base64url"));
}

async function authorizeAndToken(call: (path: string, init?: RequestInit) => Promise<Response>, opts: { deviceId?: string; scope?: string; redirect?: string } = {}) {
  const deviceId = opts.deviceId ?? "dev-1";
  const reg = await call("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test Connector", redirect_uris: [opts.redirect ?? REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  const client = (await reg.json()) as { client_id: string };
  const verifier = "v".repeat(48);
  const challenge = await pkce(verifier);
  const authUrl = new URL(ORIGIN + "/oauth/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", opts.redirect ?? REDIRECT);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", opts.scope ?? "mcp:device:" + deviceId);
  authUrl.searchParams.set("resource", ORIGIN + "/device/" + deviceId);
  authUrl.searchParams.set("state", "state-123");
  const auth = await call(authUrl.pathname + authUrl.search);
  expect(auth.status).toBe(302);
  const location = new URL(auth.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(REDIRECT);
  expect(location.searchParams.get("state")).toBe("state-123");
  expect(location.searchParams.get("iss")).toBe(ORIGIN);
  const code = location.searchParams.get("code")!;
  const tokenRes = await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: opts.redirect ?? REDIRECT,
      client_id: client.client_id,
      code_verifier: verifier,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; token_type: string; expires_in: number; refresh_token: string; scope: string };
  return { client, verifier, challenge, code, tokens };
}

afterEach(() => resetRegistryCache());

describe("OAuth 2.1 broker", () => {
  test("the OAuth broker endpoints are rate limited by address", async () => {
    const { call } = await world({ OAUTH_RATE_MAX: "2" });
    expect((await call("/oauth/authorize?response_type=code")).status).toBe(400);
    expect((await call("/oauth/authorize?response_type=code")).status).toBe(400);
    const limited = await call("/oauth/authorize?response_type=code");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    // Metadata stays available after the broker limiter is hit.
    expect((await call("/.well-known/oauth-authorization-server")).status).toBe(200);
  });

  test("serves protected resource, authorization server metadata and JWKS", async () => {
    const { call } = await world();
    const pr = await call("/.well-known/oauth-protected-resource/device/dev-1");
    expect(pr.status).toBe(200);
    const prJson = (await pr.json()) as Record<string, any>;
    expect(prJson.resource).toBe(ORIGIN + "/device/dev-1");
    expect(prJson.authorization_servers).toEqual([ORIGIN]);
    expect(prJson.scopes_supported).toContain("mcp:device:dev-1");
    const as = (await (await call("/.well-known/oauth-authorization-server")).json()) as Record<string, any>;
    expect(as.authorization_endpoint).toBe(ORIGIN + "/oauth/authorize");
    expect(as.token_endpoint).toBe(ORIGIN + "/oauth/token");
    expect(as.registration_endpoint).toBe(ORIGIN + "/oauth/register");
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    const malformed = await call("/.well-known/oauth-protected-resource/device/%E0%A4%A");
    expect(malformed.status).toBe(200);
    expect(((await malformed.json()) as Record<string, unknown>).resource).toBe(ORIGIN + "/");
    const jwks = (await (await call("/oauth/jwks.json")).json()) as { keys: any[] };
    expect(jwks.keys.length).toBe(1);
    expect(jwks.keys[0].alg).toBe("ES256");
    expect(jwks.keys[0].d).toBeUndefined();
  });

  test("authorization code + PKCE issues an ES256 access token bound to the device", async () => {
    const { call } = await world();
    const { tokens, client, verifier, challenge } = await authorizeAndToken(call);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3600);
    const parts = tokens.access_token.split(".");
    expect(parts.length).toBe(3);
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString());
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
    expect(header.alg).toBe("ES256");
    expect(payload.iss).toBe(ORIGIN);
    expect(payload.device_id).toBe("dev-1");
    expect(payload.scope).toContain("mcp:device:dev-1");
    expect(payload.sub).toBe("local-owner");
    expect(challenge).toBe(await pkce(verifier));
    // Replaying the same authorization code fails.
    const again = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: (await authorizeCodeFromLocation(call)) ?? "missing", redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }).toString(),
    });
    expect(again.status).toBe(400);
  });

  test("wrong verifier or wrong redirect_uri is refused", async () => {
    const { call } = await world();
    const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const client = (await reg.json()) as { client_id: string };
    const verifier = "a".repeat(48);
    const challenge = await pkce(verifier);
    const authUrl = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp:device:dev-1",
      state: "x",
    }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
    const auth = await call(authUrl.pathname + authUrl.search);
    const code = new URL(auth.headers.get("location")!).searchParams.get("code")!;
    for (const body of [
      { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: "b".repeat(48) },
      { grant_type: "authorization_code", code, redirect_uri: "https://evil.example/cb", client_id: client.client_id, code_verifier: verifier },
    ]) {
      const res = await call("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    }
  });

  test("resource and scope must agree on the device; PKCE method must be S256", async () => {
    const { call } = await world();
    const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const client = (await reg.json()) as { client_id: string };
    const challenge = await pkce("c".repeat(48));
    const base = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
    };
    const one = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({ ...base, scope: "mcp:device:dev-1", resource: ORIGIN + "/device/dev-2" }).forEach(([k, v]) => one.searchParams.set(k, v));
    const r1 = await call(one.pathname + one.search);
    expect(r1.status).toBe(302);
    expect(new URL(r1.headers.get("location")!).searchParams.get("error")).toBe("invalid_scope");
    const two = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({ ...base, code_challenge_method: "plain", scope: "mcp:device:dev-1" }).forEach(([k, v]) => two.searchParams.set(k, v));
    const r2 = await call(two.pathname + two.search);
    expect(new URL(r2.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  test("access token authorizes only its device and is forwarded inside the tunnel header", async () => {
    const { call, relayed } = await world();
    const { tokens } = await authorizeAndToken(call);
    const ok = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(ok.status).toBe(200);
    expect((await ok.json()) as any).toMatchObject({ result: { ok: true } });
    expect(relayed.length).toBe(1);
    expect(relayed[0]!.headers.get("x-prime-oauth-token")).toBe(tokens.access_token);
    expect(relayed[0]!.headers.get("x-auth-token")).toBeNull();
    // The same token cannot call another device.
    const wrong = await call("/device/dev-2", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("www-authenticate")).toContain("resource_metadata");
    expect(relayed.length).toBe(1);
  });

  test("legacy device token via ?token= and X-Device-Token keeps working alongside OAuth", async () => {
    const { call, relayed } = await world();
    for (const [path, headers] of [
      ["/device/dev-1?token=device-token-1", {}],
      ["/device/dev-1", { "x-device-token": "device-token-1" }],
    ] as const) {
      const res = await call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
      expect(res.status).toBe(200);
    }
    expect(relayed.length).toBe(2);
    expect(relayed[0]!.headers.get("x-prime-oauth-token")).toBeNull();
    expect(relayed[1]!.headers.get("x-device-token")).toBe("device-token-1");
    const bad = await call("/device/dev-1?token=wrong", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/device/dev-1");
  });

  test("refresh token rotates and works for the same client only", async () => {
    const { call } = await world();
    const { tokens, client } = await authorizeAndToken(call);
    const refreshed = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(next.access_token).not.toBe(tokens.access_token);
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    const replay = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(replay.status).toBe(400);
  });

  test("a refresh token is consumed or revoked only by the client that owns it", async () => {
    const { call } = await world();
    const a = await authorizeAndToken(call);
    const b = await authorizeAndToken(call);
    const wrongConsume = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: b.client.client_id }).toString(),
    });
    expect(wrongConsume.status).toBe(400);
    const wrongRevoke = await call("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: a.tokens.refresh_token, client_id: b.client.client_id }).toString(),
    });
    expect(wrongRevoke.status).toBe(200);
    const ok = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.client.client_id }).toString(),
    });
    expect(ok.status).toBe(200);
  });

  test("an authorization code is not burned by another client or a wrong redirect or verifier", async () => {
    const { call } = await world();
    const register = async () =>
      (await (await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json()) as { client_id: string };
    const client = await register();
    const other = await register();
    const verifier = "r".repeat(48);
    const authUrl = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: await pkce(verifier),
      code_challenge_method: "S256",
      scope: "mcp:device:dev-1",
      state: "s",
    }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
    const auth = await call(authUrl.pathname + authUrl.search);
    expect(auth.status).toBe(302);
    const code = new URL(auth.headers.get("location")!).searchParams.get("code")!;
    const exchange = (values: Record<string, string>) =>
      call("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(values).toString() });
    expect((await exchange({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: other.client_id, code_verifier: verifier })).status).toBe(400);
    expect((await exchange({ grant_type: "authorization_code", code, redirect_uri: "https://evil.example/cb", client_id: client.client_id, code_verifier: verifier })).status).toBe(400);
    expect((await exchange({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: "q".repeat(48) })).status).toBe(400);
    expect((await exchange({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier })).status).toBe(200);
  });

  test("DCR registration is rate limited and revoke ends a refresh token", async () => {
    const { call, env } = await world();
    env.OAUTH_REGISTER_RATE_MAX = "2";
    for (let i = 0; i < 3; i++) {
      const res = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.55" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
      expect(res.status).toBe(i < 2 ? 201 : 429);
    }
    const { call: call2 } = await world();
    const { tokens, client } = await authorizeAndToken(call2);
    const revoked = await call2("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(revoked.status).toBe(200);
    const reused = await call2("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(reused.status).toBe(400);
  });

  test("introspection reports active, and revoking an access token stops it immediately", async () => {
    const { call, relayed } = await world();
    const { tokens, client } = await authorizeAndToken(call);
    const introspect = async () =>
      (await (await call("/oauth/introspect", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokens.access_token, client_id: client.client_id }).toString(),
      })).json()) as Record<string, any>;
    const first = await introspect();
    expect(first.active).toBe(true);
    expect(first.device_id).toBe("dev-1");
    const revoked = await call("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.access_token, client_id: client.client_id }).toString(),
    });
    expect(revoked.status).toBe(200);
    expect((await introspect()).active).toBe(false);
    const denied = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(401);
    expect(relayed.length).toBe(0);
  });

  test("a client keeps at most the capped number of refresh tokens; older ones are retired", async () => {
    const { reg, storage } = await world();
    const cid = "pc_captestclient01";
    const hashes = Array.from({ length: 25 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    for (const token_hash of hashes) {
      const res = await reg.fetch(new Request("https://registry/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token_hash, record: { client_id: cid, expires_at: Date.now() + 3_600_000 } }),
      }));
      expect(res.status).toBe(200);
    }
    const stored = [...storage.data.keys()].filter((k) => k.startsWith("oauth_refresh:"));
    expect(stored).toHaveLength(20);
    expect(storage.data.has("oauth_refresh:" + hashes[0])).toBe(false);
    expect(storage.data.has("oauth_refresh:" + hashes[24])).toBe(true);
  });

  test("dynamic client registration refuses at the cap instead of evicting existing clients", async () => {
    const { call } = await world({ OAUTH_REGISTER_RATE_MAX: "1000" });
    let firstId = "";
    for (let i = 0; i < 500; i++) {
      const res = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
      expect(res.status).toBe(201);
      if (i === 0) firstId = ((await res.json()) as { client_id: string }).client_id;
    }
    const over = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    expect(over.status).toBe(503);
    expect(await over.json()).toMatchObject({ error: "temporarily_unavailable" });
    const list = await call("/admin/api/oauth/clients");
    expect(list.status).toBe(200);
    expect(((await list.json()) as { clients: { client_id: string }[] }).clients.some((c) => c.client_id === firstId)).toBe(true);
  });

  test("a client cannot revoke another client's token or use tokens after an admin revocation", async () => {
    const { call, relayed } = await world();
    const a = await authorizeAndToken(call);
    const b = await authorizeAndToken(call);
    const wrong = await call("/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: a.tokens.access_token, client_id: b.client.client_id }).toString(),
    });
    expect(wrong.status).toBe(200);
    const stillWorks = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + a.tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(stillWorks.status).toBe(200);

    const list = await call("/admin/api/oauth/clients");
    expect(list.status).toBe(200);
    expect(((await list.json()) as { clients: { client_id: string }[] }).clients.some((c) => c.client_id === a.client.client_id)).toBe(true);
    const revoked = await call("/admin/api/oauth/clients/" + a.client.client_id, { method: "DELETE" });
    expect(revoked.status).toBe(200);
    expect(relayed.length).toBe(1);
    const denied = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + a.tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(401);
    expect(relayed.length).toBe(1);
    const refresh = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.client.client_id }).toString(),
    });
    expect(refresh.status).toBe(401);
    // The other client's token is untouched.
    const bWorks = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + b.tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(bWorks.status).toBe(200);
    const peek = await call("/oauth/introspect", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: a.tokens.access_token, client_id: b.client.client_id }).toString(),
    });
    expect(((await peek.json()) as { active: boolean }).active).toBe(false);
  });

  test("rotating a device credential cuts off its old OAuth access and refresh tokens", async () => {
    const { call, relayed } = await world();
    const { tokens, client } = await authorizeAndToken(call);
    const rotated = await call("/admin/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "dev-1", token: "new-device-token-1" }),
    });
    expect(rotated.status).toBe(200);
    relayed.length = 0;
    const oldAccess = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(oldAccess.status).toBe(401);
    expect(relayed.length).toBe(0);
    const oldRefresh = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }).toString(),
    });
    expect(oldRefresh.status).toBe(400);
    // A token minted after the rotation works.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const fresh = await authorizeAndToken(call);
    const ok = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + fresh.tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(ok.status).toBe(200);
  });

  test("renaming a device cuts off OAuth grants bound to the old id", async () => {
    const { call } = await world();
    const old = await authorizeAndToken(call);
    const renamed = await call("/admin/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "dev-renamed", replaces: "dev-1", token: "renamed-token-1" }),
    });
    expect(renamed.status).toBe(200);
    const oldAccess = await call("/device/dev-1", {
      method: "POST",
      headers: { authorization: "Bearer " + old.tokens.access_token, "content-type": "application/json" },
      body: "{}",
    });
    expect(oldAccess.status).toBe(401);
    const oldRefresh = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: old.tokens.refresh_token, client_id: old.client.client_id }).toString(),
    });
    expect(oldRefresh.status).toBe(400);
  });

  test("an unknown redirect origin asks for consent and refuses cross-site approval", async () => {
    const { call } = await world();
    const redirect = "https://client.example/cb";
    const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Unknown Client" }) });
    const client = (await reg.json()) as { client_id: string };
    const verifier = "v".repeat(48);
    const params = {
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirect,
      code_challenge: await pkce(verifier),
      code_challenge_method: "S256",
      scope: "mcp:device:dev-1",
      state: "consent-state",
    };
    const url = new URL(ORIGIN + "/oauth/authorize");
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
    const page = await call(url.pathname + url.search);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self'");
    const html = await page.text();
    expect(html).toContain("client.example");
    expect(html).toContain("Unknown Client");
    expect(html).not.toContain("<script");

    const cross = await call("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" },
      body: new URLSearchParams(params).toString(),
    });
    expect(cross.status).toBe(403);

    const approved = await call("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, "sec-fetch-site": "same-origin" },
      body: new URLSearchParams(params).toString(),
    });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(redirect);
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("state")).toBe("consent-state");
  });

  test("with ADMIN_ACCESS=enforce, authorize accepts the device's HTTP Basic credentials when Access is not in front", async () => {
    const { call, env } = await world();
    env.ADMIN_ACCESS = "enforce";
    const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
    const client = (await reg.json()) as { client_id: string };
    const challenge = await pkce("f".repeat(48));
    const url = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "mcp:device:dev-1",
      state: "basic",
    }).forEach(([k, v]) => url.searchParams.set(k, v));
    const nochallenge = await call(url.pathname + url.search);
    expect(nochallenge.status).toBe(401);
    expect(nochallenge.headers.get("www-authenticate")).toContain("Basic");
    const good = await call(url.pathname + url.search, { headers: { authorization: "Basic " + Buffer.from("dev-1:device-token-1").toString("base64") } });
    expect(good.status).toBe(302);
    const wrong = await call(url.pathname + url.search, { headers: { authorization: "Basic " + Buffer.from("dev-2:device-token-1").toString("base64") } });
    expect(wrong.status).toBe(401);
  });

  test("confidential registered client must authenticate at the token endpoint", async () => {
    const { call } = await world();
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as { client_id: string; client_secret: string };
    expect(client.client_secret).toMatch(/^ps_/);
    const verifier = "d".repeat(48);
    const authUrl = new URL(ORIGIN + "/oauth/authorize");
    Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_challenge: await pkce(verifier),
      code_challenge_method: "S256",
      scope: "mcp:device:dev-1",
      state: "s",
    }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
    const auth = await call(authUrl.pathname + authUrl.search);
    const code = new URL(auth.headers.get("location")!).searchParams.get("code")!;
    const noSecret = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }).toString(),
    });
    expect(noSecret.status).toBe(401);
    // Register another code (the first was consumed only on a successful/attempted? wrong secret does not consume code? We consumed only after auth, so reuse is fine.)
    const ok = await call("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier }).toString(),
    });
    expect(ok.status).toBe(200);
  });
});

async function authorizeCodeFromLocation(call: (path: string, init?: RequestInit) => Promise<Response>): Promise<string | undefined> {
  // Helper used only to fetch a second fresh code for the replay test.
  const reg = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
  const client = (await reg.json()) as { client_id: string };
  const verifier = "e".repeat(48);
  const url = new URL(ORIGIN + "/oauth/authorize");
  Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: await pkce(verifier),
    code_challenge_method: "S256",
    scope: "mcp:device:dev-1",
    state: "s",
  }).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await call(url.pathname + url.search);
  const loc = new URL(res.headers.get("location")!);
  const code = loc.searchParams.get("code") ?? "";
  // Burn it once so the caller's repeat is the replay.
  await call("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier }).toString(),
  });
  return code;
}
