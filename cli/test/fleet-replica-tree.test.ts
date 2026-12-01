import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { gitSync } from "./git";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateKeyPair, NotSealedYetError, publish, pull } from "../src/fleet-agent";
import { hasCommit, snapshot } from "../src/fleet-sync";
import { applyReady, prefetch } from "../src/fleet-replica";
import { FakeGateway, credsFor, fingerprint, sameTree } from "./fleet-fake-gateway";
import { applyTestTimeout } from "./setup";
import { type World, world, finish, space, baseline, total, publishedTree, treeOf } from "./helpers/fleet-replica-world";

applyTestTimeout();

describe("publishing a tree that was just taken", () => {
  test("the tree the caller took is published when the files are as they were, and a tree taken again when they are not", async () => {
    const w = await world();
    try {
      const first = await w.publishNext();
      const snap = (): Promise<{ tree: string }> => snapshot({ work: w.primaryWork, gitDir: w.primary.gitDir, base: first.commit, treeOnly: true });
      writeFileSync(join(w.primaryWork, "f0.txt"), "taken");
      const taken = (await snap()).tree;
      writeFileSync(join(w.primaryWork, "f0.txt"), "written after it was taken");
      const now = await treeOf(w, w.primaryWork);
      expect(now).not.toBe(taken);
      const creds = credsFor("primary-device");

      // Said to be unchanged: the tree taken is the one that goes out, and the work tree is not looked at again.
      const a = await publish(creds, "x", w.primary, first.commit, first.seq, 1, first.roster, { known: { tree: taken, base: first.commit, unchanged: async () => true } });
      expect(publishedTree(w)).toBe(taken);

      // Said to have changed, or not answering: taken again, as it is now.
      const b = await publish(creds, "x", w.primary, a.commit, a.seq, 1, a.roster, { known: { tree: taken, base: a.commit, unchanged: async () => false } });
      expect(publishedTree(w)).toBe(now);
      writeFileSync(join(w.primaryWork, "f1.txt"), "again");
      const c = await publish(creds, "x", w.primary, b.commit, b.seq, 1, b.roster, {
        known: { tree: taken, base: b.commit, unchanged: () => Promise.reject(new Error("could not look")) },
      });
      expect(publishedTree(w)).toBe(await treeOf(w, w.primaryWork));

      // The tree was said to be unchanged, but something has been seen to change since: taken again.
      writeFileSync(join(w.primaryWork, "f3.txt"), "seen to change");
      const d = await publish(creds, "x", w.primary, c.commit, c.seq, 1, c.roster, { known: { tree: taken, base: c.commit, unchanged: async () => true, quiet: () => false } });
      expect(publishedTree(w)).toBe(await treeOf(w, w.primaryWork));
      expect(publishedTree(w)).not.toBe(taken);

      // Built on something else than the snapshot the tree was taken on: not used.
      writeFileSync(join(w.primaryWork, "f2.txt"), "third");
      await publish(creds, "x", w.primary, d.commit, d.seq, 1, d.roster, { known: { tree: taken, base: first.commit, unchanged: async () => true } });
      expect(publishedTree(w)).toBe(await treeOf(w, w.primaryWork));
    } finally {
      finish(w);
    }
  });

  test("a publish that first has to catch up writes the fleet's files over the tree, so the tree taken is not used", async () => {
    const w = await world();
    try {
      const other = w.replica("other");
      const first = await w.publishNext();
      await pull(credsFor("other"), "x", other.paths, 0, null, (s) => other.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      // Another member takes the lease and publishes a file of its own: this one is behind.
      w.gateway.primary = "other";
      writeFileSync(join(other.paths.work, "from-other.txt"), "other's");
      const next = await publish(credsFor("other"), "x", other.paths, first.commit, first.seq, 2, first.roster);
      w.gateway.primary = "primary-device";
      const stale = await treeOf(w, w.primaryWork);
      const done = await publish(credsFor("primary-device"), "x", w.primary, first.commit, first.seq, 2, first.roster, {
        known: { tree: stale, base: first.commit, unchanged: async () => true },
      });
      expect(done.seq).toBe(next.seq + 1);
      expect(readFileSync(join(w.primaryWork, "from-other.txt"), "utf8")).toBe("other's");
      expect(publishedTree(w)).not.toBe(stale);
      expect(publishedTree(w)).toBe(await treeOf(w, w.primaryWork));
    } finally {
      finish(w);
    }
  });
});

describe("staging by name, and a replica that edited nothing", () => {
  /** git's own trace of a call: the commands it ran. */
  async function traced<T>(fn: () => Promise<T>): Promise<{ value: T; commands: string[] }> {
    const trace = join(tmpdir(), "git-trace-" + Math.random().toString(36).slice(2));
    const before = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
      const value = await fn();
      const text = existsSync(trace) ? readFileSync(trace, "utf8") : "";
      return { value, commands: [...text.matchAll(/built-in: git (.*)$/gm)].map((m) => m[1]!) };
    } finally {
      rmSync(trace, { force: true });
      if (before === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = before;
    }
  }
  const whole = (commands: string[]): number => commands.filter((c) => /^add -A -- \./.test(c)).length;
  const named = (commands: string[]): number => commands.filter((c) => /^add -A --pathspec-from-file/.test(c)).length;

  test("the primary's round stages what the watcher named, by name; the backstop's round stages the whole tree", async () => {
    const { noteChangedPath } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
      s.loop.dirty = true;
      await s.round();
      expect(s.said).toContain("published 1");
      expect(s.loop.indexTrusted).toBe(true);

      // A change the watcher named is staged by name.
      writeFileSync(join(s.paths.work, "made.txt"), "changed once\n");
      noteChangedPath(s.loop, "made.txt");
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      const first = await traced(() => s.round());
      expect(s.said).toContain("published 2");
      expect(whole(first.commands)).toBe(0);
      expect(named(first.commands)).toBeGreaterThan(0);

      // A change nobody named (an event that was lost) is in the next whole staging, which the backstop's round makes.
      writeFileSync(join(s.paths.work, "other.txt"), "nobody said\n");
      s.loop.lastCheck = 0;
      s.loop.lastBootstrap = Date.now();
      const backstop = await traced(() => s.round());
      expect(s.said).toContain("published 3");
      // (The publish that follows a round with no watcher event takes the tree again itself, so that is two whole stagings.)
      expect(whole(backstop.commands)).toBeGreaterThan(0);
      expect(named(backstop.commands)).toBe(0);
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a round that was asked for with nothing named stages the whole tree", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      s.loop.dirty = true;
      await s.round();
      expect(s.loop.indexTrusted).toBe(true);
      writeFileSync(join(s.paths.work, "made.txt"), "one\n");
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      expect(whole((await traced(() => s.round())).commands)).toBe(1);
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a member that stops being the primary no longer trusts the index of its snapshots", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      s.loop.dirty = true;
      await s.round();
      expect(s.loop.indexTrusted).toBe(true);
      w.gateway.primary = "someone-else";
      s.loop.primary = false;
      s.loop.lastBootstrap = 0;
      await s.round();
      expect(s.loop.primary).toBe(false);
      expect(s.loop.indexTrusted).toBe(false);
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a replica that has edited nothing is brought to the next snapshot without staging its work tree", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 3; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      const done = await traced(() => applyReady(credsFor("r1"), "x", r.paths, r.state, r.save));
      expect(done.value!.applied.seq).toBe(4);
      expect(done.value!.kept).toBeUndefined();
      // Before: the work tree was staged and written as a tree, to be compared with the one applied before.
      expect(done.commands.filter((c) => /^add/.test(c))).toEqual([]);
      // (The one tree written is the apply index, checked against the snapshot that was applied.)
      expect(done.commands.filter((c) => /^write-tree/.test(c)).length).toBeLessThanOrEqual(1);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(r.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  }, 60_000);

  test("a replica's own new file is still kept when the next snapshot is written", async () => {
    const w = await world();
    try {
      const r = w.replica("r1");
      await w.publishNext();
      await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
      for (let i = 0; i < 2; i++) await w.publishNext();
      await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save);
      writeFileSync(join(r.paths.work, "mine.md"), "a note of the replica's own\n");
      const done = await applyReady(credsFor("r1"), "x", r.paths, r.state, r.save);
      expect(done!.kept?.moved).toBe(1);
      expect(readFileSync(join(done!.kept!.to, "mine.md"), "utf8")).toBe("a note of the replica's own\n");
      expect(existsSync(join(r.paths.work, "mine.md"))).toBe(false);
      rmSync(done!.kept!.to, { recursive: true, force: true });
    } finally {
      finish(w);
    }
  }, 60_000);
});

describe("the primary's round with a tree it has just taken", () => {
  // How often git staged the work tree and wrote a tree, counted from git's own trace.
  const counted = (trace: string): { add: number; writeTree: number } => {
    const text = existsSync(trace) ? readFileSync(trace, "utf8") : "";
    return { add: (text.match(/built-in: git add /g) ?? []).length, writeTree: (text.match(/built-in: git write-tree/g) ?? []).length };
  };

  async function primaryRound(w: World, between?: (work: string) => void) {
    const s = await space(w, "r1");
    w.gateway.primary = "r1";
    s.loop.primary = true;
    s.loop.dirty = true;
    s.loop.lastBootstrap = Date.now();
    writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
    await s.round();
    expect(s.said).toContain("published 1");

    // A change, and then the next round.
    writeFileSync(join(s.paths.work, "made.txt"), "changed once\n");
    s.loop.dirty = true;
    s.loop.lastBootstrap = Date.now();
    // The change in between: after the round has taken its tree, before it publishes (its next question to the fleet).
    if (between) {
      const handle = w.gateway.handle.bind(w.gateway);
      let done = false;
      w.gateway.handle = (async (...args: Parameters<FakeGateway["handle"]>) => {
        if (!done && args[2].endsWith("/keys")) {
          done = true;
          between(s.paths.work);
        }
        return handle(...args);
      }) as FakeGateway["handle"];
    }
    const trace = join(w.root, "git-trace-" + Math.random().toString(36).slice(2));
    const before = process.env.GIT_TRACE;
    process.env.GIT_TRACE = trace;
    try {
      await s.round();
    } finally {
      if (before === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = before;
    }
    return { s, ...counted(trace) };
  }

  test("is staged once, not twice, when nothing changed between", async () => {
    const w = await world();
    try {
      const { s, add, writeTree } = await primaryRound(w);
      expect(s.said).toContain("published 2");
      expect(add).toBe(1);
      expect(writeTree).toBe(1);
      expect(publishedTree(w)).toBe(await treeOf(w, s.paths.work));
    } finally {
      finish(w);
    }
  });

  for (const sameSize of [false, true]) {
    test("a file written between the two looks (" + (sameSize ? "same size, old write time put back" : "longer") + ") is in what is published", async () => {
      const w = await world();
      try {
        const { s, add } = await primaryRound(w, (work) => {
          const file = join(work, "made.txt");
          const was = statSync(file);
          writeFileSync(file, sameSize ? "CHANGED ONCE\n" : "changed twice, and longer\n");
          if (sameSize) utimesSync(file, was.atime, was.mtime);
        });
        expect(s.said).toContain("published 2");
        // The tree was taken again: the staging ran twice.
        expect(add).toBe(2);
        // On Windows git itself does not see a rewrite that keeps the size and the write time (it looks at neither
        // the change time nor the inode), so what it stages is not the file as it is; the look at the files is.
        if (!(sameSize && process.platform === "win32")) expect(publishedTree(w)).toBe(await treeOf(w, s.paths.work));
      } finally {
        finish(w);
      }
    });
  }

  test("a file written after the files were looked at again, while the fleet is being asked, is in what is published", async () => {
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
      // The publish looks at the head's manifest after its first three questions; by then the look at the files
      // is long done (it is made at the same time as the questions), and the watcher has the write.
      const handle = w.gateway.handle.bind(w.gateway);
      let seen = 0;
      w.gateway.handle = (async (...args: Parameters<FakeGateway["handle"]>) => {
        if (args[2].includes("/manifests/") && ++seen === 1) {
          await Bun.sleep(300);
          writeFileSync(join(s.paths.work, "made.txt"), "written while the fleet was asked, longer\n");
          s.loop.dirty = true;
        }
        return handle(...args);
      }) as FakeGateway["handle"];
      await s.round();
      expect(s.said).toContain("published 2");
      expect(publishedTree(w)).toBe(await treeOf(w, s.paths.work));
    } finally {
      finish(w);
    }
  });

  test("a file that arrives between them is in what is published too", async () => {
    const w = await world();
    try {
      const { s } = await primaryRound(w, (work) => writeFileSync(join(work, "arrived.txt"), "new"));
      expect(publishedTree(w)).toBe(await treeOf(w, s.paths.work));
      expect(readFileSync(join(s.paths.work, "arrived.txt"), "utf8")).toBe("new");
      // And it is a file of the published tree.
      const listing = gitSync(["--git-dir=" + s.paths.gitDir, "ls-tree", "-r", "--name-only", publishedTree(w)], { encoding: "utf8" });
      expect(listing).toContain("arrived.txt");
    } finally {
      finish(w);
    }
  });
});

describe("a tree that is written to without a pause", () => {
  test("is held back longer after each publish that comes in a rush, and not at all after a pause", async () => {
    const { holdAfterPublish, HOLD_FIRST_MS, HOLD_MAX_MS } = await import("../src/fleet-daemon");
    let state = { lastPublish: 0, rapid: 0, holdMs: 0 };
    const at = (now: number): number => {
      const next = holdAfterPublish(state, now);
      state = { lastPublish: now, ...next };
      return next.holdMs;
    };
    // The first publish, and one after a pause: not held.
    expect(at(10_000)).toBe(0);
    // A train of publishes less than a second apart: a second, two, four, ... up to the longest.
    const holds = [at(10_300), at(10_900), at(11_700), at(13_000), at(15_500), at(20_000), at(25_100), at(30_200)];
    expect(holds.slice(0, 4)).toEqual([HOLD_FIRST_MS, 2 * HOLD_FIRST_MS, 4 * HOLD_FIRST_MS, HOLD_MAX_MS]);
    expect(Math.max(...holds)).toBe(HOLD_MAX_MS);
    expect(holds[holds.length - 1]).toBe(HOLD_MAX_MS);
    // Once the writer stops for long enough, the next change goes out at once and the hold is gone.
    expect(at(60_000)).toBe(0);
    // A change every two seconds, however long that goes on, is never held.
    state = { lastPublish: 0, rapid: 0, holdMs: 0 };
    for (let t = 100_000; t < 120_000; t += 2000) expect(at(t)).toBe(0);
  });

  test("a change inside the hold is not taken, stays noted, and wakes the loop when the hold is over", async () => {
    const { loopSleepMs } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      s.loop.dirty = true;
      writeFileSync(join(s.paths.work, "a.txt"), "1");
      await s.round();
      expect(s.said).toContain("published 1");
      // Held: a change comes, and the round does nothing about it yet.
      s.loop.holdUntil = Date.now() + 400;
      s.loop.dirty = true;
      writeFileSync(join(s.paths.work, "a.txt"), "2");
      const asked = total(w);
      await s.round();
      expect(total(w)).toBe(asked);
      expect(s.said.filter((x) => x.startsWith("published"))).toEqual(["published 1"]);
      expect(s.loop.dirty).toBe(true);
      // The loop does not go to sleep for as long as an idle primary would.
      expect(loopSleepMs(s.loop, 1500)).toBeLessThanOrEqual(405);
      // Once the hold is over the change is published.
      await Bun.sleep(420);
      await s.round();
      expect(s.said).toContain("published 2");
    } finally {
      finish(w);
    }
  });

  test("a publish that follows another within moments sets a hold, and a lone change none", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      const publishOnce = async (body: string): Promise<void> => {
        writeFileSync(join(s.paths.work, "a.txt"), body);
        s.loop.dirty = true;
        s.loop.holdUntil = 0;
        s.loop.lastBootstrap = Date.now();
        await s.round();
      };
      await publishOnce("1");
      expect(s.loop.holdUntil ?? 0).toBe(0);
      // The second follows the first "within moments", however slow this machine is to make a publish: it is what a round
      // that takes a second or more (git on Windows) would otherwise make a lone change of.
      s.loop.lastPublish = Date.now() + 60_000;
      const began = Date.now();
      await publishOnce("2");
      expect(s.loop.holdMs).toBe(1000);
      // The hold was set by this publish (a round that takes more than the hold itself, as on a slow runner, has it over
      // by the time it is looked at, so it is not compared with now).
      expect(s.loop.holdUntil).toBeGreaterThanOrEqual(began);
    } finally {
      finish(w);
    }
  });

  test("a file appended to every 100 ms is published a handful of times in four seconds, not at every round", async () => {
    const w = await world();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "app.log.txt"), "");
      s.loop.dirty = true;
      await s.round();
      const writer = setInterval(() => appendFileSync(join(s.paths.work, "app.log.txt"), "line " + Date.now() + "\n"), 100);
      const end = Date.now() + 4000;
      try {
        while (Date.now() < end) {
          s.loop.dirty = true; // what the watcher says at every write
          s.loop.lastBootstrap = Date.now();
          await s.round();
          await Bun.sleep(10);
        }
      } finally {
        clearInterval(writer);
      }
      const publishes = s.said.filter((x) => x.startsWith("published")).length;
      // Round after round it would have been one publish every third of a second or so.
      expect(publishes).toBeLessThanOrEqual(6);
      expect(publishes).toBeGreaterThanOrEqual(2);
    } finally {
      finish(w);
    }
  });
});

describe("fetching the manifest and the pack of a step", () => {
  // The requests as they start and end, with the index made slow, to see what waits for what.
  function watching(): { log: string[] } {
    const inner = globalThis.fetch;
    const log: string[] = [];
    (globalThis as { fetch: unknown }).fetch = (async (url: string, init: { method?: string }) => {
      const kind = new URL(String(url)).pathname.split("/")[3] ?? "";
      const tag = (init?.method ?? "GET") + " " + kind;
      log.push("start " + tag);
      if (kind === "index") await Bun.sleep(200);
      try {
        return await (inner as (u: string, i: unknown) => Promise<Response>)(url, init);
      } finally {
        log.push("end " + tag);
      }
    }) as unknown as typeof fetch;
    return { log };
  }

  async function oneBehind(w: World) {
    const r = w.replica("r1");
    await w.publishNext();
    await pull(credsFor("r1"), "x", r.paths, 0, null, (s) => r.save({ seq: s.seq, base: s.commit, tree: s.tree }));
    await w.publishNext();
    return { r, hint: { seq: 2, manifestKey: w.gateway.head!.manifestKey } };
  }

  test("the manifest and the pack of the newest step are asked for while the index is, not after it", async () => {
    const w = await world();
    try {
      const { r, hint } = await oneBehind(w);
      w.gateway.packReads.length = 0;
      const { log } = watching();
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save, hint);
      expect(got.fetched.seq).toBe(2);
      expect(got.steps).toBe(1);
      const at = (e: string): number => log.indexOf(e);
      expect(at("start GET manifests")).toBeGreaterThanOrEqual(0);
      expect(at("start GET manifests")).toBeLessThan(at("end GET index"));
      expect(at("start GET packs")).toBeGreaterThanOrEqual(0);
      expect(at("start GET packs")).toBeLessThan(at("end GET index"));
      // Asked for once, not twice.
      expect(w.gateway.packReads.length).toBe(1);
      expect(log.filter((e) => e === "start GET manifests").length).toBe(1);
    } finally {
      finish(w);
    }
  });

  test("the pack asked for early is the one the route takes: the whole tree when the change is the bigger of the two", async () => {
    const { planCatchUp } = await import("../src/fleet-agent");
    const { createHash } = await import("node:crypto");
    const w = await world();
    try {
      const { hint } = await oneBehind(w);
      // The head's manifest says that it carries the change as well, and that the change is the bigger one.
      const manifest = JSON.parse(w.gateway.payloads.get(hint.manifestKey)!.toString("utf8")) as Record<string, unknown> & { packKey: string };
      Object.assign(manifest, { full: true, packBytes: 1000, delta: { packKey: "fleets/x/packs/" + "d".repeat(64), packHash: "d".repeat(64), bytes: 10_000_000 } });
      const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
      const key = "fleets/x/manifests/" + createHash("sha256").update(bytes).digest("hex");
      w.gateway.payloads.set(key, bytes);
      w.gateway.indexEntries = w.gateway.indexEntries.map((e) => (e.seq === 2 ? { ...e, manifestKey: key, full: true, packBytes: 1000, deltaBytes: 10_000_000 } : e));
      const plan = await planCatchUp(credsFor("r1"), "x", 1, { seq: 2, manifestKey: key });
      expect(plan.chain.map((c) => c.whole)).toEqual([true]);
      expect([...plan.prefetched!.keys()]).toEqual([manifest.packKey]);
      expect(plan.chain[0]!.packKey).toBe(manifest.packKey);
    } finally {
      finish(w);
    }
  });

  test("a manifest the head names is asked for once, even when the index is ahead of the head the socket said", async () => {
    const w = await world();
    try {
      const { r } = await oneBehind(w);
      await w.publishNext(); // the head is 3 now, and the socket's word is 2
      const stale = { seq: 2, manifestKey: w.gateway.indexEntries.find((e) => e.seq === 2)!.manifestKey };
      w.gateway.requests.clear();
      const got = await prefetch(credsFor("r1"), "x", r.paths, r.state, r.save, stale);
      expect(got.fetched.seq).toBe(3);
      // The manifests of 2 and 3, once each.
      expect(w.gateway.requests.get("GET manifests")).toBe(2);
    } finally {
      finish(w);
    }
  });

  test("a snapshot that is not sealed for the member fetches no pack, and leaves nothing behind", async () => {
    const w = await world();
    try {
      await w.publishNext();
      await w.publishNext();
      // Joined after both were published: neither is sealed for it.
      const late = w.replica("late");
      const hint = { seq: 2, manifestKey: w.gateway.head!.manifestKey };
      w.gateway.packReads.length = 0;
      watching();
      let kept = 0;
      await expect(prefetch(credsFor("late"), "x", late.paths, { ...late.state, seq: 1, fetchedSeq: 1 }, () => void kept++, hint)).rejects.toBeInstanceOf(NotSealedYetError);
      await Bun.sleep(100);
      expect(w.gateway.packReads).toEqual([]);
      expect(kept).toBe(0);
      expect(await hasCommit(late.paths.gitDir, "a".repeat(40))).toBe(false);
    } finally {
      finish(w);
    }
  });

  test("a pack that is gone is a refusal of the step, however early it was asked for, and nothing is kept", async () => {
    const w = await world();
    try {
      const { r, hint } = await oneBehind(w);
      const manifest = JSON.parse(w.gateway.payloads.get(hint.manifestKey)!.toString("utf8")) as { packKey: string; delta?: { packKey: string } };
      w.gateway.payloads.delete(manifest.delta?.packKey ?? manifest.packKey);
      watching();
      let kept = 0;
      await expect(prefetch(credsFor("r1"), "x", r.paths, r.state, () => void kept++, hint)).rejects.toThrow(/let go/);
      await Bun.sleep(100);
      expect(kept).toBe(0);
      expect(r.state.seq).toBe(1);
      expect(w.gateway.head!.seq).toBe(2);
    } finally {
      finish(w);
    }
  });
});

describe("a primary whose state could not be written after it published", () => {
  // `restart`: the agent was restarted between the failed write and the next round (a new loop, with no memory of it).
  // `lost`: another writer took the note away meanwhile; the agent that is still running has it in memory.
  for (const how of ["", "restart", "lost"]) {
    const restart = how === "restart";
    test(`keeps what was written in the work tree meanwhile: its own snapshot is not pulled over it as if it were another member's${how ? " (" + how + ")" : ""}`, async () => {
      const { fleetStateDir } = await import("../src/fleets");
      const { hostname } = await import("node:os");
      const w = await world();
      const holder = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
      try {
        let s = await space(w, "r1", { connected: true });
        w.gateway.primary = "r1";
        const primary = (): void => {
          s.loop.primary = true;
          s.loop.dirty = true;
          s.loop.lastBootstrap = Date.now();
        };
        primary();
        writeFileSync(join(s.paths.work, "a.txt"), "one\n");
        await s.round();
        expect(s.said).toContain("published 1");

        // The next snapshot is published, and the state file is not written: another process has its lock.
        const lock = join(fleetStateDir(s.loop.configPath, "x", "r1"), "state.lock");
        mkdirSync(lock);
        writeFileSync(join(lock, "owner"), JSON.stringify({ pid: holder.pid, token: "theirs", host: hostname(), at: Date.now() }));
        primary();
        writeFileSync(join(s.paths.work, "a.txt"), "two\n");
        await expect(s.round()).rejects.toThrow(/did not let go/);
        expect(w.gateway.head?.seq).toBe(2);
        rmSync(lock, { recursive: true, force: true });

        if (restart) s = await space(w, "r1", { connected: true });
        if (how === "lost") rmSync(join(fleetStateDir(s.loop.configPath, "x", "r1"), "published.json"), { force: true });

        // The person goes on working. The next round must publish that, not replace it with the snapshot it already published.
        writeFileSync(join(s.paths.work, "a.txt"), "three: written after the snapshot\n");
        writeFileSync(join(s.paths.work, "b.txt"), "new\n");
        primary();
        await s.round();
        expect(readFileSync(join(s.paths.work, "a.txt"), "utf8")).toBe("three: written after the snapshot\n");
        expect(readFileSync(join(s.paths.work, "b.txt"), "utf8")).toBe("new\n");
        expect(s.state().seq).toBe(3);
        // What was kept for it is gone once the state file says as much.
        expect(readdirSync(fleetStateDir(s.loop.configPath, "x", "r1"))).not.toContain("published.json");
      } finally {
        holder.kill();
        finish(w);
      }
    }, 30_000);
  }

  test("a writer that read the state before the note was made does not take the note away", async () => {
    const { fleetStateDir, readFleetState, recordPublished, writeFleetState, updateFleetState, hasUnwrittenPosition } = await import("../src/fleets");
    const root = mkdtempSync(join(tmpdir(), "fleet-state-"));
    try {
      const config = join(root, "config.json");
      fleetStateDir(config, "x", "r1");
      // The patch is read by the writer after it has read the state, and under its lock: that is when the note is made.
      const meanwhile = <T extends object>(patch: T): T =>
        Object.defineProperty(patch, "tree", {
          enumerable: true,
          get() {
            recordPublished(config, "x", "r1", { seq: 2, base: "b".repeat(40), tree: "t2" });
            return "t1";
          },
        });
      for (const write of [
        () => updateFleetState(config, "x", "r1", meanwhile({ seq: 1, base: "a".repeat(40) })),
        () => writeFleetState(config, "x", "r1", meanwhile({ seq: 1, base: "a".repeat(40) }), { replace: true }),
      ]) {
        rmSync(join(fleetStateDir(config, "x", "r1"), "state.json"), { force: true });
        write();
        // The other writer's older position is on disk, and the note is what says where the member is.
        expect(hasUnwrittenPosition(config, "x", "r1")).toBe(true);
        expect(readFleetState(config, "x", "r1").seq).toBe(2);
        // A later write that is not behind it takes the note into the file and away.
        writeFleetState(config, "x", "r1", readFleetState(config, "x", "r1"));
        expect(hasUnwrittenPosition(config, "x", "r1")).toBe(false);
        expect(readFleetState(config, "x", "r1").seq).toBe(2);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a reader of the state sees the position that was published, and a state file that has caught up is not overlaid by it", async () => {
    const { fleetStateDir, readFleetState, recordPublished, writeFleetState, hasUnwrittenPosition } = await import("../src/fleets");
    const root = mkdtempSync(join(tmpdir(), "fleet-state-"));
    try {
      const config = join(root, "config.json");
      fleetStateDir(config, "x", "r1");
      writeFleetState(config, "x", "r1", { seq: 1, base: "a".repeat(40) });
      recordPublished(config, "x", "r1", { seq: 2, base: "b".repeat(40), tree: "t2", roster: "r", memberCount: 2, fetchedSeq: 9 });
      expect(hasUnwrittenPosition(config, "x", "r1")).toBe(true);
      // The position, and nothing else of what was kept.
      expect(readFleetState(config, "x", "r1")).toEqual({ seq: 2, base: "b".repeat(40), tree: "t2", roster: "r", memberCount: 2 });
      // Any write of the state puts it in the file and removes the note.
      writeFleetState(config, "x", "r1", readFleetState(config, "x", "r1"));
      expect(hasUnwrittenPosition(config, "x", "r1")).toBe(false);
      expect(readFleetState(config, "x", "r1").seq).toBe(2);
      // One that is behind the file is of no account.
      recordPublished(config, "x", "r1", { seq: 1, base: "c".repeat(40) });
      expect(readFleetState(config, "x", "r1").seq).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a state file from an older build", () => {
  test("loses the pointer to a manifest when it is next written", async () => {
    const { readFleetState, writeFleetState } = await import("../src/fleets");
    const root = mkdtempSync(join(tmpdir(), "fleet-state-"));
    try {
      const config = join(root, "config.json");
      const { fleetStateDir } = await import("../src/fleets");
      writeFileSync(join(fleetStateDir(config, "x", "r1"), "state.json"), JSON.stringify({ seq: 3, base: "a".repeat(40), manifest: "fleets/x/manifests/" + "b".repeat(64) }));
      expect(Object.keys(readFleetState(config, "x", "r1"))).toContain("manifest");
      writeFleetState(config, "x", "r1", { ...readFleetState(config, "x", "r1"), seq: 4 });
      const after = readFleetState(config, "x", "r1");
      expect(after.seq).toBe(4);
      expect(Object.keys(after)).not.toContain("manifest");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the beat of a replica that waits for the lease", () => {
  test("wakes the round when it can take the lease now, and leaves it asleep when it is another's turn", async () => {
    const { heartbeat } = await import("../src/fleet-daemon");
    const w = await world();
    try {
      await w.publishNext();
      const s = await space(w, "r1", { connected: false });
      w.gateway.primary = ""; // the lease is free, and r1 is behind
      w.gateway.applied.set("r1", 0);
      let woken = 0;
      s.loop.lastBootstrap = 1;
      // Another replica is catching up and has the claim: r1 is told to wait for it.
      w.gateway.claim = { device: "someone-else", since: Date.now(), until: Date.now() + 20_000, queue: [] };
      expect(await heartbeat(s.loop as never, () => void woken++, 10_000_000)).toBe(true);
      expect(s.loop.claim).toBe(true);
      expect(s.loop.claimAt).toBeGreaterThan(Date.now() + 5_000);
      expect(woken).toBe(0);
      // Nobody has it: r1 may start now.
      w.gateway.claim = null;
      s.loop.lastBootstrap = 1;
      expect(await heartbeat(s.loop as never, () => void woken++, 20_000_000)).toBe(true);
      expect(s.loop.claimAt).toBeLessThanOrEqual(Date.now());
      expect(woken).toBe(1);
    } finally {
      finish(w);
    }
  });
});

describe("a member the fleet admitted as a viewer", () => {
  /** A viewer that has been told so by the fleet, with the fleet at a snapshot it holds. */
  async function viewer(w: World) {
    w.gateway.seed("primary-device", loadOrCreateKeyPair(w.primary.keyFile).publicKey);
    const s = await baseline(w, "v1");
    w.gateway.viewers.add("v1");
    // Without a socket a replica asks for its place: that is how the fleet tells it what it is.
    s.loop.events.connected = false;
    s.loop.lastBootstrap = 0;
    await s.round();
    return s;
  }

  test("is told so when it asks for its place, and takes no claim for the lease", async () => {
    const w = await world();
    try {
      const s = await viewer(w);
      expect(s.loop.viewer).toBe(true);
      expect(s.loop.primary).toBe(false);
      expect(s.loop.claim).toBe(false);
      expect(w.gateway.primary).not.toBe("v1");
    } finally {
      finish(w);
    }
  });

  test("never asks for a claim after the lease is freed, or after a claim was set before it knew", async () => {
    const w = await world();
    try {
      const s = await viewer(w);
      const asked = w.gateway.bootstraps;
      w.gateway.primary = ""; // the lease is free
      s.loop.claim = true; // what a lease-free (or a not-caught-up) said before the fleet told it what it is
      s.loop.claimAt = 0;
      await s.round();
      await s.round();
      // It asks once, to learn again what it is (and the fleet says it is a viewer); the claim is gone, and nothing takes over.
      expect(w.gateway.bootstraps).toBe(asked + 1);
      expect(s.loop.claim).toBe(false);
      expect(s.loop.promoting).toBeFalsy();
      expect(s.said.some((m) => m.startsWith("took over"))).toBe(false);
      expect(w.gateway.primary).toBe("");
    } finally {
      finish(w);
    }
  });

  test("keeps its work tree as the fleet's: a snapshot is written as it arrives, as for a member that mirrors", async () => {
    const w = await world();
    try {
      const s = await viewer(w);
      expect(s.state().seq).toBe(1);
      for (let i = 0; i < 3; i++) await w.publishNext();
      s.loop.headDirty = true;
      await s.round();
      expect(s.state().seq).toBe(4);
      expect(sameTree(fingerprint(w.primaryWork), fingerprint(s.paths.work))).toBe(true);
    } finally {
      finish(w);
    }
  });

  test("a member that is a member again asks for the lease as one", async () => {
    const w = await world();
    try {
      const s = await viewer(w);
      w.gateway.viewers.delete("v1");
      w.gateway.primary = "";
      s.loop.lastBootstrap = 0;
      await s.round();
      expect(s.loop.viewer).toBe(false);
    } finally {
      finish(w);
    }
  });
});

describe("the witness, from the agent's round", () => {
  async function primary(w: World) {
    const s = await space(w, "r1");
    w.gateway.primary = "r1";
    s.loop.primary = true;
    s.loop.dirty = true;
    s.loop.lastBootstrap = Date.now();
    writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
    return s;
  }

  test("a witness that cannot be reached, or a fleet with no signed roster, never holds a publish up", async () => {
    const { updateWitnessState, readWitnessState } = await import("../src/fleet-witness");
    const w = await world();
    try {
      const s = await primary(w);
      updateWitnessState(s.paths.keyFile, (st) => void (st.url = "http://127.0.0.1:9"));
      await s.round();
      expect(s.said).toContain("published 1");
      await s.loop.witnessing;
      // This fleet's roster is not signed, so there is nothing the witness could hold it to: said, and nothing else.
      expect(readWitnessState(s.paths.keyFile).checked?.status).toBe("no-roster");
    } finally {
      finish(w);
    }
  });

  test("a fork proof that has not been looked at stops a primary publishing, and says why; clearing it lets the publish go", async () => {
    const { updateWitnessState } = await import("../src/fleet-witness");
    const w = await world();
    try {
      const s = await primary(w);
      const cp = ["prime-cp-v1", "A".repeat(43), "x", "inc", 3, "h1", null, 1] as never;
      const one = { cp, sig: "s", spub: "p" };
      updateWitnessState(s.paths.keyFile, (st) => {
        st.fork = { id: "fork:3:h1:h2", seq: 3, a: one, b: { ...one, spub: "q" }, at: 1 };
      });
      await expect(s.round()).rejects.toThrow(/not publishing: the witness shows two histories/);
      expect(w.gateway.head).toBeNull();
      updateWitnessState(s.paths.keyFile, (st) => void delete st.fork);
      s.loop.dirty = true;
      await s.round();
      expect(s.said).toContain("published 1");
    } finally {
      finish(w);
    }
  });

  test("a member with no witness set does not even touch the disk for it", async () => {
    const { witnessStateFile } = await import("../src/fleet-witness");
    const { existsSync } = await import("node:fs");
    const w = await world();
    try {
      const s = await primary(w);
      await s.round();
      expect(s.loop.witnessing).toBeUndefined();
      expect(existsSync(witnessStateFile(s.paths.keyFile))).toBe(false);
    } finally {
      finish(w);
    }
  });
});
