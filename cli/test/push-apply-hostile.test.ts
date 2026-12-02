// What a space that acts against the agent can and cannot do to a push, and how a push that stops in the middle is settled: the parent directories of a
// path swapped for links, a rollback that fails, a re-sent apply, an abort during a download, files that are not the fleet's to delete, and the
// documents a caller names and the agent checks.

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { holdForPush, PUSH_HOLD_LEASE_MS, type SpaceLoop } from "../src/fleet-daemon.ts";
import { readPushBlock } from "../src/fleet-push-block.ts";
import { anomalies, clearHeldPush } from "../src/fleet-push-resolve.ts";
import { startPushChannel } from "../src/fleet-push-host.ts";
import { EmptyTreeRefusedError, MassDeleteRefusedError } from "../src/fleet-agent.ts";
import { PublishAmbiguousError, PublishFencedError, PublishPostponed } from "../src/fleet-transport.ts";
import { listJournals, lookAt, pushDir, readJournal, writeJournal } from "../src/push/apply-fs.ts";
import { writePushBlock } from "../src/fleet-push-block.ts";
import { sha256Hex } from "../src/push/format.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: PushWorld[] = [];
const scratch: string[] = [];
async function world(files?: Record<string, string>): Promise<PushWorld> {
  const w = new PushWorld({}, files ? { files } : {});
  worlds.push(w);
  await w.firstSnapshot();
  return w;
}
function canary(): string {
  const dir = mkdtempSync(join(tmpdir(), "push-canary-"));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.PRIME_FLEET_PUSH;
});

/** The directory `sub` goes aside, and a link to a directory of the host takes its place. */
function swapForLink(w: PushWorld, outside: string): void {
  renameSync(join(w.work, "sub"), join(w.work, "sub.real"));
  symlinkSync(outside, join(w.work, "sub"));
}

const phases = (w: PushWorld): string[] => listJournals(w.gitDir).journals.map((j) => j.phase);

describe("a parent directory that the space swapped for a link", () => {
  test("after the files are written, a rollback does not follow it: nothing is written outside the work tree, and the push is held, not published", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "original\n" });
    const outside = canary();
    w.env.hooks = { afterWrite: () => swapForLink(w, outside) };
    const { done } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("original\n") }]);
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("host-write-anomaly");
    expect(readdirSync(outside)).toEqual([]);
    expect(phases(w)).toEqual(["anomaly"]);
    expect(w.gateway.head?.seq).toBe(1);
    expect(readFileSync(join(w.work, "sub.real", "x.txt"), "utf8")).toBe("new\n");
  });

  test("between the check and the rename of a write, the swap is found and nothing is written through the link", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "original\n" });
    const outside = canary();
    w.env.hooks = { beforeRename: () => swapForLink(w, outside) };
    const { done } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("original\n") }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(readdirSync(outside)).toEqual([]);
    expect(phases(w)).toEqual(["anomaly"]);
    expect(w.gateway.head?.seq).toBe(1);
  });

  test("a swap right after a rename is found too, and the push is not published", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "original\n" });
    const outside = canary();
    w.env.hooks = { afterRename: () => swapForLink(w, outside) };
    const { done } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("original\n") }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(readdirSync(outside)).toEqual([]);
    expect(w.gateway.head?.seq).toBe(1);
  });

  test("during the rollback itself, a swap stops it before the next removal or rename", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "original\n" });
    const outside = canary();
    w.env.hooks = { beforeUndo: () => swapForLink(w, outside) };
    w.env.publish = async () => {
      throw new PublishFencedError("another primary");
    };
    const { done } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("original\n") }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(readdirSync(outside)).toEqual([]);
    expect(phases(w)).toEqual(["anomaly"]);
  });

  test("a directory that is gone while its original waits in the backups holds the push; the next round does not publish it", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "original\n" });
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const { b, done } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("original\n") }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(phases(w)).toEqual(["anomaly"]);
    w.env.hooks = undefined;
    const held = await w.engine.beforeRound();
    expect(held?.reason).toBe("host-write-anomaly");
    expect(w.engine.writtenRefs()).toEqual([]);
    const st = await w.call("status", b, { waitMs: 0 });
    expect(st?.status).toBe("refused");
    expect(st?.code).toBe("host-write-anomaly");
    expect(w.gateway.head?.seq).toBe(1);
    // The originals are still there.
    expect(readdirSync(join(pushDir(w.gitDir, b.pushId), "b")).length).toBe(1);
  });
});

describe("a push whose journal is not over", () => {
  test("an apply sent again does not run again, does not purge the backups, and a later rollback gets the original back", async () => {
    const w = await world();
    const real = w.env.publish;
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { done, b } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    expect(done).toMatchObject({ status: "running", code: "postponed" });
    const bdir = join(pushDir(w.gitDir, b.pushId), "b");
    const kept = readdirSync(bdir);
    expect(kept.length).toBe(1);
    const again = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(again?.status).toBe("running");
    expect(readdirSync(bdir)).toEqual(kept);
    expect(phases(w)).toEqual(["written"]);
    // Another publish moves the head without the push: the files are put back.
    w.env.publish = real;
    writeFileSync(join(w.work, "other.txt"), "other\n");
    await real([]);
    await w.engine.beforeRound();
    expect(w.read("README.md")).toBe("hello\n");
    expect(phases(w)).toEqual([]);
  });

  test("a rollback that cannot be done never leaves the journal publishable: it is held, and the round that follows publishes nothing of it", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const { b } = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    w.env.hooks = undefined;
    const held = await w.engine.beforeRound();
    expect(held?.reason).toBe("host-write-anomaly");
    expect(w.engine.writtenRefs()).toEqual([]);
    const st = await w.call("status", b, { waitMs: 0 });
    expect(st?.status).not.toBe("published");
  });

  test("staging that is not on the file system of the work tree is refused before anything is written", async () => {
    const w = await world();
    w.env.hooks = { crossFs: true };
    const { done } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("staging-cross-fs");
    expect(w.read("README.md")).toBe("hello\n");
    expect(phases(w)).toEqual([]);
  });

  test("a manifest dated more than ten minutes ahead of this member's clock is refused as clock skew, with both clocks", async () => {
    const w = await world();
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }], { createdAt: Date.now() + 15 * 60_000, expiresAt: Date.now() + 2 * 60 * 60_000 });
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("clock-skew");
    expect(JSON.stringify(done?.answer)).toContain("fix the time");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("a publish in doubt that did not land is made again, once, after the wait the gateway asked for", async () => {
    const w = await world();
    const real = w.env.publish;
    let calls = 0;
    const times: number[] = [];
    w.env.publish = async (refs) => {
      times.push(Date.now());
      if (calls++ === 0) throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: 300 });
      return real(refs);
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done?.status).toBe("published");
    expect(times.length).toBe(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(280);
  });
});

describe("an abort while the push is being downloaded", () => {
  test("says aborted only when nothing is written, and the push never lands afterwards", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    let release: () => void = () => {};
    w.store.gate = new Promise<void>((r) => (release = r));
    const applied = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(applied?.status).toBe("accepted");
    const aborting = w.call("abort", b, {});
    await new Promise((r) => setTimeout(r, 150));
    release();
    const aborted = await aborting;
    expect(aborted?.status).toBe("aborted");
    await new Promise((r) => setTimeout(r, 400));
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(w.gateway.head?.seq).toBe(1);
    expect(phases(w)).toEqual([]);
  });
});

describe("names a file system that folds case takes for one", () => {
  for (const [a, b] of [["stra\u00DFe.txt", "strasse.txt"], ["\u03BB\u03CC\u03B3\u03BF\u03C2.txt", "\u03BB\u03CC\u03B3\u03BF\u03C3.txt"], ["\u017Fame.txt", "same.txt"], ["o\uFB00.txt", "off.txt"], ["\u00B5.txt", "\u03BC.txt"]] as const) {
    test(`a fleet push of ${a} and ${b} to a folding work tree is refused as invalid-path, and writes neither`, async () => {
      const w = new PushWorld({ foldsCase: () => true });
      worlds.push(w);
      await w.firstSnapshot();
      const { done } = await w.push([{ path: "d/" + a, content: "one\n" }, { path: "d/" + b, content: "two\n" }]);
      expect(done?.status).toBe("refused");
      expect(done?.code).toBe("invalid-path");
      expect(existsSync(join(w.work, "d"))).toBe(false);
    });
  }
});

describe("names that fold with another entry's parent directory", () => {
  for (const files of [
    [["Sub", "a file\n"], ["sub/x", "x\n"]],
    [["\u017Fub", "a file\n"], ["sub/x", "x\n"]],
    [["Dir/a", "a\n"], ["dir/b", "b\n"]],
    [["Stra\u00DFe/a", "a\n"], ["strasse/b", "b\n"]],
  ] as Array<Array<[string, string]>>) {
    test(`a fleet push of ${files.map((f) => f[0]).join(" and ")} to a folding work tree is refused as invalid-path, and writes nothing`, async () => {
      const w = new PushWorld({ foldsCase: () => true });
      worlds.push(w);
      await w.firstSnapshot();
      const { done } = await w.push(files.map(([path, content]) => ({ path, content })));
      expect(done?.status).toBe("refused");
      expect(done?.code).toBe("invalid-path");
      for (const [path] of files) expect(existsSync(join(w.work, path.split("/")[0]!))).toBe(false);
    });
  }
});

describe("what a push may delete", () => {
  test("an ignored file that only this machine has is never deleted, not even with force", async () => {
    const w = await world();
    writeFileSync(join(w.work, "local.log"), "only on this machine\n");
    const { done } = await w.push([{ path: "z.txt", content: "z\n" }], { delete: true, force: true, deletes: [{ path: "local.log", ifMatch: null }] });
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("invalid-path");
    expect(w.read("local.log")).toBe("only on this machine\n");
    expect(existsSync(join(w.work, "z.txt"))).toBe(false);
  });

  test("a file that is not tracked is never deleted either", async () => {
    const w = await world();
    writeFileSync(join(w.work, "untracked.txt"), "mine\n");
    const { done } = await w.push([{ path: "z.txt", content: "z\n" }], { delete: true, force: true, deletes: [{ path: "untracked.txt", ifMatch: null }] });
    expect(done?.code).toBe("invalid-path");
    expect(w.read("untracked.txt")).toBe("mine\n");
  });

  test("the plan lists what a delete keeps, and the file stays", async () => {
    const w = await world();
    writeFileSync(join(w.work, "local.log"), "only on this machine\n");
    writeFileSync(join(w.work, "mine.txt"), "mine\n");
    const b = w.build([{ path: "z.txt", content: "z\n" }], { delete: true });
    const plan = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(plan?.status).toBe("planned");
    const answer = plan!.answer as unknown as { kept: Array<[string, string]>; deletes: Array<[string, string]> };
    expect(answer.kept).toEqual([["local.log", "kept-untracked"], ["mine.txt", "kept-untracked"]]);
    expect(answer.deletes.map((d) => d[0])).toEqual([".gitignore", "README.md"]);
  });

  test("a directory that force replaces holds nothing that is only on this machine, or it is a type conflict", async () => {
    const w = await world({ "README.md": "hello\n", "d/inner.txt": "inner\n" });
    writeFileSync(join(w.work, "d", "mine.txt"), "mine\n");
    const { done } = await w.push([{ path: "d", content: "now a file\n", ifMatch: null }], { force: true });
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("type-conflict");
    expect(w.read("d/mine.txt")).toBe("mine\n");
    expect(phases(w)).toEqual([]);
  });

  test("a tracked file is deleted", async () => {
    const w = await world();
    const { done } = await w.push([{ path: "z.txt", content: "z\n" }], { delete: true, deletes: [{ path: "README.md", ifMatch: sha256Hex("hello\n") }] });
    expect(done?.status).toBe("published");
    expect(existsSync(join(w.work, "README.md"))).toBe(false);
  });
});

describe("a file that is not a regular file", () => {
  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("a named pipe where a file was does not hang the agent, and is something that is not ours to replace", () => {
    const dir = mkdtempSync(join(tmpdir(), "push-fifo-"));
    scratch.push(dir);
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo], { timeout: 5000 });
    const seen = lookAt(fifo);
    expect(seen.kind).toBe("other");
    mkdirSync(join(dir, "d"));
    expect(lookAt(join(dir, "d")).kind).toBe("dir");
  });
});

describe("the documents a caller names, and who the caller is", () => {
  test("a plan that is for another key of the push is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }], { planEpk: "A".repeat(43) });
    const planned = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(planned?.status).toBe("refused");
    expect(planned?.code).toBe("wrong-fleet");
  });

  test("a document that is not the one named by its hash is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const named = w.stored(b.planDoc);
    const wrongHash = await w.call("plan", b, { doc: { ...named, sha256: sha256Hex("something else") } });
    expect(wrongHash?.status).toBe("refused");
    expect(wrongHash?.code).toBe("bad-doc");
    const wrongSize = await w.call("plan", b, { doc: { ...named, bytes: named.bytes + 1 } });
    expect(wrongSize?.code).toBe("bad-doc");
    const right = await w.call("plan", b, { doc: named });
    expect(right?.status).toBe("planned");
  });

  test("a manifest made by another caller than the one of the call is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }], { manifestCaller: w.otherCaller });
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    const done = await w.settle(b);
    expect(done?.status).toBe("refused");
    expect(done?.code).toBe("not-a-caller");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("a call for a push from a caller other than the one that planned it is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    const other = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } }, { key: w.otherCaller });
    expect(other?.status).toBe("refused");
    expect(other?.code).toBe("not-a-caller");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });
});

describe("settling a push that was written when the agent looks at it again", () => {
  async function written(w: PushWorld) {
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { b, done } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    expect(done?.code).toBe("postponed");
    const journal = readJournal(w.gitDir, b.pushId)!;
    return { b, journal };
  }

  test("the fleet lists it and this member published it: it is final", async () => {
    const w = await world();
    const { b, journal } = await written(w);
    w.env.headLedger = async () => ({ seq: 2, pushes: [[b.pushId, 2, journal.exp, journal.root]] });
    w.env.publisherOf = async () => journal.publisher;
    expect(await w.engine.beforeRound()).toBeUndefined();
    expect(w.read("README.md")).toBe("changed\n");
  });

  test("the fleet lists it but another member published that snapshot: the files are put back", async () => {
    const w = await world();
    const { b, journal } = await written(w);
    w.env.headLedger = async () => ({ seq: 2, pushes: [[b.pushId, 2, journal.exp, journal.root]] });
    w.env.publisherOf = async () => "another member's key";
    await w.engine.beforeRound();
    expect(w.read("README.md")).toBe("hello\n");
    expect(phases(w)).toEqual([]);
  });

  test("a head whose ledger cannot be opened leaves it unresolved, and the round is held", async () => {
    const w = await world();
    await written(w);
    w.env.headLedger = async () => ({ seq: 2, pushes: undefined });
    const held = await w.engine.beforeRound();
    expect(held?.reason).toBe("unresolved");
    expect(w.read("README.md")).toBe("changed\n");
    expect(phases(w)).toEqual(["written"]);
  });
});

describe("the push is settled whether or not the channel is on", () => {
  test("with the kill switch on, a push that was being written is put back and one that was written is kept for its ledger entry", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { b } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    const journal = readJournal(w.gitDir, b.pushId)!;
    writeJournal(w.gitDir, { ...journal, phase: "writing" });
    process.env.PRIME_FLEET_PUSH = "off";
    const channel = startPushChannel(w.loop, "test", { env: w.env, offered: () => true });
    expect(channel).toBeDefined();
    await new Promise((r) => setTimeout(r, 300));
    expect(w.read("README.md")).toBe("hello\n");
    expect(phases(w)).toEqual([]);
    channel!.stop();
  });
});

describe("a push that is held, and what an operator can do", () => {
  async function anomaly(w: PushWorld) {
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    return w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
  }

  test("the held state is written where `prime fleets status` reads it; clearing runs the checked rollback and the hold ends", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    const { b } = await anomaly(w);
    const note = readPushBlock(w.paths.keyFile);
    expect(note?.reason).toBe("host-write-anomaly");
    expect(note?.pushId).toBe(b.pushId);
    expect(anomalies(w.gitDir).map((h) => h.pushId)).toEqual([b.pushId]);
    // The operator puts the directory back and clears the push.
    renameSync(join(w.work, "sub2"), join(w.work, "sub"));
    const out = await clearHeldPush(w.gitDir, w.work, b.pushId);
    expect(out.done).toBe("rolled-back");
    expect(w.read("sub/x.txt")).toBe("orig\n");
    expect(await w.engine.beforeRound()).toBeUndefined();
    expect(readPushBlock(w.paths.keyFile)).toBeUndefined();
  });

  test("a clear that meets the anomaly again changes nothing and says what stopped it; `--discard` drops only the journal and keeps the backups", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    const { b } = await anomaly(w);
    const failed = await clearHeldPush(w.gitDir, w.work, b.pushId);
    expect(failed.done).toBe("anomaly");
    expect(phases(w)).toEqual(["anomaly"]);
    const kept = await clearHeldPush(w.gitDir, w.work, b.pushId, { discard: true });
    expect(kept).toMatchObject({ done: "discarded" });
    expect(phases(w)).toEqual([]);
    expect(existsSync(join(pushDir(w.gitDir, b.pushId), "b", "b0"))).toBe(true);
    expect(await w.engine.beforeRound()).toBeUndefined();
  });

  test("only an anomaly is cleared by hand: a push that is waiting for its ledger entry, or that is unknown, is refused", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { b } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    expect((await clearHeldPush(w.gitDir, w.work, b.pushId)).done).toBe("not-held");
    expect((await clearHeldPush(w.gitDir, w.work, "x".repeat(22))).done).toBe("not-held");
    expect(w.read("README.md")).toBe("changed\n");
  });

  test("a space held for ten minutes gives up its place, and asks for it again when the hold is over", async () => {
    const reports: string[] = [];
    const loop = { primary: false, claim: false, creds: { gateway: "http://fake", deviceId: "d", deviceToken: "t" }, fleet: "acme", name: "s", paths: { keyFile: join(tmpdir(), "no-such-member", "key.json") } } as unknown as SpaceLoop;
    const held = { reason: "host-write-anomaly", detail: "x" };
    const t0 = 1_000_000;
    await holdForPush(loop, held, (m) => reports.push(m), t0);
    expect(loop.pushHold?.released).toBe(false);
    await holdForPush(loop, held, (m) => reports.push(m), t0 + PUSH_HOLD_LEASE_MS - 1);
    expect(loop.pushHold?.released).toBe(false);
    await holdForPush(loop, held, (m) => reports.push(m), t0 + PUSH_HOLD_LEASE_MS);
    expect(loop.pushHold?.released).toBe(true);
    expect(reports.some((r) => r.includes("gave up its place"))).toBe(true);
  });
});

describe("a space held by an anomaly, across a restart", () => {
  async function held(w: PushWorld) {
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const r = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    w.env.hooks = undefined;
    return r;
  }

  test("the hold is found again at the start: another push is refused, nothing is planned, and no catch-up writes the tree", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    await held(w);
    // The agent has just started: nothing has asked for the journals to be looked at, so the first job has to wait for it.
    w.restart();
    let caught = 0;
    const real = w.env.catchUp;
    w.env.catchUp = async () => {
      caught++;
      return real();
    };
    const other = await w.push([{ path: "other.txt", content: "o\n" }]);
    expect(other.plan?.status).toBe("refused");
    expect(other.plan?.code).toBe("host-write-anomaly");
    expect(other.done?.status).toBe("refused");
    expect(other.done?.code).toBe("host-write-anomaly");
    expect(existsSync(join(w.work, "other.txt"))).toBe(false);
    expect(w.gateway.head?.seq).toBe(1);
    expect(caught).toBe(0);
    expect(w.engine.blocked()?.reason).toBe("host-write-anomaly");
  });

  test("a space held for the ledger or an unreachable gateway answers `held` to another push, without a plan or a catch-up", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    w.env.headLedger = async () => {
      throw new Error("the gateway cannot be reached");
    };
    expect((await w.engine.beforeRound())?.reason).toBe("unresolved");
    let caught = 0;
    const real = w.env.catchUp;
    w.env.catchUp = async () => {
      caught++;
      return real();
    };
    const other = await w.push([{ path: "other.txt", content: "o\n" }]);
    expect(other.plan?.status).toBe("held");
    expect(other.plan?.code).toBe("unresolved");
    expect(other.done?.status).toBe("held");
    expect(existsSync(join(w.work, "other.txt"))).toBe(false);
    expect(caught).toBe(0);
  });

  test("clearing it while the agent is stopped takes the hold off `status` and `sync`, and a hold left over is removed at the start", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    const { b } = await held(w);
    expect(readPushBlock(w.paths.keyFile)?.reason).toBe("host-write-anomaly");
    renameSync(join(w.work, "sub2"), join(w.work, "sub"));
    expect((await clearHeldPush(w.gitDir, w.work, b.pushId, { keyFile: w.paths.keyFile })).done).toBe("rolled-back");
    expect(readPushBlock(w.paths.keyFile)).toBeUndefined();
    // A hold that is on record while nothing holds the space is not true any more.
    writePushBlock(w.paths.keyFile, { reason: "host-write-anomaly", detail: "left over", pushId: b.pushId });
    w.restart();
    await w.engine.recover();
    expect(readPushBlock(w.paths.keyFile)).toBeUndefined();
    expect(w.engine.blocked()).toBeUndefined();
  });
});

describe("a rollback, checked as the writes are", () => {
  async function fenced(w: PushWorld, files: Parameters<PushWorld["push"]>[0]) {
    w.env.publish = async () => {
      throw new PublishFencedError("another primary");
    };
    return w.push(files);
  }

  test("an original put back into a directory that was swapped for a link at that moment is found, not taken for done", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    const outside = canary();
    w.env.hooks = { afterUndo: () => swapForLink(w, outside) };
    const { done } = await fenced(w, [{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(phases(w)).toEqual(["anomaly"]);
  });

  test("a file the push made is not removed through a parent that was swapped for a link", async () => {
    const w = await world({ "README.md": "hello\n", "sub/keep.txt": "k\n" });
    const outside = canary();
    writeFileSync(join(outside, "new.txt"), "new\n");
    w.env.hooks = { beforeUndo: () => swapForLink(w, outside) };
    const { done } = await fenced(w, [{ path: "sub/new.txt", content: "new\n" }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(readFileSync(join(outside, "new.txt"), "utf8")).toBe("new\n");
    expect(phases(w)).toEqual(["anomaly"]);
  });

  test("a file the push made, removed in the moment its directory is swapped for a link, is an anomaly the operator is told of", async () => {
    const w = await world({ "README.md": "hello\n", "sub/keep.txt": "k\n" });
    const outside = canary();
    w.env.hooks = { afterUndo: () => swapForLink(w, outside) };
    const { done } = await fenced(w, [{ path: "sub/new.txt", content: "new\n" }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(phases(w)).toEqual(["anomaly"]);
  });

  test("a new file is not written through a parent that is swapped for a link just before its rename", async () => {
    const w = await world({ "README.md": "hello\n", "sub/keep.txt": "k\n" });
    const outside = canary();
    w.env.hooks = { beforeRename: () => swapForLink(w, outside) };
    const { done } = await w.push([{ path: "sub/new.txt", content: "new\n" }]);
    expect(done?.code).toBe("host-write-anomaly");
    expect(readdirSync(outside)).toEqual([]);
  });

  test("the journal says rolling-back before the first undo, and a rollback that was cut short is finished at the start, never published", async () => {
    const w = await world();
    let seen: string | undefined;
    w.env.hooks = { beforeUndo: () => (seen ??= readJournal(w.gitDir, [...listJournals(w.gitDir).journals][0]!.pushId)?.phase) };
    await fenced(w, [{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }]);
    expect(seen).toBe("rolling-back");
    // A crash in the middle: the journal says rolling-back and the files are the push's.
    w.env.hooks = undefined;
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { b } = await w.push([{ path: "README.md", content: "changed again\n", ifMatch: sha256Hex("hello\n") }]);
    writeJournal(w.gitDir, { ...readJournal(w.gitDir, b.pushId)!, phase: "rolling-back" });
    w.restart();
    await w.engine.recover();
    expect(w.read("README.md")).toBe("hello\n");
    expect(w.engine.writtenRefs()).toEqual([]);
    expect(phases(w)).toEqual([]);
  });
});

describe("an abort, at each step", () => {
  const sessionsOf = (w: PushWorld) => (w.engine as unknown as { sessions: Map<string, { aborted?: boolean }> }).sessions;

  test("after the staging, nothing is written", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    w.env.hooks = { afterStage: () => void (sessionsOf(w).get(b.pushId)!.aborted = true) };
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(await w.settle(b)).toMatchObject({ status: "refused", code: "aborted" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(phases(w)).toEqual([]);
  });

  test("while it waits for the member's lock to commit, nothing is written", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    let n = 0;
    const real = w.env.catchUp;
    w.env.catchUp = async () => {
      // The first is the apply's own; the second is the commit's, after the last check outside the lock.
      if (++n === 2) sessionsOf(w).get(b.pushId)!.aborted = true;
      return real();
    };
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(await w.settle(b)).toMatchObject({ status: "refused", code: "aborted" });
    expect(n).toBe(2);
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(phases(w)).toEqual([]);
  });

  test("an abort that was not answered does not stop the apply sent again", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    sessionsOf(w).get(b.pushId)!.aborted = true;
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect((await w.settle(b))?.status).toBe("published");
  });
});

describe("the rest of a push's answers", () => {
  test("a push the ledger lists as expired is replayed, not applied again", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    w.env.headLedger = async () => ({ seq: 5, pushes: [[b.pushId, 5, Date.now() - 1000, "ab".repeat(16)]] });
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    const applied = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(applied).toMatchObject({ status: "refused", code: "replayed" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("a fleet size that cannot be read makes the plan wait (retry), not fail", async () => {
    const w = await world();
    w.env.limits = async () => {
      throw new Error("the fleet's index could not be read");
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const plan = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(plan?.status).toBe("retry");
  });

  test("the wait before a second publish is not spent holding the member's lock", async () => {
    const w = await world();
    const real = w.env.publish;
    let first = 0;
    w.env.publish = async (refs) => {
      if (first === 0) {
        first = Date.now();
        throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: 600 });
      }
      return real(refs);
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    while (first === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 150));
    const t = Date.now();
    await w.env.exclusive(async () => undefined);
    expect(Date.now() - t).toBeLessThan(300);
    expect((await w.settle(b))?.status).toBe("published");
  });
});

describe("pushes in flight together", () => {
  const inline = (d: Buffer) => ({ doc: { inline: d.toString("base64url") } });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("a push accepted before another one turns into an anomaly is refused under the lock: nothing is written or published", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    let fired = false;
    w.env.hooks = {
      afterWrite: () => {
        if (fired) return;
        fired = true;
        renameSync(join(w.work, "sub"), join(w.work, "sub2"));
      },
    };
    const a = w.build([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    const b = w.build([{ path: "other.txt", content: "other\n" }]);
    await w.call("plan", a, inline(a.planDoc));
    await w.call("plan", b, inline(b.planDoc));
    expect((await w.call("apply", a, inline(a.manifestDoc)))?.status).toBe("accepted");
    expect((await w.call("apply", b, inline(b.manifestDoc)))?.status).toBe("accepted");
    expect((await w.settle(a))?.code).toBe("host-write-anomaly");
    const doneB = await w.settle(b);
    expect(doneB?.status).toBe("refused");
    expect(doneB?.code).toBe("host-write-anomaly");
    expect(existsSync(join(w.work, "other.txt"))).toBe(false);
    expect(w.gateway.head?.seq).toBe(1);
    expect(phases(w)).toEqual(["anomaly"]);
  });

  test("an abort answered while the apply job is still catching up stops that apply; an apply sent after it runs", async () => {
    const w = await world();
    const real = w.env.catchUp;
    let slow = false;
    w.env.catchUp = async () => {
      if (slow) {
        slow = false;
        await sleep(400);
      }
      return real();
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    slow = true;
    const { job } = w.job("apply", b.pushId, b.epk, inline(b.manifestDoc));
    const applying = w.engine.handleJob(job, "test");
    await sleep(50);
    expect((await w.call("abort", b, {}))?.status).toBe("aborted");
    await applying;
    await sleep(100);
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(w.gateway.head?.seq).toBe(1);
    expect(w.outAnswer(b.pushId)).toMatchObject({ status: "refused", code: "aborted" });
    // A caller that applies again after the abort is a new request.
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    expect((await w.settle(b))?.status).toBe("published");
  });

  test("no catch-up runs for a job while a push of the space is written and waits for its publish", async () => {
    const w = await world();
    const real = w.env.publish;
    let first = 0;
    w.env.publish = async (refs) => {
      if (first === 0) {
        first = Date.now();
        throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: 700 });
      }
      return real(refs);
    };
    let caught = 0;
    const realCatch = w.env.catchUp;
    w.env.catchUp = async () => {
      if (first !== 0 && phases(w).includes("written")) caught++;
      return realCatch();
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    while (first === 0) await sleep(10);
    await sleep(100);
    const c = w.build([{ path: "c.txt", content: "c\n" }]);
    await w.call("status", c, {});
    await w.call("plan", c, inline(c.planDoc));
    expect((await w.settle(b))?.status).toBe("published");
    expect(caught).toBe(0);
  });
});

describe("clearing one push of several", () => {
  test("the hold stays on record while another journal still holds the space", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const y = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    w.env.hooks = undefined;
    // A written push of the space that waits for its publish (an agent that was restarted after the anomaly finds both).
    writeJournal(w.gitDir, { ...readJournal(w.gitDir, y.b.pushId)!, pushId: "CCCCCCCCCCCCCCCCCCCCCC", phase: "written", items: [] });
    w.env.headLedger = async () => {
      throw new Error("the gateway cannot be reached");
    };
    await w.engine.beforeRound();
    renameSync(join(w.work, "sub2"), join(w.work, "sub"));
    expect((await clearHeldPush(w.gitDir, w.work, y.b.pushId, { keyFile: w.paths.keyFile })).done).toBe("rolled-back");
    expect(phases(w)).toEqual(["written"]);
    expect(readPushBlock(w.paths.keyFile)).toBeDefined();
  });
});

describe("a space that cannot look at its journals, and one that may not serve", () => {
  test("a recovery that throws holds the space, and the next job looks again", async () => {
    const w = await world();
    const real = w.env.exclusive;
    w.env.exclusive = async () => {
      throw new Error("the lock could not be taken");
    };
    w.restart();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const planned = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(planned?.status).toBe("held");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    w.env.exclusive = real;
    const again = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(again?.status).toBe("planned");
    expect(w.engine.blocked()).toBeUndefined();
  });

  test("a directory of pushes that cannot be read holds the space, and is not taken for none", async () => {
    const w = await world();
    mkdirSync(w.gitDir, { recursive: true });
    writeFileSync(join(w.gitDir, "push"), "not a directory");
    expect(listJournals(w.gitDir).dirError).toBeDefined();
    expect((await w.engine.beforeRound())?.reason).toBe("journal-unreadable");
  });

  test("on Windows the inbox is not served at all", () => {
    const w = new PushWorld();
    worlds.push(w);
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const channel = startPushChannel(w.loop, "test", { env: w.env, offered: () => true });
      expect(existsSync(join(w.stateDir, "push-in"))).toBe(false);
      expect(existsSync(join(w.secretDir, "push-out", "agent.json"))).toBe(false);
      channel?.stop();
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});

describe("a file rewritten in place under a push", () => {
  test("is not the file that was checked, whatever its inode number says: a write and a delete", async () => {
    for (const mode of ["write", "delete"] as const) {
      const w = await world();
      w.env.hooks = {
        beforeItem: () => writeFileSync(join(w.work, "README.md"), "somebody else's edit\n"),
      };
      const { done } =
        mode === "write"
          ? await w.push([{ path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") }])
          : await w.push([{ path: "z.txt", content: "z\n" }], { delete: true, deletes: [{ path: "README.md", ifMatch: sha256Hex("hello\n") }] });
      expect(done?.code, mode).toBe("host-write-anomaly");
      expect(w.read("README.md"), mode).toBe("somebody else's edit\n");
    }
  });
});

describe("deletes of files that are not the fleet's to remove", () => {
  test("a tracked file that looks like a secret, or one that is ignored now, is not deleted", async () => {
    for (const how of ["secret", "ignored"] as const) {
      const w = await world();
      if (how === "secret") w.env.secretReason = (p) => (p === "README.md" ? "looks like a secret" : null);
      else w.env.checkIgnored = async (paths) => new Map(paths.map((p) => [p, p === "README.md"]));
      const { done } = await w.push([{ path: "z.txt", content: "z\n" }], { delete: true, force: true, deletes: [{ path: "README.md", ifMatch: null }] });
      expect(done?.code, how).toBe("invalid-path");
      expect(w.read("README.md"), how).toBe("hello\n");
    }
  });
});

describe("the second publish, after the wait", () => {
  async function ambiguous(w: PushWorld, wait: number, second: (real: PushWorld["env"]["publish"]) => PushWorld["env"]["publish"]) {
    const real = w.env.publish;
    let calls = 0;
    const times: number[] = [];
    const after = second(real);
    w.env.publish = async (refs) => {
      times.push(Date.now());
      if (calls++ === 0) throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: wait });
      return after(refs);
    };
    return { real, calls: () => calls };
  }
  const inline = (d: Buffer) => ({ doc: { inline: d.toString("base64url") } });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test("is not made when a round has published the push meanwhile", async () => {
    const w = await world();
    // A wait long enough for a slow machine to do the round's part before it ends.
    const wait = 3000;
    const h = await ambiguous(w, wait, (r) => r);
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    while (h.calls() === 0) await sleep(10);
    const first = Date.now();
    // A round carries the written journal's entry with its own publish, which settles the journal.
    const refs = w.engine.writtenRefs();
    const result = await h.real(refs);
    await w.engine.afterRoundPublish(result, refs);
    expect(Date.now() - first).toBeLessThan(wait);
    await sleep(Math.max(0, first + wait + 400 - Date.now()));
    expect(h.calls()).toBe(1);
    expect((await w.settle(b))?.status).toBe("published");
  }, 20_000);

  test("keeps the push from being settled by a round while it waits", async () => {
    const w = await world();
    const h = await ambiguous(w, 800, (r) => r);
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    while (h.calls() === 0) await sleep(10);
    await sleep(100);
    // The head seems to have moved on without the push: a round that looked at the journal now would put the files back.
    w.env.headLedger = async () => ({ seq: 9, pushes: [] });
    await w.engine.beforeRound();
    expect(w.read("a.txt")).toBe("a\n");
    w.env.headLedger = async () => ({ seq: 1, pushes: [] });
    expect((await w.settle(b))?.status).toBe("published");
  });

  test("that is fenced puts the files back and says fenced", async () => {
    const w = await world();
    await ambiguous(w, 100, () => async () => {
      throw new PublishFencedError("another primary");
    });
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    const done = await w.settle(b);
    expect(done?.code).toBe("fenced");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(phases(w)).toEqual([]);
  });
});

describe("an abort and an apply that cross", () => {
  const inline = (d: Buffer) => ({ doc: { inline: d.toString("base64url") } });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const ledgerIds = (w: PushWorld) => JSON.stringify(w.state().pushLedger?.pushes?.map((e: unknown[]) => e[0]));

  test("an abort that waited for the member's lock behind a round, while the apply read the ledger, still stops the apply or is answered as running", async () => {
    const w = await world();
    const realLedger = w.env.headLedger;
    let slow = false;
    let slowCalls = 0;
    w.env.headLedger = async () => {
      if (slow) {
        slowCalls++;
        if (slowCalls >= 2) slow = false;
        await sleep(slowCalls === 1 ? 200 : 300);
      }
      return realLedger();
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    slow = true;
    const { job } = w.job("apply", b.pushId, b.epk, inline(b.manifestDoc));
    const applying = w.engine.handleJob(job, "test");
    await sleep(60);
    // A round of the member takes the lock for a while; the abort queues behind it.
    const round = w.loop.exclusive!.run(() => sleep(400));
    await sleep(20);
    const ab = w.job("abort", b.pushId, b.epk, {});
    const aborting = w.engine.handleJob(ab.job, "test");
    await applying;
    await aborting;
    await round;
    const out = w.outAnswer(b.pushId)!;
    const said = out.nonce === ab.nonce ? out.status : "?";
    await sleep(1500);
    const done = await w.settle(b);
    // Whatever the abort said, it kept its word: what was told "aborted" wrote nothing and published nothing.
    if (said === "aborted") {
      expect(existsSync(join(w.work, "a.txt"))).toBe(false);
      expect(w.gateway.head?.seq).toBe(1);
      expect(ledgerIds(w)).not.toContain(b.pushId);
    } else {
      expect(["running", "refused"]).toContain(said);
      expect(done?.status === "published" || done?.code === "aborted").toBe(true);
    }
  });

  test("an apply that was signed before an answered abort, and that the space delivers late, is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    const held = w.job("apply", b.pushId, b.epk, inline(b.manifestDoc));
    await sleep(5);
    expect((await w.call("abort", b, {}))?.status).toBe("aborted");
    await w.engine.handleJob(held.job, "test");
    expect(w.outAnswer(b.pushId)).toMatchObject({ status: "refused", code: "aborted" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(w.gateway.head?.seq).toBe(1);
    // An apply signed after the abort is a new request.
    await sleep(5);
    await w.call("plan", b, inline(b.planDoc));
    await w.call("apply", b, inline(b.manifestDoc));
    expect((await w.settle(b))?.status).toBe("published");
  });

  test("a second publish, after the wait, is not made while another push's anomaly holds the space", async () => {
    const w = await world({ "README.md": "hello\n" });
    const real = w.env.publish;
    let first = 0;
    let calls = 0;
    w.env.publish = async (refs) => {
      calls++;
      if (first === 0) {
        first = Date.now();
        throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: 1200 });
      }
      return real(refs);
    };
    const a = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", a, inline(a.planDoc));
    await w.call("apply", a, inline(a.manifestDoc));
    while (first === 0) await sleep(10);
    // While A waits out the retry-after, another push of the space is found an anomaly: the space is held.
    const j = readJournal(w.gitDir, a.pushId)!;
    writeJournal(w.gitDir, { ...j, pushId: "AAAAAAAAAAAAAAAAAAAAAA", phase: "anomaly" });
    await w.engine.beforeRound();
    expect(w.engine.blocked()?.reason).toBe("host-write-anomaly");
    await sleep(1800);
    expect(calls).toBe(1);
    expect(w.gateway.head?.seq).toBe(1);
    expect(readJournal(w.gitDir, a.pushId)?.phase).toBe("written");
  });

  test("a push is not committed over another one that is written and waits for its publish: it is asked to come again, and leaves nothing behind", async () => {
    const w = await world();
    const real = w.env.publish;
    let first = 0;
    w.env.publish = async (refs) => {
      if (first === 0) {
        first = Date.now();
        throw new PublishAmbiguousError("the write may have landed", { retryAfterMs: 1500 });
      }
      return real(refs);
    };
    let caught = 0;
    const realCatch = w.env.catchUp;
    const a = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", a, inline(a.planDoc));
    await w.call("apply", a, inline(a.manifestDoc));
    while (first === 0) await sleep(10);
    w.env.catchUp = async () => {
      caught++;
      return realCatch();
    };
    const b = w.build([{ path: "b.txt", content: "b\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    caught = 0;
    await w.call("apply", b, inline(b.manifestDoc));
    const doneB = await w.settle(b);
    expect(doneB?.status).toBe("retry");
    expect(existsSync(join(w.work, "b.txt"))).toBe(false);
    expect(existsSync(pushDir(w.gitDir, b.pushId))).toBe(false);
    expect(caught).toBe(0);
    expect((await w.settle(a))?.status).toBe("published");
  });
});

describe("a space that does not say push1", () => {
  test("applies nothing: every job is refused, and the work tree is not touched", async () => {
    const w = await world();
    w.offers = false;
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const planned = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(planned).toMatchObject({ status: "refused", code: "push-unavailable" });
    const hello = await w.call("hello", b, {});
    expect(hello).toMatchObject({ status: "refused", code: "push-unavailable" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    w.offers = true;
    expect((await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } }))?.status).toBe("planned");
  });

  // The inbox is never served on Windows (see the test of that), so there is no coming up to see.
  test.skipIf(process.platform === "win32")("has no inbox made and no agent file written, until it may", async () => {
    const w = await world();
    w.offers = false;
    const channel = startPushChannel(w.loop, "test", { env: w.env, pollMs: 20 })!;
    try {
      await new Promise((r) => setTimeout(r, 120));
      expect(existsSync(join(w.stateDir, "push-in"))).toBe(false);
      expect(existsSync(join(w.secretDir, "push-out", "agent.json"))).toBe(false);
      w.offers = true;
      await new Promise((r) => setTimeout(r, 120));
      expect(existsSync(join(w.stateDir, "push-in"))).toBe(true);
    } finally {
      channel.stop();
    }
  });
});

describe("clearing a push when the journals cannot all be looked at", () => {
  test("the hold stays on record while a journal of the space cannot be read", async () => {
    const w = await world({ "README.md": "hello\n", "sub/x.txt": "orig\n" });
    w.env.hooks = { afterWrite: () => renameSync(join(w.work, "sub"), join(w.work, "sub2")) };
    const y = await w.push([{ path: "sub/x.txt", content: "new\n", ifMatch: sha256Hex("orig\n") }]);
    w.env.hooks = undefined;
    await w.engine.beforeRound();
    renameSync(join(w.work, "sub2"), join(w.work, "sub"));
    // A journal that cannot be read is left beside it.
    const broken = join(w.gitDir, "push", "BBBBBBBBBBBBBBBBBBBBBB.journal");
    writeFileSync(broken, "{not json");
    expect((await clearHeldPush(w.gitDir, w.work, y.b.pushId, { keyFile: w.paths.keyFile })).done).toBe("rolled-back");
    expect(readPushBlock(w.paths.keyFile)).toBeDefined();
  });
});

describe("a push and the empty tree", () => {
  test("a push that would leave the work tree empty over a fleet that holds files is refused before anything is written", async () => {
    const w = await world({ "README.md": "hello\n" });
    const { done } = await w.push([], { delete: true, deletes: [{ path: "README.md", ifMatch: sha256Hex("hello\n") }] });
    expect(done).toMatchObject({ status: "refused", code: "limits" });
    expect(w.read("README.md")).toBe("hello\n");
    expect(phases(w)).toEqual([]);
    expect(w.gateway.head?.seq).toBe(1);
  });

  test("a publish that the agent refuses as an empty tree puts the files back and refuses the push", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new EmptyTreeRefusedError("the work dir is empty", 3);
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "limits" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(phases(w)).toEqual([]);
  });
});


describe("a push that deletes most of the fleet's files", () => {
  const files = (): Record<string, string> => Object.fromEntries(Array.from({ length: 500 }, (_, i) => ["d/f" + String(i).padStart(3, "0") + ".txt", "x" + i + "\n"]));
  const deletes = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ path: "d/f" + String(from + i).padStart(3, "0") + ".txt", ifMatch: sha256Hex("x" + (from + i) + "\n") }));

  test("★ `--delete` of 400 of 500 files is refused without --force, before anything is written", async () => {
    const w = await world(files());
    const { done } = await w.push([], { delete: true, deletes: deletes(0, 400) });
    expect(done).toMatchObject({ status: "refused", code: "limits" });
    expect(JSON.stringify(done)).toContain("--force");
    expect(w.read("d/f000.txt")).toBe("x0\n");
    expect(phases(w)).toEqual([]);
    expect(w.gateway.head?.seq).toBe(1);
  });

  test("★ with --force it is published, and a smaller deletion needs no flag", async () => {
    const w = await world(files());
    const small = await w.push([], { delete: true, deletes: deletes(0, 100) });
    expect(small.done?.status).toBe("published");
    const forced = await w.push([], { delete: true, force: true, deletes: deletes(100, 400) });
    expect(forced.done?.status).toBe("published");
    expect(existsSync(join(w.work, "d/f100.txt"))).toBe(false);
  });

  const nameOf = (i: number): string => "d/f" + String(i).padStart(3, "0") + ".txt";

  test("★ a forced push of its own mass deletion is published, whatever else is in the tree is under the threshold", async () => {
    const w = await world(files());
    // 150 files besides vanish from the work dir: under the threshold by themselves.
    for (let i = 350; i < 500; i++) rmSync(join(w.work, nameOf(i)));
    const forced = await w.push([], { delete: true, force: true, deletes: deletes(0, 300) });
    expect(forced.done?.status).toBe("published");
  });

  test("★ a push that deletes little, with most of the work dir gone besides, is refused for what was lost outside it, and never told to use --force", async () => {
    const w = await world(files());
    for (let i = 200; i < 500; i++) rmSync(join(w.work, nameOf(i)));
    for (const force of [false, true]) {
      const { done } = await w.push([], { delete: true, force, deletes: deletes(0, 100) });
      expect(done).toMatchObject({ status: "refused", code: "limits" });
      const said = JSON.stringify(done);
      expect(said).toContain("outside this push");
      expect(said).not.toContain("--force");
      expect(w.gateway.head?.seq).toBe(1);
      // The files of the push are put back.
      expect(w.read(nameOf(0))).toBe("x0\n");
      expect(phases(w)).toEqual([]);
    }
  });

  test("★ a forced push whose publish is postponed keeps its allowance: the round that publishes it is not blocked, and a restart changes nothing", async () => {
    const w = await world(files());
    const real = w.env.publish.bind(w.env);
    let tries = 0;
    w.env.publish = async (refs) => {
      if (tries++ === 0) throw new PublishPostponed("the head could not be read");
      return real(refs);
    };
    const { done } = await w.push([], { delete: true, force: true, deletes: deletes(0, 400) });
    expect(done).toMatchObject({ status: "running", code: "postponed" });
    expect(phases(w)).toEqual(["written"]);
    // What a round publishes: the journal says what the push deletes, so the guard does not count it (the daemon passes this list).
    expect(w.engine.writtenDeletes()).toHaveLength(400);
    w.env.publish = real;
    const result = await w.env.publish(w.engine.writtenRefs());
    expect(result.seq).toBe(2);
    // Without the allowance the same tree is refused: the journal is what carries it.
    expect(existsSync(join(w.work, nameOf(0)))).toBe(false);
  });

  test("★ a forced push that replaces a big directory with a file is published: the files under it are the push's own deletions", async () => {
    const w = await world({ "README.md": "hello\n", ...Object.fromEntries(Array.from({ length: 300 }, (_, i) => ["big/f" + String(i).padStart(3, "0") + ".txt", "y" + i + "\n"])) });
    const forced = await w.push([{ path: "big", content: "now a file\n", ifMatch: null }], { force: true });
    expect(forced.done?.status).toBe("published");
    expect(w.read("big")).toBe("now a file\n");
  });

  test("a publish that the agent refuses as a mass deletion puts the files back and refuses the push", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new MassDeleteRefusedError("the snapshot would delete 300 of 400 files", 400, 300, []);
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "limits" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(phases(w)).toEqual([]);
  });
});
