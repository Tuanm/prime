// The host agent's side of `push` (design §2.9): it answers a space's `prime.fleet-push` jobs, applies a verified manifest to the work tree under a
// journal, and publishes the result as one snapshot with the push's id in the ledger.
//
// The agent is the member: it holds the member keys, the git store and `publish()`, so the space's tool server only hands it signed jobs. Nothing a job
// says is believed because of who wrote it (see push/agent-channel.ts); every answer is signed with the member's signing key and sealed to the push's
// own key, so neither the space nor the gateway can forge or read it.
//
// Order (design §2.9.3): lease and catch-up, then the ledger by the pushId of the SIGNED call arguments, and only then the document, so that a re-sent
// `apply` after a change of primary, when the documents may have been deleted, still answers `published`.

import { createPrivateKey, type KeyObject } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { keyIdOf as callerKeyIdOf, type CallerEntry } from "./caller-key.ts";
import { callersOfRoster } from "./fleet-callers.ts";
import { keyIdOf, ledgerRefuses, LedgerFullError, carryPushes, pushEntryProblem, PUSH_LEDGER_GRACE_MS, PUSH_LEDGER_MAX, type PushEntry, type PushLedgerState } from "./fleet-crypto.ts";
import { MASS_DELETE_MIN, deletedPercent, isMassDeletion } from "./fleet-mass-delete.ts";
import { EmptyTreeRefusedError, MassDeleteRefusedError, type PushRef, type PublishResult } from "./fleet-agent.ts";
import { liveMembers, type VerifiedRoster } from "./fleet-roster.ts";
import { PublishAmbiguousError, PublishFencedError, PublishPostponed, SnapshotTooBigError, type FleetHead } from "./fleet-transport.ts";
import { sealAnswer, type AnswerBinding, type AnswerBody } from "./push/answer.ts";
import { type Admitted, type PushAdmission, type PushCallArgs, type PushJob, Outbox, pushCallArgs } from "./push/agent-channel.ts";
import {
  HostWriteAnomaly,
  PushConflict,
  freeBytes,
  joinDest,
  listJournals,
  lookAt,
  ownDeletesOf,
  matches,
  orderItems,
  purgePush,
  pushDir,
  readJournal,
  rollbackItems,
  sameFilesystem,
  stageFile,
  stageLink,
  writeItems,
  writeJournal,
  type Journal,
  type JournalItem,
} from "./push/apply-fs.ts";
import { decodeChunk } from "./push/chunk.ts";
import { DOC_OBJECT_MAX, EnvelopeError, openEnvelope } from "./push/envelope.ts";
import {
  FormatError,
  LIMITS,
  decodePlan,
  openManifestDoc,
  sha256Hex,
  wholeFits,
  projectedWholeBytes,
  type Manifest,
  type Plan,
  type Verdict,
} from "./push/format.ts";
import { withApplyLock } from "./fleet-sync.ts";
import { PushGatewayError, type PushGateway } from "./push/gateway.ts";
import { checkRelPath, fileModeFor, findFoldCollisions } from "./push/paths.ts";

export const PUSH_CAP_NAME = "push1";

/** What a member's agent offers the push engine: everything it touches outside its own directories. */
export interface PushEnv {
  fleet: string;
  /** The member's device id: what calls are signed for. */
  member: string;
  work: string;
  gitDir: string;
  secretDir: string;
  now(): number;
  log(text: string): void;
  /** The member's keys: X25519 secrets (current first, then the previous pair), the public half of the current one (base64) and the signing key. */
  keys(): { xSecrets: Uint8Array[]; xpub: string; sign: KeyObject };
  /** The roster this agent verified itself; null for a fleet whose roster is not signed. */
  roster(): Promise<VerifiedRoster | null>;
  incarnation(): Promise<string | undefined>;
  isPrimary(): boolean;
  /** Serialises what writes the member's store and the work tree: a round, a catch-up, the write and publish of a push. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  /** Bring the member to the fleet's head (pull, report applied, observe the ledger of each snapshot taken in). Returns the head's sequence. */
  catchUp(): Promise<number>;
  /** The ledger this member recorded (`FleetMemberState.pushLedger`). */
  recordedLedger(): PushLedgerState | undefined;
  /** The head's own list of pushes: `undefined` when it cannot be opened (never `null` for that). `sender` is the head manifest's senderPublicKey. */
  headLedger(): Promise<{ seq: number; pushes: PushEntry[] | null | undefined; sender?: string }>;
  fetchHead(): Promise<FleetHead>;
  /** The key that published snapshot `seq` (its manifest's senderPublicKey), found by walking back from the head; undefined when it cannot be told. */
  publisherOf(seq: number): Promise<string | undefined>;
  /** `publish()` with this member's recorded state, and the bookkeeping a round publish does (recorded position and ledger). */
  publish(refs: PushRef[]): Promise<PublishResult>;
  gateway(): PushGateway;
  /** A strict look at git's ignore rules: a path it cannot decide is an error. Paths are relative to the work tree. */
  checkIgnored(paths: string[]): Promise<Map<string, boolean>>;
  nestedRepos(): string[];
  /** Why a path looks like a secret (the fleet's allow list applied), or null. */
  secretReason(path: string): string | null;
  /** The tree of the work tree as it is now (a `treeOnly` snapshot). */
  treeNow(): Promise<string>;
  treePaths(tree: string): Promise<Set<string>>;
  /** Paths in `tree` that look like secrets (the fleet's allow list applied). */
  secretsIn(tree: string): Promise<string[]>;
  /** The files the last applied snapshot tracks under a work-relative directory (`""` for all). */
  trackedUnder(dir: string): Promise<string[]>;
  limits(): Promise<{ lastWholeBytes: number; chunkedLimit: number }>;
  foldsCase(): boolean;
  /** Told whenever the state that holds this space's rounds changes (the agent writes it where `prime fleets status` reads it). */
  onBlock?(block: PushBlock | undefined): void;
  /** Whether this space may take pushes now (the capability it says and this are one answer); absent: always. */
  offered?(): boolean;
  /** Stop what the environment keeps running (git's ignore query). */
  close?(): void;
  /** Tests: a hook between the steps of an apply. */
  hooks?: { afterStage?: () => void; afterWrite?: () => void; beforeItem?: (item: JournalItem) => void; beforeRename?: (item: JournalItem) => void; afterRename?: (item: JournalItem) => void; beforeUndo?: (item: JournalItem) => void; afterUndo?: (item: JournalItem) => void; crossFs?: boolean };
}

interface Session {
  pushId: string;
  epk: string;
  callerKeyId: string;
  createdAt: number;
  /** When a call last named this push: a session that has not reached an apply lives only a few minutes after it (`IDLE_SESSION_MS`). */
  touchedAt: number;
  plan?: Plan;
  planRef?: string;
  manifest?: Manifest;
  manifestRef?: string;
  /** The final answer of a push that was published (idempotent re-sends). */
  published?: { seq: number; root32: string };
  applying?: Promise<void>;
  phase: string;
  bytes: number;
  publishing: boolean;
  /** Why the apply ended, when it did not publish: a re-sent apply starts again. */
  last?: { status: string; code?: string; extra?: Record<string, unknown> };
  prefetch?: Promise<void>;
  /** The caller asked to stop: the apply checks it before it writes anything, and ends without. */
  aborted?: boolean;
}

const SESSION_MS = 60 * 60_000;
/**
 * A session that is not applying (it was only planned or prefetched, was a dry run, was refused, or has published) holds a place for this long after its last
 * call, which every poll of its status renews. The hour is for a push with an apply in flight; four places held for an hour by pushes that went nowhere
 * would leave every later push `busy`. (What a published push's re-sent call needs is in the ledger.)
 */
const IDLE_SESSION_MS = 3 * 60_000;
const MAX_SESSIONS = 4;
const PREFETCH_CAP_BYTES = 2 * 1024 * 1024 * 1024;
const FREE_MARGIN_BYTES = 64 * 1024 * 1024;
const KEPT_ROWS_MAX = 1000;
/** Member and caller clocks must agree within this (the ledger takes no entry that is further ahead). */
const CLOCK_SKEW_MS = 10 * 60_000;
const DOWNLOADS_AT_ONCE = 6;
const CALL_TIMEOUT_MS = 60_000;
const MIN_WAIT_MS = 500;
const ABORT_WAIT_MS = 20_000;

/** A blocked state of the space: rounds do not run while it lasts (design §2.9.3 step 13, §2.9.5 rule 7). */
export interface PushBlock {
  reason: "unresolved" | "host-write-anomaly" | "ledger-full" | "journal-unreadable" | "invalid-entry";
  detail: string;
  pushId?: string;
}

/** What the plan or the apply says of a push that is refused for its own deletions. */
function massDeleteRefusal(deleted: number, held: number): string {
  return "the push would delete " + deleted + " of the " + held + " files the fleet holds (" + deletedPercent(held, deleted) + "%): if that is what is meant, send it with --force; otherwise check the source directory";
}

/** What a push is told when the work dir lost files that are not the push's: no flag of the push helps. */
function outsideRefusal(deleted: number, held: number): string {
  return "the work dir on the primary lost " + deleted + " of the " + held + " files the fleet holds besides what the push deletes, outside this push: nothing was changed. Look at it with 'prime fleets status' on that member (a mount that is missing?)";
}

function x25519Secret(pem: string): Buffer {
  return Buffer.from(createPrivateKey(pem).export({ format: "jwk" }).d!, "base64url");
}
export { x25519Secret };

/** The apply was told to stop (`abort`) before it had written anything. */
class ApplyAborted extends Error {}

export function entryOf(pushId: string, ledger: readonly PushEntry[]): PushEntry | undefined {
  return ledger.find((e) => e[0] === pushId);
}

const liveEntries = (entries: readonly PushEntry[], now: number): number => entries.filter((e) => e[2] + PUSH_LEDGER_GRACE_MS > now).length;

export class PushEngine {
  private readonly sessions = new Map<string, Session>();
  private blockedBy: PushBlock | undefined;
  readonly outbox: Outbox;
  private readonly callers: () => Promise<CallerEntry[] | undefined>;

  constructor(
    private readonly env: PushEnv,
    private readonly admission: PushAdmission,
    options: { outbox?: Outbox } = {},
  ) {
    this.outbox = options.outbox ?? new Outbox(env.secretDir, () => env.now());
    this.callers = async () => {
      const v = await env.roster();
      return v === null ? undefined : callersOfRoster(v);
    };
  }

  /** Why this space's rounds are held, if they are. */
  blocked(): PushBlock | undefined {
    return this.blockedBy;
  }

  private setBlock(block: PushBlock | undefined): void {
    this.blockedBy = block;
    try {
      this.env.onBlock?.(block);
    } catch (err) {
      this.env.log(`push: the held state could not be written down (${errText(err)})`);
    }
  }

  private setBlockAnd(block: PushBlock): PushBlock {
    this.setBlock(block);
    return block;
  }

  // ---- jobs --------------------------------------------------------------------------------------------------------------

  /** Handle one job from the space's inbox. A job that is not a valid call by a caller of the roster is dropped without an answer. */
  async handleJob(job: PushJob, name = ""): Promise<void> {
    let callers: CallerEntry[] | undefined;
    try {
      callers = await this.callers();
    } catch (err) {
      this.env.log(`push: the roster could not be read; job ${name} dropped (${errText(err)})`);
      return;
    }
    if (callers === undefined) {
      this.env.log(`push: the roster is not signed; job ${name} dropped`);
      return;
    }
    const admitted = this.admission.admit(job, callers);
    if (!admitted.ok) {
      this.env.log(`push: job ${name} refused (${admitted.failure}: a caller signature that is not valid for this member, now)`);
      return;
    }
    const args = pushCallArgs(admitted.call.request);
    if (!args) {
      this.env.log(`push: job ${name} is not a push call`);
      return;
    }
    try {
      await this.dispatch(admitted.call, args);
    } catch (err) {
      this.env.log(`push: ${args.op} ${args.pushId}: ${errText(err)}`);
      await this.reply(admitted.call, args, { status: "refused", code: "internal" }).catch(() => undefined);
    }
  }

  private async reply(call: Admitted, args: PushCallArgs, body: AnswerBody & { retryAfterMs?: number }): Promise<void> {
    const incarnation = (await this.env.incarnation()) ?? "";
    const binding: AnswerBinding = { fleet: this.env.fleet, incarnation, pushId: args.pushId, op: args.op, member: this.env.member, callNonce: call.nonce };
    const full: AnswerBody = { v: 1, pushId: args.pushId, member: this.env.member, ...body };
    const sealed = sealAnswer(binding, args.epk, full, this.env.keys().sign);
    this.outbox.answer(args.pushId, {
      nonce: call.nonce,
      op: args.op,
      status: full.status,
      seq: full.seq ?? null,
      code: full.code ?? null,
      ...(body.retryAfterMs !== undefined ? { retryAfterMs: body.retryAfterMs } : {}),
      answer: sealed.sealed,
    });
  }

  private recovering: Promise<void> | undefined;
  /** How many aborts were answered for a push (and when the last was): an apply that was on its way before the abort must not start after it. */
  private readonly aborts = new Map<string, { ts: number; at: number }>();

  /** The journals are looked at once before the first job is answered, so that a space held across a restart is held for the jobs too. */
  private ensureRecovered(): Promise<void> {
    this.recovering ??= this.env.exclusive(() => this.beforeRound()).then(
      () => undefined,
      (err) => {
        // Fail closed: a space whose journals could not be looked at is held (and says so), and the next job looks again.
        this.recovering = undefined;
        this.setBlock({ reason: "unresolved", detail: "the journals of the space could not be looked at: " + errText(err) });
        this.env.log(`push: recovery: ${errText(err)}`);
      },
    );
    return this.recovering;
  }

  /**
   * The catch-up a job asks for before it answers. It is not made while a push of this space is written and waits for its publish: what the snapshot will
   * hold is what was pushed, and a pull that rewrites the tree under that journal would put an older file over a newer one when the journal is rolled back.
   */
  private async catchUpIfSettled(): Promise<void> {
    await this.env.exclusive(async () => {
      if (listJournals(this.env.gitDir).journals.some((j) => j.phase === "written")) return;
      await this.env.catchUp();
    });
  }

  /** What a held space answers to a job that would write: the code of the hold (never a plan or a catch-up). */
  private heldAnswer(): AnswerBody | undefined {
    const b = this.blockedBy;
    if (!b) return undefined;
    if (b.reason === "host-write-anomaly" || b.reason === "journal-unreadable") return { status: "refused", code: "host-write-anomaly" };
    return { status: "held", code: b.reason };
  }

  private async dispatch(call: Admitted, args: PushCallArgs): Promise<void> {
    await this.ensureRecovered();
    if (!this.env.isPrimary()) return this.reply(call, args, { status: "refused", code: "not-primary" });
    // A space that does not say `push1` applies nothing, whoever wrote the job into its inbox.
    // (Only a job that starts something is refused for it: the `status` or `abort` of a push that is already in flight is answered, so that a space that stops
    // offering push meanwhile does not turn a push that goes on, and will publish, into a refusal the caller takes as final.)
    const starts = args.op === "hello" || args.op === "plan" || args.op === "prefetch" || args.op === "apply";
    if (starts && this.env.offered && !this.env.offered()) return this.reply(call, args, { status: "refused", code: "push-unavailable" });
    switch (args.op) {
      case "hello":
        return this.hello(call, args);
      case "plan":
        return this.plan(call, args);
      case "prefetch":
        return this.prefetch(call, args);
      case "apply":
        return this.apply(call, args);
      case "status":
        return this.status(call, args);
      case "abort":
        return this.abort(call, args);
    }
  }

  private session(args: PushCallArgs, call: Admitted, create: boolean): Session | undefined {
    const now = this.env.now();
    for (const [id, s] of this.sessions) {
      // An apply, a publish or a download in flight keeps its place whatever the time: its journal and its chunks are bound to it.
      if (s.applying !== undefined || s.publishing || s.prefetch !== undefined) continue;
      if (now - s.createdAt > SESSION_MS || now - s.touchedAt > IDLE_SESSION_MS) this.sessions.delete(id);
    }
    for (const [id, a] of this.aborts) if (now - a.at > SESSION_MS) this.aborts.delete(id);
    const have = this.sessions.get(args.pushId);
    if (have) {
      if (have.callerKeyId !== call.keyId) return undefined;
      have.epk = args.epk;
      have.touchedAt = now;
      return have;
    }
    if (!create || this.sessions.size >= MAX_SESSIONS) return undefined;
    const s: Session = { pushId: args.pushId, epk: args.epk, callerKeyId: call.keyId, createdAt: now, touchedAt: now, phase: "planned", bytes: 0, publishing: false };
    this.sessions.set(args.pushId, s);
    return s;
  }

  /** How long until a place frees up: the soonest a session that is not applying lapses (a minute and a half at most when all are applying). */
  private busyAnswer(): AnswerBody & { retryAfterMs: number } {
    const now = this.env.now();
    let soonest = 90_000;
    for (const s of this.sessions.values()) {
      if (s.applying !== undefined || s.publishing) continue;
      const left = Math.min(SESSION_MS - (now - s.createdAt), IDLE_SESSION_MS - (now - s.touchedAt));
      soonest = Math.min(soonest, Math.max(left, 1000));
    }
    return { status: "refused", code: "busy", retryAfterMs: soonest };
  }

  // ---- hello -------------------------------------------------------------------------------------------------------------

  private async hello(call: Admitted, args: PushCallArgs): Promise<void> {
    const v = await this.env.roster();
    if (v === null) return this.reply(call, args, { status: "refused", code: "roster-stale" });
    const { chunkedLimit } = await this.env.limits().catch(() => ({ chunkedLimit: 0 }));
    const ledger = this.env.recordedLedger();
    await this.reply(call, args, {
      status: "ready",
      rosterHead: rosterHeadWire(v.head),
      headSeq: ledger?.seq ?? 0,
      caps: [PUSH_CAP_NAME],
      limits: { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes, chunkedLimit },
    });
  }

  // ---- plan --------------------------------------------------------------------------------------------------------------

  /** The document of a call: inline, or fetched by reference (its hash and size checked). */
  private async docBytes(args: PushCallArgs): Promise<Buffer> {
    const doc = args.doc;
    if (!doc) throw new FormatError("bad-doc", "the call carries no document");
    if ("inline" in doc) return Buffer.from(doc.inline, "base64url");
    if (doc.bytes > DOC_OBJECT_MAX) throw new FormatError("bad-doc", "the document is too large");
    const gw = this.env.gateway();
    const minted = await gw.urls(args.pushId, [{ op: "get", name: doc.ref }], { timeoutMs: CALL_TIMEOUT_MS });
    const item = minted.items[0];
    if (!item || item.present === true || item.method !== "GET") throw new FormatError("bad-doc", "the gateway gave no way to read the document");
    const body = await gw.get(item, DOC_OBJECT_MAX, { timeoutMs: CALL_TIMEOUT_MS });
    if (body.length !== doc.bytes || sha256Hex(body) !== doc.sha256) throw new FormatError("bad-doc", "the document is not the one that was named");
    return body;
  }

  private async openDoc(kind: "plan" | "manifest", args: PushCallArgs): Promise<Buffer> {
    const incarnation = (await this.env.incarnation()) ?? "";
    const bytes = await this.docBytes(args);
    return openEnvelope(bytes, { kind, fleet: this.env.fleet, incarnation, pushId: args.pushId, deviceId: this.env.member, secrets: this.env.keys().xSecrets }).docBytes;
  }

  private async plan(call: Admitted, args: PushCallArgs): Promise<void> {
    const s = this.session(args, call, true);
    if (!s) return this.reply(call, args, this.busyAnswer());
    const v = await this.env.roster();
    if (v === null) return this.reply(call, args, { status: "refused", code: "roster-stale" });
    // A held space plans nothing and catches up on nothing: its work tree is left as it is.
    const heldNow = this.heldAnswer();
    if (heldNow) return this.reply(call, args, heldNow);
    await this.catchUpIfSettled();
    let plan: Plan;
    try {
      plan = decodePlan(await this.openDoc("plan", args));
    } catch (err) {
      this.env.log(`push: the plan ${args.pushId} was refused (${errText(err)})`);
      return this.reply(call, args, docRefusal(err));
    }
    const incarnation = (await this.env.incarnation()) ?? "";
    if (plan.fleet !== this.env.fleet || plan.incarnation !== incarnation || plan.pushId !== args.pushId || plan.epk !== args.epk) return this.reply(call, args, { status: "refused", code: "wrong-fleet" });
    if (keyIdOfSpub(plan.callerSpub) !== call.keyId) return this.reply(call, args, { status: "refused", code: "not-a-caller" });
    s.plan = plan;
    if (args.doc && "ref" in args.doc) s.planRef = args.doc.ref;
    let result;
    try {
      result = await this.verdicts(plan);
    } catch (err) {
      this.env.log(`push: plan ${args.pushId}: ${errText(err)}`);
      return this.reply(call, args, { status: "retry", code: "ignore-unavailable", retryAfterMs: 2000 });
    }
    const { limits, whole } = result;
    const ledger = this.ledgerFree(await this.currentLedger());
    const answer = {
      v: 1,
      rosterHead: rosterHeadWire(v.head),
      headSeq: this.env.recordedLedger()?.seq ?? 0,
      dest: { kind: result.destKind },
      verdicts: result.verdicts,
      deletes: result.deletes,
      ...(result.held !== undefined ? { held: result.held } : {}),
      kept: result.kept,
      ...(result.keptMore > 0 ? { keptMore: result.keptMore } : {}),
      projected: { wholeBytes: whole, limit: limits.chunkedLimit, ok: wholeFits(whole, limits.chunkedLimit) },
      limits: { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes },
      ledgerFree: ledger,
    };
    if (!answer.projected.ok) return this.reply(call, args, { ...answer, status: "refused", code: "snapshot-too-big" });
    if (ledger <= 0) return this.reply(call, args, { ...answer, status: "refused", code: "ledger-full" });
    await this.reply(call, args, { ...answer, status: "planned" });
  }

  /** Verdict per plan entry, the deletes, the destination, and the projected whole-tree size. */
  private async verdicts(plan: Plan): Promise<{ verdicts: Array<[number, Verdict, string | null]>; deletes: Array<[string, string]>; kept: Array<[string, string]>; keptMore: number; held?: number; destKind: "dir" | "file" | null; whole: number; limits: { lastWholeBytes: number; chunkedLimit: number } }> {
    const work = this.env.work;
    const rel = (p: string): string => joinDest(plan.dest, p);
    const nested = this.env.nestedRepos();
    const inNested = (p: string): boolean => nested.some((n) => p === n || p.startsWith(n + "/"));
    const folded = this.env.foldsCase() ? new Set(findFoldCollisions(plan.entries.map((e) => rel(e.path))).flat()) : new Set<string>();
    const candidates = plan.entries.map((e) => rel(e.path)).filter((p) => !inNested(p) && this.env.secretReason(p) === null && !folded.has(p));
    const ignored = candidates.length > 0 ? await this.env.checkIgnored(candidates) : new Map<string, boolean>();
    const out: Array<[number, Verdict, string | null]> = [];
    let newBytes = 0;
    plan.entries.forEach((e, i) => {
      const path = rel(e.path);
      let verdict: Verdict;
      let current: string | null = null;
      if (!checkRelPath(path).ok || folded.has(path)) verdict = "invalid";
      else if (inNested(path)) verdict = "nested-repo";
      else if (this.env.secretReason(path) !== null) verdict = "secret";
      else if (ignored.get(path) === true) verdict = "ignored";
      else {
        const now = lookAt(join(work, ...path.split("/")));
        const sameKind = (e.kind === "f" && now.kind === "file") || (e.kind === "l" && now.kind === "link") || (e.kind === "d" && now.kind === "dir");
        if (now.kind === "absent") verdict = "new";
        else if (!sameKind) verdict = "type-conflict";
        else if (e.kind === "d") verdict = "same";
        else {
          current = now.sha256 ?? null;
          verdict = now.sha256 === e.sha256 ? "same" : "changed";
        }
      }
      if (verdict === "new" || verdict === "changed") newBytes += e.size;
      out.push([i, verdict, current]);
    });
    const deletes: Array<[string, string]> = [];
    const kept: Array<[string, string]> = [];
    let keptMore = 0;
    if (plan.delete) {
      const entryPaths = plan.entries.map((e) => e.path);
      const covered = (local: string): boolean => entryPaths.some((p) => p === local || p.startsWith(local + "/") || local.startsWith(p + "/"));
      const tracked = await this.env.trackedUnder(plan.dest);
      const prefix = plan.dest === "" ? "" : plan.dest + "/";
      const candidates: string[] = [];
      for (const full of tracked) {
        if (!full.startsWith(prefix)) continue;
        const local = full.slice(prefix.length);
        if (local === "" || !checkRelPath(local).ok || covered(local)) continue;
        candidates.push(full);
      }
      // Only tracked files that are not ignored or secret now are deleted: what is only on this machine is kept, and said so.
      const asked = candidates.filter((f) => this.env.secretReason(f) === null);
      const strict = asked.length > 0 ? await this.env.checkIgnored(asked) : new Map<string, boolean>();
      const deletable = new Set<string>();
      for (const full of asked) {
        if (strict.get(full) === true) continue;
        const now = lookAt(join(work, ...full.split("/")));
        if ((now.kind === "file" || now.kind === "link") && now.sha256) {
          deletes.push([full.slice(prefix.length), now.sha256]);
          deletable.add(full);
        }
      }
      deletes.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
      for (const full of walkFiles(join(work, ...(plan.dest === "" ? [] : plan.dest.split("/"))), plan.dest)) {
        if (deletable.has(full) || !full.startsWith(prefix)) continue;
        const local = full.slice(prefix.length);
        if (covered(local)) continue;
        if (kept.length >= KEPT_ROWS_MAX) keptMore++;
        else kept.push([local, "kept-untracked"]);
      }
      kept.sort((a, b) => Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
    }
    const destAbs = plan.dest === "" ? work : join(work, ...plan.dest.split("/"));
    const d = lookAt(destAbs);
    const destKind = d.kind === "dir" ? "dir" : d.kind === "absent" ? null : "file";
    const limits = await this.env.limits();
    // How many files the fleet holds, said when the push deletes enough of them for the caller to need to know (see `isMassDeletion`).
    const held = deletes.length > MASS_DELETE_MIN ? (await this.env.trackedUnder("")).length : undefined;
    return { verdicts: out, deletes, kept, keptMore, ...(held !== undefined ? { held } : {}), destKind, whole: projectedWholeBytes(limits.lastWholeBytes, newBytes), limits };
  }

  // ---- ledger ----------------------------------------------------------------------------------------------------------

  /** The ledger as it stands at the head: the head's own list, or what this member recorded for exactly that sequence. undefined: not known. */
  private async currentLedger(): Promise<{ seq: number; pushes: PushEntry[] } | undefined> {
    const head = await this.env.headLedger();
    if (Array.isArray(head.pushes)) return { seq: head.seq, pushes: head.pushes };
    if (head.pushes === null) return { seq: head.seq, pushes: [] };
    const own = this.env.recordedLedger();
    return own !== undefined && own.seq === head.seq ? { seq: own.seq, pushes: own.pushes } : undefined;
  }

  private ledgerFree(ledger: { pushes: PushEntry[] } | undefined): number {
    return PUSH_LEDGER_MAX - liveEntries(ledger?.pushes ?? [], this.env.now());
  }

  // ---- prefetch --------------------------------------------------------------------------------------------------------

  private async prefetch(call: Admitted, args: PushCallArgs): Promise<void> {
    const s = this.session(args, call, true);
    if (!s) return this.reply(call, args, this.busyAnswer());
    const refs = args.refs ?? [];
    if (refs.length > 0 && s.prefetch === undefined) {
      s.phase = "prefetching";
      s.prefetch = this.fetchChunks(s, refs.map(([name, sha, len]) => ({ name, sha256: sha, len }))).then(
        () => undefined,
        (err) => this.env.log(`push: prefetch ${args.pushId}: ${errText(err)}`),
      ).finally(() => {
        s.prefetch = undefined;
      });
    }
    await this.reply(call, args, { status: "accepted", phase: s.phase, bytes: s.bytes });
  }

  private chunkFile(pushId: string, objectId: string): string {
    return join(pushDir(this.env.gitDir, pushId), "c", objectId);
  }

  /** Download chunk objects into the host-only staging directory, four to eight at a time; each is checked against its hash and length. Returns the names that could not be had. */
  private async fetchChunks(s: Session, wanted: Array<{ name: string; sha256: string; len: number }>): Promise<{ missing: string[]; corrupt: string[] }> {
    const gw = this.env.gateway();
    const dir = join(pushDir(this.env.gitDir, s.pushId), "c");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const missing: string[] = [];
    const corrupt: string[] = [];
    const todo = wanted.filter((w) => {
      const f = join(dir, w.name.slice(2));
      try {
        if (statSync(f).size === w.len && sha256Hex(readFileSync(f)) === w.sha256) return false;
      } catch {
        // not staged yet
      }
      return true;
    });
    for (let i = 0; i < todo.length; i += DOWNLOADS_AT_ONCE) {
      if (s.aborted) throw new ApplyAborted();
      const group = todo.slice(i, i + DOWNLOADS_AT_ONCE);
      const minted = await this.mintGets(s.pushId, group.map((w) => w.name));
      await Promise.all(
        group.map(async (w, k) => {
          const item = minted.items[k];
          if (!item || item.present === true || item.method !== "GET") {
            missing.push(w.name);
            return;
          }
          let body: Buffer;
          try {
            body = await gw.get(item, w.len, { timeoutMs: CALL_TIMEOUT_MS });
          } catch (err) {
            if (err instanceof PushGatewayError && err.status === 404 && err.coded) missing.push(w.name);
            else if (err instanceof PushGatewayError && err.code === "too-big") corrupt.push(w.name);
            else throw err;
            return;
          }
          if (body.length !== w.len || sha256Hex(body) !== w.sha256) {
            corrupt.push(w.name);
            return;
          }
          // The cap is the member's, all pushes together, and what is left on the disk is looked at before a piece is written.
          let held = 0;
          for (const other of this.sessions.values()) held += other.bytes;
          if (held + body.length > PREFETCH_CAP_BYTES) throw new PushConflict("no-space", "more than the staging cap of 2 GiB is wanted");
          const free = freeBytes(this.env.gitDir);
          if (free !== undefined && free < body.length + FREE_MARGIN_BYTES) throw new PushConflict("no-space", "the disk has no room for the staging");
          const tmp = join(dir, w.name.slice(2) + ".part");
          writeFileSync(tmp, body, { mode: 0o600 });
          renameSync(tmp, join(dir, w.name.slice(2)));
          s.bytes += body.length;
        }),
      );
    }
    return { missing, corrupt };
  }

  /** URLs to read objects from: for the names asked, in order. An item the gateway refuses as not found comes back as undefined. */
  private async mintGets(pushId: string, names: string[]): Promise<{ items: Array<Awaited<ReturnType<PushGateway["urls"]>>["items"][number] | undefined> }> {
    const gw = this.env.gateway();
    try {
      return await gw.urls(pushId, names.map((name) => ({ op: "get" as const, name })), { timeoutMs: CALL_TIMEOUT_MS });
    } catch (err) {
      if (!(err instanceof PushGatewayError) || err.status !== 404 || names.length === 1) {
        if (err instanceof PushGatewayError && err.status === 404) return { items: [undefined] };
        throw err;
      }
      // One of them is not there: they are asked one by one, so that it is only that one.
      const items: Array<Awaited<ReturnType<PushGateway["urls"]>>["items"][number] | undefined> = [];
      for (const name of names) items.push((await this.mintGets(pushId, [name])).items[0]);
      return { items };
    }
  }

  // ---- apply -----------------------------------------------------------------------------------------------------------

  private async apply(call: Admitted, args: PushCallArgs): Promise<void> {
    const have = this.sessions.get(args.pushId);
    if (have?.callerKeyId !== undefined && have.callerKeyId !== call.keyId) return this.reply(call, args, { status: "refused", code: "not-a-caller" });
    // A push that is being applied, or was published, is answered from what is known.
    if (have?.published) return this.reply(call, args, { status: "published", seq: have.published.seq, root32: have.published.root32 });
    if (have?.applying) return this.reply(call, args, { status: "running", phase: have.phase, bytes: have.bytes });
    // Step 1 and 2: lease, catch up, then the ledger by the pushId of the signed arguments. A held space catches up on nothing: it answers from the ledger it
    // has recorded and from the journals.
    if (this.blockedBy === undefined) await this.catchUpIfSettled();
    const hit = await this.ledgerHit(args.pushId);
    if (hit) return this.reply(call, args, hit);
    // A push that has a journal is never applied again: its files are written (or being put back), and the backups under its directory are the only copy of
    // what it replaced. A re-sent apply is answered with where the journal stands.
    const kept = readJournal(this.env.gitDir, args.pushId);
    if (kept !== undefined) {
      const held = this.journalAnswer(kept, have);
      if (held) return this.reply(call, args, held);
    }
    // A space that is held writes nothing more to its work tree: another push says why it waits.
    const heldNow = this.heldAnswer();
    if (heldNow) return this.reply(call, args, heldNow);
    // An abort that was answered while this job was catching up or reading the ledger wins: nothing of this push is started.
    const ab = this.aborts.get(args.pushId);
    if (ab !== undefined && call.ts <= ab.ts) return this.reply(call, args, { status: "refused", code: "aborted" });
    const s = this.session(args, call, true);
    if (!s) return this.reply(call, args, this.busyAnswer());
    s.last = undefined;
    // A new run is not the one an earlier abort (that timed out) was for.
    s.aborted = false;
    s.phase = "accepted";
    s.applying = this.runApply(s, args).catch((err) => this.env.log(`push: apply ${args.pushId}: ${errText(err)}`)).finally(() => {
      s.applying = undefined;
    });
    await this.reply(call, args, { status: "accepted", phase: s.phase, bytes: s.bytes });
  }

  /** The ledger's word on a push, when it has one. A space that is held (whose gateway may be the very thing it waits for) says nothing of a ledger it cannot read. */
  private async ledgerHit(pushId: string): Promise<AnswerBody | undefined> {
    if (this.blockedBy === undefined) return this.ledgerAnswer(pushId);
    try {
      const hit = await this.ledgerAnswer(pushId);
      return hit?.status === "retry" ? undefined : hit;
    } catch {
      return undefined;
    }
  }

  /** `published` (with seq and root32) for a push the ledger lists, `replayed` for one that has expired, undefined for a miss (or `retry` when the ledger cannot be read). */
  private async ledgerAnswer(pushId: string): Promise<AnswerBody | undefined> {
    const ledger = await this.currentLedger();
    if (ledger === undefined) return { status: "retry", code: "ledger-unknown", retryAfterMs: 2000 };
    const e = entryOf(pushId, ledger.pushes);
    if (!e) return undefined;
    if (e[2] <= this.env.now()) return { status: "refused", code: "replayed" };
    return { status: "published", seq: e[1], root32: e[3] };
  }

  /** What a journal that is not at its end says to a caller who asks about its push: undefined for one that is over (published or put back). */
  private journalAnswer(journal: Journal, session: Session | undefined): AnswerBody | undefined {
    switch (journal.phase) {
      case "anomaly":
        return { status: "refused", code: "host-write-anomaly" };
      case "written": {
        const block = this.blockedBy?.pushId === journal.pushId ? this.blockedBy : undefined;
        if (block !== undefined && (block.reason === "ledger-full" || block.reason === "unresolved" || block.reason === "invalid-entry")) return { status: "held", code: block.reason };
        const code = session?.last?.code;
        return { status: "running", phase: "publishing", bytes: 0, ...(code && code !== "ledger-full" && code !== "unresolved" ? { code } : {}) };
      }
      case "writing":
      case "rolling-back":
        return { status: "running", phase: "recovering", bytes: 0 };
      default:
        return undefined;
    }
  }

  private async status(call: Admitted, args: PushCallArgs): Promise<void> {
    const s = this.sessions.get(args.pushId);
    if (s && s.callerKeyId !== call.keyId) return this.reply(call, args, { status: "refused", code: "not-a-caller" });
    if (s?.applying) {
      const waitMs = Math.max(MIN_WAIT_MS, (args.waitMs ?? 0) - 2000);
      await Promise.race([s.applying, new Promise((r) => setTimeout(r, waitMs))]);
    }
    const now = this.sessions.get(args.pushId);
    if (now?.published) return this.reply(call, args, { status: "published", seq: now.published.seq, root32: now.published.root32 });
    if (now?.applying) return this.reply(call, args, { status: "running", phase: now.phase, bytes: now.bytes });
    const journal = readJournal(this.env.gitDir, args.pushId);
    if (journal) {
      const held = this.journalAnswer(journal, now);
      if (held) return this.reply(call, args, held);
    }
    if (now?.last && now.last.status !== "published") return this.reply(call, args, { status: now.last.status, ...(now.last.code ? { code: now.last.code } : {}), ...(now.last.extra ?? {}) });
    // Step 1 and 2 for a push this agent knows nothing of: catch up before saying anything (a held space does not: it says what holds it).
    if (this.blockedBy === undefined) await this.catchUpIfSettled();
    const hit = await this.ledgerHit(args.pushId);
    if (hit) return this.reply(call, args, hit);
    const heldNow = this.heldAnswer();
    if (heldNow) return this.reply(call, args, heldNow);
    await this.reply(call, args, { status: "unknown" });
  }

  private async abort(call: Admitted, args: PushCallArgs): Promise<void> {
    const s = this.sessions.get(args.pushId);
    if (s && s.callerKeyId !== call.keyId) return this.reply(call, args, { status: "refused", code: "not-a-caller" });
    if (s?.publishing) return this.reply(call, args, { status: "running", phase: "publishing", bytes: s.bytes });
    if (s?.applying) {
      // An apply that is on its way is told to stop, and is waited for: `aborted` is said only once nothing of this push will be written.
      s.aborted = true;
      await Promise.race([s.applying, new Promise((r) => setTimeout(r, ABORT_WAIT_MS))]);
      if (this.sessions.get(args.pushId)?.applying) return this.reply(call, args, { status: "running", phase: s.phase, bytes: s.bytes });
      if (s.published) return this.reply(call, args, { status: "published", seq: s.published.seq, root32: s.published.root32 });
    }
    const settled = await this.env.exclusive(async (): Promise<AnswerBody | undefined> => {
      const live = this.sessions.get(args.pushId);
      if (live?.applying || live?.publishing) {
        live.aborted = true;
        return { status: "running", phase: live.phase, bytes: live.bytes };
      }
      const journal = readJournal(this.env.gitDir, args.pushId);
      if (journal?.phase === "anomaly") return { status: "refused", code: "host-write-anomaly" };
      if (journal?.phase === "written") {
        const outcome = await this.resolveJournal(journal);
        if (outcome === "published") return { status: "published", seq: journal.seq ?? null, root32: journal.root };
        if (outcome === "unresolved") return { status: "held", code: "unresolved" };
        if (outcome === "anomaly") return { status: "refused", code: "host-write-anomaly" };
        // The head shows it was not published (or it was still waiting to be): the files are put back at the caller's request.
        if (outcome === "pending" && !(await this.undo(journal))) return { status: "refused", code: "host-write-anomaly" };
      } else if (journal?.phase === "writing" || journal?.phase === "rolling-back") {
        // Once the writing has begun an abort changes nothing: the agent's own recovery puts the files back.
        return { status: "running", phase: "recovering", bytes: 0 };
      } else if (journal !== undefined) {
        purgePush(this.env.gitDir, args.pushId, { journal: true });
      }
      this.sessions.delete(args.pushId);
      purgePush(this.env.gitDir, args.pushId);
      this.aborts.set(args.pushId, { ts: Math.max(call.ts, this.aborts.get(args.pushId)?.ts ?? 0), at: this.env.now() });
      return undefined;
    });
    if (settled) return this.reply(call, args, settled);
    await this.reply(call, args, { status: "aborted" });
  }

  /** Steps 3 to 13 for one push. Ends in a final state of the session: published, or why not. */
  private async runApply(s: Session, args: PushCallArgs): Promise<void> {
    const fail = async (status: string, code: string, extra?: Record<string, unknown>): Promise<void> => {
      s.last = { status, code, ...(extra ? { extra } : {}) };
      s.phase = "failed";
    };
    const stopped = (): boolean => s.aborted === true;
    // 3. Open.
    s.phase = "opening";
    let manifest: Manifest;
    try {
      const opened = openManifestDoc(await this.openDoc("manifest", args));
      manifest = opened.manifest;
    } catch (err) {
      this.env.log(`push: the manifest of ${args.pushId} was refused (${errText(err)})`);
      const r = docRefusal(err);
      return fail(r.status, r.code!);
    }
    if (stopped()) return fail("refused", "aborted");
    // 4. Authenticate.
    const v = await this.env.roster();
    if (v === null) return fail("refused", "roster-stale");
    const incarnation = (await this.env.incarnation()) ?? "";
    const now = this.env.now();
    if (manifest.fleet !== this.env.fleet || manifest.incarnation !== incarnation) return fail("refused", "wrong-fleet");
    if (manifest.pushId !== args.pushId) return fail("refused", "bad-doc");
    if (keyIdOfSpub(manifest.callerSpub) !== s.callerKeyId || !callersOfRoster(v).some((c) => c.keyId === s.callerKeyId)) return fail("refused", "not-a-caller");
    if (now >= manifest.expiresAt) return fail("refused", "expired");
    // Member and caller clocks agree within ten minutes: a manifest dated further ahead is from a clock that is wrong on one side, and says which.
    if (manifest.createdAt > now + CLOCK_SKEW_MS) {
      return fail("refused", "clock-skew", { reason: `the manifest is dated ${new Date(manifest.createdAt).toISOString()} and this member's clock says ${new Date(now).toISOString()}; the clocks are to agree within 10 minutes: fix the time (NTP) of the device that is ahead`, memberNow: now, createdAt: manifest.createdAt });
    }
    const live = liveMembers(v).filter((t) => t.role !== "viewer");
    const rosterHead = rosterHeadWire(v.head);
    const recipients = (await this.recipientsOf(args)) ?? [];
    for (const r of recipients) {
      if (!live.some((t) => t.device === r.deviceId && t.xpub !== null && keyIdOf(t.xpub) === r.keyId)) return fail("refused", "roster-stale", { rosterHead });
    }
    if (!recipients.some((r) => r.deviceId === this.env.member)) return fail("refused", "not-wrapped-for-me");
    if (ledgerRefuses(this.env.recordedLedger(), manifest.createdAt, now)) return fail("refused", "ledger-broken");
    s.manifest = manifest;
    if (args.doc && "ref" in args.doc) s.manifestRef = args.doc.ref;
    // 5. Validate: limits, the projected whole tree, and room in the ledger (before anything is downloaded or written).
    const wherever = [...manifest.entries.map((e) => joinDest(manifest.dest, e.path)), ...manifest.deletes.map((d) => joinDest(manifest.dest, d.path))];
    const nested = this.env.nestedRepos();
    if (wherever.some((p) => nested.some((n) => p === n || p.startsWith(n + "/")))) return fail("refused", "invalid-path");
    if (this.env.foldsCase() && findFoldCollisions(wherever).length > 0) return fail("refused", "invalid-path");
    const newBytes = manifest.entries.reduce((n, e) => n + (e.kind === "f" ? e.size : 0), 0);
    let limits: { lastWholeBytes: number; chunkedLimit: number };
    try {
      limits = await this.env.limits();
    } catch (err) {
      this.env.log(`push: ${args.pushId}: the fleet's size could not be read (${errText(err)})`);
      return fail("retry", "ledger-unknown", { retryAfterMs: 3000 });
    }
    if (!wholeFits(projectedWholeBytes(limits.lastWholeBytes, newBytes), limits.chunkedLimit)) return fail("refused", "snapshot-too-big", { projected: { wholeBytes: projectedWholeBytes(limits.lastWholeBytes, newBytes), limit: limits.chunkedLimit } });
    const ledger = await this.currentLedger();
    if (ledger === undefined) return fail("retry", "ledger-unknown", { retryAfterMs: 2000 });
    const ref = refOf(manifest);
    // The entry must be one a reader of the ledger accepts, before anything is written: a manifest dated ahead of this member's clock by more than the skew
    // allowed (member clocks are to be within 10 minutes of each other) would be refused by every publish after the files were written.
    const problem = pushEntryProblem([ref.id, ledger.seq + 1, ref.exp, ref.root], now);
    if (problem !== undefined) return fail("refused", "limits", { reason: problem + " (the clocks of the caller and of this member are to be within 10 minutes of each other)" });
    try {
      carryPushes(ledger.pushes, [[ref.id, ledger.seq + 1, ref.exp, ref.root]], now);
    } catch (err) {
      if (err instanceof LedgerFullError) return fail("refused", "ledger-full");
      this.env.log(`push: ${args.pushId}: the ledger refused the entry: ${errText(err)}`);
      return fail("refused", "limits");
    }
    if (stopped()) return fail("refused", "aborted");
    // 6. Download what is not staged, and check it.
    s.phase = "downloading";
    const needed = manifest.chunks.map((c) => ({ name: "c-" + c.objectId, sha256: c.cipherSha256, len: c.cipherLen }));
    let got: { missing: string[]; corrupt: string[] };
    try {
      got = await this.fetchChunks(s, needed);
    } catch (err) {
      if (err instanceof ApplyAborted) return fail("refused", "aborted");
      if (err instanceof PushConflict) return fail("refused", err.code);
      this.env.log(`push: download ${args.pushId}: ${errText(err)}`);
      return fail("retry", "download-failed", { retryAfterMs: 3000 });
    }
    if (got.missing.length > 0) return fail("refused", "chunk-missing", { names: got.missing });
    if (got.corrupt.length > 0) return fail("refused", "chunk-corrupt", { names: got.corrupt });
    if (stopped()) return fail("refused", "aborted");
    // 7. Stage into the host-only directory.
    s.phase = "staging";
    // Staging and backups are on the work tree's file system, so that no rename of a push or of its rollback goes across devices: checked before any write.
    if (this.env.hooks?.crossFs ?? !sameFilesystem(this.env.gitDir, this.env.work)) {
      this.env.log(`push: ${s.pushId}: the staging directory is not on the file system of the work tree`);
      return fail("refused", "staging-cross-fs");
    }
    const total = manifest.entries.reduce((n, e) => n + e.size, 0);
    const free = freeBytes(this.env.gitDir);
    if (free !== undefined && free < 2 * total) return fail("refused", "no-space");
    let staged: Array<{ entry: Manifest["entries"][number]; name: string; id: { dev: number; ino: number } }>;
    try {
      staged = this.stage(s.pushId, manifest);
    } catch (err) {
      if (err instanceof PushConflict) return fail("refused", err.code === "conflict" ? "chunk-corrupt" : err.code);
      if (err instanceof Error && /chunk/.test(err.message)) return fail("refused", "chunk-corrupt");
      throw err;
    }
    this.env.hooks?.afterStage?.();
    if (stopped()) return fail("refused", "aborted");
    // 8 to 13 are one step of the member's life: a round, a catch-up and this do not interleave.
    const again = await this.env.exclusive(() => this.commit(s, manifest, staged, fail));
    // A publish in doubt that did not land is made again once, after the wait the gateway asked for: that wait is not spent holding the member's lock.
    if (again) {
      try {
        await sleepMs(again.waitMs);
        await this.env.exclusive(() => this.republish(s, again.journal, fail));
      } finally {
        s.publishing = false;
      }
    }
  }

  private async recipientsOf(args: PushCallArgs): Promise<Array<{ deviceId: string; keyId: string }> | undefined> {
    try {
      const incarnation = (await this.env.incarnation()) ?? "";
      return openEnvelope(await this.docBytes(args), { kind: "manifest", fleet: this.env.fleet, incarnation, pushId: args.pushId, deviceId: this.env.member, secrets: this.env.keys().xSecrets }).recipients;
    } catch {
      return undefined;
    }
  }

  private stage(pushId: string, manifest: Manifest): Array<{ entry: Manifest["entries"][number]; name: string; id: { dev: number; ino: number } }> {
    const cache = new Map<number, Buffer>();
    const chunk = (index: number): Buffer => {
      const hit = cache.get(index);
      if (hit) return hit;
      const row = manifest.chunks[index]!;
      const plain = decodeChunk({
        object: readFileSync(this.chunkFile(pushId, row.objectId)),
        objectId: row.objectId,
        codec: row.codec,
        chunkKey: Buffer.from(row.chunkKey, "base64url"),
        plainLen: row.plainLen,
        plainSha256: row.plainSha256,
        cipherSha256: row.cipherSha256,
      });
      cache.clear();
      cache.set(index, plain);
      return plain;
    };
    const out: Array<{ entry: Manifest["entries"][number]; name: string; id: { dev: number; ino: number } }> = [];
    manifest.entries.forEach((entry, n) => {
      const st = entry.kind === "f" ? stageFile(this.env.gitDir, pushId, n, entry, chunk) : stageLink(this.env.gitDir, pushId, n, entry.target!);
      out.push({ entry, name: st.name, id: st.id });
    });
    return out;
  }

  /** Steps 8 to 13, under the exclusive lock of the member. */
  private async commit(
    s: Session,
    manifest: Manifest,
    staged: Array<{ entry: Manifest["entries"][number]; name: string; id: { dev: number; ino: number } }>,
    fail: (status: string, code: string, extra?: Record<string, unknown>) => Promise<void>,
  ): Promise<{ journal: Journal; waitMs: number } | void> {
    const { work, gitDir } = this.env;
    // The lease is the member's to hold when files are written: a member that has lost it writes nothing.
    if (!this.env.isPrimary()) return fail("refused", "not-primary");
    if (s.aborted) return fail("refused", "aborted");
    // A hold that came while this push was downloaded (another push's anomaly, an unresolved journal) stops it here, under the lock where every hold is set:
    // nothing is written and nothing is caught up.
    const heldNow = this.heldAnswer();
    if (heldNow) {
      this.purgeStaging(s.pushId);
      return fail(heldNow.status, heldNow.code!);
    }
    // Another push of the space is written and waits for its publish: a catch-up now would rewrite the tree under its journal (and a rollback of that journal
    // would put an older file over a newer one). This one asks again once the other is settled.
    if (listJournals(gitDir).journals.some((j) => j.phase === "written" && j.pushId !== s.pushId)) {
      this.purgeStaging(s.pushId);
      return fail("retry", "push-waiting", { retryAfterMs: 3000 });
    }
    s.phase = "checking";
    // The head may have moved while chunks came down: the member catches up again before it looks at the files (the pull takes the apply lock itself).
    const builtOn = await this.env.catchUp();
    // 8 to 10 hold the apply lock of the member's store (a `prime fleets sync` or a takeover in another process writes the same work tree), and nothing
    // else: the lock is let go before the replication check and the publish. The pull took it itself above, and it is not re-entrant.
    const failed = async (done: Promise<void>): Promise<undefined> => {
      await done;
      return undefined;
    };
    const written = await withApplyLock(gitDir, async () => {
      if (s.aborted) return failed(fail("refused", "aborted"));
      // 8. If-match, hashing now, and what is there is recorded.
      const items: JournalItem[] = [];
      const conflicts: string[] = [];
      const typeConflicts: string[] = [];
      let backups = 0;
      let trackedAll: Set<string> | undefined;
      // The tracked files a replaced directory takes with it: deletions of the push too.
      let dirGone = 0;
      for (const { entry, name, id } of staged) {
        const rel = joinDest(manifest.dest, entry.path);
        const now = lookAt(join(work, ...rel.split("/")));
        if (!matches(now, entry.ifMatch)) {
          conflicts.push(entry.path);
          continue;
        }
        if ((now.kind === "dir" || now.kind === "other") && !manifest.force) {
          conflicts.push(entry.path);
          continue;
        }
        // A directory that `force` replaces is taken aside whole: it must hold nothing but what the fleet tracks (and is not ignored or secret), or what is
        // only on this machine would go with it.
        if (now.kind === "dir") {
          trackedAll ??= new Set(await this.env.trackedUnder(""));
          const inside = walkFiles(join(work, ...rel.split("/")), rel);
          const loose = inside.filter((f) => !trackedAll!.has(f) || this.env.secretReason(f) !== null);
          const strictInside = inside.length - loose.length > 0 ? await this.env.checkIgnored(inside.filter((f) => !loose.includes(f))) : new Map<string, boolean>();
          if (loose.length > 0 || [...strictInside.values()].some((v) => v) || inside.length >= 20_000) {
            typeConflicts.push(entry.path);
            continue;
          }
          dirGone += inside.length;
        }
        items.push({
          rel,
          kind: entry.kind,
          newSha256: entry.kind === "f" ? entry.sha256 : sha256Hex(entry.target!),
          target: entry.target,
          mode: entry.kind === "f" ? fileModeFor(entry.mode, now.kind === "file" ? now.mode : undefined) : null,
          backup: now.kind === "absent" ? null : "b" + backups++,
          staged: name,
          old: now.kind === "absent" ? null : now.id!,
          ...(now.sha256 !== undefined ? { oldSha256: now.sha256 } : {}),
          stagedId: id,
          ...(now.kind === "dir" ? { oldWasDir: true } : {}),
        });
      }
      // A deletion is of a file the fleet tracks under the destination (the files the last snapshot holds), never of something that is only on this machine:
      // not an untracked file, an ignored one, or one that looks like a secret, whatever `force` and the caller's if-match say.
      const tracked = manifest.deletes.length > 0 ? new Set(await this.env.trackedUnder(manifest.dest)) : new Set<string>();
      const strict = manifest.deletes.length > 0 ? await this.env.checkIgnored(manifest.deletes.map((d) => joinDest(manifest.dest, d.path)).filter((p) => tracked.has(p))) : new Map<string, boolean>();
      for (const d of manifest.deletes) {
        const rel = joinDest(manifest.dest, d.path);
        if (!tracked.has(rel) || this.env.secretReason(rel) !== null || strict.get(rel) === true) {
          this.purgeStaging(s.pushId);
          return failed(fail("refused", "invalid-path", { paths: [d.path] }));
        }
        const now = lookAt(join(work, ...rel.split("/")));
        if (now.kind === "absent") {
          if (d.ifMatch === "" || d.ifMatch === null) continue;
          conflicts.push(d.path);
          continue;
        }
        if (!matches(now, d.ifMatch) || now.kind === "dir" || now.kind === "other") {
          conflicts.push(d.path);
          continue;
        }
        items.push({ rel, kind: "x", newSha256: null, target: null, mode: null, backup: "b" + backups++, staged: null, old: now.id!, ...(now.sha256 !== undefined ? { oldSha256: now.sha256 } : {}), stagedId: null });
      }
      if (typeConflicts.length > 0) {
        this.purgeStaging(s.pushId);
        return failed(fail("refused", "type-conflict", { paths: typeConflicts.slice(0, 200) }));
      }
      if (conflicts.length > 0) {
        this.purgeStaging(s.pushId);
        return failed(fail("refused", "conflict", { paths: conflicts.slice(0, 200) }));
      }
      const pre = await this.env.treeNow();
      const prePaths = await this.env.treePaths(pre);
      // The agent never publishes an empty work tree over a fleet that holds files (see `EmptyTreeRefusedError`): a push that would leave nothing
      // (it deletes everything there is) is refused here, before anything is written, and not found out at the publish.
      if (prePaths.size > 0) {
        const gone = new Set(items.filter((i) => i.kind === "x").map((i) => i.rel));
        const added = items.filter((i) => i.kind !== "x" && !prePaths.has(i.rel)).length;
        const left = [...prePaths].filter((p) => !gone.has(p)).length + added;
        if (left === 0 && (await this.env.trackedUnder("")).length > 0) {
          this.purgeStaging(s.pushId);
          return failed(fail("refused", "limits", { reason: "the push would leave the work tree empty: the agent does not publish an empty tree over a fleet that holds files" }));
        }
      }
      // A push that deletes most of the fleet's files (`--delete` of a big tree, or a directory replaced) is a deliberate deletion, but a wrong source
      // directory looks the same: it goes through only when the caller said `--force`. Its own deletions are then in its journal, and the publish does not
      // count them (what the work dir lost besides them is still guarded).
      const goneTracked = items.filter((i) => i.kind === "x").length + dirGone;
      if (goneTracked > MASS_DELETE_MIN && manifest.force !== true) {
        const held = (await this.env.trackedUnder("")).length;
        if (isMassDeletion(held, goneTracked)) {
          this.purgeStaging(s.pushId);
          return failed(fail("refused", "limits", { reason: massDeleteRefusal(goneTracked, held) }));
        }
      }
      const ref = refOf(manifest);
      const journal: Journal = {
        v: 1,
        pushId: s.pushId,
        phase: "writing",
        exp: ref.exp,
        root: ref.root,
        publisher: this.env.keys().xpub,
        builtOn,
        docs: [s.manifestRef, s.planRef].filter((d): d is string => d !== undefined),
        items: orderItems(items),
        startedAt: this.env.now(),
      };
      // The ledger has room for this push, checked again before the first byte is written.
      const ledger = await this.currentLedger();
      try {
        carryPushes(ledger?.pushes ?? [], [[ref.id, (ledger?.seq ?? 0) + 1, ref.exp, ref.root]], this.env.now());
      } catch (err) {
        this.purgeStaging(s.pushId);
        return failed(fail("refused", err instanceof LedgerFullError ? "ledger-full" : "limits"));
      }
      // 9. Journal (fsynced), then 10. write.
      writeJournal(gitDir, journal);
      s.phase = "writing";
      try {
        const hooks = this.env.hooks;
        writeItems({
          work,
          gitDir,
          journal,
          ...(hooks?.beforeItem ? { beforeItem: hooks.beforeItem } : {}),
          ...(hooks?.beforeRename ? { beforeRename: hooks.beforeRename } : {}),
          ...(hooks?.afterRename ? { afterRename: hooks.afterRename } : {}),
        });
        fsyncDirs(work, journal.items);
      } catch (err) {
        if (err instanceof HostWriteAnomaly) {
          this.holdAnomaly(journal, err.message);
          return failed(fail("refused", "host-write-anomaly"));
        }
        if (!(await this.undo(journal))) return failed(fail("refused", "host-write-anomaly"));
        if (err instanceof PushConflict) return failed(fail("refused", err.code === "conflict" ? "invalid-path" : err.code));
        if (err instanceof Error && (err as { code?: string }).code === "ENOSPC") return failed(fail("refused", "no-space"));
        return failed(fail("refused", err instanceof Error && /outside|escape|resolves/.test(err.message) ? "invalid-path" : "internal"));
      }
      journal.phase = "written";
      writeJournal(gitDir, journal);
      this.env.hooks?.afterWrite?.();
      return { journal, pre, prePaths };
    });
    if (written === undefined) return;
    const { journal, pre, prePaths } = written;
    // 11. The replication check: what the snapshot will hold is what was pushed.
    s.phase = "checking-tree";
    const problem = await this.replicationProblem(manifest, journal, pre, prePaths);
    if (problem) {
      if (!(await this.undo(journal))) return fail("refused", "host-write-anomaly");
      return fail("refused", problem.code, { paths: problem.paths.slice(0, 200) });
    }
    // 12. Publish.
    s.phase = "publishing";
    return this.publishPush(s, journal, fail);
  }

  private async replicationProblem(manifest: Manifest, journal: Journal, preTree: string, prePaths: Set<string>): Promise<{ code: string; paths: string[] } | undefined> {
    const tree = await this.env.treeNow();
    const paths = await this.env.treePaths(tree);
    const written = journal.items.filter((i) => i.kind !== "x").map((i) => i.rel);
    const missing = written.filter((p) => !paths.has(p));
    if (missing.length > 0) return { code: "ignored-after-write", paths: missing };
    const secret = new Set(await this.env.secretsIn(tree));
    const hit = written.filter((p) => secret.has(p));
    if (hit.length > 0) return { code: "secret-kept", paths: hit };
    const kept = journal.items.filter((i) => i.kind === "x").map((i) => i.rel).filter((p) => paths.has(p));
    if (kept.length > 0) return { code: "ignored-after-write", paths: kept };
    // Paths outside the push that were in the tree before, still exist on disk, and are not in the tree now: newly ignored (a pushed .gitignore).
    const touched = new Set(journal.items.map((i) => i.rel));
    const left: string[] = [];
    for (const p of prePaths) {
      if (paths.has(p) || touched.has(p)) continue;
      if (existsPath(this.env.work, p)) left.push(p);
    }
    void preTree;
    void manifest;
    if (left.length > 0) return { code: "tree-changed-outside-push", paths: left };
    return undefined;
  }

  // ---- publishing and what comes of it ----------------------------------------------------------------------------------

  /** What the pushes that are written and wait for a publish delete on purpose: their publish does not count it as a mass deletion of the work dir. */
  writtenDeletes(): string[] {
    return ownDeletesOf(listJournals(this.env.gitDir).journals);
  }

  /** Refs of every journal waiting to be published: they ride on every publish of the space until one lands. */
  writtenRefs(): PushRef[] {
    return listJournals(this.env.gitDir).journals.filter((j) => j.phase === "written").map((j) => ({ id: j.pushId, exp: j.exp, root: j.root }));
  }

  private async publishPush(s: Session, journal: Journal, fail: (status: string, code: string, extra?: Record<string, unknown>) => Promise<void>): Promise<{ journal: Journal; waitMs: number } | void> {
    s.publishing = true;
    let wait: number | undefined;
    try {
      const refs = this.writtenRefs();
      let result: PublishResult;
      try {
        result = await this.env.publish(refs);
      } catch (err) {
        wait = await this.afterFailedPublish(s, journal, err, fail);
        return wait === undefined ? undefined : { journal, waitMs: wait };
      }
      await this.finalize(journal, result.seq, s);
    } finally {
      // While a second publish is still to be made the push stays "publishing": no round settles its journal meanwhile.
      if (wait === undefined) s.publishing = false;
    }
  }

  /** The second publish, after the wait: only if the push is still waiting for it (a round may have published it with its entry meanwhile). */
  private async republish(s: Session, journal: Journal, fail: (status: string, code: string, extra?: Record<string, unknown>) => Promise<void>): Promise<void> {
    const now = readJournal(this.env.gitDir, journal.pushId);
    if (now?.phase !== "written") return;
    if (this.heldAnswer()) {
      s.last = { status: "running", code: "postponed" };
      return;
    }
    try {
      const again = await this.env.publish(this.writtenRefs());
      await this.finalize(journal, again.seq, s);
    } catch (second) {
      if (second instanceof PublishFencedError) {
        if (!(await this.undo(journal))) return fail("refused", "host-write-anomaly");
        return fail("retry", "fenced");
      }
      s.last = { status: "running", code: "postponed" };
    }
  }

  /** What follows a publish that did not succeed. Returns the wait before a second publish when the head has not moved (it did not land), else undefined. */
  private async afterFailedPublish(s: Session, journal: Journal, err: unknown, fail: (status: string, code: string, extra?: Record<string, unknown>) => Promise<void>): Promise<number | undefined> {
    if (err instanceof PublishPostponed) {
      // Transient: the files stay written, and the next round (or this one's retry) publishes them. No rollback.
      s.last = { status: "running", code: "postponed" };
      this.env.log(`push: ${s.pushId}: the publish was left for the next round (${err.message})`);
      return;
    }
    if (err instanceof PublishFencedError) {
      if (!(await this.undo(journal))) await fail("refused", "host-write-anomaly");
      else await fail("retry", "fenced");
      return;
    }
    if (err instanceof SnapshotTooBigError) {
      if (!(await this.undo(journal))) await fail("refused", "host-write-anomaly");
      else await fail("refused", "snapshot-too-big", err.sizes ? { projected: { wholeBytes: err.sizes.bytes, limit: err.sizes.limit } } : undefined);
      return;
    }
    if (err instanceof EmptyTreeRefusedError) {
      // Nothing of the push is kept: the work tree is put back, and the push is refused as the check before the write would have.
      if (!(await this.undo(journal))) await fail("refused", "host-write-anomaly");
      else await fail("refused", "limits", { reason: "the push would leave the work tree empty: the agent does not publish an empty tree over a fleet that holds files" });
      return;
    }
    if (err instanceof MassDeleteRefusedError) {
      // The work dir lost most of the fleet's files besides what the push deletes: nothing of the push is kept.
      if (!(await this.undo(journal))) await fail("refused", "host-write-anomaly");
      else await fail("refused", "limits", { reason: outsideRefusal(err.deleted, err.held) });
      return;
    }
    if (err instanceof LedgerFullError) {
      this.setBlock({ reason: "ledger-full", detail: err.message, pushId: s.pushId });
      s.last = { status: "held", code: "ledger-full" };
      return;
    }
    // Ambiguous (a transport error, a timeout, a 5xx including head-write-failed), or anything unnamed: resolve it, never roll back blind.
    this.env.log(`push: ${s.pushId}: the publish ended in doubt (${err instanceof PublishAmbiguousError ? err.message : errText(err)}); resolving`);
    const outcome = await this.resolveJournal(journal);
    if (outcome === "published") return;
    if (outcome === "rolled-back") {
      await fail("retry", "head-moved");
      return;
    }
    if (outcome === "anomaly") {
      await fail("refused", "host-write-anomaly");
      return;
    }
    if (outcome === "unresolved") {
      s.last = { status: "held", code: "unresolved" };
      return;
    }
    // The head has not moved: the publish did not land, and it is tried again once (and by the next round if that fails too), after the wait the gateway asked for.
    return retryAfterOf(err);
  }

  /** The push is in the fleet: the journal is settled, staging and backups go, and the documents are deleted. */
  private async finalize(journal: Journal, seq: number, s?: Session): Promise<void> {
    const { gitDir } = this.env;
    purgePush(gitDir, journal.pushId, { journal: true });
    if (this.blockedBy?.pushId === journal.pushId) this.setBlock(undefined);
    if (s) {
      s.published = { seq, root32: journal.root };
      s.phase = "published";
    }
    if (journal.docs.length > 0) {
      await this.env.gateway().del(journal.docs.slice(0, 16), { timeoutMs: CALL_TIMEOUT_MS }).catch((err) => this.env.log(`push: the documents of ${journal.pushId} were not deleted (${errText(err)}); the bucket's lifecycle will`));
    }
  }

  /**
   * Put a push's files back. The journal says `rolling-back` before the first undo, so that a crash or a failure in the middle is never mistaken for
   * a push that is waiting to be published. Returns false when it could not be done: the journal is then an `anomaly`, the space holds its rounds, and
   * nothing is purged (the backups are what an operator has to go on).
   */
  private async undo(journal: Journal): Promise<boolean> {
    const { gitDir, work } = this.env;
    try {
      if (journal.phase !== "rolling-back") {
        journal.phase = "rolling-back";
        writeJournal(gitDir, journal);
      }
      const result = rollbackItems(gitDir, work, journal, { ...(this.env.hooks?.beforeUndo ? { beforeItem: this.env.hooks.beforeUndo } : {}), ...(this.env.hooks?.afterUndo ? { afterRestore: this.env.hooks.afterUndo } : {}) });
      if (result.kept.length > 0) this.env.log(`push: ${journal.pushId}: left ${result.kept.length} path(s) that were changed after the push wrote them`);
      journal.phase = "rolled-back";
      writeJournal(gitDir, journal);
      purgePush(gitDir, journal.pushId, { journal: true });
      return true;
    } catch (err) {
      this.holdAnomaly(journal, "the push could not be put back: " + errText(err));
      return false;
    }
  }

  /** A journal that cannot be settled by the agent: kept as it is, with the reason, and the space holds its rounds until an operator has looked (`prime fleets push <fleet> --clear <pushId>`). */
  private holdAnomaly(journal: Journal, note: string): void {
    journal.phase = "anomaly";
    journal.note = note;
    try {
      writeJournal(this.env.gitDir, journal);
    } catch (err) {
      this.env.log(`push: ${journal.pushId}: the journal could not be marked (${errText(err)})`);
    }
    this.setBlock({ reason: "host-write-anomaly", detail: note, pushId: journal.pushId });
    this.env.log(`push: ${journal.pushId}: host write anomaly: ${note}; nothing was purged and rounds are held (see 'prime fleets status')`);
  }

  /** Remove the staging of a push that has no journal. A push that has one keeps its directory: the backups in it are the only copy of what it replaced. */
  private purgeStaging(pushId: string): void {
    if (readJournal(this.env.gitDir, pushId) !== undefined) return;
    purgePush(this.env.gitDir, pushId);
  }

  /**
   * Where a `written` journal stands (design §2.9.3 step 12, ambiguous row, and step 13): the head is asked, and its ledger.
   *  - published: the head's ledger lists the push at a sequence this member published: finalized;
   *  - rolled-back: the head moved without it (or another member published the entry): the files are put back;
   *  - pending: the head has not moved past the one the push was built on: it did not land, the publish is tried again;
   *  - unresolved: it cannot be told (the fleet cannot be reached, the metadata cannot be opened): the journal stays, rounds are held.
   */
  async resolveJournal(journal: Journal): Promise<"published" | "rolled-back" | "pending" | "unresolved" | "anomaly"> {
    let head: Awaited<ReturnType<PushEnv["headLedger"]>>;
    try {
      head = await this.env.headLedger();
    } catch (err) {
      this.setBlock({ reason: "unresolved", detail: errText(err), pushId: journal.pushId });
      return "unresolved";
    }
    const entry = Array.isArray(head.pushes) ? entryOf(journal.pushId, head.pushes) : undefined;
    if (entry) {
      const sender = await this.env.publisherOf(entry[1]).catch(() => undefined);
      if (sender === undefined) {
        this.setBlock({ reason: "unresolved", detail: "who published snapshot " + entry[1] + " cannot be told", pushId: journal.pushId });
        return "unresolved";
      }
      if (sender === journal.publisher) {
        journal.phase = "published";
        journal.seq = entry[1];
        await this.finalize(journal, entry[1], this.sessions.get(journal.pushId));
        return "published";
      }
      // Another member published it: replication delivers the files, ours are put back.
      return (await this.undo(journal)) ? "rolled-back" : "anomaly";
    }
    if (head.pushes === undefined) {
      this.setBlock({ reason: "unresolved", detail: "the head's ledger cannot be opened", pushId: journal.pushId });
      return "unresolved";
    }
    // The head's list does not have it. Moved past what the push was built on, or not?
    if (head.seq > journal.builtOn) return (await this.undo(journal)) ? "rolled-back" : "anomaly";
    if (this.blockedBy?.pushId === journal.pushId && this.blockedBy.reason === "unresolved") this.setBlock(undefined);
    return "pending";
  }

  // ---- the rounds ----------------------------------------------------------------------------------------------------------

  /** At the agent's start: every journal is looked at, and a space with one that is not resolved holds its rounds. */
  async recover(): Promise<void> {
    await this.ensureRecovered();
  }

  /**
   * Called at the start of every round of the space, whatever it is. Resolves the journals: `writing` is rolled back, `written` is resolved (or kept, its
   * entry riding the next publish), `published` and `rolled-back` are purged. Returns why the round must not run, if it must not.
   */
  async beforeRound(): Promise<PushBlock | undefined> {
    const { journals, unreadable, dirError } = listJournals(this.env.gitDir);
    if (dirError !== undefined) {
      this.setBlock({ reason: "journal-unreadable", detail: "the directory of the pushes cannot be read: " + dirError });
      return this.blockedBy;
    }
    if (unreadable.length > 0) {
      this.setBlock({ reason: "journal-unreadable", detail: "the journal of push " + unreadable[0] + " cannot be read", pushId: unreadable[0]! });
      return this.blockedBy;
    }
    let block: PushBlock | undefined;
    for (const journal of journals) {
      if (this.sessions.get(journal.pushId)?.publishing) continue;
      if (journal.phase === "anomaly") {
        block = this.setBlockAnd({ reason: "host-write-anomaly", detail: journal.note ?? "a host write anomaly", pushId: journal.pushId });
        continue;
      }
      if (journal.phase === "published" || journal.phase === "rolled-back") {
        purgePush(this.env.gitDir, journal.pushId, { journal: true });
        continue;
      }
      if (journal.phase === "writing" || journal.phase === "rolling-back") {
        if (!(await this.undo(journal))) block = this.blockedBy;
        continue;
      }
      const outcome = await this.resolveJournal(journal);
      if (outcome === "unresolved" || outcome === "anomaly") block = this.blockedBy;
      // A written journal whose entry no publish can list (an expiry beyond what the ledger takes, because a clock ran ahead) would fail every round that carries
      // it: the space says so and holds its rounds, and looks again at the next one (the clock may have caught up).
      else if (outcome === "pending") {
        const bad = pushEntryProblem([journal.pushId, 1, journal.exp, journal.root], this.env.now());
        if (bad !== undefined) block = this.setBlockAnd({ reason: "invalid-entry", detail: "the ledger entry of push " + journal.pushId + " cannot be listed: " + bad, pushId: journal.pushId });
      }
    }
    if (block === undefined && (this.blockedBy?.reason === "unresolved" || this.blockedBy?.reason === "journal-unreadable" || this.blockedBy?.reason === "host-write-anomaly" || this.blockedBy?.reason === "invalid-entry")) this.setBlock(undefined);
    if (block === undefined && this.blockedBy?.reason === "ledger-full") {
      // Held for want of room in the ledger: it is let go when the push it was for is gone, or when entries have expired and there is room again.
      const waiting = listJournals(this.env.gitDir).journals.some((j) => j.pushId === this.blockedBy!.pushId && j.phase === "written");
      if (!waiting) this.setBlock(undefined);
      else {
        const ledger = await this.currentLedger().catch(() => undefined);
        if (ledger !== undefined && this.ledgerFree(ledger) > 0) this.setBlock(undefined);
      }
    }
    // Nothing holds the space: a hold that was written down (and not by this run) goes with it.
    if (block === undefined && this.blockedBy === undefined) this.setBlock(undefined);
    return block ?? this.blockedBy;
  }

  /** A round publish that carried the refs of written journals has landed at `seq`: they are in the fleet. */
  async afterRoundPublish(result: Pick<PublishResult, "seq">, refs: readonly PushRef[]): Promise<void> {
    for (const ref of refs) {
      const journal = readJournal(this.env.gitDir, ref.id);
      if (!journal || journal.phase !== "written") continue;
      journal.phase = "published";
      journal.seq = result.seq;
      await this.finalize(journal, result.seq, this.sessions.get(ref.id));
    }
  }

  /** A round publish that carried written entries and was refused because the ledger is full: the pushed files stay, the space holds its rounds. */
  noteRoundLedgerFull(err: LedgerFullError, refs: readonly PushRef[]): void {
    this.setBlock({ reason: "ledger-full", detail: err.message, ...(refs[0] ? { pushId: refs[0].id } : {}) });
  }
}

// ---- small helpers -------------------------------------------------------------------------------------------------------------

/**
 * A roster head as the push documents carry it: the chain's hash (43 characters of base64url) as the lower-case hex of the same 32 bytes, which is
 * how every hash in a push's documents is written.
 */
export function rosterHeadWire(head: { n: number; hash: string }): { n: number; hash: string } {
  return { n: head.n, hash: Buffer.from(head.hash, "base64url").toString("hex") };
}

function refOf(m: Manifest): PushRef {
  return { id: m.pushId, exp: m.expiresAt, root: m.rootHash.slice(0, 32) };
}

function keyIdOfSpub(spubB64u: string): string {
  return callerKeyIdOf(Buffer.from(spubB64u, "base64url"));
}

/** The files (and links) under a directory of the work tree, as paths from the root of the work tree; `.git` is not entered. At most 20000 are looked at. */
function walkFiles(abs: string, rel: string, budget = { left: 20_000 }): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(abs);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === ".git" || budget.left-- <= 0) continue;
    const childAbs = join(abs, name);
    const childRel = rel === "" ? name : rel + "/" + name;
    let st;
    try {
      st = lstatSync(childAbs);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...walkFiles(childAbs, childRel, budget));
    else out.push(childRel);
  }
  return out;
}

const sleepMs = (ms: number): Promise<void> => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/** How long a publish that ended in doubt waits before it is made again: what the gateway asked for (`retryAfterMs` on the error), at most 60 s. */
function retryAfterOf(err: unknown): number {
  const ms = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(ms, 60_000) : 0;
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

function docRefusal(err: unknown): AnswerBody & { code: string } {
  if (err instanceof EnvelopeError) return { status: "refused", code: err.code === "not-wrapped-for-me" ? "not-wrapped-for-me" : "bad-doc" };
  if (err instanceof FormatError) return { status: "refused", code: err.code === "bad-signature" ? "bad-signature" : "bad-doc" };
  if (err instanceof PushGatewayError) return { status: "refused", code: err.status === 404 ? "chunk-missing" : "bad-doc" };
  return { status: "refused", code: "bad-doc" };
}

function existsPath(work: string, rel: string): boolean {
  try {
    lstatSync(join(work, ...rel.split("/")));
    return true;
  } catch {
    return false;
  }
}

/** Flush the directories a push touched, so the renames are on disk before the journal says `written`. */
function fsyncDirs(work: string, items: readonly JournalItem[]): void {
  const dirs = new Set<string>();
  for (const i of items) dirs.add(dirname(join(work, ...i.rel.split("/"))));
  for (const d of dirs) {
    try {
      const fd = openSync(d, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // A platform that cannot flush a directory (Windows) relies on the journal's own flush.
    }
  }
}

