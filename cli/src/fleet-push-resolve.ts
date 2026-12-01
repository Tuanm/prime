// What an operator does about a push the agent could not settle (a journal in `anomaly`): on the member's own host, with no call to the gateway, they either
// run the checked rollback again, or drop the journal and keep the backups. Done by `prime fleets push <fleet> --clear <pushId> [--discard]`, in the
// command's own process under the member's apply lock; the agent sees the journal gone at its next round and lets the space go on.

import { existsSync } from "node:fs";
import { join } from "node:path";

import { writePushBlock } from "./fleet-push-block.ts";
import { withApplyLock } from "./fleet-sync.ts";
import { fsyncDirsOf, journalPath, listJournals, pushDir, purgePush, rollbackItems, writeJournal } from "./push/apply-fs.ts";
import { rmSync } from "node:fs";

export type ClearOutcome =
  | { done: "rolled-back"; restored: number; kept: string[] }
  | { done: "discarded"; backups: string | null }
  /** The rollback met an anomaly again: nothing more was changed. `detail` names the paths. */
  | { done: "anomaly"; detail: string }
  /** There is no such held push (or it is not one an operator settles). */
  | { done: "not-held"; detail: string };

/** The push ids this member holds in `anomaly`. */
export function anomalies(gitDir: string): Array<{ pushId: string; note: string | undefined }> {
  return listJournals(gitDir).journals.filter((j) => j.phase === "anomaly").map((j) => ({ pushId: j.pushId, note: j.note }));
}

/**
 * Clear a held push. Without `discard` the rollback runs again with every one of its checks (a parent that is a link or missing while an original waits
 * stops it, and the journal stays an anomaly); with it only the journal is removed, and the backups are kept where they are (their directory is returned).
 */
export async function clearHeldPush(gitDir: string, work: string, pushId: string, options: { discard?: boolean; keyFile?: string } = {}): Promise<ClearOutcome> {
  const outcome = await clearIn(gitDir, work, pushId, options);
  // The hold that was written down goes with the last journal of the space (the agent's next round removes one that is stale).
  if ((outcome.done === "rolled-back" || outcome.done === "discarded") && options.keyFile !== undefined) {
    // The record names the last hold the agent set, which may not be this push's: it goes only when no journal is left at all.
    const left = listJournals(gitDir);
    if (left.journals.length === 0 && left.unreadable.length === 0 && left.dirError === undefined) writePushBlock(options.keyFile, undefined);
  }
  return outcome;
}

async function clearIn(gitDir: string, work: string, pushId: string, options: { discard?: boolean }): Promise<ClearOutcome> {
  return withApplyLock(gitDir, async (): Promise<ClearOutcome> => {
    const { journals, unreadable } = listJournals(gitDir);
    const unreadableHere = unreadable.includes(pushId);
    const journal = journals.find((j) => j.pushId === pushId);
    if (!journal && !(unreadableHere && options.discard === true)) {
      return { done: "not-held", detail: unreadableHere ? "its journal cannot be read: only --discard can drop it" : "this member holds no push " + pushId };
    }
    if (journal && journal.phase !== "anomaly") {
      return { done: "not-held", detail: "the push is " + journal.phase + ", which the agent settles itself; only an anomaly is cleared by hand" };
    }
    if (options.discard === true) {
      rmSync(journalPath(gitDir, pushId), { force: true });
      const backups = join(pushDir(gitDir, pushId), "b");
      return { done: "discarded", backups: existsSync(backups) ? backups : null };
    }
    const held = journal!;
    try {
      held.phase = "rolling-back";
      writeJournal(gitDir, held);
      const result = rollbackItems(gitDir, work, held);
      fsyncDirsOf(work, held);
      purgePush(gitDir, pushId, { journal: true });
      return { done: "rolled-back", restored: result.restored, kept: result.kept };
    } catch (err) {
      // Back to an anomaly, with what stopped it: nothing was purged.
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      held.phase = "anomaly";
      held.note = "the push could not be put back: " + detail;
      try {
        writeJournal(gitDir, held);
      } catch {
        // The detail below says it.
      }
      return { done: "anomaly", detail };
    }
  });
}
