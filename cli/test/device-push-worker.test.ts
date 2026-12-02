// The worker child of a device push, run for real: the plan scan's verdicts and candidates, the apply's checks, journals and faults, recovery and prune,
// the root lock, the deadline, and the event loop staying free while the child works.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadOrCreateCallerKey } from "../src/caller-key.ts";
import { effectivePhase } from "../src/device-push-serve.ts";
import { PUSH_DIR, gitDirOf, lockPathOf, pushDirOf, resultFileOf, stateFileOf, writeJson } from "../src/device-push-worker.ts";
import { writeJournal, readJournal, type Journal } from "../src/push/apply-fs.ts";
import { newPushId } from "../src/push/answer.ts";
import { LIMITS, sha256Hex } from "../src/push/format.ts";
import { World, pdescribe, sleep } from "./helpers/device-push-world.ts";

const worlds: World[] = [];
const testEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({ ...process.env, NODE_ENV: "test", ...extra });
function world(options: ConstructorParameters<typeof World>[0] = {}): World {
  const w = new World(options);
  worlds.push(w);
  return w;
}
afterAll(() => {
  for (const w of worlds) w.cleanup();
});

const old = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, `old ${i}`]));
const fresh = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, `new ${i}`]));
const hashes = (files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha256Hex(v)]));

async function until(fn: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(20);
  }
}

pdescribe("plan: the verdicts", () => {
  test("new, same, changed, type-conflict, nested-repo, and a link", async () => {
    const w = world({ files: { "same.txt": "s", "changed.txt": "old", "dir/inner.txt": "i", "repo/.git/config": "x", "repo/a.txt": "a" } });
    w.link("lnk", "same.txt");
    const c = w.client();
    const p = await c.plan({ "same.txt": "s", "changed.txt": "new", "brand-new.txt": "b", dir: "now a file", "repo/a.txt": "a2", lnk: { link: "same.txt" }, "newlnk": { link: "x" } });
    expect(p.status).toBe("planned");
    const by = Object.fromEntries(p.body!.verdicts.map(([i, v, sha]: [number, string, string | null]) => [c.last!.plan.entries[i]!.path, [v, sha]]));
    expect(by["same.txt"]).toEqual(["same", sha256Hex("s")]);
    expect(by["changed.txt"]).toEqual(["changed", sha256Hex("old")]);
    expect(by["brand-new.txt"]).toEqual(["new", null]);
    expect(by["dir"][0]).toBe("type-conflict");
    expect(by["repo/a.txt"][0]).toBe("nested-repo");
    expect(by["lnk"][0]).toBe("same");
    expect(by["newlnk"][0]).toBe("new");
    expect(p.body!.dest).toEqual({ kind: "dir" });
  });

  test("invalid: .prime-push in any case, a path through a link, a link where a dest is; dest kind file and null", async () => {
    const w = world({ files: { "real/x": "x", afile: "f" } });
    w.link("jump", "real");
    const c = w.client();
    const p = await c.plan({ ".PRIME-push/x": "1", ".prime-push": "2", "jump/y": "3", "ok.txt": "4" });
    const v = Object.fromEntries(p.body!.verdicts.map(([i, x]: [number, string]) => [c.last!.plan.entries[i]!.path, x]));
    expect(v).toEqual({ ".PRIME-push/x": "invalid", ".prime-push": "invalid", "jump/y": "invalid", "ok.txt": "new" });
    const onLink = world({ files: {} });
    onLink.link("jump", "/tmp");
    const r = await onLink.client().plan({ "a.txt": "a" }, { dest: "jump" });
    // a link as the destination is not a directory: nothing under it is writable
    expect(r.body!.dest).toEqual({ kind: "file" });
    expect(r.body!.verdicts[0][1]).toBe("invalid");
    const kinds = world({ files: { afile: "f" } });
    expect((await kinds.client().plan({ "a.txt": "a" }, { dest: "afile" })).body!.dest).toEqual({ kind: "file" });
    expect((await world().client().plan({ "a.txt": "a" }, { dest: "nothing/here" })).body!.dest).toEqual({ kind: null });
  });

  test("on a file system that folds case, entries that are one name are invalid, and so is a path whose existing name has other letters", async () => {
    const w = world({ files: { "Readme.md": "r" }, foldsCase: true });
    const c = w.client();
    const p = await c.plan({ "A.txt": "1", "a.txt": "2", "README.md": "3", "other.txt": "4" });
    const v = Object.fromEntries(p.body!.verdicts.map(([i, x]: [number, string]) => [c.last!.plan.entries[i]!.path, x]));
    expect(v["A.txt"]).toBe("invalid");
    expect(v["a.txt"]).toBe("invalid");
    expect(v["other.txt"]).toBe("new");
    // README.md meets Readme.md only where the file system folds case (macOS); elsewhere it is simply new
    expect(["invalid", "new"]).toContain(v["README.md"]);
    if (w.exists("README.md")) expect(v["README.md"]).toBe("invalid");
    // the same entries do not collide on a file system that does not fold
    const plain = world({ foldsCase: false });
    const pc = plain.client();
    const pp = await pc.plan({ "A.txt": "1", "a.txt": "2" });
    expect(pp.body!.verdicts.map((x: [number, string]) => x[1])).toEqual(["new", "new"]);
  });

  test("a destination file larger than fileBytes is limits and is not hashed", async () => {
    const w = world();
    const big = w.abs("big.bin");
    writeFileSync(big, "");
    truncateSync(big, LIMITS.fileBytes + 1);
    const c = w.client();
    const started = Date.now();
    const p = await c.plan({ "big.bin": "small now", "t.txt": "t" });
    expect(p.body!.verdicts[0]).toEqual([0, "limits", null]);
    expect(Date.now() - started).toBeLessThan(5000);
    // without force the caller refuses; with it the manifest says ifMatch null and the device writes
    const f = world();
    writeFileSync(f.abs("big.bin"), "");
    truncateSync(f.abs("big.bin"), LIMITS.fileBytes + 1);
    const fc = f.client();
    await fc.plan({ "big.bin": "small now" }, { force: true });
    expect((await fc.applyPlanned()).status).toBe("applied");
    expect(f.read("big.bin")).toBe("small now");
    // and without force the device refuses to write over a file it could not compare
    const g = world();
    writeFileSync(g.abs("big.bin"), "");
    truncateSync(g.abs("big.bin"), LIMITS.fileBytes + 1);
    const gc = g.client();
    await gc.plan({ "big.bin": "small now" });
    const m = gc.buildManifest({ mutate: (x) => (x.entries[0]!.ifMatch = sha256Hex("guess")) });
    await gc.upload(m.objects);
    expect((await gc.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("conflict");
    expect(statSync(g.abs("big.bin")).size).toBe(LIMITS.fileBytes + 1);
  });

  test("a plan answer over 8 MiB is limits with the reason, not an unsealable answer", async () => {
    const w = world();
    const name = (i: number): string => String(i).padStart(5, "0") + "x".repeat(245);
    for (let d = 0; d < 20; d++) {
      const dir = join(w.root, "d".repeat(250).slice(0, 248) + String(d).padStart(2, "0"));
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 1000; i++) writeFileSync(join(dir, name(d * 1000 + i)), "");
    }
    const c = w.client();
    const p = await c.plan({ "keep.txt": "k" }, { delete: true });
    expect(p).toMatchObject({ status: "refused", code: "limits" });
    expect(p.body!.reason).toContain("push a narrower dest");
  }, 60_000);

  test("more delete candidates than a push can name is limits", async () => {
    const w = world();
    mkdirSync(w.abs("many"), { recursive: true });
    for (let i = 0; i < LIMITS.entries + 1; i++) writeFileSync(join(w.root, "many", String(i)), "");
    const p = await w.client().plan({ "keep.txt": "k" }, { delete: true });
    expect(p).toMatchObject({ status: "refused", code: "limits" });
  }, 60_000);
});

pdescribe("apply: the checks the worker makes", () => {
  test("free space at apply: less than twice the push's size is no-space, and nothing is written", async () => {
    const w = world({ files: { "a.txt": "old" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_FREE: "10" }) });
    const c = w.client();
    await c.plan({ "a.txt": "new content" });
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "refused", code: "no-space" });
    expect(w.read("a.txt")).toBe("old");
  });

  test("staging on another file system than the work tree is staging-cross-fs", async () => {
    const w = world({ files: { "a.txt": "old" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_CROSSFS: "1" }) });
    const c = w.client();
    await c.plan({ "a.txt": "new" });
    expect(await c.applyPlanned()).toMatchObject({ status: "refused", code: "staging-cross-fs" });
    expect(w.read("a.txt")).toBe("old");
  });

  test("entries that are one name on a file system that folds case are invalid-path at apply, whatever the plan said", async () => {
    const w = world({ foldsCase: true });
    const c = w.client();
    await c.plan({ "A.txt": "1", "b.txt": "2" });
    const m = c.buildManifest({
      mutate: (x) => {
        x.entries.push({ ...x.entries[0]!, path: "a.txt", parts: x.entries[0]!.parts });
        x.entries.sort((p, q) => Buffer.compare(Buffer.from(p.path), Buffer.from(q.path)));
        x.rootHash = require("../src/push/format.ts").computeRootHash(x);
      },
    });
    await c.upload(m.objects);
    const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(r).toMatchObject({ status: "refused", code: "invalid-path" });
    expect(w.tree()).toEqual({});
  });

  test("an entry in .prime-push, or in a nested repository, is invalid-path", async () => {
    const w = world({ files: { "repo/.git/config": "x" } });
    const c = w.client();
    await c.plan({ "ok.txt": "ok" });
    const m = c.buildManifest({ mutate: (x) => (x.entries[0]!.path = "repo/new.txt") });
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    const v = world();
    const vc = v.client();
    await vc.plan({ "ok.txt": "ok" });
    const m2 = vc.buildManifest({ mutate: (x) => (x.entries[0]!.path = ".Prime-Push/new.txt") });
    await vc.upload(m2.objects);
    expect((await vc.call("apply", { doc: { inline: m2.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    expect(v.tree()).toEqual({});
    expect(readdirSync(gitDirOf(v.root))).not.toContain("new.txt");
  });
});

pdescribe("idempotency", () => {
  const slow = (ms = 200): Record<string, string | undefined> => testEnv({ PRIME_DEVICE_PUSH_TEST_SLOW_MS: String(ms) });

  test("apply twice runs once; apply after done answers the recorded result, from the same manifest or another, and never runs again", async () => {
    const w = world({ files: old(5), env: slow(150) });
    const c = w.client();
    await c.plan(fresh(5));
    const m = c.buildManifest();
    await c.upload(m.objects);
    const doc = { inline: m.envelope.toString("base64url") };
    const first = await c.call("apply", { doc, waitMs: 0 });
    expect(first.status).toBe("running");
    const second = await c.call("apply", { doc, waitMs: 0 });
    expect(second.status).toBe("running");
    const done = await c.call("apply", { doc, waitMs: 30_000 });
    expect(done.status).toBe("applied");
    expect(w.tree()).toEqual(hashes(fresh(5)));
    // another manifest for the same push, after done: the recorded result, and the tree is not touched again
    w.write("f0.txt", "later work");
    const other = c.buildManifest({ mutate: (x) => (x.nonce = "B".repeat(22)) });
    const again = await c.call("apply", { doc: { inline: other.envelope.toString("base64url") }, waitMs: 0 });
    expect(again.status).toBe("applied");
    expect(again.body!.rootHash).toBe(done.body!.rootHash);
    expect(w.read("f0.txt")).toBe("later work");
  });

  test("abort while it is applying is running, never a partial abort; after done it is applied (too late) with the recorded result", async () => {
    const w = world({ files: old(5), env: slow(150) });
    const c = w.client();
    await c.plan(fresh(5));
    const m = c.buildManifest();
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 })).status).toBe("running");
    const ab = await c.call("abort");
    expect(ab.status).toBe("running");
    await settleStatus(c, "applied");
    const late = await c.call("abort");
    expect(late.status).toBe("applied");
    expect(late.body!.files.written).toBe(5);
    expect(w.tree()).toEqual(hashes(fresh(5)));
  });

  test("abort of an open or planned push purges its staging, the plaintext among it; apply and put after it are unknown-push", async () => {
    const w = world();
    const c = w.client();
    await c.plan({ "a.txt": "a" });
    const m = c.buildManifest();
    await c.upload(m.objects);
    const dir = pushDirOf(w.root, c.pushId);
    expect(existsSync(join(dir, "plan.bin"))).toBe(true);
    expect((await c.call("abort")).status).toBe("aborted");
    expect(readdirSync(dir).sort()).toEqual(["plan-answer.json".replace("plan-answer.json", "state.json")]);
    expect((await c.call("abort")).status).toBe("aborted");
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") } })).code).toBe("unknown-push");
    expect(w.tree()).toEqual({});
  });

  test("status after done is answered from the kept state with the owner check; after the prune it is unknown-push", async () => {
    const w = world();
    const c = w.client();
    expect((await c.push({ "a.txt": "a" })).status).toBe("applied");
    expect((await c.call("status")).status).toBe("applied");
    const other = loadOrCreateCallerKey(join(w.dir, "o.pem"));
    expect((await c.call("status", {}, { keyId: other.keyId })).rpc?.code).toBe(-32001);
    age(w, c.pushId, 48);
    const w2 = world({ files: {} });
    void w2;
    const report = await w.push.recover();
    expect(report?.pruned).toEqual([c.pushId]);
    w.start();
    await until(() => w.push.recoveryDone);
    expect((await c.call("status")).code).toBe("unknown-push");
    expect(w.tree()).toEqual({ "a.txt": sha256Hex("a") });
  });

  test("abort of a push whose journal is not at its end and has no child reruns recovery, then says what became of it", async () => {
    const w = world({ files: { "a.txt": "keep" } });
    const c = w.client();
    await c.hello();
    // what a killed apply leaves: a `writing` journal and a state that says applying
    w.push.close();
    const state = JSON.parse(readFileSync(stateFileOf(w.root, c.pushId), "utf8"));
    writeJson(stateFileOf(w.root, c.pushId), { ...state, phase: "applying", jobAt: Date.now() });
    writeJournal(gitDirOf(w.root), craftJournal(c.pushId, "writing"));
    w.start({ noAutoRecover: true });
    const r = await c.call("abort", { waitMs: 0 });
    expect(r).toMatchObject({ status: "rolled-back", code: "interrupted" });
    expect(readJournal(gitDirOf(w.root), c.pushId)?.phase).toBe("rolled-back");
    expect(w.read("a.txt")).toBe("keep");
  });
});

pdescribe("a status poll never sees a phase go backwards, and recovery never rolls back a live apply", () => {
  test("polling status while the child finishes: running… then applied, never back", async () => {
    const w = world({ files: old(6), env: testEnv({ PRIME_DEVICE_PUSH_TEST_SLOW_MS: "120" }) });
    const c = w.client();
    await c.plan(fresh(6));
    const m = c.buildManifest();
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 })).status).toBe("running");
    const seen: string[] = [];
    const polls = Array.from({ length: 4 }, async () => {
      while (seen[seen.length - 1] !== "applied") {
        const r = await c.call("status", { waitMs: 0 });
        seen.push(r.status!);
        await sleep(5);
      }
    });
    await Promise.all(polls);
    const first = seen.indexOf("applied");
    expect(first).toBeGreaterThan(0);
    expect(seen.slice(first).every((s) => s === "applied")).toBe(true);
    expect(seen.slice(0, first).every((s) => s === "running")).toBe(true);
  });

  test("a recovery started during a live apply waits for the root lock and never rolls it back", async () => {
    const w = world({ files: old(6), env: testEnv({ PRIME_DEVICE_PUSH_TEST_SLOW_MS: "200" }) });
    const c = w.client();
    await c.plan(fresh(6));
    const m = c.buildManifest();
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 })).status).toBe("running");
    await until(() => readJournal(gitDirOf(w.root), c.pushId)?.phase === "writing");
    const recovering = w.push.recover();
    let settled = false;
    void recovering.then(() => (settled = true));
    await sleep(300);
    expect(settled).toBe(false);
    expect(readJournal(gitDirOf(w.root), c.pushId)?.phase).toBe("writing");
    const report = await recovering;
    expect(report?.recovered).toEqual([]);
    expect((await c.call("status", { waitMs: 5000 })).status).toBe("applied");
    expect(w.tree()).toEqual(hashes(fresh(6)));
  });
});

pdescribe("faults", () => {
  test("a worker killed after k of n renames: after recovery every file is the old one, for each k from 1 to n-1", async () => {
    const n = 5;
    for (let k = 1; k < n; k++) {
      const w = world({ files: { ...old(n), "gone.txt": "g" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_DIE_AFTER: String(k) }) });
      const c = w.client();
      await c.plan({ ...fresh(n - 1), "added.txt": "a" }, { delete: true });
      const r = await c.applyPlanned();
      expect(r).toMatchObject({ status: "rolled-back", code: "interrupted" });
      expect(w.tree()).toEqual(hashes({ ...old(n), "gone.txt": "g" }));
      expect(readJournal(gitDirOf(w.root), c.pushId)?.phase).toBe("rolled-back");
      expect(existsSync(lockPathOf(w.root))).toBe(false);
    }
  });

  test("killed after the journal says written: recovery finishes the push, and the result is applied", async () => {
    const w = world({ files: { ...old(3), "gone/x.txt": "g" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_DIE_AT: "written" }) });
    const c = w.client();
    await c.plan(fresh(3), { delete: true });
    const r = await c.applyPlanned();
    expect(r.status).toBe("applied");
    expect(w.tree()).toEqual(hashes(fresh(3)));
    expect(w.exists("gone")).toBe(false);
    expect(readJournal(gitDirOf(w.root), c.pushId)?.phase).toBe("published");
  });

  test("code-mcp restarted over a journal that is not at its end: start-up recovery puts it back, and calls are busy until it has", async () => {
    const w = world({ files: old(4), env: testEnv({ PRIME_DEVICE_PUSH_TEST_DIE_AFTER: "2" }) });
    const c = w.client();
    await c.plan(fresh(4));
    w.push.close();
    // the apply is started by hand so that no instance recovers it
    const m = c.buildManifest();
    await c.upload(m.objects);
    const dead = w.start({ noAutoRecover: true });
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 })).status).toBe("running");
    await until(() => readJournal(gitDirOf(w.root), c.pushId)?.phase === "writing");
    await sleep(300);
    dead.close();
    const restarted = w.start();
    expect(restarted.recoveryDone).toBe(false);
    await until(() => restarted.recoveryDone);
    expect(w.tree()).toEqual(hashes(old(4)));
    const s = await c.call("status");
    expect(s).toMatchObject({ status: "rolled-back", code: "interrupted" });
  });

  test("the child's own deadline rolls back from its journal, writes timeout, and releases the lock", async () => {
    const w = world({ files: old(5), env: testEnv({ PRIME_DEVICE_PUSH_TEST_DEADLINE_MS: "700", PRIME_DEVICE_PUSH_TEST_SLOW_MS: "300" }) });
    const c = w.client();
    await c.plan(fresh(5));
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "rolled-back", code: "timeout" });
    expect(w.tree()).toEqual(hashes(old(5)));
    expect(existsSync(lockPathOf(w.root))).toBe(false);
    expect(readJournal(gitDirOf(w.root), c.pushId)?.phase).toBe("rolled-back");
    expect(JSON.parse(readFileSync(resultFileOf(w.root, c.pushId), "utf8"))).toMatchObject({ phase: "rolled-back", code: "timeout" });
  });
});

pdescribe("the root lock", () => {
  /** A process that holds the root lock until it is told to let go (a line on its stdin). */
  async function holder(root: string): Promise<{ release: () => Promise<void> }> {
    const script = `import { withDirLockSync } from ${JSON.stringify(join(process.cwd(), "src/dir-lock.ts"))};
      import { lockPathOf, ensureGitDir } from ${JSON.stringify(join(process.cwd(), "src/device-push-worker.ts"))};
      ensureGitDir(${JSON.stringify(root)});
      withDirLockSync(lockPathOf(${JSON.stringify(root)}), () => { console.log("held"); require("node:fs").readSync(0, Buffer.alloc(1)); }, { waitMs: 1000 });`;
    const proc = Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("held");
    return {
      release: async () => {
        (proc.stdin as { write(t: string): void; end(): void }).write("x");
        (proc.stdin as { end(): void }).end();
        await proc.exited;
      },
    };
  }

  test("a lock a live process holds is waited for and then answered busy (retryable), never broken, for the plan and the apply; when it lets go the push goes on", async () => {
    const w = world({ files: { "a.txt": "old" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_LOCK_WAIT_MS: "500" }) });
    const c = w.client();
    await c.hello();
    const held = await holder(w.root);
    const p = await c.plan({ "a.txt": "new" });
    expect(p).toMatchObject({ status: "refused", code: "busy" });
    expect(p.body!.retryAfterMs).toBeGreaterThan(0);
    expect(existsSync(lockPathOf(w.root))).toBe(true);
    await held.release();
    const again = await c.plan({ "a.txt": "new" });
    expect(again.status).toBe("planned");
    const held2 = await holder(w.root);
    const a = await c.applyPlanned();
    expect(a).toMatchObject({ status: "refused", code: "busy" });
    expect(w.read("a.txt")).toBe("old");
    expect(existsSync(lockPathOf(w.root))).toBe(true);
    await held2.release();
    expect((await c.applyPlanned()).status).toBe("applied");
    expect(w.read("a.txt")).toBe("new");
  }, 60_000);
});

pdescribe("recovery and prune", () => {
  const craft = (w: World, phase: Journal["phase"], hours: number, { b = false } = {}): string => {
    const id = newPushId();
    mkdirSync(join(pushDirOf(w.root, id), "b"), { recursive: true });
    if (b) writeFileSync(join(pushDirOf(w.root, id), "b", "b0"), "the original");
    writeJournal(gitDirOf(w.root), craftJournal(id, phase));
    age(w, id, hours);
    return id;
  };

  test("prune: a published or rolled-back push is removed after a day, one with no journal after a day idle; anomaly (with its b/) is never removed", async () => {
    const w = world();
    ensureDirs(w);
    const published = craft(w, "published", 48);
    const rolled = craft(w, "rolled-back", 48);
    const young = craft(w, "published", 2);
    const anomaly = craft(w, "anomaly", 480, { b: true });
    const noJournalOld = newPushId();
    const noJournalNew = newPushId();
    for (const [id, hours] of [[noJournalOld, 48], [noJournalNew, 1]] as const) {
      mkdirSync(pushDirOf(w.root, id), { recursive: true });
      writeFileSync(stateFileOf(w.root, id), "{}");
      age(w, id, hours, false);
    }
    const report = await w.push.recover();
    expect(report?.pruned.sort()).toEqual([published, rolled, noJournalOld].sort());
    expect(existsSync(pushDirOf(w.root, young))).toBe(true);
    expect(existsSync(pushDirOf(w.root, noJournalNew))).toBe(true);
    expect(readFileSync(join(pushDirOf(w.root, anomaly), "b", "b0"), "utf8")).toBe("the original");
    expect(readJournal(gitDirOf(w.root), anomaly)?.phase).toBe("anomaly");
    expect(existsSync(join(gitDirOf(w.root), "push", published + ".journal"))).toBe(false);
  });

  test("recovery runs before the prune: a writing or written journal a day old is put back or finished, not pruned, and its files are kept", async () => {
    const w = world({ files: { "a.txt": "old" } });
    ensureDirs(w);
    const id = newPushId();
    // a `writing` journal whose one item was written: the backup holds the original
    mkdirSync(join(pushDirOf(w.root, id), "b"), { recursive: true });
    writeFileSync(join(pushDirOf(w.root, id), "b", "b0"), "old");
    const backupId = statSync(join(pushDirOf(w.root, id), "b", "b0"));
    rmSync(w.abs("a.txt"));
    w.write("a.txt", "new");
    const j = craftJournal(id, "writing");
    j.items.push({ rel: "a.txt", kind: "f", newSha256: sha256Hex("new"), target: null, mode: 0o644, backup: "b0", staged: "0", old: { dev: Number(backupId.dev), ino: Number(backupId.ino) }, oldSha256: sha256Hex("old"), stagedId: null });
    writeJournal(gitDirOf(w.root), j);
    age(w, id, 48);
    const written = craft(w, "written", 48);
    const report = await w.push.recover();
    expect(report?.recovered.sort((a, b) => a.pushId.localeCompare(b.pushId))).toEqual(([{ pushId: id, outcome: "rolled-back" }, { pushId: written, outcome: "done" }] as const).slice().sort((a, b) => a.pushId.localeCompare(b.pushId)).map((x) => ({ ...x })));
    expect(w.read("a.txt")).toBe("old");
    expect(readJournal(gitDirOf(w.root), id)?.phase).toBe("rolled-back");
    expect(readJournal(gitDirOf(w.root), written)?.phase).toBe("published");
    expect(report?.pruned).toEqual([]);
  });

  test("hello and status list what is unfinished, with where the originals are; abort of an anomaly says anomaly with the backups", async () => {
    const w = world();
    ensureDirs(w);
    const id = newPushId();
    mkdirSync(join(pushDirOf(w.root, id), "b"), { recursive: true });
    writeJournal(gitDirOf(w.root), { ...craftJournal(id, "anomaly"), note: "a parent was replaced" });
    const c = w.client();
    const h = await c.hello();
    expect(h.body!.unfinished).toEqual([{ pushId: id, phase: "anomaly", backups: `${PUSH_DIR}/push/${id}/b`, items: 0 }]);
    expect((await c.call("abort")).status).toBe("aborted");
    // the push that hit it
    const victim = w.client();
    await victim.hello();
    w.push.close();
    const vs = JSON.parse(readFileSync(stateFileOf(w.root, victim.pushId), "utf8"));
    writeJson(stateFileOf(w.root, victim.pushId), { ...vs, phase: "applying", jobAt: Date.now() });
    writeJournal(gitDirOf(w.root), { ...craftJournal(victim.pushId, "anomaly"), note: "x" });
    w.start({ noAutoRecover: true });
    const st = await victim.call("status");
    expect(st).toMatchObject({ status: "refused", code: "host-write-anomaly" });
    expect(st.body!.backups).toBe(`${PUSH_DIR}/push/${victim.pushId}/b`);
    const ab = await victim.call("abort");
    expect(ab).toMatchObject({ status: "anomaly", code: "host-write-anomaly" });
    expect(effectivePhase(w.root, JSON.parse(readFileSync(stateFileOf(w.root, victim.pushId), "utf8"))).phase).toBe("anomaly");
  });
});

pdescribe("the event loop stays free", () => {
  test("while the child scans and applies on a slow file system, this process's timers are never late by more than 2 s (and in fact by far less)", async () => {
    const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`d${i % 10}/f${i}.txt`, `old ${i}`]));
    const w = world({ files, env: testEnv({ PRIME_DEVICE_PUSH_TEST_SLOW_MS: "250" }) });
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 20);
      last = now;
    }, 20);
    try {
      const c = w.client();
      // 300 files are scanned (a blocked scan); 8 of them differ (a slow write of 8 items)
      const next = Object.fromEntries(Object.entries(files).map(([k, v], i) => [k, i < 8 ? v.replace("old", "new") : v]));
      const started = Date.now();
      const p = await c.plan(next, { delete: true, waitMs: 0 });
      expect(p.status).toBe("running");
      await settleStatus(c, "planned");
      c.adopt(await c.call("status"));
      const scan = Date.now() - started;
      const r = await c.applyPlanned({ waitMs: 0 });
      expect(r.status).toBe("running");
      await settleStatus(c, "applied", 60_000);
      // the child was busy (blocked on its slow file system) for seconds, and this loop was not
      expect(Date.now() - started).toBeGreaterThan(scan);
      expect(scan).toBeGreaterThan(1000);
    } finally {
      clearInterval(timer);
    }
    expect(worst).toBeLessThan(500);
  }, 120_000);
});

pdescribe("an unexpected error crosses the gateway only sealed", () => {
  test("a worker that dies with a path in its message gives a sealed internal that says no path; the device log has it", async () => {
    const w = world({ workerCmd: [process.execPath, "-e", "console.error('ENOENT: no such file /root/work/secret-dir/file'); process.exit(1)"] });
    const c = w.client();
    const p = await c.plan({ "a.txt": "a" });
    expect(p).toMatchObject({ status: "refused", code: "internal" });
    expect(JSON.stringify(p.raw)).not.toContain("secret-dir");
    expect(JSON.stringify(p.body)).not.toContain("secret-dir");
    expect(w.logs.join("\n")).toContain("secret-dir");
  });

  test("an ENOENT in code-mcp itself is a sealed internal: the path is in the sealed body and the log, never in the clear", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    rmSync(pushDirOf(w.root, c.pushId), { recursive: true });
    const r = await c.plan({ "a.txt": "a" });
    expect(r).toMatchObject({ status: "refused", code: "internal" });
    expect(String(r.body!.detail)).toContain("ENOENT");
    expect(JSON.stringify(r.raw)).not.toContain(w.dir);
    expect(JSON.stringify(r.raw)).not.toContain("ENOENT");
  });
});

// ---- helpers -------------------------------------------------------------------------------------------------------------------------------

function craftJournal(pushId: string, phase: Journal["phase"]): Journal {
  return { v: 1, pushId, phase, exp: Date.now() + 3_600_000, root: "0".repeat(32), publisher: "", builtOn: 0, docs: [], items: [], startedAt: Date.now() };
}

function ensureDirs(w: World): void {
  mkdirSync(join(gitDirOf(w.root), "push"), { recursive: true });
}

/** Make a push's files `hours` old. */
function age(w: World, id: string, hours: number, journal = true): void {
  const t = new Date(Date.now() - hours * 3_600_000);
  for (const f of [join(gitDirOf(w.root), "push", id + ".journal"), stateFileOf(w.root, id), pushDirOf(w.root, id)]) {
    if (!journal && f.endsWith(".journal")) continue;
    try {
      utimesSync(f, t, t);
    } catch {
      // not there
    }
  }
}

async function settleStatus(c: ReturnType<World["client"]>, status: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await c.call("status", { waitMs: 500 });
    if (r.status === status) return;
    if (Date.now() > end) throw new Error(`still ${r.status} ${r.code}`);
  }
}
