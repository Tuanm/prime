// Where a push may read from: the roots of `prime serve`, and the places that no push reads from.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PushError } from "../src/fleet-push-messages.ts";
import { pushRoots, resolveCliSource, resolveToolSource } from "../src/fleet-push-roots.ts";
import { ELSEWHERE, tryLink } from "./helpers/push-caller-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), "push-roots-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeHome(): { home: string; project: string } {
  const home = tmp();
  const project = join(home, "work", "project");
  mkdirSync(project, { recursive: true });
  for (const d of [".prime", ".ssh", ".gnupg"]) mkdirSync(join(home, d));
  writeFileSync(join(home, ".ssh", "id_ed25519"), "key");
  writeFileSync(join(project, "a.txt"), "a");
  return { home, project };
}

describe("the default push root of prime serve", () => {
  test("is the directory it started in", () => {
    const { home, project } = fakeHome();
    expect(pushRoots({ cwd: project, home, flags: [], http: false })).toEqual({ roots: [project] });
  });

  test("is no root at all at /, $HOME or a parent of $HOME: there is no tool, and the note says what to pass", () => {
    const { home } = fakeHome();
    for (const cwd of ["/", home, join(home, "..")]) {
      const r = pushRoots({ cwd, home, flags: [], http: false });
      expect(r.roots).toBeUndefined();
      expect(r.off).toMatch(/^prime serve: push is off: started in .*, which is too broad a push root; pass --push-root <dir>$/);
    }
  });

  test("--push-root names the roots, and is allowed to be broad (the person said so)", () => {
    const { home, project } = fakeHome();
    expect(pushRoots({ cwd: "/", home, flags: [project], http: false })).toEqual({ roots: [project] });
    expect(pushRoots({ cwd: "/", home, flags: [home], http: false })).toEqual({ roots: [home] });
  });

  test("a --push-root that is not there turns the tool off, loudly", () => {
    const { home, project } = fakeHome();
    const r = pushRoots({ cwd: project, home, flags: [join(project, "nope")], http: false });
    expect(r.off).toMatch(/does not exist/);
  });

  test("a server on a port offers no tool unless --push-root is given", () => {
    const { home, project } = fakeHome();
    expect(pushRoots({ cwd: project, home, flags: [], http: true }).off).toMatch(/no authentication/);
    expect(pushRoots({ cwd: project, home, flags: [project], http: true })).toEqual({ roots: [project] });
  });

  test("PRIME_FLEET_PUSH=off removes it, whatever else is given", () => {
    const { home, project } = fakeHome();
    expect(pushRoots({ cwd: project, home, flags: [project], http: false, disabled: true }).off).toMatch(/PRIME_FLEET_PUSH=off/);
  });
});

describe("the source of a push of prime serve", () => {
  test("is a root or inside one", () => {
    const { home, project } = fakeHome();
    expect(resolveToolSource(".", [project], project, home)).toBe(project);
    expect(resolveToolSource("a.txt", [project], project, home)).toBe(join(project, "a.txt"));
    expect(resolveToolSource(join(project, "a.txt"), [project], tmp(), home)).toBe(join(project, "a.txt"));
  });

  test("outside the roots, by a path or by `..`, is refused with the roots named", () => {
    const { home, project } = fakeHome();
    for (const src of ["..", "../..", home, ELSEWHERE]) {
      const err = (() => {
        try {
          resolveToolSource(src, [project], project, home);
        } catch (e) {
          return e;
        }
      })() as PushError;
      expect(err).toBeInstanceOf(PushError);
      expect(err.code).toBe("outside-push-root");
      expect(err.message).toMatch(/^outside push root: /);
    }
  });

  test("a link that points out of the root does not take the push out of it", () => {
    const { home, project } = fakeHome();
    if (!tryLink(join(home, ".ssh"), join(project, "sneaky"), "dir")) return;
    expect(() => resolveToolSource("sneaky", [project], project, home)).toThrow(/outside push root/);
  });

  test("~/.prime, ~/.ssh and ~/.gnupg are refused even when a root contains them, also through a link", () => {
    const { home } = fakeHome();
    for (const d of [".prime", ".ssh", ".gnupg"]) {
      expect(() => resolveToolSource(join(home, d), [home], home, home)).toThrow(/sensitive directory/);
      expect(() => resolveToolSource(join(home, d, "x"), [home], home, home)).toThrow();
    }
    expect(() => resolveToolSource(join(home, ".ssh", "id_ed25519"), [home], home, home)).toThrow(/^sensitive directory/);
    if (tryLink(join(home, ".ssh"), join(home, "work", "shortcut"), "dir")) expect(() => resolveToolSource("work/shortcut", [home], home, home)).toThrow(/sensitive directory/);
  });

  test("a source that does not exist is said so", () => {
    const { home, project } = fakeHome();
    expect(() => resolveToolSource("nope", [project], project, home)).toThrow(/does not exist/);
  });
});

describe("the source of the command line", () => {
  test("may be anywhere: a person typed it", () => {
    const { home, project } = fakeHome();
    expect(resolveCliSource(project, "/", home)).toBe(project);
    expect(resolveCliSource("work/project", home, home)).toBe(project);
  });

  test("but not the places keys and this tool's own state are kept", () => {
    const { home } = fakeHome();
    for (const d of [".prime", ".ssh", ".gnupg"]) expect(() => resolveCliSource(join(home, d), "/", home)).toThrow(/sensitive directory/);
    expect(() => resolveCliSource(join(home, ".ssh", "id_ed25519"), "/", home)).toThrow(/sensitive directory/);
    if (tryLink(join(home, ".gnupg"), join(home, "link"), "dir")) expect(() => resolveCliSource("link", home, home)).toThrow(/sensitive directory/);
  });
});

describe("a machine whose paths do not tell upper from lower case", () => {
  test("a home that is spelt in another case is still the home, and its keys are still refused", () => {
    if (process.platform !== "win32" && process.platform !== "darwin") return;
    const { home, project } = fakeHome();
    const shouted = home.toUpperCase();
    expect(() => resolveCliSource(join(home, ".ssh"), "/", shouted)).toThrow(/sensitive directory/);
    expect(pushRoots({ cwd: home, home: shouted, flags: [], http: false }).off).toMatch(/too broad/);
    expect(pushRoots({ cwd: project, home: shouted, flags: [], http: false })).toEqual({ roots: [project] });
  });
});
