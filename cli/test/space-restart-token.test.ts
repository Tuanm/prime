// A container that the runtime restarts by itself (podman restart, a reboot) finds no token: prime removes the files once the space is ready.
// The entrypoint then says what to run, instead of a bare "cat: No such file", and prime's own start writes the files again.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SpaceEntry } from "../src/config.ts";
import { ENTRYPOINT_VERSION, containerArgs, entrypointScript, spaceNeedsRefresh } from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-restart-token-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = { id: "s", runtime: "podman", image: "img", mode: "persistent", container: "c1", token: "t", port: 7777 } as SpaceEntry;
const exposed = { ...base, fleet: "acme", gateway: "https://gw.acme.example", gateway_device: "dev-1" } as SpaceEntry;

/** The entrypoint run by a shell with the secret mount pointed at a scratch directory (the container's /run/prime is not here). */
function run(script: string, files: Record<string, string>): { code: number; err: string } {
  const secrets = join(dir, "prime");
  mkdirSync(secrets, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(secrets, name), text);
  const proc = Bun.spawnSync({ cmd: ["sh", "-c", script.replaceAll("/run/prime/", secrets + "/").replaceAll("/usr/local/bin/prime", join(dir, "no-prime"))], stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 30_000 });
  return { code: proc.exitCode ?? 1, err: proc.stderr.toString() };
}

// The entrypoint is a shell script of the container: it is run by `sh`, which is not on Windows.
describe.skipIf(process.platform === "win32")("a restart by the runtime", () => {
  test("a missing token is said plainly, with the command that starts the space", () => {
    const r = run(entrypointScript(base, "acme"), {});
    expect(r.code).toBe(78);
    expect(r.err).toContain("prime spaces start acme");
    expect(r.err).not.toContain("cat:");
    expect(r.err).toContain("restart by the container runtime");
  });

  test("an empty token file is the same; one with a token goes on", () => {
    expect(run(entrypointScript(base, "acme"), { token: "" }).code).toBe(78);
    const ok = run(entrypointScript(base, "acme"), { token: "abc\n" });
    expect(ok.err).not.toContain("prime spaces start");
  });

  test("an exposed space needs its gateway token too, and says the same", () => {
    const r = run(entrypointScript(exposed, "acme"), { token: "abc\n" });
    expect(r.code).toBe(78);
    expect(r.err).toContain("gateway-token is missing");
    expect(r.err).toContain("prime spaces start acme");
    expect(run(entrypointScript(exposed, "acme"), { token: "abc\n", "gateway-token": "g\n" }).err).not.toContain("prime spaces start");
  });

  test("the name of the space reaches the container's command, and a container made before is recreated by an update", () => {
    const args = containerArgs({ kind: "podman", bin: "podman" }, base, "img", join(dir, "secret"), true, "acme");
    expect(args[args.length - 1]).toContain("prime spaces start acme");
    expect(spaceNeedsRefresh({ ...base, entrypoint: ENTRYPOINT_VERSION - 1 } as SpaceEntry, "img")).toBe(true);
    expect(ENTRYPOINT_VERSION).toBeGreaterThanOrEqual(4);
  });
});
