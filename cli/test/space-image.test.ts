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

  test("slim leaves out git (and so perl), ssh, python3 and bun; full has them", () => {
    const slim = packagesOf(stage("slim-tools"));
    const fullOnly = packagesOf(stage("full-tools"));
    for (const dropped of ["git", "openssh-client", "python3", "perl"]) expect(slim).not.toContain(dropped);
    for (const dropped of ["git", "ssh", "python3", "perl", "bun", "bunx"]) expect(toolsOf("slim")).not.toContain(dropped);
    expect(fullOnly).toEqual(expect.arrayContaining(["git", "openssh-client", "python3"]));
    // bun is only in what full adds, and in no stage that slim is built from
    for (const name of ["slim-tools", "slim"]) expect(stage(name)).not.toMatch(/\/root\/\.bun|BUN_INSTALL|bun-download/);
    expect(stage("full-tools")).toContain("COPY --from=bun-download");
  });

  test("each image lists the packages it got, and full writes its own list over slim's", () => {
    expect(stage("slim-tools")).toContain("dpkg-query -W -f '${Package} ${Version}\\n' > /usr/share/prime-space/packages");
    expect(stage("full-tools")).toContain("dpkg-query -W -f '${Package} ${Version}\\n' > /usr/share/prime-space/packages");
    expect(stage("full-tools")).not.toContain(">> /usr/share/prime-space/packages");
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
    // bun is the full image's only
    expect(toolsOf("full")).toEqual(expect.arrayContaining(providedByBun));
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

  test("bun is a real bun, from the official release zip checked against its sha256: no installer, no wrapper", () => {
    expect(dockerfile).not.toMatch(/bun\.sh\/install/);
    expect(dockerfile).not.toMatch(/curl[^\n]*\|\s*(ba)?sh/);
    expect(dockerfile).not.toContain("export BUN_BE_BUN");
    expect(dockerfile).not.toMatch(/upgrade\)/);
    const download = stage("bun-download");
    expect(download).toContain("https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${asset}.zip");
    expect(download).toContain('echo "$sum  /tmp/bun.zip" | sha256sum -c -');
    expect(download).toMatch(/^ARG BUN_SHA256_AMD64=[0-9a-f]{64}$/m);
    expect(download).toMatch(/^ARG BUN_SHA256_ARM64=[0-9a-f]{64}$/m);
    expect(download).toMatch(/amd64\) asset=bun-linux-x64;/);
    expect(download).toMatch(/arm64\) asset=bun-linux-aarch64;/);
    expect(download).toMatch(/\*\) echo "bun: no release for \$TARGETARCH" >&2; exit 1/);
  });

  test("the bun is the one prime is built with: the version is the workflows' bun-version, and the build compares it with prime's own", () => {
    const pinned = stage("bun-download").match(/^ARG BUN_VERSION=(\S+)$/m)![1]!;
    for (const file of ["ci.yml", "release-cli.yml"]) {
      const workflow = readFileSync(join(REPO, ".github", "workflows", file), "utf8");
      const versions = [...workflow.matchAll(/^\s+bun-version: (\S+)$/gm)].map((m) => m[1]);
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) expect(version).toBe(pinned);
    }
    expect(stage("full")).toContain('[ "$(bun --version)" = "$(BUN_BE_BUN=1 /usr/local/bin/prime --version)" ]');
    expect(stage("full")).toMatch(/\|\| \{ echo "full: bun [^\n]* exit 1; \}/);
  });

  test("bun is where its installer puts it, on the PATH of every shell, with bun and bunx also in /usr/local/bin", () => {
    const full = stage("full-tools");
    expect(full).toContain("ENV BUN_INSTALL=/root/.bun");
    expect(full).toContain("ENV PATH=/root/.bun/bin:$PATH");
    expect(full).toContain("COPY --from=bun-download /out/bun /root/.bun/bin/bun");
    expect(full).toContain("ln -s bun /root/.bun/bin/bunx");
    expect(full).toContain("ln -s /root/.bun/bin/bun /usr/local/bin/bun");
    expect(full).toContain("ln -s /root/.bun/bin/bunx /usr/local/bin/bunx");
  });

  test("a login shell gets bun's directory back: /etc/profile.d/bun.sh, in full only", () => {
    expect(stage("full-tools")).toContain("> /etc/profile.d/bun.sh");
    expect(stage("slim-tools")).not.toContain("/etc/profile.d");
    if (!posix) return;
    // The script as the Dockerfile writes it, run the way a login shell runs it: after a PATH that lacks bun.
    const lines = [...stage("full-tools").match(/printf '%s\\n' ((?:\\\n\s*)?(?:'[^']*'\s*\\?\s*)+)> \/etc\/profile\.d\/bun\.sh/)![1]!.matchAll(/'([^']*)'/g)].map((m) => m[1]!);
    const dir = mkdtempSync(join(tmpdir(), "prime-profile-"));
    try {
      writeFileSync(join(dir, "bun.sh"), lines.join("\n") + "\n");
      const path = (start: string) =>
        spawnSync("sh", ["-c", `PATH=${start}; . ${join(dir, "bun.sh")}; echo "$BUN_INSTALL $PATH"`], { encoding: "utf8", timeout: SYNC_CHILD_MS, env: {} }).stdout.trim();
      expect(path("/usr/bin:/bin")).toBe("/root/.bun /root/.bun/bin:/usr/bin:/bin");
      // not added twice when it is there already (a shell inside a shell)
      expect(path("/usr/bin:/root/.bun/bin:/bin")).toBe("/root/.bun /usr/bin:/root/.bun/bin:/bin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BUN_BE_BUN is nowhere in the image or what builds it, except the build's comparison of bun with prime's runtime", () => {
    const allowed = '"$(BUN_BE_BUN=1 /usr/local/bin/prime --version)"';
    expect(dockerfile.split("BUN_BE_BUN").length - 1).toBe(1);
    expect(dockerfile).toContain(allowed);
    for (const file of ["ci.yml", "release-cli.yml"]) expect(readFileSync(join(REPO, ".github", "workflows", file), "utf8")).not.toContain("BUN_BE_BUN");
    for (const file of ["smoke.sh", "image-report.sh"]) {
      // the smoke check may compare, as the build does
      const text = readFileSync(join(SPACES, file), "utf8");
      expect(text.split("BUN_BE_BUN").length - 1).toBe(file === "smoke.sh" ? 1 : 0);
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
    for (const name of ["slim", "full"]) expect(stage(name)).not.toMatch(/^(ENTRYPOINT|WORKDIR|ENV) /m);
    // what full adds is bun's place and PATH, nothing of how the tool server starts
    expect(stage("full-tools")).not.toMatch(/^(ENTRYPOINT|WORKDIR|CMD|ENV (HOME|PRIME_SPACE))/m);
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
    expect(step.run).toContain('IMAGE_TAG="$(printf \'%s\' "$VERSION" | sed \'s/+/_/g\')"');
    expect(step.run).toContain('-t "$IMAGE:$IMAGE_TAG$suffix-$arch" --push');
    expect(step.run).toContain('imagetools create -t "$IMAGE:$IMAGE_TAG$suffix"');
    expect(step.run).toContain('imagetools inspect "$IMAGE:$IMAGE_TAG$suffix"');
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
    // each output is its own step output: slim-digest mapped to the full digest would sign the full image twice
    expect(workflow.jobs.release!.outputs).toEqual({
      image: "${{ steps.image.outputs.image }}",
      digest: "${{ steps.image.outputs.digest }}",
      "slim-digest": "${{ steps.image.outputs.slim-digest }}",
    });
    const step = sign.steps.find((s) => s.name === "Sign and verify both images")!;
    expect(step.run).toContain('cosign sign --yes "$IMAGE@$digest"');
    expect(step.run).toContain("cosign verify");
    expect(step.run).toContain('--certificate-identity "https://github.com/$WORKFLOW_REF"');
    expect(step.run).toContain("--certificate-oidc-issuer https://token.actions.githubusercontent.com");
    expect(text).toMatch(/DIGESTS: \$\{\{ needs\.release\.outputs\.digest \}\} \$\{\{ needs\.release\.outputs\.slim-digest \}\}/);
    // exactly two different digests, each of the form of one: a job with nothing to sign fails
    expect(step.run).toContain("set -- $DIGESTS");
    expect(step.run).toContain('[ "$#" -ne 2 ] || [ "$1" = "$2" ]');
    expect(step.run).toContain("grep -Eq '^sha256:[0-9a-f]{64}$'");
    expect(step.run).toMatch(/for digest in "\$@"; do/);
    // signed by digest, never by a tag that can move
    expect(step.run).not.toMatch(/cosign sign[^\n]*\$VERSION/);
  });

  test("the signing step fails with no digest, one, the same twice or a malformed one, and passes with two", () => {
    if (!posix) return;
    const step = workflow.jobs.sign!.steps.find((s) => s.name === "Sign and verify both images")!;
    const dir = mkdtempSync(join(tmpdir(), "prime-sign-"));
    try {
      // cosign stands in as a program that records what it was asked to sign
      writeFileSync(join(dir, "cosign"), '#!/bin/sh\necho "$@" >> "$LOG"\n', { mode: 0o755 });
      const a = "sha256:" + "a".repeat(64);
      const b = "sha256:" + "b".repeat(64);
      const run = (digests: string) => {
        const log = join(dir, "log");
        rmSync(log, { force: true });
        const r = spawnSync("bash", ["-c", step.run!], {
          encoding: "utf8",
          timeout: SYNC_CHILD_MS,
          env: { PATH: dir + ":" + (process.env.PATH ?? ""), IMAGE: "ghcr.io/acme/prime-space", DIGESTS: digests, WORKFLOW_REF: "acme/prime/.github/workflows/release-cli.yml@refs/tags/prime-v1.2.3", GITHUB_STEP_SUMMARY: join(dir, "summary"), LOG: log },
        });
        let signed: string[] = [];
        try {
          signed = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("sign "));
        } catch {}
        return { status: r.status, signed };
      };
      for (const bad of ["", " ", a, `${a} ${a}`, `${a} nope`, `${a} ${b} ${b}`]) {
        const r = run(bad);
        expect(r.status).not.toBe(0);
        expect(r.signed).toEqual([]);
      }
      const ok = run(`${a} ${b}`);
      expect(ok.status).toBe(0);
      expect(ok.signed).toEqual([`sign --yes ghcr.io/acme/prime-space@${a}`, `sign --yes ghcr.io/acme/prime-space@${b}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the binaries are built knowing both images by digest", () => {
    const step = workflow.jobs.release!.steps.find((s) => s.name === "Build every target")! as { run: string; env: Record<string, string> };
    expect(step.env.SPACE_IMAGE).toBe("${{ steps.image.outputs.ref }}");
    expect(step.env.SPACE_IMAGE_SLIM).toBe("${{ steps.image.outputs.slim-ref }}");
    expect(step.run).toContain('ARGS+=(--space-image "$SPACE_IMAGE")');
    expect(step.run).toContain('ARGS+=(--space-image-slim "$SPACE_IMAGE_SLIM")');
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
    // nothing else waits for it, except the one result that reads every job
    for (const [name, other] of Object.entries(workflow.jobs)) {
      if (name === "ci-result") continue;
      expect([other.needs ?? []].flat()).not.toContain("space-image");
    }
    expect([workflow.jobs["ci-result"]!.needs ?? []].flat()).toContain("space-image");
  });

  test("the filter covers what builds the images, and `changes` exports it", () => {
    const changes = workflow.jobs.changes as unknown as { outputs: Record<string, string>; steps: { with?: { filters?: string } }[] };
    expect(changes.outputs["space-image"]).toBe("${{ steps.filter.outputs.space-image }}");
    const filters = Bun.YAML.parse(changes.steps.find((s) => s.with?.filters)!.with!.filters!) as Record<string, unknown>;
    expect(filters["space-image"]).toEqual([
      "cli/spaces/**",
      "cli/scripts/build.ts",
      "cli/package.json",
      "cli/src/code-mcp*.ts",
      ".github/workflows/release-cli.yml",
      ".github/workflows/ci.yml",
    ]);
  });

  test("the cached layers are keyed by the Dockerfile, so that a changed Dockerfile builds fresh", () => {
    const cache = job.steps.find((s) => s.name === "Cache the image layers") as { with: { key: string; path: string } };
    expect(cache.with.key).toBe("space-image-${{ hashFiles('cli/spaces/Dockerfile') }}");
    expect(cache.with.path).toBe("/tmp/space-image-cache");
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
