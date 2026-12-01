// `prime fleets push` as a person runs it: what is refused before anyone is asked, and how a result reads.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AuthError, CliError, OfflineError, TimeoutError, UsageError } from "../src/errors.ts";
import { cliErrorOf, renderResult } from "../src/fleet-push-cli.ts";
import { PushError } from "../src/fleet-push-messages.ts";
import type { PushResult } from "../src/fleet-push.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function prime(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string; home: string }> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "push-cli-")));
  dirs.push(home);
  for (const d of [".ssh", ".prime", ".gnupg"]) mkdirSync(join(home, d));
  writeFileSync(join(home, ".ssh", "id"), "k");
  writeFileSync(join(home, "a.txt"), "A\n");
  const proc = Bun.spawn(["bun", ENTRY, ...args.map((a) => a.replace("<home>", home))], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, PRIME_CONFIG: join(home, "config.yaml"), NO_COLOR: "1", PRIME_GATEWAY_URL: "", ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err, home };
}

describe("prime fleets push", () => {
  test("asks for what it needs: the fleet, the source and the destination", async () => {
    expect((await prime(["fleets", "push"])).err).toContain("missing <fleet>");
    const noSrc = await prime(["fleets", "push", "acme"]);
    expect(noSrc.code).toBe(2);
    expect(noSrc.err).toContain("missing <src>");
    expect((await prime(["fleets", "push", "acme", "a.txt"])).err).toContain("missing <dest>");
    expect((await prime(["fleets", "push", "Acme!", "a.txt", "x"])).err).toContain('invalid fleet id "Acme!"');
  });

  test("never reads ~/.ssh, ~/.prime or ~/.gnupg, and says so before it asks anyone anything", async () => {
    for (const d of [".ssh", ".prime", ".gnupg"]) {
      const r = await prime(["fleets", "push", "acme", `<home>/${d}`, "x"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("sensitive directory");
    }
    const r = await prime(["fleets", "push", "acme", "<home>/.ssh/id", "x"]);
    expect(r.err).toContain("sensitive directory");
  });

  test("a source that is not there is said so", async () => {
    const r = await prime(["fleets", "push", "acme", "nope", "x"]);
    expect(r.err).toContain("nope does not exist");
  });

  test("--clear goes to the host's own clearing, with no source and no gateway; sending and clearing do not mix", async () => {
    const id = "A".repeat(22);
    // No space of the fleet on this machine: the clearing says so (it never asks a gateway, and PRIME_FLEET_PUSH=off does not stop it).
    const bare = await prime(["fleets", "push", "acme", "--clear", id], { PRIME_FLEET_PUSH: "off" });
    expect(bare.code).toBe(2);
    expect(bare.err).toContain("name the space with --space");
    const mixed = await prime(["fleets", "push", "acme", "a.txt", "x", "--clear", id]);
    expect(mixed.code).toBe(2);
    expect(mixed.err).toContain("--clear is used alone");
    const orphan = await prime(["fleets", "push", "acme", "a.txt", "x", "--discard"]);
    expect(orphan.code).toBe(2);
    expect(orphan.err).toContain("--discard goes with --clear");
    const bad = await prime(["fleets", "push", "acme", "--clear", "nope"]);
    expect(bad.err).toContain('invalid push id "nope"');
  });

  test("options that do not go together are refused", async () => {
    const id = "A".repeat(22);
    expect((await prime(["fleets", "push", "acme", "--resume", id, "--abort", id])).err).toContain("--resume and --abort do not go together");
    expect((await prime(["fleets", "push", "acme", "--resume", id, "--dry-run"])).err).toContain("--dry-run does not go with --resume");
  });

  test("with --json an error carries its code, next to the message and the exit code", async () => {
    const r = await prime(["fleets", "push", "acme", "nope", "x", "--json"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toEqual({ error: { message: "nope does not exist", code: "not-found", exit_code: 1 } });
  });

  test("is off with PRIME_FLEET_PUSH=off", async () => {
    const r = await prime(["fleets", "push", "acme", "a.txt", "x"], { PRIME_FLEET_PUSH: "off" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("push is turned off on this machine");
  });

  test("is in the help", async () => {
    const r = await prime(["fleets", "--help"]);
    expect(r.out).toContain("prime fleets push <fleet-id> <src> <dest>");
  });
});

describe("a result and an error as the command line shows them", () => {
  const result = (over: Partial<PushResult> = {}): PushResult => ({
    ok: true,
    pushId: "p".repeat(22),
    status: "published",
    seq: 7,
    member: "dev-a",
    rootHash: "00".repeat(32),
    files: { added: 2, changed: 1, deleted: 0, unchanged: 3, skipped: 1 },
    skipped: [{ path: ".env", reason: "secret: an environment file" }],
    kept: [],
    bytes: { total: 100, changedPlain: 2048, sent: 1024, reused: 0 },
    chunks: { total: 4, uploaded: 3, reused: 1 },
    transport: "stream",
    durationMs: 1500,
    dryRun: false,
    verified: true,
    ...over,
  });

  test("a published push says where, the counts and what was left out", () => {
    const text = renderResult("acme", result());
    expect(text).toContain("pushed to acme as snapshot 7 (dev-a)");
    expect(text).toContain("added 2, changed 1, deleted 0, unchanged 3, skipped 1");
    expect(text).toContain(".env  secret: an environment file");
  });

  test("a dry run says that nothing was changed, and lists the changes", () => {
    const text = renderResult("acme", result({ status: "dry-run", dryRun: true, seq: null, changes: [{ path: "a.txt", action: "add" }, { path: "b.txt", action: "delete" }] }));
    expect(text).toContain("dry run on acme (nothing was changed)");
    expect(text).toContain("+ a.txt");
    expect(text).toContain("- b.txt");
  });

  test("a mirror says what it left alone because the fleet does not track it", () => {
    const text = renderResult("acme", result({ kept: [{ path: "site/cache.bin", reason: "kept-untracked" }, { path: "site/local.txt", reason: "kept-untracked" }], keptMore: 3 }));
    expect(text).toContain("kept, because the fleet does not track them (a mirror removes only what it tracks): 5");
    expect(text).toContain("    site/cache.bin");
    expect(text).toContain("and 3 more");
  });

  test("a push that changed nothing says so", () => {
    expect(renderResult("acme", result({ status: "noop", seq: null }))).toContain("nothing to push");
  });

  test("an error keeps its message and hint, and its exit code says what kind it was", () => {
    expect(cliErrorOf(new PushError("usage", "m", "h"))).toBeInstanceOf(UsageError);
    expect(cliErrorOf(new PushError("unauthorized", "m"))).toBeInstanceOf(AuthError);
    expect(cliErrorOf(new PushError("offline", "m"))).toBeInstanceOf(OfflineError);
    expect(cliErrorOf(new PushError("timeout", "m"))).toBeInstanceOf(TimeoutError);
    const other = cliErrorOf(new PushError("conflict", "files changed", "--force")) as CliError;
    expect(other).toBeInstanceOf(CliError);
    expect(other.message).toBe("files changed");
    expect(other.hint).toBe("--force");
    const withId = new PushError("held", "held", undefined, undefined);
    withId.pushId = "p".repeat(22);
    expect((cliErrorOf(withId) as { jsonFields: unknown }).jsonFields).toEqual({ code: "held", pushId: "p".repeat(22) });
    const plain = new Error("x");
    expect(cliErrorOf(plain)).toBe(plain);
  });
});
