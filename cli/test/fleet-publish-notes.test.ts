// A publish that does not go through, a tree close to the cap, and files moved aside: what is kept, what the log is told and when,
// and what `prime fleets status` says.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FAILING_ROUNDS,
  KEPT_SHOWN_MS,
  SAY_AGAIN_MAX_MS,
  SAY_AGAIN_MS,
  blockedStatusLines,
  causeKey,
  clearPublishFailure,
  headroomStatusLines,
  keptStatusLines,
  notesFile,
  readPublishNotes,
  recordHeadroom,
  recordKept,
  recordPublishFailure,
  saysAgain,
  tooBigMessage,
} from "../src/fleet-publish-notes";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const MB = 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function keyFile(): string {
  const root = mkdtempSync(join(tmpdir(), "fleet-notes-"));
  roots.push(root);
  return join(root, "s1.key");
}

const T0 = Date.parse("2030-01-02T03:04:05Z");
const TOP = [
  { path: "tools/app-a/target", bytes: 604 * MB },
  { path: "app-b/target", bytes: 591 * MB },
];
const BIG = { reason: "too-big" as const, message: "this snapshot is 1241 MB, and the gateway takes at most 512 MB for one", bytes: 1241 * MB, cap: 512 * MB, whole: true, top: TOP };

describe("a publish that is blocked", () => {
  test("★ is kept per space with its reason, since, sizes, cap and hint, and is said to the log with where the bytes are", () => {
    const file = keyFile();
    const lines = recordPublishFailure(file, BIG, T0);
    const blocked = readPublishNotes(file).blocked!;
    expect(blocked).toMatchObject({ reason: "too-big", since: T0, lastAt: T0, rounds: 1, bytes: 1241 * MB, cap: 512 * MB, whole: true });
    expect(blocked.top).toEqual(TOP);
    expect(blocked.hint).toContain("move or remove");
    expect(blocked.hint).toContain("prime fleets secrets");
    expect(blocked.hint).toContain("docs/fleets.md");
    const said = lines.join("\n");
    expect(said).toContain("PUBLISH BLOCKED since 2030-01-02T03:04:05.000Z: tree 1.21 GiB stored > cap 512 MiB");
    expect(said).toContain("tools/app-a/target 604 MiB, app-b/target 591 MiB");
    expect(said).toContain("keeps the lease and holds unpublished changes since 2030-01-02T03:04:05.000Z");
  });

  test("★ is said once per cause, and again after a wait that doubles, up to a longest", () => {
    const file = keyFile();
    expect(recordPublishFailure(file, BIG, T0).length).toBeGreaterThan(0);
    // The same cause every round: not said again, but counted, and the first time it failed is kept.
    expect(recordPublishFailure(file, { ...BIG, message: BIG.message.replace("1241", "1242") }, T0 + 60_000)).toEqual([]);
    expect(recordPublishFailure(file, BIG, T0 + 5 * 60_000)).toEqual([]);
    expect(readPublishNotes(file).blocked).toMatchObject({ since: T0, lastAt: T0 + 5 * 60_000, rounds: 3 });
    // After ten minutes: said again; then it takes twenty.
    expect(recordPublishFailure(file, BIG, T0 + SAY_AGAIN_MS).length).toBeGreaterThan(0);
    expect(recordPublishFailure(file, BIG, T0 + SAY_AGAIN_MS + 19 * 60_000)).toEqual([]);
    expect(recordPublishFailure(file, BIG, T0 + SAY_AGAIN_MS + 20 * 60_000).length).toBeGreaterThan(0);
    // The wait stops growing.
    expect(saysAgain({ key: "k", at: 0, times: 40 }, "k", SAY_AGAIN_MAX_MS - 1)).toBe(false);
    expect(saysAgain({ key: "k", at: 0, times: 40 }, "k", SAY_AGAIN_MAX_MS)).toBe(true);
    // A different cause is said at once, and the time it began is still the first failure's.
    const other = recordPublishFailure(file, { reason: "failing", message: "the gateway answered 500" }, T0 + SAY_AGAIN_MS + 21 * 60_000);
    expect(other.join("\n")).toContain("the gateway answered 500");
    expect(readPublishNotes(file).blocked).toMatchObject({ reason: "failing", since: T0 });
  });

  test("a cause is the same one when only its numbers or ids differ", () => {
    const oid = (c: string): string => "the head is " + c.repeat(40) + " and not " + c.repeat(12);
    expect(causeKey("failing", oid("a"))).toBe(causeKey("failing", oid("9")));
    expect(causeKey("failing", "not a tree: 0123abc456def0123abc456def0123abc456def0")).toBe(causeKey("failing", "not a tree: fedcba9876543210fedcba9876543210fedcba98"));
    expect(causeKey("failing", "the fleet's head is gone")).not.toBe(causeKey("failing", "the fleet's key is gone"));
    expect(causeKey("too-big", "this snapshot is 1241 MB, and the gateway takes at most 512 MB")).toBe(causeKey("too-big", "this snapshot is 1300 MB, and the gateway takes at most 512 MB"));
    expect(causeKey("too-big", "x")).not.toBe(causeKey("failing", "x"));
    expect(FAILING_ROUNDS).toBeGreaterThan(1);
  });

  test("★ a publish that goes through clears it, and the one that was cleared is returned", () => {
    const file = keyFile();
    expect(clearPublishFailure(file)).toBeUndefined();
    recordPublishFailure(file, BIG, T0);
    expect(existsSync(notesFile(file))).toBe(true);
    expect(clearPublishFailure(file)).toMatchObject({ since: T0 });
    expect(readPublishNotes(file)).toEqual({});
    expect(existsSync(notesFile(file))).toBe(false);
    // and the next failure starts a new block, said again
    expect(recordPublishFailure(file, BIG, T0 + 1000).length).toBeGreaterThan(0);
    expect(readPublishNotes(file).blocked!.since).toBe(T0 + 1000);
  });

  test("★ the status says it first and plainly: since when, the sizes, the biggest directories, the unpublished changes and the way out", () => {
    const file = keyFile();
    recordPublishFailure(file, BIG, T0);
    const lines = blockedStatusLines(readPublishNotes(file).blocked!, T0 + 2 * 3600_000);
    expect(lines[0]).toBe("PUBLISH BLOCKED since 2030-01-02T03:04:05.000Z (2 h ago): tree 1.21 GiB stored > cap 512 MiB");
    const text = lines.join("\n");
    expect(text).toContain("holds unpublished changes since 2030-01-02T03:04:05.000Z");
    expect(text).toContain("keeps the lease");
    expect(text).toContain("tools/app-a/target  604 MiB");
    expect(text).toContain("app-b/target  591 MiB");
    expect(text).toContain("to fix: move or remove");
  });

  test("a file that is not what is written is read as nothing", () => {
    const file = keyFile();
    writeFileSync(notesFile(file), "{not json");
    expect(readPublishNotes(file)).toEqual({});
    writeFileSync(notesFile(file), JSON.stringify({ blocked: { reason: "other", message: 3 }, headroom: { level: "x" }, kept: [{ at: "no" }] }));
    expect(readPublishNotes(file)).toEqual({});
  });
});

describe("a record that is first written late", () => {
  test("★ keeps when the run of failures began and how long it is, not when it was first written", () => {
    const file = keyFile();
    recordPublishFailure(file, { reason: "failing", message: "the gateway answered 500", since: T0 - 2 * 3600_000, rounds: 3 }, T0);
    expect(readPublishNotes(file).blocked).toMatchObject({ since: T0 - 2 * 3600_000, rounds: 3 });
    recordPublishFailure(file, { reason: "failing", message: "the gateway answered 500", since: T0 - 2 * 3600_000, rounds: 4 }, T0 + 1000);
    expect(readPublishNotes(file).blocked).toMatchObject({ since: T0 - 2 * 3600_000, rounds: 4 });
    // An older record is not made newer by a run that began later.
    recordPublishFailure(file, { reason: "failing", message: "the gateway answered 500", since: T0, rounds: 1 }, T0 + 2000);
    expect(readPublishNotes(file).blocked).toMatchObject({ since: T0 - 2 * 3600_000, rounds: 5 });
  });

  test("the notes of two writers are both kept: a change is made under a lock", () => {
    const file = keyFile();
    recordKept(file, { how: "sync", to: "/w/local-change-a", moved: 1, bytes: 1, sample: ["a"] }, T0);
    recordPublishFailure(file, BIG, T0);
    recordHeadroom(file, { bytes: 450 * MB, cap: 512 * MB, top: TOP }, T0);
    const notes = readPublishNotes(file, T0);
    expect(notes.kept).toHaveLength(1);
    expect(notes.blocked).toBeDefined();
    expect(notes.headroom).toBeDefined();
    expect(existsSync(file + ".publish.lock")).toBe(false);
  });
});

describe("a tree near the cap", () => {
  const CAP = 512 * MB;

  test("★ is said once when it reaches 80% of the cap, kept for the status, and not again while it stays there", () => {
    const file = keyFile();
    expect(recordHeadroom(file, { bytes: 300 * MB, cap: CAP, top: TOP }, T0)).toEqual([]);
    expect(readPublishNotes(file).headroom).toBeUndefined();
    const crossing = recordHeadroom(file, { bytes: 420 * MB, cap: CAP, top: TOP }, T0 + 1000);
    expect(crossing.join("\n")).toContain("TREE NEAR THE CAP: the whole tree is 420 MiB stored, 82% of the 512 MiB");
    expect(crossing.join("\n")).toContain("tools/app-a/target 604 MiB");
    expect(readPublishNotes(file).headroom).toMatchObject({ level: "near", since: T0 + 1000, bytes: 420 * MB });
    expect(recordHeadroom(file, { bytes: 430 * MB, cap: CAP, top: TOP }, T0 + 2000)).toEqual([]);
    expect(readPublishNotes(file).headroom).toMatchObject({ level: "near", since: T0 + 1000, bytes: 430 * MB });
  });

  test("★ a tree projected past the cap is said when it gets there, once more than the warning", () => {
    const file = keyFile();
    recordHeadroom(file, { bytes: 420 * MB, cap: CAP, top: TOP }, T0);
    const past = recordHeadroom(file, { bytes: 600 * MB, cap: CAP, top: TOP }, T0 + 1000);
    expect(past.join("\n")).toContain("TREE PAST THE CAP");
    expect(past.join("\n")).toContain("the next whole tree");
    expect(readPublishNotes(file).headroom).toMatchObject({ level: "over", since: T0 + 1000 });
    expect(recordHeadroom(file, { bytes: 610 * MB, cap: CAP, top: TOP }, T0 + 2000)).toEqual([]);
    // Back to near is not a new warning.
    expect(recordHeadroom(file, { bytes: 450 * MB, cap: CAP, top: TOP }, T0 + 3000)).toEqual([]);
    expect(readPublishNotes(file).headroom!.level).toBe("near");
  });

  test("a tree that hovers at the line is not said again and again, and one that went clearly under is said at its next crossing", () => {
    const file = keyFile();
    recordHeadroom(file, { bytes: 420 * MB, cap: CAP, top: TOP }, T0);
    // 77% is under the warning but not clearly under it: still the same crossing.
    expect(recordHeadroom(file, { bytes: 395 * MB, cap: CAP, top: TOP }, T0 + 1)).toEqual([]);
    expect(readPublishNotes(file).headroom).toBeDefined();
    expect(recordHeadroom(file, { bytes: 421 * MB, cap: CAP, top: TOP }, T0 + 2)).toEqual([]);
    // Under 75%: forgotten; then crossing again is a new warning.
    expect(recordHeadroom(file, { bytes: 300 * MB, cap: CAP, top: TOP }, T0 + 3)).toEqual([]);
    expect(readPublishNotes(file).headroom).toBeUndefined();
    expect(recordHeadroom(file, { bytes: 430 * MB, cap: CAP, top: TOP }, T0 + 4).length).toBeGreaterThan(0);
  });

  test("the status says it, with the biggest directories", () => {
    const file = keyFile();
    recordHeadroom(file, { bytes: 470 * MB, cap: CAP, top: TOP }, T0);
    const text = headroomStatusLines(readPublishNotes(file).headroom!, T0 + 60_000).join("\n");
    expect(text).toContain("TREE NEAR THE CAP since 2030-01-02T03:04:05.000Z (60 s ago): the whole tree is 470 MiB stored, 92% of the 512 MiB the fleet takes for one pack");
    expect(text).toContain("tools/app-a/target  604 MiB");
  });
});

describe("files moved aside", () => {
  test("★ are said loudly with the folder, the count and the size, and kept for the status (the newest five)", () => {
    const file = keyFile();
    const lines = recordKept(file, { how: "promotion", to: "/srv/work/../local-change-2030-01-02T03-04-05-000Z", moved: 12, bytes: 3 * MB, sample: ["a/b.txt", "c.rs"] }, T0);
    const said = lines.join("\n");
    expect(said).toContain("MOVED ASIDE 12 locally changed paths (3 MiB) to /srv/work/../local-change-2030-01-02T03-04-05-000Z");
    expect(said).toContain("this member was promoted to primary");
    expect(said).toContain("e.g. a/b.txt, c.rs, ...");
    expect(said).toContain("nothing was deleted");
    for (let i = 0; i < 6; i++) recordKept(file, { how: "sync", to: "/w/local-change-" + i, moved: 1, bytes: 10, sample: ["f" + i] }, T0 + i + 1);
    const kept = readPublishNotes(file).kept!;
    expect(kept).toHaveLength(5);
    expect(kept.map((k) => k.to)).toEqual(["/w/local-change-1", "/w/local-change-2", "/w/local-change-3", "/w/local-change-4", "/w/local-change-5"]);
    expect(keptStatusLines(kept.slice(-1), T0 + 6).join("\n")).toContain("MOVED ASIDE 2030-01-02T03:04:05.006Z (0 s ago): 1 path (10 B) in /w/local-change-5  [sync]");
  });
});

describe("files moved aside, after a while", () => {
  test("★ a move aside is shown for a week and then is not", () => {
    const file = keyFile();
    recordKept(file, { how: "promotion", to: "/w/local-change-old", moved: 2, bytes: 5, sample: ["x"] }, T0);
    expect(readPublishNotes(file, T0 + KEPT_SHOWN_MS - 1).kept).toHaveLength(1);
    expect(readPublishNotes(file, T0 + KEPT_SHOWN_MS).kept).toBeUndefined();
    // And what was shown past its week goes when the notes are next written.
    recordKept(file, { how: "sync", to: "/w/local-change-new", moved: 1, bytes: 1, sample: ["y"] }, T0 + KEPT_SHOWN_MS + 5);
    expect(readPublishNotes(file, T0 + KEPT_SHOWN_MS + 6).kept!.map((k) => k.to)).toEqual(["/w/local-change-new"]);
  });
});

describe("the message of a snapshot that is too big", () => {
  test("★ keeps the gateway's sentence, names the largest directories, and says how to fix the tree", () => {
    const m = tooBigMessage(1241 * MB, 512 * MB, TOP);
    expect(m).toMatch(/^this snapshot is 1241 MB, and the gateway takes at most 512 MB for one: the work tree is too big to publish/);
    expect(m).toContain("Largest in the tree (stored size): tools/app-a/target 604 MiB, app-b/target 591 MiB");
    expect(m).toContain("remove those directories or move them out of the work tree");
    expect(m).toContain("a .gitignore alone does not drop what the fleet already holds: the deletion has to be published");
    expect(m).toContain("docs/fleets.md");
    // Without the directories it is the old sentence and the way out.
    expect(tooBigMessage(1241 * MB, 512 * MB, undefined)).not.toContain("Largest");
  });
});
