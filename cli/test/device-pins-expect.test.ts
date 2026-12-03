// `connect --expect-key` and the replies a push requires to be signed: the pins file, the client, and the command.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs, type FlagValue } from "../src/args.ts";
import { CallerAuth, REPLY_SIG_HEADER } from "../src/caller-auth.ts";
import { CallSigner, keyIdOf, parseCallSig } from "../src/caller-key.ts";
import { DeviceReplyError, GatewayClient, RateLimitedError, parseRateLimit } from "../src/client.ts";
import { makeCtx } from "../src/context.ts";
import { checkDeviceKey, expectDeviceKey, expectedDeviceKey, forgetDeviceKey, pinnedDeviceKey, PinsFileError } from "../src/device-pins.ts";
import { devicesConnect } from "../src/devices.ts";
import { AuthError, CliError, UsageError } from "../src/errors.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const GW = "https://gw.test";
const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "prime-expect-"));
  dirs.push(d);
  return d;
};
const realFetch = globalThis.fetch;
let pins = "";
beforeEach(() => {
  pins = join(scratch(), "pins.json");
  process.env.PRIME_DEVICE_KEYS = pins;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.PRIME_DEVICE_KEYS;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const newAuth = (): CallerAuth => new CallerAuth({ mode: "warn", deviceId: "laptop", callersFile: join(scratch(), "c.json") });
const pubOf = (auth: CallerAuth): Buffer => Buffer.from(JSON.parse(JSON.stringify(auth.replySig({ nonce: "bm9uY2Vub25jZW5vbmNlMQ", raw: "x" }, "y"))).split(".")[1]!, "base64url");
const keyId = (auth: CallerAuth): string => keyIdOf(pubOf(auth));
const pinsOf = (): Record<string, string> => JSON.parse(readFileSync(pins, "utf8")) as Record<string, string>;

describe("the pins file: an expected key", () => {
  const a = newAuth();
  const b = newAuth();

  test("a key id named for an unpinned device is written as an entry no pin can have the name of", () => {
    expect(expectDeviceKey(GW, "anon-1", keyId(a), pins)).toEqual({ status: "set" });
    expect(pinsOf()).toEqual({ [`anon-1@${GW}#expect`]: keyId(a) });
    expect(expectedDeviceKey(GW, "anon-1", pins)).toBe(keyId(a));
    expect(pinnedDeviceKey(GW, "anon-1", pins)).toBeUndefined();
    // naming it again is the same
    expect(expectDeviceKey(GW, "anon-1", keyId(a), pins)).toEqual({ status: "set" });
  });

  test("the first key the device signs with is pinned only if it is the one named, and the name is used up", () => {
    expectDeviceKey(GW, "anon-1", keyId(a), pins);
    expect(checkDeviceKey(GW, "anon-1", pubOf(b), pins)).toBe("unexpected");
    expect(pinnedDeviceKey(GW, "anon-1", pins)).toBeUndefined();
    expect(expectedDeviceKey(GW, "anon-1", pins)).toBe(keyId(a));
    expect(checkDeviceKey(GW, "anon-1", pubOf(a), pins)).toBe("pinned");
    expect(pinnedDeviceKey(GW, "anon-1", pins)).toBe(pubOf(a).toString("base64"));
    expect(expectedDeviceKey(GW, "anon-1", pins)).toBeUndefined();
    expect(checkDeviceKey(GW, "anon-1", pubOf(a), pins)).toBe("same");
    expect(checkDeviceKey(GW, "anon-1", pubOf(b), pins)).toBe("changed");
  });

  test("a key already pinned: the same id is 'already pinned', another is key-mismatch, and neither writes anything", () => {
    checkDeviceKey(GW, "anon-1", pubOf(a), pins);
    const before = readFileSync(pins, "utf8");
    expect(expectDeviceKey(GW, "anon-1", keyId(a), pins)).toEqual({ status: "already-pinned" });
    expect(expectDeviceKey(GW, "anon-1", keyId(b), pins)).toEqual({ status: "key-mismatch", pinnedKeyId: keyId(a) });
    expect(readFileSync(pins, "utf8")).toBe(before);
  });

  test("it is for one device at one gateway", () => {
    expectDeviceKey(GW, "anon-1", keyId(a), pins);
    expect(checkDeviceKey(GW, "anon-2", pubOf(b), pins)).toBe("pinned");
    expect(checkDeviceKey("https://other.test", "anon-1", pubOf(b), pins)).toBe("pinned");
    expect(expectedDeviceKey(GW, "anon-1", pins)).toBe(keyId(a));
  });

  test("a key id that is not 22 characters of base64url is refused", () => {
    for (const bad of ["", "short", "x".repeat(21), "x".repeat(23), "x".repeat(21) + "=", "a/b+".repeat(5) + "cd"]) expect(() => expectDeviceKey(GW, "anon-1", bad, pins)).toThrow(PinsFileError);
    expect(existsSync(pins)).toBe(false);
  });

  test("forgetting a device forgets the key named for it too", () => {
    expectDeviceKey(GW, "anon-1", keyId(a), pins);
    expect(forgetDeviceKey(GW, "anon-1", pins)).toBe(true);
    expect(pinsOf()).toEqual({});
    expect(forgetDeviceKey(GW, "anon-1", pins)).toBe(false);
  });

  test("a damaged pins file is not replaced", () => {
    writeFileSync(pins, "{ not json");
    expect(() => expectDeviceKey(GW, "anon-1", keyId(a), pins)).toThrow(PinsFileError);
    expect(readFileSync(pins, "utf8")).toBe("{ not json");
  });
});

describe("prime devices connect --expect-key", () => {
  const key = keyId(newAuth());
  function ctxOf(flags: Record<string, FlagValue>) {
    const cfg = join(scratch(), "config.yaml");
    const parsed = parseArgs([], []);
    parsed.positionals = ["devices", "connect", "anon-1"];
    for (const [k, v] of Object.entries({ config: cfg, gateway: GW, "no-verify": true, ...flags })) parsed.flags.set(k, v);
    const out: string[] = [];
    const ctx = makeCtx(parsed);
    ctx.out = (t) => out.push(t);
    ctx.note = () => undefined;
    return { ctx, cfg, out };
  }

  test("names the key, saves the device, and says what it will do", async () => {
    const { ctx, cfg, out } = ctxOf({ "expect-key": key });
    await devicesConnect(ctx);
    expect(expectedDeviceKey(GW, "anon-1")).toBe(key);
    expect(existsSync(cfg)).toBe(true);
    expect(out.join("\n")).toContain(`only if its id is ${key}`);
  });

  test("a key that is pinned already: nothing to do, and it says so", async () => {
    const a = newAuth();
    checkDeviceKey(GW, "anon-1", pubOf(a));
    const { ctx, out } = ctxOf({ "expect-key": keyId(a) });
    await devicesConnect(ctx);
    expect(out.join("\n")).toContain("already pinned");
    expect(Object.keys(pinsOf())).toEqual([`anon-1@${GW}`]);
  });

  test("another key pinned is key-mismatch with the way out, and nothing is written (not the config, not the pins)", async () => {
    checkDeviceKey(GW, "anon-1", pubOf(newAuth()));
    const before = readFileSync(pins, "utf8");
    const { ctx, cfg } = ctxOf({ "expect-key": key });
    const err = await devicesConnect(ctx).then(() => undefined, (e: unknown) => e as CliError & { jsonFields?: { code: string } });
    expect(err).toBeInstanceOf(CliError);
    expect(err!.jsonFields).toEqual({ code: "key-mismatch" });
    expect(err!.hint).toMatch(/prime devices callers --device anon-1 --forget/);
    expect(readFileSync(pins, "utf8")).toBe(before);
    expect(existsSync(cfg)).toBe(false);
  });

  test("a key id that is not one is a usage error, and nothing is written", async () => {
    const { ctx, cfg } = ctxOf({ "expect-key": "nope" });
    await expect(devicesConnect(ctx)).rejects.toBeInstanceOf(UsageError);
    expect(existsSync(cfg)).toBe(false);
    expect(existsSync(pins)).toBe(false);
  });

  test("without --expect-key it is what it was: no pins file is touched", async () => {
    const { ctx, cfg } = ctxOf({});
    await devicesConnect(ctx);
    expect(existsSync(cfg)).toBe(true);
    expect(existsSync(pins)).toBe(false);
  });
});

describe("a reply a push requires to be signed", () => {
  const target = { deviceId: "anon-1", gateway: GW, timeoutMs: 5000 };
  const text = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { v: 1 } } });
  const refusal = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32003, message: "push-off", data: { reason: "no-push-root" } } });

  type Mode = "honest" | "tamper" | "strip" | "garbage" | "refusal-unsigned";
  function device(auth: CallerAuth, mode: Mode = "honest"): void {
    globalThis.fetch = (async (_u: string | URL, init?: RequestInit) => {
      const nonce = parseCallSig((init?.headers as Record<string, string>)["x-prime-call-sig"] ?? "")?.nonce ?? "bm9uY2Vub25jZW5vbmNlMQ";
      const body = mode === "refusal-unsigned" ? refusal : text;
      if (mode === "strip" || mode === "refusal-unsigned") return new Response(body);
      const sig = auth.replySig({ nonce, raw: init?.body as string }, body)!;
      if (mode === "garbage") return new Response(body, { headers: { [REPLY_SIG_HEADER]: sig.replace(/.$/, "A").replace(/^v2\.[^.]*/, "v2.AAAA") } });
      return new Response(mode === "tamper" ? body.replace("v", "w") : body, { headers: { [REPLY_SIG_HEADER]: sig } });
    }) as unknown as typeof fetch;
  }
  const client = (notices: string[]): GatewayClient => new GatewayClient(target, { signer: new CallSigner({ path: join(scratch(), "k.pem") }), notice: (x) => notices.push(x) });
  const strict = (c: GatewayClient) => c.callToolDetailed("prime.push", { v: 1 }, { handshake: "never", requireSignedReply: true });
  const reason = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(DeviceReplyError);
      return (err as DeviceReplyError).reason;
    }
    return "accepted";
  };

  test("a good reply is accepted, its key is returned and pinned, and the first pin is said with how to compare it", async () => {
    const a = newAuth();
    device(a);
    const notices: string[] = [];
    const r = await strict(client(notices));
    expect(r.replyKey!.equals(pubOf(a))).toBe(true);
    expect(pinnedDeviceKey(GW, "anon-1")).toBe(pubOf(a).toString("base64"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`pinned ${keyId(a)} for anon-1`);
    expect(notices[0]).toContain("prime devices callers --space <name>");
    // the next one says nothing
    await strict(client(notices));
    expect(notices).toHaveLength(1);
  });

  test("an unsigned reply and a badly signed one are refused on a device that is not pinned yet, and nothing is pinned", async () => {
    for (const mode of ["strip", "tamper", "garbage"] as const) {
      device(newAuth(), mode);
      const got = await reason(strict(client([])));
      expect(got).toBe(mode === "strip" ? "unsigned" : "bad-signature");
      expect(existsSync(pins)).toBe(false);
    }
  });

  test("a refusal of the device that is not signed is refused as well", async () => {
    device(newAuth(), "refusal-unsigned");
    expect(await reason(strict(client([])))).toBe("unsigned");
  });

  test("without the option an unpinned device's bad signature is still only a warning (nothing else changed)", async () => {
    device(newAuth(), "tamper");
    const notices: string[] = [];
    const r = await client(notices).callToolDetailed("prime.push", { v: 1 }, { handshake: "never" });
    expect(r.replyKey).toBeUndefined();
    expect(notices.join("")).toMatch(/does not match/);
  });

  test("a different key from the pinned one is key-changed, every time", async () => {
    const a = newAuth();
    device(a);
    await strict(client([]));
    device(newAuth());
    expect(await reason(strict(client([])))).toBe("key-changed");
    expect(await reason(strict(client([])))).toBe("key-changed");
    device(a);
    expect((await strict(client([]))).replyKey!.equals(pubOf(a))).toBe(true);
  });

  test("a key named with --expect-key is the only one pinned, the first time", async () => {
    const a = newAuth();
    expectDeviceKey(GW, "anon-1", keyId(a));
    device(newAuth());
    expect(await reason(strict(client([])))).toBe("key-unexpected");
    expect(pinnedDeviceKey(GW, "anon-1")).toBeUndefined();
    device(a);
    const notices: string[] = [];
    expect((await strict(client(notices))).replyKey!.equals(pubOf(a))).toBe(true);
    expect(pinnedDeviceKey(GW, "anon-1")).toBe(pubOf(a).toString("base64"));
    expect(expectedDeviceKey(GW, "anon-1")).toBeUndefined();
  });

  test("a pins file that cannot be read fails closed (a push is not made on a first use that cannot be recorded)", async () => {
    writeFileSync(pins, "{ not json");
    device(newAuth());
    expect(await reason(strict(client([])))).toBe("pins-unreadable");
    // for any other call it is still a warning
    const notices: string[] = [];
    await client(notices).callToolDetailed("prime.push", { v: 1 }, { handshake: "never" });
    expect(notices.join("")).toMatch(/cannot check the keys pinned/);
  });

  test("a key that cannot be pinned (the pins cannot be written) is refused, and nothing is accepted on trust", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const locked = join(scratch(), "locked");
    mkdirSync(locked);
    process.env.PRIME_DEVICE_KEYS = join(locked, "sub", "pins.json");
    chmodSync(locked, 0o500);
    try {
      device(newAuth());
      expect(await reason(strict(client([])))).toBe("pins-unreadable");
      // without the option it is a warning, as it was
      const notices: string[] = [];
      await client(notices).callToolDetailed("prime.push", { v: 1 }, { handshake: "never" });
      expect(notices.join("")).toMatch(/cannot pin the key/);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("a call that was not signed has no reply to check: refused", async () => {
    device(newAuth());
    const unsigned = new GatewayClient(target, { notice: () => undefined });
    expect(await reason(unsigned.callToolDetailed("prime.push", { v: 1 }, { handshake: "never", requireSignedReply: true }))).toBe("call-unsigned");
  });

  test("a fleet's replies are not checked as a device's", async () => {
    device(newAuth());
    const c = new GatewayClient({ ...target, fleet: "acme" }, { signer: new CallSigner({ path: join(scratch(), "k.pem") }), notice: () => undefined });
    expect(await reason(c.callToolDetailed("prime.push", { v: 1 }, { handshake: "never", requireSignedReply: true }))).toBe("unsigned");
  });
});

describe("a 429 the caller asked to be told of", () => {
  const target = { deviceId: "anon-1", gateway: GW, timeoutMs: 5000 };
  const limited = (): Response =>
    new Response(JSON.stringify({ error: "rate limited", hint: "anonymous devices allow 30 requests per 60s; register the device for more" }), { status: 429, headers: { "retry-after": "60" } });

  test("is thrown once, with what the gateway said about its limit, and the call is not made again", async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return limited();
    }) as unknown as typeof fetch;
    const err = await new GatewayClient(target, { signer: new CallSigner({ path: join(scratch(), "k.pem") }) }).callToolDetailed("prime.push", {}, { handshake: "never", rateLimit: "throw" }).catch((e: unknown) => e as RateLimitedError);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err).toMatchObject({ retryAfterMs: 60_000, max: 30, windowMs: 60_000 });
    expect(n).toBe(1);
  });

  test("without the option it is retried as it was", async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      n++;
      return n < 3 ? limited() : new Response('{"jsonrpc":"2.0","id":1,"result":{}}');
    }) as unknown as typeof fetch;
    await new GatewayClient(target).callToolDetailed("prime.push", {}, { handshake: "never" });
    expect(n).toBe(3);
  });

  test("what a 429 says is read as far as it goes", () => {
    expect(parseRateLimit("60", "anonymous devices allow 30 requests per 60s")).toEqual({ retryAfterMs: 60_000, max: 30, windowMs: 60_000 });
    expect(parseRateLimit(null, "anonymous devices allow 10 requests per 20s")).toEqual({ retryAfterMs: 20_000, max: 10, windowMs: 20_000 });
    expect(parseRateLimit(null, "slow down")).toEqual({ retryAfterMs: 60_000 });
    expect(parseRateLimit("99999", "")).toEqual({ retryAfterMs: 15 * 60_000 });
    expect(parseRateLimit("soon", "")).toEqual({ retryAfterMs: 60_000 });
  });
});

describe("prime devices connect: a token that is not stored", () => {
  function ctxOf(flags: Record<string, FlagValue>) {
    const cfg = join(scratch(), "config.yaml");
    const parsed = parseArgs([], []);
    parsed.positionals = ["devices", "connect", "anon-1"];
    for (const [k, v] of Object.entries({ config: cfg, gateway: GW, ...flags })) parsed.flags.set(k, v);
    const out: string[] = [];
    const ctx = makeCtx(parsed);
    ctx.out = (t) => out.push(t);
    ctx.note = () => undefined;
    return { ctx, out, cfg: (flags.config as string | undefined) ?? cfg };
  }
  const gatewayAnswers = (status: number): void => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: status === 401 ? "unauthorized" : "device offline" }), { status })) as unknown as typeof fetch;
  };
  const savedEnv = process.env.PRIME_DEVICE_TOKEN;
  beforeEach(() => {
    delete process.env.PRIME_DEVICE_TOKEN;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.PRIME_DEVICE_TOKEN;
    else process.env.PRIME_DEVICE_TOKEN = savedEnv;
    process.exitCode = 0;
  });

  test("no token and the gateway says unauthorized: connect fails with what to do (the entry is still saved)", async () => {
    gatewayAnswers(401);
    const { ctx, out } = ctxOf({});
    const err = await devicesConnect(ctx).then(() => undefined, (e: unknown) => e as AuthError);
    expect(err).toBeInstanceOf(AuthError);
    expect(err!.exitCode).not.toBe(0);
    expect(err!.message).toContain("no device token is stored for anon-1");
    expect(err!.hint).toContain("prime devices connect anon-1 --token <code>");
    expect(out.join("\n")).toContain("not set");
    expect(JSON.stringify(readFileSync(ctx.configPath, "utf8"))).toContain("anon-1");
  });

  test("an empty --token or --gateway-token is a usage error, and nothing is changed (a stored token is not replaced)", async () => {
    gatewayAnswers(200);
    const { ctx, cfg } = ctxOf({ token: "good" });
    await devicesConnect(ctx);
    for (const name of ["token", "gateway-token"]) {
      const again = ctxOf({ [name]: "", config: cfg });
      const err = await devicesConnect(again.ctx).then(() => undefined, (e: unknown) => e as UsageError);
      expect(err).toBeInstanceOf(UsageError);
      expect(err!.message).toBe(`--${name} needs a value`);
    }
    expect(readFileSync(cfg, "utf8")).toContain("good");
    // without the flag the stored token is kept
    await devicesConnect(ctxOf({ config: cfg }).ctx);
    expect(readFileSync(cfg, "utf8")).toContain("good");
  });

  test("--json: the failure is the standard error (code token-missing) and the entry is saved; nothing is printed as a success", async () => {
    gatewayAnswers(401);
    const { ctx, cfg } = ctxOf({});
    ctx.json = true;
    const lines: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stdout.write;
    let err: (AuthError & { jsonFields?: { code: string } }) | undefined;
    try {
      await devicesConnect(ctx);
    } catch (e) {
      err = e as typeof err;
    } finally {
      process.stdout.write = write;
    }
    expect(err).toBeInstanceOf(AuthError);
    expect(err!.exitCode).not.toBe(0);
    expect(err!.jsonFields).toEqual({ code: "token-missing" });
    expect(lines.join("")).toBe("");
    expect(readFileSync(cfg, "utf8")).toContain("anon-1");
  });

  test("a token that the probe sent is not missing: one from the environment, or from the defaults, with a 401 is as before (exit 0)", async () => {
    gatewayAnswers(401);
    process.env.PRIME_DEVICE_TOKEN = "from-env";
    await devicesConnect(ctxOf({}).ctx);
    delete process.env.PRIME_DEVICE_TOKEN;
    const { ctx, cfg } = ctxOf({ token: "dflt", "set-default": true });
    await devicesConnect(ctx);
    // a second device, with no token of its own: the default one is sent
    const other = ctxOf({ config: cfg });
    other.ctx.parsed.positionals = ["devices", "connect", "anon-2"];
    await devicesConnect(other.ctx);
  });

  test("a stored token that the gateway refuses, a device that is offline, and --no-verify are as they were: exit 0", async () => {
    gatewayAnswers(401);
    await devicesConnect(ctxOf({ token: "wrong" }).ctx);
    gatewayAnswers(503);
    await devicesConnect(ctxOf({}).ctx);
    gatewayAnswers(401);
    await devicesConnect(ctxOf({ "no-verify": true }).ctx);
  });
});
