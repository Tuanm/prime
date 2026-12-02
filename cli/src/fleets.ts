// `prime fleets ...` - fleet membership.
//
// A fleet is a named group of devices that hold the same work. Exactly one is
// the primary and may write; the others mirror it.
//
// Membership has two steps on purpose. The operator mints an invite; the
// device presents it and waits for approval. The device that creates a fleet
// is its owner.
//
// Credentials, highest priority first:
//   1. --gateway / --operator-token (operator) and --device / --token (member)
//   2. the config file's defaults (`fleet_operator_token`) and device entries
//   3. PRIME_GATEWAY_URL / PRIME_FLEET_OPERATOR_TOKEN / PRIME_DEVICE_TOKEN
//
// The operator's credential is the gateway's FLEET_OPERATOR_TOKEN. It is not the gateway token: that one
// is what every machine and client of the gateway holds, and it does not run fleets.

import { createHash } from "node:crypto";
import { bool, num, str, strList } from "./args.ts";
import { loadConfig, updateConfig, type Config, type SpaceEntry } from "./config.ts";
import type { Ctx } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { bold, dim, green, printJson, red, table, yellow } from "./output.ts";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadOrCreateKeyPair, loadOrCreateSignKey, manifestIdOf, mapLimit, previousKeyPair, pull, publish, rosterOf, rotateKeyPair, withChain, type MemberPaths, type Position, type SinceWhole } from "./fleet-agent.ts";
import { positions } from "./fleet-replica.ts";
import { keyFingerprintOf, keyIdOf as sealingKeyIdOf, openSnapshotMeta, type PushLedgerState } from "./fleet-crypto.ts";
import { actorFrom, type SnapshotActor } from "./fleet-actor.ts";
import { deviceIsStale, fleetStanding, forgetDeletedFleet, markDeviceStale, recheckStaleDevice } from "./fleet-identity.ts";
import { FleetTrust, metaBindingOf } from "./fleet-trust.ts";
import { lookAtWitness, normalizeWitnessUrl, readWitnessState, updateWitnessState, witnessUrlOf } from "./fleet-witness.ts";
import {
  InviteError,
  checkHeldClaim,
  codeFingerprint,
  deriveInviteKey,
  formatInviteCode,
  newSecret,
  positionAfter,
  signHeldInvite,
  signInvite,
  signUninvite,
  verifyHeldClaim,
  type HeldClaim,
  type InviteCode,
} from "./fleet-invite.ts";
import { heldOpen, readInvites, recordInvite, updateInvite, type InviteMode, type InviteRecord } from "./fleet-invite-store.ts";
import {
  RosterError,
  checkSigned,
  createOwnerKeyFile,
  entryHash,
  fleetKeyOf,
  inviteWithOwner,
  isFingerprint,
  normalizeFingerprint,
  liveMembers,
  makeEntry,
  mayPublishAt,
  ownerFingerprint,
  parseInviteCode,
  readOwnerKey,
  signEntry,
  verifyChain,
  type OwnerKey,
  type RosterEntry,
  type SignedEntry,
  type VerifiedRoster,
} from "./fleet-roster.ts";
import { preserveLocalChange, snapshot, withApplyLock } from "./fleet-sync.ts";
import { capsBody, fetchIndex, fetchManifest, fetchMemberKeys, fetchRole, fetchRoster, plainText, reportApplied, type FleetCredentials } from "./fleet-transport.ts";
import { writeFileAtomic } from "./atomic-write.ts";
import { keyIdOf, loadOrCreateCallerKey, parsePublicKey, setCallerKeyAside } from "./caller-key.ts";
import { withDirLockSync, type HeldLock } from "./dir-lock.ts";
import { fleetAgentServiceStatus } from "./fleet-service.ts";
import { enrolFleetSpace, readyFleetMachine } from "./spaces.ts";
import { readRosterRefusal, refusalLines } from "./fleet-refusal.ts";
import { blockedStatusLines, headroomStatusLines, keptStatusLines, readPublishNotes, recordKept, type PublishNotes } from "./fleet-publish-notes.ts";
import { pushBlockHint, readPushBlock } from "./fleet-push-block.ts";
import { clearHeldPush } from "./fleet-push-resolve.ts";
import type { LinkDown } from "./space-link.ts";
import { ensureFleetAgent, fleetAgentStatus, installFleetAgent, linkDownText, liveLinksDown, publishNotesOfSpaces, resetAgentSettings, rosterRefusals, stopFleetAgentManaged, uninstallFleetAgent } from "./fleet-daemon.ts";
import { DEFAULT_GATEWAY, ENV, fleetCallExample, normalizeGateway } from "./target.ts";
import { pinFleetOwner, pinnedFleetOwner, pinnedFleetsOf, unpinFleetOwner } from "./fleet-reply-trust.ts";
import { accessToken, defaultAccessRunner, type AccessRunner } from "./access-login.ts";
import { prompts } from "./prompt.ts";
import { callerClaimKeys, claimInvite, memberClaimKeys, noteRosterHead, readCodeArg, recordJoin, registrationFor } from "./fleet-claim.ts";
import { registerAnonymous, rememberAnonymous } from "./connect.ts";
import { WITNESS_ADMIN_TOKEN_ENV, ownerLabel, registerWitnessOwner, witnessAdminTokenFile } from "./fleet-witness-admin.ts";

/** How the Access token is fetched; tests replace it. */
let accessRunner: AccessRunner = defaultAccessRunner;
export function useAccessRunner(run: AccessRunner | undefined): void {
  accessRunner = run ?? defaultAccessRunner;
}

import { readAllow, secretGateMode, writeAllow } from "./fleet-secrets.ts";
import { leaseLines, readLeaseView } from "./fleet-lease-view.ts";
import { signRevokeDevice } from "./fleet-invite.ts";

const FLEET_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface FleetTarget {
  gateway: string;
  /** The gateway's fleet operator credential; absent for member-only calls. */
  operatorToken?: string;
  /** Device id this call speaks as. */
  device?: string;
  /** Device token this call speaks as. */
  deviceToken?: string;
  timeoutMs: number;
  /** Speak as the person Cloudflare Access knows (`--sso`): the call carries their Access token, not the operator token. */
  sso?: boolean;
}

export interface FleetTargetFlags {
  gateway?: string;
  operatorToken?: string;
  device?: string;
  token?: string;
  timeout?: number;
}

/**
 * Decide which gateway and credentials a fleet command talks to.
 *
 * Pure, so the precedence is unit-tested without a config file on disk.
 * A space may supply the device credentials, which is how a space that was
 * created for a fleet talks to the gateway without extra flags.
 */
export function resolveFleetTarget(
  config: Config,
  flags: FleetTargetFlags,
  spaceName?: string,
  env: Record<string, string | undefined> = process.env,
): FleetTarget {
  const space = spaceName ? config.spaces[spaceName] : undefined;
  const device = flags.device ?? space?.gateway_device ?? space?.id ?? Object.keys(config.devices)[0];
  // The credential of the device that was picked, so a command that named no
  // space still has something to speak with.
  const deviceToken = flags.token ?? space?.remote_token ?? space?.token ?? (device ? config.devices[device]?.token : undefined);
  const gateway = normalizeGateway(flags.gateway ?? space?.gateway ?? config.defaults.gateway ?? env[ENV.gateway] ?? DEFAULT_GATEWAY);
  // The operator's credential from the environment or the config goes to the gateway that is configured as this
  // machine's own, and to no other: a space may point at another one, and that gateway is not owed it. One passed
  // on the command line goes where the command goes.
  const ownGateway = normalizeGateway(config.defaults.gateway ?? env[ENV.gateway] ?? DEFAULT_GATEWAY);
  const operatorToken = flags.operatorToken ?? (gateway === ownGateway ? env[ENV.fleetOperatorToken] ?? config.defaults.fleet_operator_token : undefined);
  const timeoutMs = flags.timeout ?? config.defaults.timeout_ms ?? 300_000;
  return { gateway, operatorToken, device, deviceToken, timeoutMs };
}

export interface FleetMember {
  deviceId: string;
  role: "owner" | "member" | "viewer";
  addedAt: number;
  addedBy?: string;
  /** The key snapshots are sealed for, as the member offered it. */
  pubkey?: string;
}

/**
 * The roster as `prime fleets members` prints it. The KEY column is a fingerprint of the member's
 * public key: a gateway that swaps a member's key for its own keeps the device and changes only
 * this, so it is the one place the swap shows. Compare it with what the member itself reports
 * (`prime fleets members` on that device) by another way than through the gateway.
 */
export function memberRows(members: FleetMember[]): string[][] {
  return members.map((m) => [m.deviceId, m.role, m.pubkey ? keyFingerprintOf(m.pubkey) : "-", new Date(m.addedAt).toISOString()]);
}

export interface FleetInvite {
  code: string;
  expiresAt: number;
  autoApprove?: boolean;
}

export interface FleetBootstrap {
  role: "primary" | "replica";
  epoch: number;
  reason?: string;
  head?: { seq: number; manifestKey: string; manifestHash: string; epoch: number };
}

async function call(
  target: FleetTarget,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  // With --sso the call is the person's: their Access token says who, and the shared operator token is left out.
  if (target.sso) headers["cf-access-token"] = await accessToken(target.gateway, accessRunner);
  else if (target.operatorToken) headers["authorization"] = "Bearer " + target.operatorToken;
  if (target.device) headers["x-prime-device"] = target.device;
  if (target.deviceToken) headers["x-device-token"] = target.deviceToken;
  if (body !== undefined) headers["content-type"] = "application/json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), target.timeoutMs);
  try {
    const res = await fetch(target.gateway + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = { error: text.slice(0, 200) };
    }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function requireFleetId(raw: string): string {
  if (!FLEET_ID_RE.test(raw)) {
    throw new UsageError(
      "invalid fleet id \"" + raw + "\"",
      "A fleet id is 1 to 32 characters: lower-case letters, digits and dashes, starting with a letter or a digit.",
    );
  }
  return raw;
}

function failOn(status: number, json: any, what: string): void {
  if (status < 400) return;
  const message = typeof json?.error === "string" ? json.error : "request failed";
  throw new CliError(what + ": " + message, typeof json?.hint === "string" ? json.hint : undefined);
}

/** The commands whose `--operator-token <value>` was said to be deprecated already (once for each). */
const warnedOperatorToken = new WeakSet<object>();
/** The commands whose operator token was read from stdin (`--operator-token -`): that form is the safe one, and is not warned of. */
const tokenFromStdin = new WeakSet<object>();

/**
 * Read what must be read before a command runs: `--operator-token -` takes the token from the first line of stdin, so that it stays out of the shell's history and
 * of `ps`. The commands of `prime fleets` call it first; it changes the flag in place.
 */
export async function prepareFleetCredentials(ctx: Ctx): Promise<void> {
  if (str(ctx.parsed, "operator-token") !== "-") return;
  const line = ((await prompts().stdin()).split(/\r?\n/)[0] ?? "").trim();
  if (line === "") throw new UsageError("--operator-token - read nothing from stdin", "Pipe the token in: echo \"$TOKEN\" | prime fleets ... --operator-token -");
  ctx.parsed.flags.set("operator-token", line);
  tokenFromStdin.add(ctx.parsed);
}

/** A token on the command line is in the shell's history and in `ps`: said once, and it will be removed. */
function warnDeprecatedOperatorToken(ctx: Ctx): void {
  if (str(ctx.parsed, "operator-token") === undefined || tokenFromStdin.has(ctx.parsed) || warnedOperatorToken.has(ctx.parsed)) return;
  warnedOperatorToken.add(ctx.parsed);
  ctx.note(
    yellow("--operator-token <value> is deprecated: a token on the command line stays in the shell's history and is shown by ps, and it will be removed.") +
      dim(" Use --sso (the default at a terminal), PRIME_FLEET_OPERATOR_TOKEN, or --operator-token - to read it from stdin."),
  );
}

/**
 * The credential of a command that is the operator's (it makes a fleet, signs its genesis, opens a roll-call): the person's own, through
 * Cloudflare Access, when a person is at a terminal (`--no-sso` or `--operator-token` ask for the token instead), and the token of the environment
 * when nobody is (a script, a service). The device the call names (for the fleet's owner device) is whatever device this machine has, as for any command.
 */
function operatorTarget(ctx: Ctx, spaceName?: string): FleetTarget {
  const noSso = bool(ctx.parsed, "no-sso");
  const asked = bool(ctx.parsed, "sso") || process.env.PRIME_FLEET_SSO === "1";
  if (noSso && bool(ctx.parsed, "sso")) throw new UsageError("--sso and --no-sso ask for different things");
  if (!noSso && str(ctx.parsed, "operator-token") === undefined && (asked || prompts().interactive())) {
    const base = resolveFleetTarget(
      ctx.config,
      { gateway: str(ctx.parsed, "gateway"), device: str(ctx.parsed, "device"), token: str(ctx.parsed, "token"), timeout: ctx.parsed.flags.has("timeout") ? Number(ctx.parsed.flags.get("timeout")) : undefined },
      spaceName,
    );
    return { ...base, operatorToken: undefined, sso: true };
  }
  const t = target(ctx, spaceName);
  if (!t.sso && !t.operatorToken) {
    throw new CliError(
      "this is the operator's: it needs the operator's credential, and there is none",
      "Run it at a terminal to sign in (--sso), or set PRIME_FLEET_OPERATOR_TOKEN (or pipe the token: --operator-token -).",
    );
  }
  return t;
}

function target(ctx: Ctx, spaceName?: string): FleetTarget {
  warnDeprecatedOperatorToken(ctx);
  const t = resolveFleetTarget(
    ctx.config,
    {
      gateway: str(ctx.parsed, "gateway"),
      operatorToken: str(ctx.parsed, "operator-token"),
      device: str(ctx.parsed, "device"),
      token: str(ctx.parsed, "token"),
      timeout: ctx.parsed.flags.has("timeout") ? Number(ctx.parsed.flags.get("timeout")) : undefined,
    },
    spaceName,
  );
  const sso = bool(ctx.parsed, "sso") || process.env.PRIME_FLEET_SSO === "1";
  if (sso) return { ...t, sso: true };
  // A fleet command speaks for a device. Without its credential the gateway
  // cannot tell who is asking, and the answer would be a bare
  // "unauthorized" that says nothing about what to do.
  if (!t.operatorToken && !t.deviceToken) {
    throw new CliError(
      "no credential to speak with",
      "Name the device this command is about: --space <name>, or --device <id> --token <token>. The operator's own credential is the gateway's FLEET_OPERATOR_TOKEN: --operator-token, or PRIME_FLEET_OPERATOR_TOKEN.",
    );
  }
  return t;
}

/** The space a device is the identity of, if it is one. */
function spaceOfDevice(config: Config, deviceId: string): string | undefined {
  for (const [id, entry] of Object.entries(config.devices)) {
    if (id === deviceId && entry.space) return entry.space;
  }
  for (const [name, space] of Object.entries(config.spaces)) {
    if (space.gateway_device === deviceId) return name;
  }
  return undefined;
}

function spaceArg(ctx: Ctx): string | undefined {
  return str(ctx.parsed, "space");
}

/**
 * The fleets this machine knows, and what the gateway says about them.
 *
 * Every other fleet command speaks about one fleet; this one answers the
 * question they all leave open: which fleets are there? It reads them from
 * the configuration - the spaces that are in one - and asks the gateway for
 * the standing of each.
 */
export async function fleetsList(ctx: Ctx): Promise<void> {
  // Which spaces of this machine are in which fleet.
  const local = new Map<string, string[]>();
  for (const [name, space] of Object.entries(ctx.config.spaces)) {
    if (!space.fleet) continue;
    const spaces = local.get(space.fleet) ?? [];
    spaces.push(name);
    local.set(space.fleet, spaces);
  }
  const t = target(ctx, spaceArg(ctx));

  // The operator sees every fleet on the gateway, not only the ones this
  // machine has a space in.
  const remote = new Set<string>();
  if (t.operatorToken) {
    const listed = await call(t, "GET", "/fleets", undefined);
    if (listed.status === 200) {
      for (const id of (listed.json?.fleets ?? []) as string[]) remote.add(id);
    }
  }

  const ids = [...new Set([...local.keys(), ...remote])].sort();
  if (ids.length === 0) {
    ctx.out(dim("no fleets here"));
    ctx.out(dim("a space joins one with 'prime spaces create --fleet <fleet> --code <code>'"));
    return;
  }

  const rows: string[][] = [];
  for (const fleet of ids) {
    const spaces = local.get(fleet) ?? [];
    const member = spaces.find((name) => ctx.config.spaces[name]?.gateway_device && ctx.config.spaces[name]?.remote_token);
    // Without a space of this machine in the fleet there is nothing to ask
    // with, so the answer stays unknown.
    let standing = "-";
    let members = "-";
    if (member) {
      const space = ctx.config.spaces[member]!;
      // This machine's own space speaks for the fleet: it is a member.
      const as: FleetTarget = {
        gateway: t.gateway,
        ...(t.operatorToken ? { operatorToken: t.operatorToken } : {}),
        device: space.gateway_device!,
        deviceToken: space.remote_token!,
        timeoutMs: t.timeoutMs,
      };
      const me = await call(as, "GET", "/fleets/" + encodeURIComponent(fleet) + "/me", undefined);
      standing = me.json?.status ?? String(me.status);
      // This space's own role in the fleet, not the fleet's owner.
      if (me.json?.member?.role === "owner") standing += " (owner)";
      const roster = await call(as, "GET", "/fleets/" + encodeURIComponent(fleet) + "/members", undefined);
      if (roster.status === 200) members = String((roster.json?.members ?? []).length);
    }
    rows.push([fleet, spaces.length > 0 ? spaces.join(", ") : "-", standing, members]);
  }

  if (ctx.json) {
    printJson({ fleets: ids.map((id) => ({ fleet: id, spaces: local.get(id) ?? [], remote: remote.has(id) })) });
    return;
  }
  ctx.out(table(["FLEET", "SPACES HERE", "THIS DEVICE", "MEMBERS"], rows));
  if (local.size === 0) ctx.out(dim("this machine has no space in a fleet"));
}

/** The label of this machine's caller key in a roster it is listed in: `operator@<host>`. */
function hostCallerLabel(): string {
  return ("operator@" + hostname().split(".")[0]).slice(0, 100);
}

/**
 * Put this machine's caller key into the roster, so that it may call the fleet (`prime tools call fleet:<fleet>.<tool>`), unless it is there. The owner key signs it;
 * returns where the chain ends now.
 */
async function ensureHostCaller(t: FleetTarget, fleetId: string, owner: OwnerKey, v: { head: { n: number; hash: string }; incarnation: string; callers: Array<{ spub: string }> }): Promise<{ head: { n: number; hash: string }; added: boolean }> {
  const spub = loadOrCreateCallerKey().publicKey.toString("base64url");
  if (v.callers.some((c) => c.spub === spub)) return { head: v.head, added: false };
  const done = await appendEntry(t, fleetId, owner, v.head, v.incarnation, { op: "caller", spub, extra: hostCallerLabel() });
  return { head: { n: done.n, hash: done.hash }, added: true };
}

/** Tell the witness about this owner key, if a witness is named; says what became of it (a fleet is never stopped by it). */
async function registerOwnerAtWitness(ctx: Ctx, fleetId: string, owner: OwnerKey): Promise<{ witness?: string; status: "registered" | "no-token" | "failed" | "no-witness"; error?: string }> {
  const witness = witnessUrl(ctx);
  if (!witness) return { status: "no-witness" };
  const done = await registerWitnessOwner(witness, owner.publicKey, ownerLabel(fleetId));
  return { witness, status: done.status, ...(done.status === "failed" ? { error: done.error } : {}) };
}

function sayWitnessOwner(ctx: Ctx, fleetId: string, r: Awaited<ReturnType<typeof registerOwnerAtWitness>>): void {
  if (r.status === "registered") ctx.out(green("registered the owner key at the witness") + dim("  " + r.witness));
  else if (r.status === "no-token")
    ctx.out(yellow("the owner key is not registered at the witness: this machine has no admin token") + dim("  (put it in " + witnessAdminTokenFile() + " or " + WITNESS_ADMIN_TOKEN_ENV + ", then: prime fleets roster witness " + fleetId + " --register-owner --witness " + r.witness + ")"));
  else if (r.status === "failed") ctx.out(yellow("the owner key was not registered at the witness (" + r.error + ")") + dim("  retry: prime fleets roster witness " + fleetId + " --register-owner --witness " + r.witness));
}

/**
 * `prime fleets create <fleet>`: a fleet that is signed from the start. The operator's credential makes the fleet and sends its genesis, which names the owner
 * key this machine makes (kept at ~/.prime/fleet-owner/, never replaced); this machine's caller key goes into the roster, the owner is pinned for
 * replies, and the owner key is registered at the witness when there is one and this machine holds its admin token. The device named in the call is the
 * fleet's owner device. A create that stopped after the fleet was made (an empty fleet, no roster) is picked up where it stopped by the same command.
 */
export async function fleetsCreate(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = operatorTarget(ctx, spaceArg(ctx));
  const file = ownerKeyPath(ctx, fleetId, t.gateway);
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId), {});
  if (res.status === 403) {
    throw new CliError(
      "only the operator may create a fleet",
      "Sign in as the operator (--sso, the default at a terminal) or set PRIME_FLEET_OPERATOR_TOKEN.",
    );
  }
  let resumed = false;
  if (res.status === 409 && /already exists/i.test(String(res.json?.error ?? ""))) resumed = true;
  else failOn(res.status, res.json, "could not create the fleet");

  const state = await getRosterState(t, fleetId);
  let owner: OwnerKey | undefined = existsSync(file) ? readOwnerKey(file) : undefined;
  let head: { n: number; hash: string } | null = null;
  let verified: VerifiedRoster | undefined;
  if (resumed) {
    if (state.entries.length > 0) {
      if (!owner) throw new CliError("the fleet " + fleetId + " exists and its roster is signed by another key", "Its owner key is not on this machine (" + file + "). Use the machine that holds it, or --owner-key <file>.");
      verified = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
    } else {
      const members = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/members");
      failOn(members.status, members.json, "could not read the members");
      if (((members.json?.members ?? []) as unknown[]).length > 0) {
        throw new CliError("the fleet " + fleetId + " exists and has members", "Sign its roster with 'prime fleets secure " + fleetId + "'.");
      }
    }
  }
  if (verified === undefined) {
    let incarnation = state.incarnation;
    if (incarnation === undefined) throw new CliError("the gateway does not say which fleet of this name this is: deploy a gateway that has a signed roster first");
    owner ??= createOwnerKeyFile(file);
    let g = await appendEntry(t, fleetId, owner, null, incarnation, { op: "genesis", seqAt: 0, extra: owner.publicKey });
    // "Taken" is the gateway's word; the roster is read back, and a genesis it does not show is posted once more (nothing was kept, so a new one is the same act).
    if (!(await rosterHolds(t, fleetId, { n: g.n, hash: g.hash }))) {
      const again = await getRosterState(t, fleetId);
      incarnation = again.incarnation ?? incarnation;
      g = await appendEntry(t, fleetId, owner, null, incarnation, { op: "genesis", seqAt: 0, extra: owner.publicKey });
      if (!(await rosterHolds(t, fleetId, { n: g.n, hash: g.hash }))) throw rosterNotKept(fleetId, g.n, file);
    }
    head = { n: g.n, hash: g.hash };
    verified = { head, incarnation, callers: [] } as unknown as VerifiedRoster;
  }
  let callerAdded = false;
  if (!bool(ctx.parsed, "no-caller")) {
    const done = await ensureHostCaller(t, fleetId, owner!, verified);
    head = done.head;
    callerAdded = done.added;
  }
  // The fleet is "created" only once the roster that was signed is the one the gateway keeps: read back, entry for entry up to the head.
  if (head !== null && !(await rosterHolds(t, fleetId, head))) throw rosterNotKept(fleetId, head.n, file);
  const fp = ownerFingerprint(owner!.publicKey);
  pinFleetOwner(t.gateway, fleetId, fp);
  const witness = await registerOwnerAtWitness(ctx, fleetId, owner!);
  if (ctx.json) {
    printJson({ fleet: fleetId, ownerFingerprint: fp, ownerKey: file, ownerDevice: t.device ?? null, resumed, caller: callerAdded, witness: witness.status });
    return;
  }
  ctx.out(green(resumed ? "went on with fleet " : "created fleet ") + bold(fleetId) + dim("  signed from the start"));
  ctx.out("owner key " + bold(fp) + dim("  kept at " + file + " (it is the fleet's authority: back it up, and never share it)"));
  ctx.out(t.device ? "owner device " + bold(t.device) : yellow("no owner device") + dim(": this machine has no device the gateway knows yet; name one later with --device <id>"));
  if (callerAdded) ctx.out(green("this machine may call the fleet") + dim("  (caller " + hostCallerLabel() + "; replies are checked against the owner)"));
  sayWitnessOwner(ctx, fleetId, witness);
  ctx.out(dim("this machine joins with: prime spaces create --name <name> --fleet " + fleetId + "      another one: prime fleets invite " + fleetId));
}

function rosterNotKept(fleetId: string, n: number, ownerKeyFile: string): CliError {
  return new CliError(
    "the gateway said it took the roster of " + fleetId + " but does not keep it (read back: it shows no signed roster up to entry " + n + ")",
    "Nothing is lost: the owner key is kept at " + ownerKeyFile + ". Run the same command again (it picks the fleet up where it stopped); if it happens again, tell the operator of the gateway.",
  );
}

/** Whether the gateway's roster of a fleet is signed and holds the entry `head` names at its place (the chain up to it is the one signed here). */
async function rosterHolds(t: FleetTarget, fleetId: string, head: { n: number; hash: string }): Promise<boolean> {
  const back = await getRosterState(t, fleetId);
  const there = back.entries[head.n];
  return back.mode === "signed" && back.entries.length > head.n && there !== undefined && entryHash(there) === head.hash;
}

/**
 * Clear away a fleet that nobody can reach.
 *
 * A fleet whose members are all gone - the gateway does not know any of
 * them any more - cannot be run and cannot be left. Any proven device may
 * clear it away.
 */
export async function fleetsReap(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/reap", {});
  failOn(res.status, res.json, "could not clear the fleet away");
  if (ctx.json) {
    printJson({ fleet: fleetId, gone: true, members: res.json.members ?? 0 });
    return;
  }
  ctx.out(green("cleared away ") + " " + bold(fleetId) + dim(" (" + (res.json.members ?? 0) + " members, all gone)"));
}

/**
 * A lease as a person writes it: `90s`, `2m`, `1500ms`, or a bare number of seconds; `default` for none (the gateway's
 * own, null on the wire). Anything else is refused here, so that "90" is never taken for milliseconds.
 */
export function parseLease(text: string): number | null {
  const t = text.trim().toLowerCase();
  if (t === "default") return null;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(t);
  if (!m) throw new UsageError("not a time: \"" + text + "\"", "Write it as 90s, 2m, 90000ms or a number of seconds, or \"default\".");
  const n = Number(m[1]);
  const ms = Math.round(m[2] === "ms" ? n : m[2] === "m" ? n * 60_000 : n * 1000);
  if (!Number.isFinite(ms) || ms <= 0) throw new UsageError("not a time: \"" + text + "\"", "A lease is longer than nothing.");
  return ms;
}

/**
 * `prime fleets set <fleet-id> --lease 90s`: how long a place in the fleet lasts. The operator's (or the fleet owner's)
 * to say, within the gateway's bounds; every member takes the new length at once, and renews at a third of it. A longer
 * lease costs the fleet fewer renewals and takes longer to hand over when the primary is gone.
 */
export async function fleetsSet(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const asked = str(ctx.parsed, "lease");
  if (asked === undefined) throw new UsageError("nothing to set", "What can be set: --lease <time>  (30s to 180s, or \"default\").");
  const leaseMs = parseLease(asked);
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/meta", { leaseMs });
  failOn(res.status, res.json, "could not set the lease");
  const now = typeof res.json?.leaseMs === "number" ? res.json.leaseMs : leaseMs;
  if (ctx.json) {
    printJson({ fleet: fleetId, leaseMs: now });
    return;
  }
  ctx.out(green("the lease of ") + bold(fleetId) + green(" is " + (now === null ? "the gateway's own" : now / 1000 + " s")) + (typeof now === "number" ? dim("  (the primary renews every " + Math.round(now / 3000) + " s)") : ""));
}

// ---- invites of the owner key (see fleet-invite.ts, and docs/fleets.md, "Joining") ---------------------------------------------------

const DEFAULT_INVITE_TTL_MS = 600_000;
/** The origin of a witness as an invite may name it: https, a host, a port; the owner signs it, and the joiner posts its checkpoints there. */
const WITNESS_ORIGIN_RE = /^https:\/\/[A-Za-z0-9.-]{1,200}(?::\d{1,5})?$/;
const BUDGET_WARN = 0.8;
/** How soon after an invite ends the owner's machine still signs its claim without asking (the owner's clock, H3). */
const HELD_SIGN_GRACE_MS = 60_000;

/** How the commands that wait look for a claim: tests make it short. */
export const claimWait = { pollMs: 2000 };

function inviteRole(ctx: Ctx): "member" | "viewer" | "caller" {
  const caller = bool(ctx.parsed, "caller");
  const asked = askedRole(ctx.parsed);
  if (caller && asked !== undefined) throw new UsageError("--caller and --" + (bool(ctx.parsed, "viewer") ? "viewer" : "role") + " ask for different things", "A caller key calls the fleet's tools; it is no member and holds no work.");
  return caller ? "caller" : (asked ?? "member");
}

/**
 * `--ttl`: `90s`, `10m` or `600000ms`; a bare number is seconds. `bare` says it had no unit: an invite of the old kind took milliseconds there, so a bare number
 * is refused for it (a script written for that would otherwise ask for days).
 */
function inviteTtl(ctx: Ctx): { ms: number; bare: boolean } | undefined {
  if (!ctx.parsed.flags.has("ttl")) return undefined;
  const raw = String(ctx.parsed.flags.get("ttl")).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(raw);
  const ms = m ? Math.round(m[2] === "ms" ? Number(m[1]) : m[2] === "m" ? Number(m[1]) * 60_000 : Number(m[1]) * 1000) : NaN;
  if (!m || !Number.isFinite(ms) || ms < 1000 || ms > 3_600_000) {
    throw new UsageError("--ttl is a time from 1s to 1h: " + JSON.stringify(raw) + " is not", "Write it as 90s, 10m or 600000ms; a number alone is seconds (it was milliseconds for an invite of the old kind). An invite is short-lived; make another when it has ended.");
  }
  return { ms, bare: m[2] === undefined };
}

/** The reason the gateway gave for not taking invites that are entries of the roster, in words. */
function whyNotChain(advice: InviteAdvice): string {
  if (advice.reason === "flag-off") return "the gateway has them off";
  if (advice.reason === "members-lack-cap") return "members that lack the cap" + (advice.members && advice.members.length > 0 ? ": " + advice.members.join(", ") : advice.count ? " (" + advice.count + ")" : "");
  return advice.reason ?? "not taken";
}

const heldLine = (reason: string, fleetId: string): string =>
  "auto invites are not available here (" + reason + "): this invite is held; this command waits and admits the claim (Ctrl-C: prime fleets approve " + fleetId + " later)";

interface MadeInvite {
  code: string;
  invitePub: string;
  expMs: number;
  mode: InviteMode;
  /** The chain entry that holds it (chain mode). */
  n?: number;
}

/**
 * `prime fleets invite <fleet>`: the owner key signs an invite, and the code that comes of it is all a machine needs to join.
 *
 * The way it is made is chosen before anything is signed, from what the gateway says (`invites` in its roster answer): when the roster takes invites that
 * are entries of it, the invite is one and a claim admits the machine with nobody online (chain). Otherwise, or with `--approve`, it is a held
 * invite: it is kept at the gateway in a form of its own that is never an entry, the claim waits there, and this machine signs an ordinary `add` for it,
 * at once (held-auto, when it was a fallback) or after a yes to each claim (held-approve). A chain post the gateway refuses after all (the flag,
 * or a member that lacks the cap) makes a new code for a held invite: the secret of the refused one was never shown.
 */
export async function fleetsInvite(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  if (bool(ctx.parsed, "list")) return invitesList(ctx, fleetId);
  const approve = bool(ctx.parsed, "approve");
  if (approve && bool(ctx.parsed, "yes")) {
    throw new UsageError("--yes cannot go with --approve", "--approve is a person's yes to each claim: nothing answers it for them.");
  }
  if (approve && bool(ctx.parsed, "no-wait")) throw new UsageError("--approve and --no-wait ask for different things", "The claim is answered while this command waits, or later by 'prime fleets approve " + fleetId + "'.");
  const role = inviteRole(ctx);
  const ttl = inviteTtl(ctx);
  const ttlMs = ttl?.ms ?? DEFAULT_INVITE_TTL_MS;
  const t = target(ctx, spaceArg(ctx));
  const state = await getRosterState(t, fleetId);
  // An open roster, or a gateway from before invites of the owner key, has the old kind only: a code the device presents and waits to have approved.
  if (state.mode !== "signed" || state.entries.length === 0 || state.invites === undefined) {
    if (approve || role !== "member") {
      throw new CliError(
        approve ? "--approve needs a fleet whose roster is signed by an owner key, on a gateway that takes invites" : "this fleet's roster is not signed, or its gateway takes no invites of the owner key: it has only the old invite, for a member",
        state.mode !== "signed" ? "Sign it first: prime fleets secure " + fleetId : "Update the gateway first.",
      );
    }
    if (ttl?.bare === true) {
      throw new UsageError("--ttl needs a unit for this fleet's invite: it was milliseconds here before, and is seconds for a signed roster", "Write " + Math.round(ttl.ms / 1000) + "s, or " + ttl.ms + "ms for what it meant.");
    }
    return legacyInvite(ctx, fleetId, t, ttl?.ms);
  }
  const file = ownerKeyPath(ctx, fleetId, t.gateway);
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  let v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  const advice = state.invites;
  const label = str(ctx.parsed, "label");
  if (label !== undefined && !/^[A-Za-z0-9._-]{0,60}$/.test(label)) throw new UsageError("--label is up to 60 letters, digits, . _ -");
  const witness = (() => {
    const url = witnessUrl(ctx);
    return url !== undefined && WITNESS_ORIGIN_RE.test(url) ? url : undefined;
  })();
  const fp = codeFingerprint(v.genesisOwner);

  let mode: InviteMode = approve ? "held-approve" : advice.chain ? "chain" : "held-auto";
  if (mode === "held-auto") ctx.note(yellow(heldLine(whyNotChain(advice), fleetId)));
  else if (mode === "held-approve" && !ctx.json) ctx.note(dim("this invite is held: you are asked about each claim, here or with 'prime fleets approve " + fleetId + "'"));

  let made: MadeInvite | undefined;
  for (let attempt = 0; made === undefined; attempt++) {
    if (attempt > 4) throw new CliError("the fleet's roster kept moving while the invite was signed: 5 attempts were refused", "Run the command again.");
    const code: InviteCode = { fleet: fleetId, secret: newSecret(), ownerFp: fp };
    const invitePub = deriveInviteKey(code).publicKey;
    if (mode === "chain") {
      // Dated at the latest `at` of the chain at least: an invite dated before it is refused by every member (R1), whatever a member's clock did.
      const at = Math.max(Date.now(), v.maxAt);
      const expMs = at + ttlMs;
      const seqAt = role === "caller" ? null : await headSeqOf(t, fleetId);
      const signed = signInvite(owner, positionAfter(v), { at, role, invitePub, expMs, seqAt, ...(witness !== undefined ? { witness } : {}) });
      const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/roster", signed);
      if (res.status < 400) {
        made = { code: formatInviteCode(code), invitePub, expMs, mode: "chain", n: signed.entry[3] };
        v = { ...v, head: { n: signed.entry[3], hash: entryHash(signed) } };
        break;
      }
      // Taken out of the chain mode after all (the flag, a member without the cap): this secret was never shown, so nothing was lost by it.
      if (res.json?.code === "invites-off" || res.json?.code === "members-lack-cap") {
        mode = "held-auto";
        ctx.note(yellow(heldLine(res.json.code === "invites-off" ? "the gateway has them off" : "members that lack the cap", fleetId)));
        continue;
      }
      if (res.json?.code === "head-moved" || res.json?.code === "ahead-of-head") continue;
      // The roster has an entry that this one did not know of: read it again and sign on top of it.
      const again = await getRosterState(t, fleetId);
      const next = verifiedForOwner(again.entries, fleetId, owner, again.incarnation);
      if (res.status === 409 && next.head.n !== v.head.n) {
        v = next;
        continue;
      }
      failOn(res.status, res.json, "the gateway did not take the invite");
    } else {
      const now = Date.now();
      const expMs = now + ttlMs;
      const held = signHeldInvite(owner, { fleet: fleetId, incarnation: v.incarnation, invitePub, role, expMs, label: label ?? null, createdAt: now, gate: mode === "held-approve" ? "approve" : "auto" });
      const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/invite", { held });
      failOn(res.status, res.json, "the gateway did not take the invite");
      if (typeof res.json?.invitePub !== "string") throw new CliError("the gateway took no held invite: it is from before invites of the owner key", "Update the gateway first.");
      made = { code: formatInviteCode(code), invitePub, expMs, mode };
    }
  }
  // A machine that calls the fleet on a build before 26.11.54 cannot read a roster that holds invites: the gateway cannot count them (they report nothing).
  if (made.mode === "chain" && v.callers.length > 0 && !ctx.json) {
    ctx.note(yellow(v.callers.length + " machine(s) call this fleet by a caller key") + dim(": one that is on a build before 26.11.54 cannot read a roster that holds an invite, so update every machine that calls " + fleetId + " first, or make the invite held with 'prime fleets invite " + fleetId + " --approve'"));
  }
  recordInvite(file, { pub: made.invitePub, role, exp: made.expMs, mode: made.mode, ...(made.n !== undefined ? { n: made.n } : {}), ...(label !== undefined ? { label } : {}), createdAt: Date.now() });

  if (ctx.json) {
    printJson({ fleet: fleetId, code: made.code, expiresAt: made.expMs, mode: made.mode, role, ...(made.n !== undefined ? { entry: made.n } : {}) });
  } else {
    ctx.out(yellow("invite code (single use, " + role + ", expires in " + Math.round((made.expMs - Date.now()) / 1000) + "s" + (made.mode === "chain" ? "; nobody has to be online when it is used" : "; held: this machine admits it") + ")"));
    ctx.out("  " + bold(made.code));
    ctx.out(dim(role === "caller" ? "on the machine that calls the fleet:   prime fleets join --code -      (paste the code at the prompt)" : "on the new machine:   prime spaces create --name <name> --code -      (paste the code at the prompt)"));
    if (state.chainBudget && state.chainBudget.used >= state.chainBudget.max * BUDGET_WARN) {
      ctx.out(yellow("the roster has " + state.chainBudget.used + " of " + state.chainBudget.max + " entries") + dim(": when it is full the fleet needs a new genesis (invites in chain mode and claims use entries; a held invite uses one only when it is admitted)"));
    }
  }
  if (made.mode === "chain") return;
  // A held invite waits for its claim, here: on a terminal by default (`--no-wait` leaves it to 'prime fleets approve').
  const waits = bool(ctx.parsed, "wait") || (!bool(ctx.parsed, "no-wait") && !ctx.json && prompts().interactive());
  if (!waits) {
    if (!ctx.json) ctx.out(dim("the claim waits at the gateway: 'prime fleets approve " + fleetId + "' admits it" + (made.mode === "held-approve" ? ", after a yes" : "")));
    return;
  }
  await waitForClaim(ctx, t, fleetId, owner, file, { pub: made.invitePub, role, exp: made.expMs, mode: made.mode, createdAt: Date.now() });
}

/** The claim of a held invite, if one waits at the gateway. */
async function readHeldClaim(t: FleetTarget, fleetId: string, pub: string): Promise<{ held: HeldClaim; label?: string; claimedAt?: number } | undefined> {
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/claims?invite=" + encodeURIComponent(pub));
  if (res.status === 404) return undefined;
  failOn(res.status, res.json, "could not look for the claim");
  try {
    return { held: checkHeldClaim(res.json?.held), ...(typeof res.json?.label === "string" ? { label: res.json.label } : {}), ...(typeof res.json?.claimedAt === "number" ? { claimedAt: res.json.claimedAt } : {}) };
  } catch (err) {
    if (err instanceof InviteError) throw new CliError("the gateway sent a claim that is not one: " + err.message);
    throw err;
  }
}

/** What the owner's machine does with the claim of a held invite. */
type HeldOutcome = "admitted" | "declined" | "left" | "refused";

/**
 * H1 to H4: the claim is signed for only if its key is one of this machine's open held invites (the claim's own signature and proof hold, the fleet and the
 * role are right, and the device is not in the roster), on the owner's own clock; a held-approve invite shows the claim and asks. What is signed is read from the
 * claim, never from what the gateway lists as pending. `late`: the question that a claim presented after its invite ended is asked ("admit anyway?"), which
 * `--wait` does not ask (it stops at the end of the invite).
 */
async function admitHeldClaim(
  ctx: Ctx,
  t: FleetTarget,
  fleetId: string,
  owner: OwnerKey,
  file: string,
  record: InviteRecord,
  found: { held: HeldClaim; label?: string; claimedAt?: number },
  how: { waiting: boolean },
): Promise<HeldOutcome> {
  const claim = found.held;
  const short = ownerFingerprint(record.pub).slice(0, 11);
  const refuse = (why: string): HeldOutcome => {
    ctx.out(red("not admitted") + " the claim of invite " + short + ": " + why);
    return "refused";
  };
  // H1/H2: the invite is this machine's, open, and the claim is what it should be.
  if (claim.form[3] !== record.pub) return refuse("it is for another invite key");
  const checked = verifyHeldClaim(claim);
  if (!checked.sig) return refuse("it is not signed by the invite key");
  if (!checked.pop) return refuse("it does not carry the proof that the key it adds is held by the one who claims");
  const state = await getRosterState(t, fleetId);
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  if (claim.form[1] !== fleetId || claim.form[2] !== v.incarnation) return refuse("it is for another fleet, or an earlier fleet of this name");
  const [, , , , device, xpub, spub, role, claimAt, claimLabel] = claim.form;
  if (role !== record.role) return refuse("it asks to be a " + role + ", and the invite is for a " + record.role);
  if (device !== null && liveMembers(v).some((m) => m.device === device)) return refuse(device + " is in the roster already");
  // The key checks the gateway makes of a claim, made here too: the owner signs for what the claim says, not for what the gateway let through.
  if (spub === record.pub) return refuse("its signing key is the invite's own, which everyone who saw the code holds");
  if (v.usedKeys.has(spub)) return refuse("its signing key is already a key of this fleet (an owner's, a member's, a caller's or an invite's)");
  // H3: the owner's clock decides, not the claim's own date.
  const now = Date.now();
  const late = now > record.exp + HELD_SIGN_GRACE_MS;
  if (late && how.waiting) {
    ctx.out(yellow("a claim came after the invite ended (" + new Date(record.exp).toISOString() + ", and it is " + new Date(now).toISOString() + "): it is left, and 'prime fleets approve " + fleetId + "' asks about it"));
    return "left";
  }
  const what = (device ?? "a caller key") + (claimLabel ?? found.label ? " (" + (claimLabel ?? found.label) + ")" : "");
  if (late) {
    if (!prompts().interactive()) {
      ctx.out(yellow("the claim of " + what + " was presented after its invite ended (" + new Date(record.exp).toISOString() + "; it is " + new Date(now).toISOString() + "): it is left; run this at a terminal to be asked"));
      return "left";
    }
    if (!(await prompts().yesNo("this claim was presented to you after its invite expired (it ended " + new Date(record.exp).toISOString() + ", it is " + new Date(now).toISOString() + "); admit " + what + " anyway?"))) return "declined";
  }
  // H4: the gate. A held-auto invite is signed at once; a held-approve one shows what is claimed, and asks.
  if (record.mode === "held-approve") {
    ctx.out(bold("claim of invite " + short));
    ctx.out("  " + (device !== null ? "device " + device : "caller key") + (claimLabel ?? found.label ? "   label " + (claimLabel ?? found.label) : "") + "   role " + role);
    if (xpub !== null) ctx.out("  key " + keyFingerprintOf(xpub));
    ctx.out("  signing key " + ownerFingerprint(spub));
    ctx.out("  dated " + new Date(claimAt).toISOString() + " by the claim, " + new Date(now).toISOString() + " by this machine");
    if (!prompts().interactive()) {
      ctx.out(yellow("nothing was signed: there is no terminal to ask at") + dim("  (the claim stays pending; run 'prime fleets approve " + fleetId + "' at a terminal)"));
      return "left";
    }
    if (!(await prompts().yesNo("admit " + what + " as a " + role + "?"))) {
      ctx.out(dim("left pending: 'prime fleets approve " + fleetId + "' asks again, 'prime fleets remove " + fleetId + " --member " + (device ?? "<device>") + "' drops it"));
      return "declined";
    }
  }
  // The `add` (or `caller`) the owner signs: the head as the gateway says it (twice: it goes forward and no further), signed again if it moved.
  let head: { n: number; hash: string } = v.head;
  if (role === "caller") {
    const done = await appendEntry(t, fleetId, owner, head, v.incarnation, { op: "caller", spub, extra: claimLabel ?? found.label ?? "" });
    updateInvite(file, record.pub, (r) => void (r.used = { device: null, at: Date.now() }));
    ctx.out(green("allowed") + " " + what + dim("  entry " + done.n + " of the roster"));
    return "admitted";
  }
  let seqAt = 0;
  let done: { n: number } | undefined;
  let moved: number | undefined;
  for (let attempt = 0; done === undefined; attempt++) {
    const before = await headSeqOf(t, fleetId, moved);
    seqAt = await headSeqOf(t, fleetId, moved);
    if (seqAt < before) throw new CliError("the gateway's head went back from " + before + " to " + seqAt + " while this was being signed");
    const sent = await postEntry(t, fleetId, owner, head, v.incarnation, { op: "add", device: device!, xpub: xpub!, spub, role: role as "member" | "viewer", seqAt });
    if (sent.res.status === 409 && headMoved(sent.res.json) && attempt < 3) {
      moved = movedTo(sent.res.json);
      continue;
    }
    failOn(sent.res.status, sent.res.json, "the gateway did not take the roster entry " + sent.entry[3] + " (" + sent.entry[6] + ")");
    done = { n: sent.entry[3] };
  }
  updateInvite(file, record.pub, (r) => void (r.used = { device: device!, at: Date.now() }));
  ctx.out(green("admitted") + " " + what + dim(" as " + role + "; entry " + done.n + " of the roster, effective from snapshot " + seqAt));
  return "admitted";
}

/** Wait for the claim of a held invite (the owner's clock: until a minute after it ends), and answer it. */
async function waitForClaim(ctx: Ctx, t: FleetTarget, fleetId: string, owner: OwnerKey, file: string, record: InviteRecord): Promise<void> {
  if (!ctx.json) ctx.out(dim("waiting for the claim until " + new Date(record.exp).toISOString() + "  (Ctrl-C: it stays pending; 'prime fleets approve " + fleetId + "' signs it later)"));
  for (;;) {
    const found = await readHeldClaim(t, fleetId, record.pub);
    if (found) {
      const outcome = await admitHeldClaim(ctx, t, fleetId, owner, file, record, found, { waiting: true });
      if (ctx.json) printJson({ fleet: fleetId, claim: outcome });
      if (outcome === "refused") throw new CliError("the claim was not admitted");
      return;
    }
    if (Date.now() > record.exp + HELD_SIGN_GRACE_MS) {
      if (!ctx.json) ctx.out(yellow("the invite ended and nobody claimed it"));
      throw new CliError("nobody claimed the invite before it ended");
    }
    await Bun.sleep(claimWait.pollMs);
  }
}

/** `prime fleets approve <fleet>` without `--member`: the claims of the held invites this machine made, one by one. */
async function approveHeldClaims(ctx: Ctx, t: FleetTarget, fleetId: string, file: string, open: InviteRecord[]): Promise<void> {
  if (bool(ctx.parsed, "yes") && open.some((r) => r.mode === "held-approve")) {
    throw new UsageError("--yes cannot answer for a person", "An invite made with --approve asks about each claim.");
  }
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  let admitted = 0;
  let refused = 0;
  let waiting = 0;
  for (const record of open) {
    const found = await readHeldClaim(t, fleetId, record.pub);
    if (!found) {
      waiting++;
      continue;
    }
    const outcome = await admitHeldClaim(ctx, t, fleetId, owner, file, record, found, { waiting: false });
    if (outcome === "admitted") admitted++;
    else if (outcome === "refused") refused++;
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, admitted, refused, waiting });
    return;
  }
  if (admitted === 0 && refused === 0) ctx.out(dim(waiting > 0 ? "no claim has come for the " + waiting + " open invite(s) yet" : "nothing to admit"));
  if (refused > 0) throw new CliError(refused + " claim(s) were not admitted");
}

/** What `openSelfJoin` hands to the space that is joining: the code it claims with, and the owner's side of its admission. */
export interface SelfJoin {
  code: InviteCode;
  /** Once the claim is at the gateway: the owner's machine (this one) signs the `add` for it. */
  admit(): Promise<void>;
}

/**
 * A machine that holds a fleet's owner key joins a space of its own without a code: it makes a held invite for itself, the space claims it, and the `add`
 * is signed here, all in one run. One chain entry (an `add`, which every member can read: no `invite1` is needed), and no secret ever printed. undefined when
 * this machine is not the owner of a fleet whose roster is signed (the fleet is made or joined another way).
 */
export async function openSelfJoin(ctx: Ctx, fleetId: string, gateway: string): Promise<SelfJoin | undefined> {
  const file = ownerKeyPath(ctx, fleetId, gateway);
  if (!existsSync(file)) return undefined;
  // The operator's credential when there is one. The fleet's owner does not need it for its own space (the owner key signs, and the owner device may read
  // the roster and post the held invite), so a machine with only a device speaks as that device; when the gateway does not let it, it is no owner here.
  let t: FleetTarget;
  let asDevice = false;
  try {
    t = operatorTarget(ctx, undefined);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    try {
      t = target(ctx, undefined);
    } catch {
      return undefined;
    }
    asDevice = true;
  }
  let state: RosterState;
  try {
    state = await getRosterState(t, fleetId);
  } catch (err) {
    if (asDevice && err instanceof CliError) return undefined;
    throw err;
  }
  if (state.mode !== "signed" || state.entries.length === 0) return undefined;
  const owner = readOwnerKey(file);
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  const code: InviteCode = { fleet: fleetId, secret: newSecret(), ownerFp: codeFingerprint(v.genesisOwner) };
  const invitePub = deriveInviteKey(code).publicKey;
  const now = Date.now();
  const expMs = now + DEFAULT_INVITE_TTL_MS;
  const held = signHeldInvite(owner, { fleet: fleetId, incarnation: v.incarnation, invitePub, role: "member", expMs, label: null, createdAt: now, gate: "auto" });
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/invite", { held });
  failOn(res.status, res.json, "the gateway did not take the invite for this machine's own space");
  if (typeof res.json?.invitePub !== "string") throw new CliError("the gateway took no held invite: it is from before invites of the owner key", "Update the gateway first.");
  const record: InviteRecord = { pub: invitePub, role: "member", exp: expMs, mode: "held-auto", createdAt: now };
  recordInvite(file, record);
  return {
    code,
    async admit() {
      const found = await readHeldClaim(t, fleetId, invitePub);
      if (!found) throw new CliError("the claim of this machine's own space did not reach the gateway");
      const outcome = await admitHeldClaim({ ...ctx, out: () => undefined }, t, fleetId, owner, file, record, found, { waiting: false });
      if (outcome !== "admitted") throw new CliError("this machine's own space was not admitted (" + outcome + ")");
    },
  };
}

/** `prime fleets invite <fleet> --list`: what this machine remembers of the invites it made. */
function invitesList(ctx: Ctx, fleetId: string): void {
  const t = resolveFleetTarget(ctx.config, { gateway: str(ctx.parsed, "gateway") }, spaceArg(ctx));
  const records = readInvites(ownerKeyPath(ctx, fleetId, t.gateway));
  const now = Date.now();
  const state = (r: InviteRecord): string => (r.used ? "used by " + (r.used.device ?? "a caller key") : r.closed ? "withdrawn" : r.exp <= now ? "ended" : "open");
  if (ctx.json) {
    printJson({ fleet: fleetId, invites: records.map((r) => ({ ...r, state: state(r) })) });
    return;
  }
  if (records.length === 0) {
    ctx.out(dim("this machine made no invites of " + fleetId));
    return;
  }
  ctx.out(table(["INVITE", "ROLE", "MODE", "LABEL", "ENDS", "STATE"], records.map((r) => [ownerFingerprint(r.pub).slice(0, 11), r.role, r.mode, r.label ?? "-", new Date(r.exp).toISOString(), state(r)])));
}

/** An invite of the old kind: a code the gateway makes, which the device that presents it waits to have approved. For a roster that is open, or a gateway from before invites of the owner key. */
async function legacyInvite(ctx: Ctx, fleetId: string, t: FleetTarget, ttlMs: number | undefined): Promise<void> {
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/invite", { ttlMs });
  failOn(res.status, res.json, "could not mint an invite");
  const invite = res.json as FleetInvite;
  // The operator that holds this fleet's owner key hands out its fingerprint with the code, so a new member
  // pins the key it is told of by the operator and not by whatever the gateway says later.
  let owner: OwnerKey | undefined;
  let notSigned = false;
  try {
    owner = ownerKeyIfAny(ctx, fleetId, t.gateway);
    // A member that pins an owner key refuses a roster that is not signed, so the key goes with the code only once it is.
    if (owner && (await getRosterState(t, fleetId)).mode !== "signed") {
      owner = undefined;
      notSigned = true;
    }
  } catch (err) {
    // A key file that is there and is not a key does not stop an invite: it is printed as the gateway made it, with the reason.
    ctx.out(yellow("the owner key file could not be read, so the code is printed without the key's fingerprint: ") + (err instanceof Error ? err.message : String(err)));
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, invite, ...(owner ? { ownerFingerprint: ownerFingerprint(owner.publicKey), inviteWithOwner: inviteWithOwner(invite.code, owner.publicKey) } : {}) });
    return;
  }
  ctx.out(yellow("invite code (single use, expires in " + Math.round((invite.expiresAt - Date.now()) / 1000) + "s)"));
  ctx.out("  " + bold(invite.code));
  ctx.out(dim("the device that presents this code still waits for the operator to admit it"));
  if (notSigned) {
    ctx.out("");
    ctx.out(yellow("the roster of " + fleetId + " is not signed yet, so this code does not carry the owner key") + dim(": a member that pinned it would refuse the roster until it is signed. After 'prime fleets roster init " + fleetId + "', run 'prime fleets invite' again, or 'prime fleets trust pin' on each member."));
  }
  if (owner) {
    ctx.out("");
    ctx.out("owner key " + bold(ownerFingerprint(owner.publicKey)) + dim("  (the key that signs this fleet's roster)"));
    ctx.out("give the joining machine this, so it pins that key:");
    ctx.out("  " + bold(inviteWithOwner(invite.code, owner.publicKey)));
  }
}

/**
 * `prime fleets join [<fleet>] --code <code>`. A code of the new form (`pf1.`) is all a machine needs: it names the fleet, the owner key to believe, and the
 * invite key that signs the claim. The code is best given as `--code -`, which asks for it at a prompt that does not echo.
 */
export async function fleetsJoin(ctx: Ctx): Promise<void> {
  const given = await readCodeArg(ctx.parsed, { promptWhenAbsent: true });
  if (given?.kind === "pf1") return joinWithCode(ctx, given.code);
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  if (!given) throw new UsageError("missing --code", "Run 'prime fleets invite <fleet>' on the operator's machine and pass the code it prints.");
  // The code may carry the fingerprint of the fleet's owner key after a "~": it is pinned, and never sent to the gateway.
  const { code, ownerFp } = given;
  const t = target(ctx, spaceArg(ctx));

  // The member's key. The fleet seals every snapshot for the keys its
  // members hold, so a member that joins without one could never open
  // anything it is sent. The key of a space is the key its agent uses, so
  // the same file is kept.
  if (!t.device) {
    throw new UsageError(
      "no device to join with",
      "Name the device that is joining: --space <name>, or --device <id> --token <token>.",
    );
  }
  const spaceName = spaceArg(ctx) ?? spaceOfDevice(ctx.config, t.device);
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName ?? t.device ?? "device");
  const keys = loadOrCreateKeyPair(keyFile);
  const label = str(ctx.parsed, "label") ?? spaceName ?? "";
  // Joining again as a member is not a new membership: what it has learnt of the fleet stays.
  const before = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/me");
  const wasMember = before.status === 200 && before.json?.status === "member";
  // A member that pinned another owner key does not take an invite that names a different one as if it had not.
  if (ownerFp !== undefined && wasMember) refuseOtherPin(keyFile, ownerFp);
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/join", {
    code,
    ...(label ? { label } : {}),
    pubkey: keys.publicKey,
    spub: loadOrCreateSignKey(keyFile).publicKey,
  });
  failOn(res.status, res.json, "could not join the fleet");
  // A new membership starts knowing nothing of the fleet: what an earlier one under this name left
  // beside the key is not this fleet's. Only once it has been made: a join that failed changes nothing.
  if (!wasMember) FleetTrust.forget(keyFile);
  if (ownerFp !== undefined) FleetTrust.pinOwner(keyFile, ownerFp);
  // (Which fleet of this name it is, is learnt when the space is set up, once the member is in: a first
  // join always waits for the operator, so there is nothing to learn from the gateway here.)
  if (ctx.json) {
    printJson({ fleet: fleetId, status: res.json.status });
    return;
  }
  if (res.json.status === "member") {
    ctx.out(green("joined fleet ") + " " + bold(fleetId));
  } else {
    ctx.out(yellow("request recorded; waiting for the operator to approve it"));
    ctx.out(dim("  the operator admits it in the admin interface"));
  }
}

/** The device a join made, in this machine's config, so that the machine can call the fleet as it and a second join does not make another. */
function keepJoinDevice(ctx: Ctx, gateway: string, made: { deviceId: string; token: string }, gatewayToken: string | undefined): void {
  const now = new Date().toISOString();
  const note = "anonymous device made by 'prime fleets join'";
  try {
    updateConfig(ctx.configPath, (on) => rememberAnonymous(on, gateway, made, gatewayToken, now, note));
  } catch (err) {
    // The join goes on with the device it has: the machine can say so, and 'prime connect' makes one that is kept.
    ctx.note(yellow("this machine's device " + made.deviceId + " could not be kept: " + (err instanceof Error ? err.message : String(err))));
  }
  rememberAnonymous(ctx.config, gateway, made, gatewayToken, now, note);
}

/**
 * The remote gateway identities this machine has on one gateway, with their tokens: the device entries that are not local spaces (`local_url`) and whose gateway
 * (a device with none is on `defaults.gateway`, as everywhere else) is this one, and the identity each space of this gateway speaks as. What is offered here is
 * sent to that gateway as a device credential, so nothing else is: not a local space's bearer token (`space.id` / `space.token`), not a local entry, not a device
 * of another gateway.
 */
export function ownDeviceTokens(config: Config, gateway: string, env: Record<string, string | undefined> = process.env): Map<string, string | undefined> {
  const home = normalizeGateway(config.defaults?.gateway ?? env[ENV.gateway] ?? DEFAULT_GATEWAY);
  const target = normalizeGateway(gateway);
  const out = new Map<string, string | undefined>();
  for (const [id, entry] of Object.entries(config.devices ?? {})) {
    if (entry.local_url !== undefined) continue;
    if (normalizeGateway(entry.gateway ?? home) === target) out.set(id, entry.token);
  }
  for (const space of Object.values(config.spaces ?? {})) {
    if (!space.gateway_device || normalizeGateway(space.gateway ?? home) !== target) continue;
    if (!out.has(space.gateway_device)) out.set(space.gateway_device, space.remote_token);
  }
  return out;
}

/**
 * The fleets, other than the one being joined, whose roster lists a caller key (informational: the chains are not checked against an owner pin here). The fleets
 * this machine knows are those of its spaces and devices and those it pinned an owner for; each is read as a device of this machine that the fleet lets read it.
 */
async function fleetsListingCallerKey(config: Config, gateway: string, spub: string, except: string): Promise<string[]> {
  const known = new Set<string>(pinnedFleetsOf(gateway));
  for (const space of Object.values(config.spaces ?? {})) if (space.fleet) known.add(space.fleet);
  for (const entry of Object.values(config.devices ?? {})) if (entry.fleet) known.add(entry.fleet);
  known.delete(except);
  const devices = ownDeviceTokens(config, gateway);
  const found: string[] = [];
  for (const fleet of [...known].sort()) {
    for (const [deviceId, token] of devices) {
      if (token === undefined) continue;
      try {
        const res = await fetch(gateway + "/fleets/" + encodeURIComponent(fleet) + "/roster", { headers: { "x-prime-device": deviceId, "x-device-token": token }, signal: AbortSignal.timeout(15_000) });
        if (res.status !== 200) continue;
        const body = (await res.json()) as { entries?: unknown };
        if (!Array.isArray(body.entries) || body.entries.length === 0) continue;
        if (verifyChain(body.entries, { fleet }).callers.some((c) => c.spub === spub)) found.push(fleet);
        break;
      } catch {
        // this device cannot say; another may
      }
    }
  }
  return found;
}

/** A machine joins with a code of the new form: a member or viewer for the space it names, or a caller (a machine that only calls the fleet). */
async function joinWithCode(ctx: Ctx, code: InviteCode): Promise<void> {
  const fleetId = requireFleetId(code.fleet);
  const named = ctx.parsed.positionals[2];
  if (named !== undefined && named !== fleetId) throw new UsageError("the code is for the fleet " + fleetId + ", not " + named, "A code names its fleet: leave the fleet out of the command.");
  const spaceName = spaceArg(ctx);
  const base = resolveFleetTarget(
    ctx.config,
    { gateway: str(ctx.parsed, "gateway"), device: str(ctx.parsed, "device"), token: str(ctx.parsed, "token"), timeout: ctx.parsed.flags.has("timeout") ? Number(ctx.parsed.flags.get("timeout")) : undefined },
    spaceName,
  );
  const gatewayToken = str(ctx.parsed, "gateway-token") ?? process.env[ENV.gatewayToken] ?? ctx.config.defaults.gateway_token;
  // A member is a space's device. A caller is a machine: any device of it speaks for the claim, and one is made (for this code) when it has none.
  let device = base.device;
  let deviceToken = base.deviceToken;
  if (spaceName !== undefined && (device === undefined || deviceToken === undefined)) throw new UsageError("the space \"" + spaceName + "\" has no device on the gateway");
  if (device === undefined || deviceToken === undefined) {
    const made = await registerAnonymous(base.gateway, gatewayToken, registrationFor(code));
    device = made.deviceId;
    deviceToken = made.token;
    // Kept at once, whatever becomes of the claim: it is the device this machine reaches the fleet as (a call to the fleet is made as it), and a
    // join that is run again finds it and makes no other. One that was not kept would be left on the gateway, unused, for each run.
    keepJoinDevice(ctx, base.gateway, { deviceId: device, token: deviceToken }, gatewayToken);
  }
  const creds: FleetCredentials = { gateway: base.gateway, deviceId: device, deviceToken, timeoutMs: base.timeoutMs };
  const space = spaceName ?? spaceOfDevice(ctx.config, device);
  const keyFile = space !== undefined ? fleetKeyFile(ctx.configPath, fleetId, space) : undefined;
  const outcome = await claimInvite({
    creds,
    code,
    keysFor: (role) => {
      if (role === "caller") return callerClaimKeys();
      if (keyFile === undefined || space === undefined) {
        throw new UsageError("this invite is for a " + role + " of the fleet, which is a space's device", "Name the space that joins: prime fleets join --code - --space <name>");
      }
      return memberClaimKeys(keyFile, device!);
    },
    ...(str(ctx.parsed, "label") !== undefined ? { label: str(ctx.parsed, "label")! } : space !== undefined ? { label: space } : {}),
    ownDevices: () => ownDeviceTokens(ctx.config, base.gateway),
    ...(bool(ctx.parsed, "new-caller-key") ? { renewCallerKey: () => setCallerKeyAside() } : {}),
    keyListedIn: (spub) => fleetsListingCallerKey(ctx.config, base.gateway, spub, fleetId),
    say: (text) => ctx.note(yellow(text)),
  });
  recordJoin(outcome.role === "caller" ? undefined : keyFile, creds, code, outcome, { ...(space !== undefined ? { space } : {}), say: (text) => ctx.note(dim("  " + text)) });
  if (outcome.status === "member" && outcome.role !== "caller" && keyFile !== undefined) {
    await noteRosterHead(keyFile, creds, fleetId).catch((err: unknown) => {
      if (err instanceof CliError) throw err;
      ctx.note(yellow("could not read the roster as a member yet: " + (err instanceof Error ? err.message : String(err))));
    });
  }
  // A member's machine is ready to serve at once: its space lets this machine's own key call it, and its agent runs as a login service.
  // What fails here does not undo the join (the code is spent): it is said, with the command that is left.
  const joined = space !== undefined ? ctx.config.spaces[space] : undefined;
  if (outcome.role !== "caller" && space !== undefined && joined?.fleet === fleetId && joined.secret_dir !== undefined) {
    enrolFleetSpace(ctx, { fleet: fleetId, name: space, secretDir: joined.secret_dir, noEnrol: bool(ctx.parsed, "no-enrol") });
    await readyFleetMachine(ctx, { noService: bool(ctx.parsed, "no-service") });
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, status: outcome.status, role: outcome.role, mode: outcome.mode, ...(outcome.n !== undefined ? { entry: outcome.n } : {}), ...(outcome.alreadyCaller === true ? { alreadyCaller: true } : {}), ownerFingerprint: code.ownerFp });
    return;
  }
  if (outcome.role === "caller" && outcome.alreadyCaller === true) {
    ctx.out(green("this machine's caller key is already allowed to call " + fleetId) + dim(" (entry " + outcome.n + "): nothing to do; the code was not used"));
    ctx.out(dim("replies of the fleet are checked against the owner key " + code.ownerFp + "; try: " + fleetCallExample(fleetId)));
    return;
  }
  if (outcome.role === "caller") {
    ctx.out(green(outcome.status === "member" ? "this machine may call the fleet " : "the claim is recorded; the operator's machine lets this machine call the fleet ") + bold(fleetId));
    ctx.out(dim("replies of the fleet are now checked against the owner key " + code.ownerFp + "; try: " + fleetCallExample(fleetId)));
    return;
  }
  if (outcome.status === "member") {
    ctx.out(green("joined fleet ") + bold(fleetId) + dim(" as a " + outcome.role + "  (" + (outcome.n !== undefined ? "entry " + outcome.n + " of the roster; " : "") + "owner key " + code.ownerFp + " is pinned)"));
  } else {
    ctx.out(yellow("the claim is recorded; waiting for the operator's machine to admit it"));
    ctx.out(dim("  the operator's 'prime fleets invite' (or 'prime fleets approve " + fleetId + "') signs it"));
  }
}

/**
 * Whether the gateway refused a new member's add for its place in the sequence, which signing it again at the head puts right. A gateway that
 * says so with a code (`head-moved`) is believed by the code; one from before it said only a sentence, and that is read as it was.
 */
function headMoved(json: Record<string, unknown> | undefined): boolean {
  if (json?.code === "head-moved") return true;
  if (typeof json?.code === "string") return false;
  return /head is at|was snapshot \d+/i.test(String(json?.error ?? ""));
}

/**
 * The role the operator asks for: `--viewer` (reads the fleet and never writes it) or `--role member|viewer`. Nothing asked is
 * left to the fleet: a request is admitted as what it asked to be, and a member keeps the role it has.
 */
export function askedRole(parsed: Ctx["parsed"]): "member" | "viewer" | undefined {
  const role = str(parsed, "role");
  const viewer = bool(parsed, "viewer");
  if (role !== undefined && role !== "member" && role !== "viewer") throw new UsageError("--role is member or viewer, not \"" + role + "\"", "The owner is not changed here: remove it and the fleet is handed on.");
  if (viewer && role === "member") throw new UsageError("--viewer and --role member ask for different things");
  return viewer ? "viewer" : (role as "member" | "viewer" | undefined);
}

export async function fleetsApprove(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const deviceId = str(ctx.parsed, "member");
  if (!deviceId) {
    // Without a member: the claims of the held invites this machine made (see `fleetsInvite`).
    const t = target(ctx, spaceArg(ctx));
    const file = ownerKeyPath(ctx, fleetId, t.gateway);
    const open = heldOpen(file).filter((r) => r.exp + 86_400_000 > Date.now());
    if (open.length === 0) throw new UsageError("missing --member", "The device id of the request to approve, as shown by 'prime fleets pending <fleet>'. (This machine has no held invite of " + fleetId + " whose claim could be waiting.)");
    return approveHeldClaims(ctx, t, fleetId, file, open);
  }
  const asked = askedRole(ctx.parsed);
  const t = target(ctx, spaceArg(ctx));
  // A member that asks to replace its key is approved for the key that was read in the list: `--key` names it
  // (the KEY column of `prime fleets pending`, to compare with what the member's own machine prints), so that
  // a request that was replaced since is not approved by mistake.
  const key = str(ctx.parsed, "key");
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/approve", { deviceId, ...(key ? { key } : {}), ...(asked ? { role: asked } : {}) });
  // A fleet whose roster is signed takes an approval only as an entry the owner key signed.
  if (res.status === 409 && res.json?.rosterSigned === true) return approveSigned(ctx, t, fleetId, deviceId, key);
  failOn(res.status, res.json, "could not approve the request");
  if (ctx.json) {
    printJson({ fleet: fleetId, member: res.json.member, ...(res.json.keyChanged ? { keyChanged: true } : {}) });
    return;
  }
  const became = res.json.member?.role;
  ctx.out(
    green(res.json.keyChanged ? "replaced the key of" : res.json.unchanged ? "already" : "approved") +
      " " +
      deviceId +
      (became === "viewer" ? dim(" as a viewer: it reads the fleet and never writes it") : res.json.unchanged ? dim(" a " + became) : ""),
  );
}

/**
 * Take a new key pair for a space, and show the fleet that it is the space's own.
 *
 * The old pair is kept beside the new one until the fleet has taken it: the agent's next ask for its place
 * carries a proof made with the old key (the fleet checks it; nobody has to approve), and the old pair is then
 * dropped. A space that lost its key has no such proof: its new key waits for the operator.
 */
export async function fleetsRotateKey(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const spaceName = spaceArg(ctx);
  if (!spaceName) throw new UsageError("missing --space", "Name the space whose key is replaced.");
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName);
  if (previousKeyPair(keyFile)) {
    throw new CliError("the last rotation has not reached the fleet yet", "The agent hands it over on its next round: 'prime fleets agent status' shows it. Wait for that before rotating again.");
  }
  const pair = rotateKeyPair(keyFile);
  if (ctx.json) {
    printJson({ fleet: fleetId, space: spaceName, key: keyFingerprintOf(pair.publicKey) });
    return;
  }
  ctx.out(green("new key for ") + bold(spaceName) + dim("  " + keyFingerprintOf(pair.publicKey)));
  ctx.out(dim("  the agent shows the fleet it is the space's own on its next round; the KEY column of 'prime fleets members' then changes"));
}

export async function fleetsPending(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/pending");
  failOn(res.status, res.json, "could not list the requests");
  const pending = (res.json.pending ?? []) as Array<{ deviceId: string; label?: string; requestedAt: number; pubkey?: string; keyChange?: boolean; role?: string }>;
  if (ctx.json) {
    printJson({ fleet: fleetId, pending });
    return;
  }
  if (pending.length === 0) {
    ctx.out(dim("no requests waiting"));
    return;
  }
  // The KEY of a request is the fingerprint of the key it offers: for a member that asks to replace its key it is
  // what `prime fleets approve --key` takes, and the one to compare with the member's own machine.
  ctx.out(table(["DEVICE", "LABEL", "REQUESTED", "REQUEST", "KEY"], [
    ...pending.map((p) => [p.deviceId, p.label ?? "-", new Date(p.requestedAt).toISOString(), p.keyChange ? "new key" : p.role === "viewer" ? "join as viewer" : "join", p.pubkey ? keyFingerprintOf(p.pubkey) : "-"]),
  ]));
}

export async function fleetsMembers(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/members");
  failOn(res.status, res.json, "could not read the roster");
  const members = (res.json.members ?? []) as FleetMember[];
  if (ctx.json) {
    printJson({ fleet: fleetId, members });
    return;
  }
  ctx.out(table(["DEVICE", "ROLE", "KEY", "ADDED"], memberRows(members)));
  for (const line of ownKeyLines(ctx, fleetId, t)) ctx.out(line);
}

/**
 * What this machine itself says of its own keys, from its own key file (not from the gateway): the fingerprints an operator compares
 * with what the gateway lists before signing them into a roster (`prime fleets roster init`, `approve --key`).
 */
function ownKeyLines(ctx: Ctx, fleetId: string, t: FleetTarget): string[] {
  const space = spaceArg(ctx) ?? (t.device ? spaceOfDevice(ctx.config, t.device) : undefined);
  if (!space) return [];
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, space);
  if (!existsSync(keyFile)) return [];
  const pair = loadOrCreateKeyPair(keyFile);
  const sign = loadOrCreateSignKey(keyFile);
  return ["", bold("this machine (" + space + ")") + "  key " + keyFingerprintOf(pair.publicKey) + "  signing key " + ownerFingerprint(sign.publicKey)];
}

export async function fleetsRemove(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const deviceId = str(ctx.parsed, "member");
  if (!deviceId) throw new UsageError("missing --member", "The device id to remove.");
  const t = target(ctx, spaceArg(ctx));
  // `--key-change` declines a member's request for another key and keeps the member.
  const keyChange = bool(ctx.parsed, "key-change");
  const revoke = bool(ctx.parsed, "revoke");
  if (revoke && keyChange) throw new UsageError("--revoke and --key-change do not go together", "--key-change keeps the member; --revoke cuts its device off.");
  // The device is cut off after the member is out: its token is what is revoked, and the roster is what takes it out of the fleet.
  const after = revoke ? () => revokeDevices(ctx, t, fleetId, [deviceId]) : undefined;
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/remove", { deviceId, ...(keyChange ? { keyChange: true } : {}) });
  if (res.status === 409 && res.json?.rosterSigned === true) return removeSigned(ctx, t, fleetId, deviceId, after);
  failOn(res.status, res.json, keyChange ? "could not decline the new key" : "could not remove the member");
  const revoked = after ? await after() : undefined;
  if (ctx.json) {
    printJson({ fleet: fleetId, ...(keyChange ? { declined: deviceId } : { removed: res.json.removed }), ...(revoked ? { revoked: revoked.revoked, ...(revoked.refused.length > 0 ? { refused: revoked.refused } : {}) } : {}) });
  } else {
    ctx.out(keyChange ? green("declined the new key of") + " " + deviceId + dim("  (it stays a member, with the key it had)") : green("removed") + " " + deviceId + " from " + fleetId);
    if (revoked) for (const line of revokedLines(revoked)) ctx.out(line);
  }
  if (revoked && revoked.refused.length > 0) throw new CliError("the member was removed, but its device was not revoked: " + revoked.refused[0]!.error);
}

/** What a run of revocations did: the devices that are cut off, and those the gateway refused (with its reason). */
interface Revoked {
  revoked: string[];
  refused: Array<{ deviceId: string; error: string }>;
}

/**
 * The owner's revocation of one device: the gateway cuts an anonymous device of the fleet off, so its token stops working at once. Where this machine holds
 * the fleet's owner key the revocation is signed with it (a fleet whose roster is signed takes no other); the operator's own credential needs none.
 */
function revocationOf(ctx: Ctx, t: FleetTarget, fleetId: string, deviceId: string): { deviceId: string; ts?: number; sig?: string } {
  if (t.operatorToken || t.sso) return { deviceId };
  const key = ownerKeyIfAny(ctx, fleetId, t.gateway);
  if (!key) return { deviceId };
  const ts = Date.now();
  return { deviceId, ts, sig: signRevokeDevice(key, fleetId, deviceId, ts) };
}

async function revokeDevices(ctx: Ctx, t: FleetTarget, fleetId: string, ids: string[]): Promise<Revoked> {
  const out: Revoked = { revoked: [], refused: [] };
  for (const deviceId of ids) {
    const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/revoke-device", revocationOf(ctx, t, fleetId, deviceId));
    if (res.status < 400) out.revoked.push(deviceId);
    else out.refused.push({ deviceId, error: revokeRefusal(res.status, res.json, fleetId) });
  }
  return out;
}

function revokeRefusal(status: number, json: { error?: unknown; signed?: unknown } | undefined, fleetId: string): string {
  const said = typeof json?.error === "string" ? json.error : "status " + status;
  return json?.signed === true ? said + " (this machine has no owner key for " + fleetId + ": run it where the owner key is, or pass --owner-key)" : said;
}

/** `prime fleets revoke-device <fleet> --list`: what was revoked of the fleet's devices, when and by whom; for a deleted fleet, also the devices that still hold tokens. */
async function listRevocations(ctx: Ctx, fleetId: string): Promise<void> {
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/revoke-device");
  const j = (res.json ?? {}) as { deleted?: boolean; deletedAt?: number; revoked?: Array<{ deviceId?: unknown; at?: unknown; by?: { kind?: unknown; id?: unknown; email?: unknown } }>; devices?: unknown };
  const revoked = Array.isArray(j.revoked) ? j.revoked.filter((r) => typeof r.deviceId === "string" && typeof r.at === "number") : [];
  const devices = Array.isArray(j.devices) ? j.devices.filter((d): d is string => typeof d === "string") : [];
  if (ctx.json) {
    printJson({ fleet: fleetId, deleted: j.deleted === true, revoked, ...(j.deleted ? { devices } : {}) });
    return;
  }
  ctx.out(j.deleted ? "fleet " + fleetId + " was deleted" + (typeof j.deletedAt === "number" ? " at " + new Date(j.deletedAt).toISOString() : "") + "; its devices can be revoked for seven days after" : "fleet " + fleetId);
  if (revoked.length === 0) ctx.out(dim("no device was revoked"));
  for (const r of revoked) {
    const by = r.by?.kind === "device" ? "device " + String(r.by.id ?? "") : r.by?.kind === "access" ? String(r.by.email ?? r.by.id ?? "operator") : String(r.by?.kind ?? "operator");
    ctx.out("revoked " + String(r.deviceId) + dim("  " + new Date(r.at as number).toISOString() + " by " + by));
  }
  if (j.deleted) for (const d of devices) ctx.out(yellow("still holds its token") + " " + d + dim("  prime fleets revoke-device " + fleetId + " " + d));
}

function revokedLines(r: Revoked): string[] {
  return [
    ...r.revoked.map((d) => green("revoked") + " " + d + dim("  its token no longer works at the gateway")),
    ...r.refused.map((x) => yellow("not revoked") + " " + x.deviceId + dim("  " + x.error)),
  ];
}

/**
 * `prime fleets revoke-device <fleet> <device>`: the fleet's owner cuts one of the fleet's devices off at the gateway (its token stops working, its open tunnel is
 * dropped). The device must be an anonymous one that is, or was, a member of this fleet - a fleet deleted less than seven days ago included - and in no other.
 */
export async function fleetsRevokeDevice(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const deviceId = ctx.parsed.positionals[3] ?? "";
  if (bool(ctx.parsed, "list")) return listRevocations(ctx, fleetId);
  if (!deviceId) throw new UsageError("missing the device", "Usage: prime fleets revoke-device <fleet-id> <device-id>   (or --list for what was revoked)");
  const t = target(ctx, spaceArg(ctx));
  const done = await revokeDevices(ctx, t, fleetId, [deviceId]);
  if (ctx.json) printJson({ fleet: fleetId, revoked: done.revoked, ...(done.refused.length > 0 ? { refused: done.refused } : {}) });
  else for (const line of revokedLines(done)) ctx.out(line);
  if (done.refused.length > 0) throw new CliError("could not revoke the device: " + done.refused[0]!.error);
}

export async function fleetsLeave(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  if (!t.device) throw new UsageError("no device to leave with", "Pass --device <id>.");
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/remove", { deviceId: t.device });
  failOn(res.status, res.json, "could not leave the fleet");
  if (ctx.json) {
    printJson({ fleet: fleetId, removed: res.json.removed });
    return;
  }
  ctx.out(green("left fleet ") + " " + fleetId);
}

/**
 * What the fleet agent is doing, and how to stop it.
 *
 * The agent is started on demand: a space that belongs to a fleet brings it
 * up, and it keeps every space of the fleet in step by itself.
 */
export async function fleetsAgent(ctx: Ctx): Promise<void> {
  const what = ctx.parsed.positionals[2] ?? "status";
  // The agent holds the fleet's lease while it runs, so it has to outlive the
  // terminal that started it: a login service, not a background process.
  if (what === "install") {
    // Settings are saved for the service, and an agent that is running is stopped before it starts.
    const where = await installFleetAgent(ctx.configPath);
    if (ctx.json) {
      printJson({ installed: true, where });
      return;
    }
    ctx.out(green("installed the fleet agent as a service"));
    ctx.out(dim("  " + where));
    ctx.out(dim("  it starts at login, and comes back if it stops"));
    return;
  }
  if (what === "uninstall") {
    const had = uninstallFleetAgent(ctx.configPath, { force: bool(ctx.parsed, "force") });
    if (ctx.json) {
      printJson({ removed: had });
      return;
    }
    ctx.out(had ? green("removed the fleet agent service") : dim("the fleet agent was not installed as a service"));
    return;
  }
  if (what === "stop") {
    const { stopped, via, restarts, serviceStopped, stopping } = await stopFleetAgentManaged(ctx.configPath);
    if (ctx.json) {
      printJson({ stopped, via, ...(restarts ? { restarts: true } : {}), ...(serviceStopped ? { service_stopped: true } : {}), ...(stopping ? { stopping } : {}) });
      return;
    }
    if (!stopped) {
      ctx.out(serviceStopped ? green("the fleet agent was not running; its service, which would have started one, is stopped") : dim("the fleet agent was not running"));
      if (serviceStopped) ctx.out(dim("  'prime fleets agent start' starts it again"));
      return;
    }
    if (stopping !== undefined) {
      ctx.out(yellow("the fleet agent (pid " + stopping + ") was asked to stop and is still finishing its round"));
      ctx.out(dim("  'prime fleets agent start' waits for it to let go"));
    } else {
      ctx.out(green("stopped the fleet agent"));
    }
    if (via === "service") ctx.out(dim("  its service is stopped with it, and stays stopped until 'prime fleets agent start' (or the next login on macOS, the next start of the user manager on Linux)"));
    if (serviceStopped) ctx.out(dim("  the service was running beside it, and is stopped too; 'prime fleets agent start' starts it again"));
    if (restarts) ctx.out(yellow("  its service's manager would not stop the service, so the manager starts another: 'prime fleets agent uninstall' removes the service"));
    return;
  }
  if (what === "reset") {
    // Forget the saved settings (mode, cache size, timings): a running agent is restarted with the defaults.
    resetAgentSettings(ctx.configPath);
    const running = fleetAgentStatus(ctx.configPath).running;
    if (running) await ensureFleetAgent(ctx.configPath);
    if (ctx.json) {
      printJson({ reset: true, restarted: running });
      return;
    }
    ctx.out(green("the fleet agent's settings are back to their defaults") + (running ? dim(" (restarted)") : ""));
    return;
  }
  if (what === "start") {
    // `start` is the person speaking: what their shell sets is what they ask for, and is remembered.
    const state = await ensureFleetAgent(ctx.configPath, { fromShell: true });
    if (ctx.json) {
      printJson({ started: true, pid: state.pid });
      return;
    }
    ctx.out(green("started the fleet agent") + " (pid " + state.pid + ")");
    return;
  }
  const status = fleetAgentStatus(ctx.configPath);
  const service = fleetAgentServiceStatus(ctx.configPath);
  const refusals = rosterRefusals(ctx.configPath);
  const blockedSpaces = publishNotesOfSpaces(ctx.configPath);
  // A space whose roster the agent did not accept lists nobody: it is said whether or not the agent runs.
  const sayRefusals = (): void => {
    for (const { space, refusal } of refusals) {
      for (const [i, line] of refusalLines(refusal, space, ownKeysOfSpace(ctx, refusal.fleet, space)).entries()) ctx.out(i === 0 ? red("  " + line) : "  " + line);
    }
  };
  if (ctx.json) {
    printJson({
      ...status,
      ...(refusals.length > 0 ? { roster_refused: refusals.map((r) => ({ space: r.space, ...r.refusal })) } : {}),
      ...(blockedSpaces.length > 0 ? { publish_notes: blockedSpaces.map((b) => ({ space: b.space, fleet: b.fleet, ...b.notes })) } : {}),
      service: { installed: service.installed, where: service.where, ...(service.config ? { config: service.config } : {}), ...(service.detail ? { detail: service.detail } : {}) },
    });
    return;
  }
  // The one service on the machine runs one configuration; for another it is not this one's.
  const elsewhere = !service.installed && service.config !== undefined;
  const notInstalled = elsewhere
    ? "the service on this machine runs " + service.config + ", not this configuration (one per machine)"
    : "not installed as a service: run 'prime fleets agent install'";
  if (!status.running) {
    ctx.out(dim("the fleet agent is not running"));
    if (status.successor) ctx.out(dim("  a new build (pid " + status.successor + ") is waiting to take over: 'prime fleets agent stop' stops it"));
    if (!service.installed) ctx.out(dim("  " + notInstalled));
    sayRefusals();
    return;
  }
  ctx.out(green("the fleet agent is running") + " (pid " + status.pid + ")");
  if (service.installed) ctx.out(dim("  service   " + service.where + (service.config ? " (runs " + service.config + ")" : "")));
  else if (elsewhere) ctx.out(yellow("  service   " + notInstalled));
  else ctx.out(yellow("  service   not installed: it stops when this machine logs out (run 'prime fleets agent install')"));
  if (status.successor) ctx.out(yellow("  restarting a new build (pid " + status.successor + ") waits for this agent to finish its round and take over"));
  ctx.out(dim("  started   " + (status.started_at ?? "-")));
  ctx.out(dim("  spaces    " + (status.spaces ?? 0)));
  ctx.out(dim("  rounds    " + (status.rounds ?? 0)));
  if (status.replica) ctx.out(dim("  replicas  " + (status.replica === "mirror" ? "mirror (work tree follows every snapshot)" : "lazy (fetch ahead, apply when needed)")));
  if (status.updates === "push") ctx.out(dim("  updates   pushed by the gateway"));
  else if (status.updates === "polling") ctx.out(dim("  updates   polling the gateway"));
  if (status.paused) ctx.out(yellow("  paused    the fleet is paused"));
  if (status.last_action) ctx.out(dim("  last      " + status.last_action));
  if (status.last_error) ctx.out(yellow("  error     " + status.last_error));
  for (const b of blockedSpaces) for (const line of publishNoteLines(b.notes)) ctx.out("  " + b.space + ": " + line);
  const t = status.timing;
  if (t) {
    const parts: string[] = [];
    if (t.bootstrap !== undefined) parts.push("lease " + t.bootstrap + "ms");
    if (t.snapshot !== undefined) parts.push("snapshot " + t.snapshot + "ms");
    if (t.publish !== undefined) parts.push("publish " + t.publish + "ms");
    if (t.pull !== undefined) parts.push("pull " + t.pull + "ms");
    if (parts.length > 0) ctx.out(dim("  timing    " + parts.join(", ")));
  }
  sayRefusals();
}

export async function fleetsDelete(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const revokeMembers = bool(ctx.parsed, "revoke-members");
  let revoke: Array<{ deviceId: string; ts?: number; sig?: string }> | undefined;
  if (revokeMembers) {
    // The devices are named before the fleet goes (the roster goes with it): every member but the ones that run the fleet and this device.
    const listed = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/members");
    failOn(listed.status, listed.json, "could not read the members");
    const ids = ((listed.json?.members ?? []) as Array<{ deviceId?: unknown; role?: unknown }>)
      .filter((m) => typeof m.deviceId === "string" && m.role !== "owner" && m.deviceId !== t.device)
      .map((m) => m.deviceId as string);
    // A fleet whose roster is signed takes the revocations only signed by the owner key: found out before anything is deleted.
    const signed = !t.operatorToken && !t.sso && ids.length > 0 && (await getRosterState(t, fleetId).catch(() => undefined))?.mode === "signed";
    if (signed && !ownerKeyIfAny(ctx, fleetId, t.gateway)) {
      throw new CliError("this fleet's roster is signed by its owner key, and this machine has none for " + fleetId + ": the members' devices cannot be revoked from here", "Run it where the owner key is (--owner-key <file>), or delete without --revoke-members.");
    }
    // Said before it is done: each device that will be cut off, and which of them are this machine's own spaces (their tokens stop working here too).
    if (ids.length > 0) {
      const named = ids.map((id) => {
        const space = spaceOfDevice(ctx.config, id);
        return space ? id + " (this machine's space " + space + ")" : id;
      });
      const line = yellow("revoking the devices of " + ids.length + " member(s) with the fleet: ") + named.join(", ");
      if (ctx.json) ctx.note(line);
      else ctx.out(line);
    }
    revoke = ids.map((id) => revocationOf(ctx, t, fleetId, id));
  }
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/delete", revoke ? { revoke } : {});
  failOn(res.status, res.json, "could not delete the fleet");
  // The fleet was deleted by this command, so what this machine kept of it for the spaces it had in it (on this gateway) is of a fleet that is gone: their
  // identities are marked stale and their own keys and positions removed, space by space (a fleet made again under the name must start from nothing here, and
  // a join that reused them would skip the key exchange). Other spaces and the owner key (the authority of a fleet of this name) are not touched.
  let dropped = 0;
  try {
    dropped = forgetDeletedFleet(ctx.configPath, ctx.config, fleetId, t.gateway).devices;
  } catch (err) {
    // The fleet is deleted whatever this machine could not clean: it is said, and the next join of the name checks the identity again (fleet-identity.ts).
    ctx.note(yellow("the fleet is deleted, but this machine's record of it could not be cleaned: " + (err instanceof Error ? err.message : String(err))));
  }
  const devices: string[] = Array.isArray(res.json?.devices) ? (res.json.devices as unknown[]).filter((d): d is string => typeof d === "string") : [];
  const revoked: string[] = Array.isArray(res.json?.revoked) ? (res.json.revoked as unknown[]).filter((d): d is string => typeof d === "string") : [];
  const refused: Array<{ deviceId: string; error: string }> = Array.isArray(res.json?.refused) ? (res.json.refused as Array<{ deviceId: string; error: string }>) : [];
  // Still holding a token: the devices that were in the fleet and were not revoked here.
  const alive = devices.filter((d) => !revoked.includes(d));
  if (ctx.json) {
    printJson({ fleet: fleetId, deleted: true, identitiesDropped: dropped, ...(revokeMembers ? { revoked, ...(refused.length > 0 ? { refused } : {}) } : {}), ...(alive.length > 0 ? { devicesWithTokens: alive } : {}) });
  } else {
    ctx.out(green("deleted fleet ") + " " + bold(fleetId));
    if (dropped > 0) ctx.out(dim("this machine's " + dropped + " identit" + (dropped === 1 ? "y" : "ies") + " for it " + (dropped === 1 ? "is" : "are") + " dropped: a fleet made again under this name starts with new ones"));
    for (const line of revokedLines({ revoked, refused })) ctx.out(line);
    if (alive.length > 0 && refused.length === 0 && !revokeMembers) {
      ctx.out(yellow(alive.length + " device(s) of the fleet still hold their tokens") + dim("  (they have no right in any fleet now, and work as devices of their own): " + alive.join(", ")));
      ctx.out(dim("  cut them off: prime fleets revoke-device " + fleetId + " <device-id>   (within 7 days)  - or delete with --revoke-members next time"));
    }
  }
  if (refused.length > 0) throw new CliError("the fleet was deleted, but " + refused.length + " device(s) were not revoked: " + refused.map((r) => r.deviceId + " (" + r.error + ")").join("; "), "Try again with: prime fleets revoke-device " + fleetId + " <device-id>");
}

/**
 * `prime fleets revoke <fleet>`: every invite that is open stops working. The invites of the owner key are taken back by the owner: one that is an entry of
 * the roster by an `uninvite` entry, a held one by deleting it at the gateway; the old kind of invite by the gateway's own route. An invite that was
 * claimed meanwhile cannot be taken back, and the answer says who has it.
 */
export async function fleetsRevoke(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const file = ownerKeyPath(ctx, fleetId, t.gateway);
  const state = existsSync(file) ? await getRosterState(t, fleetId).catch(() => undefined) : undefined;
  const ofOwner = state !== undefined && state.mode === "signed" && state.entries.length > 0 && state.invites !== undefined;
  const taken: string[] = [];
  const lost: string[] = [];
  if (ofOwner) {
    const owner = requireOwnerKey(ctx, fleetId, t.gateway);
    let v = verifiedForOwner(state!.entries, fleetId, owner, state!.incarnation);
    const now = Date.now();
    for (const inv of [...v.invites.values()].filter((i) => i.claimedBy === undefined && i.closedBy === undefined && i.exp > now)) {
      const signed = signUninvite(owner, positionAfter(v), { at: Math.max(Date.now(), v.maxAt), invitePub: inv.pub });
      const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/roster", signed);
      if (res.status < 400) {
        v = { ...v, head: { n: signed.entry[3], hash: entryHash(signed) } };
        taken.push(inv.pub);
        updateInvite(file, inv.pub, (r) => void (r.closed = true));
        continue;
      }
      // It was claimed while this was signed: the roster says by whom.
      const again = await getRosterState(t, fleetId);
      const seen = verifiedForOwner(again.entries, fleetId, owner, again.incarnation).invites.get(inv.pub);
      if (seen?.claimedBy) {
        lost.push("invite of entry " + inv.n + " was already claimed by " + (seen.claimedBy.device ?? "a caller key") + " at entry " + seen.claimedBy.n + (seen.claimedBy.device ? " -> prime fleets remove " + fleetId + " --member " + seen.claimedBy.device : ""));
        continue;
      }
      failOn(res.status, res.json, "could not take back the invite of entry " + inv.n);
    }
    for (const rec of heldOpen(file).filter((r) => r.exp > now)) {
      const res = await call(t, "DELETE", "/fleets/" + encodeURIComponent(fleetId) + "/invite?pub=" + encodeURIComponent(rec.pub));
      failOn(res.status, res.json, "could not take back a held invite");
      if (res.json?.removed === true) taken.push(rec.pub);
      updateInvite(file, rec.pub, (r) => void (r.closed = true));
    }
  }
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/revoke", {});
  if (!ofOwner || res.status < 400) failOn(res.status, res.json, "could not revoke the invites");
  const old = res.status < 400 && typeof res.json?.revoked === "number" ? res.json.revoked : 0;
  if (ctx.json) {
    printJson({ fleet: fleetId, revoked: old + taken.length, withdrawn: taken.length, claimed: lost });
    return;
  }
  ctx.out(green("revoked") + " " + (old + taken.length) + " invite(s)");
  for (const line of lost) ctx.out(yellow(line));
  if (lost.length > 0) throw new CliError(lost.length + " invite(s) could not be taken back: someone has them");
}

/**
 * `prime fleets trust accept <fleet> --space <name> --manifest <hash>`: take one snapshot that carries no seal.
 *
 * A member that has taken in sealed snapshots refuses an unsealed one that follows them (see
 * fleet-trust.ts). When the member that published it was an old build that is now gone, and
 * nobody else can publish, that refusal is all there is between the fleet and a primary. The
 * operator who knows the snapshot is the fleet's own says so here, by the hash the refusal printed:
 * that one manifest is taken, and nothing else is let through by it. A snapshot that lacks a tag or
 * the mark of its fleet has no such way: it was made by someone who cannot make them.
 */
export async function fleetsTrust(ctx: Ctx): Promise<void> {
  const what = ctx.parsed.positionals[2] ?? "";
  if (what === "pin") return fleetsTrustPin(ctx, ctx.parsed.positionals[3] ?? "");
  if (what !== "accept") {
    throw new UsageError(
      "unknown trust command \"" + what + "\"",
      "Usage: prime fleets trust accept <fleet-id> --space <name> --manifest <hash>\n       prime fleets trust pin <fleet-id> --space <name> --owner <fingerprint>",
    );
  }
  const fleetId = requireFleetId(ctx.parsed.positionals[3] ?? "");
  const spaceName = spaceArg(ctx);
  if (!spaceName) throw new UsageError("missing --space", "Name the space that belongs to the fleet.");
  const hash = str(ctx.parsed, "manifest");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) throw new UsageError("missing or malformed --manifest", "The hash of the manifest, as the refusal printed it: 64 hexadecimal characters.");
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  FleetTrust.accept(fleetKeyFile(ctx.configPath, fleetId, spaceName), hash);
  if (ctx.json) {
    printJson({ fleet: fleetId, space: spaceName, accepted: hash });
    return;
  }
  ctx.out(green("this member will take the snapshot whose manifest is " + hash) + dim(" (that one only; nothing else is let through)"));
}

export async function fleetsStatus(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/me?lease=1");
  failOn(res.status, res.json, "could not read the fleet status");
  // A gateway that predates it says nothing of the lease: nothing is printed for it.
  const lease = readLeaseView(res.json?.lease);
  const held = heldPushOf(ctx, fleetId, t);
  const link = linkDownOf(ctx, t);
  if (ctx.json) {
    const refused = refusedRoster(ctx, fleetId, t);
    const publish = publishNotesOf(ctx, fleetId, t);
    printJson({
      fleet: fleetId,
      ...res.json,
      ...(refused ? { rosterRefused: { ...refused.refusal, space: refused.space } } : {}),
      ...(link ? { linkDown: { space: link.space, since: link.link.since, ...(link.link.dns === undefined ? {} : { dns: link.link.dns }) } } : {}),
      ...(publish?.notes.blocked ? { publishBlocked: { ...publish.notes.blocked, space: publish.space } } : {}),
      ...(publish?.notes.headroom ? { treeHeadroom: { ...publish.notes.headroom, space: publish.space } } : {}),
      ...(publish?.notes.kept ? { movedAside: publish.notes.kept.map((k) => ({ ...k, space: publish.space })) } : {}),
      ...(held ? { pushHeld: { space: held.space, reason: held.note.reason, detail: held.note.detail, ...(held.note.pushId ? { pushId: held.note.pushId } : {}), since: new Date(held.note.since).toISOString(), hint: held.hint } } : {}),
    });
    return;
  }
  ctx.out(bold(fleetId) + ": " + res.json.status);
  // What this member's publishing has to say comes first: a primary that cannot publish holds changes nobody else has.
  const publish = publishNotesOf(ctx, fleetId, t);
  if (publish !== undefined) for (const line of publishNoteLines(publish.notes)) ctx.out(line);
  if (res.json.member) ctx.out(dim("role: " + res.json.member.role));
  if (link !== undefined) {
    ctx.out(yellow(linkDownText(link.link)) + "  " + link.space + " runs but has had no link to the gateway since " + link.link.since);
    ctx.out(dim(link.link.dns === true ? "  its container cannot resolve the gateway's name (the DNS of its network is down); the fleet agent tries to repair it" : "  the fleet agent looks at it again every minute"));
  }
  if (lease !== undefined) for (const [i, line] of leaseLines(lease).entries()) ctx.out(i === 0 && lease.holder !== null && lease.linkUp === false ? red(line) : line);
  for (const line of ownKeyLines(ctx, fleetId, t)) ctx.out(line);
  // A roster this machine's agent did not accept: said plainly, with what to do.
  const refused = refusedRoster(ctx, fleetId, t);
  if (refused !== undefined) {
    ctx.out("");
    for (const [i, line] of refusalLines(refused.refusal, refused.space, refused.own).entries()) ctx.out(i === 0 ? red(line) : line);
  }
  if (held !== undefined) {
    ctx.out("");
    ctx.out(red("PUSH HELD") + "  " + held.note.reason + ": " + held.note.detail + (held.note.pushId ? dim("  (push " + held.note.pushId + ", since " + new Date(held.note.since).toISOString() + ")") : ""));
    ctx.out(dim("  " + held.hint));
    // Both can be true: a blocked publish keeps the lease, but a space held for a push gives it up after ten minutes, and that wins.
    if (publish?.notes.blocked !== undefined) ctx.out(dim("  this space also has a blocked publish above: the hold wins, and the space gives up the lease after ten minutes (the unpublished changes stay in its work tree)"));
  }
}

/** The link of this machine's space that the agent saw down (the space runs and has no tunnel to the gateway), when it did. */
function linkDownOf(ctx: Ctx, t: FleetTarget): { space: string; link: LinkDown } | undefined {
  const space = spaceArg(ctx) ?? (t.device ? spaceOfDevice(ctx.config, t.device) : undefined);
  if (!space) return undefined;
  const link = liveLinksDown(ctx.configPath)?.get(space);
  return link ? { space, link } : undefined;
}

/** What holds this machine's space of the fleet because of a push, as the agent wrote it down, with what to do about it. */
function heldPushOf(ctx: Ctx, fleetId: string, t: FleetTarget): { space: string; note: NonNullable<ReturnType<typeof readPushBlock>>; hint: string } | undefined {
  const space = spaceArg(ctx) ?? (t.device ? spaceOfDevice(ctx.config, t.device) : undefined);
  if (!space) return undefined;
  const note = readPushBlock(fleetKeyFile(ctx.configPath, fleetId, space));
  return note === undefined ? undefined : { space, note, hint: pushBlockHint(note, fleetId, space) };
}

// ---- `prime fleets push` (the part of it that is the member's own host: clearing a held push) --------------------------------------------------
/**
 * `prime fleets push <fleet> --clear <pushId> [--space <name>] [--discard]`: what to do about a push this member's agent could not settle (`prime fleets
 * status` says when a space is held). On this machine only, with no call to the gateway. It runs the rollback again with every one of its checks; if it
 * meets an anomaly again it prints what stopped it and changes nothing more. `--discard` removes only the journal and keeps the backups, and says where they are.
 * (The command that sends a push is in fleet-push-cli.ts, which calls this for `--clear`.)
 */
export async function fleetsPushClear(ctx: Ctx): Promise<void> {
  const usage = "Usage: prime fleets push <fleet-id> --clear <pushId> [--space <name>] [--discard]";
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const pushId = str(ctx.parsed, "clear");
  if (pushId === undefined) throw new UsageError("this build of 'prime fleets push' only clears a held push", usage);
  if (!/^[A-Za-z0-9_-]{22}$/.test(pushId)) throw new UsageError("invalid push id \"" + pushId + "\"", usage);
  const own = Object.entries(ctx.config.spaces).filter(([, sp]) => sp.fleet === fleetId);
  const spaceName = spaceArg(ctx) ?? (own.length === 1 ? own[0]![0] : undefined);
  if (!spaceName) throw new UsageError("name the space with --space", "The spaces of " + fleetId + " on this machine: " + (own.map(([n]) => n).join(", ") || "none") + ".");
  const space = ctx.config.spaces[spaceName];
  if (!space || space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  if (!space.work_dir) throw new CliError("the space " + spaceName + " has no work directory yet");
  const discard = bool(ctx.parsed, "discard");
  const outcome = await clearHeldPush(fleetStateDir(ctx.configPath, fleetId, spaceName), space.work_dir, pushId, { discard, keyFile: fleetKeyFile(ctx.configPath, fleetId, spaceName) });
  if (ctx.json) printJson({ fleet: fleetId, space: spaceName, pushId, ...outcome });
  switch (outcome.done) {
    case "rolled-back":
      if (!ctx.json) ctx.out(green(pushId + ": put back") + dim("  " + outcome.restored + " path(s)" + (outcome.kept.length > 0 ? ", " + outcome.kept.length + " left that were changed since" : "") + "; the space goes on at its next round"));
      return;
    case "discarded":
      if (!ctx.json) {
        ctx.out(green(pushId + ": journal removed") + dim(outcome.backups ? "  the originals are kept in " + outcome.backups : "  there were no backups"));
        ctx.out(yellow("warning: the files this push wrote stay in the work tree, and the next round publishes them as ordinary changes, without the push's ledger entry. Put back what you do not want from the originals first."));
      }
      return;
    case "anomaly":
      throw new CliError("the push was not put back: " + outcome.detail + ". Nothing more was changed. Fix what is in the way (or recreate the space) and run it again, or use --discard to drop only the journal and keep the backups.");
    case "not-held":
      throw new CliError("nothing was cleared: " + outcome.detail);
  }
}

/** This machine's keys for a space of a fleet, as the fingerprints the operator compares; undefined when it has none (the key file is not made here). */
function ownKeysOfSpace(ctx: Ctx, fleetId: string, space: string): { key: string; signingKey: string } | undefined {
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, space);
  try {
    if (!existsSync(keyFile)) return undefined;
    return { key: keyFingerprintOf(loadOrCreateKeyPair(keyFile).publicKey), signingKey: ownerFingerprint(loadOrCreateSignKey(keyFile).publicKey) };
  } catch {
    return undefined;
  }
}

/** What the agent kept of this machine's space's publishing (a block, a tree near the cap, files moved aside; see fleet-publish-notes.ts), when there is any. */
function publishNotesOf(ctx: Ctx, fleetId: string, t: FleetTarget): { space: string; notes: PublishNotes } | undefined {
  const space = spaceArg(ctx) ?? (t.device ? spaceOfDevice(ctx.config, t.device) : undefined);
  if (!space) return undefined;
  const notes = readPublishNotes(fleetKeyFile(ctx.configPath, fleetId, space));
  return notes.blocked || notes.headroom || notes.kept ? { space, notes } : undefined;
}

/** The notes as the lines of `prime fleets status`: the block in red, the warning in yellow, the moves aside plain. */
function publishNoteLines(notes: PublishNotes, now: number = Date.now()): string[] {
  const out: string[] = [];
  const color = (lines: string[], paint: (s: string) => string): void => {
    for (const [i, line] of lines.entries()) out.push(i === 0 ? paint(line) : line);
  };
  if (notes.blocked) color(blockedStatusLines(notes.blocked, now), red);
  if (notes.headroom) color(headroomStatusLines(notes.headroom, now), notes.headroom.level === "over" ? red : yellow);
  if (notes.kept) color(keptStatusLines(notes.kept), yellow);
  return out;
}

/** The refusal the agent kept for this machine's space of the fleet, with the keys it holds. */
function refusedRoster(ctx: Ctx, fleetId: string, t: FleetTarget): { space: string; refusal: NonNullable<ReturnType<typeof readRosterRefusal>>; own?: { key: string; signingKey: string } } | undefined {
  const space = spaceArg(ctx) ?? (t.device ? spaceOfDevice(ctx.config, t.device) : undefined);
  if (!space) return undefined;
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, space);
  const refusal = readRosterRefusal(keyFile);
  if (refusal === undefined) return undefined;
  const own = ownKeysOfSpace(ctx, fleetId, space);
  return { space, refusal, ...(own ? { own } : {}) };
}
/**
 * `prime fleets witness set|status|clear <fleet> --space <name>`: the witness a member posts its checkpoints to and reads the others'
 * from (see fleet-witness.ts), and what it has shown. The address is kept beside the member's key file, as is what the agent found.
 */
export async function fleetsWitness(ctx: Ctx): Promise<void> {
  const what = ctx.parsed.positionals[2] ?? "";
  const usage = "Usage: prime fleets witness set <fleet-id> --space <name> --witness <url> | --clear\n       prime fleets witness status <fleet-id> --space <name> [--check]\n       prime fleets witness clear <fleet-id> --space <name>";
  if (what !== "set" && what !== "status" && what !== "clear") throw new UsageError("unknown witness command \"" + what + "\"", usage);
  const fleetId = requireFleetId(ctx.parsed.positionals[3] ?? "");
  const spaceName = spaceArg(ctx);
  if (!spaceName) throw new UsageError("missing --space", "Name the space that belongs to the fleet.");
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName);

  if (what === "set") {
    if (bool(ctx.parsed, "clear")) {
      updateWitnessState(keyFile, (s) => void delete s.url);
      if (ctx.json) printJson({ fleet: fleetId, space: spaceName, witness: null });
      else ctx.out(green("no witness") + dim(" for " + spaceName + (process.env.PRIME_FLEET_WITNESS ? " (PRIME_FLEET_WITNESS is still set in this environment)" : "")));
      return;
    }
    const given = str(ctx.parsed, "witness");
    if (!given) throw new UsageError("missing --witness", "The witness's address, an https URL (or --clear).");
    const url = normalizeWitnessUrl(given);
    if (url === undefined) throw new UsageError("--witness is not an https URL: " + given, "An https address, like https://witness.example.");
    updateWitnessState(keyFile, (s) => void (s.url = url));
    if (ctx.json) printJson({ fleet: fleetId, space: spaceName, witness: url });
    else ctx.out(green("the witness of " + spaceName + " is " + url) + dim("  the agent posts this member's checkpoint to it and reads the others'; a witness that is down never stops anything"));
    return;
  }

  if (what === "clear") {
    const state = readWitnessState(keyFile);
    const looked: string[] = [];
    updateWitnessState(keyFile, (s) => {
      if (s.fork) {
        s.acknowledged = [...new Set([...(s.acknowledged ?? []), s.fork.id])].slice(-64);
        looked.push(s.fork.id);
        delete s.fork;
      }
      delete s.alert;
    });
    if (ctx.json) printJson({ fleet: fleetId, space: spaceName, cleared: looked, hadAlert: state.alert !== undefined });
    else ctx.out(looked.length > 0 ? green("the fork proof was looked at: " + looked.join(", ")) + dim("  this member publishes again; the same fork is not raised twice") : dim("there was no fork proof to clear"));
    return;
  }

  // status
  if (bool(ctx.parsed, "check")) {
    const gateway = space.gateway;
    const deviceId = space.gateway_device;
    const deviceToken = space.remote_token;
    if (!gateway || !deviceId || !deviceToken) throw new CliError("the space " + spaceName + " has no gateway credentials");
    const outcome = await lookAtWitness({
      creds: { gateway, deviceId, deviceToken, timeoutMs: 30_000 },
      fleet: fleetId,
      keyFile,
    });
    if (!ctx.json) ctx.out(dim("looked now: " + outcome.status + (outcome.error ? " (" + outcome.error + ")" : "")));
  }
  const state = readWitnessState(keyFile);
  const url = witnessUrlOf(keyFile);
  if (ctx.json) {
    printJson({ fleet: fleetId, space: spaceName, witness: url ?? null, ...state });
    return;
  }
  ctx.out(bold("witness of " + spaceName) + "  " + (url ?? dim("none: set one with 'prime fleets witness set " + fleetId + " --space " + spaceName + " --witness <url>'")));
  const when = (t: number): string => new Date(t).toISOString();
  if (url !== undefined) {
    if (state.posted) ctx.out("posted    snapshot " + state.posted.seq + dim("  " + state.posted.manifestHash.slice(0, 12) + "  at " + when(state.posted.at) + ", signed " + when(state.posted.ts)));
    else ctx.out("posted    " + dim("nothing yet"));
    if (state.checked) {
      const word = state.checked.status === "ok" ? green("ok") : state.checked.status === "not-held" ? yellow("not held by the witness yet") : yellow(state.checked.status);
      ctx.out("looked    " + word + dim("  at " + when(state.checked.at) + (state.checked.counted !== undefined ? "  " + state.checked.counted + " checkpoints counted, " + (state.checked.ignored ?? 0) + " left out" : "") + (state.checked.error ? "  " + state.checked.error : "")));
    } else ctx.out("looked    " + dim("not yet"));
  }
  if (state.alert) {
    ctx.out(
      red(state.alert.kind === "rollback" ? "ROLLBACK" : "DIFFERENT HEAD") +
        "  a member saw snapshot " + state.alert.seq + " (" + state.alert.manifestHash.slice(0, 12) + ") signed by " + ownerFingerprint(state.alert.spub).slice(0, 11) +
        ", and the gateway shows snapshot " + state.alert.headSeq + " (" + state.alert.headHash.slice(0, 12) + "). Signed " + when(state.alert.ts) + ", seen " + when(state.alert.at),
    );
  }
  if (state.fault) {
    ctx.out(red("REFUSED") + "  " + state.fault.what + dim("  (" + state.fault.status + ", " + when(state.fault.at) + ")"));
  }
  if (state.fork) {
    ctx.out(red("FORK") + "  two members were shown snapshot " + state.fork.seq + " with different manifests: " + state.fork.a.cp[5].slice(0, 12) + " (signed by " + ownerFingerprint(state.fork.a.spub).slice(0, 11) + ", " + when(state.fork.a.cp[7]) + ") and " + state.fork.b.cp[5].slice(0, 12) + " (" + ownerFingerprint(state.fork.b.spub).slice(0, 11) + ", " + when(state.fork.b.cp[7]) + ")");
    ctx.out(dim("  this member does not publish until you have looked: 'prime fleets witness clear " + fleetId + " --space " + spaceName + "'"));
  }
}

/** One round of synchronisation: take a place, then publish or pull. */
export async function syncFleetSpace(
  configPath: string,
  fleetId: string,
  spaceName: string,
  space: SpaceEntry,
  force = false,
  /** Publish the whole tree, not the change (implies `force`): only the primary can. */
  wholeTree = false,
  /** Publish an empty tree over a fleet that holds files (`--allow-empty`): only the primary publishes. */
  allowEmpty = false,
  /** Publish a snapshot that deletes most of the fleet's files (`--allow-mass-delete`): only the primary publishes. */
  allowMassDelete = false,
): Promise<string> {
  const work = space.work_dir;
  if (!work) throw new CliError("the space " + spaceName + " has no work directory yet");
  const gateway = space.gateway;
  const deviceId = space.gateway_device;
  const deviceToken = space.remote_token;
  if (!gateway || !deviceId || !deviceToken) {
    throw new CliError("the space " + spaceName + " has no gateway credentials");
  }
  const creds: FleetCredentials = { gateway, deviceId, deviceToken, timeoutMs: 120_000 };
  const paths: MemberPaths = {
    work,
    gitDir: fleetStateDir(configPath, fleetId, spaceName),
    keyFile: fleetKeyFile(configPath, fleetId, spaceName),
    recorded: recordedPosition(configPath, fleetId, spaceName),
  };
  // A space held by a push keeps its work tree as it is: a manual sync would write the tree under the journal, and a later rollback would put the
  // pre-push files over newer content.
  const held = readPushBlock(paths.keyFile);
  if (held !== undefined) {
    throw new CliError("the space " + spaceName + " is held by a push (" + held.reason + "): its work tree is left as it is. " + pushBlockHint(held, fleetId, spaceName));
  }
  // A device marked stale is looked at again here too (as the agent does): the fleet that has it after all takes the mark off; otherwise the sync says so.
  if (deviceIsStale(loadConfig(configPath).devices[deviceId])) {
    if (!(await recheckStaleDevice(configPath, undefined, { deviceId, token: deviceToken }, gateway, fleetId))) {
      throw new CliError(
        "this space's device is no longer in the fleet " + fleetId + " (it is marked stale here)",
        "Rejoin with a new code from the owner ('prime fleets invite " + fleetId + "' on the owner's machine), then: prime spaces create --fleet " + fleetId + " --code -",
      );
    }
  }
  const role = await fetchRole(creds, fleetId);
  if (!role.member) {
    // A device the fleet has no place for: the fleet was deleted, or this device was removed from it (a gateway says the same of both, and none of it is signed).
    // Only this device's entry is marked, so that the next join starts from a new identity; no key, pin or state is deleted for an answer.
    if ((await fleetStanding(gateway, { deviceId, token: deviceToken }, fleetId)) === "none") {
      try {
        markDeviceStale(configPath, undefined, deviceId, gateway);
      } catch {
        // the answer below is what matters; a join checks the identity again
      }
      throw new CliError(
        "this space's device is no longer in the fleet " + fleetId + " (the fleet was deleted, or this device was removed from it)",
        "The device is marked stale here; nothing was deleted. Rejoin with a new code from the owner ('prime fleets invite " + fleetId + "' on the owner's machine), then: prime spaces create --fleet " + fleetId + " --code -",
      );
    }
    throw new CliError("this device is not a member of the fleet " + fleetId);
  }

  const state = readFleetState(configPath, fleetId, spaceName);

  // Take a place in the fleet first. The lease is short-lived, so a member
  // that has not spoken for a while has to take it again before it may write.
  const placed = await bootstrap(creds, fleetId);
  if ((wholeTree || allowEmpty || allowMassDelete) && !placed.primary) {
    throw new CliError("this device is not the primary of the fleet " + fleetId + ", and only the primary publishes: run this where the fleet's primary is ('prime fleets status " + fleetId + " --space " + spaceName + "' says which it is)");
  }
  if (placed.primary) {
    // A snapshot is taken every round: it is what says whether there is
    // anything to publish at all.
    // Only the tree is wanted here; the ref of a published sequence is
    // left to the publish that makes it.
    const snap = await snapshot({ work: paths.work, gitDir: paths.gitDir, base: state.base ?? null, treeOnly: true });

    // Nothing changed in the workspace and nobody joined: publishing the
    // same tree again would cost a pack and a write for nothing. But a
    // member that has just joined needs a snapshot sealed for it, so the
    // membership is part of the question.
    // The roster is part of the question: a member that joined, or that came
    // back with a new key, needs a snapshot sealed for it.
    const members = await fetchMemberKeys(creds, fleetId);
    const roster = rosterOf(members);
    if (state.tree !== undefined && !force && !wholeTree) {
      if (roster === (state.roster ?? "") && snap.tree === state.tree) {
        return "unchanged";
      }
    }

    const result = await publish(
      creds,
      fleetId,
      paths,
      state.base ?? null,
      state.seq ?? 0,
      state.memberCount ?? 0,
      state.roster,
      withChain(state, wholeTree || allowEmpty || allowMassDelete ? { ...(wholeTree ? { wholeTree: true } : {}), ...(allowEmpty ? { allowEmpty: true } : {}), ...(allowMassDelete ? { allowMassDelete: true } : {}) } : undefined),
    );
    writeFleetState(configPath, fleetId, spaceName, {
      ...state,
      base: result.commit,
      seq: result.seq,
      memberCount: result.members,
      roster: result.roster,
      sinceWhole: result.sinceWhole,
      // Remember the tree, so the next round knows there is nothing to do.
      tree: snap.tree,
    });
    return "published " + result.seq + (wholeTree ? " (whole tree)" : "");
  }

  // A mirror that was edited locally cannot be updated without losing the
  // edit, so the edit is moved aside first - the same rule the agent follows.
  // (Under the work tree's lock, and against the state as it is now: an apply by the agent that
  // finished since the state was read above is the fleet's own write, not an edit.)
  if (state.tree !== undefined) {
    await withApplyLock(paths.gitDir, async () => {
      const now = readFleetState(configPath, fleetId, spaceName);
      if (now.tree === undefined) return;
      const local = await snapshot({ work, gitDir: paths.gitDir, base: now.base ?? null, treeOnly: true });
      if (local.tree !== now.tree) {
        const moved = await preserveLocalChange(work, paths.gitDir, now.tree, { base: now.base ?? null });
        if (moved.moved > 0) {
          // Said loudly, and kept where `prime fleets status` finds it.
          const lines = recordKept(paths.keyFile, { how: "sync", to: moved.to, moved: moved.moved, bytes: moved.bytes, sample: moved.sample });
          for (const line of lines) process.stderr.write("prime: fleet " + fleetId + ": " + spaceName + ": " + line + "\n");
        }
      }
    });
  }
  // What a lazy agent has already fetched is used, not downloaded again. The
  // state is recorded when the work tree has the newest snapshot, so a failure
  // leaves a state that still describes it.
  const pulled = await pull(
    creds,
    fleetId,
    paths,
    state.seq ?? 0,
    state.base ?? null,
    (step) => {
      writeFleetState(configPath, fleetId, spaceName, {
        ...state,
        seq: step.seq,
        base: step.commit,
        tree: step.tree,
        fetchedSeq: step.seq,
        fetchedCommit: step.commit,
        fetchedTree: step.tree,
        roster: step.roster ?? "",
        fetchedRoster: step.roster ?? "",
      });
    },
    positions(state).fetched,
  );
  if (pulled.applied) {
    return "applied " + pulled.seq;
  }
  // Nothing to apply, but the fleet may not know that: an earlier report may have
  // been lost, and a member the fleet thinks is behind cannot take the lease.
  if ((state.seq ?? 0) > 0) await reportApplied(creds, fleetId, state.seq ?? 0).catch(() => false);
  return "up to date";
}

/**
 * Keep a space in step with its fleet.
 *
 * With --watch it keeps going: it takes its place in the fleet, publishes
 * when it is the primary and pulls when it is a replica, until it is asked to
 * stop. A round that fails is reported and the next one is tried, because a
 * network that blinks is not a reason to give up on the fleet.
 */
export async function fleetsSync(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const spaceName = spaceArg(ctx);
  if (!spaceName) {
    throw new UsageError("missing --space", "Name the space that belongs to the fleet.");
  }
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (!space.fleet) throw new UsageError("the space \"" + spaceName + "\" is not in a fleet", "Create it with 'prime spaces create --fleet <id>'.");

  const work = space.work_dir;
  if (!work) throw new UsageError("the space has no work directory yet", "Start the space first.");
  const t = target(ctx, spaceName);
  if (!t.device || !t.deviceToken) {
    throw new UsageError("no device credentials for this space", "The space must be exposed to the gateway to take part in a fleet.");
  }
  if (!t.device || !t.deviceToken) {
    throw new UsageError("no device credentials for this space", "The space must be exposed to the gateway to take part in a fleet.");
  }

  const watch = bool(ctx.parsed, "watch");
  const whole = bool(ctx.parsed, "full");
  const allowEmpty = bool(ctx.parsed, "allow-empty");
  if (allowEmpty && watch) throw new UsageError("--allow-empty cannot be combined with --watch", "--allow-empty publishes an empty work dir once, on purpose. Run it on its own, then --watch as before.");
  const allowMassDelete = bool(ctx.parsed, "allow-mass-delete");
  if (allowMassDelete && watch) throw new UsageError("--allow-mass-delete cannot be combined with --watch", "--allow-mass-delete publishes a snapshot that deletes most of the fleet's files once, on purpose. Run it on its own, then --watch as before.");
  if (whole && watch) throw new UsageError("--full cannot be combined with --watch", "--full publishes the whole tree once. Run it on its own, then --watch as before.");
  if (!watch) {
    const what = await syncFleetSpace(ctx.configPath, fleetId, spaceName, space, bool(ctx.parsed, "force"), whole, allowEmpty, allowMassDelete);
    if (ctx.json) {
      printJson({ fleet: fleetId, space: spaceName, result: what });
      return;
    }
    ctx.out(what);
    return;
  }

  // Keep going until asked to stop.
  const intervalMs = Math.max(1, num(ctx.parsed, "interval") ?? 15) * 1000;
  let stopping = false;
  const stop = (): void => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  ctx.note(dim("watching " + fleetId + " for " + spaceName + ", every " + Math.round(intervalMs / 1000) + "s; press ctrl-c to stop"));
  while (!stopping) {
    try {
      const what = await syncFleetSpace(ctx.configPath, fleetId, spaceName, space, bool(ctx.parsed, "force"));
      if (what !== "unchanged" && what !== "up to date") ctx.note(green(what));
    } catch (err) {
      ctx.note(yellow("round failed: " + (err instanceof Error ? err.message : String(err))));
    }
    // Wait, but wake early if the agent is asked to stop.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      const onStop = (): void => {
        clearTimeout(timer);
        resolve(undefined);
      };
      process.once("SIGINT", onStop);
      process.once("SIGTERM", onStop);
    });
  }
  ctx.note(dim("stopped"));
}
/**
 * Take a place in the fleet.
 *
 * The lease is short-lived: a member that has not spoken for a while has to
 * take it again before it may write. The fleet decides whether it can.
 */
export async function bootstrap(creds: FleetCredentials, fleet: string): Promise<{ primary: boolean; catchUpTo?: number }> {
  const res = await fetch(creds.gateway + "/fleets/" + encodeURIComponent(fleet) + "/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json", "x-prime-device": creds.deviceId, "x-device-token": creds.deviceToken },
    body: JSON.stringify({ seals: true, ...capsBody() }),
    signal: AbortSignal.timeout(creds.timeoutMs ?? 120_000),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as { error?: string };
    throw new CliError("could not take a place in the fleet: " + (detail.error ?? res.status));
  }
  const body = (await res.json()) as { role?: string; catchUpTo?: number; reason?: unknown; hint?: unknown };
  // A fleet whose newest snapshot this build cannot read gives no place, and says what to do about it.
  if (body.reason === "upgrade-required") {
    throw new CliError(typeof body.hint === "string" && body.hint.trim() ? plainText(body.hint) : "this fleet's newest snapshot cannot be read by this build: update prime");
  }
  return { primary: body.role === "primary", ...(body.catchUpTo !== undefined ? { catchUpTo: body.catchUpTo } : {}) };
}

/** Where a member keeps its own state for a fleet, under prime's directory. */
export function fleetStateDir(configPath: string, fleetId: string, spaceName: string): string {
  const dir = join(dirname(configPath), "fleets", fleetId, spaceName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Where a member keeps the key that opens the snapshots sealed for it. */
export function fleetKeyFile(configPath: string, fleetId: string, spaceName: string): string {
  const dir = join(dirname(configPath), "fleets", fleetId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, spaceName + ".key");
}

export interface FleetMemberState {
  /** The sequence this member last published or applied. */
  seq?: number;
  /** The commit this member's store last held. */
  base?: string;
  /** How many members the last publish sealed for. */
  memberCount?: number;
  /** The members and their keys, so a member that changed is sealed again. */
  roster?: string;
  /** The tree of the last publish, so an unchanged workspace is not published again. */
  tree?: string;
  /** How the chain of deltas since the last whole tree stood after the last publish (see `SinceWhole`). */
  sinceWhole?: SinceWhole;
  /**
   * The fleet's push ledger as of the newest snapshot this member has taken in or published (see `PushLedgerState`): the pushes it
   * lists, carried into the next publish's sealed metadata, and when a loss of them was last seen (`ledger-broken`).
   */
  pushLedger?: PushLedgerState;
  /**
   * A replica that fetches ahead keeps what it has downloaded but not written out:
   * the newest snapshot in its store. Never behind `seq`; see fleet-replica.ts.
   */
  fetchedSeq?: number;
  fetchedCommit?: string;
  fetchedTree?: string;
  fetchedRoster?: string;
}

/** Where the member's state file says its work tree is, read when asked (see `MemberPaths.recorded`). */
export function recordedPosition(configPath: string, fleetId: string, spaceName: string): () => Position {
  return () => positions(readFleetState(configPath, fleetId, spaceName)).applied;
}

// What a publish that went through said of this member's position, when the state file could not be written (its lock
// was busy), in a file of its own that needs no lock: it is made by writing a new file and moving it into place, and
// it is read as part of the state until the state file says as much (see `readFleetState`). Without it a restart in
// between would find the fleet's head ahead of the state, take its own snapshot for another member's and pull it over
// what the person has changed since.
const PUBLISHED_FILE = "published.json";
const POSITION_KEYS = ["seq", "base", "tree", "roster", "memberCount"] as const;

/** Keep the position a publish returned, where a reader of the state finds it (no lock needed). */
export function recordPublished(configPath: string, fleetId: string, spaceName: string, position: FleetMemberState): void {
  const picked: FleetMemberState = {};
  for (const key of POSITION_KEYS) if (position[key] !== undefined) (picked as Record<string, unknown>)[key] = position[key];
  const dir = fleetStateDir(configPath, fleetId, spaceName);
  writeFileAtomic(join(dir, PUBLISHED_FILE), JSON.stringify(picked), 0o600, { durable: true });
}

function readPublished(dir: string): FleetMemberState | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, PUBLISHED_FILE), "utf8")) as FleetMemberState;
    return typeof raw.seq === "number" ? raw : undefined;
  } catch {
    return undefined;
  }
}

// Taken away only by a writer that has just written a position at or past the note's, and only under the lock: a writer
// that read the state before the note was made has an older position, and must leave the note for the next to write.
function dropPublishedCoveredBy(dir: string, written: FleetMemberState): void {
  const file = join(dir, PUBLISHED_FILE);
  if (!existsSync(file)) return;
  const note = readPublished(dir);
  if (note !== undefined && note.seq! > (written.seq ?? 0)) return;
  rmSync(file, { force: true });
}

/** Whether a position that a publish returned is waiting to be written into the state file. */
export function hasUnwrittenPosition(configPath: string, fleetId: string, spaceName: string): boolean {
  return existsSync(join(fleetStateDir(configPath, fleetId, spaceName), PUBLISHED_FILE));
}

/** The member's own record of how far it has got. */
export function readFleetState(configPath: string, fleetId: string, spaceName: string): FleetMemberState {
  const dir = fleetStateDir(configPath, fleetId, spaceName);
  const file = join(dir, "state.json");
  let state: FleetMemberState = {};
  try {
    if (existsSync(file)) state = JSON.parse(readFileSync(file, "utf8")) as FleetMemberState;
  } catch {
    state = {};
  }
  // A publish that was not written down yet is where the member is, when it is ahead of what the file says.
  const published = readPublished(dir);
  return published && published.seq! > (state.seq ?? 0) ? { ...state, ...published } : state;
}

/**
 * The state two writers meant, as one that never goes back.
 *
 * The agent and `prime fleets sync` both read the state, work for a while (a publish, a
 * download) and write it back, so a writer's copy may be older than what the other has
 * recorded since. Both positions only ever move forward: the work tree's (`seq`, `base`, `tree`
 * and what goes with them) and what the store holds (`fetched*`), so each group of `next` that is
 * behind what is on disk is replaced by the one on disk.
 */
export function mergeFleetState(disk: FleetMemberState, next: FleetMemberState): FleetMemberState {
  const out: FleetMemberState = { ...next };
  if ((disk.seq ?? 0) > (next.seq ?? 0)) {
    for (const key of ["seq", "base", "tree", "roster", "memberCount", "sinceWhole"] as const) {
      if (disk[key] === undefined) delete out[key];
      else (out as Record<string, unknown>)[key] = disk[key];
    }
  }
  // The push ledger is the newest one seen, and a loss it latched stays latched: a writer that read the state before another recorded a ledger does not put its older one back.
  if (disk.pushLedger !== undefined) {
    const mine = out.pushLedger;
    if (mine === undefined || disk.pushLedger.seq > mine.seq || (disk.pushLedger.seq === mine.seq && disk.pushLedger.brokenAt !== undefined && mine.brokenAt === undefined)) out.pushLedger = disk.pushLedger;
  }
  const floor = Math.max(out.fetchedSeq ?? 0, out.seq ?? 0);
  if ((disk.fetchedSeq ?? 0) > floor) {
    for (const key of ["fetchedSeq", "fetchedCommit", "fetchedTree", "fetchedRoster"] as const) {
      if (disk[key] === undefined) delete out[key];
      else (out as Record<string, unknown>)[key] = disk[key];
    }
  }
  return out;
}

// Take the lock on a state directory for the length of one read-and-write (a few milliseconds). The
// lock says whose it is (see dir-lock.ts): one whose holder is gone is broken at once, one older than
// ten seconds is a holder that hung, and a holder only ever releases its own. A writer that cannot
// get it in two seconds fails (and is tried again at the next round) rather than writing without it.
function withStateLock<T>(dir: string, fn: (held: HeldLock) => T): T {
  return withDirLockSync(join(dir, "state.lock"), fn, { waitMs: 2000, staleMs: 10_000 });
}

/**
 * Change part of a member's state: read it, apply `patch` and write it, under the lock, so a
 * change made by the other writer in between is not lost. The positions do not go back
 * (see `mergeFleetState`) unless `rewind` says that this is what is meant: a store that
 * lost what the state says it fetched has to start again from what it has.
 */
export function updateFleetState(
  configPath: string,
  fleetId: string,
  spaceName: string,
  patch: Partial<FleetMemberState>,
  opts: { rewind?: boolean } = {},
): FleetMemberState {
  const dir = fleetStateDir(configPath, fleetId, spaceName);
  return withStateLock(dir, (held) => {
    const disk = readFleetState(configPath, fleetId, spaceName);
    const wanted = { ...disk, ...patch };
    const next = opts.rewind ? wanted : mergeFleetState(disk, wanted);
    // A holder that was judged stale while it ran does not write over what another has written since.
    held.assert();
    writeFileAtomic(join(dir, "state.json"), JSON.stringify(next, null, 2), 0o600, { durable: true });
    dropPublishedCoveredBy(dir, next);
    return next;
  });
}

/**
 * Forget where a member was in a fleet: a member that joins a fleet starts from nothing, whatever an earlier membership
 * under the same name (of a fleet that was deleted and made again) left of its position, and of a publish that was never
 * written down. The work tree and the key are not touched.
 */
export function resetFleetState(configPath: string, fleetId: string, spaceName: string): void {
  const dir = fleetStateDir(configPath, fleetId, spaceName);
  withStateLock(dir, (held) => {
    held.assert();
    rmSync(join(dir, "state.json"), { force: true });
    rmSync(join(dir, PUBLISHED_FILE), { force: true });
  });
}

/**
 * Record a member's state. What is written never puts a position behind the one on disk
 * (see `mergeFleetState`), unless `replace` says the state is a new start (a space that
 * has just joined).
 */
export function writeFleetState(configPath: string, fleetId: string, spaceName: string, state: FleetMemberState, opts: { replace?: boolean } = {}): void {
  const dir = fleetStateDir(configPath, fleetId, spaceName);
  const file = join(dir, "state.json");
  // Written beside it and moved into place: the agent and `prime fleets sync` can
  // both write this file, and a reader that met a half-written one would take it
  // for no state at all (and apply the fleet again from nothing).
  withStateLock(dir, (held) => {
    const next = opts.replace ? state : mergeFleetState(readFleetState(configPath, fleetId, spaceName), state);
    // A pointer that older builds wrote to the last manifest: nothing reads it, and it goes when the file is next written.
    delete (next as Record<string, unknown>).manifest;
    held.assert();
    writeFileAtomic(file, JSON.stringify(next, null, 2), 0o600, { durable: true });
    dropPublishedCoveredBy(dir, next);
  });
}

// ---- the signed roster (see fleet-roster.ts and docs/fleets.md, "The signed roster") ----------------------

/** Where this machine keeps the owner key of a fleet: --owner-key, PRIME_FLEET_OWNER_KEY, or ~/.prime/fleet-owner/<gateway host>/<fleet>.ed25519.pem. */
export function ownerKeyPath(ctx: Ctx, fleetId: string, gateway: string): string {
  const given = str(ctx.parsed, "owner-key") ?? process.env.PRIME_FLEET_OWNER_KEY;
  if (given) return resolve(given);
  let host = "gateway";
  try {
    host = new URL(gateway).host;
  } catch {
    // a gateway that is not a URL has no host to name the directory by
  }
  return join(homedir(), ".prime", "fleet-owner", host.replace(/[^A-Za-z0-9._-]/g, "_"), fleetId + ".ed25519.pem");
}

/** The owner key of this fleet if this machine has one; a file that is there but is not a key is an error, not "none". */
function ownerKeyIfAny(ctx: Ctx, fleetId: string, gateway: string): OwnerKey | undefined {
  const file = ownerKeyPath(ctx, fleetId, gateway);
  return existsSync(file) ? readOwnerKey(file) : undefined;
}

/** Read the owner key this command needs, saying where it looked and what to do when it is not there. */
function requireOwnerKey(ctx: Ctx, fleetId: string, gateway: string): OwnerKey {
  try {
    return readOwnerKey(ownerKeyPath(ctx, fleetId, gateway));
  } catch (err) {
    if (err instanceof RosterError) throw new CliError(err.message, "The roster of " + fleetId + " is signed: it is changed only where its owner key is.");
    throw err;
  }
}

function parseInvite(text: string): { code: string; ownerFp?: string } {
  try {
    return parseInviteCode(text);
  } catch (err) {
    if (err instanceof RosterError) throw new UsageError(err.message, "Pass the code as 'prime fleets invite' printed it.");
    throw err;
  }
}

/** A member that pinned another owner key for this fleet does not take an invite that names a different one. */
function refuseOtherPin(keyFile: string, ownerFp: string): void {
  const pinned = FleetTrust.ownerPinned(keyFile);
  if (pinned !== undefined && pinned !== ownerFp.replace(/[\s-]/g, "").toUpperCase()) {
    throw new CliError(
      "this machine pinned another owner key for this fleet (" + pinned + "), and the invite names " + ownerFp,
      "If the operator really made a new key, pin it first: prime fleets trust pin <fleet> --space <name> --owner <fingerprint>.",
    );
  }
}

/** What the gateway says of the way an invite is made: chain mode (an entry of the roster, no human needed to admit) or only held. */
interface InviteAdvice {
  chain: boolean;
  reason?: "flag-off" | "members-lack-cap" | string;
  /** The members that lack the cap, named to the operator and the owner only. */
  members?: string[];
  count?: number;
}

interface RosterState {
  mode: "open" | "signed";
  incarnation?: string;
  entries: SignedEntry[];
  /** Absent: a gateway from before invites, which takes none. */
  invites?: InviteAdvice;
  chainBudget?: { used: number; max: number };
}

/** The roster as the gateway keeps it. A gateway that has none says 404: the roster is then open, as it always was. */
async function getRosterState(t: FleetTarget, fleetId: string, after?: number): Promise<RosterState> {
  const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/roster" + (after !== undefined ? "?after=" + after : ""));
  if (res.status === 404 || res.status === 405) return { mode: "open", entries: [] };
  failOn(res.status, res.json, "could not read the roster");
  const entries: SignedEntry[] = [];
  for (const raw of Array.isArray(res.json?.entries) ? res.json.entries : []) {
    try {
      entries.push(checkSigned(raw));
    } catch (err) {
      throw new CliError("the gateway sent a roster entry that is not one: " + (err instanceof Error ? err.message : String(err)));
    }
  }
  const advice = res.json?.invites;
  const budget = res.json?.chainBudget;
  return {
    mode: res.json?.mode === "signed" ? "signed" : "open",
    ...(typeof res.json?.incarnation === "string" ? { incarnation: res.json.incarnation } : {}),
    entries,
    ...(advice && typeof advice === "object" && typeof advice.chain === "boolean"
      ? { invites: { chain: advice.chain, ...(typeof advice.reason === "string" ? { reason: advice.reason } : {}), ...(Array.isArray(advice.members) ? { members: advice.members.filter((m: unknown): m is string => typeof m === "string") } : {}), ...(typeof advice.count === "number" ? { count: advice.count } : {}) } }
      : {}),
    ...(budget && Number.isSafeInteger(budget.used) && Number.isSafeInteger(budget.max) ? { chainBudget: { used: budget.used, max: budget.max } } : {}),
  };
}

/** Whether the gateway was said not to tell the head (once per run); a test puts it back. */
export const headWarning = { said: false };

/**
 * The snapshot the fleet is at, as the gateway's roster answer says it (`headSeq`: the operator's credential cannot read `/head`, a member's can). A gateway from
 * before that field is asked for `/head`; when that is refused too, there is no way to know, 0 is used with one warning (an invite is then dated from the start
 * of the fleet, which the gateway's own checks still bound), and an `add` that is below its floor is answered with the head, which the caller signs again with (`hint`).
 */
async function headSeqOf(t: FleetTarget, fleetId: string, hint?: number): Promise<number> {
  if (hint !== undefined) return hint;
  const base = "/fleets/" + encodeURIComponent(fleetId);
  // `after` past the end of the chain: the answer is the head and the advice, without the entries.
  const roster = await call(t, "GET", base + "/roster?after=" + Number.MAX_SAFE_INTEGER);
  const told = roster.json?.headSeq;
  if (roster.status < 400 && typeof told === "number" && Number.isSafeInteger(told) && told >= 0) return told;
  const res = await call(t, "GET", base + "/head");
  if (res.status === 404) return 0;
  if (res.status === 403) {
    if (!headWarning.said) {
      headWarning.said = true;
      process.stderr.write("this gateway does not say which snapshot the fleet is at to the operator's credential: what is signed against it is dated from the start (update the gateway)\n");
    }
    return 0;
  }
  failOn(res.status, res.json, "could not read the head");
  const seq = res.json?.head?.seq;
  return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
}

/** What a `head-moved` answer says the head is, for the entry to be signed again with. */
const movedTo = (json: Record<string, unknown> | undefined): number | undefined => (typeof json?.head === "number" && Number.isSafeInteger(json.head) ? json.head : undefined);

/** Check a chain the gateway sent, as the operator: it must be the fleet's, and signed from the key this machine holds. */
function verifiedForOwner(chain: SignedEntry[], fleetId: string, owner: OwnerKey, incarnation?: string): VerifiedRoster {
  let v: VerifiedRoster;
  try {
    v = verifyChain(chain, { fleet: fleetId, ...(incarnation !== undefined ? { incarnation } : {}) });
  } catch (err) {
    if (err instanceof RosterError) throw new CliError("the roster the gateway keeps is not valid: " + err.message);
    throw err;
  }
  if (v.owner !== owner.publicKey) {
    throw new CliError(
      "this fleet's roster is signed by the owner key " + ownerFingerprint(v.owner) + ", and the key on this machine is " + ownerFingerprint(owner.publicKey),
      "Use the machine that holds the key, or --owner-key <file>.",
    );
  }
  return v;
}

/** Sign the next entry of a chain and have the gateway take it; returns the chain's new head. */
async function postEntry(
  t: FleetTarget,
  fleetId: string,
  owner: OwnerKey,
  head: { n: number; hash: string } | null,
  incarnation: string,
  f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at">,
): Promise<{ res: Awaited<ReturnType<typeof call>>; entry: RosterEntry; signed: SignedEntry }> {
  const entry = makeEntry({ ...f, fleet: fleetId, incarnation, n: head ? head.n + 1 : 0, prevHash: head ? head.hash : null, at: Date.now() });
  const signed: SignedEntry = { entry, sig: signEntry(entry, owner.privateKeyPem) };
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/roster", signed);
  return { res, entry, signed };
}

async function appendEntry(
  t: FleetTarget,
  fleetId: string,
  owner: OwnerKey,
  head: { n: number; hash: string } | null,
  incarnation: string,
  f: Omit<Parameters<typeof makeEntry>[0], "fleet" | "incarnation" | "n" | "prevHash" | "at">,
): Promise<{ n: number; hash: string; signed: SignedEntry }> {
  const { res, entry, signed } = await postEntry(t, fleetId, owner, head, incarnation, f);
  // The genesis is the operator's to send (the gateway refuses a device's, even the owner device's).
  if (res.status === 403 && entry[6] === "genesis") {
    throw new CliError("the gateway did not take the genesis entry of the roster: only the operator may start a signed roster", "Run this with the operator's credential (--operator-token or PRIME_FLEET_OPERATOR_TOKEN, or --sso), not a device's. The owner key file is kept.");
  }
  failOn(res.status, res.json, "the gateway did not take the roster entry " + entry[3] + " (" + entry[6] + ")");
  return { n: entry[3], hash: entryHash(signed), signed };
}

const shortKey = (b64u: string | null | undefined): string => (b64u ? ownerFingerprint(b64u).slice(0, 11) : "-");

/**
 * Approve a request in a fleet whose roster is signed: the operator's approval is an `add` entry (or, for a device that is a
 * member already and asks for a new key, a `rotate`). What is signed is what the gateway offers, so it is signed only for the key
 * the operator names: `--key` is the fingerprint the joining machine itself prints, taken to the operator by another way than
 * through the gateway. A plain approve is never a key change: that takes `--rotate` as well.
 */
async function approveSigned(ctx: Ctx, t: FleetTarget, fleetId: string, deviceId: string, key: string | undefined): Promise<void> {
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  const state = await getRosterState(t, fleetId);
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  const pendingRes = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/pending");
  failOn(pendingRes.status, pendingRes.json, "could not list the requests");
  const request = ((pendingRes.json.pending ?? []) as Array<{ deviceId: string; pubkey?: string; spub?: string; role?: string; keyChange?: boolean }>).find((p) => p.deviceId === deviceId);
  const asked = askedRole(ctx.parsed);
  // A member that is in the roster and has no request waiting: what is asked is its role, which is an entry of its own.
  if (!request && asked !== undefined) {
    const there = liveMembers(v).find((m) => m.device === deviceId);
    if (there) return changeRoleSigned(ctx, t, fleetId, owner, v, there, asked);
  }
  if (!request) throw new CliError("no request from " + deviceId + " is waiting", "'prime fleets pending " + fleetId + "' lists them.");
  // A member's request for a new key is an entry of its own (a rotate), and a role is another: one command does not sign both,
  // because what the operator compared is the key, and a role signed along with it would be one nobody looked at.
  if (request.keyChange === true && asked !== undefined) {
    throw new CliError(
      deviceId + " has a request for a new key waiting, and a role is not changed together with a key",
      "Approve the key first ('prime fleets approve " + fleetId + " --member " + deviceId + " --key <fingerprint> --signing-key <fingerprint> --rotate'), then change the role ('prime fleets approve " + fleetId + " --member " + deviceId + " --role " + asked + "').",
    );
  }
  if (!request.pubkey) throw new CliError("the request of " + deviceId + " offers no key to seal snapshots for");
  if (!request.spub) {
    throw new CliError(
      "the request of " + deviceId + " offers no signing key",
      "The roster names each member's signing key. Upgrade prime on that machine to a release that makes one, and ask again.",
    );
  }
  const fp = keyFingerprintOf(request.pubkey);
  const spubFp = ownerFingerprint(request.spub);
  const live = liveMembers(v).find((m) => m.device === deviceId);
  // What the operator asked for decides; a request that says nothing is admitted as what it asked to be.
  const role = asked ?? (request.role === "viewer" ? "viewer" : "member");
  const offered = deviceId + " offers the key " + fp + " and the signing key " + spubFp + ", as " + role;
  // The roster is signed with the owner key, so what goes into it is what the operator compared, not what the gateway lists.
  // Both keys go into the signed roster, so both are what the operator compared: a signing key the gateway chose would be the member's
  // identity for everything that member signs from then on.
  const signingKey = str(ctx.parsed, "signing-key");
  if (key === undefined || signingKey === undefined) {
    throw new CliError(
      "this roster is signed: " + offered + ", and the gateway is the one saying so",
      "Compare both with what 'prime fleets members " + fleetId + "' (or 'prime fleets status') prints on that machine itself, in full, and then: prime fleets approve " + fleetId + " --member " + deviceId + " --key <key> --signing-key <signing key>" + (live ? " --rotate" : ""),
    );
  }
  if (key !== fp) throw new CliError("the key of the request is " + fp + ", not " + key + ": it is not the one you compared (or it was replaced since)");
  const plain = (f: string): string => f.replace(/-/g, "").toUpperCase();
  if (plain(signingKey) !== plain(spubFp)) {
    throw new CliError("the signing key of the request is " + spubFp + ", not " + signingKey + ": it is not the one you compared (or it was replaced since)", "Nothing was signed.");
  }
  if (live && !bool(ctx.parsed, "rotate")) {
    throw new CliError(deviceId + " is a member already, and this request is for another key (" + fp + "): that is a key change, and takes --rotate", "Only if that machine really made a new key; the current key is " + (live.xpub ? keyFingerprintOf(live.xpub) : "unknown") + ".");
  }
  if (!live && bool(ctx.parsed, "rotate")) throw new CliError(deviceId + " is not a member of the signed roster: --rotate is for a member's new key");
  // Where the roster says this takes effect: the head, as the gateway says it, twice (it goes forward, and no further than it was).
  // A new member's place begins at the head (the gateway refuses a lower one), and a snapshot published meanwhile moves it: signed again.
  let seqAt = 0;
  let done: { n: number; hash: string; signed: SignedEntry } | undefined;
  let moved: number | undefined;
  for (let attempt = 0; done === undefined; attempt++) {
    const before = await headSeqOf(t, fleetId, moved);
    seqAt = await headSeqOf(t, fleetId, moved);
    if (seqAt < before) throw new CliError("the gateway's head went back from " + before + " to " + seqAt + " while this was being signed");
    const sent = await postEntry(t, fleetId, owner, v.head, v.incarnation, {
      op: live ? "rotate" : "add",
      device: deviceId,
      xpub: request.pubkey,
      spub: request.spub,
      ...(live ? {} : { role }),
      seqAt,
    });
    if (sent.res.status === 409 && headMoved(sent.res.json) && attempt < 3) {
      moved = movedTo(sent.res.json);
      continue;
    }
    failOn(sent.res.status, sent.res.json, "the gateway did not take the roster entry " + sent.entry[3] + " (" + sent.entry[6] + ")");
    done = { n: sent.entry[3], hash: entryHash(sent.signed), signed: sent.signed };
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, member: deviceId, role, entry: done.n, seqAt, ...(live ? { keyChanged: true } : {}) });
    return;
  }
  ctx.out(green(live ? "replaced the key of" : "admitted") + " " + deviceId + dim(" as " + role + "; entry " + done.n + " of the roster, effective from snapshot " + seqAt + ", signed with the owner key " + shortKey(owner.publicKey) + "; its key " + fp + ", signing key " + spubFp));
}

/**
 * Change the role of a member of a signed roster (a member to a viewer, or back): an entry of its own, effective from the head.
 * The gateway lets go of the lease a member that is made a viewer holds, and what it publishes after the head is not a member's.
 */
async function changeRoleSigned(ctx: Ctx, t: FleetTarget, fleetId: string, owner: OwnerKey, v: VerifiedRoster, there: { device: string; role: string }, role: "member" | "viewer"): Promise<void> {
  const deviceId = there.device;
  if (there.role === "owner") throw new CliError(deviceId + " owns the fleet, and its role is not changed here", "Remove it, and the fleet is handed to the longest-standing member that is not a viewer.");
  if (there.role === role) {
    if (ctx.json) printJson({ fleet: fleetId, member: deviceId, role, unchanged: true });
    else ctx.out(green("already") + " " + deviceId + dim(" a " + role));
    return;
  }
  let seqAt = 0;
  let done: { n: number; hash: string; signed: SignedEntry } | undefined;
  let head = v.head;
  for (let attempt = 0; done === undefined; attempt++) {
    const before = await headSeqOf(t, fleetId);
    seqAt = await headSeqOf(t, fleetId);
    if (seqAt < before) throw new CliError("the gateway's head went back from " + before + " to " + seqAt + " while this was being signed");
    const sent = await postEntry(t, fleetId, owner, head, v.incarnation, { op: "role", device: deviceId, role, seqAt });
    if (sent.res.status === 409 && headMoved(sent.res.json) && attempt < 3) continue;
    failOn(sent.res.status, sent.res.json, "the gateway did not take the roster entry " + sent.entry[3] + " (" + sent.entry[6] + ")");
    done = { n: sent.entry[3], hash: entryHash(sent.signed), signed: sent.signed };
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, member: deviceId, role, entry: done.n, seqAt });
    return;
  }
  ctx.out(green(role === "viewer" ? "made a viewer" : "made a member") + " " + deviceId + dim("  entry " + done.n + " of the roster, effective from snapshot " + seqAt + ", signed with the owner key " + shortKey(owner.publicKey)));
}

/** How far the sequence the gateway names for a fence may be above the head read after it: a publish that was in flight. */
const FENCE_SLACK = 1;

/**
 * Remove a member from a fleet whose roster is signed: the fleet is asked to fence it first, and the entry is signed with the
 * sequence the fence says. That sequence is the one part of a removal that has an effect (the key is a member's for snapshots up to it
 * and no further), so it is checked against the head read before the fence and after it: a gateway that names a later one would
 * keep a removed key publishing under the owner's signature.
 */
async function removeSigned(ctx: Ctx, t: FleetTarget, fleetId: string, deviceId: string, after?: () => Promise<Revoked>): Promise<void> {
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  const state = await getRosterState(t, fleetId);
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  if (!liveMembers(v).some((m) => m.device === deviceId)) throw new CliError(deviceId + " is not a member in the signed roster of " + fleetId);
  const headBefore = await headSeqOf(t, fleetId);
  // From the fence on, the fleet takes nothing more from that member, so the sequence it answers is the last it can publish at.
  const fenced = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/remove-fence", { deviceId });
  failOn(fenced.status, fenced.json, "could not fence the member");
  const seqAt = fenced.json?.seqAt;
  if (typeof seqAt !== "number" || !Number.isSafeInteger(seqAt) || seqAt < 0) throw new CliError("the gateway did not say at which sequence the member was fenced");
  const headAfter = await headSeqOf(t, fleetId);
  if (seqAt < headBefore || seqAt > headAfter + FENCE_SLACK) {
    throw new CliError(
      "the gateway fenced " + deviceId + " at snapshot " + seqAt + ", but the head was " + headBefore + " before and " + headAfter + " after: that is not a sequence it could have fenced at, and nothing was signed",
      "The member is fenced at the gateway now. Run this again; if the gateway answers the same, do not trust it.",
    );
  }
  const done = await appendEntry(t, fleetId, owner, v.head, v.incarnation, { op: "remove", device: deviceId, seqAt });
  // The witness keeps a removed key's slot until it is told: the entry is public, and posting it is the operator's.
  const witness = witnessUrl(ctx);
  let posted: string | undefined;
  if (witness) posted = await postRemoveToWitness(witness, v.entries[0]!, done.signed).then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)));
  const revoked = after ? await after() : undefined;
  if (ctx.json) {
    printJson({ fleet: fleetId, removed: deviceId, entry: done.n, seqAt, head: headAfter, ...(witness ? { witness: posted === undefined ? "posted" : "failed: " + posted } : {}), ...(revoked ? { revoked: revoked.revoked, ...(revoked.refused.length > 0 ? { refused: revoked.refused } : {}) } : {}) });
    if (revoked && revoked.refused.length > 0) throw new CliError("the member was removed, but its device was not revoked: " + revoked.refused[0]!.error);
    return;
  }
  ctx.out(green("removed") + " " + deviceId + " from " + fleetId + dim("  entry " + done.n + " of the roster, as of snapshot " + seqAt + " (the head is " + headAfter + ")"));
  if (!witness) ctx.out(yellow("the witness was not told") + dim(": prime fleets roster witness " + fleetId + " --witness <url>   (or --witness / PRIME_FLEET_WITNESS on this command)"));
  else if (posted !== undefined) ctx.out(yellow("the witness did not take the removal (" + posted + ")") + dim(": prime fleets roster witness " + fleetId + " --witness " + witness));
  else ctx.out(dim("the witness was told"));
  if (revoked) for (const line of revokedLines(revoked)) ctx.out(line);
  if (revoked && revoked.refused.length > 0) throw new CliError("the member was removed, but its device was not revoked: " + revoked.refused[0]!.error);
}

/** Where the witness is: --witness, or PRIME_FLEET_WITNESS. */
function witnessUrl(ctx: Ctx): string | undefined {
  const given = str(ctx.parsed, "witness") ?? process.env.PRIME_FLEET_WITNESS;
  if (!given) return undefined;
  try {
    const u = new URL(given);
    if (u.protocol !== "https:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") throw new Error("not https");
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    throw new UsageError("--witness is not a URL: " + given, "An https address, like https://witness.example.");
  }
}

/** `POST <witness>/w/<fleetKey>/remove` with `{genesis, entry, sig}`: public in the chain, so anyone may post it. */
async function postRemoveToWitness(witness: string, genesis: SignedEntry, removal: SignedEntry): Promise<void> {
  const res = await fetch(witness + "/w/" + encodeURIComponent(fleetKeyOf(genesis.entry)) + "/remove", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ genesis: genesis.entry, entry: removal.entry, sig: removal.sig }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error("the witness answered " + res.status + (await res.text().then((t) => " " + t.slice(0, 120), () => "")));
}

/** `prime fleets trust pin <fleet> --space <name> --owner <fingerprint>`: the owner key this member believes the roster of the fleet is signed by. */
async function fleetsTrustPin(ctx: Ctx, rawFleet: string): Promise<void> {
  const fleetId = requireFleetId(rawFleet);
  const spaceName = spaceArg(ctx);
  if (!spaceName) throw new UsageError("missing --space", "Name the space that belongs to the fleet.");
  const clear = bool(ctx.parsed, "clear");
  const fp = str(ctx.parsed, "owner");
  if (clear && fp) throw new UsageError("--clear and --owner do not go together");
  if (!clear && (!fp || !isFingerprint(fp))) {
    throw new UsageError("missing or malformed --owner", "The owner key's fingerprint, as 'prime fleets roster show' or 'prime fleets invite' prints it on the operator's machine (26 letters and digits).");
  }
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName);
  if (clear) {
    const before = FleetTrust.unpinOwner(keyFile);
    if (ctx.json) printJson({ fleet: fleetId, space: spaceName, cleared: before ?? null });
    else ctx.out(before ? green("this member no longer pins an owner key for " + fleetId) + dim(" (it had " + before + "); it believes the first signed roster it sees until it is pinned again") : "this member pinned no owner key for " + fleetId);
    return;
  }
  // A pin made before the roster is signed would make this member refuse the roster as it is now: pin after `roster init`.
  const seen = await getRosterState(target(ctx, spaceName), fleetId).catch((err: unknown) => {
    throw new CliError("could not check that the roster of " + fleetId + " is signed: " + (err instanceof Error ? err.message : String(err)), "A pin is made once the roster is signed; try again when the gateway answers.");
  });
  if (seen.mode !== "signed") {
    throw new CliError(
      "the roster of " + fleetId + " is not signed yet, so there is nothing for this key to be the owner of",
      "Pin it after the operator has run 'prime fleets roster init " + fleetId + "': a member that pinned a key refuses a roster that is not signed.",
    );
  }
  const { replaced } = FleetTrust.pinOwner(keyFile, fp!, true);
  if (ctx.json) {
    printJson({ fleet: fleetId, space: spaceName, owner: fp!.replace(/[\s-]/g, "").toUpperCase(), ...(replaced ? { replaced } : {}) });
    return;
  }
  ctx.out(green("this member believes the roster of " + fleetId + " only when it is signed by the owner key ") + bold(fp!.toUpperCase()));
  if (replaced) ctx.out(yellow("it had pinned " + replaced + " before"));
}

export const ROSTER_USAGE =
  "Usage: prime fleets roster init <fleet-id> [--owner-key <file>] [--yes --expect <digest>]\n" +
  "       prime fleets roster show <fleet-id> [--space <name>]\n" +
  "       prime fleets roster pin <fleet-id> --space <name> --owner <fingerprint> | --clear\n" +
  "       prime fleets roster witness <fleet-id> --witness <url> [--register-owner | --reprove <device>]\n" +
  "       prime fleets roster add-caller <fleet-id> --key <public-key> | --self [--label <text>]\n" +
  "       prime fleets roster remove-caller <fleet-id> --key <public-key> | --self\n" +
  "       prime fleets roster pin-caller <fleet-id> --owner <fingerprint> | --clear [--gateway <url>]";

/** `prime fleets roster init|show|pin` */
export async function fleetsRoster(ctx: Ctx): Promise<void> {
  const what = ctx.parsed.positionals[2] ?? "";
  const rawFleet = ctx.parsed.positionals[3] ?? "";
  switch (what) {
    case "init":
      return rosterInit(ctx, requireFleetId(rawFleet));
    case "show":
      return rosterShow(ctx, requireFleetId(rawFleet));
    case "pin":
      return fleetsTrustPin(ctx, rawFleet);
    case "witness":
      return rosterWitness(ctx, requireFleetId(rawFleet));
    case "add-caller":
      return rosterCaller(ctx, requireFleetId(rawFleet), "caller");
    case "remove-caller":
      return rosterCaller(ctx, requireFleetId(rawFleet), "caller-remove");
    case "pin-caller":
      return rosterPinCaller(ctx, requireFleetId(rawFleet));
    default:
      throw new UsageError("unknown roster command \"" + what + "\"", ROSTER_USAGE);
  }
}

interface MemberRow {
  deviceId: string;
  role?: string;
  pubkey?: string;
  spub?: string;
  label?: string;
  /** A second signing key the member was heard with during a roll-call (the gateway keeps the first). */
  spubConflict?: { spub: string; at: number };
}

/**
 * Put a fleet's roster under the owner key: a genesis entry that names the key, and an `add` for each member the gateway lists
 * now (what the operator has compared, one by one, with what each member's own machine prints). Without `--yes` nothing is signed
 * or sent: it shows what would be. Run again after a failure it goes on from where the gateway's chain ends.
 */
async function rosterInit(ctx: Ctx, fleetId: string): Promise<void> {
  const t = operatorTarget(ctx, spaceArg(ctx));
  const yes = bool(ctx.parsed, "yes");
  const file = ownerKeyPath(ctx, fleetId, t.gateway);
  const state = await getRosterState(t, fleetId);
  const membersRes = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/members");
  failOn(membersRes.status, membersRes.json, "could not read the members");
  const members = (membersRes.json.members ?? []) as MemberRow[];
  if (members.length === 0) throw new CliError("the fleet has no members to put in a roster");
  let incarnation = state.incarnation ?? (typeof membersRes.json.incarnation === "string" ? membersRes.json.incarnation : undefined);
  if (incarnation === undefined) {
    // The gateway names which fleet of this name this is on /role, too.
    const role = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/role");
    if (role.status === 200 && typeof role.json?.incarnation === "string" && role.json.incarnation) incarnation = role.json.incarnation;
  }
  if (incarnation === undefined) throw new CliError("the gateway does not say which fleet of this name this is (it has no signed roster yet): deploy a gateway that has one first");

  const unsigned = members.filter((m) => !m.pubkey || !m.spub);
  if (unsigned.length > 0) {
    throw new CliError(
      "these members have not told the gateway their keys: " + unsigned.map((m) => m.deviceId).join(", "),
      "The roster names each member's signing key. Upgrade prime on those machines to a release that makes one and let their agents run.",
    );
  }

  const twoKeys = members.filter((m) => m.spubConflict !== undefined);
  if (twoKeys.length > 0) {
    throw new CliError(
      "these members offered two signing keys: " + twoKeys.map((m) => m.deviceId).join(", "),
      "The one the gateway kept may be a planted one. 'prime fleets secure " + fleetId + "' shows both and takes --accept <device>=<fingerprint> for the one that is the machine's own.",
    );
  }

  // What is already there decides where this goes on from: a roster of another owner key is not ours to extend.
  let owner: OwnerKey | undefined = existsSync(file) ? readOwnerKey(file) : undefined;
  let head: { n: number; hash: string } | null = null;
  let known = new Set<string>();
  // A chain that is there is gone on from, whatever mode the gateway says it is in.
  if (state.mode === "signed" || state.entries.length > 0) {
    if (!owner) throw new CliError("this fleet's roster is already signed, and there is no owner key at " + file, "Use the machine that holds the key, or --owner-key <file>.");
    const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
    head = v.head;
    known = new Set(liveMembers(v).map((m) => m.device));
  }
  const todo = members.filter((m) => !known.has(m.deviceId));
  const ownerFp = owner ? ownerFingerprint(owner.publicKey) : undefined;

  if (!ctx.json) {
    ctx.out(bold("roster of " + fleetId) + dim("  incarnation " + incarnation));
    ctx.out(ownerFp ? "owner key " + bold(ownerFp) : "owner key " + dim("(will be made at " + file + ")"));
    ctx.out(table(["DEVICE", "ROLE", "KEY", "SIGNING KEY", ""], members.map((m) => [m.deviceId, m.role ?? "member", keyFingerprintOf(m.pubkey!), ownerFingerprint(m.spub!), known.has(m.deviceId) ? "in the roster" : "to add"])));
  }
  if (todo.length === 0 && head !== null) {
    if (ctx.json) printJson({ fleet: fleetId, ownerFingerprint: ownerFp, entries: head.n + 1, added: [] });
    else ctx.out(dim("every member is in the roster already"));
    return;
  }
  // What is signed is what was compared: the digest of the rows to add is what the operator takes from this run to the next.
  const digest = rowsDigest(todo);
  if (!yes) {
    if (ctx.json) printJson({ fleet: fleetId, ownerFingerprint: ownerFp ?? null, wouldAdd: todo.map((m) => m.deviceId), digest, signed: false });
    else {
      ctx.out("");
      ctx.out(yellow("nothing was signed or sent."));
      ctx.out("Compare each KEY and SIGNING KEY with what 'prime fleets members " + fleetId + "' prints on that member's own machine (not through the gateway), then sign exactly these rows:");
      ctx.out("  prime fleets roster init " + fleetId + " --yes --expect " + bold(digest));
    }
    return;
  }
  const expected = str(ctx.parsed, "expect");
  if (expected === undefined) {
    throw new CliError("--yes needs --expect <digest>: what you signed has to be what you compared", "Run this without --yes: it prints the rows and the digest to give.");
  }
  if (expected !== digest) {
    throw new CliError(
      "the members the gateway lists now are not the ones that were shown (digest " + digest + ", not " + expected + "), and nothing was signed",
      "A key or a role changed since the rows were compared. Run it again without --yes and compare them again.",
    );
  }

  if (!owner) owner = createOwnerKeyFile(file);
  const signed = await signMembersIn(t, fleetId, owner, incarnation, head, todo);
  head = signed.head;
  const added = signed.added;
  if (ctx.json) {
    printJson({ fleet: fleetId, ownerFingerprint: ownerFingerprint(owner.publicKey), entries: head.n + 1, added });
    return;
  }
  ctx.out("");
  ctx.out(green("the roster of " + fleetId + " is signed") + dim("  " + (head.n + 1) + " entries, " + added.length + " member(s) added"));
  ctx.out("Every member pins the owner key with: prime fleets trust pin " + fleetId + " --space <name> --owner " + ownerFingerprint(owner.publicKey));
}

// ---- `prime fleets secure`: put a fleet that exists under an owner key (see docs/fleets.md, "The signed roster") -----------------------

/** How `secure` waits for the members' keys: tests make it short. */
export const secureTiming = { pollMs: 5000 };
const DEFAULT_SECURE_WAIT_MS = 180_000;

interface SecureMember extends MemberRow {
  addedAt?: number;
  spubAt?: number;
  spubConflict?: { spub: string; at: number };
  caps?: string[];
}

/** A wait as a person writes it (`3m`, `90s`, `2500ms`, a number of seconds; 0 is no wait). */
function parseWait(text: string): number {
  const t = text.trim().toLowerCase();
  if (/^0+(\.0+)?(ms|s|m)?$/.test(t)) return 0;
  const ms = parseLease(t);
  return ms === null ? DEFAULT_SECURE_WAIT_MS : ms;
}

const shortWhen = (ms: number | undefined): string => (ms === undefined ? "-" : new Date(ms).toISOString().slice(0, 16).replace("T", " "));

/** The genesis (when the chain has none) and an `add` for each of these members, in this order; returns where the chain ends. */
async function signMembersIn(t: FleetTarget, fleetId: string, owner: OwnerKey, incarnation: string, from: { n: number; hash: string } | null, todo: MemberRow[]): Promise<{ head: { n: number; hash: string }; added: string[] }> {
  // The members that are there when the chain begins were members before it: their place is from the start, so that the snapshots they
  // published before this are theirs under the chain (the operator vouches for them by comparing their keys).
  const seqAt = 0;
  let head = from;
  if (head === null) {
    const g = await appendEntry(t, fleetId, owner, null, incarnation, { op: "genesis", seqAt, extra: owner.publicKey });
    head = { n: g.n, hash: g.hash };
  }
  const added: string[] = [];
  for (const m of todo) {
    const done = await appendEntry(t, fleetId, owner, head, incarnation, {
      op: "add",
      device: m.deviceId,
      xpub: m.pubkey!,
      spub: m.spub!,
      role: m.role === "owner" || m.role === "viewer" ? m.role : "member",
      seqAt,
    });
    head = { n: done.n, hash: done.hash };
    added.push(m.deviceId);
  }
  return { head, added };
}

/** Ask the gateway to open a roll-call (see api/README.md): a paused fleet's members tell their keys for ten minutes. */
async function openRollCall(ctx: Ctx, t: FleetTarget, fleetId: string): Promise<"open" | "not-paused" | "unknown"> {
  const res = await call(t, "POST", "/fleets/" + encodeURIComponent(fleetId) + "/roll-call", {});
  if (res.status === 200) {
    if (!ctx.json) ctx.out(dim("opened a roll-call: the members of the paused fleet tell their keys for the next 10 minutes"));
    return "open";
  }
  // A window opened a moment ago is still open.
  if (res.status === 429) return "open";
  if (res.status === 409) return "not-paused";
  if (res.status === 404 || res.status === 405) {
    ctx.note(yellow("this gateway has no roll-call: a member tells its key when its agent runs and the fleet is not paused"));
    return "unknown";
  }
  failOn(res.status, res.json, "could not open a roll-call");
  return "unknown";
}

/**
 * `prime fleets secure <fleet>`: put a fleet that exists under an owner key made on this machine. For a paused one too: a roll-call lets the members say their keys, the
 * table shows what would be signed (and refuses a member that offered two signing keys), and after a yes the genesis and an `add` for each member are signed,
 * this machine's caller key is put in, the owner is pinned for replies and registered at the witness. It signs old ops only, so every member can read the result.
 * The fleet is left as it was (a paused one stays paused): each member pins the owner key (`prime fleets trust pin`) before it is resumed.
 */
export async function fleetsSecure(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = operatorTarget(ctx, spaceArg(ctx));
  const yes = bool(ctx.parsed, "yes");
  const dry = bool(ctx.parsed, "compare");
  const waitMs = ctx.parsed.flags.has("wait") ? parseWait(String(ctx.parsed.flags.get("wait"))) : DEFAULT_SECURE_WAIT_MS;
  const without = new Set(strList(ctx.parsed, "without").flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean));
  const accepted = new Map<string, string>();
  for (const a of strList(ctx.parsed, "accept")) {
    const eq = a.indexOf("=");
    if (eq < 1 || !isFingerprint(a.slice(eq + 1))) throw new UsageError("--accept is <device>=<signing key fingerprint>", "As 'prime fleets members " + fleetId + "' prints the signing key on that machine.");
    accepted.set(a.slice(0, eq), normalizeFingerprint(a.slice(eq + 1)));
  }
  let expectCount: number | undefined;
  if (ctx.parsed.flags.has("expect")) {
    const raw = String(ctx.parsed.flags.get("expect"));
    if (!/^\d+$/.test(raw)) throw new UsageError("--expect is the number of members you expect to sign, as a number", "'prime fleets roster init' takes a digest instead.");
    expectCount = Number(raw);
  }
  // A yes with nobody comparing: the count of members that were compared binds it (as `roster init --yes` is bound by a digest).
  if (yes && !dry && expectCount === undefined) {
    throw new UsageError("--yes needs --expect <n>: the number of members you compared", "Run it once without --yes (or with --compare) to see the table, then: prime fleets secure " + fleetId + " --yes --expect <n>");
  }
  const file = ownerKeyPath(ctx, fleetId, t.gateway);

  // What is there decides where this goes on from: a roster of another owner key is not ours to extend.
  const state = await getRosterState(t, fleetId);
  let owner: OwnerKey | undefined = existsSync(file) ? readOwnerKey(file) : undefined;
  let head: { n: number; hash: string } | null = null;
  let known = new Set<string>();
  let verified: VerifiedRoster | undefined;
  let incarnation = state.incarnation;
  if (state.mode === "signed" || state.entries.length > 0) {
    if (!owner) throw new CliError("this fleet's roster is already signed, and there is no owner key at " + file, "Use the machine that holds the key, or --owner-key <file>.");
    verified = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
    head = verified.head;
    incarnation = verified.incarnation;
    known = new Set(liveMembers(verified).map((m) => m.device));
  }

  const listMembers = async (): Promise<SecureMember[]> => {
    const res = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/members");
    failOn(res.status, res.json, "could not read the members");
    if (incarnation === undefined && typeof res.json?.incarnation === "string") incarnation = res.json.incarnation;
    return (res.json?.members ?? []) as SecureMember[];
  };
  let members = await listMembers();
  if (members.length === 0) throw new CliError("the fleet has no members to put in a roster", "A fleet that has none is made signed: prime fleets create " + fleetId);
  const unknownWithout = [...without].filter((w) => !members.some((m) => m.deviceId === w));
  if (unknownWithout.length > 0) throw new UsageError("--without names a device that is not a member: " + unknownWithout.join(", "));

  // The members that have not told their keys: ask a paused fleet's members to (a roll-call) and wait for them.
  const lacking = (list: SecureMember[]): SecureMember[] => list.filter((m) => !without.has(m.deviceId) && !known.has(m.deviceId) && (!m.pubkey || !m.spub));
  let rollCall: "open" | "not-paused" | "unknown" | undefined;
  if (lacking(members).length > 0) {
    rollCall = await openRollCall(ctx, t, fleetId);
    const deadline = Date.now() + waitMs;
    let said = "";
    for (;;) {
      members = await listMembers();
      const waiting = lacking(members);
      if (waiting.length === 0) break;
      const line = "keys: " + (members.filter((m) => !without.has(m.deviceId)).length - waiting.length) + "/" + members.filter((m) => !without.has(m.deviceId)).length + ", waiting for " + waiting.map((m) => m.label ?? m.deviceId).join(", ");
      if (line !== said && !ctx.json) ctx.out(dim(line));
      said = line;
      if (Date.now() >= deadline) {
        throw new CliError(
          "these members have not told the gateway their keys: " + waiting.map((m) => m.deviceId).join(", ") + ". Nothing was signed.",
          "Is the agent running on each (prime fleets agent status), and is prime 26.11.53 or later on it? '--without <id>' leaves a member out of the roster; it joins again later with an invite.",
        );
      }
      await Bun.sleep(secureTiming.pollMs);
    }
  }

  const rows = members.filter((m) => !without.has(m.deviceId));
  const todo = rows.filter((m) => !known.has(m.deviceId));
  // A member that offered two signing keys is not signed, whatever --yes says: which one is its own is for the operator to find out on that machine.
  const conflicts = todo.filter((m) => m.spubConflict !== undefined && accepted.get(m.deviceId) !== normalizeFingerprint(ownerFingerprint(m.spub!)));
  if (!ctx.json) {
    ctx.out(bold("fleet " + fleetId) + dim("  " + (head === null ? "not signed yet" : "signed; " + todo.length + " member(s) to add")));
    ctx.out(
      table(
        ["DEVICE", "LABEL", "ROLE", "KEY", "SIGNING KEY", "FIRST SEEN", "KEYS SEEN", "CAPS", ""],
        rows.map((m) => [m.deviceId, m.label ?? "-", m.role ?? "member", keyFingerprintOf(m.pubkey!), ownerFingerprint(m.spub!), shortWhen(m.addedAt), shortWhen(m.spubAt), m.caps && m.caps.length > 0 ? m.caps.join(",") : "-", known.has(m.deviceId) ? "in the roster" : m.spubConflict ? "TWO SIGNING KEYS" : "to add"]),
      ),
    );
  }
  if (conflicts.length > 0) {
    for (const m of conflicts) {
      if (!ctx.json) {
        ctx.out(red(m.deviceId + " offered two signing keys") + ": the gateway kept " + bold(ownerFingerprint(m.spub!)) + " (first seen " + shortWhen(m.spubAt) + ") and was also offered " + bold(ownerFingerprint(m.spubConflict!.spub)) + " (" + shortWhen(m.spubConflict!.at) + ")");
        ctx.out("  on that machine: prime fleets members " + fleetId + " --space " + (m.label ?? "<space>") + "      the signing key it prints is its own; if it is " + ownerFingerprint(m.spub!) + ", then: --accept " + m.deviceId + "=" + ownerFingerprint(m.spub!));
      }
    }
    throw new CliError(conflicts.length + " member(s) offered two signing keys, and nothing was signed", "The key the gateway kept may be a planted one. Compare on each machine, then --accept <device>=<fingerprint> for the one that is its own.");
  }
  if (expectCount !== undefined && rows.length !== expectCount) {
    throw new CliError("the fleet has " + rows.length + " member(s) now, and --expect said " + expectCount + ": nothing was signed", "A member that you did not expect is a reason to look, not to sign.");
  }
  // A member from before the build that checks its own keys (M3) is told by nobody what keys the roster holds for it: so say, per member, what to check.
  const old = rows.filter((m) => !(m.caps ?? []).includes("invite1"));
  if (!ctx.json && old.length > 0) {
    ctx.out("");
    ctx.out(yellow("these members are from before 26.11.54 (they do not check which keys the roster names for them): compare what they print with the table") + dim(", on each machine, not through the gateway:"));
    for (const m of old) ctx.out("  prime fleets members " + fleetId + " --space " + (m.label ?? "<space>") + "      key " + keyFingerprintOf(m.pubkey!) + "   signing key " + ownerFingerprint(m.spub!));
  }
  if (todo.length === 0 && head !== null) {
    if (!ctx.json) ctx.out(dim("every member is in the roster already"));
  } else {
    if (dry) {
      if (ctx.json) printJson({ fleet: fleetId, wouldAdd: todo.map((m) => m.deviceId), signed: false });
      else ctx.out(yellow("nothing was signed or sent.") + dim("  (--compare shows only)"));
      return;
    }
    if (!yes) {
      if (!prompts().interactive()) {
        if (ctx.json) printJson({ fleet: fleetId, wouldAdd: todo.map((m) => m.deviceId), signed: false });
        else ctx.out(yellow("nothing was signed or sent: there is no terminal to ask at.") + dim("  Compare the rows, then run it again with --yes" + (expectCount === undefined ? " --expect " + rows.length : "") + "."));
        return;
      }
      if (!(await prompts().yesNo("Sign these " + todo.length + " member(s) into a roster of " + fleetId + "? (a signed fleet does not go back to an open one)"))) {
        ctx.out(dim("nothing was signed"));
        return;
      }
    }
  }
  if (incarnation === undefined) throw new CliError("the gateway does not say which fleet of this name this is (it has no signed roster yet): deploy a gateway that has one first");

  // What the gateway holds now, just before signing: a key offered after the table was read (while the operator was deciding) is not signed over.
  {
    const fresh = await listMembers();
    const moved = todo.filter((m) => {
      const f = fresh.find((x) => x.deviceId === m.deviceId);
      if (!f) return true;
      return f.spub !== m.spub || f.pubkey !== m.pubkey || (f.spubConflict !== undefined && accepted.get(f.deviceId) !== normalizeFingerprint(ownerFingerprint(f.spub!)));
    });
    if (moved.length > 0) {
      throw new CliError("the keys of " + moved.map((m) => m.deviceId).join(", ") + " changed after the table was shown, and nothing was signed", "Run it again and compare the new table.");
    }
  }
  if (!owner) owner = createOwnerKeyFile(file);
  const signed = await signMembersIn(t, fleetId, owner, incarnation, head, todo);
  head = signed.head;
  let callerAdded = false;
  if (!bool(ctx.parsed, "no-caller")) {
    // Where the chain ends now, as the gateway keeps it (a caller listed already is not listed twice).
    const after = await getRosterState(t, fleetId);
    const v = verifiedForOwner(after.entries, fleetId, owner, after.incarnation);
    const done = await ensureHostCaller(t, fleetId, owner, v);
    head = done.head;
    callerAdded = done.added;
  }
  const fp = ownerFingerprint(owner.publicKey);
  pinFleetOwner(t.gateway, fleetId, fp);
  const witness = await registerOwnerAtWitness(ctx, fleetId, owner);
  if (ctx.json) {
    printJson({ fleet: fleetId, ownerFingerprint: fp, entries: head.n + 1, added: signed.added, caller: callerAdded, witness: witness.status, rollCall: rollCall ?? null });
    return;
  }
  ctx.out("");
  ctx.out(green("the roster of " + fleetId + " is signed") + dim("  " + (head.n + 1) + " entries, " + signed.added.length + " member(s) added"));
  ctx.out("owner key " + bold(fp) + dim("  kept at " + file));
  if (callerAdded) ctx.out(green("this machine may call the fleet") + dim("  (caller " + hostCallerLabel() + ")"));
  sayWitnessOwner(ctx, fleetId, witness);
  ctx.out("pin it on every member" + (rollCall === "open" ? " before the fleet is resumed (it is still paused)" : "") + ", on that member's machine:");
  for (const m of rows) ctx.out("  prime fleets trust pin " + fleetId + " --space " + (m.label ?? "<space>") + " --owner " + fp + dim("     # " + m.deviceId));
}

/** A digest of the rows `roster init` would sign: what the operator compares and takes to the run that signs. */
function rowsDigest(rows: MemberRow[]): string {
  const sorted = rows
    .map((m) => [m.deviceId, m.pubkey ?? "", m.spub ?? "", m.role === "owner" || m.role === "viewer" ? m.role : "member"])
    .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("base64url").slice(0, 22);
}

/** Print the roster as the gateway keeps it, after checking it: the owner key, the head, who is in it. */
/** The owner this machine pinned to check a fleet's replies (what `create` and `join` pin), or undefined when there is none or the pins file is damaged. */
function pinnedCallerOwner(gateway: string, fleetId: string): string | undefined {
  try {
    return pinnedFleetOwner(gateway, fleetId)?.ownerFp;
  } catch {
    return undefined;
  }
}

async function rosterShow(ctx: Ctx, fleetId: string): Promise<void> {
  const spaceName = spaceArg(ctx);
  const t = target(ctx, spaceName);
  const state = await getRosterState(t, fleetId);
  if (state.mode !== "signed") {
    if (ctx.json) printJson({ fleet: fleetId, mode: "open" });
    else ctx.out("the roster of " + fleetId + " is not signed: the gateway keeps it, and a member takes its word");
    return;
  }
  // A member shows it against what it pinned and what it has seen.
  const keyFile = spaceName ? fleetKeyFile(ctx.configPath, fleetId, spaceName) : undefined;
  // The owner this machine believes: a member's pin (kept beside its key), or the pin of a machine that calls the fleet (`create`, `join` and
  // `roster pin-caller` make it). Both are this machine's own, and either is what the chain is checked against.
  const memberPin = keyFile ? FleetTrust.ownerPinned(keyFile) : undefined;
  const pinned = memberPin ?? pinnedCallerOwner(t.gateway, fleetId);
  let v: VerifiedRoster;
  try {
    v = verifyChain(state.entries, { fleet: fleetId, ...(pinned ? { ownerFp: pinned } : {}) });
  } catch (err) {
    if (err instanceof RosterError) throw new CliError("the roster the gateway keeps is not valid: " + err.message);
    throw err;
  }
  const live = liveMembers(v);
  if (ctx.json) {
    printJson({
      fleet: fleetId,
      mode: "signed",
      ownerFingerprint: ownerFingerprint(v.owner),
      pinned: pinned !== undefined,
      fleetKey: v.fleetKey,
      head: v.head,
      members: live.map((m) => ({ device: m.device, role: m.role, key: m.xpub ? keyFingerprintOf(m.xpub) : null, since: m.from })),
      callers: v.callers,
    });
    return;
  }
  ctx.out(bold(fleetId) + dim("  signed roster, " + v.entries.length + " entries, head " + v.head.hash.slice(0, 12)));
  ctx.out("owner key " + bold(ownerFingerprint(v.owner)) + (pinned ? green(memberPin ? "  (the one this member pinned)" : "  (the one this machine pinned)") : dim("  (not pinned on this machine: compare it with the operator's)")));
  ctx.out(table(["DEVICE", "ROLE", "KEY", "SINCE SNAPSHOT"], live.map((m) => [m.device, m.role, m.xpub ? keyFingerprintOf(m.xpub) : "-", String(m.from)])));
  if (v.callers.length > 0) ctx.out(dim("caller keys: " + v.callers.map((c) => c.label || shortKey(c.spub)).join(", ")));
}

/**
 * `prime fleets roster add-caller|remove-caller <fleet> --key <public key>`: the owner key signs a caller key into the roster, so that the
 * fleet's primary accepts tool calls signed by it for the fleet (`prime tools call fleet:<fleet>.<tool>`). A key id is not enough: the roster holds the
 * key, and 'prime devices callers' (or a refused call) prints it in full.
 */
async function rosterCaller(ctx: Ctx, fleetId: string, op: "caller" | "caller-remove"): Promise<void> {
  const self = bool(ctx.parsed, "self");
  const given = str(ctx.parsed, "key");
  if (self === (given !== undefined)) throw new UsageError("name the key with --key <public-key> or --self", ROSTER_USAGE);
  let raw: Buffer;
  if (self) {
    raw = loadOrCreateCallerKey().publicKey;
  } else {
    const parsed = parsePublicKey(given!);
    if (!parsed) throw new UsageError("that is not a public key", "Give the caller's public key: 43-44 characters of base64, as 'prime devices callers' or a refused call prints it. A key id alone is not enough.");
    raw = parsed;
  }
  const spub = raw.toString("base64url");
  const label = str(ctx.parsed, "label") ?? "";
  if (label.length > 100) throw new UsageError("--label is longer than 100 characters");
  const t = target(ctx, spaceArg(ctx));
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  const state = await getRosterState(t, fleetId);
  if (state.mode !== "signed" || state.entries.length === 0) throw new CliError("the roster of " + fleetId + " is not signed", "Run 'prime fleets roster init " + fleetId + "' first: only a signed roster lists callers.");
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  const listed = v.callers.find((c) => c.spub === spub);
  if (op === "caller" && listed && listed.label === label) {
    ctx.out(dim(keyIdOf(raw) + " is a caller of " + fleetId + " already" + (label ? " (" + label + ")" : "")));
    return;
  }
  if (op === "caller-remove" && !listed) throw new CliError(keyIdOf(raw) + " is not a caller in the signed roster of " + fleetId, "'prime fleets roster show " + fleetId + "' lists them.");
  const done = await appendEntry(t, fleetId, owner, v.head, v.incarnation, { op, spub, ...(op === "caller" ? { extra: label } : {}) });
  if (ctx.json) {
    printJson({ fleet: fleetId, [op === "caller" ? "added" : "removed"]: keyIdOf(raw), entry: done.n });
    return;
  }
  ctx.out(green(op === "caller" ? "allowed" : "removed") + " " + bold(keyIdOf(raw)) + (op === "caller" ? " to call the primary of " + fleetId + (label ? " (" + label + ")" : "") : " from the callers of " + fleetId) + dim("  entry " + done.n + " of the roster"));
}

/**
 * `prime fleets roster pin-caller <fleet> --owner <fingerprint> | --clear`: on a machine that calls the fleet (not a member of it), which owner key
 * the fleet's replies are checked against. The fingerprint is what `roster init` printed, or the one in the invite (`~<fingerprint>`); compare it
 * with the operator's. Without a pin the replies of the fleet are not authenticated, and the client says so.
 */
async function rosterPinCaller(ctx: Ctx, fleetId: string): Promise<void> {
  const gateway = normalizeGateway(str(ctx.parsed, "gateway") ?? ctx.config.defaults.gateway ?? process.env[ENV.gateway] ?? DEFAULT_GATEWAY);
  if (bool(ctx.parsed, "clear")) {
    const had = unpinFleetOwner(gateway, fleetId);
    if (ctx.json) printJson({ fleet: fleetId, gateway, cleared: had });
    else ctx.out(had ? "no owner is pinned for " + bold(fleetId) + " on this machine now" : dim("no owner was pinned for " + fleetId));
    return;
  }
  const given = str(ctx.parsed, "owner");
  if (given === undefined) throw new UsageError("missing --owner <fingerprint>", ROSTER_USAGE);
  // The fingerprint itself, or an invite code that carries it (`<code>~<fingerprint>`).
  const fp = given.includes("~") ? parseInvite(given).ownerFp : isFingerprint(given) ? normalizeFingerprint(given) : undefined;
  if (fp === undefined) throw new UsageError("that is not an owner key fingerprint", "It is 26 letters and digits, as 'prime fleets roster init' prints it.");
  const before = pinFleetOwner(gateway, fleetId, fp);
  if (ctx.json) {
    printJson({ fleet: fleetId, gateway, owner: fp, ...(before && before.ownerFp !== fp ? { replaced: before.ownerFp } : {}) });
    return;
  }
  ctx.out(green("pinned") + " owner " + bold(fp) + " for " + bold(fleetId) + dim(" on " + gateway) + (before && before.ownerFp !== fp ? yellow("  (it was " + before.ownerFp + ")") : ""));
  ctx.out(dim("replies of " + fleetId + " are now accepted as a member's only when the member's key in the owner's signed roster vouches for them"));
}

/** `prime fleets roster witness <fleet> --register-owner`: tell the witness this fleet's owner key may have a fleet there (what `create` and `secure` do when they can). */
async function rosterRegisterOwner(ctx: Ctx, fleetId: string, witness: string): Promise<void> {
  const gateway = resolveFleetTarget(ctx.config, { gateway: str(ctx.parsed, "gateway") }, spaceArg(ctx)).gateway;
  const owner = requireOwnerKey(ctx, fleetId, gateway);
  const done = await registerWitnessOwner(witness, owner.publicKey, ownerLabel(fleetId));
  if (done.status === "no-token") {
    throw new CliError("this machine has no admin token for the witness", "Put it in " + witnessAdminTokenFile() + " (mode 600) or " + WITNESS_ADMIN_TOKEN_ENV + ". It is the witness operator's, and a gateway never holds it.");
  }
  if (done.status === "failed") throw new CliError("the witness did not register the owner key: " + done.error);
  if (ctx.json) printJson({ fleet: fleetId, witness, owner: ownerFingerprint(owner.publicKey), registered: true });
  else ctx.out(green("registered the owner key " + ownerFingerprint(owner.publicKey) + " at the witness") + dim("  " + witness));
}

/**
 * `prime fleets roster witness <fleet> --reprove <device>`: the owner signs a `rotate` for a member with the keys it has. It changes nothing for the member
 * (the gateway sees that the keys are the same) and is not a change of the owner's key, so no invite is closed by it; it is an owner's proof of the member's place,
 * which the witness takes over a place a claim made first (a form of the witness's own that a squatter could have used before this member's first checkpoint).
 */
async function rosterReprove(ctx: Ctx, fleetId: string, deviceId: string): Promise<void> {
  const t = target(ctx, spaceArg(ctx));
  const owner = requireOwnerKey(ctx, fleetId, t.gateway);
  const state = await getRosterState(t, fleetId);
  const v = verifiedForOwner(state.entries, fleetId, owner, state.incarnation);
  const there = liveMembers(v).find((m) => m.device === deviceId);
  if (!there) throw new CliError(deviceId + " is not a member in the signed roster of " + fleetId);
  if (there.xpub === null || there.spub === null) throw new CliError(deviceId + " has no signing key in the roster, so there is nothing to prove");
  // A key change that waits for this member would be taken by the rotate (the gateway refuses it): answer that first.
  const pendingRes = await call(t, "GET", "/fleets/" + encodeURIComponent(fleetId) + "/pending");
  failOn(pendingRes.status, pendingRes.json, "could not list the requests");
  if (((pendingRes.json?.pending ?? []) as Array<{ deviceId: string; keyChange?: boolean }>).some((p) => p.deviceId === deviceId && p.keyChange === true)) {
    throw new CliError("a key change is waiting for " + deviceId + ": approve or decline it first", "'prime fleets pending " + fleetId + "' shows it; 'prime fleets approve " + fleetId + " --member " + deviceId + " --rotate ...' or 'prime fleets remove " + fleetId + " --member " + deviceId + " --key-change'.");
  }
  let done: { n: number } | undefined;
  let moved: number | undefined;
  for (let attempt = 0; done === undefined; attempt++) {
    const before = await headSeqOf(t, fleetId, moved);
    const read = await headSeqOf(t, fleetId, moved);
    if (read < before) throw new CliError("the gateway's head went back from " + before + " to " + read + " while this was being signed");
    // Not from before the place began: the head is not readable by the operator's credential, and the place's own start is the least it can say.
    const seqAt = Math.max(read, there.from);
    const sent = await postEntry(t, fleetId, owner, v.head, v.incarnation, { op: "rotate", device: deviceId, xpub: there.xpub, spub: there.spub, seqAt });
    if (sent.res.status === 409 && headMoved(sent.res.json) && attempt < 3) {
      moved = movedTo(sent.res.json);
      continue;
    }
    failOn(sent.res.status, sent.res.json, "the gateway did not take the roster entry " + sent.entry[3] + " (" + sent.entry[6] + ")");
    done = { n: sent.entry[3] };
  }
  if (ctx.json) printJson({ fleet: fleetId, reproved: deviceId, entry: done.n });
  else ctx.out(green("signed the place of " + deviceId + " again") + dim("  entry " + done.n + " of the roster, its keys are the same; its agent shows the witness this with its next checkpoint"));
}

/** `prime fleets roster witness <fleet> --witness <url>`: tell the witness of every removal in the chain (they are public; again is harmless). */
async function rosterWitness(ctx: Ctx, fleetId: string): Promise<void> {
  if (str(ctx.parsed, "reprove") !== undefined) return rosterReprove(ctx, fleetId, str(ctx.parsed, "reprove")!);
  const witness = witnessUrl(ctx);
  if (!witness) throw new UsageError("missing --witness", "The witness's address (or PRIME_FLEET_WITNESS).");
  if (bool(ctx.parsed, "register-owner")) return rosterRegisterOwner(ctx, fleetId, witness);
  const t = target(ctx, spaceArg(ctx));
  const state = await getRosterState(t, fleetId);
  if (state.entries.length === 0) throw new CliError("the roster of " + fleetId + " is not signed: there is nothing to tell the witness");
  let v: VerifiedRoster;
  try {
    v = verifyChain(state.entries, { fleet: fleetId });
  } catch (err) {
    if (err instanceof RosterError) throw new CliError("the roster the gateway keeps is not valid: " + err.message);
    throw err;
  }
  const removals = v.entries.filter((e) => e.entry[6] === "remove");
  const failed: string[] = [];
  for (const r of removals) {
    await postRemoveToWitness(witness, v.entries[0]!, r).catch((e: unknown) => failed.push(String(r.entry[7]) + ": " + (e instanceof Error ? e.message : String(e))));
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, witness, removals: removals.length, failed });
  } else {
    ctx.out(green("told the witness of " + (removals.length - failed.length) + " removal(s)") + (removals.length === 0 ? dim(" (there are none)") : ""));
    for (const f of failed) ctx.out(yellow("not taken: " + f));
  }
  if (failed.length > 0) throw new CliError("the witness did not take " + failed.length + " removal(s)");
}

// ---- the audit log (see docs/fleets.md, "Who did it") ----------------------------------------------------

/** What the fleet's audit log holds for one entry (the gateway's `AuditEntry`). */
export interface AuditRow {
  n: number;
  prev: string;
  at: number;
  actor: { kind: string; id?: string; email?: string };
  action: string;
  target?: string;
  detail?: Record<string, string | number | boolean | null>;
}

/** The `prev` of the first entry of a log. */
export const AUDIT_GENESIS = "0".repeat(64);

/** JSON with its keys in order and nothing undefined: the bytes the gateway hashes an entry as. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const parts: string[] = [];
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[k];
    if (v === undefined) continue;
    parts.push(JSON.stringify(k) + ":" + canonicalJson(v));
  }
  return "{" + parts.join(",") + "}";
}

/** The hash the next entry carries as its `prev`. */
export function auditEntryHash(entry: AuditRow): string {
  return createHash("sha256").update(canonicalJson(entry), "utf8").digest("hex");
}

/**
 * Whether these entries, in order, are a chain, and where it breaks: the number of the first entry whose number or `prev`
 * does not follow the one before. `prev` is what the first is expected to carry; null leaves the first unchecked (a page
 * from the middle of a log). The hash the last entry's successor will carry is returned for the next page.
 */
export function checkAuditChain(entries: AuditRow[], prev: string | null): { brokenAt: number | null; last: string | null } {
  let expect = prev;
  let n: number | undefined;
  for (const e of entries) {
    if ((expect !== null && e.prev !== expect) || (n !== undefined && e.n !== n + 1)) return { brokenAt: e.n, last: null };
    expect = auditEntryHash(e);
    n = e.n;
  }
  return { brokenAt: null, last: expect };
}

const isAuditRow = (v: unknown): v is AuditRow => {
  const e = v as AuditRow;
  return (
    !!e &&
    typeof e === "object" &&
    Number.isSafeInteger(e.n) &&
    e.n > 0 &&
    typeof e.prev === "string" &&
    typeof e.at === "number" &&
    typeof e.action === "string" &&
    !!e.actor &&
    typeof e.actor.kind === "string"
  );
};

const actorText = (a: AuditRow["actor"]): string => (a.email ?? a.id ?? "") ? a.kind + ":" + (a.email ?? a.id) : a.kind;
const detailText = (d: AuditRow["detail"]): string =>
  d
    ? Object.entries(d)
        .map(([k, v]) => k + "=" + String(v))
        .join(" ")
    : "";

/** The head of the log this machine last checked, kept so that a later read can tell a log that was cut back or rewritten. */
function auditPinFile(ctx: Ctx, gateway: string, fleetId: string): string {
  let host = "gateway";
  try {
    host = new URL(gateway).host;
  } catch {
    // not a URL: the name below is only a file name
  }
  return join(dirname(ctx.configPath), "fleet-audit", host.replace(/[^A-Za-z0-9._-]/g, "_") + "-" + fleetId + ".json");
}

function readAuditPin(file: string): { n: number; hash: string } | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { n?: unknown; hash?: unknown };
    return Number.isSafeInteger(raw.n) && (raw.n as number) > 0 && typeof raw.hash === "string" && /^[0-9a-f]{64}$/.test(raw.hash) ? { n: raw.n as number, hash: raw.hash } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `prime fleets log <fleet-id> [--after <n>] [--limit <n>] [--tail [<n>]] [--all]`
 *
 * What was done to the fleet, by whom, from the gateway's hash-chained log. Every entry names the hash of the one before, so
 * an entry removed, changed or moved shows at the next one, and the command says where the chain breaks (and fails). It also
 * remembers the head it last checked: a log that is shorter than that, or whose entry at that number is another, was cut back
 * or rewritten, and that is said too.
 */
export async function fleetsLog(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const t = target(ctx, spaceArg(ctx));
  const all = bool(ctx.parsed, "all");
  const wantAfter = num(ctx.parsed, "after");
  const limit = num(ctx.parsed, "limit");
  const tail = num(ctx.parsed, "tail") ?? 50;
  const base = "/fleets/" + encodeURIComponent(fleetId) + "/audit";
  const page = async (query: string): Promise<{ entries: AuditRow[]; head: { n: number; hash: string }; first: number; unrecorded?: number; pageMax: number }> => {
    const res = await call(t, "GET", base + query);
    if (res.status === 404) throw new CliError("this gateway has no audit log", "It predates the log; the operator deploys a newer gateway.");
    failOn(res.status, res.json, "could not read the log");
    const rows = Array.isArray(res.json?.entries) ? (res.json.entries as unknown[]) : [];
    if (!rows.every(isAuditRow)) throw new CliError("the gateway sent a log entry that is not one");
    const head = res.json?.head;
    if (!head || !Number.isSafeInteger(head.n) || typeof head.hash !== "string") throw new CliError("the gateway sent a log without its head");
    return { entries: rows, head, first: Number(res.json.first) || 0, ...(typeof res.json.unrecorded === "number" ? { unrecorded: res.json.unrecorded } : {}), pageMax: Number(res.json.limit) || 500 };
  };

  let entries: AuditRow[] = [];
  let head: { n: number; hash: string } | undefined;
  let first = 0;
  let unrecorded: number | undefined;
  if (all) {
    let after = wantAfter ?? 0;
    for (;;) {
      const got = await page("?after=" + after + "&limit=500");
      head = got.head;
      first = got.first;
      unrecorded = got.unrecorded;
      entries.push(...got.entries);
      if (got.entries.length === 0 || got.entries[got.entries.length - 1]!.n >= got.head.n) break;
      after = got.entries[got.entries.length - 1]!.n;
    }
  } else {
    // Without a position the newest entries; with one, the page after it.
    const got = wantAfter !== undefined ? await page("?after=" + wantAfter + (limit !== undefined ? "&limit=" + limit : "")) : await page("?tail=" + tail);
    entries = got.entries;
    head = got.head;
    first = got.first;
    unrecorded = got.unrecorded;
  }
  if (!head) throw new CliError("the gateway sent no log");

  // The chain inside what was read; the first entry is checked against the genesis only when it is the log's first.
  const firstRow = entries[0];
  const inside = checkAuditChain(entries, firstRow && firstRow.n === 1 ? AUDIT_GENESIS : null);
  let problem: string | null = inside.brokenAt !== null ? "the chain breaks at entry " + inside.brokenAt + ": an entry before it was removed, changed or moved" : null;
  // The newest entry is the head the gateway says it has.
  const lastRow = entries[entries.length - 1];
  if (!problem && lastRow && lastRow.n === head.n && inside.last !== head.hash) problem = "the head the gateway reports (entry " + head.n + ") is not the hash of its last entry";
  if (!problem && lastRow && lastRow.n > head.n) problem = "the log has entries past the head the gateway reports";

  // What this machine saw of the log before.
  const pinFile = auditPinFile(ctx, t.gateway, fleetId);
  const pinned = readAuditPin(pinFile);
  // Whether the entries read reach back to the one this machine pinned (so that the pin may move to the head read).
  let reachesPin = true;
  if (!problem && pinned) {
    if (head.n < pinned.n) problem = "the log is shorter than when it was last checked here (entry " + pinned.n + "): it was cut back";
    else {
      let seen = entries;
      const has = (n: number): boolean => seen.some((e) => e.n === n);
      // A page that does not hold the pinned entry (and the one after it, when there is one) says nothing about whether the log was
      // rewritten before it: a rewrite changes the hash of every entry from there on, the pinned one included. So those two are asked for.
      if (!has(pinned.n) || (head.n > pinned.n && !has(pinned.n + 1))) {
        try {
          seen = [...entries, ...(await page("?after=" + (pinned.n - 1) + "&limit=2")).entries];
        } catch (err) {
          if (!(err instanceof CliError)) throw err;
          reachesPin = false;
        }
      }
      const same = seen.find((e) => e.n === pinned.n);
      const next = seen.find((e) => e.n === pinned.n + 1);
      if (same && auditEntryHash(same) !== pinned.hash) problem = "entry " + pinned.n + " is not the one this machine checked before: the log was rewritten";
      else if (next && next.prev !== pinned.hash) problem = "entry " + next.n + " does not follow the entry " + pinned.n + " this machine checked before: the log was rewritten";
      // The gateway's archive may no longer serve the pinned entry: then nothing was checked against it, and the pin stays where it was.
      else if (!same) reachesPin = false;
    }
  }
  if (!problem && inside.last !== null && lastRow && lastRow.n === head.n && (!pinned || (head.n >= pinned.n && reachesPin))) {
    try {
      mkdirSync(dirname(pinFile), { recursive: true, mode: 0o700 });
      writeFileAtomic(pinFile, JSON.stringify({ n: head.n, hash: head.hash }) + "\n", 0o600);
    } catch {
      // Not being able to keep it only means the next read has nothing to compare with.
    }
  }
  const notChecked = pinned !== undefined && !problem && !reachesPin;

  if (ctx.json) {
    printJson({ fleet: fleetId, head, first, entries, verified: problem === null, ...(problem ? { problem } : {}), ...(unrecorded ? { unrecorded } : {}) });
  } else {
    if (entries.length === 0) ctx.out(dim("no entries" + (wantAfter !== undefined ? " after " + wantAfter : "")));
    else {
      ctx.out(
        table(
          ["N", "TIME", "ACTOR", "ACTION", "TARGET", "DETAIL"],
          entries.map((e) => [String(e.n), new Date(e.at).toISOString(), actorText(e.actor), e.action, e.target ?? "", detailText(e.detail)]),
        ),
      );
    }
    ctx.out(dim("head " + head.n + " " + head.hash.slice(0, 16) + (first > 1 ? "  (entries before " + first + " are in the gateway's archive)" : "")));
    if (unrecorded) ctx.out(yellow(unrecorded + " action(s) could not be written to the log"));
    if (!problem) ctx.out(green("chain intact") + dim(entries.length > 0 ? " over the " + entries.length + " entries shown" : ""));
    if (notChecked) ctx.out(yellow("not checked against the last read here (entry " + pinned!.n + "): the gateway did not give that entry. Run with --all"));
    else if (problem) ctx.out(yellow("BROKEN: " + problem));
  }
  if (problem) throw new CliError("the audit log does not verify: " + problem, "The gateway (or whoever holds it) changed the log. Do not rely on it.");
}

// ---- what the publish leaves out as secrets (see fleet-secrets.ts) --------------------------------------------

/** `prime fleets secrets list|allow|disallow <fleet-id> --space <name> [glob...]` */
export async function fleetsSecrets(ctx: Ctx): Promise<void> {
  const what = ctx.parsed.positionals[2] ?? "";
  const fleetId = requireFleetId(ctx.parsed.positionals[3] ?? "");
  const spaceName = spaceArg(ctx);
  const usage = "Usage: prime fleets secrets list|allow|disallow <fleet-id> --space <name> [<path or glob>...]";
  if (!["list", "allow", "disallow"].includes(what)) throw new UsageError("unknown secrets command \"" + what + "\"", usage);
  if (!spaceName) throw new UsageError("missing --space", "Name the space that belongs to the fleet.");
  const space = ctx.config.spaces[spaceName];
  if (!space) throw new UsageError("unknown space \"" + spaceName + "\"", "Run 'prime spaces list' to see the spaces.");
  if (space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId);
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName);
  const globs = ctx.parsed.positionals.slice(4);
  const current = readAllow(keyFile);
  if (what !== "list") {
    if (globs.length === 0) throw new UsageError("name the path or glob", usage);
    for (const g of globs) if (g.startsWith("/") || g.includes("..") || g.length > 512) throw new UsageError("not a path inside the work tree: " + g, "Paths are relative to the work tree, like src/.env or **/*.pem.");
    writeAllow(keyFile, what === "allow" ? [...current, ...globs] : current.filter((g) => !globs.includes(g)));
  }
  const allow = what === "list" ? current : readAllow(keyFile);
  if (ctx.json) {
    printJson({ fleet: fleetId, space: spaceName, gate: secretGateMode(), allow });
    return;
  }
  ctx.out(bold(fleetId) + dim("  secret gate: " + secretGateMode() + " (PRIME_FLEET_SECRET_GATE=off|warn|exclude)"));
  ctx.out(allow.length === 0 ? dim("nothing is allowed: files that look like secrets are left out of every snapshot") : "allowed to be published:\n" + allow.map((g) => "  " + g).join("\n"));
}

// ---- who made each snapshot (see fleet-actor.ts) ------------------------------------------------------------------

/**
 * `prime fleets snapshots <fleet-id> --space <name>`: the snapshots the fleet still holds, and for each who made it and what ran
 * for it, as the publisher said in the sealed metadata. It is read here, with this member's own key, from the manifests alone:
 * the gateway shows none of it, and no pack is fetched. It is what the publisher said, not proof: a member that is not honest
 * can write what it likes there.
 */
export async function fleetsSnapshots(ctx: Ctx): Promise<void> {
  const fleetId = requireFleetId(ctx.parsed.positionals[2] ?? "");
  const spaceName = spaceArg(ctx);
  if (!spaceName) throw new UsageError("missing --space", "The snapshots are opened with the key of one of this machine's spaces in the fleet.");
  const space = ctx.config.spaces[spaceName];
  if (!space || space.fleet !== fleetId) throw new UsageError("the space \"" + spaceName + "\" is not in the fleet " + fleetId, "Run 'prime spaces list' to see the spaces.");
  if (!space.gateway || !space.gateway_device || !space.remote_token) throw new CliError("the space " + spaceName + " has no gateway credentials");
  const creds: FleetCredentials = { gateway: space.gateway, deviceId: space.gateway_device, deviceToken: space.remote_token, timeoutMs: num(ctx.parsed, "timeout") ?? 120_000 };
  const keyFile = fleetKeyFile(ctx.configPath, fleetId, spaceName);
  if (!existsSync(keyFile)) throw new CliError("this space has no key in the fleet yet");
  const mine = [loadOrCreateKeyPair(keyFile), previousKeyPair(keyFile)].filter((k): k is NonNullable<typeof k> => k !== undefined);
  const role = await fetchRole(creds, fleetId).catch(() => undefined);
  const entries = (await fetchIndex(creds, fleetId, 0)) ?? [];
  const limit = num(ctx.parsed, "limit") ?? 20;
  const rows: Array<{ seq: number; at: number; by: string; actor?: SnapshotActor; opened: boolean; fromMember: boolean }> = [];
  // Who the fleet's roster says its members' keys are, now and as of those that left: a snapshot is shown as its publisher's only when
  // its sender is one of them at that sequence. (Read here without noting anything in the trust file: listing is not taking in.)
  // With a signed roster that is the chain, verified here against the owner key this member pinned: the gateway's list is not asked. A refused chain (a rollback, a fork) is said, and nothing is shown as a member's.
  let chain: VerifiedRoster | null | undefined;
  let chainProblem: string | undefined;
  try {
    chain = await FleetTrust.beside(keyFile).verifiedRoster(creds, fleetId);
  } catch (err) {
    chain = undefined;
    chainProblem = err instanceof Error ? err.message : String(err);
  }
  const roster = chain === null && chainProblem === undefined ? await fetchRoster(creds, fleetId).catch(() => undefined) : undefined;
  const listed = await mapLimit(entries.slice(-limit), 6, async (e) => fetchManifest(creds, fleetId, manifestIdOf(e.manifestKey)).catch(() => undefined));
  for (const m of listed) {
    if (!m) continue;
    const left = roster?.left.find((l) => l.pubkey === m.senderPublicKey);
    const fromMember = chain
      ? mayPublishAt(chain, m.senderPublicKey, m.seq)
      : roster !== undefined && (roster.keys.includes(m.senderPublicKey) || (left !== undefined && left.until >= m.seq));
    let actor: SnapshotActor | undefined;
    let opened = false;
    if (typeof m.meta === "string") {
      for (const k of mine) {
        const meta = openSnapshotMeta(m.wrapped, m.senderPublicKey, creds.deviceId, k.privateKey, role?.incarnation ?? m.incarnation, metaBindingOf(m, m.packHash, m.delta?.packHash ?? null), m.meta);
        if (meta) {
          opened = true;
          // What a key that is not a member's says of itself is not shown as anyone's.
          if (fromMember) actor = actorFrom(meta.actor);
          break;
        }
      }
    }
    rows.push({ seq: m.seq, at: m.createdAt, by: sealingKeyIdOf(m.senderPublicKey), ...(actor ? { actor } : {}), opened, fromMember });
  }
  if (ctx.json) {
    printJson({ fleet: fleetId, snapshots: rows });
    return;
  }
  const tools = (a?: SnapshotActor): string =>
    a?.tools ? a.tools.slice(0, 6).map((t) => t.tool + "×" + t.n + (t.caller === "local" ? "" : " (" + t.caller + ")")).join(", ") + (a.tools.length > 6 ? ", ..." : "") + (a.gap ? " (some calls missing)" : "") : a?.gap ? "(some calls missing)" : "";
  ctx.out(
    table(
      ["SEQ", "TIME", "SIGNED BY KEY", "SOFTWARE", "TOOLS RUN"],
      rows.map((r) => [String(r.seq), new Date(r.at).toISOString(), r.fromMember ? r.by : r.by + "  (not a member's key: unverified)", r.actor?.agent ?? (r.opened ? "-" : "(not readable here)"), tools(r.actor)]),
    ),
  );
  ctx.out(dim("what the publisher said of itself in the snapshot; nothing proves it. A key the roster does not name as a member's is marked, and what it says is not shown"));
  if (chainProblem) ctx.out(yellow("the signed roster was refused (" + chainProblem + "), so no key was checked as a member's"));
  else if (!chain && !roster) ctx.out(yellow("the roster could not be read, so no key was checked as a member's"));
}
