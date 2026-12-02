// The agent holds its lock until a repair that is at work has put back the spaces it stopped: the real `runFleetAgent`, run in this process
// with a look at the links that is a fake (and no container runtime at all).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentLockHolder } from "../src/fleet-agent-lock";
import { requestStop } from "../src/fleet-agent-handover";
import { fleetAgentDir, runFleetAgent, type LinkTick } from "../src/fleet-daemon";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const until = async (what: () => boolean, ms = 8000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end && !what()) await Bun.sleep(25);
  return what();
};

function fakeTick(work: Promise<void>, events: string[]): LinkTick {
  const tick = (async () => {}) as LinkTick;
  tick.forget = () => {};
  tick.stop = () => void events.push("stop");
  tick.settled = async () => void (await work);
  tick.pending = () => ["a"];
  return tick;
}

describe.skipIf(process.platform === "win32")("the agent's lock and a repair at work", () => {
  test("the lock is held until the repair has settled, and let go after", async () => {
    const root = mkdtempSync(join(tmpdir(), "repair-shutdown-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const configPath = join(root, "config.json");
    const dir = fleetAgentDir(configPath);
    const was = process.exitCode ?? 0;
    cleanups.push(() => void (process.exitCode = was));
    const events: string[] = [];
    let release: () => void = () => {};
    const work = new Promise<void>((resolve) => void (release = resolve));
    let over = false;
    const agent = runFleetAgent(configPath, {
      pollMs: 50,
      seams: { detectRuntime: async () => undefined, linkTick: () => fakeTick(work, events), shutdownWaitMs: 60_000 },
    }).then(() => void (over = true));
    expect(await until(() => agentLockHolder(dir) === process.pid)).toBe(true);
    // A request to stop, after the agent has started.
    await Bun.sleep(200);
    requestStop(dir);
    expect(await until(() => events.includes("stop"))).toBe(true);
    // The repair is at work: the agent is asked to leave and still holds the lock, a good while later.
    await Bun.sleep(1500);
    expect(over).toBe(false);
    expect(agentLockHolder(dir)).toBe(process.pid);
    release();
    await agent;
    expect(agentLockHolder(dir)).toBeUndefined();
  }, 30_000);
});
