// `prime spaces upgrade`: every check is made before the container is removed, what the person consented to and what identifies the space
// (the callers file, the keys of its state directory) are kept, and the same command finishes a run that stopped half way.
// The runtimes are scripts in a directory of this test (a podman, a docker and an Apple `container` that keep their state in files and log what they were
// asked); nothing here runs a real container command or reads the real ~/.prime.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseArgs, type FlagSpec } from "../src/args.ts";
import { loadConfig, saveConfig, type Config, type SpaceEntry } from "../src/config.ts";
import type { Ctx } from "../src/context.ts";
import { usePrompts } from "../src/prompt.ts";
import { useScopeProbe } from "../src/space-runtime.ts";
import {
  APPLE_PERSISTENT_UPGRADE,
  ENTRYPOINT_VERSION,
  UpgradeError,
  dropUnlimitedContainer,
  entrypointScript,
  mayMakeContainerAgain,
  spaceNeedsRefresh,
  spacesUpgrade,
  upgradeWarning,
  volumeExists,
  type RuntimeInfo,
} from "../src/spaces.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const NEW = "1.2.3";
const NEW_IMAGE = "ghcr.io/tuanm/prime-space:" + NEW;
const OLD_IMAGE = "ghcr.io/tuanm/prime-space:1.0.0";
const FLAGS: FlagSpec[] = ["yes", "discard-work", "allow-rootful", "allow-no-limits"].map((name) => ({ name, type: "boolean", description: "" }));

// A runtime that keeps its state in $FAKE_DIR: containers/<name> (its status), volumes/<name>, and a log of every call. `rm` copies the config file as it is then.
const RUNTIME_SCRIPT = `#!/bin/sh
echo "$*" >> "$FAKE_DIR/log"
sub=""; name=""; prev=""; last=""
for a in "$@"; do
  case "$a" in -*) ;; *) [ -z "$sub" ] && sub="$a";; esac
  [ "$prev" = "--name" ] && name="$a"
  prev="$a"; last="$a"
done
case "$sub" in
  info) case "$*" in *SecurityOptions*) echo '["name=seccomp"]';; *) echo '{"host":{"security":{"rootless":true}}}';; esac;;
  image) [ -e "$FAKE_DIR/noimage" ] && exit 1; exit 0;;
  pull) [ -e "$FAKE_DIR/pullfail" ] && { echo "pull failed" >&2; exit 1; }; rm -f "$FAKE_DIR/noimage"; exit 0;;
  volume) case "$2" in exists|inspect) [ -e "$FAKE_DIR/volumes/$3" ];; create) mkdir -p "$FAKE_DIR/volumes"; touch "$FAKE_DIR/volumes/$3";; esac;;
  network) exit 0;;
  inspect) [ -e "$FAKE_DIR/containers/$last" ] || exit 1; cat "$FAKE_DIR/containers/$last";;
  rm) [ -e "$FAKE_DIR/rmfail" ] && exit 1; [ -e "$FAKE_DIR/config-at-rm" ] || cp "$FAKE_CONFIG" "$FAKE_DIR/config-at-rm" 2>/dev/null; rm -f "$FAKE_DIR/containers/$last";;
  stop) [ -e "$FAKE_DIR/containers/$last" ] && echo exited > "$FAKE_DIR/containers/$last"; exit 0;;
  start) [ -e "$FAKE_DIR/containers/$last" ] && echo running > "$FAKE_DIR/containers/$last"; exit 0;;
  run)
    if [ -e "$FAKE_DIR/limitsfail" ]; then case "$*" in *--cgroups=disabled*) ;; *) echo "Error: cgroup systemd unavailable" >&2; exit 126;; esac; fi
    [ -e "$FAKE_DIR/runfail" ] && { echo "Error: boom" >&2; exit 125; }
    mkdir -p "$FAKE_DIR/containers"; echo running > "$FAKE_DIR/containers/$name"; echo id;;
esac
`;

// Apple's `container`: the service is up and no container exists.
const APPLE_SCRIPT = `#!/bin/sh
echo "$*" >> "$FAKE_DIR/log"
case "$1" in list) echo '[]';; esac
exit 0
`;

interface World {
  dir: string;
  fake: string;
  configPath: string;
  config: Config;
  space: SpaceEntry;
  secretDir: string;
  said: string[];
  notes: string[];
  ready: ReturnType<typeof Bun.serve>;
  /** Run `prime spaces upgrade dev <argv>`. `fresh` reads the config from disk first, as another process would. */
  upgrade(argv?: string[], opts?: { fresh?: boolean; portFree?: boolean; applePersistent?: boolean }): Promise<void>;
  log(): string[];
  rms(): string[];
  runs(): string[];
  /** The config as it was on disk when the first `rm` ran. */
  configAtRm(): Config | undefined;
  identity(): Record<string, string>;
  onDisk(): Config;
  json(): Record<string, unknown>;
}

const worlds: World[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
const saved: Record<string, string | undefined> = {};
let restoreScope: (() => void) | undefined;

beforeEach(() => {
  for (const key of ["PATH", "HOME", "FAKE_DIR", "FAKE_CONFIG", "PRIME_SPACE_IMAGE"]) saved[key] = process.env[key];
  delete process.env.PRIME_SPACE_IMAGE;
  restoreScope = useScopeProbe({ platform: "darwin" });
});
afterEach(() => {
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  restoreScope?.();
  usePrompts({ interactive: () => false });
  for (const s of servers.splice(0)) s.stop(true);
  for (const w of worlds.splice(0)) rmSync(w.dir, { recursive: true, force: true });
});

function walk(dir: string, base: string, into: Record<string, string>): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, base + name + "/", into);
    else if (!["token", "gateway-token", "vault.json"].includes(name)) into[base + name] = readFileSync(path, "utf8");
  }
}

interface WorldOptions {
  space?: Partial<SpaceEntry>;
  /** The container is `running` (default), `exited`, or absent. */
  container?: "running" | "exited" | "none";
  volume?: boolean;
  runtime?: "podman" | "docker" | "apple";
  crun?: boolean;
  gateway?: { probe?: number; probeDetail?: string; register?: number };
}

function world(opts: WorldOptions = {}): World & { gateway: string; registered: number } {
  const dir = mkdtempSync(join(tmpdir(), "prime-upgrade-"));
  const fake = join(dir, "fake");
  const bin = join(dir, "bin");
  mkdirSync(join(fake, "containers"), { recursive: true });
  mkdirSync(join(fake, "volumes"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const name of ["podman", "docker"]) writeFileSync(join(bin, name), RUNTIME_SCRIPT, { mode: 0o755 });
  writeFileSync(join(bin, "container"), APPLE_SCRIPT, { mode: 0o755 });
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  if (opts.crun) writeFileSync(join(bin, "crun"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const f of ["podman", "docker", "container", "systemctl", "crun"]) if (existsSync(join(bin, f))) chmodSync(join(bin, f), 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  const configPath = join(dir, "prime", "config.yaml");
  process.env.HOME = home;
  process.env.FAKE_DIR = fake;
  process.env.FAKE_CONFIG = configPath;
  process.env.PATH = bin + ":" + (saved.PATH ?? "");

  // The space's tool server answers a ping, so a start finds it ready.
  const ready = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ jsonrpc: "2.0", id: 1, result: {} }) });
  servers.push(ready);
  // A gateway: the probe answers as told for the old device and `online` for any other; registration answers as told.
  const gw = { registered: 0 };
  const gwOpts = opts.gateway ?? {};
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/devices/anonymous") {
        gw.registered++;
        const status = gwOpts.register ?? 201;
        return status === 201 ? Response.json({ deviceId: "anon-new", token: "rt-new" }, { status }) : Response.json({ error: "rate limit" }, { status });
      }
      if (url.pathname.startsWith("/device/")) {
        const id = decodeURIComponent(url.pathname.slice("/device/".length));
        const status = id === "anon-old" ? (gwOpts.probe ?? 200) : 200;
        return Response.json(gwOpts.probeDetail && id === "anon-old" ? { error: gwOpts.probeDetail } : {}, { status });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(gateway);
  const gatewayUrl = "http://127.0.0.1:" + gateway.port;

  const container = "prime-space-aaaa1111";
  const secretDir = join(dir, "prime", "spaces", container);
  mkdirSync(secretDir, { recursive: true });
  mkdirSync(join(secretDir + ".state", "caller-auth"), { recursive: true });
  writeFileSync(join(secretDir, "callers.json"), '{"callers":[{"label":"host","pub":"HOST-PUB"}]}');
  writeFileSync(join(secretDir + ".state", "caller-auth", "device-ed25519.pem"), "DEVICE-KEY\n");
  writeFileSync(join(secretDir + ".state", "caller-auth", "push-x25519.pem"), "PUSH-KEY\n");
  writeFileSync(join(secretDir + ".state", "caller-auth", "retired-nonces.json"), '["n1","n2"]');
  writeFileSync(join(secretDir + ".state", "activity.jsonl"), '{"op":"call"}\n');
  const kind = opts.runtime ?? "podman";
  const space: SpaceEntry = {
    id: "space-aaaa1111",
    runtime: kind,
    image: OLD_IMAGE,
    mode: "persistent",
    container,
    volume: container + "-work",
    network: container + "-net",
    token: "local-token",
    port: ready.port,
    cpus: 2,
    memory: "4g",
    cgroup_mode: "systemd",
    secret_dir: secretDir,
    entrypoint: 4,
    ...opts.space,
  };
  if (space.expose) {
    space.gateway = gatewayUrl;
    space.gateway_device = "anon-old";
    space.remote_token = "rt-old";
  }
  const config: Config = { defaults: {}, devices: {}, spaces: { dev: space }, codeMcp: {} };
  if (space.expose) config.devices["anon-old"] = { gateway: gatewayUrl, token: "rt-old", anonymous: true, space: "dev" } as never;
  saveConfig(configPath, config);
  if (opts.container !== "none") writeFileSync(join(fake, "containers", container), (opts.container ?? "running") + "\n");
  if (space.volume && opts.volume !== false) writeFileSync(join(fake, "volumes", space.volume), "");

  const w = {
    dir,
    fake,
    configPath,
    config: loadConfig(configPath),
    get space() {
      return this.config.spaces.dev!;
    },
    secretDir,
    said: [] as string[],
    notes: [] as string[],
    ready,
    gateway: gatewayUrl,
    get registered() {
      return gw.registered;
    },
    async upgrade(argv: string[] = ["--yes"], o: { fresh?: boolean; portFree?: boolean; applePersistent?: boolean } = {}) {
      if (o.fresh) this.config = loadConfig(configPath);
      const parsed = parseArgs(["spaces", "upgrade", "dev", ...argv], FLAGS);
      const ctx = {
        parsed,
        config: this.config,
        configPath,
        json: argv.includes("--json"),
        quiet: false,
        verbose: false,
        color: false,
        out: (l: string) => void this.said.push(l),
        note: (l: string) => void this.notes.push(l),
      } as unknown as Ctx;
      const chunks: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((t: string) => (chunks.push(String(t)), true)) as typeof process.stdout.write;
      try {
        await spacesUpgrade(ctx, NEW, { ...(o.portFree === undefined ? {} : { portFree: async () => o.portFree! }), ...(o.applePersistent === undefined ? {} : { applePersistent: o.applePersistent }) });
      } finally {
        process.stdout.write = write;
        this.printed = chunks.join("");
      }
    },
    printed: "",
    log: () => (existsSync(join(fake, "log")) ? readFileSync(join(fake, "log"), "utf8").split("\n").filter(Boolean) : []),
    rms() {
      return this.log().filter((l) => /(^| )rm -f /.test(l));
    },
    runs() {
      return this.log().filter((l) => /(^| )run (--cgroups=disabled )?-d /.test(l));
    },
    configAtRm: () => (existsSync(join(fake, "config-at-rm")) ? loadConfig(join(fake, "config-at-rm")) : undefined),
    identity() {
      const out: Record<string, string> = {};
      walk(secretDir, "secret/", out);
      walk(secretDir + ".state", "state/", out);
      return out;
    },
    onDisk: () => loadConfig(configPath),
    json() {
      return JSON.parse(this.printed) as Record<string, unknown>;
    },
  };
  worlds.push(w as unknown as World);
  return w as unknown as World & { gateway: string; registered: number };
}

const plain = (lines: string[]): string => lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");

async function refusal(w: World, argv: string[], code: UpgradeError["code"], opts?: Parameters<World["upgrade"]>[1]): Promise<UpgradeError> {
  const err = await w.upgrade(argv, opts).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(UpgradeError);
  expect((err as UpgradeError).code).toBe(code);
  return err as UpgradeError;
}

describe.skipIf(process.platform === "win32")("what is refused or fails before anything is removed", () => {
  /** Nothing was removed, saved or changed: no `rm`, the config file and the secret and state directories as they were. */
  function untouched(w: World, before: { config: string; identity: Record<string, string> }): void {
    expect(w.rms()).toEqual([]);
    expect(w.runs()).toEqual([]);
    expect(readFileSync(w.configPath, "utf8")).toBe(before.config);
    expect(w.identity()).toEqual(before.identity);
    expect(w.onDisk().spaces.dev!.image).toBe(OLD_IMAGE);
  }
  const snapshot = (w: World) => ({ config: readFileSync(w.configPath, "utf8"), identity: w.identity() });

  test("an unknown space, and a space of a fleet", async () => {
    const w = world({ space: { fleet: "acme", mode: "ephemeral" } });
    const before = snapshot(w);
    const parsed = parseArgs(["spaces", "upgrade", "nope", "--yes"], FLAGS);
    await expect(spacesUpgrade({ parsed, config: w.config, configPath: w.configPath, json: false, quiet: true, out() {}, note() {} } as unknown as Ctx, NEW)).rejects.toThrow(/no space named "nope"/);
    const err = await refusal(w, ["--yes"], "fleet-space");
    expect(err.hint).toContain("prime update");
    untouched(w, before);
  });

  test("an ephemeral space whose container is stopped still holds its work: refused without --discard-work; one with no container is not", async () => {
    const w = world({ container: "exited", space: { mode: "ephemeral", volume: undefined } });
    const before = snapshot(w);
    const err = await refusal(w, ["--yes"], "running-ephemeral", { portFree: true });
    expect(err.message).toContain("still holds its work");
    await refusal(w, ["--yes", "--json"], "running-ephemeral", { portFree: true });
    untouched(w, before);
    const gone = world({ container: "none", space: { mode: "ephemeral", volume: undefined } });
    await gone.upgrade(["--yes"], { portFree: true });
    expect(gone.runs()).toHaveLength(1);
  });

  test("a persistent entry that names no volume is refused as volume-missing", async () => {
    const w = world({ space: { volume: undefined } });
    const before = snapshot(w);
    await refusal(w, ["--yes"], "volume-missing");
    untouched(w, before);
  });

  test("a container that will not be removed: remove-failed, no run, the old image still recorded, the identity kept", async () => {
    const w = world();
    writeFileSync(join(w.fake, "rmfail"), "");
    const before = w.identity();
    await refusal(w, ["--yes"], "remove-failed");
    expect(w.rms().length).toBeGreaterThan(0);
    expect(w.runs()).toEqual([]);
    expect(w.onDisk().spaces.dev!.image).toBe(OLD_IMAGE);
    expect(w.identity()).toEqual(before);
    expect(readFileSync(join(w.fake, "containers", w.space.container), "utf8").trim()).toBe("running");
  });

  test("the code of a refusal reaches --json (`jsonFields`)", async () => {
    const w = world({ container: "exited" });
    const err = await refusal(w, ["--yes", "--json"], "port-busy");
    expect((err as unknown as { jsonFields: unknown }).jsonFields).toEqual({ code: "port-busy" });
  });

  test("an ephemeral space that is running, without --discard-work", async () => {
    const w = world({ space: { mode: "ephemeral", volume: undefined } });
    const before = snapshot(w);
    const err = await refusal(w, ["--yes"], "running-ephemeral");
    expect(err.hint).toContain("--discard-work");
    untouched(w, before);
  });

  test("a persistent space on Apple's runtime when the volume gate has not passed; an ephemeral one is not held by it", async () => {
    const w = world({ runtime: "apple", space: { port: undefined } });
    const before = snapshot(w);
    await refusal(w, ["--yes"], "apple-persistent", { applePersistent: false });
    untouched(w, before);
    // an ephemeral space has no volume to lose: the gate is not asked (it fails later here, for want of an Apple container, but not as `apple-persistent`)
    const e = world({ runtime: "apple", container: "none", space: { port: undefined, mode: "ephemeral", volume: undefined } });
    const err = await e.upgrade(["--yes"], { applePersistent: false }).catch((x: unknown) => x);
    expect((err as UpgradeError | undefined)?.code).not.toBe("apple-persistent");
  });

  test("as shipped, a persistent space on Apple's runtime is refused an upgrade until its volume is known to survive", async () => {
    expect(APPLE_PERSISTENT_UPGRADE).toBe(false);
    const w = world({ runtime: "apple", space: { port: undefined } });
    const before = snapshot(w);
    await refusal(w, ["--yes"], "apple-persistent");
    untouched(w, before);
  });

  test("the image cannot be had: image-unavailable, nothing removed", async () => {
    const w = world();
    writeFileSync(join(w.fake, "noimage"), "");
    writeFileSync(join(w.fake, "pullfail"), "");
    const before = snapshot(w);
    const err = await refusal(w, ["--yes"], "image-unavailable");
    expect(err.message).toContain("image-unavailable");
    untouched(w, before);
  });

  test("the volume of a persistent space is gone: volume-missing, nothing removed (a run would make an empty /root/work)", async () => {
    const w = world({ volume: false });
    const before = snapshot(w);
    const err = await refusal(w, ["--yes"], "volume-missing");
    expect(err.message).toContain("volume-missing");
    untouched(w, before);
  });

  test("the gateway disabled the anonymous device, or locked it: refused, nothing removed", async () => {
    const disabled = world({ space: { expose: true }, gateway: { probe: 403 } });
    const before = snapshot(disabled);
    await refusal(disabled, ["--yes"], "exposure-disabled");
    untouched(disabled, before);
    const locked = world({ space: { expose: true }, gateway: { probe: 429, probeDetail: "too many failed attempts" } });
    const before2 = snapshot(locked);
    await refusal(locked, ["--yes"], "exposure-locked");
    untouched(locked, before2);
  });

  test("the port of a space that is not running is in use: port-busy, nothing removed", async () => {
    // the test's own server holds the port, and no stand-in is given: the real check looks at it
    const w = world({ container: "exited" });
    const before = snapshot(w);
    const err = await refusal(w, ["--yes"], "port-busy");
    expect(err.message).toContain("127.0.0.1:" + w.space.port);
    untouched(w, before);
  });

  test("consent that a flag would add is not saved by a run that stops at a check", async () => {
    const w = world({ container: "exited" });
    const before = snapshot(w);
    await refusal(w, ["--yes", "--allow-no-limits", "--allow-rootful"], "port-busy");
    untouched(w, before);
    expect(w.onDisk().spaces.dev!.allow_no_limits).toBeUndefined();
    expect(w.onDisk().spaces.dev!.allow_rootful).toBeUndefined();
  });

  test("without a terminal it needs --yes; a terminal that says no cancels; neither changes anything", async () => {
    const w = world();
    const before = snapshot(w);
    // no terminal: nothing is asked (a stub that would say yes proves the guard, not a timeout)
    let asks = 0;
    usePrompts({ interactive: () => false, yesNo: async () => (asks++, true) });
    await refusal(w, [], "needs-yes");
    expect(asks).toBe(0);
    untouched(w, before);
    let asked = "";
    usePrompts({ interactive: () => true, yesNo: async (q: string) => ((asked = q), false) });
    await refusal(w, [], "cancelled");
    expect(asked).toContain("dev");
    untouched(w, before);
  });

  test("a rejected anonymous id whose new device cannot be registered (429): refused, no rm, the old entry unchanged", async () => {
    const w = world({ space: { expose: true }, gateway: { probe: 401, register: 429 } });
    const before = snapshot(w);
    const err = await refusal(w, ["--yes", "--allow-no-limits"], "device-registration-failed");
    expect(err.hint).toContain("Nothing was changed");
    expect(w.registered).toBe(1);
    untouched(w, before);
    const entry = w.onDisk();
    expect(entry.spaces.dev!.gateway_device).toBe("anon-old");
    expect(entry.spaces.dev!.remote_token).toBe("rt-old");
    expect(Object.keys(entry.devices)).toEqual(["anon-old"]);
    expect(entry.spaces.dev!.allow_no_limits).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("an upgrade", () => {
  test("a persistent space keeps its volume, port, mounts and secret and state directories byte for byte, and ends running on the new image", async () => {
    const w = world();
    const before = w.identity();
    expect(Object.keys(before).sort()).toEqual(["secret/callers.json", "state/activity.jsonl", "state/caller-auth/device-ed25519.pem", "state/caller-auth/push-x25519.pem", "state/caller-auth/retired-nonces.json"]);
    await w.upgrade(["--yes"]);
    expect(w.identity()).toEqual(before);
    expect(w.rms().length).toBeGreaterThanOrEqual(1);
    const run = w.runs();
    expect(run).toHaveLength(1);
    const c = w.space.container;
    expect(run[0]).toContain("--name " + c);
    expect(run[0]).toContain("-v " + c + "-work:/root/work");
    expect(run[0]).toContain("--publish 127.0.0.1:" + w.space.port + ":7777");
    expect(run[0]).toContain("-v " + w.secretDir + ":/run/prime:ro");
    expect(run[0]).toContain("-v " + w.secretDir + ".state:/run/prime-state");
    expect(run[0]).toContain("--network " + c + "-net");
    expect(run[0]).toContain("--cpus 2 --memory 4g");
    expect(run[0]).toContain(NEW_IMAGE);
    expect(run[0]).toContain("prime.entrypoint=" + ENTRYPOINT_VERSION);
    const saved = w.onDisk().spaces.dev!;
    expect(saved.image).toBe(NEW_IMAGE);
    expect(saved.entrypoint).toBe(ENTRYPOINT_VERSION);
    expect(saved.token).toBe("local-token");
    expect(saved.volume).toBe(c + "-work");
    expect(saved.local_url).toBe("http://127.0.0.1:" + w.space.port);
    expect(readFileSync(join(w.fake, "containers", c), "utf8").trim()).toBe("running");
    // the secret the container read is wiped again, the callers file and keys are not
    expect(existsSync(join(w.secretDir, "token"))).toBe(false);
    const said = plain(w.said);
    expect(said).toContain("upgraded space dev: 1.0.0 \u2192 " + NEW + " (work kept: volume " + c + "-work)");
    expect(w.said.some((l) => l.includes("started space"))).toBe(false);
  });

  test("the warning says what is lost and what is kept, before the container goes", async () => {
    const w = world();
    await w.upgrade(["--yes"]);
    const warned = plain(w.notes);
    expect(warned).toContain("anything outside /root/work (installed packages, files in /root, running jobs) is lost");
    expect(warned).toContain("/root/work is kept (volume " + w.space.volume + ")");
    expect(upgradeWarning("dev", { mode: "ephemeral" })).toContain("/root/work is discarded too");
  });

  test("a space with consent to run without limits keeps it, and the identity, whatever the flags say", async () => {
    const w = world({ crun: true, space: { allow_no_limits: true } });
    writeFileSync(join(w.fake, "limitsfail"), "");
    const before = w.identity();
    await w.upgrade(["--yes"]);
    expect(w.identity()).toEqual(before);
    const saved = w.onDisk().spaces.dev!;
    expect(saved.allow_no_limits).toBe(true);
    expect(saved.cgroup_mode).toBe("disabled");
    expect(w.runs().some((l) => l.includes("--cgroups=disabled"))).toBe(true);
  });

  test("a space with consent to a rootful runtime keeps it: the runtime is the one the person allowed, and the dirs are untouched", async () => {
    const w = world({ runtime: "docker", space: { allow_rootful: true } });
    const before = w.identity();
    await w.upgrade(["--yes"]);
    expect(w.identity()).toEqual(before);
    expect(w.onDisk().spaces.dev!.allow_rootful).toBe(true);
    expect(w.runs()).toHaveLength(1);
    // without the recorded consent, and with no flag, the same rootful docker is refused before anything is removed
    // (on macOS docker is taken as rootless, so there is nothing to refuse there)
    if (process.platform !== "darwin") {
      const other = world({ runtime: "docker" });
      await expect(other.upgrade(["--yes"])).rejects.toThrow(/not available rootless/);
      expect(other.rms()).toEqual([]);
    }
  });

  test("consent that a flag adds is on disk before the container is removed (and stays)", async () => {
    const w = world({ runtime: "docker", crun: false });
    await w.upgrade(["--yes", "--allow-rootful", "--allow-no-limits"]);
    const atRm = w.configAtRm()!.spaces.dev!;
    expect(atRm.allow_rootful).toBe(true);
    expect(atRm.allow_no_limits).toBe(true);
    // the image is not recorded until the container is gone
    expect(atRm.image).toBe(OLD_IMAGE);
    const after = w.onDisk().spaces.dev!;
    expect(after.allow_rootful).toBe(true);
    expect(after.allow_no_limits).toBe(true);
    expect(after.image).toBe(NEW_IMAGE);
  });

  test("a flag never takes recorded consent away", async () => {
    const w = world({ space: { allow_no_limits: true } });
    await w.upgrade(["--yes"]);
    expect(w.onDisk().spaces.dev!.allow_no_limits).toBe(true);
  });

  test("limits cannot be enforced: the run fails with the container gone and everything else kept; `upgrade --allow-no-limits` then finishes it", async () => {
    const w = world({ crun: true });
    writeFileSync(join(w.fake, "limitsfail"), "");
    const before = w.identity();
    // 1. no consent: the container is made without limits by nobody's leave, so it fails
    const err = await w.upgrade(["--yes"]).then(
      () => undefined,
      (e: unknown) => e as Error & { hint?: string },
    );
    expect(err?.message).toContain("cannot start the space container");
    expect(err?.hint).toContain("prime spaces upgrade dev");
    expect(err?.hint).toContain("--allow-no-limits");
    expect(existsSync(join(w.fake, "containers", w.space.container))).toBe(false);
    expect(w.identity()).toEqual(before);
    expect(w.onDisk().spaces.dev!.volume).toBe(w.space.volume);
    expect(existsSync(join(w.fake, "volumes", w.space.volume!))).toBe(true);
    // 2. the same command with the flag, in a new process (the config is read from disk), finishes it
    await w.upgrade(["--yes", "--allow-no-limits"], { fresh: true, portFree: true });
    expect(readFileSync(join(w.fake, "containers", w.space.container), "utf8").trim()).toBe("running");
    const saved = w.onDisk().spaces.dev!;
    expect(saved.allow_no_limits).toBe(true);
    expect(saved.image).toBe(NEW_IMAGE);
    expect(saved.entrypoint).toBe(ENTRYPOINT_VERSION);
    expect(w.identity()).toEqual(before);
    expect(w.runs().at(-1)).toContain("-v " + w.space.volume + ":/root/work");
  });

  test("a rejected anonymous id: the new device is registered and saved before the container is removed, and reported", async () => {
    const w = world({ space: { expose: true }, gateway: { probe: 401 } });
    const before = w.identity();
    await w.upgrade(["--yes", "--json"]);
    expect(w.registered).toBe(1);
    const atRm = w.configAtRm()!;
    expect(atRm.spaces.dev!.gateway_device).toBe("anon-new");
    expect(atRm.spaces.dev!.remote_token).toBe("rt-new");
    expect(Object.keys(atRm.devices)).toContain("anon-new");
    expect(Object.keys(atRm.devices)).not.toContain("anon-old");
    expect(w.identity()).toEqual(before);
    const out = w.json();
    expect(out).toEqual({ upgraded: true, name: "dev", from: OLD_IMAGE, to: NEW_IMAGE, mode: "persistent", work_kept: true, device: "anon-new", device_changed: true });
    expect(w.said).toEqual([]);
  });

  test("a valid anonymous id is kept, and the output says so", async () => {
    const w = world({ space: { expose: true }, gateway: { probe: 200 } });
    await w.upgrade(["--yes", "--json"]);
    expect(w.registered).toBe(0);
    expect(w.json()).toMatchObject({ upgraded: true, device: "anon-old", device_changed: false });
    expect(w.onDisk().spaces.dev!.gateway_device).toBe("anon-old");
  });

  test("the text output names the new id and tells callers to pin again", async () => {
    const w = world({ space: { expose: true }, gateway: { probe: 401 } });
    await w.upgrade(["--yes"]);
    const said = plain(w.said);
    expect(said).toContain("the old anonymous id anon-old expired; registered anon-new: callers must connect to it and pin again");
  });

  test("a space that is on the image already is left alone", async () => {
    const w = world({ space: { image: NEW_IMAGE, entrypoint: ENTRYPOINT_VERSION } });
    await w.upgrade(["--yes", "--json"]);
    expect(w.rms()).toEqual([]);
    expect(w.json()).toMatchObject({ upgraded: false, to: NEW_IMAGE });
    const text = world({ space: { image: NEW_IMAGE, entrypoint: ENTRYPOINT_VERSION } });
    await text.upgrade(["--yes"]);
    expect(plain(text.said)).toContain("already on " + NEW);
  });

  test("an old entrypoint on a pinned image is upgraded all the same", async () => {
    const w = world({ space: { image: NEW_IMAGE, entrypoint: 4 } });
    await w.upgrade(["--yes"]);
    expect(w.rms().length).toBeGreaterThan(0);
    expect(w.onDisk().spaces.dev!.entrypoint).toBe(ENTRYPOINT_VERSION);
  });

  test("a persistent space whose container is gone is made again, with its volume (the hint of a plain start names this command)", async () => {
    const w = world({ container: "none", space: { image: NEW_IMAGE, entrypoint: ENTRYPOINT_VERSION } });
    await w.upgrade(["--yes"], { portFree: true });
    expect(w.rms()).toEqual([]);
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0]).toContain("-v " + w.space.volume + ":/root/work");
    // and a plain start does not: it points here
    expect(mayMakeContainerAgain({ mode: "persistent", fleet: undefined }, true)).toBe(false);
    expect(mayMakeContainerAgain({ mode: "persistent", fleet: undefined }, true, true)).toBe(true);
    expect(mayMakeContainerAgain({ mode: "persistent", fleet: undefined }, false, true)).toBe(true);
    const src = readFileSync(new URL("../src/spaces.ts", import.meta.url), "utf8");
    expect(src).toContain("'prime spaces upgrade \" + name + \"' makes the container again");
  });

  test("a persistent space that is stopped is upgraded once its port is free", async () => {
    const w = world({ container: "exited" });
    await w.upgrade(["--yes"], { portFree: true });
    expect(w.rms().length).toBeGreaterThan(0);
    expect(w.runs()).toHaveLength(1);
    expect(readFileSync(join(w.fake, "containers", w.space.container), "utf8").trim()).toBe("running");
  });

  test("an ephemeral space that is running needs --discard-work, and is then made again with no volume", async () => {
    const w = world({ space: { mode: "ephemeral", volume: undefined } });
    await w.upgrade(["--yes", "--discard-work"]);
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0]).not.toContain(":/root/work");
    expect(plain(w.notes)).toContain("/root/work is discarded too");
    expect(plain(w.said)).toContain("(work discarded)");
  });

  test("a run that stopped after the container was removed is finished by the same command, from the config on disk", async () => {
    const w = world();
    writeFileSync(join(w.fake, "runfail"), "");
    const failed = (await w.upgrade(["--yes"]).then(() => undefined, (e: unknown) => e)) as Error & { hint?: string };
    expect(failed.message).toContain("cannot start the space container");
    // a failure that is not about limits does not suggest accepting none
    expect(failed.hint).toContain("prime spaces upgrade dev");
    expect(failed.hint).not.toContain("--allow-no-limits");
    expect(existsSync(join(w.fake, "containers", w.space.container))).toBe(false);
    rmSync(join(w.fake, "runfail"));
    await w.upgrade(["--yes"], { fresh: true, portFree: true });
    expect(readFileSync(join(w.fake, "containers", w.space.container), "utf8").trim()).toBe("running");
    expect(w.onDisk().spaces.dev!.entrypoint).toBe(ENTRYPOINT_VERSION);
  });

  test("a terminal is asked and the answer decides; --json asks nothing", async () => {
    const w = world();
    const asked: string[] = [];
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), true) });
    await w.upgrade([]);
    expect(asked).toHaveLength(1);
    expect(w.runs()).toHaveLength(1);
    const j = world();
    usePrompts({ interactive: () => true, yesNo: async (q: string) => (asked.push(q), false) });
    await j.upgrade(["--json"]);
    expect(asked).toHaveLength(1);
    expect(j.runs()).toHaveLength(1);
  });
});

describe("what the upgrade is made of", () => {
  test.skipIf(process.platform === "win32")("the cgroup branch of a start keeps the secret and state directories on an upgrade, and removes them otherwise", () => {
    for (const upgrade of [true, false]) {
      const w = world();
      const runtime: RuntimeInfo = { kind: "podman", bin: "podman" };
      const before = w.identity();
      let message = "";
      let hint = "";
      writeFileSync(join(w.secretDir, "token"), "t");
      try {
        dropUnlimitedContainer(runtime, w.space, "dev", upgrade);
      } catch (err) {
        message = (err as Error).message;
        hint = (err as { hint?: string }).hint ?? "";
      }
      expect(message).toContain("cannot enforce the cpu/memory limits");
      expect(w.rms()).toEqual(["rm -f " + w.space.container]);
      if (upgrade) {
        expect(existsSync(join(w.secretDir, "token"))).toBe(false);
        expect(w.identity()).toEqual(before);
        expect(hint).toContain("--allow-no-limits to `prime spaces upgrade dev`");
      } else {
        expect(existsSync(w.secretDir)).toBe(false);
        expect(existsSync(w.secretDir + ".state")).toBe(false);
      }
    }
  });

  test("nothing on the upgrade path deletes the secret directory of a space", () => {
    const src = readFileSync(new URL("../src/spaces.ts", import.meta.url), "utf8");
    const start = src.indexOf("export async function spacesUpgrade");
    const end = src.indexOf("/** Whether a start has to bring the fleet agent up");
    const body = src.slice(start, end);
    expect(body.length).toBeGreaterThan(1000);
    expect(body).not.toContain("removeSecret");
    expect(body).not.toContain("rmSync");
  });

  test.skipIf(process.platform === "win32")("volumeExists asks each runtime in its own words", () => {
    const w = world();
    for (const [kind, words] of [
      ["podman", "volume exists"],
      ["docker", "volume inspect"],
      ["apple", "volume inspect"],
    ] as const) {
      const bin = join(w.dir, "bin", kind === "apple" ? "rt-apple" : kind);
      if (kind === "apple") writeFileSync(bin, RUNTIME_SCRIPT, { mode: 0o755 });
      writeFileSync(join(w.fake, "volumes", "v-" + kind), "");
      expect(volumeExists({ kind, bin }, "v-" + kind)).toBe(true);
      expect(volumeExists({ kind, bin }, "nope-" + kind)).toBe(false);
      expect(w.log().some((l) => l === words + " v-" + kind)).toBe(true);
    }
  });

  test("the entrypoint probe passes --push-root /root/work to an image that lists it, for a space outside a fleet only; the version is 6", () => {
    expect(ENTRYPOINT_VERSION).toBe(6);
    const base = { id: "i", runtime: "podman", image: "x", mode: "persistent", container: "c", token: "t" } as unknown as SpaceEntry;
    const plainScript = entrypointScript(base, "dev");
    expect(plainScript).toContain(`case "$help" in *'--push-root <dir>'*) set -- "$@" --push-root /root/work;; esac;`);
    const exposed = entrypointScript({ ...base, expose: true, gateway: "https://gw.example", gateway_device: "d" }, "dev");
    expect(exposed).toContain("--push-root /root/work");
    const fleet = entrypointScript({ ...base, fleet: "acme", gateway: "https://gw.example", gateway_device: "d" }, "dev");
    expect(fleet).not.toContain("--push-root");
    expect(fleet).toContain("--push-in");
  });

  test("a space made with entrypoint 4 needs a refresh under 5, even on a pinned image", () => {
    const s = { image: "img", entrypoint: 4 } as SpaceEntry;
    expect(spaceNeedsRefresh(s, "img")).toBe(true);
    expect(spaceNeedsRefresh({ ...s, entrypoint: ENTRYPOINT_VERSION }, "img")).toBe(false);
  });
});
