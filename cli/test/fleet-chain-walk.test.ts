// A member that is behind a snapshot whose link to the one before it is wrong: builds before 26.11.49 named, as the snapshot a
// change follows, the last one the publisher had made itself, not the head it was published on. Such a snapshot has no seal,
// so nothing binds the link; the walk back from the head ends there instead of refusing the fleet, and a whole tree gets the
// member out. A sealed snapshot's link is bound by its seal, and one that does not add up is still refused.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadOrCreateKeyPair, NoRouteError, publish, pull, type MemberPaths, type PublishOptions } from "../src/fleet-agent";
import { fleetKeyFile, fleetsSync, readFleetState, syncFleetSpace } from "../src/fleets";
import { TamperedSnapshotError, forgetIncarnationAnswers } from "../src/fleet-trust";
import type { FleetManifest } from "../src/fleet-transport";

import { FakeGateway, credsFor, useFakeGateway } from "./fleet-fake-gateway";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const roots: string[] = [];
afterEach(() => {
  (globalThis as { __restoreFetch?: () => void }).__restoreFetch?.();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

interface World {
  root: string;
  gateway: FakeGateway;
  replica: MemberPaths;
  next(content: string, options?: PublishOptions): Promise<{ seq: number; manifestKey: string; full?: boolean; fullBecause?: string }>;
  manifest(key: string): FleetManifest;
  forge(m: FleetManifest): string;
  pullReplica(from: number): ReturnType<typeof pull>;
  read(): string;
}

async function world(): Promise<World> {
  forgetIncarnationAnswers();
  const root = mkdtempSync(join(tmpdir(), "fleet-chain-"));
  roots.push(root);
  const gateway = new FakeGateway();
  gateway.advanceMarksApplied = true;
  gateway.indexEnabled = false; // the walk is what is looked at
  useFakeGateway(gateway);
  const work = join(root, "primary");
  mkdirSync(work, { recursive: true });
  mkdirSync(join(root, "replica"), { recursive: true });
  const primary: MemberPaths = { work, gitDir: join(root, "p-meta"), keyFile: join(root, "p.key") };
  const replica: MemberPaths = { work: join(root, "replica"), gitDir: join(root, "r-meta"), keyFile: join(root, "r.key") };
  gateway.seed("primary-device", loadOrCreateKeyPair(primary.keyFile).publicKey);
  gateway.seed("replica-device", loadOrCreateKeyPair(replica.keyFile).publicKey);
  let last: { seq: number; commit: string; roster?: string } | null = null;
  const hash = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
  return {
    root,
    gateway,
    replica,
    async next(content, options) {
      writeFileSync(join(work, "file.txt"), content);
      const out = await publish(credsFor("primary-device"), "x", primary, last?.commit ?? null, last?.seq ?? 0, 2, last?.roster, options);
      last = out;
      return out;
    },
    manifest: (key) => JSON.parse(gateway.payloads.get(key)!.toString("utf8")) as FleetManifest,
    forge(m) {
      const bytes = Buffer.from(JSON.stringify(m), "utf8");
      const key = "fleets/x/manifests/" + hash(bytes);
      gateway.payloads.set(key, bytes);
      gateway.head = { seq: m.seq, manifestKey: key, manifestHash: hash(bytes), epoch: 1 };
      return key;
    },
    pullReplica: (from) => pull(credsFor("replica-device"), "x", replica, from),
    read: () => readFileSync(join(replica.work, "file.txt"), "utf8"),
  };
}

/**
 * The fleet as the one of the report was: every snapshot from a build with no seal, the change alone each time, and the one
 * after `behindAt` naming the first one's manifest as the snapshot it follows, with the member that is behind at `heldAt`.
 */
async function legacyFleet(heldAt: number): Promise<World & { firstKey: string }> {
  const w = await world();
  w.gateway.unsealed = true;
  const one = await w.next("one\n");
  w.gateway.changeOnly = true;
  const names = ["", "", "two\n", "three\n", "four\n"];
  for (let seq = 2; seq <= heldAt; seq++) await w.next(names[seq]!);
  const got = await w.pullReplica(0);
  expect(got.seq).toBe(heldAt);
  for (let seq = heldAt + 1; seq <= 4; seq++) await w.next(names[seq]!);
  // The snapshot the head follows is the first one's manifest, not the head's.
  w.gateway.staleParent = one.manifestKey;
  await w.next("five\n");
  w.gateway.staleParent = undefined;
  expect(w.gateway.head!.seq).toBe(5);
  return Object.assign(w, { firstKey: one.manifestKey });
}

describe("a snapshot built by a prime before 26.11.49, whose link to the snapshot before it is wrong", () => {
  test("★ a member several snapshots behind is not refused as tampered: it waits, and says what for", async () => {
    const w = await legacyFleet(2);
    const err = (await w.pullReplica(2).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(NoRouteError);
    expect(err).not.toBeInstanceOf(TamperedSnapshotError);
    expect(err.message).not.toMatch(/rearranged/);
    expect(err.message).toMatch(/snapshot 5 is built on snapshot 4 but links to the manifest of snapshot 1/);
    expect(err.message).toMatch(/26\.11\.49/);
    expect(err.message).toMatch(/fleets sync <fleet> --space <name> --full/);
    // Nothing was written, and it is the same each round.
    expect(existsSync(join(w.replica.work, "file.txt")) ? w.read() : "").toBe("two\n");
    await expect(w.pullReplica(2)).rejects.toBeInstanceOf(NoRouteError);
  });

  test("★ the next change the primary publishes is a whole tree (the head has no seal), and the member that waited takes it", async () => {
    const w = await legacyFleet(2);
    await expect(w.pullReplica(2)).rejects.toBeInstanceOf(NoRouteError);
    w.gateway.unsealed = false;
    w.gateway.changeOnly = false;
    const six = await w.next("six\n");
    expect(w.manifest(six.manifestKey).full).toBe(true);
    const got = await w.pullReplica(2);
    expect(got.seq).toBe(6);
    expect(w.read()).toBe("six\n");
  });

  test("★ a whole tree asked for, on a head the primary would have built a change on, brings the member the same way", async () => {
    const w = await legacyFleet(2);
    await expect(w.pullReplica(2)).rejects.toBeInstanceOf(NoRouteError);
    w.gateway.unsealed = false;
    w.gateway.changeOnly = false;
    // The files did not change: the primary is asked, as `prime fleets sync --full` asks it.
    const six = await w.next("five\n", { wholeTree: true });
    expect(six.full).toBe(true);
    const got = await w.pullReplica(2);
    expect(got.seq).toBe(6);
    expect(w.read()).toBe("five\n");
  });

  test("★ a member one snapshot behind takes it: the link of a snapshot it does not need to follow is not looked at", async () => {
    const w = await legacyFleet(4);
    const got = await w.pullReplica(4);
    expect(got.seq).toBe(5);
    expect(w.read()).toBe("five\n");
  });

  test("a member that is up to date asks for nothing", async () => {
    const w = await legacyFleet(4);
    await w.pullReplica(4);
    const before = w.gateway.requests.get("GET manifests") ?? 0;
    const got = await w.pullReplica(5);
    expect(got.applied).toBe(false);
    expect(w.gateway.requests.get("GET manifests") ?? 0).toBe(before);
  });
});

describe("a sealed snapshot whose link does not add up", () => {
  test("is refused as tampered, with the chain said to be rearranged: the seal binds the link, so it was not the publisher's mistake", async () => {
    const w = await world();
    await w.next("one\n");
    const two = await w.next("two\n");
    await w.next("three\n");
    await w.pullReplica(0);
    await w.next("four\n");
    const five = await w.next("five\n");
    expect(five.seq).toBe(5);
    // The head names the manifest of snapshot 2 as the one it follows (and says it follows 4).
    w.forge({ ...w.manifest(five.manifestKey), parentManifest: two.manifestKey, parentSeq: 4 });
    const err = (await w.pullReplica(3).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(TamperedSnapshotError);
    expect(err.message).toMatch(/chain of snapshots was rearranged/);
  });

  test("one snapshot behind is not looked at either way: the seal of the snapshot itself decides, when it is taken in", async () => {
    const w = await world();
    await w.next("one\n");
    const two = await w.next("two\n");
    await w.pullReplica(0);
    const three = await w.next("three\n");
    w.forge({ ...w.manifest(three.manifestKey), parentManifest: two.manifestKey, parentSeq: 1 });
    // Its seal binds the parent it was made with, so a link changed afterwards does not open.
    await expect(w.pullReplica(2)).rejects.toBeInstanceOf(TamperedSnapshotError);
    expect(readFileSync(join(w.replica.work, "file.txt"), "utf8")).toBe("two\n");
  });
});

describe("a whole tree on request", () => {
  test("★ the primary publishes a whole tree when asked, though the head is sealed and a change would do", async () => {
    const w = await world();
    await w.next("one\n");
    const change = await w.next("two\n");
    expect(change.full).toBe(false);
    const asked = await w.next("two\n", { wholeTree: true });
    expect(asked.full).toBe(true);
    expect(asked.fullBecause).toBe("asked for");
    expect(w.manifest(asked.manifestKey).full).toBe(true);
    // It does not stay: the next one is a change again.
    expect((await w.next("three\n")).full).toBe(false);
  });
});

describe("prime fleets sync --full", () => {
  // The space as `prime spaces create` leaves it, for a device the fake gateway knows.
  function space(deviceId: string) {
    const root = mkdtempSync(join(tmpdir(), "fleet-sync-full-"));
    roots.push(root);
    const configPath = join(root, "config.yaml");
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const entry = { work_dir: work, gateway: "http://fake", gateway_device: deviceId, remote_token: "token", fleet: "x" };
    return { root, configPath, work, entry: entry as never };
  }
  const manifestOfHead = (gateway: FakeGateway): FleetManifest => JSON.parse(gateway.payloads.get(gateway.head!.manifestKey)!.toString("utf8")) as FleetManifest;

  async function primary() {
    forgetIncarnationAnswers();
    const gateway = new FakeGateway();
    gateway.advanceMarksApplied = true;
    useFakeGateway(gateway);
    const s = space("p");
    gateway.seed("p", loadOrCreateKeyPair(fleetKeyFile(s.configPath, "x", "p")).publicKey);
    return { gateway, ...s };
  }

  test("★ publishes a whole tree with nothing changed, where a plain sync says nothing changed and --force publishes a change", async () => {
    const { gateway, configPath, work, entry } = await primary();
    writeFileSync(join(work, "f.txt"), "one\n");
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("published 1");
    writeFileSync(join(work, "f.txt"), "two\n");
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("published 2");
    expect(manifestOfHead(gateway).full).toBe(false);
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("unchanged");
    expect(await syncFleetSpace(configPath, "x", "p", entry, true)).toBe("published 3");
    expect(manifestOfHead(gateway).full).toBe(false);
    expect(await syncFleetSpace(configPath, "x", "p", entry, false, true)).toBe("published 4 (whole tree)");
    const head = manifestOfHead(gateway);
    expect(head.seq).toBe(4);
    expect(head.full).toBe(true);
    // The state moved on, so the next plain round has nothing to do.
    expect(readFleetState(configPath, "x", "p").seq).toBe(4);
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("unchanged");
  });

  test("★ `prime fleets sync` refuses a mass deletion, and --allow-mass-delete publishes it once", async () => {
    const { gateway, configPath, work, entry } = await primary();
    for (let i = 0; i < 400; i++) writeFileSync(join(work, "f" + i + ".txt"), "n" + i + "\n");
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("published 1");
    for (let i = 0; i < 300; i++) rmSync(join(work, "f" + i + ".txt"));
    await expect(syncFleetSpace(configPath, "x", "p", entry)).rejects.toThrow(/would delete 300 of the 400 files.*--allow-mass-delete/);
    expect(gateway.head!.seq).toBe(1);
    expect(await syncFleetSpace(configPath, "x", "p", entry, false, false, false, true)).toBe("published 2");
    // Spent: another such deletion (80 of the 100 left is under the minimum, so grow the tree first).
    for (let i = 400; i < 900; i++) writeFileSync(join(work, "f" + i + ".txt"), "n" + i + "\n");
    expect(await syncFleetSpace(configPath, "x", "p", entry)).toBe("published 3");
    for (let i = 400; i < 800; i++) rmSync(join(work, "f" + i + ".txt"));
    await expect(syncFleetSpace(configPath, "x", "p", entry)).rejects.toThrow(/would delete 400 of the 600 files/);
  });

  test("★ a device that is not the primary is told so, and nothing is published", async () => {
    const { gateway } = await primary();
    // The fake gateway gives the lease to whoever holds it: another device has it.
    const other = space("q");
    gateway.seed("q", loadOrCreateKeyPair(fleetKeyFile(other.configPath, "x", "q")).publicKey);
    gateway.primary = "p";
    await expect(syncFleetSpace(other.configPath, "x", "q", other.entry, false, true)).rejects.toThrow(/not the primary/);
    expect(gateway.head).toBeNull();
  });

  test("★ --allow-mass-delete is refused on a device that is not the primary, not ignored", async () => {
    const { gateway } = await primary();
    const other = space("q");
    gateway.seed("q", loadOrCreateKeyPair(fleetKeyFile(other.configPath, "x", "q")).publicKey);
    gateway.primary = "p";
    await expect(syncFleetSpace(other.configPath, "x", "q", other.entry, false, false, false, true)).rejects.toThrow(/not the primary/);
    expect(gateway.head).toBeNull();
  });

  test("★ the command takes --full, and refuses it with --watch", async () => {
    const { gateway, configPath, work, entry } = await primary();
    writeFileSync(join(work, "f.txt"), "one\n");
    await syncFleetSpace(configPath, "x", "p", entry);
    writeFileSync(join(work, "f.txt"), "two\n");
    await syncFleetSpace(configPath, "x", "p", entry);
    const { parseArgs } = await import("../src/args");
    const { fleetFlagsFor } = await import("../src/fleet-flags");
    const run = async (...argv: string[]): Promise<string[]> => {
      const out: string[] = [];
      const ctx = { config: { defaults: {}, devices: {}, spaces: { p: entry }, codeMcp: {} }, configPath, json: false, out: (l: string) => out.push(l), note: () => undefined, parsed: parseArgs(["fleets", "sync", "x", ...argv], fleetFlagsFor("sync")) };
      await fleetsSync(ctx as never);
      return out;
    };
    await expect(run("--space", "p", "--full", "--watch")).rejects.toThrow(/--full cannot be combined with --watch/);
    expect(gateway.head!.seq).toBe(2);
    const out = await run("--space", "p", "--full");
    expect(out.join("\n")).toMatch(/published 3 \(whole tree\)/);
    expect(manifestOfHead(gateway).full).toBe(true);
  });
});
