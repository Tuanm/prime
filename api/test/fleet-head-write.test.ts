// A head write that the store throws on is not a refusal: the publisher is told to ask what the head is (a 5xx), not that it was refused (a 409,
// which is final), because the write may have landed.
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
  const bucket = {
    failHeadWrite: false,
    async get(key: string) {
      const o = objects.get(key);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(key: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      if (key.endsWith("/head") && bucket.failHeadWrite) throw new Error("R2 PUT failed: internal error");
      const cur = objects.get(key);
      if (opts?.onlyIf?.etagMatches !== undefined && cur?.etag !== opts.onlyIf.etagMatches) return null;
      if (opts?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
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
    getWebSockets: () => [{ send() {}, close() {} }],
  };
  return { fleet: new FleetDO(state as never, { BUCKET: bucket, REGISTRY: registry } as never), bucket, objects };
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
