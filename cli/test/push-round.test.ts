// What the agent's round does about pushes: it settles journals first, holds itself while one cannot be settled, and publishes what a push wrote
// together with the push's ref, recording the ledger that comes back.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { claimPlace, heartbeat, holdForPush, notePublishFailure, notePushPublished, PUSH_HOLD_LEASE_MS, round } from "../src/fleet-daemon.ts";
import { FAILING_ROUNDS, readPublishNotes, recordPublishFailure } from "../src/fleet-publish-notes.ts";
import { LedgerFullError, PUSH_LEDGER_MAX } from "../src/fleet-crypto.ts";
import { updateFleetState } from "../src/fleets.ts";
import { listJournals, readJournal, writeJournal } from "../src/push/apply-fs.ts";
import { clearHeldPush } from "../src/fleet-push-resolve.ts";
import { syncFleetSpace } from "../src/fleets.ts";
import { sha256Hex } from "../src/push/format.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: PushWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

async function writtenPush(): Promise<{ w: PushWorld; pushId: string }> {
  const w = new PushWorld();
  worlds.push(w);
  await w.firstSnapshot();
  w.env.hooks = {
    afterWrite: () => {
      throw new Error("the agent was killed");
    },
  };
  const { b } = await w.push([{ path: "a.txt", content: "a\n" }]);
  w.env.hooks = undefined;
  return { w, pushId: b.pushId };
}

function loopOf(w: PushWorld) {
  // What a round reads of a space; the agent's own type is not exported whole.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loop: any = {
    ...w.loop,
    space: { secret_dir: w.secretDir },
    dirty: true,
    claim: false,
    claimAt: 0,
    headDirty: false,
    lastHeadCheck: 0,
    lastPublish: 0,
    lastCheck: 0,
    primary: true,
    lastBootstrap: Date.now(),
    timing: {},
    paused: false,
    events: { connected: true },
    push: { engine: w.engine, stop() {} },
  };
  return loop;
}

describe("a round with a push that was written and not published", () => {
  test("publishes the push's ref with its snapshot, records the ledger, and settles the journal", async () => {
    const { w, pushId } = await writtenPush();
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
    const said: string[] = [];
    await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(said.join("\n")).toContain("published 2");
    expect(w.gateway.head!.seq).toBe(2);
    expect(w.state().pushLedger?.pushes.map((e) => [e[0], e[1]])).toEqual([[pushId, 2]]);
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(w.read("a.txt")).toBe("a\n");
  });

  test("★ a forced push that deletes most of the fleet's files and was left written is published by the round: its journal is its allowance", async () => {
    const w = new PushWorld({}, { files: Object.fromEntries(Array.from({ length: 500 }, (_, i) => ["d/f" + String(i).padStart(3, "0") + ".txt", "x" + i + "\n"])) });
    worlds.push(w);
    await w.firstSnapshot();
    w.env.hooks = {
      afterWrite: () => {
        throw new Error("the agent was killed");
      },
    };
    const deletes = Array.from({ length: 400 }, (_, i) => ({ path: "d/f" + String(i).padStart(3, "0") + ".txt", ifMatch: sha256Hex("x" + i + "\n") }));
    await w.push([], { delete: true, force: true, deletes });
    w.env.hooks = undefined;
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
    const said: string[] = [];
    await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(said.join("\n")).toContain("published 2");
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(existsSync(join(w.work, "d/f000.txt"))).toBe(false);
  });

  test("a space whose journal cannot be settled holds its round: nothing is snapshotted or published", async () => {
    const { w } = await writtenPush();
    w.env.headLedger = async () => {
      throw new Error("the gateway cannot be reached");
    };
    const said: string[] = [];
    writeFileSync(join(w.work, "later.txt"), "later\n");
    await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(said.join("\n")).toContain("rounds are held");
    expect(w.gateway.head!.seq).toBe(1);
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
  });

  test("a publish that the ledger has no room for holds the space, and the files stay", async () => {
    const { w, pushId } = await writtenPush();
    const loop = loopOf(w);
    const now = Date.now();
    const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i): [string, number, number, string] => [("s" + i).padEnd(22, "_"), 1, now + 3_600_000, "ab".repeat(16)]);
    w.env.headLedger = async () => ({ seq: 1, pushes: full });
    // The round's publish was refused by the ledger (see fleet-agent.ts): the engine is told, as the round tells it.
    w.engine.noteRoundLedgerFull(new LedgerFullError("the ledger is full"), [{ id: pushId, exp: Date.now() + 1000, root: "ab".repeat(16) }]);
    const held = await w.engine.beforeRound();
    expect(held).toMatchObject({ reason: "ledger-full", pushId });
    const said: string[] = [];
    await round(loop, { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(said.join("\n")).toContain("rounds are held");
    expect(existsSync(join(w.work, "a.txt"))).toBe(true);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a round whose publish the ledger has no room for tells the engine, which holds the space", async () => {
    const { w, pushId } = await writtenPush();
    const now = Date.now();
    const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i): [string, number, number, string] => [("q" + i).padEnd(22, "_"), 1, now + 3_600_000, "ab".repeat(16)]);
    updateFleetState(w.configPath, "acme", "a", { pushLedger: { seq: 1, pushes: full } });
    await expect(round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, () => undefined)).rejects.toThrow(LedgerFullError);
    expect(w.engine.blocked()).toMatchObject({ reason: "ledger-full", pushId });
    expect(w.gateway.head!.seq).toBe(1);
    expect(existsSync(join(w.work, "a.txt"))).toBe(true);
  });

  test("a space held for want of room in the ledger is let go when entries have expired and there is room again", async () => {
    const { w, pushId } = await writtenPush();
    const now = Date.now();
    const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i): [string, number, number, string] => [("r" + i).padEnd(22, "_"), 1, now + 3_600_000, "ab".repeat(16)]);
    w.engine.noteRoundLedgerFull(new LedgerFullError("the ledger is full"), [{ id: pushId, exp: now + 1000, root: "ab".repeat(16) }]);
    w.env.headLedger = async () => ({ seq: 1, pushes: full });
    expect(await w.engine.beforeRound()).toMatchObject({ reason: "ledger-full" });
    w.env.headLedger = async () => ({ seq: 1, pushes: full.slice(0, 10) });
    expect(await w.engine.beforeRound()).toBeUndefined();
    expect(w.engine.blocked()).toBeUndefined();
  });

  test("a written journal whose entry cannot be listed holds the space and is named, not retried as a failing publish", async () => {
    const { w, pushId } = await writtenPush();
    const journal = readJournal(w.gitDir, pushId)!;
    writeJournal(w.gitDir, { ...journal, exp: Date.now() + 40 * 60 * 60 * 1000 });
    expect(await w.engine.beforeRound()).toMatchObject({ reason: "invalid-entry", pushId });
    const said: string[] = [];
    await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(said.join("\n")).toContain("rounds are held");
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a space held by an anomaly stays frozen: no round, no catch-up, no manual sync, nothing written to its tree, until it is cleared", async () => {
    const w = new PushWorld({}, { files: { "README.md": "hello\n", "sub/x.txt": "orig\n" } });
    worlds.push(w);
    await w.firstSnapshot();
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const { b } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    w.env.hooks = undefined;
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["anomaly"]);
    // The space has lost the lease (a replica now) and the fleet has a newer snapshot: none of it may touch the held tree.
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      asked.push(String(input));
      return real(input as never, init);
    }) as typeof fetch;
    const said: string[] = [];
    try {
      const loop = loopOf(w);
      loop.primary = false;
      await round(loop, { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
      expect(said.join("\n")).toContain("rounds are held");
      expect(asked).toEqual([]);
      await expect(syncFleetSpace(w.configPath, "acme", "a", { work_dir: w.work, gateway: "http://fake", gateway_device: "dev-a", remote_token: "t", fleet: "acme" } as never)).rejects.toThrow(/held by a push/);
      expect(asked).toEqual([]);
      // Cleared: the next round goes on as usual.
      renameSync(join(w.work, "sub2"), join(w.work, "sub"));
      expect((await clearHeldPush(w.gitDir, w.work, b.pushId)).done).toBe("rolled-back");
      said.length = 0;
      await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
      expect(said.join("\n")).not.toContain("rounds are held");
      expect(asked.length).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = real;
    }
  });

  describe("a space that gave up its place because a push held it", () => {
    async function spy<T>(fn: (asked: string[]) => Promise<T>): Promise<T> {
      const real = globalThis.fetch;
      const asked: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        asked.push(String(input));
        return real(input as never, init);
      }) as typeof fetch;
      try {
        return await fn(asked);
      } finally {
        globalThis.fetch = real;
      }
    }

    test("its heartbeat does not take the place again", async () => {
      const { w } = await writtenPush();
      const loop = loopOf(w);
      loop.pushHold = { since: 0, released: true };
      await spy(async (asked) => {
        expect(await heartbeat(loop, () => undefined)).toBe(true);
        expect(asked).toEqual([]);
        loop.pushHold = undefined;
        await heartbeat(loop, () => undefined);
        expect(asked.length).toBeGreaterThan(0);
      });
    });

    test("a freed place is not claimed by it, and is by one that was never held", async () => {
      const { w } = await writtenPush();
      const loop = loopOf(w);
      loop.primary = false;
      loop.pushHold = { since: 0, released: true };
      claimPlace(loop, () => undefined);
      expect(loop.claim).toBe(false);
      loop.pushHold = undefined;
      claimPlace(loop, () => undefined);
      expect(loop.claim).toBe(true);
    });

    test("when the hold is over, the round says it asks for the place again", async () => {
      const w = new PushWorld();
      worlds.push(w);
      await w.firstSnapshot();
      const loop = loopOf(w);
      loop.pushHold = { since: 0, released: true };
      // What the round sets, in order: it asks for the place again (a claim, at once, and a place taken anew), whatever it does with that after.
      const claims: unknown[] = [];
      const boots: unknown[] = [];
      let claim = loop.claim;
      Object.defineProperty(loop, "claim", { get: () => claim, set: (v) => void (claims.push(v), (claim = v)), configurable: true });
      let boot = loop.lastBootstrap;
      Object.defineProperty(loop, "lastBootstrap", { get: () => boot, set: (v) => void (boots.push(v), (boot = v)), configurable: true });
      const said: string[] = [];
      await round(loop, { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
      expect(said.join("\n")).toContain("asks for its place again");
      expect(claims[0]).toBe(true);
      expect(boots[0]).toBe(0);
      expect(loop.pushHold).toBeUndefined();
    });
  });
});

describe("a push beside a publish that is blocked", () => {
  const ledgerFull = () => new LedgerFullError("the ledger is full");

  test("a round that is held for a push is not a publish that fails, and a ledger that is full is the push's hold, not a failing publish", async () => {
    const { w } = await writtenPush();
    w.env.headLedger = async () => {
      throw new Error("the gateway cannot be reached");
    };
    const loop = loopOf(w);
    loop.publishTried = false;
    await round(loop, { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, () => undefined);
    expect(loop.publishTried).toBe(false);
    // The round's publish that the ledger refused is thrown to the loop, which counts failures: this one is not counted, however often.
    loop.publishTried = true;
    for (let i = 0; i < FAILING_ROUNDS + 2; i++) notePublishFailure(loop, ledgerFull());
    expect(readPublishNotes(w.paths.keyFile).blocked).toBeUndefined();
    expect(loop.publishFailures ?? 0).toBe(0);
    // Any other error still counts.
    for (let i = 0; i < FAILING_ROUNDS; i++) notePublishFailure(loop, new Error("the gateway said no"));
    expect(readPublishNotes(w.paths.keyFile).blocked?.reason).toBe("failing");
  });

  test("the publish of a push is a success of the member's publishing: a block ends with it", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const loop = loopOf(w);
    recordPublishFailure(w.paths.keyFile, { reason: "failing", message: "the gateway said no", since: Date.now() - 60_000, rounds: 3 });
    loop.publishFailures = 3;
    loop.onPublished = (r: Parameters<typeof notePushPublished>[1]) => notePushPublished(loop, r);
    // The engine's own publish records through the loop, as it does in the agent.
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const planned = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(planned?.status).toBe("planned");
    Object.assign(w.loop, { onPublished: loop.onPublished });
    expect(readPublishNotes(w.paths.keyFile).blocked).toBeDefined();
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect((await w.settle(b))?.status).toBe("published");
    expect(readPublishNotes(w.paths.keyFile).blocked).toBeUndefined();
    expect(loop.publishFailures).toBe(0);
  });

  test("a push that fails never says a publish is blocked: it follows its own outcomes", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const { PublishFencedError, SnapshotTooBigError } = await import("../src/fleet-transport.ts");
    for (const err of [new PublishFencedError("another primary"), new SnapshotTooBigError("too big", { bytes: 10, limit: 5 })]) {
      w.env.publish = async () => {
        throw err;
      };
      const { done } = await w.push([{ path: "a" + Math.random().toString(36).slice(2, 6) + ".txt", content: "a\n" }]);
      expect(["retry", "refused"]).toContain(done?.status ?? "");
      expect(readPublishNotes(w.paths.keyFile).blocked).toBeUndefined();
    }
  });

  test("when the hold has lasted ten minutes the space gives up the lease and a blocked publish with it: the hold is what is said", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const loop = loopOf(w);
    recordPublishFailure(w.paths.keyFile, { reason: "failing", message: "the gateway said no", since: Date.now() - 3600_000, rounds: 9 });
    loop.publishFailures = 9;
    const said: string[] = [];
    const t0 = Date.now();
    await holdForPush(loop, { reason: "host-write-anomaly", detail: "x" }, (m) => void said.push(m), t0);
    expect(loop.primary).toBe(true);
    expect(readPublishNotes(w.paths.keyFile).blocked).toBeDefined();
    await holdForPush(loop, { reason: "host-write-anomaly", detail: "x" }, (m) => void said.push(m), t0 + PUSH_HOLD_LEASE_MS + 1);
    expect(loop.primary).toBe(false);
    expect(readPublishNotes(w.paths.keyFile).blocked).toBeUndefined();
    expect(said.join("\n")).toContain("gave up its place");
  });
});

