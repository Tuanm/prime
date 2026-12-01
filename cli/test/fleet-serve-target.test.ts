// `prime serve <fleet>`: a fleet is named as `fleet:<id>` or, when no configured device has the name and the fleet knows this machine, as its bare id; its tools
// are served as `<fleet>__<tool>`, with `<fleet>__push` answered here.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GatewayClient } from "../src/client.ts";
import { emptyConfig } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { UsageError } from "../src/errors.ts";
import { PushTool } from "../src/fleet-push-tool.ts";
import { AggregateServer, fleetOfTargets, serveTargets } from "../src/serve.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const realFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const c of cleanups.splice(0)) c();
});

/** A gateway that knows this machine as a caller of `acme` only. */
function gatewayKnowing(fleets: Record<string, "member" | "caller">): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    asked.push(url);
    const m = /\/fleets\/([^/]+)\/me$/.exec(url);
    const status = m ? fleets[decodeURIComponent(m[1]!)] : undefined;
    return status ? Response.json({ status }) : Response.json({ error: "no" }, { status: 404 });
  }) as unknown as typeof fetch;
  return asked;
}

function ctxOf(devices: Record<string, { token?: string }> = { laptop: { token: "tok" } }): Ctx {
  const config = emptyConfig();
  config.defaults.gateway = "https://gw.example";
  for (const [id, entry] of Object.entries(devices)) config.devices[id] = entry as never;
  return { parsed: { positionals: [], flags: {} } as never, config, configPath: "/nowhere", json: false, quiet: true, verbose: false, color: false, out: () => undefined, note: () => undefined };
}

describe("the targets prime serve starts with", () => {
  test("fleet:<id> is a fleet, served under that name, reached as the device this machine is known by", async () => {
    gatewayKnowing({ acme: "caller" });
    const targets = await serveTargets(ctxOf(), ["fleet:acme"], {});
    expect([...targets.keys()]).toEqual(["fleet:acme"]);
    expect(targets.get("fleet:acme")).toMatchObject({ fleet: "acme", deviceId: "laptop" });
  });

  test("a bare name that no configured device has, and that is a fleet this machine can call, is that fleet", async () => {
    gatewayKnowing({ acme: "member" });
    const targets = await serveTargets(ctxOf(), ["acme"], {});
    expect([...targets.keys()]).toEqual(["fleet:acme"]);
  });

  test("a configured device is a device, and the fleet is not asked about it", async () => {
    const asked = gatewayKnowing({ laptop: "member" });
    const targets = await serveTargets(ctxOf(), ["laptop"], {});
    expect([...targets.keys()]).toEqual(["laptop"]);
    expect(targets.get("laptop")!.fleet).toBeUndefined();
    expect(asked).toEqual([]);
  });

  test("a bare name that is neither is refused, with how to name a fleet", async () => {
    gatewayKnowing({});
    const err = (await serveTargets(ctxOf(), ["acme-test"], {}).catch((e: unknown) => e)) as UsageError;
    expect(err).toBeInstanceOf(UsageError);
    expect(err.message).toBe('"acme-test" is not a configured device; for a fleet use fleet:acme-test');
  });

  test("a bad fleet id is a usage error", async () => {
    gatewayKnowing({});
    const err = (await serveTargets(ctxOf(), ["fleet:Not Ok"], {}).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UsageError);
  });
});

describe("the tools of a fleet served by name", () => {
  test("fleet:acme lists acme__push and the fleet's own tools, and acme__push goes to the push core", async () => {
    gatewayKnowing({ acme: "caller" });
    const opened: string[] = [];
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "serve-fleet-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "x"), "x\n");
    const tool = new PushTool({
      roots: [root],
      cwd: root,
      note: () => undefined,
      open: async (fleet) => {
        opened.push(fleet);
        throw new Error("stop here");
      },
    });
    const calls: string[] = [];
    const client = {
      withHandshake: async (f: () => Promise<unknown>) => f(),
      rpc: async () => ({ tools: [{ name: "bash" }, { name: "push" }] }),
      callTool: async (name: string) => {
        calls.push(name);
        return { content: [] };
      },
    } as unknown as GatewayClient;
    const server = new AggregateServer({
      deviceIds: ["fleet:acme"],
      clientFor: () => client,
      version: "t",
      note: () => undefined,
      listTtlMs: 0,
      push: { fleetOf: fleetOfTargets(await serveTargets(ctxOf(), ["fleet:acme"], {})), tool },
    });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string; description: string }>;
    expect(listed.map((t) => t.name).sort()).toEqual(["acme__bash", "acme__push"]);
    expect(listed.every((t) => t.description.startsWith("[acme] "))).toBe(true);
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "acme__push", arguments: { src: "x", dest: "x" } } });
    expect(opened).toEqual(["acme"]);
    expect(calls).toEqual([]);
    await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "acme__bash", arguments: {} } });
    expect(calls).toEqual(["bash"]);
  });
});
