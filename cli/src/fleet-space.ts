// Putting a space into a fleet.
//
// A space in a fleet needs three things the gateway cannot give it by
// itself:
//
//   1. a device identity, so the fleet can tell who is calling;
//   2. membership, which takes an invite and an approval;
//   3. a work tree the host can see, so the agent can snapshot it.
//
// On the third point: a space normally keeps its work tree in a named volume,
// which only the container can see. A space in a fleet keeps it in a host
// directory bind-mounted into the container instead, because the
// synchronisation runs on the host.
//
// A new space joins the fleet and then takes its place: the first member
// with no state becomes the primary, and any other member fetches the
// current state before the container starts, so the space begins with the
// work already there.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Ctx } from "./context.ts";
import { CliError } from "./errors.ts";
import { loadOrCreateKeyPair, loadOrCreateSignKey, pull, publish, type MemberPaths } from "./fleet-agent.ts";
import { FleetTrust } from "./fleet-trust.ts";
import { capsBody, fetchRole, type FleetCredentials } from "./fleet-transport.ts";
import { fleetKeyFile, fleetStateDir, openSelfJoin, ownDeviceTokens, readFleetState, recordedPosition, resetFleetState, writeFleetState, type SelfJoin } from "./fleets.ts";
import { claimInvite, memberClaimKeys, noteRosterHead, recordJoin, registrationFor, type GivenCode } from "./fleet-claim.ts";
import type { InviteCode } from "./fleet-invite.ts";
import type { FleetRegistration } from "./connect.ts";
import { dim, yellow } from "./output.ts";

export interface FleetSpaceSetup {
  /** The device identity the space uses with the gateway. */
  deviceId: string;
  deviceToken: string;
  /** The role the space took in the fleet. */
  role: "primary" | "replica" | "pending";
  /** The host directory holding the work tree. */
  workDir: string;
  /** True when the space already holds the fleet's current state. */
  caughtUp: boolean;
  /** The sequence the space is at. */
  seq: number;
  /** Which fleet of that name the space joined (the gateway's incarnation of it), once it is a member. */
  incarnation?: string;
}

/** The host directory a fleet space keeps its work tree in. */
export function fleetWorkDir(ctx: Ctx, spaceName: string): string {
  const dir = join(ctx.configPath, "..", "spaces", spaceName, "work");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export interface FleetSpaceOptions {
  fleet: string;
  spaceName: string;
  gateway: string;
  deviceId: string;
  deviceToken: string;
  /** The invite code of the old kind, when the space is joining an existing fleet. */
  code?: string;
  /** The fingerprint of the fleet's owner key the invite named: pinned once the space has joined (see `FleetTrust.pinOwner`). */
  ownerFp?: string;
  /** A code of the new form: the space claims with it, and nobody has to be online (chain mode) or the owner's machine signs the `add` (held). */
  invite?: InviteCode;
  /** This machine holds the fleet's owner key: the space is its own, and the owner's side of its admission is done here. */
  selfJoin?: SelfJoin;
  /** True when the space is the first member and creates the fleet. */
  create: boolean;
  /** How long to wait for the publisher to publish a snapshot for this member. */
  waitMs?: number;
  /** How long to wait for the operator to admit this member. */
  approvalWaitMs?: number;
}


/** How a space joins a fleet: what code it has, and what a device made for it shows the gateway. */
export interface FleetJoinPlan {
  /** A code of the new form. */
  invite?: InviteCode;
  /** The old kind of code, and the owner fingerprint it carried. */
  code?: string;
  ownerFp?: string;
  /** This machine's own space, admitted by the owner key it holds. */
  selfJoin?: SelfJoin;
  registration?: FleetRegistration;
}

/**
 * Decide how a space joins before anything is made for it: a code of the new form is all it needs; with no code at all, a machine that holds the
 * fleet's owner key joins its own space (`openSelfJoin`, which makes the held invite now, so that the device can be registered with its proof); anything else
 * is the old way (a gateway code the operator approves, or a fleet this space makes).
 */
export async function planFleetJoin(ctx: Ctx, f: { fleet: string; gateway: string; given?: GivenCode }): Promise<FleetJoinPlan> {
  if (f.given?.kind === "pf1") return { invite: f.given.code, registration: registrationFor(f.given.code) };
  if (f.given?.kind === "legacy") return { code: f.given.code, ...(f.given.ownerFp !== undefined ? { ownerFp: f.given.ownerFp } : {}), registration: { id: f.fleet, code: f.given.code } };
  const self = await openSelfJoin(ctx, f.fleet, f.gateway);
  if (self) return { selfJoin: self, registration: registrationFor(self.code) };
  return {};
}

/**
 *  Put a space into a fleet and bring it up to date.
 *
 *  The order matters: the space joins first, because a space that is not a
 *  member has no standing in the fleet. Then it takes its place, and only
 *  then does it fetch the current state. A replica that fetched nothing
 *  would fork the fleet the moment it took over.
 *
 */
export async function setupFleetSpace(ctx: Ctx, opts: FleetSpaceOptions): Promise<FleetSpaceSetup> {
  const creds: FleetCredentials = {
    gateway: opts.gateway,
    deviceId: opts.deviceId,
    deviceToken: opts.deviceToken,
    timeoutMs: 120_000,
  };
  const workDir = fleetWorkDir(ctx, opts.spaceName);
  const paths: MemberPaths = {
    work: workDir,
    gitDir: fleetStateDir(ctx.configPath, opts.fleet, opts.spaceName),
    keyFile: fleetKeyFile(ctx.configPath, opts.fleet, opts.spaceName),
    recorded: recordedPosition(ctx.configPath, opts.fleet, opts.spaceName),
  };

  // The member's key pair exists before it joins, so the roster already
  // carries the key the primary will seal snapshots for.
  const keys = loadOrCreateKeyPair(paths.keyFile);

  // A device that is already a member does not join again: a create that
  // failed after the join is retried with the same device, and it must not
  // need a second invite.
  const already = await fleetCall(creds, "GET", "/fleets/" + encodeURIComponent(opts.fleet) + "/me", undefined);
  const isMember = already.status === 200 && already.json?.status === "member";
  const code = opts.invite ?? opts.selfJoin?.code;
  // A claim in chain mode puts the member in the roster at once: there is nobody to wait for.
  let admittedAtOnce = false;
  // Which fleet of the name a claim joined: the roster the code is for says it, so a space that waits for its admission is bound to it too.
  let claimedIncarnation: string | undefined;
  if (!isMember) {
    if (code) {
      const claimed = await claimInvite({
        creds,
        code,
        keysFor: (role) => {
          if (role === "caller") throw new CliError("this code is for a machine that only calls the fleet, not for a space", "Use it with: prime fleets join --code -");
          return memberClaimKeys(paths.keyFile, opts.deviceId);
        },
        label: opts.spaceName,
        ownDevices: () => ownDeviceTokens(ctx.config, opts.gateway),
      });
      // The owner's own space: its claim waits at the gateway for the owner key, which is here.
      if (opts.selfJoin && claimed.status === "pending") await opts.selfJoin.admit();
      // What a new membership records: it starts knowing nothing of the fleet (what an earlier one under this name left beside the key is not this
      // fleet's), then the owner key the code named, which fleet of the name this is (the genesis's), and the witness the invite named.
      recordJoin(paths.keyFile, creds, code, claimed, { space: opts.spaceName, say: (text) => ctx.note(dim("  " + text)) });
      admittedAtOnce = claimed.status === "member";
      claimedIncarnation = claimed.incarnation;
      // The same goes for where the member was in it.
      resetFleetState(ctx.configPath, opts.fleet, opts.spaceName);
    } else {
      if (opts.create) {
        // A fleet is never made from here: only the operator makes one, and a device is no operator (the gateway answers it 403 whether the fleet exists or not,
        // which reads as if it did not: "only the operator may create a fleet"). A gateway tells a device that is no member "none" for a fleet that exists
        // and for one that does not, so a space with no code is not sent to create what may be there already.
        if (already.status === 200) {
          throw new CliError(
            "the fleet " + opts.fleet + " has no place for this machine's device, and this machine has no code for it",
            "If the fleet exists, ask its owner for a code ('prime fleets invite " + opts.fleet + "' on the owner's machine), then: prime spaces create --name " + opts.spaceName + " --fleet " + opts.fleet + " --code -. If it does not exist, the operator makes it: prime fleets create " + opts.fleet,
          );
        }
        const created = await fleetCall(creds, "POST", "/fleets/" + encodeURIComponent(opts.fleet), {
          pubkey: keys.publicKey,
          spub: loadOrCreateSignKey(paths.keyFile).publicKey,
        });
        if (created.status === 403) {
          throw new CliError(
            "only the operator may create a fleet",
            "The operator makes the fleet (prime fleets create " + opts.fleet + ") and gives a code to every machine that joins it: prime spaces create --code -",
          );
        }
        if (created.status >= 400) {
          // The fleet already exists: this space joins it instead.
          await joinFleet(ctx, creds, opts);
        }
      } else {
        await joinFleet(ctx, creds, opts);
      }
      // A new membership starts knowing nothing of the fleet: what an earlier one under this name left
      // beside the key is not this fleet's. Only once it has been made: a join that failed changes nothing.
      FleetTrust.forget(paths.keyFile);
      // ... and then the owner key the invite named is pinned: before the forget it would be forgotten with the rest.
      if (opts.ownerFp !== undefined) FleetTrust.pinOwner(paths.keyFile, opts.ownerFp);
      // The same goes for where the member was in it: a position from the fleet that had this name before would be taken
      // for a place in this one (a head far ahead of the new fleet's, or a publish that was never written down).
      resetFleetState(ctx.configPath, opts.fleet, opts.spaceName);
    }
  }

  // The operator admits the member. The space waits for that: a space that
  // is not in the fleet yet cannot take its place in it.
  if (!isMember && !admittedAtOnce) {
    const deadline = Date.now() + (opts.approvalWaitMs ?? 180_000);
    for (;;) {
      const me = await fleetCall(creds, "GET", "/fleets/" + encodeURIComponent(opts.fleet) + "/me", undefined);
      if (me.status === 200 && me.json?.status === "member") break;
      if (Date.now() > deadline) break;
      await Bun.sleep(3000);
    }
  }

  const role = await fetchRole(creds, opts.fleet);
  if (!role.member) {
    return { deviceId: opts.deviceId, deviceToken: opts.deviceToken, role: "pending", workDir, caughtUp: false, seq: 0, ...(claimedIncarnation ? { incarnation: claimedIncarnation } : {}) };
  }
  // Which fleet of this name this is, learnt now that the member is in it (see `FleetTrust.pinAtJoin`).
  FleetTrust.pinAtJoin(paths.keyFile, role.incarnation);
  // A member that joined with a code reads the roster it joined in as a member does, so that the head it saw is the one it joined at.
  if (code) {
    await noteRosterHead(paths.keyFile, creds, opts.fleet).catch((err: unknown) => {
      if (err instanceof CliError) throw err;
      ctx.note(yellow("  could not read the roster as a member yet: " + (err instanceof Error ? err.message : String(err))));
    });
  }

  // Take a place in the fleet. The fleet decides: the first member with no
  // state becomes the primary, any other member becomes a replica.
  // The name goes with it, so the fleet's list shows the space by the name it
  // has now rather than the one it had when it joined.
  const bootstrapped = await fleetCall(creds, "POST", "/fleets/" + encodeURIComponent(opts.fleet) + "/bootstrap", {
    label: opts.spaceName,
    seals: true,
    ...capsBody(),
  });
  if (bootstrapped.status >= 400) {
    throw new CliError("could not take a place in the fleet: " + (bootstrapped.json?.error ?? bootstrapped.status));
  }
  const isPrimary = bootstrapped.json?.role === "primary";
  const state = readFleetState(ctx.configPath, opts.fleet, opts.spaceName);

  if (isPrimary) {
    // The primary publishes the state it already holds, so a replica that
    // arrives later has something to fetch.
    const published = await publish(creds, opts.fleet, paths, state.base ?? null, state.seq ?? 0, state.memberCount ?? 0, state.roster);
    writeFleetState(ctx.configPath, opts.fleet, opts.spaceName, {
      base: published.commit,
      seq: published.seq,
      memberCount: published.members,
      roster: published.roster,
    }, { replace: true });
    return {
      deviceId: opts.deviceId,
      deviceToken: opts.deviceToken,
      role: "primary",
      workDir,
      caughtUp: true,
      seq: published.seq,
      ...(role.incarnation ?? claimedIncarnation ? { incarnation: (role.incarnation ?? claimedIncarnation)! } : {}),
    };
  }

  // A replica fetches the current state before it starts working.
  //
  // A member that has just joined cannot open the snapshot that was
  // published before it arrived: the publisher seals each snapshot for the
  // members that were there at the time. So the first attempt waits for the
  // publisher to publish again, which it does as soon as it notices the
  // membership changed.
  const deadline = Date.now() + (opts.waitMs ?? 120_000);
  // The first attempt fails with an error when the snapshot was not sealed
  // for this member, so it is caught and the wait begins.
  // The reason the last attempt failed is kept, so the answer says what went
  // wrong rather than only that something did.
  let lastError: string | undefined;
  let pulled = await pull(creds, opts.fleet, paths, state.seq ?? 0, state.base ?? null).catch((err: unknown) => {
    lastError = err instanceof Error ? err.message : String(err);
    return null;
  });
  while ((pulled === null || (!pulled.applied && !pulled.upToDate)) && Date.now() < deadline) {
    await Bun.sleep(2000);
    pulled = await pull(creds, opts.fleet, paths, state.seq ?? 0, state.base ?? null).catch((err: unknown) => {
      lastError = err instanceof Error ? err.message : String(err);
      return pulled;
    });
  }
  if (pulled === null || (!pulled.applied && !pulled.upToDate)) {
    throw new CliError(
      "the fleet has no snapshot this member can open yet" + (lastError ? ": " + lastError : ""),
      "The publisher has to publish again now that this device has joined. It does so on its next round; try 'prime fleets sync --space " + opts.spaceName + "' in a moment.",
    );
  }
  if (pulled.applied) {
    writeFleetState(ctx.configPath, opts.fleet, opts.spaceName, {
      seq: pulled.seq,
      base: pulled.commit,
      ...(pulled.tree ? { tree: pulled.tree } : {}),
      roster: pulled.roster ?? "",
    }, { replace: true });
  }
  return {
    deviceId: opts.deviceId,
    deviceToken: opts.deviceToken,
    role: "replica",
    workDir,
    caughtUp: pulled.applied || pulled.upToDate,
    seq: pulled.seq,
    ...(role.incarnation ?? claimedIncarnation ? { incarnation: (role.incarnation ?? claimedIncarnation)! } : {}),
  };
}

async function joinFleet(ctx: Ctx, creds: FleetCredentials, opts: FleetSpaceOptions): Promise<void> {
  if (!opts.code) {
    throw new CliError(
      "the fleet exists already",
      "Pass the invite code the operator printed: prime spaces create --fleet " + opts.fleet + " --code <code>.",
    );
  }
  const keys = loadOrCreateKeyPair(fleetKeyFile(ctx.configPath, opts.fleet, opts.spaceName));
  const joined = await fleetCall(creds, "POST", "/fleets/" + encodeURIComponent(opts.fleet) + "/join", {
    code: opts.code,
    label: opts.spaceName,
    pubkey: keys.publicKey,
    spub: loadOrCreateSignKey(fleetKeyFile(ctx.configPath, opts.fleet, opts.spaceName)).publicKey,
  });
  if (joined.status >= 400) {
    throw new CliError(
      "could not join the fleet: " + (joined.json?.error ?? joined.status),
      typeof joined.json?.hint === "string" ? joined.json.hint : undefined,
    );
  }
}


interface FleetCall {
  status: number;
  json: any;
}

async function fleetCall(creds: FleetCredentials, method: string, path: string, body: unknown): Promise<FleetCall> {
  const res = await fetch(creds.gateway + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-prime-device": creds.deviceId,
      "x-device-token": creds.deviceToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(creds.timeoutMs ?? 120_000),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: text.slice(0, 200) };
  }
  return { status: res.status, json };
}
