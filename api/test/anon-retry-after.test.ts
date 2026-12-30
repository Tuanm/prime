// An anonymous device's 429 says how long is left of the window, not the whole window.
import { afterEach, expect, mock, test } from "bun:test";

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
const { DeviceDO } = await import("../src/device-do");

const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
});

function deviceObject() {
  const storage = {
    async get() { return undefined; },
    async put() {},
    async delete() { return true; },
    async list() { return new Map(); },
    async setAlarm() {},
  };
  const env = { REGISTRY: { idFromName: () => "global", get: () => ({ fetch: async () => new Response("{}") }) } };
  return new DeviceDO({ storage, getWebSockets: () => [] } as never, env as never);
}


test("a 429 after the bucket is full says the seconds left of the window, at least 1", async () => {
  const obj = deviceObject();
  const t0 = 1_800_000_000_000;
  // /online answers before the limiter, so use a path the limiter guards
  const guarded = (at: number) => {
    Date.now = () => at;
    return obj.fetch(new Request("https://device/mcp", { method: "POST", headers: { "x-anon-rate-max": "2", "x-anon-rate-window-ms": "60000", "x-client-ip": "198.51.100.7" }, body: "{}" }));
  };
  expect((await guarded(t0)).status).not.toBe(429);
  expect((await guarded(t0 + 1000)).status).not.toBe(429);
  const first = await guarded(t0 + 2000);
  expect(first.status).toBe(429);
  expect(first.headers.get("retry-after")).toBe("58");
  const later = await guarded(t0 + 50_000);
  expect(later.status).toBe(429);
  expect(later.headers.get("retry-after")).toBe("10");
  const edge = await guarded(t0 + 59_999);
  expect(edge.status).toBe(429);
  expect(edge.headers.get("retry-after")).toBe("1");
  // the window is over: let through again, and a new window starts
  expect((await guarded(t0 + 60_001)).status).not.toBe(429);
});

test("anonymous buckets aggregate IPv6 to /64 and are bounded", async () => {
  const obj = deviceObject();
  const t0 = 1_800_000_100_000;
  const guarded = (ip: string) => {
    Date.now = () => t0;
    return obj.fetch(new Request("https://device/mcp", { method: "POST", headers: { "x-anon-rate-max": "2", "x-anon-rate-window-ms": "60000", "x-client-ip": ip }, body: "{}" }));
  };
  expect((await guarded("2001:db8:1:2::1")).status).not.toBe(429);
  expect((await guarded("2001:db8:1:2:ffff::9")).status).not.toBe(429);
  expect((await guarded("2001:db8:1:2:aaaa::1")).status).toBe(429);
  expect((await guarded("2001:db8:1:3::1")).status).not.toBe(429);
});
