// The agent's side of fleet-callers.ts: what it writes for a space's tool server, from the roster it verified and the
// lease it holds.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic-write.ts";
import type { CallerEntry } from "./caller-key.ts";
import { loadOrCreateSignKey } from "./fleet-agent.ts";
import { agentMayEnrolHost, enrolHostCaller } from "./fleet-enrol.ts";
import { readKeyPair } from "./fleet-keyfile.ts";
import { clearRosterRefusal, noteRosterRefusal } from "./fleet-refusal.ts";
import { readControlledFile } from "./safe-file.ts";
import { REPLY_CERT_RENEW_MS, REPLY_CERT_TTL_MS, parseReplyCert, publicKeyOfPem, signReplyCert } from "./fleet-reply-cert.ts";
import { type FleetCallersFile, FLEET_CALLERS_FILE, FLEET_CALLERS_RENEW_MS, FLEET_ROSTER_KEEP_MS, FLEET_ROSTER_REFRESH_MS, FLEET_CALLERS_VERSION, callersOfRoster, readFleetCallers, replyKeyFileOf } from "./fleet-callers.ts";
import type { FleetCredentials } from "./fleet-transport.ts";
import { FleetTrust, RosterRefusedError, ownKeysOf, type OwnKeys } from "./fleet-trust.ts";
import type { VerifiedRoster } from "./fleet-roster.ts";

/** What the agent knows of a space's place in the fleet, and writes where the space reads it. */
export class FleetCallersWriter {
  private wasPrimary = false;
  private primarySince = 0;
  private lastText = "";
  private lastWrite = 0;
  private lastRoster: { roster: FleetCallersFile["roster"]; note?: string; head?: { n: number; hash: string }; callers: CallerEntry[] } = {
    roster: "refused",
    note: "the agent has not read the roster yet",
    callers: [],
  };
  private failureSaid = false;
  /** The member's certificate for this space's reply key (see fleet-reply-cert.ts). */
  private replyCert: FleetCallersFile["replyCert"];
  /** Whether this member has an owner pinned or has seen a signed roster (see FleetCallersFile.enforce). */
  private enforce = false;
  /** When the roster was last read (and verified, or refused): a roster that cannot be read is believed for FLEET_ROSTER_KEEP_MS and no longer. */
  private rosterAt = 0;

  constructor(
    private readonly file: string,
    private readonly fleet: string,
    private readonly log: (text: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.seedFromFile();
  }

  /**
   * A new agent (a restart) knows nothing of the roster until it has read it, which it does only once its space is the primary. The file the last agent
   * wrote is the last word of a verified roster: its list is kept (not the claim that the space is the primary, which is the lease's), so a call that comes
   * before the first read is refused for what it is (not the primary yet), not as a key nobody knows, and is certified like every refusal of a fleet call.
   */
  private seedFromFile(): void {
    try {
      const prev = readFleetCallers(this.file).file;
      const at = this.now();
      if (!prev || prev.fleet !== this.fleet || prev.roster !== "signed" || prev.callers.length === 0) return;
      // The time the roster was last verified, as the file says: a file that does not say (an older agent wrote it) is one that is taken for expired.
      const verified = prev.rosterVerifiedAt;
      if (verified === undefined || verified > at || at - verified >= FLEET_ROSTER_KEEP_MS) return;
      this.lastRoster = { roster: "signed", callers: prev.callers };
      this.rosterAt = verified;
    } catch {
      // not a file to seed from: the cold state it is
    }
  }

  /** Record what the roster says now (a verified chain, an open roster, or why it was refused). */
  setRoster(v: VerifiedRoster | { open: true } | { refused: string }): void {
    this.rosterAt = this.now();
    if ("open" in v) {
      this.lastRoster = { roster: "open", note: "the roster of this fleet is not signed: no key is listed", callers: [] };
    } else if ("refused" in v) {
      this.lastRoster = { roster: "refused", note: v.refused, callers: [] };
    } else {
      this.lastRoster = { roster: "signed", head: { n: v.head.n, hash: v.head.hash }, callers: callersOfRoster(v) };
    }
  }

  /** The certificate that is being written now, if any. */
  currentReplyCert(): FleetCallersFile["replyCert"] {
    return this.replyCert;
  }

  setReplyCert(cert: FleetCallersFile["replyCert"]): void {
    this.replyCert = cert;
  }

  /** Say whether this member's trust file has an owner pinned or a roster head. Once true it is written true until the trust file says otherwise. */
  setEnforce(enforce: boolean | undefined): void {
    // undefined: the trust file exists and cannot be read now. It says nothing, so what was known stays.
    if (enforce === undefined) return;
    if (this.enforce && !enforce) this.log("fleet callers: this member no longer has an owner pinned or a roster seen, so its space no longer enforces (an operator's unpin, or a trust file that was removed)");
    this.enforce = enforce;
  }

  /** The gateway said the roster grew: it is read again at the next look, not when the time is up. */
  markStale(): void {
    this.rosterAt = 0;
  }

  /** Whether the host's key was looked after for this space (once per agent: a file that was there, or removed, is the operator's). */
  hostEnrolled = false;

  /** Whether the roster is to be read again: when the space has just become the primary, and then every FLEET_ROSTER_REFRESH_MS. */
  wantsRoster(primary: boolean): boolean {
    return primary && (!this.wasPrimary || this.now() - this.rosterAt >= FLEET_ROSTER_REFRESH_MS);
  }

  /**
   * Write the file for the state it is given now. Written when something changed, and every FLEET_CALLERS_RENEW_MS
   * otherwise, because a space believes "primary" only for FLEET_CALLERS_FRESH_MS after it was written. A space that
   * stops being the primary is written at once.
   */
  update(primary: boolean): void {
    const now = this.now();
    if (primary && !this.wasPrimary) this.primarySince = now;
    this.wasPrimary = primary;
    // A roster that could not be read for a long time is not one to go on believing: nobody is listed from then on.
    if (this.lastRoster.roster === "signed" && now - this.rosterAt > FLEET_ROSTER_KEEP_MS) {
      this.lastRoster = { roster: "refused", note: "the roster could not be read for " + Math.round(FLEET_ROSTER_KEEP_MS / 60_000) + " minutes", callers: [] };
    }
    const content: FleetCallersFile = {
      version: FLEET_CALLERS_VERSION,
      fleet: this.fleet,
      roster: this.lastRoster.roster,
      ...(this.enforce ? { enforce: true } : {}),
      ...(this.lastRoster.note ? { note: this.lastRoster.note } : {}),
      primary,
      primarySince: this.primarySince,
      writtenAt: now,
      ...(this.lastRoster.head ? { head: this.lastRoster.head } : {}),
      ...(this.replyCert ? { replyCert: this.replyCert } : {}),
      ...(this.lastRoster.roster === "signed" && this.rosterAt > 0 ? { rosterVerifiedAt: this.rosterAt } : {}),
      callers: this.lastRoster.callers,
    };
    // What the file says apart from when it was written.
    const stable = JSON.stringify({ ...content, writtenAt: 0 });
    if (stable === this.lastText && now - this.lastWrite < FLEET_CALLERS_RENEW_MS) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileAtomic(this.file, JSON.stringify(content, null, 2) + "\n", 0o600);
      this.lastText = stable;
      this.lastWrite = now;
      this.failureSaid = false;
    } catch (err) {
      // A space that cannot be told stops believing the agent after FLEET_CALLERS_FRESH_MS; say it once.
      if (!this.failureSaid) {
        this.failureSaid = true;
        this.log(`cannot write ${this.file}: ${err instanceof Error ? err.message : String(err)}; fleet calls to this space are refused until it can be written`);
      }
    }
  }
}


/** How often the agent looks at a space's place in the fleet and writes what the space reads. */
export const FLEET_CALLERS_TICK_MS = 5_000;
/** The same while the space has no certificate for its reply key. */
export const FLEET_CALLERS_FAST_TICK_MS = 1_000;

/** What `refreshFleetCallers` needs of a space's loop. */
export interface CallersLoop {
  fleet: string;
  creds: FleetCredentials;
  primary: boolean;
  paths: { keyFile: string };
  space: { secret_dir?: string };
  callersWriter?: FleetCallersWriter;
}

/** Is there no trust file, or one that parses? (`FleetTrust` takes one that does not parse for one that says nothing; that must not turn enforcement off.) */
function trustFileReadable(keyFile: string): boolean {
  const file = keyFile + ".trust.json";
  if (!existsSync(file)) return true;
  try {
    JSON.parse(readFileSync(file, "utf8"));
    return true;
  } catch {
    return false;
  }
}

/**
 * What this member knows of its own keys, to check that the roster names them for its device (M3): its key file's pairs. undefined when
 * the file is not there or cannot be read (nothing is judged then; the join made it, so it is there for every member that took part).
 */
export function ownKeysOfFile(keyFile: string): OwnKeys | undefined {
  try {
    const pair = readKeyPair(keyFile);
    return pair === undefined ? undefined : ownKeysOf(pair);
  } catch {
    return undefined;
  }
}

/** What is kept of a roster that was refused: for `prime fleets status` and `prime fleets agent`. */
function refusalOf(loop: CallersLoop, err: RosterRefusedError): { fleet: string; device: string; message: string; code?: string } {
  return { fleet: loop.fleet, device: loop.creds.deviceId, message: err.message, ...(err.code !== undefined ? { code: err.code } : {}) };
}

/** The file of a space (it is in the space's secret directory, which the space can read and not write). */
export function fleetCallersFileOf(secretDir: string): string {
  return join(secretDir, FLEET_CALLERS_FILE);
}

/**
 * Write what the space's tool server reads. The roster is fetched (and verified) only while the space is the primary, and
 * every FLEET_ROSTER_REFRESH_MS then (a member that is removed from it is out within that and the file's own renewal):
 * a replica refuses every call made for the fleet, whoever the roster lists. A roster that cannot be fetched keeps
 * what was last verified; one that is refused (the gateway's word against what this member pinned) lists nobody.
 */
export async function refreshFleetCallers(loop: CallersLoop, log: (text: string) => void = () => undefined): Promise<void> {
  const dir = loop.space.secret_dir;
  if (!dir) return;
  const writer = (loop.callersWriter ??= new FleetCallersWriter(fleetCallersFileOf(dir), loop.fleet, log));
  if (writer.wantsRoster(loop.primary)) {
    try {
      const v = await FleetTrust.forMember(loop.paths.keyFile).verifiedRoster(loop.creds, loop.fleet, ownKeysOfFile(loop.paths.keyFile));
      writer.setRoster(v ?? { open: true });
      clearRosterRefusal(loop.paths.keyFile);
    } catch (err) {
      if (err instanceof RosterRefusedError) {
        writer.setRoster({ refused: err.message });
        noteRosterRefusal(loop.paths.keyFile, refusalOf(loop, err));
      }
      // Anything else is the network: what was verified last stays.
    }
  }
  issueReplyCert(loop, writer, dir, log);
  // Every member says it, a replica too: what is read here is this member's own pin and the head it has seen, not the gateway's word.
  try {
    const trust = FleetTrust.beside(loop.paths.keyFile);
    const enforce = trustFileReadable(loop.paths.keyFile) ? trust.ownerFp !== undefined || trust.rosterHead !== undefined : undefined;
    writer.setEnforce(enforce);
    if (enforce === true) enrolHost(writer, dir, log);
  } catch (err) {
    // A trust file that cannot be read says nothing: what was known stays.
    log(`cannot read the trust file beside ${loop.paths.keyFile}: ${err instanceof Error ? err.message : String(err)}`);
  }
  writer.update(loop.primary);
}

/**
 * A space that enforces and has no callers file yet gets this machine's own caller key, once: the member made the space on this machine,
 * and its owner could not call it otherwise. A file that is there (empty or not) is not touched, and `PRIME_FLEET_ENROL_HOST=0` stops it.
 */
function enrolHost(writer: FleetCallersWriter, secretDir: string, log: (text: string) => void): void {
  if (writer.hostEnrolled) return;
  writer.hostEnrolled = true;
  if (!agentMayEnrolHost()) return;
  try {
    if (enrolHostCaller(join(secretDir, "callers.json"))) log("this machine's caller key is allowed in the space (its callers file was not made yet)");
  } catch (err) {
    log(`this machine's caller key was not allowed in the space: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let replyKeyFileSaid = false;

/**
 * Certify the key this space signs its replies with, with the member's signing key (which stays here, on the host). The space makes
 * its reply key when it first signs a reply, so until then there is nothing to certify. A new certificate is made when the key changed
 * or the one that is held has less than REPLY_CERT_RENEW_MS left.
 */
export function issueReplyCert(loop: CallersLoop & { creds: { deviceId: string } }, writer: FleetCallersWriter, secretDir: string, log: (text: string) => void, now: number = Date.now()): void {
  let replyKey: string | undefined;
  try {
    // The space writes this file, so it is read as one that something else controls: no link, no named pipe, no more than a key is long.
    const read = readControlledFile(replyKeyFileOf(secretDir), 16 * 1024);
    replyKey = read ? publicKeyOfPem(read.text) : undefined;
  } catch (err) {
    replyKey = undefined;
    if (!replyKeyFileSaid) {
      replyKeyFileSaid = true;
      log(`the reply key of this space is not read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (replyKey === undefined) {
    writer.setReplyCert(undefined);
    return;
  }
  const held = writer.currentReplyCert();
  try {
    const sign = loadOrCreateSignKey(loop.paths.keyFile);
    // A certificate made with a signing key that is not the member's now (the member rotated its keys) is one the roster no longer vouches for.
    const heldBy = held ? parseReplyCert(held.cert)?.spub : undefined;
    if (held && held.key === replyKey && heldBy === publicKeyOfPem(sign.privateKey) && held.until - now > REPLY_CERT_RENEW_MS) return;
    const until = now + REPLY_CERT_TTL_MS;
    writer.setReplyCert({ key: replyKey, until, cert: signReplyCert(sign.privateKey, { fleet: loop.fleet, device: loop.creds.deviceId, replyKey }, until) });
  } catch (err) {
    writer.setReplyCert(undefined);
    log(`cannot certify the reply key of this space: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** How often an agent reads the roster of each space again, whatever else it does: a member that has nothing to do must still look (see `FleetTrust.refreshRoster`). */
export const FLEET_ROSTER_RECHECK_MS = 10 * 60_000;

/**
 * Refresh a space's file now and then, and read its roster again every `recheckMs` (whatever the space is doing: a replica has no other reason to look).
 * Returns what stops both (it writes "not the primary" once more).
 */
export function startFleetCallers(loop: CallersLoop, log: (text: string) => void = () => undefined, tickMs = FLEET_CALLERS_TICK_MS, recheckMs = FLEET_ROSTER_RECHECK_MS): () => void {
  let busy = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // While the space has no certificate (it has just started, and has not made its reply key, or the agent has not certified it yet) the file is looked at every
  // second, so that the first calls to a new space are not answered without one for the whole of a tick.
  const arm = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      if (busy) return arm();
      busy = true;
      void refreshFleetCallers(loop, log).finally(() => {
        busy = false;
        arm();
      });
    }, loop.callersWriter?.currentReplyCert() === undefined ? Math.min(tickMs, FLEET_CALLERS_FAST_TICK_MS) : tickMs);
    timer.unref?.();
  };
  let rechecking = false;
  const recheck = setInterval(() => {
    if (rechecking) return;
    rechecking = true;
    void recheckRoster(loop, log).finally(() => void (rechecking = false));
  }, recheckMs);
  recheck.unref?.();
  busy = true;
  void refreshFleetCallers(loop, log).finally(() => {
    busy = false;
    arm();
  });
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    clearInterval(recheck);
    loop.callersWriter?.update(false);
  };
}

/**
 * Read a space's roster afresh (only what came after the chain this member kept), as the member does: pinned, and with its own keys checked
 * (M3). That is what keeps `rosterHeadSeenAt` up to date on a replica, which the late-claim rule (M2) goes by. A roster that is refused is
 * written down for the space, so that it lists nobody; a gateway that cannot be reached leaves what was verified last.
 */
export async function recheckRoster(loop: CallersLoop, log: (text: string) => void = () => undefined): Promise<void> {
  const dir = loop.space.secret_dir;
  if (!dir) return;
  const writer = (loop.callersWriter ??= new FleetCallersWriter(fleetCallersFileOf(dir), loop.fleet, log));
  try {
    const v = await FleetTrust.forMember(loop.paths.keyFile).refreshRoster(loop.creds, loop.fleet, ownKeysOfFile(loop.paths.keyFile));
    writer.setRoster(v ?? { open: true });
    clearRosterRefusal(loop.paths.keyFile);
  } catch (err) {
    if (err instanceof RosterRefusedError) {
      writer.setRoster({ refused: err.message });
      noteRosterRefusal(loop.paths.keyFile, refusalOf(loop, err));
      log(err.message);
    }
    // Anything else is the network: what was verified last stays.
  }
}
