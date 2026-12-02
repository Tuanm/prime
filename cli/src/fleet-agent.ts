// The fleet member's side of the synchronisation.
//
// A primary publishes: it snapshots its work tree, seals the pack for every
// member, stores it, and moves the fleet's head. A replica pulls: it reads
// the head, fetches the manifest and the pack, opens the part that was
// sealed for it, and applies it to its own work tree.
//
// The rule that keeps a failover safe: a replica applies everything before it
// takes the lease. A primary that starts behind the head would fork the
// fleet.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic-write";
import { readKeyPair, withKeyFileLock } from "./fleet-keyfile";
import { generateOwnerKey, liveMembers, mayPublishAt } from "./fleet-roster";
import type { ActivityPosition } from "./activity-journal";
import { actorOf, type ActivitySource } from "./fleet-actor";
import { findSecrets, keptForMeta, keptFrom, keptWasCut, readAllow, removedSecrets, secretGateMode, type SecretHit } from "./fleet-secrets";
import { EMPTY_TREE, applyCommit, findNestedRepos, gitEnv, ingestPack, removedBetween, snapshot, withApplyLock, type NestedRepoCache } from "./fleet-sync";
import { LEDGER_BROKEN_HOLD_MS, carryPushes, generateEpochKey, generateMemberKeyPair, keyIdOf, observeLedger, openPayload, openSnapshotMeta, pushEntriesFrom, pushLedgerFrom, sealManyForMembers, wrapIdOf, wrappedEntryFor, type ListedPushes, type MemberKeyPair, type MemberSignKey, type PushEntry, type PushLedgerState } from "./fleet-crypto";
import { HEADROOM_WARN, tooBigMessage } from "./fleet-publish-notes";
import { MASS_DELETE_MIN, MASS_DELETE_SHARE, deletedPercent, isMassDeletion } from "./fleet-mass-delete";
import { countFiles, listFiles, lostFiles, measureChange, measureTree, type DirSize } from "./fleet-tree-size";
import { epochSettings, epochsToWrapTo, noteEpochTakenIn, tickEpoch } from "./fleet-epoch";
import { FleetTrust, RosterRefusedError, TamperedSnapshotError, gatewayHasNoIncarnation, noteIncarnationAnswer, metaBindingOf, sealFieldsOf, verifySnapshot } from "./fleet-trust";
import {
  HashMismatchError,
  PayloadGoneError,
  PublishAmbiguousError,
  PublishFencedError,
  PublishPostponed,
  SnapshotTooBigError,
  isDoubt,
  type IndexEntry,
  fetchHead,
  fetchIndex,
  fetchManifest,
  fetchMemberKeys,
  fetchRole,
  reportApplied,
  getChunks,
  getPayload,
  payloadHash,
  putChunks,
  putPayload,
  putSnapshot,
  type FleetCredentials,
  META_CAP,
  CHUNKS_CAP,
  CHUNK_BYTES,
  chunkListProblem,
  type Chunk,
  type FleetHead,
  type FleetManifest,
  manifestHashOf,
} from "./fleet-transport";

export interface MemberPaths {
  /** The space's work tree. */
  work: string;
  /** prime's own object store for this member. */
  gitDir: string;
  /** The member's key pair file. */
  keyFile: string;
  /** Remembered nested repositories of the work tree, to spare the walk. */
  nested?: NestedRepoCache;
  /**
   * Where the member's state file says the work tree is, read fresh. The agent, `prime fleets
   * sync` and a takeover all write the work tree, each from a position it read some time ago:
   * with this, an apply asks again once it holds the work tree's lock (see `applyAndRecord`).
   */
  recorded?: () => Position;
}

/**
 *  The member's key pair, created on first use.
 *
 *  The private key never leaves this machine: it is what lets the member open
 *  the snapshots sealed for it, and the gateway never sees it.
 *
 */
export function loadOrCreateKeyPair(keyFile: string): MemberKeyPair {
  return readKeyPair(keyFile) ?? withKeyFileLock(keyFile, () => loadOrCreateKeyPairLocked(keyFile));
}

/** For a caller that holds the key file's lock: the key pair, made if it is not there (checked again, since another process may have made it while this one waited). */
function loadOrCreateKeyPairLocked(keyFile: string): MemberKeyPair {
  const found = readKeyPair(keyFile);
  if (found) return found;
  const pair = generateMemberKeyPair();
  mkdirSync(join(keyFile, ".."), { recursive: true });
  writeFileAtomic(keyFile, JSON.stringify(pair, null, 2), 0o600);
  return pair;
}

/**
 * Take a new key pair and keep the one it replaces beside it. The old pair is what shows the fleet that the new key is
 * this member's own (see `proveKeyChange`), and what opens the snapshots that were sealed for it and are not taken in yet.
 * It stays in the file until both are done (`dropPreviousKey`). Rotating again before that keeps the first old pair: the
 * fleet still holds that one.
 */
export function rotateKeyPair(keyFile: string): MemberKeyPair {
  return withKeyFileLock(keyFile, () => {
    const current = loadOrCreateKeyPairLocked(keyFile);
    const previous = current.previous ?? { publicKey: current.publicKey, privateKey: current.privateKey };
    const pair = generateMemberKeyPair();
    // The signing key is made anew with the pair: it signs the epoch keys the primary wraps snapshots to, so a copy of the old key file
    // that kept it could go on reading what is published after the rotation. The fleet is told the new one with the new key (the operator
    // of a signed roster compares both), and drops the epoch key it held.
    const { publicKey, privateKeyPem } = generateOwnerKey();
    // The epoch keys held so far are kept: the fleet goes on wrapping to them until it has taken the new key (a signed roster waits for the operator),
    // and what is wrapped to them is opened with them. They are let go of by the usual rule, once a snapshot wrapped to the next epoch key is taken in.
    // The next key is made now, and posted once the fleet holds the signing key it is signed with.
    const now = Date.now();
    const old = current.epochs ?? [];
    const epochs = [...old, ...(epochSettings().enabled ? [generateEpochKey(Math.max(0, ...old.map((e) => e.n)) + 1, now)] : [])];
    const next: MemberKeyPair = { ...pair, previous, sign: { publicKey, privateKey: privateKeyPem }, ...(epochs.length > 0 ? { epochs } : {}) };
    writeFileAtomic(keyFile, JSON.stringify(next, null, 2), 0o600);
    return pair;
  });
}

/**
 * The member's signing key, made the first time it is asked for and kept in the key file beside the key pair.
 * Its public half (`spub`) is what the member tells the fleet when it joins and asks for its place, and what the
 * operator signs into the roster; the private half never leaves this machine.
 */
export function loadOrCreateSignKey(keyFile: string): MemberSignKey {
  const have = (): MemberSignKey | undefined => {
    if (!existsSync(keyFile)) return undefined;
    try {
      const sign = (JSON.parse(readFileSync(keyFile, "utf8")) as MemberKeyPair).sign;
      return sign && typeof sign.publicKey === "string" && typeof sign.privateKey === "string" ? sign : undefined;
    } catch {
      return undefined;
    }
  };
  const found = have();
  if (found) return found;
  return withKeyFileLock(keyFile, () => {
    // Another process may have made it while this one waited for the lock.
    const again = have();
    if (again) return again;
    const pair = loadOrCreateKeyPairLocked(keyFile);
    const { publicKey, privateKeyPem } = generateOwnerKey();
    const sign: MemberSignKey = { publicKey, privateKey: privateKeyPem };
    writeFileAtomic(keyFile, JSON.stringify({ ...pair, sign }, null, 2), 0o600);
    return sign;
  });
}

/** The key pair this member held before it rotated, when the fleet may still hold it. */
export function previousKeyPair(keyFile: string): MemberKeyPair | undefined {
  if (!existsSync(keyFile)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(keyFile, "utf8")) as MemberKeyPair;
    const p = raw.previous;
    return p && typeof p.publicKey === "string" && typeof p.privateKey === "string" ? p : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The old pair is of no more use: it is not kept. `only` names the pair that was meant (its public key), so a pair that
 * a later rotation put there is not dropped by an answer to the one before.
 */
export function dropPreviousKey(keyFile: string, only?: string): void {
  if (!previousKeyPair(keyFile)) return;
  withKeyFileLock(keyFile, () => {
    // Read again under the lock: what is dropped is what is there now.
    const previous = previousKeyPair(keyFile);
    if (!previous || (only !== undefined && previous.publicKey !== only)) return;
    const raw = JSON.parse(readFileSync(keyFile, "utf8")) as MemberKeyPair;
    const { previous: _gone, ...kept } = raw;
    writeFileAtomic(keyFile, JSON.stringify(kept, null, 2), 0o600);
  });
}

/**
 * What is kept for later (which epoch keys can go): it is never a reason for a publish that moved the head, or a snapshot that was taken in, to be
 * reported as failed (a lock that does not come, a file the system will not rename over). The next snapshot taken in does it again.
 */
function bookkeeping(fn: () => void): void {
  try {
    fn();
  } catch {
    // Not being able to write it only leaves an epoch key a little longer than it was to be.
  }
}

/** Whether a manifest shows the gateway nothing of the snapshot (see `FleetManifest.meta`). */
function hidesMeta(m: FleetManifest): boolean {
  return m.meta !== undefined && m.tipCommit === "" && m.tree === "";
}

/** The members a snapshot is sealed for, as one string: who, and with which key. */
export function rosterOf(members: Array<{ deviceId: string; pubkey?: string }>): string {
  return members.map((m) => m.deviceId + ":" + (m.pubkey ?? "").slice(0, 12)).join(",");
}

/**
 * Whether a member is in `roster` now that was not before, or has a different key.
 *
 * Only that needs a snapshot of its own: a newcomer, or a member that came back
 * with a new key, cannot open anything sealed before. A member that left needs
 * nothing - the next snapshot is simply not sealed for it, which is what keeps it
 * out.
 */
export function rosterGained(before: string, now: string): boolean {
  const had = new Map<string, string>();
  for (const entry of before.split(",")) {
    if (!entry) continue;
    const at = entry.lastIndexOf(":");
    had.set(entry.slice(0, at), entry.slice(at + 1));
  }
  for (const entry of now.split(",")) {
    if (!entry) continue;
    const at = entry.lastIndexOf(":");
    if (had.get(entry.slice(0, at)) !== entry.slice(at + 1)) return true;
  }
  return false;
}

/** A tree the caller has just taken, so that publishing it need not take it again. */
export interface KnownTree {
  /** The tree of the snapshot just taken. */
  tree: string;
  /** What that snapshot was built on; it is only the tree of this publish if the publish builds on the same. */
  base: string | null;
  /** Whether the files are still as they were when it was taken (a look that costs far less than taking it again). */
  unchanged: () => Promise<boolean>;
  /**
   * Asked again at the moment the tree is used, after the requests to the fleet: false if something has been seen
   * to change since (the watcher spoke). It covers what happened after the files were looked at.
   */
  quiet?: () => boolean;
}

export interface PublishOptions {
  known?: KnownTree;
  /** How the chain of deltas stood after this member's last publish (see `SinceWhole`); asked of the fleet when it is not the head's. */
  sinceWhole?: SinceWhole;
  /**
   * Publish whatever cannot be found out, instead of leaving it for the next round: set by a caller whose publishes have been
   * left that many times in a row (see `PublishPostponed`). A head that cannot be read is then built on as a whole tree.
   */
  giveUp?: number;
  /** The tool server's journal: what ran since the last snapshot goes in the snapshot's sealed metadata (see fleet-actor.ts). */
  activity?: ActivitySource;
  /**
   * Publish the whole tree whatever the head is (`prime fleets sync --full`): a member that cannot follow the chain of snapshots to
   * the head (it is behind a link that cannot be walked) starts from this one.
   */
  wholeTree?: boolean;
  /**
   * Publish an empty tree over a fleet that holds files (`prime fleets sync --allow-empty`). Without it that is refused: an empty work
   * dir is far more often a mount that is missing than a tree that was emptied on purpose, and it would delete every file of every replica.
   */
  allowEmpty?: boolean;
  /**
   * Publish a snapshot that deletes most of the fleet's files (`prime fleets sync --allow-mass-delete`, or a push that asked for it with
   * `--force`). Without it that is refused (see `MassDeleteRefusedError`): a work dir that lost most of its files is far more often a bad mount,
   * a wrong directory or a stray `rm -rf` than a clean-up, and it would delete them on every replica.
   */
  allowMassDelete?: boolean;
  /**
   * The paths the pushes that are written and wait for this publish delete on purpose (a trailing `/` names a directory they replace): a push that deletes
   * most of the fleet's files was sent with `--force`, so its own deletions are not counted by the guard; what the work dir lost besides them is.
   */
  ownDeletes?: readonly string[];
  /**
   * What this member knows of the fleet's push ledger (`FleetMemberState.pushLedger`): the entries the snapshot this one is built on
   * lists, which this one lists in its sealed metadata too until they expire. A member that has just caught up uses the head's own list.
   */
  pushLedger?: PushLedgerState;
  /**
   * Pushes to list in this snapshot, besides the ones carried on: one that this publish completes, or (until it is finalised) one whose
   * files an earlier publish left for this one to carry. Each is listed at this snapshot's sequence unless it is listed already.
   */
  push?: PushRef | readonly PushRef[];
}

/** A push to list in a snapshot's ledger: its id, when it expires, and the first 32 characters of its root hash. */
export interface PushRef {
  id: string;
  exp: number;
  root: string;
}

const warnedUnrostered = new Set<string>();

function noteUnrostered(fleet: string, devices: string[]): void {
  const said = fleet + " " + devices.join(",");
  if (warnedUnrostered.has(said)) return;
  warnedUnrostered.add(said);
  process.stderr.write("prime: fleet " + fleet + ": the gateway lists a key the signed roster does not (" + devices.join(", ") + "): not sealed for it\n");
}

/**
 * Who a snapshot is sealed for. With a roster the gateway keeps, everyone it lists (as it always was). With a signed
 * roster, the listed members the roster names with the same key and a place that is open now; the rest are skipped and
 * named. A publisher the roster does not let publish at `seq` is refused: its snapshot would be refused by every member.
 */
export async function rosterMembers<M extends { deviceId: string; pubkey?: string }>(
  creds: FleetCredentials,
  fleet: string,
  keyFile: string,
  ownKey: string,
  seq: number,
  listed: M[],
): Promise<{ sealFor: M[]; skipped: string[]; signing: Map<string, string> | null }> {
  let v;
  try {
    v = await FleetTrust.forMember(keyFile).verifiedRoster(creds, fleet);
  } catch (err) {
    if (err instanceof RosterRefusedError) throw new Error(err.message);
    throw err;
  }
  if (v === null) return { sealFor: listed, skipped: [], signing: null };
  if (!mayPublishAt(v, ownKey, seq)) {
    throw new Error("the fleet's signed roster does not let this member publish snapshot " + seq + " (its key is not a member's at that sequence, or this member is a viewer)");
  }
  const live = new Map(liveMembers(v).map((t) => [t.device, t.xpub]));
  // The signing key the roster gives each member: what a member's epoch key is checked against.
  const signing = new Map<string, string>();
  for (const t of liveMembers(v)) if (t.spub !== null) signing.set(t.device, t.spub);
  const sealFor: M[] = [];
  const skipped: string[] = [];
  for (const m of listed) {
    if (m.pubkey !== undefined && live.get(m.deviceId) === m.pubkey) sealFor.push(m);
    else skipped.push(m.deviceId);
  }
  return { sealFor, skipped, signing };
}

const warnedSecrets = new Set<string>();

function noteSecrets(fleet: string, hits: SecretHit[], left: boolean): void {
  const said = fleet + (left ? " out " : " in ") + hits.map((h) => h.path).join("\n");
  if (warnedSecrets.has(said)) return;
  warnedSecrets.add(said);
  const list = hits
    .slice(0, 8)
    .map((h) => "  " + h.path + " (" + h.why + ")")
    .join("\n");
  process.stderr.write(
    "prime: fleet " + fleet + ": " + (left ? "left out of the snapshot" : "published although it looks like a secret (PRIME_FLEET_SECRET_GATE=warn)") + ":\n" + list + (hits.length > 8 ? "\n  ... and " + (hits.length - 8) + " more" : "") +
      "\n  To publish one: prime fleets secrets allow <fleet> --space <space> <path>\n",
  );
}

export interface PublishResult {
  seq: number;
  commit: string;
  bytes: number;
  /** The change-only pack that travelled beside a whole tree, when there was one. */
  deltaBytes?: number;
  members: number;
  /** The gateway listed these devices (a key the signed roster does not name for them), and the snapshot was not sealed for them. */
  unrostered?: string[];
  /** Where the tool server's journal was read to for this snapshot's actor: what the next publish passes as `activity.after`. */
  activity?: ActivityPosition;
  /** The files left out of the snapshot because they look like secrets (see fleet-secrets.ts). */
  kept?: string[];
  /** The members this snapshot was sealed for (see `rosterOf`). */
  roster: string;
  /** Where the manifest of this snapshot is stored. */
  manifestKey: string;
  /** True when the pack carries the whole tree rather than only the change. */
  full: boolean;
  /** When `full`: why (no base, the members changed, a checkpoint, or what is wrong with the head). */
  fullBecause?: string;
  /** How the chain of deltas stands now, for the next publish; absent when it could not be told (the next publish counts by sequence). */
  sinceWhole?: SinceWhole;
  /**
   * How big the whole tree is against what the gateway takes for one pack: the sealed whole tree's size when this publish is one, and
   * otherwise (`projected`) the last whole tree's plus what the changes since cost, an upper bound (a file that changes again and again
   * counts every time). For the warning that the tree is near the cap; `top` is where the bytes are, when they were looked up.
   */
  treeSize?: { bytes: number; cap: number; top: DirSize[]; projected?: true };
  /** What the member knows of the push ledger after this snapshot (the entries it lists, and a loss seen on the way): for the next publish's `pushLedger`. */
  pushLedger: PushLedgerState;
}

/** What a snapshot's manifest and framing add to its pack, at most, for the check against the gateway's limit. */
const MANIFEST_ALLOWANCE_BYTES = 256 * 1024;

/** A pack of more than this many bytes is uploaded as pieces whenever every member can read them (the gateway holds one request's body whole). */
export const STREAM_ABOVE_BYTES = 4 * 1024 * 1024;

/** The work tree is empty and the fleet holds files: nothing is published (see `PublishOptions.allowEmpty`). */
export class EmptyTreeRefusedError extends Error {
  constructor(
    message: string,
    /** How many files the fleet holds. */
    readonly held: number,
  ) {
    super(message);
    this.name = "EmptyTreeRefusedError";
  }
}

/** How many of the files that would go are named in the refusal and in the record. */
const MASS_DELETE_SAMPLE = 5;
export { MASS_DELETE_MIN, MASS_DELETE_SHARE, isMassDeletion, deletedPercent };

/** The snapshot would delete most of the files the fleet holds: nothing is published (see `PublishOptions.allowMassDelete`). */
export class MassDeleteRefusedError extends Error {
  constructor(
    message: string,
    /** How many files the fleet holds (less what a push deletes on purpose, when `outsidePush`), and how many of them the snapshot would delete. */
    readonly held: number,
    readonly deleted: number,
    /** The first few of the files that would go. */
    readonly sample: string[],
    /** True when the files of a push that is written (its own deletions) were left out of the count: what is left is not the push's. */
    readonly outsidePush = false,
  ) {
    super(message);
    this.name = "MassDeleteRefusedError";
  }
}

function snapshotTooBig(bytes: number, limit: number, top?: DirSize[], whole?: boolean, early?: true): SnapshotTooBigError {
  return new SnapshotTooBigError(tooBigMessage(bytes, limit, top), { bytes, limit, ...(top && top.length > 0 ? { top } : {}), ...(whole !== undefined ? { whole } : {}), ...(early ? { early } : {}) });
}

/**
 * What the last snapshot refused for its size taught about the object store's figure for this store: the stored size of the blobs
 * read from the store (`estimate`) against the sealed pack that was then refused (`sealed`). The store's figure is not the pack's (loose
 * objects are compressed one by one, a pack deltas across them: the two differ by a small factor, and by a large one for a tree of
 * near-duplicate files), so it is never trusted by itself; it is trusted to say how a tree that has been refused has changed since.
 */
interface Refusal {
  estimate: number;
  sealed: number;
  /** The tree that was refused, and when. */
  tree: string;
  at: number;
}
const refused = new Map<string, { whole?: Refusal; change?: Refusal }>();

/** Whether a tree of this store has been refused for its size and not published since (for tests). */
export function hasLearntRefusal(gitDir: string): boolean {
  return refused.has(gitDir);
}
/** A snapshot is refused before its packs are built when its projected sealed size is this many times the cap. */
export const EARLY_MARGIN = 1.1;
/** A tree that has gained more than this share of the cap in new content since a refusal is sealed again (the learnt figures are of other content). */
export const NEW_CONTENT_SHARE = 0.05;
/** A tree that is refused without being sealed is sealed again at least this often, whatever the figures say. */
export const RESEAL_MS = 30 * 60_000;
/** How often the largest directories are looked up for the warning that the tree is near the cap (a lookup reads the whole tree). */
export const TOP_LOOK_MS = 10 * 60_000;
const topLooked = new Map<string, number>();

/**
 * Whether this snapshot would be refused again, judged without building it: only after a sealed pack of this store was refused for
 * its size, and by that refusal's own figures. The store's figure for the tree is read now and scaled by what it was then (the sealed
 * pack over the store's figure). The pack is built and sealed again, and decides, when
 *  - the tree is smaller than it was (the figure is below the one at the refusal),
 *  - it has gained new content (the blobs that are not in the refused tree add more than `NEW_CONTENT_SHARE` of the cap: the ratio
 *    learnt is of other content, and content that packs well would stay refused for ever),
 *  - or the refusal is older than `RESEAL_MS`.
 */
async function projectedRefusal(gitDir: string, tree: string, base: string | null, wantFull: boolean, cap: number, now: number): Promise<{ bytes: number; top: DirSize[] } | undefined> {
  const last = refused.get(gitDir)?.[wantFull ? "whole" : "change"];
  if (last === undefined || last.estimate <= 0 || now - last.at >= RESEAL_MS) return undefined;
  const size = wantFull ? await measureTree(gitDir, tree) : base !== null ? await measureChange(gitDir, base, tree) : null;
  if (size === null || size.bytes < last.estimate) return undefined;
  if (tree !== last.tree) {
    const added = await measureChange(gitDir, last.tree, tree);
    if (added === null || added.bytes > cap * NEW_CONTENT_SHARE) return undefined;
  }
  const projected = size.bytes * (last.sealed / last.estimate);
  return projected > cap * EARLY_MARGIN ? { bytes: Math.round(projected), top: size.top } : undefined;
}

/**
 * What each step of a route costs besides its pack, in bytes.
 *
 * A step is two round trips (the manifest and the pack), a manifest that carries
 * a wrapped key for every member (about 4 KB with thirty-two of them), two git
 * processes and a record of progress. Counting only the bytes of the packs would
 * send a member forty-one steps and eighty-four requests to save two kilobytes
 * over one whole tree. Twenty-four kilobytes is about where a round trip over a
 * poor link and the manifest stop being noise.
 */
export const ROUTE_STEP_COST = 24 * 1024;

/**
 * When the fleet publishes a whole tree (a checkpoint).
 *
 * It is the anchor of the chain of deltas. A member that is far behind, or that
 * joins, does not change what is published: it starts from the newest whole tree
 * and applies the deltas after it. A whole tree is published when the chain
 * since the last one (at least `minSinceWhole` snapshots) has cost (`chainBytes`:
 * every change's bytes, and what a step costs besides its pack) as much as that
 * whole tree, so a member that walks the chain does not download more than a new
 * one would; and whatever the cost, when
 * `maxSinceWhole` snapshots have been published since, so the anchor is always
 * within what the gateway keeps (`RECENT_SNAPSHOTS` in api/src/fleets.ts, which
 * `RETAINED_SNAPSHOTS` mirrors; a test holds the two together) and within
 * `WALK_LIMIT` manifests of the head.
 *
 * It is a plain object so a test can run a short chain; nothing else changes it.
 */
export const checkpointPolicy = {
  /** Snapshots that may follow a whole tree before the next one. */
  maxSinceWhole: 56,
  /** Whether the chain's cost counts, besides the number of snapshots. */
  byBytes: true,
  /**
   * How many snapshots the chain has before its cost counts. A step costs a fixed amount besides its
   * pack, so a tree smaller than a few steps would otherwise be published whole every time, with a change
   * pack beside it (one more request), to save the member that walks the chain nothing it would notice.
   */
  minSinceWhole: 8,
  /** What a step costs besides its pack, in bytes. */
  stepCost: ROUTE_STEP_COST,
  /**
   * Publish a whole tree every this many snapshots instead (counted by sequence, as
   * 26.11.50 does), when the fleet's index is not to be had to say where the last one was. 0: never.
   */
  fallbackModulo: 32,
  /** Count by sequence only, as 26.11.50 does, without asking where the chain stands (for a test of what a checkpoint is, not of when). */
  bySequence: false,
};

/** How many snapshots the gateway keeps (`RECENT_SNAPSHOTS` in api/src/fleets.ts). */
export const RETAINED_SNAPSHOTS = 64;

/** How the chain of deltas since the last whole tree stands. Kept by the publisher, and made again from the fleet's index when it cannot be trusted. */
export interface SinceWhole {
  /** The sequence these figures are of: the snapshot they were last updated by. */
  seq: number;
  /** The sealed size of the last whole tree. */
  wholeBytes: number;
  /** What the snapshots after it cost: their changes' sizes and a step each. */
  chainBytes: number;
  /** How many snapshots follow it. */
  count: number;
}

/** What a member's recorded state adds to the options of its next publish: how the chain stood after the last one. */
export function withChain(state: { sinceWhole?: SinceWhole; pushLedger?: PushLedgerState }, options?: PublishOptions): PublishOptions {
  const out: PublishOptions = { ...options };
  if (state.sinceWhole) out.sinceWhole = state.sinceWhole;
  if (state.pushLedger) out.pushLedger = state.pushLedger;
  return out;
}

/** Whether `value` (read from a state file) is a chain that can be believed. */
export function sinceWholeFrom(value: unknown): SinceWhole | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!ok(v.seq) || !ok(v.wholeBytes) || !ok(v.chainBytes) || !ok(v.count) || v.wholeBytes === 0) return undefined;
  return { seq: v.seq, wholeBytes: v.wholeBytes, chainBytes: v.chainBytes, count: v.count };
}

/**
 * The chain since the last whole tree, from what the gateway's index lists (oldest first, up to the head).
 * Null when it holds no whole tree, so there is nothing to count from.
 */
export function sinceWholeOf(entries: IndexEntry[], stepCost = checkpointPolicy.stepCost): SinceWhole | null {
  let at = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.full && entries[i]!.packBytes !== undefined && entries[i]!.packBytes! > 0) {
      at = i;
      break;
    }
  }
  if (at < 0) return null;
  const after = entries.slice(at + 1);
  const chainBytes = after.reduce((sum, e) => sum + ((e.full ? e.deltaBytes : e.packBytes) ?? 0) + stepCost, 0);
  return { seq: entries[entries.length - 1]!.seq, wholeBytes: entries[at]!.packBytes!, chainBytes, count: after.length };
}

/** Whether the next snapshot is a whole tree because of how long the chain has got. */
export function chainWantsWhole(chain: SinceWhole, policy = checkpointPolicy): boolean {
  return chain.count >= policy.maxSinceWhole || (policy.byBytes && chain.count >= policy.minSinceWhole && chain.chainBytes >= chain.wholeBytes);
}

/** How long a request that failed waits before it is asked once more. */
const RETRY_PAUSE_MS = 200;
/** The wait a `503 head-write-failed` gets when the gateway does not say how long (it says it with `retry-after`). */
const HEAD_WRITE_RETRY_MS = 5000;

// The typed publish errors are in fleet-transport.ts; this one is named here as it always was.
export { PublishPostponed };

/**
 * The head's manifest, for the question whether it is sealed the way a delta needs. A request that did not get an answer
 * (or a busy gateway's) is asked again once; anything else (a manifest the gateway no longer has, other bytes than were asked
 * for, bytes that do not read) is an answer, and is not asked again.
 */
export async function fetchHeadManifest(creds: FleetCredentials, fleet: string, manifestKey: string, pauseMs = RETRY_PAUSE_MS): Promise<FleetManifest> {
  try {
    return await fetchManifest(creds, fleet, manifestIdOf(manifestKey));
  } catch (err) {
    if (!isDoubt(err)) throw err;
    await new Promise((r) => setTimeout(r, pauseMs));
    return await fetchManifest(creds, fleet, manifestIdOf(manifestKey));
  }
}

/**
 *  Publish the current work tree as the fleet's new state.
 *
 *  The pack is sealed once, and the snapshot key is wrapped for each member
 *  that offered a public key. A member that offered none cannot read this
 *  snapshot, which is the honest outcome: it never said how it wanted its
 *  data protected.
 *
 */
export async function publish(
  creds: FleetCredentials,
  fleet: string,
  paths: MemberPaths,
  base: string | null,
  /** The sequence this member has already applied. */
  appliedSeq = 0,
  /** How many members the last publish sealed for. */
  lastMemberCount = 0,
  /** Who the last publish sealed for (see `rosterOf`); tells a swap from no change. */
  lastRoster?: string,
  options: PublishOptions = {},
): Promise<PublishResult> {
  const keys = loadOrCreateKeyPair(paths.keyFile);
  // Epoch keys are looked after in passing (made, posted, let go of): never a reason for this to fail.
  await tickEpoch(creds, fleet, paths.keyFile, loadOrCreateSignKey(paths.keyFile));
  // Whether the work tree is still the one of the snapshot the caller took, asked while the fleet is
  // being asked about the head (the two do not wait for each other). Not trusted if this publish
  // writes into the work tree (it catches up first) or builds on something else.
  const known = options.known;
  const treeUnchanged: Promise<boolean> = known && known.base === base ? known.unchanged().catch(() => false) : Promise.resolve(false);
  let caughtUp = false;
  // What the head's sealed metadata lists, when this member has just caught up to it (see `ListedPushes`: undefined is not known).
  let caughtLedger: { seq: number; pushes: ListedPushes } | undefined;
  // Which fleet of this name it is, for the seal: asked of a gateway that has not lately been found not to say. A gateway that
  // does not say leaves it out (and is known not to); one that did not ANSWER leaves it unknown, which is not the same.
  const asksRole = !gatewayHasNoIncarnation(creds, fleet);
  const [listed, head, firstRole] = await Promise.all([
    fetchMemberKeys(creds, fleet),
    fetchHead(creds, fleet).catch(() => null),
    asksRole ? fetchRole(creds, fleet).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  let role = firstRole;
  if (asksRole && role === undefined) {
    // A snapshot that leaves out which fleet it is of would be one the next publish takes for unsealed, and makes a whole
    // tree of: the fleet is asked again, and if it still does not answer this publish waits for the next round.
    await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
    role = await fetchRole(creds, fleet).catch(() => undefined);
    // (fetchRole fails only for a request that got no answer, or a busy gateway: a refusal is an answer, and says not a member.)
    if (role === undefined && options.giveUp === undefined) {
      throw new PublishPostponed("the fleet could not be asked which one it is, so this snapshot is left for the next round");
    }
  }
  if (role?.member) noteIncarnationAnswer(creds, fleet, role.incarnation !== undefined);
  const incarnation = role?.member ? role.incarnation : undefined;

  // A member that took over has to fetch the state it is about to replace
  // before it publishes on top of it. Otherwise the fleet would lose
  // whatever this member never saw.
  if (head !== null && head.seq > appliedSeq) {
    const caught = await pull(creds, fleet, paths, appliedSeq, base);
    if (!caught.applied) {
      throw new Error("the fleet is at sequence " + head.seq + " and this member has only applied " + appliedSeq);
    }
    await reportApplied(creds, fleet, caught.seq);
    appliedSeq = caught.seq;
    caughtUp = true;
    // What this snapshot is built on is the state it has just caught up to,
    // not the one the caller's state file remembered from before.
    base = caught.commit;
    caughtLedger = { seq: caught.seq, pushes: caught.pushes };
  }

  const seq = (head?.seq ?? 0) + 1;

  // The head's manifest is asked for once, whoever needs it (the ledger below, and the question whether the head can be built on).
  let headManifestAsked: Promise<FleetManifest> | undefined;
  const headManifest = (): Promise<FleetManifest> => (headManifestAsked ??= fetchHeadManifest(creds, fleet, head!.manifestKey));

  // The push ledger this snapshot lists, settled before anything is uploaded (a ledger that is refused refuses the publish whole).
  // ONE rule: it is the ledger of the head this snapshot is built on, carried on (what has not expired for long) with what this
  // publish adds. The head's list is what the member took in when it caught up to it, or what it recorded for exactly that
  // snapshot, or else what the head's own sealed metadata says; a ledger the member recorded for another sequence is never carried on
  // (it would drop what was listed between, and re-list what the head lost). What the head lost is not put back: `observeLedger` latches it.
  const builtAt = Date.now();
  const recorded = pushLedgerFrom(options.pushLedger, builtAt);
  const headLedger = await ledgerOfHead(creds, fleet, keys, head, recorded, caughtLedger, headManifest, options.giveUp, builtAt);
  const pushes = carryPushes(
    headLedger.entries,
    pushRefsOf(options.push).map((r): PushEntry => [r.id, seq, r.exp, r.root]),
    builtAt,
  );
  const knownLedger = headLedger.state;

  // A fleet whose roster is signed is sealed for the members the roster names, with the keys it names, and for no
  // key the gateway adds to its list: a snapshot sealed for a key that is not a member's is the gateway reading it.
  const { sealFor: members, skipped, signing } = await rosterMembers(creds, fleet, paths.keyFile, keys.publicKey, seq, listed);
  if (skipped.length > 0) noteUnrostered(fleet, skipped);

  // A delta is only useful to a member that already holds the snapshot it is
  // built against. A member that joined since then, or that came back with a
  // new key, cannot open what was sealed before and needs a pack that carries
  // the whole tree sealed for it. The roster tells: it names who and which
  // key, so a swap (one leaves, one joins) is a change even though the count
  // is the same, while a member that only left is not. A caller with no roster
  // on record falls back to the count.
  const roster = rosterOf(members);
  const membershipChanged = lastRoster !== undefined ? rosterGained(lastRoster, roster) : members.length !== lastMemberCount;
  // A member that is far behind does not make the publish a whole tree. It
  // catches up from the newest whole tree and the deltas after it, and the
  // checkpoint below guarantees there is one within `maxSinceWhole` snapshots.
  // A whole tree is published anyway when the chain of deltas has cost as much
  // as one (or is as long as it may be), so the chain has an anchor and cannot
  // grow for ever.
  const chain = checkpointPolicy.bySequence ? null : await chainBefore(creds, fleet, head, options.sinceWhole);
  const checkpoint = chain === null ? checkpointPolicy.fallbackModulo > 0 && seq % checkpointPolicy.fallbackModulo === 0 : chainWantsWhole(chain);
  const noBase = base === null;
  const asked = options.wholeTree === true;
  // A snapshot built on one that has no seal, none of the tags a sender makes for its members, or no
  // mark of its fleet (an old member took over, or this fleet is mid-upgrade), is a whole tree: a replica that
  // has seen them refuses that one, and a whole tree is the way around it - the replica starts
  // from this one and never needs the snapshot it refused. A head whose manifest cannot be read
  // is taken as one of those: the whole tree is the safe side of not knowing.
  // The manifest's metadata is sealed, and nothing in the clear but what the gateway needs, when every member can
  // read that (the gateway says so in `fleetCaps`). A fleet that has a member that cannot is published as it always was,
  // and a snapshot that is built on one in the other form is a whole tree, which the member that cannot read it needs.
  const hideMeta = role?.member === true && members.length > 0 && members.every((m) => m.caps?.includes(META_CAP) === true);
  // Why the head cannot be built on, when it cannot (the answer is the reason, kept so a whole tree can say why it is one).
  const headUnsealedWhy: string | undefined =
    head !== null && !(noBase || asked || membershipChanged || checkpoint)
      ? await headManifest().then(
          (m) =>
            m.seal === undefined
              ? "it has no seal"
              : !m.wrapped.some((w) => w.mac !== undefined)
                ? "it has no tags for its members"
                : incarnation !== undefined && m.incarnation === undefined
                  ? "it does not say which fleet it is of"
                  : m.meta !== undefined && hidesMeta(m) !== hideMeta
                    ? "its metadata is in the other form"
                    : undefined,
          (err: unknown) => {
            const said = (err instanceof Error ? err.message : String(err)).slice(0, 160);
            // The gateway no longer has it, or what came back is not what was asked for, or does not read: answers, the same
            // every time, and the way round them is a whole tree (the mismatch is said as what it may be).
            if (err instanceof PayloadGoneError) return "its manifest is gone from the gateway";
            if (err instanceof HashMismatchError) return "its manifest is not the one that was asked for: the gateway, or what it relayed, returned other bytes (tampered or damaged)";
            if (!isDoubt(err)) return "its manifest cannot be read (" + said + ")";
            // A request that did not get an answer (twice) says nothing about the head: a whole tree for it would cost the fleet
            // a pack for a hiccup. It is left for the next round, until that has gone on too long to be a hiccup.
            if (options.giveUp !== undefined) return "its manifest could not be asked for in " + (options.giveUp + 1) + " rounds (" + said + ")";
            throw new PublishPostponed("the head's manifest could not be read (" + said + "), so this snapshot is left for the next round");
          },
        )
      : undefined;
  const headUnsealed = headUnsealedWhy !== undefined;
  const wantFull = noBase || asked || membershipChanged || checkpoint || headUnsealed;

  // The snapshot builds the packs that will travel: the whole tree when a member
  // needs one, only the change otherwise. A whole tree built on a snapshot of
  // the fleet's own also carries the change, so the members that hold that
  // snapshot (nearly all of them, at a checkpoint) do not have to take the tree.
  const withDelta = wantFull && base !== null;
  // The tree the caller took is the tree to publish when the files have not changed since: the same
  // files would be staged again and come out as the same tree. When they have, or when this publish
  // is not built on what the caller's snapshot was, the work tree is taken again, as it is now.
  const reuse = known !== undefined && !caughtUp && (await treeUnchanged) && (known.quiet?.() ?? true);
  const taken = { work: paths.work, gitDir: paths.gitDir, base, seq, ...(paths.nested ? { nested: paths.nested } : {}) };
  // What looks like a secret is left out of the snapshot (see fleet-secrets.ts): the tree is taken first, looked at, and taken
  // again without those files when there are some; the packs are made from the tree that is kept.
  const gate = secretGateMode();
  let tree = reuse && known ? known.tree : undefined;
  let kept: SecretHit[] = [];
  if (gate !== "off") {
    const first = await snapshot({ ...taken, treeOnly: true, ...(tree !== undefined ? { tree } : {}) });
    const hits = await findSecrets(paths.gitDir, first.tree, readAllow(paths.keyFile));
    if (hits.length > 0 && gate === "exclude") {
      kept = hits;
      // Made from the tree just taken, less the files: the work tree is not staged a second time, and the index still holds them (so the next snapshot lists them again).
      tree = (await snapshot({ ...taken, treeOnly: true, tree: first.tree, drop: hits.map((h) => h.path) })).tree;
    } else {
      tree = first.tree;
      if (hits.length > 0) noteSecrets(fleet, hits, false);
    }
    if (kept.length > 0) noteSecrets(fleet, kept, true);
  }
  // An empty work dir over a fleet that holds files is a mount that is missing far more often than a tree emptied on purpose, and publishing it
  // would delete every file of every replica. Only `prime fleets sync --allow-empty` does that; the agent never does.
  if (base !== null && options.allowEmpty !== true) {
    tree ??= (await snapshot({ ...taken, treeOnly: true })).tree;
    if (tree === EMPTY_TREE) {
      const held = await countFiles(paths.gitDir, base + "^{tree}");
      if (held !== null && held > 0) {
        throw new EmptyTreeRefusedError(
          "the work dir is empty but the fleet holds " + held + " file" + (held === 1 ? "" : "s") + ": is it mounted? Nothing is published. To really delete everything, run 'prime fleets sync " + fleet + " --space <space> --allow-empty' on this member",
          held,
        );
      }
    }
  }
  // A snapshot that deletes most of the files of the fleet is a bad mount, a wrong directory or a stray `rm -rf` far more often than a clean-up: it is
  // refused the same way, and only `prime fleets sync --allow-mass-delete` (or a push that is forced) publishes it. An empty tree that `allowEmpty`
  // said to publish is that same consent. The change is looked at first (it is cheap), and the files are counted only when it is big.
  if (base !== null && options.allowMassDelete !== true) {
    tree ??= (await snapshot({ ...taken, treeOnly: true })).tree;
  }
  if (base !== null && options.allowMassDelete !== true && tree !== undefined && !(options.allowEmpty === true && tree === EMPTY_TREE)) {
    // A file left out as a secret is not deleted on a replica (the snapshot says it is kept there), so it is not counted; nor is what a push deletes on
    // purpose (its own deletions were looked at when it was accepted), nor a file whose content is in the snapshot under another path (a rename).
    const leftOut = new Set(kept.map((k) => k.path));
    const own = options.ownDeletes ?? [];
    const ownFiles = new Set(own.filter((o) => !o.endsWith("/")));
    const ownDirs = own.filter((o) => o.endsWith("/"));
    const gone = (await lostFiles(paths.gitDir, base, tree))?.filter((p) => !leftOut.has(p) && !ownFiles.has(p) && !ownDirs.some((d) => p.startsWith(d))) ?? null;
    if (gone !== null && gone.length > MASS_DELETE_MIN) {
      // What a push deletes on purpose is not among the files that should remain: the loss outside it is measured against the rest.
      const outside = own.length > 0;
      let held: number | null;
      if (outside) {
        const files = await listFiles(paths.gitDir, base + "^{tree}");
        held = files === null ? null : files.filter((f) => !ownFiles.has(f) && !ownDirs.some((d) => f.startsWith(d))).length;
      } else {
        held = await countFiles(paths.gitDir, base + "^{tree}");
      }
      if (held !== null && isMassDeletion(held, gone.length)) {
        throw new MassDeleteRefusedError(
          "the snapshot would delete " + gone.length + " of the " + held + " files the fleet holds" + (outside ? " besides what the push deletes" : "") + " (" + deletedPercent(held, gone.length) + "%, for example " + gone.slice(0, MASS_DELETE_SAMPLE).join(", ") + ")" + ": is the work dir the right one, and mounted? Nothing is published. To really delete them, run 'prime fleets sync " + fleet + " --space <space> --allow-mass-delete' on this member",
          held,
          gone.length,
          gone.slice(0, MASS_DELETE_SAMPLE),
          outside,
        );
      }
    }
  }
  // What the gateway takes: for one request, and (when every member can read pieces) for a pack in pieces.
  const limit = role?.snapshotLimit;
  const canChunk = members.length > 0 && members.every((m) => m.caps?.includes(CHUNKS_CAP) === true) && role?.chunkedLimit !== undefined;
  const cap = limit === undefined ? undefined : canChunk ? role!.chunkedLimit! : limit;
  // A tree that a sealed pack has already shown to be past the cap is not built and sealed again every round: its size is read from the
  // store, scaled by what that refusal found, and it is refused here while it has not shrunk (see `projectedRefusal`).
  if (cap !== undefined && refused.has(paths.gitDir)) {
    tree ??= (await snapshot({ ...taken, treeOnly: true })).tree;
    const again = await projectedRefusal(paths.gitDir, tree, base, wantFull, cap, Date.now());
    if (again !== undefined) throw snapshotTooBig(again.bytes, cap, again.top, wantFull, true);
  }
  const snap = await snapshot({
    ...taken,
    wantFull,
    withDelta,
    ...(tree !== undefined ? { tree } : {}),
  });
  // A member that has an epoch key the fleet can show is signed by its signing key has the snapshot key wrapped to that.
  const epochOf = epochsToWrapTo(members, signing, fleet, incarnation);
  const payloads = [wantFull ? snap.pack : snap.delta!];
  if (withDelta && snap.delta) payloads.push(snap.delta);

  // One key seals them all, so a member opens either with what it was given.
  const sealed = sealManyForMembers(
    payloads,
    members.map((m) => ({ memberId: hideMeta ? wrapIdOf(incarnation, m.deviceId) : m.deviceId, publicKey: m.pubkey, ...(epochOf.has(m.deviceId) ? { epoch: epochOf.get(m.deviceId)! } : {}) })),
    keys.privateKey,
    keys.publicKey,
  );
  const main = sealed.ciphertexts[0]!;
  // What the gateway would refuse is not uploaded in part: the change pack of a checkpoint goes up before
  // the snapshot that names it, and one that is then refused leaves it stored, one more for every attempt.
  // A pack that does not fit in one request is sent in pieces, when the gateway takes them (it says how big a piece
  // and a whole chunked pack may be) and every member can read them. Otherwise it is refused, as it always was.
  let chunkBytes: number | undefined;
  const sendInPieces = sealed.ciphertexts.map(() => false);
  // Refused by the size of the sealed pack: where the bytes are is read now, with the store's figure for the tree, which is kept so that
  // the next rounds can tell whether the tree has changed (see `projectedRefusal`).
  const refuse = async (bytes: number, over: number): Promise<never> => {
    const found = wantFull ? await measureTree(paths.gitDir, tree!) : base !== null ? await measureChange(paths.gitDir, base, tree!) : null;
    if (found !== null && found.bytes > 0) refused.set(paths.gitDir, { ...refused.get(paths.gitDir), [wantFull ? "whole" : "change"]: { estimate: found.bytes, sealed: bytes, tree: tree!, at: Date.now() } });
    throw snapshotTooBig(bytes, over, found?.top, wantFull);
  };
  if (limit !== undefined) {
    const biggest = Math.max(...sealed.ciphertexts.map((c) => c.length)) + MANIFEST_ALLOWANCE_BYTES;
    if (biggest > limit && !canChunk) await refuse(biggest, limit);
    if (canChunk) {
      const chunkedLimit = role!.chunkedLimit!;
      if (biggest - MANIFEST_ALLOWANCE_BYTES > chunkedLimit) await refuse(biggest - MANIFEST_ALLOWANCE_BYTES, chunkedLimit);
      chunkBytes = Math.min(CHUNK_BYTES, role!.chunkLimit ?? CHUNK_BYTES);
      // A pack in one request is held whole by the gateway's Worker, which shares its memory with every other request: once every
      // member can read pieces, a pack of more than `STREAM_ABOVE_BYTES` goes up as pieces, each streamed (see `putPayload`), however small the limit of one request is.
      sealed.ciphertexts.forEach((c, i) => {
        sendInPieces[i] = c.length + MANIFEST_ALLOWANCE_BYTES > limit || c.length > STREAM_ABOVE_BYTES;
      });
    }
  }

  // The change travels first and on its own: the gateway stores it and the
  // manifest names it, as it names the pack.
  let delta: FleetManifest["delta"];
  if (sealed.ciphertexts[1]) {
    // The change pack is stored before the manifest that names it, and nothing
    // takes it away if the publish then fails (a gateway that predates this does
    // not know it belongs to a snapshot). So the head is looked at once more
    // first: a publish that is going to be refused is refused before the upload.
    // A look that did not get an answer says nothing about the head: it is asked
    // once more, and if there is still none the check is left out (the publish is
    // refused by the fleet if the head did move, as it always was).
    let again = await fetchHead(creds, fleet).catch(() => null);
    if (again === null) again = await fetchHead(creds, fleet).catch(() => null);
    if (again !== null && again.seq !== (head?.seq ?? 0)) {
      throw new PublishFencedError("the fleet head moved while publishing: another member won");
    }
    // The hash the seal binds is the one computed here, of the bytes that were sealed: what the
    // gateway says it stored them under is only believed if it is the same.
    const deltaHash = payloadHash(sealed.ciphertexts[1]);
    if (sendInPieces[1]) {
      const pieces = await putChunks(creds, fleet, sealed.ciphertexts[1], chunkBytes);
      delta = { packKey: pieces.firstKey, packHash: deltaHash, bytes: sealed.ciphertexts[1].length, chunks: pieces.chunks };
    } else {
      const stored = await putPayload(creds, fleet, "packs", sealed.ciphertexts[1]);
      if (stored.hash !== deltaHash) {
        throw new Error("the gateway stored the change pack under another hash than the one it was sent with (" + stored.hash + ", not " + deltaHash + ")");
      }
      delta = { packKey: stored.key, packHash: deltaHash, bytes: sealed.ciphertexts[1].length };
    }
  }

  // A main pack in pieces goes up before the snapshot, which then names it and carries no pack of its own.
  let mainPieces: { chunks: Chunk[]; firstKey: string } | undefined;
  if (sendInPieces[0]) {
    if (delta === undefined) {
      // The head was not looked at again (that is done before a change pack goes up): it is, before a long upload.
      let again = await fetchHead(creds, fleet).catch(() => null);
      if (again === null) again = await fetchHead(creds, fleet).catch(() => null);
      if (again !== null && again.seq !== (head?.seq ?? 0)) throw new PublishFencedError("the fleet head moved while publishing: another member won");
    }
    mainPieces = await putChunks(creds, fleet, main, chunkBytes);
  }

  const manifest: FleetManifest = {
    fleet,
    seq,
    tipCommit: snap.commit,
    tree: snap.tree,
    // The gateway fills these in: it is the one that knows where the bytes
    // ended up.
    packKey: mainPieces?.firstKey ?? "",
    packHash: mainPieces ? payloadHash(main) : "",
    packBytes: main.length,
    ...(mainPieces ? { chunks: mainPieces.chunks } : {}),
    ...(delta ? { delta } : {}),
    full: wantFull,
    // The snapshot this one follows is the head's, whoever published it: the
    // gateway only accepts a publish on top of the head, so this link is always
    // the one a member that was away can walk back along. An empty fleet's head (snapshot 0, no manifest) is nothing to follow: no link.
    ...(head && head.seq > 0 ? { parentManifest: head.manifestKey, parentSeq: head.seq } : {}),
    senderPublicKey: sealed.senderPublicKey,
    ...(sealed.epk !== undefined ? { epk: sealed.epk } : {}),
    wrapped: sealed.wrapped,
    roster,
    ...(incarnation !== undefined ? { incarnation } : {}),
    epoch: head?.epoch ?? 0,
    createdAt: Date.now(),
  };
  // The seal binds what the gateway must not be able to change: which snapshot
  // this is, what it follows, and the packs it is made of. (The gateway fills in
  // the packs' keys, but the hashes it computes are the ones taken here.)
  manifest.seal = sealed.seal(sealFieldsOf(manifest, payloadHash(main), delta?.packHash ?? null));
  // What the manifest says of the snapshot, sealed, for a member that reads it from here. The fields beside it stay as
  // they were (a member that predates it reads them) unless every member can read it: then the gateway is shown none.
  const provenance = actorOf(keys.publicKey, options.activity);
  manifest.meta = sealed.sealMeta(metaBindingOf(manifest, payloadHash(main), delta?.packHash ?? null), {
    tipCommit: manifest.tipCommit,
    tree: manifest.tree,
    roster: manifest.roster,
    ...(kept.length > 0 ? { kept: keptForMeta(kept.map((h) => h.path)), ...(keptWasCut(kept.map((h) => h.path)) ? { keptCut: true } : {}) } : {}),
    actor: provenance.actor,
    pushes,
  });
  if (hideMeta) {
    manifest.tipCommit = "";
    manifest.tree = "";
    delete manifest.roster;
  }
  // The pack and the manifest travel together, and the gateway moves the head
  // in the same call. One round trip instead of six.
  // (A pack that went up in pieces is not in the frame: the manifest names the pieces.)
  const frame = mainPieces ? Buffer.alloc(0) : main;
  let moved = await sendSnapshot(creds, fleet, manifest, frame);
  if (!moved.ok && /catch up first/.test(moved.error ?? "") && (head?.seq ?? 0) <= appliedSeq) {
    // The fleet says this member has not applied the head, which it holds: the
    // report that said so was lost. Say it again, and publish once more.
    await reportApplied(creds, fleet, appliedSeq);
    // The refusal may have taken what the manifest names with it (a gateway cleans up after a publish
    // that did not move the head): the change pack is stored again before the manifest is sent again.
    if (sealed.ciphertexts[1]) {
      if (sendInPieces[1]) await putChunks(creds, fleet, sealed.ciphertexts[1], chunkBytes);
      else await putPayload(creds, fleet, "packs", sealed.ciphertexts[1]);
    }
    if (mainPieces) await putChunks(creds, fleet, main, chunkBytes);
    moved = await sendSnapshot(creds, fleet, manifest, frame);
  }
  // A piece the gateway does not have (it was swept, or stored at another size): pieces are stored under their own hashes, so they are sent
  // again and the manifest once more.
  if (!moved.ok && moved.status === 409 && moved.missing !== undefined && (mainPieces !== undefined || sendInPieces[1])) {
    if (sealed.ciphertexts[1] && sendInPieces[1]) await putChunks(creds, fleet, sealed.ciphertexts[1], chunkBytes);
    if (mainPieces) await putChunks(creds, fleet, main, chunkBytes);
    moved = await sendSnapshot(creds, fleet, manifest, frame);
  }
  if (!moved.ok && moved.status === 409 && moved.chunks === false) {
    throw new SnapshotTooBigError("a member of the fleet cannot read a snapshot in pieces yet, so this one (" + main.length + " bytes) cannot be published: " + (moved.error ?? "the gateway refused it"));
  }
  // Too big for the gateway to take: the head did not move, and nobody won; the gateway says what to do.
  if (!moved.ok && moved.status === 413) {
    throw new SnapshotTooBigError(moved.error ?? "the snapshot is too big for the gateway", { bytes: main.length, limit: cap ?? 0, whole: wantFull });
  }
  if (!moved.ok) {
    const said = "the fleet head moved while publishing: " + (moved.error ?? "another member won");
    // The gateway failed after the snapshot was sent: whether the head moved to it is not known. A 409 is its answer that nothing was
    // taken: a lease lost, a head that moved, a member that has not caught up. Any other refusal stays what it was.
    if (moved.status !== undefined && moved.status >= 500) throw new PublishAmbiguousError(said, { retryAfterMs: moved.retryAfterMs ?? (moved.status === 503 ? HEAD_WRITE_RETRY_MS : undefined) });
    if (moved.status === 409) throw new PublishFencedError(said);
    throw new Error(said);
  }
  // A fleet that records the publisher as applied at once needs no report; an
  // older one does, and a report that cannot get through is made good the next
  // time the fleet says "catch up first" (see above), so it is not an error here.
  await reportApplied(creds, fleet, seq).catch(() => undefined);
  // This fleet has a snapshot with a seal now: from here an unsealed one that is newer is refused.
  const trust = FleetTrust.beside(paths.keyFile);
  trust.noteTakenIn(manifest, creds.deviceId);
  // This member holds the snapshot it made: one wrapped to an epoch key of its own is as good as taken in.
  bookkeeping(() => noteEpochTakenIn(paths.keyFile, wrappedEntryFor(manifest.wrapped, creds.deviceId, incarnation)?.epoch));
  trust.pin(incarnation);
  try {
    trust.save();
  } catch {
    // Not being able to write it only leaves the guard to be learnt from the next sealed snapshot read.
  }
  // This kind of snapshot went through: what a refusal of it taught is out of date.
  const taught = refused.get(paths.gitDir);
  if (taught) {
    delete taught[wantFull ? "whole" : "change"];
    if (taught.whole === undefined && taught.change === undefined) refused.delete(paths.gitDir);
  }
  const nextSince: SinceWhole | undefined = wantFull
    ? { seq, wholeBytes: main.length, chainBytes: 0, count: 0 }
    : chain !== null
      ? { seq, wholeBytes: chain.wholeBytes, chainBytes: chain.chainBytes + main.length + checkpointPolicy.stepCost, count: chain.count + 1 }
      : undefined;
  // How big the whole tree is: sealed, when this was one, and otherwise projected from the last whole tree and the changes since.
  let treeSize: PublishResult["treeSize"];
  if (cap !== undefined && nextSince !== undefined) {
    const bytes = wantFull ? main.length : nextSince.wholeBytes + Math.max(0, nextSince.chainBytes - nextSince.count * checkpointPolicy.stepCost);
    let top: DirSize[] = [];
    // Where the bytes are costs a read of the whole tree: only when the warning needs it, and not every round.
    if (bytes >= cap * HEADROOM_WARN && Date.now() - (topLooked.get(paths.gitDir) ?? -Infinity) >= TOP_LOOK_MS) {
      topLooked.set(paths.gitDir, Date.now());
      top = (await measureTree(paths.gitDir, snap.tree))?.top ?? [];
    }
    treeSize = { bytes, cap, top, ...(wantFull ? {} : { projected: true as const }) };
  }
  return {
    seq,
    commit: snap.commit,
    bytes: main.length,
    ...(delta ? { deltaBytes: delta.bytes } : {}),
    members: sealed.wrapped.length,
    ...(skipped.length > 0 ? { unrostered: skipped } : {}),
    ...(kept.length > 0 ? { kept: kept.map((h) => h.path) } : {}),
    ...(provenance.position ? { activity: provenance.position } : {}),
    roster,
    manifestKey: moved.manifestKey ?? "",
    pushLedger: { seq, pushes, ...(knownLedger?.brokenAt !== undefined ? { brokenAt: knownLedger.brokenAt } : {}) },
    ...(treeSize ? { treeSize } : {}),
    full: wantFull,
    ...(wantFull
      ? { fullBecause: noBase ? "no base" : asked ? "asked for" : membershipChanged ? "the members changed (" + (lastRoster ?? String(lastMemberCount)) + " -> " + roster + ")" : checkpoint ? "a checkpoint (" + (chain === null ? "by sequence: " + seq + " every " + checkpointPolicy.fallbackModulo + ", policy " + JSON.stringify(checkpointPolicy) : "the chain has " + chain.count + " after the last whole tree, " + chain.chainBytes + " bytes against its " + chain.wholeBytes + ", at least " + checkpointPolicy.minSinceWhole + " and at most " + checkpointPolicy.maxSinceWhole) + ")" : "the head: " + headUnsealedWhy }
      : {}),
    ...(nextSince ? { sinceWhole: nextSince } : {}),
  };
}

/**
 * The push ledger of the head a snapshot is built on, and what the member then knows of the ledger (`state`: its latch, if the head lost
 * what it knew). Taken from what the member took in when it caught up to the head, or what it recorded for exactly the head's
 * sequence, or the head's own sealed metadata (read with this member's keys, epoch keys included). A head that has no ledger field lists
 * none. When the head's list cannot be found out: a request that did not get an answer postpones the publish (unless `giveUp`), and a head
 * whose metadata cannot be read at all (not sealed for this member, gone, or not the head's own) carries on what the member recorded, which is
 * the best there is, and latches the loss when the head may list what the member never saw.
 */
async function ledgerOfHead(
  creds: FleetCredentials,
  fleet: string,
  keys: MemberKeyPair,
  head: FleetHead | null,
  recorded: PushLedgerState | undefined,
  caught: { seq: number; pushes: ListedPushes } | undefined,
  headManifest: () => Promise<FleetManifest>,
  giveUp: number | undefined,
  now: number,
): Promise<{ entries: PushEntry[]; state: PushLedgerState | undefined }> {
  const latch = recorded?.brokenAt !== undefined && now - recorded.brokenAt < LEDGER_BROKEN_HOLD_MS ? { brokenAt: recorded.brokenAt } : {};
  // What was recorded, less a latch that has run out.
  const own = recorded !== undefined ? { seq: recorded.seq, pushes: recorded.pushes, ...latch } : undefined;
  // No head: nothing is listed, and no earlier ledger is this fleet's.
  if (head === null) return { entries: [], state: recorded !== undefined ? { seq: 0, pushes: [], ...latch } : undefined };
  let listed: ListedPushes = caught !== undefined && caught.seq === head.seq ? caught.pushes : undefined;
  if (listed === undefined && recorded !== undefined && recorded.seq === head.seq) return { entries: recorded.pushes, state: own };
  if (listed === undefined) {
    let m: FleetManifest | undefined;
    try {
      m = await headManifest();
    } catch (err) {
      if (isDoubt(err) && giveUp === undefined) {
        throw new PublishPostponed("the head's push ledger could not be read (" + (err instanceof Error ? err.message : String(err)).slice(0, 160) + "), so this snapshot is left for the next round (nothing was written to the fleet: a command that publishes once is to be run again)");
      }
    }
    // The gateway names the head's manifest and nothing seals that name: a manifest that is another snapshot's (an older, genuine one) or
    // another fleet's is not the head's, and its ledger is not the head's ledger.
    if (m !== undefined && (m.fleet !== fleet || m.seq !== head.seq)) m = undefined;
    if (m !== undefined && m.meta === undefined) listed = null;
    else if (m !== undefined && typeof m.meta === "string") {
      const epochs = { ...(m.epk !== undefined ? { epk: m.epk } : {}), keys: keys.epochs ?? [] };
      const binding = metaBindingOf(m, m.packHash, m.delta?.packHash ?? null);
      const open = (privateKey: string) => openSnapshotMeta(m!.wrapped, m!.senderPublicKey, creds.deviceId, privateKey, m!.incarnation, binding, m!.meta as string, epochs);
      const meta = open(keys.privateKey) ?? (keys.previous ? open(keys.previous.privateKey) : null);
      if (meta !== null) listed = pushEntriesFrom(meta.pushes) ?? null;
    }
  }
  if (listed === undefined) {
    // The head's list cannot be found out. What the member recorded is carried on, and is not the head's: if the head is newer than
    // what the member recorded (or the member recorded nothing) it may list pushes the member never saw, and they are lost to it here,
    // so that is latched (fails closed). A gateway that withholds or swaps the head's manifest costs a self-healing refusal, not the replay protection.
    const unseen = head.seq > (recorded?.seq ?? 0);
    return { entries: recorded?.pushes ?? [], state: unseen ? { seq: head.seq, pushes: recorded?.pushes ?? [], brokenAt: now } : own };
  }
  return { entries: listed ?? [], state: observeLedger(recorded, head.seq, listed, now) };
}

/**
 * `putSnapshot`, with a request that got no answer (the network, a time limit) as what it is for a publish: the snapshot was sent
 * and what became of it is not known. The message is the request's own.
 */
async function sendSnapshot(creds: FleetCredentials, fleet: string, manifest: FleetManifest, frame: Buffer): ReturnType<typeof putSnapshot> {
  try {
    return await putSnapshot(creds, fleet, manifest, frame);
  } catch (err) {
    throw new PublishAmbiguousError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

function pushRefsOf(push: PublishOptions["push"]): readonly PushRef[] {
  if (push === undefined) return [];
  return Array.isArray(push) ? push : [push as PushRef];
}

/**
 * How the chain of deltas stands before the snapshot after `head`: as this member recorded it when
 * that snapshot is the one it published last, otherwise (another member published since, or this one has
 * just taken over) as the fleet's index lists it. Null when neither can say; the caller then counts by sequence.
 */
async function chainBefore(creds: FleetCredentials, fleet: string, head: FleetHead | null, recorded?: SinceWhole): Promise<SinceWhole | null> {
  if (head === null) return null;
  const known = sinceWholeFrom(recorded);
  if (known !== undefined && known.seq === head.seq) return known;
  const entries = await fetchIndex(creds, fleet, 0).catch(() => null);
  if (entries === null || entries.length === 0 || entries[entries.length - 1]!.seq !== head.seq) return null;
  const listed = sinceWholeOf(entries);
  // The index is the gateway's word. A gateway that lists a whole tree it was not (a recent one, with a big size) would make the
  // chain look short and put the checkpoint off: what this member itself recorded bounds that. Every snapshot since its own
  // record is counted as a change (more snapshots than there are, if another member published a whole tree in between: a
  // checkpoint a little early, never late).
  if (listed !== null && known !== undefined && known.seq < head.seq) {
    const own = known.count + (head.seq - known.seq);
    if (own > listed.count) return { ...listed, count: own };
  }
  return listed;
}

export interface PullResult {
  seq: number;
  commit: string;
  applied: boolean;
  /** True when there was nothing new to fetch. */
  upToDate: boolean;
  /** The tree that was applied, so the caller knows what it now holds. */
  tree?: string;
  /** Who that snapshot was sealed for, when it says. */
  roster?: string;
  /** What that snapshot's sealed metadata lists as pushes (see `ListedPushes`: absent is NOT KNOWN, null is a snapshot with no ledger). */
  pushes?: ListedPushes;
}

/** One snapshot to take on the way to the head, and which of its packs to take. */
export interface RouteStep {
  manifest: FleetManifest;
  /** Where the pack to download is stored. */
  packKey: string;
  /** Its size, sealed. */
  bytes: number;
  /** Whether it is the whole tree (an anchor) rather than the change. */
  whole: boolean;
  /** The pieces the pack is in, when it was too big to be stored as one. */
  chunks?: Chunk[];
}

/** What it takes to bring a member from `lastSeq` to the head. */
export interface CatchUpPlan {
  head: FleetHead;
  /** Oldest first: a whole tree, if the route needs one, then changes. */
  chain: RouteStep[];
  /**
   * Packs already being downloaded, by key, because the plan was still being made when the manifest
   * said which one the route would almost certainly take. A step takes its pack from here when it is
   * there, and downloads it itself when it is not; one the route did not take is simply dropped.
   */
  prefetched?: Map<string, Promise<Buffer>>;
}

// How many manifests are looked at before giving up on finding a route.
const WALK_LIMIT = RETAINED_SNAPSHOTS + 1;

// A size that is not known (a snapshot published before sizes were recorded):
// a whole tree is assumed large and a change small.
const UNKNOWN_WHOLE = 1e12;
const UNKNOWN_CHANGE = 1;

/** Who is asking, so the route only goes through what this member can open. */
export interface Asker {
  memberId: string;
  /** Its key's fingerprint (see `keyIdOf`): a snapshot wrapped for another key of its own is not openable. */
  keyId?: string;
  /** The fingerprint of the key it had before it rotated: what was sealed for that one opens too, until it is taken in. */
  alsoKeyId?: string;
  /** The epoch keys it still holds: a snapshot wrapped to another (one deleted) is not openable. Absent: every one is taken to be. */
  epochs?: readonly number[];
  /** Snapshots up to this sequence are known not to open (a step that failed): leave them out. */
  skipThrough?: number;
  /** What a step costs besides its pack, in bytes (default `ROUTE_STEP_COST`). */
  stepCost?: number;
}

function openableBy(manifest: FleetManifest, who: Asker): boolean {
  if (who.skipThrough !== undefined && manifest.seq <= who.skipThrough) return false;
  const entry = wrappedEntryFor(manifest.wrapped, who.memberId, manifest.incarnation);
  if (!entry) return false;
  if (entry.epoch !== undefined && who.epochs !== undefined && !who.epochs.includes(entry.epoch)) return false;
  // A snapshot from an older publisher does not say which key: trust the id.
  return entry.keyId === undefined || who.keyId === undefined || entry.keyId === who.keyId || (who.alsoKeyId !== undefined && entry.keyId === who.alsoKeyId);
}

// The pack that brings a member that holds the snapshot before this one to this
// snapshot, if there is one it can open.
function changeOf(manifest: FleetManifest, who: Asker): RouteStep | null {
  if (!openableBy(manifest, who)) return null;
  if (!manifest.full) {
    return { manifest, packKey: manifest.packKey, bytes: manifest.packBytes ?? UNKNOWN_CHANGE, whole: false, ...(manifest.chunks ? { chunks: manifest.chunks } : {}) };
  }
  if (manifest.delta) {
    return { manifest, packKey: manifest.delta.packKey, bytes: manifest.delta.bytes, whole: false, ...(manifest.delta.chunks ? { chunks: manifest.delta.chunks } : {}) };
  }
  return null;
}

// The pack that brings a member that holds nothing of the fleet to this snapshot.
function wholeOf(manifest: FleetManifest, who: Asker): RouteStep | null {
  if (!manifest.full || !openableBy(manifest, who)) return null;
  return { manifest, packKey: manifest.packKey, bytes: manifest.packBytes ?? UNKNOWN_WHOLE, whole: true, ...(manifest.chunks ? { chunks: manifest.chunks } : {}) };
}

/**
 * Pick the cheapest way from what a member holds to the snapshots it needs.
 *
 * `walked` is the snapshots from the head back, newest first, with consecutive
 * sequences. A route is either all the changes since `lastSeq`, or a whole tree
 * at some snapshot and the changes after it; the one that moves the fewest bytes
 * wins (each step counting `ROUTE_STEP_COST` besides its pack), and with equal
 * cost the one with fewer steps. A snapshot the member
 * cannot open (sealed before it joined, or for another key) is not a step.
 * Returns null when there is no route.
 */
export function chooseRoute(walked: FleetManifest[], lastSeq: number, asker: Asker | string): RouteStep[] | null {
  const who: Asker = typeof asker === "string" ? { memberId: asker } : asker;
  if (walked.length === 0) return [];
  const byRow = [...walked].reverse(); // oldest first
  const head = byRow[byRow.length - 1]!.seq;
  const lowest = byRow[0]!.seq;
  const at = (seq: number): FleetManifest | undefined => byRow[seq - lowest];

  const changesFrom = (first: number): RouteStep[] | null => {
    const steps: RouteStep[] = [];
    for (let seq = first; seq <= head; seq++) {
      const m = at(seq);
      const step = m ? changeOf(m, who) : null;
      if (!step) return null;
      steps.push(step);
    }
    return steps;
  };
  const each = who.stepCost ?? ROUTE_STEP_COST;
  const cost = (steps: RouteStep[]): number => steps.reduce((sum, s) => sum + s.bytes + each, 0);

  let best: RouteStep[] | null = null;
  const consider = (steps: RouteStep[] | null): void => {
    if (!steps) return;
    if (best === null || cost(steps) < cost(best) || (cost(steps) === cost(best) && steps.length < best.length)) best = steps;
  };
  // Only the changes, from what the member holds: needs every one of them.
  if (lowest <= lastSeq + 1) consider(changesFrom(lastSeq + 1));
  // A whole tree at k, then the changes after it.
  for (let k = Math.max(lowest, lastSeq + 1); k <= head; k++) {
    const m = at(k);
    const whole = m ? wholeOf(m, who) : null;
    if (!whole) continue;
    const rest = k === head ? [] : changesFrom(k + 1);
    if (rest) consider([whole, ...rest]);
  }
  return best;
}

/** The head as the socket told it: enough to start without asking the gateway. */
export interface HeadHint {
  seq: number;
  manifestKey?: string;
}

/**
 * Work out which snapshots a member has to take to reach the head.
 *
 * With the gateway's index the route is chosen from sizes in one request, and
 * only the manifests of the snapshots on the route are fetched, side by side.
 * Without one (an older gateway, or a gap in what it recorded) the chain is
 * walked back from the head until it reaches the snapshot the member already
 * holds, a snapshot with only a whole tree (nothing older can matter), or the
 * end of what the gateway keeps; then `chooseRoute` picks the cheapest route.
 * Nothing is downloaded but manifests, and nothing is written. The chain is
 * empty when there is nothing newer than `lastSeq`.
 */
export async function planCatchUp(
  creds: FleetCredentials,
  fleet: string,
  lastSeq: number,
  /** What the socket said the head is, if it did. */
  hint?: HeadHint,
  /** The key the member holds, and snapshots known not to open with it. */
  asker?: Omit<Asker, "memberId">,
): Promise<CatchUpPlan> {
  const who: Asker = { memberId: creds.deviceId, ...asker };
  const known = hint && hint.seq > lastSeq && hint.manifestKey;
  const head: FleetHead = known
    ? { seq: hint.seq, manifestKey: hint.manifestKey!, manifestHash: "", epoch: 0 }
    : await fetchHead(creds, fleet);
  if (head.seq <= lastSeq) return { head, chain: [] };

  // The head's manifest is asked for while the index is, not after it: it is where the route ends
  // (nearly always), and the pack it names is asked for the moment it arrives, still before the plan is made.
  const early = startHeadFetch(creds, fleet, lastSeq, head, who);
  const indexed = await planFromIndex(creds, fleet, lastSeq, head, who, early);
  if (indexed) return { ...indexed, prefetched: early.packs };
  return { ...(await planByWalking(creds, fleet, lastSeq, head, who, early)), prefetched: early.packs };
}

/** What is already being fetched of the head while the route is planned. */
interface HeadFetch {
  /** The manifest the head names. A failure is the one of asking for it, reported where it is awaited. */
  manifest: Promise<FleetManifest>;
  manifestKey: string;
  packs: Map<string, Promise<Buffer>>;
}

// The sealed pack of a step: one payload, or its pieces joined. What the pieces are is the manifest's word, so a list that
// no publisher makes is refused here (the pack they make is then checked against the hash the seal binds, as a whole one is).
function fetchPack(creds: FleetCredentials, fleet: string, step: RouteStep): Promise<Buffer> {
  if (step.chunks === undefined) return getPayload(creds, fleet, "packs", manifestIdOf(step.packKey));
  const problem = chunkListProblem(step.chunks);
  if (problem) return Promise.reject(new TamperedSnapshotError(step.manifest.seq, problem));
  return getChunks(creds, fleet, step.chunks);
}

// Start fetching the head's manifest, and its pack as soon as the manifest says which. Nothing here is
// written anywhere: what is not used is dropped with the plan, and a fetch that fails is only heard of
// by the step that takes its pack.
function startHeadFetch(creds: FleetCredentials, fleet: string, lastSeq: number, head: FleetHead, who: Asker): HeadFetch {
  const packs = new Map<string, Promise<Buffer>>();
  const manifest = fetchManifest(creds, fleet, manifestIdOf(head.manifestKey));
  const quiet = (): void => undefined;
  manifest.then((m) => {
    // A member one snapshot behind has no other route than this snapshot, and the planner chooses the
    // pack to take from it as it will from the index (the sizes are the same): the one it would take is
    // asked for. A snapshot the member cannot open is not fetched at all.
    if (m.seq !== lastSeq + 1 || m.seq !== head.seq) return;
    const step = chooseRoute([m], lastSeq, who)?.[0];
    if (!step || packs.has(step.packKey)) return;
    const pack = fetchPack(creds, fleet, step);
    pack.catch(quiet);
    packs.set(step.packKey, pack);
  }, quiet);
  return { manifest, manifestKey: head.manifestKey, packs };
}

// Choose the route from the index, then fetch the manifests it names. Returns
// null whenever the index does not settle it, so the caller walks.
async function planFromIndex(creds: FleetCredentials, fleet: string, lastSeq: number, head: FleetHead, who: Asker, early: HeadFetch): Promise<CatchUpPlan | null> {
  const entries = await fetchIndex(creds, fleet, lastSeq).catch(() => null);
  if (!entries || entries.length === 0) return null;
  // Consecutive, and reaching the head: otherwise the index is behind or has a hole.
  for (let i = 1; i < entries.length; i++) if (entries[i]!.seq !== entries[i - 1]!.seq + 1) return null;
  const tip = entries[entries.length - 1]!;
  if (tip.seq < head.seq) return null;

  // A skeleton of each manifest, as sealed for this member: the real one is
  // fetched (and checked) for the snapshots the route turns out to use.
  const skeleton = (e: IndexEntry): FleetManifest => ({
    fleet,
    seq: e.seq,
    tipCommit: "",
    tree: "",
    packKey: "",
    packHash: "",
    ...(e.packBytes !== undefined ? { packBytes: e.packBytes } : {}),
    ...(e.deltaBytes !== undefined ? { delta: { packKey: "", packHash: "", bytes: e.deltaBytes } } : {}),
    full: e.full,
    senderPublicKey: "",
    // Unknown who it is sealed for: assumed this member, and checked on the
    // manifest of every snapshot the route turns out to use.
    wrapped: [{ memberId: who.memberId, wrapped: "", ...(who.keyId ? { keyId: who.keyId } : {}) }],
    epoch: 0,
    createdAt: 0,
  });
  const route = chooseRoute([...entries].reverse().map(skeleton), lastSeq, who);
  if (route === null) return null;

  const bySeq = new Map(entries.map((e) => [e.seq, e]));
  // The newest snapshot first, on its own: if it is not sealed for this member no
  // route reaches it, and nothing else need be read.
  // The head's manifest is already being fetched: what is asked for by the same name is not asked for twice.
  const manifestOf = (key: string): Promise<FleetManifest> => (key === early.manifestKey ? early.manifest : fetchManifest(creds, fleet, manifestIdOf(key)));
  const newest = await manifestOf(tip.manifestKey).catch((err: unknown) => {
    if (err instanceof PayloadGoneError) return null; // the index is behind what the gateway keeps
    throw err;
  });
  if (newest === null) return null;
  if (newest.seq === tip.seq && !openableBy(newest, who)) throw new NotSealedYetError();
  let real: FleetManifest[];
  try {
    real = await mapLimit(route, 6, async (step) =>
      step.manifest.seq === newest.seq ? newest : manifestOf(bySeq.get(step.manifest.seq)!.manifestKey),
    );
  } catch (err) {
    if (err instanceof PayloadGoneError) return null; // let go since the index was read
    throw err;
  }
  const chain: RouteStep[] = [];
  for (const [i, step] of route.entries()) {
    const m = real[i]!;
    const chosen = step.whole ? wholeOf(m, who) : changeOf(m, who);
    // The manifest says otherwise (not sealed for this member, or not what the
    // index claimed): do not trust the index for this one.
    if (!chosen || m.seq !== step.manifest.seq) return null;
    chain.push(chosen);
  }
  return { head: tip.seq > head.seq ? { ...head, seq: tip.seq, manifestKey: tip.manifestKey } : head, chain };
}

// Run `fn` over `items`, a few at a time, keeping the order of the results.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function planByWalking(creds: FleetCredentials, fleet: string, lastSeq: number, head: FleetHead, who: Asker, early: HeadFetch): Promise<CatchUpPlan> {
  // Each snapshot names the one it was built against, so the chain is walked
  // backwards until it reaches what is already here.
  const walked: FleetManifest[] = [];
  // Where the walk ended because a snapshot links to a manifest that is not the snapshot before it: its sequence, and the sequence of the manifest it links to.
  let brokenLink: { seq: number; linkedTo: number } | undefined;
  let manifest: FleetManifest | null = await early.manifest;
  while (manifest !== null && manifest.seq > lastSeq) {
    walked.push(manifest);
    // The newest snapshot is not sealed for this member: no route reaches it.
    if (walked.length === 1 && !openableBy(manifest, who)) throw new NotSealedYetError();
    // A snapshot this member cannot open ends the walk: a route through it does not
    // exist, and one that starts after it needs nothing older.
    if (!openableBy(manifest, who)) break;
    // A whole tree with no change beside it ends the walk: no route goes back past it.
    if (manifest.full && !manifest.delta) break;
    // The snapshot right after the one this member holds is the last that is needed: what it follows is the
    // snapshot already held, and a link that cannot be walked (or is wrong) is of no consequence.
    if (manifest.seq <= lastSeq + 1) break;
    if (manifest.parentManifest === undefined || walked.length >= WALK_LIMIT) break;
    const parent: FleetManifest | null = await fetchManifest(creds, fleet, manifestIdOf(manifest.parentManifest)).catch(() => null);
    if (parent === null) break; // let go by the gateway (or not readable): the walk ends here, as it always did
    // A snapshot follows the head it was published on, whose sequence is one below its own.
    if (parent.seq !== manifest.seq - 1 || (manifest.parentSeq !== undefined && manifest.parentSeq !== parent.seq)) {
      // A sealed snapshot's link is bound by its seal: one that does not add up was rearranged (a snapshot shown
      // under a sequence that is not its own), and that is what is reported, not that no whole tree is left.
      if (manifest.seal !== undefined) {
        throw new TamperedSnapshotError(
          manifest.seq,
          "the snapshot it says it follows is snapshot " + parent.seq + ", not " + (manifest.seq - 1) + ": the chain of snapshots was rearranged, as when an older snapshot is shown under a newer sequence",
        );
      }
      // An unsealed one is from a prime that named the wrong snapshot (the last it had published itself, not the head it
      // was published on). Nothing says what it was built on but its sequence, which is not enough to walk on: the walk ends here.
      brokenLink = { seq: manifest.seq, linkedTo: parent.seq };
      break;
    }
    manifest = parent;
  }
  if (walked.length === 0) return { head, chain: [] };

  const chain = chooseRoute(walked, lastSeq, who);
  if (chain === null) {
    const oldest = walked[walked.length - 1]!;
    if (brokenLink !== undefined) {
      throw new NoRouteError(
        "this member is " + (head.seq - lastSeq) + " snapshots behind, and snapshot " + brokenLink.seq + " is built on snapshot " + (brokenLink.seq - 1) + " but links to the manifest of snapshot " + brokenLink.linkedTo +
          " (a prime older than 26.11.49 named the wrong one when it published), so the snapshots between cannot be found from the head. It takes the next whole tree: the primary publishes one when something changes, or now with 'prime fleets sync <fleet> --space <name> --full' on the primary",
      );
    }
    throw new NoRouteError(
      "this member is " + (oldest.seq - lastSeq) + " snapshots behind and the fleet no longer has a whole tree to start from; it gets one at the next checkpoint (at most every " + (checkpointPolicy.maxSinceWhole + 1) + " snapshots) or when a member joins",
    );
  }
  return { head, chain };
}

/**
 * Download one pack and open it, ready to apply.
 *
 * It touches no work tree, so it can run ahead of the apply.
 */
export async function openStep(
  creds: FleetCredentials,
  fleet: string,
  keys: MemberKeyPair,
  step: RouteStep,
  /** What this member trusts (see fleet-trust.ts); without it only the seal is checked. */
  trust?: FleetTrust,
): Promise<Buffer> {
  return (await downloadStep(creds, fleet, keys, step, trust)).plain;
}

// `openStep`, with the pack it opened as one piece: checking that the snapshot may be taken in
// after the ones before it is left to the caller, which takes them in in order.
async function downloadStep(
  creds: FleetCredentials,
  fleet: string,
  keys: MemberKeyPair,
  step: RouteStep,
  trust?: FleetTrust,
  /** The pack, when it is already being downloaded. */
  ahead?: Promise<Buffer>,
): Promise<{ plain: Buffer; manifest: FleetManifest; pushes?: ListedPushes }> {
  const sealed = await (ahead ?? fetchPack(creds, fleet, step));
  // The gateway cannot open this: the snapshot key was sealed for us.
  const m = step.manifest;
  // A member that rotated its key still opens what was sealed for the key it had, until it has taken that in.
  const epochs = { ...(m.epk !== undefined ? { epk: m.epk } : {}), keys: keys.epochs ?? [] };
  const opened =
    openPayload(sealed, m.wrapped, m.senderPublicKey, creds.deviceId, keys.privateKey, m.incarnation, epochs) ??
    (keys.previous ? openPayload(sealed, m.wrapped, m.senderPublicKey, creds.deviceId, keys.previous.privateKey, m.incarnation, epochs) : null);
  if (!opened) {
    // A sealed snapshot with a key wrapped for exactly this member's key, whose pack
    // does not open, is not "sealed before this device joined": it is damaged or swapped.
    const mine = wrappedEntryFor(m.wrapped, creds.deviceId, m.incarnation);
    const ours = [keyIdOf(keys.publicKey), ...(keys.previous ? [keyIdOf(keys.previous.publicKey)] : [])];
    // Wrapped to an epoch key that this member no longer has (it deleted its private half): sealed for a key it let go of, not damaged.
    if (mine?.epoch !== undefined && !(keys.epochs ?? []).some((e) => e.n === mine.epoch)) throw new NotSealedError(m.seq);
    if (m.seal !== undefined && mine?.keyId !== undefined && ours.includes(mine.keyId)) {
      throw new TamperedSnapshotError(m.seq, "its pack does not open with the key it was wrapped for this member (damaged, or another snapshot's)");
    }
    throw new NotSealedError(m.seq);
  }
  // Opening proves the pack came from a holder of the snapshot key; it does not say
  // that the manifest is the one that holder made.
  // What it says of the commit, tree and roster is read from its sealed metadata when it has any, and that is
  // what the caller goes on with.
  const checked = await verifySnapshot(creds, fleet, m, sealed, m.delta !== undefined && step.packKey === m.delta.packKey, opened, trust);
  // The pushes its publisher listed: read from the metadata that was just checked (opened again, a few hundred bytes). A snapshot with
  // no metadata, or none of this field, lists none (null); one whose metadata is not read here is not known (undefined).
  let pushes: ListedPushes;
  if (m.meta === undefined) pushes = null;
  else if (typeof m.meta === "string") {
    const meta = opened.openMeta(metaBindingOf(m, m.packHash, m.delta?.packHash ?? null), m.meta);
    if (meta !== null) pushes = pushEntriesFrom(meta.pushes) ?? null;
  }
  return { plain: opened.plain, manifest: checked, ...(pushes !== undefined ? { pushes } : {}) };
}

/** The fleet has no route from what a member holds to its head (no whole tree to start from). */
export class NoRouteError extends Error {}

/**
 * The newest snapshot is not sealed for this member: it joined, or came back with
 * a new key, after it was published. Nothing can be done until the primary
 * publishes again, which it does as soon as it notices the roster changed.
 */
export class NotSealedYetError extends Error {
  constructor() {
    super(
      "the fleet has no snapshot sealed for this member yet: it joined (or came back with a new key) after the newest one was published, and the primary publishes again as soon as it notices",
    );
  }
}

/** A snapshot this member cannot open: sealed before it joined, or for a key it no longer has. */
export class NotSealedError extends Error {
  constructor(readonly seq: number) {
    super(
      "snapshot " + seq + " was not sealed for this member: it was published before this device joined, or for another key of its own, so the primary has to publish again now that it has",
    );
  }
}

/** A snapshot that has been applied to the work tree. */
export interface AppliedStep {
  seq: number;
  commit: string;
  tree: string;
  /** Who the snapshot was sealed for, when it says. */
  roster?: string;
  /** What its sealed metadata lists as pushes (see `ListedPushes`: absent is NOT KNOWN, null is a snapshot with no ledger): for `observeLedger`. */
  pushes?: ListedPushes;
}

/** A snapshot a member holds: its sequence, the commit that names it and its tree. */
export interface Position {
  seq: number;
  commit: string | null;
  tree?: string;
  /** Who the snapshot was sealed for, when it says. */
  roster?: string;
  /** The hash its manifest was fetched under, when the position was made by taking it in (what a member's checkpoint says). */
  manifestHash?: string;
  /** What its sealed metadata lists as pushes (see `ListedPushes`), when the position was made by taking it in; absent is NOT KNOWN. */
  pushes?: ListedPushes;
}

// How many packs are downloaded at the same time while earlier ones are taken in.
const DOWNLOADS_AT_ONCE = 4;

/**
 * Bring the snapshots up to the head into this member's object store.
 *
 * It only downloads, opens and keeps: the work tree is not touched, so a
 * member can do this in the background and apply later (or never). The route is
 * the cheapest the planner finds from `from`, which is the newest snapshot the
 * member holds in its store - applied or only fetched. Packs are downloaded a few
 * at a time and taken in in order; each one is reported to `onFetched` as it is
 * kept, so a failure part-way loses nothing already fetched.
 */
export async function fetchAhead(
  creds: FleetCredentials,
  fleet: string,
  paths: MemberPaths,
  from: Position,
  onFetched?: (fetched: Position) => void | Promise<void>,
  /** What the socket said the head is, so the gateway need not be asked. */
  hint?: HeadHint,
): Promise<{ head: FleetHead; fetched: Position; steps: number; evicted: number }> {
  const keys = loadOrCreateKeyPair(paths.keyFile);
  await tickEpoch(creds, fleet, paths.keyFile, loadOrCreateSignKey(paths.keyFile));
  const keyId = keyIdOf(keys.publicKey);
  // A route can run through a snapshot that cannot be opened (the index does not
  // say who a snapshot is sealed for, and a manifest only turns up the problem
  // when it is read). Then the route is planned again without it, so a member is
  // never stuck on a step it can never take while a whole tree it can open waits
  // at the head.
  let skipThrough: number | undefined;
  // The snapshot that was refused, and could be routed around: if nothing can, it is what to tell.
  let refused: TamperedSnapshotError | undefined;
  let position = from;
  let steps = 0;
  // How often a snapshot the route needed was let go by the gateway before it was
  // fetched: it keeps a number of snapshots, not a length of time, and a fleet
  // that publishes fast outruns a member that downloads a big tree slowly.
  let evicted = 0;
  for (let attempt = 0; ; attempt++) {
    const plan = await planCatchUp(creds, fleet, position.seq, hint, { keyId, ...(keys.epochs ? { epochs: keys.epochs.map((e) => e.n) } : {}), ...(keys.previous ? { alsoKeyId: keyIdOf(keys.previous.publicKey) } : {}), ...(skipThrough !== undefined ? { skipThrough } : {}) }).catch((err: unknown) => {
      // Going around a refused snapshot found no route: say why it was refused, not what the planner missed.
      throw refused && (err instanceof NotSealedYetError || err instanceof NoRouteError) ? refused : err;
    });
    if (plan.chain.length === 0) return { head: plan.head, fetched: position, steps, evicted };
    const progress: Position[] = [];
    try {
      const got = await ingestRoute(creds, fleet, paths, keys, plan, position, async (p) => {
        progress.push(p);
        await onFetched?.(p);
      });
      return { head: plan.head, fetched: got, steps: steps + plan.chain.length, evicted };
    } catch (err) {
      if (err instanceof PayloadGoneError && attempt < 3) {
        // Plan again from what was kept: the head has moved on, and so has the route.
        evicted++;
        const last = progress[progress.length - 1];
        if (last) {
          steps += progress.length;
          position = last;
        }
        continue;
      }
      if (err instanceof PayloadGoneError) {
        throw new Error(
          "the snapshots this catch-up needs were let go by the gateway while it ran " + (evicted + 1) + " times: the fleet publishes faster than this member can fetch",
        );
      }
      // A snapshot that cannot be opened, or one that is refused for a reason that a later whole
      // tree does away with (an unsealed one after sealed ones; one sealed by a member that has
      // left), is routed around: the route is planned again without it.
      const skippable = err instanceof NotSealedError || (err instanceof TamperedSnapshotError && err.skippable);
      if (!skippable || attempt >= 3) throw err;
      if (err instanceof TamperedSnapshotError) refused = err;
      skipThrough = Math.max(skipThrough ?? 0, err.seq);
      // What was kept before the step that failed stays kept.
      const kept = keptBefore(plan, err.seq, position);
      steps += kept.steps;
      position = kept.position;
    }
  }
}

// The newest position the route kept before it failed at `failedSeq`.
function keptBefore(plan: CatchUpPlan, failedSeq: number, from: Position): { position: Position; steps: number } {
  let position = from;
  let steps = 0;
  for (const step of plan.chain) {
    if (step.manifest.seq >= failedSeq) break;
    position = {
      seq: step.manifest.seq,
      commit: step.manifest.tipCommit,
      tree: step.manifest.tree,
      ...(step.manifest.roster !== undefined ? { roster: step.manifest.roster } : {}),
    };
    steps++;
  }
  return { position, steps };
}

// Download the route a few packs at a time and take them in, in order.
async function ingestRoute(
  creds: FleetCredentials,
  fleet: string,
  paths: MemberPaths,
  keys: MemberKeyPair,
  plan: CatchUpPlan,
  from: Position,
  onFetched?: (fetched: Position) => void | Promise<void>,
): Promise<Position> {
  const downloads: Array<Promise<{ plain: Buffer; manifest: FleetManifest; pushes?: ListedPushes }> | undefined> = [];
  const trust = FleetTrust.forMember(paths.keyFile);
  const start = (i: number): void => {
    if (i < plan.chain.length && downloads[i] === undefined) {
      const step = plan.chain[i]!;
      const p = downloadStep(creds, fleet, keys, step, trust, plan.prefetched?.get(step.packKey));
      // A failure is reported where it is awaited, in order.
      p.catch(() => undefined);
      downloads[i] = p;
    }
  };
  for (let i = 0; i < DOWNLOADS_AT_ONCE; i++) start(i);

  let fetched = from;
  for (const [i, step] of plan.chain.entries()) {
    const { plain: pack, manifest: m, pushes } = await downloads[i]!;
    downloads[i] = undefined; // let the bytes go
    start(i + DOWNLOADS_AT_ONCE);
    // From here the step is the snapshot as it was opened (a failure later on is routed around from what was kept).
    step.manifest = m;
    // Whether this one may be taken in is asked here, in order, and what it shows is
    // remembered once it has been: a snapshot downloaded ahead of the ones before it
    // says nothing yet about what the fleet has shown.
    await trust.learnGate(creds, fleet, m);
    trust.checkNotDowngrade(m, creds.deviceId);
    // Only the newest one is named by a ref: it is what the member goes on from,
    // and one ref (one more git process) per step is cost for nothing.
    await ingestPack(paths.work, paths.gitDir, m.tipCommit, pack, {
      tree: m.tree,
      ...(i === plan.chain.length - 1 ? { seq: m.seq } : {}),
    });
    trust.noteTakenIn(m, creds.deviceId);
    trust.save();
    // Taking in a snapshot wrapped to a newer epoch key is what lets go of the older ones (after a short while).
    bookkeeping(() => noteEpochTakenIn(paths.keyFile, wrappedEntryFor(m.wrapped, creds.deviceId, m.incarnation)?.epoch));
    if (i === plan.chain.length - 1) writeKeptNote(paths.gitDir, m.tipCommit, m.kept ?? [], m.keptCut === true);
    const taken = manifestHashOf(m);
    fetched = { seq: m.seq, commit: m.tipCommit, tree: m.tree, ...(m.roster !== undefined ? { roster: m.roster } : {}), ...(taken !== undefined ? { manifestHash: taken } : {}), ...(pushes !== undefined ? { pushes } : {}) };
    await onFetched?.(fetched);
  }
  return fetched;
}

/**
 * Write `fetched` over the work tree and record it, as one step nobody else's can come between.
 *
 * The work tree has one lock, taken here. Inside it the recorded position is read again: if
 * another writer has already brought the work tree to `fetched` or beyond, nothing is written (its
 * state is the truth, and writing an older snapshot over a newer one is exactly what must not
 * happen); if it has brought it part of the way, the apply starts from there. `record` runs before
 * the lock is let go, so the state always says what the work tree holds. Returns what the work
 * tree holds now, and whether this call wrote it.
 */
export async function applyAndRecord(
  paths: MemberPaths,
  applied: Position,
  fetched: Position,
  record: () => void | Promise<void>,
  /** Run inside the lock, once the position the apply starts from is known (before anything is written). */
  prepare?: (from: Position) => void | Promise<void>,
): Promise<{ position: Position; wrote: boolean }> {
  return withApplyLock(paths.gitDir, async () => {
    const now = paths.recorded?.();
    if (now && now.seq >= fetched.seq && now.commit !== null) return { position: now, wrote: false };
    const from = now && now.seq > applied.seq ? now : applied;
    await prepare?.(from);
    await applyFetched(paths, from, fetched);
    await record();
    return { position: fetched, wrote: true };
  });
}

/**
 * Write what has been fetched over the work tree.
 *
 * One apply covers every snapshot between `applied` and `fetched`: the work
 * tree only sees the difference. Directories the fleet leaves alone are not
 * mirrored, so they survive untouched.
 */
export async function applyFetched(paths: MemberPaths, applied: Position, fetched: Position, opts: { clean?: boolean } = {}): Promise<void> {
  if (fetched.commit === null) throw new Error("nothing has been fetched to apply");
  const exclude = paths.nested ? paths.nested.get() : findNestedRepos(paths.work);
  // What the fleet's publisher left out as secrets is not the fleet taking the file away: a replica that holds one keeps it.
  const leftOut = await keptOnApply(paths, applied, fetched.commit, readKeptNote(paths.gitDir, fetched.commit));
  await applyCommit(paths.work, paths.gitDir, fetched.commit, [...exclude, ...leftOut], applied.commit, opts);
}

/** Where the paths that the newest fetched snapshot leaves out are kept, beside the store, so that an apply after a restart still knows them. */
const KEPT_NOTE = "apply.kept";

function writeKeptNote(gitDir: string, commit: string, kept: string[], cut: boolean): void {
  try {
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, KEPT_NOTE), JSON.stringify({ commit, kept, ...(cut ? { cut: true } : {}) }));
  } catch {
    // A note that cannot be written leaves the path rules (`keptOnApply`) as the guard.
  }
}

function readKeptNote(gitDir: string, commit: string): { kept: string[]; cut: boolean } {
  try {
    const note = JSON.parse(readFileSync(join(gitDir, KEPT_NOTE), "utf8")) as { commit?: unknown; kept?: unknown; cut?: unknown };
    return note.commit === commit ? { kept: keptFrom(note.kept), cut: note.cut === true } : { kept: [], cut: false };
  } catch {
    return { kept: [], cut: false };
  }
}

/**
 * The paths an apply must leave alone for what the publisher left out: the ones its sealed metadata lists, and - whatever
 * the metadata says, since it can be absent, cut short, or from a publisher that has no gate - any file this apply would remove that
 * the secret rules name or whose content they match (read from this member's own store). When the list was cut, or what the rules
 * need could not be read, every removal is kept: a file the fleet really deleted then stays on a replica until someone removes it,
 * which is the side to be wrong on.
 */
async function keptOnApply(paths: MemberPaths, applied: Position, commit: string, note: { kept: string[]; cut: boolean }): Promise<string[]> {
  const out = new Set(note.kept);
  if (applied.commit) {
    const env = gitEnv(paths.gitDir, paths.work, join(paths.gitDir, "apply.index"));
    const removed = async (): Promise<string[]> => removedBetween(paths.gitDir, env, applied.commit!, commit);
    try {
      if (note.cut) for (const rel of await removed()) out.add(rel);
      else for (const rel of await removedSecrets(paths.gitDir, applied.commit, commit)) out.add(rel);
    } catch {
      try {
        for (const rel of await removed()) out.add(rel);
      } catch {
        // No record to compare with: nothing is removed by this apply either.
      }
    }
  }
  return [...out];
}

/**
 *  Fetch the fleet's current state and apply it to this member's work tree.
 *
 *  Returns upToDate when the member already holds this sequence, so a caller
 *  can poll without doing any work.
 *
 *  `lastCommit` is the snapshot commit the member holds now (the one its state
 *  file records). It tells the apply what the fleet itself wrote, so that only
 *  what the fleet dropped is removed; with none, nothing is removed.
 *  `fetched` is a newer snapshot the member has already taken into its store
 *  without applying it: the route starts from there, and its packs are not
 *  downloaded again.
 *
 *  Everything is fetched and opened before anything is written, so a chain that
 *  cannot be fetched or opened touches nothing. The work tree is then written
 *  once, for the whole lag, and `onStep` hears about it when it has the newest
 *  snapshot: the caller records the state right then.
 *
 */
export async function pull(
  creds: FleetCredentials,
  fleet: string,
  paths: MemberPaths,
  lastSeq: number,
  lastCommit?: string | null,
  onStep?: (step: AppliedStep) => void | Promise<void>,
  fetched?: Position,
): Promise<PullResult> {
  const applied: Position = { seq: lastSeq, commit: lastCommit ?? null };
  const from = fetched && fetched.seq > lastSeq ? fetched : applied;
  const got = await fetchAhead(creds, fleet, paths, from);
  if (got.fetched.seq <= lastSeq || got.fetched.commit === null) {
    return { seq: got.head.seq, commit: "", applied: false, upToDate: true };
  }
  const tip = got.fetched;
  const step: AppliedStep = { seq: tip.seq, commit: tip.commit!, tree: tip.tree ?? "", ...(tip.roster !== undefined ? { roster: tip.roster } : {}), ...(tip.pushes !== undefined ? { pushes: tip.pushes } : {}) };
  const done = await applyAndRecord(paths, applied, tip, () => onStep?.(step));
  if (!done.wrote) {
    // Another writer has the work tree at this snapshot or a newer one already: that is where it is.
    const at = done.position;
    await reportApplied(creds, fleet, at.seq);
    return { seq: at.seq, commit: at.commit ?? "", applied: true, upToDate: false, ...(at.tree ? { tree: at.tree } : {}) };
  }
  await reportApplied(creds, fleet, tip.seq);
  return {
    seq: tip.seq,
    commit: tip.commit!,
    applied: true,
    upToDate: false,
    ...(tip.tree ? { tree: tip.tree } : {}),
    ...(tip.roster !== undefined ? { roster: tip.roster } : {}),
    ...(tip.pushes !== undefined ? { pushes: tip.pushes } : {}),
  };
}

/** The storage id at the end of a payload key. */
export function manifestIdOf(key: string): string {
  const parts = key.split("/");
  return parts[parts.length - 1] ?? key;
}
