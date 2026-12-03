// The codespace images (cli/spaces/Dockerfile: full and slim) and what builds and checks them. Nothing here builds an
// image: the Dockerfile and the workflows are read as data, the start command is run by `sh`, and the size report is
// run against an image layout made here. The image itself is built and run by the "Space images" job of ci.yml.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { applyTestTimeout } from "./setup";
import { SYNC_CHILD_MS } from "./sync-limit";

applyTestTimeout();

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(ROOT, "..");
const SPACES = join(ROOT, "spaces");
const dockerfile = readFileSync(join(SPACES, "Dockerfile"), "utf8").replaceAll("\r\n", "\n");
const posix = process.platform !== "win32";

/** The text of one build stage: from its FROM line to the next FROM. */
function stage(name: string): string {
  const parts = dockerfile.split(/^(?=FROM )/m);
  const found = parts.find((p) => new RegExp("^FROM \\S+ AS " + name + "\\n").test(p));
  if (!found) throw new Error("no stage " + name);
  return found;
}

/** What a stage installs with apt, with the continuation lines joined. */
function packagesOf(text: string): string[] {
  const joined = text.replace(/\\\n/g, " ");
  return [...joined.matchAll(/apt-get install -y --no-install-recommends ([^&\n]+)/g)].flatMap((m) => m[1]!.trim().split(/\s+/));
}

function toolsOf(name: string): string[] {
  const m = stage(name).match(/^ARG TOOLS="([^"]+)"$/m);
  if (!m) throw new Error("no TOOLS in " + name);
  return m[1]!.split(" ");
}

/** The package a command comes from, where it is not the command's own name. */
const PACKAGE_OF: Record<string, string> = { rg: "ripgrep", ssh: "openssh-client", awk: "gawk", ps: "procps", find: "findutils", sed: "sed" };

describe("the targets", () => {
  test("slim and full are targets of one file, each from its own packages", () => {
    expect(dockerfile).toMatch(/^FROM slim-tools AS slim$/m);
    expect(dockerfile).toMatch(/^FROM full-tools AS full$/m);
    expect(dockerfile).toMatch(/^FROM slim-tools AS full-tools$/m);
  });

  test("slim leaves out git (and so perl), ssh and python3; full has them; both have bun", () => {
    const slim = packagesOf(stage("slim-tools"));
    const fullOnly = packagesOf(stage("full-tools"));
    for (const dropped of ["git", "openssh-client", "python3", "perl"]) {
      expect(slim).not.toContain(dropped);
    }
    for (const dropped of ["git", "ssh", "python3", "perl"]) expect(toolsOf("slim")).not.toContain(dropped);
    expect(toolsOf("slim")).toEqual(expect.arrayContaining(["bun", "bunx"]));
    expect(fullOnly).toEqual(expect.arrayContaining(["git", "openssh-client", "python3"]));
    // bun is in the layers both share, not in what only full adds
    expect(stage("slim-tools")).toContain("BUN_BE_BUN");
    expect(stage("full-tools")).not.toContain("BUN_BE_BUN");
  });

  test("slim keeps what the issue lists, and full has all of it as well", () => {
    const kept = ["bash", "ca-certificates", "curl", "coreutils", "findutils", "grep", "sed", "gawk", "procps", "jq", "ripgrep", "wget", "unzip", "tini"];
    expect(packagesOf(stage("slim-tools"))).toEqual(expect.arrayContaining(kept));
  });

  test("the commands a label promises are in the packages that stage has", () => {
    const slimPackages = packagesOf(stage("slim-tools"));
    const fullPackages = [...slimPackages, ...packagesOf(stage("full-tools"))];
    const providedByBun = ["bun", "bunx"];
    for (const [name, packages] of [["slim", slimPackages], ["full", fullPackages]] as const) {
      for (const tool of toolsOf(name)) {
        if (providedByBun.includes(tool)) continue;
        expect(packages).toContain(PACKAGE_OF[tool] ?? tool);
      }
    }
    // bun is both images', from prime itself
    for (const name of ["slim", "full"]) expect(toolsOf(name)).toEqual(expect.arrayContaining(providedByBun));
    // and nothing is promised twice, or in a different order than it is listed
    for (const name of ["slim", "full"]) expect(toolsOf(name)).toEqual([...new Set(toolsOf(name))].sort());
  });

  test("a build fails when a promised command is missing, before anything is pushed", () => {
    for (const name of ["slim", "full"]) {
      expect(stage(name)).toMatch(/for tool in \$TOOLS; do command -v "\$tool" >\/dev\/null \|\| \{ echo "\w+: \$tool is not in the image" >&2; exit 1; \}; done/);
    }
  });

  test("the contract labels are on both: the version from a build arg, the variant, the tools", () => {
    for (const name of ["slim", "full"]) {
      const text = stage(name);
      expect(text).toMatch(/^ARG VERSION=\S+$/m);
      expect(text).toContain('dev.tuanm.prime.version="${VERSION}"');
      expect(text).toContain('dev.tuanm.prime.space.variant="' + name + '"');
      expect(text).toContain('dev.tuanm.prime.space.tools="${TOOLS}"');
    }
  });

  test("bun is not installed a second time: no installer, no download in the image", () => {
    expect(dockerfile).not.toMatch(/bun\.sh/);
    expect(dockerfile).not.toMatch(/curl[^\n]*\|\s*(ba)?sh/);
    expect(dockerfile).not.toContain("/root/.bun");
  });

  test("bun and bunx are prime acting as bun, and bun upgrade cannot replace prime", () => {
    const full = stage("slim-tools");
    expect(full).toContain("export BUN_BE_BUN=1");
    expect(full).toContain('exec /usr/local/bin/prime "$@"');
    expect(full).toContain('exec /usr/local/bin/prime x "$@"');
    expect(full).toContain('case "${1-}" in upgrade)');
    expect(full).toContain("chmod 0755 /usr/local/bin/bun /usr/local/bin/bunx");
  });

  test("the wrappers do what the image says: run under sh with a stand-in for prime", () => {
    if (!posix) return;
    const dir = mkdtempSync(join(tmpdir(), "prime-bun-wrapper-"));
    try {
      // The wrappers as the Dockerfile writes them: the printf of each RUN, run for real.
      const run = stage("slim-tools").match(/RUN (printf '%s\\n'[\s\S]*?)\n\n/)![1]!.replace(/\/usr\/local\/bin\//g, dir + "/").replace(/\\\n/g, " ");
      mkdirSync(join(dir, "bin"));
      const made = spawnSync("sh", ["-c", run.replace(/chmod 0755[^\n]*$/, "chmod 0755 " + dir + "/bun " + dir + "/bunx")], { encoding: "utf8", timeout: SYNC_CHILD_MS });
      expect(made.status).toBe(0);
      // A prime that only says how it was called.
      const wrapperText = readFileSync(join(dir, "bun"), "utf8").replace("/usr/local/bin/prime", dir + "/prime");
      writeFileSync(join(dir, "bun"), wrapperText);
      writeFileSync(join(dir, "bunx"), readFileSync(join(dir, "bunx"), "utf8").replace("/usr/local/bin/prime", dir + "/prime"));
      writeFileSync(join(dir, "prime"), '#!/bin/sh\necho "BUN_BE_BUN=$BUN_BE_BUN args=$*"\n', { mode: 0o755 });
      const call = (tool: string, ...args: string[]) => spawnSync("sh", [join(dir, tool), ...args], { encoding: "utf8", timeout: SYNC_CHILD_MS, env: { PATH: process.env.PATH ?? "" } });
      expect(call("bun", "run", "a.ts").stdout.trim()).toBe("BUN_BE_BUN=1 args=run a.ts");
      expect(call("bunx", "cowsay", "hi").stdout.trim()).toBe("BUN_BE_BUN=1 args=x cowsay hi");
      const upgrade = call("bun", "upgrade");
      expect(upgrade.status).toBe(1);
      expect(upgrade.stdout).toBe("");
      expect(upgrade.stderr).toContain("bun upgrade is not available");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the binary and the labels come after the packages, so a release reuses the package layers", () => {
    for (const name of ["slim", "full"]) {
      const text = stage(name);
      expect(text.indexOf("COPY --chmod=0755")).toBeGreaterThan(0);
      expect(text).not.toMatch(/apt-get/);
    }
  });
});

describe("how the image starts", () => {
  test("it keeps the tini entrypoint, the work directory and PRIME_SPACE, in both variants", () => {
    const base = stage("slim-tools");
    expect(base).toContain('ENTRYPOINT ["/usr/bin/tini", "-s", "--"]');
    expect(base).toMatch(/^WORKDIR \/root\/work$/m);
    expect(base).toMatch(/^ENV PRIME_SPACE=1$/m);
    expect(base).toMatch(/^ENV HOME=\/root$/m);
    // full and slim build on it and set none of those again
    for (const name of ["slim", "full", "full-tools"]) expect(stage(name)).not.toMatch(/^(ENTRYPOINT|WORKDIR|ENV) /m);
  });

  // The command the image runs by itself, as `sh` runs it (the CLI never uses it: it starts the image with its own entrypoint).
  const cmd = (() => {
    const m = dockerfile.match(/^CMD (\[.*\])$/m);
    if (!m) throw new Error("no CMD");
    return JSON.parse(m[1]!) as string[];
  })();

  test("without a token it does not start a server: it says what to set and exits non-zero", () => {
    if (!posix) return;
    expect(cmd.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    for (const env of [{}, { PRIME_SPACE_TOKEN: "" }]) {
      const r = spawnSync("sh", ["-c", cmd[2]!], { encoding: "utf8", timeout: SYNC_CHILD_MS, env: { PATH: process.env.PATH ?? "", ...env } });
      expect(r.status).toBe(64);
      expect(r.stderr).toContain("PRIME_SPACE_TOKEN");
    }
  });

  test("with a token it starts the tool server on 0.0.0.0 with that token", () => {
    if (!posix) return;
    const dir = mkdtempSync(join(tmpdir(), "prime-cmd-"));
    try {
      const fake = join(dir, "prime");
      writeFileSync(fake, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
      const r = spawnSync("sh", ["-c", cmd[2]!.replace("/usr/local/bin/prime", fake)], { encoding: "utf8", timeout: SYNC_CHILD_MS, env: { PATH: process.env.PATH ?? "", PRIME_SPACE_TOKEN: "acme-token" } });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe("code-mcp --bind 0.0.0.0 --port 7777 --token acme-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the release workflow", () => {
  const text = readFileSync(join(REPO, ".github", "workflows", "release-cli.yml"), "utf8").replaceAll("\r\n", "\n");
  type Job = { needs?: string; if?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; steps: { name?: string; run?: string; uses?: string }[] };
  const workflow = Bun.YAML.parse(text) as { jobs: Record<string, Job> };

  test("both variants are built for both architectures and pushed under the tags the CLI and the docs name", () => {
    const step = workflow.jobs.release!.steps.find((s) => s.name === "Build and push the space images")!;
    expect(step.run).toContain("for target in full slim");
    expect(step.run).toContain('--target "$target"');
    expect(step.run).toContain('for pair in amd64:x64 arm64:arm64');
    expect(step.run).toContain('suffix="-slim"');
    expect(step.run).toContain('-t "$IMAGE:$VERSION$suffix-$arch" --push');
    expect(step.run).toContain('imagetools create -t "$IMAGE:$VERSION$suffix"');
    expect(step.run).toContain('--build-arg "VERSION=$VERSION"');
    // the full image stays the one the release names (ref), the slim one has its own outputs
    expect(step.run).toContain('echo "ref=$IMAGE@$DIGEST"');
    expect(step.run).toContain('echo "slim-digest=$DIGEST"');
  });

  test("the release job gained no permission: id-token is on the signing job and nowhere else", () => {
    expect(workflow.jobs.release!.permissions).toEqual({ contents: "write", packages: "write" });
    expect(workflow.jobs.test!.permissions).toEqual({ contents: "read" });
    expect(Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.["id-token"] !== undefined).map(([name]) => name)).toEqual(["sign"]);
    expect(workflow.jobs.sign!.permissions).toEqual({ packages: "write", "id-token": "write" });
  });

  test("the signing job runs after the release, only for a tag, and runs no code of the project", () => {
    const sign = workflow.jobs.sign!;
    expect(sign.needs).toBe("release");
    expect(sign.if).toBe("github.ref_type == 'tag'");
    for (const step of sign.steps) {
      expect(step.uses ?? "").not.toMatch(/checkout|setup-bun|setup-node|cache/);
      expect(step.run ?? "").not.toMatch(/\bbun\b|\bnpm\b|\bnode\b/);
    }
    expect(sign.steps.map((s) => (s.uses ?? "").split("@")[0])).toContain("sigstore/cosign-installer");
  });

  test("both digests are signed, then verified against this workflow's identity", () => {
    const sign = workflow.jobs.sign!;
    expect(workflow.jobs.release!.outputs).toMatchObject({ digest: expect.any(String), "slim-digest": expect.any(String), image: expect.any(String) });
    const step = sign.steps.find((s) => s.name === "Sign and verify both images")!;
    expect(step.run).toContain('cosign sign --yes "$IMAGE@$digest"');
    expect(step.run).toContain("cosign verify");
    expect(step.run).toContain('--certificate-identity "https://github.com/$WORKFLOW_REF"');
    expect(step.run).toContain("--certificate-oidc-issuer https://token.actions.githubusercontent.com");
    expect(text).toMatch(/DIGESTS: \$\{\{ needs\.release\.outputs\.digest \}\} \$\{\{ needs\.release\.outputs\.slim-digest \}\}/);
    // signed by digest, never by a tag that can move
    expect(step.run).not.toMatch(/cosign sign[^\n]*\$VERSION/);
  });

  test("the package is still made public, and RELEASE names the slim image beside the full one", () => {
    expect(text).toContain("name: Make the space image public");
    expect(text).toContain('gh api -X PATCH "/user/packages/container/prime-space" -f visibility=public');
    expect(text).toContain('echo "space-image $SPACE_IMAGE_REF"');
    expect(text).toContain('echo "space-image-slim $SPACE_IMAGE_SLIM_REF"');
  });

  test("the digests and sizes are printed in the job summary, and a failure to print them fails nothing", () => {
    const step = workflow.jobs.release!.steps.find((s) => s.name === "Summarize the space images") as { run: string; "continue-on-error"?: boolean };
    expect(step["continue-on-error"]).toBe(true);
    expect(step.run).toContain("image-report.sh");
    expect(step.run).toContain("$GITHUB_STEP_SUMMARY");
  });
});

describe("the pull request check", () => {
  const text = readFileSync(join(REPO, ".github", "workflows", "ci.yml"), "utf8").replaceAll("\r\n", "\n");
  type Job = { needs?: string | string[]; if?: string; steps: { name?: string; run?: string; uses?: string }[] };
  const workflow = Bun.YAML.parse(text) as { jobs: Record<string, Job> };
  const job = workflow.jobs["space-image"]!;

  test("it runs only for a change to the images or the workflows that build them, beside the other jobs", () => {
    expect(job.needs).toBe("changes");
    expect(job.if).toBe("needs.changes.outputs.space-image == 'true'");
    expect(text).toMatch(/space-image:\n\s+- 'cli\/spaces\/\*\*'\n\s+- '\.github\/workflows\/release-cli\.yml'/);
    // nothing else waits for it, except the one result that reads every job
    for (const [name, other] of Object.entries(workflow.jobs)) {
      if (name === "ci-result") continue;
      expect([other.needs ?? []].flat()).not.toContain("space-image");
    }
    expect([workflow.jobs["ci-result"]!.needs ?? []].flat()).toContain("space-image");
  });

  test("it builds and checks both variants without pushing, with the layers cached, and reports the sizes", () => {
    const build = job.steps.find((s) => s.name === "Build, load and check both images")!;
    expect(build.run).toContain("for target in full slim");
    expect(build.run).toContain("--load");
    expect(build.run).toContain("spaces/smoke.sh");
    expect(build.run).toContain("--cache-from type=local");
    expect(build.run).not.toContain("--push");
    expect(job.steps.some((s) => (s.uses ?? "").startsWith("actions/cache@"))).toBe(true);
    const report = job.steps.find((s) => s.name === "Report the compressed sizes")!;
    expect(report.run).toContain("image-report.sh");
    expect(report.run).toContain("$GITHUB_STEP_SUMMARY");
  });
});

describe("the size report", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prime-image-report-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const hasJq = spawnSync("jq", ["--version"], { timeout: SYNC_CHILD_MS }).status === 0;

  /** Write a blob to an OCI layout and return its descriptor. */
  function blob(layout: string, content: string, size?: number) {
    const digest = createHash("sha256").update(content).digest("hex");
    mkdirSync(join(layout, "blobs", "sha256"), { recursive: true });
    writeFileSync(join(layout, "blobs", "sha256", digest), content);
    return { digest: "sha256:" + digest, size: size ?? content.length };
  }

  /** An image layout like buildx writes: an index of an index that holds the image and its attestation. */
  function layout(labels: Record<string, string>, layers: number[]) {
    const config = blob(dir, JSON.stringify({ os: "linux", architecture: "amd64", config: { Labels: labels } }));
    const layerBlobs = layers.map((size, i) => blob(dir, "layer" + i, size));
    const image = blob(dir, JSON.stringify({ schemaVersion: 2, config: { ...config, mediaType: "x" }, layers: layerBlobs.map((l) => ({ ...l, mediaType: "x" })) }));
    const attestation = blob(dir, JSON.stringify({ schemaVersion: 2, config: { digest: "sha256:" + "0".repeat(64), size: 1 }, layers: [{ digest: "sha256:" + "1".repeat(64), size: 99 }] }));
    const index = blob(
      dir,
      JSON.stringify({
        schemaVersion: 2,
        manifests: [
          { ...image, platform: { architecture: "amd64", os: "linux" } },
          { ...attestation, platform: { architecture: "unknown", os: "unknown" } },
        ],
      }),
    );
    writeFileSync(join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [index] }));
    return { config };
  }

  const report = (label: string) => spawnSync("sh", [join(SPACES, "image-report.sh"), label, "oci", dir], { encoding: "utf8", timeout: SYNC_CHILD_MS });

  test("one row per platform: the compressed size is the config and the layers, and the labels are read", () => {
    if (!posix || !hasJq) return;
    const { config } = layout({ "dev.tuanm.prime.space.variant": "slim", "dev.tuanm.prime.version": "26.12.5" }, [1048576, 2097152]);
    const r = report("slim");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const total = 1048576 + 2097152 + config.size;
    // the attestation (platform unknown/unknown) is not an image and is not counted
    expect(r.stdout.trim().split("\n")).toEqual([`| slim | linux/amd64 | slim | 26.12.5 | ${(total / 1048576).toFixed(1)} MiB | ${total} | 2 |`]);
  });

  test("an image without the labels is reported, with a dash where they would be", () => {
    if (!posix || !hasJq) return;
    layout({}, [1048576]);
    expect(report("old").stdout).toContain("| old | linux/amd64 | - | - |");
  });

  test("a missing layout is an error, and so is an unknown mode", () => {
    if (!posix || !hasJq) return;
    expect(spawnSync("sh", [join(SPACES, "image-report.sh"), "x", "oci", join(dir, "nowhere")], { encoding: "utf8", timeout: SYNC_CHILD_MS }).status).not.toBe(0);
    expect(spawnSync("sh", [join(SPACES, "image-report.sh"), "x", "tarball", dir], { encoding: "utf8", timeout: SYNC_CHILD_MS }).status).toBe(2);
    expect(spawnSync("sh", [join(SPACES, "image-report.sh")], { encoding: "utf8", timeout: SYNC_CHILD_MS }).status).toBe(2);
  });
});
