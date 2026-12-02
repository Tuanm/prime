// `prime spaces list`: the fleet label says who holds the lease only when the local agent says so, and --json
// never prints a credential unless it is asked to.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs } from "../src/args.ts";
import type { Config, SpaceEntry } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { PRIMARY_STATE_MAX_AGE_MS, fleetAgentDir, livePrimarySpaces, primaryStateMaxAgeMs, writeAgentState } from "../src/fleet-daemon.ts";
import { ENTRYPOINT_VERSION, REDACTED, checkPrimaries, fleetCell, redactSpace, secretOr, spacesList } from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let dir: string;
let configPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-spaces-list-"));
  configPath = join(dir, "config.yaml");
  mkdirSync(fleetAgentDir(configPath), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function space(over: Partial<SpaceEntry> = {}): SpaceEntry {
  return {
    id: "space-1",
    runtime: "docker",
    image: "img",
    mode: "ephemeral",
    container: "c1",
    token: "SPACE-TOKEN",
    ...over,
  };
}

function agent(over: Partial<{ pid: number; primary_spaces: string[]; updated_at: string }> = {}): void {
  writeAgentState(configPath, {
    pid: process.pid,
    started_at: new Date().toISOString(),
    config_path: configPath,
    primary_spaces: [],
    updated_at: new Date().toISOString(),
    ...over,
  });
}

async function listJson(config: Config, extra: string[] = []): Promise<{ spaces: Record<string, unknown>[] }> {
  const parsed = parseArgs(["spaces", "list", "--json", ...extra], [{ name: "show-secrets", type: "boolean", description: "" }]);
  const ctx = { parsed, config, configPath, json: true, quiet: true, verbose: false, color: false, out: () => {}, note: () => {} } as unknown as Ctx;
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((text: string) => (chunks.push(String(text)), true)) as typeof process.stdout.write;
  try {
    await spacesList(ctx);
  } finally {
    process.stdout.write = write;
  }
  return JSON.parse(chunks.join(""));
}

describe("the fleet label", () => {
  test("is the live lease holder, not the role recorded when the space joined", () => {
    // "a" was created as the primary, but "b" holds the lease now.
    agent({ primary_spaces: ["b"] });
    const live = livePrimarySpaces(configPath);
    expect(fleetCell(space({ fleet: "f", fleet_role: "primary" }), "a", live)).toBe("f");
    expect(fleetCell(space({ fleet: "f", fleet_role: "replica" }), "b", live)).toBe("f (primary)");
  });

  test("is dropped when the agent is not there, gone, or silent for too long", () => {
    expect(livePrimarySpaces(configPath)).toBeUndefined();
    agent({ primary_spaces: ["a"], pid: 2 ** 22 + 12345 });
    expect(livePrimarySpaces(configPath)).toBeUndefined();
    agent({ primary_spaces: ["a"], updated_at: new Date(Date.now() - PRIMARY_STATE_MAX_AGE_MS - 5_000).toISOString() });
    expect(livePrimarySpaces(configPath)).toBeUndefined();
    expect(fleetCell(space({ fleet: "f", fleet_role: "primary" }), "a", undefined)).toBe("f");
    agent({ primary_spaces: ["a"] });
    expect(livePrimarySpaces(configPath)?.has("a")).toBe(true);
  });

  test("a slow poll widens the window to twice the poll, never under the minimum", () => {
    const slow = { settings: { pollMs: 300_000 } } as never;
    expect(primaryStateMaxAgeMs(slow)).toBe(600_000);
    expect(primaryStateMaxAgeMs({ settings: { pollMs: 1_000 } } as never)).toBe(PRIMARY_STATE_MAX_AGE_MS);
    expect(primaryStateMaxAgeMs({})).toBe(PRIMARY_STATE_MAX_AGE_MS);
    writeAgentState(configPath, {
      pid: process.pid,
      started_at: "x",
      config_path: configPath,
      settings: { pollMs: 300_000 } as never,
      primary_spaces: ["a"],
      updated_at: new Date(Date.now() - 400_000).toISOString(),
    });
    expect(livePrimarySpaces(configPath)?.has("a")).toBe(true);
  });

  test("a space outside a fleet has none", () => {
    expect(fleetCell(space(), "a", new Set(["a"]))).toBe("-");
  });
});

describe("credentials in --json", () => {
  // Long, unique fake values: a short one such as "T1" can occur by chance in other output (a temp dir name, a path).
  const CREDS = { token: "fake-token-7c1e9a03d5b84f62", remote: "fake-remote-token-2e8f0b4d91a6c375", gateway: "fake-gateway-token-a94d1f7e0c2b5836", broker: "fake-broker-token-6b3e8d2f1a7c0459" };
  const secret = space({ token: CREDS.token, remote_token: CREDS.remote, gateway_token: CREDS.gateway, broker_token: CREDS.broker, fleet: "f", fleet_role: "primary" });

  test("redactSpace hides every credential, leaves the rest, and reveals only when told", () => {
    const hidden = redactSpace(secret, false);
    expect(hidden.token).toBe(REDACTED);
    expect(hidden.remote_token).toBe(REDACTED);
    expect(hidden.gateway_token).toBe(REDACTED);
    expect(hidden.broker_token).toBe(REDACTED);
    expect(hidden.id).toBe("space-1");
    expect(redactSpace(space(), false).remote_token).toBeUndefined();
    expect(redactSpace(secret, true).remote_token).toBe(CREDS.remote);
    expect(secret.token).toBe(CREDS.token);
  });

  test("a connect URL, which embeds the token, is hidden unless asked for", () => {
    const url = `https://gw/connect?token=${CREDS.remote}`;
    const ctxWith = (flags: string[]) =>
      ({ parsed: parseArgs(flags, [{ name: "show-secrets", type: "boolean", description: "" }]) }) as unknown as Ctx;
    expect(secretOr(ctxWith([]), url)).toBe(REDACTED);
    expect(secretOr(ctxWith(["--show-secrets"]), url)).toBe(url);
  });

  test("the default list output carries no credential, and --show-secrets asks for them", async () => {
    const config: Config = { defaults: {}, devices: {}, spaces: { a: secret }, codeMcp: {} };
    const out = await listJson(config);
    const text = JSON.stringify(out);
    for (const value of [CREDS.token, CREDS.remote, CREDS.gateway, CREDS.broker]) expect(text).not.toContain(value);
    expect(out.spaces[0]!.remote_token).toBe(REDACTED);
    expect(out.spaces[0]!.token).toBe(REDACTED);
    const shown = await listJson(config, ["--show-secrets"]);
    expect(shown.spaces[0]!.remote_token).toBe(CREDS.remote);
    expect(shown.spaces[0]!.token).toBe(CREDS.token);
    // Each list looks for the space's runtime, which a busy runner can take seconds to answer.
  }, 30_000);
});

describe("the primary label does not outlive the lease", () => {
  const fleetSpace = (over: Partial<SpaceEntry> = {}) => space({ fleet: "acme", gateway: "http://127.0.0.1:1", gateway_device: "dev-a", remote_token: "rt", ...over });

  test("a space the fleet says is not in charge is dropped; one it cannot be asked about says since when the agent's word is", async () => {
    const config: Config = { defaults: {}, devices: {}, spaces: { a: fleetSpace(), b: fleetSpace({ gateway_device: "dev-b" }), c: fleetSpace({ gateway_device: "dev-c" }) }, codeMcp: {} };
    const at = Date.UTC(2026, 0, 2, 3, 4, 5);
    const answers: Record<string, boolean | "viewer" | undefined> = { dev: undefined };
    const { primary, unverified } = await checkPrimaries(
      config,
      { spaces: new Set(["a", "b", "c"]), at },
      async (sp) => (sp.gateway_device === "dev-a" ? true : sp.gateway_device === "dev-b" ? false : answers.dev),
    );
    expect([...primary!].sort()).toEqual(["a", "c"]);
    expect([...unverified]).toEqual([["c", at]]);
    expect(fleetCell(config.spaces.a!, "a", primary, unverified)).toBe("acme (primary)");
    expect(fleetCell(config.spaces.b!, "b", primary, unverified)).toBe("acme");
    expect(fleetCell(config.spaces.c!, "c", primary, unverified)).toMatch(/^acme \(primary, as of \d\d:\d\d:\d\d\)$/);
    expect((await checkPrimaries(config, undefined)).primary).toBeUndefined();
    // A question that throws is no answer either.
    const thrown = await checkPrimaries(config, { spaces: new Set(["a"]), at }, async () => { throw new Error("down"); });
    expect(thrown.unverified.has("a")).toBe(true);
  });

  test("prime spaces list asks the fleet: the lease moved, and the old holder is no longer called primary", async () => {
    let primaryDevice = "dev-a";
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ member: true, primary: primaryDevice, role: "member" }) });
    try {
      agent({ primary_spaces: ["a"] });
      const config: Config = { defaults: {}, devices: {}, spaces: { a: fleetSpace({ gateway: "http://127.0.0.1:" + server.port }) }, codeMcp: {} };
      const first = await listJson(config);
      expect(first.spaces[0]!.primary).toBe(true);
      expect(first.spaces[0]!.primary_as_of).toBeUndefined();
      primaryDevice = "dev-z";
      const moved = await listJson(config);
      expect(moved.spaces[0]!.primary).toBe(false);
    } finally {
      server.stop(true);
    }
    // The fleet cannot be asked (nothing listens): the agent's word stays, with its time.
    agent({ primary_spaces: ["a"] });
    const unreachable = await listJson({ defaults: {}, devices: {}, spaces: { a: fleetSpace() }, codeMcp: {} });
    expect(unreachable.spaces[0]!.primary).toBe(true);
    expect(typeof unreachable.spaces[0]!.primary_as_of).toBe("string");
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("a running space whose link the agent saw down", () => {
  const was = process.env.PATH;
  afterEach(() => void (process.env.PATH = was));

  /** A podman that is rootless and says every container runs. */
  function fakePodman(): void {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "podman"), '#!/bin/sh\ncase "$1" in info) echo \'{"host":{"security":{"rootless":true}}}\';; inspect) echo running;; esac\n');
    chmodSync(join(bin, "podman"), 0o755);
    process.env.PATH = bin + ":" + was;
  }
  const podmanSpace = (over: Partial<SpaceEntry> = {}) => space({ runtime: "podman", port: 7001, fleet: "acme", ...over });

  test("--json carries the link, and the table says `link down (dns)` in the status; a space the agent did not see down is plain", async () => {
    fakePodman();
    writeAgentState(configPath, {
      pid: process.pid,
      started_at: new Date().toISOString(),
      config_path: configPath,
      updated_at: new Date().toISOString(),
      links: [{ space: "a", since: "2026-01-01T00:00:00.000Z", dns: true }],
    });
    const config: Config = { defaults: {}, devices: {}, spaces: { a: podmanSpace(), b: podmanSpace({ container: "c2", id: "space-2" }) }, codeMcp: {} };
    const json = await listJson(config);
    const byName = Object.fromEntries(json.spaces.map((s) => [s.name as string, s]));
    expect(byName.a!.state).toBe("running");
    expect(byName.a!.link).toEqual({ down: true, since: "2026-01-01T00:00:00.000Z", dns: true });
    expect(byName.b!.link).toBeUndefined();
    const printed: string[] = [];
    const parsed = parseArgs(["spaces", "list"], []);
    await spacesList({ parsed, config, configPath, json: false, quiet: true, verbose: false, color: false, out: (l: string) => void printed.push(l), note: () => {} } as unknown as Ctx);
    // eslint-disable-next-line no-control-regex
    const table = printed.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
    expect(table).toMatch(/a\s+ephemeral\s+running, link down \(dns\)/);
    expect(table).toMatch(/b\s+ephemeral\s+running\s{2,}/);
  }, 30_000);

  test("a space outside a fleet made before the init is named as running without one, with what to run; a fleet space and a current one are not", async () => {
    fakePodman();
    const config: Config = {
      defaults: {},
      devices: {},
      spaces: {
        old: podmanSpace({ fleet: undefined, entrypoint: 5 }),
        unmarked: podmanSpace({ fleet: undefined, container: "c2", id: "space-2" }),
        current: podmanSpace({ fleet: undefined, container: "c3", id: "space-3", entrypoint: ENTRYPOINT_VERSION }),
        member: podmanSpace({ container: "c4", id: "space-4", entrypoint: 5 }),
      },
      codeMcp: {},
    };
    const notes: string[] = [];
    const parsed = parseArgs(["spaces", "list"], []);
    await spacesList({ parsed, config, configPath, json: false, quiet: true, verbose: false, color: false, out: () => {}, note: (l: string) => void notes.push(l) } as unknown as Ctx);
    // eslint-disable-next-line no-control-regex
    const text = notes.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
    expect(text).toContain('space "old" runs without an init');
    expect(text).toContain("Run: prime spaces upgrade old");
    expect(text).toContain("Run: prime spaces upgrade unmarked");
    expect(text).not.toContain('"current"');
    expect(text).not.toContain('"member"');
  }, 30_000);
});
