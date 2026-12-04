// The registry's part of mail: which alias is whose, never given out twice, and what a removed or renamed device leaves behind.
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
const { RegistryDO } = await import("../src/registry-do");
const { fakeCtx } = await import("./mail-fakes");

const PEPPER = "mail-registry-test-pepper-0123456789abcdef";

interface Purge {
  name: string;
  alias: string | null;
}

async function registry(vars: Record<string, string> = {}, kv: Record<string, unknown> = {}) {
  const fake = fakeCtx();
  for (const [k, v] of Object.entries(kv)) fake.state.kv.set(k, structuredClone(v));
  const purges: Purge[] = [];
  const env = {
    TOKEN_PEPPER: PEPPER,
    ...vars,
    MAILBOX: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (url: string, init?: RequestInit) => {
          purges.push({ name, alias: new Headers(init?.headers).get("x-mail-alias") });
          return new Response("{}");
        },
      }),
    },
  };
  const reg = new RegistryDO(fake.ctx as never, env as never);
  await (fake.ctx as { ready(): Promise<void> }).ready();
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await reg.fetch(
      new Request("https://registry" + path, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, any>) : {} };
  };
  const register = (deviceId: string, token = "t-" + deviceId, replaces?: string) => call("POST", "/upsert", { deviceId, token, replaces });
  return { reg, call, register, purges, fake, settle: () => (fake.ctx as { settle(): Promise<void> }).settle() };
}

const provision = (r: Awaited<ReturnType<typeof registry>>, deviceId: string) => r.call("POST", "/mail/provision", { deviceId });

describe("provision", () => {
  test("a registered device gets an alias, the same one every time", async () => {
    const r = await registry();
    await r.register("acme-box");
    const first = await provision(r, "acme-box");
    expect(first.status).toBe(200);
    expect(first.json.alias).toMatch(/^[a-z2-7]{10}$/);
    expect((await provision(r, "acme-box")).json.alias).toBe(first.json.alias);
  });
  test("two devices get two aliases", async () => {
    const r = await registry();
    await r.register("acme-a");
    await r.register("acme-b");
    expect((await provision(r, "acme-a")).json.alias).not.toBe((await provision(r, "acme-b")).json.alias);
  });
  test("an unknown device is 404", async () => {
    const r = await registry();
    expect((await provision(r, "acme-ghost")).status).toBe(404);
    expect((await r.call("POST", "/mail/provision", { deviceId: "../x" })).status).toBe(404);
    expect((await r.call("POST", "/mail/provision", {})).status).toBe(404);
  });
  test("an anonymous device is refused", async () => {
    const r = await registry();
    const created = await r.call("POST", "/anon/create", { ip: "203.0.113.5" });
    expect(created.status).toBe(201);
    const id = created.json.deviceId as string;
    expect(id).toMatch(/^anon-/);
    const res = await provision(r, id);
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("mail-anonymous");
  });
  test("a virtual device is refused", async () => {
    const r = await registry({ VIRTUAL_DEVICE_IDS: "cloud", VIRTUAL_DEVICE_TOKENS: JSON.stringify({ cloud: "virtual-token" }) });
    expect((await provision(r, "cloud")).status).toBe(409);
  });
  test("without a pepper or an alias key nothing can be derived", async () => {
    const r = await registry({ TOKEN_PEPPER: "" });
    // a token cannot be stored without the pepper either, so seed the map directly
    r.fake.state.kv.set("device_tokens", { "acme-box": "h1:" + "A".repeat(43) });
    const again = new RegistryDO(r.fake.ctx as never, { TOKEN_PEPPER: "" } as never);
    await (r.fake.ctx as { ready(): Promise<void> }).ready();
    const res = await again.fetch(new Request("https://registry/mail/provision", { method: "POST", body: JSON.stringify({ deviceId: "acme-box" }) }));
    expect(res.status).toBe(503);
  });
  test("MAIL_ALIAS_KEY gives other aliases than the pepper does", async () => {
    const a = await registry();
    const b = await registry({ MAIL_ALIAS_KEY: "an-alias-key-of-its-own-0123456789" });
    await a.register("acme-box");
    await b.register("acme-box");
    expect((await provision(a, "acme-box")).json.alias).not.toBe((await provision(b, "acme-box")).json.alias);
  });
  test("a taken candidate moves on to the next one", async () => {
    // A second device that would derive the same alias is simulated by seeding the first device's alias as another's.
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    const other = await registry({}, { device_tokens: {}, "mail-aliases": { [alias]: "acme-someone-else" } });
    await other.register("acme-box");
    const moved = (await provision(other, "acme-box")).json.alias as string;
    expect(moved).not.toBe(alias);
  });
});

describe("provision, run twice at once", () => {
  test("two first requests for one device get one alias, and the box has one address", async () => {
    const r = await registry();
    await r.register("acme-box");
    const answers = await Promise.all([provision(r, "acme-box"), provision(r, "acme-box"), provision(r, "acme-box")]);
    expect(new Set(answers.map((a) => a.json.alias)).size).toBe(1);
    expect((await r.call("GET", "/mail/aliases")).json.aliases).toEqual([answers[0]!.json.alias]);
  });
  test("a removal that runs while the alias is being derived leaves no alias behind", async () => {
    const r = await registry();
    await r.register("acme-box");
    const [a, removed] = await Promise.all([provision(r, "acme-box"), r.call("POST", "/remove", { deviceId: "acme-box" })]);
    expect(removed.status).toBe(200);
    // either the alias was made first (and is then retired) or the device was gone before it was: nothing is held either way
    expect([200, 404]).toContain(a.status);
    expect((await r.call("GET", "/mail/aliases")).json.aliases).toEqual([]);
  });
});

describe("resolve", () => {
  test("ok, unknown, disabled and retired", async () => {
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    expect((await r.call("GET", "/mail/resolve?alias=" + alias)).json).toEqual({ deviceId: "acme-box", state: "ok" });
    expect((await r.call("GET", "/mail/resolve?alias=abcdefghij")).status).toBe(404);
    expect((await r.call("GET", "/mail/resolve?alias=abcdefghij")).json.state).toBe("unknown");
    expect((await r.call("GET", "/mail/resolve")).status).toBe(404);

    await r.call("POST", "/setstate", { deviceId: "acme-box", disabled: true });
    const disabled = await r.call("GET", "/mail/resolve?alias=" + alias);
    expect(disabled.json.state).toBe("disabled");

    await r.call("POST", "/remove", { deviceId: "acme-box" });
    const retired = await r.call("GET", "/mail/resolve?alias=" + alias);
    expect(retired.status).toBe(404);
    expect(retired.json.state).toBe("retired");
  });
});

describe("removal", () => {
  test("retires the alias and purges the mailbox", async () => {
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    await r.call("POST", "/remove", { deviceId: "acme-box" });
    await r.settle();
    expect(r.purges).toEqual([{ name: alias, alias }]);
    expect((await r.call("GET", "/mail/aliases")).json.aliases).toEqual([]);
  });
  test("a device that never had a box purges nothing", async () => {
    const r = await registry();
    await r.register("acme-box");
    await r.call("POST", "/remove", { deviceId: "acme-box" });
    await r.settle();
    expect(r.purges).toEqual([]);
  });
  test("the same id registered again gets a different alias: a retired one is never reused", async () => {
    const r = await registry();
    await r.register("acme-box");
    const before = (await provision(r, "acme-box")).json.alias as string;
    await r.call("POST", "/remove", { deviceId: "acme-box" });
    await r.register("acme-box");
    const after = (await provision(r, "acme-box")).json.alias as string;
    expect(after).not.toBe(before);
    // and it stays different through another round
    await r.call("POST", "/remove", { deviceId: "acme-box" });
    await r.register("acme-box");
    const third = (await provision(r, "acme-box")).json.alias as string;
    expect(new Set([before, after, third]).size).toBe(3);
  });
  test("a failing purge does not fail the removal, and is logged by alias alone", async () => {
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    (r.reg as unknown as { env: { MAILBOX: { get(): unknown } } }).env.MAILBOX.get = () => ({ fetch: async () => Promise.reject(new Error("down at secret-host")) });
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      const res = await r.call("POST", "/remove", { deviceId: "acme-box" });
      expect(res.status).toBe(200);
      await r.settle();
    } finally {
      console.error = orig;
    }
    expect(logged).toEqual(["mail purge failed " + JSON.stringify({ alias })]);
  });
  test("a purge the mailbox answers with an error is logged too", async () => {
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    (r.reg as unknown as { env: { MAILBOX: { get(): unknown } } }).env.MAILBOX.get = () => ({ fetch: async () => new Response("{}", { status: 500 }) });
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      await r.call("POST", "/remove", { deviceId: "acme-box" });
      await r.settle();
    } finally {
      console.error = orig;
    }
    expect(logged).toEqual(["mail purge failed " + JSON.stringify({ alias, status: 500 })]);
  });
});

describe("rename", () => {
  test("the mailbox follows the device", async () => {
    const r = await registry();
    await r.register("acme-old");
    const alias = (await provision(r, "acme-old")).json.alias as string;
    const renamed = await r.call("POST", "/upsert", { deviceId: "acme-new", replaces: "acme-old" });
    expect(renamed.status).toBe(200);
    expect((await r.call("GET", "/mail/resolve?alias=" + alias)).json).toEqual({ deviceId: "acme-new", state: "ok" });
    expect((await provision(r, "acme-new")).json.alias).toBe(alias);
    await r.settle();
    expect(r.purges).toEqual([]);
  });
  test("a device that the new id replaces loses its own box", async () => {
    const r = await registry();
    await r.register("acme-old");
    await r.register("acme-new");
    const oldAlias = (await provision(r, "acme-old")).json.alias as string;
    const newAlias = (await provision(r, "acme-new")).json.alias as string;
    await r.call("POST", "/upsert", { deviceId: "acme-new", replaces: "acme-old" });
    await r.settle();
    expect((await provision(r, "acme-new")).json.alias).toBe(oldAlias);
    expect((await r.call("GET", "/mail/resolve?alias=" + newAlias)).json.state).toBe("retired");
    expect(r.purges.map((p) => p.alias)).toEqual([newAlias]);
  });
});

describe("persistence", () => {
  test("aliases, retired aliases and the send day survive a restart", async () => {
    const r = await registry();
    await r.register("acme-box");
    const alias = (await provision(r, "acme-box")).json.alias as string;
    await r.call("POST", "/mail/send-admit", { n: 2 });
    await r.register("acme-gone");
    const gone = (await provision(r, "acme-gone")).json.alias as string;
    await r.call("POST", "/remove", { deviceId: "acme-gone" });
    const kv = Object.fromEntries(r.fake.state.kv);
    const again = await registry({}, kv);
    expect((await again.call("GET", "/mail/resolve?alias=" + alias)).json.state).toBe("ok");
    expect((await again.call("GET", "/mail/resolve?alias=" + gone)).json.state).toBe("retired");
    expect((await again.call("POST", "/mail/send-admit", { n: 1 })).json.remainingToday).toBe(97);
  });
});

describe("global send allowance", () => {
  test("counts recipients, refuses past the cap, and says when to come back", async () => {
    const r = await registry({ MAIL_SEND_GLOBAL_PER_DAY: "5" });
    expect((await r.call("POST", "/mail/send-admit", { n: 3 })).json).toEqual({ ok: true, remainingToday: 2 });
    const over = await r.call("POST", "/mail/send-admit", { n: 3 });
    expect(over.status).toBe(429);
    expect(over.json.error).toBe("send-limit-global");
    expect(over.json.retry_after).toBeGreaterThan(0);
    expect(over.json.retry_after).toBeLessThanOrEqual(86400);
    // the refused ask took nothing
    expect((await r.call("POST", "/mail/send-admit", { n: 2 })).json.remainingToday).toBe(0);
  });
  test("a negative n gives recipients back, and never below zero", async () => {
    const r = await registry({ MAIL_SEND_GLOBAL_PER_DAY: "5" });
    await r.call("POST", "/mail/send-admit", { n: 4 });
    expect((await r.call("POST", "/mail/send-admit", { n: -2 })).json.remainingToday).toBe(3);
    expect((await r.call("POST", "/mail/send-admit", { n: -50 })).json.remainingToday).toBe(5);
  });
  test("0 turns the cap off", async () => {
    const r = await registry({ MAIL_SEND_GLOBAL_PER_DAY: "0" });
    expect((await r.call("POST", "/mail/send-admit", { n: 100 })).json.ok).toBe(true);
  });
  test("a new day starts at zero", async () => {
    const r = await registry({ MAIL_SEND_GLOBAL_PER_DAY: "5" }, { "mail-send-day": { day: "2000-01-01", count: 5 } });
    expect((await r.call("POST", "/mail/send-admit", { n: 5 })).json.ok).toBe(true);
  });
  test("a bad n is 400", async () => {
    const r = await registry();
    for (const n of [0, 1.5, "x", 1000, undefined]) expect((await r.call("POST", "/mail/send-admit", { n })).status).toBe(400);
  });
});
