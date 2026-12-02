// A joiner's side of an invite: read the roster behind the code, check it is the one the code is for, sign the claim, post it.
//
// A code (`pf1.<fleet>.<S>~<FP>`, see fleet-invite.ts) is all a machine needs to join. It derives the invite key, the invite key signs a claim
// that names this machine's keys, and the fleet admits the claim: in chain mode (the invite is an entry of the roster) at once and with the
// operator offline; in held mode (the owner holds the invite and signs an ordinary `add`) once the owner's machine has seen it.
//
// What a joiner trusts is what the code carries: the fingerprint of the fleet's genesis owner key. The roster the gateway shows is checked against it
// before anything is read from it (M1), and the claim is dated by the gateway's clock (a machine whose clock is fast would be refused), not
// by the joiner's own. After a chain claim the roster is read again and entry `n` must be this machine's claim.

import { hostname } from "node:os";

import { normalizeFingerprint, ownerKeyFromPem, parseInviteCode, RosterError, verifyChain, entryHash, type OwnerKey, type SignedEntry, type VerifiedRoster } from "./fleet-roster.ts";
import {
  InviteError,
  confirmOwnClaim,
  deriveInviteKey,
  heldInviteForCode,
  inviteInChain,
  parseInviteCodeV1,
  pickClaimAt,
  positionAfter,
  signChainClaim,
  signHeldClaim,
  signRegisterProof,
  type HeldClaim,
  type InviteCode,
} from "./fleet-invite.ts";
import { CliError, UsageError } from "./errors.ts";
import { fleetCallExample } from "./target.ts";
import { str, type ParsedArgs } from "./args.ts";
import { prompts } from "./prompt.ts";
import type { FleetRegistration } from "./connect.ts";
import { FleetTrust, RosterRefusedError, checkOwnKeys, ownKeysOf } from "./fleet-trust.ts";
import { capsBody, type FleetCredentials } from "./fleet-transport.ts";
import { normalizeWitnessUrl, updateWitnessState } from "./fleet-witness.ts";
import { pinFleetOwner } from "./fleet-reply-trust.ts";
import { loadOrCreateKeyPair, loadOrCreateSignKey } from "./fleet-agent.ts";
import { loadOrCreateCallerKey } from "./caller-key.ts";

/** What the claim names of the machine that makes it. A caller names no device and no snapshot key. */
export interface ClaimKeys {
  device: string | null;
  xpub: string | null;
  /** A member's signing key, or a caller's key: its private half signs the proof of possession. */
  key: OwnerKey;
}

export interface ClaimOptions {
  creds: FleetCredentials;
  code: InviteCode;
  /** The keys to claim with, by the role the invite turns out to be for (the roster says it, and it is checked before this is asked). */
  keysFor(role: "member" | "viewer" | "caller"): ClaimKeys;
  /** The name this machine goes by in the fleet (a space's name, or a caller's label). */
  label?: string;
  /** Every device this machine has (its config's), with its token where it has one: a code used by one of them was used by this machine, whichever device the command speaks as; and any of them may be the one that holds this machine's caller key. */
  ownDevices?: () => ReadonlyMap<string, string | undefined>;
  /**
   * Make this machine a new caller key (`--new-caller-key`): what a caller whose key the roster lists, but whose key no device of this machine is the live
   * caller of, claims with. The old key is kept aside. Absent: such a machine is told, and nothing is claimed or changed.
   */
  renewCallerKey?: () => string | undefined;
  /** The other fleets that list this caller key (the key is the machine's for all of them): said before the key is replaced or refused, so that nothing is cut off unknowingly. */
  keyListedIn?: (spub: string) => Promise<string[]>;
  /** Where a line goes that says what was done for the person (the key that was made anew). */
  say?: (text: string) => void;
  now?: () => number;
}

export interface ClaimOutcome {
  mode: "chain" | "held";
  /** `member`: in the roster now. `pending`: the claim waits for the owner's machine to sign it. */
  status: "member" | "pending";
  role: "member" | "viewer" | "caller";
  fleet: string;
  incarnation: string;
  invitePub: string;
  /** The witness the owner named in the invite (an https origin), when it did. */
  witness?: string;
  /** The chain entry of the claim (chain mode). */
  n?: number;
  /** The claim was posted before, by this device: nothing new was made. */
  again?: boolean;
  /** A caller whose key the roster lists already: no claim was made (`n` is the entry that lists it). */
  alreadyCaller?: boolean;
  /** The device of this machine that is the live caller of the key, when it is not the one the command spoke as. */
  callerDevice?: string;
}

interface Answer {
  status: number;
  json: any;
}

async function ask(creds: FleetCredentials, method: string, path: string, body?: unknown): Promise<Answer> {
  let res: Response;
  try {
    res = await fetch(creds.gateway + path, {
      method,
      headers: {
        "x-prime-device": creds.deviceId,
        "x-device-token": creds.deviceToken,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(creds.timeoutMs ?? 120_000),
    });
  } catch (err) {
    throw new CliError("cannot reach the gateway at " + creds.gateway + ": " + (err instanceof Error ? err.message : String(err)));
  }
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    // A page that is not JSON (the platform's error page, a proxy's) is the gateway failing, and none of it is worth showing.
    if (/^\s*</.test(text)) throw new CliError("the gateway failed (HTTP " + res.status + ")", "The claim may or may not have been taken. Run the command again; if it fails again, tell the operator of the gateway.");
    json = { error: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

const when = (ms: unknown): string => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms));

/** The refusal of a read or a claim, in words, with the exit that says it was the code that is no good. */
function refusedMessage(a: Answer, fleet: string, ours?: (device: string) => boolean): CliError {
  const j = a.json ?? {};
  switch (j.code) {
    case "no-such-invite":
      return new CliError("this code is not open: the fleet has no invite made by it", "It was never made for this fleet, or the owner took it back. Ask the operator for a new one: prime fleets invite " + fleet);
    case "invite-used":
      // The device that used it is one of this machine's: the machine had it, not someone else (the command speaks as another of its devices than the one that claimed).
      if (typeof j.by === "string" && ours?.(j.by) === true) {
        return new CliError(
          "this machine already joined with this code (as its device " + j.by + (typeof j.n === "number" ? ", entry " + j.n : "") + "): the code is spent, and there is nothing more to claim",
          "Use the fleet from here: " + fleetCallExample(fleet) + ", or see where it stands: prime fleets status " + fleet + ". To join as another space or key, ask the operator for a new code: prime fleets invite " + fleet,
        );
      }
      return new CliError(
        "this code was used by " + (typeof j.by === "string" ? "device " + j.by : "a caller key") + (typeof j.n === "number" ? " at entry " + j.n : "") + ": someone else had it",
        typeof j.by === "string"
          ? "Tell the operator: prime fleets remove " + fleet + " --member " + j.by + "   (then ask for a new code)"
          : "If this machine joined with this code before, it is in the fleet already (try: " + fleetCallExample(fleet) + "). If not, tell the operator, and ask for a new code.",
      );
    case "invite-expired":
      return new CliError("this invite ended at " + when(j.exp) + ", and it is " + when(j.gatewayNow) + " by the gateway's clock", "Ask the operator for a new code: prime fleets invite " + fleet);
    case "invite-withdrawn":
      return new CliError("this invite was withdrawn by the operator", "Ask the operator for a new code: prime fleets invite " + fleet);
    case "invites-off":
      return new CliError("this gateway does not take invites that are entries of the roster right now", "The operator can make a held invite instead: prime fleets invite " + fleet + " --approve");
    case "needs-cap":
      return new CliError("this fleet's roster holds invites, and the gateway says this build does not read them", "Update prime on this machine and ask again.");
    case "claim-key-reused":
      return new CliError("this machine's key is already a key of this fleet", "A machine joins once with a key: if it is in the roster already, there is nothing more to do (prime fleets roster show " + fleet + ").");
    case "device-is-pending":
      return new CliError("this device has a request waiting already: the operator answers it first", "'prime fleets pending " + fleet + "' lists it.");
    case "label-taken":
      return new CliError(String(j.error), typeof j.hint === "string" ? j.hint : undefined);
    case "claim-bad-sig":
    case "claim-bad-pop":
      return new CliError("the gateway says the claim is not signed as it should be (" + j.code + ")", "The code may be mistyped: ask for it again.");
    default:
      return new CliError("the gateway did not take the claim: " + (typeof j.error === "string" ? j.error : "HTTP " + a.status) + (typeof j.code === "string" ? " (" + j.code + ")" : ""), typeof j.hint === "string" ? j.hint : undefined);
  }
}

/** Whether a device is one of this machine's. */
function isOwnDevice(opts: ClaimOptions, id: string): boolean {
  return opts.ownDevices?.().has(id) === true;
}

/** Whether the device that used an invite is the one this machine speaks as (a member's claim names it). */
function ownDevice(opts: ClaimOptions, by: string): boolean {
  // The device a member claims with is the one it speaks as: no key file is read or made to tell (a code that someone else used leaves nothing behind).
  return opts.creds.deviceId === by;
}

/** A label the gateway takes (`[A-Za-z0-9._-]{0,60}`) made of whatever name a person gave. */
export function cleanClaimLabel(text: string | undefined): string {
  const cleaned = (text ?? "").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60);
  return cleaned;
}

/** This machine's name as a caller's label. */
export function hostLabel(): string {
  return cleanClaimLabel(hostname().split(".")[0]) || "machine";
}

/**
 * The outcome for a machine whose caller key the roster lists already. The fleet's own token is a way in of its own, and a device is let through as a
 * caller only when it presented the claim of its key (a key the owner added by hand has no device): then it is refused here, in words, and nothing is sent.
 */
async function alreadyCaller(opts: ClaimOptions, fleet: string, n: number, spub: string, incarnation: string, invitePub: string): Promise<ClaimOutcome | "renew"> {
  const { creds } = opts;
  if (creds.deviceId !== fleet) {
    const couldNotAsk = (why: string): CliError => new CliError("could not ask the gateway whether this machine gets through as a caller of " + fleet + " (" + why + "): the code was not used", "Run the command again.");
    const standingOf = async (c: FleetCredentials): Promise<Answer> => ask(c, "GET", "/fleets/" + encodeURIComponent(fleet) + "/me");
    let me: Answer;
    try {
      me = await standingOf(creds);
    } catch (err) {
      if (err instanceof CliError) throw couldNotAsk(err.message);
      throw err;
    }
    // Only an answer that says what this device is can refuse it: a failure, a limit or a route an older gateway lacks says nothing of it.
    if (me.status !== 200 || typeof me.json?.status !== "string") throw couldNotAsk("HTTP " + me.status);
    // A member is no caller: a call signed with the caller key is let through only for the device that claimed that key (a member's own key is another).
    if (me.json.status !== "caller") {
      // The device the command speaks as is not it, but another device of this machine may be (the command picks one of several): then the machine is allowed.
      for (const [id, token] of opts.ownDevices?.() ?? []) {
        if (id === creds.deviceId || token === undefined) continue;
        const other = await standingOf({ ...creds, deviceId: id, deviceToken: token }).catch(() => undefined);
        if (other?.status === 200 && other.json?.status === "caller") {
          return { mode: "chain", status: "member", role: "caller", fleet, incarnation, invitePub, n, again: true, alreadyCaller: true, callerDevice: id };
        }
      }
      // No device of this machine is the key's caller device, and this code is still open. Only the person's own word (`--new-caller-key`) makes a new key: it is this
      // machine's key for every fleet, and a fleet that lists the old one would no longer let the machine through.
      if (opts.renewCallerKey !== undefined) return "renew";
      const others = ((await opts.keyListedIn?.(spub).catch(() => [])) ?? []).filter((f) => f !== fleet);
      throw new CliError(
        "this machine's caller key is listed in the roster (entry " + n + "), but no device of this machine is the live caller for it in " + fleet + ": the code was not used",
        "A key is claimed once, and only by the device that claimed it, so this key cannot claim this code. Either call from the device that claimed the key, or give this machine a new caller key and join with this code: prime fleets join --code - --new-caller-key" +
          " (the old key is kept aside; it stays the key of the fleets that list it" + (others.length > 0 ? ": " + others.join(", ") + ", which then need the new key added" : "") + "). Or set PRIME_CALLER_KEY to a new file for this join and every call.",
      );
    }
  }
  return { mode: "chain", status: "member", role: "caller", fleet, incarnation, invitePub, n, again: true, alreadyCaller: true };
}

const MAX_RESIGN = 5;

/**
 * Join with a code. It reads what is needed to sign (the roster behind the invite key, the head the claim is made at, the gateway's clock), signs,
 * and posts; a claim the gateway answers with "the head moved" or "the clock" is signed again with what it said (a few times). Refusals that are the
 * code's own (used, ended, withdrawn) end it with the words that say what to do.
 */
export async function claimInvite(opts: ClaimOptions): Promise<ClaimOutcome> {
  const { creds, code } = opts;
  const fleet = code.fleet;
  const inviteKey = deriveInviteKey(code);
  const pub = inviteKey.publicKey;
  const now = opts.now ?? Date.now;
  const path = "/fleets/" + encodeURIComponent(fleet);
  let gatewayClockUsed: number | undefined;
  let aheadRetried = false;

  for (let attempt = 0; attempt < MAX_RESIGN + 1; attempt++) {
    const read = await ask(creds, "GET", path + "/roster?invite=" + encodeURIComponent(pub));
    if (read.status >= 400) {
      // The gateway shows no chain by an invite that was used, and says which device used it: when that is this one, this is the same command run again
      // (the answer was lost, or what came after the claim failed), and the claim that is in the roster is checked as it was the first time.
      const own = read.status === 409 && read.json?.code === "invite-used" && typeof read.json.by === "string" ? ownDevice(opts, read.json.by) : false;
      // A held invite leaves no entry in the chain to check the claim against: what the gateway keeps of it is that it was used, and by whom.
      if (own && read.json?.held === true) return heldAgain(opts, read.json, pub);
      if (own) return finishChain(opts, { fleet, role: "member", invitePub: pub, inviteKey, again: true });
      throw refusedMessage(read, fleet, (d) => isOwnDevice(opts, d));
    }
    const entries: unknown[] = Array.isArray(read.json?.entries) ? read.json.entries : [];

    // M1: the fingerprint in the code is what is believed, so the chain is read against it before anything else is taken from it.
    let v: VerifiedRoster;
    try {
      v = verifyChain(entries, { fleet, ownerFp: code.ownerFp });
    } catch (err) {
      if (err instanceof RosterError) {
        throw new CliError("the roster the gateway shows for " + fleet + " is not the one this code is for: " + err.message, "Nothing was sent. If the code was mistyped, ask for it again; if not, do not trust this gateway with it.");
      }
      throw err;
    }
    const inChain = v.invites.has(pub);
    let role: "member" | "viewer" | "caller";
    let invite: { at: number; exp: number };
    let witness: string | undefined;
    let heldInvite: ReturnType<typeof heldInviteForCode> | undefined;
    try {
      if (inChain) {
        const inv = inviteInChain(v, code);
        role = inv.role;
        invite = { at: inv.at, exp: inv.exp };
        witness = inv.witness;
      } else {
        heldInvite = heldInviteForCode(v, code, read.json?.held);
        role = heldInvite.form[4] as typeof role;
        invite = { at: heldInvite.form[7], exp: heldInvite.form[5] };
      }
    } catch (err) {
      if (err instanceof InviteError) throw new CliError("the roster the gateway shows holds no invite this code made: " + err.message, "Nothing was sent. Ask the operator for the code again.");
      throw err;
    }

    // A machine whose caller key the verified roster lists has nothing to claim (the gateway refuses it: a key is claimed once). The roster was
    // checked against the owner key the code names, so what it lists is proof that the key is allowed. Whether this device is let through as its
    // caller is the gateway's to say, and it is asked: a key the owner added by hand is linked to no device. This is decided before the invite's
    // times are looked at, so that a local clock that reads the invite as ended does not refuse a machine that is a caller already (an ended invite that the gateway reports is read before this).
    if (role === "caller") {
      const listed = v.callers.find((c) => c.spub === opts.keysFor(role).key.publicKey);
      if (listed !== undefined) {
        const done = await alreadyCaller(opts, fleet, listed.n, listed.spub, v.incarnation, pub);
        if (done !== "renew") return done;
        const others = ((await opts.keyListedIn?.(listed.spub).catch(() => [])) ?? []).filter((f) => f !== fleet);
        const aside = opts.renewCallerKey!();
        opts.say?.(
          "this machine's caller key is in the roster of " + fleet + " (entry " + listed.n + "), but no device of this machine is its live caller, so a new caller key was made for this code (--new-caller-key)" +
            (aside !== undefined ? "; the old one is kept at " + aside : "") +
            (others.length > 0 ? ". The fleets that list the old key, and now need the new one added by their owners (prime fleets roster add-caller <fleet> --key <new key>): " + others.join(", ") : "") +
            ". The owner of " + fleet + " may remove the old entry: prime fleets roster remove-caller " + fleet + " --key " + listed.spub,
        );
      }
    }

    const headSeq = typeof read.json?.headSeq === "number" ? read.json.headSeq : undefined;
    if (role !== "caller" && headSeq === undefined) throw new CliError("the gateway did not say which snapshot the fleet is at, so a claim cannot be made");
    const gatewayNow = gatewayClockUsed ?? (typeof read.json?.now === "number" ? read.json.now : undefined);
    const local = now();
    let at: number;
    try {
      at = pickClaimAt({ now: local, ...(gatewayNow !== undefined ? { gatewayNow } : {}), maxAt: v.maxAt, invite });
    } catch (err) {
      if (err instanceof InviteError) throw new CliError(err.message, "Ask the operator for a new code: prime fleets invite " + fleet);
      throw err;
    }
    const keys = opts.keysFor(role);
    // A caller is named by what it says, then by the owner's label on the invite (a held invite carries it, signed), then by its host.
    const label = role === "caller" ? cleanClaimLabel(opts.label) || cleanClaimLabel(heldInvite?.form[6] ?? "") || hostLabel() : cleanClaimLabel(opts.label);

    let signed: SignedEntry | undefined;
    let held: HeldClaim | undefined;
    const body: Record<string, unknown> = { ...(label ? { label } : {}), ...capsBody() };
    if (inChain) {
      signed = signChainClaim(inviteKey, positionAfter(v), { at, invitePub: pub, role, device: keys.device, xpub: keys.xpub, seqAt: role === "caller" ? null : headSeq!, key: keys.key, ...(role === "caller" ? { label } : {}) });
      Object.assign(body, { entry: signed.entry, sig: signed.sig });
    } else {
      held = signHeldClaim(inviteKey, { fleet, incarnation: v.incarnation, invitePub: pub, device: keys.device, xpub: keys.xpub, role, at, label: role === "caller" ? label : null, key: keys.key });
      Object.assign(body, { held: { form: held.form, sig: held.sig, pop: held.pop } });
    }
    const posted = await ask(creds, "POST", path + "/claim", body);
    const j = posted.json ?? {};

    if (posted.status === 409) {
      // The chain moved under the claim, or the head did: sign again from what the gateway says now.
      if (j.code === "head-moved" || j.code === "chain-moved" || j.code === "ahead-of-head") continue;
      // The gateway's clock is behind the claim's date: dated from the clock it says, once.
      if (j.code === "claim-ahead" && typeof j.gatewayNow === "number" && !aheadRetried) {
        aheadRetried = true;
        gatewayClockUsed = j.gatewayNow;
        continue;
      }
      // This machine's own earlier claim (a retry after the answer was lost): the chain says so.
      if (j.code === "invite-used" && inChain && j.by === keys.device && keys.device !== null) {
        return finishChain(opts, { fleet, role, invitePub: pub, inviteKey, witness, again: true });
      }
    }
    if (posted.status >= 400) throw refusedMessage(posted, fleet, (d) => isOwnDevice(opts, d));

    if (inChain) {
      return finishChain(opts, { fleet, role, invitePub: pub, inviteKey, witness, signed: signed!, answer: j, chain: v });
    }
    return { mode: "held", status: "pending", role, fleet, incarnation: v.incarnation, invitePub: pub };
  }
  throw new CliError("the fleet kept moving while this claim was made: " + MAX_RESIGN + " attempts were refused for it", "Run the command again.");
}

/**
 * The same command run again by the device that used a held invite: the gateway gives it the chain behind the code (to anyone else the invite is
 * simply used), the chain is checked against the code's fingerprint as the first time, and what is left is to say where the claim stands: waiting for the
 * owner's machine, or the owner has admitted it and the device is a member (the roster it reads as one is checked by the caller, as after a first join).
 */
async function heldAgain(opts: ClaimOptions, answer: { incarnation?: unknown; entries?: unknown }, invitePub: string): Promise<ClaimOutcome> {
  const { creds, code } = opts;
  const fleet = code.fleet;
  let incarnation: string;
  try {
    const v = verifyChain(Array.isArray(answer.entries) ? answer.entries : [], { fleet, ownerFp: code.ownerFp });
    incarnation = v.incarnation;
  } catch (err) {
    if (err instanceof RosterError) throw new CliError("the roster the gateway shows for " + fleet + " is not the one this code is for: " + err.message, "Nothing was changed. If the code was mistyped, ask for it again; if not, do not trust this gateway with it.");
    throw err;
  }
  const me = await ask(creds, "GET", "/fleets/" + encodeURIComponent(fleet) + "/me");
  const member = me.status === 200 && me.json?.status === "member" ? me.json.member : undefined;
  if (member === undefined) return { mode: "held", status: "pending", role: "member", fleet, incarnation, invitePub, again: true };
  const role = member.role === "viewer" ? "viewer" : "member";
  return { mode: "held", status: "member", role, fleet, incarnation, invitePub, again: true };
}

/**
 * After a chain claim was answered: read the roster again and check that entry `n` is this machine's own claim. A member reads it as a member; a
 * caller is no member and cannot, so the chain it signed from, with its own claim added, is what it checks (the gateway's hash must be that one).
 */
async function finishChain(
  opts: ClaimOptions,
  f: { fleet: string; role: "member" | "viewer" | "caller"; invitePub: string; inviteKey: OwnerKey; witness?: string; signed?: SignedEntry; answer?: any; chain?: VerifiedRoster; again?: boolean },
): Promise<ClaimOutcome> {
  const { creds, code } = opts;
  const keys = opts.keysFor(f.role);
  let v: VerifiedRoster | undefined;
  const reread = await ask(creds, "GET", "/fleets/" + encodeURIComponent(f.fleet) + "/roster");
  if (reread.status === 200 && Array.isArray(reread.json?.entries)) {
    try {
      v = verifyChain(reread.json.entries, { fleet: f.fleet, ownerFp: code.ownerFp });
    } catch (err) {
      if (err instanceof RosterError) throw new CliError("the claim was taken, and the roster the gateway keeps now is not valid: " + err.message, "Do not trust this gateway with the fleet.");
      throw err;
    }
  } else if (f.signed && f.chain) {
    // A caller cannot read the roster: the chain it signed from, and its own claim, is what the gateway must have made of it.
    try {
      v = verifyChain([...f.chain.entries, f.signed], { fleet: f.fleet, ownerFp: code.ownerFp });
    } catch (err) {
      if (err instanceof RosterError) throw new CliError("the claim does not extend the roster it was made from: " + err.message);
      throw err;
    }
    if (typeof f.answer?.hash === "string" && f.answer.hash !== entryHash(f.signed)) {
      throw new CliError("the gateway answered the claim with another entry than the one this machine signed", "Do not trust this gateway with the fleet.");
    }
  }
  if (v === undefined) throw new CliError("the claim was taken, and the roster could not be read again to check it", "Run 'prime fleets roster show " + f.fleet + " --space <name>' to look.");
  let n: number;
  try {
    n = confirmOwnClaim(v, { invitePub: f.invitePub, device: keys.device });
  } catch (err) {
    if (err instanceof InviteError) {
      throw new CliError("this code was used by another machine: " + err.message, "Tell the operator: prime fleets remove " + f.fleet + " --member <device>");
    }
    throw err;
  }
  // M3 at once: the place the roster gives this device must hold the keys this machine claimed with (a claim for this device made with other keys is not this machine's).
  if (f.role !== "caller") {
    try {
      checkOwnKeys(v, keys.device!, { xpubs: keys.xpub !== null ? [keys.xpub] : [], spubs: [keys.key.publicKey] });
    } catch (err) {
      if (err instanceof RosterError) throw new CliError("the roster holds other keys than this machine's for its claim: " + err.message, "Do not trust this gateway with the fleet. Tell the operator.");
      throw err;
    }
  }
  // A member that came back to its own claim does not know which role the invite gave: the roster says.
  const role = f.again === true && f.role === "member" ? (v.tenures.find((t) => t.device === keys.device && t.until === null)?.role ?? f.role) : f.role;
  return { mode: "chain", status: "member", role: role === "owner" ? f.role : role, fleet: f.fleet, incarnation: v.incarnation, invitePub: f.invitePub, ...(f.witness ? { witness: f.witness } : {}), n, ...(f.again ? { again: true } : {}) };
}

/** The keys a space's key file holds, as a claim names them. */
export function memberClaimKeys(keyFile: string, device: string): ClaimKeys {
  const pair = loadOrCreateKeyPair(keyFile);
  const sign = loadOrCreateSignKey(keyFile);
  return { device, xpub: pair.publicKey, key: { publicKey: sign.publicKey, privateKeyPem: sign.privateKey } };
}

/** This machine's caller key, as a claim names it. */
export function callerClaimKeys(): ClaimKeys {
  const k = loadOrCreateCallerKey();
  return { device: null, xpub: null, key: ownerKeyFromPem(k.privateKey.export({ format: "pem", type: "pkcs8" }).toString()) };
}

/**
 * What a machine that joined records of the fleet, once it is a member (or a caller): the owner key from the code is what it believes, the
 * incarnation is the genesis's, the witness is the one the invite named, and replies of the fleet are checked against the owner. A new membership
 * starts knowing nothing of the fleet (what an earlier one left beside the key is not this fleet's). Call it after the claim is in the roster.
 */
export function recordJoin(
  keyFile: string | undefined,
  creds: FleetCredentials,
  code: InviteCode,
  out: Pick<ClaimOutcome, "incarnation" | "witness" | "again">,
  /** `space`: the name to give in a command; `say`: where a line goes. */
  opts: { space?: string; say?: (text: string) => void } = {},
): void {
  if (keyFile !== undefined) {
    if (out.again !== true) {
      FleetTrust.forget(keyFile);
    } else {
      // A claim that was made before (the same command run again) is a membership that already knows things of the fleet, and they stay: the owner key
      // pinned, the roster head, what snapshots were taken in. What an earlier fleet of this name left is not that, and is never kept or replaced without a word.
      const had = FleetTrust.beside(keyFile);
      if (had.ownerFp !== undefined && had.ownerFp !== normalizeFingerprint(code.ownerFp)) {
        throw new CliError(
          "this machine pinned the owner key " + had.ownerFp + " for the fleet " + code.fleet + ", and this code names the owner key " + normalizeFingerprint(code.ownerFp) + ": nothing was changed",
          "If " + normalizeFingerprint(code.ownerFp) + " is the operator's key (ask them), replace the pin and run the join again: prime fleets trust pin " + code.fleet + " --space " + (opts.space ?? "<name>") + " --owner " + normalizeFingerprint(code.ownerFp),
        );
      }
      if (had.incarnation !== undefined && out.incarnation !== undefined && had.incarnation !== out.incarnation) {
        // Same owner key, another fleet of this name: the head, the seals and the incarnation it kept are that fleet's. The roster read now is this one's.
        FleetTrust.forget(keyFile);
        opts.say?.("this machine had kept things of an earlier fleet named " + code.fleet + " (another incarnation of it, under the same owner key); they are dropped, and this fleet's are learnt from its roster");
      }
    }
    FleetTrust.pinOwner(keyFile, code.ownerFp);
    FleetTrust.pinAtJoin(keyFile, out.incarnation);
    // The first checkpoint, with the proof that this machine was invited, goes out with its first take-in (the agent does it), so only the address is kept here.
    const url = out.witness !== undefined ? normalizeWitnessUrl(out.witness) : undefined;
    if (url !== undefined) updateWitnessState(keyFile, (s) => void (s.url = url));
  }
  pinFleetOwner(creds.gateway, code.fleet, code.ownerFp);
}

/**
 * Once a member is in the roster: read it as the member does (pinned, with its own keys checked), so that the head it saw is the one it joined at.
 * Nothing it says is believed beyond that; a refusal is reported, not hidden.
 */
export async function noteRosterHead(keyFile: string, creds: FleetCredentials, fleet: string): Promise<void> {
  const pair = loadOrCreateKeyPair(keyFile);
  try {
    await FleetTrust.beside(keyFile).verifiedRoster(creds, fleet, ownKeysOf(pair));
  } catch (err) {
    // A roster that names other keys for this device, or that this member does not accept, ends the join: the space is not taken in. Anything else (the gateway not answering) is the caller's to report.
    if (err instanceof RosterError || err instanceof RosterRefusedError) {
      throw new CliError("this machine was admitted, and the roster it reads as a member is not one it can use: " + err.message, "Do not use this fleet from this machine. Tell the operator: the roster gives this device's place to other keys, or is not the owner's.");
    }
    throw err;
  }
}

// ---- the code on the command line --------------------------------------------------------------------

/** A code as given: of the new form (all a machine needs), or the old one (the gateway's own, which waits for an approval). */
export type GivenCode = { kind: "pf1"; code: InviteCode } | { kind: "legacy"; code: string; ownerFp?: string };

/** Whether text is a code of the new form (whatever else is wrong with it). */
export const isNewCode = (text: string): boolean => text.trim().startsWith("pf1.");

/**
 * The code a command was given: `--code <code>`, or `--code -` (and, where `promptWhenAbsent`, no `--code` at a terminal) to read it at a prompt that does not echo,
 * so that the secret in it stays out of the shell's history and of `ps`. undefined when there is none.
 */
export async function readCodeArg(parsed: ParsedArgs, opts: { promptWhenAbsent?: boolean } = {}): Promise<GivenCode | undefined> {
  let given = str(parsed, "code");
  if (given === "-" || (given === undefined && opts.promptWhenAbsent === true && prompts().interactive())) given = await prompts().secret("invite code: ");
  if (given === undefined) return undefined;
  if (given.trim() === "") throw new UsageError("no code was given", "Run 'prime fleets invite <fleet>' on the operator's machine and paste the code it prints.");
  try {
    if (isNewCode(given)) return { kind: "pf1", code: parseInviteCodeV1(given) };
    const legacy = parseInviteCode(given);
    return { kind: "legacy", code: legacy.code, ...(legacy.ownerFp !== undefined ? { ownerFp: legacy.ownerFp } : {}) };
  } catch (err) {
    if (err instanceof InviteError || err instanceof RosterError) throw new UsageError(err.message, "Pass the code as 'prime fleets invite' printed it.");
    throw err;
  }
}

/** What a device that is registered for this code shows the gateway: the invite key's signature, not the code. */
export function registrationFor(code: InviteCode, now: number = Date.now()): FleetRegistration {
  const key = deriveInviteKey(code);
  return { id: code.fleet, invite: key.publicKey, proof: signRegisterProof(key, code.fleet, now), ts: now };
}
