// The lease follows the member's link to the gateway: never granted to a member that is not connected, taken from a holder whose
// link stays down past the grace, and the reason is kept and shown.
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { deleteRows, listRows } from "./fake-list";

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

const { FleetDO } = await import("../src/fleet-do");
const { handleFleetRoutes } = await import("../src/fleets-routes");
const { LEASE_LINK_GRACE_MS } = await import("../src/fleets");
const { default: worker, resetRegistryCache } = await import("../src/index");
const { verifierFor } = await import("../src/token-hash");

const KEY = "A".repeat(43) + "=";

/** A fleet object over storage that lists what is written, with the environment it is given. */
function world(env: Record<string, unknown> = {}, socket = false) {
  const sent: string[] = [];
  // A fleet object runs one block at a time, as the platform does: a test that races two changes needs that to be so.
  let tail: Promise<unknown> = Promise.resolve();
  const data = new Map<string, unknown>();
  const writes: string[] = [];
  const storage: Record<string, unknown> = {
    async get(key: string) {
      const v = data.get(key);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(key: string, value: unknown) {
      writes.push("put:" + key);
      data.set(key, JSON.parse(JSON.stringify(value)));
    },
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) writes.push("delete:" + k);
      return Array.isArray(key) ? deleteRows(data, key) : data.delete(key);
    },
    async list(o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }) {
      return listRows(data, o);
    },
  };
  if (socket) storage.setAlarm = async () => {};
  const objects = new Map<string, { body: string; etag: string }>();
  const bucket = {
    async get(key: string) {
      const o = objects.get(key);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(key: string, body: string) {
      objects.set(key, { body, etag: "e" + objects.size });
      return { etag: "e" };
    },
    async delete() {},
    async list() {
      return { objects: [], truncated: false };
    },
  };
  const registry = { idFromName: () => "global", get: () => ({ fetch: async () => Response.json({ ok: true }) }) };
  const state = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn, fn);
      tail = run.catch(() => undefined);
      return run;
    },
    getWebSockets: () => (socket ? [{ send: (m: string) => void sent.push(m), close() {} }] : []),
  };
  const fleet = new FleetDO(state as never, { BUCKET: bucket, REGISTRY: registry, ...env } as never);
  return { fleet, data, writes, bucket, objects, sent };
}
type World = ReturnType<typeof world>;

async function call(w: World, path: string, device: string, caller: "admin" | "device", body: Record<string, unknown> = {}, method = "POST", extra: Record<string, string> = {}) {
  const headers = new Headers({ "content-type": "application/json", "x-prime-caller": caller, "x-prime-fleet": "acme", ...extra });
  if (device) headers.set("x-prime-device", device);
  const res = await w.fleet.fetch(new Request("https://fleet" + path, { method, headers, body: method === "GET" ? undefined : JSON.stringify({ pubkey: KEY, ...body }) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

/** A fleet owned by `owner`, with the members `ids` admitted (each named by its id as a label). */
async function fleetOf(ids: string[]): Promise<World> {
  const w = world({}, true);
  await call(w, "/create", "owner", "admin");
  for (const id of ["owner", ...ids]) {
    const invite = await call(w, "/invite", "owner", "admin", {});
    await call(w, "/join", id, "device", { code: invite.json.code, label: "acme-" + id });
    await call(w, "/approve", "operator", "admin", { deviceId: id });
  }
  return w;
}
const DOWN = { "x-prime-link": "down" };
const UP = { "x-prime-link": "up" };
const ask = (w: World, id: string, link?: Record<string, string>) => call(w, "/bootstrap", id, "device", { seals: true }, "POST", link ?? {});
const move = (w: World) => w.data.get("leaseMove") as { at: number; reason: string; from: string; to?: string } | undefined;
const tick = (ms: number) => setSystemTime(Date.now() + ms);
/** The holder's agent, asking again every fifteen seconds for `ms` (a lease lasts forty-five, so a holder that asks keeps it, and one that does not loses it). */
async function keepAsking(w: World, id: string, link: Record<string, string>, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 15_000) {
    tick(Math.min(15_000, left));
    await ask(w, id, link);
  }
}

beforeEach(() => setSystemTime(new Date("2026-12-01T10:00:00Z")));
afterEach(() => setSystemTime());

describe("the grace", () => {
  test("is a minute: long enough for a reconnect, short enough that nobody waits on a dead link", () => {
    expect(LEASE_LINK_GRACE_MS).toBe(60_000);
  });
});

describe("a member whose link is down", () => {
  test("is never given a free lease; once its link is up it is", async () => {
    const w = await fleetOf(["a"]);
    const refused = await ask(w, "a", DOWN);
    expect(refused.json.role).toBe("replica");
    expect(refused.json.reason).toBe("link-down");
    expect(refused.json.retryAfterMs).toBeGreaterThan(0);
    expect(w.data.has("lease")).toBe(false);
    const given = await ask(w, "a", UP);
    expect(given.json.role).toBe("primary");
  });

  test("is not given the lease that lapsed either, even when it was the one that held it", async () => {
    const w = await fleetOf(["a"]);
    await ask(w, "a", UP);
    tick(46_000);
    expect((await ask(w, "a", DOWN)).json.reason).toBe("link-down");
    expect(w.data.has("leaseMove")).toBe(false);
  });

  test("a gateway that says nothing of the link (no header) grants as it always did", async () => {
    const w = await fleetOf(["a"]);
    expect((await ask(w, "a")).json.role).toBe("primary");
  });

  test("does not take the lease from a holder that is connected", async () => {
    const w = await fleetOf(["a", "b"]);
    await ask(w, "a", UP);
    expect((await ask(w, "b", DOWN)).json.reason).toBe("lease-held");
  });
});

describe("a holder whose link goes down", () => {
  test("keeps the lease within the grace, with the time it was first found down", async () => {
    const w = await fleetOf(["a"]);
    const first = await ask(w, "a", UP);
    tick(15_000);
    expect((await ask(w, "a", DOWN)).json.role).toBe("primary");
    const stamped = (w.data.get("lease") as { linkDownSince: number }).linkDownSince;
    expect(stamped).toBe(Date.now());
    tick(15_000);
    expect((await ask(w, "a", DOWN)).json.role).toBe("primary");
    expect((w.data.get("lease") as { linkDownSince: number }).linkDownSince).toBe(stamped);
    expect((await call(w, "/lease/renew", "a", "device", {}, "POST", DOWN)).status).toBe(200);
    // Same epoch: it never lost the lease.
    expect((await ask(w, "a", UP)).json.epoch).toBe(first.json.epoch);
  });

  test("a link that is back clears the time", async () => {
    const w = await fleetOf(["a"]);
    await ask(w, "a", UP);
    tick(10_000);
    await ask(w, "a", DOWN);
    tick(10_000);
    await ask(w, "a", UP);
    expect((w.data.get("lease") as { linkDownSince?: number }).linkDownSince).toBeUndefined();
    // A new outage counts from its own start, not from the first.
    await keepAsking(w, "a", UP, LEASE_LINK_GRACE_MS);
    await ask(w, "a", DOWN);
    tick(15_000);
    expect((await ask(w, "a", DOWN)).json.role).toBe("primary");
  });

  test("loses the lease once the grace has passed, with the reason; a connected member takes it with a new epoch", async () => {
    const w = await fleetOf(["a", "b"]);
    const was = await ask(w, "a", UP);
    // Found down at 15 s; asking every 15 s; 75 s is exactly the grace after it: not over yet.
    await keepAsking(w, "a", DOWN, 60_000);
    expect((w.data.get("lease") as { linkDownSince: number }).linkDownSince).toBe(Date.now() - 45_000);
    await keepAsking(w, "a", DOWN, 15_000);
    expect(w.data.has("lease")).toBe(true);
    tick(1_000);
    const lost = await ask(w, "a", DOWN);
    expect(lost.json.role).toBe("replica");
    expect(lost.json.reason).toBe("link-down");
    expect(lost.json.lost).toBe("holder-offline");
    expect(w.data.has("lease")).toBe(false);
    expect(move(w)).toMatchObject({ reason: "holder-offline", from: "a" });
    expect(w.sent.some((m) => m.includes("lease-free"))).toBe(true);
    const next = await ask(w, "b", UP);
    expect(next.json.role).toBe("primary");
    expect(next.json.epoch).toBeGreaterThan(was.json.epoch);
    expect(move(w)).toMatchObject({ reason: "holder-offline", from: "a", to: "b" });
    const log = (await call(w, "/audit?tail=5", "", "admin", {}, "GET")).json.entries as Array<{ action: string; detail?: Record<string, unknown> }>;
    expect(log.some((e) => e.action === "lease-vacated" && e.detail?.reason === "holder-offline")).toBe(true);
  });

  test("the renewal says the same, and the old holder stops being able to publish (split brain)", async () => {
    const w = await fleetOf(["a", "b"]);
    const was = await ask(w, "a", UP);
    await keepAsking(w, "a", DOWN, LEASE_LINK_GRACE_MS + 15_000);
    tick(1_000);
    const renewal = await call(w, "/lease/renew", "a", "device", {}, "POST", DOWN);
    expect(renewal.status).toBe(409);
    expect(renewal.json.reason).toBe("link-down");
    const b = await ask(w, "b", UP);
    expect(b.json.role).toBe("primary");
    // The old holder's link is back: it is told who holds the lease, cannot renew, cannot publish, and has no epoch to publish under.
    const back = await ask(w, "a", UP);
    expect(back.json.role).toBe("replica");
    expect(back.json.reason).toBe("lease-held");
    expect(back.json.holder).toBe("b");
    expect((await call(w, "/lease/renew", "a", "device", {}, "POST", UP)).status).toBe(409);
    const publish = await call(w, "/head/advance", "a", "device", { expectedSeq: 0, manifestKey: "fleets/acme/manifests/m", manifestHash: "m", packKey: "", meta: { sealed: true, full: true } });
    expect(publish.status).toBe(409);
    expect(publish.json.error).toBe("not the lease holder");
    expect(b.json.epoch).toBeGreaterThan(was.json.epoch);
    // And the new holder can.
    const ok = await call(w, "/head/advance", "b", "device", { expectedSeq: 0, manifestKey: "fleets/acme/manifests/" + "m".repeat(64), manifestHash: "m".repeat(64), packKey: "", meta: { sealed: true, full: true } });
    expect(ok.status).toBe(200);
  });
});

describe("the gateway's look at the holder's link (/lease/link)", () => {
  test("only the gateway may say it", async () => {
    const w = await fleetOf(["a"]);
    await ask(w, "a", UP);
    expect((await call(w, "/lease/link", "a", "device", { deviceId: "a", online: false })).status).toBe(403);
    expect((w.data.get("lease") as { linkDownSince?: number }).linkDownSince).toBeUndefined();
  });

  test("a holder found offline is stamped and kept within the grace, vacated after it with the reason; one found online is cleared", async () => {
    const w = await fleetOf(["a"]);
    await ask(w, "a", UP);
    const first = await call(w, "/lease/link", "", "admin", { deviceId: "a", online: false });
    expect(first.json).toMatchObject({ held: true, vacated: false, graceMs: LEASE_LINK_GRACE_MS, linkDownSince: Date.now() });
    tick(10_000);
    expect((await call(w, "/lease/link", "", "admin", { deviceId: "a", online: true })).json.vacated).toBe(false);
    expect((w.data.get("lease") as { linkDownSince?: number }).linkDownSince).toBeUndefined();
    await call(w, "/lease/link", "", "admin", { deviceId: "a", online: false });
    for (let i = 0; i < 4; i++) {
      tick(15_000);
      await call(w, "/lease/renew", "a", "device", {}, "POST", DOWN);
    }
    tick(1_000);
    const gone = await call(w, "/lease/link", "", "admin", { deviceId: "a", online: false });
    expect(gone.json.vacated).toBe(true);
    expect(w.data.has("lease")).toBe(false);
    expect(move(w)).toMatchObject({ reason: "holder-offline", from: "a" });
  });

  test("a device that does not hold the lease changes nothing", async () => {
    const w = await fleetOf(["a", "b"]);
    await ask(w, "a", UP);
    const res = await call(w, "/lease/link", "", "admin", { deviceId: "b", online: false });
    expect(res.json).toMatchObject({ held: false, vacated: false });
  });
});

describe("why the lease moved", () => {
  test("released, expired and vacated are recorded, and the taker is added", async () => {
    const w = await fleetOf(["a", "b"]);
    await ask(w, "a", UP);
    await call(w, "/lease/release", "a", "device");
    expect(move(w)).toMatchObject({ reason: "released", from: "a" });
    await ask(w, "b", UP);
    expect(move(w)).toMatchObject({ reason: "released", from: "a", to: "b" });
    tick(46_000);
    await ask(w, "a", UP);
    expect(move(w)).toMatchObject({ reason: "expired", from: "b", to: "a" });
    await call(w, "/vacate", "", "admin", { deviceId: "a" });
    expect(move(w)).toMatchObject({ reason: "vacated", from: "a" });
  });

  test("a renewal writes no move, and the move shows in /primary by name", async () => {
    const w = await fleetOf(["a", "b"]);
    await ask(w, "a", UP);
    const before = w.writes.filter((x) => x === "put:leaseMove").length;
    tick(10_000);
    await ask(w, "a", UP);
    expect(w.writes.filter((x) => x === "put:leaseMove").length).toBe(before);
    await call(w, "/lease/release", "a", "device");
    await ask(w, "b", UP);
    const p = await call(w, "/primary", "", "admin", {}, "GET");
    expect(p.json.primary).toBe("b");
    expect(p.json.primaryLabel).toBe("acme-b");
    expect(p.json.move).toMatchObject({ reason: "released", fromLabel: "acme-a", toLabel: "acme-b" });
  });
});

describe("who reads the ids of the last change of hands", () => {
  test("the holder, the owner and the operator read them; another member or a caller reads the names, and the ids cut short", async () => {
    const w = await fleetOf(["holder-000001", "next-0000001", "other-000001"]);
    await ask(w, "holder-000001", UP);
    await call(w, "/lease/release", "holder-000001", "device");
    await ask(w, "next-0000001", UP);
    const seen = async (device: string) => (await call(w, "/primary", device, "device", {}, "GET")).json.move as { from: string; to: string; fromLabel: string; toLabel: string };
    expect(await seen("other-000001")).toMatchObject({ from: "holder-0\u2026", to: "next-000\u2026", fromLabel: "acme-holder-000001", toLabel: "acme-next-0000001" });
    // The device that holds the lease now, and the one that runs the fleet.
    expect(await seen("next-0000001")).toMatchObject({ from: "holder-000001", to: "next-0000001" });
    expect(await seen("owner")).toMatchObject({ from: "holder-000001", to: "next-0000001" });
    const admin = (await call(w, "/primary", "", "admin", {}, "GET")).json.move as { from: string };
    expect(admin.from).toBe("holder-000001");
  });
});

// ---- through the gateway: the whole of what happened in the live run ------------------------------------------------

describe("through the gateway", () => {
  const PEPPER = "test-pepper-0123456789abcdef0123456789";

  async function gateway(w: World, online: Set<string>) {
    const env: Record<string, unknown> = { TOKEN_PEPPER: PEPPER, ADMIN_ACCESS: "off" };
    const map = { "dev-a": await verifierFor(env as never, "device", "token-a"), "dev-b": await verifierFor(env as never, "device", "token-b"), "dev-c": await verifierFor(env as never, "device", "token-c") };
    const stub = { fetch: (i: Request | string, init?: RequestInit) => w.fleet.fetch(typeof i === "string" ? new Request(i, init) : i) };
    env.FLEET = { idFromName: (n: string) => n, get: () => stub };
    env.BUCKET = w.bucket;
    const relayed: string[] = [];
    env.DEVICES = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: async () => (relayed.push(id), Response.json({ jsonrpc: "2.0", id: 1, result: {} })) }) };
    env.REGISTRY = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request) => {
          const path = new URL(typeof input === "string" ? input : input.url).pathname;
          if (path === "/map") return Response.json({ map, anonymous: [], online: [...online], locked: {}, previous: {}, buddies: {}, paused: [], blocked: [], disabled: [] });
          if (path === "/usage") return Response.json({ spentUsd: 0, budgetUsd: 20, overBudget: false });
          return Response.json({ ok: true, fleets: [], buddies: [] });
        },
      }),
    };
    resetRegistryCache();
    return { env, relayed };
  }

  const as = (id: string) => ({ "x-prime-device": id, "x-device-token": "token-" + id.slice(4), "cf-connecting-ip": "198.51.100.9" });
  const post = (env: unknown, path: string, id: string, body: unknown = {}) =>
    worker.fetch(new Request("https://gw.example" + path, { method: "POST", headers: { "content-type": "application/json", ...as(id) }, body: JSON.stringify(body) }), env as never);
  const get = (env: unknown, path: string, id: string) => worker.fetch(new Request("https://gw.example" + path, { method: "GET", headers: as(id) }), env as never);
  const relay = (env: unknown, id: string) =>
    worker.fetch(
      new Request("https://gw.example/device/" + id + "?fleet=acme", { method: "POST", headers: { "content-type": "application/json", ...as(id) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
      env as never,
    );

  async function members(): Promise<World> {
    return fleetOf(["dev-a", "dev-b"]);
  }

  test("the lease holder's link goes down: calls name it, it keeps the lease for the grace, then a connected member takes it and status says why", async () => {
    const w = await members();
    const online = new Set(["dev-a", "dev-b"]);
    const { env, relayed } = await gateway(w, online);
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true })).json()) as { role: string }).role).toBe("primary");
    // Its link is gone. It goes on asking (as the agent does), and a call to the fleet is refused naming it.
    online.delete("dev-a");
    resetRegistryCache();
    tick(10_000);
    const stillPrimary = (await (await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true })).json()) as { role: string };
    expect(stillPrimary.role).toBe("primary");
    resetRegistryCache();
    tick(3_000);
    const refused = await relay(env, "dev-b");
    expect(refused.status).toBe(503);
    const said = (await refused.json()) as { error: string; primary: string; linkUp: boolean };
    expect(said.error.startsWith("the fleet's primary acme-dev-a is not connected: its link to the gateway is down")).toBe(true);
    expect(said.linkUp).toBe(false);
    expect(relayed).toEqual([]);
    // A connected member asks: it is told the place is held, not given it (the holder is inside the grace).
    const wait = (await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { role: string; reason?: string };
    expect(wait).toMatchObject({ role: "replica", reason: "lease-held" });
    // The status shows the holder, its link and since when, before anything moves.
    const status = (await (await get(env, "/fleets/acme/me?lease=1", "dev-b")).json()) as { lease: any };
    expect(status.lease).toMatchObject({ holder: "acme-dev-a", holderIsYou: false, linkUp: false });
    expect(typeof status.lease.linkDownSince).toBe("number");
    // The grace passes while the holder is still down (its renewals say so): it loses the lease, and the connected one is given it at once.
    for (let i = 0; i < 4; i++) {
      tick(15_000);
      resetRegistryCache();
      await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true });
    }
    tick(1_000);
    resetRegistryCache();
    const lost = (await (await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true })).json()) as { role: string; reason: string };
    expect(lost).toMatchObject({ role: "replica", reason: "link-down" });
    const taken = (await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { role: string };
    expect(taken.role).toBe("primary");
    const after = (await (await get(env, "/fleets/acme/me?lease=1", "dev-b")).json()) as { lease: any };
    expect(after.lease).toMatchObject({ holder: "acme-dev-b (dev-b)", holderIsYou: true, linkUp: true });
    expect(after.lease.move).toMatchObject({ reason: "holder-offline", from: "acme-dev-a", to: "acme-dev-b (dev-b)" });
    // The call now reaches the new holder.
    expect((await relay(env, "dev-b")).status).toBe(200);
    expect(relayed).toEqual(["dev-b"]);
  });

  test("another member's ask does not take the lease at once from a holder that is offline: only after the grace, found by the ask itself", async () => {
    const w = await members();
    const online = new Set(["dev-b"]);
    const { env } = await gateway(w, online);
    online.add("dev-a");
    resetRegistryCache();
    await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true });
    online.delete("dev-a");
    resetRegistryCache();
    tick(5_000);
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { reason: string }).reason).toBe("lease-held");
    // The holder keeps its lease alive meanwhile (asking, link down), as the live agent does; past the grace, b's own ask finds it so.
    for (let i = 0; i < 4; i++) {
      tick(15_000);
      resetRegistryCache();
      await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true });
    }
    tick(2_000);
    resetRegistryCache();
    const again = (await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { role: string };
    expect(again.role).toBe("primary");
    expect(move(w)).toMatchObject({ reason: "holder-offline", from: "dev-a", to: "dev-b" });
  });

  test("a member whose own link is down is not given the lease through the gateway, and a client cannot say its link is up", async () => {
    const w = await members();
    const online = new Set(["dev-b"]);
    const { env } = await gateway(w, online);
    const res = await worker.fetch(
      new Request("https://gw.example/fleets/acme/bootstrap", { method: "POST", headers: { "content-type": "application/json", "x-prime-link": "up", ...as("dev-a") }, body: JSON.stringify({ seals: true }) }),
      env as never,
    );
    expect(((await res.json()) as { reason: string }).reason).toBe("link-down");
    expect(w.data.has("lease")).toBe(false);
  });

  test("a member whose link is down asks, and finds the lease held by one that is not connected: the members that are connected are told it is free", async () => {
    const w = await fleetOf(["dev-a", "dev-b", "dev-c"]);
    const online = new Set(["dev-a", "dev-c"]);
    const { env } = await gateway(w, online);
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true })).json()) as { role: string }).role).toBe("primary");
    online.delete("dev-a");
    for (let i = 0; i < 4; i++) {
      tick(15_000);
      resetRegistryCache();
      await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true });
    }
    tick(20_000);
    resetRegistryCache();
    const before = w.sent.filter((m) => m.includes("lease-free")).length;
    // dev-b's own link is down too (the same host as dev-a): it cannot take the place, so the vacate is the only word the others get of it.
    const b = (await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { reason: string };
    expect(b.reason).toBe("link-down");
    expect(w.data.has("lease")).toBe(false);
    expect(w.sent.filter((m) => m.includes("lease-free")).length).toBe(before + 1);
    // dev-c, connected, takes it on its next ask.
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-c", { seals: true })).json()) as { role: string }).role).toBe("primary");
  });

  test("a renewal through the gateway is held to the same: a holder whose link is down past the grace is told it is not the holder", async () => {
    const w = await members();
    const online = new Set(["dev-a"]);
    const { env } = await gateway(w, online);
    await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true });
    online.delete("dev-a");
    resetRegistryCache();
    for (let i = 0; i < 5; i++) {
      tick(15_000);
      resetRegistryCache();
      expect((await post(env, "/fleets/acme/lease/renew", "dev-a")).status).toBe(200);
    }
    tick(1_000);
    resetRegistryCache();
    const lost = await post(env, "/fleets/acme/lease/renew", "dev-a");
    expect(lost.status).toBe(409);
    expect(((await lost.json()) as { reason: string }).reason).toBe("link-down");
    expect(move(w)).toMatchObject({ reason: "holder-offline", from: "dev-a" });
  });

  test("the lease stays free for the connected member that asks when the one before it never had a link", async () => {
    const w = await members();
    const { env } = await gateway(w, new Set(["dev-b"]));
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-a", { seals: true })).json()) as { reason: string }).reason).toBe("link-down");
    expect(((await (await post(env, "/fleets/acme/bootstrap", "dev-b", { seals: true })).json()) as { role: string }).role).toBe("primary");
  });
});
