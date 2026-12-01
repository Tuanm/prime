// A fleet `acme` under an owner-signed roster, on the real fleet object, with the gateway's routes in front of it and a bucket that
// behaves like R2 where push relies on it. Shared by the push tests.
//
// Devices: m1 (the owner), m2 (a member) and v1 (a viewer); laptop (which claimed the caller key `laptop`); stranger (a device that is
// nothing to the fleet). Keys are real Ed25519 keys, so every signature in the tests is one the gateway really verifies.
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { mock } from "bun:test";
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
export { FleetDO };

// ---- keys ----------------------------------------------------------------------------------------------------------------------------------

export interface Key {
  pub: string;
  keyId: string;
  sign(message: Uint8Array | string): string;
}

export function newKey(): Key {
  const pair = generateKeyPairSync("ed25519");
  const pub = String(pair.publicKey.export({ format: "jwk" }).x);
  const keyId = createHash("sha256").update(Buffer.from(pub, "base64url")).digest("base64url").slice(0, 22);
  return { pub, keyId, sign: (m) => cryptoSign(null, typeof m === "string" ? Buffer.from(m) : Buffer.from(m), pair.privateKey).toString("base64url") };
}

const sha256hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export { sha256hex };

/** The header a client sends: the call signature's format, for the target `push:<fleet>/<route>` unless another is given. */
export function pushSig(key: Key, body: string, over: { route?: string; target?: string; ts?: number; nonce?: string; digestOf?: string } = {}): string {
  const ts = String(over.ts ?? Date.now());
  const nonce = over.nonce ?? randomBytes(16).toString("base64url");
  const target = over.target ?? "push:acme/" + (over.route ?? "urls");
  const message = `prime-call-v1\n${target}\n${ts}\n${nonce}\n${sha256hex(over.digestOf ?? body)}`;
  return ["v1", key.keyId, ts, nonce, key.sign(message)].join(".");
}

// ---- the owner's chain ---------------------------------------------------------------------------------------------------------------------

const xpubOf = (name: string): string => createHash("sha256").update("xpub:" + name).digest().toString("base64");
const hashOf = (s: { entry: unknown[]; sig: string }): string =>
  createHash("sha256").update(Buffer.from(JSON.stringify(s.entry))).update(Buffer.from(s.sig, "base64url")).digest("base64url");
type Signed = { entry: any[]; sig: string };

class Chain {
  entries: Signed[] = [];
  constructor(
    readonly fleet: string,
    readonly incarnation: string,
    readonly owner: Key = newKey(),
  ) {}
  make(op: string, f: { device?: string; xpub?: string; spub?: string; role?: string; seqAt?: number; extra?: string } = {}, by: Key = this.owner): Signed {
    const last = this.entries[this.entries.length - 1];
    const entry = ["prime-roster-v1", this.fleet, this.incarnation, this.entries.length, last ? hashOf(last) : null, Date.now(), op, f.device ?? null, f.xpub ?? null, f.spub ?? null, f.role ?? null, f.seqAt ?? null, f.extra ?? null];
    return { entry, sig: by.sign(JSON.stringify(entry)) };
  }
  accept(s: Signed): void {
    this.entries.push(s);
  }
}

// ---- the fleet object ----------------------------------------------------------------------------------------------------------------------

function objectWorld() {
  const data = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  const storage = {
    async get(key: string) {
      const v = data.get(key);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(key: string, value: unknown) {
      data.set(key, JSON.parse(JSON.stringify(value)));
    },
    async delete(key: string | string[]) {
      return Array.isArray(key) ? deleteRows(data, key) : data.delete(key);
    },
    async list(o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }) {
      return listRows(data, o);
    },
  };
  const bucket = {
    async get() {
      return null;
    },
    async put() {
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
    getWebSockets: () => [{ send() {}, close() {} }],
  };
  const fleet = new FleetDO(state as never, { BUCKET: bucket, REGISTRY: registry } as never);
  return { fleet, data };
}
export type ObjectWorld = ReturnType<typeof objectWorld>;

export async function callObject(w: ObjectWorld, path: string, device: string, caller: "admin" | "device", body: Record<string, unknown> = {}, method = "POST") {
  const h = new Headers({ "content-type": "application/json", "x-prime-caller": caller, "x-prime-fleet": "acme" });
  if (device) h.set("x-prime-device", device);
  const res = await w.fleet.fetch(new Request("https://fleet" + path, { method, headers: h, body: method === "GET" ? undefined : JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

export interface Roster {
  w: ObjectWorld;
  chain: Chain;
  keys: Record<string, Key>;
  /** Put an entry on the chain, as the owner's machine does. */
  post(s: Signed, device?: string, caller?: "admin" | "device"): Promise<number>;
  entry(op: string, f?: Parameters<Chain["make"]>[1], by?: Key): Signed;
  setCaps(device: string, caps: string[]): void;
}

export const PUSH_CAPS = ["push1"];

/** `acme` with m1 (owner), m2, a viewer v1 and the caller key `laptop`, every member saying it can push. */
export async function rosterFleet(): Promise<Roster> {
  const w = objectWorld();
  const keys: Record<string, Key> = { m1: newKey(), m2: newKey(), v1: newKey(), laptop: newKey(), rogue: newKey() };
  await callObject(w, "/create", "", "admin");
  await w.fleet.fetch(new Request("https://fleet/role", { headers: { "x-prime-caller": "device", "x-prime-device": "x", "x-prime-fleet": "acme" } }));
  const roles: Record<string, string | undefined> = { m1: undefined, m2: undefined, v1: "viewer" };
  for (const [name, role] of Object.entries(roles)) {
    const invite = await callObject(w, "/invite", "operator", "admin");
    const joined = await callObject(w, "/join", name, "device", { code: invite.json.code, pubkey: xpubOf(name), spub: keys[name]!.pub, label: name, ...(role ? { role } : {}) });
    if (joined.status !== 200) throw new Error("join " + name + ": " + JSON.stringify(joined.json));
    const done = await callObject(w, "/approve", "operator", "admin", { deviceId: name, ...(role ? { role } : {}) });
    if (done.status !== 200) throw new Error("approve " + name + ": " + JSON.stringify(done.json));
  }
  const incarnation = (await callObject(w, "/roster", "operator", "admin", {}, "GET")).json.incarnation as string;
  const chain = new Chain("acme", incarnation);
  const post = async (s: Signed, device = "operator", caller: "admin" | "device" = "admin"): Promise<number> => {
    const res = await callObject(w, "/roster", device, caller, s as never);
    if (res.status === 200) chain.accept(s);
    return res.status;
  };
  const genesis = chain.make("genesis", { seqAt: 0, extra: chain.owner.pub });
  if ((await post(genesis)) !== 200) throw new Error("genesis refused");
  const members = (await callObject(w, "/members", "", "admin", {}, "GET")).json.members as Array<{ deviceId: string; role: string }>;
  for (const name of Object.keys(roles)) {
    const role = members.find((m) => m.deviceId === name)!.role;
    const status = await post(chain.make("add", { device: name, xpub: xpubOf(name), spub: keys[name]!.pub, role, seqAt: 0 }));
    if (status !== 200) throw new Error("add " + name + " refused: " + status);
  }
  const roster: Roster = {
    w,
    chain,
    keys,
    post,
    entry: (op, f, by) => chain.make(op, f, by),
    setCaps(device, caps) {
      const members = w.data.get("members") as Record<string, { caps?: string[] }>;
      members[device]!.caps = caps;
    },
  };
  if ((await post(chain.make("caller", { spub: keys.laptop!.pub, extra: "laptop" }))) !== 200) throw new Error("caller refused");
  // The device that presented the caller's claim: the gateway notes it when the claim is taken.
  w.data.set("callerDevices", { laptop: [keys.laptop!.pub] });
  for (const id of ["m1", "m2", "v1"]) roster.setCaps(id, PUSH_CAPS);
  return roster;
}

// ---- the bucket ----------------------------------------------------------------------------------------------------------------------------

export interface Stored {
  bytes: Uint8Array;
  uploaded: Date;
}

/** An R2 bucket in memory: `head` and `get` as the binding gives them, and a `put` that refuses a body whose sha256 is not the one named. */
export function fakeBucket() {
  const objects = new Map<string, Stored>();
  const log: string[] = [];
  const bucket = {
    objects,
    log,
    failHead: false,
    async head(key: string) {
      log.push("head:" + key);
      if (bucket.failHead) throw new Error("R2 is down");
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, uploaded: o.uploaded } : null;
    },
    async get(key: string) {
      log.push("get:" + key);
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, uploaded: o.uploaded, body: new Response(o.bytes).body } : null;
    },
    async put(key: string, value: ReadableStream | ArrayBuffer | string, opts?: { sha256?: string }) {
      log.push("put:" + key);
      const bytes = new Uint8Array(await new Response(value as never).arrayBuffer());
      if (opts?.sha256 && sha256hex(bytes) !== opts.sha256) throw new Error("The SHA-256 checksum you specified did not match what we received.");
      objects.set(key, { bytes, uploaded: new Date() });
      return { key };
    },
    async delete(keys: string | string[]) {
      log.push("delete:" + (Array.isArray(keys) ? keys.join(",") : keys));
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
  return bucket;
}
export type FakeBucket = ReturnType<typeof fakeBucket>;

// ---- the gateway ---------------------------------------------------------------------------------------------------------------------------

export interface GatewayOptions {
  env?: Record<string, unknown>;
  /** Devices whose credential is good; the others get a refusal that is not JSON. */
  devices?: string[];
  paused?: boolean;
  /** What the registry answers to a budget request. */
  budget?: { status: number; body: Record<string, unknown> };
  tokenOk?: boolean;
  /** What the credential check answers to a device it refuses, when it is not the plain text of the tests: as the gateway does. */
  refusal?: () => Response;
  roster?: Roster;
  bucket?: FakeBucket;
}

export interface Gateway {
  roster: Roster;
  bucket: FakeBucket;
  budgetAsks: Array<{ bytes: number; classA: number }>;
  /** The bytes given back to the budget. */
  budgetReleases: number[];
  objectCalls: string[];
  paused: { value: boolean };
  /** One request through the gateway's fleet routes. */
  send(path: string, opts?: SendOptions): Promise<Response>;
}

export interface SendOptions {
  method?: string;
  /** What is sent as the body (a string, or bytes). */
  body?: string | Uint8Array | null;
  /** The key that signs; none for an unsigned request. */
  key?: Key;
  device?: string | null;
  /** What is signed, when it is not the body. */
  signed?: string;
  sigOver?: Parameters<typeof pushSig>[2];
  headers?: Record<string, string>;
  /** The content-length sent: the body's own by default (a client says it), none for null. */
  contentLength?: number | null;
  /** A header value used as it is for `x-prime-push-sig`, instead of signing. */
  sigHeader?: string;
}

export async function gateway(opts: GatewayOptions = {}): Promise<Gateway> {
  const roster = opts.roster ?? (await rosterFleet());
  const bucket = opts.bucket ?? fakeBucket();
  const budgetAsks: Array<{ bytes: number; classA: number }> = [];
  const budgetReleases: number[] = [];
  const objectCalls: string[] = [];
  const paused = { value: opts.paused === true };
  const devices = new Set(opts.devices ?? ["m1", "m2", "v1", "laptop", "stranger"]);
  const env = {
    FLEET_PUSH: "on",
    PUSH_BUCKET: bucket,
    FLEET: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: (input: Request | string, init?: RequestInit) => {
          const request = typeof input === "string" ? new Request(input, init) : input;
          objectCalls.push(new URL(request.url).pathname);
          return roster.w.fleet.fetch(request);
        },
      }),
    },
    REGISTRY: {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input.url);
          if (url.pathname === "/budget/admit") {
            budgetAsks.push(JSON.parse(String(init?.body)));
            const b = opts.budget;
            return b ? Response.json(b.body, { status: b.status }) : Response.json({ ok: true });
          }
          if (url.pathname === "/budget/release") budgetReleases.push(JSON.parse(String(init?.body)).bytes);
          return Response.json({ ok: true });
        },
      }),
    },
    ...opts.env,
  } as never;
  return {
    roster,
    bucket,
    budgetAsks,
    budgetReleases,
    objectCalls,
    paused,
    async send(path, o = {}) {
      const method = o.method ?? "POST";
      const url = new URL("https://gateway" + path);
      const headers: Record<string, string> = { ...o.headers };
      const device = o.device === undefined ? "laptop" : o.device;
      if (device) headers["x-prime-device"] = device;
      const text = typeof o.body === "string" ? o.body : "";
      const own = typeof o.body === "string" ? new TextEncoder().encode(o.body).byteLength : o.body instanceof Uint8Array ? o.body.byteLength : null;
      const length = o.contentLength === undefined ? own : o.contentLength;
      if (length !== null && headers["content-length"] === undefined) headers["content-length"] = String(length);
      if (o.sigHeader !== undefined) headers["x-prime-push-sig"] = o.sigHeader;
      else if (o.key) headers["x-prime-push-sig"] = pushSig(o.key, o.signed ?? text, { route: routeOf(path, method), ...o.sigOver });
      const request = new Request(url, { method, headers, body: o.body === undefined || o.body === null ? undefined : (o.body as never) });
      const res = await handleFleetRoutes({
        request,
        env,
        url,
        cfg: {} as never,
        authorizeDevice: async (id) => (devices.has(id) ? { ok: true as const } : { ok: false as const, response: opts.refusal ? opts.refusal() : new Response("no", { status: 401 }) }),
        authorizeFleetToken: async () => (opts.tokenOk === false ? { ok: false as const, response: opts.refusal ? opts.refusal() : new Response("no", { status: 401 }) } : { ok: true as const }),
        fleetPaused: async () => paused.value,
        unauthorized: () => new Response(null, { status: 401 }),
      });
      if (!res) throw new Error("the route was not handled: " + path);
      return res;
    },
  };
}

/** The route a request is for, as a signature names it. */
function routeOf(path: string, method: string): string {
  if (path.includes("/push-urls")) return "urls";
  if (path.includes("/push-missing")) return "missing";
  if (path.includes("/push-del")) return "del";
  return method === "GET" ? "obj-get" : "obj-put";
}

/** The JSON of a response; an error must be JSON, so a response that is not is a failure of the test. */
export async function json(res: Response): Promise<Record<string, any>> {
  if (res.status >= 400 && !(res.headers.get("content-type") ?? "").includes("application/json")) {
    throw new Error("an error that is not JSON: " + res.status + " " + (await res.text()).slice(0, 80));
  }
  return (await res.json()) as Record<string, any>;
}

export const chunkName = (n: number): string => "c-" + n.toString(16).padStart(64, "0");
export const docName = (n: number): string => "d-" + n.toString(16).padStart(64, "0");
export const PUSH_ID = "AAAAAAAAAAAAAAAAAAAAAA";
export const keyFor = (name: string): string => name[0] + "/acme/" + name.slice(2);
