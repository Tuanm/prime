// Wires the push engine (fleet-push-apply.ts) to a member's agent: the real keys, roster, store, publish and bookkeeping behind `PushEnv`, the
// channel to the space (inbox scan and outbox heartbeat), and the checks that decide whether this space may offer `push1` at all.

import { execFile } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { keyIdOf as callerKeyId } from "./caller-key.ts";
import { fetchHeadManifest, loadOrCreateKeyPair, loadOrCreateSignKey, manifestIdOf, publish, sinceWholeOf, withChain, type MemberPaths, type PublishResult, type PushRef } from "./fleet-agent.ts";
import { writePushBlock } from "./fleet-push-block.ts";
import { ownKeysOfFile } from "./fleet-callers-agent.ts";
import { observeLedger, openSnapshotMeta, pushEntriesFrom, pushLedgerFrom, type PushEntry } from "./fleet-crypto.ts";
import { PushEngine, x25519Secret, type PushEnv } from "./fleet-push-apply.ts";
import { IgnoreFilter } from "./fleet-ignore.ts";
import { applyReady, positions, prefetch } from "./fleet-replica.ts";
import { FleetTrust } from "./fleet-trust.ts";
import { metaBindingOf } from "./fleet-trust.ts";
import { findSecrets, isAllowed, readAllow, secretPathReason } from "./fleet-secrets.ts";
import { findNestedRepos, foldsCase, gitEnv, snapshot } from "./fleet-sync.ts";
import { CHUNKED_BYTES_MAX, MEMBER_CAPS, PUSH_CAP, isDoubt, fetchHead, fetchIndex, fetchManifest, fetchRole, type FleetCredentials, type FleetHead } from "./fleet-transport.ts";
import { readFleetState, recordPublished, updateFleetState, writeFleetState, type FleetMemberState } from "./fleets.ts";
import { AGENT_BEAT_MS, Outbox, PushAdmission, currentUid, ensureHostDir, podmanUidMap, scanInbox, PUSH_IN } from "./push/agent-channel.ts";
import { ownDeletesOf, listJournals } from "./push/apply-fs.ts";
import { PushGateway } from "./push/gateway.ts";
import { podmanInfoJsonAsync, spaceStateDir, type RuntimeInfo } from "./spaces.ts";

const exec = promisify(execFile);

/** One at a time, in the order asked: what writes a member's store and its work tree does not interleave. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** What the host needs of a space's loop (the daemon's `SpaceLoop` has all of it). */
export interface PushLoop {
  configPath: string;
  name: string;
  fleet: string;
  creds: FleetCredentials;
  paths: MemberPaths;
  space: { secret_dir?: string; entrypoint?: number };
  /** The container runtime of the space (the daemon's loop has it): without it the space is not one that can take a push. */
  runtime?: RuntimeInfo | undefined;
  primary: boolean;
  exclusive?: Mutex;
  noteTaken?: (p: { seq: number; manifestHash?: string; pushes?: PushEntry[] | null | undefined }) => void;
  unrecorded?: Partial<FleetMemberState>;
  /** The daemon's own notice of a publish (what a checkpoint says it holds). */
  onPublished?: (result: PublishResult) => void;
}

const git = async (gitDir: string, work: string, args: string[]): Promise<string> =>
  (await exec("git", args, { env: gitEnv(gitDir, work, join(gitDir, "push.index")), maxBuffer: 256 * 1024 * 1024, encoding: "utf8" })).stdout;

export function makePushEnv(loop: PushLoop, version: string, overrides: Partial<PushEnv> = {}): PushEnv {
  const { creds, fleet, paths } = loop;
  const state = (): FleetMemberState => readFleetState(loop.configPath, fleet, loop.name);
  const ignore = new IgnoreFilter(paths.work, paths.gitDir);
  const exclusive = loop.exclusive ?? new Mutex();
  let roleAt = 0;
  let role: Awaited<ReturnType<typeof fetchRole>> | undefined;
  const roleNow = async (): Promise<Awaited<ReturnType<typeof fetchRole>> | undefined> => {
    if (role !== undefined && Date.now() - roleAt < 30_000) return role;
    role = await fetchRole(creds, fleet).catch(() => undefined);
    roleAt = Date.now();
    return role;
  };
  const trust = (): FleetTrust => FleetTrust.forMember(paths.keyFile);
  const secretDir = loop.space.secret_dir!;

  const env: PushEnv = {
    fleet,
    member: creds.deviceId,
    work: paths.work,
    gitDir: paths.gitDir,
    secretDir,
    now: () => Date.now(),
    log: (text) => process.stderr.write(`prime: fleet ${fleet}: ${loop.name}: ${text}\n`),
    offered: () => offersPush(loop),
    keys() {
      const pair = loadOrCreateKeyPair(paths.keyFile);
      const sign = loadOrCreateSignKey(paths.keyFile);
      return {
        xSecrets: [x25519Secret(pair.privateKey), ...(pair.previous ? [x25519Secret(pair.previous.privateKey)] : [])],
        xpub: pair.publicKey,
        sign: createPrivateKey(sign.privateKey),
      };
    },
    roster: () => trust().verifiedRoster(creds, fleet, ownKeysOfFile(paths.keyFile)),
    incarnation: async () => (await trust().verifiedRoster(creds, fleet, ownKeysOfFile(paths.keyFile)))?.incarnation,
    isPrimary: () => loop.primary,
    exclusive: (fn) => exclusive.run(fn),
    async catchUp() {
      const keep = (patch: Partial<FleetMemberState>, opts?: { rewind?: boolean }): void => void updateFleetState(loop.configPath, fleet, loop.name, patch, opts);
      await prefetch(creds, fleet, paths, state(), keep, undefined, (p) => (loop.noteTaken ? loop.noteTaken(p) : observeTaken(loop, p)));
      await applyReady(creds, fleet, paths, state(), keep, { report: true });
      return positions(state()).applied.seq;
    },
    recordedLedger: () => pushLedgerFrom(state().pushLedger),
    async headLedger() {
      const head = await fetchHead(creds, fleet);
      let m;
      try {
        m = await fetchHeadManifest(creds, fleet, head.manifestKey);
      } catch (err) {
        // A head that cannot be asked for (the network, a gateway that is down) is a doubt: nothing is said of the ledger. One that was asked
        // for and refused (gone, other bytes) is an answer that says nothing of it either: not known, which is not "no ledger".
        if (isDoubt(err)) throw err;
        return { seq: head.seq, pushes: undefined };
      }
      // The gateway names the head's manifest; a manifest of another sequence or fleet is not it.
      if (m.fleet !== fleet || m.seq !== head.seq) return { seq: head.seq, pushes: undefined, sender: m.senderPublicKey };
      if (m.meta === undefined) return { seq: head.seq, pushes: null, sender: m.senderPublicKey };
      if (typeof m.meta !== "string") return { seq: head.seq, pushes: undefined, sender: m.senderPublicKey };
      const keys = loadOrCreateKeyPair(paths.keyFile);
      const epochs = { ...(m.epk !== undefined ? { epk: m.epk } : {}), keys: keys.epochs ?? [] };
      const binding = metaBindingOf(m, m.packHash, m.delta?.packHash ?? null);
      const open = (privateKey: string) => openSnapshotMeta(m.wrapped, m.senderPublicKey, creds.deviceId, privateKey, m.incarnation, binding, m.meta as string, epochs);
      const meta = open(keys.privateKey) ?? (keys.previous ? open(keys.previous.privateKey) : null);
      if (meta === null) return { seq: head.seq, pushes: undefined, sender: m.senderPublicKey };
      return { seq: head.seq, pushes: pushEntriesFrom(meta.pushes) ?? null, sender: m.senderPublicKey };
    },
    fetchHead: (): Promise<FleetHead> => fetchHead(creds, fleet),
    async publisherOf(seq) {
      let head = await fetchHead(creds, fleet);
      let m = await fetchHeadManifest(creds, fleet, head.manifestKey);
      for (let steps = 0; steps < 80 && m.seq > seq; steps++) {
        if (m.parentManifest === undefined) return undefined;
        m = await fetchManifest(creds, fleet, manifestIdOf(m.parentManifest));
      }
      void head;
      head = undefined as unknown as FleetHead;
      return m.seq === seq && m.fleet === fleet ? m.senderPublicKey : undefined;
    },
    async publish(refs: PushRef[]) {
      const now = state();
      const result = await publish(creds, fleet, paths, now.base ?? null, now.seq ?? 0, now.memberCount ?? 0, now.roster, withChain(now, refs.length > 0 ? { push: refs, ownDeletes: ownDeletesOf(listJournals(paths.gitDir).journals) } : {}));
      await recordPublication(loop, now, result);
      return result;
    },
    gateway() {
      const sign = loadOrCreateSignKey(paths.keyFile);
      return new PushGateway({
        gateway: creds.gateway,
        fleet,
        signer: { keyId: callerKeyId(Buffer.from(sign.publicKey, "base64url")), privateKey: createPrivateKey(sign.privateKey) },
        authHeaders: { "x-prime-device": creds.deviceId, "x-device-token": creds.deviceToken },
      });
    },
    checkIgnored: (paths_) => ignore.checkIgnored(paths_),
    nestedRepos: () => paths.nested?.get() ?? findNestedRepos(paths.work),
    secretReason: (path) => (isAllowed(path, readAllow(paths.keyFile)) ? null : secretPathReason(path)),
    async treeNow() {
      return (await snapshot({ work: paths.work, gitDir: paths.gitDir, base: state().base ?? null, treeOnly: true, ...(paths.nested ? { nested: paths.nested } : {}) })).tree;
    },
    async treePaths(tree) {
      const listed = await git(paths.gitDir, paths.work, ["ls-tree", "-r", "-z", "--name-only", tree]);
      return new Set(listed.split("\u0000").filter((p) => p !== ""));
    },
    async secretsIn(tree) {
      return (await findSecrets(paths.gitDir, tree, readAllow(paths.keyFile))).map((h) => h.path);
    },
    async trackedUnder(dir) {
      const base = state().base;
      if (!base) return [];
      const listed = await git(paths.gitDir, paths.work, ["ls-tree", "-r", "-z", "--name-only", base, ...(dir === "" ? [] : ["--", dir])]);
      return listed.split("\u0000").filter((p) => p !== "");
    },
    async limits() {
      const r = await roleNow();
      let lastWholeBytes = state().sinceWhole?.wholeBytes ?? 0;
      if (lastWholeBytes === 0) {
        // What the whole tree weighs is not guessed: a fleet that cannot say makes the push wait, not pass a check it did not make.
        const entries = await fetchIndex(creds, fleet, 0);
        if (entries === null) throw new Error("the fleet's index could not be read");
        lastWholeBytes = sinceWholeOf(entries)?.wholeBytes ?? 0;
      }
      // A gateway that does not say its limit is held to the largest one there is.
      return { lastWholeBytes, chunkedLimit: r?.chunkedLimit ?? CHUNKED_BYTES_MAX };
    },
    foldsCase: () => foldsCase(paths.work),
    onBlock: (block) => writePushBlock(paths.keyFile, block),
    close: () => ignore.close(),
    ...overrides,
  };
  void version;
  return env;
}

/** What the ledger of a snapshot just taken in says, written into the member's state (the position never goes back). */
export function observeTaken(loop: Pick<PushLoop, "configPath" | "fleet" | "name">, p: { seq: number; pushes?: PushEntry[] | null | undefined }): void {
  try {
    const now = readFleetState(loop.configPath, loop.fleet, loop.name);
    const recorded = pushLedgerFrom(now.pushLedger);
    const next = observeLedger(recorded, p.seq, p.pushes, Date.now());
    if (next !== undefined && JSON.stringify(next) !== JSON.stringify(recorded)) updateFleetState(loop.configPath, loop.fleet, loop.name, { pushLedger: next });
  } catch (err) {
    process.stderr.write(`prime: fleet ${loop.fleet}: ${loop.name}: the push ledger could not be recorded (${err instanceof Error ? err.message : String(err)})\n`);
  }
}

/** The bookkeeping of a publish, as a round does it: the position, the chain, and the ledger the publisher knows now. */
export async function recordPublication(loop: PushLoop, was: FleetMemberState, result: PublishResult): Promise<void> {
  let tree: string | undefined;
  try {
    tree = (await git(loop.paths.gitDir, loop.paths.work, ["rev-parse", result.commit + "^{tree}"])).trim() || undefined;
  } catch {
    tree = undefined;
  }
  const published: Partial<FleetMemberState> = {
    base: result.commit,
    seq: result.seq,
    memberCount: result.members,
    roster: result.roster,
    sinceWhole: result.sinceWhole,
    pushLedger: result.pushLedger,
    ...(tree !== undefined ? { tree } : {}),
  };
  try {
    writeFleetState(loop.configPath, loop.fleet, loop.name, { ...was, ...published });
  } catch (err) {
    loop.unrecorded = published;
    try {
      recordPublished(loop.configPath, loop.fleet, loop.name, published);
    } catch {
      // The error that is raised is the one that matters.
    }
    throw err;
  }
  loop.onPublished?.(result);
}

// ---- whether this space may offer push ---------------------------------------------------------------------------------------

export type PushRuntime = "apple" | "podman" | "docker" | "other";

/** `PRIME_FLEET_PUSH=off` turns the agent's side of push off (the inbox is ignored and `push1` is not advertised). */
export function pushEnabled(env: Record<string, string | undefined> = process.env, platform: string = process.platform): boolean {
  // Pushes are applied with POSIX file semantics: on Windows the inbox is not served, whatever the switch says.
  if (platform === "win32") return false;
  return (env.PRIME_FLEET_PUSH ?? "").trim().toLowerCase() !== "off";
}

export interface PushCapInput {
  runtime: PushRuntime;
  /** The `prime.entrypoint` the space's container was made with, and the one this build makes. */
  entrypoint: number | undefined;
  entrypointNow: number;
  rootful: boolean;
  /** `podman info --format json`, parsed, when the runtime is podman. */
  podmanInfo?: unknown;
  uid: number | undefined;
  /** The platform the agent runs on (default: this one): podman on macOS runs in a virtual machine whose mapping is not the one checked here. */
  platform?: string;
}

/**
 * Whether this space can honestly say `push1` (design §2.9.2 and §7): the container has the entrypoint that passes the push flags, the runtime
 * maps the space's user so that the owner check means something (rootless podman with container root mapped to the agent's user alone), and it is
 * not rootful docker or podman on a machine of its own. Apple's container maps every uid to the host user: there the check cannot tell
 * processes apart, and the caller-signature check is the control, so it is offered.
 */
export function mayOfferPush(i: PushCapInput): { ok: true } | { ok: false; reason: string } {
  // The primary side writes with POSIX file semantics (links, modes, directory identity): it is never offered on Windows.
  if ((i.platform ?? process.platform) === "win32") return { ok: false, reason: "push is not supported on Windows" };
  if (i.entrypoint === undefined || i.entrypoint < i.entrypointNow) return { ok: false, reason: "the space was made with an older entrypoint: prime update recreates it" };
  if (i.rootful) return { ok: false, reason: "push is not supported in rootful spaces" };
  if (i.runtime === "apple") return { ok: true };
  if (i.runtime === "podman") {
    if ((i.platform ?? process.platform) !== "linux") return { ok: false, reason: "push is not supported on podman outside Linux (its machine is a virtual one)" };
    if (i.uid === undefined) return { ok: false, reason: "push needs podman's default rootless mapping (container root = your user)" };
    const verdict = podmanUidMap(i.podmanInfo, i.uid);
    return verdict.ok ? { ok: true } : { ok: false, reason: "push needs podman's default rootless mapping (container root = your user): " + verdict.reason };
  }
  return { ok: false, reason: "push is supported on rootless podman and Apple container" };
}

// ---- the channel to the space ------------------------------------------------------------------------------------------------

export interface PushChannel {
  engine: PushEngine;
  stop(): void;
}

/**
 * The agent's side of a space's pushes: the engine, which settles the space's journals whatever else is true (a `written` push is never published
 * without its ledger entry, and a `writing` one is put back, with the channel off or not), and, when push is on and the inbox can be made, the
 * channel: the host makes `push-in` (private, owned by the agent's user), watches it with a one-second poll behind, and keeps `push-out/agent.json`
 * fresh. The jobs are handled concurrently with the space's rounds (the engine serialises what writes).
 */
export function startPushChannel(loop: PushLoop, version: string, options: { env?: PushEnv; pollMs?: number; wake?: () => void; offered?: () => boolean } = {}): PushChannel | undefined {
  const secretDir = loop.space.secret_dir;
  if (!secretDir) return undefined;
  const stateDir = spaceStateDir(secretDir);
  const env = options.env ?? makePushEnv(loop, version);
  const admission = new PushAdmission(loop.fleet, loop.creds.deviceId);
  const outbox = new Outbox(secretDir);
  const engine = new PushEngine(env, admission, { outbox });
  void engine.recover().catch((err) => env.log(`push: recovery: ${err instanceof Error ? err.message : String(err)}`));
  if (!pushEnabled()) return { engine, stop: () => env.close?.() };
  // The inbox is made, read and answered only while the space may take pushes (the member's capability and this are one answer): a space that does
  // not say `push1` (docker, an old entrypoint, podman without the mapping) never has a job of its inbox opened, and may get there later (a new entrypoint).
  const offered = options.offered ?? ((): boolean => env.offered?.() ?? offersPush(loop));
  let ready = false;
  let watcher: FSWatcher | undefined;
  let scanning = false;
  let wasOffered = true;
  const serve = (): boolean => {
    if (!offered()) {
      if (wasOffered) env.log("push is not offered by this space (its journals are still settled)");
      wasOffered = false;
      return false;
    }
    wasOffered = true;
    if (ready) return true;
    try {
      ensureHostDir(join(stateDir, PUSH_IN));
      ready = true;
    } catch (err) {
      env.log(`push is off for this space (its journals are still settled): ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    try {
      const dir = join(stateDir, PUSH_IN);
      if (statSync(dir).isDirectory()) watcher = watch(dir, () => scan());
    } catch {
      // The poll covers it.
    }
    return true;
  };
  const inflight = new Set<Promise<void>>();
  const scan = (): void => {
    if (scanning || !serve()) return;
    scanning = true;
    try {
      const { jobs, skipped } = scanInbox(stateDir, { uid: currentUid() });
      for (const s of skipped) env.log(`push: a job was skipped (${s.name}: ${s.reason})`);
      for (const { job, name } of jobs) {
        const p: Promise<void> = engine.handleJob(job, name).catch((err) => env.log(`push: ${name}: ${err instanceof Error ? err.message : String(err)}`)).finally(() => void inflight.delete(p));
        inflight.add(p);
      }
    } finally {
      scanning = false;
    }
  };
  const beat = (): void => {
    if (!serve()) return;
    try {
      outbox.beat(version);
      outbox.prune(60 * 60_000);
    } catch (err) {
      env.log(`push: the outbox cannot be written (${err instanceof Error ? err.message : String(err)})`);
    }
  };
  beat();
  const timers = [setInterval(scan, options.pollMs ?? 1000), setInterval(beat, AGENT_BEAT_MS)];
  for (const t of timers) t.unref?.();
  return {
    engine,
    stop: () => {
      for (const t of timers) clearInterval(t);
      watcher?.close();
      env.close?.();
    },
  };
}

const PODMAN_INFO_TTL_MS = 10 * 60_000;
/** A question that failed (podman is still starting, a machine is waking) is asked again after this, not after the ten minutes of a good answer. */
const PODMAN_RETRY_MS = 30_000;
const podmanSeen = new WeakMap<object, { at: number; info: unknown }>();
const podmanAsking = new WeakMap<object, Promise<void>>();

/** What podman last said about its uid map for this space (none yet: undefined). */
export function lastPodmanInfo(loop: { space: object }): unknown {
  return podmanSeen.get(loop.space)?.info;
}

/**
 * Ask podman what its uid map is, without holding anything up: one question at a time per space, never more than once in ten minutes, and the answer
 * that is already there is used while a new one is on its way. The first caller can wait for it (`await`); the heartbeat never has to.
 */
export function warmPushCaps(loop: { space: object; runtime?: RuntimeInfo | undefined }, now: number = Date.now(), ask: () => Promise<unknown> = podmanInfoJsonAsync): Promise<void> {
  if (loop.runtime?.kind !== "podman" || !pushEnabled()) return Promise.resolve();
  const seen = podmanSeen.get(loop.space);
  if (seen && now - seen.at < PODMAN_INFO_TTL_MS) return Promise.resolve();
  const running = podmanAsking.get(loop.space);
  if (running) return running;
  const p = ask()
    .then((info) => void podmanSeen.set(loop.space, { at: Date.now(), info }))
    // A question that fails does not black out push: the last good answer stays (and is asked again soon).
    .catch(() => void podmanSeen.set(loop.space, { at: Date.now() - (PODMAN_INFO_TTL_MS - PODMAN_RETRY_MS), info: seen?.info }))
    .finally(() => void podmanAsking.delete(loop.space));
  podmanAsking.set(loop.space, p);
  // A stale answer is used meanwhile.
  return seen ? Promise.resolve() : p;
}

/**
 * The oldest entrypoint a space may have made its container with and still say `push1`. The entrypoint is raised for changes that do not touch a fleet
 * space (version 5 only adds an option for a space outside a fleet, version 6 runs the container under an init), so a fleet space whose image could not be refreshed keeps offering push.
 */
export const FLEET_PUSH_MIN_ENTRYPOINT = 4;

/**
 * Whether this space may take pushes now: push is on, the platform can apply them, and the space can honestly say `push1` (`mayOfferPush`). The same
 * answer decides what the member advertises and whether the inbox is served and its jobs applied: a space that does not say `push1` is not asked.
 * Podman's answer is the one `warmPushCaps` kept (none yet: not offered), so this never waits for a process.
 */
export function offersPush(loop: { space: { entrypoint?: number }; runtime?: RuntimeInfo | undefined }): boolean {
  if (!pushEnabled()) return false;
  const kind = loop.runtime?.kind;
  void warmPushCaps(loop);
  return mayOfferPush({
    runtime: kind === "apple" || kind === "podman" || kind === "docker" ? kind : "other",
    entrypoint: loop.space.entrypoint,
    entrypointNow: FLEET_PUSH_MIN_ENTRYPOINT,
    rootful: false,
    ...(kind === "podman" ? { podmanInfo: podmanSeen.get(loop.space)?.info } : {}),
    uid: currentUid(),
  }).ok;
}

/** The capabilities a space's member says each time it takes a place: every one this build has, and `push1` only when `offersPush`. */
export function capsOfSpace(loop: { space: { entrypoint?: number }; runtime?: RuntimeInfo | undefined }): readonly string[] {
  return offersPush(loop) ? MEMBER_CAPS : MEMBER_CAPS.filter((c) => c !== PUSH_CAP);
}
