// Persistent configuration: ~/.prime/config.yaml
//
// Shape (everything optional except `devices`):
//
//   defaults:
//     gateway: "https://prime.tuanm.workers.dev"
//     gateway_token: "gw-..."
//     token: "dev-..."
//     timeout_ms: 300000
//   devices:
//     my-device:
//       gateway: "https://other.example.dev"   # optional per-device override
//       gateway_token: "gw-..."
//       token: "dev-..."
//       connected_at: "2026-01-01T00:00:00.000Z"
//     anon-0123456789abcdef:                 # created by 'prime connect'
//       gateway: "https://prime.tuanm.workers.dev"
//       token: "A1B2C3"                       # the anonymous device code
//       anonymous: true
//   code-mcp:                                # options for 'prime code-mcp' and
//     port: "7777"                           # 'prime service install' - code-mcp's
//     bind: "127.0.0.1"                      # own flags, without the dashes
//     id: "demo"
//     token: "demo"
//     enable-memory: true
//
// The file holds secrets, so it is created 0600 inside a 0700 directory, and
// writes are atomic (temp file + rename) so a crash cannot truncate it.

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { withDirLockSync } from "./dir-lock.ts";
import { CliError } from "./errors.ts";

export interface DeviceEntry {
  gateway?: string;
  gateway_token?: string;
  token?: string;
  connected_at?: string;
  note?: string;
  /** Created by 'prime connect' via POST /api/devices/anonymous (reused per gateway). */
  anonymous?: boolean;
  /** A local MCP endpoint (a space) instead of a gateway tunnel. */
  local_url?: string;
  /** The space this local device belongs to. */
  space?: string;
  /** The fleet this device is a member of, when it is a fleet's identity. */
  fleet?: string;
  /** Which fleet of that name the identity joined (the gateway's incarnation of it): a fleet made again under the name is another one. */
  fleet_incarnation?: string;
  /** This identity was found to have no place in its fleet (the fleet was deleted, or the device removed): it is not reused for a fleet, and a rejoin makes a new one. A mark only: nothing is deleted for it, and a fleet that later says the device is in it after all (and is the incarnation it joined) takes the mark off. */
  fleet_stale?: boolean;
  /**
   * A new code the device has proposed to the gateway (`prime devices rotate-code`) and not yet been told
   * it has. Kept so that a call that was cut off can be repeated with the same code; it becomes `token`
   * when the gateway confirms.
   */
  pending_token?: string;
  /** The id is a fleet, reached with the fleet's own token (the call is signed for the fleet, not for a device). */
  fleet_token?: boolean;
}

export interface Defaults {
  gateway?: string;
  gateway_token?: string;
  /** The gateway's FLEET_OPERATOR_TOKEN: the credential of whoever runs the fleets. Not the gateway token, which every client holds. */
  fleet_operator_token?: string;
  token?: string;
  timeout_ms?: number;
  /** false: a machine that joins a fleet is not given the fleet agent as a login service by itself (`prime fleets agent install` still does). */
  fleet_agent_service?: boolean;
}

/** code-mcp's own options (flag names without "--"); see code-mcp-options.ts. */
export type CodeMcpSection = Record<string, string | boolean>;

/** A local codespace: a rootless container running this machine's device buddy. */
export interface SpaceEntry {
  /** Device id the space answers as (also its container label). */
  id: string;
  runtime: string;
  image: string;
  /** The image variant the space was made with (full or slim); absent on a space made before variants, which is a full one. */
  variant?: "full" | "slim";
  mode: "persistent" | "ephemeral";
  container: string;
  volume?: string;
  network?: string;
  token: string;
  /** Host loopback port (podman/docker); 7777 inside an Apple space. */
  port?: number;
  cpus?: number;
  memory?: string;
  offline?: boolean;
  /** How the container manager applied limits: systemd, cgroupfs, or disabled. */
  cgroup_mode?: "systemd" | "cgroupfs" | "disabled";
  /** Host directory (0700) holding the token file mounted read-only. */
  secret_dir?: string;
  /** The entrypoint version the container was made with (see ENTRYPOINT_VERSION in spaces.ts). */
  entrypoint?: number;
  /** The person started this space with --allow-rootful / --allow-no-limits: a start that is not theirs (a refresh by `prime update`) does the same. */
  allow_rootful?: boolean;
  allow_no_limits?: boolean;
  /** Companies whose values/secrets/codes this space may use. */
  vaults?: string[];
  /** Optional subset of categories: value, secret, code (default: all). */
  vault_kinds?: Array<"value" | "secret" | "code">;
  /** Trusted spaces may receive secrets/codes; untrusted ones only values. */
  trusted?: boolean;
  /** Host broker capability token while the space is running. */
  broker_token?: string;
  /** Broker HTTP URL the space's run tool uses. */
  broker_url?: string;
  /** Interface the broker listener is bound to. */
  broker_bind?: string;
  /** Publish this space through a gateway as an anonymous device. */
  expose?: boolean;
  /** Gateway origin used for --expose. */
  gateway?: string;
  /** Gateway device id assigned to this space (anonymous). */
  gateway_device?: string;
  /** Device token for the gateway device (not the local MCP token). */
  remote_token?: string;
  /** Gateway credential used for registration/probes, when the gateway needs one. */
  gateway_token?: string;
  /** Where the MCP server answers right now; recomputed on every start. */
  local_url?: string;
  created_at?: string;
  /** The fleet this space belongs to, if any. */
  fleet?: string;
  /** What the space was when it joined: "primary" for the one that created the fleet, "replica" for a joiner, "pending" until admitted. Written once and never updated, so it is NOT who holds the lease now (see livePrimarySpaces). */
  fleet_role?: string;
  /** The host directory holding the space's work tree. */
  work_dir?: string;
}

export interface Config {
  defaults: Defaults;
  devices: Record<string, DeviceEntry>;
  /** Codespaces, keyed by their user-facing name. */
  spaces: Record<string, SpaceEntry>;
  /** The "code-mcp:" section. Kept verbatim (validated where it is used). */
  codeMcp: CodeMcpSection;
}

let stateConfigPath: string | undefined;

/** `--config <path>` was given: the files kept beside the config (pins, the push store) follow it, as they follow PRIME_CONFIG. */
export function useConfigPath(path: string | undefined): void {
  stateConfigPath = path;
}

/** The config file in use (`--config`, else PRIME_CONFIG, else ~/.prime/config.yaml), as an absolute path: a relative one is the one of the directory the command runs in. */
export function configFilePath(): string {
  return resolve(stateConfigPath ?? defaultConfigPath());
}

/** The directory of the config file in use: where the files kept beside it live. */
export function configDir(): string {
  return dirname(configFilePath());
}

/** The mode of what is copied: the directory for its owner only, and the files with no access for others. */
function lockDown(path: string): void {
  if (process.platform === "win32") return;
  const stat = lstatSync(path);
  // A link is left as it is: chmod would follow it to whatever it points at, which is not ours to change.
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    chmodSync(path, 0o700);
    for (const entry of readdirSync(path)) lockDown(join(path, entry));
  } else {
    chmodSync(path, 0o600);
  }
}

/**
 * Where a file that is kept beside the config lives: in the directory of the config file (`--config`, PRIME_CONFIG, else ~/.prime), so a scratch config keeps its own.
 *
 * A user whose config was always somewhere else kept these in ~/.prime: pins, and the push store with the secret K that names the chunks of a push. They are copied
 * once to the config's directory (owner only: 0700 and 0600), under three conditions:
 * - the config file is there (a config that exists, not a scratch directory that was just made up);
 * - the new place does not exist, and no earlier copy was made (`<name>.migrated` is left beside it, so that deleting the copy does not bring the old pins back);
 * - ~/.prime has it. ~/.prime is read, never written, and the path is absolute, so a relative `--config` cannot spread them into the directory it is run in.
 * A copy that fails says so: the new place then starts empty, which for pins means that every device is pinned afresh on first use.
 */
export function besideConfig(name: string): string {
  const target = join(configDir(), name);
  const legacy = join(process.env.HOME || process.env.USERPROFILE || homedir(), ".prime", name);
  const marker = `${target}.migrated`;
  if (target === legacy || existsSync(target) || existsSync(marker) || !existsSync(legacy) || !existsSync(configFilePath())) return target;
  const tmp = `${target}.copy-${process.pid}`;
  try {
    cpSync(legacy, tmp, { recursive: true, preserveTimestamps: true });
    lockDown(tmp);
    renameSync(tmp, target);
    writeFileSync(marker, new Date().toISOString() + "\n", { mode: 0o600 });
  } catch (err) {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // nothing more to do
    }
    process.stderr.write(`prime: could not copy ${legacy} to ${target} (${err instanceof Error ? err.message : String(err)}); it starts empty there${name === "device-keys.json" ? ", so each device is pinned afresh on first use" : ""}\n`);
  }
  return target;
}

export function defaultConfigPath(): string {
  const override = process.env.PRIME_CONFIG;
  if (override && override.trim().length > 0) return override.trim();
  return join(homedir(), ".prime", "config.yaml");
}

export function emptyConfig(): Config {
  return { defaults: {}, devices: {}, spaces: {}, codeMcp: {} };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Parse the YAML text into a validated Config (never throws on unknown keys). */
export function parseConfig(text: string, source: string): Config {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (err) {
    throw new CliError(
      `invalid YAML in ${source}: ${err instanceof Error ? err.message : String(err)}`,
      "Fix the file, or delete it to start fresh.",
    );
  }
  if (raw === null || raw === undefined) return emptyConfig();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError(`invalid config in ${source}: expected a YAML mapping at the top level`);
  }
  const doc = raw as Record<string, unknown>;
  const config = emptyConfig();

  const defaults = asRecord(doc.defaults);
  config.defaults = {
    gateway: asString(defaults.gateway),
    gateway_token: asString(defaults.gateway_token),
    fleet_operator_token: asString(defaults.fleet_operator_token),
    token: asString(defaults.token),
    timeout_ms: typeof defaults.timeout_ms === "number" ? defaults.timeout_ms : undefined,
    fleet_agent_service: typeof defaults.fleet_agent_service === "boolean" ? defaults.fleet_agent_service : undefined,
  };

  for (const [id, value] of Object.entries(asRecord(doc.devices))) {
    const entry = asRecord(value);
    config.devices[id] = {
      gateway: asString(entry.gateway),
      gateway_token: asString(entry.gateway_token),
      token: asString(entry.token),
      connected_at: asString(entry.connected_at),
      note: asString(entry.note),
      ...(entry.anonymous === true ? { anonymous: true } : {}),
      ...(asString(entry.local_url) ? { local_url: asString(entry.local_url) } : {}),
      ...(asString(entry.space) ? { space: asString(entry.space) } : {}),
      ...(asString(entry.fleet) ? { fleet: asString(entry.fleet) } : {}),
      ...(asString(entry.fleet_incarnation) ? { fleet_incarnation: asString(entry.fleet_incarnation) } : {}),
      ...(entry.fleet_stale === true ? { fleet_stale: true } : {}),
      ...(asString(entry.pending_token) ? { pending_token: asString(entry.pending_token) } : {}),
      ...(entry.fleet_token === true ? { fleet_token: true } : {}),
    };
  }

  for (const [name, value] of Object.entries(asRecord(doc.spaces))) {
    const entry = asRecord(value);
    const mode = entry.mode === "persistent" ? "persistent" : "ephemeral";
    config.spaces[name] = {
      id: asString(entry.id) ?? "",
      runtime: asString(entry.runtime) ?? "",
      image: asString(entry.image) ?? "",
      mode,
      container: asString(entry.container) ?? "",
      token: asString(entry.token) ?? "",
      ...(entry.variant === "full" || entry.variant === "slim" ? { variant: entry.variant } : {}),
      ...(asString(entry.volume) ? { volume: asString(entry.volume) } : {}),
      ...(asString(entry.network) ? { network: asString(entry.network) } : {}),
      ...(typeof entry.port === "number" ? { port: entry.port } : {}),
      ...(typeof entry.cpus === "number" ? { cpus: entry.cpus } : {}),
      ...(asString(entry.memory) ? { memory: asString(entry.memory) } : {}),
      ...(entry.offline === true ? { offline: true } : {}),
      ...(entry.cgroup_mode === "systemd" || entry.cgroup_mode === "cgroupfs" || entry.cgroup_mode === "disabled"
        ? { cgroup_mode: entry.cgroup_mode }
        : {}),
      ...(asString(entry.secret_dir) ? { secret_dir: asString(entry.secret_dir) } : {}),
      ...(typeof entry.entrypoint === "number" && Number.isInteger(entry.entrypoint) ? { entrypoint: entry.entrypoint } : {}),
      ...(entry.allow_rootful === true ? { allow_rootful: true } : {}),
      ...(entry.allow_no_limits === true ? { allow_no_limits: true } : {}),
      ...(Array.isArray(entry.vaults) ? { vaults: entry.vaults.filter((flag): flag is string => typeof flag === "string") } : {}),
      ...(entry.trusted === true ? { trusted: true } : {}),
      ...(asString(entry.broker_token) ? { broker_token: asString(entry.broker_token) } : {}),
      ...(asString(entry.broker_url) ? { broker_url: asString(entry.broker_url) } : {}),
      ...(asString(entry.broker_bind) ? { broker_bind: asString(entry.broker_bind) } : {}),
      ...(Array.isArray(entry.vault_kinds)
        ? {
            vault_kinds: entry.vault_kinds.filter(
              (kind): kind is "value" | "secret" | "code" => kind === "value" || kind === "secret" || kind === "code",
            ),
          }
        : {}),
      ...(entry.expose === true ? { expose: true } : {}),
      ...(asString(entry.gateway) ? { gateway: asString(entry.gateway) } : {}),
      ...(asString(entry.gateway_device) ? { gateway_device: asString(entry.gateway_device) } : {}),
      ...(asString(entry.remote_token) ? { remote_token: asString(entry.remote_token) } : {}),
      ...(asString(entry.gateway_token) ? { gateway_token: asString(entry.gateway_token) } : {}),
      ...(asString(entry.fleet) ? { fleet: asString(entry.fleet) } : {}),
      ...(asString(entry.fleet_role) ? { fleet_role: asString(entry.fleet_role) } : {}),
      ...(asString(entry.work_dir) ? { work_dir: asString(entry.work_dir) } : {}),
      ...(asString(entry.local_url) ? { local_url: asString(entry.local_url) } : {}),
      ...(asString(entry.created_at) ? { created_at: asString(entry.created_at) } : {}),
    };
  }

  // Scalars only: numbers are kept as their text ("7777"), booleans as flags.
  const section = doc["code-mcp"];
  if (section !== undefined && section !== null) {
    if (typeof section !== "object" || Array.isArray(section)) {
      throw new CliError(`invalid config in ${source}: "code-mcp" must be a mapping of code-mcp options`, 'e.g.\ncode-mcp:\n  port: "7777"');
    }
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      if (typeof value === "boolean" || typeof value === "string") config.codeMcp[key] = value;
      else if (typeof value === "number" && Number.isFinite(value)) config.codeMcp[key] = String(value);
      else if (value === null) continue; // "key:" with no value - treat as unset
      else throw new CliError(`invalid config in ${source}: code-mcp.${key} must be a string, number or true/false`);
    }
  }
  return config;
}

function readConfigFile(path: string): Config {
  if (!existsSync(path)) return emptyConfig();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new CliError(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (text.trim().length === 0) return emptyConfig();
  return parseConfig(text, path);
}

/** Quote a scalar so the emitter is correct for any string content. */
export function yamlScalar(value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "0";
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}"`;
}

function emitSection(name: string, entries: Record<string, string | number | boolean | undefined>): string {
  const pairs = Object.entries(entries).filter(([, v]) => v !== undefined);
  if (pairs.length === 0) return "";
  let out = `${name}:\n`;
  for (const [key, value] of pairs) out += `  ${key}: ${yamlScalar(value as string | number | boolean)}\n`;
  return out;
}

/** Serialize deterministically: fixed key order, every string quoted. */
export function serializeConfig(config: Config): string {
  let out = "# Prime gateway CLI configuration\n";
  out += "# Generated by 'prime devices connect'. Holds secrets: keep it private (0600).\n";
  const defaults = emitSection("defaults", {
    gateway: config.defaults.gateway,
    gateway_token: config.defaults.gateway_token,
    fleet_operator_token: config.defaults.fleet_operator_token,
    token: config.defaults.token,
    timeout_ms: config.defaults.timeout_ms,
    fleet_agent_service: config.defaults.fleet_agent_service,
  });
  if (defaults) out += `\n${defaults}`;

  const ids = Object.keys(config.devices).sort();
  if (ids.length === 0) {
    out += "\ndevices: {}\n";
  } else {
    out += "\ndevices:\n";
    for (const id of ids) {
      const entry = config.devices[id]!;
      out += `  ${/^[A-Za-z0-9._-]+$/.test(id) ? id : yamlScalar(id)}:\n`;
      for (const [key, value] of [
        ["gateway", entry.gateway],
        ["gateway_token", entry.gateway_token],
        ["token", entry.token],
        ["connected_at", entry.connected_at],
        ["note", entry.note],
        ["anonymous", entry.anonymous === true ? true : undefined],
        ["local_url", entry.local_url],
        ["space", entry.space],
        ["fleet", entry.fleet],
        ["fleet_incarnation", entry.fleet_incarnation],
        ["fleet_stale", entry.fleet_stale === true ? true : undefined],
        ["pending_token", entry.pending_token],
        ["fleet_token", entry.fleet_token === true ? true : undefined],
      ] as const) {
        if (value !== undefined) out += `    ${key}: ${yamlScalar(value)}\n`;
      }
    }
  }

  const spaceNames = Object.keys(config.spaces).sort();
  if (spaceNames.length > 0) {
    out += "\n# Codespaces: 'prime spaces ...' manages these; the matching device entry is local.\nspaces:\n";
    for (const name of spaceNames) {
      const space = config.spaces[name]!;
      out += `  ${/^[A-Za-z0-9._-]+$/.test(name) ? name : yamlScalar(name)}:\n`;
      if (space.trusted === true) out += "    trusted: true\n";
      if (space.broker_token) out += "    broker_token: " + yamlScalar(space.broker_token) + "\n";
      if (space.broker_url) out += "    broker_url: " + yamlScalar(space.broker_url) + "\n";
      if (space.broker_bind) out += "    broker_bind: " + yamlScalar(space.broker_bind) + "\n";
      if (space.vaults && space.vaults.length > 0) {
        out += "    vaults: [" + space.vaults.map((name) => yamlScalar(name)).join(", ") + "]\n";
      }
      if (space.vault_kinds && space.vault_kinds.length > 0) {
        out += "    vault_kinds: [" + space.vault_kinds.map((kind) => yamlScalar(kind)).join(", ") + "]\n";
      }
      for (const [key, value] of [
        ["id", space.id],
        ["runtime", space.runtime],
        ["image", space.image],
        ["variant", space.variant],
        ["mode", space.mode],
        ["container", space.container],
        ["volume", space.volume],
        ["network", space.network],
        ["token", space.token],
        ["port", space.port],
        ["cpus", space.cpus],
        ["memory", space.memory],
        ["offline", space.offline === true ? true : undefined],
        ["cgroup_mode", space.cgroup_mode],
        ["secret_dir", space.secret_dir],
        ["entrypoint", space.entrypoint],
        ["allow_rootful", space.allow_rootful === true ? true : undefined],
        ["allow_no_limits", space.allow_no_limits === true ? true : undefined],
        ["expose", space.expose === true ? true : undefined],
        ["gateway", space.gateway],
        ["gateway_device", space.gateway_device],
        ["remote_token", space.remote_token],
        ["gateway_token", space.gateway_token],
        ["local_url", space.local_url],
        ["created_at", space.created_at],
        ["fleet", space.fleet],
        ["fleet_role", space.fleet_role],
        ["work_dir", space.work_dir],
      ] as const) {
        if (value !== undefined) out += `    ${key}: ${yamlScalar(value)}\n`;
      }
    }
  }

  // Preserved on every save: 'prime connect' and 'prime devices connect' rewrite the
  // file, and must never drop the user's code-mcp options.
  const optionKeys = Object.keys(config.codeMcp);
  if (optionKeys.length > 0) {
    out += "\ncode-mcp:\n";
    for (const key of optionKeys) {
      out += `  ${/^[A-Za-z0-9._-]+$/.test(key) ? key : yamlScalar(key)}: ${yamlScalar(config.codeMcp[key]!)}\n`;
    }
  }
  return out;
}

/** What each config read looked like when it was read, so that a save can tell what its process changed. */
const baselines = new WeakMap<Config, Config>();

/** A plain copy: what is not set (undefined) is not there. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** The config as the file holds it now. The copy is remembered, to be compared with at the save. */
export function loadConfig(path: string): Config {
  const config = readConfigFile(path);
  baselines.set(config, plain(config));
  return config;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (v: unknown): v is { [key: string]: Json } => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three ways: what this process read (`base`), what it holds now (`mine`), what the file holds now (`theirs`).
 * What this process left alone is the file's; what it changed is its own; objects are taken field by field, so
 * that it changing one field of a device and another process changing another field of it both stay.
 *
 * A field that both changed is this process's, the later of the two to be saved: the merge cannot tell a
 * stale value from a deliberate one (two commands that both set a device's token to different things, the
 * later save wins). What it does do about stale values is the two things below: a value this process only
 * carried (it equals what it read) never overwrites a newer one, and a space made from a device's token that
 * was read before the device's code was made again is given the new code (see `reconcileMirrors`).
 */
function merge(base: Json | undefined, mine: Json | undefined, theirs: Json | undefined): Json | undefined {
  if (same(mine, base)) return theirs;
  if (same(theirs, base) || same(mine, theirs)) return mine;
  // Something that was there when this process read the file and is gone from it now was removed by another
  // command (a `devices disconnect`, a `spaces delete`): the removal stands, whatever else this process changed
  // in it. Putting the entry back whole, credential and all, would undo what the removal is for.
  if (theirs === undefined && isObject(base) && isObject(mine)) return undefined;
  if (isObject(mine) && isObject(theirs)) {
    const b = isObject(base) ? base : {};
    const out: { [key: string]: Json } = {};
    for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(b)])) {
      const v = merge(b[key], mine[key], theirs[key]);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
  return mine;
}

/**
 * A space that is published as a device holds the device's code twice: the device's `token` and the space's
 * `remote_token`. A command that read the device's token, was slow, and then wrote a space with the token it
 * had read would put a code that has since been replaced into the space. Where the space's `remote_token` is
 * the code this process read for its device, and the file's device has a different one now, the space is given
 * the file's: the code it was about to take was only ever a copy of the device's.
 */
function reconcileMirrors(base: Config, merged: Config): void {
  for (const space of Object.values(merged.spaces)) {
    const id = space.gateway_device;
    if (!id) continue;
    const read = base.devices[id]?.token;
    const now = merged.devices[id]?.token;
    if (read && now && read !== now && space.remote_token === read) space.remote_token = now;
  }
}

/** Make `target` hold what `source` does, keeping the objects that are already in it (callers hold them). */
function assignInPlace(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(target)) if (!(key in source)) delete target[key];
  for (const [key, value] of Object.entries(source)) {
    const held = target[key];
    if (isObject(value) && held && typeof held === "object" && !Array.isArray(held)) assignInPlace(held as Record<string, unknown>, value);
    else target[key] = value;
  }
}

/**
 * Save the config. Every writer of the file comes through here (or `updateConfig`).
 *
 * Under a lock of its own beside the file, the file is read again, what THIS process changed since it read
 * the config (compared with the copy made then) is applied to it, and the result is written to disk before
 * the name moves (fsync + rename). What another command saved in the meantime stays: a `prime spaces start`
 * that takes a minute does not put back the device a `prime devices connect` saved during it. The config
 * the caller holds is brought up to date in place. A config that was not read from the file (a new one) is
 * written as it is.
 */
export function saveConfig(path: string, config: Config): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new CliError(`cannot create ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const base = baselines.get(config);
  withDirLockSync(
    path + ".lock",
    () => {
      let text: string;
      let merged: Config | undefined;
      if (base) {
        const theirs = plain(readConfigFile(path));
        merged = merge(plain(base) as unknown as Json, plain(config) as unknown as Json, theirs as unknown as Json) as unknown as Config;
        // A section nobody has anything in is still a section.
        const m = merged as Partial<Config>;
        merged = { defaults: m.defaults ?? {}, devices: m.devices ?? {}, spaces: m.spaces ?? {}, codeMcp: m.codeMcp ?? {} };
        reconcileMirrors(base, merged);
        text = serializeConfig(merged);
      } else {
        text = serializeConfig(config);
      }
      try {
        writeFileAtomic(path, text, 0o600, { durable: true });
        // rename() keeps the temp file's mode, but an existing target could have had looser permissions
        // from a previous tool: enforce 0600 on the final path.
        try {
          chmodSync(path, 0o600);
        } catch {}
      } catch (err) {
        throw new CliError(`cannot write ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (merged) {
        assignInPlace(config as unknown as Record<string, unknown>, merged as unknown as Record<string, unknown>);
        baselines.set(config, plain(merged));
      }
    },
    { waitMs: 5000, staleMs: 30_000 },
  );
}

/**
 * Change the config as it is on disk right now, and keep the change.
 *
 * The file is read again under the lock beside it (the one `saveConfig` takes), changed by `change`, and
 * written so that it is on disk before the name moves (fsync), for what is not to be lost: a code that
 * exists nowhere else. For a change that is made in a moment, on the file as it is; `saveConfig` is for the
 * commands that hold the config for a while and say what they changed by changing it.
 */
export function updateConfig<T>(path: string, change: (config: Config) => T): T {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new CliError(`cannot create ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return withDirLockSync(
    path + ".lock",
    () => {
      const config = readConfigFile(path);
      const result = change(config);
      try {
        writeFileAtomic(path, serializeConfig(config), 0o600, { durable: true });
        chmodSync(path, 0o600);
      } catch (err) {
        throw new CliError(`cannot write ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return result;
    },
    { waitMs: 5000, staleMs: 30_000 },
  );
}
