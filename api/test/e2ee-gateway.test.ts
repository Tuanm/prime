import { expect, mock, test } from "bun:test";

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

const PEPPER = "e2ee-gateway-pepper-0123456789abcdef";
const ORIGIN = "https://gw.example";

function storage() {
  const data = new Map<string, unknown>();
  return {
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

async function world() {
  const env: Record<string, unknown> = {
    TOKEN_PEPPER: PEPPER,
    ADMIN_ACCESS: "off",
    DEVICE_TOKENS: JSON.stringify({ "dev-1": "token-1" }),
  };
  const store = storage();
  let ready: Promise<unknown> = Promise.resolve();
  const reg = new RegistryDO(
    {
      storage: store,
      blockConcurrencyWhile(fn: () => Promise<unknown>) {
        ready = fn();
        return ready;
      },
    } as never,
    env as never,
  );
  await ready;
  env.REGISTRY = {
    idFromName: () => "global",
    get: () => ({ fetch: (input: Request | string, init?: RequestInit) => reg.fetch(typeof input === "string" ? new Request(input, init) : input) }),
  };
  const calls: { url: string; headers: Headers; body: string }[] = [];
  env.DEVICES = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      fetch: async (request: Request) => {
        calls.push({ url: id + " " + new URL(request.url).pathname, headers: new Headers(request.headers), body: await request.text() });
        if (new URL(request.url).pathname === "/identity") {
          return Response.json({ identity: { v: 1, deviceId: id, ed25519: "e", x25519: "x", sig: "s" } });
        }
        return Response.json({ jsonrpc: "2.0", id: 1, result: { ok: true } });
      },
    }),
  };
  resetRegistryCache();
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(ORIGIN + path, init), env as never);
  return { call, calls, env };
}

test("GET /device/{id}/identity passes through to the device object", async () => {
  const { call, calls } = await world();
  const res = await call("/device/dev-1/identity");
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).identity.deviceId).toBe("dev-1");
  expect(calls[0]!.url).toBe("dev-1 /identity");
});

test("E2EE media type marks the relayed body opaque and preserves the exact bytes/signature", async () => {
  const { call, calls } = await world();
  const envelope = JSON.stringify({ v: 1, kind: "req", deviceId: "dev-1", clientKeyId: "k", epk: "a", enc: "b", ct: "c", nonce: "n", ts: 1 });
  const res = await call("/device/dev-1?token=token-1", {
    method: "POST",
    headers: { "content-type": "application/vnd.prime.e2ee+json", "x-prime-call-sig": "v1.k.1.n.s" },
    body: envelope,
  });
  expect(res.status).toBe(200);
  expect(calls.length).toBe(1);
  const sent = calls[0]!;
  expect(sent.url).toBe("dev-1 /mcp");
  expect(sent.headers.get("x-prime-e2ee")).toBe("1");
  expect(sent.headers.get("x-prime-call-sig")).toBe("v1.k.1.n.s");
  expect(sent.body).toBe(envelope);
});

test("E2EE bodies use E2EE_MAX_BODY_BYTES while legacy JSON keeps MAX_BODY_BYTES", async () => {
  const { call, env } = await world();
  env.MAX_BODY_BYTES = "64";
  env.E2EE_MAX_BODY_BYTES = "4096";
  const envelope = JSON.stringify({ v: 1, kind: "req", ct: "x".repeat(200) });
  const ok = await call("/device/dev-1?token=token-1", { method: "POST", headers: { "content-type": "application/vnd.prime.e2ee+json" }, body: envelope });
  expect(ok.status).toBe(200);
  const legacy = await call("/device/dev-1?token=token-1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "m", params: "x".repeat(200) }) });
  expect(legacy.status).toBe(413);
});

test("a client cannot spoof the internal E2EE marker", async () => {
  const { call, calls } = await world();
  const res = await call("/device/dev-1?token=token-1", {
    method: "POST",
    headers: { "content-type": "application/json", "x-prime-e2ee": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  expect(res.status).toBe(200);
  expect(calls[0]!.headers.get("x-prime-e2ee")).toBeNull();
});

test("SSE /messages marks the E2EE media type opaque and preserves the exact bytes/signature", async () => {
  const { call, calls } = await world();
  const envelope = JSON.stringify({ v: 1, kind: "req", deviceId: "dev-1", clientKeyId: "k", epk: "a", enc: "b", ct: "c", nonce: "n", ts: 1 });
  const res = await call("/messages/dev-1?session=s1&token=token-1", {
    method: "POST",
    headers: { "content-type": "application/vnd.prime.e2ee+json", "x-prime-call-sig": "v1.k.1.n.s" },
    body: envelope,
  });
  expect(res.status).toBe(200);
  expect(calls.length).toBe(1);
  const sent = calls[0]!;
  expect(sent.url).toBe("dev-1 /messages");
  expect(sent.headers.get("x-prime-e2ee")).toBe("1");
  expect(sent.headers.get("x-prime-call-sig")).toBe("v1.k.1.n.s");
  expect(sent.body).toBe(envelope);
});

test("SSE /messages E2EE uses E2EE_MAX_BODY_BYTES and a spoofed marker is dropped", async () => {
  const { call, calls, env } = await world();
  env.MAX_BODY_BYTES = "64";
  env.E2EE_MAX_BODY_BYTES = "4096";
  const envelope = JSON.stringify({ v: 1, kind: "req", ct: "x".repeat(200) });
  const ok = await call("/messages/dev-1?session=s1&token=token-1", { method: "POST", headers: { "content-type": "application/vnd.prime.e2ee+json" }, body: envelope });
  expect(ok.status).toBe(200);
  const legacyBig = await call("/messages/dev-1?session=s1&token=token-1", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "m", params: "x".repeat(200) }),
  });
  expect(legacyBig.status).toBe(413);
  const legacy = await call("/messages/dev-1?session=s1&token=token-1", {
    method: "POST",
    headers: { "content-type": "application/json", "x-prime-e2ee": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "m" }),
  });
  expect(legacy.status).toBe(200);
  expect(calls[0]!.headers.get("x-prime-e2ee")).toBe("1");
  expect(calls[1]!.headers.get("x-prime-e2ee")).toBeNull();
});
