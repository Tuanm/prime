// The set of deactivated ("disabled") devices, shared by every route that
// authenticates a device: the MCP relay and tunnel (index.ts) and the file and
// sandbox pages (files-routes.ts). Cached for the same short TTL as the device
// map and invalidated by the admin routes that change it.

import type { Env } from "./config";
import { validDeviceId } from "./config";

export class DeviceStateUnavailable extends Error {
  constructor(message = "the device state registry could not be read") {
    super(message);
    this.name = "DeviceStateUnavailable";
  }
}

const CACHE_TTL_MS = 2_000;
/** How long a previous good answer may stand in for one the registry failed to give. Past it, callers refuse. */
const STALE_MAX_MS = 30_000;

let disabledCache: { at: number; set: Set<string> } | null = null;
let lastGood: { at: number; set: Set<string> } | null = null;

export async function effectiveDisabledSet(env: Env): Promise<Set<string>> {
  const now = Date.now();
  if (disabledCache && now - disabledCache.at < CACHE_TTL_MS) return disabledCache.set;
  const reg = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
  try {
    const r = await reg.fetch("https://registry/disabled");
    if (!r.ok) throw new Error("registry answered " + r.status);
    const j = (await r.json()) as { disabled?: unknown };
    if (!Array.isArray(j.disabled)) throw new Error("registry answered a malformed disabled list");
    const set = new Set<string>();
    for (const id of j.disabled) {
      if (validDeviceId(id)) set.add(id);
    }
    disabledCache = { at: now, set };
    lastGood = { at: now, set };
    return set;
  } catch (error) {
    // Never fail open: a device disabled during a registry outage must not be let in. A short stale answer
    // is tolerated (the cache itself already serves one for 2 s); after that the caller is refused.
    if (lastGood && now - lastGood.at <= STALE_MAX_MS) return lastGood.set;
    throw new DeviceStateUnavailable(error instanceof Error ? error.message : undefined);
  }
}

const onChange: Array<() => void> = [];

/** Run `fn` whenever the admin routes change which devices exist or are switched off (the caches that follow them are dropped with it). */
export function onDevicesChanged(fn: () => void): void {
  onChange.push(fn);
}

export function invalidateDisabledCache(): void {
  disabledCache = null;
  lastGood = null;
  for (const fn of onChange) fn();
}

/** Whether a device is disabled, or the 503 to answer with when the registry cannot say (fail closed). */
export async function deviceDisabled(env: Env, deviceId: string): Promise<boolean | Response> {
  try {
    return (await effectiveDisabledSet(env)).has(deviceId);
  } catch {
    return Response.json(
      { error: "the device registry is unavailable; try again", code: "device-state-unavailable" },
      { status: 503, headers: { "retry-after": "5", "cache-control": "no-store" } },
    );
  }
}
