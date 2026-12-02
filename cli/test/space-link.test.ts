// A running space with no link to the gateway: seen after a while, told apart as a DNS failure, written into the agent's state, and repaired for the
// configuration's own spaces only, a little at a time. Nothing here touches podman: the runtime, the gateway and the files are fakes.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { SpaceEntry } from "../src/config.ts";
import { saveConfig } from "../src/config.ts";
import { fleetAgentDir, linkDownText, liveLinksDown, makeLinkTick, repairShutdownWaitMs, repairStartCommand, settleRepair, writeAgentState } from "../src/fleet-daemon.ts";
import { SPACE_START_NO_AGENT } from "../src/space-runtime.ts";
import { agentAfterStart, startNeedsAgent, statusCell } from "../src/spaces.ts";
import {
  LINK_DOWN_AFTER_MS,
  LinkWatch,
  NETNS_BROKEN,
  NetRepair,
  REPAIR_MAX_ATTEMPTS,
  REPAIR_MIN_INTERVAL_MS,
  gatewayHost,
  isMountPoint,
  mountedInPodmanNs,
  ownRootlessNetnsFile,
  resolvesFrom,
  rootlessNetnsName,
  staticDirOf,
  type LinkProbe,
  type OwnSpace,
  type RepairDeps,
  type RepairState,
} from "../src/space-link.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const space = (over: Partial<SpaceEntry> = {}): SpaceEntry => ({ id: "s", runtime: "podman", image: "i", mode: "persistent", container: "c1", token: "t", gateway: "https://gw.acme.example", ...over }) as SpaceEntry;

describe("the link of a running space", () => {
  function watch(probe: () => LinkProbe, resolves: () => boolean | undefined = () => false, running = () => true) {
    const clock = { at: 1_000_000 };
    let asked = 0;
    const w = new LinkWatch(
      { now: () => clock.at, running, probe: async () => probe(), resolves: async () => (asked++, resolves()) },
    );
    return { w, clock, asked: () => asked };
  }

  test("no link for less than the limit is not down; for longer it is, with the DNS told apart", async () => {
    const t = watch(() => "offline");
    await t.w.check("a", space());
    expect(t.w.down()).toEqual([]);
    expect(t.asked()).toBe(0);
    t.clock.at += LINK_DOWN_AFTER_MS + 1_000;
    await t.w.check("a", space());
    expect(t.w.down()).toEqual([{ space: "a", since: new Date(1_000_000).toISOString(), dns: true }]);
    expect(t.asked()).toBe(1);
  });

  test("a name that resolves is not a DNS failure, and one that cannot be asked is left unsaid", async () => {
    const ok = watch(() => "offline", () => true);
    await ok.w.check("a", space());
    ok.clock.at += LINK_DOWN_AFTER_MS + 1;
    await ok.w.check("a", space());
    expect(ok.w.down()[0]).toEqual({ space: "a", since: new Date(1_000_000).toISOString(), dns: false });
    const unknown = watch(() => "offline", () => undefined);
    await unknown.w.check("a", space());
    unknown.clock.at += LINK_DOWN_AFTER_MS + 1;
    await unknown.w.check("a", space());
    expect(unknown.w.down()).toEqual([{ space: "a", since: new Date(1_000_000).toISOString() }]);
  });

  test("a tunnel that is up, a container that stopped, or a gateway that cannot be asked clears or keeps nothing wrong", async () => {
    let state: LinkProbe = "offline";
    let up = true;
    const t = watch(() => state, () => false, () => up);
    await t.w.check("a", space());
    t.clock.at += LINK_DOWN_AFTER_MS + 1;
    await t.w.check("a", space());
    expect(t.w.down()).toHaveLength(1);
    // The gateway cannot be asked: the host's own network, not the space's. What was known stays; nothing new is claimed.
    state = "unknown";
    await t.w.check("a", space());
    expect(t.w.down()).toHaveLength(1);
    state = "online";
    await t.w.check("a", space());
    expect(t.w.down()).toEqual([]);
    expect(t.w.anyDown()).toBe(false);
    state = "offline";
    await t.w.check("a", space());
    expect(t.w.anyDown()).toBe(true);
    up = false;
    await t.w.check("a", space());
    expect(t.w.anyDown()).toBe(false);
  });

  test("getent's answers and the gateway's name", () => {
    expect(resolvesFrom(0)).toBe(true);
    expect(resolvesFrom(2)).toBe(false);
    expect(resolvesFrom(126)).toBeUndefined();
    expect(resolvesFrom(1)).toBeUndefined();
    expect(gatewayHost("https://gw.acme.example:8443/x")).toBe("gw.acme.example");
    expect(gatewayHost("http://10.0.0.5:80")).toBeUndefined();
    expect(gatewayHost("http://[::1]:80")).toBeUndefined();
    expect(gatewayHost(undefined)).toBeUndefined();
    expect(gatewayHost("not a url")).toBeUndefined();
  });
});

describe("what the agent writes is what a list shows", () => {
  let dir: string;
  let configPath: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prime-space-link-"));
    configPath = join(dir, "config.yaml");
    mkdirSync(fleetAgentDir(configPath), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("liveLinksDown reads the links of a live agent, and says nothing for a dead or silent one", () => {
    const base = { pid: process.pid, started_at: "x", config_path: configPath, updated_at: new Date().toISOString() };
    expect(liveLinksDown(configPath)).toBeUndefined();
    writeAgentState(configPath, { ...base, links: [{ space: "a", since: "2026-01-01T00:00:00.000Z", dns: true }, { space: "b", since: "2026-01-01T00:00:00.000Z" }] });
    const links = liveLinksDown(configPath)!;
    expect(linkDownText(links.get("a")!)).toBe("link down (dns)");
    expect(linkDownText(links.get("b")!)).toBe("link down");
    expect(links.has("c")).toBe(false);
    writeAgentState(configPath, { ...base });
    expect(liveLinksDown(configPath)!.size).toBe(0);
    writeAgentState(configPath, { ...base, pid: 2 ** 22 + 777, links: [{ space: "a", since: "x" }] });
    expect(liveLinksDown(configPath)).toBeUndefined();
    writeAgentState(configPath, { ...base, updated_at: new Date(Date.now() - 3_600_000).toISOString(), links: [{ space: "a", since: "x" }] });
    expect(liveLinksDown(configPath)).toBeUndefined();
  });
});

// ---- the repair ---------------------------------------------------------------------------------------------------------

type Answer = { code: number; out?: string; err?: string };
const NETNS_MSG = "Error: failed to mount runtime directory for rootless netns: permission denied";
const OWN_NETNS = "/run/user/1/netns/rootless-netns-0123456789abcdef0123";

function rig(opts: Partial<Omit<RepairDeps, "podman">> & { own?: OwnSpace[]; runningNames?: string[]; podman?: (args: string[]) => Answer } = {}) {
  const { own: givenOwn, runningNames, podman: givenPodman, ...over } = opts;
  const clock = { at: 5_000_000 };
  const lines: string[] = [];
  const calls: string[][] = [];
  const started: string[] = [];
  const removed: string[] = [];
  const entry = space();
  const own: OwnSpace[] = givenOwn ?? [{ name: "a", container: "ca", entry }, { name: "b", container: "cb", entry }];
  const runningNow = new Set(runningNames ?? own.map((o) => o.name));
  const answer: (args: string[]) => Answer = givenPodman ?? (() => ({ code: 0 }));
  const deps: RepairDeps = {
    now: () => clock.at,
    log: (l) => void lines.push(l),
    ownSpaces: () => own,
    running: (s) => runningNow.has(s.name),
    podman: async (args) => {
      calls.push(args);
      const r = answer(args);
      // A stop that worked takes the container down; one that failed leaves it running.
      if (args[0] === "stop" && r.code === 0) runningNow.delete(own.find((o) => o.container === args[args.length - 1])!.name);
      return { code: r.code, out: r.out ?? "", err: r.err ?? "" };
    },
    ownNetnsFile: async () => OWN_NETNS,
    isMounted: async () => false,
    removeFile: (f) => void removed.push(f),
    startSpace: async (name) => (started.push(name), { ok: true }),
    ...over,
  };
  return { repair: new NetRepair(deps), clock, lines, calls, started, removed, runningNow };
}
const down = (...names: string[]) => names.map((space) => ({ space, since: "x", dns: true as const }));
const brokenNetns = (ps: Answer = { code: 0, out: "" }) => (args: string[]): Answer => (args[0] === "network" ? { code: 125, err: NETNS_MSG } : args[0] === "ps" ? ps : { code: 0 });

describe("repairing the network of this configuration's own spaces", () => {
  test("step one: a reload of the container that is down, and nothing else", async () => {
    const t = rig();
    expect(await t.repair.attempt(down("a"))).toBe("reloaded");
    expect(t.calls).toEqual([["network", "reload", "ca"]]);
    expect(t.started).toEqual([]);
    expect(t.lines.some((l) => l.includes("podman network reload ca"))).toBe(true);
  });

  test("a link that is down although the name resolves is not repaired", async () => {
    const t = rig();
    expect(await t.repair.attempt([{ space: "a", since: "x", dns: false }])).toBe("skipped");
    expect(t.calls).toEqual([]);
  });

  test("a space that is not of this configuration is never touched", async () => {
    const t = rig();
    expect(await t.repair.attempt(down("stranger"))).toBe("skipped");
    expect(t.calls).toEqual([]);
    expect(t.lines.join("\n")).toContain("nothing is touched");
  });

  test("a broken rootless netns: the running spaces are stopped (and the log says why), this storage's stale file is removed, and they are started again", async () => {
    const t = rig({ podman: brokenNetns() });
    expect(await t.repair.attempt(down("a"))).toBe("restarted");
    expect(t.calls.map((c) => c.join(" "))).toEqual(["network reload ca", "stop -t 20 ca", "stop -t 20 cb", "ps --format {{.Names}}"]);
    expect(t.removed).toEqual([OWN_NETNS]);
    expect(t.started).toEqual(["a", "b"]);
    const log = t.lines.join("\n");
    expect(log).toContain("removed the stale netns file");
    expect(log).toContain("starting a");
    expect(log).toContain("shares the broken netns");
    expect(log).toContain("sessions inside end");
  });

  test("the netns file stays when a container of the storage still runs, when none can be told, when podman's namespace holds it, or when that cannot be read", async () => {
    const busy = rig({ podman: brokenNetns({ code: 0, out: "someone-elses\n" }) });
    expect(await busy.repair.attempt(down("a"))).toBe("restarted");
    expect(busy.removed).toEqual([]);
    expect(busy.lines.join("\n")).toContain("someone-elses");
    const unsure = rig({ podman: brokenNetns({ code: 125 }) });
    await unsure.repair.attempt(down("a"));
    expect(unsure.removed).toEqual([]);
    const unknown = rig({ podman: brokenNetns(), ownNetnsFile: async () => undefined });
    await unknown.repair.attempt(down("a"));
    expect(unknown.removed).toEqual([]);
    expect(unknown.started).toEqual(["a", "b"]);
    const mounted = rig({ podman: brokenNetns(), isMounted: async () => true });
    await mounted.repair.attempt(down("a"));
    expect(mounted.removed).toEqual([]);
    expect(mounted.lines.join("\n")).toContain("left alone");
    expect(NETNS_BROKEN.test(NETNS_MSG)).toBe(true);
  });

  test("a space whose stop failed is not counted as stopped, and is not started again", async () => {
    const t = rig({ podman: (args) => (args[0] === "network" ? { code: 125, err: NETNS_MSG } : args[0] === "stop" && args[3] === "cb" ? { code: 1, err: "busy" } : { code: 0 }) });
    await t.repair.attempt(down("a"));
    expect(t.started).toEqual(["a"]);
    expect(t.lines.join("\n")).toContain("stop of cb failed");
  });

  test("a space that does not come back is said, and does not keep the others down; the repair is a failure", async () => {
    const started: string[] = [];
    const t = rig({
      podman: brokenNetns(),
      startSpace: async (name) => (started.push(name), name === "a" ? { ok: false, detail: "cannot start the space" } : { ok: true }),
    });
    expect(await t.repair.attempt(down("a"))).toBe("failed");
    expect(started).toEqual(["a", "b"]);
    expect(t.lines.join("\n")).toContain("did not start (cannot start the space)");
  });

  test("at most one attempt in ten minutes, and three until the link has been seen healthy", async () => {
    const t = rig();
    expect(await t.repair.attempt(down("a"))).toBe("reloaded");
    t.clock.at += REPAIR_MIN_INTERVAL_MS - 1_000;
    expect(await t.repair.attempt(down("a"))).toBe("skipped");
    expect(t.calls).toHaveLength(1);
    for (let i = 1; i < REPAIR_MAX_ATTEMPTS; i++) {
      t.clock.at += REPAIR_MIN_INTERVAL_MS;
      expect(await t.repair.attempt(down("a"))).toBe("reloaded");
    }
    t.clock.at += REPAIR_MIN_INTERVAL_MS;
    expect(await t.repair.attempt(down("a"))).toBe("skipped");
    expect(t.calls).toHaveLength(REPAIR_MAX_ATTEMPTS);
    expect(t.lines.filter((l) => l.includes("giving up")).length).toBe(1);
    // Healthy again: the budget is back (the wait between two attempts is not).
    t.repair.healthy();
    expect(await t.repair.attempt(down("a"))).toBe("reloaded");
  });

  test("the attempts survive a restart of the agent: a new repair that reads them does not start over", async () => {
    let kept: RepairState | undefined;
    const store = { read: () => kept, write: (state: RepairState) => void (kept = state) };
    const first = rig({ store });
    for (let i = 0; i < REPAIR_MAX_ATTEMPTS; i++) {
      expect(await first.repair.attempt(down("a"))).toBe("reloaded");
      first.clock.at += REPAIR_MIN_INTERVAL_MS;
    }
    expect(kept?.attempts).toBe(REPAIR_MAX_ATTEMPTS);
    const second = rig({ store });
    second.clock.at = first.clock.at + REPAIR_MIN_INTERVAL_MS;
    expect(await second.repair.attempt(down("a"))).toBe("skipped");
    expect(second.calls).toEqual([]);
    // A last attempt of "the future" (the clock moved back) is not a wait that never ends.
    kept = { attempts: 1, lastAt: second.clock.at + 99 * REPAIR_MIN_INTERVAL_MS };
    const third = rig({ store });
    third.clock.at = second.clock.at + REPAIR_MIN_INTERVAL_MS;
    expect(await third.repair.attempt(down("a"))).toBe("reloaded");
    // Healthy: the count goes, and that is kept too.
    third.repair.healthy();
    expect(kept?.attempts).toBe(0);
  });
});

describe("an agent that is stopping while a repair is at work", () => {
  test("never begins step 2: nothing is stopped", async () => {
    let stopping = false;
    const t = rig({ podman: (args) => (args[0] === "network" ? ((stopping = true), { code: 125, err: NETNS_MSG }) : { code: 0 }), stopping: () => stopping });
    expect(await t.repair.attempt(down("a"))).toBe("skipped");
    expect(t.calls.map((c) => c[0])).toEqual(["network"]);
    expect(t.started).toEqual([]);
    expect(t.lines.join("\n")).toContain("the agent is stopping");
  });

  test("one that is asked to stop after it has stopped a space still starts it again, and stops no more", async () => {
    let stopping = false;
    const t = rig({
      podman: (args) => {
        if (args[0] === "stop" && args[3] === "ca") stopping = true;
        return brokenNetns()(args);
      },
      stopping: () => stopping,
    });
    expect((await t.repair.attempt(down("a"))) satisfies string).toBe("restarted");
    expect(t.calls.filter((c) => c[0] === "stop").map((c) => c[3])).toEqual(["ca"]);
    expect(t.started).toEqual(["a"]);
    expect([...t.runningNow]).toEqual(["b"]);
    expect(t.lines.join("\n")).toContain("no more spaces are stopped");
  });

  test("a failure while spaces are down (the netns cannot be removed) does not keep them down", async () => {
    const t = rig({
      podman: brokenNetns(),
      removeFile: () => {
        throw new Error("EPERM");
      },
    });
    expect(await t.repair.attempt(down("a"))).toBe("restarted");
    expect(t.started).toEqual(["a", "b"]);
    const crash = rig({ podman: brokenNetns(), ownNetnsFile: async () => { throw new Error("podman gone"); } });
    expect(await crash.repair.attempt(down("a"))).toBe("failed");
    expect(crash.started).toEqual(["a", "b"]);
  });
});

describe("what a repair that was ended in the middle leaves", () => {
  const kept = () => {
    let state: RepairState | undefined;
    return { read: () => state, write: (s: RepairState) => void (state = s), get: () => state };
  };

  test("a space is written down before it is stopped and until it is started; the next agent starts what is still written", async () => {
    const store = kept();
    const never = new Promise<{ ok: boolean }>(() => {});
    const t = rig({ podman: brokenNetns(), store, startSpace: () => never });
    // The agent is ended while the first space is being started again: this attempt never returns.
    void t.repair.attempt(down("a"));
    for (let i = 0; i < 100 && !(t.lines.some((l) => l.includes("starting a"))); i++) await Bun.sleep(10);
    expect(store.get()?.pending).toEqual(["a", "b"]);
    expect(t.repair.pending()).toEqual(["a", "b"]);
    // The next agent: the same files, and spaces that do not run.
    const lines: string[] = [];
    const started: string[] = [];
    const entry = space();
    const own: OwnSpace[] = [{ name: "a", container: "ca", entry }, { name: "b", container: "cb", entry }, { name: "c", container: "cc", entry }];
    const next = new NetRepair({
      log: (l) => void lines.push(l),
      ownSpaces: () => own,
      running: () => false,
      podman: async () => ({ code: 0, out: "", err: "" }),
      ownNetnsFile: async () => undefined,
      isMounted: async () => true,
      removeFile: () => {},
      startSpace: async (name) => (started.push(name), { ok: true }),
      store,
    });
    expect(next.pending()).toEqual(["a", "b"]);
    await next.resume();
    expect(started).toEqual(["a", "b"]);
    expect(next.pending()).toEqual([]);
    expect(store.get()?.pending).toBeUndefined();
    expect(lines.join("\n")).toContain("an earlier repair stopped a");
    // Nothing left: nothing is started again.
    await next.resume();
    expect(started).toEqual(["a", "b"]);
  });

  test("a name that runs again, or is no longer a space of the configuration, is dropped; one that does not start is said once and not tried at every start", async () => {
    const store = kept();
    store.write({ attempts: 1, lastAt: 1, pending: ["gone", "up", "bad"] });
    const lines: string[] = [];
    const started: string[] = [];
    const entry = space();
    const own: OwnSpace[] = [{ name: "up", container: "cu", entry }, { name: "bad", container: "cbad", entry }];
    const repair = new NetRepair({
      log: (l) => void lines.push(l),
      ownSpaces: () => own,
      running: (s) => s.name === "up",
      podman: async () => ({ code: 0, out: "", err: "" }),
      ownNetnsFile: async () => undefined,
      isMounted: async () => true,
      removeFile: () => {},
      startSpace: async (name) => (started.push(name), { ok: false, detail: "no" }),
      store,
    });
    await repair.resume();
    expect(started).toEqual(["bad"]);
    expect(lines.join("\n")).toContain("run: prime spaces start bad");
    expect(repair.pending()).toEqual([]);
    expect(store.get()).toMatchObject({ attempts: 1 });
  });

  test("a space that was started again is no longer written down, and a stop that failed is not either", async () => {
    const store = kept();
    const t = rig({ podman: (args) => (args[0] === "network" ? { code: 125, err: NETNS_MSG } : args[0] === "stop" && args[3] === "cb" ? { code: 1 } : { code: 0 }), store });
    await t.repair.attempt(down("a"));
    expect(t.repair.pending()).toEqual([]);
    expect(store.get()?.pending).toBeUndefined();
  });
});

describe("this storage's rootless netns file, and only that", () => {
  test("podman 4.9's name is the sha256 of the static directory, 20 hex digits", () => {
    expect(rootlessNetnsName("/home/acme/.local/share/containers/storage/libpod")).toBe("rootless-netns-5b6d222fc04b0cf7ef93");
    expect(staticDirOf({ store: { graphRoot: "/srv/store" } })).toBe(join("/srv/store", "libpod"));
    expect(staticDirOf({ store: { graphRoot: "/srv/store", staticDir: "/srv/static" } })).toBe("/srv/static");
    expect(staticDirOf({})).toBeUndefined();
    expect(staticDirOf(undefined)).toBeUndefined();
  });

  test("two storages on one user: the other's file is never the one that is named, found or removed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-netns-"));
    try {
      const runtime = join(dir, "run");
      mkdirSync(join(runtime, "netns"), { recursive: true });
      const mine = { store: { graphRoot: join(dir, "mine") } };
      const theirs = { store: { graphRoot: join(dir, "theirs") } };
      const ownFile = join(runtime, "netns", rootlessNetnsName(join(dir, "mine", "libpod")));
      const foreignFile = join(runtime, "netns", rootlessNetnsName(join(dir, "theirs", "libpod")));
      const containerNetns = join(runtime, "netns", "netns-0b1c2d3e-aaaa-bbbb-cccc-1234567890ab");
      for (const f of [ownFile, foreignFile, containerNetns]) writeFileSync(f, "");
      expect(ownFile).not.toBe(foreignFile);
      expect(ownRootlessNetnsFile(runtime, mine)).toBe(ownFile);
      expect(ownRootlessNetnsFile(runtime, theirs)).toBe(foreignFile);
      // A repair of this storage: the spaces are its own, the file is its own, and the other storage's is left in place.
      const t = rig({ podman: brokenNetns(), ownNetnsFile: async () => ownRootlessNetnsFile(runtime, mine), removeFile: (f) => rmSync(f) });
      expect(await t.repair.attempt(down("a"))).toBe("restarted");
      expect(existsSync(ownFile)).toBe(false);
      expect(existsSync(foreignFile)).toBe(true);
      expect(existsSync(containerNetns)).toBe(true);
      expect(t.calls.flat().filter((x) => x.startsWith("foreign"))).toEqual([]);
      // Without a graph root or a runtime directory nothing is named; a file that is not there is none.
      expect(ownRootlessNetnsFile(runtime, {})).toBeUndefined();
      expect(ownRootlessNetnsFile(undefined, mine)).toBeUndefined();
      // The own file was removed by the repair: it is not there any more.
      expect(ownRootlessNetnsFile(runtime, mine)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a mount in podman's own namespace", () => {
  const table = [
    "36 35 98:0 /x /run/user/7/netns/rootless-netns-0123456789abcdef0123 rw - nsfs nsfs rw",
    "40 35 98:0 /run/user/7/netns/rootless-netns-aaaaaaaaaaaaaaaaaaaa /somewhere rw - tmpfs tmpfs rw",
    "41 35 98:0 / /run/user/7/with\\040space rw - tmpfs tmpfs rw",
  ].join("\n");

  test("the mount point is the fifth field, escapes undone; a path that only appears in another column is not a mount", () => {
    expect(isMountPoint("/run/user/7/netns/rootless-netns-0123456789abcdef0123", table)).toBe(true);
    expect(isMountPoint("/run/user/7/netns/rootless-netns-aaaaaaaaaaaaaaaaaaaa", table)).toBe(false);
    expect(isMountPoint("/run/user/7/with space", table)).toBe(true);
    expect(isMountPoint("/run/user/7/other", table)).toBe(false);
    // A table with nothing in it says nothing: nothing is removed.
    expect(isMountPoint("/run/user/7/other", "")).toBe(true);
  });

  test("it is read inside podman unshare; a mount seen only there blocks the removal; an error blocks it too", async () => {
    const seen: string[][] = [];
    const inside = async (args: string[]) => (seen.push(args), { code: 0, out: table });
    expect(await mountedInPodmanNs("/run/user/7/netns/rootless-netns-0123456789abcdef0123", inside)).toBe(true);
    expect(seen).toEqual([["unshare", "cat", "/proc/self/mountinfo"]]);
    expect(await mountedInPodmanNs("/run/user/7/netns/rootless-netns-bbbbbbbbbbbbbbbbbbbb", inside)).toBe(false);
    expect(await mountedInPodmanNs("/x", async () => ({ code: 125, out: "" }))).toBe(true);
    expect(await mountedInPodmanNs("/x", async () => { throw new Error("no podman"); })).toBe(true);
    // And the repair keeps the file when that view says mounted.
    const t = rig({ podman: brokenNetns(), isMounted: (f) => mountedInPodmanNs(f, async () => ({ code: 0, out: "1 2 3:4 / " + f + " rw - nsfs nsfs rw" })) });
    await t.repair.attempt(down("a"));
    expect(t.removed).toEqual([]);
    expect(t.started).toEqual(["a", "b"]);
  });
});

describe.skipIf(process.platform === "win32")("the agent's look at the links (a fake gateway, a fake podman)", () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;
  let tunnel: "up" | "down";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prime-link-tick-"));
    tunnel = "down";
    server = Bun.serve({
      port: 0,
      fetch: () => (tunnel === "up" ? new Response('{"jsonrpc":"2.0","id":1,"result":{}}') : new Response('{"error":"device offline"}', { status: 503 })),
    });
  });
  afterEach(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a running space without a tunnel for three minutes is down (dns), and its own container is reloaded; a tunnel clears it", async () => {
    const log = join(dir, "podman.log");
    // inspect says running; getent says "not found" (2); everything else succeeds and is written down.
    const podman = join(dir, "podman");
    writeFileSync(podman, `#!/bin/sh\necho "$*" >> ${log}\ncase "$1" in inspect) echo running;; exec) exit 2;; esac\n`);
    chmodSync(podman, 0o755);
    const configPath = join(dir, "config.yaml");
    const entry = space({ container: "c1", gateway: "http://localhost:" + server.port, gateway_device: "dev-1", remote_token: "rt", fleet: "acme" });
    saveConfig(configPath, { defaults: {}, devices: {}, spaces: { a: entry, other: space({ container: "not-ours-but-in-config" }) }, codeMcp: {} } as never);
    const clock = { at: 10_000_000 };
    let links: Array<{ space: string; dns?: boolean }> = [];
    const loops = new Map([["a", { space: entry }]]) as never;
    const tick = makeLinkTick(configPath, { kind: "podman", bin: podman }, loops, (found) => void (links = found), () => {}, () => clock.at);
    await tick();
    expect(links).toEqual([]);
    clock.at += 4 * 60_000;
    await tick();
    expect(links.map((l) => ({ space: l.space, dns: l.dns }))).toEqual([{ space: "a", dns: true }]);
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("exec c1 getent hosts localhost");
    // The repair reloads the space that is down, and no other container of the configuration.
    expect(calls).toContain("network reload c1");
    expect(calls.split("\n").filter((l) => l.startsWith("network reload"))).toEqual(["network reload c1"]);
    tunnel = "up";
    clock.at += 61_000;
    await tick();
    expect(links).toEqual([]);
  });

  /** A podman that says what it is asked: `reload` fails with a broken netns when `broken`, `stop` takes a second to take the container down. */
  function fakePodman(broken: boolean): { bin: string; log: string } {
    const log = join(dir, "podman.log");
    const bin = join(dir, "podman");
    writeFileSync(
      bin,
      `#!/bin/sh
echo "$*" >> ${log}
case "$1" in
  inspect) if [ -f ${dir}/stopped-$4 ]; then echo exited; else echo running; fi;;
  exec) exit 2;;
  network) ${broken ? 'echo "Error: failed to mount runtime directory for rootless netns" >&2; exit 125' : "exit 0"};;
  stop) sleep 0.3; touch ${dir}/stopped-$4;;
  ps) ;;
esac
`,
    );
    chmodSync(bin, 0o755);
    return { bin, log };
  }
  const link = (over: Partial<SpaceEntry> = {}) => space({ container: "c1", gateway: "http://localhost:" + server.port, gateway_device: "dev-1", remote_token: "rt", fleet: "acme", ...over });
  const configOf = (spaces: Record<string, SpaceEntry>): string => {
    const configPath = join(dir, "config.yaml");
    saveConfig(configPath, { defaults: {}, devices: {}, spaces, codeMcp: {} } as never);
    return configPath;
  };

  test("only podman runtimes are repaired: a space on another runtime is looked at, and nothing is reloaded or stopped", async () => {
    const { bin, log } = fakePodman(false);
    const entry = link();
    const configPath = configOf({ a: entry });
    const clock = { at: 10_000_000 };
    let links: Array<{ space: string }> = [];
    const tick = makeLinkTick(configPath, { kind: "docker", bin }, new Map([["a", { space: entry }]]) as never, (found) => void (links = found), () => {}, () => clock.at);
    await tick();
    clock.at += 4 * 60_000;
    await tick();
    expect(links.map((l) => l.space)).toEqual(["a"]);
    expect(readFileSync(log, "utf8")).not.toContain("network reload");
  });

  test("a container of the configuration that is not a podman space is not reloaded, even when it is seen down", async () => {
    const { bin, log } = fakePodman(false);
    const mine = link();
    const other = link({ runtime: "docker", container: "dock1" });
    const configPath = configOf({ a: mine, d: other });
    const clock = { at: 10_000_000 };
    const tick = makeLinkTick(configPath, { kind: "podman", bin }, new Map([["a", { space: mine }], ["d", { space: other }]]) as never, () => {}, () => {}, () => clock.at);
    await tick();
    clock.at += 4 * 60_000;
    await tick();
    const reloads = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("network reload"));
    expect(reloads).toEqual(["network reload c1"]);
  });

  test("a stop asked while a repair has stopped a space waits for it to put the space back, and a stopping agent begins no repair", async () => {
    const { bin, log } = fakePodman(true);
    const entry = link();
    const configPath = configOf({ a: entry });
    const clock = { at: 10_000_000 };
    const started: string[] = [];
    const tick = makeLinkTick(configPath, { kind: "podman", bin }, new Map([["a", { space: entry }]]) as never, () => {}, () => {}, () => clock.at, async (name) => (started.push(name), { ok: true }));
    await tick();
    clock.at += 4 * 60_000;
    const repairing = tick();
    // The repair is at its stop of the space (the fake takes a moment); the agent is asked to leave now.
    const stopped = (): boolean => existsSync(log) && readFileSync(log, "utf8").includes("stop -t 20 c1");
    for (let i = 0; i < 150 && !stopped(); i++) await Bun.sleep(20);
    expect(stopped()).toBe(true);
    tick.stop();
    await tick.settled();
    await repairing;
    expect(started).toEqual(["a"]);
    expect(readFileSync(log, "utf8")).toContain("stop -t 20 c1");
    // Once stopping, a tick does nothing at all (the fake's log does not grow).
    const before = readFileSync(log, "utf8");
    clock.at += 20 * 60_000;
    await tick();
    expect(readFileSync(log, "utf8")).toBe(before);
  }, 20_000);

  test("the first look of a new agent starts what an earlier repair left stopped, once", async () => {
    const { bin } = fakePodman(false);
    writeFileSync(join(dir, "stopped-c1"), "");
    const entry = link();
    const configPath = configOf({ a: entry });
    mkdirSync(fleetAgentDir(configPath), { recursive: true });
    writeFileSync(join(fleetAgentDir(configPath), "net-repair.json"), JSON.stringify({ attempts: 1, lastAt: 1, pending: ["a"] }));
    const clock = { at: 10_000_000 };
    const started: string[] = [];
    const tick = makeLinkTick(configPath, { kind: "podman", bin }, new Map([["a", { space: entry }]]) as never, () => {}, () => {}, () => clock.at, async (name) => (started.push(name), { ok: true }));
    await tick();
    expect(started).toEqual(["a"]);
    expect(tick.pending()).toEqual([]);
    clock.at += 61_000;
    await tick();
    expect(started).toEqual(["a"]);
    expect(JSON.parse(readFileSync(join(fleetAgentDir(configPath), "net-repair.json"), "utf8")).pending).toBeUndefined();
  });

  test("an agent that is stopping never begins step 2, and the spaces are not touched", async () => {
    const { bin, log } = fakePodman(true);
    const entry = link();
    const configPath = configOf({ a: entry });
    const clock = { at: 10_000_000 };
    let stopping = false;
    const started: string[] = [];
    const tick = makeLinkTick(configPath, { kind: "podman", bin }, new Map([["a", { space: entry }]]) as never, () => {}, () => {}, () => clock.at, async (name) => (started.push(name), { ok: true }), () => stopping);
    await tick();
    clock.at += 4 * 60_000;
    stopping = true;
    await tick.settled();
    await tick();
    expect(started).toEqual([]);
    expect(readFileSync(log, "utf8")).not.toContain("stop -t");
  });
});

describe("a repair starts a space without touching the agent", () => {
  test("the start is `prime spaces start` of this configuration, with what the person allowed, and says it must not start the agent", () => {
    const { cmd, env } = repairStartCommand("/tmp/acme/config.yaml", "a", space({ allow_no_limits: true }), { PATH: "/bin" });
    expect(cmd.slice(-6)).toEqual(["spaces", "start", "a", "--config", resolve("/tmp/acme/config.yaml"), "--allow-no-limits"]);
    expect(env[SPACE_START_NO_AGENT]).toBe("1");
    expect(env.PATH).toBe("/bin");
    expect(repairStartCommand("/tmp/acme/config.yaml", "a", space(), {}).cmd.some((a) => a.startsWith("--allow"))).toBe(false);
  });

  test("a start that is asked not to start the agent does not; any other start of a fleet space does", () => {
    expect(startNeedsAgent({ fleet: "acme" }, {})).toBe(true);
    expect(startNeedsAgent({ fleet: "acme" }, { [SPACE_START_NO_AGENT]: "1" })).toBe(false);
    expect(startNeedsAgent({}, {})).toBe(false);
  });
});

describe("the status of a running space whose link is down", () => {
  test("says so, with the DNS told apart; a space without a link problem, and a stopped one, do not", () => {
    // eslint-disable-next-line no-control-regex
    const plain = (t: string): string => t.replace(/\u001b\[[0-9;]*m/g, "");
    expect(plain(statusCell("running", { space: "a", since: "x", dns: true }))).toBe("running, link down (dns)");
    expect(plain(statusCell("running", { space: "a", since: "x" }))).toBe("running, link down");
    expect(plain(statusCell("running", undefined))).toBe("running");
    expect(plain(statusCell("stopped", { space: "a", since: "x", dns: true }))).toBe("stopped");
    expect(plain(statusCell("unknown", undefined))).toBe("unknown");
  });
});

describe("the agent leaves only when its repair has put the spaces back", () => {
  test("the wait is what the manager gives the agent, less a margin", () => {
    expect(repairShutdownWaitMs("linux")).toBe(240_000);
    expect(repairShutdownWaitMs("darwin")).toBe(240_000);
    expect(repairShutdownWaitMs("win32")).toBe(45_000);
  });

  test("a repair at work is waited for; one that outlasts the wait is left, with the spaces that may stay stopped said", async () => {
    const lines: string[] = [];
    let stopped = false;
    let release: () => void = () => {};
    const work = new Promise<void>((resolve) => void (release = resolve));
    const tick = { stop: () => void (stopped = true), settled: () => work, pending: () => ["a", "b"] };
    let done = false;
    const leaving = settleRepair(tick, 5_000, (l) => void lines.push(l)).then(() => void (done = true));
    await Bun.sleep(100);
    expect(stopped).toBe(true);
    expect(done).toBe(false);
    release();
    await leaving;
    expect(done).toBe(true);
    expect(lines).toEqual([]);
    // One that is still at it after the wait.
    const late = await (async () => {
      const out: string[] = [];
      await settleRepair({ stop: () => {}, settled: () => new Promise<void>(() => {}), pending: () => ["a", "b"] }, 100, (l) => void out.push(l));
      return out;
    })();
    expect(late).toHaveLength(1);
    expect(late[0]).toContain("May stay stopped: a, b");
    expect(late[0]).toContain("prime spaces start");
  });
});

describe("a start that the agent makes itself does not start the agent, and says so", () => {
  const ctx = () => {
    const notes: string[] = [];
    return { notes, ctx: { configPath: "/tmp/acme/config.yaml", note: (t: string) => void notes.push(t) } };
  };

  test("a fleet space starts the agent; with the variable set it does not, and a dim line says why; a space outside a fleet has nothing to say", async () => {
    const asked: string[] = [];
    const ensure = async (p: string) => void asked.push(p);
    const plain = ctx();
    await agentAfterStart(plain.ctx, { fleet: "acme" }, {}, ensure);
    expect(asked).toEqual(["/tmp/acme/config.yaml"]);
    expect(plain.notes).toEqual([]);
    const skipped = ctx();
    await agentAfterStart(skipped.ctx, { fleet: "acme" }, { [SPACE_START_NO_AGENT]: "1" }, ensure);
    expect(asked).toHaveLength(1);
    expect(skipped.notes.join("")).toContain(SPACE_START_NO_AGENT);
    const solo = ctx();
    await agentAfterStart(solo.ctx, {}, { [SPACE_START_NO_AGENT]: "1" }, ensure);
    await agentAfterStart(solo.ctx, {}, {}, ensure);
    expect(asked).toHaveLength(1);
    expect(solo.notes).toEqual([]);
    // An agent that cannot be started is a note, not a failure of the start.
    const failing = ctx();
    await agentAfterStart(failing.ctx, { fleet: "acme" }, {}, async () => {
      throw new Error("no way");
    });
    expect(failing.notes.join("")).toContain("the fleet agent did not start: no way");
  });
});
