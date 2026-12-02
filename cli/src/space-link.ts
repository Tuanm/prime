// A space whose container runs and whose link to the gateway is down, and what the fleet agent does about it.
//
// The usual cause on rootless podman is the DNS helper of the space's network (aardvark-dns) being gone: the container
// is "running", the tunnel inside it cannot resolve the gateway, and nothing else says so. The agent looks at the link
// (the gateway knows whether the device's tunnel is up), tells a DNS failure apart (`getent hosts` inside the container),
// writes what it sees in its state (`prime spaces list` and `prime fleets status` read it), and repairs its own spaces,
// a little at a time.

import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import type { SpaceEntry } from "./config.ts";

/** How long a running space may be without its tunnel before it counts as down (a start takes a while to connect). */
export const LINK_DOWN_AFTER_MS = 3 * 60_000;
/** How often the link is looked at. */
export const LINK_CHECK_MS = 60_000;
/** Between two repairs, and how many are tried before the link is seen healthy again. */
export const REPAIR_MIN_INTERVAL_MS = 10 * 60_000;
export const REPAIR_MAX_ATTEMPTS = 3;

/** What the agent writes in its state for a space whose link is down. */
export interface LinkDown {
  space: string;
  /** When the link was first seen down (ISO). */
  since: string;
  /** True: the container cannot resolve the gateway's name. False: it can. Absent: not known. */
  dns?: boolean;
}

export type LinkProbe = "online" | "offline" | "unknown";

export interface LinkWatchDeps {
  now?: () => number;
  /** Is the space's container running? */
  running: (space: SpaceEntry) => boolean;
  /** Is the device's tunnel up at the gateway? "unknown" when the gateway cannot be asked (that is not the space's fault). */
  probe: (space: SpaceEntry) => Promise<LinkProbe>;
  /** Does the gateway's name resolve inside the container? undefined when that cannot be said. */
  resolves: (space: SpaceEntry) => Promise<boolean | undefined>;
}

/** The hostname of a gateway URL, unless it is an address (an address has no DNS to fail). */
export function gatewayHost(gateway: string | undefined): string | undefined {
  if (!gateway) return undefined;
  try {
    const host = new URL(gateway).hostname.replace(/^\[|\]$/g, "");
    if (host === "" || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return undefined;
    return host;
  } catch {
    return undefined;
  }
}

/** The answer of `getent hosts <name>` (run inside the container): 0 found, 2 not found, anything else is no answer. */
export function resolvesFrom(code: number): boolean | undefined {
  if (code === 0) return true;
  if (code === 2) return false;
  return undefined;
}

/** Which spaces have had no tunnel for a while although their container runs. */
export class LinkWatch {
  private readonly downSince = new Map<string, number>();
  private readonly dns = new Map<string, boolean | undefined>();
  private readonly now: () => number;

  constructor(private readonly deps: LinkWatchDeps, private readonly afterMs: number = LINK_DOWN_AFTER_MS) {
    this.now = deps.now ?? Date.now;
  }

  /** Look at one space. A failure of the question is no answer: what was known stays. */
  async check(name: string, space: SpaceEntry): Promise<void> {
    let running = false;
    try {
      running = this.deps.running(space);
    } catch {
      return;
    }
    if (!running) {
      this.forget(name);
      return;
    }
    let seen: LinkProbe = "unknown";
    try {
      seen = await this.deps.probe(space);
    } catch {
      seen = "unknown";
    }
    if (seen === "online") {
      this.forget(name);
      return;
    }
    if (seen !== "offline") return;
    const since = this.downSince.get(name) ?? this.now();
    this.downSince.set(name, since);
    if (this.now() - since < this.afterMs) return;
    try {
      this.dns.set(name, await this.deps.resolves(space));
    } catch {
      this.dns.set(name, undefined);
    }
  }

  /** Whether any space is seen down at all, even for less than the limit. */
  anyDown(): boolean {
    return this.downSince.size > 0;
  }

  forget(name: string): void {
    this.downSince.delete(name);
    this.dns.delete(name);
  }

  /** Every space that has been down for longer than the limit. */
  down(): LinkDown[] {
    const out: LinkDown[] = [];
    const at = this.now();
    for (const [space, since] of this.downSince) {
      if (at - since < this.afterMs) continue;
      const dns = this.dns.get(space);
      out.push({ space, since: new Date(since).toISOString(), ...(dns === undefined ? {} : { dns: !dns }) });
    }
    return out.sort((a, b) => a.space.localeCompare(b.space));
  }
}

// ---- the repair -------------------------------------------------------------------------------------------------------

export interface OwnSpace {
  name: string;
  container: string;
  entry: SpaceEntry;
}

/** What survives an agent restart: a restart must not give a repair a fresh budget. */
export interface RepairState {
  attempts: number;
  lastAt: number;
  /** Spaces a step 2 has stopped (or is stopping) and has not yet started again: what an agent that finds them left starts. */
  pending?: string[];
}

export interface RepairDeps {
  now?: () => number;
  log: (line: string) => void;
  /** The prime spaces of this configuration that run on podman: the only containers that are ever touched. */
  ownSpaces: () => OwnSpace[];
  /** Is this container running? */
  running: (space: OwnSpace) => boolean;
  /** A podman command (the ones that start helpers are put in a scope of their own by the runner). */
  podman: (args: string[], timeoutMs?: number) => Promise<{ code: number; out: string; err: string }>;
  /** The rootless netns file of THIS podman storage, when it exists and can be told (undefined: nothing is removed). */
  ownNetnsFile: () => Promise<string | undefined>;
  /** Whether the file is a mount in podman's own namespace (where its bind mounts are). Fails closed: true when that cannot be read. */
  isMounted: (file: string) => Promise<boolean>;
  removeFile: (file: string) => void;
  /** Start a space again the way a person would (`prime spaces start`): its secrets are written again. */
  startSpace: (name: string) => Promise<{ ok: boolean; detail?: string }>;
  /** True once the agent is stopping: nothing new is begun. */
  stopping?: () => boolean;
  /** Where the attempts are kept between runs of the agent. */
  store?: { read: () => RepairState | undefined; write: (state: RepairState) => void };
}

/** What podman says when the shared rootless network namespace is broken. */
export const NETNS_BROKEN = /failed to mount runtime directory for rootless netns/i;

export type RepairOutcome = "skipped" | "reloaded" | "restarted" | "failed";

/**
 * A bounded repair of this configuration's own spaces. One attempt at most every `REPAIR_MIN_INTERVAL_MS`, and
 * `REPAIR_MAX_ATTEMPTS` of them until the link has been seen healthy again (both kept across restarts of the agent).
 *
 * 1. `podman network reload <container>` for each running space of this configuration that was seen down: it makes
 *    podman set the network up again, which starts a DNS helper that is gone.
 * 2. If podman says the rootless netns is broken: every space of this configuration that runs is stopped (they share the
 *    netns, and a netns can only be dropped when none uses it; sessions inside them end), this storage's stale netns file
 *    is removed (only when no container of the storage runs and the file is not a mount in podman's namespace), and
 *    what was stopped is started again, whatever happens, also when the agent is asked to stop meanwhile.
 */
export class NetRepair {
  private attempts = 0;
  private lastAt = 0;
  private pendingNames: string[] = [];
  private skipLogged = false;
  private readonly now: () => number;

  constructor(private readonly deps: RepairDeps) {
    this.now = deps.now ?? Date.now;
    try {
      const saved = deps.store?.read();
      if (saved && Number.isFinite(saved.attempts) && Number.isFinite(saved.lastAt)) {
        this.attempts = Math.max(0, Math.floor(saved.attempts));
        // A time in the future is a clock that moved back: it is not a wait that never ends.
        this.lastAt = Math.min(saved.lastAt, this.now());
        this.pendingNames = Array.isArray(saved.pending) ? saved.pending.filter((n): n is string => typeof n === "string") : [];
      }
    } catch {
      // Nothing kept, or unreadable: a fresh budget.
    }
  }

  private save(): void {
    try {
      this.deps.store?.write({ attempts: this.attempts, lastAt: this.lastAt, ...(this.pendingNames.length > 0 ? { pending: this.pendingNames } : {}) });
    } catch {
      // Kept in memory at least.
    }
  }

  /** The spaces a repair has stopped and not started again (it is at work, or an agent was ended in the middle of it). */
  pending(): string[] {
    return [...this.pendingNames];
  }

  private setPending(name: string, on: boolean): void {
    const had = this.pendingNames.includes(name);
    if (on === had) return;
    this.pendingNames = on ? [...this.pendingNames, name] : this.pendingNames.filter((n) => n !== name);
    this.save();
  }

  /**
   * What an earlier agent left: spaces that a step 2 stopped and that were never started again (the agent was ended in the
   * middle of it). Each one that is of this configuration and does not run is started; the list is then cleared.
   */
  async resume(): Promise<void> {
    const { log } = this.deps;
    const names = this.pending();
    if (names.length === 0) return;
    const own = this.deps.ownSpaces();
    for (const name of names) {
      const space = own.find((s) => s.name === name);
      if (space === undefined || this.deps.running(space)) {
        this.setPending(name, false);
        continue;
      }
      log("network repair: an earlier repair stopped " + name + " and did not start it again; starting it");
      let r: { ok: boolean; detail?: string };
      try {
        r = await this.deps.startSpace(name);
      } catch (err) {
        r = { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
      log("network repair: " + name + (r.ok ? " started" : " did not start (" + (r.detail ?? "no reason given").slice(0, 200) + "); run: prime spaces start " + name));
      // Tried once: a space that will not start is the person's to look at, not an agent's to try at every start.
      this.setPending(name, false);
    }
  }

  /** Every link is up: the count of attempts starts again (the wait between two attempts does not: a link that flaps is not repaired in a loop). */
  healthy(): void {
    if (this.attempts === 0 && !this.skipLogged) return;
    this.attempts = 0;
    this.skipLogged = false;
    this.save();
  }

  async attempt(seen: readonly LinkDown[]): Promise<RepairOutcome> {
    const { log } = this.deps;
    const stopping = (): boolean => this.deps.stopping?.() === true;
    // A name that resolves is not what a reload mends: those links are left to be looked at, not touched.
    const down = seen.filter((d) => d.dns !== false);
    if (down.length === 0 || stopping()) return "skipped";
    const at = this.now();
    if (this.attempts >= REPAIR_MAX_ATTEMPTS) {
      if (!this.skipLogged) log("network repair: giving up for now after " + this.attempts + " attempts; it is tried again when the link has been seen healthy");
      this.skipLogged = true;
      return "skipped";
    }
    if (this.lastAt !== 0 && at - this.lastAt < REPAIR_MIN_INTERVAL_MS) return "skipped";
    this.attempts++;
    this.lastAt = at;
    this.skipLogged = false;
    this.save();
    const own = this.deps.ownSpaces();
    // Only spaces of this configuration, and only the ones that were seen down.
    const targets = own.filter((s) => down.some((d) => d.space === s.name));
    log("network repair " + this.attempts + "/" + REPAIR_MAX_ATTEMPTS + ": link down for " + down.map((d) => d.space + (d.dns === true ? " (dns)" : "")).join(", "));
    if (targets.length === 0) {
      log("network repair: none of them is a space of this configuration; nothing is touched");
      return "skipped";
    }
    let broken = false;
    for (const t of targets) {
      if (stopping()) return "skipped";
      if (!this.deps.running(t)) continue;
      log("network repair: podman network reload " + t.container);
      const r = await this.deps.podman(["network", "reload", t.container], 60_000);
      const text = (r.err + r.out).trim();
      if (r.code === 0 && !NETNS_BROKEN.test(text)) {
        log("network repair: reloaded " + t.container);
        continue;
      }
      log("network repair: reload of " + t.container + " failed (" + (text.slice(0, 200) || "exit " + r.code) + ")");
      if (NETNS_BROKEN.test(text)) broken = true;
    }
    if (!broken) return "reloaded";
    // The rootless netns is broken. Dropping it takes every container that uses it out of the way: a repair that is begun is
    // finished, but one is not begun while the agent is stopping.
    if (stopping()) {
      log("network repair: the agent is stopping; the broken netns is left for the next one");
      return "skipped";
    }
    return this.rebuildNetns(own);
  }

  private async rebuildNetns(own: readonly OwnSpace[]): Promise<RepairOutcome> {
    const { log } = this.deps;
    const stopped: OwnSpace[] = [];
    let ok = true;
    try {
      for (const s of own) {
        if (this.deps.stopping?.() === true) {
          log("network repair: the agent is stopping; no more spaces are stopped");
          break;
        }
        if (!this.deps.running(s)) continue;
        // Written down before the stop: an agent that is ended in the middle of it leaves the name for the next one to start.
        this.setPending(s.name, true);
        log("network repair: stopping " + s.container + " (every running space of this configuration shares the broken netns; sessions inside end, and the space is started again)");
        const r = await this.deps.podman(["stop", "-t", "20", s.container], 90_000);
        if (r.code !== 0) log("network repair: stop of " + s.container + " failed (" + (r.err || r.out).trim().slice(0, 200) + ")");
        // Only one that is not running now has been stopped: a failed stop is not counted.
        if (!this.deps.running(s)) stopped.push(s);
        else this.setPending(s.name, false);
      }
      await this.dropStaleNetns();
    } catch (err) {
      ok = false;
      log("network repair: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      // What was stopped is started again, whatever happened; one that does not start does not keep the others down.
      for (const s of stopped) {
        log("network repair: starting " + s.name);
        let r: { ok: boolean; detail?: string };
        try {
          r = await this.deps.startSpace(s.name);
        } catch (err) {
          r = { ok: false, detail: err instanceof Error ? err.message : String(err) };
        }
        if (!r.ok) ok = false;
        log("network repair: " + s.name + (r.ok ? " started" : " did not start (" + (r.detail ?? "no reason given").slice(0, 200) + "); run: prime spaces start " + s.name));
        this.setPending(s.name, false);
      }
    }
    return ok ? "restarted" : "failed";
  }

  /** Remove this storage's stale netns file, when nothing of the storage runs and podman's own namespace does not hold it. */
  private async dropStaleNetns(): Promise<void> {
    const { log } = this.deps;
    const others = await this.deps.podman(["ps", "--format", "{{.Names}}"], 30_000);
    const busy = others.out.split("\n").map((l) => l.trim()).filter(Boolean);
    if (others.code !== 0) {
      log("network repair: cannot tell whether a container still uses the netns (" + (others.err || others.out).trim().slice(0, 120) + "); the netns file is left alone");
      return;
    }
    if (busy.length > 0) {
      log("network repair: still running: " + busy.join(", ") + "; the netns file is left alone");
      return;
    }
    const file = await this.deps.ownNetnsFile();
    if (file === undefined) {
      log("network repair: this storage's netns file is not found (or cannot be told); nothing is removed");
      return;
    }
    if (await this.deps.isMounted(file)) {
      log("network repair: " + file + " is a mount in podman's namespace (or that cannot be read); left alone");
      return;
    }
    try {
      this.deps.removeFile(file);
      log("network repair: removed the stale netns file " + file);
    } catch (err) {
      log("network repair: cannot remove " + file + " (" + (err instanceof Error ? err.message : String(err)) + ")");
    }
  }
}

/**
 * The name podman 4.9 gives the rootless netns file of a storage: `rootless-netns-` and the first 20 hex digits of the sha256 of the
 * storage's static directory (`<graphRoot>/libpod`, unless `static_dir` says otherwise). Every storage of a user has its own file;
 * a file of another storage is not this one's to remove.
 */
export function rootlessNetnsName(staticDir: string): string {
  return "rootless-netns-" + createHash("sha256").update(staticDir).digest("hex").slice(0, 20);
}

/** The static directory of the storage that `podman info --format json` describes: its graph root's `libpod` (or the info's own word, when it has one). */
export function staticDirOf(info: unknown): string | undefined {
  const store = (info as { store?: { graphRoot?: unknown; staticDir?: unknown } } | undefined)?.store;
  if (typeof store?.staticDir === "string" && store.staticDir !== "") return store.staticDir;
  return typeof store?.graphRoot === "string" && store.graphRoot !== "" ? join(store.graphRoot, "libpod") : undefined;
}

/** This storage's rootless netns file if it is there (undefined: no runtime directory, no static directory, or no such file). */
export function ownRootlessNetnsFile(runtimeDir: string | undefined, info: unknown, exists: (p: string) => boolean = existsSync): string | undefined {
  const staticDir = staticDirOf(info);
  if (!runtimeDir || !staticDir) return undefined;
  const file = join(runtimeDir, "netns", rootlessNetnsName(staticDir));
  return exists(file) ? file : undefined;
}

/** Undo the escapes of /proc/self/mountinfo (a space is \040). */
function unescapeMount(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

/** Whether `file` is a mount point in a mount table (the fifth field of each line of /proc/<pid>/mountinfo). Text with no lines at all says nothing: it counts as mounted. */
export function isMountPoint(file: string, mountinfo: string): boolean {
  const lines = mountinfo.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return true;
  return lines.some((line) => {
    const mountPoint = line.split(" ")[4];
    return mountPoint !== undefined && unescapeMount(mountPoint) === file;
  });
}

/**
 * Whether the file is mounted where podman keeps its netns bind mounts: the mount namespace of podman's user namespace, which
 * `podman unshare` enters (the host's own table does not show them). An answer that cannot be had is "mounted": nothing is removed.
 */
export async function mountedInPodmanNs(file: string, run: (args: string[]) => Promise<{ code: number; out: string }>): Promise<boolean> {
  try {
    const r = await run(["unshare", "cat", "/proc/self/mountinfo"]);
    if (r.code !== 0) return true;
    return isMountPoint(file, r.out);
  } catch {
    return true;
  }
}

export function removeStaleFile(file: string): void {
  if (statSync(file).isDirectory()) throw new Error("it is a directory");
  rmSync(file);
}
