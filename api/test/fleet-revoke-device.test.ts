// The owner revokes the devices of its fleet: a device that was a member, anonymous and in no other fleet, is cut off at the gateway (its token stops
// working, its tunnel is dropped); a fleet whose roster the owner key signs takes it only on that key's signature; a deleted fleet's owner can for a week.
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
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
const { default: worker, resetRegistryCache } = await import("../src/index");
const { verifierFor } = await import("../src/token-hash");
const { revokeDeviceBytes } = await import("../src/fleet-invite");
const { FORMER_TTL_MS } = await import("../src/fleets");
const { LAST_GOOD_MAX_MS, MAP_FAIL_CACHE_MS } = await import("../src/fleets");

beforeEach(() => setSystemTime(new Date("2026-12-01T10:00:00Z")));
afterEach(() => setSystemTime());

// ---- the CLI's end of it: keys, entries, signatures ----------------------------------------------------------------

/** A distinct valid member key for each name. */
const xpubOf = (name: string): string => {
  const raw = createHash("sha256").update("xpub:" + name).digest();
  return raw.toString("base64");
};
interface Signer {
  pub: string;
  sign(entry: unknown[]): string;
  signBytes(bytes: Uint8Array): string;
}
function signer(): Signer {
  const pair = generateKeyPairSync("ed25519");
  const pub = String(pair.publicKey.export({ format: "jwk" }).x);
  return {
    pub,
    sign: (entry) => cryptoSign(null, Buffer.from(JSON.stringify(entry)), pair.privateKey).toString("base64url"),
    signBytes: (bytes) => cryptoSign(null, Buffer.from(bytes), pair.privateKey).toString("base64url"),
  };
}
const hashOf = (s: { entry: unknown[]; sig: string }): string =>
  createHash("sha256").update(Buffer.from(JSON.stringify(s.entry))).update(Buffer.from(s.sig, "base64url")).digest("base64url");

type Signed = { entry: any[]; sig: string };

/** What the operator's machine holds: the owner key and the chain it has made. */
class Chain {
  entries: Signed[] = [];
  constructor(
    readonly fleet: string,
    readonly incarnation: string,
    readonly owner: Signer = signer(),
  ) {}
  make(op: string, f: { device?: string; xpub?: string; spub?: string; role?: string; seqAt?: number; extra?: string } = {}, by: Signer = this.owner, at = 0): Signed {
    const last = this.entries[this.entries.length - 1];
    const entry = ["prime-roster-v1", this.fleet, this.incarnation, this.entries.length, last ? hashOf(last) : null, at || Date.now(), op, f.device ?? null, f.xpub ?? null, f.spub ?? null, f.role ?? null, f.seqAt ?? null, f.extra ?? null];
    return { entry, sig: by.sign(entry) };
  }
  genesis(): Signed {
    return this.make("genesis", { seqAt: 0, extra: this.owner.pub });
  }
  accept(s: Signed): void {
    this.entries.push(s);
  }
}

// ---- the fleet object ----------------------------------------------------------------------------------------------

function world(name = "acme") {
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
  const objects = new Map<string, { body: string; etag: string }>();
  let n = 0;
  const bucket = {
    gate: undefined as undefined | Promise<void>,
    reached: undefined as undefined | (() => void),
    async get(key: string) {
      const o = objects.get(key);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(key: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      if (key.endsWith("/head") && bucket.gate) {
        bucket.reached?.();
        await bucket.gate;
      }
      const cur = objects.get(key);
      const cond = opts?.onlyIf;
      if (cond?.etagMatches !== undefined && cur?.etag !== cond.etagMatches) return null;
      if (cond?.etagDoesNotMatch === "*" && cur) return null;
      const etag = "e" + n++;
      objects.set(key, { body, etag });
      return { etag };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
    async list(o: { prefix?: string }) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((key) => ({ key })), truncated: false };
    },
  };
  const registry = { idFromName: () => "global", get: () => ({ fetch: async () => Response.json({ ok: true }) }) };
  const sent: string[] = [];
  const hung: string[] = [];
  const state = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn, fn);
      tail = run.catch(() => undefined);
      return run;
    },
    getWebSockets: () => [{ send: (m: string) => void sent.push(m), close() {} }],
  };
  const fleet = new FleetDO(state as never, { BUCKET: bucket, REGISTRY: registry } as never);
  return { fleet, data, objects, bucket, sent, hung, name };
}
type World = ReturnType<typeof world>;

async function call(w: World, path: string, device: string, caller: "admin" | "device", body: Record<string, unknown> = {}, method = "POST") {
  const h = new Headers({ "content-type": "application/json", "x-prime-caller": caller, "x-prime-fleet": w.name });
  if (device) h.set("x-prime-device", device);
  const res = await w.fleet.fetch(new Request("https://fleet" + path, { method, headers: h, body: method === "GET" ? undefined : JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const SPUBS = new Map<string, Signer>();
/** The signing key a device keeps beside its sealing key. */
const sKey = (name: string): Signer => {
  let s = SPUBS.get(name);
  if (!s) SPUBS.set(name, (s = signer()));
  return s;
};

/** A device asks to join with its keys, and the operator admits it as the open roster does. */
async function admit(w: World, name: string, as?: string) {
  const invite = await call(w, "/invite", "operator", "admin");
  const joined = await call(w, "/join", name, "device", { code: invite.json.code, pubkey: xpubOf(name), spub: sKey(name).pub, label: name, ...(as ? { role: as } : {}) });
  expect(joined.status).toBe(200);
  const done = await call(w, "/approve", "operator", "admin", { deviceId: name, ...(as ? { role: as } : {}) });
  expect(done.status).toBe(200);
}
/** A device asks to join, and waits. */
async function knock(w: World, name: string, extra: Record<string, unknown> = {}) {
  const invite = await call(w, "/invite", "operator", "admin");
  const joined = await call(w, "/join", name, "device", { code: invite.json.code, pubkey: xpubOf(name), spub: sKey(name).pub, label: name, ...extra });
  expect(joined.json.status).toBe("pending");
}

async function openFleet(names = ["owner", "dev-a"], fleet = "acme") {
  const w = world(fleet);
  await call(w, "/create", "", "admin");
  await w.fleet.fetch(new Request("https://fleet/role", { headers: { "x-prime-caller": "device", "x-prime-device": "x", "x-prime-fleet": "acme" } }));
  for (const name of names) await admit(w, name);
  return w;
}

const incarnationOf = async (w: World): Promise<string> => (await call(w, "/roster", "operator", "admin", {}, "GET")).json.incarnation;
const post = (w: World, s: Signed, device = "operator", caller: "admin" | "device" = "admin") => call(w, "/roster", device, caller, s as never);

/** Put the fleet under the owner key as `roster init` does: a genesis and an add for each member. */
async function signedFleet(names = ["owner", "dev-a"], extraRoles: Record<string, string> = {}) {
  const w = await openFleet(names);
  const chain = new Chain("acme", await incarnationOf(w));
  const g = chain.genesis();
  expect((await post(w, g)).status).toBe(200);
  chain.accept(g);
  for (const name of names) {
    const members = (await call(w, "/members", "", "admin", {}, "GET")).json.members as Array<{ deviceId: string; role: string }>;
    const role = members.find((m) => m.deviceId === name)!.role;
    const add = chain.make("add", { device: name, xpub: xpubOf(name), spub: sKey(name).pub, role: extraRoles[name] ?? role, seqAt: 0 });
    const res = await post(w, add);
    expect(res.status).toBe(200);
    chain.accept(add);
  }
  return { w, chain };
}


// ---- the gateway around the objects ---------------------------------------------------------------------------------

const PEPPER = "test-pepper-0123456789abcdef0123456789";
const OPERATOR = "operator-secret-0123456789abcdef0123";

/** The gateway: a registry that remembers which devices it holds (and removes one when told), the fleets' objects, and the tunnels it was told to drop. */
async function gateway(fleets: Record<string, World>, anonymous: string[], named: string[]) {
  const env: Record<string, unknown> = { TOKEN_PEPPER: PEPPER, ADMIN_ACCESS: "off", FLEET_OPERATOR_TOKEN: OPERATOR };
  const map: Record<string, string> = {};
  const anon = new Set(anonymous);
  // A gateway with a registered device checks every device's token (one that has only anonymous devices is open, and a revoked token is no loss there).
  for (const id of [...anonymous, ...named, "root"]) map[id] = await verifierFor(env as never, "device", "token-" + id);
  const kicked: string[] = [];
  const removed: string[] = [];
  // Which fleets keep an anonymous device as their caller's, and whether the registry can be read.
  const kept: Record<string, string[]> = {};
  const down = { map: false, kept: false, malformed: false, reads: 0 };
  env.FLEET = { idFromName: (n: string) => n, get: (n: string) => ({ fetch: (i: Request | string, init?: RequestInit) => fleets[n]!.fleet.fetch(typeof i === "string" ? new Request(i, init) : i) }) };
  env.BUCKET = fleets.acme!.bucket;
  env.DEVICES = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      fetch: async (req: Request) => {
        if (new URL(req.url).pathname === "/disconnect") {
          kicked.push(id);
          return Response.json({ ok: true, hadTunnel: true });
        }
        return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      },
    }),
  };
  env.REGISTRY = {
    idFromName: () => "global",
    get: () => ({
      fetch: async (input: string | Request, init?: RequestInit) => {
        const req = typeof input === "string" ? new Request(input, init) : input;
        const path = new URL(req.url).pathname;
        if (path === "/map") down.reads++;
        if (path === "/map" && down.map) return new Response("registry unavailable", { status: 500 });
        if (path === "/map" && down.malformed) return Response.json({ ok: true });
        if (path === "/anon/kept") return down.kept ? new Response("registry unavailable", { status: 500 }) : Response.json({ kept });
        if (path === "/map") return Response.json({ map, anonymous: [...anon], online: [], locked: {}, previous: {}, buddies: {}, paused: [], blocked: [], disabled: [] });
        if (path === "/usage") return Response.json({ spentUsd: 0, budgetUsd: 20, overBudget: false });
        if (path === "/fleets") return Response.json({ fleets: Object.keys(fleets) });
        if (path === "/remove") {
          const id = ((await req.json()) as { deviceId: string }).deviceId;
          delete map[id];
          anon.delete(id);
          removed.push(id);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    }),
  };
  resetRegistryCache();
  return { env, kicked, removed, map, kept, down };
}

const asDevice = (id: string) => ({ "x-prime-device": id, "x-device-token": "token-" + id, "cf-connecting-ip": "198.51.100.5" });
const via = (env: unknown, path: string, headers: Record<string, string>, body: unknown = {}, method = "POST") =>
  worker.fetch(new Request("https://gw.example" + path, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : JSON.stringify(body) }), env as never);
const asOperator = { authorization: "Bearer " + OPERATOR, "cf-connecting-ip": "198.51.100.6" };
const revoke = (env: unknown, fleet: string, headers: Record<string, string>, body: unknown) => via(env, "/fleets/" + fleet + "/revoke-device", headers, body);
const auditOf = async (w: World) => (await call(w, "/audit?tail=20", "", "admin", {}, "GET")).json.entries as Array<{ action: string; target?: string; actor: Record<string, string> }>;

describe("the bytes the owner key signs", () => {
  test("are the same as the CLI's: a fixed form, in JSON", () => {
    expect(new TextDecoder().decode(revokeDeviceBytes("acme", "anon-0123456789abcdef", 1_700_000_000_000))).toBe('["prime-revoke-device-v1","acme","anon-0123456789abcdef",1700000000000]');
  });
});

describe("the owner revokes a device of its fleet", () => {
  test("a member that was removed: its token stops working at once, its tunnel is dropped, and the owner's log says so", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b"]);
    const { env, kicked, removed } = await gateway({ acme: w }, ["owner", "dev-a", "dev-b"], []);
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(200);
    expect((await call(w, "/remove", "owner", "device", { deviceId: "dev-a" })).status).toBe(200);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, revoked: "dev-a", tunnelDropped: true });
    expect(removed).toEqual(["dev-a"]);
    expect(kicked).toEqual(["dev-a"]);
    // The token no longer opens anything, and it is a refusal at the door.
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(401);
    expect((await via(env, "/device/dev-a", asDevice("dev-a"), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    // The others are untouched.
    expect((await via(env, "/fleets/acme/me", asDevice("dev-b"), {}, "GET")).status).toBe(200);
    const entry = (await auditOf(w)).pop()!;
    expect(entry).toMatchObject({ action: "device-revoked", target: "dev-a", actor: { kind: "device", id: "owner" } });
  });

  test("a member that is still in the fleet may be revoked too", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
  });

  test("a device the gateway no longer knows is already revoked: nothing is done again", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner"], []);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ already: true });
    expect(removed).toEqual([]);
  });

  test("a member of another fleet is refused, and keeps its token", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const other = await openFleet(["boss", "dev-a"], "other");
    const { env, removed } = await gateway({ acme: w, other }, ["owner", "dev-a", "boss"], []);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("another fleet");
    expect(removed).toEqual([]);
    expect((await via(env, "/fleets/other/me", asDevice("dev-a"), {}, "GET")).status).toBe(200);
  });

  test("a device that is not anonymous (a named one) is refused, and keeps its token", async () => {
    const w = await openFleet(["owner", "laptop"]);
    const { env, removed } = await gateway({ acme: w }, ["owner"], ["laptop"]);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "laptop" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("not an anonymous");
    expect(removed).toEqual([]);
    expect((await via(env, "/fleets/acme/me", asDevice("laptop"), {}, "GET")).status).toBe(200);
  });

  test("a device that was never in the fleet is refused: the owner reaches only its own fleet's devices", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "stranger"], []);
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "stranger" })).status).toBe(404);
    expect(removed).toEqual([]);
  });

  test("never the device that asks, and never the one that runs the fleet", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    const self = await revoke(env, "acme", asDevice("owner"), { deviceId: "owner" });
    expect(self.status).toBe(409);
    expect(((await self.json()) as { error: string }).error).toContain("revoke itself");
    // A member the operator names as the fleet's owner device cannot be cut off by the other either.
    await call(w, "/owner-device", "", "admin", { deviceId: "dev-a" });
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(409);
    expect(removed).toEqual([]);
  });

  test("a member that does not run the fleet, a stranger and a bad token may not", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "dev-b", "stranger"], []);
    expect((await revoke(env, "acme", asDevice("dev-a"), { deviceId: "dev-b" })).status).toBe(403);
    expect((await revoke(env, "acme", asDevice("stranger"), { deviceId: "dev-b" })).status).toBe(403);
    expect((await revoke(env, "acme", { ...asDevice("owner"), "x-device-token": "wrong" }, { deviceId: "dev-b" })).status).toBe(401);
    expect((await revoke(env, "acme", {}, { deviceId: "dev-b" })).status).toBe(401);
    expect(removed).toEqual([]);
  });

  test("the operator's token may, without a signature, even where the roster is signed", async () => {
    const { w } = await signedFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await revoke(env, "acme", asOperator, { deviceId: "dev-a" })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
  });

  test("a body that names no device, or something that is not one, is a 400", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await revoke(env, "acme", asDevice("owner"), {})).status).toBe(400);
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "../x y" })).status).toBe(400);
  });
});

describe("a device that another fleet depends on", () => {
  // The other fleet is run by a device that is not on its roster, and has a caller of its own: neither shows as a member, and neither is the owner's to cut off.
  test("the device that runs another fleet (not a member of it) is refused, and keeps its token", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const other = await openFleet(["boss"], "other");
    expect((await call(other, "/owner-device", "", "admin", { deviceId: "dev-a" })).status).toBe(200);
    const { env, removed } = await gateway({ acme: w, other }, ["owner", "dev-a", "boss"], []);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("another fleet");
    expect(removed).toEqual([]);
    expect((await via(env, "/fleets/other/me", asDevice("dev-a"), {}, "GET")).status).not.toBe(401);
    expect((await auditOf(w)).some((e) => e.action === "device-revoked")).toBe(false);
  });

  test("the device that is another fleet's caller is refused, and keeps its token", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const other = await openFleet(["boss"], "other");
    const { env, removed, kept } = await gateway({ acme: w, other }, ["owner", "dev-a", "boss"], []);
    kept["dev-a"] = ["other"];
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(409);
    expect(removed).toEqual([]);
    // The same device kept only by this fleet is this fleet's to revoke.
    kept["dev-a"] = ["acme"];
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
  });

  test("a registry that cannot say which devices other fleets keep, or a fleet that cannot be asked, is a 503 and nothing is revoked", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const other = await openFleet(["boss"], "other");
    const { env, removed, down } = await gateway({ acme: w, other }, ["owner", "dev-a", "boss"], []);
    down.kept = true;
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(503);
    down.kept = false;
    const real = other.fleet.fetch.bind(other.fleet);
    other.fleet.fetch = (async () => new Response("down", { status: 500 })) as never;
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(503);
    expect(removed).toEqual([]);
    other.fleet.fetch = real;
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(200);
  });

  test("a delete that revokes many devices reads what the other fleets depend on once", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b", "dev-c"]);
    const other = await openFleet(["boss"], "other");
    const { env, removed } = await gateway({ acme: w, other }, ["owner", "dev-a", "dev-b", "dev-c", "boss"], []);
    let asked = 0;
    const real = other.fleet.fetch.bind(other.fleet);
    other.fleet.fetch = ((req: Request) => (new URL(req.url).pathname === "/members" && asked++, real(req))) as never;
    const res = await via(env, "/fleets/acme/delete", asDevice("owner"), { revoke: ["dev-a", "dev-b", "dev-c"].map((deviceId) => ({ deviceId })) });
    expect(res.status).toBe(200);
    expect(removed.sort()).toEqual(["dev-a", "dev-b", "dev-c"]);
    expect(asked).toBe(1);
  });
});

describe("a registry that cannot be read", () => {
  test("a revocation is a 503, not 'already revoked': nothing is written to the log, and the token still works until it is revoked", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed, down } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    // The owner's own request is known from before the registry fails; the operator needs no read to authenticate at all.
    expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(200);
    down.map = true;
    for (const who of [asDevice("owner"), asOperator]) {
      const res = await revoke(env, "acme", who, { deviceId: "dev-a" });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toContain("not revoked");
    }
    expect(removed).toEqual([]);
    expect((await auditOf(w)).some((e) => e.action === "device-revoked")).toBe(false);
    down.map = false;
    resetRegistryCache();
    expect((await revoke(env, "acme", asOperator, { deviceId: "dev-a" })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
  });

  test("with no earlier read to go on, a device is told to try again (503), never let in as on a gateway with no devices", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, down } = await gateway({ acme: w }, ["dev-a"], ["owner"]);
    down.map = true;
    // A device that was never registered, and one that is, each with a token nobody checked.
    for (const id of ["stranger", "dev-a", "owner"]) {
      const res = await via(env, "/fleets/acme/me", { "x-prime-device": id, "x-device-token": "token-" + id, "cf-connecting-ip": "198.51.100.9" }, {}, "GET");
      expect(res.status).toBe(503);
    }
    expect((await via(env, "/device/stranger", { "x-prime-device": "stranger", "x-device-token": "x", "cf-connecting-ip": "198.51.100.9" }, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(503);
  });

  test("with an earlier read, that one stands: a known device is served, an unknown one is refused, and the failure is not kept longer than a moment", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, down, map } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(200);
    down.map = true;
    // The cache of a read is a short one: after it, the registry is asked again, fails, and the read before is used.
    setSystemTime(new Date(Date.now() + 10_000));
    expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(200);
    expect((await via(env, "/fleets/acme/me", asDevice("stranger"), {}, "GET")).status).toBe(401);
    // The registry is back and says the device is gone: once the moment the failure is remembered for has passed, the next request knows.
    delete map["owner"];
    down.map = false;
    setSystemTime(new Date(Date.now() + MAP_FAIL_CACHE_MS + 1));
    expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(401);
  });

  test("the earlier read stands for five minutes, not longer: after that a device that was removed is not let in on it, and the answer is 503", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, down, map } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(200);
    delete map["dev-a"];
    down.map = true;
    setSystemTime(new Date(Date.now() + LAST_GOOD_MAX_MS - 1_000));
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(200);
    setSystemTime(new Date(Date.now() + 2_000));
    const late = await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET");
    expect(late.status).toBe(503);
    expect(late.headers.get("retry-after")).toBe("5");
    // The registry back: the device is known to be gone.
    down.map = false;
    setSystemTime(new Date(Date.now() + MAP_FAIL_CACHE_MS + 1));
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(401);
  });

  test("a failed read is remembered for a moment: an outage costs the registry one read, not one for each request", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, down } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(200);
    down.map = true;
    setSystemTime(new Date(Date.now() + 10_000));
    const before = down.reads;
    for (let i = 0; i < 6; i++) expect((await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET")).status).toBe(200);
    expect(down.reads - before).toBe(1);
    // After the moment it is asked again.
    setSystemTime(new Date(Date.now() + MAP_FAIL_CACHE_MS + 1));
    await via(env, "/fleets/acme/me", asDevice("owner"), {}, "GET");
    expect(down.reads - before).toBe(2);
  });

  test("an answer that is not a device map (no `map`) is a failed read, not an empty registry", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, down } = await gateway({ acme: w }, ["dev-a"], ["owner"]);
    down.malformed = true;
    // With no earlier read to go on: 503, where an empty registry would be an open gateway that lets any id in.
    expect((await via(env, "/fleets/acme/me", { "x-prime-device": "stranger", "x-device-token": "x", "cf-connecting-ip": "198.51.100.9" }, {}, "GET")).status).toBe(503);
    expect((await revoke(env, "acme", asOperator, { deviceId: "dev-a" })).status).toBe(503);
  });
});

describe("a fleet whose roster the owner key signs", () => {
  const sign = (chain: Chain, device: string, ts: number, fleet = "acme") => chain.owner.signBytes(revokeDeviceBytes(fleet, device, ts));

  test("takes the revocation only on the owner key's signature: the owner device's token alone is refused", async () => {
    const { w } = await signedFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ signed: true });
    expect(removed).toEqual([]);
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(200);
  });

  test("the owner key's signature over this device, fleet and time is taken", async () => {
    const { w, chain } = await signedFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    const ts = Date.now();
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a", ts, sig: sign(chain, "dev-a", ts) })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
    expect((await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).status).toBe(401);
  });

  test("a signature over another device, another fleet, a stale time, or by another key is refused", async () => {
    const { w, chain } = await signedFleet(["owner", "dev-a", "dev-b"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "dev-b"], []);
    const ts = Date.now();
    const stranger = signer();
    const bad = [
      { deviceId: "dev-a", ts, sig: sign(chain, "dev-b", ts) },
      { deviceId: "dev-a", ts, sig: sign(chain, "dev-a", ts, "other") },
      { deviceId: "dev-a", ts: ts - 3_600_000, sig: sign(chain, "dev-a", ts - 3_600_000) },
      { deviceId: "dev-a", ts, sig: stranger.signBytes(revokeDeviceBytes("acme", "dev-a", ts)) },
      { deviceId: "dev-a", ts: ts + 1, sig: sign(chain, "dev-a", ts) },
      { deviceId: "dev-a", sig: sign(chain, "dev-a", ts) },
    ];
    for (const body of bad) expect((await revoke(env, "acme", asDevice("owner"), body)).status).toBe(401);
    expect(removed).toEqual([]);
  });
});

describe("a fleet that was deleted", () => {
  test("the owner reads what was revoked, and who: of a live fleet and of a deleted one (with the devices that still hold tokens)", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b", "dev-c"]);
    const { env } = await gateway({ acme: w }, ["owner", "dev-a", "dev-b", "dev-c"], []);
    const list = (who: Record<string, string>) => via(env, "/fleets/acme/revoke-device", who, {}, "GET");
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(200);
    const live = (await (await list(asDevice("owner"))).json()) as { deleted: boolean; revoked: Array<{ deviceId: string; by: { kind: string; id?: string } }> };
    expect(live.deleted).toBe(false);
    expect(live.revoked).toMatchObject([{ deviceId: "dev-a", by: { kind: "device", id: "owner" } }]);
    // A member that does not run the fleet reads nothing of it.
    expect((await list(asDevice("dev-b"))).status).toBe(403);
    await via(env, "/fleets/acme/delete", asDevice("owner"), {});
    expect((await revoke(env, "acme", asOperator, { deviceId: "dev-b" })).status).toBe(200);
    const gone = (await (await list(asDevice("owner"))).json()) as { deleted: boolean; revoked: Array<{ deviceId: string; by: { kind: string } }>; devices: string[] };
    expect(gone.deleted).toBe(true);
    expect(gone.revoked.map((r) => [r.deviceId, r.by.kind]).sort()).toEqual([["dev-a", "device"], ["dev-b", "operator"]]);
    // Of the devices the fleet had, those not revoked (here or before it was deleted) still hold their tokens.
    expect(gone.revoked.map((r) => r.deviceId).sort()).toEqual(["dev-a", "dev-b"]);
    expect(gone.devices).toEqual(["dev-c"]);
    expect((await list(asDevice("dev-c"))).status).toBe(403);
    expect((await list(asOperator)).status).toBe(200);
  });

  test("keeps only who ran it and which devices were in it, and its owner revokes them for a week", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "dev-b"], []);
    const deleted = await via(env, "/fleets/acme/delete", asDevice("owner"), {});
    expect(deleted.status).toBe(200);
    // The devices that still hold tokens are named in the answer (the owner's own is not among them).
    expect(((await deleted.json()) as { devices: string[] }).devices.sort()).toEqual(["dev-a", "dev-b"]);
    expect(w.data.has("members")).toBe(false);
    expect(w.data.has("tombstone")).toBe(true);
    // The devices have no right in the fleet any more, but their tokens live until they are revoked.
    const res = await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" });
    expect(res.status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
    expect((await via(env, "/device/dev-a", asDevice("dev-a"), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    // A member of the deleted fleet cannot.
    expect((await revoke(env, "acme", asDevice("dev-b"), { deviceId: "dev-b" })).status).toBe(403);
    // Seven days on, the tombstone is gone, and the fleet is as if it had never been.
    setSystemTime(Date.now() + FORMER_TTL_MS + 1_000);
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-b" })).status).toBe(404);
    expect(w.data.has("tombstone")).toBe(false);
  });

  test("a fleet made again under the name is another fleet: the old one's devices are not its owner's to revoke", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "boss"], []);
    await via(env, "/fleets/acme/delete", asDevice("owner"), {});
    await call(w, "/create", "boss", "admin");
    await call(w, "/owner-device", "", "admin", { deviceId: "boss" });
    // (The old one's tombstone is not consulted while a fleet of the name is there, and is gone when that one goes.)
    expect((await revoke(env, "acme", asDevice("boss"), { deviceId: "dev-a" })).status).toBe(404);
    expect(w.data.has("former")).toBe(false);
    expect(removed).toEqual([]);
  });

  test("a deleted fleet whose roster was signed takes the owner key's signature, too", async () => {
    const { w, chain } = await signedFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await via(env, "/fleets/acme/delete", asDevice("owner"), {})).status).toBe(200);
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a" })).status).toBe(401);
    const ts = Date.now();
    const sig = chain.owner.signBytes(revokeDeviceBytes("acme", "dev-a", ts));
    expect((await revoke(env, "acme", asDevice("owner"), { deviceId: "dev-a", ts, sig })).status).toBe(200);
    expect(removed).toEqual(["dev-a"]);
  });

  test("delete with the members named revokes every anonymous member but the owner's device, and says those it could not", async () => {
    const w = await openFleet(["owner", "dev-a", "dev-b", "laptop"]);
    const other = await openFleet(["boss", "dev-b"], "other");
    const { env, removed, kicked } = await gateway({ acme: w, other }, ["owner", "dev-a", "dev-b", "boss"], ["laptop"]);
    const res = await via(env, "/fleets/acme/delete", asDevice("owner"), { revoke: [{ deviceId: "dev-a" }, { deviceId: "dev-b" }, { deviceId: "laptop" }, { deviceId: "owner" }] });
    expect(res.status).toBe(200);
    const said = (await res.json()) as { deleted: string; revoked: string[]; refused?: Array<{ deviceId: string; error: string }> };
    expect(said.deleted).toBe("acme");
    expect(said.revoked).toEqual(["dev-a"]);
    // The device another fleet counts, and the named device, are refused with the reason; the owner's own is left alone, unsaid.
    expect(said.refused!.map((r) => r.deviceId).sort()).toEqual(["dev-b", "laptop"]);
    expect(removed).toEqual(["dev-a"]);
    expect(kicked).toEqual(["dev-a"]);
    expect((await via(env, "/fleets/other/me", asDevice("dev-b"), {}, "GET")).status).toBe(200);
    expect((await via(env, "/device/owner", asDevice("owner"), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    // And the fleet is gone all the same.
    expect((await call(w, "/exists", "", "admin", {}, "GET")).json.exists).toBe(false);
  });

  test("a name given to a delete that is no device of the fleet is refused, and the fleet is deleted all the same", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a", "stranger"], []);
    const res = await via(env, "/fleets/acme/delete", asDevice("owner"), { revoke: [{ deviceId: "stranger" }] });
    const said = (await res.json()) as { revoked: string[]; refused: Array<{ deviceId: string }> };
    expect(said.revoked).toEqual([]);
    expect(said.refused.map((r) => r.deviceId)).toEqual(["stranger"]);
    expect(removed).toEqual([]);
    expect((await call(w, "/exists", "", "admin", {}, "GET")).json.exists).toBe(false);
  });
});

describe("after a fleet's delete", () => {
  test("the members' registrations and tokens live, but they hold no right in any fleet", async () => {
    const w = await openFleet(["owner", "dev-a"]);
    const { env, removed } = await gateway({ acme: w }, ["owner", "dev-a"], []);
    expect((await via(env, "/fleets/acme/delete", asDevice("owner"), {})).status).toBe(200);
    // Still a device of the gateway: its token is good for its own tunnel.
    expect((await via(env, "/device/dev-a", asDevice("dev-a"), { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(200);
    expect(removed).toEqual([]);
    // But nothing of the fleet: no place, no lease, no role.
    expect((await via(env, "/fleets/acme/bootstrap", asDevice("dev-a"), { seals: true })).status).toBe(403);
    expect(w.data.has("members")).toBe(false);
    expect(w.data.has("lease")).toBe(false);
    const me = (await (await via(env, "/fleets/acme/me", asDevice("dev-a"), {}, "GET")).json()) as { status?: string };
    expect(me.status).toBe("none");
  });
});
