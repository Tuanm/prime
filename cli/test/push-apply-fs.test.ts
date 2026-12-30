import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HostWriteAnomaly, PushConflict, listJournals, lookAt, matches, orderItems, ownDeletesOf, purgePush, readJournal, rollbackItems, stageFile, stageLink, writeItems, writeJournal, type Journal, type JournalItem } from "../src/push/apply-fs";
import { sha256Hex, type ManifestEntry } from "../src/push/format";
import { PathError } from "../src/push/paths";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "push-fs-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PID = "P".repeat(22);

function world() {
  const root = tmp();
  const work = join(root, "work");
  const gitDir = join(root, "git");
  mkdirSync(work);
  mkdirSync(gitDir);
  return { root, work, gitDir };
}

function fileEntry(path: string, content: string): ManifestEntry {
  const buf = Buffer.from(content);
  return { path, kind: "f", mode: 420, size: buf.length, sha256: sha256Hex(buf), target: null, parts: [[0, 0, buf.length]], ifMatch: "" };
}

/** Stage `content` for `rel`, record what is there, and return the journal item. */
function itemFor(w: ReturnType<typeof world>, n: number, rel: string, content: string): JournalItem {
  const entry = fileEntry(rel, content);
  const staged = stageFile(w.gitDir, PID, n, entry, () => Buffer.from(content));
  const old = lookAt(join(w.work, ...rel.split("/")));
  return { rel, kind: "f", newSha256: entry.sha256, target: null, mode: 0o644, backup: old.kind === "absent" ? null : "b" + n, staged: staged.name, old: old.kind === "absent" ? null : old.id!, ...(old.sha256 !== undefined ? { oldSha256: old.sha256 } : {}), stagedId: staged.id };
}

function journalOf(_w: ReturnType<typeof world>, items: JournalItem[]): Journal {
  return { v: 1, pushId: PID, phase: "writing", exp: Date.now() + 3600_000, root: "ab".repeat(16), publisher: "pub", builtOn: 0, docs: [], items: orderItems(items), startedAt: Date.now() };
}

describe("staging and writing a push", () => {
  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("new files, a changed file, a deletion and a link are written, and the old content is kept aside", () => {
    const w = world();
    mkdirSync(join(w.work, "src"));
    writeFileSync(join(w.work, "src", "a.txt"), "old a");
    writeFileSync(join(w.work, "gone.txt"), "to delete");
    const items: JournalItem[] = [
      itemFor(w, 0, "src/a.txt", "new a"),
      itemFor(w, 1, "deep/er/b.txt", "new b"),
    ];
    const gone = lookAt(join(w.work, "gone.txt"));
    items.push({ rel: "gone.txt", kind: "x", newSha256: null, target: null, mode: null, backup: "b2", staged: null, old: gone.id!, stagedId: null });
    const link = stageLink(w.gitDir, PID, 3, "src/a.txt");
    items.push({ rel: "l", kind: "l", newSha256: sha256Hex("src/a.txt"), target: "src/a.txt", mode: null, backup: null, staged: link.name, old: null, stagedId: link.id });
    const journal = journalOf(w, items);
    writeJournal(w.gitDir, journal);
    writeItems({ work: w.work, gitDir: w.gitDir, journal });
    expect(readFileSync(join(w.work, "src", "a.txt"), "utf8")).toBe("new a");
    expect(readFileSync(join(w.work, "deep", "er", "b.txt"), "utf8")).toBe("new b");
    expect(existsSync(join(w.work, "gone.txt"))).toBe(false);
    expect(readlinkSync(join(w.work, "l"))).toBe("src/a.txt");
    expect(readFileSync(join(w.gitDir, "push", PID, "b", "b0"), "utf8")).toBe("old a");
    expect(readFileSync(join(w.gitDir, "push", PID, "b", "b2"), "utf8")).toBe("to delete");
    // Nothing of the push is in the work tree but the files themselves.
    expect(readdirNames(w.work).sort()).toEqual(["deep", "l", "src"]);
  });

  test("a rollback puts everything back and leaves what somebody changed since", () => {
    const w = world();
    writeFileSync(join(w.work, "a.txt"), "old a");
    writeFileSync(join(w.work, "b.txt"), "old b");
    writeFileSync(join(w.work, "gone.txt"), "to delete");
    const gone = lookAt(join(w.work, "gone.txt"));
    const items = [itemFor(w, 0, "a.txt", "new a"), itemFor(w, 1, "b.txt", "new b"), itemFor(w, 2, "fresh.txt", "fresh")];
    items.push({ rel: "gone.txt", kind: "x", newSha256: null, target: null, mode: null, backup: "b3", staged: null, old: gone.id!, stagedId: null });
    const journal = journalOf(w, items);
    writeItems({ work: w.work, gitDir: w.gitDir, journal });
    // A process of the space edited b.txt after the push wrote it.
    writeFileSync(join(w.work, "b.txt"), "edited later");
    const result = rollbackItems(w.gitDir, w.work, journal);
    expect(readFileSync(join(w.work, "a.txt"), "utf8")).toBe("old a");
    expect(readFileSync(join(w.work, "b.txt"), "utf8")).toBe("edited later");
    expect(result.kept).toEqual(["b.txt"]);
    expect(existsSync(join(w.work, "fresh.txt"))).toBe(false);
    expect(readFileSync(join(w.work, "gone.txt"), "utf8")).toBe("to delete");
    // Running it again changes nothing.
    expect(rollbackItems(w.gitDir, w.work, journal).kept).toEqual(["b.txt"]);
    expect(readFileSync(join(w.work, "a.txt"), "utf8")).toBe("old a");
  });

  test("a rollback of a push that stopped part-way (nothing written for some items) restores what it moved", () => {
    const w = world();
    writeFileSync(join(w.work, "a.txt"), "old a");
    writeFileSync(join(w.work, "b.txt"), "old b");
    const items = [itemFor(w, 0, "a.txt", "new a"), itemFor(w, 1, "b.txt", "new b")];
    const journal = journalOf(w, items);
    // The first item is moved aside and written; a crash comes before the second is touched.
    writeItems({ work: w.work, gitDir: w.gitDir, journal: { ...journal, items: [journal.items[0]!] } });
    rollbackItems(w.gitDir, w.work, journal);
    expect(readFileSync(join(w.work, "a.txt"), "utf8")).toBe("old a");
    expect(readFileSync(join(w.work, "b.txt"), "utf8")).toBe("old b");
  });

  test("a parent directory swapped for a link between the check and the rename writes nothing outside the work tree", () => {
    const w = world();
    const canary = join(w.root, "canary");
    mkdirSync(canary);
    mkdirSync(join(w.work, "d"));
    const items = [itemFor(w, 0, "d/x.txt", "payload")];
    const journal = journalOf(w, items);
    expect(() =>
      writeItems({
        work: w.work,
        gitDir: w.gitDir,
        journal,
        beforeItem: () => {
          // The space swaps the directory for a link to a host directory, after the parent chain was made ready.
          renameSync(join(w.work, "d"), join(w.root, "moved"));
          symlinkSync(canary, join(w.work, "d"));
        },
      }),
    ).toThrow(PathError);
    expect(readdirNames(canary)).toEqual([]);
  });

  test("a target replaced after it was checked is an anomaly, and nothing is removed", () => {
    const w = world();
    writeFileSync(join(w.work, "a.txt"), "old a");
    const items = [itemFor(w, 0, "a.txt", "new a")];
    const journal = journalOf(w, items);
    rmSync(join(w.work, "a.txt"));
    writeFileSync(join(w.work, "a.txt"), "somebody else's file");
    expect(() => writeItems({ work: w.work, gitDir: w.gitDir, journal })).toThrow(HostWriteAnomaly);
    expect(readFileSync(join(w.work, "a.txt"), "utf8")).toBe("somebody else's file");
    expect(existsSync(join(w.gitDir, "push", PID, "s", "0"))).toBe(true);
  });

  test("a target rewritten in place, or replaced by a file that got the same inode number, is not the file that was checked", () => {
    const w = world();
    writeFileSync(join(w.work, "a.txt"), "old a");
    const journal = journalOf(w, [itemFor(w, 0, "a.txt", "new a")]);
    // The same inode, other content: what an unlink and a create can do when the file system hands the freed number out again.
    writeFileSync(join(w.work, "a.txt"), "somebody else");
    expect(() => writeItems({ work: w.work, gitDir: w.gitDir, journal })).toThrow(HostWriteAnomaly);
    expect(readFileSync(join(w.work, "a.txt"), "utf8")).toBe("somebody else");
  });

  test("a target that is replaced by a different file during the rename is detected afterwards", () => {
    const w = world();
    const items = [itemFor(w, 0, "a.txt", "new a")];
    const journal = journalOf(w, items);
    // The staged inode is not the one that ends up at the target: the record says another.
    journal.items[0]!.stagedId = { dev: journal.items[0]!.stagedId!.dev, ino: journal.items[0]!.stagedId!.ino + 12345 };
    expect(() => writeItems({ work: w.work, gitDir: w.gitDir, journal })).toThrow(HostWriteAnomaly);
  });

  // Pushes are applied only on a Linux or macOS host (see `mayOfferPush`); what this checks is POSIX-only.
  test.skipIf(process.platform === "win32")("a link that leads out of the work tree is refused after it is made", () => {
    const w = world();
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    // A link in the manifest points at a directory that is a link to the outside (already in the work tree, not in the manifest).
    symlinkSync(outside, join(w.work, "hop"));
    const link = stageLink(w.gitDir, PID, 0, "hop");
    const journal = journalOf(w, [{ rel: "l", kind: "l", newSha256: sha256Hex("hop"), target: "hop", mode: null, backup: null, staged: link.name, old: null, stagedId: link.id }]);
    expect(() => writeItems({ work: w.work, gitDir: w.gitDir, journal })).toThrow(PushConflict);
  });

  test("staged content that is not the manifest's is refused", () => {
    const w = world();
    const entry = fileEntry("a.txt", "right");
    expect(() => stageFile(w.gitDir, PID, 0, entry, () => Buffer.from("wrong"))).toThrow(PushConflict);
  });

  test("if-match: absent, a hash, a link's target hash, or anything with force", () => {
    const w = world();
    writeFileSync(join(w.work, "f"), "hello");
    symlinkSync("target", join(w.work, "l"));
    const f = lookAt(join(w.work, "f"));
    expect(matches(f, sha256Hex("hello"))).toBe(true);
    expect(matches(f, sha256Hex("other"))).toBe(false);
    expect(matches(f, "")).toBe(false);
    expect(matches(f, null)).toBe(true);
    expect(matches(lookAt(join(w.work, "l")), sha256Hex("target"))).toBe(true);
    expect(matches(lookAt(join(w.work, "nope")), "")).toBe(true);
    expect(matches(lookAt(join(w.work, "nope")), sha256Hex("x"))).toBe(false);
    expect(lstatSync(join(w.work, "f")).isFile()).toBe(true);
  });

  test("the journal is kept whole, listed, and a journal that cannot be read is not taken for none", () => {
    const w = world();
    const journal = journalOf(w, []);
    writeJournal(w.gitDir, journal);
    expect(readJournal(w.gitDir, PID)?.phase).toBe("writing");
    writeFileSync(join(w.gitDir, "push", "Q".repeat(22) + ".journal"), "{broken");
    const listed = listJournals(w.gitDir);
    expect(listed.journals.map((j) => j.pushId)).toEqual([PID]);
    expect(listed.unreadable).toEqual(["Q".repeat(22)]);
    purgePush(w.gitDir, PID, { journal: true });
    expect(readJournal(w.gitDir, PID)).toBeUndefined();
  });
});

const readdirNames = (dir: string): string[] => readdirSync(dir);

describe("what a written push deletes on purpose", () => {
  const item = (over: Partial<JournalItem>): JournalItem => ({ rel: "x", kind: "x", newSha256: null, target: null, mode: null, backup: "b0", staged: null, old: null, stagedId: null, ...over });
  const journal = (phase: Journal["phase"], items: JournalItem[]): Journal => ({ v: 1, pushId: "A".repeat(22), phase, exp: 0, root: "", publisher: "", builtOn: 1, docs: [], items, startedAt: 0 });

  test("lists the deletions and the replaced directories of the journals that are written, and no others", () => {
    const written = journal("written", [item({ rel: "a/gone.txt" }), item({ rel: "big", kind: "f", oldWasDir: true }), item({ rel: "kept.txt", kind: "f" })]);
    const writing = journal("writing", [item({ rel: "b/gone.txt" })]);
    expect(ownDeletesOf([written, writing])).toEqual(["a/gone.txt", "big/"]);
    expect(ownDeletesOf([])).toEqual([]);
  });
});

describe("staging directory chain", () => {
  test("a symlinked push directory is refused instead of followed", () => {
    const w = world();
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(w.gitDir, "push"));
    const entry = fileEntry("a.txt", "right");
    expect(() => stageFile(w.gitDir, PID, 0, entry, () => Buffer.from("right"))).toThrow(/not a real directory/);
    expect(existsSync(join(outside, PID))).toBe(false);
  });

  test("a symlinked subdirectory of a push is refused instead of followed", () => {
    const w = world();
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    mkdirSync(join(w.gitDir, "push", PID), { recursive: true });
    symlinkSync(outside, join(w.gitDir, "push", PID, "s"));
    expect(() => stageLink(w.gitDir, PID, 0, "x")).toThrow(/not a real directory/);
    expect(existsSync(join(outside, "0"))).toBe(false);
  });
});

describe("journal and purge safety", () => {
  test("a forged journal with a traversal backup name is unreadable and moves nothing", () => {
    const w = world();
    mkdirSync(join(w.gitDir, "push", PID), { recursive: true });
    const outside = join(w.root, "secret.txt");
    writeFileSync(outside, "host-secret");
    const forged = {
      v: 1, pushId: PID, phase: "rolling-back", exp: Date.now() + 3_600_000, root: "0".repeat(32), publisher: "", builtOn: 0, docs: [], startedAt: Date.now(),
      items: [{ rel: "leak.txt", kind: "f", newSha256: null, target: null, mode: 0o644, backup: "../../secret.txt", staged: "0", old: { dev: 1, ino: 1 }, stagedId: { dev: 1, ino: 1 } }],
    };
    writeFileSync(join(w.gitDir, "push", PID + ".journal"), JSON.stringify(forged));
    expect(readJournal(w.gitDir, PID)).toBeUndefined();
    expect(readFileSync(outside, "utf8")).toBe("host-secret");
  });

  test("purgePush refuses a symlinked push directory and leaves the target alone", () => {
    const w = world();
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "keep");
    symlinkSync(outside, join(w.gitDir, "push"));
    purgePush(w.gitDir, PID, { journal: true });
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });
});
