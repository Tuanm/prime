import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateKeyPair, publish, type MemberPaths } from "../../src/fleet-agent";
import { snapshot } from "../../src/fleet-sync";
import { type ReplicaState } from "../../src/fleet-replica";
import { FakeGateway, credsFor, useFakeGateway } from "../fleet-fake-gateway";

export interface World {
  root: string;
  gateway: FakeGateway;
  primary: MemberPaths;
  primaryWork: string;
  /** A replica, with its own state kept the way the agent keeps it. */
  replica(name: string): { paths: MemberPaths; id: string; state: ReplicaState; save: (patch: Partial<ReplicaState>) => void };
  publishNext(content?: string): Promise<{ seq: number; commit: string; roster: string; full: boolean; bytes: number }>;
}

export async function world(files = 12): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "fleet-replica-"));
  const gateway = new FakeGateway();
  const primaryWork = join(root, "primary");
  mkdirSync(primaryWork, { recursive: true });
  let seed = 3;
  const noise = (): string => {
    let out = "";
    for (let i = 0; i < 2000; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      out += (seed % 36).toString(36);
    }
    return out;
  };
  for (let i = 0; i < files; i++) writeFileSync(join(primaryWork, "f" + i + ".txt"), noise());
  writeFileSync(join(primaryWork, ".gitignore"), "*.log\n");
  const primary: MemberPaths = { work: primaryWork, gitDir: join(root, "p-meta"), keyFile: join(root, "p.key") };
  useFakeGateway(gateway);
  gateway.seed("primary-device", loadOrCreateKeyPair(primary.keyFile).publicKey);
  let last: { seq: number; commit: string; roster: string; full: boolean; bytes: number } | null = null;
  let members = 1;
  const w: World = {
    root,
    gateway,
    primary,
    primaryWork,
    replica(name) {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const paths: MemberPaths = { work: dir, gitDir: join(root, name + "-meta"), keyFile: join(root, name + ".key") };
      gateway.seed(name, loadOrCreateKeyPair(paths.keyFile).publicKey);
      members++;
      const holder = { paths, id: name, state: {} as ReplicaState, save: (_: Partial<ReplicaState>) => {} };
      holder.save = (patch) => {
        holder.state = { ...holder.state, ...patch };
      };
      return holder;
    },
    async publishNext(content) {
      if (last) writeFileSync(join(primaryWork, "f" + (last.seq % files) + ".txt"), content ?? noise());
      last = await publish(credsFor("primary-device"), "x", primary, last?.commit ?? null, last?.seq ?? 0, members, last?.roster);
      return last;
    },
  };
  return w;
}

export const finish = (w: World): void => {
  (globalThis as { __restoreFetch?: () => void }).__restoreFetch?.();
  rmSync(w.root, { recursive: true, force: true });
};

// A space the way the agent keeps it, with the socket reported as up.
export async function space(w: World, name: string, opts: { connected?: boolean } = {}) {
  const { round } = await import("../../src/fleet-daemon");
  const { fleetKeyFile, fleetStateDir, readFleetState } = await import("../../src/fleets");
  const { NestedRepoCache } = await import("../../src/fleet-sync");
  const configPath = join(w.root, "cfg-" + name, "config.json");
  const work = join(w.root, name);
  mkdirSync(work, { recursive: true });
  const gitDir = fleetStateDir(configPath, "x", name);
  mkdirSync(gitDir, { recursive: true });
  const paths: MemberPaths = { work, gitDir, keyFile: fleetKeyFile(configPath, "x", name), nested: new NestedRepoCache(work) };
  w.gateway.seed(name, loadOrCreateKeyPair(paths.keyFile).publicKey);
  const said: string[] = [];
  // The agent's own type is not exported whole; a test only sets what a round reads.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loop: any = {
    configPath,
    name,
    space: {} as never,
    fleet: "x",
    creds: credsFor(name),
    paths,
    dirty: false,
    claim: false,
    claimAt: 0,
    headDirty: false,
    lastHeadCheck: 0,
    lastPublish: 0,
    lastCheck: 0,
    primary: false,
    lastBootstrap: 0,
    timing: {},
    paused: false,
    events: { connected: opts.connected ?? true } as never,
  };
  return {
    loop,
    paths,
    said,
    state: () => readFleetState(configPath, "x", name),
    round: () => round(loop, { heartbeatMs: 5000 }, (what) => void said.push(what)),
  };
}

export const baseline = async (w: World, name: string) => {
  const s = await space(w, name);
  await w.publishNext();
  await s.round(); // the first look: no baseline yet, so it is given one
  return s;
};
export const total = (w: World): number => [...w.gateway.requests.values()].reduce((a, b) => a + b, 0);

// Drives the rounds of several spaces the way the agent does, on a clock that is ours:
// each round, then the sleep the daemon would sleep, then the next.
export async function runRounds(
  spaces: Array<{ loop: any; round: () => Promise<void> }>,
  loopSleepMs: (loop: any, pollMs: number, now?: number) => number,
  minutes: number,
  start = 5_000_000,
): Promise<{ rounds: number[]; failedRounds: number[] }> {
  const real = Date.now;
  let clock = start;
  Date.now = () => clock;
  const rounds = spaces.map(() => 0);
  const failedRounds = spaces.map(() => 0);
  const next = spaces.map(() => start);
  try {
    while (clock < start + minutes * 60_000) {
      const i = next.indexOf(Math.min(...next));
      clock = Math.max(clock, next[i]!);
      if (clock >= start + minutes * 60_000) break;
      const sp = spaces[i]!;
      rounds[i]!++;
      try {
        await sp.round();
        sp.loop.failures = 0;
      } catch {
        failedRounds[i]!++;
        sp.loop.failures = (sp.loop.failures ?? 0) + 1;
      }
      next[i] = clock + loopSleepMs(sp.loop, 1500, clock);
    }
  } finally {
    Date.now = real;
  }
  return { rounds, failedRounds };
}

// What the manifest at the gateway's head says the published tree is.
export const publishedTree = (w: World): string => (JSON.parse(w.gateway.payloads.get(w.gateway.head!.manifestKey)!.toString("utf8")) as { tree: string }).tree;

// The tree of a work tree as it is now, taken in a store of its own.
export const treeOf = async (w: World, work: string): Promise<string> =>
  (await snapshot({ work, gitDir: join(w.root, "check-" + Math.random().toString(36).slice(2)), base: null, treeOnly: true })).tree;
