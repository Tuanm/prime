// E2EE over the legacy MCP SSE transport: the POST /messages leg carries an opaque envelope and the
// pushed SSE answer is the device's sealed envelope text, with its reply signature as an SSE field.
import { describe, expect, mock, test } from "bun:test";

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

const { DeviceDO } = await import("../src/device-do");

function makeDevice(env: Record<string, unknown> = {}) {
  const sent: Record<string, unknown>[] = [];
  const registry = { idFromName: () => "global", get: () => ({ fetch: async () => Response.json({}) }) };
  const storage = {
    get: async () => undefined,
    put: async () => {},
    delete: async () => true,
    list: async () => new Map(),
    setAlarm: async () => {},
    getAlarm: async () => null,
    deleteAlarm: async () => {},
  };
  const ctx = { getWebSockets: () => [], waitUntil: () => {}, storage };
  const dev = new DeviceDO(ctx as never, { REGISTRY: registry, ...env } as never) as unknown as {
    ws: unknown;
    deviceId: string;
    fetch(r: Request): Promise<Response>;
    webSocketMessage(ws: unknown, m: string): Promise<void>;
  };
  const ws = {
    readyState: 1,
    send: (s: string) => void ((JSON.parse(s) as { type?: string }).type ? undefined : sent.push(JSON.parse(s))),
    serializeAttachment: () => {},
  };
  dev.ws = ws;
  dev.deviceId = "dev1";
  return { dev, ws, sent };
}

function nextChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no SSE chunk")), 2_000);
    reader.read().then(({ done, value }) => {
      clearTimeout(timer);
      if (done) resolve("");
      else resolve(new TextDecoder().decode(value));
    }, reject);
  });
}

async function openSession(dev: ReturnType<typeof makeDevice>["dev"]): Promise<{ session: string; response: Response; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const response = await dev.fetch(new Request("https://do/sse", { method: "GET", headers: { "x-device-id": "dev1" } }));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const first = await nextChunk(reader);
  const endpoint = /data: (\/messages\/[^\n]+)/.exec(first)?.[1];
  expect(endpoint).toBeTruthy();
  const session = new URL(endpoint!, "https://do").searchParams.get("session");
  expect(session).toBeTruthy();
  return { session: session!, response, reader };
}

describe("E2EE over SSE /messages", () => {
  test("relays an opaque envelope and pushes back the sealed answer with its signature field", async () => {
    const { dev, ws, sent } = makeDevice();
    const { session, reader } = await openSession(dev);
    const envelope = JSON.stringify({ v: 1, kind: "req", deviceId: "dev1", clientKeyId: "k", epk: "e", enc: "n", ct: "c", nonce: "n1", ts: 1 });
    const post = await dev.fetch(
      new Request("https://do/messages?session=" + session, {
        method: "POST",
        headers: { "x-device-id": "dev1", "content-type": "application/vnd.prime.e2ee+json", "x-prime-e2ee": "1", "x-prime-call-sig": "v1.k.1.n.s" },
        body: envelope,
      }),
    );
    expect(post.status).toBe(202);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.e2ee).toBe(envelope);
    expect(sent[0]).not.toHaveProperty("request");
    expect(sent[0]!.callerSig).toBe("v1.k.1.n.s");

    const sealed = JSON.stringify({ v: 1, kind: "res", enc: "e2", ct: "c2" });
    await dev.webSocketMessage(ws, JSON.stringify({ id: sent[0]!.id, responseText: sealed, replySig: "v1.DDD.EEE" }));
    const chunk = await nextChunk(reader);
    expect(chunk).toContain("x-prime-reply-sig: v1.DDD.EEE\n");
    expect(chunk).toContain("data: " + sealed + "\n");
    await reader.cancel().catch(() => {});
  });

  test("uses E2EE_MAX_BODY_BYTES for the opaque body without raising the legacy cap", async () => {
    const { dev } = makeDevice({ MAX_BODY_BYTES: "64", E2EE_MAX_BODY_BYTES: "4096" });
    const { session, reader } = await openSession(dev);
    const envelope = JSON.stringify({ v: 1, kind: "req", ct: "x".repeat(200) });
    const ok = await dev.fetch(
      new Request("https://do/messages?session=" + session, {
        method: "POST",
        headers: { "x-device-id": "dev1", "content-type": "application/vnd.prime.e2ee+json", "x-prime-e2ee": "1" },
        body: envelope,
      }),
    );
    expect(ok.status).toBe(202);
    const legacy = await dev.fetch(
      new Request("https://do/messages?session=" + session, {
        method: "POST",
        headers: { "x-device-id": "dev1", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "m", params: "x".repeat(200) }),
      }),
    );
    expect(legacy.status).toBe(413);
    await reader.cancel().catch(() => {});
  });
});
