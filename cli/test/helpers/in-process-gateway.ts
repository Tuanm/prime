// The gateway's fleet object (api/src/fleet-do.ts) in this process, behind the routes a CLI command calls (`/fleets/<id>/<action>`), so that the commands of
// `prime fleets` run against the real rules of the gateway: the roster chain it folds, the claims it admits, the held invites it keeps, the roll-call.
//
// What it leaves out is the Worker's: only what a command here needs is routed (the operator by bearer token or Access header, a device by its id and token,
// the anonymous registration with its invite proof), and the snapshots (the bucket's payloads) are not served. The head the fleet is at is set by the test.
//
// The api's code is another package with its own types (Cloudflare's), so it is imported by a computed path, as interop-gateway.test.ts does.
import { mock } from "bun:test";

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

const FLEET_DO = "../../../api/src/fleet-do";
const FAKE_LIST = "../../../api/test/fake-list";
const { FleetDO } = (await import(FLEET_DO)) as { FleetDO: new (state: never, env: never) => { fetch(r: Request): Promise<Response> } };
const { deleteRows, listRows } = (await import(FAKE_LIST)) as {
  deleteRows(data: Map<string, unknown>, key: string | string[]): number;
  listRows(data: Map<string, unknown>, o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }): Map<string, unknown>;
};

const WORKER = "../../../api/src/index";
const TOKEN_HASH = "../../../api/src/token-hash";
/** The Worker (api/src/index.ts) is large: it is loaded when a test first calls a fleet through it. */
let worker: Promise<{
  worker: { fetch(request: Request, env: never): Promise<Response> };
  resetRegistryCache(): void;
  verifierFor(env: never, kind: string, token: string): Promise<string>;
}> | undefined;
function loadWorker() {
  worker ??= (async () => {
    const index = (await import(WORKER)) as { default: { fetch(request: Request, env: never): Promise<Response> }; resetRegistryCache(): void };
    const hash = (await import(TOKEN_HASH)) as { verifierFor(env: never, kind: string, token: string): Promise<string> };
    return { worker: index.default, resetRegistryCache: index.resetRegistryCache, verifierFor: hash.verifierFor };
  })();
  return worker;
}

export const GATEWAY = "https://gw.test";
export const OPERATOR_TOKEN = "op-secret-for-tests";

interface FleetWorld {
  fleet: { fetch(r: Request): Promise<Response> };
  data: Map<string, unknown>;
  objects: Map<string, { body: string; etag: string }>;
  sent: Array<Record<string, any>>;
}

/** What the fleet told the registry about the devices of its callers (`POST /anon/keep`): the devices that are kept from idle collection, by fleet. */
type Keeps = Map<string, Set<string>>;

function fleetWorld(fleetId: string, env: Record<string, unknown>, keeps: Keeps): FleetWorld {
  const data = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  const storage = {
    async get(k: string) {
      const v = data.get(k);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(k: string, value: unknown) {
      data.set(k, JSON.parse(JSON.stringify(value)));
    },
    async delete(k: string | string[]) {
      return Array.isArray(k) ? deleteRows(data, k) : data.delete(k);
    },
    async list(o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }) {
      return listRows(data, o);
    },
  };
  const objects = new Map<string, { body: string; etag: string }>();
  let n = 0;
  const bucket = {
    async get(k: string) {
      const o = objects.get(k);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(k: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const cur = objects.get(k);
      const cond = opts?.onlyIf;
      if (cond?.etagMatches !== undefined && cur?.etag !== cond.etagMatches) return null;
      if (cond?.etagDoesNotMatch === "*" && cur) return null;
      const etag = "e" + n++;
      objects.set(k, { body, etag });
      return { etag };
    },
    async delete(ks: string | string[]) {
      for (const k of Array.isArray(ks) ? ks : [ks]) objects.delete(k);
    },
    async list(o: { prefix?: string }) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false };
    },
  };
  const registry = {
    idFromName: () => "global",
    get: () => ({
      fetch: async (input: string | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.url);
        if (url.pathname === "/anon/keep" && (init?.method ?? "POST") === "POST") {
          const fleet = url.searchParams.get("fleet") ?? "";
          const set = keeps.get(fleet) ?? new Set<string>();
          const id = url.searchParams.get("id") ?? "";
          if (url.searchParams.get("on") === "1") set.add(id);
          else set.delete(id);
          keeps.set(fleet, set);
        }
        return Response.json({ ok: true });
      },
    }),
  };
  const sent: Array<Record<string, any>> = [];
  const state = {
    storage,
    // As the platform does it in the one way that matters here: the caller gets a reset, not what the callback threw, so a refusal has to be answered
    // from inside. It does not model the rest of a reset (memory is kept, other requests are not failed, nothing written is rolled back).
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const guarded = (): Promise<T> =>
        fn().catch(() => {
          throw new Error("Durable Object reset because its code threw");
        });
      const run = tail.then(guarded, guarded);
      tail = run.catch(() => undefined);
      return run;
    },
    getWebSockets: () => [{ send: (m: string) => void sent.push(JSON.parse(m)), close() {}, deserializeAttachment: () => ({ deviceId: "listener" }) }],
  };
  void fleetId;
  return { fleet: new FleetDO(state as never, { BUCKET: bucket, REGISTRY: registry, ...env } as never), data, objects, sent };
}

export interface InProcessGateway {
  /** What the commands are pointed at (`defaults.gateway`). */
  url: string;
  /** Route `fetch` to this gateway (and to `witness` for its origin), for the duration of a test. */
  install(): void;
  uninstall(): void;
  /** The fleet object's storage (for what a test asserts about the gateway's own records). */
  world(fleet: string): FleetWorld;
  /** Set the snapshot the fleet is at (a member's or an invite's `seqAt` is judged against it). */
  setHead(fleet: string, seq: number): void;
  /** Pause the fleet (the operator's pause in the admin page). */
  pause(fleet: string): Promise<void>;
  /** What a paused fleet's member tells during a roll-call (the Worker's note-only path). */
  noteKeys(fleet: string, device: string, body: { spub?: string; pubkey?: string; caps?: string[] }): Promise<Response>;
  /** Called with every roll-call that is opened: a test makes its agents answer. */
  onRollCall: ((fleet: string) => void) | undefined;
  /** A device the gateway knows (an anonymous one): its id and token. */
  device(id?: string): { deviceId: string; token: string };
  /** The devices the fleet has told the registry to keep from idle collection, because they are the devices of its callers. */
  keptDevices(fleet: string): string[];
  /** The requests made, as `METHOD /path`. */
  calls: string[];
  /** Whether the next chain claim or invite is refused as a gateway with the flag off would. */
  env: Record<string, unknown>;
  /**
   * Make `deviceId` the primary of the fleet (it holds the lease and is online), so that a call for the fleet (`POST /device/<caller>?fleet=<id>`)
   * goes through the Worker's own relay (api/src/index.ts) to it. What the primary answers is `answer`; the calls it ran are in `ran`.
   */
  setPrimary(fleet: string, deviceId: string): void;
  ran: Array<{ fleet: string; caller: string; primary: string; method: string; tool?: string; signed: boolean }>;
}

export function inProcessGateway(env: Record<string, unknown> = { FLEET_SIGNED_INVITES: "on" }): InProcessGateway {
  const worlds = new Map<string, FleetWorld>();
  const primaries = new Map<string, string>();
  const devices = new Map<string, string>();
  const calls: string[] = [];
  const keeps: Keeps = new Map();
  let counter = 0;
  const realFetch = globalThis.fetch;
  const full: Record<string, unknown> = { ...env };

  const world = (fleet: string): FleetWorld => {
    let w = worlds.get(fleet);
    if (!w) worlds.set(fleet, (w = fleetWorld(fleet, full, keeps)));
    return w;
  };
  const device = (id?: string): { deviceId: string; token: string } => {
    const deviceId = id ?? "anon-" + (++counter).toString(16).padStart(6, "0");
    const token = "tok-" + deviceId;
    devices.set(deviceId, token);
    return { deviceId, token };
  };

  const gw: InProcessGateway = {
    url: GATEWAY,
    calls,
    env: full,
    onRollCall: undefined,
    ran: [],
    setPrimary(fleet, deviceId) {
      primaries.set(fleet, deviceId);
      if (!devices.has(deviceId)) device(deviceId);
      world(fleet).data.set("lease", { holder: deviceId, epoch: 1, expiresAt: Date.now() + 24 * 3_600_000, since: Date.now() });
    },
    device,
    world,
    keptDevices: (fleet) => [...(keeps.get(fleet) ?? [])],
    install() {
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input as never, init);
        if (!request.url.startsWith(GATEWAY + "/")) return realFetch(input as never, init);
        return handle(request);
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
    },
    setHead(fleet, seq) {
      world(fleet).objects.set("fleets/" + fleet + "/head", { body: JSON.stringify({ seq, manifestKey: "m" + seq, manifestHash: "h" + seq, epoch: 1 }), etag: "h" + seq });
    },
    async pause(fleet) {
      const res = await world(fleet).fleet.fetch(new Request("https://fleet/meta", { method: "POST", headers: { "x-prime-caller": "admin", "x-prime-fleet": fleet, "content-type": "application/json" }, body: JSON.stringify({ disabled: true }) }));
      if (!res.ok) throw new Error("could not pause: " + res.status + " " + (await res.text()));
    },
    async noteKeys(fleet, deviceId, body) {
      return world(fleet).fleet.fetch(new Request("https://fleet/paused-note", { method: "POST", headers: { "x-prime-caller": "device", "x-prime-device": deviceId, "x-prime-fleet": fleet, "content-type": "application/json" }, body: JSON.stringify(body) }));
    },
  };

  // The Worker's own relay of a call for a fleet, in front of the fleet's real object: who may call is decided by the code that decides it in production.
  // The primary behind it is a stand-in that answers what a space answers to the questions a client asks (which member it is, a tool's result).
  let ips = 0;
  async function relayToFleet(request: Request, fleetId: string, callerId: string): Promise<Response> {
    const { worker, resetRegistryCache, verifierFor } = await loadWorker();
    const pepper = "test-pepper-0123456789abcdef0123456789";
    const env: Record<string, unknown> = { TOKEN_PEPPER: pepper, ADMIN_ACCESS: "off" };
    const map: Record<string, string> = {};
    for (const [id, token] of devices) map[id] = await verifierFor(env as never, "device", token);
    env.FLEET = {
      idFromName: (n: string) => n,
      get: (n: string) => ({ fetch: (input: Request | string, init?: RequestInit) => world(n).fleet.fetch(typeof input === "string" ? new Request(input, init) : input) }),
    };
    env.DEVICES = {
      idFromName: (n: string) => n,
      get: (primary: string) => ({
        fetch: async (req: Request) => {
          const text = await req.text();
          const rpc = JSON.parse(text) as { id?: unknown; method?: string; params?: { name?: string } };
          const tool = rpc.params?.name;
          gw.ran.push({ fleet: fleetId, caller: callerId, primary, method: String(rpc.method), ...(tool !== undefined ? { tool } : {}), signed: req.headers.has("x-prime-call-sig") });
          if (rpc.id === undefined || rpc.id === null) return new Response(null, { status: 204 });
          // The question a client asks first, to know which member to sign for.
          if (tool === "prime.fleet-member") return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32001, message: "no such tool", data: { reason: "fleet-member", member: primary } } });
          if (rpc.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "ran " + tool + " on " + primary }] } });
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
        },
      }),
    };
    env.REGISTRY = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request) => {
          const path = new URL(typeof input === "string" ? input : input.url).pathname;
          if (path === "/map") return Response.json({ map, anonymous: [], online: [...primaries.values()], locked: {}, previous: {}, buddies: {}, paused: [], blocked: [], disabled: [], rollCall: {} });
          if (path === "/usage") return Response.json({ spentUsd: 0, budgetUsd: 20, overBudget: false });
          return Response.json({ ok: true, fleets: [], buddies: [] });
        },
      }),
    };
    resetRegistryCache();
    const headers = new Headers(request.headers);
    headers.set("cf-connecting-ip", "10.0." + (++ips >> 8) + "." + (ips & 255));
    return worker.fetch(new Request(request.url, { method: "POST", headers, body: await request.text() }), env as never);
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    calls.push(request.method + " " + url.pathname + url.search);
    const relayed = /^\/device\/([^/]+)$/.exec(url.pathname);
    if (relayed && request.method === "POST" && url.searchParams.get("fleet")) return relayToFleet(request, url.searchParams.get("fleet")!, decodeURIComponent(relayed[1]!));
    if (url.pathname === "/api/devices/anonymous" && request.method === "POST") {
      const made = device();
      return Response.json({ deviceId: made.deviceId, token: made.token, connect_url: GATEWAY + "/device/" + made.deviceId + "?token=" + made.token, anonymous: true }, { status: 201 });
    }
    const m = /^\/fleets\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(url.pathname);
    if (!m) return Response.json({ error: "no such route" }, { status: 404 });
    const fleetId = m[1]!;
    const action = m[2];
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const admin = bearer === OPERATOR_TOKEN || request.headers.has("cf-access-token");
    const asked = request.headers.get("x-prime-device") ?? "";
    const proven = !admin && asked !== "" && devices.get(asked) === request.headers.get("x-device-token");
    if (!admin && !proven) return Response.json({ error: "unauthorized" }, { status: 401 });
    // The operator names the device that runs the fleet when it makes it or puts it under a key: a device the gateway does not know is dropped.
    let named = admin ? asked : asked;
    if (admin && request.method === "POST" && (!action || action === "roster") && !devices.has(named)) named = "";
    const headers = new Headers({ "content-type": "application/json", "x-prime-caller": admin ? "admin" : "device", "x-prime-device": named, "x-prime-fleet": fleetId });
    const target = new URL("https://fleet" + (action ? "/" + action : request.method === "GET" ? "/members" : "/create"));
    target.search = url.search;
    const body = request.method === "GET" || request.method === "DELETE" ? undefined : await request.text();
    if (action === "roll-call" && gw.onRollCall) setTimeout(() => gw.onRollCall?.(fleetId), 0);
    return world(fleetId).fleet.fetch(new Request(target.href, { method: request.method, headers, body }));
  }
  return gw;
}
