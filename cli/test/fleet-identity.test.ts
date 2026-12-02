// What a machine keeps of a fleet (the identity its space speaks with, the keys, the positions) and when it is stale: a fleet deleted and made again
// under the same name is another fleet. Against the gateway's own fleet object (see helpers/in-process-gateway.ts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { OPERATOR_TOKEN, inProcessGateway, type InProcessGateway } from "./helpers/in-process-gateway";
import { claimWait, fleetKeyFile, fleetsCreate, fleetsDelete, fleetsInvite, fleetsJoin, openSelfJoin, ownDeviceTokens, syncFleetSpace } from "../src/fleets";
import { claimInvite, memberClaimKeys, recordJoin } from "../src/fleet-claim";
import { deriveInviteKey, parseInviteCodeV1 } from "../src/fleet-invite";
import { dropMemberFiles, fleetStanding, forgetDeletedFleet, markDeviceStale, memberFilesAreStale, reusableFleetDevice } from "../src/fleet-identity";
import { existingFleetDevice, joinFleetSpace } from "../src/spaces";
import { setupFleetSpace } from "../src/fleet-space";
import { fetchRole } from "../src/fleet-transport";
import { loadConfig, serializeConfig, type SpaceEntry } from "../src/config";
import { loadOrCreateKeyPair } from "../src/fleet-agent";
import { FleetTrust } from "../src/fleet-trust";
import { readFileSync, readdirSync } from "node:fs";
import { describeGateway } from "../src/fleet-push-messages";
import { PushGatewayError } from "../src/push/gateway";
import { usePrompts } from "../src/prompt";
import type { Ctx } from "../src/context";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let gw: InProcessGateway;
let dir: string;
const savedHome = process.env.HOME;
const out: string[] = [];
const notes: string[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "identity-"));
  process.env.HOME = join(dir, "home");
  process.env.PRIME_CALLER_KEY = join(dir, "operator-caller.pem");
  process.env.PRIME_FLEET_OWNERS = join(dir, "fleet-owners.json");
  delete process.env.PRIME_FLEET_OPERATOR_TOKEN;
  delete process.env.PRIME_FLEET_WITNESS;
  delete process.env.PRIME_WITNESS_ADMIN_TOKEN;
});
afterAll(() => {
  delete process.env.PRIME_CALLER_KEY;
  delete process.env.PRIME_FLEET_OWNERS;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  gw = inProcessGateway();
  gw.install();
  out.length = 0;
  notes.length = 0;
  claimWait.pollMs = 5;
});
afterEach(() => {
  gw.uninstall();
  usePrompts({ interactive: () => false });
});

// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");
const said = (): string => plain(out.join("\n"));
const noted = (): string => plain(notes.join("\n"));
const codeOf = (): string => [...said().matchAll(/(pf1\.\S+)/g)].pop()![1]!;

interface Machine {
  config: Ctx["config"];
  configPath: string;
  ownerKey: (fleet: string) => string;
}
let machines = 0;
function machine(devices: Array<{ deviceId: string; token: string }> = [], withOperator = true): Machine {
  const root = join(dir, "m" + ++machines);
  const config = {
    defaults: { gateway: gw.url, ...(withOperator ? { fleet_operator_token: OPERATOR_TOKEN } : {}) },
    devices: Object.fromEntries(devices.map((d) => [d.deviceId, { token: d.token }])),
    spaces: {},
    codeMcp: {},
  } as unknown as Ctx["config"];
  return { config, configPath: join(root, "config.yaml"), ownerKey: (fleet) => join(root, "owner-" + fleet + ".pem") };
}
function ctxOf(m: Machine, sub: string, positionals: string[], flags: Record<string, string | boolean | string[]> = {}, json = false): Ctx {
  return {
    config: m.config,
    configPath: m.configPath,
    json,
    quiet: false,
    verbose: false,
    color: false,
    out: (l: string) => void out.push(l),
    note: (l: string) => void notes.push(l),
    parsed: { positionals: ["fleets", sub, ...positionals], flags: new Map(Object.entries({ "owner-key": m.ownerKey(positionals[0] ?? "acme"), ...flags })), help: false },
  } as unknown as Ctx;
}

async function createdFleet(fleet = "acme", op: Machine = machine([gw.device()])) {
  await fleetsCreate(ctxOf(op, "create", [fleet]));
  gw.setHead(fleet, 3);
  return { op, fleet };
}

/** A member that joined with a code, as a space's device does, bound to the fleet it joined the way a join records it. `on`: a machine that has other spaces already. */
async function memberJoined(op: Machine, fleet: string, space: string, on?: Machine) {
  out.length = 0;
  await fleetsInvite(ctxOf(op, "invite", [fleet]));
  const code = parseInviteCodeV1(codeOf());
  const dev = gw.device();
  const m = on ?? machine([]);
  const keyFile = fleetKeyFile(m.configPath, fleet, space);
  const creds = { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token };
  const outcome = await claimInvite({ creds, code, keysFor: () => memberClaimKeys(keyFile, dev.deviceId), label: space });
  recordJoin(keyFile, creds, code, outcome);
  const role = await fetchRole(creds, fleet);
  expect(role.incarnation).toBeDefined();
  m.config.devices[dev.deviceId] = { token: dev.token, gateway: gw.url, fleet, space, fleet_incarnation: role.incarnation! };
  return { m, dev, creds, keyFile, code, incarnation: role.incarnation! };
}

/** The fleet is deleted and made again under the name (another incarnation), with no invite yet. */
async function recreate(op: Machine, fleet: string) {
  await fleetsDelete(ctxOf(op, "delete", [fleet]));
  await fleetsCreate(ctxOf(op, "create", [fleet]));
  gw.setHead(fleet, 3);
}
async function deleteAndCreateAgain(op: Machine, fleet: string) {
  await recreate(op, fleet);
  out.length = 0;
  await fleetsInvite(ctxOf(op, "invite", [fleet]));
  return parseInviteCodeV1(codeOf());
}

describe("an identity that outlives its fleet is not used for the next fleet of the name", () => {
  test("bound to the incarnation it joined: used while the fleet is that one, dropped once the fleet was deleted and made again", async () => {
    const { op, fleet } = await createdFleet();
    const j = await memberJoined(op, fleet, "s1");
    // the same fleet, another invite: the identity is the fleet's
    out.length = 0;
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const same = await reusableFleetDevice({ gateway: gw.url, fleet, device: { deviceId: j.dev.deviceId, token: j.dev.token }, entry: j.m.config.devices[j.dev.deviceId], invitePub: deriveInviteKey(parseInviteCodeV1(codeOf())).publicKey });
    expect(same.reuse).toBe(true);
    // a fleet of the name made again
    const next = await deleteAndCreateAgain(op, fleet);
    const verdict = await reusableFleetDevice({ gateway: gw.url, fleet, device: { deviceId: j.dev.deviceId, token: j.dev.token }, entry: j.m.config.devices[j.dev.deviceId], invitePub: deriveInviteKey(next).publicKey });
    expect(verdict).toMatchObject({ reuse: false });
    expect((verdict as { why: string }).why).toContain("earlier fleet of this name");
  });

  test("an identity made before the binding was recorded: kept while the fleet knows the device, dropped when it is none of its", async () => {
    const { op, fleet } = await createdFleet();
    const j = await memberJoined(op, fleet, "s1");
    const legacy = { token: j.dev.token, fleet, space: "s1" };
    const asked = (invite: ReturnType<typeof parseInviteCodeV1>) => reusableFleetDevice({ gateway: gw.url, fleet, device: { deviceId: j.dev.deviceId, token: j.dev.token }, entry: legacy, invitePub: deriveInviteKey(invite).publicKey });
    out.length = 0;
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    expect((await asked(parseInviteCodeV1(codeOf()))).reuse).toBe(true);
    const next = await deleteAndCreateAgain(op, fleet);
    expect((await asked(next)).reuse).toBe(false);
  });

  test("an identity that was never a fleet's is kept; one marked stale, or made for another fleet, is not", async () => {
    const dev = gw.device();
    const device = { deviceId: dev.deviceId, token: dev.token };
    expect(await reusableFleetDevice({ gateway: gw.url, fleet: "acme", device, entry: { token: dev.token } })).toEqual({ reuse: true });
    expect(await reusableFleetDevice({ gateway: gw.url, fleet: "acme", device, entry: { token: dev.token, fleet: "acme", fleet_stale: true } })).toMatchObject({ reuse: false });
    const other = await reusableFleetDevice({ gateway: gw.url, fleet: "acme", device, entry: { token: dev.token, fleet: "other" } });
    expect(other).toMatchObject({ reuse: false });
    expect((other as { why: string }).why).toContain("belongs to the fleet other");
  });

  test("an identity marked stale is not picked for any fleet: not by its fleet and space, not by the space's name, not as an unused one", () => {
    const base = { token: "t", gateway: gw.url };
    const config = (devices: Record<string, object>) => ({ defaults: {}, devices, spaces: {}, codeMcp: {} }) as unknown as Ctx["config"];
    expect(existingFleetDevice(config({ d1: { ...base, fleet: "acme", space: "s1", fleet_stale: true } }), "acme", "s1")).toBeUndefined();
    expect(existingFleetDevice(config({ d1: { ...base, fleet: "other", space: "s1", fleet_stale: true } }), "acme", "s1")).toBeUndefined();
    expect(existingFleetDevice(config({ d1: { ...base, fleet_stale: true } }), "acme", "s1")).toBeUndefined();
    // and the same identity, not marked, is the one found
    expect(existingFleetDevice(config({ d1: { ...base, fleet: "acme", space: "s1" } }), "acme", "s1")?.deviceId).toBe("d1");
  });

  test("the files of a space that is dropped are its own: its key and state go, another space's stay", async () => {
    const m = machine();
    const a = fleetKeyFile(m.configPath, "acme", "s1");
    const b = fleetKeyFile(m.configPath, "acme", "s10");
    writeFileSync(a, "k");
    writeFileSync(a + ".trust.json", "{}");
    writeFileSync(b, "k");
    dropMemberFiles(m.configPath, "acme", "s1");
    expect(existsSync(a)).toBe(false);
    expect(existsSync(a + ".trust.json")).toBe(false);
    expect(existsSync(b)).toBe(true);
  });

  test("the keys of a space are stale when its device was marked, or when the incarnation they joined is not the fleet's now; never when nothing says so", () => {
    const m = machine();
    const config = (entry: object) => ({ defaults: {}, devices: { d1: { token: "t", fleet: "acme", space: "s1", ...entry } }, spaces: {}, codeMcp: {} }) as unknown as Ctx["config"];
    expect(memberFilesAreStale(m.configPath, config({ fleet_stale: true }), "acme", "s1", undefined)).toContain("no place in the fleet");
    expect(memberFilesAreStale(m.configPath, config({ fleet_incarnation: "a" }), "acme", "s1", "b")).toContain("earlier fleet of this name");
    expect(memberFilesAreStale(m.configPath, config({ fleet_incarnation: "a" }), "acme", "s1", "a")).toBeUndefined();
    expect(memberFilesAreStale(m.configPath, config({ fleet_incarnation: "a" }), "acme", "s1", undefined)).toBeUndefined();
    // another space's mark is not this space's
    expect(memberFilesAreStale(m.configPath, config({ fleet_stale: true }), "acme", "s2", undefined)).toBeUndefined();
    // with no device entry, the incarnation the key file's own trust record learnt is what it was bound to
    const key = fleetKeyFile(m.configPath, "acme", "s9");
    writeFileSync(key + ".trust.json", JSON.stringify({ incarnation: "old", incarnationFrom: 1 }));
    expect(memberFilesAreStale(m.configPath, config({}), "acme", "s9", "new")).toContain("earlier fleet of this name");
  });

  test("what a device entry says of its fleet survives the config file: the incarnation it joined and the mark", () => {
    const m = machine();
    m.config.devices.d1 = { token: "t", fleet: "acme", space: "s1", fleet_incarnation: "inc-7" };
    m.config.devices.d2 = { token: "t", fleet: "acme", space: "s2", fleet_stale: true };
    mkdirSync(join(m.configPath, ".."), { recursive: true });
    writeFileSync(m.configPath, serializeConfig(m.config));
    const back = loadConfig(m.configPath);
    expect(back.devices.d1).toMatchObject({ fleet: "acme", fleet_incarnation: "inc-7" });
    expect(back.devices.d1!.fleet_stale).toBeUndefined();
    expect(back.devices.d2).toMatchObject({ fleet: "acme", fleet_stale: true });
  });
});

/** The join of a space, as `spaces create` does it (the seam under it), with a gateway that says every device is alive unless `rejects` names it. */
describe("a space joins again after its fleet was deleted and made again", () => {
  const rejects = new Set<string>();
  let realFetch: typeof fetch;
  beforeEach(() => {
    rejects.clear();
    realFetch = globalThis.fetch;
    // The probe of a device credential (`POST /device/<id>`): the gateway this test stands in for has no such route.
    const routed = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      const m = /^\/device\/([^/]+)$/.exec(new URL(req.url).pathname);
      if (m && req.method === "POST" && !new URL(req.url).searchParams.get("fleet")) {
        return rejects.has(decodeURIComponent(m[1]!)) ? Response.json({ error: "unknown device" }, { status: 401 }) : Response.json({ error: "offline" }, { status: 503 });
      }
      return routed(input as never, init);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const heldCode = async (op: Machine, fleet: string) => {
    out.length = 0;
    await fleetsInvite(ctxOf(op, "invite", [fleet], { "no-wait": true }));
    return parseInviteCodeV1(codeOf());
  };
  const join = async (m: Machine, fleet: string, code: ReturnType<typeof parseInviteCodeV1>, name = "s1") => {
    const space = (m.config.spaces[name] ??= { fleet } as SpaceEntry);
    space.fleet = fleet;
    const state: { device?: { deviceId: string; token: string; connectUrl: string } } = {};
    const setup = await joinFleetSpace(ctxOf(m, "x", []), { name, space, fleet, gateway: gw.url, gatewayToken: undefined, given: { kind: "pf1", code }, state, setup: { approvalWaitMs: -1 } });
    return { setup, device: state.device! };
  };

  test("a new device and a new key pair, and the new fleet's incarnation is what the identity is bound to", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    const m = machine();
    const first = await join(m, fleet, await heldCode(op, fleet));
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const keyBefore = loadOrCreateKeyPair(keyFile).publicKey;
    const boundBefore = m.config.devices[first.device.deviceId]!.fleet_incarnation;
    expect(boundBefore).toBeDefined();
    expect(first.setup.role).toBe("pending");
    expect(FleetTrust.beside(keyFile).incarnation).toBe(boundBefore);

    // another machine deletes the fleet and makes it again: this one is told nothing
    await recreate(op, fleet);
    const second = await join(m, fleet, await heldCode(op, fleet));

    expect(noted()).toContain("not reusing the fleet identity " + first.device.deviceId);
    expect(second.device.deviceId).not.toBe(first.device.deviceId);
    expect(loadOrCreateKeyPair(keyFile).publicKey).not.toBe(keyBefore);
    const bound = m.config.devices[second.device.deviceId]!.fleet_incarnation;
    expect(bound).toBeDefined();
    expect(bound).not.toBe(boundBefore);
    expect(FleetTrust.beside(keyFile).incarnation).toBe(bound);
    // the old identity is not kept beside it
    expect(m.config.devices[first.device.deviceId]).toBeUndefined();
  });

  test("the same when the gateway no longer knows the old device: the key pair of the earlier fleet is not carried into the new one", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    const m = machine();
    const first = await join(m, fleet, await heldCode(op, fleet));
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const keyBefore = loadOrCreateKeyPair(keyFile).publicKey;
    rejects.add(first.device.deviceId);
    await recreate(op, fleet);
    const hc = await heldCode(op, fleet);
    const second = await join(m, fleet, hc);
    expect(second.device.deviceId).not.toBe(first.device.deviceId);
    expect(loadOrCreateKeyPair(keyFile).publicKey).not.toBe(keyBefore);
    expect(noted()).toContain("dropping what this space kept of the fleet");
  });

  test("the same fleet, joined again: the identity and the key pair are kept", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    const m = machine();
    const first = await join(m, fleet, await heldCode(op, fleet));
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const keyBefore = loadOrCreateKeyPair(keyFile).publicKey;
    // the claim waits for the owner: a second code for the same fleet, the device has a request waiting already
    const err = await join(m, fleet, await heldCode(op, fleet)).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(noted()).toContain("reusing the fleet identity " + first.device.deviceId);
    expect(noted()).not.toContain("dropping what this space kept");
    expect(loadOrCreateKeyPair(keyFile).publicKey).toBe(keyBefore);
    expect(err?.message ?? "").not.toContain("earlier fleet");
  });

  test("a space marked stale (its fleet was deleted from this machine) joins with a new device and keys, and nothing else on the machine is touched", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    const m = machine();
    const first = await join(m, fleet, await heldCode(op, fleet), "s1");
    // another space of the same fleet on this machine, with files of its own
    const other = fleetKeyFile(m.configPath, fleet, "s2");
    writeFileSync(other, "other key");
    writeFileSync(other + ".trust.json", "{}");
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const keyBefore = loadOrCreateKeyPair(keyFile).publicKey;
    markDeviceStale(m.configPath, m.config, first.device.deviceId, gw.url);
    expect(m.config.devices[first.device.deviceId]!.fleet_stale).toBe(true);
    // nothing was deleted by the mark
    expect(existsSync(keyFile)).toBe(true);
    await recreate(op, fleet);
    const second = await join(m, fleet, await heldCode(op, fleet));
    expect(second.device.deviceId).not.toBe(first.device.deviceId);
    expect(loadOrCreateKeyPair(keyFile).publicKey).not.toBe(keyBefore);
    expect(readFileSync(other, "utf8")).toBe("other key");
    expect(existsSync(other + ".trust.json")).toBe(true);
  });
});

describe("prime fleets delete cleans what this machine kept of the fleet, space by space", () => {
  test("the spaces this machine has in the fleet on this gateway: identities marked stale (on disk too), their own keys removed; other spaces, other gateways and the owner key stay", async () => {
    const { op, fleet } = await createdFleet();
    const a = gw.device();
    const b = gw.device();
    const c = gw.device();
    const d = gw.device();
    op.config.devices[a.deviceId] = { token: a.token, gateway: gw.url, fleet, space: "s1", fleet_incarnation: "inc-1" };
    op.config.devices[b.deviceId] = { token: b.token, gateway: gw.url, fleet: "elsewhere", space: "s2", fleet_incarnation: "inc-2" };
    op.config.devices[c.deviceId] = { token: c.token, gateway: "https://other-gateway.example", fleet, space: "s3", fleet_incarnation: "inc-3" };
    op.config.devices[d.deviceId] = { token: d.token };
    writeFileSync(op.configPath, serializeConfig(op.config));
    const keys = { s1: fleetKeyFile(op.configPath, fleet, "s1"), s3: fleetKeyFile(op.configPath, fleet, "s3"), s4: fleetKeyFile(op.configPath, fleet, "s4") };
    for (const f of Object.values(keys)) {
      writeFileSync(f, "k");
      writeFileSync(f + ".trust.json", "{}");
    }
    const ownerFile = op.ownerKey(fleet);
    expect(existsSync(ownerFile)).toBe(true);

    await fleetsDelete(ctxOf(op, "delete", [fleet]));

    expect(existsSync(keys.s1)).toBe(false);
    expect(existsSync(keys.s1 + ".trust.json")).toBe(false);
    // a space of this fleet on another gateway, and a space this machine has no record of, are not this delete's
    expect(existsSync(keys.s3)).toBe(true);
    expect(existsSync(keys.s4)).toBe(true);
    expect(existsSync(ownerFile)).toBe(true);
    expect(op.config.devices[a.deviceId]).toMatchObject({ fleet, fleet_stale: true });
    expect(op.config.devices[a.deviceId]!.fleet_incarnation).toBeUndefined();
    expect(op.config.devices[b.deviceId]).toMatchObject({ fleet: "elsewhere", fleet_incarnation: "inc-2" });
    expect(op.config.devices[c.deviceId]!.fleet_stale).toBeUndefined();
    expect(op.config.devices[d.deviceId]!.fleet_stale).toBeUndefined();
    const onDisk = loadConfig(op.configPath);
    expect(onDisk.devices[a.deviceId]).toMatchObject({ fleet_stale: true });
    expect(onDisk.devices[c.deviceId]!.fleet_stale).toBeUndefined();
    expect(said()).toContain("identity for it is dropped");
  });

  test("a delete of a fleet this machine kept nothing of creates no config file", async () => {
    const { fleet } = await createdFleet();
    const bare = machine([], true);
    await fleetsDelete(ctxOf(bare, "delete", [fleet]));
    expect(existsSync(bare.configPath)).toBe(false);
  });
});

describe("a gateway's answer that a device has no place in its fleet only marks that device", () => {
  /** Two spaces of one fleet on one machine, each with its key pair and pins. */
  async function twoSpaces() {
    const { op, fleet } = await createdFleet();
    const m = machine();
    const s1 = await memberJoined(op, fleet, "s1", m);
    const s2 = await memberJoined(op, fleet, "s2", m);
    mkdirSync(join(m.configPath, ".."), { recursive: true });
    writeFileSync(m.configPath, serializeConfig(m.config));
    const snapshot = (j: { keyFile: string }) => ({ key: readFileSync(j.keyFile, "utf8"), trust: readFileSync(j.keyFile + ".trust.json", "utf8"), pin: FleetTrust.beside(j.keyFile).ownerFp });
    return { op, fleet, m, s1, s2, snapshot };
  }
  const spaceOf = (_m: Machine, j: { dev: { deviceId: string; token: string } }, name: string) => ({ gateway: gw.url, gateway_device: j.dev.deviceId, remote_token: j.dev.token, work_dir: join(dir, "work-" + name) }) as never;

  test("the owner removes one space: a sync of it says so and marks its device; the other space's key, pins and device are untouched, and nothing of the first is deleted", async () => {
    const { fleet, m, s1, s2, snapshot } = await twoSpaces();
    const before = { s1: snapshot(s1), s2: snapshot(s2) };
    expect(before.s2.pin).toBeDefined();
    delete (gw.world(fleet).data.get("members") as Record<string, unknown>)[s1.dev.deviceId];

    const err = await syncFleetSpace(m.configPath, fleet, "s1", spaceOf(m, s1, "s1")).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("no longer in the fleet " + fleet);
    expect(err?.message).toContain("this space's device");

    const disk = loadConfig(m.configPath);
    expect(disk.devices[s1.dev.deviceId]).toMatchObject({ fleet_stale: true });
    expect(disk.devices[s2.dev.deviceId]!.fleet_stale).toBeUndefined();
    expect(disk.devices[s2.dev.deviceId]!.fleet_incarnation).toBe(s2.incarnation);
    expect(snapshot(s2)).toEqual(before.s2);
    // the marked space keeps its files too: they go only at a fresh claim, or at a delete of the fleet from this machine
    expect(snapshot(s1)).toEqual(before.s1);
  });

  test("a forged answer (not a member, and `none`) from a gateway wipes nothing and the pins are still enforced", async () => {
    const { fleet, m, s1, snapshot } = await twoSpaces();
    const before = snapshot(s1);
    const filesBefore = readdirSync(join(m.configPath, "..", "fleets", fleet)).sort();
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = new URL(new Request(input as never).url).pathname;
      if (path === "/fleets/" + fleet + "/role") return Response.json({ member: false, primary: false, epoch: 0 });
      if (path === "/fleets/" + fleet + "/me") return Response.json({ ok: true, status: "none" });
      return real(input as never, init);
    }) as typeof fetch;
    try {
      const err = await syncFleetSpace(m.configPath, fleet, "s1", spaceOf(m, s1, "s1")).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toContain("no longer in the fleet");
    } finally {
      globalThis.fetch = real;
    }
    // the real gateway still says member, and everything that guards the member is as it was
    expect(await fleetStanding(gw.url, { deviceId: s1.dev.deviceId, token: s1.dev.token }, fleet)).toBe("member");
    expect(snapshot(s1)).toEqual(before);
    expect(readdirSync(join(m.configPath, "..", "fleets", fleet)).sort().filter((n) => n.includes("."))).toEqual(filesBefore.filter((n) => n.includes(".")));
  });

  test("a forged mark is taken off by a sync once the real gateway says the device is a member (and is the fleet it joined); a fleet it did not join keeps the mark", async () => {
    const { fleet, m, s1 } = await twoSpaces();
    markDeviceStale(m.configPath, m.config, s1.dev.deviceId, gw.url);
    expect(loadConfig(m.configPath).devices[s1.dev.deviceId]!.fleet_stale).toBe(true);
    // the device was bound to another incarnation: the fleet that says member is not the fleet it joined
    const real = loadConfig(m.configPath);
    real.devices[s1.dev.deviceId]!.fleet_incarnation = "another-incarnation";
    writeFileSync(m.configPath, serializeConfig(real));
    const kept = await syncFleetSpace(m.configPath, fleet, "s1", spaceOf(m, s1, "s1")).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(kept?.message).toContain("it is marked stale here");
    expect(loadConfig(m.configPath).devices[s1.dev.deviceId]!.fleet_stale).toBe(true);
    // bound to the incarnation the fleet shows: the mark goes, and the sync goes on (it fails later, there is no snapshot to take in)
    real.devices[s1.dev.deviceId]!.fleet_incarnation = s1.incarnation;
    writeFileSync(m.configPath, serializeConfig(real));
    const err = await syncFleetSpace(m.configPath, fleet, "s1", spaceOf(m, s1, "s1")).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message ?? "").not.toContain("stale");
    expect(loadConfig(m.configPath).devices[s1.dev.deviceId]!.fleet_stale).toBeUndefined();
  });

  test("a device marked on another gateway's answer is not marked for this gateway's fleet of the same name", async () => {
    const m = machine();
    m.config.devices.d1 = { token: "t", gateway: "https://one.example", fleet: "acme", space: "s1" };
    mkdirSync(join(m.configPath, ".."), { recursive: true });
    writeFileSync(m.configPath, serializeConfig(m.config));
    expect(markDeviceStale(m.configPath, m.config, "d1", "https://two.example")).toBe(false);
    expect(m.config.devices.d1!.fleet_stale).toBeUndefined();
    expect(markDeviceStale(m.configPath, m.config, "d1", "https://one.example/")).toBe(true);
    expect(loadConfig(m.configPath).devices.d1!.fleet_stale).toBe(true);
  });

  test("the standing of a device: a member, a device the fleet has no place for (deleted or removed), and no answer", async () => {
    const { op, fleet } = await createdFleet();
    const j = await memberJoined(op, fleet, "s1");
    expect(await fleetStanding(gw.url, { deviceId: j.dev.deviceId, token: j.dev.token }, fleet)).toBe("member");
    await fleetsDelete(ctxOf(op, "delete", [fleet]));
    expect(await fleetStanding(gw.url, { deviceId: j.dev.deviceId, token: j.dev.token }, fleet)).toBe("none");
    expect(await fleetStanding("http://127.0.0.1:1", { deviceId: j.dev.deviceId, token: j.dev.token }, fleet)).toBe("unknown");
  });

  test("forgetDeletedFleet with no spaces to forget touches no file", () => {
    const m = machine();
    expect(forgetDeletedFleet(m.configPath, m.config, "acme", gw.url)).toEqual({ devices: 0, spaces: [] });
  });
});

describe("a code used by this machine's own device", () => {
  test("another device of this machine that runs the join is told the machine already joined, with the next step; a stranger is still told someone else had it", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const code = parseInviteCodeV1(codeOf());
    const a = gw.device();
    const b = gw.device();
    const stranger = gw.device();
    const first = await claimInvite({ creds: { gateway: gw.url, deviceId: a.deviceId, deviceToken: a.token }, code, keysFor: () => memberClaimKeys(join(dir, "own-ka"), a.deviceId) });
    expect(first.status).toBe("member");
    const ours = new Map<string, string | undefined>([[a.deviceId, a.token], [b.deviceId, b.token]]);
    const err = await claimInvite({ creds: { gateway: gw.url, deviceId: b.deviceId, deviceToken: b.token }, code, keysFor: () => memberClaimKeys(join(dir, "own-kb"), b.deviceId), ownDevices: () => ours }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("this machine already joined with this code");
    expect(err?.message).toContain(a.deviceId);
    expect(err?.message).not.toContain("someone else had it");
    expect((err as { hint?: string }).hint).toContain("prime fleets status " + fleet);
    const theirs = new Map<string, string | undefined>([[stranger.deviceId, stranger.token]]);
    const other = await claimInvite({ creds: { gateway: gw.url, deviceId: stranger.deviceId, deviceToken: stranger.token }, code, keysFor: () => memberClaimKeys(join(dir, "own-kc"), stranger.deviceId), ownDevices: () => theirs }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(other?.message).toContain("someone else had it");
  });

  test("what is offered to a gateway as a device credential: remote identities of that gateway only, never a local space's token or another gateway's device", () => {
    const m = machine([{ deviceId: "d1", token: "t1" }]);
    m.config.devices.d2 = { token: "t2", gateway: "https://elsewhere.example" };
    m.config.devices["local-dev"] = { token: "LOCAL-DEVICE-SECRET", local_url: "http://127.0.0.1:7777/mcp" };
    m.config.spaces.s1 = { gateway: gw.url, gateway_device: "d3", remote_token: "t3" } as never;
    m.config.spaces.s2 = { id: "space-loc", token: "LOCAL-MCP-SECRET", local_url: "http://127.0.0.1:7778" } as never;
    m.config.spaces.s3 = { gateway: "https://elsewhere.example", gateway_device: "d4", remote_token: "t4" } as never;
    expect([...ownDeviceTokens(m.config, gw.url, {})]).toEqual([["d1", "t1"], ["d3", "t3"]]);
    // a device with no gateway is on the configured one, and on no other
    expect([...ownDeviceTokens(m.config, "https://elsewhere.example/", {})]).toEqual([["d2", "t2"], ["d4", "t4"]]);
    expect([...ownDeviceTokens(m.config, "https://third.example", {})]).toEqual([]);
  });
});

describe("prime fleets create says created only once the roster is kept", () => {
  /** A gateway that answers the roster posts with success and does not keep the `which`th (counting from 1), or the first `count`. */
  function dropping(which: (n: number) => boolean) {
    const real = globalThis.fetch;
    let seen = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/fleets/acme/roster" && which(++seen)) {
        return Response.json({ ok: true, n: 0, hash: "x" });
      }
      return real(input as never, init);
    }) as typeof fetch;
    return () => {
      globalThis.fetch = real;
    };
  }

  test("a genesis that was answered and not kept is posted again, and the fleet is made", async () => {
    const op = machine([gw.device()]);
    const restore = dropping((n) => n <= 1);
    try {
      await fleetsCreate(ctxOf(op, "create", ["acme"]));
    } finally {
      restore();
    }
    const entries = (gw.world("acme").data.get("roster") ?? []) as Array<{ entry: unknown[] }>;
    expect(entries.map((e) => e.entry[6])).toEqual(["genesis", "caller"]);
    expect(said()).toContain("created fleet");
  });

  test("a roster that is never kept is an error, and nothing says created", async () => {
    const op = machine([gw.device()]);
    const restore = dropping(() => true);
    const err = await fleetsCreate(ctxOf(op, "create", ["acme"])).then(
      () => undefined,
      (e: Error) => e,
    );
    restore();
    expect(err?.message).toContain("does not keep it");
    expect((err as { hint?: string }).hint).toContain("Run the same command again");
    expect(said()).not.toContain("created fleet");
    // the same command, once the gateway keeps what it is sent, finishes the fleet
    await fleetsCreate(ctxOf(op, "create", ["acme"]));
    expect(said()).toContain("went on with fleet");
    expect(((gw.world("acme").data.get("roster") ?? []) as unknown[]).length).toBe(2);
  });

  test("a caller entry that was answered and not kept is an error too: the fleet is not made, the genesis is kept", async () => {
    const op = machine([gw.device()]);
    const restore = dropping((n) => n === 2);
    const err = await fleetsCreate(ctxOf(op, "create", ["acme"])).then(
      () => undefined,
      (e: Error) => e,
    );
    restore();
    expect(err?.message).toContain("does not keep it");
    expect(said()).not.toContain("created fleet");
    expect(((gw.world("acme").data.get("roster") ?? []) as unknown[]).length).toBe(1);
  });
});

describe("a space with no code for a fleet", () => {
  test("is never made to create it: it is told to ask the owner for a code", async () => {
    const { fleet } = await createdFleet();
    const dev = gw.device();
    const m = machine([dev]);
    gw.calls.length = 0;
    const err = await setupFleetSpace(ctxOf(m, "x", []), { fleet, spaceName: "s1", gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token, create: true, approvalWaitMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("has no place for this machine's device");
    expect((err as { hint?: string }).hint).toContain("ask its owner for a code ('prime fleets invite " + fleet + "'");
    expect(gw.calls).not.toContain("POST /fleets/" + fleet);
  });

  test("a fleet that does not exist is not made from here either: the operator makes it, and the hint says so", async () => {
    const dev = gw.device();
    const m = machine([dev]);
    gw.calls.length = 0;
    const err = await setupFleetSpace(ctxOf(m, "x", []), { fleet: "nothing-here", spaceName: "s1", gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token, create: true, approvalWaitMs: 0 }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("has no place for this machine's device");
    expect((err as { hint?: string }).hint).toContain("the operator makes it: prime fleets create nothing-here");
    expect(gw.calls).not.toContain("POST /fleets/nothing-here");
  });

  test("the fleet's owner, with the owner device and no operator credential, makes its own invite", async () => {
    const dev = gw.device();
    const op = machine([dev]);
    await createdFleet("acme", op);
    // the same machine as the creator, now with no operator credential: only its device
    const bare = { ...op, config: { ...op.config, defaults: { gateway: gw.url } } } as Machine;
    const self = await openSelfJoin(ctxOf(bare, "create", ["acme"]), "acme", gw.url);
    expect(self).toBeDefined();
    // a machine that holds the owner key but whose device is nothing to the fleet is no owner: no self-join, and no crash
    const stranger = machine([gw.device()], false);
    const key = op.ownerKey("acme");
    const ctx = ctxOf(stranger, "create", ["acme"], { "owner-key": key });
    expect(await openSelfJoin(ctx, "acme", gw.url)).toBeUndefined();
  });
});

describe("a caller key that no device of this machine is the live caller of", () => {
  const callerCode = async (op: Machine, fleet: string): Promise<string> => {
    out.length = 0;
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    return codeOf();
  };
  const joinAs = async (m: Machine, fleet: string, op: Machine, flags: Record<string, string | boolean | string[]> = {}) => {
    const code = await callerCode(op, fleet);
    usePrompts({ interactive: () => false, secret: async () => code });
    out.length = 0;
    notes.length = 0;
    await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac", ...flags }));
  };
  const withKey = async <T>(file: string, run: () => Promise<T>): Promise<T> => {
    const saved = process.env.PRIME_CALLER_KEY;
    process.env.PRIME_CALLER_KEY = file;
    try {
      return await run();
    } finally {
      process.env.PRIME_CALLER_KEY = saved;
    }
  };
  const bare = (): Machine => {
    const m = machine([]);
    m.config = { ...m.config, defaults: { gateway: gw.url } } as never;
    return m;
  };
  const keyFiles = (file: string): string[] => readdirSync(join(file, "..")).filter((n) => n.startsWith(basename(file))).sort();

  /** The machine is a live caller of beta (through a device of its own), and its key is in acme's roster, claimed by a device that is gone. */
  async function scenario(name: string) {
    const keyPath = join(dir, name + ".pem");
    const op = machine([gw.device()]);
    await createdFleet("beta", op);
    await createdFleet("acme", op);
    const m = bare();
    await withKey(keyPath, async () => {
      await joinAs(m, "beta", op);
      // the key is claimed in acme by a device of another machine's config (which is then wiped)
      await joinAs(bare(), "acme", op);
    });
    return { op, m, keyPath };
  }

  test("is told, not renamed: nothing changes, and the fleets that list the old key are named", async () => {
    const { op, m, keyPath } = await scenario("r3-a");
    const before = readFileSync(keyPath, "utf8");
    await withKey(keyPath, async () => {
      const code = await callerCode(op, "acme");
      usePrompts({ interactive: () => false, secret: async () => code });
      const err = await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" })).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toContain("no device of this machine is the live caller for it in acme");
      expect(err?.message).toContain("the code was not used");
      const hint = (err as { hint?: string }).hint ?? "";
      expect(hint).toContain("--new-caller-key");
      expect(hint).toContain("beta");
    });
    expect(readFileSync(keyPath, "utf8")).toBe(before);
    expect(keyFiles(keyPath)).toEqual(["r3-a.pem"]);
    // this machine is still a live caller of beta
    const [id, entry] = Object.entries(m.config.devices)[0] as [string, { token: string }];
    const me = await fetch(gw.url + "/fleets/beta/me", { headers: { "x-prime-device": id, "x-device-token": entry.token } });
    expect(((await me.json()) as { status: string }).status).toBe("caller");
  });

  test("with --new-caller-key: the old key is set aside, a new one claims the code, and the other fleets that list the old key are said", async () => {
    const { op, m, keyPath } = await scenario("r3-b");
    const before = readFileSync(keyPath, "utf8");
    await withKey(keyPath, async () => {
      await joinAs(m, "acme", op, { "new-caller-key": true });
      expect(noted()).toContain("a new caller key was made for this code (--new-caller-key)");
      expect(noted()).toContain("beta");
      expect(noted()).toContain("roster add-caller");
    });
    const files = keyFiles(keyPath);
    expect(files.length).toBe(2);
    expect(readFileSync(join(keyPath, "..", files.find((f) => f.includes("replaced"))!), "utf8")).toBe(before);
    expect(readFileSync(keyPath, "utf8")).not.toBe(before);
    expect(said()).not.toContain("nothing to do");
  });

  test("no token of a local space, a local device or another gateway's device reaches the gateway, whichever path asks", async () => {
    const { op, m, keyPath } = await scenario("r3-e");
    m.config.devices["local-dev"] = { token: "LOCAL-DEVICE-SECRET", local_url: "http://127.0.0.1:7777/mcp" } as never;
    m.config.devices["far-dev"] = { token: "OTHER-GATEWAY-SECRET", gateway: "https://elsewhere.example" } as never;
    m.config.spaces.loc = { id: "space-loc", token: "LOCAL-MCP-SECRET", local_url: "http://127.0.0.1:7778" } as never;
    const sent: string[] = [];
    const routed = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.url.startsWith(gw.url)) sent.push(req.headers.get("x-device-token") ?? "");
      return routed(input as never, init);
    }) as typeof fetch;
    try {
      await withKey(keyPath, async () => {
        const code = await callerCode(op, "acme");
        usePrompts({ interactive: () => false, secret: async () => code });
        await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" })).catch(() => undefined);
      });
    } finally {
      globalThis.fetch = routed;
    }
    expect(sent.length).toBeGreaterThan(0);
    for (const secret of ["LOCAL-DEVICE-SECRET", "LOCAL-MCP-SECRET", "OTHER-GATEWAY-SECRET"]) expect(sent).not.toContain(secret);
  });

  test("another device of this machine is the live caller: the machine is allowed, as that device, and no key is touched", async () => {
    const keyPath = join(dir, "r3-c.pem");
    const op = machine([gw.device()]);
    await createdFleet("acme", op);
    const live = bare();
    await withKey(keyPath, async () => {
      await joinAs(live, "acme", op);
    });
    const [liveId, liveEntry] = Object.entries(live.config.devices)[0] as [string, { token: string }];
    const before = readFileSync(keyPath, "utf8");
    // this machine has another device first (the one a command with no --space speaks as), and the live one second
    const other = gw.device();
    const m = bare();
    m.config.devices = { [other.deviceId]: { token: other.token }, [liveId]: { token: liveEntry.token } } as never;
    await withKey(keyPath, async () => {
      await joinAs(m, "acme", op);
    });
    expect(said()).toContain("already allowed to call acme");
    expect(readFileSync(keyPath, "utf8")).toBe(before);
    expect(keyFiles(keyPath).filter((f) => f.includes("replaced"))).toEqual([]);
  });

  test("a device that is a member of the fleet is not the key's caller device", async () => {
    const keyPath = join(dir, "r3-d.pem");
    const op = machine([gw.device()]);
    await createdFleet("acme", op);
    const j = await memberJoined(op, "acme", "s1");
    // the key is listed in acme by another machine's device
    await withKey(keyPath, async () => {
      await joinAs(bare(), "acme", op);
    });
    const before = readFileSync(keyPath, "utf8");
    await withKey(keyPath, async () => {
      const code = await callerCode(op, "acme");
      usePrompts({ interactive: () => false, secret: async () => code });
      const err = await fleetsJoin(ctxOf(j.m, "join", [], { code: "-", device: j.dev.deviceId, token: j.dev.token, label: "mac" })).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toContain("no device of this machine is the live caller for it in acme");
    });
    expect(readFileSync(keyPath, "utf8")).toBe(before);
  });
});

describe("the push refusal of a key whose device is gone", () => {
  test("says the key is in the roster and no device holds it, and how to recover; another not-a-caller keeps the owner's step", () => {
    const device = describeGateway(new PushGatewayError("this key does not belong to the device that made the request", 403, "not-a-caller"), "acme");
    expect(device.message).toContain("is not a live caller of acme");
    expect(device.message).toContain("no device of this machine is registered for it");
    expect(device.hint).toContain("prime fleets join --code -");
    expect(device.hint).not.toContain("roster add-caller");
    const absent = describeGateway(new PushGatewayError("this key is not a caller or a member of the fleet's signed roster", 403, "not-a-caller"), "acme");
    expect(absent.hint).toContain("prime fleets roster add-caller acme");
  });
});
