// podman calls that can start the network's helpers (aardvark-dns) run in a systemd scope of their own, and fall back to a plain call
// where there is no user systemd. The programs here are scripts that write down how they were called: no real podman or systemd.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isScopeFailure, podmanWords, scopedCommand, spawnsNetworkHelper, useScopeProbe, userScopeAvailable } from "../src/space-runtime.ts";
import { runtimeExec } from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let dir: string;
let restore: (() => void) | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-space-runtime-"));
});
afterEach(() => {
  restore?.();
  restore = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  chmodSync(file, 0o755);
  return file;
}

const linux = { platform: "linux", which: () => "/usr/bin/systemd-run", bus: () => "/run/user/1000/bus" };

describe("which podman calls need a scope", () => {
  test("the ones that start a container or reload its network do; the rest do not", () => {
    for (const args of [["run", "-d", "x"], ["start", "c"], ["restart", "c"], ["--cgroup-manager=cgroupfs", "start", "c"], ["network", "reload", "c"], ["network", "connect", "n", "c"]]) {
      expect(spawnsNetworkHelper(args)).toBe(true);
    }
    for (const args of [["inspect", "c"], ["network", "create", "n"], ["network", "rm", "n"], ["stop", "c"], ["rm", "-f", "c"], ["info"], ["exec", "c", "ls"], []]) {
      expect(spawnsNetworkHelper(args)).toBe(false);
    }
    expect(podmanWords(["--cgroup-manager=cgroupfs", "start", "c"])).toEqual(["start", "c"]);
  });

  test("a scope is made on Linux with systemd-run and a user bus, and nowhere else", () => {
    expect(scopedCommand("podman", ["start", "c"], linux)).toEqual(["systemd-run", "--user", "--scope", "--quiet", "podman", "start", "c"]);
    expect(scopedCommand("podman", ["inspect", "c"], linux)).toBeUndefined();
    expect(userScopeAvailable({ ...linux, platform: "darwin" })).toBe(false);
    expect(userScopeAvailable({ ...linux, which: () => undefined })).toBe(false);
    expect(userScopeAvailable({ ...linux, bus: () => undefined })).toBe(false);
    expect(scopedCommand("podman", ["start", "c"], { ...linux, bus: () => undefined })).toBeUndefined();
  });

  test("a failure of the scope is told from a failure of podman", () => {
    expect(isScopeFailure("Failed to connect to bus: No medium found\n")).toBe(true);
    expect(isScopeFailure("Failed to start transient scope unit: Access denied")).toBe(true);
    expect(isScopeFailure("Error: crun: cannot start: Failed to connect to bus")).toBe(false);
    expect(isScopeFailure("Error: name \"c\" is already in use")).toBe(false);
  });
});

// The programs here are shell scripts: not on Windows (where there is neither podman nor systemd-run).
describe.skipIf(process.platform === "win32")("a space's podman call", () => {
  test("a start is made under systemd-run --user --scope --quiet; an inspect is made as it is", () => {
    const log = join(dir, "log");
    const podman = script("podman", `echo "podman $*" >> ${log}`);
    const run = script("systemd-run", `echo "systemd-run $*" >> ${log}; shift 3; exec "$@"`);
    restore = useScopeProbe({ ...linux, systemdRun: run });
    expect(runtimeExec({ kind: "podman", bin: podman }, ["start", "c1"]).code).toBe(0);
    expect(runtimeExec({ kind: "podman", bin: podman }, ["inspect", "c1"]).code).toBe(0);
    expect(runtimeExec({ kind: "podman", bin: podman }, ["network", "reload", "c1"]).code).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "systemd-run --user --scope --quiet " + podman + " start c1",
      "podman start c1",
      "podman inspect c1",
      "systemd-run --user --scope --quiet " + podman + " network reload c1",
      "podman network reload c1",
    ]);
  });

  test("without a user systemd the call is the plain one", () => {
    const log = join(dir, "log");
    const podman = script("podman", `echo "podman $*" >> ${log}`);
    restore = useScopeProbe({ ...linux, bus: () => undefined, systemdRun: join(dir, "missing") });
    expect(runtimeExec({ kind: "podman", bin: podman }, ["start", "c1"]).code).toBe(0);
    expect(readFileSync(log, "utf8").trim()).toBe("podman start c1");
  });

  test("a scope that cannot be made falls back to the plain call once; podman's own failure is not repeated", () => {
    const log = join(dir, "log");
    const podman = script("podman", `echo "podman $*" >> ${log}; if [ "$2" = fail ]; then echo "Error: nope" >&2; exit 3; fi`);
    const run = script("systemd-run", `echo "systemd-run $*" >> ${log}; echo "Failed to connect to bus: No such file or directory" >&2; exit 1`);
    restore = useScopeProbe({ ...linux, systemdRun: run });
    const ok = runtimeExec({ kind: "podman", bin: podman }, ["start", "c1"]);
    expect(ok.code).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["systemd-run --user --scope --quiet " + podman + " start c1", "podman start c1"]);
    // podman failing inside a good scope is its own answer.
    writeFileSync(log, "");
    const good = script("systemd-run2", `echo "scope" >> ${log}; shift 3; exec "$@"`);
    restore();
    restore = useScopeProbe({ ...linux, systemdRun: good });
    const bad = runtimeExec({ kind: "podman", bin: podman }, ["run", "fail"]);
    expect(bad.code).toBe(3);
    expect(bad.err).toContain("Error: nope");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["scope", "podman run fail"]);
  });
});
