import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { chooseRoute } from "../src/fleet-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFetched, loadOrCreateKeyPair, publish, pull } from "../src/fleet-agent";
import { applyReady, positions, prefetch, promote, replicaMode, type PlaceAnswer } from "../src/fleet-replica";
import { COLLECT_GRACE_MS } from "../src/fleet-store";
import { reportApplied, reportBackoff } from "../src/fleet-transport";
import { credsFor, fingerprint, sameTree } from "./fleet-fake-gateway";
import { applyTestTimeout } from "./setup";
import { type World, world, finish, space, baseline, runRounds } from "./helpers/fleet-replica-world";

applyTestTimeout();

describe("what the socket says", () => {
  test("a head news without a manifest, from a gateway that does not name it, still parses", async () => {
    const { parseFleetEvent } = await import("../src/fleet-events");
    expect(parseFleetEvent('{"type":"head","seq":4}')).toEqual({ type: "head", seq: 4 });
    expect(parseFleetEvent('{"type":"head","seq":4,"manifestKey":"fleets/x/manifests/abc"}')).toEqual({
      type: "head",
      seq: 4,
      manifestKey: "fleets/x/manifests/abc",
    });
    expect(parseFleetEvent('{"type":"head","seq":4,"manifestKey":7}')).toEqual({ type: "head", seq: 4 });
  });
});

describe("a report that did not get through", () => {
  const quick = (): (() => void) => {
    const saved = [...reportBackoff.delays];
    reportBackoff.delays = [0, 0];
    return () => void (reportBackoff.delays = saved);
  };

  test("a replica whose report was lost says it again at its next try, and takes the lease", async () => {
    const restore = quick();
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      w.gateway.primary = ""; // the primary is gone for good; the head will not move again

      const ask = async (): Promise<PlaceAnswer> => {
        const res = await fetch("http://fake/fleets/x/bootstrap", { method: "POST", headers: { "x-prime-device": "r1" }, body: "{}" } as RequestInit);
        const b = (await res.json()) as { role?: string; reason?: string; catchUpTo?: number };
        return { primary: b.role === "primary", ...(b.reason ? { reason: b.reason } : {}), ...(b.catchUpTo ? { catchUpTo: b.catchUpTo } : {}) };
      };
      const catchUp = async (): Promise<void> => {
        await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
        await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save, { report: true });
      };
      // The first report is lost, every attempt of it.
      w.gateway.failApplied = 3;
      await expect(promote({ takePlace: ask, catchUp })).rejects.toThrow("could not tell the fleet");
      expect(r.state.seq).toBe(4); // the work tree is written and recorded
      expect(w.gateway.applied.get("r1")).toBe(1);
      // The next try finds nothing to apply, and still says where it is.
      expect(await promote({ takePlace: ask, catchUp })).toBe("primary");
      expect(w.gateway.applied.get("r1")).toBe(4);
    } finally {
      restore();
      finish(w);
    }
  });

  test("a primary whose report of its own publish was lost can publish again", async () => {
    const restore = quick();
    const w = await world();
    try {
      await w.publishNext();
      w.gateway.failApplied = 3; // the report after the next publish never arrives
      const second = await w.publishNext();
      expect(second.seq).toBe(2);
      expect(w.gateway.applied.get("primary-device")).toBe(1);
      // An older gateway refuses "catch up first"; the member says where it is and publishes.
      const third = await w.publishNext();
      expect(third.seq).toBe(3);
      expect(w.gateway.applied.get("primary-device")).toBe(3);
    } finally {
      restore();
      finish(w);
    }
  });

  test("a report is retried, and says so when it cannot get through", async () => {
    const restore = quick();
    const w = await world();
    try {
      w.gateway.failApplied = 2;
      expect(await reportApplied(credsFor("primary-device"), "x", 1)).toBe(true);
      expect(w.gateway.applied.get("primary-device")).toBe(1);
      w.gateway.failApplied = 5;
      await expect(reportApplied(credsFor("primary-device"), "x", 2)).rejects.toThrow("status 503");
      w.gateway.failApplied = 0;
      // A refusal that asking again cannot change is not repeated.
      const before = w.gateway.requests.get("POST applied") ?? 0;
      await expect(reportApplied(credsFor("stranger"), "x", 1)).resolves.toBe(true); // the fake accepts anyone
      expect((w.gateway.requests.get("POST applied") ?? 0) - before).toBe(1);
    } finally {
      restore();
      finish(w);
    }
  });
});

describe("a member that came back with a new key", () => {
  // The key file is lost and made again, and the fleet records the new key.
  const rotate = (w: World, r: ReturnType<World["replica"]>) => {
    rmSync(r.paths.keyFile);
    w.gateway.members.get(r.id)!.pubkey = loadOrCreateKeyPair(r.paths.keyFile).publicKey;
  };

  async function stuck(w: World) {
    const r = w.replica("r1");
    await w.publishNext();
    await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
    await w.publishNext();
    await w.publishNext(); // sealed for the old key
    rotate(w, r);
    const whole = await w.publishNext(); // the roster gained a key: a whole tree, and the change, for the new one
    expect(whole.full).toBe(true);
    return r;
  }

  test("is not sent through snapshots that were sealed for the key it had", async () => {
    const w = await world();
    try {
      const r = await stuck(w);
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(4);
      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.applied.seq).toBe(4);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });

  test("finds its way too when the snapshots do not say which key they were sealed for", async () => {
    const w = await world();
    try {
      w.gateway.stripKeyIds = true; // a publisher from before the fingerprint
      const r = await stuck(w);
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(4);
    } finally {
      finish(w);
    }
  });

  test("the route only goes through what the member's own key opens", () => {
    const m = (seq: number, keyId: string | undefined, over: Partial<Parameters<typeof chooseRoute>[0][number]> = {}) =>
      ({
        fleet: "x", seq, tipCommit: "c" + seq, tree: "t" + seq, packKey: "fleets/x/packs/p" + seq, packHash: "p", full: false,
        packBytes: 10, senderPublicKey: "k", epoch: 1, createdAt: 0,
        wrapped: [{ memberId: "me", wrapped: "w", ...(keyId ? { keyId } : {}) }], ...over,
      }) as Parameters<typeof chooseRoute>[0][number];
    const walked = [
      m(4, "NEW", { full: true, packBytes: 900, delta: { packKey: "fleets/x/packs/d4", packHash: "d", bytes: 10 } }),
      m(3, "OLD"),
      m(2, "OLD"),
    ];
    // A member holding seq 1, with the new key: the old-key snapshots are no steps.
    const route = chooseRoute(walked, 1, { memberId: "me", keyId: "NEW" })!;
    expect(route.map((s) => [s.manifest.seq, s.whole])).toEqual([[4, true]]);
    // With no fingerprint to compare (an older snapshot), the id decides.
    expect(chooseRoute([m(3, undefined), m(2, undefined)], 1, { memberId: "me", keyId: "NEW" })!.length).toBe(2);
    // Snapshots up to a failed step are out.
    expect(chooseRoute([m(4, undefined, { full: true, packBytes: 900 }), m(3, undefined), m(2, undefined)], 1, { memberId: "me", skipThrough: 3 })!.map((s) => s.manifest.seq)).toEqual([4]);
  });
});

describe("a member that joined and has nothing sealed for it yet", () => {
  test("is told so after reading one manifest, not the whole retained history", async () => {
    const w = await world(6);
    try {
      for (let i = 0; i < 36; i++) await w.publishNext(); // a checkpoint at 32, whole tree and change
      const r = w.replica("newcomer");
      w.gateway.requests.clear();
      let message = "";
      try {
        await prefetch(credsFor("newcomer"), "x", r.paths, r.state, r.save);
      } catch (err) {
        message = String(err);
      }
      expect(message).toContain("no snapshot sealed for this member yet");
      expect(w.gateway.requests.get("GET manifests") ?? 0).toBeLessThanOrEqual(2);

      // The same without an index to start from.
      w.gateway.indexEnabled = false;
      w.gateway.requests.clear();
      await expect(prefetch(credsFor("newcomer"), "x", r.paths, r.state, r.save)).rejects.toThrow("no snapshot sealed for this member yet");
      expect(w.gateway.requests.get("GET manifests") ?? 0).toBe(1);

      // The primary notices the roster and publishes again: now there is something.
      await w.publishNext();
      const got = await prefetch(credsFor("newcomer"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(37);
    } finally {
      finish(w);
    }
  }, 60_000);
});

describe("a replica that takes over knows who the fleet was sealed for", () => {
  test("it does not take the fleet for changed: no whole tree, no snapshot for nothing", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree, ...(s.roster !== undefined ? { roster: s.roster } : {}) }));
      const second = await w.publishNext();
      for (let i = 0; i < 2; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      w.gateway.primary = "";
      const outcome = await promote({
        takePlace: async () => {
          const res = await fetch("http://fake/fleets/x/bootstrap", { method: "POST", headers: { "x-prime-device": "r1" }, body: "{}" } as RequestInit);
          const b = (await res.json()) as { role?: string; reason?: string; catchUpTo?: number };
          return { primary: b.role === "primary", ...(b.reason ? { reason: b.reason } : {}), ...(b.catchUpTo ? { catchUpTo: b.catchUpTo } : {}) };
        },
        catchUp: async () => {
          await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save, { report: true });
        },
      });
      expect(outcome).toBe("primary");
      // The roster of the snapshot it applied is the one it publishes from.
      expect(r.state.roster).toBe(second.roster);
      writeFileSync(join(r.paths.work, "new.txt"), "from the new primary");
      const next = await publish(credsFor("r1"), "x", r.paths, r.state.base!, r.state.seq!, 2, r.state.roster);
      expect(next.full).toBe(false);
    } finally {
      finish(w);
    }
  });
});

describe("a look at the head that gets no answer", () => {
  test("is not taken for another member having won", async () => {
    const w = await world();
    try {
      await w.publishNext();
      w.replica("late"); // the next snapshot is a whole tree with a change beside it
      let heads = 0;
      const handle = w.gateway.handle.bind(w.gateway);
      w.gateway.handle = async (creds, method, path, body, search) => {
        // The look just before the upload fails, and so does the second try.
        if (method === "GET" && path.endsWith("/head") && ++heads >= 2 && heads <= 3) return new Response("{}", { status: 503 });
        return handle(creds, method, path, body, search);
      };
      const next = await w.publishNext();
      expect(next.seq).toBe(2);
      expect(next.full).toBe(true);
    } finally {
      finish(w);
    }
  });

  test("one failed look is asked again, and a real mismatch still refuses", async () => {
    const w = await world();
    try {
      await w.publishNext();
      w.replica("late");
      let heads = 0;
      const handle = w.gateway.handle.bind(w.gateway);
      w.gateway.handle = async (creds, method, path, body, search) => {
        if (method === "GET" && path.endsWith("/head")) {
          heads++;
          if (heads === 2) return new Response("{}", { status: 503 });
          if (heads === 3 && w.gateway.head) return Response.json({ head: { ...w.gateway.head, seq: w.gateway.head.seq + 1 } });
        }
        return handle(creds, method, path, body, search);
      };
      await expect(w.publishNext()).rejects.toThrow("head moved while publishing");
    } finally {
      finish(w);
    }
  });
});

describe("a publish that is refused", () => {
  test("does not leave a change pack behind when the head moved before it was uploaded", async () => {
    const w = await world();
    try {
      await w.publishNext();
      // The next snapshot is a whole tree with a change beside it (a member joined).
      w.replica("late");
      let heads = 0;
      const handle = w.gateway.handle.bind(w.gateway);
      w.gateway.handle = async (creds, method, path, body, search) => {
        // The second look at the head (just before the upload) finds another snapshot on top.
        if (method === "GET" && path.endsWith("/head") && ++heads === 2 && w.gateway.head) {
          return Response.json({ head: { ...w.gateway.head, seq: w.gateway.head.seq + 1 } });
        }
        return handle(creds, method, path, body, search);
      };
      await expect(w.publishNext()).rejects.toThrow("head moved while publishing");
      expect(w.gateway.requests.get("POST packs") ?? 0).toBe(0);
    } finally {
      finish(w);
    }
  });
});

describe("snapshots the gateway lets go of while a catch-up runs", () => {
  test("the catch-up is planned again from what it kept, and the member is told it happened", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 5; i++) await w.publishNext();
      // The pack of seq 4 is gone when it is asked for (let go meanwhile), and back after.
      const handle = w.gateway.handle.bind(w.gateway);
      let gone = true;
      w.gateway.handle = async (creds, method, path, body, search) => {
        if (gone && method === "GET" && path.includes("/packs/")) {
          const wanted = [...w.gateway.payloads.keys()].find((k) => path.endsWith("/" + k.split("/").pop()));
          const manifest = [...w.gateway.payloads.entries()].find(([k, v]) => k.includes("/manifests/") && wanted && v.toString().includes(wanted));
          if (manifest && JSON.parse(manifest[1].toString()).seq === 4) {
            gone = false;
            return new Response("{}", { status: 404 });
          }
        }
        return handle(creds, method, path, body, search);
      };
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(6);
      expect(got.evicted).toBe(1);
      expect(r.state.fetchedSeq).toBe(6);
    } finally {
      finish(w);
    }
  });

  test("a gateway that keeps letting go says so instead of looping", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      const handle = w.gateway.handle.bind(w.gateway);
      w.gateway.handle = async (creds, method, path, body, search) =>
        method === "GET" && path.includes("/packs/") ? new Response("{}", { status: 404 }) : handle(creds, method, path, body, search);
      await expect(prefetch(credsFor("r1"), "x", r.paths, r.state, r.save)).rejects.toThrow("let go by the gateway");
    } finally {
      finish(w);
    }
  });
});

describe("an apply that was stopped before it was recorded", () => {
  test("is recorded next time, and the fleet's files are not taken for the member's own edits", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      // The work tree is written ... and the member is stopped before it says so.
      const { applied, fetched } = positions(r.state);
      await applyFetched(r.paths, applied, fetched);
      expect(r.state.seq).toBe(1);

      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.applied.seq).toBe(4);
      expect(done!.kept).toBeUndefined();
      expect(r.state.seq).toBe(4);
      expect(w.gateway.applied.get("r1")).toBe(4);
      expect(readdirSync(join(r.paths.work, "..")).filter((n) => n.startsWith("local-change-"))).toEqual([]);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });
});

describe("what the state says was fetched but is not in the store", () => {
  test("is fetched again from what is there, instead of failing for ever", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(r.state.fetchedSeq).toBe(4);

      // Something cleaned the store (a git gc by hand, with the fetched snapshot unreferenced).
      const long = new Date(Date.now() - 2 * COLLECT_GRACE_MS);
      const walk = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) walk(join(dir, e.name));
          else utimesSync(join(dir, e.name), long, long);
        }
      };
      walk(join(r.paths.gitDir, "objects"));
      const { collectStore } = await import("../src/fleet-store");
      await collectStore(r.paths.gitDir, [r.state.base]);

      await w.publishNext();
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(5);
      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.applied.seq).toBe(5);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });
});

describe("the member's state file", () => {
  test("is replaced whole, never rewritten in place, and leaves nothing beside it", async () => {
    const { readFleetState, writeFleetState, fleetStateDir } = await import("../src/fleets");
    const root = mkdtempSync(join(tmpdir(), "fleet-state-"));
    try {
      const configPath = join(root, "config.json");
      mkdirSync(fleetStateDir(configPath, "x", "s"), { recursive: true });
      writeFleetState(configPath, "x", "s", { seq: 1, base: "a" });
      const file = join(fleetStateDir(configPath, "x", "s"), "state.json");
      // As a bigint: a file number on Windows is wider than a number can hold, and two near ones would be equal.
      const before = statSync(file, { bigint: true }).ino;
      writeFleetState(configPath, "x", "s", { seq: 2, base: "b", roster: "r" });
      // A reader that opened the old one keeps a whole file; the new one is another file.
      expect(statSync(file, { bigint: true }).ino).not.toBe(before);
      expect(readFleetState(configPath, "x", "s")).toEqual({ seq: 2, base: "b", roster: "r" });
      expect(readdirSync(fleetStateDir(configPath, "x", "s")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a claim and the pace of the agent's rounds", () => {
  async function two() {
    const { loopSleepMs } = await import("../src/fleet-daemon");
    return loopSleepMs;
  }

  test("a primary that was current when the lease was freed does not keep claiming: its rounds go at the poll's pace", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const s = await baseline(w, "r1"); // applied == head
      w.gateway.primary = "";
      s.loop.claim = true; // what a lease-free sets
      await s.round();
      expect(s.loop.primary).toBe(true);
      expect(s.loop.claim).toBe(false);
      expect(loopSleepMs(s.loop, 1500)).toBe(s.loop.events.connected ? 30_000 : 1500);
      s.loop.events = { connected: false } as never;
      expect(loopSleepMs(s.loop, 1500)).toBe(1500);
    } finally {
      finish(w);
    }
  });

  test("a stopped or paused space does not wake its round for a claim", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      s.loop.claim = true;
      s.loop.claimAt = Date.now() - 1000;
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(1500);
      s.loop.paused = true;
      expect(loopSleepMs(s.loop, 1500)).toBeGreaterThanOrEqual(60_000);
    } finally {
      finish(w);
    }
  });

  test("a paused member with a socket says it is here every few hours, and not before", async () => {
    const { PAUSED_PRESENCE_MS } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.paused = true;
      s.loop.lastBootstrap = Date.now();
      const before = w.gateway.bootstraps;
      await s.round();
      expect(w.gateway.bootstraps).toBe(before);
      s.loop.lastBootstrap = Date.now() - PAUSED_PRESENCE_MS - 1000;
      w.gateway.paused = true;
      await s.round();
      expect(w.gateway.bootstraps).toBe(before + 1);
      // Told it is paused, it stays so and does not ask again at once.
      expect(s.loop.paused).toBe(true);
      await s.round();
      expect(w.gateway.bootstraps).toBe(before + 1);
    } finally {
      finish(w);
    }
  });

  test("a failed request while the lease is free does not put a replica with a socket to sleep for minutes", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.claim = true;
      s.loop.claimAt = Date.now() - 1000;
      s.loop.failures = 1;
      // Back-off from the poll's pace (3 s), not from the five minutes an idle replica with a socket sleeps.
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(30_000);
      s.loop.failures = 3;
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(30_000);
      expect(loopSleepMs(s.loop, 1500)).toBeGreaterThanOrEqual(10_000);
      // Without a claim an idle replica with a socket sleeps long, as it should.
      s.loop.claim = false;
      expect(loopSleepMs(s.loop, 1500)).toBeGreaterThanOrEqual(60_000);
    } finally {
      finish(w);
    }
  });

  test("a failing round waits as the back-off says, claim pending or not", async () => {
    const loopSleepMs = await two();
    const { roundSleepMs } = await import("../src/fleet-events");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      s.loop.claim = true;
      s.loop.claimAt = Date.now() - 1000; // due since a while
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(15_000);
      s.loop.failures = 4;
      const waits = loopSleepMs(s.loop, 1500);
      expect(waits).toBeGreaterThanOrEqual(24_000);
      // Not the 200 ms of a claim that is due, whatever failed; and bounded by the failing round's own maximum.
      expect(waits).toBeLessThanOrEqual(roundSleepMs({ paused: false, connected: false, pollMs: 15_000, failures: 30 }));
    } finally {
      finish(w);
    }
  });

  test("a refusal that says when to ask again is waited for while a claim is pending", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      s.loop.claim = true;
      s.loop.claimAt = Date.now() - 1000;
      s.loop.failures = 1;
      expect(loopSleepMs(s.loop, 1500)).toBeLessThan(10_000);
      // The gateway answered 429 with retry-after: 90.
      s.loop.refusedForMs = 90_000;
      expect(loopSleepMs(s.loop, 1500)).toBeGreaterThanOrEqual(90_000);
      // Not for ever: the round's own maximum still bounds it.
      s.loop.refusedForMs = 3_600_000;
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(5 * 60_000);
    } finally {
      finish(w);
    }
  });

  test("what a refusal asked for is waited for through the real request, and forgotten once another outcome comes", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      const orig = w.gateway.handle.bind(w.gateway);
      let mode: "refuse" | "drop" | "ok" = "refuse";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (w.gateway as any).handle = async (creds: any, method: string, path: string, ...rest: any[]) => {
        if (path.includes("/bootstrap")) {
          if (mode === "refuse") return new Response(JSON.stringify({ error: "slow down" }), { status: 429, headers: { "retry-after": "90" } });
          if (mode === "drop") throw new Error("connection reset");
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (orig as any)(creds, method, path, ...rest);
      };
      const askAgain = async (): Promise<void> => {
        s.loop.claim = true;
        s.loop.claimAt = 0;
        await s.round().catch(() => undefined);
      };
      await askAgain();
      expect(s.loop.refusedForMs).toBe(90_000);
      s.loop.failures = 1;
      expect(loopSleepMs(s.loop, 1500)).toBeGreaterThanOrEqual(90_000);
      // The next request is lost on the way: the old retry-after no longer says anything about the gateway.
      mode = "drop";
      await askAgain();
      expect(s.loop.refusedForMs).toBeUndefined();
      expect(loopSleepMs(s.loop, 1500)).toBeLessThan(30_000);
      // And an answer that is not a refusal clears it too.
      mode = "refuse";
      await askAgain();
      expect(s.loop.refusedForMs).toBe(90_000);
      mode = "ok";
      await askAgain();
      expect(s.loop.refusedForMs).toBeUndefined();
    } finally {
      finish(w);
    }
  });

  test("a member that can never catch up asks a few times and stops claiming, and a healthy replica takes over", async () => {
    const loopSleepMs = await two();
    const w = await world();
    try {
      const healthy = await baseline(w, "r1");
      for (let i = 0; i < 3; i++) await w.publishNext();
      healthy.loop.headDirty = true;
      await healthy.round(); // fetched, not applied
      // A member that is admitted while no primary is up: nothing is sealed for it.
      const stuck = await space(w, "newcomer", { connected: false });
      w.gateway.primary = ""; // the primary is gone
      healthy.loop.claim = true;
      stuck.loop.claim = true;

      w.gateway.requests.clear();
      const spaces = [stuck, healthy];
      const { rounds } = await runRounds(spaces, loopSleepMs, 10);
      expect(healthy.loop.primary).toBe(true);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(healthy.paths.work))).toBe(true);
      // It asked for its place as a replica does (every fifteen seconds), not every round of a claim.
      expect(rounds[0]!).toBeLessThan(200);
      expect(w.gateway.bootstraps).toBeLessThan(120);
    } finally {
      finish(w);
    }
  }, 60_000);
});

describe("a renewal that hangs", () => {
  test("is given up after a sixth of the lease, at most ten seconds, so two in a row cannot use up the lease", async () => {
    const { placeTimeoutMs } = await import("../src/fleet-daemon");
    expect(placeTimeoutMs(30_000)).toBe(5_000);
    expect(placeTimeoutMs(45_000)).toBe(7_500);
    expect(placeTimeoutMs(60_000)).toBe(10_000);
    expect(placeTimeoutMs(180_000)).toBe(10_000);
    expect(placeTimeoutMs(undefined)).toBe(7_500);
    expect(placeTimeoutMs(1_000)).toBe(500);
    // Two hung renewals and the retries between them, at the shortest lease the gateway keeps, are well inside it.
    expect(2 * (placeTimeoutMs(30_000) + 2_000)).toBeLessThan(30_000 - 10_000);
  });

  test("ends with the request, frees the ask for a place, and the next beat comes at the interval from the start of this one", async () => {
    const { heartbeat, nextBeatDelayMs } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "p1", { connected: false });
      s.loop.primary = true;
      s.loop.leaseMs = 3_000; // a request is cut at half a second
      s.loop.lastBootstrap = 1;
      w.gateway.hangBootstraps = true;
      const began = Date.now();
      expect(await heartbeat(s.loop as never, () => undefined)).toBe(false);
      expect(Date.now() - began).toBeLessThan(2_500);
      expect(s.loop.placing).toBeFalsy();
      // The gateway answers again: the next renewal goes through.
      w.gateway.hangBootstraps = false;
      expect(await heartbeat(s.loop as never, () => undefined)).toBe(true);
    } finally {
      finish(w);
    }
    // The interval counts from the start of the beat before: a renewal that took 4 s of 10 is followed 6 s later.
    expect(nextBeatDelayMs(true, 10_000, 2_000, 4_000)).toBe(6_000);
    expect(nextBeatDelayMs(true, 10_000, 2_000, 12_000)).toBe(0);
    expect(nextBeatDelayMs(true, 10_000, 2_000)).toBe(10_000);
    // A renewal that failed is tried again after the retry, whatever it took.
    expect(nextBeatDelayMs(false, 10_000, 2_000, 4_000)).toBe(2_000);
  }, 30_000);
});

describe("a whole tree that is published", () => {
  test("is said in the round's report with why, and in the agent's log", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
      await s.round();
      expect(s.said).toContain("published 1");
      // A member joins: the next snapshot is sealed for it, as a whole tree.
      w.gateway.seed("newcomer", loadOrCreateKeyPair(join(w.root, "newcomer.key")).publicKey);
      writeFileSync(join(s.paths.work, "made.txt"), "changed\n");
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      await s.round();
      const said = s.said.find((t) => t.startsWith("published 2"));
      expect(said).toMatch(/^published 2 \(whole tree: the members changed \(/);
    } finally {
      finish(w);
    }
  }, 30_000);
});

describe("a publish that is left for the next round", () => {
  test("keeps what the round took pending, and the next round publishes it as a delta", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
      await s.round();
      expect(s.said).toContain("published 1");
      writeFileSync(join(s.paths.work, "made.txt"), "changed once\n");
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      w.gateway.failManifestReads = 2;
      await expect(s.round()).rejects.toThrow(/left for the next round/);
      expect(s.loop.dirty).toBe(true);
      expect(w.gateway.head!.seq).toBe(1);
      s.loop.lastBootstrap = Date.now();
      await s.round();
      expect(s.said).toContain("published 2");
      expect(w.gateway.head!.seq).toBe(2);
    } finally {
      finish(w);
    }
  }, 30_000);
});

describe("a gateway that keeps answering 503 for the head's manifest", () => {
  async function primaryAtOne(w: World) {
    const s = await space(w, "r1");
    w.gateway.primary = "r1";
    s.loop.primary = true;
    s.loop.dirty = true;
    s.loop.lastBootstrap = Date.now();
    writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
    await s.round();
    expect(s.said).toContain("published 1");
    return s;
  }
  const edit = (s: Awaited<ReturnType<typeof primaryAtOne>>, n: number): void => {
    writeFileSync(join(s.paths.work, "made.txt"), "edit " + n + "\n");
    s.loop.dirty = true;
    s.loop.lastBootstrap = Date.now();
  };

  test("holds the publish for three rounds, names the same paths again, and then publishes a whole tree that says why", async () => {
    const { noteChangedPath } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await primaryAtOne(w);
      w.gateway.manifestStatus = 503;
      for (let n = 1; n <= 3; n++) {
        edit(s, n);
        noteChangedPath(s.loop, "made.txt");
        await expect(s.round()).rejects.toThrow(/left for the next round/);
        expect(s.loop.dirty).toBe(true);
        expect([...(s.loop.changed ?? [])]).toEqual(["made.txt"]);
        expect(s.loop.postponed?.count).toBe(n);
      }
      expect(w.gateway.head!.seq).toBe(1);
      // The fourth is made: the gateway has not got better in three rounds.
      s.loop.lastBootstrap = Date.now();
      await s.round();
      const said = s.said.find((t) => t.startsWith("published 2"));
      expect(said).toMatch(/^published 2 \(whole tree: the head: its manifest could not be asked for in 4 rounds/);
      expect(s.loop.postponed).toBeUndefined();
      expect(w.gateway.head!.seq).toBe(2);
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a member that loses the lease ends the count of what was left", async () => {
    const w = await world();
    try {
      const s = await primaryAtOne(w);
      w.gateway.manifestStatus = 503;
      edit(s, 1);
      await expect(s.round()).rejects.toThrow(/left for the next round/);
      expect(s.loop.postponed?.count).toBe(1);
      // Another member holds the lease from now on: what was being waited for is nobody's business of this one's.
      w.gateway.manifestStatus = undefined;
      w.gateway.primary = "someone-else";
      s.loop.lastBootstrap = 0;
      await s.round().catch(() => undefined);
      expect(s.loop.primary).toBe(false);
      expect(s.loop.postponed).toBeUndefined();
    } finally {
      finish(w);
    }
  }, 60_000);

  test("is waited for no longer than two minutes either", async () => {
    const w = await world();
    try {
      const s = await primaryAtOne(w);
      w.gateway.manifestStatus = 503;
      edit(s, 1);
      await expect(s.round()).rejects.toThrow(/left for the next round/);
      s.loop.postponed = { count: 1, since: Date.now() - 121_000 };
      s.loop.lastBootstrap = Date.now();
      await s.round();
      expect(s.said.find((t) => t.startsWith("published 2"))).toContain("whole tree");
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a gateway that recovers ends the wait, and the publish is a delta", async () => {
    const w = await world();
    try {
      const s = await primaryAtOne(w);
      w.gateway.manifestStatus = 503;
      edit(s, 1);
      await expect(s.round()).rejects.toThrow(/left for the next round/);
      w.gateway.manifestStatus = undefined;
      s.loop.lastBootstrap = Date.now();
      await s.round();
      expect(s.said).toContain("published 2");
      expect(s.loop.postponed).toBeUndefined();
    } finally {
      finish(w);
    }
  }, 60_000);
});


describe("a fleet whose newest snapshot this build cannot read", () => {
  test("gives no place: nothing is fetched, the hint is shown, and it is asked again after the time it names", async () => {
    const { round } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      await w.publishNext();
      w.gateway.upgradeRequired = { need: "chunks", hint: "update prime: the newest snapshot of this fleet is in pieces" };
      s.loop.lastBootstrap = 0;
      s.loop.headDirty = true;
      const before = { ...Object.fromEntries(w.gateway.requests) };
      await round(s.loop as never, { heartbeatMs: 60_000 }, (t) => s.said.push(t));
      expect(s.loop.upgrade).toEqual({ need: "chunks", hint: "update prime: the newest snapshot of this fleet is in pieces" });
      expect(s.loop.primary).toBe(false);
      expect(s.said.join("\n")).toContain("update prime: the newest snapshot");
      // The head was not looked at, nor a pack or a manifest fetched.
      for (const [k, n] of w.gateway.requests) {
        if (/ (head|packs|manifests|index)$/.test(k)) expect(n, k).toBe(before[k] ?? 0);
      }
      expect(w.gateway.packReads.length).toBe(0);
      // Asked again only after the time named.
      const asked = w.gateway.bootstraps;
      await round(s.loop as never, { heartbeatMs: 60_000 }, () => undefined);
      expect(w.gateway.bootstraps).toBe(asked);
      s.loop.lastBootstrap = Date.now() - 61_000;
      await round(s.loop as never, { heartbeatMs: 60_000 }, () => undefined);
      expect(w.gateway.bootstraps).toBe(asked + 1);
      // The fleet is readable again: the member carries on as before.
      w.gateway.upgradeRequired = undefined;
      s.loop.lastBootstrap = Date.now() - 61_000;
      await round(s.loop as never, { heartbeatMs: 60_000 }, () => undefined).catch(() => undefined);
      expect(s.loop.upgrade).toBeUndefined();
    } finally {
      finish(w);
    }
  }, 30_000);

  test("a primary that is told so gives up the lease at once, and the hint is shown without control characters", async () => {
    const { round } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = 0;
      w.gateway.upgradeRequired = { need: "chunks", hint: "update prime \u001b[2Jnow" };
      await round(s.loop as never, { heartbeatMs: 60_000 }, (t) => s.said.push(t));
      expect(s.loop.primary).toBe(false);
      expect(w.gateway.requests.get("POST lease")).toBe(1);
      expect(s.loop.upgrade?.hint).toBe("update prime [2Jnow");
    } finally {
      finish(w);
    }
  }, 30_000);

  test("sleeps by the time the fleet named, whatever the socket says, and does not renew or claim", async () => {
    const { loopSleepMs, heartbeat } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.upgrade = { need: "chunks", hint: "update" };
      s.loop.retryAfterMs = 60_000;
      s.loop.claim = true;
      const sleep = loopSleepMs(s.loop as never, 1500);
      expect(sleep).toBeGreaterThanOrEqual(1_000);
      expect(sleep).toBeLessThanOrEqual(60_000);
      s.loop.lastBootstrap = 1;
      const asked = w.gateway.bootstraps;
      expect(await heartbeat(s.loop as never, () => undefined)).toBe(true);
      expect(w.gateway.bootstraps).toBe(asked);
    } finally {
      finish(w);
    }
  });
});

describe("the lease the fleet reports", () => {
  test("is taken from every word of it, the newest first, and a change sets the heartbeat's timer again", async () => {
    const { acceptedLeaseMs, adoptLease } = await import("../src/fleet-daemon");
    let rearmed = 0;
    const loop: { leaseMs?: number; rebeat?: () => void } = { rebeat: () => void rearmed++ };
    adoptLease(loop, 45_000);
    expect(loop.leaseMs).toBe(45_000);
    expect(rearmed).toBe(1);
    adoptLease(loop, 45_000); // the same: nothing to set again
    expect(rearmed).toBe(1);
    adoptLease(loop, 90_000); // the operator made it longer (a hello after the socket was down, or a lease frame)
    expect(loop.leaseMs).toBe(90_000);
    expect(rearmed).toBe(2);
    adoptLease(loop, 30_000);
    expect(loop.leaseMs).toBe(30_000);
    for (const junk of [undefined, null, 0, -1, "90000", Number.NaN, Infinity]) {
      adoptLease(loop, junk);
      expect(loop.leaseMs).toBe(30_000);
    }
    expect(rearmed).toBe(3);
    // A gateway cannot make the pace absurd: a lease is believed within a second and ten minutes.
    expect(acceptedLeaseMs(1)).toBe(1_000);
    expect(acceptedLeaseMs(86_400_000)).toBe(600_000);
    expect(acceptedLeaseMs(90_000.4)).toBe(90_000);
    expect(adoptLease({}, 45_000)).toBeUndefined(); // no timer to set again: not an error
  });

  test("sets the pace of a primary's renewals in the round too: a third of the lease, whatever the ceiling", async () => {
    const w = await world();
    try {
      const s = await space(w, "p1", { connected: false });
      const asked = async (leaseMs: number | undefined, secondsAgo: number): Promise<boolean> => {
        const { round } = await import("../src/fleet-daemon");
        s.loop.primary = true;
        s.loop.leaseMs = leaseMs;
        s.loop.lastBootstrap = Date.now() - secondsAgo * 1000;
        const before = w.gateway.bootstraps;
        // What the round does after the place is none of this test's business (there is nothing to publish here).
        await round(s.loop as never, { heartbeatMs: 60_000 }, () => undefined).catch(() => undefined);
        return w.gateway.bootstraps > before;
      };
      // The ceiling is a minute (the default now): the lease sets the pace under it.
      expect(await asked(45_000, 10)).toBe(false);
      expect(await asked(45_000, 20)).toBe(true); // over 15 s: it was 60 s before, and the lease was left to lapse
      expect(await asked(90_000, 25)).toBe(false);
      expect(await asked(90_000, 35)).toBe(true);
      expect(await asked(180_000, 50)).toBe(false);
      expect(await asked(180_000, 65)).toBe(true); // and a minute is the most, for the longest lease
      expect(await asked(undefined, 20)).toBe(true); // a lease nobody told is the default one
    } finally {
      finish(w);
    }
  });

  test("the ceiling is a minute unless a person lowers it, and a lease of 180 s is renewed every 60", async () => {
    const { effectiveSettings, heartbeatIntervalMs } = await import("../src/fleet-daemon");
    expect(effectiveSettings({}).heartbeatMs).toBe(60_000);
    expect(effectiveSettings({ heartbeatMs: 5_000 }).heartbeatMs).toBe(5_000);
    expect(heartbeatIntervalMs(180_000, effectiveSettings({}).heartbeatMs)).toBe(60_000);
    expect(heartbeatIntervalMs(90_000, effectiveSettings({}).heartbeatMs)).toBe(30_000);
    expect(heartbeatIntervalMs(45_000, effectiveSettings({}).heartbeatMs)).toBe(15_000);
    expect(heartbeatIntervalMs(90_000, 15_000)).toBe(15_000); // lowered: the old pace
  });

  test("what the member can do is said in the ask the heartbeat makes", async () => {
    const { heartbeat } = await import("../src/fleet-daemon");
    const { MEMBER_CAPS } = await import("../src/fleet-transport");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      s.loop.lastBootstrap = 1;
      s.loop.primary = true;
      await heartbeat(s.loop as never, () => undefined, 10_000_000);
      expect(w.gateway.bootstrapBodies.at(-1)!.caps).toEqual(["meta2", "inline", "chunks", "epoch", "invite1"]); // what this build reads
      const caps = MEMBER_CAPS as string[];
      caps.push("test1");
      try {
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined, 20_000_000);
      } finally {
        caps.pop();
      }
      expect(w.gateway.bootstrapBodies.at(-1)!.caps).toEqual(["meta2", "inline", "chunks", "epoch", "invite1", "test1"]);
    } finally {
      finish(w);
    }
  });
});

describe("the heartbeat against the lease", () => {
  test("a renewal that fails is tried again in two seconds, and one that hangs is cut off", async () => {
    const { BEAT_RETRY_MS, PLACE_TIMEOUT_MS, heartbeat, heartbeatIntervalMs, nextBeatDelayMs } = await import("../src/fleet-daemon");
    expect(nextBeatDelayMs(true, 15_000)).toBe(15_000);
    expect(nextBeatDelayMs(false, 15_000)).toBe(BEAT_RETRY_MS);
    expect(nextBeatDelayMs(false, 1_000)).toBe(1_000); // never later than an interval
    // A request for the place is under a quarter of the lease.
    expect(PLACE_TIMEOUT_MS * 4).toBeLessThanOrEqual(45_000);

    // The worst case, with the numbers the agent has: a renewal an interval after the last that
    // went through, then each failing as slowly as it may and tried again. Two failures still
    // leave a third attempt that starts before the place is gone.
    const lease = 45_000;
    const interval = heartbeatIntervalMs(lease, 15_000);
    const thirdStarts = interval + 2 * (PLACE_TIMEOUT_MS + BEAT_RETRY_MS);
    expect(thirdStarts).toBeLessThan(lease);
    expect(lease - thirdStarts).toBeGreaterThan(2_000); // and time to be answered

    // And it says whether it went through.
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      s.loop.lastBootstrap = 1;
      s.loop.primary = true;
      const ok = await heartbeat(s.loop as never, () => undefined, 10_000_000);
      expect(ok).toBe(true);
      w.gateway.members.delete("r1"); // the fleet refuses it now
      s.loop.lastBootstrap = 1;
      const bad = await heartbeat(s.loop as never, () => undefined, 20_000_000);
      expect(bad).toBe(false);
    } finally {
      finish(w);
    }
  });
});

describe("a snapshot from a publisher that does not say who it was sealed for", () => {
  test("leaves the member not knowing, not holding the roster of an earlier snapshot", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      // Both publishers predate seals (a fleet that has seen a sealed snapshot refuses an unsealed newer one).
      w.gateway.unsealed = true;
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree, roster: s.roster ?? "" }));
      expect(r.state.roster).not.toBe("");
      // The next publisher is an older one.
      w.gateway.stripRoster = true;
      await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(r.state.fetchedRoster).toBe("");
      await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(r.state.roster).toBe("");

      // Taking over, it cannot say nothing changed: it publishes a whole tree, as it always did.
      w.gateway.primary = "";
      await fetch("http://fake/fleets/x/bootstrap", { method: "POST", headers: { "x-prime-device": "r1" }, body: "{}" } as RequestInit);
      writeFileSync(join(r.paths.work, "new.txt"), "x");
      const next = await publish(credsFor("r1"), "x", r.paths, r.state.base!, r.state.seq!, 2, r.state.roster);
      expect(next.full).toBe(true);
    } finally {
      finish(w);
    }
  });
});

describe("what a person sets for the agent", () => {
  const dirs: string[] = [];
  const configIn = (): string => {
    const root = mkdtempSync(join(tmpdir(), "fleet-settings-"));
    dirs.push(root);
    return join(root, "config.json");
  };
  const cleanup = (): void => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  };

  test("PRIME_FLEET_REPLICA reaches the agent that `prime fleets agent start` spawns", async () => {
    const { buildAgentEnv, persistAgentSettings } = await import("../src/fleet-daemon");
    try {
      const configPath = configIn();
      // The shell the person typed it in: only a short list of the environment goes on, and this is on it.
      const env = { PATH: "/bin", HOME: "/h", SECRET_TOKEN: "no", PRIME_FLEET_REPLICA: "mirror", PRIME_FLEET_CACHE_MB: "64" };
      persistAgentSettings(configPath, env);
      const child = buildAgentEnv(configPath, {}, env);
      expect(child.PRIME_FLEET_REPLICA).toBe("mirror");
      expect(child.PRIME_FLEET_CACHE_MB).toBe("64");
      expect(child.SECRET_TOKEN).toBeUndefined();
      // A value that means nothing is not passed on.
      expect(buildAgentEnv(configIn(), {}, { PRIME_FLEET_REPLICA: "sideways", PRIME_FLEET_CACHE_MB: "-1" }).PRIME_FLEET_REPLICA).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("a restart by the service, which has no such environment, keeps the mode that was set", async () => {
    const { applyAgentSettings, buildAgentEnv, persistAgentSettings, readAgentSettings } = await import("../src/fleet-daemon");
    try {
      const configPath = configIn();
      persistAgentSettings(configPath, { PRIME_FLEET_REPLICA: "mirror" });
      expect(readAgentSettings(configPath)).toEqual({ replica: "mirror" });
      // The agent as the service starts it: nothing in its environment.
      const serviceEnv: Record<string, string | undefined> = { PATH: "/bin" };
      applyAgentSettings(configPath, serviceEnv);
      expect(serviceEnv.PRIME_FLEET_REPLICA).toBe("mirror");
      expect(replicaMode(serviceEnv)).toBe("mirror");
      // And so does one started again from a shell that set nothing.
      expect(buildAgentEnv(configPath, {}, { PATH: "/bin" }).PRIME_FLEET_REPLICA).toBe("mirror");
      // What the start says wins, and is remembered in turn.
      const explicit: Record<string, string | undefined> = { PRIME_FLEET_REPLICA: "lazy" };
      applyAgentSettings(configPath, explicit);
      expect(explicit.PRIME_FLEET_REPLICA).toBe("lazy");
      persistAgentSettings(configPath, explicit);
      expect(readAgentSettings(configPath).replica).toBe("lazy");
      // A corrupt file is no settings.
      writeFileSync(join(configPath, "..", "fleet-agent", "settings.json"), "{not json");
      expect(readAgentSettings(configPath)).toEqual({});
    } finally {
      cleanup();
    }
  });

  test("a setting is cleared by naming it empty, and the file goes when nothing is left", async () => {
    const { applyAgentSettings, buildAgentEnv, persistAgentSettings, readAgentSettings, resetAgentSettings, agentSettingsPath } = await import("../src/fleet-daemon");
    try {
      const configPath = configIn();
      persistAgentSettings(configPath, { PRIME_FLEET_REPLICA: "mirror", PRIME_FLEET_CACHE_MB: "64" });
      // A clean shell says nothing and changes nothing; an empty variable is the person saying "back to the default".
      persistAgentSettings(configPath, {});
      expect(readAgentSettings(configPath)).toEqual({ replica: "mirror", cacheMb: 64 });
      persistAgentSettings(configPath, { PRIME_FLEET_REPLICA: "" });
      expect(readAgentSettings(configPath)).toEqual({ cacheMb: 64 });
      expect(buildAgentEnv(configPath, {}, { PRIME_FLEET_REPLICA: "" }).PRIME_FLEET_REPLICA).toBeUndefined();
      persistAgentSettings(configPath, { PRIME_FLEET_CACHE_MB: "" });
      expect(readAgentSettings(configPath)).toEqual({});
      expect(existsSync(agentSettingsPath(configPath))).toBe(false);

      persistAgentSettings(configPath, { PRIME_FLEET_REPLICA: "mirror" });
      resetAgentSettings(configPath);
      expect(readAgentSettings(configPath)).toEqual({});
      const serviceEnv: Record<string, string | undefined> = { PATH: "/bin" };
      applyAgentSettings(configPath, serviceEnv);
      expect(serviceEnv.PRIME_FLEET_REPLICA).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("the timings are remembered with the rest, so the service runs with those of `agent start`", async () => {
    const { applyAgentSettings, buildAgentEnv, persistAgentSettings, readAgentSettings } = await import("../src/fleet-daemon");
    try {
      const configPath = configIn();
      persistAgentSettings(configPath, { PRIME_FLEET_POLL_MS: "500", PRIME_FLEET_HEARTBEAT_MS: "5000", PRIME_FLEET_REPLICA: "nonsense" });
      expect(readAgentSettings(configPath)).toEqual({ pollMs: 500, heartbeatMs: 5000 });
      const serviceEnv: Record<string, string | undefined> = { PATH: "/bin" };
      applyAgentSettings(configPath, serviceEnv);
      expect(serviceEnv.PRIME_FLEET_POLL_MS).toBe("500");
      expect(serviceEnv.PRIME_FLEET_HEARTBEAT_MS).toBe("5000");
      // A spawned agent has them too, from a shell that set nothing; and what is not a number is not kept.
      const child = buildAgentEnv(configPath, {}, { PATH: "/bin" });
      expect([child.PRIME_FLEET_POLL_MS, child.PRIME_FLEET_HEARTBEAT_MS]).toEqual(["500", "5000"]);
      persistAgentSettings(configPath, { PRIME_FLEET_POLL_MS: "soon" });
      expect(readAgentSettings(configPath).pollMs).toBe(500);
    } finally {
      cleanup();
    }
  });

  test("the quiet period before a change is taken is a setting like the others: from the environment, remembered, given to the service, and the flag of a call wins", async () => {
    const { applyAgentSettings, buildAgentEnv, effectiveSettings, persistAgentSettings, readAgentSettings, settingsAsked } = await import("../src/fleet-daemon");
    try {
      const configPath = configIn();
      expect(effectiveSettings({}).settleMs).toBe(50);
      persistAgentSettings(configPath, { PRIME_FLEET_SETTLE_MS: "250" });
      expect(readAgentSettings(configPath)).toEqual({ settleMs: 250 });
      const serviceEnv: Record<string, string | undefined> = { PATH: "/bin" };
      applyAgentSettings(configPath, serviceEnv);
      expect(serviceEnv.PRIME_FLEET_SETTLE_MS).toBe("250");
      expect(buildAgentEnv(configPath, {}, { PATH: "/bin" }).PRIME_FLEET_SETTLE_MS).toBe("250");
      // Nonsense is ignored; an empty variable takes it away; the option of a call replaces what was saved.
      persistAgentSettings(configPath, { PRIME_FLEET_SETTLE_MS: "never" });
      expect(readAgentSettings(configPath).settleMs).toBe(250);
      expect(settingsAsked({ settleMs: 250 }, {}, { settleMs: 120 }).settleMs).toBe(120);
      persistAgentSettings(configPath, { PRIME_FLEET_SETTLE_MS: "" });
      expect(readAgentSettings(configPath).settleMs).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe("an agent killed while it writes the work tree", () => {
  test("is not taken, next time, for a member whose files are all edited", async () => {
    const w = await world(1200);
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      // The fleet changes every file.
      for (let i = 0; i < 1200; i++) writeFileSync(join(w.primaryWork, "f" + i + ".txt"), "version 2 of " + i);
      await w.publishNext("version 2 of 0"); // seq 2 carries them all
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      const { fetched, applied } = positions(r.state);
      expect(fetched.seq).toBe(2);

      // The write is run by a process of its own, which is killed once it has begun.
      const child = Bun.spawn(["bun", join(import.meta.dir, "helpers", "apply-child.ts"), r.paths.work, r.paths.gitDir, fetched.commit!, applied.commit!], {
        stdout: "ignore",
        stderr: "ignore",
      });
      // Counted while git is replacing the files, so one may be gone for a moment (git unlinks
      // and writes a new one): that is not a file written yet, and not an error.
      const written = (): number =>
        readdirSync(r.paths.work).filter((n) => {
          if (!n.endsWith(".txt")) return false;
          try {
            return readFileSync(join(r.paths.work, n), "utf8").startsWith("version 2");
          } catch {
            return false;
          }
        }).length;
      const until = Date.now() + 20_000;
      while (written() < 20 && Date.now() < until) await new Promise((res) => setTimeout(res, 5));
      process.kill(child.pid, "SIGKILL");
      await child.exited;
      // Its git goes on writing for a moment, as the one in the field did; it is let finish.
      const lock = join(r.paths.gitDir, "apply.index.lock");
      const waitUntil = Date.now() + 20_000;
      while (Date.now() < waitUntil && (existsSync(lock) || written() < 1200)) await new Promise((res) => setTimeout(res, 50));
      expect(r.state.seq).toBe(1); // nothing was recorded

      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.applied.seq).toBe(2);
      expect(done!.kept).toBeUndefined();
      expect(readdirSync(join(r.paths.work, "..")).filter((n) => n.startsWith("local-change-"))).toEqual([]);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  }, 120_000);
});

describe("the primary's renewal and the rounds", () => {
  test("a primary renews on its beat whatever its rounds are doing", async () => {
    const { heartbeat } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.primary = true;
      s.loop.failures = 4; // its snapshots keep failing
      s.loop.lastBootstrap = 1;
      const before = w.gateway.bootstraps;
      expect(await heartbeat(s.loop as never, () => undefined, 10_000_000)).toBe(true);
      expect(w.gateway.bootstraps).toBe(before + 1);
      // A replica whose rounds keep failing leaves asking to the round.
      s.loop.primary = false;
      s.loop.lastBootstrap = 1;
      await heartbeat(s.loop as never, () => undefined, 20_000_000);
      expect(w.gateway.bootstraps).toBe(before + 1);
    } finally {
      finish(w);
    }
  });

  test("a beat that finds the round's renewal in flight looks again soon", async () => {
    const { heartbeat, BEAT_RETRY_MS } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.primary = true;
      s.loop.lastBootstrap = 1;
      s.loop.placing = true; // the round is asking
      expect(await heartbeat(s.loop as never, () => undefined, 10_000_000)).toBe(false);
      expect(s.loop.beatRetryMs).toBe(BEAT_RETRY_MS);
    } finally {
      finish(w);
    }
  });

  test("a renewal the gateway refused is asked again as it said, not every two seconds", async () => {
    const { heartbeat, renewalRetryMs, PlaceRefused, BEAT_RETRY_MS } = await import("../src/fleet-daemon");
    expect(renewalRetryMs(new Error("socket hang up"))).toBe(BEAT_RETRY_MS); // lost on the way: at once
    expect(renewalRetryMs(new PlaceRefused("status 503"))).toBe(5_000);
    expect(renewalRetryMs(new PlaceRefused("status 429", 60_000), 45_000)).toBe(15_000); // never past a third of the lease
    expect(renewalRetryMs(new PlaceRefused("status 429", 8_000), 45_000)).toBe(8_000);
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      s.loop.primary = true;
      s.loop.lastBootstrap = 1;
      const handle = w.gateway.handle.bind(w.gateway);
      w.gateway.handle = async (creds, method, path, body, search) =>
        path.endsWith("/bootstrap") ? new Response("{}", { status: 429, headers: { "retry-after": "9" } }) : handle(creds, method, path, body, search);
      expect(await heartbeat(s.loop as never, () => undefined, 10_000_000)).toBe(false);
      expect(s.loop.beatRetryMs).toBe(9_000);
    } finally {
      finish(w);
    }
  });
});

describe("an error that says the work tree cannot be written", () => {
  test("is a permission or a full disk; running out of file descriptors is the agent's own load and passes", async () => {
    const { cannotWrite } = await import("../src/fleet-daemon");
    for (const code of ["EACCES", "EPERM", "ENOSPC", "EROFS", "EDQUOT"]) expect(cannotWrite({ code })).toBe(true);
    expect(cannotWrite({ code: "EMFILE" })).toBe(false);
    expect(cannotWrite({ code: "ENFILE" })).toBe(false);
    expect(cannotWrite(new Error("plain"))).toBe(false);
    expect(cannotWrite(null)).toBe(false);
  });
});

describe("what wakes the primary", () => {
  test("the files of a repository in use do not, a repository arriving does", async () => {
    const { insideGitDir } = await import("../src/fleet-daemon");
    expect(insideGitDir(".git/index")).toBe(true);
    expect(insideGitDir("lib/.git/objects/ab/cd")).toBe(true);
    expect(insideGitDir("lib/.git")).toBe(false);
    expect(insideGitDir(".git")).toBe(false);
    expect(insideGitDir("src/index.ts")).toBe(false);
    expect(insideGitDir(".gitignore")).toBe(false);
    expect(insideGitDir(null)).toBe(false);
  });

  test("the watcher stays quiet for writes inside a .git and speaks for the rest", async () => {
    const { watchTree } = await import("../src/fleet-daemon");
    const root = mkdtempSync(join(tmpdir(), "fleet-watch-"));
    mkdirSync(join(root, "lib", ".git"), { recursive: true });
    const seen: string[] = [];
    const watcher = watchTree(root, (_event, name) => void seen.push(String(name)));
    try {
      await Bun.sleep(100);
      writeFileSync(join(root, "lib", ".git", "index"), "1");
      writeFileSync(join(root, "lib", ".git", "HEAD"), "1");
      await Bun.sleep(200);
      expect(seen.filter((n) => n.includes(".git/"))).toEqual([]);
      writeFileSync(join(root, "a.txt"), "1");
      await Bun.sleep(300);
      expect(seen).toContain("a.txt");
    } finally {
      watcher.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("what the primary writes down after it publishes", () => {
  test("its position, and no pointer to a manifest that nothing reads", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
      await s.round();
      expect(s.said).toContain("published 1");
      expect(s.state().seq).toBe(1);
      expect(Object.keys(s.state())).not.toContain("manifest");
    } finally {
      finish(w);
    }
  });
});
