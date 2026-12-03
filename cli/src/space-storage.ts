// Is more than one container storage in use under this user? Rootless podman keeps one rootless network namespace and one aardvark-dns per user
// (under the user's run root); a second storage (another graph root or run root: a scratch `podman --root/--runroot`, a second storage.conf)
// starts its own aardvark-dns or takes the namespace over, and the spaces' name lookups stop answering. `prime spaces doctor` says so.

import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

/** One process of the user, as far as the check needs it. */
export interface StorageProcess {
  pid: number;
  /** The program's name (`comm`). */
  comm: string;
  cmdline: string[];
  /** The network namespace it runs in, as `readlink /proc/<pid>/ns/net` says (`net:[4026531840]`). */
  netns?: string;
  /** Its mount table (`/proc/<pid>/mountinfo`): only read for the container monitors. */
  mountinfo?: string;
}

export interface StorageSnapshot {
  /** The storage podman reports for this user (`podman info`: store.graphRoot, store.runRoot). */
  graphRoot?: string;
  runRoot?: string;
  /** The network namespace of the host itself (`readlink /proc/self/ns/net`): an aardvark-dns in it is not in the rootless namespace. */
  hostNetns?: string;
  /** The user's run directory (`$XDG_RUNTIME_DIR`, /run/user/<uid>). */
  runtimeDir?: string;
  /**
   * What is under podman's `libpod/tmp/rootless-netns` (paths relative to it, directories and files, no leading slash), or undefined when
   * there is no such directory (podman 5 has none). A healthy podman 4 one holds `resolv.conf`, `run` and `var`.
   */
  rootlessNetnsFiles?: string[];
  /** The processes of this user. */
  processes: StorageProcess[];
}

export type StorageFindingKind = "graph-root" | "run-root" | "aardvark-count" | "aardvark-outside-netns" | "rootless-netns-incomplete";

export interface StorageFinding {
  kind: StorageFindingKind;
  detail: string;
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * The graph roots a mount table shows: the overlay (or vfs) directories of a container's layers. Bind mounts of a container's own files
 * (`/etc/resolv.conf` and the like) come from the run root's `overlay-containers` directory and say nothing about the graph root: not read.
 */
export function graphRootsFromMountinfo(text: string): string[] {
  const roots = new Set<string>();
  for (const match of text.matchAll(/(?:lowerdir|upperdir|workdir)=([^,\s]+)/g)) {
    const first = match[1]!.split(":")[0]!;
    const at = first.search(/\/(overlay|vfs)\//);
    if (at > 0) roots.add(trimSlash(first.slice(0, at)));
  }
  return [...roots];
}

function option(cmdline: string[], names: string[]): string | undefined {
  for (let i = 0; i < cmdline.length; i++) {
    const arg = cmdline[i]!;
    for (const name of names) {
      if (arg === name) return cmdline[i + 1];
      if (arg.startsWith(name + "=")) return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

/** The values of conmon's `--exit-command-arg` options, in order: the command line podman runs when the container exits. */
function exitCommandArgs(cmdline: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < cmdline.length; i++) {
    if (cmdline[i] === "--exit-command-arg" && i + 1 < cmdline.length) out.push(cmdline[++i]!);
  }
  return out;
}

/**
 * The storage a conmon belongs to. podman gives the container's exit command its own `--root` and `--runroot`; where an older one does not, the
 * container's bundle (`-b`) and pid file (`-p`) are under `<graph root>/overlay-containers` and `<run root>/overlay-containers`. (`--exit-dir` is
 * podman's tmp dir, not the run root.)
 */
export function conmonRoots(cmdline: string[]): { graphRoot?: string; runRoot?: string } {
  const args = exitCommandArgs(cmdline);
  const after = (name: string): string | undefined => {
    const at = args.indexOf(name);
    const value = at === -1 ? undefined : args[at + 1];
    return value !== undefined && value.startsWith("/") ? trimSlash(value) : undefined;
  };
  const prefix = (flag: string): string | undefined => {
    const at = cmdline.indexOf(flag);
    const value = at === -1 ? undefined : cmdline[at + 1];
    const cut = value === undefined ? -1 : value.search(/\/(overlay|vfs)-containers\//);
    return value !== undefined && cut > 0 ? trimSlash(value.slice(0, cut)) : undefined;
  };
  const graphRoot = after("--root") ?? prefix("-b");
  const runRoot = after("--runroot") ?? prefix("-p");
  return { ...(graphRoot !== undefined ? { graphRoot } : {}), ...(runRoot !== undefined ? { runRoot } : {}) };
}

/** The run root an aardvark-dns or a conmon was started under. */
export function runRootOf(process: StorageProcess): string | undefined {
  if (process.comm === "aardvark-dns") {
    const config = option(process.cmdline, ["--config", "-c"]);
    const at = config === undefined ? -1 : config.indexOf("/networks/aardvark-dns");
    return config !== undefined && at > 0 ? trimSlash(config.slice(0, at)) : undefined;
  }
  if (process.comm === "conmon") return conmonRoots(process.cmdline).runRoot;
  return undefined;
}

/** Everything that says another storage is in use besides the one podman reports. Empty when there is one. */
export function findSecondStorage(snapshot: StorageSnapshot): StorageFinding[] {
  const findings: StorageFinding[] = [];
  const graph = new Set<string>();
  for (const p of snapshot.processes) {
    if (p.mountinfo !== undefined) for (const root of graphRootsFromMountinfo(p.mountinfo)) graph.add(root);
    if (p.comm === "conmon") {
      const root = conmonRoots(p.cmdline).graphRoot;
      if (root !== undefined) graph.add(root);
    }
  }
  const ownGraph = snapshot.graphRoot === undefined ? undefined : trimSlash(snapshot.graphRoot);
  const otherGraph = [...graph].filter((root) => ownGraph === undefined || root !== ownGraph).sort();
  if ((ownGraph !== undefined && otherGraph.length > 0) || (ownGraph === undefined && graph.size > 1)) {
    findings.push({ kind: "graph-root", detail: "containers are running from " + (ownGraph === undefined ? [...graph].sort() : otherGraph).join(", ") + (ownGraph === undefined ? "" : " (podman's graph root is " + ownGraph + ")") });
  }
  const run = new Set<string>();
  for (const p of snapshot.processes) {
    const root = runRootOf(p);
    if (root !== undefined) run.add(root);
  }
  const ownRun = snapshot.runRoot === undefined ? undefined : trimSlash(snapshot.runRoot);
  const otherRun = [...run].filter((root) => ownRun === undefined || root !== ownRun).sort();
  if ((ownRun !== undefined && otherRun.length > 0) || (ownRun === undefined && run.size > 1)) {
    findings.push({ kind: "run-root", detail: "processes use the run root " + (ownRun === undefined ? [...run].sort() : otherRun).join(", ") + (ownRun === undefined ? "" : " (podman's run root is " + ownRun + ")") });
  }
  const aardvark = snapshot.processes.filter((p) => p.comm === "aardvark-dns");
  if (aardvark.length > 1) {
    findings.push({ kind: "aardvark-count", detail: aardvark.length + " aardvark-dns processes are running (pids " + aardvark.map((p) => p.pid).sort((a, b) => a - b).join(", ") + "); there should be one" });
  }
  // From the host the rootless namespace cannot be told from another one (its file is a plain tmpfs file there, and the helper processes
  // live in the host's and the containers' namespaces), so an aardvark-dns is only out of place when it runs in the host's own namespace.
  if (snapshot.hostNetns !== undefined) {
    const outside = aardvark.filter((p) => p.netns !== undefined && p.netns === snapshot.hostNetns);
    if (outside.length > 0) {
      findings.push({ kind: "aardvark-outside-netns", detail: "aardvark-dns (pid " + outside.map((p) => p.pid).join(", ") + ") runs in the host's network namespace, not the rootless one" });
    }
  }
  // Containers are running and the directory podman builds the rootless namespace's view from is empty or partial: every container started
  // from now on fails to mount it ("failed to mount runtime directory for rootless netns").
  if (snapshot.rootlessNetnsFiles !== undefined && snapshot.processes.some((p) => p.comm === "conmon")) {
    const have = new Set(snapshot.rootlessNetnsFiles.map((f) => f.replace(/^\/+|\/+$/g, "")));
    const missing = requiredNetnsEntries().filter((f) => !have.has(f));
    if (missing.length > 0) {
      findings.push({ kind: "rootless-netns-incomplete", detail: "podman's rootless-netns directory is " + (have.size === 0 ? "empty" : "incomplete (missing " + missing.join(", ") + ")") + " while containers are running" });
    }
  }
  return findings;
}

/** What podman 4's rootless-netns directory holds when it is whole (a healthy one, read on a real host: `resolv.conf`, `run`, `var`). */
export function requiredNetnsEntries(): string[] {
  return ["resolv.conf", "run", "var"];
}

/** Does this podman error say the rootless namespace's directory could not be mounted? */
export function isRootlessNetnsFailure(text: string): boolean {
  return /failed to mount [^\n]*rootless netns/i.test(text);
}

/**
 * The repair for an emptied or partial rootless-netns directory and an aardvark-dns outside the namespace, which needs no space to be stopped. It is
 * printed, never run: it is the person's call (it kills a process and writes under podman's own directories).
 */
export function netnsRepair(runtimeDir: string | undefined): string {
  const dir = (runtimeDir ?? "$XDG_RUNTIME_DIR").replace(/\/+$/, "");
  const r = dir + "/libpod/tmp/rootless-netns";
  return (
    "Repair without stopping the spaces (R=" + r + "): 1) mkdir -p R" + dir + "/netns R/run/systemd R/var/lib/cni; " +
    "2) write R/resolv.conf with 'nameserver 10.0.2.3' followed by this host's nameservers; " +
    "3) kill the stale aardvark-dns (the pid in " + dir + "/containers/networks/aardvark-dns/aardvark.pid), then start any space: netavark starts aardvark-dns again inside the namespace, and it serves every network. " +
    "prime does not run these steps for you."
  );
}

/** What to tell about a second storage: why it breaks the spaces, and the last resort (the repair that stops nothing is `netnsRepair`). */
export function storageAdvice(): { why: string; lastResort: string } {
  return {
    why:
      "Rootless podman keeps one network namespace and one aardvark-dns per user, which every space's DNS goes through. A second storage under the same user " +
      "(another --root/--runroot, another storage.conf) starts its own aardvark-dns or empties the namespace's directory, so name lookups inside the spaces fail and new starts fail.",
    lastResort:
      "Last resort, if that does not bring it back: stop every space ('prime spaces stop <name>' for each) and start them again; podman rebuilds the namespace and aardvark-dns at the next start. " +
      "WARNING: an ephemeral space loses /root/work when it is stopped: copy out what you need first. Do not run 'podman network reload', 'podman system migrate' or 'podman system reset' to repair this.",
  };
}

// ---- reading the real system (Linux) ---------------------------------------

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The processes of `uid` that matter to the check, from /proc. Never throws: what cannot be read is left out. */
export function readStorageProcesses(uid: number, procDir = "/proc"): StorageProcess[] {
  const out: StorageProcess[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(procDir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const dir = join(procDir, entry);
    try {
      if (statSync(dir).uid !== uid) continue;
    } catch {
      continue;
    }
    const comm = readText(join(dir, "comm"))?.trim();
    if (comm !== "aardvark-dns" && comm !== "conmon") continue;
    const cmdline = (readText(join(dir, "cmdline")) ?? "").split("\0").filter((a) => a !== "");
    let netns: string | undefined;
    try {
      netns = readlinkSync(join(dir, "ns", "net"));
    } catch {}
    out.push({ pid: Number(entry), comm, cmdline, ...(netns !== undefined ? { netns } : {}), ...(comm === "conmon" ? { mountinfo: readConmonChildMounts(procDir, Number(entry)) } : {}) });
  }
  return out;
}

/** The mount table of the container a conmon watches: its first child. */
function readConmonChildMounts(procDir: string, pid: number): string | undefined {
  const children = readText(join(procDir, String(pid), "task", String(pid), "children"))?.trim().split(/\s+/).filter((c) => /^[0-9]+$/.test(c)) ?? [];
  for (const child of children) {
    const text = readText(join(procDir, child, "mountinfo"));
    if (text !== undefined) return text;
  }
  return undefined;
}

/** The network namespace of this process, as `readlink /proc/self/ns/net` gives it. */
export function readHostNetns(procDir = "/proc"): string | undefined {
  try {
    return readlinkSync(join(procDir, "self", "ns", "net"));
  } catch {
    return undefined;
  }
}

/** The files under podman's rootless-netns directory, relative to it; undefined when it is not there. */
export function readRootlessNetnsFiles(runtimeDir: string): string[] | undefined {
  const root = join(runtimeDir, "libpod", "tmp", "rootless-netns");
  if (!existsSync(root)) return undefined;
  const out: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (depth > 6) return;
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = rel === "" ? entry.name : rel + "/" + entry.name;
      out.push(path);
      if (entry.isDirectory()) walk(path, depth + 1);
    }
  };
  walk("", 0);
  return out;
}
