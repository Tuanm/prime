// A head write that the store throws on is not a refusal: the publisher is told to ask what the head is (a 5xx), not that it was refused (a 409,
// which is final), because the write may have landed. And if it did, the objects the head names must not be deleted as those of a refused publish.
import { describe, expect, mock, test } from "bun:test";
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

const KEY = "A".repeat(43) + "=";

function world() {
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
  const deleted: string[] = [];
  const bucket = {
    failHeadWrite: false,
    /** The write reaches the store, and the store then fails: the answer is lost, the head is changed. */
    landThenFail: false,
    deleted,
    async get(key: string) {
      const o = objects.get(key);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(key: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      if (key.endsWith("/head") && bucket.landThenFail) {
        objects.set(key, { body, etag: "landed" });
        throw new Error("R2 PUT failed: internal error");
      }
      if (key.endsWith("/head") && bucket.failHeadWrite) throw new Error("R2 PUT failed: internal error");
      const cur = objects.get(key);
      if (opts?.onlyIf?.etagMatches !== undefined && cur?.etag !== opts.onlyIf.etagMatches) return null;
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
      objects.set(key, { body, etag: "e" + objects.size });
      return { etag: "e" };
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        deleted.push(k);
        objects.delete(k);
      }
    },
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
  const env = { BUCKET: bucket, REGISTRY: registry } as never;
  return { fleet: new FleetDO(state as never, env as never), bucket, objects, env };
}

async function call(w: ReturnType<typeof world>, path: string, device: string, caller: "admin" | "device", body: Record<string, unknown> = {}) {
  const headers = new Headers({ "content-type": "application/json", "x-prime-caller": caller, "x-prime-fleet": "acme" });
  if (device) headers.set("x-prime-device", device);
  const res = await w.fleet.fetch(new Request("https://fleet" + path, { method: "POST", headers, body: JSON.stringify({ pubkey: KEY, ...body }) }));
  return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, any> };
}

async function leader() {
  const w = world();
  await call(w, "/create", "owner", "admin");
  const invite = await call(w, "/invite", "owner", "admin");
  await call(w, "/join", "m1", "device", { code: invite.json.code });
  await call(w, "/approve", "operator", "admin", { deviceId: "m1" });
  expect((await call(w, "/bootstrap", "m1", "device", { seals: true })).json.role).toBe("primary");
  return w;
}

const advance = (w: ReturnType<typeof world>, seq: number) =>
  call(w, "/head/advance", "m1", "device", { expectedSeq: seq - 1, manifestKey: "fleets/acme/manifests/" + "a".repeat(64), manifestHash: "a".repeat(64), packKey: "", meta: { sealed: true } });

describe("a head write the store fails on", () => {
  test("is a 503 head-write-failed with retry-after, not a 409, and the head did not move", async () => {
    const w = await leader();
    w.bucket.failHeadWrite = true;
    const res = await advance(w, 1);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.json).toMatchObject({ code: "head-write-failed" });
    expect(w.objects.size).toBe(0);
  });

  test("a publish after the store is back is taken, so the 5xx was a retry and not a fence", async () => {
    const w = await leader();
    w.bucket.failHeadWrite = true;
    expect((await advance(w, 1)).status).toBe(503);
    w.bucket.failHeadWrite = false;
    expect((await advance(w, 1)).status).toBe(200);
  });

  test("a publish that lost the race is still a 409: that one is the object's no", async () => {
    const w = await leader();
    expect((await advance(w, 1)).status).toBe(200);
    expect((await advance(w, 1)).status).toBe(409);
  });
});

const MANIFEST_KEY = "fleets/acme/manifests/" + "a".repeat(64);

describe("a head write that landed and then threw", () => {
  test("the objects the head now names are not offered for deletion to a member that asks about them", async () => {
    const w = await leader();
    w.bucket.landThenFail = true;
    expect((await advance(w, 1)).status).toBe(503);
    const head = JSON.parse(w.objects.get([...w.objects.keys()].find((k) => k.endsWith("/head"))!)!.body);
    expect(head.manifestKey).toBe(MANIFEST_KEY);
    const asked = await call(w, "/unreferenced", "m1", "device", { keys: [MANIFEST_KEY, "fleets/acme/manifests/" + "b".repeat(64)] });
    // The head's own is kept; one nothing names is still offered.
    expect(asked.json.keys).toEqual(["fleets/acme/manifests/" + "b".repeat(64)]);
  });

  test("a member is told nothing to delete when the head cannot be read, rather than a guess", async () => {
    const w = await leader();
    const realGet = w.bucket.get;
    w.bucket.get = async () => {
      throw new Error("R2 is down");
    };
    const asked = await call(w, "/unreferenced", "m1", "device", { keys: [MANIFEST_KEY] });
    w.bucket.get = realGet;
    expect(asked.status).toBe(503);
    expect(asked.json.keys).toBeUndefined();
  });

  /** The Worker's snapshot route in front of the object, as a member's publish comes in. */
  async function publishThroughWorker(w: Awaited<ReturnType<typeof leader>>, pack: string) {
    const manifest = new TextEncoder().encode(JSON.stringify({ seq: 1, full: true }));
    const frame = new Uint8Array(4 + manifest.length + pack.length);
    new DataView(frame.buffer).setUint32(0, manifest.length);
    frame.set(manifest, 4);
    frame.set(new TextEncoder().encode(pack), 4 + manifest.length);
    const url = new URL("https://gateway/fleets/acme/snapshot");
    const env = { ...(w.env as object), FLEET: { idFromName: (n: string) => n, get: () => ({ fetch: (i: Request | string, init?: RequestInit) => w.fleet.fetch(typeof i === "string" ? new Request(i, init) : i) }) } } as never;
    const res = await handleFleetRoutes({
      request: new Request(url, { method: "POST", headers: { "x-prime-device": "m1", "x-device-token": "t", "content-length": String(frame.length) }, body: frame }),
      env,
      url,
      cfg: {} as never,
      authorizeDevice: async () => ({ ok: true as const }),
      unauthorized: () => new Response(null, { status: 401 }),
    });
    return res!;
  }
  const stored = (w: Awaited<ReturnType<typeof leader>>) => [...w.objects.keys()].filter((k) => /\/(packs|manifests)\//.test(k));

  test("the publish route does not delete what it stored: the manifest and the pack survive, and the answer is the 503 to retry", async () => {
    const w = await leader();
    w.bucket.landThenFail = true;
    const res = await publishThroughWorker(w, "the pack");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toMatchObject({ ok: false, code: "head-write-failed" });
    expect(w.bucket.deleted).toEqual([]);
    const kept = stored(w);
    expect(kept.filter((k) => k.includes("/packs/"))).toHaveLength(1);
    expect(kept.filter((k) => k.includes("/manifests/"))).toHaveLength(1);
    const head = JSON.parse(w.objects.get([...w.objects.keys()].find((k) => k.endsWith("/head"))!)!.body);
    expect(w.objects.has(head.manifestKey)).toBe(true);
  });

  test("a store that failed before the head changed leaves nothing to delete either, and the publish can be sent again", async () => {
    const w = await leader();
    w.bucket.failHeadWrite = true;
    expect((await publishThroughWorker(w, "the pack")).status).toBe(503);
    expect(w.bucket.deleted).toEqual([]);
    w.bucket.failHeadWrite = false;
    expect((await publishThroughWorker(w, "the pack")).status).toBe(200);
    expect(stored(w)).toHaveLength(2);
  });

  test("a publish that the object refuses (a 409) still has what it stored taken away, and what the head names stays", async () => {
    const w = await leader();
    expect((await publishThroughWorker(w, "the first pack")).status).toBe(200);
    const before = stored(w);
    const refused = await publishThroughWorker(w, "another pack");
    expect(refused.status).toBe(409);
    expect(w.bucket.deleted).toHaveLength(2);
    expect(stored(w)).toEqual(before);
  });
});
