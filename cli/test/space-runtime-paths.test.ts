// A runtime that is installed in a standard place is found when the PATH (a non-login ssh shell's) does not name it.
import { afterEach, beforeEach, expect, test as bunTest } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { STANDARD_BIN_DIRS, whichRuntime } from "../src/spaces.ts";

// The programs here are shell scripts; the lookup is not made on Windows at all.
const test = bunTest.skipIf(process.platform === "win32");

let dir: string;
let savedPath: string | undefined;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "acme-runtime-")));
  savedPath = process.env.PATH;
});
afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

function program(where: string, name: string): string {
  mkdirSync(where, { recursive: true });
  const file = join(where, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return file;
}

test("the standard install dirs are the ones of Docker Desktop and Homebrew", () => {
  expect([...STANDARD_BIN_DIRS]).toEqual(["/usr/local/bin", "/opt/homebrew/bin", "/Applications/Docker.app/Contents/Resources/bin"]);
});

test("on the PATH: found there, and the PATH is not touched", () => {
  const onPath = program(join(dir, "path"), "acmerun");
  program(join(dir, "std"), "acmerun");
  process.env.PATH = join(dir, "path");
  expect(whichRuntime("acmerun", [join(dir, "std")])).toBe(onPath);
  expect(process.env.PATH).toBe(join(dir, "path"));
});

test("not on a bare PATH: found in a standard dir, which is added to the end of the PATH so the program can be run by its name", () => {
  const std = join(dir, "std");
  const file = program(std, "acmerun");
  process.env.PATH = "/usr/bin" + delimiter + "/bin";
  expect(whichRuntime("acmerun", [join(dir, "nowhere"), std])).toBe(file);
  expect(process.env.PATH).toBe("/usr/bin" + delimiter + "/bin" + delimiter + std);
  // and by its name now
  expect(Bun.which("acmerun", { PATH: process.env.PATH })).toBe(file);
  // asked again, the dir is not added twice
  expect(whichRuntime("acmerun", [std])).toBe(file);
  expect(process.env.PATH!.split(delimiter).filter((d) => d === std).length).toBe(1);
});

test("an empty PATH gets the dir alone; a program that is nowhere stays missing and the PATH is not changed", () => {
  const std = join(dir, "std");
  program(std, "acmerun");
  process.env.PATH = "";
  expect(whichRuntime("acmerun", [std])).toBeDefined();
  expect(process.env.PATH).toBe(std);
  process.env.PATH = "/usr/bin";
  expect(whichRuntime("acme-no-such-runtime", [std])).toBeUndefined();
  expect(process.env.PATH).toBe("/usr/bin");
});

test("a file in a standard dir that is not executable is not a runtime", () => {
  const std = join(dir, "std");
  mkdirSync(std, { recursive: true });
  writeFileSync(join(std, "acmerun"), "not a program");
  process.env.PATH = "/usr/bin";
  expect(whichRuntime("acmerun", [std])).toBeUndefined();
});
