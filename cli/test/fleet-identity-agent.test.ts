// What the agent does when the fleet has no place for a space's device: it marks that device and backs off, and makes no key, deletes no file.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { serializeConfig, loadConfig } from "../src/config";
import { credsFor } from "./fleet-fake-gateway";
import { applyTestTimeout } from "./setup";
import { finish, space, world } from "./helpers/fleet-replica-world";

applyTestTimeout();

/** The gateway says `none` of the device when it is asked who it is (the fake gateway has no such route). */
function saysNone(): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (new URL(new Request(input as never).url).pathname === "/fleets/x/me") return Response.json({ ok: true, status: "none" });
    return real(input as never, init);
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}

describe("a space whose device the fleet has no place for", () => {
  test("is marked stale once, deletes nothing, makes no new key at the next beat, and says what to do", async () => {
    const { heartbeat, STALE_RETRY_MS } = await import("../src/fleet-daemon");
    const w = await world();
    const restore = saysNone();
    try {
      const s = await space(w, "s1", { connected: false });
      const device = credsFor("s1");
      // the config the agent reads, with this space's device bound to the fleet
      mkdirSync(dirname(s.loop.configPath), { recursive: true });
      writeFileSync(
        s.loop.configPath,
        serializeConfig({ defaults: {}, devices: { s1: { token: "token", gateway: device.gateway, fleet: "x", space: "s1", fleet_incarnation: "inc-1" } }, spaces: {}, codeMcp: {} } as never),
      );
      const keyFile: string = s.paths.keyFile;
      writeFileSync(keyFile + ".trust.json", JSON.stringify({ ownerFp: "pinned" }));
      const pairOf = (): { publicKey: string; privateKey: string } => JSON.parse(readFileSync(keyFile, "utf8"));
      const key = pairOf();
      const trust = readFileSync(keyFile + ".trust.json", "utf8");

      // the fleet removes the device: its bootstrap is refused, and it is no member
      w.gateway.members.delete("s1");
      s.loop.primary = true;
      s.loop.lastBootstrap = 1;
      expect(await heartbeat(s.loop as never, () => undefined)).toBe(false);
      expect(loadConfig(s.loop.configPath).devices.s1).toMatchObject({ fleet_stale: true });
      // the member key pair is the one it was (a signing key may be added beside it, as at any ask)
      expect(pairOf().publicKey).toBe(key.publicKey);
      expect(pairOf().privateKey).toBe(key.privateKey);
      expect(readFileSync(keyFile + ".trust.json", "utf8")).toBe(trust);

      // the next beat asks nothing and makes no key, even if the key file is gone
      rmSync(keyFile);
      const asked = w.gateway.bootstraps;
      s.loop.primary = true;
      s.loop.lastBootstrap = 1;
      expect(await heartbeat(s.loop as never, () => undefined)).toBe(false);
      expect(w.gateway.bootstraps).toBe(asked);
      expect(existsSync(keyFile)).toBe(false);
      expect(s.loop.primary).toBe(false);
      expect(s.loop.refusedForMs).toBe(STALE_RETRY_MS);
    } finally {
      restore();
      finish(w);
    }
  }, 30_000);

  test("looks again every STALE_RETRY_MS: a fleet that has the device after all (and is the one it joined) takes the mark off, one that is not stays marked", async () => {
    const { heartbeat, STALE_RETRY_MS } = await import("../src/fleet-daemon");
    const w = await world();
    let incarnation = "inc-1";
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const path = new URL(new Request(input as never).url).pathname;
      if (path === "/fleets/x/me") return Response.json({ ok: true, status: "member" });
      if (path === "/fleets/x/role") return Response.json({ member: true, primary: false, epoch: 0, incarnation });
      return real(input as never, init);
    }) as typeof fetch;
    try {
      const s = await space(w, "s1", { connected: false });
      mkdirSync(dirname(s.loop.configPath), { recursive: true });
      // marked (by a forged answer, say) and bound to an incarnation
      writeFileSync(
        s.loop.configPath,
        serializeConfig({ defaults: {}, devices: { s1: { token: "token", gateway: credsFor("s1").gateway, fleet: "x", space: "s1", fleet_incarnation: "inc-1", fleet_stale: true } }, spaces: {}, codeMcp: {} } as never),
      );
      const beat = async (): Promise<boolean> => {
        s.loop.primary = true;
        s.loop.lastBootstrap = 1;
        return heartbeat(s.loop as never, () => undefined);
      };
      // before the time is up it asks nothing
      expect(await beat()).toBe(false);
      expect(loadConfig(s.loop.configPath).devices.s1!.fleet_stale).toBe(true);
      // the time is up, but the fleet that says member is not the one the device joined
      incarnation = "inc-2";
      s.loop.staleLooked = Date.now() - STALE_RETRY_MS - 1;
      expect(await beat()).toBe(false);
      expect(loadConfig(s.loop.configPath).devices.s1!.fleet_stale).toBe(true);
      // it is: the mark goes and the beat asks for the place
      incarnation = "inc-1";
      s.loop.staleLooked = Date.now() - STALE_RETRY_MS - 1;
      const asked = w.gateway.bootstraps;
      await beat();
      expect(loadConfig(s.loop.configPath).devices.s1!.fleet_stale).toBeUndefined();
      expect(s.loop.markedStale).toBe(false);
      expect(w.gateway.bootstraps).toBe(asked + 1);
    } finally {
      globalThis.fetch = real;
      finish(w);
    }
  }, 30_000);

  test("a device that is still a member is not marked by a refusal that is not about it", async () => {
    const { heartbeat } = await import("../src/fleet-daemon");
    const w = await world();
    const restore = (() => {
      const real = globalThis.fetch;
      // the gateway refuses the bootstrap (403) but, asked who the device is, says it is a member: nothing is marked
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (new URL(new Request(input as never).url).pathname === "/fleets/x/me") return Response.json({ ok: true, status: "member" });
        return real(input as never, init);
      }) as typeof fetch;
      return () => void (globalThis.fetch = real);
    })();
    try {
      const s = await space(w, "s1", { connected: false });
      mkdirSync(dirname(s.loop.configPath), { recursive: true });
      writeFileSync(s.loop.configPath, serializeConfig({ defaults: {}, devices: { s1: { token: "token", gateway: credsFor("s1").gateway, fleet: "x", space: "s1" } }, spaces: {}, codeMcp: {} } as never));
      w.gateway.members.delete("s1");
      s.loop.primary = true;
      s.loop.lastBootstrap = 1;
      await heartbeat(s.loop as never, () => undefined);
      expect(loadConfig(s.loop.configPath).devices.s1!.fleet_stale).toBeUndefined();
    } finally {
      restore();
      finish(w);
    }
  }, 30_000);
});
