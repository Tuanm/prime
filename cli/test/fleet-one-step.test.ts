// One-step joining, end to end against the gateway's own fleet object (see helpers/in-process-gateway.ts): a fleet is signed from the start,
// an invite is a code, and a code is all a machine needs. Every refusal is paired with the acceptance it guards, on the same fixture.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OPERATOR_TOKEN, inProcessGateway, type InProcessGateway } from "./helpers/in-process-gateway";
import { headWarning, claimWait, fleetsApprove, fleetsCreate, fleetsInvite, fleetsJoin, fleetsRevoke, fleetsRoster, fleetsSecure, openSelfJoin, prepareFleetCredentials, secureTiming, useAccessRunner } from "../src/fleets";
import { callerClaimKeys, claimInvite, memberClaimKeys, noteRosterHead, recordJoin } from "../src/fleet-claim";
import { deriveInviteKey, formatInviteCode, parseInviteCodeV1, signHeldClaim, verifyRegisterProof } from "../src/fleet-invite";
import { registerAnonymous } from "../src/connect";
import { registrationFor } from "../src/fleet-claim";
import { setupFleetSpace } from "../src/fleet-space";
import { readInvites } from "../src/fleet-invite-store";
import { loadOrCreateKeyPair, loadOrCreateSignKey } from "../src/fleet-agent";
import { fleetKeyFile } from "../src/fleets";
import { FleetTrust } from "../src/fleet-trust";
import { ownerFingerprint, readOwnerKey, verifyChain } from "../src/fleet-roster";
import { usePrompts } from "../src/prompt";
import type { Ctx } from "../src/context";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let gw: InProcessGateway;
let dir: string;
let home: string;
const savedHome = process.env.HOME;
const out: string[] = [];
const notes: string[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "one-step-"));
  home = join(dir, "home");
  process.env.HOME = home;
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
  secureTiming.pollMs = 10;
});
afterEach(() => {
  gw.uninstall();
  usePrompts({ interactive: () => false });
});

// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");
const said = (): string => plain(out.join("\n"));
const noted = (): string => plain(notes.join("\n"));

/** One machine: its own config (devices it has) and owner key directory. */
interface Machine {
  name: string;
  config: Ctx["config"];
  configPath: string;
  ownerKey: (fleet: string) => string;
}
let machines = 0;
function machine(devices: Array<{ deviceId: string; token: string }> = [], extra: Record<string, unknown> = {}): Machine {
  const name = "m" + ++machines;
  const root = join(dir, name);
  const config = { defaults: { gateway: gw.url, fleet_operator_token: OPERATOR_TOKEN, ...extra }, devices: Object.fromEntries(devices.map((d) => [d.deviceId, { token: d.token }])), spaces: {}, codeMcp: {} } as unknown as Ctx["config"];
  return { name, config, configPath: join(root, "config.yaml"), ownerKey: (fleet) => join(root, "owner-" + fleet + ".pem") };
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

async function chainOf(fleet: string, owner?: string) {
  const w = gw.world(fleet);
  const entries = (w.data.get("roster") ?? []) as Array<{ entry: any[]; sig: string }>;
  return { entries, v: entries.length > 0 ? verifyChain(entries, { fleet }) : (undefined as never), ops: entries.map((e) => e.entry[6] as string), owner };
}

/** A fleet made by `prime fleets create` on a machine that has one device (the owner device). */
async function createdFleet(fleet = "acme") {
  const dev = gw.device();
  const op = machine([dev]);
  await fleetsCreate(ctxOf(op, "create", [fleet]));
  gw.setHead(fleet, 3);
  return { op, dev, fleet };
}

describe("prime fleets create", () => {
  test("makes the fleet signed from the start: owner key, genesis, this machine's caller key, and the owner device", async () => {
    const { op, dev } = await createdFleet();
    const { v, ops } = await chainOf("acme");
    expect(ops).toEqual(["genesis", "caller"]);
    expect(v.callers.length).toBe(1);
    expect(v.callers[0]!.label).toMatch(/^operator@/);
    expect(ownerFingerprint(v.owner)).toBe(ownerFingerprint(readOwnerKey(op.ownerKey("acme")).publicKey));
    expect((gw.world("acme").data.get("meta") as { ownerDevice?: string }).ownerDevice).toBe(dev.deviceId);
    expect(said()).toContain("signed from the start");
    expect(said()).toContain("owner device " + dev.deviceId);
  });

  test("--no-caller leaves the caller out", async () => {
    const op = machine([gw.device()]);
    await fleetsCreate(ctxOf(op, "create", ["acme"], { "no-caller": true }));
    expect((await chainOf("acme")).ops).toEqual(["genesis"]);
  });

  test("goes on after a genesis that failed: the fleet is empty, the key is kept, and the same command finishes it", async () => {
    const op = machine([gw.device()]);
    // The gateway refuses the genesis once (as a gateway that is down for a moment would).
    const real = globalThis.fetch;
    let refused = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (!refused && req.method === "POST" && new URL(req.url).pathname === "/fleets/acme/roster") {
        refused = true;
        return Response.json({ error: "try again" }, { status: 503 });
      }
      return real(input as never, init);
    }) as typeof fetch;
    await expect(fleetsCreate(ctxOf(op, "create", ["acme"]))).rejects.toThrow(/did not take the roster entry 0/);
    globalThis.fetch = real;
    const keyThen = readFileSync(op.ownerKey("acme"), "utf8");
    expect((await chainOf("acme")).ops).toEqual([]);
    out.length = 0;
    await fleetsCreate(ctxOf(op, "create", ["acme"]));
    expect((await chainOf("acme")).ops).toEqual(["genesis", "caller"]);
    expect(readFileSync(op.ownerKey("acme"), "utf8")).toBe(keyThen);
    expect(said()).toContain("went on with fleet");
  });

  test("a fleet that has members is not taken over by create; one signed by another key is refused", async () => {
    const { fleet } = await createdFleet();
    const other = machine([gw.device()]);
    // Another machine, another key: the fleet is signed by a key that this machine does not have.
    await expect(fleetsCreate(ctxOf(other, "create", [fleet]))).rejects.toThrow(/signed by another key/);
    // The same machine again: nothing more is made.
    const again = await (async () => {
      const w = gw.world(fleet);
      return (w.data.get("roster") as unknown[]).length;
    })();
    expect(again).toBe(2);
  });

  test("registers the owner at the witness when it is named and this machine has the admin token; says what to do when it has not", async () => {
    const op = machine([gw.device()]);
    const seen: Array<{ url: string; auth: string | null; body: any }> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.url.startsWith("https://witness.test/")) {
        seen.push({ url: req.url, auth: req.headers.get("authorization"), body: await req.json() });
        return Response.json({ ok: true });
      }
      return real(input as never, init);
    }) as typeof fetch;
    try {
      // No token on this machine: nothing is sent, and the command to run later is printed.
      await fleetsCreate(ctxOf(op, "create", ["acme"], { witness: "https://witness.test" }));
      expect(seen.length).toBe(0);
      expect(said()).toContain("roster witness acme --register-owner");
      // With the token (a fake one): it is sent as a bearer, with the owner key, and never printed.
      process.env.PRIME_WITNESS_ADMIN_TOKEN = "fake-admin-token";
      out.length = 0;
      const op2 = machine([gw.device()]);
      await fleetsCreate(ctxOf(op2, "create", ["beta"], { witness: "https://witness.test" }));
      expect(seen.length).toBe(1);
      expect(seen[0]!.url).toBe("https://witness.test/owners");
      expect(seen[0]!.auth).toBe("Bearer fake-admin-token");
      expect(seen[0]!.body.owner).toBe(readOwnerKey(op2.ownerKey("beta")).publicKey);
      expect(said()).toContain("registered the owner key at the witness");
      expect(said()).not.toContain("fake-admin-token");
    } finally {
      delete process.env.PRIME_WITNESS_ADMIN_TOKEN;
      globalThis.fetch = real;
    }
  });
});

describe("the operator's credential", () => {
  test("a terminal signs in (--sso) and sends the person's Access token, not the operator token; --no-sso keeps the token", async () => {
    const op = machine([gw.device()]);
    const asked: string[] = [];
    useAccessRunner(async (cmd, args) => {
      asked.push(cmd + " " + args.join(" "));
      return { code: 0, out: "aaaa.bbbb.cccc\n" };
    });
    usePrompts({ interactive: () => true });
    const real = globalThis.fetch;
    const headers: Array<Record<string, string>> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.url.startsWith(gw.url)) headers.push(Object.fromEntries(req.headers));
      return real(input as never, init);
    }) as typeof fetch;
    try {
      await fleetsCreate(ctxOf(op, "create", ["acme"]));
      expect(asked.length).toBeGreaterThan(0);
      expect(headers[0]!["cf-access-token"]).toBe("aaaa.bbbb.cccc");
      expect(headers[0]!.authorization).toBeUndefined();
      headers.length = 0;
      await fleetsCreate(ctxOf(op, "create", ["beta"], { "no-sso": true }));
      expect(headers[0]!.authorization).toBe("Bearer " + OPERATOR_TOKEN);
      expect(headers[0]!["cf-access-token"]).toBeUndefined();
    } finally {
      globalThis.fetch = real;
      useAccessRunner(undefined);
    }
  });

  test("without a terminal the environment's token is used", async () => {
    const op = machine([gw.device()]);
    const real = globalThis.fetch;
    const headers: Array<Record<string, string>> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.url.startsWith(gw.url)) headers.push(Object.fromEntries(req.headers));
      return real(input as never, init);
    }) as typeof fetch;
    try {
      await fleetsCreate(ctxOf(op, "create", ["acme"]));
      expect(headers[0]!.authorization).toBe("Bearer " + OPERATOR_TOKEN);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("--operator-token <value> works and says it is deprecated (once); '-' reads the token from stdin and does not say it", async () => {
    const op = machine([gw.device()]);
    op.config = { ...op.config, defaults: { gateway: gw.url } } as never;
    const ctx = ctxOf(op, "create", ["acme"], { "operator-token": OPERATOR_TOKEN });
    await fleetsCreate(ctx);
    expect(noted()).toContain("--operator-token <value> is deprecated");
    expect(noted().match(/is deprecated/g)!.length).toBe(1);

    notes.length = 0;
    usePrompts({ interactive: () => false, stdin: async () => OPERATOR_TOKEN + "\n" });
    const piped = ctxOf(op, "create", ["beta"], { "operator-token": "-" });
    await prepareFleetCredentials(piped);
    expect(piped.parsed.flags.get("operator-token")).toBe(OPERATOR_TOKEN);
    await fleetsCreate(piped);
    expect(noted()).not.toContain("deprecated");
    expect((await chainOf("beta")).ops).toEqual(["genesis", "caller"]);
  });

  test("a wrong token is refused by the gateway, and no credential at all says what to set", async () => {
    const op = machine([gw.device()]);
    op.config = { ...op.config, defaults: { gateway: gw.url } } as never;
    delete (op.config.devices[Object.keys(op.config.devices)[0]!] as { token?: string }).token;
    await expect(fleetsCreate(ctxOf(op, "create", ["acme"]))).rejects.toThrow(/operator's credential|no credential/);
  });
});

/** The newest code printed. */
const codeOf = (): string => [...said().matchAll(/(pf1\.\S+)/g)].pop()![1]!;

describe("prime fleets invite and a machine that joins with the code", () => {
  test("chain mode: the code is an invite entry, a member claims with it, and the operator is not there", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const code = codeOf();
    expect(said()).toContain("nobody has to be online");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite"]);
    // A new machine: a space's device and its own key file. Only the code is known to it.
    const dev = gw.device();
    const m = machine([dev]);
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const parsed = parseInviteCodeV1(code);
    const creds = { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token };
    const outcome = await claimInvite({ creds, code: parsed, keysFor: () => memberClaimKeys(keyFile, dev.deviceId), label: "s1" });
    expect(outcome).toMatchObject({ mode: "chain", status: "member", role: "member", fleet });
    recordJoin(keyFile, creds, parsed, outcome);
    const { v, ops } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "invite", "claim"]);
    const t = v.tenures.find((x) => x.device === dev.deviceId)!;
    expect(t.xpub).toBe(loadOrCreateKeyPair(keyFile).publicKey);
    expect(t.spub).toBe(loadOrCreateSignKey(keyFile).publicKey);
    // pinned from the code, and the genesis's incarnation learnt
    expect(FleetTrust.ownerPinned(keyFile)).toBe(parsed.ownerFp);
    expect(readFileSync(keyFile + ".trust.json", "utf8")).toContain(v.incarnation);
    // the gateway holds it as a member, never as the owner
    expect((gw.world(fleet).data.get("members") as any)[dev.deviceId].role).toBe("member");
  });

  test("a code used twice: the second machine is told who had it, and exits with an error", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const parsed = parseInviteCodeV1(codeOf());
    const a = gw.device();
    const b = gw.device();
    const first = await claimInvite({ creds: { gateway: gw.url, deviceId: a.deviceId, deviceToken: a.token }, code: parsed, keysFor: () => memberClaimKeys(join(dir, "ka"), a.deviceId) });
    expect(first.status).toBe("member");
    const err = await claimInvite({ creds: { gateway: gw.url, deviceId: b.deviceId, deviceToken: b.token }, code: parsed, keysFor: () => memberClaimKeys(join(dir, "kb"), b.deviceId) }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("this code was used by device " + a.deviceId);
    expect(err?.message).toContain("at entry 3");
    expect((err as any).hint).toContain("prime fleets remove " + fleet + " --member " + a.deviceId);
  });

  test("a caller invite: `fleets join --code -` on a machine with nothing makes it a caller, pinned to the owner, and the claim is in the chain", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    const code = codeOf();
    const m = machine([]);
    m.config = { ...m.config, defaults: { gateway: gw.url } } as never;
    out.length = 0;
    usePrompts({ interactive: () => false, secret: async () => code });
    // another machine: its own caller key (the operator's machine's is in the roster already)
    const operatorKey = process.env.PRIME_CALLER_KEY;
    process.env.PRIME_CALLER_KEY = join(dir, "other-caller.pem");
    try {
      await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" }));
    } finally {
      process.env.PRIME_CALLER_KEY = operatorKey;
    }
    const { v, ops } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "invite", "claim"]);
    expect(v.callers.map((c) => c.label)).toContain("mac");
    expect(said()).toContain("this machine may call the fleet");
    // the device that was made for it proved the invite key, not the code: no code reached the gateway
    expect(gw.calls.some((c) => c.includes(code))).toBe(false);
  });
});

describe("a claim the gateway cannot take", () => {
  test("a caller key that the owner added by hand has no device linked to it: without a way to make a key, the claim says so and fails, sends no claim, and the code is not used", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    const parsed = parseInviteCodeV1(codeOf());
    const dev = gw.device();
    // this machine's caller key is the one the roster lists from the start (create added it), and no device of this machine claimed it
    const err = await claimInvite({ creds: { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token }, code: parsed, keysFor: () => callerClaimKeys(), label: "acme-ai" }).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/listed in the roster \(entry 1\), but no device of this machine is the live caller for it in acme/);
    expect(err?.message).toContain("the code was not used");
    expect((err as { hint?: string }).hint).toContain("--new-caller-key");
    expect((err as { hint?: string }).hint).toContain("PRIME_CALLER_KEY");
    // nothing was posted: the roster is as it was, and the invite is open still
    const { v, ops } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "invite"]);
    expect([...v.invites.values()].every((i) => i.claimedBy === undefined)).toBe(true);
    expect(gw.calls.some((c) => c.endsWith("/claim"))).toBe(false);
  });

  test("a caller whose key was claimed by this machine's device has nothing to claim again: it is said so, and the gateway lets the device through", async () => {
    const { op, fleet } = await createdFleet();
    const m = machine([]);
    m.config = { ...m.config, defaults: { gateway: gw.url } } as never;
    const operatorKey = process.env.PRIME_CALLER_KEY;
    // a key of its own: the operator's machine's is in the roster already
    process.env.PRIME_CALLER_KEY = join(dir, "again-caller.pem");
    try {
      await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
      const first = codeOf();
      usePrompts({ interactive: () => false, secret: async () => first });
      await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" }));
      expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite", "claim"]);
      // a second code, and the same machine joins with it
      out.length = 0;
      await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
      const second = codeOf();
      usePrompts({ interactive: () => false, secret: async () => second });
      await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" }));
      expect(said()).toContain("already allowed to call " + fleet);
      expect(said()).toContain("nothing to do");
      expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite", "claim", "invite"]);
      // and it is true: the device is let through as a caller
      const [deviceId, entry] = Object.entries(m.config.devices)[0] as [string, { token: string }];
      const me = await fetch(gw.url + "/fleets/" + fleet + "/me", { headers: { "x-prime-device": deviceId, "x-device-token": entry.token } });
      expect(((await me.json()) as { status: string }).status).toBe("caller");
      // a script can tell it from a claim
      out.length = 0;
      await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
      const third = codeOf();
      usePrompts({ interactive: () => false, secret: async () => third });
      out.length = 0;
      const written: string[] = [];
      const realWrite = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stdout.write;
      try {
        await fleetsJoin(ctxOf(m, "join", [], { code: "-", label: "mac" }, true));
      } finally {
        process.stdout.write = realWrite;
      }
      expect(JSON.parse(written.join(""))).toMatchObject({ role: "caller", status: "member", alreadyCaller: true, entry: 3 });
    } finally {
      process.env.PRIME_CALLER_KEY = operatorKey;
    }
  });

  test("a failure of the gateway when it is asked whether the device gets through is not a refusal of the key: run it again, the code is not used", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    const parsed = parseInviteCodeV1(codeOf());
    const dev = gw.device();
    const real = globalThis.fetch;
    let status = 502;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/me")) return Response.json({ error: "the gateway failed on this request: try again", code: "gateway-error" }, { status });
      return real(input, init);
    }) as typeof fetch;
    try {
      for (status of [502, 429, 404]) {
        // the operator's caller key is the one the roster lists from the start
        const err = await claimInvite({ creds: { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token }, code: parsed, keysFor: () => callerClaimKeys() }).then(
          () => undefined,
          (e: unknown) => e as Error,
        );
        expect(err?.message).toContain("could not ask the gateway whether this machine gets through");
        expect(err?.message).toContain("HTTP " + status);
        expect((err as { hint?: string }).hint).toBe("Run the command again.");
      }
    } finally {
      globalThis.fetch = real;
    }
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite"]);
  });

  test("the fleet's own token is a way in of its own: a listed caller key is allowed without asking who the device is, and nothing is posted", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    const parsed = parseInviteCodeV1(codeOf());
    const dev = gw.device();
    const real = globalThis.fetch;
    const asked: string[] = [];
    // The fleet's token is not something this gateway stand-in knows: what reads the roster is done as a device of its own, and every call is noted.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      asked.push((init?.method ?? "GET") + " " + new URL(url).pathname);
      const headers = new Headers(init?.headers);
      if (headers.get("x-prime-device") === fleet) {
        headers.set("x-prime-device", dev.deviceId);
        headers.set("x-device-token", dev.token);
      }
      return real(input, { ...init, headers });
    }) as typeof fetch;
    try {
      const outcome = await claimInvite({ creds: { gateway: gw.url, deviceId: fleet, deviceToken: "fleet-token" }, code: parsed, keysFor: () => callerClaimKeys() });
      expect(outcome).toMatchObject({ status: "member", role: "caller", alreadyCaller: true, n: 1 });
    } finally {
      globalThis.fetch = real;
    }
    expect(asked.some((c) => c.endsWith("/me"))).toBe(false);
    expect(asked.some((c) => c.startsWith("POST") && c.endsWith("/claim"))).toBe(false);
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite"]);
  });

  test("an error page that is not JSON is said as the gateway failing, with its status, and none of the page", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { caller: true }));
    const code = codeOf();
    const parsed = parseInviteCodeV1(code);
    const dev = gw.device();
    // a key of its own: the operator's machine's is in the roster already
    const operatorKey = process.env.PRIME_CALLER_KEY;
    process.env.PRIME_CALLER_KEY = join(dir, "html-caller.pem");
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/claim")) return new Response("<!DOCTYPE html>\n<!--[if lt IE 7]> <html class=\"no-js ie6 oldie\"> <![endif]-->", { status: 500, headers: { "content-type": "text/html" } });
      return real(input, init);
    }) as typeof fetch;
    try {
      const err = await claimInvite({ creds: { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token }, code: parsed, keysFor: () => callerClaimKeys() }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toBe("the gateway failed (HTTP 500)");
    } finally {
      globalThis.fetch = real;
      process.env.PRIME_CALLER_KEY = operatorKey;
    }
  });
});

describe("a gateway that cannot take invites as entries: the invite is held", () => {
  test("flag off: one line is printed, the code is held, and the claim is admitted by the waiting command with an `add` (old ops only)", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    const devA = gw.device();
    const m = machine([devA]);
    // the waiting `invite` is a separate task: it prints, then waits for the claim
    usePrompts({ interactive: () => true, yesNo: async () => true });
    const waiting = fleetsInvite(ctxOf(op, "invite", [fleet]));
    await Bun.sleep(40);
    expect(noted()).toContain("auto invites are not available here (the gateway has them off): this invite is held; this command waits and admits the claim (Ctrl-C: prime fleets approve acme later)");
    expect(noted().match(/auto invites are not available here/g)!.length).toBe(1);
    const parsed = parseInviteCodeV1(codeOf());
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const claimed = await claimInvite({ creds: { gateway: gw.url, deviceId: devA.deviceId, deviceToken: devA.token }, code: parsed, keysFor: () => memberClaimKeys(keyFile, devA.deviceId), label: "s1" });
    expect(claimed).toMatchObject({ mode: "held", status: "pending" });
    await waiting;
    const { ops } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "add"]);
    expect(said()).toContain("admitted " + devA.deviceId);
    expect(readInvites(op.ownerKey(fleet))[0]!.used?.device).toBe(devA.deviceId);
  });

  test("a chain post that the gateway refuses after all (members lack the cap) discards the secret and holds a fresh one, with the one line", async () => {
    const { op, fleet } = await createdFleet();
    // A member that does not say it reads invites: the advice said chain, the post says no (the race the fallback is for).
    const old = gw.device();
    const real = globalThis.fetch;
    let advised = false;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/fleets/acme/roster" && JSON.parse(await req.clone().text()).entry?.[6] === "invite" && !advised) {
        advised = true;
        return Response.json({ error: "a member does not read invites", code: "members-lack-cap", count: 1 }, { status: 409 });
      }
      return real(input as never, init);
    }) as typeof fetch;
    try {
      void old;
      await fleetsInvite(ctxOf(op, "invite", [fleet], { "no-wait": true }));
    } finally {
      globalThis.fetch = real;
    }
    expect(noted()).toContain("auto invites are not available here (members that lack the cap)");
    const records = readInvites(op.ownerKey(fleet));
    expect(records.length).toBe(1);
    expect(records[0]!.mode).toBe("held-auto");
    // the chain holds no invite: the refused one was never an entry
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);
    // and the held one is at the gateway for the code that was printed
    const parsed = parseInviteCodeV1(codeOf());
    expect(deriveInviteKey(parsed).publicKey).toBe(records[0]!.pub);
    expect(Object.keys(gw.world(fleet).data.get("heldInvites") as object)).toContain(records[0]!.pub);
  });
});

/** A machine that joins with a code: its own key file for the space, a device the gateway knows. */
async function joinWith(fleet: string, code: string, label: string) {
  const dev = gw.device();
  const m = machine([dev]);
  const keyFile = fleetKeyFile(m.configPath, fleet, label);
  const parsed = parseInviteCodeV1(code);
  const creds = { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token };
  const claim = () => claimInvite({ creds, code: parsed, keysFor: () => memberClaimKeys(keyFile, dev.deviceId), label });
  return { dev, m, keyFile, parsed, creds, claim };
}

describe("an invite that is approved claim by claim", () => {
  test("--approve with --yes is refused, and nothing is made", async () => {
    const { op, fleet } = await createdFleet();
    await expect(fleetsInvite(ctxOf(op, "invite", [fleet], { approve: true, yes: true }))).rejects.toThrow(/--yes cannot go with --approve/);
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);
    expect(readInvites(op.ownerKey(fleet)).length).toBe(0);
  });

  test("every claim is shown and asked about: a no leaves it pending, a yes signs the `add`; a terminal-less run signs nothing", async () => {
    const { op, fleet } = await createdFleet();
    const asked: string[] = [];
    let answer = false;
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), answer) });
    const waiting = fleetsInvite(ctxOf(op, "invite", [fleet], { approve: true, wait: true }));
    await Bun.sleep(30);
    expect(noted()).toContain("this invite is held: you are asked about each claim");
    const j = await joinWith(fleet, codeOf(), "s1");
    expect((await j.claim()).status).toBe("pending");
    await waiting;
    // asked, with the device, and said no: nothing was signed
    expect(asked.length).toBe(1);
    expect(asked[0]).toContain("admit " + j.dev.deviceId + " (s1) as a member?");
    expect(said()).toContain("device " + j.dev.deviceId);
    expect(said()).toContain("left pending");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);

    // no terminal: the claim is shown and left
    out.length = 0;
    usePrompts({ interactive: () => false });
    await fleetsApprove(ctxOf(op, "approve", [fleet]));
    expect(said()).toContain("nothing was signed: there is no terminal to ask at");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);

    // --yes does not answer for a person
    await expect(fleetsApprove(ctxOf(op, "approve", [fleet], { yes: true }))).rejects.toThrow(/--yes cannot answer for a person/);

    // yes: the add is signed
    out.length = 0;
    answer = true;
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), answer) });
    await fleetsApprove(ctxOf(op, "approve", [fleet]));
    expect(asked.length).toBe(2);
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "add"]);
    expect(said()).toContain("admitted " + j.dev.deviceId + " (s1) as member");
    expect((gw.world(fleet).data.get("members") as any)[j.dev.deviceId].role).toBe("member");
  });
});

describe("the mode is chosen from what the gateway says", () => {
  test("a 503 from the gateway on the chain invite falls back to a held one, with one line, and the code works", async () => {
    const { op, fleet } = await createdFleet();
    const real = globalThis.fetch;
    let refused = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/fleets/acme/roster" && JSON.parse(await req.clone().text()).entry?.[6] === "invite") {
        refused++;
        return Response.json({ error: "signed invites are off", code: "invites-off" }, { status: 503 });
      }
      return real(input as never, init);
    }) as typeof fetch;
    try {
      await fleetsInvite(ctxOf(op, "invite", [fleet], { "no-wait": true }));
    } finally {
      globalThis.fetch = real;
    }
    expect(refused).toBe(1);
    expect(notes.filter((l) => plain(l).includes("auto invites are not available here")).length).toBe(1);
    expect(noted()).toContain("(the gateway has them off)");
    expect(said()).toContain("held: this machine admits it");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);
    const j = await joinWith(fleet, codeOf(), "s1");
    expect((await j.claim()).status).toBe("pending");
  });

  test("when the gateway says chain, the roster takes the invite; --approve makes a held one even then", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    expect(noted()).not.toContain("auto invites are not available");
    expect(readInvites(op.ownerKey(fleet)).map((r) => r.mode)).toEqual(["chain"]);
    usePrompts({ interactive: () => true, yesNo: async () => false });
    const waiting = fleetsInvite(ctxOf(op, "invite", [fleet], { approve: true, wait: true }));
    await Bun.sleep(20);
    expect(readInvites(op.ownerKey(fleet)).map((r) => r.mode)).toEqual(["chain", "held-approve"]);
    const j = await joinWith(fleet, codeOf(), "s2");
    await j.claim();
    await waiting;
  });

  test("an invite is dated at the latest date of the chain when this machine's clock is behind it (the gateway takes it)", async () => {
    const { op, fleet } = await createdFleet();
    const before = (await chainOf(fleet)).v.maxAt;
    const realNow = Date.now;
    Date.now = () => realNow() - 3_600_000;
    try {
      await fleetsInvite(ctxOf(op, "invite", [fleet]));
    } finally {
      Date.now = realNow;
    }
    const after = await chainOf(fleet);
    expect(after.ops).toEqual(["genesis", "caller", "invite"]);
    expect(after.v.maxAt).toBe(before);
    // and a claim from a machine whose clock is right takes it
    const j = await joinWith(fleet, codeOf(), "s1");
    expect((await j.claim()).status).toBe("member");
  });
});

describe("a join whose roster gives the device's place to other keys", () => {
  test("is stopped: at the claim when the roster holds other keys than the machine claimed with, and at the first read as a member", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const parsed = parseInviteCodeV1(codeOf());
    const dev = gw.device();
    const m = machine([dev]);
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    const creds = { gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token };
    // The keys the machine believes are its own at the end are not the ones it claimed with.
    let asked = 0;
    const other = memberClaimKeys(join(dir, "other-keys"), dev.deviceId);
    const claimed = await claimInvite({ creds, code: parsed, keysFor: () => (asked++ === 0 ? memberClaimKeys(keyFile, dev.deviceId) : other), label: "s1" }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(claimed?.message).toContain("the roster holds other keys than this machine's for its claim");
    expect(claimed?.message).toContain("names another key (xpub) than this member");
    // The claim is in the roster all the same (the gateway took it): reading it as the member, with keys that are not the claim's, is refused too.
    const read = await noteRosterHead(join(dir, "third-keys"), creds, fleet).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(read?.message).toContain("this machine was admitted, and the roster it reads as a member is not one it can use");
    // With its own keys it reads it.
    await noteRosterHead(keyFile, creds, fleet);
  });
});

describe("the owner's machine signs for what the claim says, whatever the gateway lets through", () => {
  /** What a gateway that lies would answer for the claim of the invite: a claim made with the key given. */
  async function claimedWith(pickKey: (invite: ReturnType<typeof deriveInviteKey>) => ReturnType<typeof callerClaimKeys>["key"]) {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { "no-wait": true }));
    const parsed = parseInviteCodeV1(codeOf());
    const inviteKey = deriveInviteKey(parsed);
    const incarnation = (await chainOf(fleet)).v.incarnation;
    const dev = gw.device();
    const xpub = memberClaimKeys(join(dir, "liar-" + dev.deviceId), dev.deviceId).xpub;
    const forged = signHeldClaim(inviteKey, { fleet, incarnation, invitePub: inviteKey.publicKey, device: dev.deviceId, xpub, role: "member", at: Date.now(), label: null, key: pickKey(inviteKey) });
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(new Request(input as never).url);
      if (url.pathname.endsWith("/claims")) return Response.json({ ok: true, held: { form: forged.form, sig: forged.sig, pop: forged.pop }, deviceId: dev.deviceId, claimedAt: Date.now() });
      return real(input as never, init);
    }) as typeof fetch;
    return { op, fleet, restore: () => void (globalThis.fetch = real) };
  }

  test("a claim whose signing key is the invite's own is not signed", async () => {
    const t = await claimedWith((invite) => invite);
    try {
      await expect(fleetsApprove(ctxOf(t.op, "approve", [t.fleet]))).rejects.toThrow("1 claim(s) were not admitted");
    } finally {
      t.restore();
    }
    expect(said()).toContain("its signing key is the invite's own");
    expect((await chainOf(t.fleet)).ops).toEqual(["genesis", "caller"]);
  });

  test("a claim whose signing key is already a key of the chain (the operator's caller key) is not signed", async () => {
    const t = await claimedWith(() => callerClaimKeys().key);
    try {
      await expect(fleetsApprove(ctxOf(t.op, "approve", [t.fleet]))).rejects.toThrow("1 claim(s) were not admitted");
    } finally {
      t.restore();
    }
    expect(said()).toContain("its signing key is already a key of this fleet");
    expect((await chainOf(t.fleet)).ops).toEqual(["genesis", "caller"]);
  });
});

describe("what the operator signs against the head", () => {
  const seqOfInvite = async (fleet: string): Promise<number> => {
    const { entries } = await chainOf(fleet);
    return entries.filter((e) => e.entry[6] === "invite").at(-1)!.entry[11] as number;
  };

  test("an invite is from the snapshot the fleet is at, which the gateway's roster answer says to the operator", async () => {
    const { op, fleet } = await createdFleet();
    gw.setHead(fleet, 5);
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    expect(await seqOfInvite(fleet)).toBe(5);
    // a held invite's claim is signed as an add from the head as well
    gw.setHead(fleet, 8);
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    expect(await seqOfInvite(fleet)).toBe(8);
  });

  test("a gateway that does not say it: one warning, and the invite is from the start", async () => {
    const { op, fleet } = await createdFleet();
    gw.setHead(fleet, 5);
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const res = await real(input as never, init);
      if (new URL(new Request(input as never).url).pathname.endsWith("/roster") && res.status === 200) {
        const json = (await res.json()) as Record<string, unknown>;
        delete json.headSeq;
        return Response.json(json);
      }
      return res;
    }) as typeof fetch;
    const wrote: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => (wrote.push(String(chunk)), true)) as typeof process.stderr.write;
    headWarning.said = false;
    try {
      await fleetsInvite(ctxOf(op, "invite", [fleet]));
      await fleetsInvite(ctxOf(op, "invite", [fleet]));
    } finally {
      process.stderr.write = realWrite;
      globalThis.fetch = real;
    }
    expect(await seqOfInvite(fleet)).toBe(0);
    expect(wrote.filter((l) => l.includes("does not say which snapshot the fleet is at")).length).toBe(1);
  });
});

describe("how long an invite lasts", () => {
  test("--ttl takes a unit; for a signed roster a number alone is seconds, and more than an hour is refused", async () => {
    const { op, fleet } = await createdFleet();
    const exp = async (flags: Record<string, string>): Promise<number> => {
      out.length = 0;
      await fleetsInvite(ctxOf(op, "invite", [fleet], flags));
      return Number(/expires in (\d+)s/.exec(said())![1]);
    };
    expect(await exp({ ttl: "90s" })).toBeGreaterThan(85);
    expect(await exp({ ttl: "90s" })).toBeLessThanOrEqual(90);
    expect(await exp({ ttl: "2m" })).toBeGreaterThan(115);
    expect(await exp({ ttl: "120" })).toBeGreaterThan(115);
    expect(await exp({ ttl: "120000ms" })).toBeGreaterThan(115);
    await expect(fleetsInvite(ctxOf(op, "invite", [fleet], { ttl: "7200" }))).rejects.toThrow(/--ttl is a time from 1s to 1h/);
    await expect(fleetsInvite(ctxOf(op, "invite", [fleet], { ttl: "soon" }))).rejects.toThrow(/--ttl is a time from 1s to 1h/);
  });

  test("for an invite of the old kind a number alone is refused (it was milliseconds), and a unit says what is meant", async () => {
    const { op } = await openFleet("old", ["d1"]);
    const asked: Array<Record<string, unknown>> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.method === "POST" && new URL(req.url).pathname === "/fleets/old/invite") asked.push((await req.clone().json()) as Record<string, unknown>);
      return real(input as never, init);
    }) as typeof fetch;
    try {
      await expect(fleetsInvite(ctxOf(op, "invite", ["old"], { ttl: "600" }))).rejects.toThrow("--ttl needs a unit for this fleet's invite");
      await expect(fleetsInvite(ctxOf(op, "invite", ["old"], { ttl: "600000" }))).rejects.toThrow(/--ttl is a time from 1s to 1h/);
      expect(asked.length).toBe(0);
      await fleetsInvite(ctxOf(op, "invite", ["old"], { ttl: "600000ms" }));
      await fleetsInvite(ctxOf(op, "invite", ["old"], { ttl: "10m" }));
    } finally {
      globalThis.fetch = real;
    }
    expect(asked.map((b) => b.ttlMs)).toEqual([600000, 600000]);
  });
});

describe("the device that runs the fleet, with no operator credential", () => {
  test("makes an invite from a device that is the fleet's owner device and no member: the roster is read, the head is told, the code works", async () => {
    const { op, dev, fleet } = await createdFleet();
    gw.setHead(fleet, 6);
    // The same machine as far as the key goes, with only the device's own credential (no operator token).
    const runner = machine([dev]);
    runner.config = { ...runner.config, defaults: { gateway: gw.url } } as never;
    expect(Object.keys(gw.world(fleet).data.get("members") ?? {})).not.toContain(dev.deviceId);
    const ctx = ctxOf(runner, "invite", [fleet], { "owner-key": op.ownerKey(fleet) });
    await fleetsInvite(ctx);
    const { entries, ops } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "invite"]);
    expect(entries[2]!.entry[11]).toBe(6);
    const j = await joinWith(fleet, codeOf(), "s1");
    expect((await j.claim()).status).toBe("member");
  });
});

describe("an invite that is taken back", () => {
  test("revoke signs an `uninvite` for a chain invite and deletes a held one: neither can be claimed after", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const chainCode = codeOf();
    out.length = 0;
    // held (a person's yes is asked for each claim): not waited for here
    await fleetsInvite(ctxOf(op, "invite", [fleet], { approve: true, wait: false }));
    const heldCode = codeOf();
    out.length = 0;
    await fleetsRevoke(ctxOf(op, "revoke", [fleet]));
    expect(said()).toContain("revoked 2 invite(s)");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite", "uninvite"]);
    expect(readInvites(op.ownerKey(fleet)).every((r) => r.closed === true)).toBe(true);
    await expect((await joinWith(fleet, chainCode, "a")).claim()).rejects.toThrow(/withdrawn/);
    await expect((await joinWith(fleet, heldCode, "b")).claim()).rejects.toThrow(/not open/);
  });

  test("an invite that was used is not taken back: revoke says who has it", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const j = await joinWith(fleet, codeOf(), "s1");
    await j.claim();
    out.length = 0;
    await fleetsRevoke(ctxOf(op, "revoke", [fleet]));
    expect(said()).toContain("revoked 0 invite(s)");
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller", "invite", "claim"]);
  });
});

describe("a signed roster proves a member's place again", () => {
  async function fleetWithMember() {
    const base = await createdFleet();
    await fleetsInvite(ctxOf(base.op, "invite", [base.fleet]));
    const j = await joinWith(base.fleet, codeOf(), "s1");
    await j.claim();
    // another invite, still open: a re-proof must not close it
    await fleetsInvite(ctxOf(base.op, "invite", [base.fleet]));
    const open = parseInviteCodeV1(codeOf());
    out.length = 0;
    return { ...base, j, open };
  }
  const reprove = (op: Machine, fleet: string, device: string) => fleetsRoster(ctxOf(op, "roster", ["witness", fleet], { reprove: device, "owner-key": op.ownerKey(fleet) }));

  test("--reprove signs one `rotate` with the keys the member has: no owner-rotate, no change of the member, the open invite stays open", async () => {
    const { op, fleet, j, open } = await fleetWithMember();
    const membersBefore = JSON.stringify(gw.world(fleet).data.get("members"));
    const before = (await chainOf(fleet)).ops;
    await reprove(op, fleet, j.dev.deviceId);
    const after = await chainOf(fleet);
    expect(after.ops).toEqual([...before, "rotate"]);
    expect(after.ops).not.toContain("owner-rotate");
    expect(JSON.stringify(gw.world(fleet).data.get("members"))).toBe(membersBefore);
    expect(said()).toContain("signed the place of " + j.dev.deviceId + " again");
    const pub = deriveInviteKey(open).publicKey;
    expect(after.v.invites.get(pub)!.closedBy).toBeUndefined();
    expect(after.v.invites.get(pub)!.claimedBy).toBeUndefined();
    // the invite still works
    const k = await joinWith(fleet, formatCode(open), "s2");
    expect((await k.claim()).status).toBe("member");
  });

  test("--reprove is refused while a key change waits for the device, and for a device that is not in the roster", async () => {
    const { op, fleet, j } = await fleetWithMember();
    const w = gw.world(fleet);
    w.data.set("pending", { [j.dev.deviceId]: { deviceId: j.dev.deviceId, requestedAt: Date.now(), keyChange: true, pubkey: "x", spub: "y" } });
    const ops = (await chainOf(fleet)).ops;
    await expect(reprove(op, fleet, j.dev.deviceId)).rejects.toThrow("a key change is waiting for " + j.dev.deviceId + ": approve or decline it first");
    await expect(reprove(op, fleet, "nobody")).rejects.toThrow(/is not a member in the signed roster/);
    expect((await chainOf(fleet)).ops).toEqual(ops);
  });
});

const formatCode = (c: Parameters<typeof formatInviteCode>[0]): string => formatInviteCode(c);

// A fleet from before signed rosters: members that joined with a key, and no roster.
async function openFleet(fleet: string, devices: string[], opts: { paused?: boolean } = {}) {
  const op = machine([gw.device()]);
  const post = await fetch(gw.url + "/fleets/" + fleet, { method: "POST", headers: { authorization: "Bearer " + OPERATOR_TOKEN, "content-type": "application/json" }, body: "{}" });
  if (!post.ok) throw new Error("could not make the open fleet: " + post.status + " " + (await post.text()));
  const w = gw.world(fleet);
  const keys: Record<string, { xpub: string; spub: string }> = {};
  const members: Record<string, unknown> = {};
  for (const d of devices) {
    const file = join(dir, "open-" + fleet + "-" + d);
    keys[d] = { xpub: loadOrCreateKeyPair(file).publicKey, spub: loadOrCreateSignKey(file).publicKey };
    members[d] = { deviceId: d, role: "member", addedAt: Date.now() - 1000, addedBy: "operator", pubkey: keys[d]!.xpub, label: "label-" + d };
  }
  w.data.set("members", members);
  if (opts.paused) await gw.pause(fleet);
  return { op, keys, w };
}
// A roll-call opened by hand, so that keys can be told before secure first reads the table.
const openRollCall = async (fleet: string) => {
  const res = await fetch(gw.url + "/fleets/" + fleet + "/roll-call", { method: "POST", headers: { authorization: "Bearer " + OPERATOR_TOKEN, "content-type": "application/json" }, body: "{}" });
  if (!res.ok) throw new Error("roll-call refused: " + res.status);
};
const tellKeys = async (fleet: string, device: string, spub: string) => {
  const res = await gw.noteKeys(fleet, device, { spub, caps: ["invite1"] });
  if (!res.ok) throw new Error("note refused: " + res.status);
};

describe("prime fleets secure", () => {
  test("a paused fleet: the roll-call is opened, the keys are waited for, the table is shown, a yes signs the genesis and the adds, and the fleet stays paused", async () => {
    const { op, keys, w } = await openFleet("old", ["d1", "d2"], { paused: true });
    gw.onRollCall = (f) => void Promise.all([tellKeys(f, "d1", keys.d1!.spub), setTimeout(() => void tellKeys(f, "d2", keys.d2!.spub), 40)]);
    const asked: string[] = [];
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), true) });
    await fleetsSecure(ctxOf(op, "secure", ["old"]));
    expect(gw.calls).toContain("POST /fleets/old/roll-call");
    expect(said()).toContain("opened a roll-call");
    expect(said()).toContain("waiting for label-d2");
    expect(said()).toMatch(/d1\s+label-d1\s+member/);
    expect(said()).toContain("to add");
    expect(asked).toEqual(["Sign these 2 member(s) into a roster of old? (a signed fleet does not go back to an open one)"]);
    const { ops, v } = await chainOf("old");
    expect(ops).toEqual(["genesis", "add", "add", "caller"]);
    expect(v.tenures.map((t) => t.device).sort()).toEqual(["d1", "d2"]);
    expect((w.data.get("meta") as { disabled?: boolean }).disabled).toBe(true);
    expect(said()).toContain("the roster of old is signed");
    expect(said()).toContain("still paused");
    expect(said()).toContain("prime fleets trust pin old --space label-d1 --owner " + ownerFingerprint(readOwnerKey(op.ownerKey("old")).publicKey));
    // the owner is pinned for replies from this gateway
    expect(readFileSync(process.env.PRIME_FLEET_OWNERS!, "utf8")).toContain(ownerFingerprint(readOwnerKey(op.ownerKey("old")).publicKey).replaceAll("-", ""));
  });

  test("a member that does not answer in time: nothing is signed, nothing is asked, and the error names it", async () => {
    const { op, keys } = await openFleet("old", ["d1", "d2"], { paused: true });
    gw.onRollCall = (f) => void tellKeys(f, "d1", keys.d1!.spub);
    const asked: string[] = [];
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), true) });
    await expect(fleetsSecure(ctxOf(op, "secure", ["old"], { wait: "150ms" }))).rejects.toThrow("these members have not told the gateway their keys: d2. Nothing was signed.");
    expect(asked).toEqual([]);
    expect((await chainOf("old")).ops).toEqual([]);
    expect(existsSync(op.ownerKey("old"))).toBe(false);
    // --without leaves it out, and the rest is signed
    await fleetsSecure(ctxOf(op, "secure", ["old"], { wait: "150ms", without: ["d2"], yes: true, expect: "1" }));
    expect((await chainOf("old")).v.tenures.map((t) => t.device)).toEqual(["d1"]);
  });

  test("a no signs nothing; no terminal and no --yes shows the table and signs nothing; --expect that is wrong signs nothing", async () => {
    const { op, keys } = await openFleet("old", ["d1", "d2"]);
    await tellKeys("old", "d1", keys.d1!.spub).catch(() => undefined);
    const w = gw.world("old");
    const members = w.data.get("members") as Record<string, any>;
    for (const d of ["d1", "d2"]) members[d].spub = keys[d]!.spub;
    w.data.set("members", members);
    usePrompts({ interactive: () => true, yesNo: async () => false });
    await fleetsSecure(ctxOf(op, "secure", ["old"]));
    expect(said()).toContain("nothing was signed");
    usePrompts({ interactive: () => false });
    out.length = 0;
    await fleetsSecure(ctxOf(op, "secure", ["old"]));
    expect(said()).toContain("nothing was signed or sent: there is no terminal to ask at");
    await expect(fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true }))).rejects.toThrow("--yes needs --expect <n>: the number of members you compared");
    await expect(fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true, expect: "3" }))).rejects.toThrow("the fleet has 2 member(s) now, and --expect said 3: nothing was signed");
    expect((await chainOf("old")).ops).toEqual([]);
    await fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true, expect: "2" }));
    expect((await chainOf("old")).ops).toEqual(["genesis", "add", "add", "caller"]);
  });

  test("a member that offered two signing keys is not signed, whatever --yes says, until the one that is its own is named", async () => {
    const { op, keys } = await openFleet("old", ["d1"], { paused: true });
    const planted = loadOrCreateSignKey(join(dir, "planted")).publicKey;
    // Both keys are told before secure reads the table, so it cannot see the first without the second.
    await openRollCall("old");
    await tellKeys("old", "d1", keys.d1!.spub);
    await tellKeys("old", "d1", planted);
    await expect(fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true, expect: "1" }))).rejects.toThrow(/offered two signing keys, and nothing was signed/);
    expect(said()).toContain("TWO SIGNING KEYS");
    expect(said()).toContain("--accept d1=" + ownerFingerprint(keys.d1!.spub));
    expect((await chainOf("old")).ops).toEqual([]);
    await fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true, expect: "1", accept: ["d1=" + ownerFingerprint(keys.d1!.spub)] }));
    expect((await chainOf("old")).v.tenures[0]!.spub).toBe(keys.d1!.spub);
  });

  test("a second signing key offered while the operator is deciding is not signed over", async () => {
    const { op, keys } = await openFleet("old", ["d1"], { paused: true });
    await openRollCall("old");
    await tellKeys("old", "d1", keys.d1!.spub);
    const planted = loadOrCreateSignKey(join(dir, "planted2")).publicKey;
    usePrompts({ interactive: () => true, yesNo: async () => (await tellKeys("old", "d1", planted), true) });
    await expect(fleetsSecure(ctxOf(op, "secure", ["old"], { "no-sso": true }))).rejects.toThrow(/changed after the table was shown, and nothing was signed/);
    expect((await chainOf("old")).ops).toEqual([]);
  });

  test("registers the owner at the witness at the end", async () => {
    const { op, keys } = await openFleet("old", ["d1"]);
    gw.world("old").data.set("members", { d1: { ...(gw.world("old").data.get("members") as any).d1, spub: keys.d1!.spub } });
    const seen: Array<{ auth: string | null; owner: string }> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (req.url.startsWith("https://witness.test/")) {
        seen.push({ auth: req.headers.get("authorization"), owner: ((await req.json()) as any).owner });
        return Response.json({ ok: true });
      }
      return real(input as never, init);
    }) as typeof fetch;
    process.env.PRIME_WITNESS_ADMIN_TOKEN = "fake-admin-token";
    try {
      await fleetsSecure(ctxOf(op, "secure", ["old"], { yes: true, expect: "1", witness: "https://witness.test" }));
    } finally {
      delete process.env.PRIME_WITNESS_ADMIN_TOKEN;
      globalThis.fetch = real;
    }
    expect(seen).toEqual([{ auth: "Bearer fake-admin-token", owner: readOwnerKey(op.ownerKey("old")).publicKey }]);
  });
});

describe("a machine that holds the owner key joins its own space without a code", () => {
  test("one held invite is made, the space claims it, and one `add` is signed; the code is never printed", async () => {
    const { op, fleet } = await createdFleet();
    const self = await openSelfJoin(ctxOf(op, "create", [fleet]), fleet, gw.url);
    expect(self).toBeDefined();
    const j = await joinWith(fleet, formatCode(self!.code), "mine");
    const claimed = await j.claim();
    expect(claimed).toMatchObject({ mode: "held", status: "pending" });
    await self!.admit();
    const { ops, v } = await chainOf(fleet);
    expect(ops).toEqual(["genesis", "caller", "add"]);
    expect(v.tenures.some((t) => t.device === j.dev.deviceId)).toBe(true);
    expect(said()).not.toContain("pf1.");
  });

  test("a machine without the owner key has no self-join", async () => {
    const { fleet } = await createdFleet();
    const other = machine([gw.device()]);
    expect(await openSelfJoin(ctxOf(other, "create", [fleet]), fleet, gw.url)).toBeUndefined();
  });
});

describe("a code is all a space needs", () => {
  test("a code for another fleet than --fleet is refused before anything is made", async () => {
    const { spacesCreate } = await import("../src/spaces");
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const code = codeOf();
    const ctx = ctxOf(op, "x", [], { code, fleet: "other", name: "s1" });
    await expect(spacesCreate(ctx, "test")).rejects.toThrow("the code is for the fleet acme, and --fleet says other");
  });
});

describe("a space that is given only a code", () => {
  test("its device is registered with the invite key's proof, not with the code", async () => {
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet]));
    const code = codeOf();
    const parsed = parseInviteCodeV1(code);
    const bodies: Array<Record<string, any>> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as never, init);
      if (new URL(req.url).pathname === "/api/devices/anonymous") bodies.push((await req.clone().json()) as Record<string, any>);
      return real(input as never, init);
    }) as typeof fetch;
    try {
      const device = await registerAnonymous(gw.url, undefined, registrationFor(parsed));
      expect(device.deviceId).toMatch(/^anon-/);
    } finally {
      globalThis.fetch = real;
    }
    expect(bodies.length).toBe(1);
    const b = bodies[0]!;
    expect(Object.keys(b).sort()).toEqual(["fleet", "invite", "proof", "ts"]);
    expect(b.fleet).toBe(fleet);
    expect(b.invite).toBe(deriveInviteKey(parsed).publicKey);
    expect(verifyRegisterProof(fleet, b.invite, b.ts, b.proof)).toBe(true);
    expect(JSON.stringify(b)).not.toContain(code);
    expect(JSON.stringify(b)).not.toContain(parsed.secret.toString("base64url"));
  });

  test("a held code: the space claims it, learns the owner and the fleet from the code, and waits as pending (nothing was signed for it yet)", async () => {
    gw.env.FLEET_SIGNED_INVITES = "";
    const { op, fleet } = await createdFleet();
    await fleetsInvite(ctxOf(op, "invite", [fleet], { "no-wait": true }));
    const code = parseInviteCodeV1(codeOf());
    const dev = gw.device();
    const m = machine([dev]);
    const setup = await setupFleetSpace(ctxOf(m, "x", []), { fleet, spaceName: "s1", gateway: gw.url, deviceId: dev.deviceId, deviceToken: dev.token, invite: code, create: false, approvalWaitMs: 0 });
    expect(setup.role).toBe("pending");
    const keyFile = fleetKeyFile(m.configPath, fleet, "s1");
    expect(FleetTrust.ownerPinned(keyFile)).toBe(code.ownerFp);
    // the claim is at the gateway, for the owner's machine to sign for
    const waiting = await fetch(gw.url + "/fleets/" + fleet + "/claims?invite=" + encodeURIComponent(deriveInviteKey(code).publicKey), { headers: { authorization: "Bearer " + OPERATOR_TOKEN } });
    expect(waiting.status).toBe(200);
    expect((await chainOf(fleet)).ops).toEqual(["genesis", "caller"]);
  });
});
