// A machine that joined a fleet as a caller can call it: `invite --caller`, `join --code -`, then `tools call fleet:<id>.<tool>`, against the gateway's own
// fleet object and its Worker's relay (see helpers/in-process-gateway.ts). What the join leaves on the machine (a device it can speak as), what it
// does not make again, and what the hints it prints say to type.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OPERATOR_TOKEN, inProcessGateway, type InProcessGateway } from "./helpers/in-process-gateway";
import { claimWait, fleetKeyFile, fleetsApprove, fleetsCreate, fleetsInvite, fleetsJoin, fleetsLog, fleetsRoster, fleetsStatus } from "../src/fleets";
import { claimInvite, memberClaimKeys } from "../src/fleet-claim";
import { parseInviteCodeV1 } from "../src/fleet-invite";
import { toolsCall } from "../src/tools";
import { parseArgs } from "../src/args";
import { loadConfig } from "../src/config";
import { fleetCallExample, fleetCaller } from "../src/target";
import { pinnedFleetOwner } from "../src/fleet-reply-trust";
import { verifyChain } from "../src/fleet-roster";
import { CliError } from "../src/errors";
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
const registrations = (): number => gw.calls.filter((c) => c === "POST /api/devices/anonymous").length;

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

describe("a machine that joined as a caller calls the fleet", () => {
  test("★ invite --caller, join --code -, tools call fleet:<id>.<tool>: the call is relayed to the primary, signed, as the device the join kept", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet, { label: "mac" }));
    // the join kept the device it spoke as, on disk and in memory
    const kept = Object.entries(m.config.devices);
    expect(kept).toHaveLength(1);
    expect(loadConfig(m.configPath).devices[kept[0]![0]]).toMatchObject({ token: kept[0]![1].token, anonymous: true, gateway: gw.url });
    out.length = 0;
    await callTool(m, "fleet:" + fleet + ".hello");
    expect(said()).toContain("ran hello on space-primary");
    const calls = gw.ran.filter((r) => r.method === "tools/call" && r.tool === "hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ fleet, caller: kept[0]![0], primary: "space-primary", signed: true });
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("★ the call is made as a member when the machine has one, and as the caller's device when it has only that", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet));
    const deviceId = Object.keys(m.config.devices)[0]!;
    const token = m.config.devices[deviceId]!.token!;
    // a configured device that the fleet does not know is passed over
    const stranger = gw.device();
    m.config.devices = { [stranger.deviceId]: { token: stranger.token }, ...m.config.devices };
    expect(await fleetCaller(m.config, fleet, gw.url, {})).toEqual({ deviceId, token });
    // a fleet that knows none of them says so, and what to do
    const none = await fleetCaller({ ...m.config, devices: { [stranger.deviceId]: { token: stranger.token } } } as never, fleet, gw.url, {}).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(none?.message).toContain("no configured device is a member or a caller of the fleet " + fleet);
    expect(none?.hint).toContain("prime fleets join --code -");
  });

  test("★ one device is made for the machine: running the join again, or joining with another code, makes no other", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    const before = registrations();
    const code = await inviteCaller(op, fleet);
    await joinAs(m, code);
    const deviceId = Object.keys(m.config.devices)[0]!;
    // the same code again: it is used (said so), and nothing is registered
    const again = await joinAs(m, code).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(again?.message).toContain("this code was used by a caller key");
    expect(again?.hint).toContain(fleetCallExample(fleet));
    // a machine that lost its way in joins again with a new code under another key, and still speaks as the same device
    m.callerKey = join(dir, "caller-second-" + machines + ".pem");
    await joinAs(m, await inviteCaller(op, fleet, { label: "second" }));
    expect(Object.keys(m.config.devices)).toEqual([deviceId]);
    expect(registrations() - before).toBe(1);
    expect(Object.keys(loadConfig(m.configPath).devices)).toEqual([deviceId]);
  });

  test("★ a join that the gateway refuses leaves its device kept as well, so that the next run does not make another", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    const code = await inviteCaller(op, fleet);
    const at = code.indexOf(".", 4) + 1;
    const tampered = code.slice(0, at) + (code[at] === "A" ? "B" : "A") + code.slice(at + 1);
    await expect(joinAs(m, tampered)).rejects.toThrow();
    expect(Object.keys(m.config.devices)).toHaveLength(1);
    await joinAs(m, code);
    expect(Object.keys(m.config.devices)).toHaveLength(1);
  });

  test("★ roster show and status work on the machine: its owner pin is the one the join made, and the fleet knows it as a caller", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet, { label: "mac" }));
    out.length = 0;
    await fleetsRoster(fleetsCtx(m, "roster", ["show", fleet], { "owner-key": m.ownerKey(fleet) }));
    expect(said()).toContain("signed roster");
    expect(said()).toContain("the one this machine pinned");
    expect(said()).toContain("mac");
    out.length = 0;
    await fleetsStatus(fleetsCtx(m, "status", [fleet]));
    expect(said()).toContain(fleet + ": caller");
  });

  test("★ a device that is nobody's to the fleet is refused by the gateway's relay, and a caller key that the owner took out is refused with it", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet));
    const stranger = gw.device();
    const asked = await fetch(gw.url + "/device/" + stranger.deviceId + "?fleet=" + fleet, {
      method: "POST",
      headers: { "content-type": "application/json", "x-device-token": stranger.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hello", arguments: {} } }),
    });
    expect(asked.status).toBe(403);
    expect(gw.ran.filter((r) => r.caller === stranger.deviceId)).toEqual([]);
    // the owner takes this machine's caller key out of the roster
    const keyId = verifyChain(gw.world(fleet).data.get("roster") as never[], { fleet }).callers.find((c) => c.label !== "" && !c.label.startsWith("operator@"))!.spub;
    await fleetsRoster(fleetsCtx(op, "roster", ["remove-caller", fleet], { key: keyId, "owner-key": op.ownerKey(fleet) }));
    await expect(callTool(m, "fleet:" + fleet + ".hello")).rejects.toThrow("no configured device is a member or a caller");
  });
});

describe("the same, with the invite held (the gateway has chain invites off)", () => {
  test("★ invite --caller --label, join, approve: the claim is the invite's label, the caller calls the fleet, and a second join says the code was used", async () => {
    start({});
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    const code = await inviteCaller(op, fleet, { label: "laptop" });
    await joinAs(m, code);
    expect(said()).toContain("the claim is recorded");
    // the claim waits: the device is nobody's to the fleet yet
    await expect(callTool(m, "fleet:" + fleet + ".hello")).rejects.toThrow("no configured device is a member or a caller");
    out.length = 0;
    await fleetsApprove(fleetsCtx(op, "approve", [fleet]));
    expect(said()).toContain("allowed a caller key");
    // O4: the roster names the caller as the invite did
    const labels = verifyChain(gw.world(fleet).data.get("roster") as never[], { fleet }).callers.map((c) => c.label);
    expect(labels).toContain("laptop");
    out.length = 0;
    await callTool(m, "fleet:" + fleet + ".hello");
    expect(said()).toContain("ran hello on space-primary");
    // B3: another machine with the same code is told it was used, before and after the owner admitted it
    const other = callerMachine();
    const refused = await joinAs(other, code).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(refused?.message).toContain("this code was used by a caller key");
    expect(refused?.message).not.toContain("not open");
    expect(Object.keys(other.config.devices)).toHaveLength(1);
  });

  test("★ a second join with a code that is held and used says it was used, even before the owner has answered the claim", async () => {
    start({});
    const { op, fleet } = await fleetWithPrimary();
    const code = await inviteCaller(op, fleet);
    await joinAs(callerMachine(), code);
    const other = callerMachine();
    const refused = await joinAs(other, code).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(refused).toBeInstanceOf(CliError);
    expect(refused?.message).toContain("this code was used by a caller key");
    // and a code that was never made is still said not to be open
    const at = code.indexOf(".", 4) + 1;
    const never = code.slice(0, at) + (code[at] === "A" ? "B" : "A") + code.slice(at + 1);
    const unknown = await joinAs(callerMachine(), never).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(unknown?.message).toContain("this code is not open");
  });
});

describe("a device that is on another gateway", () => {
  test("★ its token is not shown to this one: only the devices of the gateway the call goes to are asked", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet));
    const kept = Object.entries(m.config.devices)[0]!;
    m.config.devices = { "elsewhere-device": { token: "TOKEN-OF-ANOTHER-GATEWAY", gateway: "https://other.example" }, ...m.config.devices } as never;
    const shown: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input as never, init);
      shown.push(request.headers.get("x-device-token") ?? "");
      return real(input as never, init);
    }) as typeof fetch;
    try {
      expect(await fleetCaller(m.config, fleet, gw.url, {})).toEqual({ deviceId: kept[0], token: kept[1].token! });
      // a machine with a device of no other gateway only, is told it has none
      const only = await fleetCaller({ ...m.config, devices: { "elsewhere-device": m.config.devices["elsewhere-device"]! } } as never, fleet, gw.url, {}).then(
        () => undefined,
        (e: CliError) => e,
      );
      expect(only?.message).toBe("no device credential to call the fleet with");
    } finally {
      globalThis.fetch = real;
    }
    expect(shown).not.toContain("TOKEN-OF-ANOTHER-GATEWAY");
    expect(shown).toContain(kept[1].token!);
  });
});

describe("a held claim, the same command run again by the device that made it", () => {
  test("★ is told where its claim stands: waiting, and then in the fleet", async () => {
    start({});
    const { op, fleet } = await fleetWithPrimary();
    out.length = 0;
    await fleetsInvite(fleetsCtx(op, "invite", [fleet], { "no-wait": true }));
    const code = parseInviteCodeV1(codeOf());
    const device = gw.device();
    const m = machine([device]);
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const options = { creds: { gateway: gw.url, deviceId: device.deviceId, deviceToken: device.token }, code, keysFor: () => memberClaimKeys(keyFile, device.deviceId), label: "s1" };
    expect(await claimInvite(options)).toMatchObject({ mode: "held", status: "pending" });
    const waiting = await claimInvite(options);
    expect(waiting).toMatchObject({ mode: "held", status: "pending", again: true, fleet });
    expect(waiting.incarnation).toMatch(/\S+/);
    await fleetsApprove(fleetsCtx(op, "approve", [fleet]));
    const admitted = await claimInvite(options);
    expect(admitted).toMatchObject({ mode: "held", status: "member", role: "member", again: true, incarnation: waiting.incarnation });
    // another device that has the code is only told it was used
    const other = gw.device();
    const refused = await claimInvite({ ...options, creds: { ...options.creds, deviceId: other.deviceId, deviceToken: other.token } }).then(
      () => undefined,
      (e: CliError) => e,
    );
    expect(refused?.message).toContain("this code was used by device " + device.deviceId);
  });
});

describe("what the commands print", () => {
  test("★ the hint that the join prints is a command that runs", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    const m = callerMachine();
    await joinAs(m, await inviteCaller(op, fleet));
    const hint = /try: (prime tools call \S+ \S+)/.exec(said())?.[1];
    expect(hint).toBeDefined();
    // as typed: the placeholders are filled in, and what is left is parsed the way the CLI parses a command line
    const typed = hint!.replace("<tool>", "hello").replace("'<json>'", "{}");
    const argv = typed.split(" ").slice(1);
    const parsed = parseArgs(argv, []);
    expect(parsed.positionals).toEqual(["tools", "call", "fleet:" + fleet + ".hello", "{}"]);
    out.length = 0;
    process.env.PRIME_CALLER_KEY = m.callerKey;
    await toolsCall({ ...ctxOf(m, "tools", "call", []), parsed } as Ctx);
    expect(said()).toContain("ran hello on space-primary");
  });

  test("the example names the fleet the way the call does, and is the one every hint uses", () => {
    expect(fleetCallExample("acme")).toBe("prime tools call fleet:acme.<tool> '<json>'");
    expect(fleetCallExample("acme", "hello", "{}")).toBe("prime tools call fleet:acme.hello {}");
  });

  test("a chain invite on a fleet that has callers says that the machines that call it must be updated first; a held one does not", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    notes.length = 0;
    await inviteCaller(op, fleet);
    expect(plain(notes.join("\n"))).toContain("before 26.11.54 cannot read a roster that holds an invite");
    expect(plain(notes.join("\n"))).toContain("--approve");
    gw.uninstall();
    start({});
    const held = await fleetWithPrimary("beta");
    notes.length = 0;
    await inviteCaller(held.op, "beta");
    expect(plain(notes.join("\n"))).not.toContain("before 26.11.54 cannot read");
  });

  test("the log of a healthy chain says it is intact and does not say it is broken", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    out.length = 0;
    await fleetsLog(fleetsCtx(op, "log", [fleet]));
    expect(said()).toContain("chain intact");
    expect(said()).not.toContain("BROKEN");
    expect(said()).not.toContain("null");
  });

  test("★ roster show on the operator's machine says the owner is the one it pinned when it made the fleet", async () => {
    start();
    const { op, fleet } = await fleetWithPrimary();
    expect(pinnedFleetOwner(gw.url, fleet)).toBeDefined();
    out.length = 0;
    await fleetsRoster(fleetsCtx(op, "roster", ["show", fleet], { "owner-key": op.ownerKey(fleet) }));
    expect(said()).toContain("the one this machine pinned");
    expect(said()).not.toContain("not pinned on this machine");
    // a machine that pinned nothing still says so
    const pins = process.env.PRIME_FLEET_OWNERS;
    process.env.PRIME_FLEET_OWNERS = join(dir, "no-pins.json");
    try {
      out.length = 0;
      await fleetsRoster(fleetsCtx(op, "roster", ["show", fleet], { "owner-key": op.ownerKey(fleet) }));
      expect(said()).toContain("not pinned on this machine");
    } finally {
      process.env.PRIME_FLEET_OWNERS = pins;
    }
  });
});

