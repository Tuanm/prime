// The labels of a space image, the probes they replace, the faster create, the slim choice and the image/disk/storage commands of `prime spaces`.
// Every runtime here is a script in a directory of the test (a podman that keeps its state in files and logs what it was asked); nothing runs a real
// container command, reads the real ~/.prime or talks to a real gateway.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs, type FlagSpec } from "../src/args.ts";
import { loadConfig, saveConfig, type Config, type SpaceEntry } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { SPACE_CREATE_FLAGS } from "../src/space-flags.ts";
import {
  LABEL_TOOLS,
  LABEL_VARIANT,
  LABEL_VERSION,
  absentTools,
  cachedImageMeta,
  compareVersions,
  forgetImageMeta,
  FLAGS_SINCE,
  imageAtLeast,
  imageHas,
  imageStorePath,
  parseImageLabels,
  parseImageList,
  parseInspect,
  planPrune,
  readImageMeta,
  type ImageMeta,
  type ImageRow,
} from "../src/space-image.ts";
import { conmonRoots, findSecondStorage, graphRootsFromMountinfo, isRootlessNetnsFailure, netnsRepair, readRootlessNetnsFiles, requiredNetnsEntries, runRootOf, type StorageProcess } from "../src/space-storage.ts";
import { useScopeProbe } from "../src/space-runtime.ts";
import {
  DEFAULT_VARIANT,
  READY_POLL_MS,
  captureTopDisk,
  diskLine,
  ENTRYPOINT_VERSION,
  ensureSpaceTools,
  entrypointFeatures,
  entrypointScript,
  imageForSpace,
  parseDuKib,
  parseSizeRw,
  resolveImageArg,
  spaceAuthProbe,
  spaceRunArgs,
  spaceVariant,
  spacesCreate,
  spacesDoctor,
  spacesList,
  spacesPruneImages,
  spacesShow,
  spacesStart,
  refreshFleetSpaceImages,
  spacesTop,
  spacesUpgrade,
  variantImage,
  waitReady,
  type RuntimeInfo,
} from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const VERSION = "1.2.3";
const DIGEST = "sha256:" + "a".repeat(64);
const DIGEST2 = "sha256:" + "b".repeat(64);
const REPO = "ghcr.io/tuanm/prime-space";

const RUNTIME_SCRIPT = `#!/bin/sh
echo "$*" >> "$FAKE_DIR/log"
sub=""; name=""; prev=""; last=""
for a in "$@"; do
  case "$a" in -*) ;; *) [ -z "$sub" ] && sub="$a";; esac
  [ "$prev" = "--name" ] && name="$a"
  case "$a" in 127.0.0.1:*:7777) p="\${a#127.0.0.1:}"; echo "\${p%%:*}" > "$FAKE_DIR/port";; esac
  prev="$a"; last="$a"
done
case "$sub" in
  info) case "$*" in *SecurityOptions*) echo '["name=seccomp"]';; *) cat "$FAKE_DIR/info.json" 2>/dev/null || echo '{"host":{"security":{"rootless":true}}}';; esac;;
  image) case "$2" in inspect) [ -e "$FAKE_DIR/inspect.json" ] || exit 1; cat "$FAKE_DIR/inspect.json";; *) exit 0;; esac;;
  images) cat "$FAKE_DIR/images.json";;
  rmi) [ -e "$FAKE_DIR/rmifail" ] && { echo "image in use" >&2; exit 1; }; exit 0;;
  pull) exit 0;;
  volume) case "$2" in exists|inspect) [ -e "$FAKE_DIR/volumes/$3" ] || [ "$2" = inspect ];; create) mkdir -p "$FAKE_DIR/volumes"; touch "$FAKE_DIR/volumes/$4" "$FAKE_DIR/volumes/$3";; esac;;
  network) exit 0;;
  inspect)
    case "$*" in
      *SizeRw*) cat "$FAKE_DIR/sizerw" 2>/dev/null || exit 1;;
      *"{{.Image}}"*) [ -e "$FAKE_DIR/image-of-$last" ] || exit 1; cat "$FAKE_DIR/image-of-$last";;
      *) [ -e "$FAKE_DIR/containers/$last" ] || exit 1; cat "$FAKE_DIR/containers/$last";;
    esac;;
  rm) rm -f "$FAKE_DIR/containers/$last";;
  stop) [ -e "$FAKE_DIR/containers/$last" ] && echo exited > "$FAKE_DIR/containers/$last"; exit 0;;
  start) [ -e "$FAKE_DIR/startfail" ] && { cat "$FAKE_DIR/startfail" >&2; exit 125; }; [ -e "$FAKE_DIR/containers/$last" ] && echo running > "$FAKE_DIR/containers/$last"; exit 0;;
  exec) echo ready;;
  run) mkdir -p "$FAKE_DIR/containers"; echo running > "$FAKE_DIR/containers/$name"; echo "$*" > "$FAKE_DIR/run-args"; echo id;;
  stats) exit 1;;
esac
`;

interface World {
  dir: string;
  fake: string;
  configPath: string;
  config: Config;
  said: string[];
  notes: string[];
  printed: string;
  servers: Array<{ stop(force?: boolean): void }>;
  log(): string[];
  /** Answer the ping of a space as soon as the fake runtime publishes its port. */
  serveSpaces(): void;
  ctx(argv: string[], flags?: FlagSpec[]): Ctx;
  capture<T>(fn: () => Promise<T>): Promise<T>;
  json(): any;
}

const worlds: World[] = [];
const saved: Record<string, string | undefined> = {};
let restoreScope: (() => void) | undefined;
const timers: Array<ReturnType<typeof setInterval>> = [];

beforeEach(() => {
  for (const key of ["PATH", "HOME", "FAKE_DIR", "PRIME_SPACE_IMAGE"]) saved[key] = process.env[key];
  delete process.env.PRIME_SPACE_IMAGE;
  restoreScope = useScopeProbe({ platform: "darwin" });
  forgetImageMeta();
});
afterEach(() => {
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  restoreScope?.();
  for (const t of timers.splice(0)) clearInterval(t);
  for (const w of worlds.splice(0)) {
    for (const s of w.servers) s.stop(true);
    rmSync(w.dir, { recursive: true, force: true });
  }
});

function world(opts: { spaces?: Record<string, Partial<SpaceEntry>>; inspect?: object | false; gateway?: { onlineAfterMs?: number } } = {}): World & { gateway: string } {
  const dir = mkdtempSync(join(tmpdir(), "prime-perf-"));
  const fake = join(dir, "fake");
  const bin = join(dir, "bin");
  mkdirSync(join(fake, "containers"), { recursive: true });
  mkdirSync(join(fake, "volumes"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ["podman", "docker"]) writeFileSync(join(bin, name), RUNTIME_SCRIPT, { mode: 0o755 });
  // A `container` that is never the real one (Apple's runtime is not used here, and must not be started by a test).
  for (const name of ["systemctl", "container"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (const f of ["podman", "docker", "systemctl", "container"]) chmodSync(join(bin, f), 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  process.env.HOME = home;
  process.env.FAKE_DIR = fake;
  process.env.PATH = bin + ":" + (saved.PATH ?? "");
  const configPath = join(dir, "prime", "config.yaml");
  if (opts.inspect) writeFileSync(join(fake, "inspect.json"), JSON.stringify(opts.inspect));

  const servers: World["servers"] = [];
  const t0 = Date.now();
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/devices/anonymous") return Response.json({ deviceId: "anon-acme", token: "rt-acme" }, { status: 201 });
      if (url.pathname.startsWith("/device/")) {
        const online = opts.gateway?.onlineAfterMs !== undefined && Date.now() - t0 >= opts.gateway.onlineAfterMs;
        return online ? Response.json({}, { status: 200 }) : Response.json({ error: "device not connected" }, { status: 503 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(gateway);

  const spaces: Record<string, SpaceEntry> = {};
  for (const [name, partial] of Object.entries(opts.spaces ?? {})) {
    const container = "prime-space-" + name;
    const ready = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }) });
    servers.push(ready);
    spaces[name] = {
      id: "space-" + name,
      runtime: "podman",
      image: REPO + ":0.9.0",
      mode: "ephemeral",
      container,
      network: container + "-net",
      token: "tok-" + name,
      port: ready.port,
      cpus: 2,
      memory: "4g",
      cgroup_mode: "systemd",
      secret_dir: join(dir, "prime", "spaces", container),
      entrypoint: 6,
      ...partial,
    } as SpaceEntry;
    if (spaces[name]!.secret_dir) mkdirSync(spaces[name]!.secret_dir!, { recursive: true });
  }
  const config: Config = { defaults: {}, devices: {}, spaces, codeMcp: {} };
  saveConfig(configPath, config);

  const w: any = {
    dir,
    fake,
    configPath,
    config: loadConfig(configPath),
    said: [] as string[],
    notes: [] as string[],
    printed: "",
    servers,
    gateway: "http://127.0.0.1:" + gateway.port,
    log: () => (existsSync(join(fake, "log")) ? readFileSync(join(fake, "log"), "utf8").split("\n").filter(Boolean) : []),
    serveSpaces() {
      let served = 0;
      timers.push(
        setInterval(() => {
          const file = join(fake, "port");
          if (served > 0 || !existsSync(file)) return;
          const port = Number(readFileSync(file, "utf8").trim());
          if (!port) return;
          served = port;
          servers.push(Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }) }));
        }, 5),
      );
    },
    ctx(argv: string[], flags: FlagSpec[] = SPACE_CREATE_FLAGS) {
      return {
        parsed: parseArgs(argv, [...flags, ...["yes", "once", "json"].map((name): FlagSpec => ({ name, type: "boolean", description: "" }))]),
        config: this.config,
        configPath,
        json: argv.includes("--json"),
        quiet: false,
        verbose: false,
        color: false,
        out: (l: string) => void this.said.push(l),
        note: (l: string) => void this.notes.push(l),
      } as unknown as Ctx;
    },
    async capture(fn: () => Promise<unknown>) {
      const chunks: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((t: string) => (chunks.push(String(t)), true)) as typeof process.stdout.write;
      try {
        return await fn();
      } finally {
        process.stdout.write = write;
        this.printed = chunks.join("");
      }
    },
    json() {
      return JSON.parse(this.printed);
    },
  };
  worlds.push(w);
  return w;
}

const labelled = (extra: Record<string, string> = {}, digest = DIGEST) => [
  {
    Id: digest.slice(7),
    Digest: digest,
    Config: { Labels: { [LABEL_VERSION]: "26.12.5", [LABEL_VARIANT]: "full", [LABEL_TOOLS]: "git ssh unzip curl wget jq rg python3 bun", ...extra } },
  },
];
const unlabelled = (digest = DIGEST) => [{ Id: digest.slice(7), Digest: digest, Config: { Labels: { maintainer: "x" } } }];
const inspects = (w: World) => w.log().filter((l) => l.startsWith("image inspect"));
const plain = (lines: string[]) => lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
const podman = (): RuntimeInfo => ({ kind: "podman", bin: "podman" });

// ---- labels ------------------------------------------------------------------

describe.skipIf(process.platform === "win32")("the labels of an image", () => {
  test("the contract labels parse; a bad variant and an empty value are ignored", () => {
    expect(parseImageLabels({ [LABEL_VERSION]: "26.12.5", [LABEL_VARIANT]: "slim", [LABEL_TOOLS]: "curl  jq\trg " })).toEqual({ version: "26.12.5", variant: "slim", tools: ["curl", "jq", "rg"] });
    expect(parseImageLabels({ [LABEL_VARIANT]: "huge", [LABEL_VERSION]: " " })).toEqual({});
    expect(parseImageLabels(null)).toEqual({});
    expect(parseImageLabels({ [LABEL_TOOLS]: "" })).toEqual({ tools: [] });
  });

  test("the inspect output of podman, docker and Apple's container all give the digest and the labels", () => {
    const labels = { [LABEL_VERSION]: "1", [LABEL_VARIANT]: "full" };
    expect(parseInspect(JSON.stringify([{ Id: "c".repeat(64), Digest: DIGEST, Labels: labels }]))).toEqual({ digest: DIGEST, labels });
    expect(parseInspect(JSON.stringify([{ Id: DIGEST, Config: { Labels: labels } }]))).toEqual({ digest: DIGEST, labels });
    expect(parseInspect(JSON.stringify([{ name: "x", index: { digest: DIGEST2 }, variants: [{ config: { config: { Labels: labels } } }] }]))).toEqual({ digest: DIGEST2, labels });
    expect(parseInspect("not json")).toBeUndefined();
  });

  test("an image without the labels reads as the digest alone: nothing is known of it", () => {
    const w = world({ inspect: unlabelled() });
    const meta = readImageMeta(podman(), REPO + ":0.9.0", w.configPath)!;
    expect(meta).toEqual({ digest: DIGEST });
    expect(imageHas(meta, "flags")).toBe(false);
    expect(imageHas(meta, "tools")).toBe(false);
    expect(imageAtLeast(meta, "0.0.1")).toBe(false);
    expect(absentTools(meta, ["git"])).toBeUndefined();
  });

  test("labels are read once per digest: an image named by digest costs no inspect the second time, in this process or the next", () => {
    const w = world({ inspect: labelled() });
    const ref = REPO + "@" + DIGEST;
    const first = readImageMeta(podman(), ref, w.configPath)!;
    expect(first).toEqual({ digest: DIGEST, version: "26.12.5", variant: "full", tools: ["git", "ssh", "unzip", "curl", "wget", "jq", "rg", "python3", "bun"] });
    expect(inspects(w)).toHaveLength(1);
    expect(readImageMeta(podman(), ref, w.configPath)).toEqual(first);
    forgetImageMeta(); // a new process
    expect(readImageMeta(podman(), ref, w.configPath)).toEqual(first);
    expect(inspects(w)).toHaveLength(1);
    expect(JSON.parse(readFileSync(imageStorePath(w.configPath), "utf8")).images["podman:" + DIGEST].variant).toBe("full");
  });

  test("a tag is inspected (it can move), and the store is keyed by the digest it names: another digest is another entry; another runtime is another key", () => {
    const w = world({ inspect: labelled({ [LABEL_VARIANT]: "slim" }, DIGEST2) });
    const meta = readImageMeta(podman(), REPO + ":1.2.3-slim", w.configPath)!;
    expect(meta.digest).toBe(DIGEST2);
    expect(meta.variant).toBe("slim");
    expect(cachedImageMeta(podman(), REPO + ":1.2.3-slim")).toEqual(meta);
    expect(cachedImageMeta({ kind: "docker" }, REPO + ":1.2.3-slim")).toBeUndefined();
    readImageMeta({ kind: "docker", bin: "docker" }, REPO + ":1.2.3-slim", w.configPath);
    expect(Object.keys(JSON.parse(readFileSync(imageStorePath(w.configPath), "utf8")).images).sort()).toEqual(["docker:" + DIGEST2, "podman:" + DIGEST2]);
  });

  test("an image that cannot be inspected is unknown: undefined, nothing cached", () => {
    const w = world();
    expect(readImageMeta(podman(), REPO + ":nope", w.configPath)).toBeUndefined();
    expect(cachedImageMeta(podman(), REPO + ":nope")).toBeUndefined();
    expect(existsSync(imageStorePath(w.configPath))).toBe(false);
  });

  test("the feature helpers: flags need the version label, tools the tools label; versions compare by number", () => {
    const meta: ImageMeta = { digest: DIGEST, version: "26.12.5", tools: ["curl"] };
    expect(FLAGS_SINCE).toBe("26.12.5");
    expect(imageHas(meta, "flags")).toBe(true);
    // an image labelled with an older version than the one that has every option is asked, as an unlabelled one is
    expect(imageHas({ digest: DIGEST, version: "26.12.4" }, "flags")).toBe(false);
    expect(imageHas({ digest: DIGEST, version: "26.12.6-dev" }, "flags")).toBe(true);
    expect(imageHas({ digest: DIGEST, tools: [] }, "flags")).toBe(false);
    expect(imageHas({ digest: DIGEST, tools: [] }, "tools")).toBe(true);
    expect(imageHas(undefined, "flags")).toBe(false);
    expect(imageAtLeast(meta, "26.12.5")).toBe(true);
    expect(imageAtLeast(meta, "26.12.6")).toBe(false);
    expect(imageAtLeast({ digest: DIGEST, version: "26.12.5-dev" }, "26.12.5")).toBe(true);
    expect(compareVersions("26.9.0", "26.12.0")).toBe(-1);
    expect(absentTools(meta, ["curl", "git", "bun"])).toEqual(["git", "bun"]);
  });
});

// ---- the probe that labels replace ------------------------------------------

describe.skipIf(process.platform === "win32")("the entrypoint's options probe", () => {
  const FLAGS_HELP = "--caller-state <dir>\n--activity-log <file>\n--push-in <dir>\n--push-root <dir>\n";

  test("an image without labels is asked, exactly as before; a labelled one is not asked", () => {
    for (const pushRoot of [true, false]) {
      const asked = spaceAuthProbe(pushRoot);
      expect(asked).toContain("code-mcp --help");
      expect(asked.startsWith('help=$(/usr/local/bin/prime code-mcp --help 2>&1) || true; set --; case "$help" in *\'--caller-state <dir>\'*)')).toBe(true);
      expect(spaceAuthProbe(pushRoot, false)).toBe(asked);
      const known = spaceAuthProbe(pushRoot, true);
      expect(known).not.toContain("--help");
      expect(known).not.toContain("case");
    }
  });

  test("the options a labelled image is given are the ones a probe of an image that has them gives (run in sh)", () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-probe-"));
    try {
      writeFileSync(join(dir, "prime"), "#!/bin/sh\ncat <<'EOF'\n" + FLAGS_HELP + "EOF\n", { mode: 0o755 });
      for (const pushRoot of [true, false]) {
        const run = (script: string) => Bun.spawnSync({ cmd: ["sh", "-c", script + ' echo "$@"'], timeout: 20_000 }).stdout.toString().trim();
        const asked = run(spaceAuthProbe(pushRoot).replace("/usr/local/bin/prime", join(dir, "prime")));
        const known = run(spaceAuthProbe(pushRoot, true));
        expect(known).toBe(asked);
        expect(known).toContain("--caller-state /run/prime-state/caller-auth");
        expect(known.includes("--push-root /root/work")).toBe(pushRoot);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- waitReady ---------------------------------------------------------------

describe("waitReady", () => {
  test("polls every 25 ms, not every 100", async () => {
    expect(READY_POLL_MS).toBe(25);
    let hits = 0;
    const start = Date.now();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (Date.now() - start < 330 ? (hits++, new Response("no", { status: 503 })) : Response.json({}, { status: 200 })) });
    try {
      await waitReady("http://127.0.0.1:" + server.port, "t", true);
    } finally {
      server.stop(true);
    }
    // At 100 ms it could not be asked more than four times in 330 ms.
    expect(hits).toBeGreaterThanOrEqual(8);
  });

  test("keeps its timeout: gives up with the same error", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 503 }) });
    try {
      await expect(waitReady("http://127.0.0.1:" + server.port, "t", true, 5, 120)).rejects.toThrow(/did not answer/);
    } finally {
      server.stop(true);
    }
  });
});

// ---- ensureSpaceTools --------------------------------------------------------

describe.skipIf(process.platform === "win32")("ensureSpaceTools", () => {
  const ctx = (w: World) => w.ctx([]);

  test("a labelled image is believed: nothing is run, nothing is installed, the absent tools are named", () => {
    const w = world();
    const slim: ImageMeta = { digest: DIGEST, version: "1.2.3", variant: "slim", tools: ["curl", "wget", "jq", "rg"] };
    expect(ensureSpaceTools(podman(), "c1", ctx(w), slim)).toEqual(["git", "ssh", "unzip", "python3", "bun"]);
    expect(w.log()).toEqual([]);
    expect(ensureSpaceTools(podman(), "c1", ctx(w), slim, ["jq", "bun"])).toEqual(["bun"]);
    expect(w.log()).toEqual([]);
    const full: ImageMeta = { digest: DIGEST, version: "1.2.3", tools: ["git", "ssh", "unzip", "curl", "wget", "jq", "rg", "python3", "bun"] };
    expect(ensureSpaceTools(podman(), "c1", ctx(w), full)).toEqual([]);
    expect(w.log()).toEqual([]);
  });

  test("an image without a tools label is probed as before (and installed into when the probe fails)", () => {
    const w = world();
    expect(ensureSpaceTools(podman(), "c1", ctx(w))).toEqual([]);
    expect(ensureSpaceTools(podman(), "c1", ctx(w), { digest: DIGEST })).toEqual([]);
    expect(ensureSpaceTools(podman(), "c1", ctx(w), { digest: DIGEST, version: "1.2.3" })).toEqual([]);
    const probes = w.log().filter((l) => l.startsWith("exec c1 sh -c command -v git"));
    expect(probes).toHaveLength(3);
    expect(w.log().some((l) => l.includes("apt-get"))).toBe(false);
  });
});

// ---- slim --------------------------------------------------------------------

describe.skipIf(process.platform === "win32")("--image slim|full|<ref>", () => {
  test("slim and full map to this build's images; anything else is a reference as it is; one constant picks the default", () => {
    expect(DEFAULT_VARIANT).toBe("full");
    expect(resolveImageArg("slim", "1.2.3")).toEqual({ image: REPO + ":1.2.3-slim", variant: "slim" });
    expect(resolveImageArg("slim", "1.2.3-dev").image).toBe(REPO + ":1.2.3-slim");
    expect(resolveImageArg("full", "1.2.3")).toEqual({ image: REPO + ":1.2.3", variant: "full" });
    expect(resolveImageArg(undefined, "1.2.3")).toEqual({ image: REPO + ":1.2.3", variant: "full" });
    expect(resolveImageArg("registry.acme.test/box:7", "1.2.3")).toEqual({ image: "registry.acme.test/box:7" });
    expect(variantImage("1.2.3", "full", REPO + "@" + DIGEST)).toBe(REPO + "@" + DIGEST);
    expect(variantImage("1.2.3", "slim", REPO + "@" + DIGEST)).toBe(REPO + ":1.2.3-slim");
    // a release names its slim image by digest, as it does the full one; a dev build, a missing or a malformed one falls back to the tag
    expect(variantImage("1.2.3", "slim", undefined, REPO + "@" + DIGEST2)).toBe(REPO + "@" + DIGEST2);
    expect(variantImage("1.2.3-dev", "slim", undefined, REPO + "@" + DIGEST2)).toBe(REPO + ":1.2.3-slim");
    expect(variantImage("1.2.3", "slim", undefined, "")).toBe(REPO + ":1.2.3-slim");
    expect(variantImage("1.2.3", "slim", undefined, REPO + ":latest")).toBe(REPO + ":1.2.3-slim");
    expect(variantImage("1.2.3", "full", undefined, REPO + "@" + DIGEST2)).toBe(REPO + ":1.2.3");
  });

  test("a space with no variant recorded is a full one, whatever the default is; an upgrade keeps the variant", () => {
    expect(spaceVariant({})).toBe("full");
    expect(imageForSpace({}, "1.2.3")).toBe(REPO + ":1.2.3");
    expect(imageForSpace({ variant: "slim" }, "1.2.3")).toBe(REPO + ":1.2.3-slim");
  });

  test("create --image slim runs the slim image, records the variant, installs nothing and names what is missing; --json and list say the variant", async () => {
    const w = world({ inspect: labelled({ [LABEL_VARIANT]: "slim", [LABEL_TOOLS]: "curl wget jq rg" }) });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "lean", "--image", "slim", "--json"]), VERSION));
    const out = w.json();
    expect(out.space.variant).toBe("slim");
    expect(out.space.image).toBe(REPO + ":1.2.3-slim");
    expect(readFileSync(join(w.fake, "run-args"), "utf8")).toContain(REPO + ":1.2.3-slim");
    expect(w.log().some((l) => l.startsWith("exec ") && (l.includes("apt-get") || l.includes("command -v")))).toBe(false);
    expect(plain(w.notes)).toContain("does not have git, ssh, unzip, python3, bun");
    expect(loadConfig(w.configPath).spaces.lean!.variant).toBe("slim");
    const config = loadConfig(w.configPath);
    await w.capture(() => spacesShow({ ...w.ctx(["spaces", "show", "lean", "--json"]), config } as Ctx));
    expect(w.json().variant).toBe("slim");
    await w.capture(() => spacesList({ ...w.ctx(["spaces", "list", "--json"]), config } as Ctx));
    expect(w.json().spaces[0].variant).toBe("slim");
  });

  test("create without --image makes a full space and, with the tools label, does not probe or install either", async () => {
    const w = world({ inspect: labelled() });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "box", "--json"]), VERSION));
    expect(w.json().space.variant).toBe("full");
    expect(w.log().some((l) => l.startsWith("exec "))).toBe(false);
  });

  test("an old image (no labels) still has its tools probed at create", async () => {
    const w = world({ inspect: unlabelled() });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "old", "--json"]), VERSION));
    expect(w.log().filter((l) => l.startsWith("exec ") && l.includes("command -v git"))).toHaveLength(1);
    expect(w.json().space.variant).toBe("full");
  });

  test("a start reads the labels of the image once and keeps them, where the container made from it takes them", async () => {
    const w = world({ inspect: labelled(), spaces: { dev: { mode: "persistent", volume: "prime-space-dev-work", image: REPO + ":1.2.3" } } });
    writeFileSync(join(w.fake, "containers", "prime-space-dev"), "exited\n");
    expect(cachedImageMeta(podman(), REPO + ":1.2.3")).toBeUndefined();
    await w.capture(() => spacesStart(w.ctx(["spaces", "start", "dev", "--json"], [])));
    expect(cachedImageMeta(podman(), REPO + ":1.2.3")?.version).toBe("26.12.5");
    expect(inspects(w)).toHaveLength(1);
  });

  test("upgrade of a slim space goes to the slim image of the build; a space with no variant goes to the full one", async () => {
    for (const [variant, want] of [["slim", REPO + ":1.2.3-slim"], [undefined, REPO + ":1.2.3"]] as const) {
      const w = world({ spaces: { dev: { mode: "persistent", volume: "prime-space-dev-work", ...(variant ? { variant } : {}) } } });
      writeFileSync(join(w.fake, "volumes", "prime-space-dev-work"), "");
      writeFileSync(join(w.fake, "containers", "prime-space-dev"), "running\n");
      await w.capture(() => spacesUpgrade(w.ctx(["spaces", "upgrade", "dev", "--yes", "--json"], [{ name: "yes", type: "boolean", description: "" }]), VERSION, { portFree: async () => true }));
      expect(w.json().to).toBe(want);
      expect(readFileSync(join(w.fake, "run-args"), "utf8")).toContain(want);
      expect(loadConfig(w.configPath).spaces.dev!.image).toBe(want);
    }
  });
});

// ---- exposed create ----------------------------------------------------------

describe.skipIf(process.platform === "win32")("create --expose", () => {
  async function run(argv: string[], onlineAfterMs?: number) {
    const w = world({ inspect: labelled(), gateway: { onlineAfterMs } });
    w.serveSpaces();
    const started = Date.now();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "pub", "--expose", "--gateway", w.gateway, "--json", ...argv]), VERSION));
    return { w, ms: Date.now() - started, out: w.json() };
  }

  test("returns without waiting for the tunnel: online false, tunnel starting, every other field as before", async () => {
    const { ms, out } = await run([]);
    expect(ms).toBeLessThan(2_500);
    expect(out.created).toBe(true);
    expect(out.exposed).toMatchObject({ device: "anon-acme", gateway: expect.stringContaining("127.0.0.1"), online: false, tunnel: "starting" });
    expect(typeof out.exposed.connect_url).toBe("string");
    expect(out.boot_ms).toBeGreaterThan(0);
  });

  test("a tunnel that is already up is reported as online", async () => {
    const { out } = await run([], 0);
    expect(out.exposed).toMatchObject({ online: true, tunnel: "online" });
  });

  test("--wait-online waits for it, as create always did", async () => {
    const quick = await run([], 1_200);
    expect(quick.out.exposed).toMatchObject({ online: false, tunnel: "starting" });
    const waited = await run(["--wait-online"], 1_200);
    expect(waited.out.exposed).toMatchObject({ online: true, tunnel: "online" });
    expect(waited.ms).toBeGreaterThan(quick.ms + 400);
    console.log("exposed create, tunnel up after 1.2 s: " + quick.ms + " ms without waiting, " + waited.ms + " ms with --wait-online");
  });

  test("the text output keeps its wording", async () => {
    const w = world({ inspect: labelled() });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "pub", "--expose", "--gateway", w.gateway]), VERSION));
    expect(plain(w.said)).toContain("exposed   anon-acme (tunnel starting)");
  });
});

// ---- doctor: a second storage ------------------------------------------------

describe.skipIf(process.platform === "win32")("the second storage of a user", () => {
  const HOST_NETNS = "net:[4026531833]";
  const ROOTLESS_NETNS = "net:[4026533794]";
  const aardvark = (pid: number, runRoot: string, netns = ROOTLESS_NETNS): StorageProcess => ({ pid, comm: "aardvark-dns", cmdline: ["/usr/libexec/podman/aardvark-dns", "--config", runRoot + "/networks/aardvark-dns", "-p", "53", "run"], netns });
  const ID = "0123456789abcdef".repeat(4);
  /**
   * A conmon as podman 4.9.3 (rootless, netavark, crun) starts it, argument for argument as read from a healthy host, with the names changed:
   * the exit dir is podman's tmp dir, the roots come in the exit command, the bundle and the pid file are under the two roots' `overlay-containers`.
   */
  const conmonArgv = (graph: string, run: string, tmp = "/run/user/1000/libpod/tmp"): string[] => {
    const exit = (...values: string[]) => values.flatMap((v) => ["--exit-command-arg", v]);
    return [
      "/usr/bin/conmon", "--api-version", "1", "-c", ID, "-u", ID, "-r", "/usr/bin/crun",
      "-b", graph + "/overlay-containers/" + ID + "/userdata", "-p", run + "/overlay-containers/" + ID + "/userdata/pidfile",
      "-n", "prime-space-acme", "--exit-dir", tmp + "/exits", "--full-attach", "-s", "-l", "journald", "--log-level", "warning", "--syslog",
      "--runtime-arg", "--log-format=json", "--runtime-arg", "--log", "--runtime-arg=" + run + "/overlay-containers/" + ID + "/userdata/oci-log",
      "--conmon-pidfile", run + "/overlay-containers/" + ID + "/userdata/conmon.pid", "--exit-command", "/usr/bin/podman",
      ...exit("--root", graph, "--runroot", run, "--log-level", "warning", "--cgroup-manager", "systemd", "--tmpdir", tmp, "--network-config-dir", "", "--network-backend", "netavark", "--volumepath", graph + "/volumes", "--db-backend", "sqlite", "--transient-store=false", "--runtime", "crun", "--storage-driver", "overlay"),
    ];
  };
  /** The mount table of a container's process: its overlay root, and the files podman binds in from the RUN root's overlay-containers (a relative root, as seen from the run root's tmpfs). */
  const containerMounts = (graph: string, runRelative = "/containers"): string =>
    "612 600 0:55 / / rw,relatime - overlay overlay rw,lowerdir=" + graph + "/overlay/l/AAAA:" + graph + "/overlay/l/BBBB,upperdir=" + graph + "/overlay/abc123/diff,workdir=" + graph + "/overlay/abc123/work,userxattr\n" +
    "613 612 0:30 " + runRelative + "/overlay-containers/" + ID + "/userdata/resolv.conf /etc/resolv.conf rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=1000k\n" +
    "614 612 0:30 " + runRelative + "/overlay-containers/" + ID + "/userdata/hosts /etc/hosts rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=1000k\n" +
    "615 612 0:30 " + runRelative + "/overlay-containers/" + ID + "/userdata/.containerenv /run/.containerenv rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=1000k\n";
  const conmon = (pid: number, graph: string, run = "/run/user/1000/containers", tmp?: string): StorageProcess => ({ pid, comm: "conmon", cmdline: conmonArgv(graph, run, tmp), mountinfo: containerMounts(graph) });
  const own = { graphRoot: "/home/acme/.local/share/containers/storage", runRoot: "/run/user/1000/containers", hostNetns: HOST_NETNS };
  const graph = own.graphRoot;

  test("a healthy rootless podman 4 (the real conmon shape, its bind mounts, one aardvark-dns in the rootless namespace): no finding", () => {
    const healthy = { ...own, processes: [aardvark(10, own.runRoot), conmon(11, graph), conmon(12, graph)] };
    expect(findSecondStorage(healthy)).toEqual([]);
    // the roots are read from the exit command, not from the exit dir (podman's tmp dir)
    expect(conmonRoots(conmonArgv(graph, own.runRoot))).toEqual({ graphRoot: graph, runRoot: own.runRoot });
    expect(runRootOf(conmon(1, graph))).toBe(own.runRoot);
    // the container's own files are bound in from the run root: they say nothing about the graph root
    expect(graphRootsFromMountinfo(containerMounts(graph))).toEqual([graph]);
    expect(graphRootsFromMountinfo(containerMounts(graph, "/run/user/1000/containers"))).toEqual([graph]);
  });

  test("a healthy podman 5 shows no finding either (no rootless-netns directory, the same exit command, the sqlite store)", () => {
    // Modelled on podman 5's source, not read from a host: the conmon arguments are built by the same code, and its network helpers keep no libpod/tmp/rootless-netns.
    const argv = conmonArgv(graph, own.runRoot, "/run/user/1000/libpod/tmp").map((a) => (a === "journald" ? "journald" : a));
    const p5: StorageProcess = { pid: 11, comm: "conmon", cmdline: argv, mountinfo: containerMounts(graph) };
    expect(findSecondStorage({ ...own, runtimeDir: "/run/user/1000", processes: [aardvark(10, own.runRoot), p5] })).toEqual([]);
    expect(findSecondStorage({ ...own, runtimeDir: "/run/user/1000", rootlessNetnsFiles: undefined, processes: [p5] })).toEqual([]);
  });

  test("the roots come from the bundle and the pid file when the exit command does not name them", () => {
    const argv = conmonArgv(graph, own.runRoot);
    const cut = argv.slice(0, argv.indexOf("--exit-command"));
    expect(conmonRoots(cut)).toEqual({ graphRoot: graph, runRoot: own.runRoot });
    expect(conmonRoots(["/usr/bin/conmon", "--exit-dir", "/run/user/1000/libpod/tmp/exits"])).toEqual({});
    // and from the exit command alone when the bundle and the pid file are somewhere else
    const moved = argv.map((a) => (a.includes("/overlay-containers/") && !a.startsWith("--runtime-arg") ? "/elsewhere/x" : a));
    expect(conmonRoots(moved)).toEqual({ graphRoot: graph, runRoot: own.runRoot });
  });

  test("another graph root and another run root are found", () => {
    const found = findSecondStorage({ ...own, processes: [aardvark(10, own.runRoot), conmon(11, graph), conmon(12, "/tmp/scratch/containers/storage", "/tmp/scratch/run")] });
    expect(found.map((f) => f.kind).sort()).toEqual(["graph-root", "run-root"]);
    expect(found.find((f) => f.kind === "graph-root")!.detail).toContain("/tmp/scratch/containers/storage");
    expect(found.find((f) => f.kind === "run-root")!.detail).toContain("/tmp/scratch/run");
  });

  test("two aardvark-dns are found; one in the host's own network namespace is found; one in another namespace alone is not", () => {
    const two = findSecondStorage({ ...own, processes: [aardvark(10, own.runRoot), aardvark(20, "/tmp/scratch/run", "net:[9]")] });
    expect(two.map((f) => f.kind).sort()).toEqual(["aardvark-count", "run-root"]);
    const inHost = findSecondStorage({ ...own, processes: [aardvark(30, own.runRoot, HOST_NETNS)] });
    expect(inHost.map((f) => f.kind)).toEqual(["aardvark-outside-netns"]);
    expect(inHost[0]!.detail).toContain("pid 30");
    // from the host the rootless namespace has no id to compare: whatever namespace it is in, an aardvark-dns that is not the host's own is left alone
    expect(findSecondStorage({ ...own, processes: [aardvark(31, own.runRoot, "net:[123]")] })).toEqual([]);
  });

  test("without podman's own roots, two different roots still count; trailing slashes do not", () => {
    expect(findSecondStorage({ processes: [conmon(1, "/a/storage"), conmon(2, "/b/storage")] }).map((f) => f.kind)).toEqual(["graph-root"]);
    expect(findSecondStorage({ graphRoot: graph + "/", runRoot: own.runRoot + "/", processes: [conmon(1, graph)] })).toEqual([]);
    expect(graphRootsFromMountinfo("x - overlay overlay rw,lowerdir=/g/overlay/l/A,upperdir=/g/overlay/i/diff")).toEqual(["/g"]);
    expect(runRootOf(aardvark(1, "/r"))).toBe("/r");
  });

  describe.skipIf(process.platform === "win32")("an emptied rootless-netns directory", () => {
    const RUN = "/run/user/1000";
    const whole = ["resolv.conf", "run", "run/systemd", "run/user", "run/user/1000", "run/user/1000/netns", "var", "var/lib", "var/lib/cni"];
    const snap = (rootlessNetnsFiles: string[] | undefined, processes: StorageProcess[] = [conmon(11, graph)]) => ({ ...own, runtimeDir: RUN, rootlessNetnsFiles, processes: [aardvark(10, own.runRoot), ...processes] });

    test("empty or partial while containers run is found; whole, absent, or with no container running is not", () => {
      expect(requiredNetnsEntries()).toEqual(["resolv.conf", "run", "var"]);
      expect(findSecondStorage(snap(whole))).toEqual([]);
      const empty = findSecondStorage(snap([]));
      expect(empty.map((f) => f.kind)).toEqual(["rootless-netns-incomplete"]);
      expect(empty[0]!.detail).toContain("empty");
      const partial = findSecondStorage(snap(["run", "run/systemd"]));
      expect(partial[0]!.detail).toContain("missing resolv.conf, var");
      expect(findSecondStorage(snap(undefined))).toEqual([]);
      expect(findSecondStorage(snap([], []))).toEqual([]);
    });

    test("the podman error is recognised, in both of its forms", () => {
      expect(isRootlessNetnsFailure("Error: failed to mount runtime directory for rootless netns: no such file or directory")).toBe(true);
      expect(isRootlessNetnsFailure("failed to mount /run/systemd directory for rootless netns: x")).toBe(true);
      expect(isRootlessNetnsFailure("Error: cannot find image")).toBe(false);
    });

    test("the repair is printed with the real paths, and says it is not run", () => {
      const text = netnsRepair(RUN);
      expect(text).toContain("R=" + RUN + "/libpod/tmp/rootless-netns");
      expect(text).toContain("mkdir -p R" + RUN + "/netns R/run/systemd R/var/lib/cni");
      expect(text).toContain("nameserver 10.0.2.3");
      expect(text).toContain(RUN + "/containers/networks/aardvark-dns/aardvark.pid");
      expect(text).toContain("does not run these steps");
    });

    test("the directory is read from the file system, relative to itself; no directory is undefined", () => {
      const dir = mkdtempSync(join(tmpdir(), "prime-netns-"));
      try {
        expect(readRootlessNetnsFiles(dir)).toBeUndefined();
        const root = join(dir, "libpod", "tmp", "rootless-netns");
        mkdirSync(root, { recursive: true });
        expect(readRootlessNetnsFiles(dir)).toEqual([]);
        mkdirSync(join(root, "run", "systemd"), { recursive: true });
        writeFileSync(join(root, "resolv.conf"), "nameserver 10.0.2.3\n");
        expect(readRootlessNetnsFiles(dir)!.sort()).toEqual(["resolv.conf", "run", "run/systemd"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("doctor prints the repair for it; a start that fails with the error names it too", async () => {
      const w = world({ spaces: { dev: {} } });
      await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => snap([]) }));
      const hints: string[] = w.json().hints;
      expect(w.json().storage.findings.map((f: { kind: string }) => f.kind)).toEqual(["rootless-netns-incomplete"]);
      expect(hints.some((h) => h.includes("Repair without stopping the spaces"))).toBe(true);
      await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => snap(whole) }));
      expect(w.json().hints.join(" ")).not.toContain("Repair without stopping");
      writeFileSync(join(w.fake, "containers", "prime-space-dev"), "exited\n");
      writeFileSync(join(w.fake, "startfail"), "Error: failed to mount runtime directory for rootless netns: no such file or directory\n");
      const err = await w.capture(() => spacesStart(w.ctx(["spaces", "start", "dev"], []))).then(() => undefined, (e: unknown) => e as { hint?: string });
      expect(err?.hint).toContain("rootless network namespace");
      expect(err?.hint).toContain("Repair without stopping the spaces");
    });
  });

  test("doctor says it, and why, and leads with the repair that stops nothing; stopping the spaces is the last resort, with its warning", async () => {
    const w = world();
    const snapshot = { ...own, runtimeDir: "/run/user/1000", processes: [aardvark(10, own.runRoot), aardvark(20, "/tmp/scratch/run", HOST_NETNS)] };
    await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => snapshot }));
    const out = w.json();
    expect(out.storage.ok).toBe(false);
    expect(out.storage.findings.map((f: { kind: string }) => f.kind)).toContain("aardvark-outside-netns");
    const hints: string[] = out.hints;
    const repair = hints.findIndex((h) => h.includes("Repair without stopping the spaces"));
    const last = hints.findIndex((h) => h.includes("stop every space"));
    expect(hints[0]).toContain("DNS");
    expect(repair).toBeGreaterThan(-1);
    expect(last).toBeGreaterThan(repair);
    expect(hints[last]).toMatch(/^Last resort/);
    expect(hints[last]!.indexOf("loses /root/work")).toBeLessThan(hints[last]!.indexOf("copy out"));
    expect(hints[last]).toContain("and start them again");
    expect(hints.slice(0, repair).join(" ")).not.toContain("stop every space");
  });

  test("the repair that stops nothing is printed for the namespace and the aardvark-dns, not for another graph or run root", async () => {
    const w = world();
    const run = async (processes: StorageProcess[]) => {
      await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => ({ ...own, runtimeDir: "/run/user/1000", processes }) }));
      return w.json().hints.join("\n") as string;
    };
    const roots = await run([aardvark(10, own.runRoot), conmon(11, graph), conmon(12, "/tmp/scratch/containers/storage", "/tmp/scratch/run")]);
    expect(roots).toContain("looks wrong");
    expect(roots).not.toContain("Repair without stopping");
    expect(roots).toContain("Last resort");
    const dns = await run([aardvark(10, own.runRoot), aardvark(20, own.runRoot)]);
    expect(dns).toContain("Repair without stopping");
  });

  test("the other hints of doctor are kept, one per condition, after the storage hints", async () => {
    const w = world({ spaces: { off: { cgroup_mode: "disabled" }, old: { cgroup_mode: undefined }, legacy: { secret_dir: undefined } } });
    await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => ({ ...own, runtimeDir: "/run/user/1000", processes: [aardvark(10, own.runRoot), aardvark(20, own.runRoot)] }) }));
    const hints: string[] = w.json().hints;
    const at = (text: string) => hints.findIndex((h) => h.startsWith(text));
    expect(hints[at("Some spaces were created with cgroups disabled")]).toBe("Some spaces were created with cgroups disabled; cpu/memory limits are not enforced for them. Delete and recreate after fixing systemd, or start them with --allow-no-limits.");
    expect(hints[at("Some spaces predate limit tracking")]).toBe("Some spaces predate limit tracking; recreate them to record and enforce limits.");
    expect(hints[at("Some spaces keep their token")]).toBe("Some spaces keep their token in the container config (legacy); recreate them to mount it as a read-only file instead.");
    expect(at("Last resort")).toBeGreaterThan(-1);
    expect(at("Some spaces were created")).toBeGreaterThan(at("Last resort"));
    expect(at("Some spaces keep")).toBeGreaterThan(at("Some spaces predate"));
  });

  test("doctor on a healthy podman 4 prints no storage warning at all", async () => {
    const w = world();
    await w.capture(() => spacesDoctor(w.ctx(["spaces", "doctor", "--json"]), { storage: () => ({ ...own, runtimeDir: "/run/user/1000", rootlessNetnsFiles: ["resolv.conf", "run", "run/systemd", "var"], processes: [aardvark(10, own.runRoot), conmon(11, graph)] }) }));
    expect(w.json().storage).toEqual({ ok: true, findings: [] });
    expect(w.json().hints.join(" ")).not.toMatch(/stop every space|DNS|Repair/);
  });
});

// ---- prune-images ------------------------------------------------------------

describe.skipIf(process.platform === "win32")("prune-images", () => {
  const row = (id: string, names: string[], created: number, extra: Partial<{ RepoDigests: string[]; Size: number }> = {}) => ({ Id: id.repeat(64).slice(0, 64), Names: names, Created: created, RepoDigests: [], Size: 450_000_000, ...extra });
  // 1: on the config's tag; 2: unused old; 3: the container's image under another tag; 4: this build's tag; 5: unused old; 6: not ours; 7: slim of this build, 8: an older tag moved off this build's
  const IMAGES = [
    row("1", [REPO + ":0.9.0"], 100),
    row("2", [REPO + ":0.8.0"], 90),
    row("3", [REPO + ":0.7.0"], 80),
    row("4", [REPO + ":" + VERSION], 300),
    row("5", [REPO + ":0.6.0"], 70),
    row("6", ["localhost/prime-space-livegate:latest"], 50),
    row("7", [REPO + ":" + VERSION + "-slim"], 310),
    row("8", [REPO + ":0.5.0", "localhost/mine:keep"], 60),
    row("9", [], 55, { RepoDigests: [REPO + "@" + DIGEST2] }),
  ];
  const setup = (spaces: Record<string, Partial<SpaceEntry>> = { dev: {} }) => {
    const w = world({ spaces });
    writeFileSync(join(w.fake, "images.json"), JSON.stringify(IMAGES));
    writeFileSync(join(w.fake, "image-of-prime-space-dev"), "3".repeat(64) + "\n");
    return w;
  };
  const prune = (w: World, argv: string[]) => w.capture(() => spacesPruneImages(w.ctx(["spaces", "prune-images", ...argv]), VERSION));
  const rmis = (w: World) => w.log().filter((l) => l.startsWith("rmi"));

  test("without --yes it only says what it would delete, and deletes nothing", async () => {
    const w = setup();
    await prune(w, []);
    expect(rmis(w)).toEqual([]);
    const text = plain(w.said);
    expect(text).toContain("would remove 3 image(s)");
    expect(text).toContain("dry run: nothing was deleted");
    await prune(w, ["--json"]);
    expect(rmis(w)).toEqual([]);
    expect(w.json().dry_run).toBe(true);
    expect(w.json().runtimes[0].removed).toEqual([]);
  });

  test("with --yes it removes the images no space uses and no others", async () => {
    const w = setup();
    await prune(w, ["--yes", "--json"]);
    const out = w.json();
    expect(out.dry_run).toBe(false);
    const gone = out.runtimes[0].remove.map((r: { id: string }) => r.id).sort();
    expect(gone).toEqual(["222222222222", "555555555555", "999999999999"]);
    expect(out.runtimes[0].removed.map((id: string) => id.slice(0, 12)).sort()).toEqual(gone);
    expect(out.reclaimed_bytes).toBe(3 * 450_000_000);
    expect(rmis(w).sort()).toEqual(["rmi " + REPO + ":0.6.0", "rmi " + REPO + ":0.8.0", "rmi " + "9".repeat(64)].sort());
    const kept = Object.fromEntries(out.runtimes[0].keep.map((k: { id: string; reason: string }) => [k.id, k.reason]));
    expect(kept).toEqual({ "111111111111": "in-use", "333333333333": "in-use", "444444444444": "current", "777777777777": "current" });
  });

  test("an image a stopped space's container was made from is kept; so is one a space names, whatever else says", async () => {
    const w = setup({ dev: {}, other: { image: REPO + ":0.8.0" } });
    writeFileSync(join(w.fake, "image-of-prime-space-other"), "5".repeat(64) + "\n");
    writeFileSync(join(w.fake, "containers", "prime-space-other"), "exited\n");
    await prune(w, ["--yes", "--json"]);
    expect(w.json().runtimes[0].remove.map((r: { id: string }) => r.id).sort()).toEqual(["999999999999"]);
  });

  test("a space that names its image by digest keeps it", async () => {
    const w = setup({ dev: { image: REPO + "@" + DIGEST2 } });
    await prune(w, ["--json"]);
    expect(w.json().runtimes[0].remove.map((r: { id: string }) => r.id)).not.toContain("999999999999");
  });

  test("an image the runtime refuses to remove is reported, and the others still go", async () => {
    const w = setup();
    writeFileSync(join(w.fake, "rmifail"), "");
    // Bun ignores an exitCode set to undefined, so what was not set is put back as 0.
    const was = process.exitCode ?? 0;
    await prune(w, ["--yes", "--json"]);
    process.exitCode = was;
    expect(w.json().runtimes[0].removed).toEqual([]);
    expect(w.json().runtimes[0].failed).toHaveLength(3);
    expect(rmis(w)).toHaveLength(3);
  });

  test("the plan: only images that are all of the space repository are looked at; of a moved tag only the newest is current", () => {
    const rows: ImageRow[] = [
      { id: "a".repeat(64), names: [REPO + ":1.2.3"], digests: [], created: 10 },
      { id: "b".repeat(64), names: [REPO + ":1.2.3"], digests: [], created: 20 },
      { id: "c".repeat(64), names: [REPO + ":0.1.0", "registry.acme.test/x:1"], digests: [], created: 5 },
      { id: "d".repeat(64), names: [], digests: [REPO + "@" + DIGEST], created: 1 },
    ];
    const plan = planPrune(rows, { spaceImages: [], containerImageIds: [], current: { full: [REPO + ":1.2.3", REPO + "@" + DIGEST], slim: [REPO + ":1.2.3-slim"] } });
    expect(plan.keep.map((k) => [k.image.id[0], k.reason])).toEqual([["b", "current"], ["d", "current"]]);
    expect(plan.remove.map((r) => r.id[0])).toEqual(["a"]);
  });

  test("the list parsers read podman, docker and Apple output", () => {
    expect(parseImageList("podman", JSON.stringify([{ Id: "x".repeat(64), Names: ["a:1"], RepoDigests: ["a@sha256:" + "1".repeat(64)], Created: 5 }]))[0]).toMatchObject({ names: ["a:1"], created: 5 });
    expect(parseImageList("podman", JSON.stringify([{ Id: "x".repeat(64), Names: null }]))[0]!.names).toEqual([]);
    expect(parseImageList("docker", '{"ID":"sha256:abc123456789","Repository":"r/x","Tag":"1","CreatedAt":"2026-01-01 00:00:00 +0000 UTC"}\n{"ID":"q","Repository":"<none>","Tag":"<none>"}')).toHaveLength(1);
    expect(parseImageList("apple", JSON.stringify([{ reference: "r/x:1", digest: DIGEST }]))[0]).toMatchObject({ names: ["r/x:1"] });
  });
});

// ---- top: disk ---------------------------------------------------------------

describe.skipIf(process.platform === "win32")("the disk of a space in top", () => {
  test("sizes parse; the line adds layer and work", () => {
    expect(parseSizeRw("12345\n")).toBe(12345);
    expect(parseSizeRw("<no value>")).toBeUndefined();
    expect(parseDuKib("2048\t/x\n")).toBe(2048 * 1024);
    expect(parseDuKib("du: error")).toBeUndefined();
    const line = diskLine({ rw_bytes: 1024 * 1024, volume_bytes: 2 * 1024 * 1024 });
    expect(line.replace(/\u001b\[[0-9;]*m/g, "")).toBe("disk 1.0 MiB layer + 2.0 MiB work = 3.0 MiB");
    expect(diskLine(undefined).replace(/\u001b\[[0-9;]*m/g, "")).toBe("disk -");
  });

  test("the layer comes from the runtime and the volume from its directory; Apple has no per-container size", () => {
    const w = world();
    writeFileSync(join(w.fake, "sizerw"), "4096\n");
    const work = join(w.dir, "work");
    mkdirSync(work);
    writeFileSync(join(work, "f"), "x".repeat(10_000));
    const space = { container: "c1", work_dir: work } as SpaceEntry;
    const disk = captureTopDisk(podman(), space)!;
    expect(disk.rw_bytes).toBe(4096);
    expect(disk.volume_bytes).toBeGreaterThanOrEqual(8 * 1024);
    expect(captureTopDisk({ kind: "apple", bin: "container" }, space)).toBeUndefined();
  });

  test("top --json carries it", async () => {
    const w = world({ spaces: { dev: {} } });
    writeFileSync(join(w.fake, "containers", "prime-space-dev"), "running\n");
    writeFileSync(join(w.fake, "sizerw"), "777\n");
    await w.capture(() => spacesTop(w.ctx(["spaces", "top", "dev", "--once", "--json"], [])));
    expect(w.json().disk).toEqual({ rw_bytes: 777 });
  });
});

// ---- the edges -----------------------------------------------------------------

describe.skipIf(process.platform === "win32")("the edges of the cache, of prune and of an update", () => {
  test("a stored entry that is not valid counts as missing: the image is inspected and the labels it says are used", () => {
    const w = world({ inspect: labelled() });
    const ref = REPO + "@" + DIGEST;
    const bad: Array<Record<string, unknown>> = [
      { tools: "git ssh unzip curl wget jq rg python3 bun", version: "26.12.5" },
      { variant: "huge" },
      { tools: ["git", 5] },
      { tools: ["git ssh"] },
      { version: 5 },
    ];
    for (const entry of bad) {
      forgetImageMeta();
      writeFileSync(imageStorePath(w.configPath), JSON.stringify({ version: 1, images: { ["podman:" + DIGEST]: entry } }));
      const before = inspects(w).length;
      const meta = readImageMeta(podman(), ref, w.configPath)!;
      expect(inspects(w).length).toBe(before + 1);
      expect(meta.tools).toEqual(["git", "ssh", "unzip", "curl", "wget", "jq", "rg", "python3", "bun"]);
      expect(absentTools(meta, ["git", "bun"])).toEqual([]);
    }
    // a store that is not an object at all is read as empty
    forgetImageMeta();
    writeFileSync(imageStorePath(w.configPath), JSON.stringify({ version: 1, images: ["x"] }));
    expect(readImageMeta(podman(), ref, w.configPath)?.version).toBe("26.12.5");
  });

  test("a tools label is believed without a version label (nothing is probed or installed)", () => {
    const w = world();
    const meta: ImageMeta = { digest: DIGEST, tools: ["curl", "jq"] };
    expect(ensureSpaceTools(podman(), "c1", w.ctx([]), meta, ["curl", "git"])).toEqual(["git"]);
    expect(w.log()).toEqual([]);
  });

  test("an image with no name and no digest is never a prune candidate", () => {
    const rows = parseImageList("podman", JSON.stringify([{ Id: "f".repeat(64), Names: null, RepoDigests: null, Created: 1 }]));
    expect(rows).toHaveLength(1);
    expect(planPrune(rows, { spaceImages: [], containerImageIds: [], current: { full: [], slim: [] } })).toEqual({ keep: [], remove: [] });
    expect(planPrune([{ id: "e".repeat(64), names: [], digests: [], created: 0 }], { spaceImages: [], containerImageIds: [], current: { full: [], slim: [] } }).remove).toEqual([]);
  });

  test("a container's image id matches by prefix, in either direction, and a short or different id does not", () => {
    const full = "c".repeat(64);
    const row: ImageRow = { id: full, names: [REPO + ":0.1.0"], digests: [], created: 1 };
    const plan = (ids: string[]) => planPrune([row], { spaceImages: [], containerImageIds: ids, current: { full: [], slim: [] } });
    expect(plan([full.slice(0, 12)]).keep).toHaveLength(1);
    expect(plan(["sha256:" + full]).keep).toHaveLength(1);
    expect(plan(["c".repeat(11)]).keep).toHaveLength(0);
    expect(plan(["d".repeat(64)]).keep).toHaveLength(0);
    expect(planPrune([{ ...row, id: full.slice(0, 12) }], { spaceImages: [], containerImageIds: [full], current: { full: [], slim: [] } }).keep).toHaveLength(1);
  });

  test("Apple's list: the digest is read from descriptor.digest, wrapped in configuration or not; rows that share the start of a reference stay apart", () => {
    const d1 = "sha256:" + "1".repeat(64);
    const d2 = "sha256:" + "2".repeat(64);
    const rows = parseImageList(
      "apple",
      JSON.stringify([
        { reference: REPO + ":0.8.0", descriptor: { digest: d1, mediaType: "x", size: 1 } },
        { configuration: { descriptor: { digest: d2 }, name: REPO + ":0.9.0" }, id: "ignored", variants: [] },
      ]),
    );
    expect(rows.map((r) => r.id)).toEqual(["1".repeat(64), "2".repeat(64)]);
    expect(rows.map((r) => r.names)).toEqual([[REPO + ":0.8.0"], [REPO + ":0.9.0"]]);
    expect(rows[0]!.digests).toEqual([REPO + "@" + d1]);
    const plan = planPrune(rows, { spaceImages: [REPO + ":0.9.0"], containerImageIds: [], current: { full: [], slim: [] } });
    expect(plan.remove.map((r) => r.id)).toEqual(["1".repeat(64)]);
    expect(plan.keep.map((k) => k.image.id)).toEqual(["2".repeat(64)]);
  });

  test("prune reports by the whole id: two images that share their first 12 characters are told apart", async () => {
    const w = world({ spaces: { dev: { image: REPO + ":9.9.9" } } });
    const a = "a".repeat(12) + "1".repeat(52);
    const b = "a".repeat(12) + "2".repeat(52);
    writeFileSync(join(w.fake, "images.json"), JSON.stringify([
      { Id: a, Names: [REPO + ":0.1.0"], RepoDigests: [], Created: 1, Size: 10 },
      { Id: b, Names: [REPO + ":0.2.0"], RepoDigests: [], Created: 2, Size: 20 },
    ]));
    await w.capture(() => spacesPruneImages(w.ctx(["spaces", "prune-images", "--yes", "--json"]), VERSION));
    const out = w.json().runtimes[0];
    expect(out.remove.map((r: { image_id: string }) => r.image_id).sort()).toEqual([a, b]);
    expect(out.removed.sort()).toEqual([a, b]);
    expect(out.remove[0].id).toBe(out.remove[1].id);
  });

  test("prime update keeps a fleet space on the slim image of the build", async () => {
    const slim = REPO + ":" + VERSION + "-slim";
    const w = world({ spaces: { fl: { fleet: "acme", variant: "slim", image: slim, entrypoint: ENTRYPOINT_VERSION } } });
    await refreshFleetSpaceImages(w.ctx([]), VERSION);
    expect(plain(w.said)).toContain("already on");
    expect(w.log().filter((l) => /^(rm|run|start|pull)/.test(l))).toEqual([]);
  });

  test("an exposed create whose tunnel is not up says what to run; start --json says the tunnel too", async () => {
    const w = world({ inspect: labelled() });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "pub", "--expose", "--gateway", w.gateway]), VERSION));
    const note = plain(w.notes);
    expect(note).toContain("prime spaces logs pub");
    expect(note).not.toContain("prime spaces show");
    const s = world({ spaces: { dev: { expose: true } }, gateway: { onlineAfterMs: 0 } });
    Object.assign(s.config.spaces.dev!, { gateway: s.gateway, gateway_device: "anon-acme", remote_token: "rt-acme" });
    writeFileSync(join(s.fake, "containers", "prime-space-dev"), "exited\n");
    await s.capture(() => spacesStart(s.ctx(["spaces", "start", "dev", "--json"], [])));
    expect(s.json().exposed).toMatchObject({ device: "anon-acme", online: true, tunnel: "online" });
  });

  test("the create note names no variant it does not know", async () => {
    const w = world({ inspect: labelled({ [LABEL_VARIANT]: "", [LABEL_TOOLS]: "curl" }) });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "box", "--json"]), VERSION));
    expect(plain(w.notes)).toContain("  this image does not have git");
  });
});

// ---- what the labels decide about the entrypoint ----------------------------

describe.skipIf(process.platform === "win32")("the token files and the options probe follow what the image's labels say", () => {
  const space = { id: "s", runtime: "podman", image: "img", mode: "ephemeral", container: "c", token: "t", port: 7777, expose: true, gateway: "https://gw.acme.example", gateway_device: "anon-1" } as SpaceEntry;

  test("entrypointFeatures: decided from the version label, and flags are known only where the token files are decided", () => {
    expect(entrypointFeatures({ digest: DIGEST, version: "26.12.5" })).toEqual({ tokenFiles: true, knownFlags: true });
    expect(entrypointFeatures({ digest: DIGEST, version: "26.12.9-dev" })).toEqual({ tokenFiles: true, knownFlags: true });
    expect(entrypointFeatures({ digest: DIGEST, version: "26.12.4" })).toEqual({ tokenFiles: false, knownFlags: false });
    expect(entrypointFeatures({ digest: DIGEST, version: "25.1.0", tools: ["curl"] })).toEqual({ tokenFiles: false, knownFlags: false });
    // not known: no labels, labels without a version, nothing read
    expect(entrypointFeatures({ digest: DIGEST })).toEqual({ tokenFiles: undefined, knownFlags: false });
    expect(entrypointFeatures({ digest: DIGEST, tools: ["curl"], variant: "full" })).toEqual({ tokenFiles: undefined, knownFlags: false });
    expect(entrypointFeatures(undefined)).toEqual({ tokenFiles: undefined, knownFlags: false });
  });

  test("a script never skips the help probe while the token files are left to it, whatever it is told", () => {
    const script = entrypointScript(space, "acme", undefined, true);
    expect(script).toContain("code-mcp --help");
    expect(script).toContain('case "$help" in *\'--token-file <path>\'*)');
    expect(entrypointScript(space, "acme", undefined, false)).toBe(script);
    expect(entrypointScript(space, "acme")).toBe(script);
    // decided and told it: no probe at all; decided and not told: the probe of the other options stays
    expect(entrypointScript(space, "acme", true, true)).not.toContain("--help");
    expect(entrypointScript(space, "acme", false, true)).not.toContain("--help");
    expect(entrypointScript(space, "acme", true, false)).toContain("code-mcp --help");
    expect(entrypointScript(space, "acme", true, false)).not.toContain('case "$help" in *\'--token-file');
  });

  test("every runtime's container is made through spaceRunArgs, which takes the labels it is given", () => {
    const secret = join(tmpdir(), "prime-secret-dir");
    for (const runtime of [{ kind: "podman", bin: "podman" }, { kind: "apple", bin: "container", capDrop: true }] as const) {
      const last = (meta: ImageMeta | undefined) => spaceRunArgs(runtime, space, "img", secret, true, "acme", meta).at(-1)!;
      expect(last({ digest: DIGEST, version: "26.12.5" })).toBe(entrypointScript(space, "acme", true, true));
      expect(last({ digest: DIGEST, version: "26.12.4" })).toBe(entrypointScript(space, "acme", false, false));
      expect(last(undefined)).toBe(entrypointScript(space, "acme"));
    }
    // and nothing else makes one
    const text = readFileSync(join(import.meta.dir, "..", "src", "spaces.ts"), "utf8");
    expect(text.match(/[^\w]containerArgs\(/g)?.length).toBe(2); // its definition and the one call in spaceRunArgs
    expect(text.match(/spaceRunArgs\(runtime/g)?.length).toBe(2);
  });

  /** The command line of the container that `prime spaces create --expose` made, as the fake runtime recorded it. */
  async function created(inspect: object | false): Promise<string> {
    const w = world(inspect === false ? {} : { inspect });
    w.serveSpaces();
    await w.capture(() => spacesCreate(w.ctx(["spaces", "create", "--runtime", "podman", "--name", "box", "--expose", "--gateway", w.gateway, "--json"]), VERSION));
    return readFileSync(join(w.fake, "run-args"), "utf8");
  }

  test("an image labelled with the release that has the token files: the files, and no probe", async () => {
    const run = await created(labelled());
    expect(run).toContain("--token-file /run/prime/token");
    expect(run).toContain("--gateway-token-file /run/prime/gateway-token");
    expect(run).not.toContain("--help");
    expect(run).not.toContain('case "$help"');
    expect(run).not.toContain("cat /run/prime/token");
    expect(run).not.toContain("PRIME_CHILD_DEVICE_TOKEN");
    expect(run).toContain("--cap-drop SETPCAP");
  });

  test("an image labelled with an older release: the old way, never the option its prime does not know; the other options are still asked", async () => {
    const run = await created([{ Id: DIGEST.slice(7), Digest: DIGEST, Config: { Labels: { [LABEL_VERSION]: "26.12.4", [LABEL_VARIANT]: "full", [LABEL_TOOLS]: "git curl" } } }]);
    expect(run).not.toContain("--token-file");
    expect(run).not.toContain("--gateway-token-file");
    expect(run).toContain("cat /run/prime/token");
    expect(run).toContain("export PRIME_CHILD_DEVICE_TOKEN=$(cat /run/prime/gateway-token)");
    expect(run).toContain("code-mcp --help");
  });

  test("an image without labels: asked at the start, as before", async () => {
    const run = await created(unlabelled());
    expect(run).toContain("code-mcp --help");
    expect(run).toContain('case "$help" in *\'--token-file <path>\'*)');
    expect(run).toContain("cat /run/prime/token");
    expect(run).toContain("--token-file /run/prime/token");
    // and an image that could not be inspected at all is no different
    const none = await created(false);
    expect(none).toContain('case "$help" in *\'--token-file <path>\'*)');
  });
});
