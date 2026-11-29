// The Worker's side of invites and claims: the routes it lets through to the fleet's object, how a device or the fleet's own token is
// proved for them, what a paused fleet answers, the owner device the gateway must know, and the registration a proof of an invite key buys.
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

const { handleFleetRoutes } = await import("../src/fleets-routes");
const { default: worker } = await import("../src/index");

interface Seen {
  url: string;
  method: string;
  body: string | undefined;
  headers: Record<string, string>;
}

/** The Worker's routes with a recording stub for the fleet's object, a registry that knows two devices, and the credential the caller says. */
async function through(
  path: string,
  method: string,
  opts: { body?: unknown; as?: "operator" | "device" | "fleet-token"; device?: string; paused?: boolean; token?: boolean; fail?: boolean; headers?: Record<string, string> } = {},
) {
  const seen: Seen[] = [];
  const stub = {
    async fetch(input: Request | string, init?: RequestInit) {
      if (opts.fail) throw new Error("Durable Object reset because its code threw");
      const request = typeof input === "string" ? undefined : input;
      const url = typeof input === "string" ? input : input.url;
      const headers = new Headers(init?.headers ?? request?.headers);
      const body = init?.body !== undefined ? String(init.body) : request ? await request.clone().text() : undefined;
      seen.push({ url, method: init?.method ?? request?.method ?? "GET", body: body === "" ? undefined : body, headers: Object.fromEntries(headers) });
      return Response.json({ ok: true });
    },
  };
  const registry = {
    idFromName: () => "global",
    get: () => ({ fetch: async () => Response.json({ map: { "dev-known": "x" }, anonymous: ["anon-known"] }) }),
  };
  const env = { FLEET: { idFromName: (n: string) => n, get: () => stub }, REGISTRY: registry, FLEET_OPERATOR_TOKEN: "op-secret" } as never;
  const url = new URL("https://gateway" + path);
  const as = opts.as ?? "operator";
  const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
  if (as === "operator") headers.authorization = "Bearer op-secret";
  else headers["x-prime-device"] = opts.device ?? (as === "fleet-token" ? "acme" : "dev-known");
  const request = new Request(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const res = (await handleFleetRoutes({
    request,
    env,
    url,
    cfg: { fleetOperatorToken: "op-secret" } as never,
    authorizeDevice: async () => ({ ok: true as const }),
    authorizeFleetToken: async () => (opts.token === false ? { ok: false as const, response: new Response(null, { status: 401 }) } : { ok: true as const }),
    fleetPaused: async () => opts.paused === true,
    unauthorized: () => new Response(null, { status: 401 }),
  }))!;
  return { res, seen };
}

describe("the routes of invites and claims, by their names", () => {
  test("a claim that the object fails on is answered as JSON (502 gateway-error), through each credential", async () => {
    for (const as of ["device", "fleet-token"] as const) {
      const r = await through("/fleets/acme/claim", "POST", { as, fail: true, body: { entry: [], sig: "", caps: ["invite1"] } });
      expect(r.res.status).toBe(502);
      expect(r.res.headers.get("content-type")).toContain("application/json");
      expect(await r.res.json()).toMatchObject({ code: "gateway-error" });
    }
  });

  test("a claim is posted to the object by a proven device, as that device", async () => {
    const r = await through("/fleets/acme/claim", "POST", { as: "device", body: { entry: [], sig: "", caps: ["invite1"] } });
    expect(r.res.status).toBe(200);
    expect(r.seen[0]).toMatchObject({ url: "https://fleet/claim", method: "POST" });
    expect(r.seen[0]!.headers).toMatchObject({ "x-prime-caller": "device", "x-prime-device": "dev-known", "x-prime-fleet": "acme" });
  });

  test("the claim of a caller key is taken from the fleet's own token, as the fleet; a token that is not the fleet's is refused", async () => {
    const r = await through("/fleets/acme/claim", "POST", { as: "fleet-token", body: { entry: [], sig: "" } });
    expect(r.res.status).toBe(200);
    expect(r.seen[0]!.headers).toMatchObject({ "x-prime-caller": "device", "x-prime-device": "acme" });
    const refused = await through("/fleets/acme/claim", "POST", { as: "fleet-token", body: { entry: [], sig: "" }, token: false });
    expect(refused.res.status).toBe(401);
    expect(refused.seen).toEqual([]);
  });

  test("a paused fleet answers a claim itself (409 paused), and its object is not woken", async () => {
    const r = await through("/fleets/acme/claim", "POST", { as: "device", body: { entry: [], sig: "" }, paused: true });
    expect(r.res.status).toBe(409);
    expect(((await r.res.json()) as { paused?: boolean }).paused).toBe(true);
    expect(r.seen).toEqual([]);
  });

  test("the claim a held invite got is asked for by the invite key, and the chain behind a code by its own query", async () => {
    const pub = "A".repeat(43);
    const claims = await through("/fleets/acme/claims?invite=" + pub, "GET", { as: "device" });
    expect(claims.seen[0]).toMatchObject({ url: "https://fleet/claims?invite=" + pub, method: "GET" });
    const roster = await through("/fleets/acme/roster?invite=" + pub + "&after=3", "GET", { as: "device" });
    expect(roster.seen[0]).toMatchObject({ url: "https://fleet/roster?after=3&invite=" + pub, method: "GET" });
    // The fleet's own token reads it too (a client that reaches the fleet by that name).
    const byToken = await through("/fleets/acme/roster?invite=" + pub, "GET", { as: "fleet-token" });
    expect(byToken.seen[0]!.url).toBe("https://fleet/roster?invite=" + pub);
  });

  test("a held invite is taken back with DELETE, by its key, and it is a DELETE that reaches the object (not an invite made)", async () => {
    const pub = "B".repeat(43);
    const r = await through("/fleets/acme/invite?pub=" + pub, "DELETE", { as: "device" });
    expect(r.seen[0]).toMatchObject({ url: "https://fleet/invite?pub=" + pub, method: "DELETE" });
    expect(r.seen[0]!.body).toBeUndefined();
    const made = await through("/fleets/acme/invite", "POST", { as: "device", body: { held: { form: [], sig: "" } } });
    expect(made.seen[0]).toMatchObject({ url: "https://fleet/invite", method: "POST" });
  });

  test("the owner device is named by the operator, for a device the gateway knows (404 unknown-device otherwise), and by no device", async () => {
    const ok = await through("/fleets/acme/owner-device", "POST", { body: { deviceId: "dev-known" } });
    expect(ok.res.status).toBe(200);
    expect(ok.seen[0]).toMatchObject({ url: "https://fleet/owner-device", method: "POST" });
    expect((await through("/fleets/acme/owner-device", "POST", { body: { deviceId: "anon-known" } })).res.status).toBe(200);
    const unknown = await through("/fleets/acme/owner-device", "POST", { body: { deviceId: "nobody" } });
    expect(unknown.res.status).toBe(404);
    expect(((await unknown.res.json()) as { code: string }).code).toBe("unknown-device");
    expect(unknown.seen).toEqual([]);
    expect((await through("/fleets/acme/owner-device", "POST", { body: { deviceId: "bad id!" } })).res.status).toBe(400);
    // A device reaches the object, which refuses it (403): the route is the operator's.
    const byDevice = await through("/fleets/acme/owner-device", "POST", { as: "device", body: { deviceId: "dev-known" } });
    expect(byDevice.seen[0]).toMatchObject({ url: "https://fleet/owner-device" });
    expect(byDevice.seen[0]!.headers["x-prime-caller"]).toBe("device");
  });
});

describe("the device an operator names when it makes a fleet or puts it under an owner key", () => {
  test("is passed on when the gateway knows it, and is not when it does not", async () => {
    const known = await through("/fleets/acme", "POST", { headers: { "x-prime-device": "dev-known" } });
    expect(known.seen[0]!.headers["x-prime-device"]).toBe("dev-known");
    const unknown = await through("/fleets/acme", "POST", { headers: { "x-prime-device": "nobody" } });
    expect(unknown.seen[0]!.headers["x-prime-device"]).toBe("");
    const roster = await through("/fleets/acme/roster", "POST", { body: { entry: [], sig: "" }, headers: { "x-prime-device": "nobody" } });
    expect(roster.seen[0]!.headers["x-prime-device"]).toBe("");
  });
});

describe("the registration a proof of an invite key buys", () => {
  const PEPPER = "test-pepper-0123456789abcdef0123456789";

  async function gateway(fleetAnswer: Response) {
    const { verifierFor } = await import("../src/token-hash");
    const fleetBodies: string[] = [];
    const created: string[] = [];
    const env: Record<string, unknown> = { TOKEN_PEPPER: PEPPER };
    const answers: Record<string, unknown> = {
      "/map": { map: { d: await verifierFor(env as never, "device", "t") }, anonymous: [], online: [], locked: {}, buddies: {}, paused: [], blocked: [], disabled: [] },
      "/usage": { spentUsd: 0, budgetUsd: 20, overBudget: false },
    };
    env.REGISTRY = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request, init?: RequestInit) => {
          const path = new URL(typeof input === "string" ? input : input.url).pathname;
          if (path === "/anon/create") {
            created.push(String(init?.body));
            return Response.json({ deviceId: "anon-new", token: "T" }, { status: 201 });
          }
          return Response.json(answers[path] ?? {});
        },
      }),
    };
    env.FLEET = {
      idFromName: () => "acme",
      get: () => ({
        fetch: async (input: string | Request, init?: RequestInit) => {
          fleetBodies.push(String(init?.body));
          return fleetAnswer.clone();
        },
      }),
    };
    return { env, fleetBodies, created };
  }
  const make = (body: Record<string, unknown>, ip: string) =>
    new Request("https://gw.example/api/devices/anonymous", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });

  test("the proof goes to the fleet as it is (never a code), and a device it vouches for is registered without the address limit", async () => {
    const g = await gateway(Response.json({ ok: true }));
    const res = await worker.fetch(make({ fleet: "acme", invite: "C".repeat(43), proof: "D".repeat(86), ts: 1234 }, "198.51.100.81"), g.env as never);
    expect(res.status).toBe(201);
    expect(JSON.parse(g.fleetBodies[0]!)).toEqual({ invite: "C".repeat(43), proof: "D".repeat(86), ts: 1234 });
    expect(JSON.parse(g.created[0]!).exempt).toBe(true);
  });

  test("a proof the fleet refuses buys nothing: the device is made under the address's usual limit", async () => {
    const g = await gateway(Response.json({ ok: false }, { status: 403 }));
    const res = await worker.fetch(make({ fleet: "acme", invite: "C".repeat(43), proof: "D".repeat(86), ts: 1234 }, "198.51.100.82"), g.env as never);
    expect(res.status).toBe(201);
    expect(JSON.parse(g.created[0]!).exempt).toBe(false);
  });

  test("a legacy code is asked as it was", async () => {
    const g = await gateway(Response.json({ ok: true }));
    await worker.fetch(make({ fleet: "acme", code: "ABCD-EFGH" }, "198.51.100.83"), g.env as never);
    expect(JSON.parse(g.fleetBodies[0]!)).toEqual({ code: "ABCD-EFGH" });
    expect(JSON.parse(g.created[0]!).exempt).toBe(true);
  });
});
