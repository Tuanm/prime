// What a member's publishing has to say that a person must be able to find: a publish that does not go through, a tree that
// is close to the gateway's cap, and files that were moved aside so the fleet's state could be written over them.
//
// A primary whose publish was refused kept the lease and tried again every round, and the only trace was a field of the
// agent's state file: the work was never published and nobody was told. These are kept beside the member's key file (as
// a refused roster is, see fleet-refusal.ts) so that `prime fleets status` can say them, and the agent's log says each
// cause once (and again, ever more rarely, while it lasts).
import { existsSync, readFileSync, rmSync } from "node:fs";

import { writeFileAtomic } from "./atomic-write.ts";
import { withDirLockSync } from "./dir-lock.ts";
import { deletedPercent } from "./fleet-mass-delete.ts";
import { describeDirs, formatBytes, type DirSize } from "./fleet-tree-size.ts";

/**
 * Why a publish does not go through: the work is too big for the fleet, the work dir is empty over a fleet that holds files, the snapshot
 * would delete most of the fleet's files, or it fails again and again for another reason.
 */
export type BlockReason = "too-big" | "failing" | "empty" | "mass-delete";

export interface PublishBlocked {
  reason: BlockReason;
  /** The words of the last failure. */
  message: string;
  /** When the first publish failed that has not been followed by one that went through: the member holds unpublished changes from then. */
  since: number;
  /** The last publish that failed. */
  lastAt: number;
  /** How many rounds in a row have failed. */
  rounds: number;
  /** For `too-big`: the size that was refused (stored bytes), what it is held against, and whether it was the whole tree or the change. */
  bytes?: number;
  cap?: number;
  whole?: boolean;
  /** For `too-big`: where the bytes are. */
  top?: DirSize[];
  /** For `mass-delete`: how many files the snapshot would delete, how many the fleet holds, and the first few of the files that would go. */
  deleted?: number;
  held?: number;
  sample?: string[];
  hint: string;
  /** What the log was last told: the cause (without its numbers), when, and how many times. */
  said?: { key: string; at: number; times: number };
}

export interface HeadroomNote {
  /** `near`: the whole tree is at 80% of the cap or more. `over`: it is projected to be past it. */
  level: "near" | "over";
  since: number;
  /** The whole tree's stored size and the cap it is held against. */
  bytes: number;
  cap: number;
  top: DirSize[];
  /** Not a sealed size: the last whole tree's plus what the changes since cost (an upper bound). */
  projected?: boolean;
}

export interface KeptNote {
  at: number;
  /** What brought the member up to date: its promotion to primary, `prime fleets sync`, or a replica that follows every snapshot. */
  how: "promotion" | "sync" | "mirror";
  /** The folder the files were moved to, how many there are, how many bytes they hold, and the first few names. */
  to: string;
  moved: number;
  bytes: number;
  sample: string[];
}

export interface PublishNotes {
  blocked?: PublishBlocked;
  headroom?: HeadroomNote;
  /** The moves aside, newest last. */
  kept?: KeptNote[];
}

/** The share of the cap at which a whole tree is said to be close to it, and the share it has to fall under to be forgotten (so a tree that hovers does not repeat itself). */
export const HEADROOM_WARN = 0.8;
export const HEADROOM_CLEAR = 0.75;
/** A publish that fails for another reason than size is said to be blocked after this many rounds in a row. */
export const FAILING_ROUNDS = 3;
/** The log repeats a cause after this long, then after twice, and so on up to the longest. */
export const SAY_AGAIN_MS = 10 * 60_000;
export const SAY_AGAIN_MAX_MS = 6 * 60 * 60_000;
const KEPT_KEEP = 5;
/** A move aside is shown for this long; after it the files are the person's to have found. */
export const KEPT_SHOWN_MS = 7 * 24 * 3600_000;

export function notesFile(keyFile: string): string {
  return keyFile + ".publish.json";
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDirs = (v: unknown): v is DirSize[] => Array.isArray(v) && v.every((d) => d && typeof d.path === "string" && isNumber(d.bytes));

/** What is kept for this member; whatever is not in the shape that is written is left out. Never throws. */
export function readPublishNotes(keyFile: string, now: number = Date.now()): PublishNotes {
  const file = notesFile(keyFile);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> | null;
    const out: PublishNotes = {};
    const b = raw?.blocked as Partial<PublishBlocked> | undefined;
    if (b && (b.reason === "too-big" || b.reason === "failing" || b.reason === "empty" || b.reason === "mass-delete") && typeof b.message === "string" && isNumber(b.since) && isNumber(b.lastAt) && typeof b.hint === "string") {
      out.blocked = {
        reason: b.reason,
        message: b.message,
        since: b.since,
        lastAt: b.lastAt,
        rounds: isNumber(b.rounds) ? b.rounds : 1,
        ...(isNumber(b.bytes) ? { bytes: b.bytes } : {}),
        ...(isNumber(b.cap) ? { cap: b.cap } : {}),
        ...(typeof b.whole === "boolean" ? { whole: b.whole } : {}),
        ...(isDirs(b.top) ? { top: b.top } : {}),
        ...(isNumber(b.deleted) ? { deleted: b.deleted } : {}),
        ...(isNumber(b.held) ? { held: b.held } : {}),
        ...(Array.isArray(b.sample) ? { sample: b.sample.filter((x): x is string => typeof x === "string") } : {}),
        hint: b.hint,
        ...(b.said && typeof b.said.key === "string" && isNumber(b.said.at) && isNumber(b.said.times) ? { said: { key: b.said.key, at: b.said.at, times: b.said.times } } : {}),
      };
    }
    const h = raw?.headroom as Partial<HeadroomNote> | undefined;
    if (h && (h.level === "near" || h.level === "over") && isNumber(h.since) && isNumber(h.bytes) && isNumber(h.cap) && isDirs(h.top)) {
      out.headroom = { level: h.level, since: h.since, bytes: h.bytes, cap: h.cap, top: h.top, ...(h.projected === true ? { projected: true } : {}) };
    }
    if (Array.isArray(raw?.kept)) {
      const kept = (raw!.kept as Array<Partial<KeptNote>>).filter(
        (k) => k && isNumber(k.at) && (k.how === "promotion" || k.how === "sync" || k.how === "mirror") && typeof k.to === "string" && isNumber(k.moved) && isNumber(k.bytes) && Array.isArray(k.sample),
      ) as KeptNote[];
      kept.splice(0, kept.length, ...kept.filter((k) => now - k.at < KEPT_SHOWN_MS));
      if (kept.length > 0) out.kept = kept.map((k) => ({ at: k.at, how: k.how, to: k.to, moved: k.moved, bytes: k.bytes, sample: k.sample.filter((s) => typeof s === "string") }));
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Read the notes, change them and write them back, under a lock of their own: the agent and `prime fleets sync` both keep notes. A lock
 * that cannot be taken (a holder that hangs) leaves the change out: a note is kept as well as it can be, never at the cost of a round.
 */
function updateNotes<T>(keyFile: string, change: (notes: PublishNotes) => { notes: PublishNotes; result: T }, fallback: T): T {
  try {
    return withDirLockSync(
      keyFile + ".publish.lock",
      () => {
        const { notes, result } = change(readPublishNotes(keyFile));
        writeNotes(keyFile, notes);
        return result;
      },
      { waitMs: 1000, staleMs: 10_000 },
    );
  } catch {
    return fallback;
  }
}

/** Write the notes down (the file goes when there is nothing in them). Never throws: what cannot be written was said in the log. */
function writeNotes(keyFile: string, notes: PublishNotes): void {
  const file = notesFile(keyFile);
  try {
    if (notes.blocked === undefined && notes.headroom === undefined && (notes.kept ?? []).length === 0) rmSync(file, { force: true });
    else writeFileAtomic(file, JSON.stringify(notes, null, 2) + "\n", 0o600);
  } catch {
    // A note that cannot be kept is still in the log.
  }
}

/** The cause of a failure without the numbers in it (a tree that grows by a megabyte is the same cause). */
export function causeKey(reason: BlockReason, message: string): string {
  // The files named in a mass deletion change as it grows: that is not another cause.
  if (reason === "mass-delete") return reason;
  // Numbers and ids (a hash, an object id, a fork id) are not the cause: a message that carries one is the same cause every round.
  return reason + ":" + message.replace(/\b[0-9a-f]{7,}\b/gi, "#").replace(/\d+(\.\d+)?/g, "#").slice(0, 300);
}

/** Whether the log is told of this cause now: a new cause at once, the same one again after a wait that doubles each time. */
export function saysAgain(said: PublishBlocked["said"], key: string, now: number): boolean {
  if (said === undefined || said.key !== key) return true;
  const wait = Math.min(SAY_AGAIN_MS * 2 ** Math.max(0, said.times - 1), SAY_AGAIN_MAX_MS);
  return now - said.at >= wait;
}

export const TOO_BIG_HINT =
  "move or remove the directories named from the work tree (a .gitignore does not drop what the fleet already holds: once the files are gone the next publish deletes them from the fleet), " +
  "then add them to .gitignore (target/, node_modules/, a cache directory) so they do not come back; a file left out as a secret is handled with 'prime fleets secrets'; see \"When the work tree is too big\" in docs/fleets.md";
export const EMPTY_HINT =
  "mount the work dir again (or restore its files): an empty work dir is almost always a mount that is missing, and publishing it would delete every file of every replica. To really delete everything, run 'prime fleets sync <fleet> --space <space> --allow-empty' on this member";
export const MASS_DELETE_HINT =
  "check that the work dir is the right one and is mounted, and restore the files if they were removed by mistake. To really delete them on every member, run 'prime fleets sync <fleet> --space <space> --allow-mass-delete' on this member (once; the agent never does)";
export const FAILING_HINT = "the publish is tried again every round, and this member keeps the lease meanwhile; the error above says what stops it (docs/fleets.md, \"When a publish does not go through\")";

export interface PublishFailure {
  reason: BlockReason;
  message: string;
  bytes?: number;
  cap?: number;
  whole?: boolean;
  top?: DirSize[];
  deleted?: number;
  held?: number;
  sample?: string[];
  /** When the first publish of the run of failures failed, and how many rounds that run has had, when the caller knows (a record that is first written late would start late). */
  since?: number;
  rounds?: number;
}

/**
 * Keep a failed publish. The record keeps the first time it failed (the changes are unpublished from then), and the log
 * is told when the cause is new or has gone on for a while: the lines to log are returned, empty when it has been said lately.
 */
export function recordPublishFailure(keyFile: string, failure: PublishFailure, now: number = Date.now()): string[] {
  return updateNotes(
    keyFile,
    (notes) => {
      const had = notes.blocked;
      const key = causeKey(failure.reason, failure.message);
      const say = saysAgain(had?.said, key, now);
      const blocked: PublishBlocked = {
        reason: failure.reason,
        message: failure.message,
        since: Math.min(had?.since ?? Infinity, failure.since ?? now),
        lastAt: now,
        rounds: had ? Math.max(had.rounds + 1, failure.rounds ?? 0) : (failure.rounds ?? 1),
        ...(failure.bytes !== undefined ? { bytes: failure.bytes } : {}),
        ...(failure.cap !== undefined ? { cap: failure.cap } : {}),
        ...(failure.whole !== undefined ? { whole: failure.whole } : {}),
        ...(failure.top !== undefined && failure.top.length > 0 ? { top: failure.top } : {}),
        ...(failure.deleted !== undefined ? { deleted: failure.deleted } : {}),
        ...(failure.held !== undefined ? { held: failure.held } : {}),
        ...(failure.sample !== undefined && failure.sample.length > 0 ? { sample: failure.sample } : {}),
        hint: failure.reason === "too-big" ? TOO_BIG_HINT : failure.reason === "empty" ? EMPTY_HINT : failure.reason === "mass-delete" ? MASS_DELETE_HINT : FAILING_HINT,
        said: say ? { key, at: now, times: had?.said?.key === key ? had.said.times + 1 : 1 } : had!.said!,
      };
      return { notes: { ...notes, blocked }, result: say ? blockedLog(blocked, now) : [] };
    },
    [],
  );
}

/** A publish went through (or there is nothing left to publish): what was kept of a failure goes. The record is returned when there was one. */
export function clearPublishFailure(keyFile: string): PublishBlocked | undefined {
  // Nothing recorded is nothing to lock for: a round with nothing to publish asks every minute.
  if (readPublishNotes(keyFile).blocked === undefined) return undefined;
  return updateNotes<PublishBlocked | undefined>(
    keyFile,
    (notes) => {
      const { blocked, ...rest } = notes;
      return { notes: rest, result: blocked };
    },
    undefined,
  );
}

/** What the size is said as: `tree 1.24 GiB stored > cap 512 MiB`. */
function sizeWords(b: Pick<PublishBlocked, "bytes" | "cap" | "whole">): string | undefined {
  if (b.bytes === undefined || b.cap === undefined) return undefined;
  return (b.whole === false ? "change " : "tree ") + formatBytes(b.bytes) + " stored > cap " + formatBytes(b.cap);
}

/** What a mass deletion is said as: `412 of 600 files would be deleted (69%)`. */
function deleteWords(b: Pick<PublishBlocked, "deleted" | "held">): string | undefined {
  if (b.deleted === undefined || b.held === undefined) return undefined;
  return b.deleted + " of " + b.held + " files would be deleted (" + deletedPercent(b.held, b.deleted) + "%)";
}

/** What a failure says without the directories and the way out that a too-big refusal appends (the notes say those themselves). */
function brief(b: Pick<PublishBlocked, "reason" | "message">): string {
  const cut = b.reason === "too-big" ? b.message.indexOf(". Largest in the tree") : -1;
  return cut >= 0 ? b.message.slice(0, cut) : b.message;
}

/** The lines the agent's log gets for a blocked publish. */
export function blockedLog(b: PublishBlocked, now: number): string[] {
  const lines = ["PUBLISH BLOCKED since " + new Date(b.since).toISOString() + (sizeWords(b) ? ": " + sizeWords(b) : deleteWords(b) ? ": " + deleteWords(b) : "") + " (" + b.rounds + " round" + (b.rounds === 1 ? "" : "s") + "): " + brief(b)];
  if (b.top && b.top.length > 0) lines.push("largest in the tree (stored size): " + describeDirs(b.top));
  lines.push("this primary keeps the lease and holds unpublished changes since " + new Date(b.since).toISOString() + (now - b.since >= 60_000 ? " (" + ago(now - b.since) + ")" : "") + ": the fleet's other members do not have them");
  lines.push("to fix: " + b.hint);
  return lines;
}

/** The lines `prime fleets status` shows for a blocked publish. */
export function blockedStatusLines(b: PublishBlocked, now: number): string[] {
  const head = "PUBLISH BLOCKED since " + new Date(b.since).toISOString() + " (" + ago(now - b.since) + ")" + (sizeWords(b) ? ": " + sizeWords(b) : deleteWords(b) ? ": " + deleteWords(b) : ": " + (b.reason === "failing" ? "the publish fails every round" : b.reason === "empty" ? "the work dir is empty and the fleet holds files" : b.reason === "mass-delete" ? "the snapshot would delete most of the fleet's files" : "the snapshot is too big"));
  const lines = [head];
  lines.push("  this primary holds unpublished changes since " + new Date(b.since).toISOString() + ": the fleet and its other members do not have them. It keeps the lease (letting go would hand the fleet to a member without them)");
  if (b.top && b.top.length > 0) {
    lines.push("  largest in the tree (stored size):");
    for (const d of b.top) lines.push("    " + (d.path === "." ? "(spread over the whole tree)" : d.path) + "  " + formatBytes(d.bytes));
  }
  lines.push("  last error (" + b.rounds + " round" + (b.rounds === 1 ? "" : "s") + " in a row, the last " + ago(now - b.lastAt) + "): " + brief(b));
  lines.push("  to fix: " + b.hint);
  return lines;
}

/**
 * The size of the whole tree, kept so that a crossing of the line is said once: the lines to log are returned, empty when there is nothing
 * new to say. `projected` says the size is the last whole tree's plus the changes since (an upper bound), not a sealed whole tree's.
 */
export function recordHeadroom(keyFile: string, size: { bytes: number; cap: number; top: DirSize[]; projected?: boolean }, now: number = Date.now()): string[] {
  const ratio = size.cap > 0 ? size.bytes / size.cap : 0;
  const level: HeadroomNote["level"] | undefined = ratio > 1 ? "over" : ratio >= HEADROOM_WARN ? "near" : undefined;
  // Nothing to say, nothing recorded: no lock for the common round.
  if (level === undefined && readPublishNotes(keyFile).headroom === undefined) return [];
  return updateNotes(
    keyFile,
    (notes) => {
      const had = notes.headroom;
      if (level === undefined) {
        // Under the line again: forgotten once it is clearly under, so that a tree that hovers at it is not said again and again.
        if (had !== undefined && ratio < HEADROOM_CLEAR) {
          const { headroom: _gone, ...rest } = notes;
          return { notes: rest, result: [] };
        }
        return { notes, result: [] };
      }
      const worse = had === undefined || (had.level === "near" && level === "over");
      // Where the bytes are is looked up now and then: what an earlier look found stays until a newer one does.
      const top = size.top.length > 0 ? size.top : (had?.top ?? []);
      const note: HeadroomNote = { level, since: worse ? now : had!.since, bytes: size.bytes, cap: size.cap, top, ...(size.projected ? { projected: true } : {}) };
      return { notes: { ...notes, headroom: note }, result: worse ? headroomLog({ ...note, since: now }) : [] };
    },
    [],
  );
}

function headroomHead(h: HeadroomNote): string {
  const pct = Math.round((h.bytes / h.cap) * 100);
  const how = h.projected
    ? "projected from the last whole tree and what the changes since cost: " + formatBytes(h.bytes) + " stored, " + pct + "% of the " + formatBytes(h.cap) + " cap (an upper bound: a file that changes again and again counts every time)"
    : "the whole tree is " + formatBytes(h.bytes) + " stored, " + pct + "% of the " + formatBytes(h.cap) + " the fleet takes for one pack";
  return (h.level === "over" ? "TREE PAST THE CAP" : "TREE NEAR THE CAP") + (h.projected ? (h.level === "over" ? " (projected; may be refused)" : " (projected)") : "") + ": " + how;
}

const NEXT_WHOLE = "the next whole tree (a checkpoint: when the chain of changes has cost as much as a tree, at the latest after a few dozen snapshots, or when the members change)";

export function headroomLog(h: HeadroomNote): string[] {
  const lines = [headroomHead(h) + (h.level === "over" ? ": " + NEXT_WHOLE + " will be refused and publishing will stop" : ": a whole tree past the cap is refused and publishing stops")];
  if (h.top.length > 0) lines.push("largest in the tree (stored size): " + describeDirs(h.top));
  lines.push("to avoid it: " + TOO_BIG_HINT);
  return lines;
}

export function headroomStatusLines(h: HeadroomNote, now: number): string[] {
  const head = headroomHead(h).replace(/^(TREE [A-Z ]+CAP)/, "$1 since " + new Date(h.since).toISOString() + " (" + ago(now - h.since) + ")");
  const lines = [head + (h.level === "over" ? "; " + NEXT_WHOLE + " will be refused and publishing will stop" : "")];
  if (h.top.length > 0) {
    lines.push("  largest in the tree (stored size):");
    for (const d of h.top) lines.push("    " + (d.path === "." ? "(spread over the whole tree)" : d.path) + "  " + formatBytes(d.bytes));
  }
  lines.push("  to avoid it: " + TOO_BIG_HINT);
  return lines;
}

/** Keep the files moved aside, and give the lines to log loudly. */
export function recordKept(keyFile: string, kept: Omit<KeptNote, "at">, now: number = Date.now()): string[] {
  const note: KeptNote = { at: now, ...kept };
  return updateNotes(
    keyFile,
    (notes) => ({ notes: { ...notes, kept: [...(notes.kept ?? []), note].slice(-KEPT_KEEP) }, result: keptLog(note) }),
    keptLog(note),
  );
}

export function keptLog(k: KeptNote): string[] {
  const how = k.how === "promotion" ? "this member was promoted to primary" : k.how === "sync" ? "'prime fleets sync' brought this member up to date" : "this replica follows every snapshot";
  const lines = [
    "MOVED ASIDE " + k.moved + " locally changed path" + (k.moved === 1 ? "" : "s") + " (" + formatBytes(k.bytes) + ") to " + k.to + ": " + how + ", and files of its own that the fleet does not have cannot stay where the fleet's state is written",
  ];
  if (k.sample.length > 0) lines.push("e.g. " + k.sample.join(", ") + (k.moved > k.sample.length ? ", ..." : ""));
  lines.push("nothing was deleted: move anything back with 'mv', or publish it from the primary");
  return lines;
}

export function keptStatusLines(kept: KeptNote[], now: number = Date.now()): string[] {
  const lines: string[] = [];
  for (const k of kept) {
    lines.push("MOVED ASIDE " + new Date(k.at).toISOString() + " (" + ago(now - k.at) + "): " + k.moved + " path" + (k.moved === 1 ? "" : "s") + " (" + formatBytes(k.bytes) + ") in " + k.to + "  [" + k.how + "]");
    if (k.sample.length > 0) lines.push("  e.g. " + k.sample.join(", ") + (k.moved > k.sample.length ? ", ..." : ""));
  }
  return lines;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return s + " s ago";
  const m = Math.round(s / 60);
  if (m < 90) return m + " min ago";
  const h = Math.round(m / 60);
  if (h < 48) return h + " h ago";
  return Math.round(h / 24) + " days ago";
}

/** The sentence a too-big refusal carries: the first part is what the gateway's own refusal says, the rest names where the bytes are and what to do. */
export function tooBigMessage(bytes: number, limit: number, top: readonly DirSize[] | undefined): string {
  const mb = (n: number): number => Math.ceil(n / (1024 * 1024));
  return (
    "this snapshot is " + mb(bytes) + " MB, and the gateway takes at most " + mb(limit) +
    " MB for one: the work tree is too big to publish (keep what is not the work's, such as build output, out of it with .gitignore)" +
    (top && top.length > 0 ? ". Largest in the tree (stored size): " + describeDirs(top) : "") +
    ". To fix it, remove those directories or move them out of the work tree, and add them to .gitignore (a .gitignore alone does not drop what the fleet already holds: the deletion has to be published); see \"When the work tree is too big\" in docs/fleets.md"
  );
}
