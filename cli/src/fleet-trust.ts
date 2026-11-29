// What a member checks before it believes a snapshot the gateway served.
//
// The gateway stores the manifests and packs and decides which is the head, but it
// is not trusted to say what a snapshot IS. Four checks, in the order they run:
//
//  1. The seal. A manifest made by a publisher that has this module carries a tag
//     (`manifest.seal`) over the fleet, sequence, parent, commit, tree, the hash of
//     each sealed pack and the rest (`SealFields`). Only a holder of the snapshot key
//     can make it, and the snapshot key is only given to members. An old snapshot
//     shown under a newer sequence, a manifest whose tree was swapped, a pack from
//     another snapshot: none match. But every member that EVER held the snapshot key
//     can make it, a member that has since been removed among them.
//  2. The sender. Each member's entry of `wrapped` carries a tag (`mac`) over the same
//     fields made with the secret the sender and that member share (Diffie-Hellman of
//     their two keys). Only the sender, or that member, can make it: a removed member that
//     still holds an old snapshot key cannot put a current member's name on a snapshot.
//  3. The key. The key the snapshot was made with must be one the roster listed at the
//     snapshot's sequence or after: a key is kept with the highest sequence a roster that
//     listed it was read for, and a snapshot from it above that sequence makes the roster
//     be read again. A key that has left the roster is therefore accepted for the snapshots
//     it made while it was on it, and for no later one. Otherwise the gateway could make a
//     key pair of its own, wrap a snapshot key of its own for each member, and have its
//     forgery seal itself, and a removed member could go on publishing.
//  4. No downgrade. Once a snapshot with a seal (or with a sender's tag) has been taken in
//     for this fleet, a snapshot with none at or above the LOWEST such sequence taken in is
//     refused: the gateway could otherwise pass an old snapshot of a publisher that
//     predates them off as new. The bound is only recorded for a snapshot that was taken in,
//     in order (never for one that was merely downloaded ahead of the others), and is the
//     lowest, so a snapshot cannot be slipped in below a later one's sequence.
//
// What this does not do is told in docs/fleets.md ("What the gateway can still do").

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { RosterError, isFingerprint, mayPublishAt, normalizeFingerprint, ownerFingerprint, readRosterCache, verifyChain, writeRosterCache, type VerifiedRoster } from "./fleet-roster";
import { keyFingerprintOf, knownSealKind, wrappedEntryFor, type MemberKeyPair, type MetaBinding, type OpenedPayload, type SealFields } from "./fleet-crypto";
import { readKeyPair } from "./fleet-keyfile";
import { keptFrom } from "./fleet-secrets";
import { fetchRole, fetchRosterChain, fetchRoster, manifestCopy, manifestHashOf, payloadHash, type FleetCredentials, type FleetManifest } from "./fleet-transport";

/** A snapshot that is not what its manifest says it is, or is not from a member. */
export class TamperedSnapshotError extends Error {
  constructor(
    readonly seq: number,
    reason: string,
    /**
     * Whether a route that goes around this snapshot (a later whole tree) is still
     * safe to take: true for a snapshot that is not wrong in itself but is not one
     * to build on (an old member's, or a member that has since left), false for one
     * whose manifest or pack does not match what its publisher sealed.
     */
    readonly skippable = false,
  ) {
    super("snapshot " + seq + " was refused: " + reason);
  }
}

/** The fleet's signed roster is not one this member accepts: it is not from its owner, or goes back, or was given up. */
export class RosterRefusedError extends Error {
  constructor(
    reason: string,
    /** The rule that refused it (`RosterError.code`), when there is one. */
    readonly code?: string,
  ) {
    super("the fleet's roster was refused: " + reason);
  }
}

/**
 * What a gateway said of a fleet's roster, kept for a few seconds so that the snapshots of one pull, and a publish
 * that follows it, do not each ask. Keyed by gateway, device and fleet. `forgetRosterAnswers` empties it.
 */
const ROSTER_TTL_MS = 5_000;
/** An answer that there is no signed roster is kept for minutes, not seconds: a fleet that has none (all of them, before the operator signs one) would be asked on every publish and every pull for nothing. */
const ROSTER_OPEN_TTL_MS = 5 * 60_000;
const rosterAnswers = new Map<string, { at: number; open?: boolean; chain: Promise<{ mode: "open" | "signed"; entries: unknown[] }> }>();
export function forgetRosterAnswers(): void {
  rosterAnswers.clear();
}

// How many snapshots back a key that has left the roster is kept: the gateway keeps no more.
const KEEP_LEFT_KEYS = 2 * 32 + 1;

/** How much protection a snapshot carries for this member: none, a seal, or a seal and its sender's own tag. */
function protectionOf(m: FleetManifest, memberId: string): 0 | 1 | 2 {
  if (m.seal === undefined) return 0;
  return wrappedEntryFor(m.wrapped, memberId, m.incarnation)?.mac !== undefined ? 2 : 1;
}

/**
 * How long after an invite ended a member that saw the roster's head still believes a claim of it is not late (M2): the member's own clock and
 * the time the member's last look took are not exact. A member that last saw the head more than this after the end refuses a claim of the invite
 * that was added after it.
 */
export const LATE_CLAIM_GRACE_MS = 10 * 60_000;
/** How often the time the head was seen again is written (an idle member looks every ten minutes; the file is not rewritten each time). */
export const HEAD_SEEN_WRITE_MS = 10 * 60_000;

/** What a member knows of its own keys, to check that the roster names them for its device (M3): the X25519 keys (the current pair and the one before) and the signing keys. */
export interface OwnKeys {
  xpubs: readonly string[];
  spubs: readonly string[];
}

/** The keys of a member's key pair that the roster may name for it: the pair it holds and the pair before it (a rotation is a window in which either is right). */
export function ownKeysOf(pair: MemberKeyPair): OwnKeys {
  const pairs = [pair, ...(pair.previous !== undefined ? [pair.previous] : [])];
  return { xpubs: pairs.map((p) => p.publicKey), spubs: pairs.flatMap((p) => (p.sign !== undefined ? [p.sign.publicKey] : [])) };
}

interface TrustFile {
  ownerFp?: string;
  rosterHead?: { n: number; hash: string; fp: string };
  /** The latest time (ms, this member's clock) it verified a chain whose head is `rosterHead`. */
  rosterHeadSeenAt?: number;
  sealedFrom?: number;
  macFrom?: number;
  incarnation?: string;
  incarnationFrom?: number;
  accepted: string[];
  peers: Map<string, number>;
}

// Gateways that were asked which fleet of a name it is and said nothing (one that predates it): not
// asked again for a while, by anyone in this process - there would be nothing new to learn each time.
const saysNoIncarnation = new Map<string, number>();
const NO_INCARNATION_MS = 60_000;

/** Whether this gateway was found, lately, not to say which fleet of a name it is. */
export function gatewayHasNoIncarnation(creds: FleetCredentials, fleet: string): boolean {
  const until = saysNoIncarnation.get(creds.gateway + "\n" + fleet);
  return until !== undefined && until > Date.now();
}

/** Remember that this gateway did not say (or that it does, so it is asked as usual). */
export function noteIncarnationAnswer(creds: FleetCredentials, fleet: string, said: boolean): void {
  const key = creds.gateway + "\n" + fleet;
  if (said) saysNoIncarnation.delete(key);
  else saysNoIncarnation.set(key, Date.now() + NO_INCARNATION_MS);
}

/** Forget which gateways were found not to say (for a process that talks to a gateway that has since been upgraded, and for tests). */
export function forgetIncarnationAnswers(): void {
  saysNoIncarnation.clear();
}

/**
 * M3. The roster must name this member's own keys for its device: a live place for it that holds other keys is a roster that gives the device's place
 * to a key this member does not hold (it would be sealed for, and signed for, by someone else). A device with no place is not judged.
 */
export function checkOwnKeys(v: VerifiedRoster, device: string, own: OwnKeys): void {
  const t = v.tenures.find((x) => x.device === device && x.until === null);
  if (t === undefined) return;
  // What each side holds, as fingerprints (a key is not printed whole): the roster's, and the ones this member would accept.
  const held = (keys: readonly string[], fp: (k: string) => string): string => (keys.length > 0 ? keys.map(fp).join(", ") : "none");
  if (t.xpub === null || !own.xpubs.includes(t.xpub)) {
    throw new RosterError(
      "the roster names another key (xpub) than this member's for its device " + device + ": snapshots would be sealed for someone else (the roster has key " + (t.xpub === null ? "none" : keyFingerprintOf(t.xpub)) + "; this member holds " + held(own.xpubs, keyFingerprintOf) + ")",
      "m3-other-xpub",
    );
  }
  if (t.spub === null || !own.spubs.includes(t.spub)) {
    throw new RosterError(
      "the roster names another signing key (spub) than this member's for its device " + device + ": someone else would sign for it (the roster has signing key " + (t.spub === null ? "none" : ownerFingerprint(t.spub)) + "; this member holds " + held(own.spubs, ownerFingerprint) + ")",
      "m3-other-spub",
    );
  }
}

/** What this member has learnt about who and what to trust in one fleet. */
export class FleetTrust {
  /**
   * The lowest sequence of a sealed snapshot this member has taken in; undefined while
   * it has taken in none. A snapshot without a seal at or above it is refused.
   */
  sealedFrom: number | undefined;
  /** The same for a snapshot whose entry for this member carries its sender's own tag. */
  macFrom: number | undefined;
  /** Which fleet of this name this member belongs to (see `ensureIncarnation`); undefined until it has learnt. */
  incarnation: string | undefined;
  /** The lowest sequence of a snapshot taken in that names its fleet's incarnation. */
  incarnationFrom: number | undefined;
  /**
   * Manifests (by hash) that the operator has said to take though they carry no seal. Each is one
   * snapshot: nothing else is let through by it, and no bound above is changed.
   */
  readonly accepted = new Set<string>();
  /**
   * The fingerprint of the owner key this member pinned (see fleet-roster.ts): the fleet's roster is only
   * believed when its genesis names that key. Pinned at join, from the invite the operator printed, or by
   * `prime fleets trust pin`; undefined until then.
   */
  ownerFp: string | undefined;
  /** The newest entry of the signed roster this member verified: a chain that does not contain it is a rollback or a fork. */
  rosterHead: { n: number; hash: string } | undefined;
  /**
   * The latest time this member verified a chain whose head is `rosterHead` (not the first: a quiet fleet's head stays the same for days, and
   * what matters to a claim that is added late is that this member kept looking). Kept up to ten minutes behind (see `HEAD_SEEN_WRITE_MS`).
   */
  rosterHeadSeenAt: number | undefined;
  /** What `rosterHeadSeenAt` was when it was last written, so that a look that changes nothing else is written once in ten minutes. */
  private seenWritten: number | undefined;
  /** Whether this instance set the pin itself (see `setOwner`): then what is on disk does not replace it when it is saved. */
  private ownerSetHere = false;
  /** Whether the gateway says it refuses to move the head from a sealed snapshot to one that is not; undefined until asked (see `learnGate`). */
  gated: boolean | undefined;
  /**
   * The public keys the roster has listed, each with the highest sequence a roster that listed it
   * was read for (see `trusts`).
   */
  readonly peers = new Map<string, number>();
  private dirty = false;

  constructor(private readonly file: string) {
    this.merge(this.read());
  }

  private read(): TrustFile {
    const none: TrustFile = { peers: new Map(), accepted: [] };
    try {
      if (!existsSync(this.file)) return none;
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as {
        sealedFrom?: unknown;
        macFrom?: unknown;
        incarnation?: unknown;
        incarnationFrom?: unknown;
        ownerFp?: unknown;
        rosterHead?: unknown;
        rosterHeadSeenAt?: unknown;
        accepted?: unknown;
        boundSeq?: unknown;
        peers?: unknown;
      };
      // `boundSeq` is what an earlier build wrote (the highest one seen): the nearest thing it knew.
      const from = typeof raw.sealedFrom === "number" ? raw.sealedFrom : raw.boundSeq;
      const peers = new Map<string, number>();
      if (Array.isArray(raw.peers)) {
        // An earlier build kept a list of keys: none of them is known for any sequence, so the roster is read again for each.
        for (const key of raw.peers) if (typeof key === "string") peers.set(key, 0);
      } else if (raw.peers && typeof raw.peers === "object") {
        for (const [key, seq] of Object.entries(raw.peers)) if (typeof seq === "number" && seq >= 0) peers.set(key, seq);
      }
      const head = raw.rosterHead as { n?: unknown; hash?: unknown; fp?: unknown } | undefined;
      const pinned = typeof raw.ownerFp === "string" && isFingerprint(raw.ownerFp) ? normalizeFingerprint(raw.ownerFp) : undefined;
      return {
        ...(typeof raw.ownerFp === "string" && isFingerprint(raw.ownerFp) ? { ownerFp: normalizeFingerprint(raw.ownerFp) } : {}),
        ...(head && typeof head.n === "number" && Number.isSafeInteger(head.n) && head.n >= 0 && typeof head.hash === "string" && head.hash.length <= 64 && typeof head.fp === "string" && head.fp === pinned ? { rosterHead: { n: head.n, hash: head.hash, fp: head.fp } } : {}),
        ...(head && typeof head.n === "number" && Number.isSafeInteger(head.n) && head.n >= 0 && typeof head.hash === "string" && head.hash.length <= 64 && typeof head.fp === "string" && head.fp === pinned && typeof raw.rosterHeadSeenAt === "number" && Number.isFinite(raw.rosterHeadSeenAt) && raw.rosterHeadSeenAt >= 0 ? { rosterHeadSeenAt: raw.rosterHeadSeenAt } : {}),
        ...(typeof from === "number" && from >= 0 ? { sealedFrom: from } : {}),
        ...(typeof raw.macFrom === "number" && raw.macFrom >= 0 ? { macFrom: raw.macFrom } : {}),
        ...(typeof raw.incarnation === "string" && raw.incarnation ? { incarnation: raw.incarnation } : {}),
        ...(typeof raw.incarnationFrom === "number" && raw.incarnationFrom >= 0 ? { incarnationFrom: raw.incarnationFrom } : {}),
        accepted: Array.isArray(raw.accepted) ? raw.accepted.filter((h): h is string => typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) : [],
        peers,
      };
    } catch {
      // A file that cannot be read is no knowledge, which only makes the checks
      // that depend on it (the downgrade guard) wait to be learnt again.
      return none;
    }
  }

  private merge(other: TrustFile): void {
    // The pin on disk is the pin, unless this instance made one itself (a command that pins sets it and saves at once): an
    // instance that loaded the file before that pin and saves after it must not write the old one back.
    if (!this.ownerSetHere) this.ownerFp = other.ownerFp ?? this.ownerFp;
    // The newest roster entry seen by either, of the owner key that is pinned: a member never goes back to an older one,
    // and an entry of another owner's chain says nothing about this one.
    if (other.rosterHead !== undefined && other.rosterHead.fp === this.ownerFp && (this.rosterHead === undefined || other.rosterHead.n > this.rosterHead.n)) {
      this.rosterHead = { n: other.rosterHead.n, hash: other.rosterHead.hash };
      this.rosterHeadSeenAt = other.rosterHeadSeenAt;
      this.seenWritten = other.rosterHeadSeenAt;
    } else if (other.rosterHead !== undefined && other.rosterHead.fp === this.ownerFp && this.rosterHead !== undefined && other.rosterHead.n === this.rosterHead.n && other.rosterHead.hash === this.rosterHead.hash) {
      // The same head, seen by another process (or by this one earlier): the later time of the two is when it was last seen.
      if (other.rosterHeadSeenAt !== undefined && (this.rosterHeadSeenAt === undefined || other.rosterHeadSeenAt > this.rosterHeadSeenAt)) this.rosterHeadSeenAt = other.rosterHeadSeenAt;
      this.seenWritten = other.rosterHeadSeenAt;
    }
    if (other.sealedFrom !== undefined && (this.sealedFrom === undefined || other.sealedFrom < this.sealedFrom)) this.sealedFrom = other.sealedFrom;
    if (other.macFrom !== undefined && (this.macFrom === undefined || other.macFrom < this.macFrom)) this.macFrom = other.macFrom;
    // What is on disk was learnt of the fleet this member is in: it fills in what is not known, never replaces it.
    this.incarnation ??= other.incarnation;
    if (other.incarnationFrom !== undefined && (this.incarnationFrom === undefined || other.incarnationFrom < this.incarnationFrom)) this.incarnationFrom = other.incarnationFrom;
    for (const hash of other.accepted) this.accepted.add(hash);
    for (const [key, seq] of other.peers) if (seq > (this.peers.get(key) ?? -1)) this.peers.set(key, seq);
  }

  /** Remember that a snapshot with a seal was taken in at `seq`. */
  noteSealed(seq: number): void {
    if (this.sealedFrom === undefined || seq < this.sealedFrom) {
      this.sealedFrom = seq;
      this.dirty = true;
    }
  }

  /** Remember that a snapshot with its sender's tag for this member was taken in at `seq`. */
  noteMac(seq: number): void {
    if (this.macFrom === undefined || seq < this.macFrom) {
      this.macFrom = seq;
      this.dirty = true;
    }
  }

  /**
   * Refuse a snapshot that carries less than one this member has taken in at or below its
   * sequence: no seal where there was one, or no sender's tag for this member where there was
   * one. Called when a snapshot is about to be taken in, in order: not while packs are being
   * downloaded side by side.
   */
  checkNotDowngrade(m: FleetManifest, memberId: string): void {
    const hash = manifestHashOf(m);
    // One manifest without a seal that the operator said to take: nothing else, and no other kind.
    if (m.seal === undefined && hash !== undefined && this.accepted.has(hash)) return;
    const level = protectionOf(m, memberId);
    if (level < 1 && this.sealedFrom !== undefined && m.seq >= this.sealedFrom) {
      // What the manifest itself says of who made it and when. With no seal there is nothing that
      // authenticates it (the gateway can write what it likes), but a member that really published it
      // has a fingerprint (`prime fleets members`) and a time to compare with.
      const claims =
        "The manifest says it was made " +
        (Number.isFinite(m.createdAt) && m.createdAt > 0 ? "at " + new Date(m.createdAt).toISOString() : "at an unknown time") +
        " with the key " +
        (typeof m.senderPublicKey === "string" && m.senderPublicKey !== "" ? keyFingerprintOf(m.senderPublicKey) : "(none)") +
        " (its fingerprint, as 'prime fleets members' prints it; nothing proves it, since the snapshot has no seal). ";
      // What accepting means, for either wording below: it is a decision to trust the gateway.
      const accept =
        "prime fleets trust accept <fleet> --space <space> --manifest " +
        (hash ?? "<hash>") +
        "' on this member. That trusts the gateway for this one snapshot (manifest " +
        (hash ?? "unknown") +
        "): the gateway can show an old snapshot under this name, and if this member is then promoted it republishes that snapshot to everyone. Do it only if you know that member published exactly that one";
      if (this.gated === true) {
        // A gateway that has the gate does not move the head from a sealed snapshot to one that is not, so this is
        // almost certainly an old snapshot shown as new. (A head written before the gate was deployed is the exception.)
        throw new TamperedSnapshotError(
          m.seq,
          "it carries no seal, but snapshot " +
            this.sealedFrom +
            " did, and this fleet's gateway does not move the head from a sealed snapshot to one that is not: it was not published through the gateway as it is now (it is tampered with). " +
            claims +
            "Only if the fleet's own operator knows this is a snapshot written before the gateway had that rule, the way on is '" +
            accept,
          true,
        );
      }
      // Without the gate, the cause may be an honest one: a member of an old build that was promoted publishes this way.
      throw new TamperedSnapshotError(
        m.seq,
        "it carries no seal, but snapshot " +
          this.sealedFrom +
          " did: either the gateway swapped in an old snapshot, or a member that has not been upgraded published it. Upgrade that member. " +
          claims +
          "If it is gone and nobody else can take over, the only way on is '" +
          accept,
        true,
      );
    }
    // The others are not made by any build that was released: a snapshot with a seal and no tag for this
    // member, or none that names the fleet, after ones that had them, is made by someone who cannot make
    // them. There is nothing to accept.
    if (level < 2 && this.macFrom !== undefined && m.seq >= this.macFrom) {
      throw new TamperedSnapshotError(
        m.seq,
        "it carries no tag from its sender for this member, but snapshot " + this.macFrom + " did: it was not made by a member of this fleet (it is tampered with)",
        true,
      );
    }
    if (m.incarnation === undefined && this.incarnationFrom !== undefined && m.seq >= this.incarnationFrom) {
      throw new TamperedSnapshotError(
        m.seq,
        "it carries no mark of which fleet of this name it belongs to, but snapshot " + this.incarnationFrom + " did: it was not made by a member of this fleet (it is tampered with)",
        true,
      );
    }
  }

  /**
   * Ask the gateway whether it has the gate, when this snapshot is about to be refused for having no seal
   * (the answer words the refusal; it is asked for nothing else, and once). A gateway that does not say
   * has none.
   */
  async learnGate(creds: FleetCredentials, fleet: string, m: FleetManifest): Promise<void> {
    if (this.gated !== undefined || m.seal !== undefined || this.sealedFrom === undefined || m.seq < this.sealedFrom) return;
    const hash = manifestHashOf(m);
    if (hash !== undefined && this.accepted.has(hash)) return;
    this.gated = await fetchRole(creds, fleet).then(
      (role) => role.sealGate === true,
      () => false,
    );
  }

  /** A snapshot has been taken in: what it showed is now known of this fleet. */
  noteTakenIn(m: FleetManifest, memberId: string): void {
    const level = protectionOf(m, memberId);
    if (level >= 1) this.noteSealed(m.seq);
    if (level >= 2) this.noteMac(m.seq);
    if (m.incarnation !== undefined && (this.incarnationFrom === undefined || m.seq < this.incarnationFrom)) {
      this.incarnationFrom = m.seq;
      this.dirty = true;
    }
  }

  /** Write what has been learnt, merged with what another process wrote meanwhile. */
  save(): void {
    if (!this.dirty) return;
    this.merge(this.read());
    this.write();
    this.dirty = false;
  }

  private write(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + "." + process.pid + ".tmp";
    const peers: Record<string, number> = {};
    for (const key of [...this.peers.keys()].sort()) peers[key] = this.peers.get(key)!;
    writeFileSync(
      tmp,
      JSON.stringify({
        ...(this.ownerFp !== undefined ? { ownerFp: this.ownerFp } : {}),
        ...(this.rosterHead !== undefined && this.ownerFp !== undefined ? { rosterHead: { ...this.rosterHead, fp: this.ownerFp } } : {}),
        ...(this.rosterHead !== undefined && this.ownerFp !== undefined && this.rosterHeadSeenAt !== undefined ? { rosterHeadSeenAt: this.rosterHeadSeenAt } : {}),
        ...(this.sealedFrom !== undefined ? { sealedFrom: this.sealedFrom } : {}),
        ...(this.macFrom !== undefined ? { macFrom: this.macFrom } : {}),
        ...(this.incarnation !== undefined ? { incarnation: this.incarnation } : {}),
        ...(this.incarnationFrom !== undefined ? { incarnationFrom: this.incarnationFrom } : {}),
        ...(this.accepted.size > 0 ? { accepted: [...this.accepted].slice(-16) } : {}),
        peers,
      }) + "\n",
      { mode: 0o600 },
    );
    renameSync(tmp, this.file);
    this.seenWritten = this.rosterHeadSeenAt;
  }

  /**
   * Pin the owner key of the fleet's roster by its fingerprint. A pin made at join (`replace` false) never replaces one
   * that is there; the operator's own command (`prime fleets trust pin`) does, and says what it replaced. Returns the
   * fingerprint that was pinned before, if it was another.
   */
  static pinOwner(keyFile: string, fingerprint: string, replace = false): { replaced?: string } {
    if (!isFingerprint(fingerprint)) throw new Error("an owner key fingerprint is 26 letters and digits, as 'prime fleets roster show' prints it");
    const fp = normalizeFingerprint(fingerprint);
    const trust = FleetTrust.beside(keyFile);
    if (trust.ownerFp === fp) return {};
    if (trust.ownerFp !== undefined && !replace) {
      throw new Error("this member pinned another owner key for this fleet (" + trust.ownerFp + "); 'prime fleets trust pin ... --owner <fingerprint>' replaces it, once you know the new one is the operator's");
    }
    const before = trust.ownerFp;
    trust.setOwner(fp);
    trust.save();
    return before !== undefined ? { replaced: before } : {};
  }

  /**
   * Forget the pinned owner key and the roster head seen under it: for a pin made before the fleet's roster was signed (which would make this
   * member refuse a roster that is still open) or for a key the operator did not mean. Returns what was pinned. After it the member
   * takes the first signed chain it sees on trust again, so it is the operator's command, and says so.
   */
  static unpinOwner(keyFile: string): string | undefined {
    const trust = FleetTrust.beside(keyFile);
    const before = trust.ownerFp;
    trust.ownerFp = undefined;
    trust.rosterHead = undefined;
    trust.rosterHeadSeenAt = undefined;
    trust.ownerSetHere = true;
    trust.dirty = true;
    trust.save();
    return before;
  }

  /** Pin this owner key. A roster head that was seen under another owner key is of no use under this one, and is dropped. */
  setOwner(fingerprint: string): void {
    const fp = normalizeFingerprint(fingerprint);
    if (this.ownerFp !== fp) {
      this.rosterHead = undefined;
      this.rosterHeadSeenAt = undefined;
    }
    this.ownerFp = fp;
    this.ownerSetHere = true;
    this.dirty = true;
  }

  /** The owner key fingerprint pinned beside this key file, if any. */
  static ownerPinned(keyFile: string): string | undefined {
    return FleetTrust.beside(keyFile).ownerFp;
  }

  /**
   * Take one snapshot that carries no seal, by the hash its manifest is stored under. It is for the
   * operator to ask for when the member that published it (an old build that was promoted) is gone and
   * the fleet cannot go on without it. Only that manifest is let through: no bound this member keeps
   * is lowered, so the next snapshot without a seal, a tag or a mark of the fleet is refused as before.
   * What is on disk is added to, never replaced, so an agent that saves at the same moment loses nothing.
   */
  static accept(keyFile: string, manifestHash: string): void {
    if (!/^[0-9a-f]{64}$/.test(manifestHash)) throw new Error("a manifest is named by its hash: 64 hexadecimal characters");
    const trust = FleetTrust.beside(keyFile);
    trust.accepted.add(manifestHash);
    trust.dirty = true;
    trust.save(); // merged with what is on disk now
  }

  /**
   * Forget everything learnt of a fleet: a member that joins starts as one that knows nothing, whatever
   * an earlier membership under the same name left beside its key (the key itself is kept).
   */
  static forget(keyFile: string): void {
    rmSync(keyFile + ".trust.json", { force: true });
  }

  /**
   * Learn which fleet of this name this member is in at the moment it becomes a member, from the answer the
   * gateway gives to a member that has just been admitted, rather than the first time a snapshot is checked
   * (which may be long after, and is when a replayed snapshot of an earlier fleet would be shown). It is still
   * the gateway's word, taken once; a member that has learnt one keeps it.
   */
  static pinAtJoin(keyFile: string, incarnation: string | undefined): void {
    if (incarnation === undefined) return;
    const trust = FleetTrust.beside(keyFile);
    trust.pin(incarnation);
    trust.save();
  }

  /** Take `incarnation` as the fleet this member is in, if it has not learnt one (a publisher was just told by the gateway). */
  pin(incarnation: string | undefined): void {
    if (incarnation !== undefined && this.incarnation === undefined) {
      this.incarnation = incarnation;
      this.dirty = true;
    }
  }

  private learning: Promise<void> | undefined;

  /**
   * Learn which fleet of this name this member is in, from the gateway, the first time it is needed:
   * it is kept, and a snapshot that names another is refused (see `verifySnapshot`). A member joins
   * a fleet by name, and a fleet that is deleted frees its name, so the name alone does not say it.
   * Returns it, or undefined for a gateway that does not say.
   */
  async ensureIncarnation(creds: FleetCredentials, fleet: string): Promise<string | undefined> {
    if (this.incarnation !== undefined) return this.incarnation;
    if (gatewayHasNoIncarnation(creds, fleet)) return undefined;
    this.learning ??= (async () => {
      try {
        const role = await fetchRole(creds, fleet);
        if (role.member) noteIncarnationAnswer(creds, fleet, role.incarnation !== undefined);
        if (role.member && role.incarnation !== undefined) {
          this.incarnation = role.incarnation;
          this.dirty = true;
          this.save();
        }
      } finally {
        this.learning = undefined;
      }
    })();
    await this.learning;
    return this.incarnation;
  }

  /** Where this member keeps it, beside its key file. */
  static beside(keyFile: string): FleetTrust {
    return new FleetTrust(keyFile + ".trust.json");
  }

  /** Whether a roster read through this is judged against the keys of the key file it sits beside (see `forMember`). */
  private judgesOwnKeys = false;

  /**
   * The trust of a member that pulls, publishes and keeps a space in step: every roster it reads must name this member's own keys for its
   * device (M3), as those of the key file beside it, which is read and never made. `beside` is for the commands that only look.
   */
  static forMember(keyFile: string): FleetTrust {
    const trust = FleetTrust.beside(keyFile);
    trust.judgesOwnKeys = true;
    return trust;
  }

  /** The keys to judge a roster by when none were given: the key file's (once `forMember`), when it holds a pair. */
  private ownKeysFromFile(): OwnKeys | undefined {
    if (!this.judgesOwnKeys || !this.file.endsWith(".trust.json")) return undefined;
    try {
      const pair = readKeyPair(this.file.slice(0, -".trust.json".length));
      return pair === undefined ? undefined : ownKeysOf(pair);
    } catch {
      // A key file that cannot be read says nothing about the member's keys.
      return undefined;
    }
  }

  /** Whether a snapshot at `seq` may be from `key`: a roster that listed the key was read for a sequence that is not below it. */
  trusts(key: string, seq: number): boolean {
    const known = this.peers.get(key);
    return known !== undefined && seq <= known;
  }

  private roster: Promise<{ keys: Set<string>; left: Map<string, number> }> | undefined;

  /**
   * The fleet's roster, verified, or null when the fleet's roster is still the gateway's own.
   *
   * A signed roster is believed only when its genesis names the owner key this member pinned, every entry is signed
   * by the key it needs, and it contains the newest entry this member has seen (so a gateway that serves an older
   * chain, or another one, is refused). A member that pinned nothing and sees a signed chain for the first time
   * pins its owner key then (the fingerprint is printed: compare it with the operator's), the way it takes the
   * fleet's incarnation. A gateway that says the roster is open to a member that pinned a key or saw a signed
   * chain is refused too: it would be the way back to a roster the gateway writes.
   */
  async verifiedRoster(creds: FleetCredentials, fleet: string, own?: OwnKeys): Promise<VerifiedRoster | null> {
    const cacheKey = creds.gateway + "\n" + creds.deviceId + "\n" + fleet;
    let cached = rosterAnswers.get(cacheKey);
    if (!cached || Date.now() - cached.at > (cached.open === true ? ROSTER_OPEN_TTL_MS : ROSTER_TTL_MS)) {
      const chain = fetchRosterChain(creds, fleet);
      const entry: { at: number; open?: boolean; chain: typeof chain } = { at: Date.now(), chain };
      cached = entry;
      rosterAnswers.set(cacheKey, entry);
      chain.then(
        (c) => {
          entry.open = c.mode !== "signed" || c.entries.length === 0;
        },
        () => rosterAnswers.delete(cacheKey),
      );
    }
    const { mode, entries } = await cached.chain;
    return this.acceptRoster(creds, fleet, mode, entries, own ?? this.ownKeysFromFile());
  }

  /**
   * The same, read afresh: not from what was answered a few seconds ago, and asking the gateway only for the entries after the chain this member kept
   * beside its key file (the kept chain is not trusted: it is verified again, whole, with what came). A kept chain the gateway's no longer continues
   * (it was cut, or another history) is dropped and the whole chain read. This is what a member that has nothing to do (an idle replica) does every
   * ten minutes, so that the time it last saw the head (see `rosterHeadSeenAt`) is the time it last looked.
   */
  async refreshRoster(creds: FleetCredentials, fleet: string, own?: OwnKeys): Promise<VerifiedRoster | null> {
    const keyFile = this.file.endsWith(".trust.json") ? this.file.slice(0, -".trust.json".length) : undefined;
    const kept = keyFile !== undefined ? readRosterCache(keyFile) : [];
    const after = kept.length - 1;
    let verified: VerifiedRoster | null | undefined;
    own ??= this.ownKeysFromFile();
    if (kept.length > 0) {
      const more = await fetchRosterChain(creds, fleet, after);
      if (more.mode === "signed") {
        const next = more.entries.filter((e) => typeof (e as { entry?: unknown[] } | null)?.entry?.[3] === "number" && ((e as { entry: unknown[] }).entry[3] as number) > after);
        try {
          verified = this.acceptRoster(creds, fleet, "signed", [...kept, ...next], own);
        } catch (err) {
          // What was kept does not continue into what the gateway has: ask for all of it (a refusal for another reason is raised again by that).
          if (!(err instanceof RosterRefusedError)) throw err;
          verified = undefined;
        }
      }
    }
    if (verified === undefined) {
      const all = await fetchRosterChain(creds, fleet);
      verified = this.acceptRoster(creds, fleet, all.mode, all.entries, own);
    }
    if (keyFile !== undefined && verified !== null && (kept.length === 0 || kept.length - 1 !== verified.head.n)) {
      try {
        writeRosterCache(keyFile, verified.entries);
      } catch {
        // A cache that cannot be written is asked again in full next time.
      }
    }
    return verified;
  }

  /** What `verifiedRoster` does with the gateway's answer: the checks of the chain (see there), what this member's own history says of it, and what it learns from it. */
  private acceptRoster(creds: FleetCredentials, fleet: string, mode: "open" | "signed", entries: unknown[], own: OwnKeys | undefined): VerifiedRoster | null {
    if (mode !== "signed" || entries.length === 0) {
      if (this.ownerFp !== undefined || this.rosterHead !== undefined) {
        throw new RosterRefusedError(
          "this member pinned the owner key " + (this.ownerFp ?? "") + " (or saw a signed roster), and the gateway now says the roster is not signed. Only the operator can take a roster out of signed mode, and no gateway can say it for them. " +
            (this.rosterHead === undefined ? "If the operator has not run 'prime fleets roster init' yet, the pin was made too early: 'prime fleets trust pin <fleet> --space <name> --clear' takes it back, and the pin is made again once the roster is signed" : "This member has seen the signed roster before, so this is a gateway that went back"),
        );
      }
      return null;
    }
    let v: VerifiedRoster;
    const now = Date.now();
    try {
      v = verifyChain(entries, {
        fleet,
        ...(this.ownerFp !== undefined ? { ownerFp: this.ownerFp } : {}),
        ...(this.rosterHead !== undefined ? { pinned: this.rosterHead } : {}),
      });
      this.checkLateClaims(v);
      if (own !== undefined) checkOwnKeys(v, creds.deviceId, own);
    } catch (err) {
      if (err instanceof RosterError) throw new RosterRefusedError(err.message, err.code);
      throw err;
    }
    let changed = false;
    if (this.ownerFp === undefined) {
      this.ownerFp = normalizeFingerprint(ownerFingerprint(v.genesisOwner));
      changed = true;
      process.stderr.write(
        "prime: fleet " + fleet + ": this member saw its signed roster for the first time and pinned the owner key " + ownerFingerprint(v.genesisOwner) + ". Check that it is the one the operator's 'prime fleets roster show' prints\n",
      );
    }
    if (this.rosterHead === undefined || v.head.n > this.rosterHead.n) {
      this.rosterHead = { n: v.head.n, hash: v.head.hash };
      this.rosterHeadSeenAt = now;
      changed = true;
    } else {
      // The head is the one this member has: it was seen again now. Written once in a while, not each time.
      this.rosterHeadSeenAt = now;
      if (this.seenWritten === undefined || now - this.seenWritten >= HEAD_SEEN_WRITE_MS) changed = true;
    }
    if (changed) {
      this.dirty = true;
      this.save();
    }
    return v;
  }

  /**
   * M2. A claim that is added to a roster after the invite it uses ended, in a fleet where nothing else was added meanwhile, is one that a gateway held
   * back (an owner's uninvite, or any later entry, would have ended the invite for good): so a chain is refused that adds a claim, after the head this
   * member holds, of an invite that ended before this member last saw that head (less a grace). The invite may be as new as the claim: an invite lands
   * about when it is signed, so a member that saw the older head after the invite's end was shown a chain that left the invite out. A member that looks
   * only after the claim is added cannot tell (it has not seen the head before): that is what the operator's `roster show` warns of. The member's
   * look is up to ten minutes old when written, and its next look up to ten minutes later, so the rule engages up to about thirty minutes after the end.
   */
  private checkLateClaims(v: VerifiedRoster): void {
    const head = this.rosterHead;
    const seen = this.rosterHeadSeenAt;
    if (head === undefined || seen === undefined) return;
    for (const inv of v.invites.values()) {
      const by = inv.claimedBy;
      if (by === undefined || by.n <= head.n) continue;
      if (seen > inv.exp + LATE_CLAIM_GRACE_MS) {
        throw new RosterError(
          "entry " + by.n + " claims the invite of entry " + inv.n + ", which ended at " + new Date(inv.exp).toISOString() + ", but this member saw the roster end at entry " + head.n +
            " at " + new Date(seen).toISOString() + ", after that: the claim was held back and added late",
          "late-claim",
        );
      }
    }
  }

  /**
   * Whether the signed roster lets this key's snapshot `seq` be taken in: the key was a member's, not a viewer's,
   * at that sequence (from its `add` to its `remove`, both signed with the sequence they take effect at). null when
   * the roster is not signed and the caller goes on as it did.
   */
  async rosterAllows(creds: FleetCredentials, fleet: string, key: string, seq: number): Promise<boolean | null> {
    const v = await this.verifiedRoster(creds, fleet);
    return v === null ? null : mayPublishAt(v, key, seq);
  }

  /**
   * Make sure a snapshot at `seq` may be from `key`, reading the roster when what is kept does not
   * say so (packs are opened side by side, and a route is taken in one go: they share one read). A
   * key that is on the roster is known for the sequence of the snapshot that was checked with it, and
   * no further: nothing credits a key for snapshots that have not been looked at. A key that has left
   * is known up to where the fleet says the head was when it did.
    *
   * A fleet whose roster is signed is asked of the chain instead (see `rosterAllows`).
   */
  async ensureTrusts(creds: FleetCredentials, fleet: string, key: string, seq: number): Promise<boolean> {
    // A signed roster decides, and what an open one let through earlier does not: a key the gateway listed once
    // is not a member's for that.
    const signed = await this.rosterAllows(creds, fleet, key, seq);
    if (signed !== null) return signed;
    if (this.trusts(key, seq)) return true;
    this.roster ??= fetchRoster(creds, fleet).then(
      ({ keys, left }) => ({ keys: new Set(keys), left: new Map(left.map((k) => [k.pubkey, k.until])) }),
      (err: unknown) => {
        this.roster = undefined; // not a roster: asked again next time
        throw err;
      },
    );
    const { keys, left } = await this.roster;
    const known = keys.has(key) ? seq : left.get(key);
    if (known !== undefined && known > (this.peers.get(key) ?? -1)) {
      this.peers.set(key, known);
      this.dirty = true;
      // A key that left and is older than anything the gateway still holds is of no use.
      for (const [k, at] of this.peers) {
        if (!keys.has(k) && !left.has(k) && at < seq - KEEP_LEFT_KEYS) this.peers.delete(k);
      }
      this.save();
    }
    return this.trusts(key, seq);
  }
}

/** The fields a manifest's seal is made over. `packHash` is the hash of the sealed main pack. */
export function sealFieldsOf(m: FleetManifest, packHash: string, deltaHash: string | null): SealFields {
  return {
    fleet: m.fleet,
    seq: m.seq,
    parentSeq: m.parentSeq ?? null,
    parentManifest: m.parentManifest ?? null,
    tipCommit: m.tipCommit,
    tree: m.tree,
    full: m.full,
    packHash,
    deltaHash,
    senderPublicKey: m.senderPublicKey,
    roster: m.roster ?? null,
    incarnation: m.incarnation ?? null,
  };
}

/** What a manifest's sealed metadata is bound to (see `MetaBinding`): the parts of the manifest it does not itself hold. */
export function metaBindingOf(m: FleetManifest, packHash: string, deltaHash: string | null): MetaBinding {
  return {
    fleet: m.fleet,
    seq: m.seq,
    parentSeq: m.parentSeq ?? null,
    parentManifest: m.parentManifest ?? null,
    full: m.full,
    packHash,
    deltaHash,
    senderPublicKey: m.senderPublicKey,
    incarnation: m.incarnation ?? null,
  };
}

/**
 * The manifest with what its sealed metadata says in the places the commit, tree and roster are read from.
 *
 * A manifest with no metadata is returned as it is (a publisher that predates it). One whose metadata does not
 * open for it (damaged, or taken from another manifest) is refused, and so is one beside which the commit, tree or
 * roster say something else. What the metadata says is what is believed; the seal then binds it.
 */
export function withOpenedMeta(m: FleetManifest, packHash: string, deltaHash: string | null, opened: OpenedPayload): FleetManifest {
  if (m.meta === undefined) return m.kept === undefined && m.keptCut === undefined ? m : manifestCopy(m, { kept: undefined, keptCut: undefined });
  const meta = typeof m.meta === "string" ? opened.openMeta(metaBindingOf(m, packHash, deltaHash), m.meta) : null;
  if (meta === null) {
    throw new TamperedSnapshotError(m.seq, "its sealed metadata does not open for this manifest (it was damaged, or taken from another snapshot's)");
  }
  // What is shown beside the metadata (while a member that predates it is in the fleet) is what the publisher made it,
  // or nothing: a different commit, tree or roster is a manifest that was edited.
  if ((m.tipCommit !== "" && m.tipCommit !== meta.tipCommit) || (m.tree !== "" && m.tree !== meta.tree) || (m.roster !== undefined && m.roster !== meta.roster)) {
    throw new TamperedSnapshotError(m.seq, "its manifest does not match what its publisher sealed (the commit, tree or roster beside its sealed metadata were changed)");
  }
  const read = manifestCopy(m, { tipCommit: meta.tipCommit, tree: meta.tree });
  if (meta.roster !== undefined) read.roster = meta.roster;
  else delete read.roster;
  // What the publisher left out, only as it sealed it: a `kept` beside the metadata is the gateway's.
  const kept = keptFrom(meta.kept);
  if (kept.length > 0) read.kept = kept;
  else delete read.kept;
  if (meta.keptCut === true) read.keptCut = true;
  else delete read.keptCut;
  return read;
}

/**
 * Check a snapshot whose pack has been opened.
 *
 * `fleet` is the fleet this member is syncing: a snapshot of another fleet, even a
 * perfectly sealed one, is not this fleet's. `sealed` is the pack as it came
 * (before it was opened), `usesDelta` says which of the manifest's packs it is.
 * Throws `TamperedSnapshotError`; a failure to read the roster is the transport's
 * error and is retried like any other. Whether a snapshot may be taken in after the
 * ones before it (the downgrade guard) is asked in order, by `FleetTrust.checkNotDowngrade`.
 *
 * Returns the manifest with its sealed metadata read into the places the commit, tree and roster are
 * read from (see `withOpenedMeta`): what the seal is checked over, and what the caller goes on with.
 */
export async function verifySnapshot(
  creds: FleetCredentials,
  fleet: string,
  m: FleetManifest,
  sealed: Buffer,
  usesDelta: boolean,
  opened: OpenedPayload,
  trust: FleetTrust | undefined,
): Promise<FleetManifest> {
  if (m.fleet !== fleet) throw new TamperedSnapshotError(m.seq, "it belongs to fleet " + m.fleet + ", not " + fleet);
  // A signed roster names the fleet it is of, and no gateway can change that: it is what tells this fleet from an
  // earlier one of the same name, where an open roster has only what the member learnt the first time.
  let signedRoster: VerifiedRoster | null = null;
  if (trust) {
    try {
      signedRoster = await trust.verifiedRoster(creds, fleet);
    } catch (err) {
      if (err instanceof RosterRefusedError) throw new TamperedSnapshotError(m.seq, err.message);
      throw err;
    }
  }
  if (trust && m.seal !== undefined) {
    // A fleet that is deleted frees its name, and a snapshot of the one that had it is sealed and
    // sent by members all the same: which fleet of the name this member is in is what tells them apart.
    const mine = signedRoster !== null ? signedRoster.incarnation : await trust.ensureIncarnation(creds, fleet);
    if (mine !== undefined && m.incarnation !== undefined && m.incarnation !== mine) {
      throw new TamperedSnapshotError(m.seq, "it belongs to an earlier fleet that had the name " + fleet + ", not to this one");
    }
  }

  // The commit, tree and roster are what its publisher sealed them as, from here on.
  m = withOpenedMeta(m, m.packHash, m.delta?.packHash ?? null, opened);

  if (m.seal !== undefined) {
    if (!knownSealKind(m.seal)) throw new TamperedSnapshotError(m.seq, "its seal is of a kind this version does not know");
    const fields = sealFieldsOf(m, m.packHash, m.delta?.packHash ?? null);
    if (!opened.sealMatches(fields, m.seal)) {
      throw new TamperedSnapshotError(m.seq, "its manifest does not match what its publisher sealed (the sequence, parent, commit, tree or packs were changed, or it is another snapshot)");
    }
    // The tag the sender made for this member alone: the seal cannot say who made it.
    if (opened.macMatches(fields) === false) {
      throw new TamperedSnapshotError(
        m.seq,
        "the tag its sender made for this member does not match: it was not made by the member whose key it names (a removed member that kept an old snapshot key, or the gateway)",
      );
    }
    const expected = usesDelta ? m.delta?.packHash : m.packHash;
    if (expected === undefined || payloadHash(sealed) !== expected) {
      throw new TamperedSnapshotError(m.seq, "the pack is not the one its publisher sealed");
    }
  }

  if (trust && !(await trust.ensureTrusts(creds, fleet, m.senderPublicKey, m.seq))) {
    throw new TamperedSnapshotError(
      m.seq,
      "it was made with a key that is not any member's (or is no longer one, for a snapshot this late): the gateway cannot make a snapshot, only a member can",
      true,
    );
  }
  return m;
}
