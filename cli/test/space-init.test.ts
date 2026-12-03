// A space's container runs under an init. Without one, the orphans of a tool call (a browser, a build service, a background job) are re-parented
// to the tool server as PID 1, which never waits for them: they stay as zombies until the container's process limit is reached and nothing can start.
// Nothing here runs a container runtime: the arguments are read, and the bootstrap is run by `sh` with a fake init.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SpaceEntry } from "../src/config.ts";
import { FLEET_PUSH_MIN_ENTRYPOINT } from "../src/fleet-push-host.ts";
import { ENTRYPOINT_VERSION, SPACE_INIT, containerArgs, entrypointScript, initBootstrap, spaceInitNote, spaceNeedsRefresh } from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-space-init-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const persistent = { id: "s", runtime: "podman", image: "img", mode: "persistent", container: "c1", token: "t", port: 7777, volume: "v" } as SpaceEntry;
const fleet = { ...persistent, fleet: "acme", gateway: "https://gw.acme.example", gateway_device: "dev-1" } as SpaceEntry;
const exposed = { ...persistent, expose: true, gateway: "https://gw.acme.example", gateway_device: "dev-1" } as SpaceEntry;
const RUNTIMES = [
  { kind: "podman", bin: "podman" },
  { kind: "docker", bin: "docker" },
  { kind: "apple", bin: "container" },
] as const;

describe("the image", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "..", "spaces", "Dockerfile"), "utf8").replaceAll("\r\n", "\n");

  test("has tini, and its own entrypoint starts under it", () => {
    expect(dockerfile).toMatch(/apt-get install[^\n]*\\\n(?:[^\n]*\\\n)*[^\n]*\btini\b/);
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/tini", "-s", "--"]');
    expect(dockerfile).toContain('exec /usr/local/bin/prime code-mcp --bind 0.0.0.0 --port 7777 --token \\"$PRIME_SPACE_TOKEN\\""]');
    expect(SPACE_INIT).toBe("/usr/bin/tini");
  });
});

describe("the container's command", () => {
  test("is the init bootstrap and then the entrypoint script, on every runtime and every kind of space", () => {
    for (const runtime of RUNTIMES) {
      for (const space of [persistent, fleet, exposed]) {
        for (const limits of [true, false]) {
          const args = containerArgs(runtime, space, "img", join(dir, "secret"), limits, "acme");
          const at = args.indexOf("img");
          // --entrypoint is /bin/sh and what follows the image is `-c <bootstrap> <script>`: the script is $0 of the bootstrap
          expect(args[args.indexOf("--entrypoint") + 1]).toBe("/bin/sh");
          expect(args.slice(at + 1)).toEqual(["-c", initBootstrap(space, "acme"), entrypointScript(space, "acme")]);
          expect(args[at + 2]).toContain(SPACE_INIT + " -s -- /bin/sh -c");
          // nothing replaces the entrypoint with a command that is not under the init
          expect(args.filter((a) => a === "--entrypoint")).toHaveLength(1);
        }
      }
    }
  });

  test("the script of the space is not changed by the init: it still reads its token file and execs the tool server", () => {
    const script = entrypointScript(fleet, "acme");
    expect(script).toContain("exec /usr/local/bin/prime code-mcp");
    expect(script).toContain("/run/prime/token");
    expect(script).not.toContain("tini");
  });
});

// The bootstrap is a shell script of the container: it is run by `sh`, which is not on Windows.
describe.skipIf(process.platform === "win32")("the bootstrap", () => {
  /** Run the bootstrap with SPACE_INIT pointed at `init` (a file of the scratch directory, or one that is not there) and a script that prints a line. */
  function boot(init: string): { code: number; out: string; err: string } {
    const script = "echo script-ran \"$0\" >&2; echo script-out";
    const text = initBootstrap(persistent, "acme").replaceAll(SPACE_INIT, init);
    const proc = Bun.spawnSync({ cmd: ["/bin/sh", "-c", text, script], stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 });
    return { code: proc.exitCode ?? 1, out: proc.stdout.toString(), err: proc.stderr.toString() };
  }

  test("an image with the init runs the script as the init's child (the init gets -s -- /bin/sh -c <script>)", () => {
    const init = join(dir, "tini");
    const seen = join(dir, "seen");
    // a fake init: it records what it was given, then runs the command after `--` as the real one does
    writeFileSync(init, `#!/bin/sh\nprintf '%s\\n' "$@" > ${seen}\nwhile [ "$1" != -- ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(init, 0o755);
    const r = boot(init);
    expect(r.code).toBe(0);
    expect(r.out).toBe("script-out\n");
    expect(r.err).not.toContain("no init");
    expect(readFileSync(seen, "utf8").split("\n").slice(0, 4)).toEqual(["-s", "--", "/bin/sh", "-c"]);
  });

  test("an image made before the init was added still starts the script, and says what to run", () => {
    const r = boot(join(dir, "not-there"));
    expect(r.code).toBe(0);
    expect(r.out).toBe("script-out\n");
    expect(r.err).toContain("has no init");
    expect(r.err).toContain("Run: prime spaces upgrade acme");
  });

  test("the hint in the container names what fits the space: update for a fleet's, delete and create again for a persistent space on Apple's runtime", () => {
    const hint = (space: Pick<SpaceEntry, "fleet" | "mode" | "runtime">): string => {
      const text = initBootstrap(space, "acme").replaceAll(SPACE_INIT, join(dir, "not-there"));
      return Bun.spawnSync({ cmd: ["/bin/sh", "-c", text, "true"], stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 }).stderr.toString();
    };
    expect(hint(fleet)).toContain("Run: prime update");
    expect(hint(fleet)).not.toContain("spaces upgrade");
    expect(hint({ mode: "persistent", runtime: "apple" })).toContain("delete the space and create it again");
    expect(hint({ mode: "ephemeral", runtime: "apple" })).toContain("Run: prime spaces upgrade acme");
  });

  test("the exit status of the script is the status of the bootstrap, with and without the init", () => {
    const init = join(dir, "tini");
    writeFileSync(init, `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift\nexec "$@"\n`);
    chmodSync(init, 0o755);
    for (const path of [init, join(dir, "not-there")]) {
      const text = initBootstrap(persistent, "acme").replaceAll(SPACE_INIT, path);
      const proc = Bun.spawnSync({ cmd: ["/bin/sh", "-c", text, "exit 78"], stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 });
      expect(proc.exitCode).toBe(78);
    }
  });
});

// The real init, where the machine has one (the build of the image installs it; a developer's machine and a CI runner may not).
const realInit = ["/usr/bin/tini", "/usr/local/bin/tini", "/usr/bin/tini-static"].find((p) => existsSync(p));
describe.skipIf(process.platform !== "linux" || !realInit)("tini", () => {
  test("reaps the orphan of a tool call that nothing waits for", () => {
    // `sh` stands for the tool server: it starts a job that starts a grandchild and leaves, so the grandchild is an orphan; then it waits and counts
    // the zombies that are children of the init (as the init is the subreaper of this process tree, an orphan is re-parented to it).
    const script =
      'init=$PPID; (sleep 0.2 & sleep 0.2 & sleep 0.2 &) ; sleep 1; ' +
      'ps -eo ppid=,stat= | awk -v p="$init" \'$1 == p && $2 ~ /^Z/ { n++ } END { print n + 0 }\'';
    const proc = Bun.spawnSync({ cmd: [realInit!, "-s", "--", "/bin/sh", "-c", script], stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("0");
  });
});

describe("the version marker", () => {
  test("is 7, so an update recreates a fleet container made without the init (a space outside a fleet gets one by `spaces upgrade`)", () => {
    expect(ENTRYPOINT_VERSION).toBe(7);
    // `prime update` recreates a fleet space whose container was made with 5 even when the image is the same; the container carries the new label
    expect(spaceNeedsRefresh({ ...fleet, image: "img", entrypoint: 5 }, "img")).toBe(true);
    expect(spaceNeedsRefresh({ ...fleet, image: "img", entrypoint: ENTRYPOINT_VERSION }, "img")).toBe(false);
    expect(containerArgs({ kind: "podman", bin: "podman" }, fleet, "img", join(dir, "secret"))).toContain("prime.entrypoint=7");
  });

  test("a space outside a fleet made without the init is told what to run; a fleet space and a current one are not", () => {
    expect(spaceInitNote("acme", { ...persistent, entrypoint: 5 })).toContain("runs without an init");
    expect(spaceInitNote("acme", { ...persistent, entrypoint: 5 })).toContain("Run: prime spaces upgrade acme");
    expect(spaceInitNote("acme", persistent)).toContain("runs without an init");
    expect(spaceInitNote("acme", { ...persistent, runtime: "apple", entrypoint: 5 })).toContain("Back up /root/work");
    expect(spaceInitNote("acme", { ...persistent, runtime: "apple", mode: "ephemeral", entrypoint: 5 })).toContain("spaces upgrade acme");
    expect(spaceInitNote("acme", { ...fleet, entrypoint: 5 })).toBeUndefined();
    expect(spaceInitNote("acme", { ...persistent, entrypoint: ENTRYPOINT_VERSION })).toBeUndefined();
  });

  test("a persistent space made with 6 has the init and is told only about its tokens; an ephemeral one is made again by its next start", () => {
    const note = spaceInitNote("acme", { ...persistent, entrypoint: 6 });
    expect(note).toBeDefined();
    expect(note).not.toContain("without an init");
    expect(note).toContain("tokens");
    expect(note).toContain("argument and environment");
    expect(note).toContain("Run: prime spaces upgrade acme");
    expect(spaceInitNote("acme", { ...persistent, runtime: "apple", entrypoint: 6 })).toContain("Back up /root/work");
    expect(spaceInitNote("acme", { ...persistent, mode: "ephemeral", entrypoint: 6 })).toBeUndefined();
    expect(spaceInitNote("acme", { ...fleet, entrypoint: 6 })).toBeUndefined();
    // made before the init: both are said
    const both = spaceInitNote("acme", { ...persistent, entrypoint: 5 })!;
    expect(both).toContain("runs without an init");
    expect(both).toContain("tokens");
    expect(spaceInitNote("acme", { ...persistent, mode: "ephemeral", entrypoint: 5 })).not.toContain("tokens");
  });

  test("a fleet space made with 5 keeps offering push: the minimum is not raised", () => {
    expect(FLEET_PUSH_MIN_ENTRYPOINT).toBe(4);
    expect(FLEET_PUSH_MIN_ENTRYPOINT).toBeLessThan(ENTRYPOINT_VERSION);
  });
});
