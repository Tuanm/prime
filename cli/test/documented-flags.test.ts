// Every flag that a usage line of `prime fleets ...` or `prime spaces create` documents is a flag the parser accepts for that command.
// The usage text and the table of accepted flags are written apart; this keeps one from promising what the other refuses.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, str, strList, bool, type FlagSpec } from "../src/args";
import { DEVICE_PUSH_FLAGS, EXPECT_KEY_FLAG, SERVE_PUSH_ROOT_FLAG, SPACE_UPGRADE_FLAGS } from "../src/device-push-flags";
import { lockPathOf, resultFileOf } from "../src/device-push-worker";
import { fleetFlagsFor } from "../src/fleet-flags";
import { ROSTER_USAGE } from "../src/fleets";
import { helpFor, rootHelp, usageLine } from "../src/help";
import { SPACE_CREATE_FLAGS } from "../src/space-flags";
import { World, pdescribe, sleep } from "./helpers/device-push-world";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");

const FLEET_SUBS = ["list", "create", "secure", "invite", "join", "approve", "pending", "members", "remove", "leave", "revoke", "rotate-key", "set", "roster", "witness", "log", "push", "secrets", "snapshots", "status", "sync", "delete", "agent", "trust"];

/** The text that documents commands: the help pages, each usage line, and the usage of `fleets roster`. */
function documented(): string[] {
  const texts = [helpFor("fleets", undefined) ?? "", helpFor("spaces", undefined) ?? "", ROSTER_USAGE];
  for (const sub of [...FLEET_SUBS, undefined]) texts.push(usageLine("fleets", sub));
  texts.push(usageLine("spaces", "create"));
  return texts.flatMap((t) => plain(t).split("\n"));
}

interface Mention {
  /** `fleets create`, `fleets roster add-caller`, `spaces create`. */
  command: string;
  /** The word that picks the parser's table (`fleets <sub>`), or `create` for spaces. */
  sub: string;
  flags: string[];
  line: string;
}

/** Every `prime fleets <sub> ...` and `prime spaces create ...` in the text, with the flags written before the next command on the same line. */
function mentions(): Mention[] {
  const found: Mention[] = [];
  for (const line of documented()) {
    const parts = line.split(/(?=\bprime (?:fleets|spaces) )/).filter((p) => p.startsWith("prime "));
    for (const part of parts) {
      const m = /^prime (fleets|spaces) ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/.exec(part);
      if (!m) continue;
      const [, topic, sub, third] = m as unknown as [string, "fleets" | "spaces", string, string | undefined];
      if (topic === "spaces" && sub !== "create") continue;
      if (topic === "fleets" && !FLEET_SUBS.includes(sub)) continue;
      const flags = [...part.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((f) => f[1]!);
      found.push({ command: topic === "fleets" && (sub === "roster" || sub === "trust") && third ? `fleets ${sub} ${third}` : `${topic} ${sub}`, sub, flags, line: part });
    }
  }
  return found;
}

const specsFor = (m: Mention): FlagSpec[] => (m.command.startsWith("spaces") ? SPACE_CREATE_FLAGS : fleetFlagsFor(m.sub));

/** A command line that gives the flag a value of the kind it takes. */
function argvFor(spec: FlagSpec | undefined, name: string): string[] {
  if (spec?.type === "boolean") return ["--" + name];
  return ["--" + name, spec?.type === "number" ? "1" : "x"];
}

describe("the flags that the usage lines document", () => {
  const all = mentions();
  const documentedFlags = (command: string): Set<string> => new Set(all.filter((m) => m.command === command).flatMap((m) => m.flags));

  test("the usage lines of the commands that are checked are found, with the flags that matter", () => {
    expect([...documentedFlags("fleets roster add-caller")].sort()).toEqual(["key", "label", "self"]);
    expect([...documentedFlags("fleets roster remove-caller")].sort()).toEqual(["key", "self"]);
    for (const [command, flags] of [
      ["fleets roster init", ["yes", "expect"]],
      ["fleets roster show", ["space"]],
      ["fleets roster pin", ["space", "owner", "clear"]],
      ["fleets roster witness", ["witness", "register-owner", "reprove"]],
      ["fleets roster pin-caller", ["owner", "clear"]],
      ["fleets invite", ["caller", "viewer", "role", "label", "ttl", "approve", "wait", "no-wait", "list"]],
      ["fleets join", ["code", "space", "label", "no-service", "no-enrol", "new-caller-key"]],
      ["fleets secure", ["yes", "expect", "wait", "without", "accept", "compare", "no-caller", "witness"]],
      ["fleets create", ["no-caller", "witness", "sso", "no-sso"]],
      ["spaces create", ["name", "persistent", "cpus", "memory", "expose", "fleet", "code", "vault", "vault-all"]],
    ] as Array<[string, string[]]>) {
      const found = documentedFlags(command);
      for (const f of flags) expect(`${command}: ${found.has(f) ? f : "(not found) " + f}`).toBe(`${command}: ${f}`);
    }
  });

  test("★ the parser accepts every documented flag of every command", () => {
    const refused: string[] = [];
    for (const m of all) {
      for (const name of m.flags) {
        const spec = specsFor(m).find((s) => s.name === name);
        try {
          parseArgs(argvFor(spec, name), specsFor(m));
        } catch (e) {
          refused.push(`${m.command}: --${name} (${(e as Error).message})`);
        }
      }
    }
    expect(refused).toEqual([]);
  });

  test("★ the roster commands take their flags with a fleet, as they are typed", () => {
    const parse = (...argv: string[]) => parseArgs(["fleets", "roster", ...argv], fleetFlagsFor("roster"));
    const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    expect(parse("remove-caller", "acme", "--key", key).flags.get("key")).toBe(key);
    expect(parse("remove-caller", "acme", "--self").flags.get("self")).toBe(true);
    expect(parse("add-caller", "acme", "--key", key, "--label", "ci").flags.get("label")).toBe("ci");
    expect(parse("add-caller", "acme", "--self", "--label", "laptop").flags.get("self")).toBe(true);
    // the flags of other commands are still refused
    expect(() => parse("add-caller", "acme", "--ttl", "5m")).toThrow(/unknown option/);
  });
});

// ---- device push, spaces upgrade, serve's --push-root, and the hidden worker route -------------------------------------
// The flag tables of these commands live in index.ts, which runs the CLI when it is loaded: so each command is run as a process, with
// everything given, on a line that fails on a usage error before it reaches a gateway, a runtime or the network.

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const SCRATCH = mkdtempSync(join(tmpdir(), "prime-documented-flags-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

async function prime(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    env: { ...process.env, HOME: SCRATCH, PRIME_CONFIG: join(SCRATCH, "config.yaml"), NO_COLOR: "1", PRIME_GATEWAY_URL: "" },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: plain(out), err: plain(err) };
}

/** The flags that a text writes, in the order they come. */
const flagsIn = (text: string): string[] => [...plain(text).matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((m) => m[1]!);

const PUSH_FLAGS = ["delete", "dry-run", "exclude", "allow-secret", "force", "expect-key", "resume", "abort", "json"];
const UPGRADE_FLAGS = ["yes", "discard-work", "allow-rootful", "allow-no-limits", "gateway-token", "json"];

describe("the values that the commands read", () => {
  test("★ devices push: the repeatable flags keep every value, the rest keep theirs", () => {
    const p = parseArgs(["devices", "push", "acme", "./site", "site", "--exclude", "data", "--exclude", "*.db", "--allow-secret", "c", "--allow-secret", "d", "--delete", "--dry-run", "--force", "--expect-key", "K", "--resume", "R", "--abort", "A"], DEVICE_PUSH_FLAGS);
    // a flag that is not repeatable keeps its last value: a dropped --exclude is a file that --delete may remove
    expect(strList(p, "exclude")).toEqual(["data", "*.db"]);
    expect(strList(p, "allow-secret")).toEqual(["c", "d"]);
    for (const f of ["delete", "dry-run", "force"]) expect(`${f}: ${bool(p, f)}`).toBe(`${f}: true`);
    expect(str(p, "resume")).toBe("R");
    expect(str(p, "abort")).toBe("A");
    expect(str(p, "expect-key")).toBe("K");
    expect(p.positionals.slice(2)).toEqual(["acme", "./site", "site"]);
  });

  test("★ serve: --push-root can be given more than once", () => {
    const p = parseArgs(["serve", "acme", "--push-root", "/a", "--push-root", "/b"], [SERVE_PUSH_ROOT_FLAG]);
    expect(strList(p, "push-root")).toEqual(["/a", "/b"]);
  });

  test("devices connect: --expect-key is a string; spaces upgrade: the booleans and the token", () => {
    expect(str(parseArgs(["devices", "connect", "acme", "--expect-key", "K"], [EXPECT_KEY_FLAG]), "expect-key")).toBe("K");
    const p = parseArgs(["spaces", "upgrade", "dev", "--yes", "--discard-work", "--allow-rootful", "--allow-no-limits", "--gateway-token", "T"], SPACE_UPGRADE_FLAGS);
    for (const f of ["yes", "discard-work", "allow-rootful", "allow-no-limits"]) expect(`${f}: ${bool(p, f)}`).toBe(`${f}: true`);
    expect(str(p, "gateway-token")).toBe("T");
    expect(p.positionals.slice(2)).toEqual(["dev"]);
  });

  test("an unknown devices command lists push as valid", async () => {
    expect((await prime(["devices", "frobnicate"])).err).toMatch(/Valid: .*revoke-caller, push\./);
  });
});

describe("prime devices push", () => {
  test("★ takes every flag the usage line documents, and the gateway flags", async () => {
    // --resume with --abort is refused by the command before it opens anything: reaching that refusal means the parser took every flag
    const r = await prime(["devices", "push", "acme", "--delete", "--dry-run", "--exclude", "a", "--exclude", "b", "--allow-secret", "c", "--force", "--expect-key", "k", "--resume", "x", "--abort", "y", "--gateway", "http://127.0.0.1:1", "--token", "t", "--timeout", "5"]);
    expect(r.err).not.toMatch(/unknown option/);
    expect(r.err).toContain("--resume and --abort do not go together");
    expect(r.code).not.toBe(0);
  });

  test("the usage line and the help page document exactly these flags", () => {
    const usage = usageLine("devices", "push");
    for (const f of PUSH_FLAGS.filter((n) => n !== "json")) expect(`${f}: ${flagsIn(usage).includes(f)}`).toBe(`${f}: true`);
    expect(flagsIn(usage).filter((f) => !PUSH_FLAGS.includes(f))).toEqual([]);
    const help = plain(helpFor("devices", undefined) ?? "");
    for (const f of PUSH_FLAGS) expect(`${f}: ${help.includes("--" + f)}`).toBe(`${f}: true`);
  });

  test("the help page and the usage line say that a device with no pinned key needs --expect-key", () => {
    const help = plain(helpFor("devices", undefined) ?? "");
    expect(help).toMatch(/--expect-key <keyId>\s+The reply key id/);
    expect(help).toContain("unpinned-device");
    expect(help).toContain("[--force] [--expect-key <keyId>] [--json]");
    expect(usageLine("devices", "push")).toContain("[--expect-key <keyId>]");
  });

  test("the help page says what --resume ignores", () => {
    expect(plain(helpFor("devices", undefined) ?? "")).toMatch(/--delete, --force, --exclude and\s+--allow-secret given with it are ignored/);
  });

  test("asks for what it needs, before anyone is called", async () => {
    const noDest = await prime(["devices", "push", "acme", "./site"]);
    expect(noDest.err).toContain("missing <dest>");
    const noDevice = await prime(["devices", "push"]);
    expect(noDevice.err).toContain("missing <device>");
  });

  test("a flag of another command is refused", async () => {
    expect((await prime(["devices", "push", "acme", "--persistent"])).err).toMatch(/unknown option/);
  });

  test("the help page says that a delete cannot be undone and that a space is the target", () => {
    const help = plain(helpFor("devices", undefined) ?? "");
    expect(help).toContain("prime devices push <device> <src> <dest>");
    expect(help).toMatch(/CANNOT BE UNDONE/);
    expect(help).toContain("/root/work");
    expect(plain(rootHelp())).toContain("devices push <device> <src> <dest>");
  });
});

describe("prime devices connect --expect-key", () => {
  test("★ is a flag of connect, and of no other devices command", async () => {
    const r = await prime(["devices", "connect", "--expect-key", "k", "--token", "t", "--gateway", "http://127.0.0.1:1", "--no-verify"]);
    expect(r.err).not.toMatch(/unknown option/);
    expect(r.err).toContain("missing <device-id>");
    expect((await prime(["devices", "status", "acme", "--expect-key", "k"])).err).toMatch(/unknown option/);
  });

  test("the usage line and the help page document it", () => {
    expect(flagsIn(usageLine("devices", "connect"))).toContain("expect-key");
    expect(plain(helpFor("devices", undefined) ?? "")).toContain("--expect-key <keyId>");
  });
});

describe("prime spaces upgrade", () => {
  test("★ takes every flag the usage line documents", async () => {
    // no <name>: refused by the command before it looks at a space or a runtime
    const r = await prime(["spaces", "upgrade", "--yes", "--discard-work", "--allow-rootful", "--allow-no-limits", "--gateway-token", "x", "--json"]);
    expect(r.err + r.out).not.toMatch(/unknown option/);
    expect(r.err + r.out).toContain("<name>");
    expect(r.code).not.toBe(0);
  });

  test("has its own flags: those of create are refused", async () => {
    for (const f of ["--persistent", "--show-secrets"]) expect((await prime(["spaces", "upgrade", "dev", f])).err).toMatch(/unknown option/);
  });

  test("the usage line, the help page and the error list name it, with the loss of data outside /root/work", () => {
    const usage = usageLine("spaces", "upgrade");
    for (const f of UPGRADE_FLAGS.filter((n) => n !== "json")) expect(`${f}: ${flagsIn(usage).includes(f)}`).toBe(`${f}: true`);
    expect(flagsIn(usage).filter((f) => !UPGRADE_FLAGS.includes(f))).toEqual([]);
    const help = plain(helpFor("spaces", undefined) ?? "");
    expect(help).toContain("prime spaces upgrade <name>");
    expect(help).toMatch(/outside \/root\/work is\s+LOST/);
    expect(usage).toContain("outside /root/work is lost");
    expect(plain(rootHelp())).toContain("spaces upgrade <name>");
  });

  test("an unknown spaces command lists upgrade as valid", async () => {
    const r = await prime(["spaces", "frobnicate"]);
    expect(r.err).toMatch(/Valid: .*top, upgrade\./);
  });
});

describe("prime serve --push-root", () => {
  test("★ is a repeatable flag of serve", async () => {
    // a non-loopback host is refused before any device is looked at
    const r = await prime(["serve", "acme", "--push-root", "/a", "--push-root", "/b", "--port", "0", "--host", "8.8.8.8"]);
    expect(r.err).not.toMatch(/unknown option/);
    expect(r.err).toContain("refusing to listen on non-loopback address 8.8.8.8");
  });

  test("the code-mcp page names its own --push-root, which limits what is written", () => {
    expect(plain(helpFor("code-mcp", undefined) ?? "")).toMatch(/push-root: .*what a push WRITES/);
  });

  test("the help page says it limits what is READ, for the fleet tool and for <device>__push, which is opt-in", () => {
    const help = plain(helpFor("serve", undefined) ?? "");
    expect(help).toMatch(/--push-root <dir>\s+A directory the push tools may READ from/);
    expect(help).toContain("<device>__push");
    expect(help).toMatch(/only when\s+--push-root is given/);
    expect(help).toContain("PRIME_DEVICE_PUSH=off");
    expect(usageLine("serve")).toContain("--push-root");
  });
});

describe("the hidden route prime __device-push-worker", () => {
  test("★ runs the worker: a recover job on an empty root answers with a result line", async () => {
    const root = mkdtempSync(join(SCRATCH, "root-"));
    const r = await prime(["__device-push-worker"], JSON.stringify({ v: 1, job: "recover", root }));
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ result: { job: "recover", recovered: [], pruned: [] } });
  });

  test("with no job it fails safely: exit 2, a reason on stderr, nothing on stdout", async () => {
    const r = await prime(["__device-push-worker"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("device push worker:");
  });

  test("with a job that is not one it fails safely, and touches nothing", async () => {
    const root = mkdtempSync(join(SCRATCH, "root-"));
    const r = await prime(["__device-push-worker"], JSON.stringify({ v: 1, job: "apply", root }));
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("not a device push job");
  });

  // `script` gives the child a terminal: BSD's argument form on macOS, util-linux's on Linux
  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")("at a terminal it refuses at once instead of waiting for a job", async () => {
    const cmd = process.platform === "darwin" ? ["script", "-q", "/dev/null", process.execPath, ENTRY, "__device-push-worker"] : ["script", "-qec", `${process.execPath} ${ENTRY} __device-push-worker`, "/dev/null"];
    const proc = Bun.spawn(cmd, {
      env: { ...process.env, HOME: SCRATCH, PRIME_CONFIG: join(SCRATCH, "config.yaml"), NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 20_000);
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    expect(out).toContain("is started by prime's device push and reads its job from stdin");
    expect(code).toBe(2);
  });

  test("a job that is too large is refused before it is parsed", async () => {
    const r = await prime(["__device-push-worker"], JSON.stringify({ v: 1, job: "recover", root: "x".repeat(70 * 1024) }));
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("the job is too large");
  });

  test("is not on any help page", () => {
    for (const topic of [undefined, "devices", "serve", "spaces", "code-mcp"]) expect(plain(helpFor(topic, undefined) ?? "")).not.toContain("__device-push-worker");
  });
});

// A host device's worker outlives code-mcp. When the pipe to code-mcp is closed it must go on: finish the apply, write its result and release the root lock
// (a lock left behind makes every push and recovery answer `busy`). The global handler that ends the CLI quietly on a closed pipe must not apply to it.
pdescribe("the hidden route when code-mcp is gone", () => {
  test("★ finishes an apply and releases the root lock when its stdout is closed", async () => {
    const files = (tag: string): Record<string, string> => Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}.txt`, `${tag} ${i}`]));
    const w = new World({
      files: files("old"),
      env: { ...process.env, NODE_ENV: "test", PRIME_DEVICE_PUSH_TEST_SLOW_MS: "10" },
      // the worker, with a reader that takes one byte and goes: what is left of code-mcp's end of the pipe
      workerCmd: ["sh", "-c", '"$@" | head -c 1 >/dev/null', "sh", process.execPath, ENTRY, "__device-push-worker"],
    });
    try {
      const c = w.client();
      await c.plan(files("new"));
      const m = c.buildManifest();
      await c.upload(m.objects);
      await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 });
      const until = async (fn: () => boolean): Promise<boolean> => {
        const end = Date.now() + 15_000;
        while (!fn()) {
          if (Date.now() > end) return false;
          await sleep(25);
        }
        return true;
      };
      const pushId = c.pushId!;
      expect(await until(() => existsSync(resultFileOf(w.root, pushId)))).toBe(true);
      expect(await until(() => !existsSync(lockPathOf(w.root)))).toBe(true);
      expect(w.read("f149.txt")).toBe("new 149");
    } finally {
      await w.cleanup();
    }
  }, 60_000);
});
