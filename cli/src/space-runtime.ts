// How prime calls podman for a space: in a scope of its own where systemd can give one.
//
// Rootless podman forks netavark and aardvark-dns (the DNS of a space's network) from the podman process that
// needs them, and they stay in that process's cgroup. When the caller is a service (a tool server, the fleet agent)
// and the service's cgroup is cleaned up, the helper dies with it, and every space on the uid loses DNS at once while
// its container goes on "running". A podman call that can start them is therefore made under
// `systemd-run --user --scope`: the helper is then in a scope that nothing of the caller's ends.
// Where there is no user systemd (WSL without it, a container, macOS) the call is made as it always was.

import { existsSync } from "node:fs";

/** podman subcommands that can start netavark/aardvark-dns: a container starting (or restarting) and a network being reloaded. */
const NETWORK_HELPER_COMMANDS: ReadonlySet<string> = new Set(["run", "start", "restart"]);
const NETWORK_HELPER_NETWORK_COMMANDS: ReadonlySet<string> = new Set(["reload", "connect"]);

/** The words of a podman command line that are not options (the global ones come before the subcommand). */
export function podmanWords(args: readonly string[]): string[] {
  return args.filter((a) => !a.startsWith("-"));
}

/** Whether this podman call can spawn netavark/aardvark-dns, and so has to be made under a scope. */
export function spawnsNetworkHelper(args: readonly string[]): boolean {
  const [first, second] = podmanWords(args);
  if (first === undefined) return false;
  if (first === "network") return second !== undefined && NETWORK_HELPER_NETWORK_COMMANDS.has(second);
  return NETWORK_HELPER_COMMANDS.has(first);
}

/** systemd's per-user bus, if this machine has one (WSL2 often does, but the invoking shell may lack XDG_RUNTIME_DIR). */
export function systemdBus(uid: number | undefined = process.getuid?.(), exists: (path: string) => boolean = existsSync): string | undefined {
  if (uid === undefined) return undefined;
  const bus = "/run/user/" + uid + "/bus";
  return exists(bus) ? bus : undefined;
}

/** Environment that lets podman (and systemd-run) reach the user systemd manager. */
export function podmanEnv(): Record<string, string | undefined> | undefined {
  const bus = systemdBus();
  if (!bus) return undefined;
  // Always point podman at the user manager's bus. A shell can inherit an ad-hoc dbus-launch bus instead; podman then
  // cannot activate org.freedesktop.systemd1 ("exited with status 1"), so cgroup setup fails.
  const uid = process.getuid!();
  return {
    ...process.env,
    XDG_RUNTIME_DIR: "/run/user/" + uid,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=" + bus,
  };
}

/** Set in the environment of a `prime spaces start` that the fleet agent's repair makes: the start must not touch the agent. */
export const SPACE_START_NO_AGENT = "PRIME_SPACE_START_NO_AGENT";

/** The runtime directory podman works in: the one it is pointed at (see `podmanEnv`), else the shell's. One source for everything that looks inside it. */
export function podmanRuntimeDir(): string | undefined {
  return podmanEnv()?.XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR ?? undefined;
}

export interface ScopeProbe {
  platform?: string;
  /** The program that makes the scope (default `systemd-run`). */
  systemdRun?: string;
  which?: (cmd: string) => string | undefined | null;
  bus?: () => string | undefined;
}

/** Whether a call can be put in a user scope here: Linux, `systemd-run` on the path and a user manager to ask. */
export function userScopeAvailable(probe: ScopeProbe = scopeProbe): boolean {
  if ((probe.platform ?? process.platform) !== "linux") return false;
  if (!(probe.which ?? ((c: string) => Bun.which(c)))(probe.systemdRun ?? "systemd-run")) return false;
  return (probe.bus ?? (() => systemdBus()))() !== undefined;
}

/** The command that runs `bin args` in a scope of its own, or undefined when it needs none (or there is none to give). */
export function scopedCommand(bin: string, args: readonly string[], probe: ScopeProbe = scopeProbe): string[] | undefined {
  if (!spawnsNetworkHelper(args) || !userScopeAvailable(probe)) return undefined;
  return [probe.systemdRun ?? "systemd-run", "--user", "--scope", "--quiet", bin, ...args];
}

/**
 * Whether the text is `systemd-run` failing to make the scope (and not podman failing in it): the call then did not run at all,
 * and is made again without one. Anchored to the start of a line: podman's own errors begin with "Error:".
 */
export function isScopeFailure(text: string): boolean {
  return /^(Failed to (connect to (user scope )?bus|create bus connection|start transient (scope|service) unit|allocate transient|call StartTransientUnit)|Interactive authentication required|Could not (create|connect))/m.test(text);
}

/** What the calls below look at by default: this machine. Tests put another in its place (`useScopeProbe`). */
let scopeProbe: ScopeProbe = {};

/** Replace what is looked at (tests); returns what puts it back. */
export function useScopeProbe(probe: ScopeProbe): () => void {
  const before = scopeProbe;
  scopeProbe = probe;
  return () => void (scopeProbe = before);
}

export interface RunResult {
  code: number;
  out: string;
  err: string;
}

/** `podman` with its arguments, for a caller that has to hold nothing up (the agent). Scoped where it should be. */
export async function runPodmanAsync(
  bin: string,
  args: readonly string[],
  timeoutMs = 60_000,
  env: Record<string, string | undefined> | undefined = podmanEnv(),
  probe: ScopeProbe = scopeProbe,
): Promise<RunResult> {
  const once = async (cmd: string[]): Promise<RunResult> => {
    try {
      const proc = Bun.spawn({ cmd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: env ?? process.env, timeout: timeoutMs });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code: code ?? 1, out, err };
    } catch (err) {
      return { code: 1, out: "", err: err instanceof Error ? err.message : String(err) };
    }
  };
  const scoped = scopedCommand(bin, args, probe);
  if (!scoped) return once([bin, ...args]);
  const first = await once(scoped);
  if (first.code !== 0 && isScopeFailure(first.err)) return once([bin, ...args]);
  return first;
}

/** The same, holding the process while it runs (the commands a person typed). */
export function runPodmanSync(
  bin: string,
  args: readonly string[],
  timeoutMs = 60_000,
  env: Record<string, string | undefined> | undefined = podmanEnv(),
  probe: ScopeProbe = scopeProbe,
): RunResult {
  const once = (cmd: string[]): RunResult => {
    try {
      const proc = Bun.spawnSync({ cmd, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs, env: env ?? process.env });
      return { code: proc.exitCode ?? 1, out: proc.stdout ? proc.stdout.toString() : "", err: proc.stderr ? proc.stderr.toString() : "" };
    } catch (err) {
      return { code: 1, out: "", err: err instanceof Error ? err.message : String(err) };
    }
  };
  const scoped = scopedCommand(bin, args, probe);
  if (!scoped) return once([bin, ...args]);
  const first = once(scoped);
  if (first.code !== 0 && isScopeFailure(first.err)) return once([bin, ...args]);
  return first;
}
