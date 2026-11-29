// A paused fleet's roll-call: while the operator has a window open, the members' bootstraps are noted (signing key and caps)
// and are answered "paused" all the same. Outside a window nothing is noted and the fleet's object is not reached.
import { afterEach, describe, expect, mock, test } from "bun:test";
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
const { ROLL_CALL_MS } = await import("../src/fleets");
const { handleFleetRoutes } = await import("../src/fleets-routes");
const { RegistryDO } = await import("../src/registry-do");
const { default: worker, resetRegistryCache } = await import("../src/index");
const { verifierFor } = await import("../src/token-hash");
type FleetDO = InstanceType<typeof FleetDO>;

const KEY = "A".repeat(43) + "=";
const SPUB_1 = "s".repeat(43);
const SPUB_2 = "t".repeat(43);
const PAUSED_BODY = { error: "the fleet is paused", paused: true, retryAfterMs: 60000 };

function fakeState() {
  const data = new Map<string, unknown>();
  return {
    data,
    storage: {
      async get<T>(key: string): Promise<T | undefined> {
        const value = data.get(key);
        return (value === undefined ? undefined : structuredClone(value)) as T | undefined;
      },
      async put(key: string, value: unknown): Promise<void> {
        data.set(key, JSON.parse(JSON.stringify(value)));
      },
      async delete(key: string | string[]): Promise<boolean | number> {
        return Array.isArray(key) ? deleteRows(data, key) : data.delete(key);
      },
      async list(o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }): Promise<Map<string, unknown>> {
        return listRows(data, o);
      },
      async setAlarm(): Promise<void> {},
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    },
  };
}

function fakeBucket(opts: { failReads?: boolean } = {}) {
  const objects = new Map<string, { body: string; etag: string }>();
  return {
    objects,
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) objects.delete(k);
    },
    async list() {
      return { objects: [], truncated: false };
    },
    async get(key: string) {
      if (opts.failReads) throw new Error("the bucket is down");
      const o = objects.get(key);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(key: string, body: string) {
      objects.set(key, { body, etag: "e" + objects.size });
      return { etag: "e", size: body.length };
    },
  };
}

function fakeSocket(deviceId: string) {
  const sock = {
    deviceId,
    sent: [] as string[],
    closed: null as null | { code: number; reason: string },
    send(text: string) {
      sock.sent.push(text);
    },
    close(code: number, reason: string) {
      sock.closed = { code, reason };
    },
    deserializeAttachment() {
      return { deviceId };
    },
    events() {
      return sock.sent.map((t) => JSON.parse(t) as Record<string, unknown>);
    },
  };
  return sock;
}

const realNow = Date.now;
afterEach(() => {
  Date.now = realNow;
});

/** The fleet object called directly, as the Worker does. */
async function call(doInstance: FleetDO, path: string, opts: { caller?: "admin" | "device"; device?: string; body?: unknown; method?: string } = {}) {
  const headers = new Headers({ "content-type": "application/json", "x-prime-fleet": "acme" });
  if (opts.caller) headers.set("x-prime-caller", opts.caller);
  if (opts.device) headers.set("x-prime-device", opts.device);
  const method = opts.method ?? (path === "/members" ? "GET" : "POST");
  const response = await doInstance.fetch(new Request("https://fleet" + path, { method, headers, body: method === "GET" ? undefined : JSON.stringify(opts.body ?? {}) }));
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

/**
 * An owner and a member, then the fleet paused; and the Worker's routes in front of it, with a registry that keeps the
 * roll-call windows it is told of, and a count of what reached the object.
 */
async function world(
  opts: {
    bucket?: ReturnType<typeof fakeBucket>;
    sockets?: ReturnType<typeof fakeSocket>[];
    stubFails?: "throw" | "hang";
    /** the registry is the real object, and not a stand-in that keeps what it is told. */
    realRegistry?: boolean;
    /** how far each object's clock runs ahead of the Worker's, in ms: the objects of a gateway do not agree to the second. */
    skew?: { fleet?: number; registry?: number };
  } = {},
) {
  // Whose code is running, so that each object reads its own clock.
  let running: "worker" | "fleet" | "registry" = "worker";
  const offset = { worker: 0, fleet: opts.skew?.fleet ?? 0, registry: opts.skew?.registry ?? 0 };
  Date.now = () => realNow() + offset[running];
  const as = async <T>(who: "fleet" | "registry", work: () => Promise<T>): Promise<T> => {
    const before = running;
    running = who;
    try {
      return await work();
    } finally {
      running = before;
    }
  };
  const bucket = opts.bucket ?? fakeBucket();
  const state = fakeState();
  const sockets = opts.sockets ?? [];
  const real = {
    storage: state.storage,
    blockConcurrencyWhile: state.blockConcurrencyWhile,
    getWebSockets: (tag?: string) => (tag ? sockets.filter((s) => s.deviceId === tag) : sockets),
  } as unknown as DurableObjectState;
  const doInstance = new FleetDO(real, { BUCKET: bucket } as never);

  await call(doInstance, "/create", { caller: "admin", device: "operator", body: { pubkey: KEY } });
  const owner = await call(doInstance, "/invite", { caller: "admin", device: "operator", body: {} });
  await call(doInstance, "/join", { caller: "device", device: "dev-owner", body: { code: owner.json.code, pubkey: KEY } });
  await call(doInstance, "/approve", { caller: "admin", device: "operator", body: { deviceId: "dev-owner" } });
  const invite = await call(doInstance, "/invite", { caller: "device", device: "dev-owner", body: {} });
  await call(doInstance, "/join", { caller: "device", device: "dev-two", body: { code: invite.json.code, pubkey: KEY, label: "two" } });
  await call(doInstance, "/approve", { caller: "admin", device: "operator", body: { deviceId: "dev-two" } });

  const reached: string[] = [];
  const stub = {
    fetch: async (input: Request | string, init?: RequestInit) => {
      const req = typeof input === "string" ? new Request(input, init) : input;
      reached.push(new URL(req.url).pathname);
      if (opts.stubFails === "throw") throw new Error("the object is down");
      if (opts.stubFails === "hang") return await new Promise<Response>(() => {});
      return as("fleet", () => doInstance.fetch(req));
    },
  };
  const windows = new Map<string, number>();
  const toldOf: string[] = [];
  const registryState = { down: false };
  const registryStorage = fakeState();
  const realRegistry = opts.realRegistry ? new RegistryDO({ storage: registryStorage.storage, blockConcurrencyWhile: registryStorage.blockConcurrencyWhile } as unknown as DurableObjectState, {} as never) : null;
  const registry = {
    idFromName: () => "global",
    get: () => ({
      fetch: async (input: Request | string, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input.url);
        if (realRegistry) return as("registry", () => realRegistry.fetch(typeof input === "string" ? new Request(input, init) : input));
        if (u.pathname === "/fleet-roll-call" && registryState.down) throw new Error("the registry is down");
        if (u.pathname === "/fleet-roll-call") toldOf.push(u.search);
        if (u.pathname === "/fleet-roll-call") windows.set(u.searchParams.get("id")!, Date.now() + Number(u.searchParams.get("ms")));
        return Response.json({ ok: true });
      },
    }),
  };
  const env = { BUCKET: bucket, FLEET: { idFromName: (n: string) => n, get: () => stub }, REGISTRY: registry } as never;
  let invalidated = 0;
  const route = async (action: string, opts2: { device?: string; operator?: boolean; body?: unknown; method?: string } = {}) => {
    const url = new URL("https://gateway/fleets/acme/" + action);
    const headers = new Headers({ "content-type": "application/json", "x-device-token": "t" });
    headers.set("x-prime-device", opts2.device ?? "dev-two");
    if (opts2.operator) headers.set("authorization", "Bearer op-secret");
    const method = opts2.method ?? "POST";
    return (await handleFleetRoutes({
      request: new Request(url, { method, headers, body: method === "GET" ? undefined : JSON.stringify(opts2.body ?? {}) }),
      env,
      url,
      cfg: { fleetOperatorToken: "op-secret", gatewayToken: "gw" } as never,
      authorizeDevice: async () => ({ ok: true as const }),
      fleetPaused: async () => (state.data.get("meta") as { disabled?: boolean } | undefined)?.disabled === true,
      fleetRollCall: async (id: string) => {
        if (!realRegistry) return windows.get(id) ?? 0;
        const snapshot = (await (await registry.get().fetch("https://registry/map")).json()) as { rollCall?: Record<string, number> };
        return snapshot.rollCall?.[id] ?? 0;
      },
      registryChanged: () => {
        invalidated++;
      },
      unauthorized: () => new Response(null, { status: 401 }),
    }))!;
  };
  const pause = async () => {
    const paused = await call(doInstance, "/meta", { caller: "admin", device: "operator", body: { disabled: true } });
    // The operator's route tells the registry too.
    if (realRegistry) await realRegistry.fetch(new Request("https://registry/fleet-paused?id=acme&paused=1", { method: "POST" }));
    return paused;
  };
  const members = async () => (await call(doInstance, "/members", { caller: "admin", device: "operator" })).json.members as Array<Record<string, any>>;
  const two = async () => (await members()).find((m) => m.deviceId === "dev-two")!;
  return { doInstance, state, bucket, reached, windows, toldOf, registryState, route, pause, members, two, invalidated: () => invalidated };
}

const say = (extra: Record<string, unknown> = {}) => ({ pubkey: KEY, spub: SPUB_1, caps: ["chunks", "invite1"], ...extra });

describe("a roll-call on a paused fleet", () => {
  test("★ a member's keys and caps are noted inside a window, and it is still told the fleet is paused", async () => {
    const w = await world();
    await w.pause();
    const opened = await w.route("roll-call", { operator: true, device: "operator" });
    expect(opened.status).toBe(200);
    expect(((await opened.json()) as { until: number }).until).toBeGreaterThan(Date.now());

    const before = await w.two();
    expect(before.spub).toBeUndefined();
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await res.json()).toEqual(PAUSED_BODY);

    const after = await w.two();
    expect(after.spub).toBe(SPUB_1);
    expect(after.spubAt).toBeGreaterThan(0);
    expect(after.spubConflict).toBeUndefined();
    expect(after.caps).toEqual(["chunks", "invite1"]);
  });

  test("★ outside a window nothing is noted, and the fleet's object is not reached", async () => {
    const w = await world();
    await w.pause();
    w.reached.length = 0;
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAUSED_BODY);
    expect(w.reached).toEqual([]);
    const member = await w.two();
    expect(member.spub).toBeUndefined();
    expect(member.caps).toBeUndefined();

    // The same member, the same ask, once the operator has opened a window: that is what changes it.
    await w.route("roll-call", { operator: true, device: "operator" });
    expect((await w.route("bootstrap", { body: say() })).status).toBe(409);
    expect(w.reached).toContain("/paused-note");
    expect((await w.two()).spub).toBe(SPUB_1);
  });

  test("★ the answer is 'paused', never a 503, when the object fails or cannot read the head", async () => {
    // The head cannot be read: a bootstrap would be a 503; a note never reads it.
    const w = await world({ bucket: fakeBucket({ failReads: true }) });
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAUSED_BODY);
    expect((await w.two()).spub).toBe(SPUB_1);

    // The object itself is down.
    const down = await world({ stubFails: "throw" });
    await down.pause();
    down.windows.set("acme", Date.now() + 60_000);
    const refused = await down.route("bootstrap", { body: say() });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(PAUSED_BODY);
    expect(down.reached).toContain("/paused-note");
  });

  test("★ a note that never comes back does not hold the answer for more than a moment", async () => {
    const w = await world({ stubFails: "hang" });
    await w.pause();
    w.windows.set("acme", Date.now() + 60_000);
    const started = realNow();
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAUSED_BODY);
    expect(realNow() - started).toBeLessThan(4_000);
    // It was asked: the answer did not wait for it, and did not skip it.
    expect(w.reached).toContain("/paused-note");
  });

  test("★ a different key for a member that has one is flagged and never put in its place", async () => {
    const w = await world();
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    await w.route("bootstrap", { body: say() });
    const res = await w.route("bootstrap", { body: say({ spub: SPUB_2 }) });
    expect(res.status).toBe(409);
    const member = await w.two();
    expect(member.spub).toBe(SPUB_1);
    expect(member.spubConflict.spub).toBe(SPUB_2);
    expect(member.spubConflict.at).toBeGreaterThan(0);
    // The same key again is no news, and the real one saying itself does not clear the flag.
    await w.route("bootstrap", { body: say() });
    expect((await w.two()).spubConflict.spub).toBe(SPUB_2);
  });

  test("★ a key that the member had before the pause is not replaced either", async () => {
    const w = await world();
    const members = w.state.data.get("members") as Record<string, Record<string, unknown>>;
    members["dev-two"]!.spub = SPUB_1;
    w.state.data.set("members", members);
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    await w.route("bootstrap", { body: say({ spub: SPUB_2 }) });
    const member = await w.two();
    expect(member.spub).toBe(SPUB_1);
    expect(member.spubAt).toBeUndefined();
    expect(member.spubConflict.spub).toBe(SPUB_2);
  });

  test("★ /roll-call hangs up the sockets, opens the window and tells the registry; not paused is a 409, a device is a 403", async () => {
    const sockets = [fakeSocket("dev-owner"), fakeSocket("dev-two")];
    const w = await world({ sockets });

    // Not paused: refused, and nothing is hung up or told.
    const early = await w.route("roll-call", { operator: true, device: "operator" });
    expect(early.status).toBe(409);
    expect(w.windows.size).toBe(0);
    expect(sockets[0]!.closed).toBeNull();

    await w.pause();
    sockets.forEach((s) => (s.sent.length = 0));
    sockets.forEach((s) => (s.closed = null));

    // A device, even the owner's, is not the operator.
    const device = await w.route("roll-call", { device: "dev-owner" });
    expect(device.status).toBe(403);
    expect(w.windows.size).toBe(0);
    expect(sockets[0]!.closed).toBeNull();

    const before = Date.now();
    const opened = await w.route("roll-call", { operator: true, device: "operator" });
    expect(opened.status).toBe(200);
    const until = ((await opened.json()) as { until: number }).until;
    expect(until).toBeGreaterThanOrEqual(before + ROLL_CALL_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + ROLL_CALL_MS);
    expect(Math.abs(w.windows.get("acme")! - until)).toBeLessThan(1_000);
    expect(w.invalidated()).toBe(1);
    expect((w.state.data.get("meta") as { rollCallUntil?: number }).rollCallUntil).toBe(until);
    for (const s of sockets) {
      // A hang-up, and not a "resumed": a member of an earlier build must not leave `paused`.
      expect(s.events()).toEqual([{ type: "bye", reason: "roll-call" }]);
      expect(s.closed).toEqual({ code: 1000, reason: "roll-call" });
    }
  });

  test("★ a second roll-call within a minute is a 429 and does not hang up the sockets again", async () => {
    const sockets = [fakeSocket("dev-owner"), fakeSocket("dev-two")];
    const w = await world({ sockets });
    await w.pause();
    const first = await w.route("roll-call", { operator: true, device: "operator" });
    expect(first.status).toBe(200);
    const until = ((await first.json()) as { until: number }).until;
    sockets.forEach((s) => {
      s.sent.length = 0;
      s.closed = null;
    });

    const again = await w.route("roll-call", { operator: true, device: "operator" });
    expect(again.status).toBe(429);
    const refused = (await again.json()) as { code: string; retryAfterMs: number };
    expect(refused.code).toBe("roll-call-too-soon");
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(refused.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(again.headers.get("retry-after")).not.toBeNull();
    for (const s of sockets) {
      expect(s.sent).toEqual([]);
      expect(s.closed).toBeNull();
    }
    // The window that is open is the first one, as it was.
    expect(Math.abs(w.windows.get("acme")! - until)).toBeLessThan(1_000);
    expect((w.state.data.get("meta") as { rollCallUntil: number }).rollCallUntil).toBe(until);

    // A minute on it may be opened again, and then it hangs up and runs ten minutes from now.
    const later = realNow() + 61_000;
    Date.now = () => later;
    const third = await w.route("roll-call", { operator: true, device: "operator" });
    expect(third.status).toBe(200);
    expect(((await third.json()) as { until: number }).until).toBe(later + ROLL_CALL_MS);
    for (const s of sockets) expect(s.closed).toEqual({ code: 1000, reason: "roll-call" });
  });

  test("★ when the registry cannot be told, the roll-call is a 503 with a code, the window is taken back, and a retry is not refused as too soon", async () => {
    const w = await world();
    await w.pause();
    w.registryState.down = true;
    const failed = await w.route("roll-call", { operator: true, device: "operator" });
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as { code: string }).code).toBe("roll-call-registry-unavailable");
    expect(w.windows.size).toBe(0);
    expect((w.state.data.get("meta") as { rollCallUntil?: number }).rollCallUntil).toBeUndefined();
    // Nothing is noted: the Worker does not know of a window, and the object has none.
    w.reached.length = 0;
    expect((await w.route("bootstrap", { body: say() })).status).toBe(409);
    expect(w.reached).toEqual([]);

    w.registryState.down = false;
    const retried = await w.route("roll-call", { operator: true, device: "operator" });
    expect(retried.status).toBe(200);
    expect(w.windows.size).toBe(1);
    expect((await w.route("bootstrap", { body: say() })).status).toBe(409);
    expect((await w.two()).spub).toBe(SPUB_1);
  });

  test("★ a window that has run out notes nothing: the Worker does not reach the object, and the object checks too", async () => {
    const w = await world();
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    const opened = (w.state.data.get("meta") as { rollCallUntil: number }).rollCallUntil;
    const later = realNow() + ROLL_CALL_MS + 1_000;
    Date.now = () => later;
    expect(opened).toBeLessThan(later);

    w.reached.length = 0;
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(w.reached).toEqual([]);
    expect((await w.two()).spub).toBeUndefined();

    // The registry may be behind: the object does not take a note after the window either.
    const direct = await call(w.doInstance, "/paused-note", { caller: "device", device: "dev-two", body: say() });
    expect(direct.json.noted).toBe(false);
    Date.now = realNow;
    expect((await w.two()).spub).toBeUndefined();
  });

  test("the window ends with the pause: resuming and pausing again does not bring it back", async () => {
    const w = await world();
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    await call(w.doInstance, "/meta", { caller: "admin", device: "operator", body: { disabled: false } });
    expect((w.state.data.get("meta") as { rollCallUntil?: number }).rollCallUntil).toBeUndefined();
    await w.pause();
    const direct = await call(w.doInstance, "/paused-note", { caller: "device", device: "dev-two", body: say() });
    expect(direct.json.noted).toBe(false);
    expect((await w.two()).spub).toBeUndefined();
  });

  test("a stranger to the fleet is refused by the note, and nothing but a device may ask it", async () => {
    const w = await world();
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    expect((await call(w.doInstance, "/paused-note", { caller: "device", device: "dev-nobody", body: say() })).status).toBe(403);
    expect((await call(w.doInstance, "/paused-note", { caller: "admin", device: "operator", body: say() })).status).toBe(403);
    // It is not a route of the Worker's: it is no way in from outside.
    const outside = await w.route("paused-note", { body: say() });
    expect(outside.status).toBe(404);
  });

  test("a note is only for bootstrap: a join of a paused fleet is not noted", async () => {
    const w = await world();
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    w.reached.length = 0;
    const res = await w.route("join", { body: say() });
    expect(res.status).toBe(409);
    expect(w.reached).toEqual([]);
    expect((await w.two()).spub).toBeUndefined();
    // A bootstrap in the same window is noted.
    await w.route("bootstrap", { body: say() });
    expect((await w.two()).spub).toBe(SPUB_1);
  });

  // ---- guards: these hold before and after ----

  test("a note takes no lease and changes no name, encryption key or epoch key, and a signed fleet's key is not touched", async () => {
    const w = await world();
    const members = w.state.data.get("members") as Record<string, Record<string, unknown>>;
    members["dev-two"]!.epochKey = { sealed: "x" };
    w.state.data.set("members", members);
    await w.pause();
    await w.route("roll-call", { operator: true, device: "operator" });
    await w.route("bootstrap", { body: say({ label: "renamed", pubkey: "B".repeat(43) + "=" }) });
    const row = (w.state.data.get("members") as Record<string, Record<string, unknown>>)["dev-two"]!;
    expect(row.label).toBe("two");
    expect(row.pubkey).toBe(KEY);
    expect(row.epochKey).toEqual({ sealed: "x" });
    expect(w.state.data.get("lease")).toBeUndefined();

    // A signed roster: the key stays as signed.
    w.state.data.set("rosterMode", true);
    const woken = new FleetDO({ storage: w.state.storage, blockConcurrencyWhile: w.state.blockConcurrencyWhile } as never, { BUCKET: w.bucket } as never);
    const signed = await call(woken, "/paused-note", { caller: "device", device: "dev-owner", body: say({ spub: SPUB_2 }) });
    expect(signed.status).toBe(200);
    const owner = (w.state.data.get("members") as Record<string, Record<string, unknown>>)["dev-owner"]!;
    expect(owner.spub).toBeUndefined();
    expect(owner.spubConflict).toBeUndefined();
  });
});

describe("with the real registry object, as a deployed gateway has it", () => {
  const warned: string[] = [];
  const realWarn = console.warn;
  afterEach(() => {
    console.warn = realWarn;
    warned.length = 0;
  });

  test("★ a roll-call is opened and its keys are noted when the fleet's clock and the registry's do not agree", async () => {
    // The fleet object's clock is two minutes ahead of the registry's. The window was given to the registry as a time, which
    // it refused as too far away; it is now given as a length, and counted from the registry's own clock.
    const w = await world({ realRegistry: true, skew: { fleet: 120_000 } });
    await w.pause();
    const opened = await w.route("roll-call", { operator: true, device: "operator" });
    expect(opened.status).toBe(200);
    const res = await w.route("bootstrap", { body: say() });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(PAUSED_BODY);
    expect((await w.two()).spub).toBe(SPUB_1);
  });

  test("★ the registry is told both the length and the end, so that a registry of either build hears it", async () => {
    const w = await world();
    await w.pause();
    const opened = await w.route("roll-call", { operator: true, device: "operator" });
    const until = ((await opened.json()) as { until: number }).until;
    expect(w.toldOf.length).toBe(1);
    const params = new URLSearchParams(w.toldOf[0]);
    expect(params.get("id")).toBe("acme");
    expect(params.get("ms")).toBe(String(ROLL_CALL_MS));
    expect(params.get("until")).toBe(String(until));
  });

  test("★ with clocks that agree, the same: opened, and noted", async () => {
    const w = await world({ realRegistry: true });
    await w.pause();
    expect((await w.route("roll-call", { operator: true, device: "operator" })).status).toBe(200);
    expect((await w.route("bootstrap", { body: say() })).status).toBe(409);
    expect((await w.two()).spub).toBe(SPUB_1);
  });

  test("★ when the registry refuses, the reason is logged and is in the answer, and the window is taken back", async () => {
    console.warn = (...args: unknown[]) => void warned.push(args.join(" "));
    const w = await world();
    await w.pause();
    w.registryState.down = true;
    const failed = await w.route("roll-call", { operator: true, device: "operator" });
    expect(failed.status).toBe(503);
    const body = (await failed.json()) as { code: string; reason: string };
    expect(body.code).toBe("roll-call-registry-unavailable");
    expect(body.reason).toContain("the registry is down");
    expect(warned.some((line) => line.includes("roll-call") && line.includes("acme") && line.includes("the registry is down"))).toBe(true);
    expect((w.state.data.get("meta") as { rollCallUntil?: number }).rollCallUntil).toBeUndefined();
  });

  test("★ a registry that answers with an error says what it answered", async () => {
    console.warn = (...args: unknown[]) => void warned.push(args.join(" "));
    const w = await world({ realRegistry: true });
    await w.pause();
    // A gateway whose registry is of another version answers a route it does not know with a 404.
    const url = new URL("https://gateway/fleets/acme/roll-call");
    const reg = {
      idFromName: () => "global",
      get: () => ({ fetch: async () => new Response("no such route", { status: 404 }) }),
    };
    const stub = { fetch: (i: Request | string, init?: RequestInit) => w.doInstance.fetch(typeof i === "string" ? new Request(i, init) : i) };
    const res = await handleFleetRoutes({
      request: new Request(url, { method: "POST", headers: { authorization: "Bearer op-secret", "x-prime-device": "operator" }, body: "{}" }),
      env: { FLEET: { idFromName: (n: string) => n, get: () => stub }, REGISTRY: reg } as never,
      url,
      cfg: { fleetOperatorToken: "op-secret", gatewayToken: "gw" } as never,
      authorizeDevice: async () => ({ ok: true as const }),
      unauthorized: () => new Response(null, { status: 401 }),
    }).then((r) => r!);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { reason: string };
    expect(body.reason).toContain("404");
    expect(body.reason).toContain("no such route");
    expect(warned.some((line) => line.includes("404"))).toBe(true);
  });
});

describe("a key noted outside a pause", () => {
  test("★ an open roster that takes a member's key says when, and says it again when the key changes", async () => {
    const w = await world();
    const bootstrap = (spub: string) => call(w.doInstance, "/bootstrap", { caller: "device", device: "dev-two", body: say({ spub }) });
    expect((await w.two()).spubAt).toBeUndefined();
    const before = Date.now();
    expect((await bootstrap(SPUB_1)).status).toBe(200);
    const first = await w.two();
    expect(first.spub).toBe(SPUB_1);
    expect(first.spubAt).toBeGreaterThanOrEqual(before);
    // Saying the same key again is no change, so the time stays.
    const later = realNow() + 5_000;
    Date.now = () => later;
    await bootstrap(SPUB_1);
    expect((await w.two()).spubAt).toBe(first.spubAt);
    // Another key is taken as before (the open roster is left as it is), and its time is its own.
    await bootstrap(SPUB_2);
    const second = await w.two();
    expect(second.spub).toBe(SPUB_2);
    expect(second.spubAt).toBe(later);
    expect(second.spubConflict).toBeUndefined();
  });
});

describe("the registry's copy of a window", () => {
  function registry() {
    const state = fakeState();
    const real = { storage: state.storage, blockConcurrencyWhile: state.blockConcurrencyWhile } as unknown as DurableObjectState;
    const reg = new RegistryDO(real, {} as never);
    const post = (path: string) => reg.fetch(new Request("https://registry" + path, { method: "POST" }));
    const map = async () => ((await (await reg.fetch(new Request("https://registry/map"))).json()) as { rollCall: Record<string, number> }).rollCall;
    return { state, reg, post, map };
  }

  test("a window is served in the snapshot while it is open, and ends with the pause", async () => {
    const r = registry();
    await r.post("/fleet-paused?id=acme&paused=1");
    const before = Date.now();
    const told = await r.post("/fleet-roll-call?id=acme&ms=" + ROLL_CALL_MS);
    expect(told.status).toBe(200);
    // Counted from the registry's own clock.
    const until = ((await told.json()) as { until: number }).until;
    expect(until).toBeGreaterThanOrEqual(before + ROLL_CALL_MS);
    expect(until).toBeLessThanOrEqual(Date.now() + ROLL_CALL_MS);
    expect(await r.map()).toEqual({ acme: until });
    await r.post("/fleet-paused?id=acme&paused=0");
    expect(await r.map()).toEqual({});
  });

  test("an earlier build's call, which gives only the end, is still heard, and held to the earlier rule", async () => {
    const r = registry();
    await r.post("/fleet-paused?id=acme&paused=1");
    const until = Date.now() + ROLL_CALL_MS;
    expect((await r.post("/fleet-roll-call?id=acme&until=" + until)).status).toBe(200);
    expect(await r.map()).toEqual({ acme: until });
    expect((await r.post("/fleet-roll-call?id=acme&until=" + (Date.now() - 1))).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=acme&until=" + (Date.now() + 3 * ROLL_CALL_MS))).status).toBe(400);
    // Given both, the length is what counts: the end is not looked at.
    expect((await r.post("/fleet-roll-call?id=acme&ms=1000&until=1")).status).toBe(200);
  });

  test("a window that is over, one that is too long and a bad id are not served", async () => {
    const r = registry();
    await r.post("/fleet-paused?id=acme&paused=1");
    expect((await r.post("/fleet-roll-call?id=acme&ms=0")).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=acme&ms=-5")).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=acme&ms=" + (ROLL_CALL_MS + 1))).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=acme&ms=1.5")).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=acme")).status).toBe(400);
    expect((await r.post("/fleet-roll-call?id=ACME!&ms=1000")).status).toBe(400);
    expect(await r.map()).toEqual({});
    await r.post("/fleet-roll-call?id=acme&ms=1000");
    Date.now = () => realNow() + 5_000;
    expect(await r.map()).toEqual({});
  });
});

describe("through the gateway's entry, with the registry's snapshot", () => {
  async function gateway(rollCall: Record<string, number>) {
    const env = { TOKEN_PEPPER: "test-pepper-0123456789abcdef0123456789" } as Record<string, unknown>;
    const verifier = await verifierFor(env as never, "device", "member-token");
    const reached: string[] = [];
    env.REGISTRY = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request) => {
          const path = new URL(typeof input === "string" ? input : input.url).pathname;
          if (path === "/map") return Response.json({ map: { "roll-call-dev": verifier }, anonymous: [], online: [], locked: [], buddies: {}, paused: ["acme"], rollCall, blocked: [], disabled: [] });
          if (path === "/usage") return Response.json({ spentUsd: 0, budgetUsd: 20, overBudget: false });
          return Response.json({});
        },
      }),
    };
    env.FLEET = {
      idFromName: () => "acme",
      get: () => ({
        fetch: async (input: string | Request) => {
          reached.push(new URL(typeof input === "string" ? input : input.url).pathname);
          return Response.json({ ok: true });
        },
      }),
    };
    const bootstrap = () =>
      new Request("https://gw.example/fleets/acme/bootstrap", {
        method: "POST",
        headers: { "x-prime-device": "roll-call-dev", "x-device-token": "member-token", "content-type": "application/json" },
        body: JSON.stringify(say()),
      });
    return { env, reached, bootstrap };
  }

  test("★ the registry's window is what lets the note through, and the answer is paused either way", async () => {
    const open = await gateway({ acme: Date.now() + 60_000 });
    resetRegistryCache();
    const inside = await worker.fetch(open.bootstrap(), open.env as never);
    expect(inside.status).toBe(409);
    expect(await inside.json()).toEqual(PAUSED_BODY);
    expect(open.reached).toEqual(["/paused-note"]);

    const closed = await gateway({});
    resetRegistryCache();
    const outside = await worker.fetch(closed.bootstrap(), closed.env as never);
    expect(outside.status).toBe(409);
    expect(closed.reached).toEqual([]);

    const over = await gateway({ acme: Date.now() - 1 });
    resetRegistryCache();
    expect((await worker.fetch(over.bootstrap(), over.env as never)).status).toBe(409);
    expect(over.reached).toEqual([]);
  });
});
