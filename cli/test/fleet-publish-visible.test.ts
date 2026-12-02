// A publish that cannot go through is seen: the size is read before the packs are built, the refusal names where the bytes are,
// a tree near the cap is said once, and the agent's record of it is what `prime fleets status` reads.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EmptyTreeRefusedError, MassDeleteRefusedError, MASS_DELETE_MIN, hasLearntRefusal, loadOrCreateKeyPair, publish, RESEAL_MS, type MemberPaths } from "../src/fleet-agent";
import { notePublishFailure, notePublished, noteNoLongerPrimary, noteKept, type SpaceLoop } from "../src/fleet-daemon";
import { preserveLocalChange, snapshot } from "../src/fleet-sync";
import { forgetIncarnationAnswers } from "../src/fleet-trust";
import { CHUNKS_CAP, PublishFencedError, PublishPostponed, SnapshotTooBigError } from "../src/fleet-transport";
import { FAILING_ROUNDS, blockedStatusLines, causeKey, readPublishNotes, recordHeadroom, recordPublishFailure } from "../src/fleet-publish-notes";
import { FakeGateway, credsFor, useFakeGateway } from "./fleet-fake-gateway";
import { finish as finishReplicaWorld, space, world as replicaWorld } from "./helpers/fleet-replica-world";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const KB = 1024;
const roots: string[] = [];
const logged: string[] = [];
let write: typeof process.stderr.write;
beforeEach(() => {
  logged.length = 0;
  write = process.stderr.write;
  process.stderr.write = ((t: string) => void logged.push(String(t))) as never;
});
afterEach(() => {
  process.stderr.write = write;
  (globalThis as { __restoreFetch?: () => void }).__restoreFetch?.();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface World {
  gateway: FakeGateway;
  primary: MemberPaths;
  work: string;
}

function put(work: string, rel: string, bytes: number): void {
  const file = join(work, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, randomBytes(bytes));
}

// A gateway that takes `cap` bytes for a pack in pieces, and a tree of incompressible files laid out as given.
function world(cap: number, files: Array<[string, number]>): World {
  forgetIncarnationAnswers();
  const root = mkdtempSync(join(tmpdir(), "fleet-visible-"));
  roots.push(root);
  const gateway = new FakeGateway();
  gateway.snapshotLimit = 600 * KB;
  gateway.advertiseLimit = true;
  gateway.chunkLimit = 48 * KB;
  gateway.chunkedLimit = cap;
  gateway.fleetCaps = [CHUNKS_CAP];
  useFakeGateway(gateway);
  const work = join(root, "primary");
  mkdirSync(work, { recursive: true });
  for (const [rel, bytes] of files) put(work, rel, bytes);
  const primary: MemberPaths = { work, gitDir: join(root, "p-meta"), keyFile: join(root, "p.key") };
  gateway.seed("primary-device", loadOrCreateKeyPair(primary.keyFile).publicKey);
  return { gateway, primary, work };
}

describe("a tree that is too big", () => {
  test("★ is refused with the largest directories named and the way out said, and not sealed again while it has not shrunk", async () => {
    // 1.2 MB of build output and a small file, against a cap of 400 KB: well past it.
    const w = world(400 * KB, [
      ["notes.md", 2 * KB],
      ["tools/app-a/out/debug/a.rlib", 700 * KB],
      ["tools/app-a/out/debug/b.rlib", 500 * KB],
    ]);
    const err = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(err).toBeInstanceOf(SnapshotTooBigError);
    expect(err.message).toContain("the work tree is too big to publish");
    expect(err.message).toContain("Largest in the tree (stored size): tools/app-a/out");
    expect(err.message).toContain("a .gitignore alone does not drop what the fleet already holds");
    expect(err.sizes!.limit).toBe(400 * KB);
    expect(err.sizes!.bytes).toBeGreaterThan(1100 * KB);
    expect(err.sizes!.top![0]!.path).toBe("tools/app-a/out");
    expect(err.sizes!.whole).toBe(true);
    // The first refusal is by the sealed pack: the figure the gateway holds the member to.
    expect(err.sizes!.early).toBeUndefined();
    // The next round, with the tree as it was, is refused on the figures that refusal taught: no pack is built or sealed.
    const again = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(again.sizes!.early).toBe(true);
    expect(again.sizes!.top![0]!.path).toBe("tools/app-a/out");
    expect(w.gateway.payloads.size).toBe(0);
    expect(w.gateway.head).toBeNull();
  });

  test("★ a tree that has shrunk is built and sealed again, and goes through when its pack fits", async () => {
    const w = world(400 * KB, [
      ["notes.md", 2 * KB],
      ["out/a.rlib", 700 * KB],
      ["out/b.rlib", 500 * KB],
    ]);
    await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch(() => undefined);
    const early = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(early.sizes!.early).toBe(true);
    // The big directory goes out of the work tree.
    rmSync(join(w.work, "out"), { recursive: true });
    const done = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(done.seq).toBe(1);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("★ the store's figure is never trusted alone: a tree of near-duplicate files whose figure is far above its pack is published", async () => {
    // 40 files that differ in their first bytes: stored one by one they weigh 40 times a file, and the pack deltas them to about one.
    const w = world(400 * KB, []);
    const body = randomBytes(60 * KB);
    for (let i = 0; i < 40; i++) {
      const copy = Buffer.from(body);
      copy.writeUInt32BE(i, 0);
      mkdirSync(join(w.work, "copies"), { recursive: true });
      writeFileSync(join(w.work, "copies", "f" + i + ".bin"), copy);
    }
    const done = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(done.seq).toBe(1);
    expect(done.bytes).toBeLessThan(400 * KB);
  });

  test("★ a tree a little past the cap is measured by its pack, and the refusal still names the directories", async () => {
    // About 1.1 times the cap: not clearly past it by the size read from the store, so the sealed pack decides.
    const w = world(430 * KB, [
      ["src/main.rs", 10 * KB],
      ["cache/a.bin", 240 * KB],
      ["cache/b.bin", 240 * KB],
    ]);
    const err = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(err).toBeInstanceOf(SnapshotTooBigError);
    expect(err.sizes!.top!.map((d) => d.path)).toContain("cache");
    expect(err.sizes!.early).toBeUndefined();
    expect(w.gateway.payloads.size).toBe(0);
  });

  test("★ content that packs well replaces what was refused: the next round publishes, whatever ratio the refusal learnt", async () => {
    const w = world(400 * KB, [["notes.md", 2 * KB], ["out/a.rlib", 700 * KB], ["out/b.rlib", 500 * KB]]);
    await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch(() => undefined);
    const early = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(early.sizes!.early).toBe(true);
    // 40 near-duplicate files: the store weighs them at 2.4 MB (more than what was refused), the pack at about one file.
    rmSync(join(w.work, "out"), { recursive: true });
    const body = randomBytes(60 * KB);
    mkdirSync(join(w.work, "copies"), { recursive: true });
    for (let i = 0; i < 40; i++) {
      const copy = Buffer.from(body);
      copy.writeUInt32BE(i, 0);
      writeFileSync(join(w.work, "copies", "f" + i + ".bin"), copy);
    }
    const done = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(done.seq).toBe(1);
    expect(done.bytes).toBeLessThan(400 * KB);
  });

  test("★ a refusal is sealed again after a while, whatever the figures say, and what a refusal taught is forgotten once a publish goes through", async () => {
    const w = world(400 * KB, [["notes.md", 2 * KB], ["out/a.rlib", 700 * KB], ["out/b.rlib", 500 * KB]]);
    await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch(() => undefined);
    expect(hasLearntRefusal(w.primary.gitDir)).toBe(true);
    const same = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(same.sizes!.early).toBe(true);
    const now = Date.now;
    Date.now = () => now() + RESEAL_MS + 1000;
    try {
      const later = (await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e)) as SnapshotTooBigError;
      expect(later).toBeInstanceOf(SnapshotTooBigError);
      expect(later.sizes!.early).toBeUndefined();
    } finally {
      Date.now = now;
    }
    rmSync(join(w.work, "out"), { recursive: true });
    await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(hasLearntRefusal(w.primary.gitDir)).toBe(false);
  });

  test("★ the agent keeps it as a blocked publish and logs it once: the record has the reason, since, sizes, cap, hint and where the bytes are", async () => {
    const w = world(400 * KB, [["out/debug/app", 450 * KB], ["out/debug/lib", 450 * KB], ["a.txt", 1 * KB]]);
    const err = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1).catch((e: unknown) => e);
    const loop = { name: "s1", primary: true, publishTried: true, paths: w.primary } as unknown as SpaceLoop;
    notePublishFailure(loop, err);
    notePublishFailure(loop, err);
    notePublishFailure(loop, err);
    const blocked = readPublishNotes(w.primary.keyFile).blocked!;
    expect(blocked).toMatchObject({ reason: "too-big", rounds: 3, cap: 400 * KB });
    expect(blocked.bytes).toBeGreaterThan(800 * KB);
    expect(blocked.top![0]!.path).toBe("out/debug");
    expect(blocked.hint).toContain("prime fleets secrets");
    // Said once, with the lease and the unpublished changes: three failed rounds are one cause.
    const said = logged.join("");
    expect(said.match(/PUBLISH BLOCKED/g)).toHaveLength(1);
    expect(said).toContain("space s1: PUBLISH BLOCKED since ");
    expect(said).toContain("largest in the tree (stored size): out/debug ");
    expect(said).toContain("keeps the lease and holds unpublished changes since");
    // A later publish that goes through clears it, and says so.
    notePublished(loop);
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
    expect(logged.join("")).toContain("publishing again; it was blocked since");
  });

  test("a change that is too big is refused as a change, and says so", async () => {
    const w = world(400 * KB, [["a.txt", 1 * KB]]);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    put(w.work, "cache/big.bin", 900 * KB);
    const head = w.gateway.head!;
    expect(head.seq).toBe(1);
    const err = (await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole }).catch((e: unknown) => e)) as SnapshotTooBigError;
    expect(err).toBeInstanceOf(SnapshotTooBigError);
    expect(err.sizes!.whole).toBe(false);
    expect(err.sizes!.top![0]!.path).toBe("cache/big.bin");
  });
});

describe("a publish that fails for another reason", () => {
  const loopOf = (w: World): SpaceLoop => ({ name: "s1", primary: true, publishTried: true, paths: w.primary }) as unknown as SpaceLoop;

  test("★ is blocked after a few rounds in a row, not at the first (a hiccup), and a postponed or fenced publish is not a failure at all", () => {
    const w = world(400 * KB, []);
    const loop = loopOf(w);
    notePublishFailure(loop, new PublishPostponed("the head's manifest could not be read"));
    notePublishFailure(loop, new PublishFencedError("the fleet head moved while publishing"));
    loop.publishFailedSince = Date.now() - 5 * 60_000;
    const began = loop.publishFailedSince;
    for (let i = 0; i < FAILING_ROUNDS - 1; i++) notePublishFailure(loop, new Error("the gateway answered 500"));
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
    expect(logged.join("")).not.toContain("PUBLISH BLOCKED");
    notePublishFailure(loop, new Error("the gateway answered 500"));
    expect(readPublishNotes(w.primary.keyFile).blocked).toMatchObject({ reason: "failing", rounds: FAILING_ROUNDS, since: began, message: "the gateway answered 500" });
    expect(logged.join("")).toContain("PUBLISH BLOCKED");
    // The same cause again is not said again.
    logged.length = 0;
    notePublishFailure(loop, new Error("the gateway answered 500"));
    expect(logged.join("")).toBe("");
    // A round that went through resets the count.
    notePublished(loop);
    notePublishFailure(loop, new Error("the gateway answered 500"));
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
  });

  test("a failure of a round that did not get as far as the tree is not a publish failure, and a replica has none", () => {
    const w = world(400 * KB, []);
    const loop = loopOf(w);
    loop.publishTried = false;
    for (let i = 0; i < 5; i++) notePublishFailure(loop, new Error("the network is down"));
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
    loop.publishTried = true;
    loop.primary = false;
    for (let i = 0; i < 5; i++) notePublishFailure(loop, new Error("x"));
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
  });

  test("★ a primary that lost the lease with a block says what is still only in its work tree, and the block goes", () => {
    const w = world(400 * KB, []);
    const loop = loopOf(w);
    notePublishFailure(loop, new SnapshotTooBigError("this snapshot is 9 MB, and the gateway takes at most 1 MB for one", { bytes: 9 << 20, limit: 1 << 20 }));
    logged.length = 0;
    noteNoLongerPrimary(loop);
    expect(readPublishNotes(w.primary.keyFile).blocked).toBeUndefined();
    expect(logged.join("")).toContain("no longer the primary");
    expect(logged.join("")).toContain("local-change-*");
  });
});

describe("a tree near the cap", () => {
  test("★ a whole tree that is sealed says how big it is and where, the agent warns once at 80%, and the changes after it are projected", async () => {
    // A whole tree of about 90% of the cap goes through, and is said to be near it.
    const w = world(560 * KB, [["a/one.bin", 250 * KB], ["a/two.bin", 250 * KB]]);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(first.full).toBe(true);
    expect(first.treeSize!.cap).toBe(560 * KB);
    expect(first.treeSize!.bytes).toBe(first.bytes);
    expect(first.treeSize!.projected).toBeUndefined();
    expect(first.treeSize!.top[0]!.path).toBe("a");
    const lines = recordHeadroom(w.primary.keyFile, first.treeSize!);
    expect(lines.join("\n")).toContain("TREE NEAR THE CAP: the whole tree is");
    expect(readPublishNotes(w.primary.keyFile).headroom).toMatchObject({ level: "near", cap: 560 * KB });
    expect(recordHeadroom(w.primary.keyFile, first.treeSize!)).toEqual([]);
    // A change after it is published as a change, and the tree is then projected: the whole tree's size and what the changes cost.
    put(w.work, "note.txt", 20 * KB);
    const second = await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole });
    expect(second.full).toBe(false);
    expect(second.treeSize!.projected).toBe(true);
    expect(second.treeSize!.bytes).toBeGreaterThanOrEqual(first.bytes + 20 * KB);
    expect(second.treeSize!.bytes).toBeLessThan(first.bytes + 30 * KB);
    // Said as a projection when it first crosses, and the directories of an earlier look are kept (a look is not repeated every round).
    expect(recordHeadroom(w.primary.keyFile, second.treeSize!)).toEqual([]);
    expect(readPublishNotes(w.primary.keyFile).headroom).toMatchObject({ level: "near", projected: true });
    expect(readPublishNotes(w.primary.keyFile).headroom!.top[0]!.path).toBe("a");
  });

  test("★ a projection past the cap says so as a projection, once", () => {
    const w = world(560 * KB, []);
    const lines = recordHeadroom(w.primary.keyFile, { bytes: 600 * KB, cap: 560 * KB, top: [], projected: true });
    expect(lines.join("\n")).toContain("TREE PAST THE CAP (projected; may be refused): projected from the last whole tree and what the changes since cost");
    expect(lines.join("\n")).toContain("will be refused and publishing will stop");
    expect(recordHeadroom(w.primary.keyFile, { bytes: 610 * KB, cap: 560 * KB, top: [], projected: true })).toEqual([]);
  });

  test("a tree well under the cap is not said", async () => {
    const w = world(4000 * KB, [["a.bin", 100 * KB]]);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(recordHeadroom(w.primary.keyFile, first.treeSize!)).toEqual([]);
    expect(readPublishNotes(w.primary.keyFile).headroom).toBeUndefined();
  });
});

describe("files moved aside", () => {
  test("★ a promotion or a sync that moves local-only files logs the folder, the count and the size, and keeps it for the status", () => {
    const w = world(400 * KB, []);
    const loop = { name: "s1", primary: false, paths: w.primary } as unknown as SpaceLoop;
    noteKept(loop, { moved: 3, to: "/srv/local-change-x", bytes: 5 * KB, sample: ["a.txt", "b/c.txt"] }, "promotion");
    const said = logged.join("");
    expect(said).toContain("space s1: MOVED ASIDE 3 locally changed paths (5 KiB) to /srv/local-change-x");
    expect(said).toContain("this member was promoted to primary");
    expect(readPublishNotes(w.primary.keyFile).kept).toMatchObject([{ how: "promotion", to: "/srv/local-change-x", moved: 3, bytes: 5 * KB, sample: ["a.txt", "b/c.txt"] }]);
  });

  test("★ the move itself reports how many paths and bytes it moved and the first few names, and the files are where it says", async () => {
    const w = world(400 * KB, [["fleet.txt", 1 * KB]]);
    const base = await snapshot({ work: w.work, gitDir: w.primary.gitDir, treeOnly: true });
    for (let i = 0; i < 10; i++) put(w.work, "mine/f" + i + ".bin", 2 * KB);
    writeFileSync(join(w.work, "fleet.txt"), "edited here");
    const moved = await preserveLocalChange(w.work, w.primary.gitDir, base.tree, { base: base.commit });
    expect(moved.moved).toBe(11);
    expect(moved.bytes).toBe(10 * 2 * KB + "edited here".length);
    expect(moved.sample).toHaveLength(8);
    expect(moved.sample).toContain("fleet.txt");
    expect(existsSync(join(moved.to, "mine", "f3.bin"))).toBe(true);
    expect(existsSync(join(w.work, "mine", "f3.bin"))).toBe(false);
    rmSync(moved.to, { recursive: true, force: true });
  });
});

describe("a round of a primary", () => {
  test("★ a tree that is back to what the fleet holds clears the block: nothing is unpublished any more", async () => {
    const w = await replicaWorld();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      s.loop.primary = true;
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      writeFileSync(join(s.paths.work, "made.txt"), "by the primary\n");
      await s.round();
      expect(s.said).toContain("published 1");
      // A block is on record (the tree had grown past the cap), and then the tree is what the fleet holds again.
      recordPublishFailure(s.paths.keyFile, { reason: "too-big", message: "this snapshot is 9 MB, and the gateway takes at most 1 MB for one", bytes: 9 << 20, cap: 1 << 20 });
      expect(readPublishNotes(s.paths.keyFile).blocked).toBeDefined();
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      await s.round();
      expect(readPublishNotes(s.paths.keyFile).blocked).toBeUndefined();
      expect(logged.join("")).toContain("publishing again; it was blocked since");
    } finally {
      finishReplicaWorld(w);
    }
  }, 30_000);

  test("★ a round that fails to publish a tree past the cap is recorded as the agent's loop records it, and a publish that goes through ends it", async () => {
    const w = await replicaWorld();
    try {
      const s = await space(w, "r1");
      w.gateway.primary = "r1";
      w.gateway.snapshotLimit = 600 * KB;
      w.gateway.advertiseLimit = true;
      w.gateway.chunkLimit = 48 * KB;
      w.gateway.chunkedLimit = 300 * KB;
      w.gateway.fleetCaps = [CHUNKS_CAP];
      s.loop.primary = true;
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      rmSync(join(s.paths.work, "never"), { force: true });
      put(s.paths.work, "cache/big.bin", 900 * KB);
      s.loop.publishTried = false;
      const err = await s.round().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SnapshotTooBigError);
      expect(s.loop.publishTried).toBe(true);
      notePublishFailure(s.loop, err);
      const blocked = readPublishNotes(s.paths.keyFile).blocked!;
      expect(blocked).toMatchObject({ reason: "too-big", cap: 300 * KB, whole: true });
      expect(blocked.top![0]!.path).toBe("cache/big.bin");
      expect(logged.join("")).toContain("PUBLISH BLOCKED");
      // The directory goes; the next round publishes and the record goes with it.
      rmSync(join(s.paths.work, "cache"), { recursive: true });
      s.loop.dirty = true;
      s.loop.lastBootstrap = Date.now();
      await s.round();
      expect(s.said.some((t) => t.startsWith("published"))).toBe(true);
      expect(readPublishNotes(s.paths.keyFile).blocked).toBeUndefined();
    } finally {
      finishReplicaWorld(w);
    }
  }, 30_000);
});

describe("a work tree that holds only what is ignored", () => {
  // The guard that keeps an empty snapshot from being published over a fleet that holds files: a mount that is missing, with only
  // an ignored file (a `.DS_Store`, a log) left in its place, is not a work tree that was emptied on purpose.
  for (const [left, rule] of [["debug.log", "*.log"], [".DS_Store", ".DS_Store"]] as const) {
    test("★ a tree with only an ignored " + left + " left is refused, not published as empty", async () => {
      const w = world(400 * KB, [["src/a.txt", 100]]);
      writeFileSync(join(w.work, ".gitignore"), rule + "\n");
      const base = await snapshot({ work: w.work, gitDir: w.primary.gitDir, treeOnly: true });
      rmSync(join(w.work, "src"), { recursive: true });
      rmSync(join(w.work, ".gitignore"));
      // The rule is in the store's own exclude file (as a user's global ignore file is), so it outlives the work tree's `.gitignore`.
      mkdirSync(join(w.primary.gitDir, "info"), { recursive: true });
      writeFileSync(join(w.primary.gitDir, "info", "exclude"), rule + "\n");
      writeFileSync(join(w.work, left), "x");
      await expect(snapshot({ work: w.work, gitDir: w.primary.gitDir, base: base.commit, treeOnly: true })).rejects.toThrow("the snapshot produced an empty tree; nothing was added");
    });
  }

  test("a tree that is really empty is still an empty snapshot (a fresh fleet has nothing to publish)", async () => {
    const w = world(400 * KB, []);
    const snap = await snapshot({ work: w.work, gitDir: w.primary.gitDir, treeOnly: true });
    expect(snap.tree).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
  });
});

describe("an empty work dir over a fleet that holds files", () => {
  test("★ is refused by the publish, with the way out, and is recorded at once as blocked", async () => {
    const w = world(4000 * KB, [["src/a.txt", 100], ["README.md", 100]]);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    // The mount is gone: nothing but the empty directory.
    rmSync(join(w.work, "src"), { recursive: true });
    rmSync(join(w.work, "README.md"));
    const err = (await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole }).catch((e: unknown) => e)) as EmptyTreeRefusedError;
    expect(err).toBeInstanceOf(EmptyTreeRefusedError);
    expect(err.held).toBe(2);
    expect(err.message).toContain("the work dir is empty but the fleet holds 2 files: is it mounted?");
    expect(err.message).toContain("prime fleets sync acme --space <space> --allow-empty");
    expect(w.gateway.head!.seq).toBe(1);
    const loop = { name: "s1", primary: true, publishTried: true, paths: w.primary } as unknown as SpaceLoop;
    notePublishFailure(loop, err);
    const blocked = readPublishNotes(w.primary.keyFile).blocked!;
    expect(blocked).toMatchObject({ reason: "empty", rounds: 1 });
    expect(blocked.hint).toContain("--allow-empty");
    expect(logged.join("")).toContain("PUBLISH BLOCKED");
    expect(blockedStatusLines(blocked, Date.now())[0]).toContain("the work dir is empty and the fleet holds files");
    // It is the agent's rule: the agent never passes the flag.
    const again = await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(EmptyTreeRefusedError);
  });

  test("★ `allowEmpty` (prime fleets sync --allow-empty) publishes it on purpose", async () => {
    const w = world(4000 * KB, [["src/a.txt", 100]]);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    rmSync(join(w.work, "src"), { recursive: true });
    const done = await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole, allowEmpty: true });
    expect(done.seq).toBe(2);
  });

  test("a fleet that holds nothing, or none yet, takes an empty work dir", async () => {
    const w = world(4000 * KB, []);
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    expect(first.seq).toBe(1);
    // The base is empty now: an empty tree over it is nothing to refuse.
    writeFileSync(join(w.work, "x"), "1");
    rmSync(join(w.work, "x"));
    const second = await publish(credsFor("primary-device"), "acme", w.primary, first.commit, 1, 1, first.roster, { sinceWhole: first.sinceWhole });
    expect(second.seq).toBe(2);
  });
});

describe("a snapshot that deletes most of the fleet's files", () => {
  // `count` small files, in a few directories.
  const many = (count: number): Array<[string, number]> => Array.from({ length: count }, (_, i) => ["d" + (i % 5) + "/f" + String(i).padStart(4, "0") + ".txt", 20] as [string, number]);
  const drop = (work: string, from: number, to: number): void => {
    for (let i = from; i < to; i++) rmSync(join(work, "d" + (i % 5), "f" + String(i).padStart(4, "0") + ".txt"));
  };
  const again = (w: World, first: Awaited<ReturnType<typeof publish>>, options: Parameters<typeof publish>[7] = {}) =>
    publish(credsFor("primary-device"), "acme", w.primary, first.commit, first.seq, 1, first.roster, { sinceWhole: first.sinceWhole, ...options });

  test("★ 60% of the files gone is refused: nothing is published, the lease is kept, and the record says how many go", async () => {
    const w = world(4000 * KB, many(500));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    drop(w.work, 0, 300);
    const err = (await again(w, first).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    expect(err).toMatchObject({ held: 500, deleted: 300 });
    expect(err.sample).toHaveLength(5);
    expect(err.message).toContain("would delete 300 of the 500 files the fleet holds (60%");
    expect(err.outsidePush).toBe(false);
    expect(err.message).toContain("prime fleets sync acme --space <space> --allow-mass-delete");
    expect(w.gateway.head!.seq).toBe(1);
    // The agent's round records it as a block, at once, and the status says what would go.
    const loop = { name: "s1", primary: true, publishTried: true, paths: w.primary } as unknown as SpaceLoop;
    notePublishFailure(loop, err);
    const blocked = readPublishNotes(w.primary.keyFile).blocked!;
    expect(blocked).toMatchObject({ reason: "mass-delete", rounds: 1, deleted: 300, held: 500 });
    expect(blocked.sample).toEqual(err.sample);
    expect(blocked.hint).toContain("--allow-mass-delete");
    expect(logged.join("")).toContain("PUBLISH BLOCKED");
    expect(logged.join("")).toContain("300 of 500 files would be deleted (60%)");
    expect(blockedStatusLines(blocked, Date.now())[0]).toContain("300 of 500 files would be deleted (60%)");
    // The agent never passes the flag: the next round is refused too.
    expect(await again(w, first).catch((e: unknown) => e)).toBeInstanceOf(MassDeleteRefusedError);
  });

  test("10% of the files gone is published", async () => {
    const w = world(4000 * KB, many(500));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    drop(w.work, 0, 50);
    expect((await again(w, first)).seq).toBe(2);
  });

  test("more than half of a small fleet, or more than the minimum but under half, is published", async () => {
    // 100 of 120 gone: over half, but not more than the minimum of files.
    const small = world(4000 * KB, many(120));
    const s1 = await publish(credsFor("primary-device"), "acme", small.primary, null, 0, 1);
    drop(small.work, 0, 100);
    expect((await again(small, s1)).seq).toBe(2);
    // The minimum is a count past which a deletion is looked at: exactly that many of a small tree is under it.
    expect(MASS_DELETE_MIN).toBe(200);
    const big = world(4000 * KB, many(600));
    const b1 = await publish(credsFor("primary-device"), "acme", big.primary, null, 0, 1);
    drop(big.work, 0, 250);
    expect((await again(big, b1)).seq).toBe(2);
  });

  test("★ `allowMassDelete` (prime fleets sync --allow-mass-delete) publishes it once, and the next such deletion is guarded again", async () => {
    const w = world(4000 * KB, many(1000));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    drop(w.work, 0, 600);
    expect(await again(w, first).catch((e: unknown) => e)).toBeInstanceOf(MassDeleteRefusedError);
    const second = await again(w, first, { allowMassDelete: true });
    expect(second.seq).toBe(2);
    // The one-shot is spent: 250 of the 400 left is 62%.
    drop(w.work, 600, 850);
    const next = await again(w, second).catch((e: unknown) => e);
    expect(next).toBeInstanceOf(MassDeleteRefusedError);
    expect(next).toMatchObject({ held: 400, deleted: 250 });
  });

  test("an empty tree that `allowEmpty` publishes needs no second flag", async () => {
    const w = world(4000 * KB, many(300));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    rmSync(join(w.work, "d0"), { recursive: true });
    for (const d of ["d1", "d2", "d3", "d4"]) rmSync(join(w.work, d), { recursive: true });
    expect(await again(w, first).catch((e: unknown) => e)).toBeInstanceOf(EmptyTreeRefusedError);
    expect((await again(w, first, { allowEmpty: true })).seq).toBe(2);
  });
});

describe("what counts as a deletion", () => {
  const many = (count: number): Array<[string, number]> => Array.from({ length: count }, (_, i) => ["d" + (i % 5) + "/f" + String(i).padStart(4, "0") + ".txt", 20] as [string, number]);
  const name = (i: number): string => "d" + (i % 5) + "/f" + String(i).padStart(4, "0") + ".txt";
  const drop = (work: string, from: number, to: number): void => {
    for (let i = from; i < to; i++) rmSync(join(work, name(i)));
  };
  const again = (w: World, first: Awaited<ReturnType<typeof publish>>, options: Parameters<typeof publish>[7] = {}) =>
    publish(credsFor("primary-device"), "acme", w.primary, first.commit, first.seq, 1, first.roster, { sinceWhole: first.sinceWhole, ...options });

  test("★ a renamed tree is not a deletion: 500 files moved to other paths are published", async () => {
    const w = world(4000 * KB, many(500));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    for (let d = 0; d < 5; d++) renameSync(join(w.work, "d" + d), join(w.work, "e" + d));
    expect((await again(w, first)).seq).toBe(2);
  });

  test("★ a rename and a real mass loss together are refused, and only the loss is counted", async () => {
    const w = world(4000 * KB, many(1000));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    // 300 files move to another directory, and 600 others are gone.
    drop(w.work, 400, 1000);
    for (let i = 0; i < 300; i++) {
      mkdirSync(join(w.work, "moved"), { recursive: true });
      renameSync(join(w.work, name(i)), join(w.work, "moved", "f" + i + ".txt"));
    }
    const err = (await again(w, first).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    expect(err).toMatchObject({ held: 1000, deleted: 600 });
  });

  test("a wrong directory with as many files as the right one is refused (the new files are not the old ones)", async () => {
    const w = world(4000 * KB, many(400));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    for (let d = 0; d < 5; d++) rmSync(join(w.work, "d" + d), { recursive: true });
    for (let i = 0; i < 400; i++) {
      mkdirSync(join(w.work, "other"), { recursive: true });
      writeFileSync(join(w.work, "other", "g" + i + ".txt"), "different " + i + "\n");
    }
    expect(await again(w, first).catch((e: unknown) => e)).toBeInstanceOf(MassDeleteRefusedError);
  });

  test("the minimum and the half are edges: 200 of 300 and 201 of 402 are published, 201 of 401 is refused", async () => {
    const a = world(4000 * KB, many(300));
    const a1 = await publish(credsFor("primary-device"), "acme", a.primary, null, 0, 1);
    drop(a.work, 0, 200);
    expect((await again(a, a1)).seq).toBe(2);
    const b = world(4000 * KB, many(402));
    const b1 = await publish(credsFor("primary-device"), "acme", b.primary, null, 0, 1);
    drop(b.work, 0, 201);
    expect((await again(b, b1)).seq).toBe(2);
    const c = world(4000 * KB, many(401));
    const c1 = await publish(credsFor("primary-device"), "acme", c.primary, null, 0, 1);
    drop(c.work, 0, 201);
    const err = (await again(c, c1).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    // "more than half" is never said as "50%".
    expect(err.message).toContain("(51%");
  });

  test("files left out as secrets are not counted (a replica keeps them)", async () => {
    const w = world(4000 * KB, many(100));
    for (let i = 0; i < 300; i++) writeFileSync(join(w.work, "d0", "key" + i + ".txt"), "aws_key_id = AK" + "IA" + "ABCDEFGHIJKLMNOP\n// " + i + "\n");
    process.env.PRIME_FLEET_SECRET_GATE = "off";
    let first;
    try {
      first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    } finally {
      delete process.env.PRIME_FLEET_SECRET_GATE;
    }
    // The gate drops the 300 secrets from the next snapshot: 300 of 400 files would go, but they stay on every replica.
    writeFileSync(join(w.work, "d1", "new.txt"), "new\n");
    const second = await again(w, first);
    expect(second.seq).toBe(2);
    expect(second.kept).toHaveLength(300);
  });

  test("a push's own deletions are not counted, a loss besides them is", async () => {
    const w = world(4000 * KB, many(500));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    drop(w.work, 0, 300);
    const own = Array.from({ length: 300 }, (_, i) => name(i));
    expect((await again(w, first, { ownDeletes: own })).seq).toBe(2);
    const w2 = world(4000 * KB, many(500));
    const f2 = await publish(credsFor("primary-device"), "acme", w2.primary, null, 0, 1);
    drop(w2.work, 0, 301);
    const err = (await again(w2, f2, { ownDeletes: Array.from({ length: 50 }, (_, i) => name(i)) }).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    expect(err).toMatchObject({ deleted: 251, outsidePush: true });
    expect(err.message).toContain("besides what the push deletes");
    // A directory a push replaces is its own (a trailing slash).
    const w3 = world(4000 * KB, many(500));
    const f3 = await publish(credsFor("primary-device"), "acme", w3.primary, null, 0, 1);
    for (let d = 0; d < 3; d++) rmSync(join(w3.work, "d" + d), { recursive: true });
    expect((await again(w3, f3, { ownDeletes: ["d0/", "d1/", "d2/"] })).seq).toBe(2);
  });

  test("★ the loss outside a push is measured against the files that should remain: 1000 held, 600 deleted by the push, 300 of the other 400 lost is refused", async () => {
    const w = world(4000 * KB, many(1000));
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    drop(w.work, 0, 900);
    const own = Array.from({ length: 600 }, (_, i) => name(i));
    const err = (await again(w, first, { ownDeletes: own }).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    expect(err).toMatchObject({ held: 400, deleted: 300, outsidePush: true });
    expect(err.message).toContain("300 of the 400 files the fleet holds besides what the push deletes (75%");
  });

  test("files with the same content are matched one to one: 300 empty files lost and two empty files added loses 298", async () => {
    const w = world(4000 * KB, many(100));
    for (let i = 0; i < 300; i++) {
      mkdirSync(join(w.work, "pkg" + i), { recursive: true });
      writeFileSync(join(w.work, "pkg" + i, "__init__.py"), "");
    }
    const first = await publish(credsFor("primary-device"), "acme", w.primary, null, 0, 1);
    for (let i = 0; i < 300; i++) rmSync(join(w.work, "pkg" + i), { recursive: true });
    writeFileSync(join(w.work, "new.py"), "");
    writeFileSync(join(w.work, "other.py"), "");
    const err = (await again(w, first).catch((e: unknown) => e)) as MassDeleteRefusedError;
    expect(err).toBeInstanceOf(MassDeleteRefusedError);
    expect(err).toMatchObject({ held: 400, deleted: 298 });
  });

  test("a mass-delete record is one cause however the sample changes, and has its own headline without the counts", () => {
    expect(causeKey("mass-delete", "the snapshot would delete 300 of 500 (for example a.txt)")).toBe(causeKey("mass-delete", "the snapshot would delete 450 of 500 (for example b.txt)"));
    const w = world(4000 * KB, []);
    recordPublishFailure(w.primary.keyFile, { reason: "mass-delete", message: "the snapshot would delete most" });
    const blocked = readPublishNotes(w.primary.keyFile).blocked!;
    expect(blockedStatusLines(blocked, Date.now())[0]).toContain("the snapshot would delete most of the fleet's files");
  });
});
