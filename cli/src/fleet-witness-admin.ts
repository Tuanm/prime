// Registering a fleet's owner key at the witness.
//
// A witness holds the checkpoints of the fleets whose owner it knows. The owners are an allow-list the witness's admin keeps, through
// `POST <witness>/owners` with the admin's bearer token (see api/witness/README.md). The token is the operator's, on the operator's
// machine only: it is read from PRIME_WITNESS_ADMIN_TOKEN, or from the file PRIME_FLEET_WITNESS_ADMIN_FILE names (default
// ~/.config/prime/witness-admin-token), and never from the command line. A fleet's gateway never holds it.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WITNESS_ADMIN_TOKEN_ENV = "PRIME_WITNESS_ADMIN_TOKEN";
export const WITNESS_ADMIN_FILE_ENV = "PRIME_FLEET_WITNESS_ADMIN_FILE";

export function witnessAdminTokenFile(env: Record<string, string | undefined> = process.env): string {
  return env[WITNESS_ADMIN_FILE_ENV] || join(homedir(), ".config", "prime", "witness-admin-token");
}

/** The admin's bearer token, or undefined when this machine has none. */
export function witnessAdminToken(env: Record<string, string | undefined> = process.env): string | undefined {
  const fromEnv = env[WITNESS_ADMIN_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const file = witnessAdminTokenFile(env);
  if (!existsSync(file)) return undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export type OwnerRegistration =
  | { status: "registered" }
  /** This machine has no admin token: nothing was sent. */
  | { status: "no-token" }
  | { status: "failed"; error: string };

/** The label the witness shows for an owner: printable text, at most 100 characters. */
export function ownerLabel(fleet: string): string {
  return ("prime fleet " + fleet).slice(0, 100);
}

/**
 * Tell the witness this owner key may have a fleet there. Never throws: a witness that is down or says no must not stop the command
 * that asked (the witness never stops a fleet), so what happened is returned.
 */
export async function registerWitnessOwner(witness: string, owner: string, label: string, env: Record<string, string | undefined> = process.env): Promise<OwnerRegistration> {
  const token = witnessAdminToken(env);
  if (token === undefined) return { status: "no-token" };
  try {
    const res = await fetch(witness + "/owners", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ owner, label }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return { status: "registered" };
    const said = await res.text().then((t) => t.slice(0, 120), () => "");
    return { status: "failed", error: "the witness answered " + res.status + (said ? " " + said : "") };
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : String(err) };
  }
}
