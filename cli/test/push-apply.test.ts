// The agent's side of a push, end to end in one process: a real roster, real signed calls, real manifests and chunks, a fake gateway that stores
// snapshots and a fake object store. What a push does to the work tree, to the ledger and to the fleet is what is asserted.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { sha256Hex } from "../src/push/format.ts";
import { listJournals } from "../src/push/apply-fs.ts";
import { LedgerFullError, PUSH_LEDGER_MAX } from "../src/fleet-crypto.ts";
import { PublishAmbiguousError, PublishFencedError, PublishPostponed, SnapshotTooBigError } from "../src/fleet-transport.ts";
import { AnswerError } from "../src/push/answer.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: PushWorld[] = [];
async function world(overrides: ConstructorParameters<typeof PushWorld>[0] = {}): Promise<PushWorld> {
  const w = new PushWorld(overrides);
  worlds.push(w);
  await w.firstSnapshot();
  return w;
}
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});

describe("a push that goes through", () => {
  test("hello and plan are answered, signed by the member, and the plan's verdicts say what is there", async () => {
    const w = await world();
    const b = w.build([
      { path: "README.md", content: "changed\n" },
      { path: "src/new.txt", content: "new\n" },
      { path: "debug.log", content: "ignored\n" },
      { path: ".env", content: "KEY=1\n" },
    ]);
    const hello = await w.call("hello", b);
    expect(hello?.status).toBe("ready");
    const plan = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(plan?.status).toBe("planned");
    const verdicts = Object.fromEntries((plan!.answer.verdicts as Array<[number, string, string | null]>).map(([i, v]) => [b.plan.entries[i]!.path, v]));
    expect(verdicts).toEqual({ ".env": "secret", "README.md": "changed", "debug.log": "ignored", "src/new.txt": "new" });
    expect(plan!.answer.dest).toEqual({ kind: "dir" });
    expect((plan!.answer.projected as { ok: boolean }).ok).toBe(true);
  });

  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("apply writes the files, publishes one snapshot with the push in the ledger, and answers published", async () => {
    const w = await world();
    const { b, applied, done } = await w.push([
      { path: "README.md", content: "changed\n", ifMatch: sha256Hex("hello\n") },
      { path: "src/new.txt", content: "new\n" },
      { path: "bin/run", content: "#!/bin/sh\n", mode: 493 },
    ], {}, { ref: true });
    expect(applied?.status).toBe("accepted");
    expect(done?.code ?? null).toBeNull();
    expect(done?.status).toBe("published");
    expect(w.read("README.md")).toBe("changed\n");
    expect(w.read("src/new.txt")).toBe("new\n");
    expect(statSync(join(w.work, "bin/run")).mode & 0o111).not.toBe(0);
    expect(w.gateway.head!.seq).toBe(2);
    expect(done!.seq).toBe(2);
    expect(done!.answer.root32).toBe(b.manifest.rootHash.slice(0, 32));
    // The ledger the member recorded lists the push at the sequence it was published in.
    expect(w.state().pushLedger?.pushes.map((e) => [e[0], e[1]])).toEqual([[b.pushId, 2]]);
    // Nothing is left of the push on the host, and its documents are deleted from the bucket.
    expect(existsSync(join(w.gitDir, "push", b.pushId))).toBe(false);
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(w.store.deleted.sort()).toEqual(["d-" + sha256Hex(b.planDoc), "d-" + sha256Hex(b.manifestDoc)].sort());
  });
});

const readme = sha256Hex("hello\n");

describe("a push that is repeated, or that is not what it says", () => {
  test("a re-sent apply after the documents were deleted still answers published, with the seq and root32 of the ledger", async () => {
    const w = await world();
    const first = await w.push([{ path: "a.txt", content: "a\n" }], {}, { ref: true });
    expect(first.done?.status).toBe("published");
    // The documents are gone from the bucket; the call names them all the same.
    w.store.objects.clear();
    const again = await w.call("apply", first.b, { doc: w.stored(Buffer.from("not the manifest")) });
    expect(again).toMatchObject({ status: "published", seq: first.done!.seq });
    expect(again!.answer.root32).toBe(first.b.manifest.rootHash.slice(0, 32));
    expect(w.gateway.head!.seq).toBe(2);
  });

  test("a status for a push the agent knows nothing of is unknown, after it has caught up and found nothing in the ledger", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const answer = await w.call("status", b, { waitMs: 0 });
    expect(answer?.status).toBe("unknown");
  });

  test("a push whose expiry has passed is refused as expired, and nothing is written", async () => {
    const w = await world();
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }], { createdAt: Date.now() - 3 * 60 * 60 * 1000, expiresAt: Date.now() - 60 * 1000 });
    expect(done).toMatchObject({ status: "refused", code: "expired" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("an apply for a manifest that is not for this push's id is refused", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const other = w.build([{ path: "b.txt", content: "b\n" }]);
    const bad = await w.call("apply", { pushId: b.pushId, epk: b.epk }, { doc: { inline: other.manifestDoc.toString("base64url") } });
    expect(bad?.status).toBe("accepted");
    const done = await w.settle(b);
    expect(done).toMatchObject({ status: "refused" });
    expect(existsSync(join(w.work, "b.txt"))).toBe(false);
  });

  test("a manifest wrapped for a member that is not in the roster is refused as roster-stale", async () => {
    const w = await world();
    const { generateMemberKeyPair } = await import("../src/fleet-crypto.ts");
    const stranger = generateMemberKeyPair();
    const pair = (await import("../src/fleet-agent.ts")).loadOrCreateKeyPair(w.paths.keyFile);
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }], { recipients: [{ deviceId: "dev-a", xpub: pair.publicKey }, { deviceId: "dev-x", xpub: stranger.publicKey }] });
    expect(done).toMatchObject({ status: "refused", code: "roster-stale" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("a manifest that is not wrapped for this member is refused", async () => {
    const w = await world();
    const { generateMemberKeyPair } = await import("../src/fleet-crypto.ts");
    const stranger = generateMemberKeyPair();
    const b = w.build([{ path: "a.txt", content: "a\n" }], { recipients: [{ deviceId: "dev-x", xpub: stranger.publicKey }] });
    const answer = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(answer?.status).toBe("accepted");
    expect(await w.settle(b)).toMatchObject({ status: "refused", code: "not-wrapped-for-me" });
  });
});

describe("what is checked against the files that are there", () => {
  test("an if-match that is not what is on disk refuses the whole push: nothing is written and nothing is left behind", async () => {
    const w = await world();
    const { done, b } = await w.push([
      { path: "a.txt", content: "a\n" },
      { path: "README.md", content: "changed\n", ifMatch: sha256Hex("something else") },
    ]);
    expect(done).toMatchObject({ status: "refused", code: "conflict" });
    expect((done!.answer.paths as string[])).toEqual(["README.md"]);
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(w.read("README.md")).toBe("hello\n");
    expect(existsSync(join(w.gitDir, "push", b.pushId))).toBe(false);
  });

  test("a file that is there when the caller said it was not is a conflict", async () => {
    const w = await world();
    const { done } = await w.push([{ path: "README.md", content: "changed\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "conflict" });
  });

  test("a directory is not replaced by a file without force; with force it is kept aside and replaced", async () => {
    const w = new PushWorld({}, { files: { "README.md": "hello\n", "d/x": "x" } });
    worlds.push(w);
    await w.firstSnapshot();
    const refused = await w.push([{ path: "d", content: "file\n" }]);
    expect(refused.done).toMatchObject({ status: "refused", code: "conflict" });
    expect(statSync(join(w.work, "d")).isDirectory()).toBe(true);
    const forced = await w.push([{ path: "d", content: "file\n", ifMatch: null }], { force: true });
    expect(forced.done?.status).toBe("published");
    expect(w.read("d")).toBe("file\n");
  });

  test("a chunk that the bucket does not have is chunk-missing, and one that is not the bytes that were named is chunk-corrupt", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }, { path: "b.txt", content: "bb\n" }]);
    w.store.objects.delete("c-" + b.rows[0]!.objectId);
    const answer = await w.call("apply", b, { doc: { inline: b.manifestDoc.toString("base64url") } });
    expect(answer?.status).toBe("accepted");
    expect(await w.settle(b)).toMatchObject({ status: "refused", code: "chunk-missing" });
    const c = w.build([{ path: "c.txt", content: "cc\n" }]);
    w.store.corrupt.add("c-" + c.rows[0]!.objectId);
    await w.call("apply", c, { doc: { inline: c.manifestDoc.toString("base64url") } });
    expect(await w.settle(c)).toMatchObject({ status: "refused", code: "chunk-corrupt" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(existsSync(join(w.work, "c.txt"))).toBe(false);
  });

  test("a path that git ignores, or that looks like a secret, is written and then found missing from the snapshot: the push is put back", async () => {
    const w = await world();
    const { done } = await w.push([{ path: "ok.txt", content: "ok\n" }, { path: "out.log", content: "log\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "ignored-after-write" });
    expect(existsSync(join(w.work, "ok.txt"))).toBe(false);
    expect(existsSync(join(w.work, "out.log"))).toBe(false);
    const again = await w.push([{ path: ".env", content: "KEY=1\n" }]);
    expect(again.done?.status).toBe("refused");
    expect(existsSync(join(w.work, ".env"))).toBe(false);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("delete removes what the fleet tracks under the destination and the push does not carry, and only that", async () => {
    const w = await world();
    writeFileSync(join(w.work, "keep.txt"), "keep\n");
    writeFileSync(join(w.work, "old.txt"), "old\n");
    await w.env.publish([]);
    const plan = w.build([{ path: "keep.txt", content: "keep2\n", ifMatch: sha256Hex("keep\n") }], { delete: true });
    const answer = await w.call("plan", plan, { doc: { inline: plan.planDoc.toString("base64url") } });
    const listed = (answer!.answer.deletes as Array<[string, string]>).map((d) => d[0]).sort();
    expect(listed).toEqual([".gitignore", "README.md", "old.txt"]);
    const { done } = await w.push([{ path: "keep.txt", content: "keep2\n", ifMatch: sha256Hex("keep\n") }], {
      delete: true,
      deletes: [{ path: "old.txt", ifMatch: sha256Hex("old\n") }],
    });
    expect(done?.status).toBe("published");
    expect(w.list()).toEqual([".gitignore", "README.md", "keep.txt"]);
    expect(w.read("keep.txt")).toBe("keep2\n");
  });
});

describe("the primary changes during a push", () => {
  test("a member that is not the primary refuses every call, signed", async () => {
    const w = await world();
    w.primary = false;
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    expect(await w.call("hello", b)).toMatchObject({ status: "refused", code: "not-primary" });
    expect(await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } })).toMatchObject({ status: "refused", code: "not-primary" });
  });

  test("the lease lost after the chunks were staged and before the files are written: nothing is written", async () => {
    const w = await world();
    w.env.hooks = { afterStage: () => void (w.primary = false) };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "not-primary" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a publish that the fleet refuses because the lease is another's puts the files back and tells the caller to send it again", async () => {
    const w = await world();
    // Another member took the head while this one wrote: the fleet's answer is that nothing of this publish landed.
    w.env.publish = async () => {
      throw new PublishFencedError("the fleet head moved while publishing: another member won");
    };
    const { done, b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "retry", code: "fenced" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(existsSync(join(w.gitDir, "push", b.pushId))).toBe(false);
  });

  test("two pushes in a row are each listed in the ledger at the snapshot they were published in", async () => {
    const w = await world();
    const first = await w.push([{ path: "a.txt", content: "a\n" }]);
    const second = await w.push([{ path: "b.txt", content: "b\n" }]);
    expect([first.done?.status, second.done?.status]).toEqual(["published", "published"]);
    expect(w.gateway.head!.seq).toBe(3);
    expect(w.state().pushLedger?.pushes.map((e) => e[1])).toEqual([2, 3]);
  });
});

describe("the outcomes of a publish", () => {
  test("too big: the snapshot is refused by the gateway, the files are put back, and the push is refused", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new SnapshotTooBigError("too big", { bytes: 10, limit: 5 });
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "refused", code: "snapshot-too-big" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });

  test("the plan says so when the projected whole tree will not fit", async () => {
    const w = await world();
    w.env.limits = async () => ({ lastWholeBytes: 1000, chunkedLimit: 1000 });
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const plan = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(plan).toMatchObject({ status: "refused", code: "snapshot-too-big" });
    expect((plan!.answer.projected as { ok: boolean }).ok).toBe(false);
  });

  test("postponed: the files stay, and the next round's publish lists the push and settles it", async () => {
    const w = await world();
    const real = w.env.publish;
    w.env.publish = async () => {
      throw new PublishPostponed("the head could not be read");
    };
    const { done, b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "running", code: "postponed" });
    expect(w.read("a.txt")).toBe("a\n");
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
    // A round: it settles nothing it cannot, and publishes the push's ref with its own snapshot.
    w.env.publish = real;
    expect(await w.engine.beforeRound()).toBeUndefined();
    const refs = w.engine.writtenRefs();
    expect(refs.map((r) => r.id)).toEqual([b.pushId]);
    const result = await w.env.publish(refs);
    await w.engine.afterRoundPublish(result, refs);
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(w.state().pushLedger?.pushes.map((e) => [e[0], e[1]])).toEqual([[b.pushId, 2]]);
    const status = await w.call("status", b, { waitMs: 0 });
    expect(status).toMatchObject({ status: "published", seq: 2 });
  });

  test("ambiguous and landed: the head's ledger shows the push was published by this member's key, and that is the answer", async () => {
    const w = await world();
    const real = w.env.publish;
    w.env.publish = async (refs) => {
      await real(refs);
      throw new PublishAmbiguousError("the answer was lost");
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "published", seq: 2 });
    expect(w.read("a.txt")).toBe("a\n");
    expect(listJournals(w.gitDir).journals).toEqual([]);
  });

  test("ambiguous and not landed: the publish is made again, once", async () => {
    const w = await world();
    const real = w.env.publish;
    let calls = 0;
    w.env.publish = async (refs) => {
      calls++;
      if (calls === 1) throw new PublishAmbiguousError("head-write-failed");
      return real(refs);
    };
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(calls).toBe(2);
    expect(done).toMatchObject({ status: "published", seq: 2 });
  });

  test("ambiguous when the fleet cannot be asked: the journal is kept, rounds are held, and the caller is told unresolved", async () => {
    const w = await world();
    const realHead = w.env.headLedger;
    w.env.publish = async () => {
      // From here the gateway cannot be asked.
      w.env.headLedger = async () => {
        throw new Error("the gateway cannot be reached");
      };
      throw new PublishAmbiguousError("timed out");
    };
    const { done, b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "held", code: "unresolved" });
    expect(w.engine.blocked()?.reason).toBe("unresolved");
    expect((await w.engine.beforeRound())?.reason).toBe("unresolved");
    expect(w.read("a.txt")).toBe("a\n");
    // The gateway is back, and the head did not move: the push is still waiting, and the round that follows publishes it.
    w.env.headLedger = realHead;
    expect(await w.engine.beforeRound()).toBeUndefined();
    expect(w.engine.writtenRefs().map((r) => r.id)).toEqual([b.pushId]);
  });

  test("ledger-full: the push is held, not lost: the files stay written and the space holds its rounds", async () => {
    const w = await world();
    w.env.publish = async () => {
      throw new LedgerFullError("the ledger is full");
    };
    const { done, b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(done).toMatchObject({ status: "held", code: "ledger-full" });
    expect(w.engine.blocked()).toMatchObject({ reason: "ledger-full", pushId: b.pushId });
    expect(w.read("a.txt")).toBe("a\n");
  });

  test("ledger-full is said at the plan, before anything is downloaded or written", async () => {
    const w = await world();
    const now = Date.now();
    const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i): [string, number, number, string] => [("p" + i).padEnd(22, "_"), 1, now + 3_600_000, "ab".repeat(16)]);
    w.env.headLedger = async () => ({ seq: 1, pushes: full });
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const plan = await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } });
    expect(plan).toMatchObject({ status: "refused", code: "ledger-full" });
    expect(plan!.answer.ledgerFree).toBe(0);
  });
});

describe("a crash between the rename and the publish", () => {
  test("the restarted agent finds the journal written: the head has not moved, so the push waits and the round's publish carries it", async () => {
    const w = await world();
    w.env.hooks = {
      afterWrite: () => {
        throw new Error("the agent was killed");
      },
    };
    const { b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
    // A new process: a new engine over the same directories.
    w.env.hooks = undefined;
    const { PushEngine } = await import("../src/fleet-push-apply.ts");
    const { PushAdmission } = await import("../src/push/agent-channel.ts");
    const restarted = new PushEngine(w.env, new PushAdmission("acme", "dev-a"));
    expect(await restarted.beforeRound()).toBeUndefined();
    const refs = restarted.writtenRefs();
    expect(refs.map((r) => r.id)).toEqual([b.pushId]);
    const result = await w.env.publish(refs);
    await restarted.afterRoundPublish(result, refs);
    expect(listJournals(w.gitDir).journals).toEqual([]);
    expect(w.state().pushLedger?.pushes.map((e) => e[0])).toEqual([b.pushId]);
  });

  test("the head moved on without the push: the files are put back", async () => {
    const w = await world();
    w.env.hooks = {
      afterWrite: () => {
        throw new Error("the agent was killed");
      },
    };
    await w.push([{ path: "a.txt", content: "a\n" }]);
    expect(w.read("a.txt")).toBe("a\n");
    // Another publish lands without listing the push (it was made by a build that did not know of it).
    w.env.hooks = undefined;
    writeFileSync(join(w.work, "other.txt"), "other\n");
    await w.env.publish([]);
    const { PushEngine } = await import("../src/fleet-push-apply.ts");
    const { PushAdmission } = await import("../src/push/agent-channel.ts");
    const restarted = new PushEngine(w.env, new PushAdmission("acme", "dev-a"));
    expect(await restarted.beforeRound()).toBeUndefined();
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(listJournals(w.gitDir).journals).toEqual([]);
  });

  test("a target replaced during the write is an anomaly: nothing is purged, the answer says so, and rounds are held", async () => {
    const w = await world();
    w.env.hooks = {
      beforeItem: () => {
        // Another process takes the file's place with one of its own, between the check and the rename.
        rmSync(join(w.work, "README.md"));
        writeFileSync(join(w.work, "README.md"), "somebody else's edit\n");
      },
    };
    const { done, b } = await w.push([{ path: "README.md", content: "changed\n", ifMatch: readme }]);
    expect(done).toMatchObject({ status: "refused", code: "host-write-anomaly" });
    expect(w.read("README.md")).toBe("somebody else's edit\n");
    expect(w.engine.blocked()).toMatchObject({ reason: "host-write-anomaly", pushId: b.pushId });
    expect((await w.engine.beforeRound())?.reason).toBe("host-write-anomaly");
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["anomaly"]);
  });
});

describe("what the caller can and cannot be fooled by", () => {
  test("an answer that was changed on the way does not open", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("hello", b);
    const out = w.outAnswer(b.pushId)!;
    const flipped = out.answer.slice(0, -2) + (out.answer.endsWith("AA") ? "BB" : "AA");
    expect(() => w.open(b, "hello", { ...out, answer: flipped })).toThrow(AnswerError);
    // Another call's answer, another op's, another member's, and a status that was changed in the clear: none is this one.
    expect(() => w.open(b, "plan", out)).toThrow(AnswerError);
    expect(() => w.open(b, "hello", { ...out, nonce: "x".repeat(22) })).toThrow(AnswerError);
    expect(() => w.open(b, "hello", out, "dev-b")).toThrow(AnswerError);
    expect(() => w.open(b, "hello", { ...out, status: "published" })).toThrow(AnswerError);
    expect(() => w.open(b, "hello", out, "dev-a", "A".repeat(43))).toThrow(AnswerError);
  });

  test("a job nobody on the roster signed is dropped without an answer, whoever wrote the file", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const { loadOrCreateCallerKey } = await import("../src/caller-key.ts");
    const stranger = loadOrCreateCallerKey(join(w.root, "stranger.pem"));
    expect(await w.call("hello", b, {}, { key: stranger })).toBeUndefined();
    // Signed for another member of the fleet, or for the fleet as a whole.
    expect(await w.call("hello", b, {}, { target: "fleet:acme@dev-b" })).toBeUndefined();
    expect(await w.call("hello", b, {}, { target: "fleet:acme" })).toBeUndefined();
    // Too old, and too far ahead.
    expect(await w.call("hello", b, {}, { now: Date.now() - 10 * 60_000 })).toBeUndefined();
    expect(await w.call("hello", b, {}, { now: Date.now() + 10 * 60_000 })).toBeUndefined();
    expect(w.outAnswer(b.pushId)).toBeUndefined();
    // A job whose raw frame was changed after it was signed.
    const { job } = w.job("hello", b.pushId, b.epk);
    await w.engine.handleJob({ ...job, raw: job.raw.replace('"hello"', '"abort"') }, "forged");
    expect(w.outAnswer(b.pushId)).toBeUndefined();
    // The real one is answered.
    expect((await w.call("hello", b))?.status).toBe("ready");
  });

  test("a job that was already run is not run again", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    const { job } = w.job("hello", b.pushId, b.epk);
    await w.engine.handleJob(job, "first");
    const first = w.outAnswer(b.pushId)!;
    rmSync(join(w.secretDir, "push-out", b.pushId + ".json"));
    await w.engine.handleJob(job, "again");
    expect(w.outAnswer(b.pushId)).toBeUndefined();
    expect(first.status).toBe("ready");
  });

  test("abort drops the session, and the push is then unknown", async () => {
    const w = await world();
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    expect((await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } }))?.status).toBe("planned");
    expect((await w.call("abort", b))?.status).toBe("aborted");
    expect((await w.call("status", b, { waitMs: 0 }))?.status).toBe("unknown");
  });

  test("the ledger of a fleet that lost entries refuses a push made after the loss", async () => {
    const w = await world();
    w.env.recordedLedger = () => ({ seq: 1, pushes: [], brokenAt: Date.now() - 1000 });
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }], { createdAt: Date.now() });
    expect(done).toMatchObject({ status: "refused", code: "ledger-broken" });
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });
});

describe("an entry that no publish could list", () => {
  test("a manifest dated far ahead of this member's clock is refused before anything is written, and the answer names the clocks", async () => {
    const w = await world();
    const ahead = Date.now() + 20 * 60 * 60 * 1000;
    const { done } = await w.push([{ path: "a.txt", content: "a\n" }], { createdAt: ahead, expiresAt: ahead + 6 * 60 * 60 * 1000 });
    expect(done).toMatchObject({ status: "refused" });
    expect(done!.code).toBe("clock-skew");
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
  });
});
