// The device of a machine that only calls a fleet never opens a tunnel, so the registry would collect it after a week of silence, and the
// machine would lose its way in without a word. A fleet tells the registry which devices are the devices of its callers; those are kept, and
// are collected as any anonymous device once no fleet says so.
import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";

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
const { RegistryDO } = await import("../src/registry-do");
const { verifierFor } = await import("../src/token-hash");

const PEPPER = "p".repeat(40);
const DAY = 24 * 60 * 60_000;
const ID = (n: number) => "anon-" + String(n).padStart(16, "0");

/** A registry whose anonymous devices were last seen `idleDays` ago (and made before that). */
async function registry(devices: number[], idleDays: number) {
  const now = Date.now();
  const records: Record<string, Record<string, unknown>> = {};
  const tokens: Record<string, string> = {};
  for (const n of devices) records[ID(n)] = { ref: String(n).padStart(24, "b"), createdAt: now - (idleDays + 1) * DAY, lastSeenAt: now - idleDays * DAY, long: true };
  for (const id of Object.keys(records)) tokens[id] = await verifierFor({ TOKEN_PEPPER: PEPPER } as never, "device", "CODE" + id);
  const data = new Map<string, unknown>(Object.entries({ device_tokens: tokens, anon_devices: records }));
  const storage = {
    async get<T>(key: string): Promise<T | undefined> {
      return structuredClone(data.get(key)) as T | undefined;
    },
    async put(key: string, value: unknown) {
      data.set(key, structuredClone(value));
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async list<T>(): Promise<Map<string, T>> {
      return new Map<string, T>();
    },
  };
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      ready = fn();
      return ready;
    },
  };
  const reg = new RegistryDO(ctx as never, { TOKEN_PEPPER: PEPPER } as never);
  await ready;
  const call = async (method: string, path: string) => (await (await reg.fetch(new Request("https://registry" + path, { method }))).json()) as Record<string, any>;
  /** The anonymous devices the registry still has (reading the map collects the idle ones). */
  const listed = async () => ((await call("GET", "/map")).anonymous as string[]).sort();
  return { call, listed, data };
}

afterEach(() => setSystemTime());

describe("an anonymous device that is a fleet's caller", () => {
  test("★ is not collected after a week idle, and is once no fleet says it is a caller", async () => {
    const { call, listed } = await registry([1, 2], 8);
    expect((await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=1")).kept).toBe(true);
    // the other one has been idle as long and is collected
    expect(await listed()).toEqual([ID(1)]);
    // a month on, still there
    setSystemTime(Date.now() + 30 * DAY);
    expect(await listed()).toEqual([ID(1)]);
    // the fleet takes the key out: the device is an idle anonymous device like any other
    expect((await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=0")).kept).toBe(false);
    expect(await listed()).toEqual([]);
  });

  test("is kept while any one of its fleets says so, and not by a fleet that is deleted", async () => {
    const { call, listed } = await registry([1], 8);
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=1");
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=beta&on=1");
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=0");
    expect(await listed()).toEqual([ID(1)]);
    await call("POST", "/fleet-remove?id=beta");
    expect(await listed()).toEqual([]);
  });

  test("the gateway reads which fleets keep which device (and a fleet that is deleted keeps none)", async () => {
    const { call } = await registry([1, 2], 1);
    expect((await call("GET", "/anon/kept")).kept).toEqual({});
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=1");
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=beta&on=1");
    expect((await call("GET", "/anon/kept")).kept).toEqual({ [ID(1)]: ["acme", "beta"] });
    await call("POST", "/fleet-remove?id=acme");
    expect((await call("GET", "/anon/kept")).kept).toEqual({ [ID(1)]: ["beta"] });
  });

  test("the keeping is saved with the device, and a device that is not anonymous or an id that is not one is no business of it", async () => {
    const { call, data } = await registry([1], 1);
    await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=acme&on=1");
    expect((data.get("anon_devices") as Record<string, { keptBy?: string[] }>)[ID(1)]!.keptBy).toEqual(["acme"]);
    expect((await call("POST", "/anon/keep?id=laptop&fleet=acme&on=1")).kept).toBe(false);
    const bad = await call("POST", "/anon/keep?id=" + ID(1) + "&fleet=Not%20A%20Fleet&on=1");
    expect(bad.error).toBeDefined();
  });
});
