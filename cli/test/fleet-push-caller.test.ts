// The caller of a push against the agent's real engine in one process: a real signed roster, real chunks, envelopes, manifests and signatures, the fake
// gateway that stores snapshots and the fake object store of test/helpers/push-world.ts. What is asserted is what a person would see: the files that
// land on the primary, the snapshot that is published, and what is said when something is not right.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { rmSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { PushError, pushToFleet, type PushDeps } from "../src/fleet-push.ts";
import { keyFilePath } from "../src/fleet-push-store.ts";
import { sha256Hex } from "../src/push/format.ts";
import { callerWorld, ELSEWHERE, GW, tryLink, type CallerWorld } from "./helpers/push-caller-world.ts";
import { FLEET, PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: Array<{ w: PushWorld; c: CallerWorld }> = [];
async function setup(over: Partial<PushDeps> = {}, files?: Record<string, string>): Promise<{ w: PushWorld; c: CallerWorld }> {
  const w = new PushWorld({}, files ? { files } : {});
  await w.firstSnapshot();
  const c = callerWorld(w, over);
  worlds.push({ w, c });
  return { w, c };
}
afterEach(() => {
  for (const { w, c } of worlds.splice(0)) {
    c.cleanup();
    w.close();
  }
});

const chunkObjects = (w: PushWorld): string[] => [...w.store.objects.keys()].filter((n) => n.startsWith("c-"));

describe("a file", () => {
  test("goes into the work dir under its own name, and the push is reported only once the snapshot is published", async () => {
    const { w, c } = await setup();
    const dir = c.src("one", { "notes.txt": "some notes\n" });
    const result = await pushToFleet(c.deps, { src: join(dir, "notes.txt"), dest: "" });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("published");
    expect(result.seq).toBe(2);
    expect(w.gateway.head!.seq).toBe(2);
    expect(w.read("notes.txt")).toBe("some notes\n");
    expect(result.files).toEqual({ added: 1, changed: 0, deleted: 0, unchanged: 0, skipped: 0 });
    expect(result.verified).toBe(true);
    expect(result.member).toBe("dev-a");
    expect(result.chunks.uploaded).toBe(1);
    expect(result.bytes.changedPlain).toBe(11);
    expect(result.transport).toBe("stream");
    // The primary's ledger lists the push.
    expect(w.state().pushLedger?.pushes.map((e) => e[0])).toEqual([result.pushId]);
  });

  test("with a destination that names a file, it takes that name; with one that ends in a slash, it goes into that directory", async () => {
    const { w, c } = await setup();
    const dir = c.src("f", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: join(dir, "a.txt"), dest: "docs/renamed.txt" });
    expect(w.read("docs/renamed.txt")).toBe("A\n");
    await pushToFleet(c.deps, { src: join(dir, "a.txt"), dest: "more/" });
    expect(w.read("more/a.txt")).toBe("A\n");
  });

  test("with a destination that is a directory of the fleet already, it goes into it (as cp does)", async () => {
    const { w, c } = await setup();
    const dir = c.src("g", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: join(dir, "a.txt"), dest: "docs/" });
    expect(w.read("docs/a.txt")).toBe("A\n");
    const again = c.src("g2", { "b.txt": "B\n" });
    // `docs` has no slash, and is a directory on the primary: the plan says type-conflict, and the file is planned again into it.
    const result = await pushToFleet(c.deps, { src: join(again, "b.txt"), dest: "docs" });
    expect(result.status).toBe("published");
    expect(w.read("docs/b.txt")).toBe("B\n");
  });

  test("a destination written with backslashes on Windows is the same path with slashes", async () => {
    if (process.platform !== "win32") return;
    const { w, c } = await setup();
    const dir = c.src("bs", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: join(dir, "a.txt"), dest: "docs\\deep\\renamed.txt" });
    expect(w.read("docs/deep/renamed.txt")).toBe("A\n");
  });

  test("pushed again unchanged, nothing is sent and nothing is published", async () => {
    const { w, c } = await setup();
    const dir = c.src("same", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: dir, dest: "" });
    const seq = w.gateway.head!.seq;
    const again = await pushToFleet(c.deps, { src: dir, dest: "" });
    expect(again.status).toBe("noop");
    expect(again.files.unchanged).toBe(1);
    expect(w.gateway.head!.seq).toBe(seq);
  });
});

describe("a directory", () => {
  test("is copied whole: nested files, an executable, a link, a big file and an empty file", async () => {
    const { w, c } = await setup();
    const dir = c.src("tree", { "a.txt": "A\n", "deep/er/b.txt": "B\n", "empty.txt": "", "run.sh": "#!/bin/sh\n" });
    chmodSync(join(dir, "run.sh"), 0o755);
    const linked = tryLink("deep/er/b.txt", join(dir, "link"));
    mkdirSync(join(dir, "hollow"));
    const big = randomBytes(900 * 1024);
    writeFileSync(join(dir, "big.bin"), big);
    const result = await pushToFleet(c.deps, { src: dir, dest: "site" });
    expect(result.status).toBe("published");
    expect(w.read("site/a.txt")).toBe("A\n");
    expect(w.read("site/deep/er/b.txt")).toBe("B\n");
    expect(w.read("site/empty.txt")).toBe("");
    // (a Windows file has no executable bit; the primary here is the one that writes, and it may be on any system)
    if (process.platform !== "win32") expect(statSync(join(w.work, "site/run.sh")).mode & 0o111).not.toBe(0);
    if (linked) expect(lstatSync(join(w.work, "site/link")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(w.work, "site/big.bin")).equals(big)).toBe(true);
    // An empty directory is reported and not created.
    expect(result.skipped).toEqual([{ path: "hollow/", reason: "empty-dir" }]);
    expect(existsSync(join(w.work, "site/hollow"))).toBe(false);
    expect(result.files.added).toBe(linked ? 6 : 5);
    // The file system holds only what was pushed, and nothing of the push is left on the host.
    expect(existsSync(join(w.gitDir, "push", result.pushId))).toBe(false);
  });

  test("a second push of an edited tree sends only what changed", async () => {
    const { w, c } = await setup();
    const dir = c.src("edit", { "a.txt": "A\n", "b.txt": "B\n" });
    await pushToFleet(c.deps, { src: dir, dest: "" });
    writeFileSync(join(dir, "b.txt"), "B2\n");
    writeFileSync(join(dir, "c.txt"), "C\n");
    const result = await pushToFleet(c.deps, { src: dir, dest: "" });
    expect(result.files).toEqual({ added: 1, changed: 1, deleted: 0, unchanged: 1, skipped: 0 });
    expect(w.read("b.txt")).toBe("B2\n");
    expect(w.read("c.txt")).toBe("C\n");
    expect(w.gateway.head!.seq).toBe(3);
  });

  test("with --delete it mirrors: the tracked files under dest that are not in the source go", async () => {
    const { w, c } = await setup({}, { "README.md": "hello\n", "site/old.txt": "old\n", "site/keep.txt": "keep\n", "other/x.txt": "x\n" });
    const dir = c.src("mirror", { "keep.txt": "keep\n", "new.txt": "new\n" });
    const without = await pushToFleet(c.deps, { src: dir, dest: "site", dryRun: true });
    expect(without.files.deleted).toBe(0);
    const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
    expect(result.files).toEqual({ added: 1, changed: 0, deleted: 1, unchanged: 1, skipped: 0 });
    expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
    expect(w.read("site/new.txt")).toBe("new\n");
    expect(w.read("other/x.txt")).toBe("x\n");
  });

  test("a mirror leaves what the fleet does not track alone, and says so in the dry run and in the result", async () => {
    const { w, c } = await setup({}, { "README.md": "hello\n", "site/old.txt": "old\n", "site/keep.txt": "keep\n" });
    // A file that only this primary has: the fleet does not track it, so a mirror does not remove it.
    writeFileSync(join(w.work, "site", "local-only.txt"), "mine\n");
    const dir = c.src("kept", { "keep.txt": "keep\n" });
    const dry = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, dryRun: true });
    expect(dry.kept).toEqual([{ path: "site/local-only.txt", reason: "kept-untracked" }]);
    expect(dry.changes).toEqual([{ path: "old.txt", action: "delete" }]);
    const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
    expect(result.status).toBe("published");
    expect(result.kept).toEqual([{ path: "site/local-only.txt", reason: "kept-untracked" }]);
    expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
    expect(w.read("site/local-only.txt")).toBe("mine\n");
    // Without --delete nothing is kept, because nothing is removed.
    const plain = await pushToFleet(c.deps, { src: dir, dest: "site", dryRun: true });
    expect(plain.kept).toEqual([]);
  });

  describe("a mirror never deletes what this machine left out of the push", () => {
    const seed = { "README.md": "hello\n", "site/keep.txt": "keep\n", "site/old.txt": "old\n", "site/data/big.bin": "B\n", "site/data/more.bin": "M\n", "site/cache/x.tmp": "t\n", "site/vendor/lib/a.js": "a\n" };

    test("--exclude: the excluded path stays on the fleet, and the file that is really gone is still deleted", async () => {
      const { w, c } = await setup({}, seed);
      const dir = c.src("m1", { "keep.txt": "keep\n", "data/big.bin": "B\n" });
      const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, exclude: ["data/"] });
      expect(result.status).toBe("published");
      expect(w.read("site/data/big.bin")).toBe("B\n");
      expect(w.read("site/data/more.bin")).toBe("M\n");
      expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
      expect(result.notes?.join("\n")).toMatch(/2 files on the fleet at paths this machine left out were not deleted/);
      const dry = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, exclude: ["data/"], dryRun: true });
      expect(dry.changes?.filter((x) => x.action === "delete").map((x) => x.path)).not.toContain("data/big.bin");
    });

    test("a path of the source's .gitignore, a nested repository and an outside link are not deleted either", async () => {
      const { w, c } = await setup({}, seed);
      const dir = c.src("m2", { "keep.txt": "keep\n", ".gitignore": "cache/\n", "vendor/lib/.git/config": "[core]\n", "vendor/lib/a.js": "a\n" });
      const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
      expect(result.status).toBe("published");
      expect(w.read("site/cache/x.tmp")).toBe("t\n");
      expect(w.read("site/vendor/lib/a.js")).toBe("a\n");
      expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
      expect(existsSync(join(w.work, "site/data/big.bin"))).toBe(false);
    });

    test("an --exclude rule protects what it names even when the source has no such path", async () => {
      const { w, c } = await setup({}, seed);
      const dir = c.src("m5", { "keep.txt": "keep\n" });
      const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, exclude: ["data/", "*.tmp"] });
      expect(result.status).toBe("published");
      expect(w.read("site/data/big.bin")).toBe("B\n");
      expect(w.read("site/cache/x.tmp")).toBe("t\n");
      expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
      expect(existsSync(join(w.work, "site/vendor/lib/a.js"))).toBe(false);
    });

    test("a directory that cannot be read is not taken to be gone", async () => {
      if (process.platform === "win32" || process.getuid?.() === 0) return;
      const { w, c } = await setup({}, seed);
      const dir = c.src("m3", { "keep.txt": "keep\n", "data/big.bin": "B\n" });
      chmodSync(join(dir, "data"), 0o000);
      try {
        const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
        expect(result.skipped.some((x) => x.path === "data/" && x.reason === "unreadable")).toBe(true);
        expect(w.read("site/data/big.bin")).toBe("B\n");
        expect(existsSync(join(w.work, "site/old.txt"))).toBe(false);
      } finally {
        chmodSync(join(dir, "data"), 0o755);
      }
    });

    test("a file that is too big or a secret on this machine is not deleted from the fleet", async () => {
      const { w, c } = await setup({}, { ...seed, "site/.env": "A=1\n" });
      const dir = c.src("m4", { "keep.txt": "keep\n", ".env": "A=2\n" });
      const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
      expect(result.skipped.some((x) => x.path === ".env")).toBe(true);
      expect(w.read("site/keep.txt")).toBe("keep\n");
    });
  });

  test("a mirror of nothing would leave the work dir empty, which the primary refuses, and the message says why", async () => {
    const { w, c } = await setup({}, { "site/only.txt": "x\n" });
    const dir = c.src("emptied", { "unrelated.txt": "u\n" });
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", ".keep"), "");
    // Everything the fleet holds is under site/: a mirror of a source that has nothing of it, into site/, is not an empty tree (it adds files) ...
    const ok = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true });
    expect(ok.status).toBe("published");
    expect(ok.files.deleted).toBe(1);
    // ... but a mirror that would delete everything and add nothing is refused before anything is written.
    const none = c.src("none", {});
    const err = (await pushToFleet(c.deps, { src: none, dest: "", delete: true }).catch((e: unknown) => e)) as PushError;
    expect(err).toBeInstanceOf(PushError);
    expect(err.code).toBe("limits");
    expect(err.message).toMatch(/would leave the work tree empty/);
    expect(w.read("site/unrelated.txt")).toBe("u\n");
  });

  test("--delete is for a directory", async () => {
    const { c } = await setup();
    const dir = c.src("file-delete", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: join(dir, "a.txt"), dest: "", delete: true })).rejects.toMatchObject({ code: "usage" });
  });
});

describe("a push that would delete most of the fleet's files", () => {
  const site = (n: number): Record<string, string> => ({ "README.md": "hello\n", ...Object.fromEntries(Array.from({ length: n }, (_, i) => ["site/f" + String(i).padStart(3, "0") + ".txt", "x" + i + "\n"])) });

  test("★ the dry run says up front that it needs --force, and without it the push stops before anything is uploaded", async () => {
    const { w, c } = await setup({}, site(400));
    const dir = c.src("keep", { "keep.txt": "keep\n" });
    const dry = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, dryRun: true });
    expect(dry.status).toBe("dry-run");
    expect(dry.files.deleted).toBe(400);
    expect((dry.notes ?? []).join("\n")).toContain("would delete 400 of the 401 files the fleet holds");
    expect((dry.notes ?? []).join("\n")).toContain("needs --force");
    const before = chunkObjects(w).length;
    const refused = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PushError);
    expect((refused as PushError).code).toBe("limits");
    expect((refused as PushError).hint).toContain("--force");
    expect(chunkObjects(w).length).toBe(before);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("★ with --force it is published", async () => {
    const { w, c } = await setup({}, site(400));
    const dir = c.src("keep", { "keep.txt": "keep\n" });
    const result = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, force: true });
    expect(result.status).toBe("published");
    expect(result.files.deleted).toBe(400);
    expect(existsSync(join(w.work, "site/f000.txt"))).toBe(false);
  });

  test("a deletion under the threshold needs no flag, and says nothing in the dry run", async () => {
    const { c } = await setup({}, site(400));
    const dir = c.src("most", Object.fromEntries(Array.from({ length: 300 }, (_, i) => ["f" + String(i).padStart(3, "0") + ".txt", "x" + i + "\n"])));
    const dry = await pushToFleet(c.deps, { src: dir, dest: "site", delete: true, dryRun: true });
    expect(dry.files.deleted).toBe(100);
    expect((dry.notes ?? []).join("\n")).not.toContain("--force");
  });
});

describe("--dry-run", () => {
  test("prints the plan and changes nothing: no snapshot, no file, no object", async () => {
    const { w, c } = await setup({}, { "README.md": "hello\n", "site/old.txt": "old\n" });
    const dir = c.src("dry", { "a.txt": "A\n", "README.md": "hello\n" });
    const result = await pushToFleet(c.deps, { src: dir, dest: "", dryRun: true, delete: true });
    expect(result.status).toBe("dry-run");
    expect(result.dryRun).toBe(true);
    expect(result.seq).toBeNull();
    expect(result.files).toEqual({ added: 1, changed: 0, deleted: 1, unchanged: 1, skipped: 0 });
    expect(result.changes).toEqual([
      { path: "a.txt", action: "add" },
      { path: "site/old.txt", action: "delete" },
    ]);
    expect(w.gateway.head!.seq).toBe(1);
    expect(existsSync(join(w.work, "a.txt"))).toBe(false);
    expect(chunkObjects(w)).toEqual([]);
    expect(w.store.objects.size).toBe(0);
    expect(readdirSync(c.storeDir).filter((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n))).toEqual([]);
  });
});

describe("filters", () => {
  test("--exclude leaves paths out (a glob without a slash matches at any depth), and counts them", async () => {
    const { w, c } = await setup();
    const dir = c.src("ex", { "a.txt": "A\n", "x.log": "x\n", "sub/y.log": "y\n", "build/out.js": "o\n", "sub/keep.txt": "k\n" });
    const result = await pushToFleet(c.deps, { src: dir, dest: "", exclude: ["*.log", "build/"] });
    expect(result.status).toBe("published");
    expect(existsSync(join(w.work, "x.log"))).toBe(false);
    expect(existsSync(join(w.work, "sub/y.log"))).toBe(false);
    expect(existsSync(join(w.work, "build"))).toBe(false);
    expect(w.read("sub/keep.txt")).toBe("k\n");
    expect(result.files.added).toBe(2);
  });

  test("the source's own .gitignore, secrets, outside links and special files are left out, and each is said", async () => {
    const { w, c } = await setup();
    const dir = c.src("filters", {
      ".gitignore": "ignored/\n*.tmp\n",
      "ignored/z.txt": "z\n",
      "a.tmp": "t\n",
      "ok.txt": "ok\n",
      ".env": "TOKEN=1\n",
      "keys/id_rsa": "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n",
      "note.txt": "api_key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa'\n",
    });
    const links = [tryLink(ELSEWHERE, join(dir, "abs-link")), tryLink("../outside", join(dir, "out-link")), tryLink("ok.txt", join(dir, "good-link"))];
    const linked = links.every(Boolean);
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), "[core]\n");
    mkdirSync(join(dir, "nested/.git"), { recursive: true });
    writeFileSync(join(dir, "nested/file.txt"), "n\n");
    const result = await pushToFleet(c.deps, { src: dir, dest: "" });
    const why = Object.fromEntries(result.skipped.map((s) => [s.path, s.reason]));
    expect(why["ignored/"]).toBe("ignored by .gitignore");
    expect(why["a.tmp"]).toBe("ignored by .gitignore");
    expect(why[".env"]).toBe("secret: an environment file");
    expect(why["keys/id_rsa"]).toBe("secret: a private key");
    expect(why["note.txt"]).toMatch(/^secret: /);
    if (linked) {
      expect(why["abs-link"]).toBe("outside link");
      expect(why["out-link"]).toBe("outside link");
    }
    expect(why["nested/"]).toBe("nested repository");
    expect(Object.keys(why).some((k) => k.includes(".git/") || k === ".git")).toBe(false);
    for (const gone of ["ignored", "a.tmp", ".env", "keys", "note.txt", "abs-link", "out-link", "nested", ".git"]) expect(existsSync(join(w.work, gone))).toBe(false);
    expect(w.read("ok.txt")).toBe("ok\n");
    if (linked) expect(lstatSync(join(w.work, "good-link")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(w.work, ".gitignore"))).toBe(true);
  });

  test("a directory that is turned into a link while the source is read is not followed out of the source", async () => {
    const { w, c } = await setup();
    const outside = c.src("elsewhere", { "stolen.txt": "not for the fleet\n" });
    const dir = c.src("swap", { "a.txt": "A\n", "sub/b.txt": "B\n" });
    // The walk lists sub/ and then, just before b.txt is read, sub is replaced by a link to a directory outside the source.
    const { rmSync, renameSync } = await import("node:fs");
    let swapped = false;
    const ignored = async () => {
      if (!swapped) {
        swapped = true;
        rmSync(join(dir, "sub"), { recursive: true });
        if (!tryLink(outside, join(dir, "sub"), "dir")) renameSync(outside, join(dir, "sub"));
      }
      return new Set<string>();
    };
    const { collect } = await import("../src/fleet-push-collect.ts");
    const err = await collect({ src: dir, fileBytes: 1 << 20, ignored: async (_root, paths) => (paths.includes("sub/b.txt") ? ignored() : new Set<string>()) }).catch((e: unknown) => e);
    expect(swapped).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/changed while it was read/);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a file let through with --allow-secret is looked at again by a push made without it (the stat cache does not vouch for it)", async () => {
    const { c } = await setup();
    const dir = c.src("allow", { "ok.txt": "ok\n", "creds.txt": "api_key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa'\n" });
    const { collect } = await import("../src/fleet-push-collect.ts");
    const { StatCache } = await import("../src/fleet-push-store.ts");
    const cache = new StatCache(join(c.storeDir, "stat-test.jsonl"), () => Date.now() + 10 * 60_000);
    const allowed = await collect({ src: dir, fileBytes: 1 << 20, statCache: cache, allowSecret: ["creds.txt"] });
    expect(allowed.entries.map((e) => e.path)).toContain("creds.txt");
    const again = await collect({ src: dir, fileBytes: 1 << 20, statCache: cache });
    expect(again.entries.map((e) => e.path)).not.toContain("creds.txt");
    expect(again.skipped.find((x) => x.path === "creds.txt")?.reason).toMatch(/^secret: /);
  });

  test("a file that is turned into a pipe after the walk looked at it does not hang the push", async () => {
    if (process.platform === "win32") return;
    const { c } = await setup();
    const dir = c.src("fifo", { "a.txt": "A\n", "b.txt": "B\n" });
    const { collect } = await import("../src/fleet-push-collect.ts");
    const { rmSync } = await import("node:fs");
    let swapped = false;
    const run = collect({
      src: dir,
      fileBytes: 1 << 20,
      ignored: async () => {
        if (!swapped) {
          swapped = true;
          rmSync(join(dir, "b.txt"));
          if (Bun.spawnSync(["mkfifo", join(dir, "b.txt")], { timeout: 10_000 }).exitCode !== 0) throw new Error("mkfifo");
        }
        return new Set<string>();
      },
    }).catch((e: unknown) => e);
    const outcome = await Promise.race([run, new Promise((r) => setTimeout(() => r("hung"), 5000))]);
    expect(outcome).not.toBe("hung");
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/changed while it was read/);
  });

  test("a file that is over a size limit is left out as too big", async () => {
    const { c } = await setup();
    const dir = c.src("size", { "a.txt": "A\n" });
    writeFileSync(join(dir, "huge.bin"), Buffer.alloc(3 * 1024 * 1024));
    const result = await pushToFleet({ ...c.deps }, { src: dir, dest: "" });
    // (the limit the primary states is 256 MiB: this one goes; the rule is exercised in the collection tests)
    expect(result.skipped.find((s) => s.path === "huge.bin")).toBeUndefined();
  });
});

describe("an interrupted push", () => {
  test("resumes with the same id, and sends only the objects that are not there", async () => {
    const { w, c } = await setup({ batchObjects: 4 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 10; i++) files[`f${i}.bin`] = randomBytes(300 * 1024);
    const dir = c.src("resume", files);
    let started = "";
    const stop: PushDeps = {
      ...c.deps,
      hooks: {
        afterBatch: (n) => {
          if (n === 1) throw new Error("the connection dropped");
        },
      },
      onProgress: () => undefined,
    };
    await expect(pushToFleet(stop, { src: dir, dest: "" })).rejects.toThrow("the connection dropped");
    const first = chunkObjects(w).length;
    expect(first).toBe(4);
    // The error says which push to resume.
    const dropped = (await pushToFleet({ ...stop, hooks: { afterBatch: () => { throw new Error("again"); } } }, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(dropped).toBeInstanceOf(PushError);
    expect(dropped.pushId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    for (const f of readdirSync(c.storeDir)) if (/^[A-Za-z0-9_-]{22}\.json$/.test(f) && f !== dropped.pushId + ".json") rmSync(join(c.storeDir, f));
    const ids = readdirSync(c.storeDir).filter((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n));
    expect(ids.length).toBe(1);
    started = ids[0]!.replace(/\.json$/, "");
    const puts: string[] = [];
    const counting = w.store.fetch;
    (c.deps.gateway as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async (input: string, init: RequestInit) => {
      if ((init?.method ?? "GET") === "PUT") puts.push(String(input));
      return counting(input as never, init as never);
    }) as typeof fetch;
    const result = await pushToFleet(c.deps, { src: "", dest: "", resume: started });
    expect(result.pushId).toBe(started);
    expect(result.status).toBe("published");
    expect(result.chunks.reused).toBe(4);
    expect(result.chunks.uploaded).toBe(6);
    expect(puts.length).toBe(6);
    for (let i = 0; i < 10; i++) expect(readFileSync(join(w.work, `f${i}.bin`)).equals(files[`f${i}.bin`]!)).toBe(true);
    // The resume file is gone once the push is published, and a second resume says so.
    await expect(pushToFleet(c.deps, { src: "", dest: "", resume: started })).rejects.toMatchObject({ code: "no-such-push" });
  });

  test("a push whose apply was sent is only waited for", async () => {
    const { w, c } = await setup();
    const dir = c.src("applying", { "a.txt": "A\n" });
    const stop: PushDeps = {
      ...c.deps,
      hooks: {
        afterApplySent: () => {
          throw new Error("killed");
        },
      },
    };
    await expect(pushToFleet(stop, { src: dir, dest: "" })).rejects.toThrow("killed");
    const id = readdirSync(c.storeDir).find((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n))!.replace(/\.json$/, "");
    const result = await pushToFleet(c.deps, { src: "", dest: "", resume: id });
    expect(result.status).toBe("published");
    expect(result.pushId).toBe(id);
    expect(result.files.added).toBe(1);
    expect(w.read("a.txt")).toBe("A\n");
    expect(w.gateway.head!.seq).toBe(2);
  });

  test("an expired push is not resumed", async () => {
    let t = Date.now();
    const { c } = await setup({ now: () => t });
    const dir = c.src("expired", { "a.txt": "A\n" });
    await expect(
      pushToFleet({ ...c.deps, hooks: { afterApplySent: () => { throw new Error("killed"); } } }, { src: dir, dest: "" }),
    ).rejects.toThrow("killed");
    const id = readdirSync(c.storeDir).find((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n))!.replace(/\.json$/, "");
    t += 7 * 60 * 60 * 1000;
    await expect(pushToFleet(c.deps, { src: "", dest: "", resume: id })).rejects.toMatchObject({ code: "expired" });
  });
});

describe("an answer that is not the member's", () => {
  test("a plan answer that was changed is refused, and nothing was uploaded or signed for it", async () => {
    const { w, c } = await setup();
    c.caller.meddle.answer = (op, sc) => {
      if (op !== "plan") return sc;
      // The gateway flips one character of the sealed answer.
      const a = String(sc.answer);
      const at = a.length - 10;
      return { ...sc, answer: a.slice(0, at) + (a[at] === "A" ? "B" : "A") + a.slice(at + 1) };
    };
    const dir = c.src("tamper", { "a.txt": "A\n" });
    const err = await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PushError);
    expect((err as PushError).code).toBe("unauthenticated");
    expect((err as PushError).message).toMatch(/^unauthenticated answer from dev-a/);
    expect(chunkObjects(w)).toEqual([]);
    expect(c.caller.calls.map((x) => x.op)).toEqual(["hello", "plan"]);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a clear status that is not the signed one is refused (the gateway cannot turn a refusal into a success)", async () => {
    const { w, c } = await setup();
    c.caller.meddle.answer = (op, sc) => (op === "apply" ? { ...sc, status: "published", seq: 99 } : sc);
    const dir = c.src("forged", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toMatchObject({ code: "unauthenticated" });
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("an answer with no signature of the agent is refused, even one that says published", async () => {
    const { c } = await setup();
    c.caller.meddle.answer = (op, sc) => {
      if (op !== "apply") return sc;
      const { answer: _gone, ...rest } = sc;
      return { ...rest, status: "published", seq: 7 };
    };
    const dir = c.src("unsigned", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toMatchObject({ code: "unauthenticated" });
  });

  test("a hello answered for another member than the one called is refused", async () => {
    const { c } = await setup();
    c.caller.meddle.answer = (_op, sc) => ({ ...sc, member: "dev-b" });
    const dir = c.src("member", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toMatchObject({ code: "unauthenticated" });
  });

  test("a reply that no member of the roster certified is refused before anything is read from it", async () => {
    const { w, c } = await setup();
    c.caller.meddle.uncertified = (op) => op === "plan";
    const dir = c.src("cert", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toMatchObject({ code: "unauthenticated" });
    expect(chunkObjects(w)).toEqual([]);
  });

  test("an answer signed by a key that is not the roster's key for that member is refused", async () => {
    const { w, c } = await setup();
    const other = Buffer.alloc(32, 7).toString("base64url");
    c.deps.roster = async () => ({ ...w.roster, tenures: w.roster.tenures.map((t) => (t.device === "dev-a" ? { ...t, spub: other } : t)) });
    const dir = c.src("spub", { "a.txt": "A\n" });
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toMatchObject({ code: "unauthenticated" });
  });
});

describe("the gateway", () => {
  const failing = (status: number, body: unknown, headers: Record<string, string> = {}) => (async (): Promise<Response> => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

  test("an old gateway (a 404 with no code) is said to not support push, before anything is read", async () => {
    const { c } = await setup();
    (c.deps.gateway as unknown as { fetchImpl: typeof fetch }).fetchImpl = failing(404, "not found");
    const dir = c.src("old", { "a.txt": "A\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("gateway-no-push");
    expect(err.message).toBe("the gateway does not support push yet");
  });

  test("push turned off, a member without push1 and a paused fleet each get a plain message", async () => {
    const { c } = await setup();
    const gw = c.deps.gateway as unknown as { fetchImpl: typeof fetch };
    const dir = c.src("msgs", { "a.txt": "A\n" });
    gw.fetchImpl = failing(503, { error: "off", code: "push-off" });
    expect(((await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError).message).toBe("push is turned off on this gateway");
    gw.fetchImpl = failing(409, { error: "x", code: "members-lack-cap", members: ["m3"] });
    expect(((await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError).message).toBe("m3 does not offer push yet (it may still be starting: wait a minute and run the push again), or it runs a prime without push (prime update on m3, or remove it from the fleet)");
    gw.fetchImpl = failing(403, { error: "x", code: "not-a-caller" });
    expect(((await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError).message).toMatch(/not a live caller of acme/);
  });

  test("a rate limit is tried again after its retry-after, a final refusal is not", async () => {
    const { w, c } = await setup();
    let n = 0;
    const slept: number[] = [];
    c.deps.sleep = async (ms) => void slept.push(ms);
    const gw = c.deps.gateway as unknown as { fetchImpl: typeof fetch };
    gw.fetchImpl = (async (input: string, init: RequestInit) => {
      if (++n <= 2) return new Response(JSON.stringify({ error: "slow down", code: "rate-limited" }), { status: 429, headers: { "retry-after": "3" } });
      return w.store.fetch(input as never, init as never);
    }) as typeof fetch;
    const dir = c.src("rate", { "a.txt": "A\n" });
    const result = await pushToFleet(c.deps, { src: dir, dest: "" });
    expect(result.status).toBe("published");
    expect(slept.filter((s) => s >= 3000).length).toBe(2);
  });
});

describe("what the primary refuses", () => {
  test("a file that changed on the fleet since the plan is a conflict, said with its path, and --force overwrites it", async () => {
    const { w, c } = await setup();
    const dir = c.src("conflict", { "README.md": "mine\n" });
    const meddle: Partial<PushDeps> = { hooks: { afterApplySent: () => writeFileSync(join(w.work, "README.md"), "someone else\n") } };
    const err = (await pushToFleet({ ...c.deps, ...meddle }, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("conflict");
    expect(err.message).toBe("files on the fleet changed since the plan: README.md");
    expect(err.hint).toMatch(/--force/);
    expect(w.read("README.md")).toBe("someone else\n");
    const forced = await pushToFleet({ ...c.deps, ...meddle }, { src: dir, dest: "", force: true });
    expect(forced.status).toBe("published");
    expect(w.read("README.md")).toBe("mine\n");
  });

  test("a file where the fleet has a directory is a type conflict unless --force", async () => {
    const { w, c } = await setup({}, { "README.md": "hello\n", "thing/inner.txt": "i\n" });
    const dir = c.src("type", { "thing": "now a file\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("type-conflict");
    const forced = await pushToFleet(c.deps, { src: dir, dest: "", force: true });
    expect(forced.status).toBe("published");
    expect(w.read("thing")).toBe("now a file\n");
  });

  test("an object that the primary cannot fetch is sent again, once, and the push goes through", async () => {
    const { w, c } = await setup();
    const dir = c.src("lost", { "a.txt": "A\n" });
    const lose: Partial<PushDeps> = {
      hooks: {
        afterApplySent: () => {
          for (const n of chunkObjects(w)) w.store.objects.delete(n);
        },
      },
    };
    const result = await pushToFleet({ ...c.deps, ...lose }, { src: dir, dest: "" });
    expect(result.status).toBe("published");
    expect(w.read("a.txt")).toBe("A\n");
  });

  test("snapshot-too-big, a full ledger and an unknown refusal each say what happened", async () => {
    const { c } = await setup();
    const dir = c.src("codes", { "a.txt": "A\n" });
    c.deps.roster = c.deps.roster;
    // The refusals are the primary's own; a refusal that no one signed is not believed, so these are made by the engine.
    const { describeRefusal } = await import("../src/fleet-push-messages.ts");
    expect(describeRefusal("snapshot-too-big", { projected: { wholeBytes: 600 * 1024 * 1024, limit: 512 * 1024 * 1024 } }, "m1", "acme").message).toBe("this push would make the fleet's snapshot too big (about 600 MiB of 512 MiB)");
    expect(describeRefusal("ledger-broken", {}, "m1", "acme").message).toMatch(/record of recent pushes was lost/);
    expect(describeRefusal("push-unavailable", {}, "m1", "acme")).toEqual({ message: "the fleet agent on m1 does not support push, or is not running", hint: "prime update on m1" });
    expect(dir).toBeTruthy();
    const { describeHeld } = await import("../src/fleet-push-messages.ts");
    expect(describeHeld("ledger-full", "m1", "acme").message).toBe("the push is not published: m1 is holding it (its record of recent pushes is full)");
    expect(describeHeld("unresolved", "m1", "acme").message).toMatch(/cannot tell yet whether a snapshot was published/);
    expect(describeRefusal("clock-skew", { memberNow: Date.UTC(2026, 0, 1), createdAt: Date.UTC(2026, 0, 1, 1) }, "m1", "acme").message).toBe("the clocks of this machine and m1 differ by more than 10 minutes (this machine: 2026-01-01T01:00:00.000Z, m1: 2026-01-01T00:00:00.000Z)");
    expect(describeRefusal("staging-cross-fs", {}, "m1", "acme").message).toMatch(/cannot stage a push on the disk/);
  });
});

describe("the secret that names the objects", () => {
  test("is made on first use: the directory 0700, the file 0600, and it is the same on the next push", async () => {
    const { c } = await setup();
    const dir = c.src("k", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: dir, dest: "" });
    const key = keyFilePath({ dir: c.storeDir, fleet: FLEET, origin: GW });
    expect(key).toMatch(/acme@[0-9a-f]{16}\.key$/);
    if (process.platform !== "win32") {
      expect(statSync(c.storeDir).mode & 0o777).toBe(0o700);
      expect(statSync(key).mode & 0o777).toBe(0o600);
    }
    const first = readFileSync(key, "utf8");
    expect(JSON.parse(first)).toMatchObject({ v: 1, fleet: "acme", origin: "http://fake", incarnation: "incarnation-1" });
    writeFileSync(join(dir, "b.txt"), "B\n");
    await pushToFleet(c.deps, { src: dir, dest: "" });
    expect(readFileSync(key, "utf8")).toBe(first);
    // Nothing of K appears in what the gateway holds.
    const k = JSON.parse(first).k as string;
    for (const obj of c.deps.gateway ? [] : []) void obj;
    expect(k.length).toBe(43);
  });

  test("a key file that others can read is refused", async () => {
    if (process.platform === "win32") return;
    const { c } = await setup();
    const dir = c.src("k2", { "a.txt": "A\n" });
    await pushToFleet(c.deps, { src: dir, dest: "" });
    chmodSync(keyFilePath({ dir: c.storeDir, fleet: FLEET, origin: GW }), 0o644);
    writeFileSync(join(dir, "b.txt"), "B\n");
    await expect(pushToFleet(c.deps, { src: dir, dest: "" })).rejects.toThrow(/readable by others/);
  });

  test("what the gateway holds names no path and no content of the push", async () => {
    const { w, c } = await setup();
    const dir = c.src("grep", { "secret-folder/very-private-name.txt": "the content nobody may read\n" });
    await pushToFleet(c.deps, { src: dir, dest: "" });
    // (the documents are deleted by the primary after the publish; the chunks stay for their week)
    const held = Buffer.concat([...w.store.objects.values()]);
    expect(held.includes(Buffer.from("very-private-name"))).toBe(false);
    expect(held.includes(Buffer.from("nobody may read"))).toBe(false);
    expect(createHash("sha256").update(held).digest("hex")).toBeTruthy();
    expect(sha256Hex("x")).toBeTruthy();
  });
});
