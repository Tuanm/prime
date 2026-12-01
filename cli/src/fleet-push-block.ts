// What holds a space's rounds because of a push (see PushEngine.blocked), kept beside the member's key file so that `prime fleets status` can say it
// plainly: a held space publishes nothing, and a person has to be able to see why and what to do about it.

import { existsSync, readFileSync, rmSync } from "node:fs";

import { writeFileAtomic } from "./atomic-write.ts";

export type PushBlockReason = "unresolved" | "host-write-anomaly" | "ledger-full" | "journal-unreadable" | "invalid-entry";

export interface PushBlockNote {
  reason: PushBlockReason;
  detail: string;
  pushId?: string;
  /** When this state was first written (the same state again keeps it). */
  since: number;
}

const REASONS: readonly string[] = ["unresolved", "host-write-anomaly", "ledger-full", "journal-unreadable", "invalid-entry"];

export function pushBlockFile(keyFile: string): string {
  return keyFile + ".push-held.json";
}

export function readPushBlock(keyFile: string): PushBlockNote | undefined {
  const file = pushBlockFile(keyFile);
  if (!existsSync(file)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PushBlockNote> | null;
    if (!raw || typeof raw.reason !== "string" || !REASONS.includes(raw.reason) || typeof raw.detail !== "string" || typeof raw.since !== "number") return undefined;
    return { reason: raw.reason as PushBlockReason, detail: raw.detail, since: raw.since, ...(typeof raw.pushId === "string" ? { pushId: raw.pushId } : {}) };
  } catch {
    return undefined;
  }
}

/** Write the held state down, or remove it (`undefined`). Never throws: the log line says it already. */
export function writePushBlock(keyFile: string, block: { reason: PushBlockReason; detail: string; pushId?: string } | undefined, now: number = Date.now()): void {
  try {
    if (block === undefined) {
      rmSync(pushBlockFile(keyFile), { force: true });
      return;
    }
    const had = readPushBlock(keyFile);
    const same = had !== undefined && had.reason === block.reason && had.pushId === block.pushId;
    const note: PushBlockNote = { reason: block.reason, detail: block.detail.slice(0, 500), since: same ? had.since : now, ...(block.pushId !== undefined ? { pushId: block.pushId } : {}) };
    if (same && had.detail === note.detail) return;
    writeFileAtomic(pushBlockFile(keyFile), JSON.stringify(note, null, 2) + "\n", 0o600);
  } catch {
    // A file that cannot be written leaves the log line.
  }
}

/** What a person can do about each reason. */
export function pushBlockHint(note: PushBlockNote, fleet: string, space: string): string {
  const clear = "prime fleets push " + fleet + " --clear " + (note.pushId ?? "<pushId>") + " --space " + space;
  switch (note.reason) {
    case "host-write-anomaly":
      return "inspect the work tree (a directory was swapped, or a file changed under the push), then: " + clear + "   (--discard drops only the journal and keeps the backups). The space gives up its place in the fleet after ten minutes so that another member can take over";
    case "journal-unreadable":
      return "the journal of a push cannot be read; look at the push directory of this member, then: " + clear + " --discard";
    case "invalid-entry":
      return "the push cannot be listed in the fleet's ledger: the clocks of the caller and of this member are to agree within 10 minutes (fix the time of the device that is ahead). It clears by itself when the clocks agree. The space gives up its place in the fleet after ten minutes so that another member can take over";
    case "ledger-full":
      return "the fleet's push ledger is full; it clears by itself as pushes expire (a day at most) and the push is published then. The space gives up its place in the fleet after ten minutes so that another member can take over";
    case "unresolved":
      return "the fleet could not be asked what became of the push; it is asked again every round and the hold clears by itself. The space gives up its place in the fleet after ten minutes so that another member can take over";
  }
}
