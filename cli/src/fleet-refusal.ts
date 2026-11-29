// What the agent found when it read a member's roster and did not accept it, kept beside the member's key file so that `prime fleets status` and
// `prime fleets agent` can say it plainly: a space whose roster is refused lists nobody, and a person must be able to see why and what to do.

import { existsSync, readFileSync, rmSync } from "node:fs";

import { writeFileAtomic } from "./atomic-write.ts";

/** One refusal of a member's roster. */
export interface RosterRefusal {
  /** When it was first found (this message, not the last time it was found again). */
  at: number;
  fleet: string;
  device: string;
  /** The words of the refusal (it names the keys the roster has and the ones this member holds, for a roster that gives its place to other keys). */
  message: string;
  /** The rule that refused (`m3-other-xpub`, `late-claim`, ...), when there is one. */
  code?: string;
}

export function refusalFile(keyFile: string): string {
  return keyFile + ".refused.json";
}

/** What is kept for this member, or undefined: nothing, or a file that is not a refusal. */
export function readRosterRefusal(keyFile: string): RosterRefusal | undefined {
  const file = refusalFile(keyFile);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<RosterRefusal> | null;
    if (!raw || typeof raw.message !== "string" || typeof raw.at !== "number" || typeof raw.fleet !== "string" || typeof raw.device !== "string") return undefined;
    return { at: raw.at, fleet: raw.fleet, device: raw.device, message: raw.message, ...(typeof raw.code === "string" ? { code: raw.code } : {}) };
  } catch {
    return undefined;
  }
}

/** Write a refusal down. The same words again keep the time they were first found. Never throws: a file that cannot be written leaves the log line. */
export function noteRosterRefusal(keyFile: string, refusal: Omit<RosterRefusal, "at">, now: number = Date.now()): void {
  try {
    const had = readRosterRefusal(keyFile);
    if (had !== undefined && had.message === refusal.message && had.fleet === refusal.fleet && had.device === refusal.device) return;
    writeFileAtomic(refusalFile(keyFile), JSON.stringify({ ...refusal, at: now }, null, 2) + "\n", 0o600);
  } catch {
    // Said in the agent's log already.
  }
}

/** The roster was read and accepted: what was kept of an earlier refusal is not true any more. */
export function clearRosterRefusal(keyFile: string): void {
  try {
    rmSync(refusalFile(keyFile), { force: true });
  } catch {
    // A file that cannot be removed is shown until it can.
  }
}

/**
 * The lines that say a refusal, and what to do. `own` is this member's keys as fingerprints, for the command that asks the operator to sign them
 * (the roster is the owner's: only the owner can change who a device's keys are).
 */
export function refusalLines(r: RosterRefusal, space: string, own?: { key: string; signingKey: string }): string[] {
  const lines = ["ROSTER REFUSED (since " + new Date(r.at).toISOString() + ") for " + r.fleet + ": " + r.message];
  lines.push("  this machine's space lists nobody for this fleet until the roster is one it accepts (calls to the fleet are refused here)");
  if (r.code === "m3-other-xpub" || r.code === "m3-other-spub") {
    lines.push("  the roster is signed by the owner, so check with the operator whether these keys were meant");
    if (own !== undefined) {
      lines.push("  this machine holds key " + own.key + ", signing key " + own.signingKey + "; if the operator means them, they sign them:");
      lines.push("    prime fleets approve " + r.fleet + " --member " + r.device + " --key " + own.key + " --signing-key " + own.signingKey + " --rotate");
    }
  } else {
    lines.push("  compare it with what the operator sees: prime fleets roster show " + r.fleet + " --space " + space);
  }
  return lines;
}
