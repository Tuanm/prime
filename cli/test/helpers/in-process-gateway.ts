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

export const GATEWAY = "https://gw.test";
export const OPERATOR_TOKEN = "op-secret-for-tests";

interface FleetWorld {
  fleet: { fetch(r: Request): Promise<Response> };
  data: Map<string, unknown>;
  objects: Map<string, { body: string; etag: string }>;
  sent: Array<Record<string, any>>;
}

function fleetWorld(fleetId: string, env: Record<string, unknown>): FleetWorld {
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
  const registry = { idFromName: () => "global", get: () => ({ fetch: async () => Response.json({ ok: true }) }) };
  const sent: Array<Record<string, any>> = [];
  const state = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn, fn);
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
  /** The requests made, as `METHOD /path`. */
  calls: string[];
  /** Whether the next chain claim or invite is refused as a gateway with the flag off would. */
  env: Record<string, unknown>;
}

export function inProcessGateway(env: Record<string, unknown> = { FLEET_SIGNED_INVITES: "on" }): InProcessGateway {
  const worlds = new Map<string, FleetWorld>();
  const devices = new Map<string, string>();
  const calls: string[] = [];
  let counter = 0;
  const realFetch = globalThis.fetch;
  const full: Record<string, unknown> = { ...env };

  const world = (fleet: string): FleetWorld => {
    let w = worlds.get(fleet);
    if (!w) worlds.set(fleet, (w = fleetWorld(fleet, full)));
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
    device,
    world,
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

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    calls.push(request.method + " " + url.pathname + url.search);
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
