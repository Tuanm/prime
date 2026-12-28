// Resolution of "which gateway, which device, which credentials" for a command.
//
// Precedence (highest first):
//   1. command-line flag
//   2. environment variable
//   3. per-device entry in the config file
//   4. defaults section in the config file
//   5. (gateway only) the managed default, https://prime.tuanm.workers.dev
//
// The same order applies per field, so `--gateway` can be passed ad hoc while
// the token still comes from the config file.

import type { Config } from "./config.ts";
import { AuthError, UsageError } from "./errors.ts";

/** Mirrors the gateway's own allowlist (gateway/src/config.ts validDeviceId). */
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
/** The ids the gateway gives anonymous devices (api/src/config.ts ANON_ID_RE): a registered device may be named "anon-ci". */
const ANON_ID_RE = /^anon-[a-f0-9]{16}$/;

export const ENV = {
  gateway: "PRIME_GATEWAY_URL",
  gatewayToken: "PRIME_GATEWAY_TOKEN",
  oauthToken: "PRIME_OAUTH_TOKEN",
  deviceToken: "PRIME_DEVICE_TOKEN",
  fleetOperatorToken: "PRIME_FLEET_OPERATOR_TOKEN",
  timeoutMs: "PRIME_TIMEOUT_MS",
} as const;

export interface Target {
  deviceId: string;
  /**
   * The fleet this call is addressed to, when it is addressed to a fleet.
   *
   * A call to a fleet goes to the member that holds the lease, so a client
   * talks to the fleet and not to one machine that happens to be up.
   */
  fleet?: string;
  /** Always an http(s) origin, no trailing slash. */
  gateway: string;
  /** A local MCP server (a space): dial it directly instead of the gateway relay. */
  localUrl?: string;
  /** The id is a fleet, reached with its own token: calls to it are signed for the fleet. */
  fleetBuddy?: boolean;
  gatewayToken?: string;
  deviceToken?: string;
  timeoutMs: number;
}

export interface TargetOverrides {
  gateway?: string;
  gatewayToken?: string;
  deviceToken?: string;
  timeoutMs?: number;
  fleetBuddy?: boolean;
}

export const DEFAULT_TIMEOUT_MS = 300_000; // matches the gateway's TIMEOUT_MS default

/** The managed gateway, used when nothing else is configured (same default as code-mcp's bare --gateway). */
export const DEFAULT_GATEWAY = "https://prime.tuanm.workers.dev";

export function assertDeviceId(deviceId: string): string {
  if (!DEVICE_ID_RE.test(deviceId)) {
    throw new UsageError(
      `invalid device id "${deviceId}"`,
      "Device ids may contain letters, digits, dot, underscore and dash (max 128 chars).",
    );
  }
  return deviceId;
}

/** A local MCP base URL: http(s), no trailing slash, no /mcp suffix. */
export function normalizeLocalUrl(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new UsageError("empty local URL");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new UsageError(`invalid local URL "${input}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UsageError(`unsupported local URL scheme "${url.protocol.replace(":", "")}"`, "Use an http(s) URL.");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/mcp$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** Accept "host", "http://host", "https://host/" and return a clean origin. */
export function normalizeGateway(input: string): string {
  let value = input.trim();
  if (value.length === 0) throw new UsageError("empty gateway URL");
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = `https://${value}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`invalid gateway URL "${input}"`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UsageError(
      `unsupported gateway scheme "${url.protocol.replace(":", "")}"`,
      "Use an http(s) URL: the MCP relay is plain HTTP (the device tunnel uses wss).",
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

function pick(flag: string | undefined, env: string | undefined, ...fallbacks: (string | undefined)[]): string | undefined {
  if (flag !== undefined && flag.length > 0) return flag;
  if (env !== undefined && env.length > 0) return env;
  for (const value of fallbacks) if (value !== undefined && value.length > 0) return value;
  return undefined;
}

/**
 * The gateway origin for a command: --gateway > environment > device entry >
 * config defaults > the managed default gateway (prime.tuanm.workers.dev).
 */
export function resolveGateway(config: Config, flagValue?: string, entryValue?: string): string {
  return normalizeGateway(pick(flagValue, process.env[ENV.gateway], entryValue, config.defaults.gateway) ?? DEFAULT_GATEWAY);
}

export const FLEET_PREFIX = "fleet:";

/** Whether a reference names a fleet rather than a device. */
export function isFleetRef(deviceId: string): boolean {
  return deviceId.startsWith(FLEET_PREFIX);
}

export function resolveTarget(config: Config, deviceId: string, overrides: TargetOverrides = {}): Target {
  // A fleet is addressed by the client that is a member of it, so the call
  // is made as that client and the gateway routes it to the primary.
  if (isFleetRef(deviceId)) {
    const fleet = deviceId.slice(FLEET_PREFIX.length);
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(fleet)) {
      throw new UsageError("invalid fleet id \"" + fleet + "\"");
    }
    const gateway = resolveGateway(config, overrides.gateway);
    const timeoutRaw = overrides.timeoutMs ?? Number(process.env[ENV.timeoutMs] ?? Number.NaN);
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : (config.defaults.timeout_ms ?? DEFAULT_TIMEOUT_MS);
    // The caller is chosen without a round trip; the tools command asks the
    // fleet which of the configured devices is a member of it.
    const caller = firstDeviceWithToken(config, overrides);
    return {
      deviceId: caller.deviceId,
      fleet,
      gateway,
      gatewayToken: pick(overrides.gatewayToken, process.env[ENV.gatewayToken], process.env[ENV.oauthToken], config.defaults.gateway_token),
      deviceToken: caller.token,
      timeoutMs,
    };
  }
  assertDeviceId(deviceId);
  const entry = config.devices[deviceId] ?? {};

  const gateway = resolveGateway(config, overrides.gateway, entry.gateway);
  const localUrl = entry.local_url ? normalizeLocalUrl(entry.local_url) : undefined;

  const timeoutRaw = overrides.timeoutMs ?? Number(process.env[ENV.timeoutMs] ?? Number.NaN);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw > 0
      ? Number(timeoutRaw)
      : (config.defaults.timeout_ms ?? DEFAULT_TIMEOUT_MS);

  return {
    deviceId,
    gateway,
    ...(localUrl ? { localUrl } : {}),
    ...(overrides.fleetBuddy || entry.fleet_token ? { fleetBuddy: true } : {}),
    gatewayToken: pick(overrides.gatewayToken, process.env[ENV.gatewayToken], process.env[ENV.oauthToken], entry.gateway_token, config.defaults.gateway_token),
    deviceToken: pick(overrides.deviceToken, process.env[ENV.deviceToken], entry.token, config.defaults.token),
    timeoutMs,
  };
}

/** What to type to call a tool of a fleet: the fleet is named the way a device is (`fleet:<id>`), then `.<tool>` and the arguments. */
export function fleetCallExample(fleet: string, tool = "<tool>", json = "'<json>'"): string {
  return "prime tools call " + FLEET_PREFIX + fleet + "." + tool + " " + json;
}

/** The first configured device that has a token. */
function firstDeviceWithToken(config: Config, overrides: TargetOverrides): { deviceId: string; token: string } {
  if (overrides.deviceToken) {
    const id = Object.keys(config.devices).find((d) => config.devices[d]?.token === overrides.deviceToken);
    if (id) return { deviceId: id, token: overrides.deviceToken };
  }
  for (const [id, entry] of Object.entries(config.devices)) {
    if (entry.token) return { deviceId: id, token: entry.token };
  }
  throw new UsageError(
    "no device credential to call the fleet with",
    "A call to a fleet is made as one of its members. Add one with 'prime devices connect <device-id> --token <token>'.",
  );
}

/**
 * The device that makes the call: one of the fleet's members, or the device of a machine that joined it as a caller.
 *
 * A call to a fleet is made as a device the fleet knows: a member, or the device that presented the claim of this machine's caller key
 * (`prime fleets join`). Whether the call runs is the primary's, from the caller key that signs it. The configured devices are tried
 * until one of them answers as either; the one named on the command line is tried first, and a member is preferred to a caller.
 */
export async function fleetCaller(
  config: Config,
  fleet: string,
  gateway: string,
  overrides: TargetOverrides,
): Promise<{ deviceId: string; token: string }> {
  // A device's token is the gateway's that the device is registered on: it is shown to no other. A device that names no gateway of its own is
  // taken to be on the one the call goes to (as every command takes it).
  const here = normalizeGateway(gateway);
  const belongs = (entry: Config["devices"][string]): boolean => {
    if (entry.gateway === undefined) return true;
    try {
      return normalizeGateway(entry.gateway) === here;
    } catch {
      return false;
    }
  };
  const candidates: Array<{ deviceId: string; token: string }> = [];
  if (overrides.deviceToken) {
    const id = Object.keys(config.devices).find((d) => config.devices[d]?.token === overrides.deviceToken);
    if (id) candidates.push({ deviceId: id, token: overrides.deviceToken });
  }
  for (const [id, entry] of Object.entries(config.devices)) {
    if (entry.token && belongs(entry) && !candidates.some((c) => c.deviceId === id)) candidates.push({ deviceId: id, token: entry.token });
  }
  if (candidates.length === 0) {
    throw new UsageError(
      "no device credential to call the fleet with",
      "A call to a fleet is made as a member of it, or as a machine that joined it as a caller: 'prime fleets join --code -' with a caller invite (prime fleets invite " + fleet + " --caller), or 'prime devices connect <device-id> --token <token>' for a member.",
    );
  }

  let asCaller: { deviceId: string; token: string } | undefined;
  let rejected = 0;
  for (const candidate of candidates) {
    try {
      const res = await fetch(gateway + "/fleets/" + encodeURIComponent(fleet) + "/me", {
        headers: { "x-prime-device": candidate.deviceId, "x-device-token": candidate.token },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401) rejected++;
      if (!res.ok) continue;
      const body = (await res.json()) as { status?: string };
      if (body.status === "member") return candidate;
      if (body.status === "caller" && asCaller === undefined) asCaller = candidate;
    } catch {}
  }
  if (asCaller) return asCaller;
  throw new UsageError(
    "no configured device is a member or a caller of the fleet " + fleet,
    rejected === candidates.length
      ? "The gateway does not accept this machine's device any more (a device nobody has used for a week is taken off it). Ask the operator for a new caller invite: prime fleets invite " + fleet + " --caller"
      : "A call to a fleet is made as a member of it, or as a machine that joined it as a caller. Pass --device <id> for the member that should make the call, or join with a caller invite: prime fleets join --code -",
  );
}

/** The values a `devices connect` stores (only what was actually supplied). */
export function entryFromOverrides(overrides: TargetOverrides, now: string): { entry: Config["devices"][string]; defaults: Partial<Config["defaults"]> } {
  const entry: Config["devices"][string] = {};
  if (overrides.gateway !== undefined) entry.gateway = normalizeGateway(overrides.gateway);
  if (overrides.gatewayToken !== undefined) entry.gateway_token = overrides.gatewayToken;
  if (overrides.deviceToken !== undefined) entry.token = overrides.deviceToken;
  if (overrides.fleetBuddy) entry.fleet_token = true;
  entry.connected_at = now;

  const defaults: Partial<Config["defaults"]> = {};
  if (overrides.gateway !== undefined) defaults.gateway = normalizeGateway(overrides.gateway);
  if (overrides.gatewayToken !== undefined) defaults.gateway_token = overrides.gatewayToken;
  if (overrides.deviceToken !== undefined) defaults.token = overrides.deviceToken;
  if (overrides.timeoutMs !== undefined) defaults.timeout_ms = overrides.timeoutMs;
  return { entry, defaults };
}

// ---- the device a REST command acts as ----------------------------------------

/** Where a REST command (prime files, prime mails) talks to, and as whom. */
export interface DeviceTarget {
  /** http(s) origin, no trailing slash. */
  gateway: string;
  device: string;
  token: string;
  timeoutMs: number;
}

export interface DeviceTargetFlags {
  device?: string;
  gateway?: string;
  token?: string;
  timeout?: number;
}

export interface DeviceTargetOptions {
  /** What the credential is for, worded into the errors: "file storage", "mail". */
  purpose: string;
  /** Refuse an anonymous device before any request is made (it has no mailbox, and the gateway would answer 401). */
  rejectAnonymous?: boolean;
}

/**
 * Decide which gateway/device/token a command that acts as a registered device talks to.
 *
 * Where the credentials come from, highest priority first:
 *   1. --device / --token / --gateway flags
 *   2. the "code-mcp:" section of the config file (id, gateway-token/token, gateway) - the same device "prime service install" runs
 *   3. a device entry in the config file (or its defaults section)
 *   4. PRIME_DEVICE_TOKEN / PRIME_GATEWAY_URL
 *
 * Kept pure (config + flags in, target out) so the precedence is unit-tested without a config file on disk.
 */
export function resolveDeviceTarget(
  config: Config,
  flags: DeviceTargetFlags,
  configPath: string,
  env: Record<string, string | undefined>,
  options: DeviceTargetOptions,
): DeviceTarget {
  const codeMcp = config.codeMcp ?? {};
  const fromCodeMcp = (name: string): string | undefined => (typeof codeMcp[name] === "string" ? (codeMcp[name] as string) : undefined);

  const device = flags.device ?? fromCodeMcp("id") ?? Object.keys(config.devices)[0];
  if (!device) {
    throw new UsageError(
      "no device configured for " + options.purpose,
      "Add one with 'prime devices connect <device-id> --token <token>', or pass --device <id> --token <token>. The code-mcp section of " + configPath + " (id, token) works too.",
    );
  }
  assertDeviceId(device);

  const entry = config.devices[device];
  if (options.rejectAnonymous && (entry?.anonymous === true || ANON_ID_RE.test(device))) {
    throw new AuthError(
      "device " + device + " is anonymous, and anonymous devices have no " + options.purpose,
      "Use a registered device: pass --device <id> --token <token>, or save one with 'prime devices connect <device-id> --token <token>'.",
    );
  }
  const gatewayRaw =
    flags.gateway ??
    (flags.device !== undefined ? entry?.gateway : undefined) ??
    fromCodeMcp("gateway") ??
    entry?.gateway ??
    config.defaults.gateway ??
    env[ENV.gateway] ??
    DEFAULT_GATEWAY;

  // The code-mcp section spells the device credential "gateway-token"; its
  // plain "token" is code-mcp's local HTTP token, which doubles as the device
  // credential when no gateway-token is set. Keep that order.
  const token =
    flags.token ??
    (flags.device !== undefined ? entry?.token : undefined) ??
    fromCodeMcp("gateway-token") ??
    fromCodeMcp("token") ??
    entry?.token ??
    config.defaults.token ??
    env[ENV.deviceToken];
  if (!token) {
    throw new UsageError(
      "no token for device " + device,
      "Store it with 'prime devices connect " + device + " --token <token>', pass --token, or set PRIME_DEVICE_TOKEN.",
    );
  }

  const timeoutMs = flags.timeout !== undefined && flags.timeout > 0 ? flags.timeout : DEFAULT_TIMEOUT_MS;
  return { gateway: normalizeGateway(gatewayRaw), device, token, timeoutMs };
}
