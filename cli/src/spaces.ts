// "prime spaces ..." - disposable or persistent Linux codespaces that run the
// bundled device buddy (no gateway) and register themselves as local devices.
//
// Every space is a rootless container: Apple's container CLI on macOS (one
// micro-VM per space, so root inside is not root on the host) or rootless podman
// on Linux. The MCP server binds inside the container; the host reaches it over
// the runtime's private network (Apple vmnet address) or a loopback publish
// (podman/docker). The space's token is the only credential and is generated per
// space.

import { PUSH_IN, ensureHostDir } from "./push/agent-channel.ts";
import type { LinkDown } from "./space-link.ts";
import { SPACE_START_NO_AGENT, podmanEnv, runPodmanSync, systemdBus } from "./space-runtime.ts";
import { bool, num, str, strList, type ParsedArgs } from "./args.ts";
import { addCaller, loadOrCreateCallerKey } from "./caller-key.ts";
import { saveConfig, type Config, type SpaceEntry } from "./config.ts";
import type { Ctx } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { bold, cyan, dim, green, printJson, red, table, yellow } from "./output.ts";
import { formatBytes } from "./files.ts";
import { prompts } from "./prompt.ts";
import { connectUrlFor, probeCredential, registerAnonymous, type AnonymousDevice } from "./connect.ts";
import { fleetWorkDir, planFleetJoin, setupFleetSpace, type FleetSpaceOptions, type FleetSpaceSetup } from "./fleet-space.ts";
import { readCodeArg, type GivenCode } from "./fleet-claim.ts";
import { dropMemberFiles, incarnationBehindInvite, memberFilesAreStale, reusableFleetDevice } from "./fleet-identity.ts";
import { SettingsPendingError, ensureFleetAgent, linkDownText, liveLinksDown, livePrimarySpaces, livePrimaryWord, readyFleetAgent, type ReadyAgentDeps } from "./fleet-daemon.ts";
import { enrolHostCaller, memberIsPinned } from "./fleet-enrol.ts";
import { fleetKeyFile } from "./fleets.ts";
import { ENV, fleetCallExample, resolveGateway } from "./target.ts";
import { allVaultCompanies, brokerScopeFor } from "./vaults.ts";
import { type BrokerScope, ensureBroker, registerBrokerScope, unregisterBrokerScope } from "./vault-broker.ts";
import { FLAGS_SINCE, SPACE_IMAGE_REPO, absentTools, cachedImageMeta, imageAtLeast, imageHas, parseImageList, planPrune, readImageMeta, removalTargets, type ImageMeta, type ImageRow, type SpaceVariant } from "./space-image.ts";
import { findSecondStorage, isRootlessNetnsFailure, netnsRepair, readHostNetns, readRootlessNetnsFiles, readStorageProcesses, storageAdvice, type StorageFinding, type StorageSnapshot } from "./space-storage.ts";

const SPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_PORT = 7777;
const READY_TIMEOUT_MS = 90_000;
/** How often a starting space is asked whether it answers: the wait ends within this of the tool server listening. */
export const READY_POLL_MS = 25;

export type RuntimeKind = "apple" | "podman" | "docker";

export interface RuntimeInfo {
  kind: RuntimeKind;
  bin: string;
  /** Apple's `container` takes --cap-drop from this release (0.12.0); anything else (unset, an older or unreadable version) is started without the drops. */
  capDrop?: boolean;
}

interface ContainerInfo {
  state: "running" | "stopped" | "missing";
  ip?: string;
}

// ---- small process helpers -------------------------------------------------

function exec(
  bin: string,
  args: string[],
  timeoutMs = 60_000,
  env?: Record<string, string | undefined>,
): { code: number; out: string; err: string } {
  try {
    const proc = Bun.spawnSync({
      cmd: [bin, ...args],
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      timeout: timeoutMs,
      // Always given: Bun hands a child the environment the process started with unless it is told otherwise, whatever
      // was removed from `process.env` since (the handover variables of an update, see `takeHandoverEnv`).
      env: env ?? process.env,
    });
    return {
      code: proc.exitCode ?? 1,
      out: proc.stdout ? proc.stdout.toString() : "",
      err: proc.stderr ? proc.stderr.toString() : "",
    };
  } catch (err) {
    // A missing binary (systemctl on macOS, for example) is just a failed probe.
    return { code: 1, out: "", err: err instanceof Error ? err.message : String(err) };
  }
}

async function execStream(bin: string, args: string[]): Promise<number> {
  const proc = Bun.spawn({ cmd: [bin, ...args], stdout: "inherit", stderr: "inherit", stdin: "ignore", env: process.env });
  return await proc.exited;
}

/**
 * Where the runtimes are installed by their own installers. A non-login shell (ssh host 'prime update') has a PATH of /usr/bin:/bin:..., without them.
 * Docker Desktop on macOS puts docker in /usr/local/bin (a link) and in its app bundle; Homebrew puts podman in /opt/homebrew/bin (Apple silicon) or /usr/local/bin.
 */
export const STANDARD_BIN_DIRS: readonly string[] = ["/usr/local/bin", "/opt/homebrew/bin", "/Applications/Docker.app/Contents/Resources/bin"];

function which(cmd: string): string | undefined {
  // The path as it is now: Bun looks at the one the process started with unless it is told.
  return Bun.which(cmd, { PATH: process.env.PATH ?? "" }) ?? undefined;
}

/**
 * A runtime's program: on the PATH, or else in one of the standard install dirs. A program found there has its dir added to the end of this process's PATH,
 * because the runtimes are run by their bare name (and so are the programs they start, docker's credential helpers included).
 */
export function whichRuntime(cmd: string, dirs: readonly string[] = STANDARD_BIN_DIRS): string | undefined {
  const found = which(cmd);
  if (found !== undefined || process.platform === "win32") return found;
  for (const dir of dirs) {
    const path = Bun.which(cmd, { PATH: dir });
    if (path === null) continue;
    const current = process.env.PATH ?? "";
    if (!current.split(delimiter).includes(dir)) process.env.PATH = current === "" ? dir : current + delimiter + dir;
    return path;
  }
  return undefined;
}

function podmanExec(args: string[], timeoutMs = 60_000, env?: Record<string, string | undefined>) {
  const base = podmanEnv();
  return exec("podman", args, timeoutMs, env ?? base);
}

/** Run a command in a space's runtime, with the user-systemd env for podman. A podman call that can start the network's
 *  helpers (aardvark-dns) runs in a systemd scope of its own, so the helper does not die with the caller's cgroup. */
export function runtimeExec(
  runtime: RuntimeInfo,
  args: string[],
  timeoutMs = 60_000,
  env?: Record<string, string | undefined>,
) {
  if (runtime.kind === "podman") {
    return runPodmanSync(runtime.bin, args, timeoutMs, env ?? podmanEnv());
  }
  return exec(runtime.bin, args, timeoutMs, env);
}

/** The commands a space is expected to have, and the packages they come in. */
const SPACE_TOOLS = ["git", "ssh", "unzip", "curl", "wget", "jq", "rg", "python3", "bun"];
const SPACE_TOOL_PACKAGES = [
  "git",
  "openssh-client",
  "unzip",
  "curl",
  "wget",
  "jq",
  "ripgrep",
  "python3",
];

/**
 * Make sure the space has the tools a working space needs.
 *
 * The image already carries them; a space on an older image is brought up to
 * the same place here, so a space made today has the same toolbox as one made
 * after the image was rebuilt.
 */
export function ensureSpaceTools(runtime: RuntimeInfo, container: string, ctx: Ctx, meta?: ImageMeta, wanted: readonly string[] = SPACE_TOOLS): string[] {
  // An image that says which tools it has is believed: nothing is probed, and nothing is installed (a slim image is slim on purpose, and
  // an install here would put python3, git and bun back). The tools it lacks are returned, for the caller to say.
  const absent = imageHas(meta, "tools") ? absentTools(meta, wanted) : undefined;
  if (absent !== undefined) return absent;
  const probe = runtimeExec(
    runtime,
    ["exec", container, "sh", "-c", SPACE_TOOLS.map((t) => "command -v " + t).join(" >/dev/null 2>&1 && ") + " >/dev/null 2>&1 && echo ready"],
    60_000,
  );
  if (probe.code === 0 && probe.out.includes("ready")) return [];
  ctx.note(dim("  installing the space tools (git, ssh, jq, ripgrep, python3, bun ...)"));
  const install = runtimeExec(
    runtime,
    [
      "exec",
      container,
      "sh",
      "-c",
      "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends " +
        SPACE_TOOL_PACKAGES.join(" "),
    ],
    900_000,
  );
  if (install.code !== 0) {
    fail("cannot install the space tools", (install.err || install.out).slice(0, 400).trim() || undefined);
  }
  // bun comes from its own installer, and is put where every shell finds it.
  const bun = runtimeExec(
    runtime,
    ["exec", container, "sh", "-c", "command -v bun >/dev/null 2>&1 || (curl -fsSL https://bun.sh/install | bash && ln -sf /root/.bun/bin/bun /usr/local/bin/bun)"],
    600_000,
  );
  if (bun.code !== 0) {
    fail("cannot install bun in the space", (bun.err || bun.out).slice(0, 400).trim() || undefined);
  }
  return [];
}

/** Run the operator's script inside the space, as the space's own user. */
function runSetupScript(runtime: RuntimeInfo, container: string, script: string, ctx: Ctx): void {
  ctx.note(dim("  running the setup script"));
  // The script travels in the argument list, encoded, so no quoting of the
  // shell it lands in can change what it does.
  const encoded = Buffer.from(script, "utf8").toString("base64");
  const r = runtimeExec(
    runtime,
    [
      "exec",
      container,
      "sh",
      "-c",
      "printf %s '" + encoded + "' | base64 -d > /tmp/prime-setup.sh && sh /tmp/prime-setup.sh",
    ],
    1_800_000,
  );
  if (r.code !== 0) {
    fail("the setup script failed", (r.err || r.out).slice(-1200).trim() || undefined);
  }
  if (r.out.trim()) ctx.note(dim("  " + r.out.trim().split("\n").slice(-5).join("\n  ")));
}

function fail(message: string, hint?: string): never {
  throw new CliError(message, hint);
}

// ---- runtime detection -----------------------------------------------------

function appleReady(): boolean {
  return exec("container", ["system", "status"], 10_000).code === 0;
}

async function appleEnsureService(where: string): Promise<void> {
  if (appleReady()) return;
  process.stderr.write(dim("  starting the Apple container service...") + "\n");
  const code = await execStream("container", ["system", "start"]);
  if (code !== 0 || !appleReady()) fail("cannot start the Apple container service", where);
}

/** The first release of Apple's `container` whose `run` takes --cap-drop (0.5 to 0.11 refuse it, and the container is not made). */
export const APPLE_CAP_DROP_MIN = [0, 12, 0] as const;

/** The version in the text of `container --version`: the one that follows the word "version", else the first x.y.z. */
export function appleVersionOf(text: string): [number, number, number] | undefined {
  const m = /version\s+v?(\d+)\.(\d+)\.(\d+)/i.exec(text) ?? /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Does that `container --version` text name a release that takes --cap-drop? An unreadable one does not: the space then starts as it did. */
export function appleTakesCapDrop(versionText: string): boolean {
  const v = appleVersionOf(versionText);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== APPLE_CAP_DROP_MIN[i]!) return v[i]! > APPLE_CAP_DROP_MIN[i]!;
  }
  return true;
}

const appleCapDropCache = new Map<string, boolean>();
let appleCapDropNoted = false;

/**
 * What Apple's `container` accepts, asked once per process (`container --version`, a few milliseconds) and kept with the runtime
 * detection. A release that is known to be older says so once, and the space is started without the capability drops.
 */
export function appleCapDrop(bin: string): boolean {
  const known = appleCapDropCache.get(bin);
  if (known !== undefined) return known;
  const r = exec(bin, ["--version"], 10_000);
  const text = r.out + "\n" + r.err;
  const ok = r.code === 0 && appleTakesCapDrop(text);
  appleCapDropCache.set(bin, ok);
  if (!ok && r.code === 0 && appleVersionOf(text) && !appleCapDropNoted) {
    appleCapDropNoted = true;
    process.stderr.write(dim("  note: this Apple container is older than " + APPLE_CAP_DROP_MIN.join(".") + ", which cannot drop capabilities: spaces start with the VM's full default set. Update container to get the drops.") + "\n");
  }
  return ok;
}

/** The Apple runtime as detected: what it accepts is asked once (see appleCapDrop). */
function appleRuntime(): RuntimeInfo {
  return { kind: "apple", bin: "container", capDrop: appleCapDrop("container") };
}

function podmanRootless(): boolean {
  const r = podmanExec(["info", "--format", "json"], 20_000);
  if (r.code !== 0) return false;
  try {
    const info = JSON.parse(r.out) as { host?: { security?: { rootless?: boolean } } };
    return info.host?.security?.rootless === true;
  } catch {
    return false;
  }
}

/** `podman info --format json`, parsed; undefined when podman cannot say (a machine without it, a timeout, text that is not JSON). */
export function podmanInfoJson(): unknown {
  const r = podmanExec(["info", "--format", "json"], 20_000);
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.out);
  } catch {
    return undefined;
  }
}

/** The same, without holding the process: for what runs on a timer (the agent's heartbeat). Gives up after `timeoutMs`; undefined when podman cannot say. */
export async function podmanInfoJsonAsync(timeoutMs = 10_000): Promise<unknown> {
  try {
    const proc = Bun.spawn({ cmd: ["podman", "info", "--format", "json"], stdout: "pipe", stderr: "ignore", stdin: "ignore", env: podmanEnv() });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    try {
      const out = await new Response(proc.stdout).text();
      if ((await proc.exited) !== 0) return undefined;
      return JSON.parse(out);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

function dockerReachable(): boolean {
  return exec("docker", ["info"], 20_000).code === 0;
}

function dockerRootless(): boolean {
  const r = exec("docker", ["info", "--format", "{{json .SecurityOptions}}"], 20_000);
  return r.code === 0 && /rootless/i.test(r.out);
}

/** Is a per-user systemd available for podman's cgroup manager? */
function hasUserSystemd(): boolean {
  if (systemdBus()) return true;
  const env = podmanEnv();
  return exec("systemctl", ["--user", "show-environment"], 5_000, env).code === 0;
}

/** podman on WSL2 without systemd fails while applying cgroups / moving the
 *  rootless netns into the systemd user slice. Those are retried differently. */
export function isPodmanCgroupFailure(text: string): boolean {
  return /cgroup|systemd|user\.slice|slirp4netns|libpod-/i.test(text);
}

/** crun is the only runtime that accepts NoCgroups; runc rejects it. */
function hasCrun(): boolean {
  return whichRuntime("crun") !== undefined;
}

function isWsl2(): boolean {
  try {
    return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/** A hint shown only when the fallbacks also failed. */
function podmanFailureHint(output = ""): string | undefined {
  if (isRootlessNetnsFailure(output)) {
    return "podman cannot mount its rootless network namespace directory (a second storage under this user usually emptied it). 'prime spaces doctor' says what is wrong. " + netnsRepair(process.env.XDG_RUNTIME_DIR);
  }
  if (!isWsl2()) return undefined;
  const crun = hasCrun()
    ? "crun is installed, so prime forces engine.runtime=crun and retries with --cgroups=disabled (limits unenforced)."
    : "or install crun (sudo apt install crun): prime then forces engine.runtime=crun for its containers and retries with --cgroups=disabled (limits unenforced).";
  return "WSL2: enable systemd ([boot]\\nsystemd=true in /etc/wsl.conf, then wsl --shutdown) and run loginctl enable-linger $USER; " + crun;
}

function runtimeBin(kind: RuntimeKind): string | undefined {
  return whichRuntime(kind === "apple" ? "container" : kind);
}

/** Pick a runtime: Apple container on macOS, rootless podman on Linux (docker as
 *  fallback). --runtime forces one; --allow-rootful permits rootful docker. */
export async function detectRuntime(forced?: string, allowRootful = false): Promise<RuntimeInfo> {
  const order: RuntimeKind[] = forced
    ? [forced as RuntimeKind]
    : process.platform === "darwin"
      ? ["apple", "podman", "docker"]
      : ["podman", "docker"];
  for (const kind of order) {
    if (kind !== "apple" && kind !== "podman" && kind !== "docker") {
      throw new UsageError('unknown runtime "' + forced + '"', "Use --runtime apple|podman|docker.");
    }
    if (!runtimeBin(kind)) continue;
    if (kind === "apple") {
      if (process.platform !== "darwin") {
        if (forced) fail("the Apple container runtime is macOS-only");
        continue;
      }
      await appleEnsureService("Apple container is not available");
      return appleRuntime();
    }
    if (kind === "podman") {
      if (!podmanRootless()) {
        if (forced) fail("podman is not running rootless", "Start 'podman machine' (macOS) or check 'podman info'.");
        continue;
      }
      return { kind, bin: "podman" };
    }
    if (!dockerReachable()) {
      if (forced) fail("the docker daemon is not reachable", "Start Docker (or use --runtime podman / Apple container).");
      continue;
    }
    const rootless = process.platform === "darwin" || dockerRootless();
    if (!rootless && !allowRootful) {
      if (forced) fail("docker is running rootful", "Containers would hold host root. Use rootless podman, or pass --allow-rootful if you accept that.");
      continue;
    }
    return { kind, bin: "docker" };
  }
  fail("no container runtime found", "Install Apple container (macOS 26+), or rootless podman (Linux). See 'prime help spaces'.");
}

async function runtimeFor(kind: string, allowRootful = false): Promise<RuntimeInfo> {
  if (kind !== "apple" && kind !== "podman" && kind !== "docker") {
    fail('the space was created with an unknown runtime "' + kind + '"');
  }
  if (!runtimeBin(kind)) fail('the "' + kind + '" runtime that this space needs is not installed');
  if (kind === "apple") {
    await appleEnsureService("Apple container is not available");
  } else if (kind === "podman" && !podmanRootless()) {
    fail("podman is not running rootless", "Start it, then retry.");
  } else if (kind === "docker" && (!dockerReachable() || (!allowRootful && process.platform !== "darwin" && !dockerRootless()))) {
    fail("docker is not available rootless", "Start rootless docker, or pass --allow-rootful.");
  }
  return kind === "apple" ? appleRuntime() : { kind, bin: kind };
}

// ---- container operations ---------------------------------------------------

function imageExists(runtime: RuntimeInfo, image: string): boolean {
  if (runtime.kind === "apple") return runtimeExec(runtime, ["image", "inspect", image], 20_000).code === 0;
  if (runtime.kind === "podman") return runtimeExec(runtime, ["image", "exists", image], 20_000).code === 0;
  return runtimeExec(runtime, ["image", "inspect", image], 20_000).code === 0;
}

const SPACE_IMAGE_RE = /^[a-z0-9][a-z0-9./_-]*@sha256:[0-9a-f]{64}$/;

/** The Docker/OCI tag for a build version: the SemVer "+" of build metadata is not allowed in a tag, so it becomes "_". */
export function imageVersionTag(version: string): string {
  return version.replace(/-dev$/, "").replace(/\+/g, "_");
}

/**
 * The space image a release uses. A release build has the image published with it built in, by digest (the release is
 * built after its image is pushed), so the image is named by content and a tag that is moved afterwards cannot change
 * what runs; a build without one names the tag. The reference is built in, never read from the environment.
 */
export function defaultImage(version: string, built: string | undefined = process.env.PRIME_SPACE_IMAGE): string {
  if (built && SPACE_IMAGE_RE.test(built) && !/-dev$/.test(version)) return built;
  return "ghcr.io/tuanm/prime-space:" + imageVersionTag(version);
}

/**
 * The variant `prime spaces create` makes when `--image` is not given. One constant: the default can change in one place.
 * A space made before variants existed has none recorded and is a full one (see `spaceVariant`), whatever this says.
 */
export const DEFAULT_VARIANT: SpaceVariant = "full";

/**
 * The image of a variant for a build: `full` is the image published with the release (`defaultImage`); `slim` is the slim image published with it,
 * by digest, and the `-slim` tag of the version when the build names none (built in, like the full one, never read from the environment).
 */
export function variantImage(version: string, variant: SpaceVariant, built: string | undefined = process.env.PRIME_SPACE_IMAGE, builtSlim: string | undefined = process.env.PRIME_SPACE_IMAGE_SLIM): string {
  if (variant === "full") return defaultImage(version, built);
  if (builtSlim && SPACE_IMAGE_RE.test(builtSlim) && !/-dev$/.test(version)) return builtSlim;
  return "ghcr.io/tuanm/prime-space:" + imageVersionTag(version) + "-slim";
}

/** What `--image` names: `slim` and `full` are the variants of this build, anything else is an image reference as it is (its variant is whatever its labels say). */
export function resolveImageArg(arg: string | undefined, version: string): { image: string; variant?: SpaceVariant } {
  const word = arg === undefined ? DEFAULT_VARIANT : arg;
  if (word === "slim" || word === "full") return { image: variantImage(version, word), variant: word };
  return { image: word };
}

/** The variant a space was made with: a space with none recorded predates variants, and is a full one. */
export function spaceVariant(space: Pick<SpaceEntry, "variant">): SpaceVariant {
  return space.variant ?? "full";
}

/** The image a space moves to when it is upgraded: this build's, of the variant the space has. */
export function imageForSpace(space: Pick<SpaceEntry, "variant">, version: string): string {
  return variantImage(version, spaceVariant(space));
}

/** What to call an image in a message: its tag, or the start of its digest. */
export function imageLabel(image: string): string {
  const at = image.indexOf("@sha256:");
  if (at !== -1) return "sha256:" + image.slice(at + 8, at + 20);
  return image.split(":").pop() ?? image;
}

async function ensureImage(runtime: RuntimeInfo, image: string, note: (text: string) => void): Promise<void> {
  if (imageExists(runtime, image)) return;
  note(dim("  pulling " + image + " (first run only)"));
  const args = runtime.kind === "apple" ? ["image", "pull", image] : ["pull", image];
  const code = await execStream(runtime.bin, args);
  if (code !== 0 || !imageExists(runtime, image)) {
    fail("cannot pull the space image " + image, "Check the network, or build it locally and pass --image <tag>.");
  }
}

function appleInfo(container: string): ContainerInfo {
  const r = exec("container", ["list", "--all", "--format", "json"], 30_000);
  if (r.code !== 0) fail("cannot query Apple containers", r.err.slice(0, 300));
  let list: Array<Record<string, any>> = [];
  try {
    list = JSON.parse(r.out) as Array<Record<string, any>>;
  } catch {
    fail("Apple container list returned invalid JSON");
  }
  const found = list.find((c) => c.configuration?.id === container || c.id === container);
  if (!found) return { state: "missing" };
  const status = (found.status ?? {}) as Record<string, any>;
  const rawState = String(status.state ?? found.state ?? "unknown");
  const address = status.networks?.[0]?.ipv4Address as string | undefined;
  return { state: rawState === "running" ? "running" : "stopped", ip: address ? address.split("/")[0] : undefined };
}

function podmanLikeInfo(runtime: RuntimeInfo, container: string): ContainerInfo {
  const r = runtimeExec(runtime, ["inspect", "--format", "{{.State.Status}}", container], 30_000);
  if (r.code !== 0) return { state: "missing" };
  const status = r.out.trim();
  return { state: status === "running" ? "running" : "stopped" };
}

function containerInfo(runtime: RuntimeInfo, container: string): ContainerInfo {
  return runtime.kind === "apple" ? appleInfo(container) : podmanLikeInfo(runtime, container);
}

/**
 * Is this space's container running?
 *
 * The fleet agent uses it: a space that is not running must not hold the
 * fleet's lease, or no other member could take over when it dies.
 */
export function spaceContainerRunning(runtime: RuntimeInfo, space: SpaceEntry): boolean {
  if (!space.container) return false;
  try {
    return containerInfo(runtime, space.container).state === "running";
  } catch {
    return false;
  }
}

/** Run the container with its token in a 0600 env file, so it never appears in
 *  the host process list (the file is removed right after the runtime reads it). */
/** Force podman's OCI runtime to crun for this invocation (NoCgroups needs it).
 *  podman has dropped the per-container --runtime flag, so this uses the config
 *  override podman documents for exactly this purpose. */
function crunEnv(dir: string): Record<string, string | undefined> {
  const file = join(dir, "containers.conf");
  writeFileSync(file, "[engine]\nruntime = \"crun\"\n", { mode: 0o600 });
  return { ...process.env, ...(podmanEnv() ?? {}), CONTAINERS_CONF_OVERRIDE: file };
}

function runContainer(
  runtime: RuntimeInfo,
  space: SpaceEntry,
  image: string,
  secretDir: string,
  allowNoLimits: boolean,
  note: (text: string) => void,
  name?: string,
): { code: number; out: string; err: string; cgroup?: "systemd" | "cgroupfs" | "disabled" } {
  const dir = mkdtempSync(join(tmpdir(), "prime-space-"));
  try {
    if (runtime.kind !== "podman") {
      return runtimeExec(runtime, spaceRunArgs(runtime, space, image, secretDir, true, name), 300_000);
    }
    // Rootless podman wants a user systemd for cgroup handling. WSL2 often has
    // none: try the default, then cgroupfs, then disabled cgroups (no limits).
    // NOTE: --cgroups is a "run" flag, so it must follow the subcommand; only
    // --cgroup-manager is a global flag.
    const systemd = hasUserSystemd();
    const crun = hasCrun();
    const attempts: Array<{
      globals: string[];
      flags: string[];
      limits: boolean;
      crun?: boolean;
      mode: "systemd" | "cgroupfs" | "disabled";
    }> = [];
    if (!systemd) attempts.push({ globals: ["--cgroup-manager=cgroupfs"], flags: [], limits: true, mode: "cgroupfs" });
    attempts.push({ globals: [], flags: [], limits: true, mode: "systemd" });
    // A second default attempt: the rootless systemd cgroup setup occasionally
    // fails once right after a restart and succeeds on the immediate retry.
    attempts.push({ globals: [], flags: [], limits: true, mode: "systemd" });
    // NoCgroups only works with crun; runc rejects it ("not compatible with
    // NoCgroups") and podman has no per-container --runtime flag any more, so
    // the runtime is forced through a config override. Only when the caller
    // explicitly accepted running without limits.
    if (crun && allowNoLimits) {
      attempts.push({ globals: [], flags: ["--cgroups=disabled"], limits: false, crun: true, mode: "disabled" });
    }
    let warnedLimits = false;
    let last = { code: 1, out: "", err: "" };
    for (const attempt of attempts) {
      // containerArgs already starts with "run": globals go before it, the
      // run-only flags (--cgroups) right after it.
      const base = spaceRunArgs(runtime, space, image, secretDir, attempt.limits, name);
      const env = attempt.crun ? crunEnv(dir) : undefined;
      last = runtimeExec(runtime, [...attempt.globals, base[0]!, ...attempt.flags, ...base.slice(1)], 300_000, env);
      if (last.code === 0) return { ...last, cgroup: attempt.mode };
      runtimeExec(runtime, ["rm", "-f", space.container], 60_000);
      if (process.env.PRIME_DEBUG === "1") {
        note("  debug: " + attempt.mode + " attempt failed: " + (last.err || last.out).trim().slice(0, 400));
      }
      if (!isPodmanCgroupFailure(last.err + last.out)) return last;
      if (!attempt.limits && !warnedLimits) {
        warnedLimits = true;
        note("  cgroups are unavailable here; the cpu/memory limits are not enforced");
      }
    }
    return last;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function requireRunningAddress(runtime: RuntimeInfo, space: SpaceEntry): string | undefined {
  if (runtime.kind === "apple") {
    const info = appleInfo(space.container);
    return info.state === "running" && info.ip ? "http://" + info.ip + ":" + CONTAINER_PORT : undefined;
  }
  return space.port ? "http://127.0.0.1:" + space.port : undefined;
}

async function freePort(): Promise<number> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = server.port;
  server.stop(true);
  if (port === undefined) fail("cannot allocate a local port");
  return port;
}

function volumeCreate(runtime: RuntimeInfo, name: string): void {
  const args = ["volume", "create", name];
  const r = runtimeExec(runtime, args, 60_000);
  if (r.code !== 0 && !/already exists/i.test(r.err)) fail("cannot create volume " + name, r.err.slice(0, 300));
}

/** Is there a volume of this name? A `run -v` of a volume that is not there makes an empty one: the check is what keeps a space from losing its work to a silent one. */
export function volumeExists(runtime: RuntimeInfo, name: string): boolean {
  const args = runtime.kind === "podman" ? ["volume", "exists", name] : ["volume", "inspect", name];
  return runtimeExec(runtime, args, 30_000).code === 0;
}

function volumeDelete(runtime: RuntimeInfo, name: string): void {
  const args = runtime.kind === "apple" ? ["volume", "delete", name] : ["volume", "rm", "-f", name];
  runtimeExec(runtime, args, 60_000);
}

function networkCreate(runtime: RuntimeInfo, name: string, internal: boolean): void {
  const args = ["network", "create"];
  if (internal) args.push("--internal");
  args.push(name);
  const r = runtime.kind === "apple" ? exec("container", args, 60_000) : runtimeExec(runtime, args, 60_000);
  if (r.code !== 0 && !/already exists/i.test(r.err)) fail("cannot create the space network", r.err.slice(0, 300));
}

function networkDelete(runtime: RuntimeInfo, name: string | undefined): void {
  if (!name || name === "none") return;
  if (runtime.kind === "apple") {
    exec("container", ["network", "delete", name], 60_000);
    return;
  }
  runtimeExec(runtime, ["network", "rm", name], 60_000);
}

/**
 * Which entrypoint a container was made with. It is raised whenever `entrypointScript` or `containerArgs` changes what a space
 * is started with (the flags of its tool server, its mounts), so that a fleet space made by an older build is recreated by
 * `prime update` even when the image has not changed. It is recorded in the space's entry and on the container as a label.
 */
export const ENTRYPOINT_VERSION = 7;

/** The init of a space's image (Debian's `tini`): PID 1 of the container, it reaps the orphans of tool calls and passes signals on to the tool server. */
export const SPACE_INIT = "/usr/bin/tini";

/**
 * What `sh -c` runs before the entrypoint script, which it gets as `$0`: the script is run under the init when the image has one, so that the
 * tool server is not PID 1. PID 1 is where every orphan of a tool call (a browser, a build service, a background job) is re-parented, and a tool
 * server does not wait for them: they stay as zombies until the container's process limit is reached and nothing can start. The container's
 * stop signal goes to the init, which hands it to the tool server (its only child: the script `exec`s it); when the tool server ends, so does
 * the init, and with it everything else in the container, as it did when the tool server was PID 1. An image made before the init was added is
 * started as it always was, with a line that says what to do about it: a space is not made unable to start by the missing init.
 */
export function initBootstrap(space: Pick<SpaceEntry, "fleet" | "mode" | "runtime">, name?: string): string {
  return (
    "if [ -x " + SPACE_INIT + " ]; then exec " + SPACE_INIT + ' -s -- /bin/sh -c "$0"; fi; ' +
    "echo " + shellArg("prime: this space's image has no init (" + SPACE_INIT + "), so the processes its tools leave behind are never reaped. " + initFix(space, name)) + " >&2; " +
    'exec /bin/sh -c "$0"'
  );
}

/** What gives a space the init, which depends on the space: a fleet's spaces are moved by `prime update`, a persistent one on Apple's runtime cannot be upgraded yet. */
function initFix(space: Pick<SpaceEntry, "fleet" | "mode" | "runtime">, name?: string): string {
  if (space.fleet) return "Run: prime update";
  if (space.runtime === "apple" && space.mode === "persistent") return "Back up /root/work, then delete the space and create it again.";
  return "Run: prime spaces upgrade " + (name ?? "<name>");
}

/** The entrypoint version that added the init, and the one that gave the tool server its tokens in files. */
export const SPACE_INIT_ENTRYPOINT = 6;
export const SPACE_TOKEN_FILES_ENTRYPOINT = 7;

/**
 * What to tell the person about a space outside a fleet whose container was made by an older prime (a container is started again with the
 * command it was made with, so only a new container has what a later entrypoint added): before the init (a version under 6), and before
 * the tokens were given in files (under 7, and only for a persistent space, whose container is kept: the script of the container hands them
 * over as it did, the local token in the tool server's argument and the gateway token in its environment, whatever the image is). A fleet's spaces are moved by `prime update`: no note for them.
 */
export function spaceInitNote(name: string, space: SpaceEntry): string | undefined {
  if (space.fleet) return undefined;
  const made = space.entrypoint ?? 0;
  const noInit = made < SPACE_INIT_ENTRYPOINT;
  // An ephemeral space is made again by its next start, which gives it the current script: only a container that is kept needs the note.
  const oldTokens = made < SPACE_TOKEN_FILES_ENTRYPOINT && space.mode === "persistent";
  if (!noInit && !oldTokens) return undefined;
  const parts: string[] = [];
  if (noInit) parts.push('space "' + name + '" runs without an init, so the processes its tools leave behind pile up.');
  if (oldTokens) {
    parts.push(
      (noInit ? "Its" : 'space "' + name + '"') +
        " container hands its tokens to the tool server in its argument and environment, where any process in the space can read them.",
    );
  }
  return parts.join(" ") + " " + initFix(space, name);
}

function shellArg(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/**
 * The container entrypoint. The local MCP token and (when exposed) the gateway device token are read-only mounted files, and
 * the tool server is given the PATH of each, not the value: it reads the file itself and keeps the value in memory. Nothing
 * of a token is then in the command line (`ps`, `podman top`, the container config), in the environment of any process
 * (/proc/<pid>/environ, which deleting a variable from the process's own env does not change), or in the script text.
 * Only the public gateway origin and device id are command-line arguments.
 *
 * `tokenFiles` says whether the image's `prime` reads `--token-file` and `--gateway-token-file`: true (the image says it
 * is a release that does), false (it says it is not), or undefined (the image does not say: decided when the container
 * starts, from the help text of the `prime` inside, as the other options are). An image that does not read them is
 * started as it always was, with the token in the argument and the gateway token in the environment, so that a CLI that
 * drives an old image still works; that is the one case in which a token is visible inside the space.
 *
 * `knownFlags` drops the `--help` probe of the other options (the image's labels say it has them); it counts only with `tokenFiles` decided.
 */
export function entrypointScript(space: SpaceEntry, name?: string, tokenFiles?: boolean, knownFlags?: boolean): string {
  // The token files are on the host only while prime starts the space (they are removed once it is ready, so that nothing
  // inside can read them): a container that the runtime restarts by itself (podman restart, a reboot) finds none, and says
  // what to run instead of a bare "cat: No such file".
  const start = "prime spaces start " + (name ?? "<name>");
  const missing = (file: string): string =>
    '[ -s /run/prime/' + file + ' ] || { echo ' + shellArg("prime: /run/prime/" + file + " is missing: the space's secrets are written by prime only while it starts the space, so a restart by the container runtime cannot find them. Run: " + start) + ' >&2; exit 78; }; ';
  // `case` on the help text of the image's prime: one marker per option, as spaceAuthProbe does (a name that is only the
  // end of another, as --token-file of --gateway-token-file, is not matched: the character before "--" differs).
  const choose = (marker: string, known: boolean | undefined, yes: string, no: string): string =>
    known === true ? yes : known === false ? no : `case "$help" in *'${marker}'*) ${yes.replace(/;\s*$/, "")};; *) ${no.replace(/;\s*$/, "")};; esac; `;
  const localToken = choose(
    "--token-file <path>",
    tokenFiles,
    "set -- \"$@\" --token-file /run/prime/token; ",
    'token=$(cat /run/prime/token); [ -n "$token" ] || { echo "prime: token file missing" >&2; exit 1; }; set -- "$@" --token "$token"; ',
  );
  const base =
    "set -e; " + missing("token") +
    'export PRIME_VAULT_FILE=/run/prime/vault.json; ' +
    // Marks the process as a space's tool server: it is given --push-root /root/work, and that must not make it enforce from the start (caller-auth.ts).
    'export PRIME_SPACE=1; ' +
    // The help text is skipped only when the options are known (`knownFlags`) AND so is what the token options are: the choice of the token
    // files reads $help, and a script that does not ask must not leave it empty (that would silently take the old way).
    spaceAuthProbe(space.fleet === undefined, knownFlags === true && tokenFiles !== undefined) +
    localToken;
  // A space that is exposed, and a space that is in a fleet, both talk to
  // the gateway: a fleet's primary has to be reachable, or a client that
  // addresses the fleet has nothing to call.
  if ((space.expose || space.fleet) && space.gateway && space.gateway_device) {
    const gatewayToken = choose(
      "--gateway-token-file <path>",
      tokenFiles,
      "set -- \"$@\" --gateway-token-file /run/prime/gateway-token; ",
      "export PRIME_CHILD_DEVICE_TOKEN=$(cat /run/prime/gateway-token); ",
    );
    return (
      base +
      missing("gateway-token") +
      gatewayToken +
      'exec /usr/local/bin/prime code-mcp --bind 0.0.0.0 --port 7777 --gateway ' +
      shellArg(space.gateway) +
      " --id " +
      shellArg(space.gateway_device) +
      ' "$@"'
    );
  }
  return base + 'exec /usr/local/bin/prime code-mcp --bind 0.0.0.0 --port 7777 "$@"';
}

/** Where the host's two directories for a space are inside it. */
const SPACE_CALLERS_FILE = "/run/prime/callers.json";
const SPACE_STATE_DIR = "/run/prime-state";
const SPACE_SECRET_DIR = "/run/prime";
const SPACE_WORK_DIR = "/root/work";
/**
 * The tool server of a space is told which keys may sign calls to it (a file the host writes and the space can only
 * read), where it keeps its own state, and where to journal the calls it runs (a file the host reads). The image of a
 * space is the one it was made with, which may be older than this CLI and not know an option (a space that is not in a
 * fleet stays on its image when `prime update` runs): each option is passed only if the image's `prime` lists it, so
 * an old image starts as it always did.
 */
export function spaceAuthProbe(pushRoot: boolean, knownFlags = false): string {
  // An image that carries the image contract's labels was built for a CLI that knows all of these options (the host read the labels once,
  // see space-image.ts), so nothing is asked of its `prime` at each start: the options are given as they are. An image without the labels is asked.
  const has = (option: string): string => (knownFlags ? "" : `case "$help" in *'${option}'*) `);
  const end = knownFlags ? "" : ";; esac";
  return (
    (knownFlags ? "set --; " : 'help=$(/usr/local/bin/prime code-mcp --help 2>&1) || true; set --; ') +
    // The callers file is on a read-only mount, so it comes with a state directory of its own or not at all: an image that knows --callers
    // and not --caller-state would keep its reply key beside the callers file, where it cannot write it.
    has("--caller-state <dir>") + `set -- "$@" --callers ${SPACE_CALLERS_FILE} --caller-state ${SPACE_STATE_DIR}/caller-auth` + end + "; " +
    has("--activity-log <file>") + `set -- "$@" --activity-log ${SPACE_STATE_DIR}/activity.jsonl` + end + "; " +
    // A fleet push: jobs go to a directory of the state mount (the host makes it), answers come from the read-only secret mount.
    has("--push-in <dir>") + `set -- "$@" --push-in ${SPACE_STATE_DIR}/push-in --push-out ${SPACE_SECRET_DIR}/push-out` + end + "; " +
    // A push to the space itself (`prime devices push`): the work directory is its root. Not for a space of a fleet, which is pushed to through the fleet.
    (pushRoot ? has("--push-root <dir>") + `set -- "$@" --push-root ${SPACE_WORK_DIR}` + end + "; " : "")
  );
}

/** The directory the host keeps for what a space's tool server writes: the journal of its calls, its reply key and log. */
/** Where the space's tool server keeps its reply key and the log of calls it refused: `--caller-state` in the entrypoint, under the state directory. */
export function spaceCallerStateDir(secretDir: string): string {
  return join(spaceStateDir(secretDir), "caller-auth");
}

export function spaceStateDir(secretDir: string): string {
  return secretDir.replace(/[\\/]+$/, "") + ".state";
}

/** The journal of the tool calls a space ran (see activity-journal.ts), where a host process reads it. */
export function spaceActivityFile(secretDir: string): string {
  return join(spaceStateDir(secretDir), "activity.jsonl");
}

/** The keys the space trusts to sign calls to it. It lives in the (read-only for the space) secret directory. */
export function spaceCallersFile(secretDir: string): string {
  return join(secretDir, "callers.json");
}

/**
 * Make the space's directories: its state (writable by the space) and its callers file. A callers file that is not
 * there yet gets this machine's caller key, so the CLI that created the space can call it once the device checks
 * signatures; a file that is there is left as it is (a key that was revoked stays revoked).
 */
export function ensureSpaceAuth(ctx: Ctx, secretDir: string, options: { enrol?: boolean } = {}): void {
  const state = spaceStateDir(secretDir);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  // The inbox of fleet pushes is made by the host, so that it is the host's user that owns it (see push/agent-channel.ts).
  try {
    ensureHostDir(join(state, PUSH_IN));
  } catch (err) {
    ctx.note(yellow("  warning: the push inbox could not be made: " + (err instanceof Error ? err.message : String(err))));
  }
  const file = spaceCallersFile(secretDir);
  // A space that is in a fleet is let in by the fleet's signed roster (fleet-callers.json), and it enforces once that lists
  // someone: enrolling this machine's key here would make it refuse the fleet's other callers before the roster says who they are.
  if (existsSync(file) || options.enrol === false) return;
  try {
    addCaller(file, { pub: loadOrCreateCallerKey().publicKey, label: "host" });
  } catch (err) {
    ctx.note(yellow("  warning: this machine's caller key was not allowed in the space: " + (err instanceof Error ? err.message : String(err))));
  }
}

/**
 * A space of a fleet lets this machine's own caller key call it, once the member is pinned to the fleet's signed roster (it enforces the
 * roster and this file whatever they hold, so the key is let in now: the machine that made the space could not call it otherwise). A member
 * that is not pinned yet (a join with an old code, which names no owner) is let in by its agent when it is. A callers file that is there is
 * left as it is. `--no-enrol` leaves the file to the operator. Never throws: a key that cannot be written is said.
 */
export function enrolFleetSpace(ctx: Ctx, space: { fleet: string; name: string; secretDir: string; noEnrol?: boolean }): "enrolled" | "left" | "skipped" {
  if (space.noEnrol === true) return "skipped";
  if (!memberIsPinned(fleetKeyFile(ctx.configPath, space.fleet, space.name))) return "skipped";
  try {
    if (!enrolHostCaller(spaceCallersFile(space.secretDir))) return "left";
    ctx.note(dim("  this machine's caller key is allowed in the space: '" + fleetCallExample(space.fleet) + "' works from here"));
    return "enrolled";
  } catch (err) {
    ctx.note(yellow("  warning: this machine's caller key was not allowed in the space: " + (err instanceof Error ? err.message : String(err))));
    ctx.note(dim("    to do it by hand: prime devices allow-caller --space " + space.name + " --self"));
    return "skipped";
  }
}

let agentReadiness: ReadyAgentDeps | undefined;
/** Replace what makes a machine's fleet agent ready (a test installs and starts nothing); no argument puts it back. */
export function useAgentReadiness(deps?: ReadyAgentDeps): void {
  agentReadiness = deps;
}

/**
 * A machine with a space in a fleet needs its agent running, and running again after a login or a reboot: the agent is installed as a
 * login service when there is none (`--no-service`, `PRIME_FLEET_AGENT_SERVICE=0` or `defaults.fleet_agent_service: false` leave that
 * out), and started. What cannot be done is said with the one command left to run; the agent not starting is not an error of the join.
 */
export async function readyFleetMachine(ctx: Ctx, opts: { noService?: boolean; deps?: ReadyAgentDeps } = {}): Promise<void> {
  try {
    const out = await readyFleetAgent(ctx.configPath, {
      noService: opts.noService === true,
      ...(ctx.config.defaults.fleet_agent_service === false ? { configDefault: false } : {}),
      ...agentReadiness,
      ...opts.deps,
    });
    switch (out.service) {
      case "installed":
        ctx.note(dim("  installed the fleet agent as a login service ('prime fleets agent uninstall' removes it)"));
        break;
      case "skipped":
        ctx.note(dim("  the fleet agent runs, but not as a login service (" + out.reason + "): it stops at a logout or a reboot; 'prime fleets agent install' makes it a service"));
        break;
      case "failed":
        ctx.note(yellow("  the fleet agent runs, but not as a login service: " + out.reason));
        ctx.note(dim("    to make it one once that is put right: prime fleets agent install"));
        break;
      case "present":
        break;
    }
  } catch (err) {
    // A refusal to change the settings of an agent that is running is not a failure to start it.
    ctx.note(yellow(err instanceof SettingsPendingError ? "  the fleet agent is running; settings pending: " + err.message : "  the fleet agent did not start: " + (err instanceof Error ? err.message : String(err))));
    if (!(err instanceof SettingsPendingError)) ctx.note(dim("    to start it: prime fleets agent start"));
  }
}

/** Host directory (0700) with a 0600 token file, mounted read-only into the
 *  space, so the token never appears in the container config or env. */
function secretDirFor(ctx: Ctx, container: string): string {
  const dir = join(dirname(ctx.configPath), "spaces", container);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function ensureSecret(dir: string, token: string, remoteToken?: string): void {
  const file = join(dir, "token");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  const remote = join(dir, "gateway-token");
  if (remoteToken) {
    writeFileSync(remote, remoteToken + "\n", { mode: 0o600 });
    chmodSync(remote, 0o600);
  } else {
    rmSync(remote, { force: true });
  }
}

function removeSecret(dir: string | undefined): void {
  if (!dir) return;
  rmSync(dir, { recursive: true, force: true });
  rmSync(spaceStateDir(dir), { recursive: true, force: true });
}

/** Plaintext secret files only need to exist until the entrypoint read them.
 *  Removing them while the container runs keeps bash/file tools from reading
 *  the tokens or the vault payload. The directory itself stays mounted so a
 *  later start can write them again. */
function wipeSecretFiles(dir: string | undefined): void {
  if (!dir) return;
  for (const name of ["token", "gateway-token", "vault.json"]) rmSync(join(dir, name), { force: true });
}

function networkGateway(runtime: RuntimeInfo, network: string): string | undefined {
  if (runtime.kind === "apple") {
    const r = exec("container", ["network", "inspect", network], 20_000);
    if (r.code !== 0) return undefined;
    try {
      const parsed = JSON.parse(r.out) as Array<{ status?: { ipv4Gateway?: string } }>;
      return parsed[0]?.status?.ipv4Gateway?.split("/")[0];
    } catch {
      return undefined;
    }
  }
  const r = runtimeExec(runtime, ["network", "inspect", network, "--format", "json"], 20_000);
  if (r.code !== 0) return undefined;
  try {
    if (runtime.kind === "podman") {
      const parsed = JSON.parse(r.out) as Array<{ subnets?: Array<{ gateway?: string }> }>;
      return parsed[0]?.subnets?.[0]?.gateway;
    }
    const parsed = JSON.parse(r.out) as Array<{ IPAM?: { Config?: Array<{ Gateway?: string }> } }>;
    return parsed[0]?.IPAM?.Config?.[0]?.Gateway;
  } catch {
    return undefined;
  }
}

/** Build the space's vault payload. Values stay local; secrets/codes become
 *  placeholders and are registered with the host broker, which alone holds the
 *  real values and enforces the allowed-host list for its HTTP tool. */
interface PendingBroker {
  token: string;
  transport: "tcp" | "unix";
  bind?: string;
  port?: number;
  unix?: string;
  scope: BrokerScope;
}

async function prepareVault(ctx: Ctx, space: SpaceEntry, runtime: RuntimeInfo): Promise<PendingBroker | undefined> {
  if (!space.vaults || space.vaults.length === 0 || !space.secret_dir) return;
  const scope = brokerScopeFor(ctx.configPath, space.vaults, space.vault_kinds);
  const secretNames = Object.keys(scope.secrets);
  const codeNames = Object.keys(scope.codes);
  const file = join(space.secret_dir, "vault.json");
  if (secretNames.length === 0 && codeNames.length === 0) {
    writeFileSync(file, JSON.stringify({ values: scope.values }), { mode: 0o600 });
    chmodSync(file, 0o600);
    space.broker_token = undefined;
    space.broker_url = undefined;
    space.broker_bind = undefined;
    return undefined;
  }
  let transport: "tcp" | "unix" = "tcp";
  let bind: string | undefined;
  let unixPath: string | undefined;
  let brokerHost: string | undefined;
  let port: number | undefined;
  if (runtime.kind === "apple") {
    if (!space.network) fail("the space has no network for the vault broker");
    const gateway = networkGateway(runtime, space.network);
    if (!gateway) fail("cannot determine the host gateway for the vault broker");
    bind = gateway;
    brokerHost = gateway;
    port = await freePort();
  } else if (runtime.kind === "podman") {
    // Linux containers can connect to a Unix socket bind-mounted from the host,
    // which avoids listening on a network interface at all.
    transport = "unix";
    unixPath = join(space.secret_dir, "broker.sock");
  } else {
    bind = "0.0.0.0";
    brokerHost = "host.docker.internal";
    port = await freePort();
  }
  const token = newToken();
  const secretPayload: Record<string, string> = {};
  const codePayload: Record<string, unknown> = {};
  const secretScope: Record<string, { value: string; hosts: string[] }> = {};
  const codeScope: Record<string, { secret: string; digits: number; period: number; algorithm: string; hosts: string[] }> = {};
  for (const name of secretNames) {
    const placeholder = "__prime_secret_" + Buffer.from(randomBytes(12)).toString("hex") + "__";
    secretPayload[name] = placeholder;
    secretScope[placeholder] = scope.secrets[name]!;
  }
  for (const name of codeNames) {
    const placeholder = "__prime_code_" + Buffer.from(randomBytes(12)).toString("hex") + "__";
    codePayload[name] = { code: placeholder, expires_at: null };
    codeScope[placeholder] = scope.codes[name]!;
  }
  const brokerInfo = transport === "unix" ? { unix: "/run/prime/broker.sock", token } : { url: "http://" + brokerHost + ":" + port, token };
  writeFileSync(file, JSON.stringify({ values: scope.values, secrets: secretPayload, codes: codePayload, broker: brokerInfo }), { mode: 0o600 });
  chmodSync(file, 0o600);
  space.broker_token = token;
  space.broker_url = transport === "unix" ? "unix:///run/prime/broker.sock" : "http://" + brokerHost + ":" + port;
  space.broker_bind = bind ?? unixPath ?? "unix";
  return {
    token,
    transport,
    ...(bind ? { bind } : {}),
    ...(port ? { port } : {}),
    ...(unixPath ? { unix: unixPath } : {}),
    scope: { secrets: secretScope, codes: codeScope },
  };
}

/** Bind the broker listener only after the space's network interface exists. */
async function activateBroker(ctx: Ctx, pending: PendingBroker | undefined): Promise<void> {
  if (!pending) return;
  await ensureBroker(ctx.configPath);
  if (pending.transport === "unix") {
    await registerBrokerScope(ctx.configPath, pending.token, undefined, undefined, pending.scope, pending.unix);
  } else {
    await registerBrokerScope(ctx.configPath, pending.token, pending.bind!, pending.port!, pending.scope);
  }

}

/**
 * What a space gives up on top of its runtime's default capabilities. Podman's default set is CHOWN DAC_OVERRIDE FOWNER FSETID KILL
 * NET_BIND_SERVICE SETFCAP SETGID SETPCAP SETUID SYS_CHROOT; Apple's VM has those and MKNOD, AUDIT_WRITE and NET_RAW.
 *  - SETPCAP (both): changing the bounding set (capsh --drop, a daemon that drops capabilities for its children). A process can
 *    always lower its own sets without it.
 *  - MKNOD, AUDIT_WRITE (Apple only): creating device nodes (debootstrap and the like; a space has /dev) and writing to the kernel's
 *    audit log (sshd and PAM report a failure to, and carry on).
 * What is kept, and what that allows: CHOWN DAC_OVERRIDE FOWNER FSETID (dpkg, chown, npm -g), SETUID SETGID (apt's `_apt` sandbox user,
 * su, useradd), KILL, NET_BIND_SERVICE (a port below 1024), and SETFCAP (writing a file capability, and mapping root into a new user
 * namespace: `unshare -r`, nested rootless podman or buildah, bubblewrap and browser sandboxes need it) and SYS_CHROOT (chroot(2): sshd's
 * privilege separation). Apple also keeps NET_RAW, which `ping` needs. The three kept for tools that sandbox themselves are not dropped
 * because the gain inside a rootless user namespace is marginal and each breaks something people do.
 */
export const SPACE_DROPPED_CAPS: Readonly<Record<"podman" | "apple", readonly string[]>> = {
  podman: ["SETPCAP"],
  apple: ["SETPCAP", "MKNOD", "AUDIT_WRITE"],
};

/**
 * What the entrypoint of a container may take for granted about its image, from the image's labels (undefined when this process has not read them,
 * or the image has none: every image made before the contract). `tokenFiles` is decided only for an image that says which release it was built for:
 * true from `FLAGS_SINCE` (its `prime` has `--token-file`), false for an older labelled one (it has not: giving it the option would stop the
 * container). `knownFlags` (no `--help` probe of the other options) holds only where `tokenFiles` is decided, so that a script never skips the
 * probe that the choice of the token files would read.
 */
export function entrypointFeatures(meta: ImageMeta | undefined): { tokenFiles: boolean | undefined; knownFlags: boolean } {
  const tokenFiles = meta?.version ? imageAtLeast(meta, FLAGS_SINCE) : undefined;
  return { tokenFiles, knownFlags: tokenFiles !== undefined && imageHas(meta, "flags") };
}

/**
 * The arguments of `run` for a space's container as it is made: what the image's labels say (read by the caller once the image is there, see
 * `readImageMeta`) decides how the entrypoint hands the tokens over and whether it asks the image about its options. Every container is made through it.
 */
export function spaceRunArgs(
  runtime: RuntimeInfo,
  space: SpaceEntry,
  image: string,
  secretDir: string,
  limits = true,
  name?: string,
  meta: ImageMeta | undefined = cachedImageMeta(runtime, image),
): string[] {
  const features = entrypointFeatures(meta);
  return containerArgs(runtime, space, image, secretDir, limits, name, features.tokenFiles, features.knownFlags);
}

/**
 * The arguments of `run` for a space's container. `tokenFiles` and `knownFlags` are passed to `entrypointScript` (see `entrypointFeatures`):
 * what the image's labels say its `prime` has, or undefined to find out when the container starts.
 */
export function containerArgs(runtime: RuntimeInfo, space: SpaceEntry, image: string, secretDir: string, limits = true, name?: string, tokenFiles?: boolean, knownFlags?: boolean): string[] {
  const args: string[] = ["run", "-d", "--name", space.container, "--label", "prime.space=" + space.id, "--label", "prime.entrypoint=" + ENTRYPOINT_VERSION];
  args.push("--entrypoint", "/bin/sh");
  args.push("-v", secretDir + ":/run/prime:ro");
  args.push("-v", spaceStateDir(secretDir) + ":" + SPACE_STATE_DIR);
  if (runtime.kind === "apple") {
    args.push("-c", String(space.cpus ?? 2), "-m", space.memory ?? "4g");
    if (space.network) args.push("--network", space.network);
    if (space.volume) args.push("-v", space.volume + ":/root/work");
    // Apple's `container` is a VM per space and has no no-new-privileges. It takes --cap-drop from 0.12.0 (RuntimeInfo.capDrop); an older one
    // refuses the flag and the container is not made, so without that knowledge no drop is passed.
    if (runtime.capDrop === true) for (const cap of SPACE_DROPPED_CAPS.apple) args.push("--cap-drop", cap);
    return args.concat([image, "-c", initBootstrap(space, name), entrypointScript(space, name, tokenFiles, knownFlags)]);
  }
  const podmanNetwork = space.network && space.network !== "none" ? space.network : "none";
  args.push("--network", podmanNetwork);
  if (podmanNetwork !== "none") args.push("--publish", "127.0.0.1:" + space.port + ":" + CONTAINER_PORT);
  if (limits) args.push("--cpus", String(space.cpus ?? 2), "--memory", space.memory ?? "4g");
  args.push(...(limits ? ["--pids-limit", "512"] : []), "--security-opt", "no-new-privileges");
  for (const cap of SPACE_DROPPED_CAPS.podman) args.push("--cap-drop", cap);
  if (space.volume) args.push("-v", space.volume + ":/root/work");
  return args.concat([image, "-c", initBootstrap(space, name), entrypointScript(space, name, tokenFiles, knownFlags)]);
}

export async function waitReady(url: string, token: string, quiet: boolean, pollMs = READY_POLL_MS, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url + "/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) {
        await res.text();
        return;
      }
    } catch {}
    await Bun.sleep(pollMs);
  }
  if (!quiet) process.stderr.write(dim("  the space is still booting; 'prime spaces list' will show it when ready") + "\n");
  throw new CliError("the space did not answer on " + url, "Inspect its logs: prime spaces logs <name>.");
}

// ---- config helpers ---------------------------------------------------------

function spaceNames(config: Config): string[] {
  return Object.keys(config.spaces).sort();
}

export function requireSpace(config: Config, name: string): SpaceEntry {
  const space = config.spaces[name];
  if (!space) {
    const known = spaceNames(config);
    throw new UsageError(
      'no space named "' + name + '"',
      known.length > 0 ? "Known spaces: " + known.join(", ") + "." : "Create one with: prime spaces create --name " + name,
    );
  }
  return space;
}

function assertSpaceName(name: string): void {
  if (!SPACE_NAME_RE.test(name)) {
    throw new UsageError('invalid space name "' + name + '"', "Use letters, digits, dot, underscore or dash (max 64 chars; no leading dash).");
  }
}

function positional(ctx: Ctx): string | undefined {
  return ctx.parsed.positionals[2];
}

function requirePositional(ctx: Ctx, what: string, usage: string): string {
  const value = positional(ctx);
  if (!value) throw new UsageError("missing " + what, "Usage: " + usage);
  if (ctx.parsed.positionals.length > 3) throw new UsageError('unexpected argument "' + ctx.parsed.positionals[3] + '"');
  return value;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function randomHex(length: number): string {
  return Array.from(randomBytes(Math.ceil(length / 2)), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
}

export function newSpaceId(): string {
  return "space-" + randomHex(8);
}

function newToken(): string {
  return randomHex(48);
}

function registerDevice(config: Config, spaceName: string, space: SpaceEntry, url: string): void {
  config.devices[space.id] = {
    local_url: url,
    token: space.token,
    space: spaceName,
    note: "space " + spaceName,
    connected_at: new Date().toISOString(),
  };
}

// ---- commands ---------------------------------------------------------------



function parseVaultKinds(ctx: Ctx): Array<"value" | "secret" | "code"> | undefined {
  const raw = strList(ctx.parsed, "vault-kind");
  if (raw.length === 0) return undefined;
  const out = new Set<"value" | "secret" | "code">();
  for (const item of raw) {
    const value = item.toLowerCase();
    if (value === "value" || value === "values") out.add("value");
    else if (value === "secret" || value === "secrets") out.add("secret");
    else if (value === "code" || value === "codes") out.add("code");
    else throw new UsageError('unknown vault category "' + item + '"', "Use values, secrets or codes.");
  }
  return [...out];
}

function resolveGatewayToken(ctx: Ctx, saved?: string): string | undefined {
  const flag = str(ctx.parsed, "gateway-token");
  if (flag) return flag;
  const env = process.env[ENV.gatewayToken];
  if (env) return env;
  return saved || ctx.config.defaults.gateway_token || undefined;
}

/** The identity this space already has in that fleet, if it still has one. */
export function existingFleetDevice(config: Config, fleet: string, spaceName: string): AnonymousDevice | undefined {
  // The identity that was made for this fleet comes first.
  for (const [id, entry] of Object.entries(config.devices)) {
    if (entry.fleet !== fleet || entry.space !== spaceName || !entry.token || entry.fleet_stale === true) continue;
    return { deviceId: id, token: entry.token, connectUrl: entry.gateway ?? "" };
  }
  // Then any other remote identity of this space: one that was made before
  // the fleet was written down still works.
  for (const [id, entry] of Object.entries(config.devices)) {
    if (entry.local_url || entry.space !== spaceName || !entry.token || entry.fleet_stale === true) continue;
    return { deviceId: id, token: entry.token, connectUrl: entry.gateway ?? "" };
  }
  // Then any remote identity that no space is using. It is kept in the
  // configuration, so the gateway is not asked for a new one - and the
  // gateway limits how many anonymous devices one address may make.
  const used = new Set<string>();
  for (const space of Object.values(config.spaces)) {
    if (space.id) used.add(space.id);
    if (space.gateway_device) used.add(space.gateway_device);
  }
  for (const [id, entry] of Object.entries(config.devices)) {
    if (entry.local_url || used.has(id) || !entry.token || entry.fleet_stale === true) continue;
    return { deviceId: id, token: entry.token, connectUrl: entry.gateway ?? "" };
  }
  return undefined;
}

/** Register/update the anonymous device entry for an exposed space. */
function rememberExposed(
  ctx: Ctx,
  name: string,
  space: SpaceEntry,
  device: AnonymousDevice,
  gateway: string,
  gatewayToken: string | undefined,
): void {
  // Drop the previous remote entry only; the local direct entry stays.
  for (const [id, entry] of Object.entries(ctx.config.devices)) {
    if (entry.space === name && !entry.local_url) delete ctx.config.devices[id];
  }
  ctx.config.devices[device.deviceId] = {
    gateway,
    ...(gatewayToken ? { gateway_token: gatewayToken } : {}),
    token: device.token,
    anonymous: true,
    connected_at: new Date().toISOString(),
    note: "anonymous device exposed by 'prime spaces create'",
    space: name,
  };
  space.expose = true;
  space.gateway = gateway;
  space.gateway_device = device.deviceId;
  space.remote_token = device.token;
  if (gatewayToken) space.gateway_token = gatewayToken;
}

/**
 * Put the fleet identity back, if it was lost.
 *
 * The identity is what the fleet knows the space by, so a space that has
 * lost it cannot call the fleet. The space entry still holds the
 * credential, so it can be put back.
 */
function restoreFleetDevice(ctx: Ctx, name: string, space: SpaceEntry): void {
  if (!space.fleet || !space.gateway_device || !space.remote_token) return;
  if (ctx.config.devices[space.gateway_device]) return;
  ctx.config.devices[space.gateway_device] = {
    gateway: space.gateway,
    ...(space.gateway_token ? { gateway_token: space.gateway_token } : {}),
    token: space.remote_token,
    anonymous: true,
    connected_at: new Date().toISOString(),
    note: "gateway identity of the fleet space '" + name + "'",
    space: name,
    fleet: space.fleet,
  };
}

/**
 * Remember the gateway identity a fleet space uses.
 *
 * The fleet is administered by the device that owns it, so the credential
 * has to be kept: without it the fleet could not be invited into, removed
 * from, or deleted.
 */
function rememberFleetDevice(
  ctx: Ctx,
  name: string,
  space: SpaceEntry,
  device: AnonymousDevice,
  gateway: string,
  gatewayToken: string | undefined,
  incarnation?: string,
): void {
  for (const [id, entry] of Object.entries(ctx.config.devices)) {
    if (entry.space === name && !entry.local_url) delete ctx.config.devices[id];
  }
  ctx.config.devices[device.deviceId] = {
    gateway,
    ...(gatewayToken ? { gateway_token: gatewayToken } : {}),
    token: device.token,
    anonymous: true,
    connected_at: new Date().toISOString(),
    note: "gateway identity of the fleet space '" + name + "'",
    space: name,
    // It is the identity the fleet knows this space by, so it survives a
    // stop: the space can be started again and must still be able to call.
    ...(space.fleet ? { fleet: space.fleet } : {}),
    // Which fleet of that name it joined: a fleet made again under the name is another one, and this identity is not its member (see fleet-identity.ts).
    ...(space.fleet && incarnation ? { fleet_incarnation: incarnation } : {}),
  };
  space.gateway = gateway;
  space.gateway_device = device.deviceId;
  space.remote_token = device.token;
  if (gatewayToken) space.gateway_token = gatewayToken;
}

export interface FleetSpaceJoin {
  name: string;
  space: SpaceEntry;
  fleet: string;
  gateway: string;
  gatewayToken: string | undefined;
  given?: GivenCode;
  /** Filled with the device the space speaks as as soon as it is known, so that a join that fails afterwards can take the device out of the fleet again. */
  state: { device?: AnonymousDevice };
  /** What `setupFleetSpace` is given besides the join (a test makes the wait for an approval short). */
  setup?: Partial<FleetSpaceOptions>;
}

/**
 * Join a space to its fleet: which gateway identity it speaks as, then `setupFleetSpace` (key exchange, claim, place), then the identity is written down
 * with the fleet and incarnation it joined.
 *
 * The identity the fleet knows this space by is kept across a recreate (a new one would be a new member, and the gateway limits how many anonymous devices one
 * address may make) - but only while it is this fleet's: one marked stale, or bound to another incarnation of the name (the fleet was deleted and made again),
 * is not used, and a space whose key files are of an earlier incarnation has them removed (this space's alone) before the fresh claim, whether or not the gateway
 * still knows the old device (fleet-identity.ts).
 */
export async function joinFleetSpace(ctx: Ctx, f: FleetSpaceJoin): Promise<FleetSpaceSetup> {
  const { name, space, fleet, gateway, gatewayToken, state } = f;
  const known = existingFleetDevice(ctx.config, fleet, name);
  // A fleet space tells the gateway which fleet it is joining, so the
  // device is made without the limit that applies to throwaway ones.
  // A code of the new form never reaches the gateway: the invite key signs a proof of it instead. The old kind may carry the fleet's owner key
  // after a "~": only the code goes to the gateway, and the key is pinned (fleet-space.ts).
  const plan = await planFleetJoin(ctx, { fleet, gateway, ...(f.given ? { given: f.given } : {}) });
  const invitePub = plan.registration && "invite" in plan.registration ? plan.registration.invite : undefined;
  if (known) {
    // It is used only if the gateway still knows it, and only if it is this fleet's.
    const probe = await probeCredential(gateway, known.deviceId, known.token, gatewayToken).catch(() => ({ verdict: "unknown" as const }));
    if (probe.verdict === "valid" || probe.verdict === "online") {
      const verdict = await reusableFleetDevice({ gateway, fleet, device: known, entry: ctx.config.devices[known.deviceId], ...(invitePub !== undefined ? { invitePub } : {}) });
      if (verdict.reuse) {
        state.device = known;
        ctx.note("  reusing the fleet identity " + known.deviceId);
      } else {
        ctx.note("  not reusing the fleet identity " + known.deviceId + ": " + verdict.why + "; this space joins with a new one");
      }
    }
  }
  const device = state.device ?? (state.device = await registerAnonymous(gateway, gatewayToken, plan.registration));
  // The keys and pins this space kept of the fleet are judged whatever became of the old device: they are of the fleet that is there now, or they go.
  const current = invitePub !== undefined ? await incarnationBehindInvite(gateway, device, fleet, invitePub) : undefined;
  const stale = memberFilesAreStale(ctx.configPath, ctx.config, fleet, name, current);
  if (stale !== undefined) {
    ctx.note("  dropping what this space kept of the fleet (its key pair and pins): " + stale);
    dropMemberFiles(ctx.configPath, fleet, name);
  }
  const setup = await setupFleetSpace(ctx, {
    fleet,
    spaceName: name,
    gateway,
    deviceId: device.deviceId,
    deviceToken: device.token,
    ...(plan.code ? { code: plan.code } : {}),
    ...(plan.ownerFp ? { ownerFp: plan.ownerFp } : {}),
    ...(plan.invite ? { invite: plan.invite } : {}),
    ...(plan.selfJoin ? { selfJoin: plan.selfJoin } : {}),
    create: plan.code === undefined && plan.invite === undefined && plan.selfJoin === undefined,
    ...f.setup,
  });
  space.fleet_role = setup.role;
  rememberFleetDevice(ctx, name, space, device, gateway, gatewayToken, setup.incarnation);
  return setup;
}

/** Is the anonymous device still accepted? Re-register when the gateway has
 *  forgotten it (unused anonymous devices expire). */
async function refreshExposure(ctx: Ctx, name: string, space: SpaceEntry, gatewayToken: string | undefined): Promise<void> {
  const gateway = space.gateway;
  if (!gateway || !space.gateway_device || !space.remote_token) {
    fail('space "' + name + '" was exposed but its gateway credentials are missing', "Delete the space and create it again with --expose.");
  }
  let verdict: "valid" | "online" | "rejected" | "disabled" | "locked" | "unknown";
  try {
    const probe = await probeCredential(gateway, space.gateway_device, space.remote_token, gatewayToken);
    verdict = probe.verdict;
  } catch (err) {
    // Keep the local space usable when the gateway is temporarily unreachable;
    // the tunnel inside the space retries on its own.
    ctx.note(yellow("  warning: cannot reach the gateway for \"" + name + "\": " + (err instanceof Error ? err.message : String(err))));
    ensureSecret(space.secret_dir!, space.token, space.remote_token);
    return;
  }
  if (verdict === "rejected") {
    const device = await registerAnonymous(gateway, gatewayToken);
    rememberExposed(ctx, name, space, device, gateway, gatewayToken);
    ctx.note("  the old anonymous device expired; registered " + device.deviceId);
  } else if (verdict === "disabled") {
    fail('the gateway disabled the anonymous device for space "' + name + '"', "Create the space again with --expose (or without it for a local-only space).");
  } else if (verdict === "locked") {
    fail('the gateway temporarily locked the anonymous device for space "' + name + '"', "Retry in about 10 minutes, or create the space again with --expose.");
  } else if (verdict === "unknown") {
    ctx.note(yellow("  warning: could not verify the anonymous device; using it anyway"));
  }
  ensureSecret(space.secret_dir!, space.token, space.remote_token);
}

async function waitGatewayOnline(
  gateway: string,
  deviceId: string,
  token: string,
  gatewayToken: string | undefined,
  timeoutMs = 8_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const probe = await probeCredential(gateway, deviceId, token, gatewayToken);
      if (probe.verdict === "online") return true;
      if (probe.verdict === "rejected" || probe.verdict === "disabled" || probe.verdict === "locked") return false;
    } catch {
      return false;
    }
    if (Date.now() > deadline) return false;
    await Bun.sleep(500);
  }
}

function clearBroker(space: SpaceEntry): void {
  space.broker_token = undefined;
  space.broker_url = undefined;
  space.broker_bind = undefined;
}

export async function spacesCreate(ctx: Ctx, version: string): Promise<void> {
  const name = str(ctx.parsed, "name") ?? newSpaceId();
  assertSpaceName(name);
  if (ctx.config.spaces[name]) {
    throw new UsageError('a space named "' + name + '" already exists', "Use --name with another name, or 'prime spaces delete " + name + "'.");
  }
  const persistent = bool(ctx.parsed, "persistent");
  if (persistent && bool(ctx.parsed, "ephemeral")) throw new UsageError("--persistent and --ephemeral contradict each other");
  const offline = bool(ctx.parsed, "offline");
  // A code of the new form names its fleet, so `--code -` is all a machine needs (the code is read at a prompt that does not echo).
  const givenCode = await readCodeArg(ctx.parsed);
  let fleet = str(ctx.parsed, "fleet");
  if (givenCode?.kind === "pf1") {
    if (fleet !== undefined && fleet !== givenCode.code.fleet) throw new UsageError("the code is for the fleet " + givenCode.code.fleet + ", and --fleet says " + fleet, "A code names its fleet: leave --fleet out.");
    fleet = givenCode.code.fleet;
  }
  if (fleet && persistent) {
    throw new UsageError("a space in a fleet is not persistent", "Its work tree is a directory of this machine, and the fleet is what keeps it; drop --persistent.");
  }
  // A space in a fleet already has an identity on the gateway, and the fleet
  // is what clients reach it through. --expose would make a second, separate
  // anonymous device, so it is dropped rather than honoured.
  let expose = bool(ctx.parsed, "expose");
  if (fleet && expose) {
    ctx.note(dim("  a fleet space needs no --expose: the fleet is how it is reached"));
    expose = false;
  }
  if (fleet && offline) {
    throw new UsageError("--fleet needs network access", "An offline space cannot reach the gateway; drop --offline to put it in a fleet.");
  }
  if (expose && offline) {
    throw new UsageError("--expose needs network access", "An offline space cannot reach the gateway; drop --offline to expose it.");
  }
  const runtime = await detectRuntime(str(ctx.parsed, "runtime"), bool(ctx.parsed, "allow-rootful"));
  const gateway = expose || fleet ? resolveGateway(ctx.config, str(ctx.parsed, "gateway")) : undefined;
  const gatewayToken = expose || fleet ? resolveGatewayToken(ctx) : undefined;
  let vaultCompanies = strList(ctx.parsed, "vault");
  if (bool(ctx.parsed, "vault-all")) vaultCompanies = allVaultCompanies(ctx.configPath);
  vaultCompanies = [...new Set(vaultCompanies)].sort();
  const vaultKinds = parseVaultKinds(ctx);
  const trusted = bool(ctx.parsed, "trusted");
  // A script to run in the space once it is up, so a new space can be given
  // whatever it needs without a second step.
  const setupPath = str(ctx.parsed, "setup");
  let setupScript: string | undefined;
  if (setupPath) {
    try {
      setupScript = readFileSync(setupPath, "utf8");
    } catch (err) {
      throw new UsageError(
        "cannot read the setup script " + setupPath,
        err instanceof Error ? err.message : String(err),
      );
    }
    if (setupScript.length > 64 * 1024) {
      throw new UsageError("--setup script is too large", "Keep it under 64 KiB, or copy a file in with 'prime spaces enter'.");
    }
  }
  const { image, variant: wantedVariant } = resolveImageArg(str(ctx.parsed, "image"), version);
  const cpus = num(ctx.parsed, "cpus") ?? 2;
  const memory = str(ctx.parsed, "memory") ?? "4g";
  if (cpus <= 0) throw new UsageError("--cpus must be a positive number");
  if (!/^[0-9]+(\.[0-9]+)?[kmgt]?$/i.test(memory)) throw new UsageError("--memory must look like 512m, 4g or 2048m");
  const id = newSpaceId();
  const token = newToken();
  const port = runtime.kind === "apple" ? CONTAINER_PORT : await freePort();
  const container = "prime-space-" + id.slice("space-".length);
  // A space in a fleet keeps its work tree in a host directory, because the
  // synchronisation runs on the host and has to be able to read it.
  const fleetWork = fleet ? fleetWorkDir(ctx, name) : undefined;
  const volume = fleetWork ?? (persistent ? container + "-work" : undefined);
  const network = container + "-net";
  const space: SpaceEntry = {
    id,
    runtime: runtime.kind,
    image,
    mode: persistent ? "persistent" : "ephemeral",
    container,
    volume,
    network,
    token,
    ...(runtime.kind === "apple" ? {} : { port }),
    cpus,
    memory,
    ...(offline ? { offline: true } : {}),
    ...(bool(ctx.parsed, "allow-rootful") ? { allow_rootful: true } : {}),
    ...(bool(ctx.parsed, "allow-no-limits") ? { allow_no_limits: true } : {}),
    ...(fleet ? { fleet } : {}),
    ...(fleetWork ? { work_dir: fleetWork } : {}),
    ...(vaultCompanies.length > 0 ? { vaults: vaultCompanies } : {}),
    ...(vaultCompanies.length > 0 && vaultKinds ? { vault_kinds: vaultKinds } : {}),
    ...(vaultCompanies.length > 0 && trusted ? { trusted: true } : {}),
    created_at: new Date().toISOString(),
  };

  await ensureImage(runtime, image, (text) => ctx.note(text));
  // The labels of the image, read once per digest: they say its variant and its tools, and whether the entrypoint has to ask it about its options.
  const imageMeta = readImageMeta(runtime, image, ctx.configPath);
  const variant = wantedVariant ?? imageMeta?.variant;
  if (variant !== undefined) space.variant = variant;
  if (volume && !fleetWork) volumeCreate(runtime, volume);
  networkCreate(runtime, network, offline);
  const secretDir = secretDirFor(ctx, container);
  ensureSecret(secretDir, token);
  ensureSpaceAuth(ctx, secretDir, { enrol: !fleet });
  space.secret_dir = secretDir;
  let pendingBroker: PendingBroker | undefined;
  if (vaultCompanies.length > 0) {
    try {
      pendingBroker = await prepareVault(ctx, space, runtime);
    } catch (err) {
      removeSecret(secretDir);
      networkDelete(runtime, network);
      if (volume && !fleetWork) volumeDelete(runtime, volume);
      throw err;
    }
  }
  let exposed: AnonymousDevice | undefined;
  if (expose) {
    try {
      exposed = await registerAnonymous(gateway!, gatewayToken);
    } catch (err) {
      removeSecret(secretDir);
      networkDelete(runtime, network);
      if (volume && !fleetWork) volumeDelete(runtime, volume);
      throw err;
    }
    rememberExposed(ctx, name, space, exposed, gateway!, gatewayToken);
    ensureSecret(secretDir, token, exposed.token);
  }
  // A fleet space takes its place in the fleet and, if it is a replica, gets
  // the current state before the container starts. A space that began empty
  // and caught up later would have a window where the two disagree.
  if (fleet) {
    const state: { device?: AnonymousDevice } = {};
    try {
      const setup = await joinFleetSpace(ctx, { name, space, fleet, gateway: gateway!, gatewayToken, ...(givenCode ? { given: givenCode } : {}), state });
      enrolFleetSpace(ctx, { fleet, name, secretDir, noEnrol: bool(ctx.parsed, "no-enrol") });
      if (setup.role === "pending") {
        // The operator has not admitted this space yet. It says so, because
        // otherwise the space looks as if it were in the fleet.
        ctx.note(yellow("  the fleet has not admitted this space yet"));
        ctx.note(dim("  the operator admits it in the admin interface; the agent keeps trying until then"));
      }
      ensureSecret(secretDir, token, state.device!.token);
    } catch (err) {
      // A space that joined a fleet and then failed must not stay in it as a
      // ghost: it would take up a place in the roster for ever.
      const joined = state.device;
      try {
        if (joined) {
          await fetch(gateway! + "/fleets/" + encodeURIComponent(fleet) + "/remove", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-prime-device": joined.deviceId,
              "x-device-token": joined.token,
            },
            body: JSON.stringify({ deviceId: joined.deviceId }),
            signal: AbortSignal.timeout(15_000),
          });
        }
      } catch {}
      removeSecret(secretDir);
      networkDelete(runtime, network);
      if (volume && !fleetWork) volumeDelete(runtime, volume);
      throw err;
    }
  }
  const started = Date.now();
  const run = runContainer(runtime, space, image, secretDir, bool(ctx.parsed, "allow-no-limits"), (text) => ctx.note(text), name);
  if (run.code === 0) space.entrypoint = ENTRYPOINT_VERSION;
  if (run.code === 0 && pendingBroker) {
    try {
      await activateBroker(ctx, pendingBroker);
    } catch (err) {
      runtimeExec(runtime, ["rm", "-f", container], 120_000);
      if (volume && !fleetWork) volumeDelete(runtime, volume);
      networkDelete(runtime, network);
      removeSecret(secretDir);
      if (pendingBroker) await unregisterBrokerScope(ctx.configPath, pendingBroker.token);
      throw err;
    }
  }
  if (run.code !== 0) {
    if (volume && !fleetWork) volumeDelete(runtime, volume);
    networkDelete(runtime, network);
    removeSecret(secretDir);
    fail("cannot start the space container", ((run.err || run.out).slice(0, 400) + (runtime.kind === "podman" ? "\n" + (podmanFailureHint(run.err + run.out) ?? "") : "")).trim() || undefined);
  }
  if (run.cgroup === "disabled" && !bool(ctx.parsed, "allow-no-limits")) {
    runtimeExec(runtime, ["rm", "-f", container], 120_000);
    if (volume && !fleetWork) volumeDelete(runtime, volume);
    networkDelete(runtime, network);
    removeSecret(secretDir);
    fail("this runtime cannot enforce the cpu/memory limits", "Enable systemd cgroups (run 'prime spaces doctor') and retry, or pass --allow-no-limits to accept a space without resource limits.");
  }
  let url: string | undefined;
  try {
    url = requireRunningAddress(runtime, space);
    if (!url) fail("the space container started but has no address yet");
    await waitReady(url, token, ctx.quiet);
    const absent = ensureSpaceTools(runtime, container, ctx, imageMeta);
    if (absent.length > 0) ctx.note(dim("  this " + (imageMeta?.variant ? imageMeta.variant + " " : "") + "image does not have " + absent.join(", ") + " (--image full has them)"));
    if (setupScript !== undefined) runSetupScript(runtime, container, setupScript, ctx);
  } catch (err) {
    runtimeExec(runtime, ["rm", "-f", container], 120_000);
    if (volume && !fleetWork) volumeDelete(runtime, volume);
    networkDelete(runtime, network);
    removeSecret(secretDir);
    if (pendingBroker) await unregisterBrokerScope(ctx.configPath, pendingBroker.token);
    throw err;
  }
  space.local_url = url;
  space.cgroup_mode = run.cgroup;
  wipeSecretFiles(secretDir);
  const bootMs = Date.now() - started;
  // The device is registered, and the tunnel inside the space connects by itself in the seconds after the tool server listens: one look at the
  // gateway says whether it already has; the create does not wait for it (--wait-online does, as it always did).
  let exposedOnline = false;
  if (expose && exposed) {
    exposedOnline = await waitGatewayOnline(gateway!, exposed.deviceId, exposed.token, gatewayToken, bool(ctx.parsed, "wait-online") ? 8_000 : 0);
  }
  if (expose && exposed && !exposedOnline) {
    ctx.note(dim("  the tunnel is not online yet: 'prime spaces logs " + name + "' says more; --wait-online waits for it"));
  }
  registerDevice(ctx.config, name, space, url);
  ctx.config.spaces[name] = space;
  saveConfig(ctx.configPath, ctx.config);
  // A space in a fleet needs the agent that keeps it in step. It is started
  // the same way the vault broker is: on demand, and only when there is
  // something for it to do.
  if (space.fleet) await readyFleetMachine(ctx, { noService: bool(ctx.parsed, "no-service") });
  if (ctx.json) {
    printJson({
      created: true,
      name,
      space: redactSpace(space, bool(ctx.parsed, "show-secrets")),
      device: space.id,
      url,
      boot_ms: bootMs,
      ...(expose && exposed
        ? {
            exposed: {
              device: exposed.deviceId,
              gateway: gateway!,
              connect_url: secretOr(ctx, connectUrlFor(gateway!, exposed.deviceId, exposed.token)),
              online: exposedOnline,
              tunnel: exposedOnline ? "online" : "starting",
              ...(exposed.rateLimit ? { rate_limit: exposed.rateLimit } : {}),
            },
          }
        : {}),
      config_path: ctx.configPath,
    });
    return;
  }
  ctx.out(green("\u2713") + " created space " + bold(name) + " (" + space.mode + ", " + runtime.kind + ")");
  ctx.out("  device    " + space.id);
  ctx.out("  url       " + url);
  ctx.out("  image     " + image);
  ctx.out("  limits    " + cpus + " cpu, " + memory + (offline ? ", offline" : ""));
  ctx.out("  boot      " + (bootMs / 1000).toFixed(1) + "s");
  if (space.vaults && space.vaults.length > 0) ctx.out("  vaults    " + space.vaults.join(", "));
  if (expose && exposed) {
    ctx.out("  exposed   " + bold(exposed.deviceId) + (exposedOnline ? green(" (online)") : yellow(" (tunnel starting)")));
    ctx.out("  connect   " + cyan(connectUrlFor(gateway!, exposed.deviceId, exposed.token)));
    ctx.note(yellow("  warning: anyone with that URL can run commands in this space"));
  } else {
    ctx.out("  try       " + dim("prime tools call " + space.id + ".bash '{\"cwd\":\"/root/work\",\"command\":\"uname -a\"}'"));
  }
}

/** `prime spaces show <name>`: what is recorded of a space (no secrets). */
export async function spacesShow(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces show <name>");
  const space = requireSpace(ctx.config, name);
  const shown = {
    name,
    id: space.id,
    runtime: space.runtime,
    image: space.image,
    mode: space.mode,
    container: space.container,
    ...(space.fleet ? { fleet: space.fleet } : {}),
    variant: spaceVariant(space),
    entrypoint: space.entrypoint ?? null,
    created_at: space.created_at ?? null,
    // what a person allowed when they started it, which `prime update` repeats when it moves the space and nothing else does
    allow_rootful: space.allow_rootful === true,
    allow_no_limits: space.allow_no_limits === true,
  };
  if (ctx.json) {
    printJson(shown);
    return;
  }
  for (const [key, value] of Object.entries(shown)) ctx.out(dim(key.padEnd(16)) + String(value));
  if (shown.allow_rootful || shown.allow_no_limits) {
    ctx.out(dim("allowed on the last start by a person; a start without the flag takes it back, 'prime update' repeats it"));
  }
}

export async function spacesStart(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces start <name>");
  return startSpace(ctx, name);
}

/**
 * Recreate a space's container from a newer image, keeping everything else.
 *
 * The container goes; the volume, the token and the gateway identity stay. The
 * work directory is the space's state, and the identity is what makes it a
 * member of its fleet - neither is the image's business. So 'prime update' can
 * move a fleet's spaces onto the image that matches the CLI it just installed.
 */
export async function refreshSpaceImage(
  ctx: Ctx,
  name: string,
  image: string,
): Promise<{ changed: boolean; from?: string }> {
  const space = requireSpace(ctx.config, name);
  if (!spaceNeedsRefresh(space, image)) return { changed: false, from: space.image };
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful") || space.allow_rootful === true);
  const from = space.image;
  try {
    await ensureImage(runtime, image, (text) => ctx.note(text));
  } catch (err) {
    // An unreachable registry is not a reason to break a space that is
    // running: it stays where it is, on the image it has.
    ctx.note(yellow("  " + name + ": " + (err instanceof Error ? err.message : String(err))));
    return { changed: false, from };
  }
  if (containerInfo(runtime, space.container).state !== "missing") {
    runtimeExec(runtime, ["rm", "-f", space.container], 120_000);
  }
  space.image = image;
  saveConfig(ctx.configPath, ctx.config);
  await startSpace(ctx, name, { recreate: true, unattended: true });
  return { changed: true, from };
}

/**
 * Move this machine's fleet spaces onto the image that matches a version.
 *
 * Called by 'prime update' after the new binary is in place. Only fleet spaces:
 * they are the ones whose agent has to match the gateway, and the ones a
 * restart is harmless for (the fleet takes over while a member is away). A
 * space outside a fleet is left alone - its image is the person's choice, and
 * nothing in it goes stale.
 */
/**
 * May a start make a container that is not there? An ephemeral space always; a persistent one keeps its work in the container's volume, which a
 * lost container leaves for the person to decide about, except an upgrade (it checked the volume), and a space of a fleet whose container was removed on purpose to move it to a new image:
 * its work tree is a directory of the host.
 */
export function mayMakeContainerAgain(space: Pick<SpaceEntry, "mode" | "fleet">, recreate: boolean, upgrade = false): boolean {
  // An upgrade (`prime spaces upgrade`) removed the container on purpose and checked that the volume is there first.
  return space.mode !== "persistent" || (recreate && Boolean(space.fleet)) || upgrade;
}

/** Is this space on another image than `image`, or was its container made with an older entrypoint than this build's? */
export function spaceNeedsRefresh(space: SpaceEntry, image: string): boolean {
  return space.image !== image || space.entrypoint !== ENTRYPOINT_VERSION;
}

export function fleetSpaceNames(config: Config): string[] {
  return Object.keys(config.spaces).filter((name) => Boolean(config.spaces[name]!.fleet));
}

export async function refreshFleetSpaceImages(ctx: Ctx, version: string): Promise<void> {
  const names = fleetSpaceNames(ctx.config);
  if (names.length === 0) return;
  ctx.out(bold("  spaces"));
  let moved = 0;
  for (const name of names) {
    const space = ctx.config.spaces[name]!;
    const image = imageForSpace(space, version);
    if (!spaceNeedsRefresh(space, image)) {
      ctx.out(dim("  " + name + " " + green("already on " + imageLabel(image))));
      continue;
    }
    const from = imageLabel(space.image);
    try {
      const result = await refreshSpaceImage(ctx, name, image);
      if (result.changed) {
        moved++;
        ctx.out(from === imageLabel(image) ? green("  " + name + " started again with this build's settings (" + imageLabel(image) + ")") : green("  " + name + " moved from ") + dim(from) + green(" to ") + imageLabel(image));
      } else {
        ctx.out(yellow("  " + name + " left on " + from));
      }
    } catch (err) {
      // A space that will not come back is worse than a space on an old image:
      // it is reported, and the update itself has already succeeded.
      ctx.out(yellow("  " + name + " could not be moved: " + (err instanceof Error ? err.message : String(err))));
    }
  }
  if (moved > 0) ctx.out(dim("  " + moved + " space(s) now on the image of this build"));
}

/**
 * Whether a persistent space on Apple's runtime is known to keep its volume across `container rm` (checked on a real machine before a release). It is
 * the ship condition for upgrading such a space: it is false until a live check shows the volume survives, and `prime spaces upgrade` refuses these spaces (an ephemeral space has no volume to lose).
 */
export const APPLE_PERSISTENT_UPGRADE = false;

/** A refusal or a failed check of `prime spaces upgrade`: nothing was changed (the `code` says which check). */
export class UpgradeError extends CliError {
  constructor(
    readonly code: "fleet-space" | "running-ephemeral" | "apple-persistent" | "image-unavailable" | "volume-missing" | "exposure-disabled" | "exposure-locked" | "device-registration-failed" | "port-busy" | "needs-yes" | "cancelled" | "remove-failed",
    message: string,
    hint?: string,
  ) {
    super(message, hint);
    this.name = "UpgradeError";
  }

  /** `--json` prints the code of the check that refused. */
  get jsonFields(): { code: string } {
    return { code: this.code };
  }
}

export interface UpgradeDeps {
  /** Is `127.0.0.1:<port>` free? (tests) */
  portFree?: (port: number) => Promise<boolean>;
  /** Has the volume gate passed for Apple's runtime? (tests; `APPLE_PERSISTENT_UPGRADE` otherwise) */
  applePersistent?: boolean;
}

async function loopbackPortFree(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** What an upgrade costs, said before it removes anything. */
export function upgradeWarning(name: string, space: Pick<SpaceEntry, "mode" | "volume">): string {
  const lost = "anything outside /root/work (installed packages, files in /root, running jobs) is lost";
  return (
    "Upgrading " + name + " recreates its container: " + lost + "; " +
    (space.mode === "persistent" ? "/root/work is kept (volume " + (space.volume ?? "of the space") + ")." : "/root/work is discarded too.")
  );
}

/**
 * `prime spaces upgrade <name>`: move a space that is not in a fleet onto the image of this build, keeping its work, its identity and its consent.
 *
 * Everything that can fail is checked first, and the container is removed last (nothing is lost to a check that was not made): the refusals, the
 * image, the volume, the anonymous device, the port, then the person's yes. Consent that the flags add, and a new anonymous device, are saved
 * before the container goes, so a run that stops half way is finished by the same command. The secret and state directories are never removed.
 */
export async function spacesUpgrade(ctx: Ctx, version: string, deps: UpgradeDeps = {}): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces upgrade <name> [--yes] [--discard-work] [--allow-rootful] [--allow-no-limits] [--json]");
  const space = requireSpace(ctx.config, name);
  if (space.fleet) {
    throw new UpgradeError("fleet-space", 'space "' + name + '" is in the fleet ' + space.fleet, "`prime update` moves a fleet's spaces onto the new image.");
  }
  // The consent that was given, plus what the flags add: a flag never takes it away.
  const addRootful = bool(ctx.parsed, "allow-rootful") && space.allow_rootful !== true;
  const addNoLimits = bool(ctx.parsed, "allow-no-limits") && space.allow_no_limits !== true;
  const runtime = await runtimeFor(space.runtime, space.allow_rootful === true || addRootful);
  const info = containerInfo(runtime, space.container);
  // An ephemeral container that is stopped still holds /root/work in its layer (a plain start resumes it), so only a container that is gone is free to upgrade.
  if (space.mode === "ephemeral" && info.state !== "missing" && !bool(ctx.parsed, "discard-work")) {
    throw new UpgradeError("running-ephemeral", 'space "' + name + '" is ephemeral and its container still holds its work (' + info.state + "): the work is discarded when the container is recreated", "Pass --discard-work to upgrade it anyway.");
  }
  if (runtime.kind === "apple" && space.mode === "persistent" && !(deps.applePersistent ?? APPLE_PERSISTENT_UPGRADE)) {
    throw new UpgradeError("apple-persistent", "upgrading a persistent space is not supported on Apple's runtime yet", "Delete the space and create it again, or use podman.");
  }

  const image = imageForSpace(space, version);
  try {
    await ensureImage(runtime, image, (text) => ctx.note(text));
  } catch (err) {
    throw new UpgradeError("image-unavailable", "image-unavailable: " + (err instanceof Error ? err.message : String(err)), "Nothing was changed.");
  }
  // A container that is gone is made again whatever the image says: that is what the hint of a plain start points here for.
  if (!spaceNeedsRefresh(space, image) && info.state !== "missing") {
    const label = imageLabel(image);
    if (ctx.json) printJson({ upgraded: false, name, from: space.image, to: space.image, mode: space.mode, work_kept: true, device: space.gateway_device ?? null, device_changed: false });
    else ctx.out(green("\u2713") + " space " + bold(name) + " is already on " + label);
    return;
  }
  if (space.mode === "persistent" && (!space.volume || !volumeExists(runtime, space.volume))) {
    throw new UpgradeError("volume-missing", "volume-missing: the volume " + (space.volume ?? "of the space") + ' of space "' + name + '" does not exist', "Starting would make an empty /root/work. Nothing was changed; restore the volume, or delete the space and create it again.");
  }

  let expired: { gateway: string; gatewayToken: string | undefined } | undefined;
  if (space.expose === true) {
    const gateway = space.gateway;
    if (!gateway || !space.gateway_device || !space.remote_token) {
      throw new UpgradeError("exposure-disabled", 'space "' + name + '" was exposed but its gateway credentials are missing', "Delete the space and create it again with --expose.");
    }
    const gatewayToken = resolveGatewayToken(ctx, space.gateway_token);
    let verdict: string;
    try {
      verdict = (await probeCredential(gateway, space.gateway_device, space.remote_token, gatewayToken)).verdict;
    } catch (err) {
      // As a start does: an unreachable gateway does not keep a local space from its upgrade.
      ctx.note(yellow('  warning: cannot reach the gateway for "' + name + '": ' + (err instanceof Error ? err.message : String(err))));
      verdict = "unknown";
    }
    if (verdict === "disabled") {
      throw new UpgradeError("exposure-disabled", 'the gateway disabled the anonymous device for space "' + name + '"', "Nothing was changed. Create the space again with --expose (or without it for a local-only space).");
    }
    if (verdict === "locked") {
      throw new UpgradeError("exposure-locked", 'the gateway temporarily locked the anonymous device for space "' + name + '"', "Nothing was changed. Retry in about 10 minutes.");
    }
    if (verdict === "rejected") expired = { gateway, gatewayToken };
  }
  if (runtime.kind !== "apple" && info.state !== "running" && space.port) {
    if (!(await (deps.portFree ?? loopbackPortFree)(space.port))) {
      throw new UpgradeError("port-busy", "port-busy: 127.0.0.1:" + space.port + ' is in use, and space "' + name + '" needs it', "Nothing was changed. Stop what uses it, then run the command again.");
    }
  }

  // Say what it costs, and ask: a terminal is asked, anything else has to say --yes (--json says it).
  const warning = upgradeWarning(name, space);
  if (!ctx.json) ctx.note(yellow("  " + warning));
  if (!ctx.json && !bool(ctx.parsed, "yes")) {
    if (!prompts().interactive()) {
      throw new UpgradeError("needs-yes", "upgrading " + name + " needs --yes when there is no terminal to ask", "Nothing was changed.");
    }
    if (!(await prompts().yesNo("Upgrade " + name + "?"))) throw new UpgradeError("cancelled", "upgrade cancelled", "Nothing was changed.");
  }

  // The last step that can fail before the container goes: a new anonymous device (a 429 on the gateway's cap, or anonymous devices turned off).
  const from = space.image;
  const fromDevice = space.gateway_device;
  if (expired) {
    let registered: AnonymousDevice;
    try {
      registered = await registerAnonymous(expired.gateway, expired.gatewayToken);
    } catch (err) {
      throw new UpgradeError("device-registration-failed", "the old anonymous device expired and a new one could not be registered: " + (err instanceof Error ? err.message : String(err)), "Nothing was changed. Retry later.");
    }
    rememberExposed(ctx, name, space, registered, expired.gateway, expired.gatewayToken);
  }
  if (addRootful) space.allow_rootful = true;
  if (addNoLimits) space.allow_no_limits = true;
  if (expired || addRootful || addNoLimits) saveConfig(ctx.configPath, ctx.config);

  if (info.state !== "missing") {
    runtimeExec(runtime, ["rm", "-f", space.container], 120_000);
    if (containerInfo(runtime, space.container).state !== "missing") {
      throw new UpgradeError("remove-failed", 'cannot remove the container of space "' + name + '"', "Its work and identity are untouched; run the command again.");
    }
    await unregisterBrokerScope(ctx.configPath, space.broker_token);
  }
  space.image = image;
  saveConfig(ctx.configPath, ctx.config);
  // The start reports to the notes only: this command's own line (or JSON) is the answer.
  await startSpace({ ...ctx, json: false, out: () => {} }, name, { recreate: true, unattended: true, upgrade: true });

  const device = space.gateway_device ?? null;
  const changed = expired !== undefined;
  if (ctx.json) {
    printJson({ upgraded: true, name, from, to: image, mode: space.mode, work_kept: space.mode === "persistent", device, device_changed: changed });
    return;
  }
  ctx.out(green("\u2713") + " upgraded space " + bold(name) + ": " + imageLabel(from) + " \u2192 " + imageLabel(image) + (space.mode === "persistent" ? " (work kept: volume " + (space.volume ?? "") + ")" : " (work discarded)"));
  if (changed) ctx.out(yellow("  the old anonymous id " + String(fromDevice) + " expired; registered " + String(device) + ": callers must connect to it and pin again"));
}

/** Whether a start has to bring the fleet agent up: the space is in a fleet, and the start is not one that the agent makes itself. */
export function startNeedsAgent(space: Pick<SpaceEntry, "fleet">, env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(space.fleet) && env[SPACE_START_NO_AGENT] !== "1";
}

/**
 * A space in a fleet needs the agent that keeps it in step, so a start brings it up. Not a start that the agent itself makes to repair a
 * network (`PRIME_SPACE_START_NO_AGENT`): it would be asked to restart the agent that is at work. That is said, so that a value left
 * in a shell does not leave a fleet space without its agent in silence.
 */
export async function agentAfterStart(ctx: Pick<Ctx, "configPath" | "note">, space: Pick<SpaceEntry, "fleet">, env: Record<string, string | undefined> = process.env, ensure: (configPath: string) => Promise<unknown> = ensureFleetAgent): Promise<void> {
  if (!startNeedsAgent(space, env)) {
    if (space.fleet) ctx.note(dim("  the fleet agent is not started by this start (" + SPACE_START_NO_AGENT + " is set)"));
    return;
  }
  try {
    await ensure(ctx.configPath);
  } catch (err) {
    // A refusal to change the settings of an agent that is running is not a failure to start it.
    ctx.note(yellow(err instanceof SettingsPendingError ? "  the fleet agent is running; settings pending: " + err.message : "  the fleet agent did not start: " + (err instanceof Error ? err.message : String(err))));
  }
}

/**
 * A container that came up without cpu/memory limits, though nobody accepted that: it goes, and so does its network and the token files.
 * A start that is a space's own removes the whole secret directory too, and the space starts over. An upgrade never does: the secret directory
 * holds the callers file and the state directory the keys of the space (its identity), and nothing the upgrade does may delete them.
 */
export function dropUnlimitedContainer(runtime: RuntimeInfo, space: SpaceEntry, name: string, upgrade: boolean): never {
  runtimeExec(runtime, ["rm", "-f", space.container], 120_000);
  networkDelete(runtime, space.network);
  if (upgrade) wipeSecretFiles(space.secret_dir);
  else removeSecret(space.secret_dir);
  fail(
    "this runtime cannot enforce the cpu/memory limits",
    upgrade
      ? "Enable systemd cgroups (run 'prime spaces doctor') and retry, or pass --allow-no-limits to `prime spaces upgrade " + name + "` to accept a space without resource limits."
      : "Enable systemd cgroups (run 'prime spaces doctor') and retry, or pass --allow-no-limits to accept a space without resource limits.",
  );
}

/** Start the named space, whatever the command that asked for it. */
async function startSpace(ctx: Ctx, name: string, options: { recreate?: boolean; unattended?: boolean; upgrade?: boolean } = {}): Promise<void> {
  const space = requireSpace(ctx.config, name);
  // What a person allowed is allowed again only by a start that nobody is there to answer (`prime update` moving the space). A start that a
  // person makes takes what the flags say now, and so renews or takes back what was recorded: consent is not left standing.
  if (options.unattended !== true) {
    space.allow_rootful = bool(ctx.parsed, "allow-rootful") ? true : undefined;
    space.allow_no_limits = bool(ctx.parsed, "allow-no-limits") ? true : undefined;
  }
  const runtime = await runtimeFor(space.runtime, space.allow_rootful === true);
  const allowNoLimits = space.allow_no_limits === true;
  await ensureImage(runtime, space.image, (text) => ctx.note(text));
  // The labels of the image are read here (kept per digest: an image named by digest is not inspected again, a tag costs one inspect):
  // `runContainer` takes from them how the entrypoint of the container made below hands over its tokens and whether it probes the image.
  readImageMeta(runtime, space.image, ctx.configPath);
  const existing = containerInfo(runtime, space.container);
  if (existing.state !== "missing") {
    if (runtime.kind !== "apple" && space.cgroup_mode !== "systemd" && space.cgroup_mode !== "cgroupfs" && !allowNoLimits) {
      fail("space \"" + name + "\" predates enforced cpu/memory limits", "Recreate it (delete + create) to record enforcement, or pass --allow-no-limits to start it anyway.");
    }
    if (!space.secret_dir) ctx.note("  legacy space: recreate it to move the token out of the container config");
    const noInit = spaceInitNote(name, space);
    if (noInit) ctx.note(yellow("  " + noInit));
  }
  if (existing.state === "missing") {
    if (!space.network || space.network === "none") space.network = space.container + "-net";
    networkCreate(runtime, space.network, space.offline === true);
  }
  if (!space.secret_dir) space.secret_dir = secretDirFor(ctx, space.container);
  const expose = space.expose === true;
  let gatewayToken: string | undefined;
  if (expose) {
    gatewayToken = resolveGatewayToken(ctx, space.gateway_token);
    await refreshExposure(ctx, name, space, gatewayToken);
  }
  ensureSecret(space.secret_dir, space.token, expose || space.fleet ? space.remote_token : undefined);
  ensureSpaceAuth(ctx, space.secret_dir, { enrol: !space.fleet });
  if (space.fleet) enrolFleetSpace(ctx, { fleet: space.fleet, name, secretDir: space.secret_dir, noEnrol: bool(ctx.parsed, "no-enrol") });
  let pendingBroker: PendingBroker | undefined;
  try {
    pendingBroker = await prepareVault(ctx, space, runtime);
  } catch (err) {
    wipeSecretFiles(space.secret_dir);
    throw err;
  }
  let started = 0;
  try {
    started = Date.now();
  if (existing.state === "missing") {
    // A space in a fleet keeps its work tree in a host directory, so a container that was removed on purpose (a move to a new image) is made
    // again from it; another persistent space keeps its work in the container's volume and is not.
    if (!mayMakeContainerAgain(space, options.recreate === true, options.upgrade === true)) {
      fail('the persistent container for space "' + name + '" is gone', "Its volume still exists: 'prime spaces upgrade " + name + "' makes the container again and keeps it. Or delete the space and create it again to start over.");
    }
    const run = runContainer(runtime, space, space.image, space.secret_dir, allowNoLimits, (text) => ctx.note(text), name);
    if (run.code === 0) space.cgroup_mode = run.cgroup;
    if (run.code === 0 && run.cgroup === "disabled" && !allowNoLimits) {
      dropUnlimitedContainer(runtime, space, name, options.upgrade === true);
    }
    if (run.code === 0) space.entrypoint = ENTRYPOINT_VERSION;
    if (run.code !== 0) {
      const why = ((run.err || run.out).slice(0, 400) + (runtime.kind === "podman" ? "\n" + (podmanFailureHint(run.err + run.out) ?? "") : "")).trim();
      // The upgrade removed the container before this, and what it kept is enough to finish: the same command does.
      const again = options.upgrade === true ? "The space's work and identity are kept; run 'prime spaces upgrade " + name + "' again" + (allowNoLimits || !isPodmanCgroupFailure(run.err + run.out) ? "." : ", with --allow-no-limits to accept a space without resource limits.") : "";
      fail("cannot start the space container", [why, again].filter(Boolean).join("\n") || undefined);
    }
  } else if (existing.state === "stopped") {
    const globalFlags = runtime.kind === "podman" && !hasUserSystemd() ? ["--cgroup-manager=cgroupfs"] : [];
    let start = runtimeExec(runtime, [...globalFlags, "start", space.container], 120_000);
    if (start.code !== 0 && runtime.kind === "podman" && isPodmanCgroupFailure(start.err + start.out)) {
      start = runtimeExec(runtime, ["--cgroup-manager=cgroupfs", "start", space.container], 120_000);
    }
    if (start.code !== 0 && runtime.kind === "podman" && hasCrun()) {
      const dir = mkdtempSync(join(tmpdir(), "prime-space-"));
      try {
        start = runtimeExec(runtime, ["start", space.container], 120_000, crunEnv(dir));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (start.code !== 0) fail("cannot start the space", ((start.err || start.out).slice(0, 400) + "\n" + (podmanFailureHint(start.err + start.out) ?? "")).trim());
  }
  await activateBroker(ctx, pendingBroker);
  const url = requireRunningAddress(runtime, space);
  if (!url) fail("the space container is running but has no address yet");
  await waitReady(url, space.token, ctx.quiet);
  space.local_url = url;
  wipeSecretFiles(space.secret_dir);
  let exposedOnline = false;
  if (expose && space.gateway && space.gateway_device && space.remote_token) {
    exposedOnline = await waitGatewayOnline(space.gateway, space.gateway_device, space.remote_token, gatewayToken);
  }
  registerDevice(ctx.config, name, space, url);
  // A space that lost its fleet identity gets it back, so it can call the
  // fleet as itself again.
  restoreFleetDevice(ctx, name, space);
  saveConfig(ctx.configPath, ctx.config);
  await agentAfterStart(ctx, space);
  if (ctx.json) {
    printJson({
      started: true,
      name,
      space: redactSpace(space, bool(ctx.parsed, "show-secrets")),
      url,
      boot_ms: Date.now() - started,
      ...(expose && space.gateway && space.gateway_device && space.remote_token
        ? {
            exposed: {
              device: space.gateway_device,
              gateway: space.gateway,
              connect_url: secretOr(ctx, connectUrlFor(space.gateway, space.gateway_device, space.remote_token)),
              online: exposedOnline,
              tunnel: exposedOnline ? "online" : "starting",
            },
          }
        : {}),
    });
    return;
  }
  ctx.out(green("\u2713") + " started space " + bold(name) + " (" + ((Date.now() - started) / 1000).toFixed(1) + "s)");
  ctx.out("  url       " + url);
  if (expose && space.gateway && space.gateway_device && space.remote_token) {
    ctx.out("  exposed   " + bold(space.gateway_device) + (exposedOnline ? green(" (online)") : yellow(" (tunnel starting)")));
    ctx.out("  connect   " + cyan(connectUrlFor(space.gateway, space.gateway_device, space.remote_token)));
  }
  } catch (err) {
    // Never leave the decrypted token/vault files (or a live broker scope) after a failed start.
    wipeSecretFiles(space.secret_dir);
    if (pendingBroker) await unregisterBrokerScope(ctx.configPath, pendingBroker.token);
    throw err;
  }
}


/** Build the runtime exec invocation for an interactive shell/command. */
export function spaceEnterArgs(container: string, tty: boolean, shell: string, command: string[]): string[] {
  return ["exec", "-i", ...(tty ? ["-t"] : []), container, ...(command.length > 0 ? command : [shell])];
}

function runtimeInteractive(runtime: RuntimeInfo, args: string[]): number {
  const env = runtime.kind === "podman" ? { ...process.env, ...(podmanEnv() ?? {}) } : process.env;
  // no time limit: this is the person's own shell or command in the container, which lasts as long as they stay in it.
  const result = spawnSync(runtime.bin, args, { stdio: "inherit", env });
  if (result.error) fail("cannot start the container runtime", String(result.error));
  return result.status ?? 1;
}

/**
 * Whether this space is the primary of its fleet.
 *
 * A fleet is several copies of one piece of work, and only the copy that holds
 * the lease writes: the others follow it. An edit made in a replica would be
 * thrown away the next time it mirrors the primary, so a replica is not entered.
 * The answer comes from the fleet itself, not from the configuration, which is
 * only as fresh as the last time this machine looked.
 *
 * "viewer" is a member that the fleet admitted to read only. undefined means the fleet could not be asked.
 */
async function spaceIsPrimary(space: SpaceEntry, timeoutMs = 10_000): Promise<boolean | "viewer" | undefined> {
  if (!space.fleet || !space.gateway || !space.gateway_device || !space.remote_token) return undefined;
  try {
    const res = await fetch(space.gateway + "/fleets/" + encodeURIComponent(space.fleet) + "/primary", {
      headers: { "x-prime-device": space.gateway_device, "x-device-token": space.remote_token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { member?: boolean; primary?: string | null; role?: string };
    if (!body.member) return false;
    // A viewer reads the fleet and is never its primary: said apart, since waiting for the lease is no advice for it.
    if (body.role === "viewer") return "viewer";
    return body.primary === space.gateway_device;
  } catch {
    return undefined;
  }
}

/** The local space that is the primary of a fleet, if this machine has it. */
function primarySpaceName(config: Config, fleet: string, live: Set<string> | undefined): string | undefined {
  // Only the agent's live word counts: `fleet_role` is what the space was when it joined, and the lease moves.
  if (!live) return undefined;
  for (const [name, space] of Object.entries(config.spaces)) {
    if (space.fleet === fleet && live.has(name)) return name;
  }
  return undefined;
}

/** The STATUS column: a running space whose link the agent saw down says so, with "(dns)" when its container cannot resolve the gateway's name. */
export function statusCell(state: string, link: LinkDown | undefined): string {
  if (state === "running") return link ? yellow("running, " + linkDownText(link)) : green("running");
  return state === "stopped" ? yellow("stopped") : red(state);
}

/**
 * The FLEET column: the fleet, and "(primary)" only when the local agent says this space holds the lease now. What the agent
 * says is as old as its last write, and the lease may have moved since: a space whose word was not checked with the fleet
 * is marked with the time of the word (`unverified`: the moments, by space name).
 */
export function fleetCell(space: SpaceEntry, name: string, live: Set<string> | undefined, unverified?: ReadonlyMap<string, number>): string {
  if (!space.fleet) return "-";
  if (!live?.has(name)) return space.fleet;
  const asOf = unverified?.get(name);
  return space.fleet + (asOf === undefined ? " (primary)" : " (primary, as of " + new Date(asOf).toTimeString().slice(0, 8) + ")");
}

/** Ask the fleet about the spaces the agent calls primary, at the same time; the ones it says are not are dropped, and the ones it cannot be asked about keep the agent's word. */
export async function checkPrimaries(
  config: Config,
  live: { spaces: Set<string>; at: number } | undefined,
  ask: (space: SpaceEntry) => Promise<boolean | "viewer" | undefined> = (space) => spaceIsPrimary(space, 3_000),
): Promise<{ primary: Set<string> | undefined; unverified: Map<string, number> }> {
  const unverified = new Map<string, number>();
  if (!live) return { primary: undefined, unverified };
  const primary = new Set<string>();
  await Promise.all(
    [...live.spaces].map(async (name) => {
      const space = config.spaces[name];
      if (!space) return;
      let answer: boolean | "viewer" | undefined;
      try {
        answer = await ask(space);
      } catch {
        answer = undefined;
      }
      if (answer === true) primary.add(name);
      else if (answer === undefined) {
        primary.add(name);
        unverified.set(name, live.at);
      }
    }),
  );
  return { primary, unverified };
}

/** Credentials are never printed by default: a value is replaced, an absent one stays absent. */
export const REDACTED = "***";
/** A value that carries a credential (a connect URL), shown only when --show-secrets asks. */
export function secretOr(ctx: Ctx, value: string): string {
  return bool(ctx.parsed, "show-secrets") ? value : REDACTED;
}
const CREDENTIAL_FIELDS = ["token", "remote_token", "gateway_token", "broker_token"] as const;
export function redactSpace<T extends object>(space: T, reveal: boolean): T {
  if (reveal) return space;
  const copy = { ...space } as Record<string, unknown>;
  for (const key of CREDENTIAL_FIELDS) if (copy[key] !== undefined && copy[key] !== "") copy[key] = REDACTED;
  return copy as T;
}

/** Open a shell in a running space, or run one command after `--`. */
export async function spacesEnter(ctx: Ctx): Promise<void> {
  const name = positional(ctx);
  if (!name) throw new UsageError("missing <name>", "Usage: prime spaces enter <name> [--shell <path>] [-- <command...>]");
  const space = requireSpace(ctx.config, name);
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful"));
  const info = containerInfo(runtime, space.container);
  if (info.state !== "running") fail('space "' + name + '" is not running', "Start it with: prime spaces start " + name);
  if (space.fleet) {
    const primary = await spaceIsPrimary(space);
    if (primary !== true) {
      const other = primarySpaceName(ctx.config, space.fleet, livePrimarySpaces(ctx.configPath));
      fail(
        'space "' + name + '" is ' + (primary === "viewer" ? "a viewer" : primary === false ? "a replica" : "not known to be the primary") + " of fleet " + space.fleet,
        primary === "viewer"
          ? "A viewer reads the fleet and never writes it: an edit made in it is thrown away when it mirrors, and it is never given the lease." +
            (other && other !== name ? ' The primary is space "' + other + '".' : " Enter the space that holds the lease.")
          : primary === false
          ? "Only the primary of a fleet is entered: it is the one that writes, and an edit in a replica is thrown away when it mirrors." +
            (other && other !== name
              ? " The primary is space \"" + other + "\"."
              : " Wait for this space to take the lease, or enter the one that holds it.")
          : "The fleet could not be asked who holds the lease. Check that the gateway is reachable, then try again.",
      );
    }
  }
  const command = ctx.parsed.positionals.slice(3);
  const shell = str(ctx.parsed, "shell") ?? "/bin/bash";
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  process.exitCode = runtimeInteractive(runtime, spaceEnterArgs(space.container, tty, shell, command));
}

export async function spacesStop(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces stop <name>");
  const space = requireSpace(ctx.config, name);
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful"));
  const info = containerInfo(runtime, space.container);
  let wiped = false;
  if (info.state !== "missing") {
    runtimeExec(runtime, ["stop", space.container], 120_000);
    if (space.mode === "ephemeral") {
      runtimeExec(runtime, ["rm", "-f", space.container], 120_000);
      if (space.volume) volumeDelete(runtime, space.volume);
      wiped = true;
    }
  }
  if (space.mode === "ephemeral") networkDelete(runtime, space.network);
  space.local_url = undefined;
  await unregisterBrokerScope(ctx.configPath, space.broker_token);
  clearBroker(space);
  saveConfig(ctx.configPath, ctx.config);
  if (ctx.json) {
    printJson({ stopped: true, name, state_wiped: wiped });
    return;
  }
  ctx.out(green("\u2713") + " stopped space " + bold(name) + (wiped ? dim(" (state wiped)") : dim(" (state kept)")));
}

export async function spacesDelete(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces delete <name>");
  const space = requireSpace(ctx.config, name);
  // A space that belongs to a fleet leaves it. Otherwise the fleet keeps a
  // member that is never there again, and one that owns it keeps a fleet
  // nobody can run.
  if (space.fleet && space.gateway_device && space.remote_token) {
    await leaveFleet(ctx, space);
  }
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful"));
  runtimeExec(runtime, ["stop", space.container], 120_000);
  runtimeExec(runtime, ["rm", "-f", space.container], 120_000);
  await unregisterBrokerScope(ctx.configPath, space.broker_token);
  if (space.volume) volumeDelete(runtime, space.volume);
  networkDelete(runtime, space.network);
  removeSecret(space.secret_dir);
  if (!space.secret_dir && space.container) removeSecret(secretDirFor(ctx, space.container));
  delete ctx.config.spaces[name];
  for (const [deviceId, entry] of Object.entries(ctx.config.devices)) {
    // The fleet identity stays: a stopped space can be started again, and it
    // has to be able to call the fleet as itself.
    if (deviceId === space.id || (entry.space === name && !entry.fleet)) delete ctx.config.devices[deviceId];
  }
  saveConfig(ctx.configPath, ctx.config);
  if (ctx.json) {
    printJson({ deleted: true, name, device: space.id });
    return;
  }
  ctx.out(green("\u2713") + " deleted space " + bold(name));
}

/**
 * Leave the fleet this space belongs to.
 *
 * The space speaks with its own gateway identity, so it removes itself from
 * the fleet. The fleet hands itself to the member that has been in it the
 * longest, and goes away when the last one leaves.
 */
async function leaveFleet(ctx: Ctx, space: SpaceEntry): Promise<void> {
  const fleet = space.fleet!;
  const gateway = space.gateway;
  if (!gateway) return;
  try {
    const res = await fetch(gateway + "/fleets/" + encodeURIComponent(fleet) + "/remove", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-prime-device": space.gateway_device!,
        "x-device-token": space.remote_token!,
      },
      body: JSON.stringify({ deviceId: space.gateway_device }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) ctx.note(yellow("  the space could not leave the fleet " + fleet + " (" + res.status + ")"));
  } catch (err) {
    ctx.note(yellow("  the space could not leave the fleet " + fleet + ": " + (err instanceof Error ? err.message : String(err))));
  }
}

export async function spacesList(ctx: Ctx): Promise<void> {
  const names = spaceNames(ctx.config);
  if (names.length === 0) {
    if (ctx.json) {
      printJson({ spaces: [], config_path: ctx.configPath });
      return;
    }
    ctx.out(dim("No spaces yet. Create one with: prime spaces create --name dev"));
    return;
  }
  const rows: Array<{ name: string; space: SpaceEntry; state: string; url?: string }> = [];
  let runtimeError: string | undefined;
  let runtime: RuntimeInfo | undefined;
  try {
    runtime = await runtimeFor(ctx.config.spaces[names[0]!]!.runtime, bool(ctx.parsed, "allow-rootful"));
  } catch (err) {
    runtimeError = err instanceof Error ? err.message : String(err);
  }
  for (const name of names) {
    const space = ctx.config.spaces[name]!;
    let state = "unknown";
    let url = space.local_url;
    if (runtime) {
      const info = containerInfo(runtime, space.container);
      state = info.state === "missing" && space.mode === "ephemeral" ? "stopped" : info.state;
      url = info.state === "running" ? requireRunningAddress(runtime, space) ?? url : url;
    }
    rows.push({ name, space, state, url });
  }
  // The agent's word on who holds each lease is as old as its last write: it is checked with the fleet, and a space it could not be
  // checked for says since when the word is.
  const word = livePrimaryWord(ctx.configPath);
  const { primary: live, unverified } = await checkPrimaries(ctx.config, word);
  // A space whose container runs and whose link to the gateway has been down for a while, as the agent saw it.
  const links = liveLinksDown(ctx.configPath);
  if (ctx.json) {
    printJson({
      config_path: ctx.configPath,
      spaces: rows.map((row) => ({
        name: row.name,
        ...redactSpace(row.space, bool(ctx.parsed, "show-secrets")),
        variant: spaceVariant(row.space),
        state: row.state,
        url: row.url,
        device: row.space.id,
        ...(row.space.fleet ? { fleet: row.space.fleet, primary: live?.has(row.name) ?? null, ...(unverified.has(row.name) ? { primary_as_of: new Date(unverified.get(row.name)!).toISOString() } : {}) } : {}),
        ...(row.state === "running" && links?.has(row.name) ? { link: { down: true, since: links.get(row.name)!.since, ...(links.get(row.name)!.dns === undefined ? {} : { dns: links.get(row.name)!.dns }) } } : {}),
        persistent: row.space.mode === "persistent",
        allow_rootful: row.space.allow_rootful === true,
        allow_no_limits: row.space.allow_no_limits === true,
      })),
      ...(runtimeError ? { runtime_error: runtimeError } : {}),
    });
    return;
  }
  const tableRows = rows.map((row) => [
    bold(row.name),
    row.space.mode,
    statusCell(row.state, links?.get(row.name)),
    row.space.id,
    row.url ?? dim("-"),
    row.space.gateway_device ?? dim("-"),
    // A space in a fleet is one of its members: which fleet, and whether
    // it is the one that writes.
    row.space.fleet ? fleetCell(row.space, row.name, live, unverified).replace(/ \(primary.*\)$/, (m) => dim(m)) : dim("-"),
    row.space.image,
  ]);
  ctx.out(table(["NAME", "MODE", "STATUS", "DEVICE", "URL", "EXPOSED", "FLEET", "IMAGE"], tableRows));
  const running = rows.filter((r) => r.state === "running").length;
  ctx.note(dim(running + "/" + rows.length + " running" + (runtimeError ? " (runtime: " + runtimeError + ")" : "")));
  for (const row of rows) {
    const noInit = spaceInitNote(row.name, row.space);
    if (noInit) ctx.note(yellow(noInit));
  }
}

export async function spacesLogs(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces logs <name>");
  const space = requireSpace(ctx.config, name);
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful"));
  const r = runtimeExec(runtime, ["logs", space.container], 60_000);
  if (r.code !== 0) fail("cannot read the space logs", (r.err || r.out).slice(0, 300));
  process.stdout.write(r.out);
}


/** Print what a space will actually get: runtime, rootless?, user systemd,
 *  OCI runtime, crun, and whether the existing spaces enforce limits. */
export interface DoctorDeps {
  /** What is running under this user (tests); read from /proc on Linux otherwise. */
  storage?: (store: { graphRoot?: string; runRoot?: string }) => StorageSnapshot | undefined;
}

function readStorageSnapshot(store: { graphRoot?: string; runRoot?: string }): StorageSnapshot | undefined {
  const uid = process.getuid?.();
  if (uid === undefined || process.platform !== "linux") return undefined;
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? "/run/user/" + uid;
  const hostNetns = readHostNetns();
  const files = readRootlessNetnsFiles(runtimeDir);
  return { ...store, runtimeDir, ...(hostNetns !== undefined ? { hostNetns } : {}), ...(files !== undefined ? { rootlessNetnsFiles: files } : {}), processes: readStorageProcesses(uid) };
}

export async function spacesDoctor(ctx: Ctx, deps: DoctorDeps = {}): Promise<void> {
  const wsl = isWsl2();
  const platform = process.platform === "darwin" ? "macOS" : wsl ? "Linux (WSL2)" : process.platform;
  const podman = whichRuntime("podman");
  let rootless: boolean | undefined;
  let cgroupManager: string | undefined;
  let ociRuntime: string | undefined;
  let podmanVersion: string | undefined;
  let store: { graphRoot?: string; runRoot?: string } = {};
  if (podman) {
    podmanVersion = podmanExec(["--version"], 10_000).out.trim();
    const info = podmanExec(["info", "--format", "json"], 30_000);
    if (info.code === 0) {
      try {
        const d = JSON.parse(info.out) as {
          host?: { security?: { rootless?: boolean }; cgroupManager?: string; ociRuntime?: { name?: string } };
          store?: { graphRoot?: string; runRoot?: string };
        };
        store = { ...(typeof d.store?.graphRoot === "string" ? { graphRoot: d.store.graphRoot } : {}), ...(typeof d.store?.runRoot === "string" ? { runRoot: d.store.runRoot } : {}) };
        rootless = d.host?.security?.rootless;
        cgroupManager = d.host?.cgroupManager;
        ociRuntime = d.host?.ociRuntime?.name;
      } catch {}
    }
  }
  const bus = systemdBus() ?? null;
  const linger = exec("loginctl", ["show-user", process.env.USER ?? "", "-p", "Linger", "--value"], 10_000).out.trim() || null;
  const crun = whichRuntime("crun") ?? null;
  const apple = whichRuntime("container") ?? null;
  const docker = whichRuntime("docker") ?? null;
  const spaces = Object.keys(ctx.config.spaces)
    .sort()
    .map((name) => {
      const space = ctx.config.spaces[name]!;
      return {
        name,
        mode: space.mode,
        runtime: space.runtime,
        cgroup_mode: space.cgroup_mode ?? null,
        token_in_file: Boolean(space.secret_dir),
        vaults: space.vaults ?? [],
        trusted: space.trusted === true,
        exposed: space.gateway_device
          ? {
              device: space.gateway_device,
              gateway: space.gateway,
              connect_url:
                space.gateway && space.remote_token ? secretOr(ctx, connectUrlFor(space.gateway, space.gateway_device, space.remote_token)) : null,
            }
          : null,
        limits_enforced:
          space.runtime === "apple"
            ? true
            : space.cgroup_mode === "systemd" || space.cgroup_mode === "cgroupfs"
              ? true
              : space.cgroup_mode === "disabled"
                ? false
                : null,
      };
    });
  const hints: string[] = [];
  if (wsl) {
    if (!bus) {
      hints.push("WSL2: no user systemd bus (/run/user/<uid>/bus). Enable systemd ([boot] systemd=true in /etc/wsl.conf), wsl --shutdown, then loginctl enable-linger.");
    } else if (rootless === true && cgroupManager !== "systemd") {
      hints.push("podman is rootless but not using systemd cgroups; prime passes XDG_RUNTIME_DIR/DBUS to podman when the bus exists, so check that podman info shows systemd.");
    }
    if (!crun) hints.push("No crun: without systemd cgroups, runc cannot disable cgroups. Install crun (sudo apt install crun) as the fallback.");
  }
  if (rootless === false) hints.push("podman is running rootful; prime only accepts rootless podman.");
  // More than one storage under the same user breaks the DNS of every space (one rootless namespace and one aardvark-dns per user).
  let storageFindings: StorageFinding[] = [];
  let snapshot: StorageSnapshot | undefined;
  if (podman && rootless !== false) {
    snapshot = (deps.storage ?? readStorageSnapshot)(store);
    if (snapshot !== undefined) storageFindings = findSecondStorage(snapshot);
  }
  if (storageFindings.length > 0) {
    const advice = storageAdvice();
    hints.push("The container storage of this user looks wrong: " + storageFindings.map((f) => f.detail).join("; ") + ". " + advice.why);
    // The repair that stops nothing comes first; stopping the spaces is the last resort, and it loses an ephemeral space's work.
    // only for what it repairs: the namespace and its DNS helper (a second graph or run root is not helped by it)
    if (storageFindings.some((f) => f.kind === "rootless-netns-incomplete" || f.kind === "aardvark-outside-netns" || f.kind === "aardvark-count")) hints.push(netnsRepair(snapshot?.runtimeDir));
    hints.push(advice.lastResort);
  }
  if (spaces.some((space) => space.limits_enforced === false)) {
    hints.push("Some spaces were created with cgroups disabled; cpu/memory limits are not enforced for them. Delete and recreate after fixing systemd, or start them with --allow-no-limits.");
  }
  if (spaces.some((space) => space.limits_enforced === null)) {
    hints.push("Some spaces predate limit tracking; recreate them to record and enforce limits.");
  }
  if (spaces.some((space) => !space.token_in_file)) {
    hints.push("Some spaces keep their token in the container config (legacy); recreate them to mount it as a read-only file instead.");
  }
  if (ctx.json) {
    printJson({
      platform,
      wsl2: wsl,
      uid: process.getuid?.() ?? null,
      podman: podman ? { version: podmanVersion, rootless, cgroup_manager: cgroupManager, oci_runtime: ociRuntime } : null,
      systemd_user_bus: bus,
      linger,
      crun,
      apple_container: apple,
      docker,
      storage: { ok: storageFindings.length === 0, findings: storageFindings },
      spaces,
      hints,
    });
    return;
  }
  ctx.out("platform         " + platform);
  ctx.out("podman           " + (podman ? podmanVersion : "not installed") + (rootless === undefined ? "" : ", rootless=" + rootless));
  if (podman) ctx.out("cgroup manager   " + (cgroupManager ?? "unknown") + "   oci runtime " + (ociRuntime ?? "unknown"));
  ctx.out("user systemd bus " + (bus ?? "missing") + (linger ? "   linger=" + linger : ""));
  ctx.out("crun             " + (crun ?? "not installed"));
  ctx.out("apple container  " + (apple ?? "not installed"));
  ctx.out("docker           " + (docker ?? "not installed"));
  if (spaces.length > 0) {
    ctx.out("");
    const rows = spaces.map((space) => [
      bold(space.name),
      space.mode,
      space.runtime,
      space.cgroup_mode ?? dim("-"),
      space.limits_enforced === null ? yellow("unknown") : space.limits_enforced ? green("enforced") : yellow("not enforced"),
    ]);
    ctx.out(table(["SPACE", "MODE", "RUNTIME", "CGROUPS", "LIMITS"], rows));
  }
  if (hints.length > 0) {
    ctx.out("");
    for (const hint of hints) ctx.note(yellow("hint: ") + hint);
  }
}


// ---- spaces prune-images ----------------------------------------------------

/** The ids of the images the containers of these spaces were made from, running or stopped (a space that has no container yet has none). */
function containerImageIds(runtime: RuntimeInfo, spaces: SpaceEntry[]): string[] {
  const ids: string[] = [];
  for (const space of spaces) {
    if (!space.container) continue;
    if (runtime.kind === "apple") {
      // Apple's list names the image by reference; the references of the spaces are already kept by name.
      continue;
    }
    const r = runtimeExec(runtime, ["inspect", "--format", "{{.Image}}", space.container], 30_000);
    const id = r.code === 0 ? r.out.trim() : "";
    if (/^(sha256:)?[0-9a-f]{12,64}$/.test(id)) ids.push(id);
  }
  return ids;
}

function listImages(runtime: RuntimeInfo): ImageRow[] {
  const args = runtime.kind === "podman" ? ["images", "--format", "json"] : runtime.kind === "docker" ? ["image", "ls", "--digests", "--no-trunc", "--format", "{{json .}}"] : ["image", "list", "--format", "json"];
  const r = runtimeExec(runtime, args, 60_000);
  if (r.code !== 0) fail("cannot list the images", (r.err || r.out).slice(0, 300));
  return parseImageList(runtime.kind, r.out);
}

function removeImageArgs(runtime: RuntimeInfo, targets: string[]): string[] {
  return runtime.kind === "apple" ? ["image", "delete", ...targets] : ["rmi", ...targets];
}

interface PruneReport {
  runtime: RuntimeKind;
  /** `id` is the first 12 characters, `image_id` the whole id (what `removed` and `failed` name: two images can share a short one). */
  keep: Array<{ id: string; image_id: string; names: string[]; reason: string }>;
  remove: Array<{ id: string; image_id: string; names: string[]; size?: number }>;
  removed: string[];
  failed: Array<{ image_id: string; error: string }>;
}

/**
 * `prime spaces prune-images [--yes] [--json]`: delete the `prime-space` images that no space uses.
 *
 * An image any space refers to (running or stopped, by the config's reference or as the image its container was made from) stays, and so does the
 * newest image of this build's version. Without --yes nothing is deleted: it says what would be. No image is removed with --force, so a runtime
 * that still has a container on one refuses it.
 */
export async function spacesPruneImages(ctx: Ctx, version: string): Promise<void> {
  const yes = bool(ctx.parsed, "yes");
  const spaces = Object.values(ctx.config.spaces);
  const kinds = [...new Set(spaces.map((space) => space.runtime))];
  const runtimes: RuntimeInfo[] = [];
  if (kinds.length === 0) runtimes.push(await detectRuntime(str(ctx.parsed, "runtime"), false));
  for (const kind of kinds) runtimes.push(await runtimeFor(kind, spaces.some((s) => s.runtime === kind && s.allow_rootful === true)));
  const reports: PruneReport[] = [];
  for (const runtime of runtimes) {
    const mine = spaces.filter((space) => space.runtime === runtime.kind);
    const rows = listImages(runtime);
    const tag = imageVersionTag(version);
    const plan = planPrune(rows, {
      spaceImages: mine.map((space) => space.image),
      containerImageIds: containerImageIds(runtime, mine),
      current: { full: [variantImage(version, "full"), SPACE_IMAGE_REPO + ":" + tag], slim: [variantImage(version, "slim"), SPACE_IMAGE_REPO + ":" + tag + "-slim"] },
    });
    const report: PruneReport = {
      runtime: runtime.kind,
      keep: plan.keep.map((k) => ({ id: k.image.id.slice(0, 12), image_id: k.image.id, names: k.image.names, reason: k.reason })),
      remove: plan.remove.map((row) => ({ id: row.id.slice(0, 12), image_id: row.id, names: row.names, ...(row.size !== undefined ? { size: row.size } : {}) })),
      removed: [],
      failed: [],
    };
    if (yes) {
      for (const row of plan.remove) {
        const r = runtimeExec(runtime, removeImageArgs(runtime, removalTargets(row)), 120_000);
        if (r.code === 0) report.removed.push(row.id);
        else report.failed.push({ image_id: row.id, error: (r.err || r.out).trim().slice(0, 300) });
      }
    }
    reports.push(report);
  }
  const reclaimed = reports.reduce((sum, r) => sum + r.remove.filter((row) => r.removed.includes(row.image_id)).reduce((n, row) => n + (row.size ?? 0), 0), 0);
  if (ctx.json) {
    printJson({ dry_run: !yes, runtimes: reports, ...(yes ? { reclaimed_bytes: reclaimed } : {}) });
    if (reports.some((r) => r.failed.length > 0)) process.exitCode = 1;
    return;
  }
  for (const report of reports) {
    ctx.out(bold(report.runtime) + ": keeping " + report.keep.length + ", " + (yes ? "removing " : "would remove ") + report.remove.length + " image(s)");
    for (const k of report.keep) ctx.out(dim("  keep    " + k.id + "  " + (k.names[0] ?? "(no tag)") + "  " + k.reason));
    for (const row of report.remove) {
      const gone = report.removed.includes(row.image_id);
      const bad = report.failed.find((f) => f.image_id === row.image_id);
      ctx.out("  " + (gone ? green("removed ") : bad ? red("failed  ") : yellow("remove  ")) + row.id + "  " + (row.names[0] ?? "(no tag)") + (row.size !== undefined ? "  " + formatBytes(row.size) : "") + (bad ? "  " + bad.error : ""));
    }
  }
  if (!yes) {
    const total = reports.reduce((n, r) => n + r.remove.length, 0);
    ctx.out(total === 0 ? dim("nothing to remove") : dim("dry run: nothing was deleted. Run it again with --yes to delete these images."));
  } else if (reclaimed > 0) {
    ctx.out(green("\u2713") + " freed " + formatBytes(reclaimed));
  }
  if (reports.some((r) => r.failed.length > 0)) process.exitCode = 1;
}

// ---- spaces top (activity monitor) -----------------------------------------

export interface TopStats {
  cpu_percent?: number;
  cpu_usec?: number;
  memory_used_bytes?: number;
  memory_limit_bytes?: number;
  memory_percent?: number;
  net_rx_bytes?: number;
  net_tx_bytes?: number;
  block_read_bytes?: number;
  block_write_bytes?: number;
  pids?: number;
}

export interface TopProcess {
  pid: number;
  ppid: number;
  stat: string;
  cpu: number;
  mem: number;
  rss_kib: number;
  command: string;
}

/** 5.3 MB, 104.29 MiB, 12B, or a plain number of bytes. */
export function parseHumanBytes(text: string): number | undefined {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([a-z]+)?$/i.exec(text.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const factors: Record<string, number> = {
    b: 1,
    kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3, tb: 1000 ** 4,
    kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
  };
  const factor = factors[unit];
  return factor === undefined ? undefined : value * factor;
}

function splitPair(text: string | undefined): [number | undefined, number | undefined] {
  if (!text) return [undefined, undefined];
  const parts = text.split("/");
  return [parseHumanBytes(parts[0] ?? ""), parts[1] ? parseHumanBytes(parts[1]) : undefined];
}

function percent(text: string | number | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (typeof text === "number") return text;
  const value = Number(text.replace("%", "").trim());
  return Number.isFinite(value) ? value : undefined;
}

export function parseAppleStats(raw: string): TopStats | undefined {
  try {
    const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
    const item = Array.isArray(parsed) ? parsed[0] : undefined;
    if (!item) return undefined;
    return {
      cpu_usec: Number(item.cpuUsageUsec ?? 0),
      memory_used_bytes: Number(item.memoryUsageBytes ?? 0),
      memory_limit_bytes: Number(item.memoryLimitBytes ?? 0),
      net_rx_bytes: Number(item.networkRxBytes ?? 0),
      net_tx_bytes: Number(item.networkTxBytes ?? 0),
      block_read_bytes: Number(item.blockReadBytes ?? 0),
      block_write_bytes: Number(item.blockWriteBytes ?? 0),
      pids: Number(item.numProcesses ?? 0),
    };
  } catch {
    return undefined;
  }
}

export function parsePodmanStats(raw: string): TopStats | undefined {
  try {
    const parsed = JSON.parse(raw) as Array<Record<string, string>>;
    const item = Array.isArray(parsed) ? parsed[0] : undefined;
    if (!item) return undefined;
    const [memUsed, memLimit] = splitPair(item.mem_usage);
    const [netRx, netTx] = splitPair(item.net_io);
    const [blockRead, blockWrite] = splitPair(item.block_io);
    return {
      cpu_percent: percent(item.cpu_percent),
      memory_used_bytes: memUsed,
      memory_limit_bytes: memLimit,
      memory_percent: percent(item.mem_percent),
      net_rx_bytes: netRx,
      net_tx_bytes: netTx,
      block_read_bytes: blockRead,
      block_write_bytes: blockWrite,
      pids: Number(item.pids ?? 0),
    };
  } catch {
    return undefined;
  }
}

export function parseDockerStats(raw: string): TopStats | undefined {
  try {
    const item = JSON.parse(raw) as Record<string, string>;
    const [memUsed, memLimit] = splitPair(item.MemUsage);
    const [netRx, netTx] = splitPair(item.NetIO);
    const [blockRead, blockWrite] = splitPair(item.BlockIO);
    return {
      cpu_percent: percent(item.CPUPerc),
      memory_used_bytes: memUsed,
      memory_limit_bytes: memLimit,
      memory_percent: percent(item.MemPerc),
      net_rx_bytes: netRx,
      net_tx_bytes: netTx,
      block_read_bytes: blockRead,
      block_write_bytes: blockWrite,
      pids: Number(item.PIDs ?? 0),
    };
  } catch {
    return undefined;
  }
}

/** Never print a space token that a process command line happens to carry. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(--token[=\s]+)(\"?[^\s\"]+\"?)/g, "$1***")
    .replace(/(PRIME_SPACE_TOKEN=)(\S+)/g, "$1***");
}

export function parseTopProcesses(raw: string): TopProcess[] {
  const rows: TopProcess[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      stat: match[3]!,
      cpu: Number(match[4]),
      mem: Number(match[5]),
      rss_kib: Number(match[6]),
      command: redactSecrets(match[7]!.trim()).slice(0, 400),
    });
  }
  return rows.sort((a, b) => b.cpu - a.cpu || b.rss_kib - a.rss_kib);
}

function captureTopStats(runtime: RuntimeInfo, space: SpaceEntry): TopStats | undefined {
  if (runtime.kind === "apple") {
    const r = exec("container", ["stats", "--no-stream", "--format", "json", space.container], 20_000);
    return r.code === 0 ? parseAppleStats(r.out) : undefined;
  }
  if (runtime.kind === "podman") {
    const r = runtimeExec(runtime, ["stats", "--no-stream", "--format", "json", space.container], 20_000);
    return r.code === 0 ? parsePodmanStats(r.out) : undefined;
  }
  const r = runtimeExec(runtime, ["stats", "--no-stream", "--format", "{{json .}}", space.container], 20_000);
  return r.code === 0 ? parseDockerStats(r.out.trim()) : undefined;
}

/** What a space takes on disk: the writable layer of its container and its work volume. */
export interface TopDisk {
  rw_bytes?: number;
  volume_bytes?: number;
}

/** The size of a container's writable layer, from `inspect --size --format {{.SizeRw}}` ("<no value>" or "null" when the runtime does not know). */
export function parseSizeRw(raw: string): number | undefined {
  const text = raw.trim();
  return /^[0-9]+$/.test(text) ? Number(text) : undefined;
}

/** The bytes `du -sk` reports (its first number is in KiB). */
export function parseDuKib(raw: string): number | undefined {
  const match = /^\s*([0-9]+)\b/.exec(raw);
  return match ? Number(match[1]) * 1024 : undefined;
}

/**
 * The disk a space uses. Reading a layer's size walks it, so this is not part of every frame (see `spacesTop`). Apple's runtime keeps every container in
 * one store and has no per-container size to ask for: nothing is returned for it.
 */
export function captureTopDisk(runtime: RuntimeInfo, space: SpaceEntry): TopDisk | undefined {
  if (runtime.kind === "apple") return undefined;
  const disk: TopDisk = {};
  const rw = runtimeExec(runtime, ["inspect", "--size", "--format", "{{.SizeRw}}", space.container], 30_000);
  const rwBytes = rw.code === 0 ? parseSizeRw(rw.out) : undefined;
  if (rwBytes !== undefined) disk.rw_bytes = rwBytes;
  // The volume's directory on the host, or the host directory of a fleet space's work tree.
  let dir = space.work_dir;
  if (dir === undefined && space.volume) {
    const v = runtimeExec(runtime, ["volume", "inspect", "--format", "{{.Mountpoint}}", space.volume], 15_000);
    dir = v.code === 0 && v.out.trim().startsWith("/") ? v.out.trim() : undefined;
  }
  if (dir !== undefined) {
    const du = exec("du", ["-sk", dir], 20_000);
    const bytes = du.code === 0 ? parseDuKib(du.out) : undefined;
    if (bytes !== undefined) disk.volume_bytes = bytes;
  }
  return disk.rw_bytes === undefined && disk.volume_bytes === undefined ? undefined : disk;
}

/** One line for the disk of a space: "disk 12 MiB layer + 1.2 GiB work = 1.2 GiB". */
export function diskLine(disk: TopDisk | undefined): string {
  if (!disk) return dim("disk -");
  const parts: string[] = [];
  if (disk.rw_bytes !== undefined) parts.push(formatBytes(disk.rw_bytes) + " layer");
  if (disk.volume_bytes !== undefined) parts.push(formatBytes(disk.volume_bytes) + " work");
  return "disk " + parts.join(" + ") + (parts.length > 1 ? " = " + formatBytes((disk.rw_bytes ?? 0) + (disk.volume_bytes ?? 0)) : "");
}

function captureTopProcesses(runtime: RuntimeInfo, space: SpaceEntry): TopProcess[] {
  const ps = ["ps", "-eo", "pid,ppid,stat,pcpu,pmem,rss,args"];
  const r = runtime.kind === "apple"
    ? exec("container", ["exec", space.container, ...ps], 20_000)
    : runtimeExec(runtime, ["exec", space.container, ...ps], 20_000);
  return r.code === 0 ? parseTopProcesses(r.out) : [];
}

function topBar(stats: TopStats | undefined): string {
  if (!stats) return dim("no stats yet");
  const parts: string[] = [];
  parts.push("cpu " + (stats.cpu_percent === undefined ? dim("-") : stats.cpu_percent.toFixed(1) + "%"));
  if (stats.memory_used_bytes !== undefined) {
    const limit = stats.memory_limit_bytes ? " / " + formatBytes(stats.memory_limit_bytes) : "";
    const pct = stats.memory_percent === undefined ? "" : " (" + stats.memory_percent.toFixed(1) + "%)";
    parts.push("mem " + formatBytes(stats.memory_used_bytes) + limit + pct);
  }
  if (stats.net_rx_bytes !== undefined || stats.net_tx_bytes !== undefined) {
    parts.push("net \u2193 " + formatBytes(stats.net_rx_bytes ?? 0) + " \u2191 " + formatBytes(stats.net_tx_bytes ?? 0));
  }
  if (stats.block_read_bytes !== undefined || stats.block_write_bytes !== undefined) {
    parts.push("io " + formatBytes(stats.block_read_bytes ?? 0) + "/" + formatBytes(stats.block_write_bytes ?? 0));
  }
  if (stats.pids !== undefined) parts.push("pids " + stats.pids);
  return parts.join("   ");
}

function renderTopFrame(
  name: string,
  space: SpaceEntry,
  runtime: RuntimeInfo,
  stats: TopStats | undefined,
  processes: TopProcess[],
  limit: number,
  interval: number,
  clear: boolean,
  disk?: TopDisk,
): string {
  const width = Math.min(Math.max(process.stdout.columns ?? 100, 60), 200);
  const lines: string[] = [];
  lines.push(clear ? "\x1b[2J\x1b[H" : "");
  lines.push(bold("prime spaces top ") + space.id + "  [" + runtime.kind + "]  " + name);
  if (space.local_url) lines.push(dim(space.local_url) + "   cgroup " + (space.cgroup_mode ?? "-"));
  lines.push(topBar(stats));
  if (runtime.kind !== "apple") lines.push(diskLine(disk));
  lines.push("");
  lines.push(dim("  PID  PPID STAT   CPU%   MEM%      RSS COMMAND"));
  const rows = processes.slice(0, limit);
  for (const row of rows) {
    const prefix = " " + String(row.pid).padStart(5) + " " + String(row.ppid).padStart(5) + " " + row.stat.padEnd(4) +
      " " + row.cpu.toFixed(1).padStart(5) + " " + row.mem.toFixed(1).padStart(6) + " " + formatBytes(row.rss_kib * 1024).padStart(8) + " " ;
    const room = Math.max(10, width - prefix.length);
    const command = row.command.length > room ? row.command.slice(0, room - 1) + "\u2026" : row.command;
    lines.push(prefix + command);
  }
  if (rows.length === 0) lines.push(dim("  no process data (container may not expose ps)"));
  lines.push("");
  lines.push(dim("every " + interval + "s \u00b7 q to quit"));
  return lines.join("\n") + "\n";
}

export async function spacesTop(ctx: Ctx): Promise<void> {
  const name = requirePositional(ctx, "<name>", "prime spaces top <name>");
  const space = requireSpace(ctx.config, name);
  const runtime = await runtimeFor(space.runtime, bool(ctx.parsed, "allow-rootful"));
  const info = containerInfo(runtime, space.container);
  if (info.state !== "running") fail('space "' + name + '" is not running', "Start it with: prime spaces start " + name);
  const once = ctx.json || bool(ctx.parsed, "once") || !process.stdout.isTTY;
  const interval = Math.max(1, Math.round(num(ctx.parsed, "interval") ?? 2));
  const limit = Math.max(1, Math.round(num(ctx.parsed, "limit") ?? 15));
  let previous: { usec: number; at: number } | undefined;
  // The disk is read when top starts and then every 30 s: sizing a layer walks it.
  let disk: TopDisk | undefined;
  let diskAt = 0;
  const sampleDisk = () => {
    if (Date.now() - diskAt < 30_000 && diskAt !== 0) return disk;
    disk = captureTopDisk(runtime, space);
    diskAt = Date.now();
    return disk;
  };
  const sample = () => {
    const stats = captureTopStats(runtime, space);
    const processes = captureTopProcesses(runtime, space);
    const now = Date.now();
    if (stats?.cpu_usec !== undefined) {
      if (previous) {
        const seconds = (now - previous.at) / 1000;
        if (seconds > 0) stats.cpu_percent = Math.max(0, ((stats.cpu_usec - previous.usec) / 1e6 / seconds) * 100);
      }
      previous = { usec: stats.cpu_usec, at: now };
    }
    return { stats, processes, disk: sampleDisk() };
  };
  if (once) {
    let snapshot = sample();
    if (runtime.kind === "apple" && snapshot.stats && snapshot.stats.cpu_percent === undefined) {
      await Bun.sleep(700);
      snapshot = sample();
    }
    if (ctx.json) {
      printJson({
        name,
        device: space.id,
        runtime: runtime.kind,
        url: space.local_url,
        cpus: space.cpus,
        memory: space.memory,
        cgroup_mode: space.cgroup_mode ?? null,
        stats: snapshot.stats ?? null,
        disk: snapshot.disk ?? null,
        processes: snapshot.processes,
      });
      return;
    }
    process.stdout.write(renderTopFrame(name, space, runtime, snapshot.stats, snapshot.processes, limit, interval, false, snapshot.disk));
    return;
  }
  const tty = Boolean(process.stdout.isTTY);
  const stdin = process.stdin;
  let stopped = false;
  const onSignal = () => { stopped = true; };
  const onKey = (chunk: Buffer) => {
    if (chunk.includes(0x71) || chunk.includes(0x03)) stopped = true;
  };
  if (tty) process.stdout.write("\x1b[?1049h\x1b[?25l");
  try {
    if (tty && typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onKey);
    }
    process.on("SIGINT", onSignal);
    while (!stopped) {
      const snapshot = sample();
      process.stdout.write(renderTopFrame(name, space, runtime, snapshot.stats, snapshot.processes, limit, interval, true, snapshot.disk));
      await Bun.sleep(interval * 1000);
    }
  } finally {
    process.off("SIGINT", onSignal);
    if (tty) {
      stdin.off("data", onKey);
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\x1b[?25h\x1b[?1049l");
    }
  }
}
export const SPACE_COMMANDS = ["create", "start", "stop", "delete", "list", "show", "logs", "enter", "doctor", "top", "upgrade", "prune-images"] as const;

/** `prime spaces refresh-fleet`: what `prime update` runs in the build it has just installed (not listed in the help). */
export async function spacesRefreshFleet(ctx: Ctx, version: string): Promise<void> {
  await refreshFleetSpaceImages(ctx, version);
}
export type SpaceCommand = (typeof SPACE_COMMANDS)[number];

export function isSpaceCommand(value: string | undefined): value is SpaceCommand {
  return value !== undefined && (SPACE_COMMANDS as readonly string[]).includes(value);
}

export function parseSpaceMode(parsed: ParsedArgs): "persistent" | "ephemeral" {
  if (bool(parsed, "persistent")) return "persistent";
  if (bool(parsed, "ephemeral")) return "ephemeral";
  return "ephemeral";
}
