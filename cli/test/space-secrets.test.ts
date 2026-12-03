// What a process in a space can see of its tokens, and what the container is allowed to do: the entrypoint gives the tool server
// the PATH of each token file (an image that reads them) and not the value; the container drops three capabilities; the version is 7.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SpaceEntry } from "../src/config.ts";
import { ENTRYPOINT_VERSION, SPACE_DROPPED_CAPS, appleCapDrop, appleTakesCapDrop, appleVersionOf, containerArgs, entrypointScript, spaceNeedsRefresh } from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const LOCAL = "local-token-VALUE-1f2e3d";
const GATEWAY = "gateway-token-VALUE-9a8b7c";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-space-secrets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const space = (extra: Partial<SpaceEntry> = {}): SpaceEntry =>
  ({ id: "s1", runtime: "podman", image: "img", mode: "ephemeral", container: "c1", token: LOCAL, port: 7777, ...extra }) as unknown as SpaceEntry;
const exposed = space({ expose: true, gateway: "https://gw.acme.example", gateway_device: "anon-1", remote_token: GATEWAY });

const OLD_HELP = "--port <n>  port\n--token <s>  token\n--gateway-token <s>  gateway credential\n--callers <file>  keys\n--caller-state <dir>  state";
const NEW_HELP = OLD_HELP + "\n--token-file <path>  Read that token from a file\n--gateway-token-file <path>\n  Read that credential from a file";

interface Started {
  args: string[];
  env: string;
  tokenFile: string;
  gatewayFile: string;
}

/** The entrypoint, run by sh with a stand-in `prime` that prints this help and records its arguments and its environment. */
function start(script: string, help: string, opts: { helpFails?: boolean } = {}): Started {
  const root = join(dir, "run");
  mkdirSync(root, { recursive: true });
  const fake = join(root, "prime");
  const out = join(root, "args");
  const envOut = join(root, "env");
  writeFileSync(
    fake,
    `#!/bin/sh\nif [ "$2" = "--help" ]; then ${opts.helpFails ? "exit 1" : `printf '%s\\n' ${JSON.stringify(help)}; exit 0`}; fi\nprintf '%s\\n' "$@" > ${out}\nenv > ${envOut}\n`,
    { mode: 0o755 },
  );
  const tokenFile = join(root, "token");
  const gatewayFile = join(root, "gateway-token");
  writeFileSync(tokenFile, LOCAL + "\n");
  writeFileSync(gatewayFile, GATEWAY + "\n");
  const patched = script.replaceAll("/usr/local/bin/prime", fake).replaceAll("/run/prime/gateway-token", gatewayFile).replaceAll("/run/prime/token", tokenFile);
  const r = Bun.spawnSync(["/bin/sh", "-c", patched], { stdout: "pipe", stderr: "pipe", timeout: 30_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  expect(r.stderr.toString()).toBe("");
  expect(r.exitCode).toBe(0);
  return { args: readFileSync(out, "utf8").trim().split("\n"), env: readFileSync(envOut, "utf8"), tokenFile, gatewayFile };
}

describe.skipIf(process.platform === "win32")("the entrypoint of version 7", () => {
  test("an image that reads token files is given the paths: no token value in an argument or in the environment", () => {
    for (const script of [entrypointScript(exposed, "acme", true), entrypointScript(exposed, "acme")]) {
      const r = start(script, NEW_HELP);
      expect(r.args).toContain("--token-file");
      expect(r.args[r.args.indexOf("--token-file") + 1]).toBe(r.tokenFile);
      expect(r.args[r.args.indexOf("--gateway-token-file") + 1]).toBe(r.gatewayFile);
      expect(r.args).not.toContain("--token");
      expect(r.args).not.toContain("--gateway-token");
      expect(r.args.join(" ")).not.toContain(LOCAL);
      expect(r.args.join(" ")).not.toContain(GATEWAY);
      expect(r.env).not.toContain(LOCAL);
      expect(r.env).not.toContain(GATEWAY);
      expect(r.env).not.toContain("PRIME_CHILD_DEVICE_TOKEN");
      expect(r.env).not.toContain("PRIME_SPACE_TOKEN");
      expect(r.args).toContain("--gateway");
    }
  });

  test("a space that is not exposed has no gateway token at all", () => {
    const r = start(entrypointScript(space(), "acme", true), NEW_HELP);
    expect(r.args).toContain("--token-file");
    expect(r.args).not.toContain("--gateway-token-file");
    expect(r.args).not.toContain("--gateway");
  });

  test("an image made before, that does not read them, is started as it always was: the token as an argument, the gateway token in the environment", () => {
    for (const script of [entrypointScript(exposed, "acme", false), entrypointScript(exposed, "acme")]) {
      const r = start(script, OLD_HELP);
      expect(r.args[r.args.indexOf("--token") + 1]).toBe(LOCAL);
      expect(r.args).not.toContain("--token-file");
      expect(r.args).not.toContain("--gateway-token-file");
      expect(r.env).toContain("PRIME_CHILD_DEVICE_TOKEN=" + GATEWAY);
    }
  });

  test("an image whose help cannot be read is the old way too, not a space without a token", () => {
    const r = start(entrypointScript(exposed, "acme"), "", { helpFails: true });
    expect(r.args[r.args.indexOf("--token") + 1]).toBe(LOCAL);
  });

  test("an image that has only --gateway-token-file in its help is not mistaken for one that has --token-file", () => {
    const r = start(entrypointScript(space(), "acme"), OLD_HELP + "\n--gateway-token-file <path>  x");
    expect(r.args).toContain("--token");
    expect(r.args).not.toContain("--token-file");
  });

  test("when the image says what it has, the script does not ask: the static text is the one or the other", () => {
    const yes = entrypointScript(exposed, "acme", true);
    const no = entrypointScript(exposed, "acme", false);
    expect(yes).toContain("--token-file /run/prime/token");
    expect(yes).toContain("--gateway-token-file /run/prime/gateway-token");
    expect(yes).not.toContain("cat /run/prime/token");
    expect(yes).not.toContain("cat /run/prime/gateway-token");
    expect(yes).not.toContain("PRIME_CHILD_DEVICE_TOKEN");
    expect(no).not.toContain("--token-file");
    expect(no).toContain("cat /run/prime/token");
    expect(no).toContain("export PRIME_CHILD_DEVICE_TOKEN=$(cat /run/prime/gateway-token)");
    // undecided: both, chosen from the help of the prime in the image
    const either = entrypointScript(exposed, "acme");
    expect(either).toContain("--token-file /run/prime/token");
    expect(either).toContain("cat /run/prime/token");
    expect(either).toContain('case "$help" in *\'--token-file <path>\'*)');
  });

  test("no script has a token value in it, and a missing file still says what to run", () => {
    for (const known of [true, false, undefined]) {
      const script = entrypointScript(exposed, "acme", known);
      expect(script).not.toContain(LOCAL);
      expect(script).not.toContain(GATEWAY);
      expect(script).toContain("prime spaces start acme");
    }
  });
});

describe("what a space's container is made with", () => {
  const podman = { kind: "podman", bin: "podman" } as const;
  const apple = { kind: "apple", bin: "container" } as const;
  const secret = join(tmpdir(), "prime-secret-dir");
  const pairs = (args: string[], flag: string): string[] => args.flatMap((a, i) => (a === flag ? [args[i + 1]!] : []));

  test("podman drops SETPCAP and nothing else, with or without limits", () => {
    for (const limits of [true, false]) {
      const args = containerArgs(podman, exposed, "img", secret, limits, "acme");
      expect(pairs(args, "--cap-drop")).toEqual(["SETPCAP"]);
      expect(args).not.toContain("--cap-add");
      expect(args).not.toContain("--privileged");
      expect(pairs(args, "--security-opt")).toEqual(["no-new-privileges"]);
    }
    expect([...SPACE_DROPPED_CAPS.podman]).toEqual(["SETPCAP"]);
  });

  test("Apple's runtime drops SETPCAP, MKNOD and AUDIT_WRITE, by bare upper-case names, and keeps NET_RAW for ping", () => {
    const args = containerArgs({ ...apple, capDrop: true }, exposed, "img", secret, true, "acme");
    expect(pairs(args, "--cap-drop")).toEqual(["SETPCAP", "MKNOD", "AUDIT_WRITE"]);
    expect(args).not.toContain("--cap-add");
    expect(args).not.toContain("--security-opt");
    expect(pairs(args, "--cap-drop")).not.toContain("NET_RAW");
    // before the image: after it they would be arguments of the container's command
    expect(args.lastIndexOf("--cap-drop")).toBeLessThan(args.indexOf("img"));
  });

  test("an Apple runtime that is not known to take --cap-drop (unset, or older than 0.12.0) is started without any drop", () => {
    for (const runtime of [apple, { ...apple, capDrop: false }]) {
      const args = containerArgs(runtime, exposed, "img", secret, true, "acme");
      expect(args).not.toContain("--cap-drop");
      expect(args).toContain("prime.entrypoint=7");
    }
    // the drops of podman do not depend on it
    expect(pairs(containerArgs({ ...podman, capDrop: false }, exposed, "img", secret, true, "acme"), "--cap-drop")).toEqual(["SETPCAP"]);
  });

  test("--cap-drop is taken from container 0.12.0: 0.11 no, 0.12 yes, 1.0.0 yes, a version that cannot be read no", () => {
    expect(appleTakesCapDrop("container CLI version 0.11.0 (build: release, commit: 1a2b3c4)")).toBe(false);
    expect(appleTakesCapDrop("container CLI version 0.11.9")).toBe(false);
    expect(appleTakesCapDrop("container CLI version 0.5.0")).toBe(false);
    expect(appleTakesCapDrop("container CLI version 0.12.0 (build: release, commit: 0f9e8d7)")).toBe(true);
    expect(appleTakesCapDrop("container CLI version 0.12.3")).toBe(true);
    expect(appleTakesCapDrop("container CLI version 0.100.0")).toBe(true);
    expect(appleTakesCapDrop("container CLI version 1.0.0 (build: release)")).toBe(true);
    expect(appleTakesCapDrop("container CLI version 10.0.0")).toBe(true);
    expect(appleTakesCapDrop("")).toBe(false);
    expect(appleTakesCapDrop("container version unknown")).toBe(false);
    expect(appleTakesCapDrop("version 12")).toBe(false);
  });

  test("the number after the word \"version\" is the one read; the first x.y.z is only for a text that has no such word", () => {
    // a build or commit id that looks like a version comes first: reading the first x.y.z would say 0.1.0 (no)
    expect(appleTakesCapDrop("container 0.1.0-abc build; CLI version 1.0.0")).toBe(true);
    expect(appleTakesCapDrop("container 9.9.9 build; CLI version 0.11.0")).toBe(false);
    expect(appleVersionOf("container 0.1.0 build; CLI version v1.2.3")).toEqual([1, 2, 3]);
    // no word "version": the first one
    expect(appleVersionOf("container 0.12.1 (build 3.4.5)")).toEqual([0, 12, 1]);
    expect(appleTakesCapDrop("container 0.12.1")).toBe(true);
    expect(appleTakesCapDrop("container 0.11.1")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("the runtime is asked once per binary, and what it says is the answer; one that cannot answer is no", () => {
    const fake = (name: string, body: string): string => {
      const path = join(dir, name);
      writeFileSync(path, "#!/bin/sh\n" + body + "\n");
      chmodSync(path, 0o755);
      return path;
    };
    const counter = join(dir, "count");
    const old = fake("container-old", `echo x >> '${counter}'; echo "container CLI version 0.11.0"`);
    const fresh = fake("container-new", `echo x >> '${counter}'; echo "container CLI version 1.0.0"`);
    const broken = fake("container-broken", "exit 3");
    const garbled = fake("container-garbled", 'echo "something else"');
    // a failing `--version` that still printed a release is not an answer: no drops
    const failing = fake("container-failing", 'echo "container CLI version 1.0.0"; exit 2');
    expect(appleCapDrop(old)).toBe(false);
    expect(appleCapDrop(fresh)).toBe(true);
    expect(appleCapDrop(fresh)).toBe(true);
    expect(appleCapDrop(old)).toBe(false);
    expect(readFileSync(counter, "utf8").trim().split("\n").length).toBe(2);
    expect(appleCapDrop(broken)).toBe(false);
    expect(appleCapDrop(garbled)).toBe(false);
    expect(appleCapDrop(failing)).toBe(false);
  });

  test("both ways of finding the Apple runtime go through the one that asks", () => {
    const text = readFileSync(join(import.meta.dir, "..", "src", "spaces.ts"), "utf8");
    expect(text.match(/appleRuntime\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(text).not.toMatch(/return \{ kind, bin: "container"/);
    expect(text).toContain('capDrop: appleCapDrop("container")');
  });

  test("what is left of each runtime's default set is what apt, dpkg, chown, su and npm -g need", () => {
    const podmanDefaults = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT"];
    const appleDefaults = [...podmanDefaults, "MKNOD", "AUDIT_WRITE", "NET_RAW"];
    const left = (defaults: string[], dropped: readonly string[]) => defaults.filter((c) => !dropped.includes(c));
    expect(left(podmanDefaults, SPACE_DROPPED_CAPS.podman)).toEqual(["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "NET_BIND_SERVICE", "SETFCAP", "SETGID", "SETUID", "SYS_CHROOT"]);
    expect(left(appleDefaults, SPACE_DROPPED_CAPS.apple)).toEqual([...left(podmanDefaults, ["SETPCAP"]), "NET_RAW"]);
    for (const dropped of [SPACE_DROPPED_CAPS.podman, SPACE_DROPPED_CAPS.apple]) {
      // dpkg: CHOWN DAC_OVERRIDE FOWNER FSETID; apt's _apt sandbox user: SETUID SETGID; `unshare -r` and nested sandboxes: SETFCAP; sshd privsep: SYS_CHROOT
      for (const needed of ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETUID", "SETGID", "SETFCAP", "SYS_CHROOT", "KILL", "NET_BIND_SERVICE"]) expect(dropped).not.toContain(needed);
    }
  });

  test("no token is in the arguments of either runtime, and the container is labelled 7", () => {
    for (const runtime of [podman, apple]) {
      for (const tokenFiles of [true, false, undefined]) {
        const args = containerArgs(runtime, exposed, "img", secret, true, "acme", tokenFiles);
        expect(args.join("\n")).not.toContain(LOCAL);
        expect(args.join("\n")).not.toContain(GATEWAY);
        expect(args).toContain("prime.entrypoint=7");
        expect(args[args.length - 1]).toBe(entrypointScript(exposed, "acme", tokenFiles));
      }
    }
    expect(ENTRYPOINT_VERSION).toBe(7);
  });

  test("a container made with 6 is recreated, one made with 7 is not", () => {
    const s = (entrypoint: number) => ({ ...exposed, image: "img", entrypoint }) as SpaceEntry;
    expect(spaceNeedsRefresh(s(6), "img")).toBe(true);
    expect(spaceNeedsRefresh(s(7), "img")).toBe(false);
  });
});
