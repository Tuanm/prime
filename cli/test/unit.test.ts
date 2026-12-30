// Offline unit tests: no gateway, no network. Run: bun test/unit.test.ts
//
// Covers the parts that are pure logic and therefore cheap to pin down:
// config round-trips, secret permissions, label resolution, argument parsing,
// target precedence, and tool-result rendering.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { parseArgs, flag } from "../src/args.ts";
import { GatewayClient, MAX_ATTEMPTS, backoffFor, isSafeToRetry } from "../src/client.ts";
import { pool } from "../src/pool.ts";
import { compareVersions, isValidVersion, versionProblem } from "../src/version.ts";
import { expiryParams, formatBytes, formatExpiry, parseContentDispositionName, resolveFilesTarget } from "../src/files.ts";
import { defaultImage, entrypointScript, fleetSpaceNames, isPodmanCgroupFailure, newSpaceId, parseAppleStats, parseHumanBytes, parsePodmanStats, parseSpaceMode, parseTopProcesses, redactSecrets, requireSpace, spaceEnterArgs } from "../src/spaces.ts";
import { parseOtpAuth, totpAt } from "../src/vaults.ts";
import { apiBase, assetNameFor, currentInstall, repoSlug, withFileRetry, parseChecksums, selectLatest, versionFromTag, type Release } from "../src/update.ts";
import { emptyConfig, loadConfig, parseConfig, saveConfig, serializeConfig } from "../src/config.ts";
import { splitLabel } from "../src/labels.ts";
import { renderToolResult, truncate } from "../src/output.ts";
import { DEFAULT_GATEWAY, normalizeGateway, resolveGateway, resolveTarget, assertDeviceId } from "../src/target.ts";
import { applyTestTimeout, testTimeoutMs } from "./setup";
import { isolatedEnv, requireIsolated, spawnBuilt } from "./helpers/built-cli";

applyTestTimeout();

describe("config", () => {
  test("round-trips through YAML", () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-cli-"));
    const path = join(dir, "config.yaml");
    const config = emptyConfig();
    config.defaults = { gateway: "https://gw.example.dev", gateway_token: "gw-tok", timeout_ms: 1000 };
    config.devices = { alpha: { gateway: "https://other.dev", token: "dev-tok", connected_at: "2026-01-01T00:00:00.000Z" } };
    saveConfig(path, config);
    expect(loadConfig(path)).toEqual(config);
  });

  // Windows has no POSIX modes (the per-user profile ACL protects the file).
  test.skipIf(process.platform === "win32")("creates the file 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-cli-"));
    const path = join(dir, "config.yaml");
    saveConfig(path, emptyConfig());
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("quotes values that would otherwise break YAML", () => {
    const config = emptyConfig();
    config.devices = { "we:ird": { token: 'has "quotes" and: colon', note: "back\\slash" } };
    const text = serializeConfig(config);
    expect(text).toContain('"has \\"quotes\\" and: colon"');
    // The emitter's output must parse back to exactly what went in.
    expect(parseConfig(text, "memory").devices["we:ird"]!.token).toBe('has "quotes" and: colon');
    expect(parseConfig(text, "memory").devices["we:ird"]!.note).toBe("back\\slash");
  });

  test("rejects malformed YAML with an actionable error", () => {
    expect(() => parseConfig("devices: [unclosed", "memory")).toThrow(/invalid YAML/);
  });

  test("ignores unknown keys and wrong types", () => {
    const parsed = parseConfig("defaults:\n  gateway: 42\n  nope: 1\ndevices:\n  a:\n    token: ok\n", "memory");
    expect(parsed.defaults.gateway).toBeUndefined();
    expect(parsed.devices.a!.token).toBe("ok");
  });
});

describe("label resolution", () => {
  const known = ["alpha", "alpha.v2", "beta"];

  test("prefers the longest configured device id", () => {
    // "alpha.v2.echo" must resolve to device "alpha.v2", not "alpha".
    expect(splitLabel("alpha.v2.echo", known)).toEqual({ deviceId: "alpha.v2", toolName: "echo" });
  });

  test("falls back to the first dot", () => {
    expect(splitLabel("unknown.tool", known)).toEqual({ deviceId: "unknown", toolName: "tool" });
  });

  test("keeps dots inside the tool name", () => {
    expect(splitLabel("alpha.file.read", known)).toEqual({ deviceId: "alpha", toolName: "file.read" });
  });

  test("accepts a bare tool name when exactly one device is configured", () => {
    expect(splitLabel("snapshot", ["solo"])).toEqual({ deviceId: "solo", toolName: "snapshot" });
  });

  test("rejects a bare tool name with several devices", () => {
    expect(() => splitLabel("snapshot", known)).toThrow(/device-id>\.<tool-id>/);
  });
});

describe("targets", () => {
  test("normalizes gateway URLs", () => {
    expect(normalizeGateway("gw.example.dev")).toBe("https://gw.example.dev");
    expect(normalizeGateway("https://gw.example.dev/")).toBe("https://gw.example.dev");
    expect(normalizeGateway("http://127.0.0.1:8788/")).toBe("http://127.0.0.1:8788");
    expect(normalizeGateway("https://gw.example.dev/base/")).toBe("https://gw.example.dev/base");
    expect(() => normalizeGateway("wss://gw.example.dev")).toThrow(/unsupported gateway scheme/);
  });

  test("validates device ids like the gateway does", () => {
    expect(assertDeviceId("my-device.v2")).toBe("my-device.v2");
    expect(() => assertDeviceId("bad id")).toThrow(/invalid device id/);
    expect(() => assertDeviceId("")).toThrow(/invalid device id/);
    expect(() => assertDeviceId("x".repeat(129))).toThrow(/invalid device id/);
  });

  test("applies flag > device entry > defaults precedence", () => {
    const config = emptyConfig();
    config.defaults = { gateway: "https://defaults.dev", token: "defaults-token", gateway_token: "defaults-gw" };
    config.devices = { alpha: { gateway: "https://device.dev", token: "device-token" } };

    const fromDefaults = resolveTarget(config, "alpha");
    expect(fromDefaults.gateway).toBe("https://device.dev");
    expect(fromDefaults.deviceToken).toBe("device-token");
    expect(fromDefaults.gatewayToken).toBe("defaults-gw");

    const overridden = resolveTarget(config, "alpha", { gateway: "https://flag.dev", deviceToken: "flag-token" });
    expect(overridden.gateway).toBe("https://flag.dev");
    expect(overridden.deviceToken).toBe("flag-token");
  });

  test("falls back to the managed default gateway when none is configured", () => {
    const saved = process.env.PRIME_GATEWAY_URL;
    delete process.env.PRIME_GATEWAY_URL;
    try {
      expect(resolveTarget(emptyConfig(), "alpha").gateway).toBe("https://prime.tuanm.workers.dev");
      expect(resolveGateway(emptyConfig())).toBe(DEFAULT_GATEWAY);
      // A saved default beats the fallback, and the flag beats both.
      const config = emptyConfig();
      config.defaults.gateway = "https://saved.example.dev";
      expect(resolveGateway(config)).toBe("https://saved.example.dev");
      expect(resolveGateway(config, "http://127.0.0.1:9")).toBe("http://127.0.0.1:9");
    } finally {
      if (saved !== undefined) process.env.PRIME_GATEWAY_URL = saved;
    }
  });
});

describe("spaces and the image they run", () => {
  const config = emptyConfig();
  config.spaces = {
    alpha: { id: "space-1", image: "ghcr.io/tuanm/prime-space:26.11.40", fleet: "acme" } as never,
    solo: { id: "space-2", image: "ghcr.io/tuanm/prime-space:26.11.40" } as never,
    beta: { id: "space-3", image: "ghcr.io/tuanm/prime-space:26.11.40", fleet: "acme" } as never,
  };

  test("the image a version runs is its tag", () => {
    expect(defaultImage("26.11.44")).toBe("ghcr.io/tuanm/prime-space:26.11.44");
    // A development build is still the release's image.
    expect(defaultImage("26.11.44-dev")).toBe("ghcr.io/tuanm/prime-space:26.11.44");
  });

  test("'prime update' moves the fleet's spaces, and only those", () => {
    // A space outside a fleet is the person's own: its image is their choice,
    // and nothing in it goes stale when the CLI is updated.
    expect(fleetSpaceNames(config).sort()).toEqual(["alpha", "beta"]);
  });
});

describe("end-to-end runs", () => {
  // `prime update` restarts the fleet agent of the configuration it runs with, and a service command touches the
  // machine's services: a run of the built CLI that is not isolated is about the developer's. Every run of it goes through
  // `spawnBuilt` (helpers/built-cli.ts), which refuses one that has no configuration (and, but for the script about the
  // real service manager, no home) of its own; here the scripts are read to see that nothing is run another way.
  const dir = import.meta.dir;
  const scripts = readdirSync(dir).filter((name) => /e2e\.ts$/.test(name));

  /** The source without its comments (a comment that mentions PRIME_CONFIG satisfies nothing). */
  const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[\s;,(])\/\/.*$/gm, "$1");

  /** The text of the call whose "(" is at `open` (its arguments, up to the matching ")"). */
  function callText(text: string, open: number): string {
    let depth = 0;
    let quote = "";
    for (let i = open + 1; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) {
        if (depth === 0) return text.slice(open + 1, i);
        depth--;
      }
    }
    return text.slice(open + 1);
  }

  /** The first argument of a call, given its text. */
  function firstArgument(call: string): string {
    let depth = 0;
    let quote = "";
    for (let i = 0; i < call.length; i++) {
      const ch = call[i]!;
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) depth--;
      else if (ch === "," && depth === 0) return call.slice(0, i);
    }
    return call;
  }

  // A call that starts a program, by whatever name it is reached: `Bun.spawn(`, `cp.spawn(`, `childProcess.execFile(`, a
  // bare `spawn(`, or `Bun["spawn"](`. (`spawnBuilt(` is another name, and is the way.)
  const NAMES = "spawn|spawnSync|execFile|execFileSync|exec|execSync|fork";
  const RAW_SPAWN = new RegExp("(?<![\\w$])(?:(?:[\\w$]+\\s*\\.\\s*)?(?:" + NAMES + ")|[\\w$]+\\s*\\[\\s*[\"'](?:" + NAMES + ")[\"']\\s*\\])\\s*\\(", "g");
  // What names the built CLI in these scripts.
  const BUILT = /\b(?:BIN|BUNDLE|selfBin|dist\/prime)\b/;

  test("the scripts are found, and run the built CLI through the helper", () => {
    expect(scripts).toContain("e2e.ts");
    expect(scripts).toContain("service-e2e.ts");
    for (const name of scripts) {
      expect(code(readFileSync(join(dir, name), "utf8")), name).toContain("spawnBuilt(");
    }
  });

  test("no script starts a program from anything but a literal, and none that names the built CLI but the helper", () => {
    for (const name of scripts) {
      const text = code(readFileSync(join(dir, name), "utf8"));
      for (const found of text.matchAll(RAW_SPAWN)) {
        const call = callText(text, found.index! + found[0].length - 1);
        const first = firstArgument(call).trim();
        const where = name + ":" + text.slice(0, found.index).split("\n").length;
        // A program named by a string, or a list that starts with one: ps, node, powershell, bun build.
        expect(/^(?:\[\s*)?["'`][^"'`]*["'`]/.test(first), where + " starts " + first.slice(0, 60)).toBe(true);
        // Not the built CLI by way of a launcher ("bun", BUNDLE, ...): only `bun build`, which makes it, may name it.
        if (!/^\[\s*["']bun["']\s*,\s*["']build["']/.test(first)) expect(BUILT.test(call), where + " runs the built CLI: " + call.slice(0, 60)).toBe(false);
      }
      expect(/\bBun\.\$|(?<![\w$])\$`/.test(text), name + " runs a shell command").toBe(false);
    }
  });

  test("the guard sees a call however it is reached", () => {
    const calls = ['cp.spawn(BIN, ["x"])', 'childProcess.execFile(BIN)', 'Bun["spawn"]([BIN])', 'spawn(BIN)', 'Bun.spawnSync(["bun", BUNDLE, "update"])', "Bun.spawn({ cmd: [BIN] })"];
    for (const call of calls) expect([...call.matchAll(RAW_SPAWN)].length, call).toBe(1);
    expect([..."spawnBuilt([BIN])".matchAll(RAW_SPAWN)].length).toBe(0);
    expect(BUILT.test('["bun", BUNDLE, "update"]')).toBe(true);
  });

  test("a run that is not isolated is refused before anything starts", () => {
    const real = userInfo().homedir;
    expect(() => requireIsolated({})).toThrow(/PRIME_CONFIG/);
    expect(() => requireIsolated({ PRIME_CONFIG: join(tmpdir(), "c.yaml") })).toThrow(/HOME of its own/);
    expect(() => requireIsolated({ PRIME_CONFIG: join(real, ".prime", "config.yaml"), HOME: join(tmpdir(), "h") })).toThrow(/developer's configuration/);
    expect(() => requireIsolated({ PRIME_CONFIG: join(tmpdir(), "c.yaml"), HOME: real })).toThrow(/developer's home/);
    // A home reached through a link is the same home.
    const alias = join(mkdtempSync(join(tmpdir(), "home-link-")), "home");
    symlinkSync(real, alias);
    expect(() => requireIsolated({ PRIME_CONFIG: join(tmpdir(), "c.yaml"), HOME: alias, USERPROFILE: alias })).toThrow(/developer's home/);
    expect(() => requireIsolated({ PRIME_CONFIG: join(alias, ".prime", "config.yaml"), HOME: join(tmpdir(), "h") })).toThrow(/developer's configuration/);
    expect(() => requireIsolated(isolatedEnv(tmpdir(), join(tmpdir(), "c.yaml")))).not.toThrow();
    // The one script about the real service manager needs a configuration of its own, and says that it keeps the real home.
    expect(() => requireIsolated({ PRIME_CONFIG: join(tmpdir(), "c.yaml"), HOME: real }, { realHome: true })).not.toThrow();
    expect(() => requireIsolated({ HOME: real }, { realHome: true })).toThrow(/PRIME_CONFIG/);
    expect(() => spawnBuilt(["true"], { env: { HOME: real } })).toThrow(/PRIME_CONFIG/);
  });
});

describe("argument parsing", () => {
  const specs = [flag("token", "string", "t"), flag("json", "boolean", "j"), flag("timeout", "number", "ms")];

  test("supports --flag value, --flag=value and booleans", () => {
    const a = parseArgs(["--token", "abc", "--json", "--timeout", "50", "pos"], specs);
    expect(a.flags.get("token")).toBe("abc");
    expect(a.flags.get("json")).toBe(true);
    expect(a.flags.get("timeout")).toBe(50);
    expect(a.positionals).toEqual(["pos"]);
  });

  test("treats everything after -- as positional", () => {
    const a = parseArgs(["--", "--not-a-flag", "-x"], specs);
    expect(a.positionals).toEqual(["--not-a-flag", "-x"]);
  });

  test("rejects unknown options and missing values", () => {
    expect(() => parseArgs(["--nope"], specs)).toThrow(/unknown option/);
    expect(() => parseArgs(["--token"], specs)).toThrow(/requires a value/);
    expect(() => parseArgs(["--timeout", "soon"], specs)).toThrow(/expects a number/);
  });

  test("-h sets help", () => {
    expect(parseArgs(["-h"], specs).help).toBe(true);
  });
});

describe("tool result rendering", () => {
  test("joins text blocks", () => {
    const rendered = renderToolResult({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] });
    expect(rendered.text).toBe("a\nb");
    expect(rendered.isError).toBe(false);
  });

  test("flags isError", () => {
    expect(renderToolResult({ isError: true, content: [{ type: "text", text: "boom" }] }).isError).toBe(true);
  });

  test("describes non-text blocks instead of dropping them", () => {
    expect(renderToolResult({ content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }).text).toContain("image/png");
  });

  test("falls back to JSON for unknown shapes", () => {
    expect(renderToolResult({ weird: 1 }).text).toBe('{\n  "weird": 1\n}');
  });

  test("handles null", () => {
    expect(renderToolResult(null).text).toBe("");
  });
});

describe("retry policy", () => {
  const target = { deviceId: "dev", gateway: "https://gw.test", deviceToken: "tok", timeoutMs: 5000 };
  const realFetch = globalThis.fetch;

  /** Replace fetch with a stub; returns the recorded requests. */
  function stubFetch(handler: (attempt: number) => Response | Promise<Response>): { url: string }[] {
    const seen: { url: string }[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      seen.push({ url: String(url) });
      return handler(seen.length);
    }) as unknown as typeof fetch;
    return seen;
  }

  const okBody = '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}';

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("retries a rate limit and then succeeds", async () => {
    const seen = stubFetch((attempt) =>
      attempt < MAX_ATTEMPTS ? new Response('{"error":"rate limited"}', { status: 429 }) : new Response(okBody, { status: 200 }),
    );
    const client = new GatewayClient(target);
    expect(await client.rpc("ping")).toEqual({ ok: true });
    expect(seen.length).toBe(MAX_ATTEMPTS);
    expect(client.lastAttempts).toBe(MAX_ATTEMPTS);
  });

  test("retries a full pending queue (device busy)", async () => {
    const seen = stubFetch((attempt) =>
      attempt === 1 ? new Response('{"error":"device busy"}', { status: 503 }) : new Response(okBody, { status: 200 }),
    );
    await new GatewayClient(target).rpc("ping");
    expect(seen.length).toBe(2);
  });

  test("does not retry an offline device", async () => {
    const seen = stubFetch(() => new Response('{"error":"device offline"}', { status: 503 }));
    await expect(new GatewayClient(target).rpc("ping")).rejects.toThrow(/offline/i);
    expect(seen.length).toBe(1);
  });

  test("does not retry a server error", async () => {
    const seen = stubFetch(() => new Response("boom", { status: 500 }));
    await expect(new GatewayClient(target).rpc("ping")).rejects.toThrow();
    expect(seen.length).toBe(1);
  });

  test("does not retry a dropped connection (a tool may have run)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("socket closed");
    }) as unknown as typeof fetch;
    await expect(new GatewayClient(target).rpc("ping")).rejects.toThrow();
    expect(calls).toBe(1);
  });

  test("gives up after the attempt limit", async () => {
    const seen = stubFetch(() => new Response('{"error":"rate limited"}', { status: 429 }));
    await expect(new GatewayClient(target).rpc("ping")).rejects.toThrow(/rate limited/);
    expect(seen.length).toBe(MAX_ATTEMPTS);
  });

  test("classifies retryable statuses", () => {
    expect(isSafeToRetry(429, "")).toBe(true);
    expect(isSafeToRetry(502, "")).toBe(true);
    expect(isSafeToRetry(503, '{"error":"device busy"}')).toBe(true);
    expect(isSafeToRetry(503, '{"error":"device offline"}')).toBe(false);
    expect(isSafeToRetry(401, "")).toBe(false);
    expect(isSafeToRetry(504, "")).toBe(false);
    expect(isSafeToRetry(200, "")).toBe(false);
  });

  test("backoff grows and is capped", () => {
    expect(backoffFor(1)).toBeGreaterThanOrEqual(200);
    expect(backoffFor(2)).toBeGreaterThanOrEqual(400);
    expect(backoffFor(99)).toBeLessThanOrEqual(1100);
  });
});

describe("bounded concurrency", () => {
  test("preserves input order while running concurrently", async () => {
    const items = [40, 5, 25, 1];
    const results = await pool(items, 4, async (ms) => {
      await Bun.sleep(ms);
      return ms;
    });
    expect(results).toEqual(items);
  });

  test("never exceeds the configured limit", async () => {
    let active = 0;
    let peak = 0;
    await pool(Array.from({ length: 20 }, (_, i) => i), 4, async () => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(5);
      active--;
      return null;
    });
    expect(peak).toBeLessThanOrEqual(4);
  });

  test("uses all workers when there is work for them", async () => {
    let peak = 0;
    let active = 0;
    await pool(Array.from({ length: 8 }, (_, i) => i), 8, async () => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(10);
      active--;
      return null;
    });
    expect(peak).toBe(8);
  });

  test("handles empty input and a limit larger than the work", async () => {
    expect(await pool([], 4, async () => 1)).toEqual([]);
    expect(await pool([1, 2], 100, async (n) => n * 2)).toEqual([2, 4]);
  });
});

describe("update helpers", () => {
  test("a transient Windows file lock is retried; a real error is not", () => {
    const busy = (code: string) => { const e = new Error(code) as NodeJS.ErrnoException; e.code = code; return e; };
    let calls = 0;
    const flaky = () => { calls++; if (calls < 3) throw busy("EBUSY"); return "installed"; };
    expect(withFileRetry(flaky, { sleep: () => {} })).toBe("installed");
    expect(calls).toBe(3);
    // EPERM and EACCES are the same story on Windows.
    for (const code of ["EPERM", "EACCES"]) {
      let n = 0;
      expect(withFileRetry(() => { n++; if (n < 2) throw busy(code); return n; }, { sleep: () => {} })).toBe(2);
    }
    // A real error (missing file, read-only fs) is thrown immediately.
    let real = 0;
    expect(() => withFileRetry(() => { real++; throw busy("ENOENT"); }, { sleep: () => {} })).toThrow("ENOENT");
    expect(real).toBe(1);
    // It gives up after the attempts allowed, and waits in between.
    let tries = 0; const waits: number[] = [];
    expect(() => withFileRetry(() => { tries++; throw busy("EBUSY"); }, { attempts: 4, delayMs: 10, sleep: (ms) => waits.push(ms) })).toThrow("EBUSY");
    expect(tries).toBe(4);
    expect(waits).toEqual([10, 20, 40]);
    expect(withFileRetry(() => "ok", { sleep: () => {} })).toBe("ok");
  });

  test("release source: the renamed repository; empty overrides are ignored", () => {
    const saved = { repo: process.env.MCP_CLI_REPO, api: process.env.MCP_CLI_API_BASE };
    try {
      delete process.env.MCP_CLI_REPO;
      expect(repoSlug()).toBe("Tuanm/prime");
      process.env.MCP_CLI_REPO = "  ";
      process.env.MCP_CLI_API_BASE = "";
      expect(repoSlug()).toBe("Tuanm/prime");
      expect(apiBase()).toBe("https://api.github.com");
      process.env.MCP_CLI_REPO = "me/fork";
      expect(repoSlug()).toBe("me/fork");
    } finally {
      if (saved.repo === undefined) delete process.env.MCP_CLI_REPO; else process.env.MCP_CLI_REPO = saved.repo;
      if (saved.api === undefined) delete process.env.MCP_CLI_API_BASE; else process.env.MCP_CLI_API_BASE = saved.api;
    }
  });

  test("a compiled binary is recognised on every platform, Windows included", () => {
    // The Windows form was once mistaken for a source checkout, so 'prime update'
    // refused to run from any Windows .exe.
    expect(currentInstall("/$bunfs/root/mcp", "/usr/local/bin/prime")).toEqual({ path: "/usr/local/bin/prime", kind: "binary" });
    expect(currentInstall("B:/~BUN/root/prime.exe", "C:\\tools\\prime.exe")).toEqual({ path: "C:\\tools\\prime.exe", kind: "binary" });
    expect(currentInstall("B:\\~BUN\\root\\prime.exe", "C:\\tools\\prime.exe").kind).toBe("binary");
  });

  test("compareVersions follows SemVer, with build metadata as a tiebreak", () => {
    expect(compareVersions("26.10.3", "26.10.4")).toBe(-1);
    expect(compareVersions("26.10.4", "26.10.3")).toBe(1);
    expect(compareVersions("26.10.3", "26.10.3")).toBe(0);
    expect(compareVersions("26.9.30", "26.10.1")).toBe(-1);
    // A release outranks its own prerelease.
    expect(compareVersions("26.10.3-rc.1", "26.10.3")).toBe(-1);
    // SemVer ignores build metadata; we do not, so a same-day rerelease is seen.
    expect(compareVersions("26.10.3+1", "26.10.3")).toBe(1);
    expect(compareVersions("26.10.3+2", "26.10.3+10")).toBe(-1);
  });

  test("versionFromTag only accepts CLI release tags", () => {
    expect(versionFromTag("prime-v26.10.3")).toBe("26.10.3");
    expect(versionFromTag("prime-v26.10.3+1")).toBe("26.10.3+1");
    expect(versionFromTag("worker-v1.0.0")).toBeUndefined();
    expect(versionFromTag("prime-v26.10.03")).toBeUndefined(); // zero padded
    expect(versionFromTag("v26.10.3")).toBeUndefined();
  });

  test("assetNameFor matches the release's naming", () => {
    expect(assetNameFor("26.10.4", "binary", "darwin", "arm64")).toBe("prime-26.10.4-darwin-arm64");
    expect(assetNameFor("26.10.4", "binary", "linux", "x64")).toBe("prime-26.10.4-linux-x64");
    expect(assetNameFor("26.10.4", "binary", "win32", "x64")).toBe("prime-26.10.4-windows-x64.exe");
    expect(assetNameFor("26.10.4", "bundle", "darwin", "arm64")).toBe("prime-26.10.4.js");
    expect(() => assetNameFor("26.10.4", "binary", "aix", "ppc")).toThrow(/no prebuilt binary/);
  });

  const release = (version: string, prerelease = false): Release => ({
    tag: `prime-v${version}`,
    version,
    prerelease,
    htmlUrl: "",
    assets: [],
  });

  test("selectLatest picks the highest version, ignoring prereleases", () => {
    expect(selectLatest([release("26.10.2"), release("26.10.4"), release("26.9.9")])!.version).toBe("26.10.4");
    expect(selectLatest([release("26.10.4"), release("26.11.1", true)])!.version).toBe("26.10.4");
    // ...unless a prerelease is all there is.
    expect(selectLatest([release("26.11.1", true)])!.version).toBe("26.11.1");
    expect(selectLatest([])).toBeUndefined();
    // Build metadata still ranks, so the newest same-day rerelease wins.
    expect(selectLatest([release("26.10.3"), release("26.10.3+1")])!.version).toBe("26.10.3+1");
  });

  test("parseChecksums reads the sha256sum format", () => {
    const sums = parseChecksums(
      "aa".repeat(32) + "  prime-26.10.4-darwin-arm64\n" + "bb".repeat(32) + " *prime-26.10.4.js\n" + "not a line\n",
    );
    expect(sums.get("prime-26.10.4-darwin-arm64")).toBe("aa".repeat(32));
    expect(sums.get("prime-26.10.4.js")).toBe("bb".repeat(32)); // "*" binary marker handled
    expect(sums.size).toBe(2);
  });
});

describe("versions", () => {
  test("accepts date versions and semver", () => {
    for (const v of ["26.10.3", "0.2.0", "2026.10.3", "26.10.3+1", "26.10.3-rc.1", "26.10.3-rc.1+build.5"]) {
      expect(isValidVersion(v)).toBe(true);
    }
  });

  test("rejects zero-padded dates, which npm pack would have accepted", () => {
    // The trap: "26.10.03" looks right, packs fine, and is invalid SemVer.
    expect(isValidVersion("26.10.03")).toBe(false);
    expect(isValidVersion("2026.10.03")).toBe(false);
    expect(versionProblem("26.10.03")).toContain("Use 26.10.3");
    expect(versionProblem("2026.10.03")).toContain("Use 2026.10.3");
  });

  test("rejects versions that are not versions", () => {
    for (const v of ["", "1.0", "v26.10.3", "26.10", "26.10.3.4", "latest", "26.10.3-"]) {
      expect(isValidVersion(v)).toBe(false);
    }
    // The "v" belongs on the git tag, not in the version value.
    expect(versionProblem("v26.10.3")).toContain("not a version");
  });

  test("no problem is reported for a valid version", () => {
    expect(versionProblem("26.10.3")).toBeUndefined();
  });
});

describe("misc", () => {
  test("truncate collapses whitespace", () => {
    expect(truncate("a\n\n b", 20)).toBe("a b");
    expect(truncate("x".repeat(10), 5)).toBe("xxxx…");
  });

  test("a missing config file yields an empty config", () => {
    expect(loadConfig(join(tmpdir(), "definitely-absent-config.yaml"))).toEqual(emptyConfig());
  });
});

describe("files", () => {
  test("formatBytes uses binary units and never loses a zero", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(8 * 1024 * 1024)).toBe("8.0 MiB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GiB");
  });

  test("formatExpiry is relative and says expired", () => {
    const now = Date.parse("2026-11-01T00:00:00Z");
    expect(formatExpiry("2026-11-01T00:30:00Z", now)).toBe("in 30m");
    expect(formatExpiry("2026-11-01T06:00:00Z", now)).toBe("in 6h");
    expect(formatExpiry("2026-11-03T00:00:00Z", now)).toBe("in 2d");
    expect(formatExpiry("2026-10-31T23:00:00Z", now)).toBe("expired");
  });

  test("parseContentDispositionName reads both filename forms", () => {
    expect(parseContentDispositionName('attachment; filename="a b.pdf"')).toBe("a b.pdf");
    expect(parseContentDispositionName("attachment; filename*=UTF-8''a%20b.pdf")).toBe("a b.pdf");
    expect(parseContentDispositionName(null)).toBeUndefined();
  });

  test("expiryParams maps the flags and rejects bad combinations", () => {
    const specs = [flag("expires-in", "number", ""), flag("expiry-days", "number", "")];
    expect(expiryParams(parseArgs(["--expires-in", "3600"], specs)).get("expires_in")).toBe("3600");
    expect(expiryParams(parseArgs(["--expiry-days", "2"], specs)).get("expiry_days")).toBe("2");
    expect(() => expiryParams(parseArgs(["--expires-in", "60", "--expiry-days", "1"], specs))).toThrow(/only one/);
    expect(() => expiryParams(parseArgs(["--expires-in", "0"], specs))).toThrow(/positive/);
  });

  const serviceConfig = () => {
    const config = emptyConfig();
    config.codeMcp = { id: "svc-dev", "gateway-token": "svc-token", gateway: "gw.example.dev" };
    return config;
  };

  test("a files target defaults to the code-mcp section", () => {
    const target = resolveFilesTarget(serviceConfig(), {}, "/tmp/config.yaml", {});
    expect(target.device).toBe("svc-dev");
    expect(target.token).toBe("svc-token");
    expect(target.gateway).toBe("https://gw.example.dev");
  });

  test("files target flags override the config", () => {
    const target = resolveFilesTarget(serviceConfig(), { device: "other", token: "t2", gateway: "https://x.dev/" }, "/tmp/c.yaml", {});
    expect(target.device).toBe("other");
    expect(target.token).toBe("t2");
    expect(target.gateway).toBe("https://x.dev");
  });

  test("an explicit --device uses that device's own token and gateway", () => {
    const config = serviceConfig();
    config.devices = { "my-device": { token: "dev-token", gateway: "https://d.dev" } };
    const target = resolveFilesTarget(config, { device: "my-device" }, "/tmp/c.yaml", {});
    expect(target.device).toBe("my-device");
    expect(target.token).toBe("dev-token");
    expect(target.gateway).toBe("https://d.dev");
  });

  test("env supplies the gateway and the last-resort token", () => {
    const config = emptyConfig();
    config.devices = { alpha: { token: "entry-token" } };
    const target = resolveFilesTarget(config, {}, "/tmp/c.yaml", { PRIME_DEVICE_TOKEN: "env-token", PRIME_GATEWAY_URL: "https://env.dev" });
    expect(target.device).toBe("alpha");
    expect(target.token).toBe("entry-token");
    expect(target.gateway).toBe("https://env.dev");
  });

  test("missing device or token is a usage error with a hint", () => {
    expect(() => resolveFilesTarget(emptyConfig(), {}, "/tmp/c.yaml", {})).toThrow(/no device configured/);
    expect(() => resolveFilesTarget({ defaults: {}, devices: { alpha: {} }, spaces: {}, codeMcp: {} }, {}, "/tmp/c.yaml", {})).toThrow(/no token/);
  });
});

describe("spaces", () => {
  test("defaultImage follows the release tag and never includes -dev", () => {
    expect(defaultImage("26.11.9")).toBe("ghcr.io/tuanm/prime-space:26.11.9");
    expect(defaultImage("26.11.9-dev")).toBe("ghcr.io/tuanm/prime-space:26.11.9");
  });

  test("a space id is a valid device id", () => {
    const id = newSpaceId();
    expect(id).toMatch(/^space-[a-f0-9]{8}$/);
    expect(() => assertDeviceId(id)).not.toThrow();
  });

  test("persistent and ephemeral flags pick the mode", () => {
    const specs = [flag("persistent", "boolean", ""), flag("ephemeral", "boolean", "")];
    expect(parseSpaceMode(parseArgs([], specs))).toBe("ephemeral");
    expect(parseSpaceMode(parseArgs(["--persistent"], specs))).toBe("persistent");
    expect(parseSpaceMode(parseArgs(["--ephemeral"], specs))).toBe("ephemeral");
  });

  test("config round-trips a space and its local device", () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-cli-"));
    const path = join(dir, "config.yaml");
    const config = emptyConfig();
    config.spaces.dev = {
      id: "space-1234abcd",
      runtime: "apple",
      image: "ghcr.io/tuanm/prime-space:26.11.9",
      mode: "persistent",
      container: "prime-space-1234abcd",
      volume: "prime-space-1234abcd-work",
      token: "t0k",
      cpus: 2,
      memory: "4g",
      cgroup_mode: "disabled",
      secret_dir: "/home/me/.prime/spaces/prime-space-1234abcd",
      expose: true,
      gateway: "https://gw.example.dev",
      gateway_device: "anon-abc",
      remote_token: "remotetoken",
      local_url: "http://192.168.64.4:7777",
    };
    config.devices["space-1234abcd"] = { local_url: "http://192.168.64.4:7777", token: "t0k", space: "dev" };
    saveConfig(path, config);
    expect(loadConfig(path)).toEqual(config);
    expect(loadConfig(path).spaces.dev?.cgroup_mode).toBe("disabled");
  });

  test("top parsers read container stats and redact tokens", () => {
    expect(parseHumanBytes("104.29 MiB")).toBeCloseTo(104.29 * 1024 ** 2, 0);
    expect(parseHumanBytes("5.337MB")).toBeCloseTo(5_337_000, 0);
    expect(parseHumanBytes("12B")).toBe(12);
    const apple = parseAppleStats(JSON.stringify([{ cpuUsageUsec: 48_643, memoryUsageBytes: 105_984_000, memoryLimitBytes: 4_294_967_296, networkRxBytes: 19_416, networkTxBytes: 1_295, blockReadBytes: 97_349_632, blockWriteBytes: 0, numProcesses: 5 }]));
    expect(apple?.memory_used_bytes).toBe(105_984_000);
    expect(apple?.pids).toBe(5);
    const podman = parsePodmanStats(JSON.stringify([{ cpu_percent: "19.84%", mem_usage: "5.337MB / 4.295GB", mem_percent: "0.12%", net_io: "254B / 176B", block_io: "0B / 0B", pids: "5" }]));
    expect(podman?.cpu_percent).toBeCloseTo(19.84, 2);
    expect(podman?.memory_used_bytes).toBeCloseTo(5_337_000, 0);
    expect(podman?.pids).toBe(5);
    const processes = parseTopProcesses("PID PPID STAT %CPU %MEM RSS COMMAND\n 1 0 Ssl 0.8 0.6 29068 prime code-mcp --token abc123def\n 13 0 R 0.0 0.0 3740 ps -eo pid");
    expect(processes[0]?.command).toContain("--token ***");
    expect(processes[0]?.command).not.toContain("abc123def");
    expect(redactSecrets("PRIME_SPACE_TOKEN=deadbeef")).toBe("PRIME_SPACE_TOKEN=***");
  });

  test("the exposed entrypoint reads secrets from files and passes the gateway", () => {
    const space = {
      id: "space-1",
      runtime: "apple",
      image: "i",
      mode: "ephemeral" as const,
      container: "c",
      token: "localtoken",
      expose: true,
      gateway: "https://gw.example.dev",
      gateway_device: "anon-abc",
      remote_token: "remotetoken",
      vaults: ["acme", "beta"],
      vault_kinds: ["value", "code"] as Array<"value" | "secret" | "code">,
      trusted: true,
    };
    const script = entrypointScript(space);
    expect(script).toContain("cat /run/prime/token");
    expect(script).toContain("cat /run/prime/gateway-token");
    expect(script).toContain("--gateway 'https://gw.example.dev' --id 'anon-abc'");
    expect(script).not.toContain("localtoken");
    expect(script).not.toContain("remotetoken");
    expect(entrypointScript({ ...space, expose: false }).includes("--gateway")).toBe(false);
  });

  test("vaults generate standard TOTP codes and parse otpauth URIs", () => {
    const code = totpAt({ secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", digits: 8, period: 30, algorithm: "SHA1" }, 59_000);
    expect(code.code).toBe("94287082");
    expect(code.expires_at).toBe(new Date(60_000).toISOString());
    const parsed = parseOtpAuth("otpauth://totp/Acme:deploy?secret=JBSWY3DPEHPK3PXP&issuer=Acme&digits=6&period=30&algorithm=SHA1");
    expect(parsed.digits).toBe(6);
    expect(parsed.issuer).toBe("Acme");
    expect(() => parseOtpAuth("https://example.com")).toThrow(/TOTP/);
    expect(() => parseOtpAuth("otpauth://totp/Acme%ZZ?secret=JBSWY3DPEHPK3PXP")).toThrow(/label encoding/);
    expect(() => parseOtpAuth("otpauth://totp/Acme?secret=not-base32!")).toThrow(/TOTP secret/);
  });

  test("podman cgroup failures are recognised for the WSL fallbacks", () => {
    expect(isPodmanCgroupFailure("failed to move the rootless netns slirp4netns process to the systemd user.slice")).toBe(true);
    expect(isPodmanCgroupFailure("unable to apply cgroup configuration: unable to start unit")).toBe(true);
    expect(isPodmanCgroupFailure("requested OCI runtime runc is not compatible with NoCgroups: invalid argument")).toBe(true);
    expect(isPodmanCgroupFailure("Error: image not found")).toBe(false);
  });

  test("enter builds an interactive exec or a one-shot command", () => {
    expect(spaceEnterArgs("prime-space-1", true, "/bin/bash", [])).toEqual(["exec", "-i", "-t", "prime-space-1", "/bin/bash"]);
    expect(spaceEnterArgs("prime-space-1", false, "/bin/sh", [])).toEqual(["exec", "-i", "prime-space-1", "/bin/sh"]);
    expect(spaceEnterArgs("prime-space-1", false, "/bin/bash", ["cat", "/etc/os-release"])).toEqual(["exec", "-i", "prime-space-1", "cat", "/etc/os-release"]);
  });

  test("requireSpace names the known spaces", () => {
    const config = emptyConfig();
    config.spaces.dev = { id: "space-1", runtime: "apple", image: "i", mode: "ephemeral", container: "c", token: "t" };
    expect(requireSpace(config, "dev").id).toBe("space-1");
    expect(() => requireSpace(config, "nope")).toThrow(/no space named/);
    let hint = "";
    try {
      requireSpace(config, "nope");
    } catch (err) {
      hint = (err as { hint?: string }).hint ?? "";
    }
    expect(hint).toContain("dev");
  });
});

describe("the time limit of a test", () => {
  test("is a minute on Windows, the runner's own elsewhere, and PRIME_TEST_TIMEOUT_MS decides on any", () => {
    expect(testTimeoutMs({}, "win32")).toBe(60_000);
    expect(testTimeoutMs({}, "linux")).toBeUndefined();
    expect(testTimeoutMs({}, "darwin")).toBeUndefined();
    expect(testTimeoutMs({ PRIME_TEST_TIMEOUT_MS: "9000" }, "linux")).toBe(9000);
    expect(testTimeoutMs({ PRIME_TEST_TIMEOUT_MS: "nope" }, "win32")).toBe(60_000);
  });
});
