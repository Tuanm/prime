import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ownerLabel, registerWitnessOwner, witnessAdminToken } from "../src/fleet-witness-admin";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tokenFile(text: string): string {
  const d = mkdtempSync(join(tmpdir(), "witness-admin-"));
  dirs.push(d);
  const f = join(d, "witness-admin-token");
  writeFileSync(f, text);
  return f;
}

describe("the witness admin's token", () => {
  test("the environment's wins, then the file; neither is no token", () => {
    const f = tokenFile("from-file\n");
    expect(witnessAdminToken({ PRIME_WITNESS_ADMIN_TOKEN: " from-env ", PRIME_FLEET_WITNESS_ADMIN_FILE: f })).toBe("from-env");
    expect(witnessAdminToken({ PRIME_FLEET_WITNESS_ADMIN_FILE: f })).toBe("from-file");
    expect(witnessAdminToken({ PRIME_FLEET_WITNESS_ADMIN_FILE: tokenFile("  \n") })).toBeUndefined();
    expect(witnessAdminToken({ PRIME_FLEET_WITNESS_ADMIN_FILE: join(tmpdir(), "no-such-file-" + Date.now()) })).toBeUndefined();
  });
});

describe("registering an owner at the witness", () => {
  const withServer = async (status: number, run: (url: string, seen: Array<{ auth: string | null; path: string; body: any }>) => Promise<void>) => {
    const seen: Array<{ auth: string | null; path: string; body: any }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push({ auth: req.headers.get("authorization"), path: new URL(req.url).pathname, body: await req.json() });
        return status < 300 ? Response.json({ ok: true }) : Response.json({ error: "no" }, { status });
      },
    });
    try {
      await run("http://127.0.0.1:" + server.port, seen);
    } finally {
      server.stop(true);
    }
  };

  test("sends the owner and a label with the bearer, and says registered", async () => {
    await withServer(200, async (url, seen) => {
      const out = await registerWitnessOwner(url, "OWNERKEY", "prime fleet acme", { PRIME_WITNESS_ADMIN_TOKEN: "fake-token" });
      expect(out).toEqual({ status: "registered" });
      expect(seen).toEqual([{ auth: "Bearer fake-token", path: "/owners", body: { owner: "OWNERKEY", label: "prime fleet acme" } }]);
    });
  });

  test("without a token nothing is sent; a refusal or a witness that is down is returned, not thrown", async () => {
    await withServer(200, async (url, seen) => {
      expect(await registerWitnessOwner(url, "O", "l", { PRIME_FLEET_WITNESS_ADMIN_FILE: join(tmpdir(), "nope-" + Date.now()) })).toEqual({ status: "no-token" });
      expect(seen.length).toBe(0);
    });
    await withServer(401, async (url) => {
      const out = await registerWitnessOwner(url, "O", "l", { PRIME_WITNESS_ADMIN_TOKEN: "wrong" });
      expect(out.status).toBe("failed");
      expect((out as { error: string }).error).toContain("the witness answered 401");
    });
    const down = await registerWitnessOwner("http://127.0.0.1:1", "O", "l", { PRIME_WITNESS_ADMIN_TOKEN: "t" });
    expect(down.status).toBe("failed");
  });

  test("the label is printable and at most 100 characters", () => {
    expect(ownerLabel("acme")).toBe("prime fleet acme");
    expect(ownerLabel("x".repeat(200)).length).toBe(100);
  });
});
