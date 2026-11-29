// Letting this machine's own caller key call a space of a fleet it is a member of.
//
// A space is told by its host which keys may sign calls to it (its callers file, in a directory the space can read and not write).
// A member that is pinned to a fleet's signed roster enforces that file and the roster's own list whatever is in them, so the
// machine's key is let in at once: the one that made the space could not call it otherwise, and the key is its own.

import { existsSync } from "node:fs";

import { addCaller, loadOrCreateCallerKey } from "./caller-key.ts";
import { FleetTrust } from "./fleet-trust.ts";

/** The label of the host's own key in a space's callers file. */
export const HOST_CALLER_LABEL = "host";

/** The environment variable that stops the agent from enrolling the host's key by itself (`0`). */
export const ENROL_HOST_ENV = "PRIME_FLEET_ENROL_HOST";

/** Whether the agent may put the host's key into a space's callers file itself. */
export function agentMayEnrolHost(env: Record<string, string | undefined> = process.env): boolean {
  const asked = env[ENROL_HOST_ENV]?.trim().toLowerCase();
  return asked !== "0" && asked !== "false" && asked !== "off" && asked !== "no";
}

/**
 * Allow this machine's caller key in the callers file, when there is none. A file that is there is left as it is: a key
 * that was revoked stays revoked, and what someone listed stays. Returns whether the key was put in.
 * Throws when the key or the file cannot be written (the caller says so and carries on).
 */
export function enrolHostCaller(file: string): boolean {
  if (existsSync(file)) return false;
  addCaller(file, { pub: loadOrCreateCallerKey().publicKey, label: HOST_CALLER_LABEL });
  return true;
}

/**
 * Whether this member has taken the fleet's signed roster into account: an owner is pinned in its trust file, or it has seen a signed
 * roster. That is what makes its space enforce (see `FleetCallersFile.enforce`), and the only time its own key is let in by itself.
 * A trust file that cannot be read says no.
 */
export function memberIsPinned(keyFile: string): boolean {
  try {
    const trust = FleetTrust.beside(keyFile);
    return trust.ownerFp !== undefined || trust.rosterHead !== undefined;
  } catch {
    return false;
  }
}
