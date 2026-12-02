// `prime fleets agent stop`, then `prime fleets agent start` at once. The old agent finishes its round after it is asked to stop, still holding the
// lock; a start made in that moment used to spawn an agent that found the lock held and left, and said "the fleet agent did not start" (the second
// start worked). The agents here are bun processes whose command line says __fleet-agent and that take the REAL agent lock.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agentLockHolder, agentLockPath } from "../src/fleet-agent-lock";
import { ensureFleetAgent, fleetAgentDir, fleetAgentStatePath, stopFleetAgent, stopFleetAgentManaged, type StartedAgent } from "../src/fleet-daemon";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "stop-start-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what: () => boolean, ms = 6000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end && !what()) await Bun.sleep(25);
  return what();
};

const withProcesses = process.platform === "win32" ? describe.skip : describe;
const HANDOVER = JSON.stringify(join(import.meta.dir, "../src/fleet-agent-handover.ts"));

/** An agent: takes the lock as `runFleetAgent` does (waiting PRIME_FLEET_LOCK_WAIT_MS), writes its state, and on SIGTERM finishes a "round" of ROUND_MS and lets go. */
function agentScript(configPath: string): string {
  const dir = fleetAgentDir(configPath);
  return `import { acquireStarting } from ${HANDOVER}; import { writeFileSync, rmSync } from "node:fs";
    const startedAt = Date.now() - process.uptime() * 1000;
    const lock = await acquireStarting(${JSON.stringify(dir)}, { waitMs: Number(process.env.PRIME_FLEET_LOCK_WAIT_MS ?? 0), startedAt });
    if (!lock.held) process.exit(1);
    writeFileSync(${JSON.stringify(fleetAgentStatePath(configPath))}, JSON.stringify({ pid: process.pid, started_at: "x", config_path: ${JSON.stringify(configPath)}, replica: "lazy", settings: { replica: "lazy", cacheMb: 512, pollMs: 1500, heartbeatMs: 60000 } }));
    let asked = false;
    process.on("SIGTERM", () => { if (asked) return; asked = true;
      setTimeout(() => { lock.release(); rmSync(${JSON.stringify(fleetAgentStatePath(configPath))}, { force: true }); process.exit(0); }, Number(process.env.ROUND_MS ?? 0)); });
    setInterval(() => {}, 1000);`;
}

type Spawned = StartedAgent & { exited: Promise<number> };
function startAgent(configPath: string, env: Record<string, string | undefined> = {}): Spawned {
  const c = Bun.spawn([process.execPath, "-e", agentScript(configPath), "__fleet-agent"], { env: { ...process.env, ...env }, stdout: "ignore", stderr: "ignore" });
  cleanups.push(() => c.kill("SIGKILL"));
  return c as unknown as Spawned;
}

async function oldAgent(configPath: string, roundMs: string): Promise<Spawned> {
  mkdirSync(fleetAgentDir(configPath), { recursive: true });
  const a = startAgent(configPath, { PRIME_FLEET_LOCK_WAIT_MS: "0", ROUND_MS: roundMs });
  expect(await until(() => existsSync(fleetAgentStatePath(configPath)))).toBe(true);
  await Bun.sleep(150);
  return a;
}

const hooks = (waitMs: number, spawn?: (env: Record<string, string | undefined>) => StartedAgent) => ({
  installed: () => false,
  pid: () => undefined,
  unreachable: () => false,
  restart: () => false,
  stopWaitMs: waitMs,
  ...(spawn ? { spawnAgent: spawn } : {}),
});

withProcesses("a start right after a stop", () => {
  test("stop returns when the old agent is gone and the lock is let go; the start that follows works the first time", async () => {
    const configPath = join(scratch(), "config.json");
    const old = await oldAgent(configPath, "1200");
    const result = await stopFleetAgentManaged(configPath, hooks(8000), 8000);
    expect(result).toMatchObject({ stopped: true, via: "process" });
    expect(result.stopping).toBeUndefined();
    // Gone, not asked to go: the process is not there (it is the test's child: reaped before it is looked for) and the lock is free.
    await old.exited;
    expect(alive(old.pid)).toBe(false);
    expect(agentLockHolder(fleetAgentDir(configPath))).toBeUndefined();
    expect(existsSync(agentLockPath(fleetAgentDir(configPath)))).toBe(false);
    let fresh: StartedAgent | undefined;
    const state = await ensureFleetAgent(configPath, {}, hooks(8000, (env) => (fresh = startAgent(configPath, env))));
    expect(state.pid).toBe(fresh!.pid);
    expect(alive(fresh!.pid)).toBe(true);
  }, 25_000);

  test("a start that finds the old agent still at its round waits for it to let go, and does not judge before", async () => {
    const configPath = join(scratch(), "config.json");
    const old = await oldAgent(configPath, "1500");
    // What `stop` did before: the signal is sent and the state is removed, and the old agent is still finishing its round.
    expect(stopFleetAgent(configPath)).toBe(true);
    expect(alive(old.pid)).toBe(true);
    let fresh: StartedAgent | undefined;
    const began = Date.now();
    const state = await ensureFleetAgent(configPath, {}, hooks(8000, (env) => (fresh = startAgent(configPath, env))));
    // The new agent (told not to wait for the lock: it would leave) was started only after the old one was gone.
    await old.exited;
    expect(alive(old.pid)).toBe(false);
    expect(Date.now() - began).toBeGreaterThanOrEqual(900);
    expect(state.pid).toBe(fresh!.pid);
    expect(alive(fresh!.pid)).toBe(true);
  }, 25_000);

  test("an old agent that is still at it after the wait is said so, by `stop` and by `start`, and a start never says it did not start", async () => {
    const configPath = join(scratch(), "config.json");
    const old = await oldAgent(configPath, "60000");
    const stopped = await stopFleetAgentManaged(configPath, hooks(400), 400);
    expect(stopped).toMatchObject({ stopped: true, stopping: old.pid });
    let spawned = 0;
    await expect(ensureFleetAgent(configPath, {}, hooks(400, () => (spawned++, undefined as never)))).rejects.toThrow(/has not stopped yet/);
    expect(spawned).toBe(0);
  }, 25_000);

  test("an agent that started and then left is reported with its exit code, not as one that never began", async () => {
    const configPath = join(scratch(), "config.json");
    mkdirSync(fleetAgentDir(configPath), { recursive: true });
    await expect(
      ensureFleetAgent(configPath, {}, hooks(1000, () => Bun.spawn(["sh", "-c", "exit 3"], { stdout: "ignore", stderr: "ignore" }) as unknown as StartedAgent)),
    ).rejects.toThrow(/did not start \(it exited with 3\)/);
  }, 25_000);
});
