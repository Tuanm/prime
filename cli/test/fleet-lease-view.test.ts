// What `prime fleets status` prints of the lease.
import { afterEach, describe, expect, test } from "bun:test";
import { GatewayClient } from "../src/client";
import { OfflineError } from "../src/errors";
import { leaseLines, readLeaseView } from "../src/fleet-lease-view";

const NOW = Date.parse("2026-12-01T10:10:00Z");

describe("the lease in status", () => {
  test("a holder whose link is up: who, since when, the epoch", () => {
    const lines = leaseLines({ holder: "acme-w1", linkUp: true, since: Date.parse("2026-12-01T10:00:00Z"), epoch: 3 }, NOW);
    expect(lines).toEqual(["lease: held by acme-w1, link up, since 2026-12-01 10:00:00Z (epoch 3)"]);
  });

  test("a holder whose link is down says so in the first line, and since when", () => {
    const lines = leaseLines({ holder: "acme-w1", linkUp: false, linkDownSince: Date.parse("2026-12-01T10:09:00Z"), epoch: 3 }, NOW);
    expect(lines[0]).toContain("held by acme-w1, LINK DOWN since 2026-12-01 10:09:00Z (60 s)");
    expect(leaseLines({ holder: "acme-w1", linkUp: false, linkDownSince: null }, NOW)[0]).toContain("LINK DOWN (not connected to the gateway now)");
  });

  test("this device is marked, and the last move says why the lease is where it is", () => {
    const lines = leaseLines(
      { holder: "acme-mac (anon-1)", holderIsYou: true, linkUp: true, move: { at: Date.parse("2026-12-01T10:05:00Z"), reason: "holder-offline", from: "acme-w1", to: "acme-mac (anon-1)" } },
      NOW,
    );
    expect(lines[0]).toContain("held by acme-mac (anon-1) (this device)");
    expect(lines[1]).toBe("  last move: 2026-12-01 10:05:00Z, holder-offline (the holder's link to the gateway stayed down), from acme-w1 to acme-mac (anon-1)");
  });

  test("nobody holds it: said, with the last move", () => {
    const lines = leaseLines({ holder: null, move: { at: NOW, reason: "released", from: "acme-w1" } }, NOW);
    expect(lines[0]).toBe("lease: nobody holds it right now");
    expect(lines[1]).toContain("released (the holder gave it up), from acme-w1");
  });

  test("what is not a lease is not read, and a field of the wrong kind is dropped", () => {
    expect(readLeaseView(undefined)).toBeUndefined();
    expect(readLeaseView("held")).toBeUndefined();
    expect(readLeaseView({ holder: 4 })).toBeUndefined();
    expect(readLeaseView({ holder: "a", linkUp: "yes", epoch: "3", move: { at: "x", reason: 1 } })).toEqual({ holder: "a" });
    expect(readLeaseView({ holder: "a", linkUp: false, linkDownSince: null })).toEqual({ holder: "a", linkUp: false, linkDownSince: null });
  });
});

describe("a call to a fleet whose primary is not connected", () => {
  const real = globalThis.fetch;
  afterEach(() => void (globalThis.fetch = real));
  const target = { deviceId: "laptop", fleet: "acme", gateway: "https://gw.test", deviceToken: "tok", timeoutMs: 5000 };
  const refuse = (body: unknown): void => {
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 503 })) as unknown as typeof fetch;
  };

  test("the first line is the gateway's own, naming the member and its link", async () => {
    refuse({ error: "the fleet's primary acme-w1 is not connected: its link to the gateway is down (for 42 s); the lease moves to a connected member once it has been down for 60 s", hint: "start or repair that member's connection" });
    const err = await new GatewayClient(target).rpc("ping").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OfflineError);
    const e = err as OfflineError;
    expect(e.message.split("\n")[0]).toBe("the fleet's primary acme-w1 is not connected: its link to the gateway is down (for 42 s); the lease moves to a connected member once it has been down for 60 s");
    expect(e.hint).toBe("start or repair that member's connection");
  });

  test("a gateway that says nothing keeps the old wording", async () => {
    refuse({});
    const e = (await new GatewayClient(target).rpc("ping").catch((x: unknown) => x)) as OfflineError;
    expect(e.message).toBe("the fleet's primary is not reachable right now");
  });
});
