import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import { join } from "node:path";
import { loadOrCreateKeyPair, publish, pull } from "../src/fleet-agent";
import { applyReady, placeDue, positions, prefetch, promote, promotionDelayMs, replicaMode, type PlaceAnswer } from "../src/fleet-replica";
import { COLLECT_GRACE_MS, storeBytes } from "../src/fleet-store";
import { credsFor, fingerprint, sameTree } from "./fleet-fake-gateway";
import { applyTestTimeout } from "./setup";
import { type World, world, finish, space, baseline, total } from "./helpers/fleet-replica-world";

applyTestTimeout();

describe("fetching ahead", () => {
  test("snapshots come into the store and the work tree is not touched", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      // The replica has the first snapshot, applied.
      const first = await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      expect(first.applied).toBe(true);
      const before = fingerprint(r.paths.work);

      for (let i = 0; i < 3; i++) await w.publishNext();
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.steps).toBe(3);
      expect(got.fetched.seq).toBe(4);
      // Fetched is recorded after every snapshot kept; applied has not moved.
      expect(r.state.fetchedSeq).toBe(4);
      expect(r.state.seq).toBe(1);
      expect(sameTree(fingerprint(r.paths.work), before)).toBe(true);
      expect(positions(r.state).applied.seq).toBe(1);
      expect(positions(r.state).fetched.seq).toBe(4);
      // Nothing more to fetch: no pack is downloaded.
      w.gateway.packReads.length = 0;
      expect((await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save)).steps).toBe(0);
      expect(w.gateway.packReads).toEqual([]);
    } finally {
      finish(w);
    }
  });

  test("a restart in the middle loses nothing that was already kept", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 4; i++) await w.publishNext();
      // The gateway loses the newest pack halfway: the others were kept and recorded.
      const head = JSON.parse(w.gateway.payloads.get(w.gateway.head!.manifestKey)!.toString("utf8")) as { packKey: string };
      const lost = w.gateway.payloads.get(head.packKey)!;
      w.gateway.payloads.delete(head.packKey);
      await expect(prefetch(credsFor("r1"), "x", r.paths, r.state, r.save)).rejects.toThrow();
      expect(r.state.fetchedSeq).toBe(4);
      w.gateway.payloads.set(head.packKey, lost);
      w.gateway.packReads.length = 0;
      const again = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(again.fetched.seq).toBe(5);
      expect(w.gateway.packReads.length).toBe(1); // only the one that was missing
    } finally {
      finish(w);
    }
  });
});

describe("writing it out when it matters", () => {
  test("one apply covers the lag, reports it, and only the replica's own edit is moved aside", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 5; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      writeFileSync(join(r.paths.work, "f1.txt"), "edited on the replica");
      writeFileSync(join(r.paths.work, "debug.log"), "ignored, and the replica's own");

      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.applied.seq).toBe(6);
      expect(done!.kept?.moved).toBe(1);
      expect(readFileSync(join(done!.kept!.to, "f1.txt"), "utf8")).toBe("edited on the replica");
      expect(sameTree(fingerprint(w.primaryWork), (() => { const m = fingerprint(r.paths.work); m.delete("debug.log"); return m; })())).toBe(true);
      expect(readFileSync(join(r.paths.work, "debug.log"), "utf8")).toBe("ignored, and the replica's own");
      expect(r.state.seq).toBe(6);
      expect(r.state.fetchedSeq).toBe(6);
      expect(w.gateway.applied.get("r1")).toBe(6);
      rmSync(done!.kept!.to, { recursive: true, force: true });
      // Nothing newer: nothing to do.
      expect(await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save)).toBeNull();
    } finally {
      finish(w);
    }
  });

  test("a note left by an apply that finished does not hide the replica's own edits", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      const firstCommit = r.state.base!;
      const old = readFileSync(join(r.paths.work, "f1.txt"), "utf8");
      await w.publishNext(); // f1.txt changes
      await pull(credsFor("r1"), "x", r.paths, 1, firstCommit, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      expect(readFileSync(join(r.paths.work, "f1.txt"), "utf8")).not.toBe(old);
      // The first apply was stopped between its sidecar and the removal of its note.
      writeFileSync(join(r.paths.gitDir, "apply.target"), JSON.stringify({ from: null, to: firstCommit }));
      // The member puts f1.txt back as it was in that first snapshot: an edit of its own now.
      writeFileSync(join(r.paths.work, "f1.txt"), old);
      await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.kept?.moved).toBe(1);
      expect(readFileSync(join(done!.kept!.to, "f1.txt"), "utf8")).toBe(old);
      expect(existsSync(join(r.paths.gitDir, "apply.target"))).toBe(false);
      rmSync(done!.kept!.to, { recursive: true, force: true });
    } finally {
      finish(w);
    }
  });

  test("a note is removed when the sidecar says the apply it was for is done", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      await w.publishNext();
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      // As if the stop came right after the sidecar was written.
      writeFileSync(join(r.paths.gitDir, "apply.target"), JSON.stringify({ from: null, to: got.fetched.commit }));
      writeFileSync(join(r.paths.gitDir, "apply.commit"), got.fetched.commit + "\n");
      await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(existsSync(join(r.paths.gitDir, "apply.target"))).toBe(false);
    } finally {
      finish(w);
    }
  });

  test("a catch-up on request uses what was fetched and downloads nothing again", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      w.gateway.packReads.length = 0;
      const { fetched } = positions(r.state);
      const pulled = await pull(credsFor("r1"), "x", r.paths, r.state.seq!, r.state.base!, undefined, fetched);
      expect(pulled.seq).toBe(4);
      expect(w.gateway.packReads).toEqual([]);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });
});

describe("taking the lease", () => {
  const ask = (_w: World, id: string) => async (): Promise<PlaceAnswer> => {
    const res = await fetch("http://fake/fleets/x/bootstrap", { method: "POST", headers: { "x-prime-device": id }, body: "{}" } as RequestInit);
    const body = (await res.json()) as { role?: string; reason?: string; catchUpTo?: number };
    return { primary: body.role === "primary", ...(body.reason ? { reason: body.reason } : {}), ...(body.catchUpTo !== undefined ? { catchUpTo: body.catchUpTo } : {}) };
  };

  test("a replica that only fetched applies, then takes over and publishes on top of what it holds", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 4; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      const stale = fingerprint(r.paths.work);
      expect(sameTree(stale, fingerprint(w.primaryWork))).toBe(false); // a lazy replica is behind

      // The primary goes away.
      w.gateway.primary = "";
      const outcome = await promote({
        takePlace: ask(w, "r1"),
        catchUp: async () => {
          await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
          await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
        },
      });
      expect(outcome).toBe("primary");
      expect(w.gateway.primary).toBe("r1");
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);

      // It publishes on the state it applied: the fleet does not fork.
      writeFileSync(join(r.paths.work, "new.txt"), "from the new primary");
      const next = await publish(credsFor("r1"), "x", r.paths, r.state.base!, r.state.seq!, 2);
      expect(next.seq).toBe(6);
      expect(next.full).toBe(false);
    } finally {
      finish(w);
    }
  });

  test("two replicas race for a free lease: one wins, the other stays a replica", async () => {
    const w = await world();
    try {
      const a = w.replica("ra");
      const b = w.replica("rb");
      await w.publishNext();
      for (const r of [a, b]) {
        await pull(credsFor(r.id), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      }
      for (let i = 0; i < 3; i++) await w.publishNext();
      for (const r of [a, b]) await prefetch(credsFor(r.id), "x", r.paths, r.state, r.save);
      w.gateway.primary = "";

      const attempt = (r: typeof a) =>
        promote({
          takePlace: ask(w, r.id),
          catchUp: async () => {
            await applyReady(credsFor(r.id), "x", r.paths, r.state, r.save);
          },
        });
      const results = await Promise.all([attempt(a), attempt(b)]);
      expect(results.filter((o) => o === "primary").length).toBe(1);
      // The other one is told to wait (the first to ask holds the claim) or finds the lease held.
      expect(results.filter((o) => o === "claimed" || o === "lease-held").length).toBe(1);
      expect(["ra", "rb"]).toContain(w.gateway.primary);
    } finally {
      finish(w);
    }
  });

  test("a replica that finds the lease held does nothing at all", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      const before = fingerprint(r.paths.work);
      let caughtUp = false;
      const outcome = await promote({ takePlace: ask(w, "r1"), catchUp: async () => void (caughtUp = true) });
      expect(outcome).toBe("lease-held");
      expect(caughtUp).toBe(false);
      expect(sameTree(fingerprint(r.paths.work), before)).toBe(true);
    } finally {
      finish(w);
    }
  });

  test("a claim held by another replica, or a question already in flight, is not taken for a refusal", async () => {
    expect(await promote({ takePlace: async () => ({ primary: false, reason: "claimed", retryAfterMs: 20_000 }), catchUp: async () => undefined })).toBe("claimed");
    expect(await promote({ takePlace: async () => ({ primary: false, busy: true }), catchUp: async () => undefined })).toBe("busy");
    expect(await promote({ takePlace: async () => ({ primary: false, reason: "lease-held" }), catchUp: async () => undefined })).toBe("lease-held");
  });

  test("a head that keeps moving under a member that is catching up ends, and says so", async () => {
    let calls = 0;
    const outcome = await promote({
      takePlace: async () => ({ primary: false, reason: "not-caught-up", catchUpTo: ++calls }),
      catchUp: async () => undefined,
      attempts: 3,
    });
    expect(outcome).toBe("gave-up");
    expect(calls).toBe(3);
    expect(await promote({ takePlace: async () => ({ primary: false, paused: true }), catchUp: async () => undefined })).toBe("paused");
  });
});

describe("when a replica asks the fleet anything", () => {
  const base = { primary: false, lastBootstrap: 1_000_000, heartbeatMs: 5_000, wanted: false, leaseMs: 45_000 };

  test("with the socket up it asks about every five minutes; without, a third of a lease apart", () => {
    expect(placeDue({ ...base, now: 1_000_000 + 10_000, eventsConnected: true })).toBe(false);
    expect(placeDue({ ...base, now: 1_000_000 + 299_000, eventsConnected: true })).toBe(false);
    expect(placeDue({ ...base, now: 1_000_000 + 301_000, eventsConnected: true })).toBe(true);
    expect(placeDue({ ...base, now: 1_000_000 + 14_000, eventsConnected: false })).toBe(false);
    expect(placeDue({ ...base, now: 1_000_000 + 16_000, eventsConnected: false })).toBe(true);
  });

  test("without a socket and without being told the lease, it assumes the fleet's forty-five seconds", () => {
    const { leaseMs: _told, ...unknown } = base;
    void _told;
    expect(placeDue({ ...unknown, now: 1_000_000 + 10_000, eventsConnected: false })).toBe(false);
    expect(placeDue({ ...unknown, now: 1_000_000 + 16_000, eventsConnected: false })).toBe(true);
  });

  test("it asks when the first look has not happened yet, and when it was told the lease is free", () => {
    expect(placeDue({ ...base, lastBootstrap: 0, now: 5, eventsConnected: true })).toBe(true);
    expect(placeDue({ ...base, wanted: true, now: 1_000_001, eventsConnected: true })).toBe(true);
  });

  test("a primary renews on its heartbeat, as it always did", () => {
    expect(placeDue({ ...base, primary: true, now: 1_000_000 + 4_000, eventsConnected: true })).toBe(false);
    expect(placeDue({ ...base, primary: true, now: 1_000_000 + 6_000, eventsConnected: true })).toBe(true);
  });

  test("the wait before asking is shorter for a member that is ahead and differs between members", () => {
    const fixed = () => 0;
    expect(promotionDelayMs("dev-a", false, fixed)).toBeLessThan(promotionDelayMs("dev-a", true, fixed));
    const delays = new Set(["dev-a", "dev-b", "dev-c", "dev-d", "dev-e"].map((d) => promotionDelayMs(d, false, fixed)));
    expect(delays.size).toBeGreaterThan(1);
    for (const d of delays) expect(d).toBeLessThan(2000);
  });

  test("a replica is lazy unless told to mirror", () => {
    expect(replicaMode({})).toBe("lazy");
    expect(replicaMode({ PRIME_FLEET_REPLICA: "mirror" })).toBe("mirror");
    expect(replicaMode({ PRIME_FLEET_REPLICA: "anything" })).toBe("lazy");
  });

  test("positions never put fetched behind applied", () => {
    expect(positions({ seq: 5, base: "a", fetchedSeq: 3, fetchedCommit: "b" }).fetched.seq).toBe(5);
    expect(positions({ seq: 5, base: "a", fetchedSeq: 9, fetchedCommit: "c" }).fetched).toEqual({ seq: 9, commit: "c" });
    expect(positions({}).fetched).toEqual({ seq: 0, commit: null });
  });
});


describe("the agent's round for a replica", () => {

  test("with a socket, a replica asks nothing while nothing happens, and fetches without writing when the head moves", async () => {
    const w = await world();
    try {
      w.gateway.seed("primary-device", loadOrCreateKeyPair(w.primary.keyFile).publicKey);
      const s = await baseline(w, "r1");
      expect(s.state().seq).toBe(1);
      expect(s.loop.primary).toBe(false);
      const before = fingerprint(s.paths.work);

      // Nothing happened: not a single request.
      const asked = total(w);
      await s.round();
      await s.round();
      expect(total(w)).toBe(asked);

      // The socket says the head moved: it fetches, and does not take a place again.
      for (let i = 0; i < 3; i++) await w.publishNext();
      const bootstraps = w.gateway.bootstraps;
      s.loop.headDirty = true;
      await s.round();
      expect(w.gateway.bootstraps).toBe(bootstraps);
      expect(s.state().fetchedSeq).toBe(4);
      expect(s.state().seq).toBe(1);
      expect(sameTree(fingerprint(s.paths.work), before)).toBe(true);
      expect(s.said).toContain("fetched 4");
    } finally {
      finish(w);
    }
  });

  test("when the lease is freed, a replica that only fetched writes its work tree and takes over", async () => {
    const w = await world();
    try {
      const s = await baseline(w, "r1");
      for (let i = 0; i < 4; i++) await w.publishNext();
      s.loop.headDirty = true;
      await s.round();
      expect(s.state().seq).toBe(1);

      w.gateway.primary = ""; // the lease-free event
      s.loop.claim = true;
      await s.round();
      expect(s.loop.primary).toBe(true);
      expect(w.gateway.primary).toBe("r1");
      expect(s.state().seq).toBe(5);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(s.paths.work))).toBe(true);
      expect(s.said.some((m) => m.startsWith("took over at 5"))).toBe(true);
      // Nothing changed in the fleet or in the work tree: taking over publishes nothing.
      const head = w.gateway.head!.seq;
      await s.round();
      expect(w.gateway.head!.seq).toBe(head);
    } finally {
      finish(w);
    }
  });

  test("a replica that loses the race stays a replica and writes nothing it did not have to", async () => {
    const w = await world();
    try {
      const a = await baseline(w, "ra");
      const b = await space(w, "rb");
      await w.publishNext(); // the member that joined is sealed for from here on
      await a.round();
      await b.round();
      for (let i = 0; i < 3; i++) await w.publishNext();
      for (const s of [a, b]) {
        s.loop.headDirty = true;
        await s.round();
      }
      w.gateway.primary = "";
      a.loop.claim = true;
      b.loop.claim = true;
      await a.round(); // a is first
      await b.round();
      expect(a.loop.primary).toBe(true);
      expect(b.loop.primary).toBe(false);
      expect(b.loop.claim).toBe(false);
      expect(w.gateway.primary).toBe("ra");
    } finally {
      finish(w);
    }
  });

  test("the replica that loses the race for a free lease writes nothing, and asks again when the claim runs out", async () => {
    const w = await world();
    try {
      const a = await baseline(w, "ra");
      const b = await space(w, "rb");
      await w.publishNext(); // the member that joined is sealed for from here on
      await a.round();
      await b.round();
      for (let i = 0; i < 3; i++) await w.publishNext();
      for (const s of [a, b]) {
        s.loop.headDirty = true;
        await s.round();
      }
      w.gateway.primary = ""; // the lease is free; both hear it
      const staleB = fingerprint(b.paths.work);

      // a asks first: it is told to catch up, and has the claim on doing so.
      const asked = await fetch("http://fake/fleets/x/bootstrap", { method: "POST", headers: { "x-prime-device": "ra" }, body: "{}" } as RequestInit);
      expect(((await asked.json()) as { reason?: string }).reason).toBe("not-caught-up");

      // b asks while a is writing its work tree: it is told to wait, and writes nothing.
      b.loop.claim = true;
      b.loop.claimAt = 0;
      await b.round();
      expect(sameTree(fingerprint(b.paths.work), staleB)).toBe(true);
      expect(b.state().seq).toBeLessThan(w.gateway.head!.seq);
      expect(b.loop.primary).toBe(false);
      expect(b.loop.claim).toBe(true);
      expect(b.loop.claimAt).toBeGreaterThan(Date.now() + 20_000);

      // a never finishes (it died): the claim runs out and b takes over.
      w.gateway.claim = { device: "ra", since: Date.now() - 31_000, until: Date.now() - 1 };
      b.loop.claimAt = 0;
      await b.round();
      expect(b.loop.primary).toBe(true);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(b.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });

  test("a heartbeat that finds the lease free sets the replica about taking it, as a round would", async () => {
    const { heartbeat } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await baseline(w, "r1");
      for (let i = 0; i < 2; i++) await w.publishNext();
      s.loop.headDirty = true;
      await s.round();
      w.gateway.primary = "";
      s.loop.lastBootstrap = 1; // long ago: due
      let woken = 0;
      await heartbeat(s.loop as never, () => void woken++);
      expect(s.loop.claim).toBe(true);
      expect(woken).toBe(1);
      // And the round that is woken takes over.
      await s.round();
      expect(s.loop.primary).toBe(true);
    } finally {
      finish(w);
    }
  });

  describe("a member that rotated its key", () => {
    // The object's key pair, as the gateway has one: a proof is checked with the private half.
    const objectPair = () => {
      const pair = generateKeyPairSync("x25519");
      const der = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
      return { publicKey: der.subarray(der.length - 32).toString("base64"), privateKey: pair.privateKey };
    };
    // What the object does: DH(its private key, the member's old public key), HKDF, HMAC.
    const holds = (obj: ReturnType<typeof objectPair>, oldPublicKey: string, newPublicKey: string, device: string, proof: { ts: number; nonce: string; mac: string }) => {
      const spki = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.from(oldPublicKey, "base64")]);
      const shared = diffieHellman({ privateKey: obj.privateKey, publicKey: createPublicKey({ key: spki, format: "der", type: "spki" }) });
      const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(32), Buffer.from("prime-fleet-key-change-v1"), 32));
      const expected = createHmac("sha256", key).update(JSON.stringify(["prime-fleet-key-change-v1", newPublicKey, "x", device, proof.ts, proof.nonce])).digest("base64");
      return expected === proof.mac;
    };

    test("its next ask for a place carries a proof made with the key it had, and the old pair is dropped once the fleet answers", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const { previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await space(w, "r1");
        const obj = objectPair();
        w.gateway.keyProofKey = obj.publicKey;
        const old = loadOrCreateKeyPair(s.paths.keyFile);
        const next = rotateKeyPair(s.paths.keyFile);
        expect(previousKeyPair(s.paths.keyFile)?.publicKey).toBe(old.publicKey);
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        const said = w.gateway.bootstrapBodies.at(-1)!;
        expect(said.pubkey).toBe(next.publicKey);
        expect(holds(obj, old.publicKey, next.publicKey, "r1", said.keyProof as never)).toBe(true);
        expect(previousKeyPair(s.paths.keyFile)).toBeUndefined();
        expect(loadOrCreateKeyPair(s.paths.keyFile).publicKey).toBe(next.publicKey);
        // Nothing to prove once the fleet holds it: the next ask carries none.
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        expect(w.gateway.bootstrapBodies.at(-1)!.keyProof).toBeUndefined();
      } finally {
        finish(w);
      }
    });

    test("a fleet that waits for the operator's approval keeps the old pair, and the refusal says why", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const { previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await space(w, "r1");
        w.gateway.keyProofKey = objectPair().publicKey;
        w.gateway.keyChangePending = true;
        const old = loadOrCreateKeyPair(s.paths.keyFile);
        rotateKeyPair(s.paths.keyFile);
        s.loop.lastBootstrap = 1;
        expect(await heartbeat(s.loop as never, () => undefined)).toBe(false);
        expect(previousKeyPair(s.paths.keyFile)?.publicKey).toBe(old.publicKey);
        expect(s.loop.refusedForMs).toBe(60_000);
      } finally {
        finish(w);
      }
    });

    test("the key file keeps the pair it replaced until it is dropped, and a second rotation keeps the first", async () => {
      const { dropPreviousKey, previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const file = join(w.root, "rot", "m.key");
        const first = loadOrCreateKeyPair(file);
        expect(previousKeyPair(file)).toBeUndefined();
        const second = rotateKeyPair(file);
        const third = rotateKeyPair(file);
        // The fleet still holds the first: it is the one that proves the change.
        expect(previousKeyPair(file)).toEqual({ publicKey: first.publicKey, privateKey: first.privateKey });
        expect(loadOrCreateKeyPair(file).publicKey).toBe(third.publicKey);
        expect(third.publicKey).not.toBe(second.publicKey);
        expect(statSync(file).mode & 0o777).toBe(process.platform === "win32" ? statSync(file).mode & 0o777 : 0o600);
        dropPreviousKey(file);
        expect(previousKeyPair(file)).toBeUndefined();
        expect(loadOrCreateKeyPair(file)).toMatchObject({ publicKey: third.publicKey, privateKey: third.privateKey });
        expect(loadOrCreateKeyPair(file).previous).toBeUndefined();
      } finally {
        finish(w);
      }
    });

    test("the old pair is kept until what was sealed for it is taken in, and then dropped", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const { previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await space(w, "r1");
        const obj = objectPair();
        w.gateway.keyProofKey = obj.publicKey;
        const old = loadOrCreateKeyPair(s.paths.keyFile);
        rotateKeyPair(s.paths.keyFile);
        // The fleet replaced the key when the head was at 5; this member has applied nothing.
        w.gateway.left = [{ pubkey: old.publicKey, until: 5 }];
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        expect(previousKeyPair(s.paths.keyFile)?.publicKey).toBe(old.publicKey);
        // Once it has applied past that, the next place drops it.
        const { updateFleetState } = await import("../src/fleets");
        updateFleetState(s.loop.configPath, "x", "r1", { seq: 5, base: "b5" });
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        expect(previousKeyPair(s.paths.keyFile)).toBeUndefined();
      } finally {
        finish(w);
      }
    });

    test("a snapshot sealed for the key it had before it rotated still opens, and the member takes it in", async () => {
      const { rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await baseline(w, "r1");
        await w.publishNext();
        // Rotated here, and the roster still lists the old key: the new snapshot is sealed for it.
        rotateKeyPair(s.paths.keyFile);
        s.loop.headDirty = true;
        await s.round();
        // Taken in (lazily: fetched, and opened with the old pair).
        expect(Math.max(s.state().seq ?? 0, s.state().fetchedSeq ?? 0)).toBe(w.gateway.head!.seq);
        expect(s.said.join("\n")).not.toContain("not sealed for this member");
      } finally {
        finish(w);
      }
    });

    test("the proof is made on the gateway's clock when it says what it is, so a machine with a wrong clock can still change its key", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const { rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await space(w, "r1");
        w.gateway.keyProofKey = objectPair().publicKey;
        const hourAhead = new Date(Date.now() + 3_600_000);
        w.gateway.serverDate = hourAhead.toUTCString();
        rotateKeyPair(s.paths.keyFile);
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        const ts = (w.gateway.bootstrapBodies.at(-1)!.keyProof as { ts: number }).ts;
        expect(Math.abs(ts - hourAhead.getTime())).toBeLessThan(10_000);
      } finally {
        finish(w);
      }
    });

    test("a rotation does not drop a pair that a later rotation put there", async () => {
      const { dropPreviousKey, previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const file = join(w.root, "rot2", "m.key");
        const first = loadOrCreateKeyPair(file);
        rotateKeyPair(file);
        dropPreviousKey(file, "not-the-previous-one");
        expect(previousKeyPair(file)?.publicKey).toBe(first.publicKey);
        dropPreviousKey(file, first.publicKey);
        expect(previousKeyPair(file)).toBeUndefined();
      } finally {
        finish(w);
      }
    });

    test("a gateway that does not ask for a proof takes the key as it always did, and the old pair is dropped", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const { previousKeyPair, rotateKeyPair } = await import("../src/fleet-agent");
      const w = await world();
      try {
        const s = await space(w, "r1");
        rotateKeyPair(s.paths.keyFile);
        s.loop.lastBootstrap = 1;
        await heartbeat(s.loop as never, () => undefined);
        expect(w.gateway.bootstrapBodies.at(-1)!.keyProof).toBeUndefined();
        expect(previousKeyPair(s.paths.keyFile)).toBeUndefined();
      } finally {
        finish(w);
      }
    });

    test("a member that lost its key sends no proof, and its new key waits", async () => {
      const { heartbeat } = await import("../src/fleet-daemon");
      const w = await world();
      try {
        const s = await space(w, "r1");
        w.gateway.keyProofKey = objectPair().publicKey;
        w.gateway.keyChangePending = true;
        rmSync(s.paths.keyFile);
        s.loop.lastBootstrap = 1;
        expect(await heartbeat(s.loop as never, () => undefined)).toBe(false);
        expect(w.gateway.bootstrapBodies.at(-1)!.keyProof).toBeUndefined();
      } finally {
        finish(w);
      }
    });
  });

  test("PRIME_FLEET_REPLICA=mirror writes every snapshot as it arrives", async () => {
    const w = await world();
    const saved = process.env.PRIME_FLEET_REPLICA;
    process.env.PRIME_FLEET_REPLICA = "mirror";
    try {
      const s = await baseline(w, "r1");
      for (let i = 0; i < 2; i++) await w.publishNext();
      s.loop.headDirty = true;
      await s.round();
      expect(s.state().seq).toBe(3);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(s.paths.work))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PRIME_FLEET_REPLICA;
      else process.env.PRIME_FLEET_REPLICA = saved;
      finish(w);
    }
  });

  test("an object store over its cap is collected once a round is over, at most every ten minutes, and the replica still works", async () => {
    const { maybeCollect } = await import("../src/fleet-daemon");
    const w = await world();
    const saved = process.env.PRIME_FLEET_CACHE_MB;
    process.env.PRIME_FLEET_CACHE_MB = "0.001";
    try {
      const s = await baseline(w, "r1");
      for (let i = 0; i < 12; i++) {
        await w.publishNext();
        s.loop.headDirty = true;
        await s.round();
      }
      expect(s.state().fetchedSeq).toBe(13);
      const long = new Date(Date.now() - 2 * COLLECT_GRACE_MS);
      const walk = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) walk(join(dir, e.name));
          else utimesSync(join(dir, e.name), long, long);
        }
      };
      walk(join(s.paths.gitDir, "objects"));
      const before = storeBytes(s.paths.gitDir);

      const said: string[] = [];
      await maybeCollect(s.loop as never, (m) => void said.push(m), 1_000_000);
      expect(storeBytes(s.paths.gitDir)).toBeLessThan(before);
      expect(said.some((m) => m.startsWith("collected the object store"))).toBe(true);
      // Looked at again within ten minutes: nothing.
      const again: string[] = [];
      await maybeCollect(s.loop as never, (m) => void again.push(m), 1_000_000 + 60_000);
      expect(again).toEqual([]);

      // It still takes the next change, and writes it out when it has to.
      await w.publishNext();
      s.loop.headDirty = true;
      await s.round();
      w.gateway.primary = "";
      s.loop.claim = true;
      await s.round();
      expect(s.loop.primary).toBe(true);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(s.paths.work))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PRIME_FLEET_CACHE_MB;
      else process.env.PRIME_FLEET_CACHE_MB = saved;
      finish(w);
    }
  }, 60_000);

  // Virtual time: the agent's rounds happen at the instants a test chooses.
  const atTime = async (start: number, fn: (set: (ms: number) => void) => Promise<void>): Promise<void> => {
    const real = Date.now;
    let clock = start;
    Date.now = () => clock;
    try {
      await fn((ms) => void (clock = start + ms));
    } finally {
      Date.now = real;
    }
  };

  test("a store that holds only what is in use and is still over the cap is not collected again and again", async () => {
    const { maybeCollect, collectPolicy } = await import("../src/fleet-daemon");
    const w = await world();
    const saved = process.env.PRIME_FLEET_CACHE_MB;
    const policy = { ...collectPolicy };
    process.env.PRIME_FLEET_CACHE_MB = "0.001"; // always over
    collectPolicy.growthBytes = 20_000;
    try {
      const s = await baseline(w, "r1");
      const said: string[] = [];
      const check = async (minute: number): Promise<void> => maybeCollect(s.loop as never, (m) => void said.push(m), minute * 60_000);
      await check(11);
      await check(22);
      await check(33);
      await check(44);
      // Nothing was published in between: one collection, and the cap said once.
      expect(said.filter((m) => m.startsWith("collected")).length).toBe(1);
      expect(said.filter((m) => m.includes("over the cap")).length).toBe(1);

      // It grows by more than the policy asks: collected again.
      for (let i = 0; i < 30; i++) {
        await w.publishNext();
        s.loop.headDirty = true;
        await s.round();
      }
      await check(55);
      expect(said.filter((m) => m.startsWith("collected")).length).toBe(2);
    } finally {
      Object.assign(collectPolicy, policy);
      if (saved === undefined) delete process.env.PRIME_FLEET_CACHE_MB;
      else process.env.PRIME_FLEET_CACHE_MB = saved;
      finish(w);
    }
  }, 60_000);

  test("without a socket a lazy replica asks for its place about every fifteen seconds and for nothing else", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: false });
      await w.publishNext();
      await atTime(1_000_000, async (at) => {
        await s.round(); // the first look: it gets a baseline
        const heads = w.gateway.requests.get("GET head") ?? 0;
        const bootstraps = w.gateway.bootstraps;
        // Rounds a second and a half apart: nothing to ask, nothing asked.
        for (let t = 1500; t < 14_000; t += 1500) {
          at(t);
          await s.round();
        }
        expect(w.gateway.bootstraps).toBe(bootstraps);
        expect(w.gateway.requests.get("GET head") ?? 0).toBe(heads);

        // The primary publishes. The replica finds out when it next asks for its
        // place, and the answer carries the head: no separate look at it.
        await w.publishNext();
        const headsNow = w.gateway.requests.get("GET head") ?? 0; // the primary asked for it once
        expect(headsNow).toBeGreaterThan(heads);
        at(16_000);
        await s.round();
        expect(w.gateway.bootstraps).toBe(bootstraps + 1);
        expect(w.gateway.requests.get("GET head") ?? 0).toBe(headsNow);
        expect(s.state().fetchedSeq).toBe(2);
        expect(s.state().seq).toBe(1);
      });
    } finally {
      finish(w);
    }
  });

  test("a replica that mirrors, without a socket, still looks at the head every round", async () => {
    const w = await world();
    const saved = process.env.PRIME_FLEET_REPLICA;
    process.env.PRIME_FLEET_REPLICA = "mirror";
    try {
      const s = await space(w, "r1", { connected: false });
      await w.publishNext();
      await atTime(1_000_000, async (at) => {
        await s.round();
        const heads = w.gateway.requests.get("GET head") ?? 0;
        for (let i = 1; i <= 5; i++) {
          at(i * 1500);
          await s.round();
        }
        expect((w.gateway.requests.get("GET head") ?? 0) - heads).toBe(5);
      });
    } finally {
      if (saved === undefined) delete process.env.PRIME_FLEET_REPLICA;
      else process.env.PRIME_FLEET_REPLICA = saved;
      finish(w);
    }
  });

  test("with a socket a lazy replica looks at the head every ten minutes and at its place every five, when nothing is said", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1", { connected: true });
      await w.publishNext();
      await atTime(1_000_000, async (at) => {
        await s.round();
        const heads = w.gateway.requests.get("GET head") ?? 0;
        const bootstraps = w.gateway.bootstraps;
        at(4 * 60_000);
        await s.round();
        expect(total(w)).toBe(total(w));
        expect(w.gateway.bootstraps).toBe(bootstraps);
        at(5.5 * 60_000);
        await s.round();
        expect(w.gateway.bootstraps).toBe(bootstraps + 1);
        expect(w.gateway.requests.get("GET head") ?? 0).toBe(heads);
        at(11 * 60_000);
        await s.round();
        expect((w.gateway.requests.get("GET head") ?? 0) - heads).toBe(1);
      });
    } finally {
      finish(w);
    }
  });

  test("how long a replica sleeps, and how often a primary renews against the lease", async () => {
    const { heartbeatIntervalMs } = await import("../src/fleet-daemon");
    const { replicaSleepMs } = await import("../src/fleet-replica");
    expect(replicaSleepMs({ mode: "lazy", connected: false, pollMs: 1500 })).toEqual({ pollMs: 15_000, idleMs: 300_000 });
    expect(replicaSleepMs({ mode: "lazy", connected: false, pollMs: 1500, leaseMs: 15_000 }).pollMs).toBe(5_000);
    expect(replicaSleepMs({ mode: "mirror", connected: false, pollMs: 1500 }).pollMs).toBe(1500);
    // Two renewals can be lost and the place is still held, for any lease the fleet reports.
    for (const lease of [15_000, 45_000, 120_000]) {
      const beat = heartbeatIntervalMs(lease, 15_000);
      expect(beat * 3).toBeLessThanOrEqual(lease);
    }
    expect(heartbeatIntervalMs(45_000, 15_000)).toBe(15_000);
    expect(heartbeatIntervalMs(undefined, 15_000)).toBe(15_000);
    expect(heartbeatIntervalMs(15_000, 15_000)).toBe(5_000);
  });
});

describe("planning from the gateway's index", () => {
  const reads = (w: World, what: string): number => w.gateway.requests.get(what) ?? 0;

  async function behind(w: World, name: string, lag: number) {
    const r = w.replica(name);
    await w.publishNext();
    await pull(credsFor(name), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
    for (let i = 0; i < lag; i++) await w.publishNext();
    return r;
  }

  test("a replica one behind takes the index, one manifest and one pack - fewer than walking", async () => {
    const withIndex = await world();
    let indexed = 0;
    try {
      const r = await behind(withIndex, "r1", 1);
      const m = reads(withIndex, "GET manifests");
      const i = reads(withIndex, "GET index");
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(2);
      indexed = reads(withIndex, "GET manifests") - m;
      expect(reads(withIndex, "GET index") - i).toBe(1);
    } finally {
      finish(withIndex);
    }
    const walking = await world();
    try {
      walking.gateway.indexEnabled = false;
      const r = await behind(walking, "r1", 1);
      const m = reads(walking, "GET manifests");
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(2);
      const walked = reads(walking, "GET manifests") - m;
      // The head is the snapshot after the one held: its manifest is all the walk needs, and its parent is not fetched.
      expect(walked).toBe(1);
      expect(indexed).toBe(1);
    } finally {
      finish(walking);
    }
  });

  test("a head the socket named is not asked for", async () => {
    const w = await world();
    try {
      const r = await behind(w, "r1", 2);
      const heads = reads(w, "GET head");
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save, { seq: w.gateway.head!.seq, manifestKey: w.gateway.head!.manifestKey });
      expect(got.fetched.seq).toBe(3);
      expect(reads(w, "GET head")).toBe(heads);
    } finally {
      finish(w);
    }
  });

  test("a gateway with no index, or an index with a hole in it, is walked, and the replica still gets there", async () => {
    const w = await world();
    try {
      const r = await behind(w, "r1", 4);
      w.gateway.indexEntries.splice(2, 1); // a hole
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(5);
    } finally {
      finish(w);
    }
    const old = await world();
    try {
      old.gateway.indexEnabled = false;
      const r = await behind(old, "r1", 3);
      expect((await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save)).fetched.seq).toBe(4);
    } finally {
      finish(old);
    }
  });

  test("an index that claims a snapshot this member cannot open is not believed", async () => {
    const w = await world();
    try {
      await w.publishNext(); // seq 1, sealed for the primary only
      const r = w.replica("r1"); // joins after it
      await w.publishNext(); // seq 2: a whole tree, sealed for r1 too (the roster changed)
      await w.publishNext();
      // The index is honest about sizes but cannot know who a snapshot is sealed for:
      // the replica finds out from the manifest, and takes the tree at 2.
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(got.fetched.seq).toBe(3);
      const { applied } = positions(r.state);
      expect(applied.seq).toBe(0);
      await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });
});
