// Every flag that a usage line of `prime fleets ...` or `prime spaces create` documents is a flag the parser accepts for that command.
// The usage text and the table of accepted flags are written apart; this keeps one from promising what the other refuses.
import { describe, expect, test } from "bun:test";
import { parseArgs, type FlagSpec } from "../src/args";
import { fleetFlagsFor } from "../src/fleet-flags";
import { ROSTER_USAGE } from "../src/fleets";
import { helpFor, usageLine } from "../src/help";
import { SPACE_CREATE_FLAGS } from "../src/space-flags";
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
