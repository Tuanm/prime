import { describe, expect, test } from "bun:test";
import { bool, parseArgs, str } from "../src/args";
import { fleetFlagsFor } from "../src/fleet-flags";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

// The argv `prime fleets <sub> ...` is parsed with, as the entry point parses it.
const parse = (sub: string, ...rest: string[]) => parseArgs(["fleets", sub, ...rest], fleetFlagsFor(sub));

describe("the flags of `prime fleets`", () => {
  test("`agent uninstall --force` is accepted, with the configuration it is run for", () => {
    const parsed = parse("agent", "uninstall", "--force", "--config", "/tmp/x.yaml");
    expect(bool(parsed, "force")).toBe(true);
    expect(parsed.positionals).toEqual(["fleets", "agent", "uninstall"]);
    expect(str(parsed, "config")).toBe("/tmp/x.yaml");
    // Without it, it is off.
    expect(bool(parse("agent", "uninstall"), "force")).toBe(false);
  });

  test("the other subcommands keep their flags, and still refuse the ones that are not theirs", () => {
    expect(bool(parse("sync", "x", "--space", "s", "--force"), "force")).toBe(true);
    expect(str(parse("join", "x", "--code", "c"), "code")).toBe("c");
    expect(() => parse("invite", "x", "--force")).toThrow(/unknown option/);
    expect(() => parse("agent", "start", "--watch")).toThrow(/unknown option/);
  });

  test("`sync --allow-empty` is accepted by sync only", () => {
    expect(bool(parse("sync", "x", "--space", "s", "--allow-empty"), "allow-empty")).toBe(true);
    expect(bool(parse("sync", "x", "--space", "s"), "allow-empty")).toBe(false);
    expect(() => parse("invite", "x", "--allow-empty")).toThrow(/unknown option/);
  });

  test("`sync --allow-mass-delete` is accepted by sync only", () => {
    expect(bool(parse("sync", "x", "--space", "s", "--allow-mass-delete"), "allow-mass-delete")).toBe(true);
    expect(bool(parse("sync", "x", "--space", "s"), "allow-mass-delete")).toBe(false);
    expect(() => parse("invite", "x", "--allow-mass-delete")).toThrow(/unknown option/);
  });

  test("`approve --key` and `remove --key-change` are accepted, each by its own command", () => {
    const approve = parse("approve", "acme", "--member", "dev-1", "--key", "AAAAAAAAAAA=");
    expect(str(approve, "member")).toBe("dev-1");
    expect(str(approve, "key")).toBe("AAAAAAAAAAA=");
    const remove = parse("remove", "acme", "--member", "dev-1", "--key-change");
    expect(bool(remove, "key-change")).toBe(true);
    expect(bool(parse("remove", "acme", "--member", "dev-1"), "key-change")).toBe(false);
    expect(() => parse("approve", "acme", "--member", "dev-1", "--key-change")).toThrow(/unknown option/);
    expect(() => parse("remove", "acme", "--member", "dev-1", "--key", "x")).toThrow(/unknown option/);
  });

  test("`rotate-key`, `pending` and the operator's token take the common flags", () => {
    expect(str(parse("rotate-key", "acme", "--space", "work"), "space")).toBe("work");
    expect(str(parse("pending", "acme", "--operator-token", "op"), "operator-token")).toBe("op");
  });

  test("the commands of one-step joining take their flags: create, secure, invite --approve, join --code -, revoke", () => {
    expect(bool(parse("create", "acme", "--no-caller", "--no-sso"), "no-caller")).toBe(true);
    expect(bool(parse("create", "acme", "--sso"), "sso")).toBe(true);
    const secure = parse("secure", "acme", "--yes", "--expect", "3", "--wait", "90s", "--without", "d1", "--without", "d2", "--accept", "d3=AAAA");
    expect(bool(secure, "yes")).toBe(true);
    expect(str(secure, "expect")).toBe("3");
    expect(str(secure, "wait")).toBe("90s");
    expect(secure.flags.get("without")).toEqual(["d1", "d2"]);
    expect(secure.flags.get("accept")).toEqual(["d3=AAAA"]);
    expect(bool(parse("secure", "acme", "--compare"), "compare")).toBe(true);
    const invite = parse("invite", "acme", "--approve", "--ttl", "120", "--caller", "--label", "ci", "--no-wait");
    expect(bool(invite, "approve")).toBe(true);
    expect(str(invite, "ttl")).toBe("120");
    expect(bool(invite, "caller")).toBe(true);
    expect(bool(parse("invite", "acme", "--list"), "list")).toBe(true);
    // a code of `-` is the prompt, not a flag
    const join = parse("join", "--code", "-");
    expect(str(join, "code")).toBe("-");
    expect(join.positionals).toEqual(["fleets", "join"]);
    expect(str(parse("create", "acme", "--operator-token", "-"), "operator-token")).toBe("-");
    expect(bool(parse("revoke", "acme"), "force")).toBe(false);
    expect(str(parse("roster", "witness", "acme", "--reprove", "dev-1"), "reprove")).toBe("dev-1");
    expect(bool(parse("roster", "witness", "acme", "--register-owner"), "register-owner")).toBe(true);
    expect(() => parse("secure", "acme", "--approve")).toThrow(/unknown option/);
  });
});
