// What stands in front of the push routes (the blocked-address check, the fleet budget, the fleet id) answers with a code too, as the push
// routes do, so that a device can tell them apart by it.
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

const { default: worker, resetRegistryCache } = await import("../src/index");

const BLOCKED_IP = "198.51.100.9";

function gateway(opts: { over?: boolean; blocked?: string[] }) {
  const registry = {
    idFromName: () => "global",
    get: () => ({
      fetch: async (input: string | Request) => {
        const path = new URL(typeof input === "string" ? input : input.url).pathname;
        if (path === "/map") return Response.json({ map: {}, anonymous: [], online: [], locked: {}, previous: {}, buddies: {}, paused: [], blocked: opts.blocked ?? [], disabled: [] });
        if (path === "/usage") return Response.json({ spentUsd: opts.over ? 30 : 0, budgetUsd: 20, overBudget: opts.over === true });
        return Response.json({ ok: true });
      },
    }),
  };
  resetRegistryCache();
  return { REGISTRY: registry, FLEET: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({}) }) }, FLEET_PUSH: "on", ADMIN_ACCESS: "off", TOKEN_PEPPER: "test-pepper-0123456789abcdef0123456789" } as never;
}

const push = (env: unknown, fleet = "acme", ip = "203.0.113.5") =>
  worker.fetch(new Request("https://gw.example/fleets/" + fleet + "/push-urls", { method: "POST", headers: { "cf-connecting-ip": ip, "x-prime-device": "laptop" }, body: "{}" }), env as never);

describe("the answers in front of the push routes", () => {
  test("a blocked address is 403 with the code blocked", async () => {
    const res = await push(gateway({ blocked: ["ipv4:" + BLOCKED_IP] }), "acme", BLOCKED_IP);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked", code: "blocked" });
  });

  test("a spent fleet budget is 402 with the code payment-required", async () => {
    const res = await push(gateway({ over: true }));
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: "payment-required", error: "the gateway's monthly fleet budget is spent" });
    // Not remembered for the tests that come after.
    resetRegistryCache();
  });

  test("a fleet id that is not one is 400 with the code invalid-id", async () => {
    const res = await push(gateway({}), "anon-x");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid fleet id", code: "invalid-id" });
  });
});
