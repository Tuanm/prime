// Taking a caller machine out of a fleet, as an operator types it: `prime fleets roster remove-caller <fleet> --key <k>` (and `add-caller`, `--self`, `--label`).
// The commands are parsed with the table the entry point parses them with, so a flag the help documents and the parser refuses is found here, and run against
// the gateway's own fleet object (see helpers/in-process-gateway.ts): the caller joined, called, and after the removal is refused and no longer kept.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OPERATOR_TOKEN, inProcessGateway, type InProcessGateway } from "./helpers/in-process-gateway";
import { claimWait, fleetsCreate, fleetsInvite, fleetsJoin, fleetsRoster } from "../src/fleets";
import { loadOrCreateCallerKey } from "../src/caller-key";
import { parseArgs } from "../src/args";
import { fleetFlagsFor } from "../src/fleet-flags";
import { verifyChain } from "../src/fleet-roster";
import { toolsCall } from "../src/tools";
import { usePrompts } from "../src/prompt";
import type { Ctx } from "../src/context";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let gw: InProcessGateway;
let dir: string;
const saved: Record<string, string | undefined> = {};
const out: string[] = [];
const notes: string[] = [];
// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");
const said = (): string => plain(out.join("\n"));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "caller-call-"));
  for (const name of ["HOME", "PRIME_CALLER_KEY", "PRIME_FLEET_OWNERS", "PRIME_FLEET_OPERATOR_TOKEN", "PRIME_FLEET_WITNESS", "PRIME_WITNESS_ADMIN_TOKEN", "PRIME_DEVICE_KEYS", "PRIME_GATEWAY_URL", "PRIME_DEVICE_TOKEN"]) saved[name] = process.env[name];
  process.env.HOME = join(dir, "home");
  process.env.PRIME_FLEET_OWNERS = join(dir, "fleet-owners.json");
  process.env.PRIME_DEVICE_KEYS = join(dir, "device-keys.json");
  for (const name of ["PRIME_FLEET_OPERATOR_TOKEN", "PRIME_FLEET_WITNESS", "PRIME_WITNESS_ADMIN_TOKEN", "PRIME_GATEWAY_URL", "PRIME_DEVICE_TOKEN"]) delete process.env[name];
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  out.length = 0;
  notes.length = 0;
  claimWait.pollMs = 5;
  process.env.PRIME_CALLER_KEY = join(dir, "operator-caller.pem");
});
afterEach(() => {
  gw?.uninstall();
  usePrompts({ interactive: () => false });
  process.exitCode = 0;
});

/** The gateway, with the fleet's flag as asked (`{}`: off, so an invite is held). */
function start(env?: Record<string, unknown>): void {
  gw = env === undefined ? inProcessGateway() : inProcessGateway(env);
  gw.install();
}

interface Machine {
  config: Ctx["config"];
  configPath: string;
  ownerKey: (fleet: string) => string;
  callerKey: string;
}
let machines = 0;
function machine(devices: Array<{ deviceId: string; token: string }> = [], operator = false): Machine {
  const root = join(dir, "m" + ++machines);
  const config = {
    defaults: { gateway: gw.url, ...(operator ? { fleet_operator_token: OPERATOR_TOKEN } : {}) },
    devices: Object.fromEntries(devices.map((d) => [d.deviceId, { token: d.token }])),
    spaces: {},
    codeMcp: {},
  } as unknown as Ctx["config"];
  return { config, configPath: join(root, "config.yaml"), ownerKey: (fleet) => join(root, "owner-" + fleet + ".pem"), callerKey: join(root, "caller.pem") };
}
function ctxOf(m: Machine, topic: string, sub: string, positionals: string[], flags: Record<string, string | boolean | string[]> = {}): Ctx {
  return {
    config: m.config,
    configPath: m.configPath,
    json: false,
    quiet: false,
    verbose: false,
    color: false,
    out: (l: string) => void out.push(l),
    note: (l: string) => void notes.push(l),
    parsed: { positionals: [topic, sub, ...positionals], flags: new Map(Object.entries({ "owner-key": m.ownerKey(positionals[0] ?? "acme"), ...flags })), help: false },
  } as unknown as Ctx;
}
const fleetsCtx = (m: Machine, sub: string, positionals: string[], flags: Record<string, string | boolean | string[]> = {}): Ctx => ctxOf(m, "fleets", sub, positionals, flags);
const codeOf = (): string => [...said().matchAll(/(pf1\.\S+)/g)].pop()![1]!;

/** A fleet the operator made, with a primary that answers, and the operator's machine. */
async function fleetWithPrimary(fleet = "acme") {
  const dev = gw.device();
  const op = machine([dev], true);
  await fleetsCreate(fleetsCtx(op, "create", [fleet]));
  gw.setHead(fleet, 3);
  gw.setPrimary(fleet, "space-primary");
  return { op, fleet };
}

/** A new machine of its own: no device, its own caller key. */
function callerMachine(): Machine {
  const m = machine([]);
  m.config = { ...m.config, defaults: { gateway: gw.url } } as never;
  return m;
}

/** What the operator's `invite --caller` makes, and the caller's `join --code -` with it. */
async function inviteCaller(op: Machine, fleet: string, flags: Record<string, string | boolean> = {}): Promise<string> {
  out.length = 0;
  await fleetsInvite(fleetsCtx(op, "invite", [fleet], { caller: true, "no-wait": true, ...flags }));
  return codeOf();
}
async function joinAs(m: Machine, code: string, flags: Record<string, string | boolean> = {}): Promise<void> {
  usePrompts({ interactive: () => false, secret: async () => code });
  process.env.PRIME_CALLER_KEY = m.callerKey;
  await fleetsJoin(fleetsCtx(m, "join", [], { code: "-", ...flags }));
}
async function callTool(m: Machine, reference: string, json = "{}"): Promise<void> {
  process.env.PRIME_CALLER_KEY = m.callerKey;
  await toolsCall(ctxOf(m, "tools", "call", [reference, json]));
}


/** `prime fleets roster <argv...>` as typed: parsed by the table of the entry point, then run on the machine. */
async function roster(m: Machine, ...argv: string[]): Promise<void> {
  const parsed = parseArgs(["fleets", "roster", ...argv], fleetFlagsFor("roster"));
  const ctx = { ...fleetsCtx(m, "roster", []), parsed } as Ctx;
  await fleetsRoster(ctx);
}
const publicKeyOf = (m: Machine): string => {
  process.env.PRIME_CALLER_KEY = m.callerKey;
  return loadOrCreateCallerKey().publicKey.toString("base64");
};
const chainCallers = (fleet: string) => verifyChain(gw.world(fleet).data.get("roster") as never[], { fleet }).callers;

describe("roster remove-caller and add-caller take the flags the help documents", () => {
  test("★ invite --caller, join, call, remove-caller --key: the next call is refused, and the device is no longer kept from idle collection", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet, { label: "mac" }));
    const deviceId = Object.keys(m.config.devices)[0]!;
    out.length = 0;
    await callTool(m, "fleet:" + fleet + ".hello");
    expect(said()).toContain("ran hello on space-primary");
    expect(gw.keptDevices(fleet)).toEqual([deviceId]);

    out.length = 0;
    await roster(op, "remove-caller", fleet, "--key", publicKeyOf(m), "--owner-key", op.ownerKey(fleet));
    expect(said()).toContain("removed");
    expect(chainCallers(fleet).map((c) => c.label)).not.toContain("mac");

    // the gateway no longer relays for the device, and the registry is told to stop keeping it
    const asked = await fetch(gw.url + "/device/" + deviceId + "?fleet=" + fleet, {
      method: "POST",
      headers: { "content-type": "application/json", "x-device-token": m.config.devices[deviceId]!.token! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hello", arguments: {} } }),
    });
    expect(asked.status).toBe(403);
    await expect(callTool(m, "fleet:" + fleet + ".hello")).rejects.toThrow();
    expect(gw.ran.filter((r) => r.tool === "hello" && r.caller === deviceId)).toHaveLength(1);
    expect(gw.keptDevices(fleet)).toEqual([]);
  });

  test("★ add-caller --key --label puts a key in the roster, and --key=<k> and --self work the same", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const other = callerMachine();
    const owner = ["--owner-key", op.ownerKey(fleet)];
    await roster(op, "add-caller", fleet, "--key", publicKeyOf(other), "--label", "ci", ...owner);
    expect(chainCallers(fleet).map((c) => c.label)).toContain("ci");
    await roster(op, "remove-caller", fleet, "--key=" + publicKeyOf(other), ...owner);
    expect(chainCallers(fleet).map((c) => c.label)).not.toContain("ci");
    // this machine's own key: it is in the roster since the fleet was made, and --self names it
    process.env.PRIME_CALLER_KEY = join(dir, "operator-caller.pem");
    const before = chainCallers(fleet).length;
    await roster(op, "remove-caller", fleet, "--self", ...owner);
    expect(chainCallers(fleet)).toHaveLength(before - 1);
    await roster(op, "add-caller", fleet, "--self", "--label", "again", ...owner);
    expect(chainCallers(fleet).map((c) => c.label)).toContain("again");
  });

  test("a key that is not a caller of the fleet is refused, and so is a command that names no key", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const stranger = callerMachine();
    const owner = ["--owner-key", op.ownerKey(fleet)];
    await expect(roster(op, "remove-caller", fleet, "--key", publicKeyOf(stranger), ...owner)).rejects.toThrow(/is not a caller/);
    await expect(roster(op, "remove-caller", fleet, ...owner)).rejects.toThrow(/--key <public-key> or --self/);
  });
});
