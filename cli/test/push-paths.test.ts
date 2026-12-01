import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertRelPath,
  checkDest,
  checkLinkTarget,
  checkRelPath,
  defaultRootAllowed,
  ensureDirChain,
  fileModeFor,
  findFoldCollisions,
  inspectDirChain,
  isInside,
  isSensitive,
  PathError,
  resolveSource,
  toWirePath,
  verifyDirChain,
  wireModeOf,
} from "../src/push/paths.ts";

// Creating a symlink on Windows needs a privilege the CI account may not have: those cases run on POSIX only.
const linkTest = process.platform === "win32" ? test.skip : test;
const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "push-paths-")));
  dirs.push(d);
  return d;
}
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("wire paths", () => {
  const good = ["a", "a/b/c.txt", "dir/.gitignore", "dir/.github/x", "ünï/çode.txt", "a b/c d", "x/.git-keep", "x/gitt", "日本語/ファイル"];
  for (const p of good) test(`accepts ${JSON.stringify(p)}`, () => expect(checkRelPath(p)).toEqual({ ok: true }));

  const bad: Array<[string, string]> = [
    ["", "empty"],
    ["/etc/passwd", "absolute"],
    ["C:/x", "absolute"],
    ["c:", "absolute"],
    ["..", "segment"],
    ["../x", "segment"],
    ["a/../b", "segment"],
    ["a/..", "segment"],
    [".", "segment"],
    ["a/./b", "segment"],
    ["a//b", "empty segment"],
    ["a/", "empty segment"],
    ["a\\b", "backslash"],
    ["a\0b", "NUL"],
    [".git", ".git"],
    [".GIT/config", ".git"],
    ["a/.Git/x", ".git"],
    ["e\u0301.txt", "NFC"],
    ["\ud800.txt", "UTF-8"],
    ["a/" + "x".repeat(256), "255"],
    [Array.from({ length: 65 }, () => "d").join("/"), "deeper"],
    ["d/".repeat(40) + "x".repeat(255) + "/" + "y".repeat(255) + "/" + "z".repeat(255) + "/" + "w".repeat(255) + "/" + "v".repeat(255) + "/" + "u".repeat(255) + "/" + "t".repeat(255) + "/" + "s".repeat(255) + "/" + "r".repeat(255) + "/" + "q".repeat(255) + "/" + "p".repeat(255) + "/" + "o".repeat(255) + "/" + "n".repeat(255) + "/" + "m".repeat(255) + "/" + "l".repeat(255) + "/" + "k".repeat(255), "4096"],
  ];
  for (const [p, why] of bad) {
    test(`refuses ${JSON.stringify(p.length > 40 ? p.slice(0, 20) + "…" : p)} (${why})`, () => {
      const v = checkRelPath(p);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toContain(why);
      expect(() => assertRelPath(p)).toThrow(PathError);
    });
  }

  test("limits at the edge: 255-byte segment, depth 64, a multibyte segment measured in bytes", () => {
    expect(checkRelPath("x".repeat(255)).ok).toBe(true);
    expect(checkRelPath(Array.from({ length: 64 }, () => "d").join("/")).ok).toBe(true);
    expect(checkRelPath("é".repeat(128)).ok).toBe(false); // 256 bytes
    expect(checkRelPath("é".repeat(127)).ok).toBe(true);
    expect(checkRelPath(42 as unknown).ok).toBe(false);
  });

  test("dest may be empty (the work dir itself)", () => {
    expect(checkDest("")).toEqual({ ok: true });
    expect(checkDest("app/vendor")).toEqual({ ok: true });
    expect(checkDest("../x").ok).toBe(false);
    expect(checkDest("/abs").ok).toBe(false);
  });

  test("native separators become wire paths, NFC", () => {
    expect(toWirePath("a\\b\\c.txt", "\\")).toBe("a/b/c.txt");
    expect(toWirePath("a/b", "/")).toBe("a/b");
    expect(toWirePath("e\u0301", "/")).toBe("\u00e9");
  });

  test("fold collisions", () => {
    expect(findFoldCollisions(["a/README", "a/readme", "b"])).toEqual([["a/README", "a/readme"]]);
    expect(findFoldCollisions(["\u00e9", "e\u0301"])).toEqual([["\u00e9", "e\u0301"]]);
    expect(findFoldCollisions(["a", "b"])).toEqual([]);
  });
});

describe("link targets", () => {
  test("relative targets that stay inside the push root", () => {
    expect(checkLinkTarget("a/l", "b").ok).toBe(true);
    expect(checkLinkTarget("a/l", "../b").ok).toBe(true);
    expect(checkLinkTarget("a/b/l", "../../x/y").ok).toBe(true);
    expect(checkLinkTarget("l", "dir/file").ok).toBe(true);
    expect(checkLinkTarget("a/l", "./b/../c").ok).toBe(true);
  });
  test("absolute, escaping, empty or odd targets", () => {
    for (const [at, t] of [["a/l", "/etc/passwd"], ["a/l", "../../x"], ["l", "../x"], ["a/b/l", "../../../x"], ["l", ""], ["l", "C:/x"], ["l", "a\\b"], ["l", "a\0b"], ["l", "x".repeat(1025)], ["a/l", "b/../../../c"]] as const) {
      expect(checkLinkTarget(at, t).ok).toBe(false);
    }
    expect(checkLinkTarget("../l", "x").ok).toBe(false);
    expect(checkLinkTarget("l", 5 as unknown).ok).toBe(false);
  });
});

describe("modes (the Windows null case)", () => {
  test("a caller's wire mode", () => {
    expect(wireModeOf(0o100644, "linux")).toBe(420);
    expect(wireModeOf(0o100755, "darwin")).toBe(493);
    expect(wireModeOf(0o100744, "linux")).toBe(493);
    expect(wireModeOf(0o100755, "win32")).toBeNull();
    expect(wireModeOf(0o100644, "win32")).toBeNull();
  });
  test("the mode a written file gets", () => {
    expect(fileModeFor(420)).toBe(0o644);
    expect(fileModeFor(493)).toBe(0o755);
    expect(fileModeFor(null)).toBe(0o644); // new file
    expect(fileModeFor(null, 0o100755)).toBe(0o755); // keeps the destination's mode
    expect(fileModeFor(null, 0o100600)).toBe(0o600);
    expect(() => fileModeFor(0o777)).toThrow(PathError);
    expect(() => fileModeFor(undefined)).toThrow(PathError);
  });
});

describe("push roots", () => {
  test("isInside", () => {
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
    expect(isInside("/a/b", "/a")).toBe(false);
    expect(isInside("/a/b", "/a/b/../x")).toBe(false);
  });
  test("sensitive directories", () => {
    expect(isSensitive("/home/u/.ssh/id", "/home/u")).toBe(true);
    expect(isSensitive("/home/u/.prime", "/home/u")).toBe(true);
    expect(isSensitive("/home/u/.gnupg/x/y", "/home/u")).toBe(true);
    expect(isSensitive("/home/u/projects/.ssh-notes", "/home/u")).toBe(false);
    expect(isSensitive("/home/u/work", "/home/u")).toBe(false);
  });
  test("the default root is not a filesystem root, the home directory or an ancestor of it", () => {
    expect(defaultRootAllowed("/", "/home/u")).toBe(false);
    expect(defaultRootAllowed("/home", "/home/u")).toBe(false);
    expect(defaultRootAllowed("/home/u", "/home/u")).toBe(false);
    expect(defaultRootAllowed("/home/u/project", "/home/u")).toBe(true);
    expect(defaultRootAllowed("/srv/app", "/home/u")).toBe(true);
  });
  linkTest("a source resolves inside a root; a link out of the root is refused", () => {
    const root = tmp();
    const outside = tmp();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.txt"), "a");
    writeFileSync(join(outside, "secret"), "s");
    symlinkSync(outside, join(root, "out"));
    symlinkSync(join(root, "src"), join(root, "alias"));
    expect(resolveSource(join(root, "src"), [root])).toBe(join(root, "src"));
    expect(resolveSource("src/a.txt", [root], root)).toBe(join(root, "src", "a.txt"));
    expect(resolveSource(join(root, "alias"), [root])).toBe(join(root, "src"));
    expect(() => resolveSource(join(root, "out"), [root])).toThrow(/outside/);
    expect(() => resolveSource(join(root, "out", "secret"), [root])).toThrow(/outside/);
    expect(() => resolveSource(outside, [root])).toThrow(PathError);
    expect(() => resolveSource(join(root, "nope"), [root])).toThrow(PathError);
    expect(() => resolveSource(join(root, "src", "..", ".."), [root])).toThrow(PathError);
  });
});

describe("writing under a root", () => {
  test("directories are made one at a time and the chain is verified", () => {
    const root = tmp();
    const chain = ensureDirChain(root, "a/b/c/file.txt");
    expect(chain.map((c) => c.path)).toEqual([join(root, "a"), join(root, "a/b"), join(root, "a/b/c")]);
    expect(verifyDirChain(root, "a/b/c/file.txt", chain)).toEqual(chain);
    expect(inspectDirChain(root, "a/b/x/y/z").missing).toBe(2);
    expect(ensureDirChain(root, "file-at-top").length).toBe(0);
  });

  linkTest("a symlinked parent is refused, whether it points out or in", () => {
    const root = tmp();
    const outside = tmp();
    symlinkSync(outside, join(root, "evil"));
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    expect(() => ensureDirChain(root, "evil/x.txt")).toThrow(PathError);
    expect(() => ensureDirChain(root, "evil/deep/x.txt")).toThrow(PathError);
    expect(() => ensureDirChain(root, "alias/x.txt")).toThrow(PathError);
    expect(() => verifyDirChain(root, "evil/x.txt")).toThrow(PathError);
    // nothing was made outside
    expect(() => realpathSync(join(outside, "deep"))).toThrow();
  });

  test("a file where a parent directory should be is refused", () => {
    const root = tmp();
    writeFileSync(join(root, "f"), "x");
    expect(() => ensureDirChain(root, "f/x")).toThrow(PathError);
  });

  linkTest("a parent swapped for a link between the check and the rename is detected", () => {
    const root = tmp();
    const outside = tmp();
    const chain = ensureDirChain(root, "d/sub/file");
    // the check passes ...
    expect(verifyDirChain(root, "d/sub/file", chain).length).toBe(2);
    // ... then the space replaces d/sub with a link to somewhere else
    renameSync(join(root, "d/sub"), join(root, "d/sub.old"));
    symlinkSync(outside, join(root, "d/sub"));
    expect(() => verifyDirChain(root, "d/sub/file", chain)).toThrow(PathError);
    expect(() => verifyDirChain(root, "d/sub/file")).toThrow(PathError);
  });

  test("a parent replaced by another real directory is detected by (dev, ino)", () => {
    const root = tmp();
    const chain = ensureDirChain(root, "d/sub/file");
    rmSync(join(root, "d/sub"), { recursive: true });
    mkdirSync(join(root, "d/sub"));
    // lstat sees a directory, but not the one that was checked; the inode of a recreated directory may be reused by the file
    // system, so the test only requires that a changed identity is refused when it differs
    const now = inspectDirChain(root, "d/sub/file").chain;
    if (now[1]!.ino !== chain[1]!.ino || now[1]!.dev !== chain[1]!.dev) expect(() => verifyDirChain(root, "d/sub/file", chain)).toThrow(PathError);
    else expect(verifyDirChain(root, "d/sub/file", chain).length).toBe(2);
  });

  test("a vanished parent is an error at verify time", () => {
    const root = tmp();
    const chain = ensureDirChain(root, "d/e/file");
    rmSync(join(root, "d"), { recursive: true });
    expect(() => verifyDirChain(root, "d/e/file", chain)).toThrow(PathError);
  });

  test("an invalid relative path is refused before anything is looked at", () => {
    const root = tmp();
    expect(() => ensureDirChain(root, "../x")).toThrow(PathError);
    expect(() => ensureDirChain(root, "/abs/x")).toThrow(PathError);
  });
});
