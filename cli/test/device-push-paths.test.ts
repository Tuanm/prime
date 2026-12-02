// What a push may touch, judged by the device: the reserved area under any name the file system takes for it, repositories judged from dest, a journal that
// names a path no push writes, the dirs a delete empties, and a scan or an apply that runs out of time.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { foldsCase } from "../src/fleet-sync.ts";
import { Tree, gitDirOf, isReservedPath, isReservedSegment, objectsDirOf, pushDirOf, resultFileOf } from "../src/device-push-worker.ts";
import { readJournal, writeJournal, type Journal } from "../src/push/apply-fs.ts";
import { newPushId } from "../src/push/answer.ts";
import { sha256Hex } from "../src/push/format.ts";
import { World, pdescribe } from "./helpers/device-push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: World[] = [];
const testEnv = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({ ...process.env, NODE_ENV: "test", ...extra });
function world(options: ConstructorParameters<typeof World>[0] = {}): World {
  const w = new World(options);
  worlds.push(w);
  return w;
}
afterAll(async () => {
  for (const w of worlds) await w.cleanup();
});

/** Is the scratch directory on a file system that folds case (macOS)? What only a folding file system shows is checked there. */
const scratch = mkdtempSync(join(tmpdir(), "dpush-fold-"));
const FOLDS = foldsCase(scratch);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const onFolding = FOLDS ? test : test.skip;

const verdictsOf = (c: ReturnType<World["client"]>, p: { body?: any }): Record<string, string> =>
  Object.fromEntries((p.body!.verdicts as Array<[number, string]>).map(([i, v]) => [c.last!.plan.entries[i]!.path, v]));

const craftJournal = (pushId: string, phase: Journal["phase"], rels: string[], dest?: string): Journal & { dest?: string } => ({
  v: 1,
  pushId,
  phase,
  exp: Date.now() + 3_600_000,
  root: "0".repeat(32),
  publisher: "",
  builtOn: 0,
  docs: [],
  startedAt: Date.now(),
  items: rels.map((rel, i) => ({ rel, kind: "f" as const, newSha256: sha256Hex(rel), target: null, mode: 0o644, backup: `b${i}`, staged: null, old: null, stagedId: null })),
  ...(dest !== undefined ? { dest } : {}),
});

pdescribe("the reserved area", () => {
  test(".prime-push is reserved in any case and under the letters a file system folds to it (the long s, the fullwidth dot), and a path starting there is reserved", () => {
    for (const name of [".prime-push", ".PRIME-PUSH", ".Prime-Push", ".prime-pu\u017Fh", ".PRIME-PU\u017FH", "\uFF0Eprime-push", ".prime\uFF0Dpush"]) {
      expect(isReservedSegment(name)).toBe(true);
      expect(isReservedPath(`${name}/push/x.journal`)).toBe(true);
    }
    for (const name of [".prime-pushed", ".prime-pus", "prime-push", "x.prime-push", ".prime-push2"]) expect(isReservedSegment(name)).toBe(false);
    expect(isReservedPath("sub/.prime-push/x")).toBe(false);
  });

  test("an entry under the long-s name is invalid at plan, and a forged manifest for it is invalid-path at apply, and nothing is written, with or without a folding file system", async () => {
    for (const folds of [true, false]) {
      const w = world({ foldsCase: folds });
      const c = w.client();
      const p = await c.plan({ [".prime-pu\u017Fh/push/x.journal"]: "j", "ok.txt": "ok" });
      expect(verdictsOf(c, p)).toEqual({ ".prime-pu\u017Fh/push/x.journal": "invalid", "ok.txt": "new" });
      const m = c.buildManifest({ mutate: (x) => (x.entries[1]!.path = ".prime-pu\u017Fh/push/y.journal") });
      await c.upload(m.objects);
      expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
      expect(w.tree()).toEqual({});
      expect(readdirSync(gitDirOf(w.root)).sort()).toEqual([".gitignore", "push"]);
    }
  });

  test("on a file system that folds case, a part of a path that exists under other letters makes the entry invalid, whether or not the leaf exists (the probe stands for such a file system)", () => {
    const w = world({ files: { "site/a.txt": "a", "Docs/readme": "r" } });
    // what a folding file system answers: a path exists if some name in the directory is the same name up to case and compatibility form
    const fold = (t: string): string => t.normalize("NFKC").toLowerCase();
    const finds = (abs: string): boolean => {
      const rel = abs.slice(w.root.length + 1).split("/");
      let dir = w.root;
      for (const seg of rel) {
        const hit = readdirSync(dir).find((n) => fold(n) === fold(seg));
        if (hit === undefined) return false;
        dir = join(dir, hit);
      }
      return true;
    };
    const tree = new Tree(w.root, finds);
    expect(tree.exactCase("site/a.txt")).toBe(true);
    expect(tree.exactCase("site/new.txt")).toBe(true); // new leaf, parent as it is
    expect(tree.exactCase("Site/new.txt")).toBe(false); // the parent is `site`
    expect(tree.exactCase("SITE")).toBe(false);
    expect(tree.exactCase("site/A.txt")).toBe(false);
    expect(tree.exactCase("Docs/readme")).toBe(true);
    expect(tree.exactCase("docs/other/deep")).toBe(false);
    expect(tree.exactCase("fresh/dir/file")).toBe(true); // nothing of it exists
  });

  onFolding("on this file system the alias of .prime-push is not reached: no journal is planted, recovery has nothing to carry out", async () => {
    const w = world({ foldsCase: true, files: { "repo/.git/HEAD": "ref: refs/heads/main\n", "repo/README": "x" } });
    const c = w.client();
    const id = "F".repeat(22);
    const journal = JSON.stringify(craftJournal(id, "writing", ["repo/planted.txt"]));
    const planted = { [`.prime-pu\u017Fh/push/${id}.journal`]: journal, [`.prime-pu\u017Fh/push/${id}/b/b0`]: "planted\n" };
    const p = await c.plan(planted);
    expect(Object.values(verdictsOf(c, p))).toEqual(["invalid", "invalid"]);
    expect(readdirSync(join(gitDirOf(w.root), "push"))).toEqual([c.pushId]);
    expect((await w.push.recover())?.recovered).toEqual([]);
    expect(existsSync(w.abs("repo/planted.txt"))).toBe(false);
  });

  onFolding("on this file system an existing parent under other letters makes an entry invalid at plan and a forged manifest invalid-path at apply", async () => {
    const w = world({ foldsCase: true, files: { "site/a.txt": "a" } });
    const c = w.client();
    const p = await c.plan({ "Site/new.txt": "n", "other.txt": "m" });
    expect(verdictsOf(c, p)).toEqual({ "Site/new.txt": "invalid", "other.txt": "new" });
    const m = c.buildManifest({ mutate: (x) => (x.entries[0]!.path = "SITE/new.txt") });
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    expect(w.tree()).toEqual({ "site/a.txt": sha256Hex("a") });
    // and a dest under other letters is refused whole
    const d = w.client();
    expect(await d.plan({ "x.txt": "x" }, { dest: "SITE" })).toMatchObject({ status: "refused", code: "invalid-path" });
  });
});

pdescribe("names a folding file system takes for one", () => {
  const pairs = [
    ["stra\u00DFe.txt", "strasse.txt"],
    ["\u03BB\u03CC\u03B3\u03BF\u03C2.txt", "\u03BB\u03CC\u03B3\u03BF\u03C3.txt"],
    ["\u017Fame.txt", "same.txt"],
    ["o\uFB00.txt", "off.txt"],
    ["\u00B5.txt", "\u03BC.txt"],
    ["\u1E9E.txt", "\u00DF.txt"],
    ["\u1E9E.txt", "ss.txt"],
  ] as const;
  for (const [a, b] of pairs) {
    test(`two new entries ${a} and ${b} are invalid at plan, a forged manifest with both is invalid-path at apply, and the root is not left blocked`, async () => {
      const w = world({ foldsCase: true });
      const c = w.client();
      const p = await c.plan({ ["d/" + a]: "one", ["d/" + b]: "two" });
      expect(Object.values(verdictsOf(c, p))).toEqual(["invalid", "invalid"]);
      await c.call("abort");
      const f = w.client();
      await f.plan({ "d/x.txt": "one", "d/y.txt": "two" });
      const m = f.buildManifest({
        mutate: (x) => {
          // in the order the format needs, so that only the collision is wrong with the manifest
          const [first, second] = ["d/" + a, "d/" + b].sort((p, q) => Buffer.compare(Buffer.from(p), Buffer.from(q)));
          x.entries[0]!.path = first!;
          x.entries[1]!.path = second!;
        },
      });
      await f.upload(m.objects);
      expect((await f.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
      expect(w.tree()).toEqual({});
      await f.call("abort");
      expect((await w.client().call("hello")).status).toBe("ready");
    });
  }
});

pdescribe("a name that folds with another entry's parent directory", () => {
  const cases: Array<Record<string, string | { link: string }>> = [
    { Sub: "a file", "sub/x": "x" },
    { "\u017Fub": { link: ".prime-push" }, "sub/x": "x" },
    { "Dir/a": "a", "dir/b": "b" },
    { "Stra\u00DFe/a": "a", "strasse/b": "b" },
  ];
  for (const files of cases) {
    test(`${Object.keys(files).join(" + ")}: every entry is invalid at plan, nothing is written, and the next hello is ready`, async () => {
      const w = world({ foldsCase: true });
      const c = w.client();
      const p = await c.plan(files);
      expect(Object.values(verdictsOf(c, p)).every((v) => v === "invalid")).toBe(true);
      expect(w.tree()).toEqual({});
      await c.call("abort");
      expect((await w.client().call("hello")).status).toBe("ready");
    });
  }

  test("a forged manifest that has two spellings of one parent is invalid-path at apply, and a forged delete that clashes with an entry is too", async () => {
    const w = world({ foldsCase: true, files: { "old/gone.txt": "g" } });
    const c = w.client();
    await c.plan({ "d/x.txt": "x", "d/y.txt": "y" });
    const m = c.buildManifest({
      mutate: (x) => {
        x.entries[0]!.path = "Dir/a";
        x.entries[1]!.path = "dir/b";
      },
    });
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    await c.call("abort");
    const d = w.client();
    await d.plan({ "k/keep.txt": "k" }, { delete: true });
    const dm = d.buildManifest({ deletes: [["K/gone.txt", sha256Hex("g")]] });
    await d.upload(dm.objects);
    expect((await d.call("apply", { doc: { inline: dm.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    expect(w.tree()).toEqual({ "old/gone.txt": sha256Hex("g") });
  });

  test("the dotless i is not the i: kırmızı and kirmizi are two names", async () => {
    const w = world({ foldsCase: true });
    const c = w.client();
    const p = await c.plan({ "k\u0131rm\u0131z\u0131.txt": "a", "kirmizi.txt": "b" });
    expect(Object.values(verdictsOf(c, p))).toEqual(["new", "new"]);
  });
});

pdescribe("a repository whose git directory is spelled another way", () => {
  test("the delete walk and the nested-repo verdict see .GIT as a git directory too", async () => {
    const w = world({ files: { "repo/src/a.txt": "a", "repo/src/sub/.GIT/HEAD": "ref", "repo/src/sub/inner.txt": "inner", "repo/src/gone.txt": "g" } });
    const c = w.client();
    const p = await c.plan({ "a.txt": "a2", "sub/new.txt": "n" }, { dest: "repo/src", delete: true });
    expect(verdictsOf(c, p)).toEqual({ "a.txt": "changed", "sub/new.txt": "nested-repo" });
    expect(p.body!.deletes.map((d: [string]) => d[0])).toEqual(["gone.txt"]);
    expect((await c.applyPlanned()).status).toBe("applied");
    expect(w.read("repo/src/sub/inner.txt")).toBe("inner");
  });

  test("a git directory of dest itself, in any spelling, is never offered for deletion", async () => {
    const w = world({ files: { "repo/.GIT/HEAD": "ref", "repo/.GIT/config": "c", "repo/gone.txt": "g", "repo/keep.txt": "k" } });
    const c = w.client();
    const p = await c.plan({ "keep.txt": "k" }, { dest: "repo", delete: true });
    expect(p.body!.deletes.map((d: [string]) => d[0])).toEqual(["gone.txt"]);
  });
});

pdescribe("recovery does not carry out a journal that names a path no push writes", () => {
  const planted = async (rels: string[], dest?: string): Promise<{ w: World; id: string; report: Awaited<ReturnType<World["push"]["recover"]>> }> => {
    const w = world({ files: { "repo/.git/HEAD": "ref", "repo/inside.txt": "keep", "other.txt": "other" } });
    mkdirSync(join(gitDirOf(w.root), "push"), { recursive: true });
    const id = newPushId();
    mkdirSync(join(pushDirOf(w.root, id), "b"), { recursive: true });
    for (let i = 0; i < rels.length; i++) writeFileSync(join(pushDirOf(w.root, id), "b", `b${i}`), "planted");
    writeJournal(gitDirOf(w.root), craftJournal(id, "writing", rels, dest));
    return { w, id, report: await w.push.recover() };
  };

  for (const [what, rels, dest] of [
    ["a path inside a nested repository", ["repo/planted.txt"], undefined],
    ["a path in the reserved area, under any name", [".PRIME-PUSH/lock/owner"], undefined],
    ["a path in the reserved area by its long-s name", [".prime-pu\u017Fh/x"], undefined],
    ["a path that is not a valid relative path", ["../outside.txt"], undefined],
    ["a path with a .git part", ["sub/.git/config"], undefined],
    ["a dest in the reserved area", ["a.txt"], ".prime-push"],
  ] as const) {
    test(`${what}: the journal is held as an anomaly, nothing is written or removed, and the root is blocked until it is acknowledged`, async () => {
      const { w, id, report } = await planted([...rels], dest);
      expect(report?.recovered).toEqual([{ pushId: id, outcome: "anomaly" }]);
      expect(readJournal(gitDirOf(w.root), id)?.phase).toBe("anomaly");
      expect(w.tree()).toEqual({ "repo/.git/HEAD": sha256Hex("ref"), "repo/inside.txt": sha256Hex("keep"), "other.txt": sha256Hex("other") });
      expect(readFileSync(join(pushDirOf(w.root, id), "b", "b0"), "utf8")).toBe("planted");
      expect(JSON.parse(readFileSync(resultFileOf(w.root, id), "utf8"))).toMatchObject({ phase: "anomaly", code: "host-write-anomaly" });
      expect(await w.client().call("hello")).toMatchObject({ status: "refused", code: "unfinished-push" });
    });
  }

  test("a journal of this device for a dest inside a checkout is put back as always", async () => {
    const w = world({ files: { "repo/.git/HEAD": "ref", "repo/src/a.txt": "new" } });
    mkdirSync(join(gitDirOf(w.root), "push"), { recursive: true });
    const id = newPushId();
    mkdirSync(join(pushDirOf(w.root, id), "b"), { recursive: true });
    writeFileSync(join(pushDirOf(w.root, id), "b", "b0"), "old");
    const st = require("node:fs").statSync(join(pushDirOf(w.root, id), "b", "b0"));
    const j = craftJournal(id, "writing", ["repo/src/a.txt"], "repo/src");
    j.items[0] = { ...j.items[0]!, newSha256: sha256Hex("new"), old: { dev: Number(st.dev), ino: Number(st.ino) }, oldSha256: sha256Hex("old") } as never;
    writeJournal(gitDirOf(w.root), j);
    expect((await w.push.recover())?.recovered).toEqual([{ pushId: id, outcome: "rolled-back" }]);
    expect(w.read("repo/src/a.txt")).toBe("old");
  });
});

pdescribe("repositories are judged from dest", () => {
  const checkout = (): World =>
    world({
      files: {
        "repo/.git/HEAD": "ref",
        "repo/src/a.txt": "old a",
        "repo/src/gone.txt": "gone",
        "repo/src/sub/.git/HEAD": "ref",
        "repo/src/sub/inner.txt": "inner",
        "repo/top.txt": "top",
      },
    });

  test("a push into a dest inside a checkout works, --delete included: the enclosing repository is not nested, one below dest is skipped and never touched", async () => {
    const w = checkout();
    const c = w.client();
    const p = await c.plan({ "a.txt": "new a", "b.txt": "b", "sub/new.txt": "n", "sub/inner.txt": "changed" }, { dest: "repo/src", delete: true });
    expect(verdictsOf(c, p)).toEqual({ "a.txt": "changed", "b.txt": "new", "sub/inner.txt": "nested-repo", "sub/new.txt": "nested-repo" });
    expect(p.body!.deletes).toEqual([["gone.txt", sha256Hex("gone")]]);
    // the caller leaves the entries of a repository below dest out of its manifest
    const r = await c.applyPlanned();
    expect(r.status).toBe("applied");
    expect(w.tree()).toEqual({
      "repo/.git/HEAD": sha256Hex("ref"),
      "repo/src/a.txt": sha256Hex("new a"),
      "repo/src/b.txt": sha256Hex("b"),
      "repo/src/sub/.git/HEAD": sha256Hex("ref"),
      "repo/src/sub/inner.txt": sha256Hex("inner"),
      "repo/top.txt": sha256Hex("top"),
    });
  });

  test("the repository boundary: a directory entry at a repository below dest is nested too, dest's own repository and the ones above it are not", () => {
    const w = checkout();
    const tree = new Tree(w.root);
    expect(tree.inNestedRepo("repo/src/sub", "repo/src")).toBe(true);
    expect(tree.inNestedRepo("repo/src/sub/new.txt", "repo/src")).toBe(true);
    expect(tree.inNestedRepo("repo/src/a.txt", "repo/src")).toBe(false);
    expect(tree.inNestedRepo("repo/src", "repo/src")).toBe(false);
    expect(tree.inNestedRepo("repo/src/a.txt", "repo")).toBe(false);
    expect(tree.inNestedRepo("repo/src/sub/inner.txt", "")).toBe(true);
    expect(tree.inNestedRepo("repo/top.txt", "")).toBe(true); // from the root, repo is below dest
  });

  test("a dest that is itself the top of a repository works too", async () => {
    const w = checkout();
    const c = w.client();
    const p = await c.plan({ "top.txt": "new top", "src/a.txt": "old a" }, { dest: "repo", delete: true });
    expect(verdictsOf(c, p)).toEqual({ "src/a.txt": "same", "top.txt": "changed" });
    expect(p.body!.deletes.map((d: [string]) => d[0])).toEqual(["src/gone.txt"]);
  });

  test("a forged manifest that writes or deletes at or under a repository below dest is invalid-path, and nothing is written", async () => {
    for (const forge of ["entry", "delete"] as const) {
      const w = checkout();
      const c = w.client();
      await c.plan({ "ok.txt": "ok" }, { dest: "repo/src", delete: forge === "delete" });
      const m =
        forge === "entry"
          ? c.buildManifest({ mutate: (x) => (x.entries[0]!.path = "sub/new.txt") })
          : c.buildManifest({ deletes: [["sub/inner.txt", sha256Hex("inner")]] });
      await c.upload(m.objects);
      const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
      expect(r).toMatchObject({ status: "refused", code: "invalid-path" });
      expect(w.read("repo/src/sub/inner.txt")).toBe("inner");
      expect(w.exists("repo/src/sub/new.txt")).toBe(false);
    }
  });

  test("a .git path never gets as far as a verdict: the plan with one is refused, in any case; a dest with a .git part is too; a .git is never offered for deletion", async () => {
    for (const path of [".git/config", ".GIT/config", "ok/.Git"]) {
      const c = checkout().client();
      expect(await c.plan({ [path]: "x", "fine.txt": "f" }, { dest: "repo/src", delete: true })).toMatchObject({ status: "refused", code: "bad-doc" });
    }
    const w = checkout();
    const c = w.client();
    const p = await c.plan({ "fine.txt": "f" }, { dest: "repo", delete: true });
    expect(p.body!.deletes.map((d: [string]) => d[0]).filter((d: string) => d.includes(".git"))).toEqual([]);
    expect(await checkout().client().plan({ "x.txt": "x" }, { dest: "repo/.git" })).toMatchObject({ status: "refused", code: "bad-doc" });
    expect(await checkout().client().plan({ "x.txt": "x" }, { dest: "repo/.GIT/hooks" })).toMatchObject({ status: "refused", code: "bad-doc" });
  });
});

pdescribe("deletes and the directories they empty", () => {
  test("the directories a delete emptied go, deepest first, but never dest and never what is above it, even when dest ends up empty", async () => {
    const w = world({ files: { "a/b/x.txt": "x", "a/b/c/d/y.txt": "y", "a/b/keep/z.txt": "z", "a/other.txt": "o" } });
    const c = w.client();
    // everything under a/b is deleted except what the push brings
    const r = await c.push({ "keep/z.txt": "z" }, { dest: "a/b", delete: true });
    expect(r.status).toBe("applied");
    expect(w.tree()).toEqual({ "a/b/keep/z.txt": sha256Hex("z"), "a/other.txt": sha256Hex("o") });
    expect(w.exists("a/b/c")).toBe(false);
    const e = world({ files: { "a/b/x.txt": "x", "a/b/c/y.txt": "y", "a/other.txt": "o" } });
    const ec = e.client();
    expect((await ec.push({ "n.txt": "n" }, { dest: "a/b", delete: true })).status).toBe("applied");
    expect(e.tree()).toEqual({ "a/b/n.txt": sha256Hex("n"), "a/other.txt": sha256Hex("o") });
    // dest with nothing left in it is still there, and so is its parent
    const f = world({ files: { "a/b/x.txt": "x", "a/other.txt": "o" } });
    const fc = f.client();
    expect((await fc.push({}, { dest: "a/b", delete: true })).status).toBe("applied");
    expect(f.tree()).toEqual({ "a/other.txt": sha256Hex("o") });
    expect(f.exists("a/b")).toBe(true);
    expect(f.exists("a")).toBe(true);
  });

  test("a file where the plan has a directory of entries is not offered for deletion, and neither is a path above an entry (the planned file replaces it)", async () => {
    const w = world({ files: { "a": "a file", "b/x": "x", "c.txt": "c" } });
    const c = w.client();
    const p = await c.plan({ "a/inner.txt": "i", "b/x": "x" }, { delete: true });
    expect(p.body!.deletes.map((d: [string]) => d[0])).toEqual(["c.txt"]);
    expect(verdictsOf(c, p)["a/inner.txt"]).toBe("invalid");
  });
});

pdescribe("running out of time", () => {
  test("an apply past its deadline before it has written anything is rolled-back/timeout, the staging goes, nothing is written, and the lock is free", async () => {
    const w = world({ files: { "a.txt": "old" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_DEADLINE_MS: "-1" }) });
    const c = w.client();
    await c.plan({ "a.txt": "new", "b.txt": "b" });
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "rolled-back", code: "timeout" });
    expect(w.tree()).toEqual({ "a.txt": sha256Hex("old") });
    expect(existsSync(objectsDirOf(w.root, c.pushId))).toBe(false);
    expect(existsSync(join(gitDirOf(w.root), "lock"))).toBe(false);
    expect((await c.call("status")).code).toBe("timeout");
  });

  test("a plan scan past its deadline is limits, asking for a narrower dest, and the push can plan again", async () => {
    const w = world({ files: { "a.txt": "old" }, env: testEnv({ PRIME_DEVICE_PUSH_TEST_PLAN_DEADLINE_MS: "-1" }) });
    const c = w.client();
    const p = await c.plan({ "a.txt": "new" });
    expect(p).toMatchObject({ status: "refused", code: "limits" });
    expect(p.body!.reason).toContain("narrower dest");
    expect(existsSync(join(gitDirOf(w.root), "lock"))).toBe(false);
  });
});
