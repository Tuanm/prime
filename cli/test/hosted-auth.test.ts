import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallerAuth } from "../src/caller-auth.ts";
import { HostedAuthVerifier } from "../src/oauth-verify.ts";

async function keyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>;
  return { pair, publicJwk: { ...publicJwk, kid: "test-key", alg: "ES256", use: "sig" } };
}

function b64url(value: Uint8Array | string): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(privateKey: CryptoKey, payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "ES256", typ: "at+jwt", kid: "test-key" }): Promise<string> {
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(head + "." + body));
  return head + "." + body + "." + b64url(new Uint8Array(sig));
}

const baseClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: "https://prime.example",
  sub: "user@example.com",
  aud: "https://prime.example/device/laptop",
  client_id: "pc_test",
  device_id: "laptop",
  scope: "mcp:device:laptop offline_access",
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 600,
  jti: "j1",
  ...overrides,
});

describe("HostedAuthVerifier", () => {
  test("verifies a valid ES256 token bound to the device", async () => {
    const { pair, publicJwk } = await keyPair();
    const token = await signJwt(pair.privateKey, baseClaims());
    const verifier = new HostedAuthVerifier({ deviceId: "laptop", issuer: "https://prime.example", fetchJwks: async () => ({ keys: [publicJwk] }) });
    const claims = await verifier.verify(token);
    expect(claims.sub).toBe("user@example.com");
    expect(claims.device_id).toBe("laptop");
  });

  test("refuses wrong device, scope, issuer, expiry and signature", async () => {
    const { pair, publicJwk } = await keyPair();
    const verifier = new HostedAuthVerifier({ deviceId: "laptop", issuer: "https://prime.example", fetchJwks: async () => ({ keys: [publicJwk] }) });
    const bad: [string, Promise<string>][] = [
      ["wrong-device", signJwt(pair.privateKey, baseClaims({ device_id: "other", scope: "mcp:device:other" }))],
      ["wrong-scope", signJwt(pair.privateKey, baseClaims({ scope: "mcp:device:other" }))],
      ["wrong-issuer", signJwt(pair.privateKey, baseClaims({ iss: "https://evil.example" }))],
      ["expired", signJwt(pair.privateKey, baseClaims({ exp: Math.floor(Date.now() / 1000) - 600 }))],
    ];
    for (const [reason, pending] of bad) {
      await expect(verifier.verify(await pending)).rejects.toMatchObject({ code: expect.stringMatching(new RegExp(reason)) });
    }
    // Another key signs a token with otherwise valid claims.
    const other = await keyPair();
    const forged = await signJwt(other.pair.privateKey, baseClaims());
    await expect(verifier.verify(forged)).rejects.toMatchObject({ code: "bad-signature" });
  });

  test("CallerAuth admits a hosted call with a valid token and refuses an invalid one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-hosted-auth-"));
    writeFileSync(join(dir, "callers.json"), JSON.stringify({ callers: [] }));
    const { pair, publicJwk } = await keyPair();
    const auth = new CallerAuth({
      deviceId: "laptop",
      callersFile: join(dir, "callers.json"),
      stateDir: join(dir, "state"),
      hostedAuth: { deviceId: "laptop", issuer: "https://prime.example", publicJwk },
      log: () => {},
    });
    const valid = await signJwt(pair.privateKey, baseClaims());
    const frame = { request: { jsonrpc: "2.0", id: 7, method: "tools/list" }, auth: { token: valid } };
    const admitted = await auth.admitHosted(frame, valid);
    expect(admitted.action).toBe("run");
    if (admitted.action === "run") {
      expect(admitted.keyId).toBe("oauth:user@example.com");
      expect(admitted.request).toEqual(frame.request);
    }
    const wrong = await signJwt(pair.privateKey, baseClaims({ device_id: "other", scope: "mcp:device:other" }));
    const refused = await auth.admitHosted({ ...frame, auth: { token: wrong } }, wrong);
    expect(refused.action).toBe("refuse");
    if (refused.action === "refuse") {
      expect(refused.response.error.code).toBe(-32001);
      expect(refused.response.error.data?.reason).toBe("oauth-wrong-device");
    }
  });

  test("hosted read-only and tool allowlist refuse write tools but allow metadata and allowed reads", async () => {
    const { pair, publicJwk } = await keyPair();
    const dir = mkdtempSync(join(tmpdir(), "prime-hosted-policy-"));
    const valid = await signJwt(pair.privateKey, baseClaims());
    const make = (extra: Record<string, unknown>) => new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s" + Math.random()), hostedAuth: { deviceId: "laptop", issuer: "https://prime.example", publicJwk }, log: () => {}, ...extra });
    const ro = make({ hostedReadOnly: true });
    const call = (tool: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: {} } });
    expect((await ro.admitHosted({ request: call("read") }, valid)).action).toBe("run");
    expect((await ro.admitHosted({ request: call("grep") }, valid)).action).toBe("run");
    expect((await ro.admitHosted({ request: { jsonrpc: "2.0", id: 2, method: "tools/list" } }, valid)).action).toBe("run");
    const refused = await ro.admitHosted({ request: call("bash") }, valid);
    expect(refused.action).toBe("refuse");
    if (refused.action === "refuse") expect(refused.response.error.data?.reason).toBe("hosted-read-only");
    const allow = make({ hostedTools: ["read"] });
    expect((await allow.admitHosted({ request: call("read") }, valid)).action).toBe("run");
    const notAllowed = await allow.admitHosted({ request: call("write") }, valid);
    expect(notAllowed.action).toBe("refuse");
    if (notAllowed.action === "refuse") expect(notAllowed.response.error.data?.reason).toBe("hosted-tool-not-allowed");
  });

  test("hostedMode off ignores the token; warn runs invalid tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-hosted-auth-mode-"));
    const off = new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s1"), hostedMode: "off" });
    const frame = { request: { jsonrpc: "2.0", id: 1, method: "ping" } };
    expect((await off.admitHosted(frame, "bad")).action).toBe("run");
    const warn = new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s2"), hostedMode: "warn", log: () => {} });
    expect((await warn.admitHosted(frame, "bad")).action).toBe("run");
    // The warning mode does not turn off the hosted tool/read-only policy.
    const readOnly = new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s3"), hostedMode: "warn", hostedReadOnly: true, log: () => {} });
    const write = { request: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "bash", arguments: {} } } };
    const refused = await readOnly.admitHosted(write, "bad");
    expect(refused.action).toBe("refuse");
    if (refused.action === "refuse") expect(refused.response.error.data?.reason).toBe("hosted-read-only");
  });

  test("hosted policy applies even when hostedMode is off, and to unsigned tunnel calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-hosted-bypass-"));
    writeFileSync(join(dir, "callers.json"), JSON.stringify({ callers: [] }));
    const call = (tool: string) => ({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: tool, arguments: {} } });
    const off = new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s1"), hostedMode: "off", hostedReadOnly: true });
    expect((await off.admitHosted({ request: call("bash") }, "bad")).action).toBe("refuse");
    expect((await off.admitHosted({ request: call("preview") }, "bad")).action).toBe("refuse");
    expect((await off.admitHosted({ request: call("read") }, "bad")).action).toBe("run");
    // A gateway frame with the auth token stripped is still subject to the hosted policy when it is configured.
    const auth = new CallerAuth({ deviceId: "laptop", callersFile: join(dir, "callers.json"), stateDir: join(dir, "s2"), mode: "warn", hostedReadOnly: true, log: () => {} });
    expect(auth.admit({ request: call("bash") }).action).toBe("refuse");
    expect(auth.admit({ request: call("read") }).action).toBe("run");
  });

  test("oversized tokens and JWKS key lists are refused", async () => {
    const { pair, publicJwk } = await keyPair();
    const big = "x".repeat(9_000);
    const many = new HostedAuthVerifier({ deviceId: "laptop", issuer: "https://prime.example", fetchJwks: async () => ({ keys: Array.from({ length: 40 }, (_, i) => ({ ...publicJwk, kid: "k" + i })) }) });
    const token = await signJwt(pair.privateKey, baseClaims());
    await expect(many.verify(token)).rejects.toMatchObject({ code: "jwks-unavailable" });
    const verifier = new HostedAuthVerifier({ deviceId: "laptop", issuer: "https://prime.example", publicJwk });
    await expect(verifier.verify(big)).rejects.toMatchObject({ code: "malformed" });
  });

  test("repeated invalid tokens do not force a JWKS fetch per call", async () => {
    const { publicJwk } = await keyPair();
    const other = await keyPair();
    let fetches = 0;
    let now = 1_000_000;
    const verifier = new HostedAuthVerifier({
      deviceId: "laptop",
      issuer: "https://prime.example",
      now: () => now,
      fetchJwks: async () => {
        fetches++;
        return { keys: [publicJwk] };
      },
    });
    const bad = await signJwt(other.pair.privateKey, baseClaims({ iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 600 }));
    await expect(verifier.verify(bad)).rejects.toMatchObject({ code: "bad-signature" });
    expect(fetches).toBe(1);
    await expect(verifier.verify(bad)).rejects.toMatchObject({ code: "bad-signature" });
    expect(fetches).toBe(1);
    now += 11_000;
    await expect(verifier.verify(bad)).rejects.toMatchObject({ code: "bad-signature" });
    expect(fetches).toBe(2);
  });
});
