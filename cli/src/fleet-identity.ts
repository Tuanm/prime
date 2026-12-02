// Which device identity a fleet space speaks with, and when one is stale.
//
// A space in a fleet is known to the gateway by a device identity, and to the fleet by the keys in its key file. Both belong to one fleet of
// one name; a fleet deleted and made again under the same name is another fleet (the gateway says which with its incarnation, a uuid it makes
// anew). An identity that outlives its fleet must not be used for the next one: it would skip the key exchange of a fresh join and carry the
// old fleet's keys and registration into the new one.
//
// An identity is bound to the incarnation it joined (`fleet_incarnation` of its device entry). A gateway's answer that a device has no place in its fleet
// only MARKS that one device entry (`fleet_stale`): it is not signed, and it means the same for a deleted fleet and for one removed member, so nothing is
// deleted for it. Key and trust files are removed only for one space, at two moments: right before a fresh claim of that space with a code the person gave
// (when the fleet is another incarnation, or the device was marked), and by `fleets delete` run on this machine.

import { existsSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadConfig, updateConfig, type Config, type DeviceEntry } from "./config.ts";
import { FleetTrust } from "./fleet-trust.ts";

/** What a gateway says when it has no such fleet. (For a device that asks about its own place it says "none", as it does of a device that was removed: see `fleetStanding`.) */
export function isFleetGone(status: number, json: unknown): boolean {
  const error = (json as { error?: unknown } | null | undefined)?.error;
  return status === 404 && typeof error === "string" && /no such fleet/i.test(error);
}

interface Answer {
  status: number;
  json: any;
}

async function ask(gateway: string, device: { deviceId: string; token: string }, path: string): Promise<Answer | undefined> {
  try {
    const res = await fetch(gateway + path, {
      method: "GET",
      headers: { "x-prime-device": device.deviceId, "x-device-token": device.token },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    return { status: res.status, json };
  } catch {
    return undefined;
  }
}

/** The fleet's incarnation as the gateway shows it to a device that holds an invite of it (the chain behind the code is public to its holder). */
export async function incarnationBehindInvite(gateway: string, device: { deviceId: string; token: string }, fleet: string, invitePub: string): Promise<string | undefined> {
  const a = await ask(gateway, device, "/fleets/" + encodeURIComponent(fleet) + "/roster?invite=" + encodeURIComponent(invitePub));
  return a && a.status === 200 && typeof a.json?.incarnation === "string" && a.json.incarnation !== "" ? a.json.incarnation : undefined;
}

/**
 * What the fleet says this device is: a member, a caller, a join that waits, or nothing (no such fleet, or a fleet that does not have it: a deleted fleet and a
 * removed member look the same to the device, and either way its place is gone). `unknown`: the gateway did not say.
 */
export async function fleetStanding(gateway: string, device: { deviceId: string; token: string }, fleet: string): Promise<"member" | "pending" | "caller" | "none" | "unknown"> {
  const me = await ask(gateway, device, "/fleets/" + encodeURIComponent(fleet) + "/me");
  if (me === undefined) return "unknown";
  if (isFleetGone(me.status, me.json)) return "none";
  const status = me.status === 200 ? me.json?.status : undefined;
  return status === "member" || status === "pending" || status === "caller" || status === "none" ? status : "unknown";
}

export type ReuseVerdict = { reuse: true } | { reuse: false; why: string };

export interface ReuseQuestion {
  gateway: string;
  fleet: string;
  /** The identity found for the space, and what its device entry says of it. */
  device: { deviceId: string; token: string };
  entry: DeviceEntry | undefined;
  /** The public half of the invite the space joins with, when there is one: it is what lets the gateway show the fleet's incarnation to a device that is no member yet. */
  invitePub?: string;
}

/**
 * Whether a device identity that the gateway still knows may be used for this fleet.
 *
 * - one marked stale, or made for another fleet, is not used;
 * - one that was never a fleet's (no fleet on its entry) has nothing stale about it;
 * - one bound to an incarnation is used only if the fleet is that incarnation now;
 * - one that is not bound (made before this was recorded) is used only if the fleet knows the device (member, pending, caller) or the gateway says nothing
 *   of it: a device that is none of those is what a fleet made again leaves behind.
 */
export async function reusableFleetDevice(q: ReuseQuestion): Promise<ReuseVerdict> {
  if (q.entry?.fleet_stale === true) return { reuse: false, why: "it was found to have no place in its fleet any more" };
  if (q.entry?.fleet === undefined) return { reuse: true };
  if (q.entry.fleet !== q.fleet) return { reuse: false, why: "it belongs to the fleet " + q.entry.fleet };
  const bound = q.entry.fleet_incarnation;
  const current = q.invitePub !== undefined ? await incarnationBehindInvite(q.gateway, q.device, q.fleet, q.invitePub) : undefined;
  if (bound !== undefined && current !== undefined) {
    return bound === current ? { reuse: true } : { reuse: false, why: "it joined an earlier fleet of this name (the fleet was deleted and made again)" };
  }
  const standing = await fleetStanding(q.gateway, q.device, q.fleet);
  if (standing === "none") return { reuse: false, why: "the fleet does not know it (it may be an earlier fleet of this name that was deleted)" };
  return { reuse: true };
}

const sameGateway = (entry: string | undefined, gateway: string): boolean => entry === undefined || entry.replace(/\/+$/, "") === gateway.replace(/\/+$/, "");

/** The key file and the state one space of a fleet keeps, removed: its next join starts with a key pair of its own and no memory of the fleet (nothing of another space). */
export function dropMemberFiles(configPath: string, fleet: string, space: string): void {
  const dir = join(dirname(configPath), "fleets", fleet);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === space || name === space + ".key" || name.startsWith(space + ".key.")) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Mark ONE device entry stale: the fleet has no place for it (see the head of this file). Scoped to the gateway the answer came from. Nothing is deleted.
 * Returns whether an entry was marked.
 */
export function markDeviceStale(configPath: string, config: Config | undefined, deviceId: string, gateway: string): boolean {
  const mark = (c: Config): boolean => {
    const entry = c.devices[deviceId];
    if (entry === undefined || entry.fleet === undefined || entry.fleet_stale === true || !sameGateway(entry.gateway, gateway)) return false;
    entry.fleet_stale = true;
    return true;
  };
  const onDisk = existsSync(configPath) ? updateConfig(configPath, mark) : false;
  const held = config ? mark(config) : false;
  return onDisk || held;
}

/**
 * Take a device's mark off, as `markDeviceStale` put it on (same scope). Returns whether an entry was cleared.
 */
export function clearDeviceStale(configPath: string, config: Config | undefined, deviceId: string, gateway: string): boolean {
  const clear = (c: Config): boolean => {
    const entry = c.devices[deviceId];
    if (entry === undefined || entry.fleet_stale !== true || !sameGateway(entry.gateway, gateway)) return false;
    delete entry.fleet_stale;
    return true;
  };
  const onDisk = existsSync(configPath) ? updateConfig(configPath, clear) : false;
  const held = config ? clear(config) : false;
  return onDisk || held;
}

/** The incarnation of the fleet as a device the fleet lets in says it: a member's role answer, else a caller's read of the roster. undefined: the device is told neither. */
async function incarnationAsDevice(gateway: string, device: { deviceId: string; token: string }, fleet: string): Promise<string | undefined> {
  const role = await ask(gateway, device, "/fleets/" + encodeURIComponent(fleet) + "/role");
  if (role?.status === 200 && typeof role.json?.incarnation === "string" && role.json.incarnation !== "") return role.json.incarnation;
  const roster = await ask(gateway, device, "/fleets/" + encodeURIComponent(fleet) + "/roster");
  return roster?.status === 200 && typeof roster.json?.incarnation === "string" && roster.json.incarnation !== "" ? roster.json.incarnation : undefined;
}

/**
 * Look again at a device that was marked stale. A mark is not signed evidence and deletes nothing, so it can be taken off: when the fleet now says the device is
 * a member, a caller, or waiting, and the fleet is the incarnation the device was bound to (or it was bound to none), the mark is cleared. A device bound to an
 * incarnation that the fleet does not show (a fleet made again, or no answer that says) stays marked. Returns whether it was cleared.
 */
export async function recheckStaleDevice(configPath: string, config: Config | undefined, device: { deviceId: string; token: string }, gateway: string, fleet: string): Promise<boolean> {
  const standing = await fleetStanding(gateway, device, fleet);
  if (standing !== "member" && standing !== "pending" && standing !== "caller") return false;
  const bound = (existsSync(configPath) ? loadConfig(configPath) : config)?.devices[device.deviceId]?.fleet_incarnation ?? config?.devices[device.deviceId]?.fleet_incarnation;
  if (bound !== undefined) {
    const now = await incarnationAsDevice(gateway, device, fleet);
    if (now !== bound) return false;
  }
  return clearDeviceStale(configPath, config, device.deviceId, gateway);
}

/** Whether a device entry of this config is marked stale. Read from disk: another command or the agent may have marked it. */
export function deviceIsStale(entry: DeviceEntry | undefined): boolean {
  return entry?.fleet_stale === true;
}

/**
 * What `fleets delete` leaves of a fleet on this machine: the spaces this machine has in it (on this gateway) have their device entries marked stale and their
 * own key and state files removed, one space at a time. Another gateway's fleet of the same name, other spaces, and the owner key are not touched.
 */
export function forgetDeletedFleet(configPath: string, config: Config, fleet: string, gateway: string): { devices: number; spaces: string[] } {
  const spaces = new Set<string>();
  const collect = (c: Config): void => {
    for (const [name, space] of Object.entries(c.spaces ?? {})) if (space.fleet === fleet && sameGateway(space.gateway, gateway)) spaces.add(name);
    for (const entry of Object.values(c.devices ?? {})) if (entry.fleet === fleet && entry.space !== undefined && sameGateway(entry.gateway, gateway)) spaces.add(entry.space);
  };
  const mark = (c: Config): number => {
    let n = 0;
    for (const entry of Object.values(c.devices ?? {})) {
      if (entry.fleet === fleet && entry.fleet_stale !== true && sameGateway(entry.gateway, gateway)) {
        entry.fleet_stale = true;
        delete entry.fleet_incarnation;
        n++;
      }
    }
    return n;
  };
  collect(config);
  const onDisk = existsSync(configPath)
    ? updateConfig(configPath, (c) => {
        collect(c);
        return mark(c);
      })
    : 0;
  const held = mark(config);
  for (const space of spaces) dropMemberFiles(configPath, fleet, space);
  try {
    rmdirSync(join(dirname(configPath), "fleets", fleet));
  } catch {
    // other spaces' files are there (or nothing is): it stays
  }
  return { devices: Math.max(onDisk, held), spaces: [...spaces].sort() };
}

/**
 * Whether the files a space keeps for a fleet (its key pair, its pins) are of an earlier fleet of the name, said by what this machine knows: a device entry of
 * the space that was marked stale, or an incarnation (the device's binding, else the one the key file's trust record learnt) that is not `current`. Asked right
 * before a fresh claim, whether or not the gateway still knows the old device. undefined: nothing says they are stale.
 */
export function memberFilesAreStale(configPath: string, config: Config, fleet: string, space: string, current: string | undefined): string | undefined {
  let bound: string | undefined;
  for (const entry of Object.values(config.devices ?? {})) {
    if (entry.fleet !== fleet || entry.space !== space) continue;
    if (entry.fleet_stale === true) return "its device was found to have no place in the fleet any more";
    bound ??= entry.fleet_incarnation;
  }
  const keyFile = join(dirname(configPath), "fleets", fleet, space + ".key");
  if (bound === undefined && existsSync(keyFile + ".trust.json")) bound = FleetTrust.beside(keyFile).incarnation;
  if (bound !== undefined && current !== undefined && bound !== current) return "they are of an earlier fleet of this name (the fleet was deleted and made again)";
  return undefined;
}
