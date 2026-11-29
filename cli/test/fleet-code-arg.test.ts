import { afterEach, describe, expect, test } from "bun:test";

import { parseArgs } from "../src/args";
import { fleetFlagsFor } from "../src/fleet-flags";
import { formatInviteCode, newSecret } from "../src/fleet-invite";
import { isNewCode, readCodeArg } from "../src/fleet-claim";
import { usePrompts } from "../src/prompt";
import { applyTestTimeout } from "./setup";

applyTestTimeout();
afterEach(() => usePrompts({ interactive: () => false }));

const parsed = (...rest: string[]) => parseArgs(["fleets", "join", ...rest], fleetFlagsFor("join"));
const code = { fleet: "acme-1", secret: newSecret(), ownerFp: "A".repeat(26) };
const text = formatInviteCode(code);

describe("the code a command is given", () => {
  test("a code of the new form names its fleet, whether it is an argument or read at the prompt", async () => {
    const given = await readCodeArg(parsed("--code", text));
    expect(given).toMatchObject({ kind: "pf1", code: { fleet: "acme-1" } });
    let asked = "";
    usePrompts({ interactive: () => false, secret: async (p) => ((asked = p), text) });
    const prompted = await readCodeArg(parsed("--code", "-"));
    expect(prompted).toMatchObject({ kind: "pf1", code: { fleet: "acme-1" } });
    expect(asked).toBe("invite code: ");
  });

  test("with no --code: nothing, unless a terminal is there and the command asks at one", async () => {
    expect(await readCodeArg(parsed())).toBeUndefined();
    usePrompts({ interactive: () => true, secret: async () => text });
    expect(await readCodeArg(parsed())).toBeUndefined();
    expect(await readCodeArg(parsed(), { promptWhenAbsent: true })).toMatchObject({ kind: "pf1" });
    usePrompts({ interactive: () => false, secret: async () => text });
    expect(await readCodeArg(parsed(), { promptWhenAbsent: true })).toBeUndefined();
  });

  test("an empty answer, a mistyped code and a code of another form are told apart", async () => {
    usePrompts({ interactive: () => false, secret: async () => "   " });
    await expect(readCodeArg(parsed("--code", "-"))).rejects.toThrow("no code was given");
    await expect(readCodeArg(parsed("--code", text.slice(0, -4)))).rejects.toThrow();
    await expect(readCodeArg(parsed("--code", "pf1.acme-1.AAAA"))).rejects.toThrow();
    const old = await readCodeArg(parsed("--code", "p1_abcdef"));
    expect(old?.kind === "legacy" || old === undefined).toBe(true);
    expect(isNewCode(" " + text)).toBe(true);
    expect(isNewCode("p1_abc")).toBe(false);
  });
});
