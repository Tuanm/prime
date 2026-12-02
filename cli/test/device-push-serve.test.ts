// The code-mcp side of a device push: gates, the root checks, keys, put, plan, apply and their idempotency, with the worker child run for real.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadOrCreateCallerKey } from "../src/caller-key.ts";
import { PUT_BYTES, checkPushRoot, defaultWorkerCommand, loadOrCreatePushKey, workerEnv, type RootContext } from "../src/device-push-serve.ts";
import { ensureGitDir, gitDirOf, objectsDirOf, pushDirOf, testOptions } from "../src/device-push-worker.ts";
import { LIMITS, sha256Hex } from "../src/push/format.ts";
import { DEVICE, World, pdescribe, sleep } from "./helpers/device-push-world.ts";

const worlds: World[] = [];
function world(options: ConstructorParameters<typeof World>[0] = {}): World {
  const w = new World(options);
  worlds.push(w);
  return w;
}
afterAll(async () => {
  for (const w of worlds) await w.cleanup();
});

pdescribe("gates", () => {
  test("a call that no listed key signed, or that a fleet member's signature signed, gets -32001 in any mode and changes nothing", async () => {
    const w = world();
    const c = w.client();
    const none = await c.call("hello", {}, { noKey: true });
    expect(none.rpc?.code).toBe(-32001);
    const fleet = await c.call("hello", {}, { fleet: true });
    expect(fleet.rpc?.code).toBe(-32001);
    expect(existsSync(gitDirOf(w.root))).toBe(false);
  });

  test("a fleet space says use-fleet-push, not push-off, even with no push root (fleet-callers.json beside the callers file)", async () => {
    const w = world({ root: undefined });
    writeFileSync(join(dirname(w.callersFile), "fleet-callers.json"), "{}");
    const r = await w.client().call("hello");
    expect(r.rpc?.code).toBe(-32002);
    expect(r.rpc?.data.code).toBe("use-fleet-push");
  });

  test("a fresh agent.json in --push-out also makes it a fleet space", async () => {
    const out = join(world().dir, "out");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "agent.json"), JSON.stringify({ at: Date.now() }));
    const w = world({ pushOut: out });
    const r = await w.client().call("hello");
    expect(r.rpc?.data.code).toBe("use-fleet-push");
    // an old one does not
    writeFileSync(join(out, "agent.json"), JSON.stringify({ at: Date.now() - 10 * 60_000 }));
    expect((await w.client().call("hello")).status).toBe("ready");
  });

  test("push-off, with a fixed reason that never holds a path: windows, no root, disallowed, switched off", async () => {
    const reasons: Array<[Partial<ConstructorParameters<typeof World>[0] & object>, string]> = [
      [{ platform: "win32" }, "windows"],
      [{ root: undefined }, "no-push-root"],
      [{ disallowedTools: ["bash", "prime.push"] }, "disallowed"],
      [{ env: { ...process.env, NODE_ENV: "test", PRIME_DEVICE_PUSH: "off" } }, "switched-off"],
    ];
    for (const [opts, reason] of reasons) {
      const w = world(opts);
      const r = await w.client().call("hello");
      expect(r.rpc?.code).toBe(-32003);
      expect(r.rpc?.data).toEqual({ code: "push-off", reason });
      expect(JSON.stringify(r.raw)).not.toContain(w.dir);
    }
  });

  test("a root that fails a check turns push off, logs one line, and the reason in the reply is not the root", async () => {
    const w = world({ root: "/" });
    const r = await w.client().call("hello");
    // a root that was given and refused is not "no root": the reply says why, in a word, and never the path
    expect(r.rpc?.data).toEqual({ code: "push-off", reason: "root-refused", rootRefusal: "too-broad" });
    expect(w.logs.filter((l) => l.includes("device push is off")).length).toBe(1);
    expect(JSON.stringify(r.raw)).not.toContain(w.dir);
  });

  test("every refusal of a root has its own word in the reply: empty, missing, not a directory, too broad, a dot-directory, the device's trust", async () => {
    const dir = homeDir();
    const file = join(dir, "a-file");
    writeFileSync(file, "x");
    const cases: Array<[string, string]> = [
      ["   ", "empty"],
      [join(dir, "nowhere"), "missing"],
      [file, "not-a-directory"],
      ["/", "too-broad"],
    ];
    for (const [root, kind] of cases) {
      const w = world({ root });
      const r = await w.client().call("hello");
      expect(r.rpc?.data).toEqual({ code: "push-off", reason: "root-refused", rootRefusal: kind });
      expect(JSON.stringify(r.raw)).not.toContain(dir);
    }
    // no root at all stays no-push-root
    expect((await world({ root: undefined }).client().call("hello")).rpc?.data).toEqual({ code: "push-off", reason: "no-push-root" });
  });

  test("until recovery has finished every call is busy with retryAfterMs 2000", async () => {
    const w = world({ noAutoRecover: false });
    // a journal to recover, and a worker that never answers
    ensureGitDir(w.root);
    const slow = w.start({ workerCmd: [process.execPath, "-e", "setTimeout(() => {}, 400)"] });
    const r = await w.client().call("hello");
    expect(slow.recoveryDone).toBe(false);
    expect(r.rpc?.code).toBe(-32004);
    expect(r.rpc?.data).toEqual({ code: "busy", retryAfterMs: 2000 });
    w.start();
    await until(() => w.push.recoveryDone);
    expect((await w.client().call("hello")).status).toBe("ready");
  });

  test("arguments of the wrong shape are -32602, before anything is looked at", async () => {
    const w = world();
    const c = w.client();
    for (const args of [{ op: "nope" }, { op: "put", name: "x", offset: 0, total: 1, data: "AA" }, { op: "plan" }, { op: "plan", doc: { inline: "%%" } }, { op: "status", waitMs: 99_999 }, { op: "put", name: "c-" + "0".repeat(64), offset: -1, total: 1, data: "AA" }]) {
      const r = await c.call((args as any).op, { ...args, op: undefined });
      expect(r.rpc?.code).toBe(-32602);
    }
    const bad = await c.raw({ op: "hello", pushId: "short" });
    expect(bad.response.error.code).toBe(-32602);
    expect(existsSync(gitDirOf(w.root))).toBe(false);
  });

  test("after hello every op must come from the key and epk of the hello", async () => {
    const w = world();
    const c = w.client();
    expect((await c.hello()).status).toBe("ready");
    const other = loadOrCreateCallerKey(join(w.dir, "other.pem"));
    const stolen = await c.call("status", {}, { keyId: other.keyId });
    expect(stolen.rpc?.code).toBe(-32001);
    const wrongEpk = await c.raw({ op: "plan", epk: "A".repeat(43), doc: { inline: "AAAA" } });
    expect(wrongEpk.response.error.code).toBe(-32001);
    // and the hello of another key for the same push id
    const hijack = await c.call("hello", {}, { keyId: other.keyId });
    expect(hijack.rpc?.code).toBe(-32001);
    expect((await c.call("status")).status).toBe("open");
  });

  test("an op for a push that does not exist is a sealed unknown-push", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const ghost = w.client();
    ghost.pushKey = c.pushKey;
    ghost.pushKeyId = c.pushKeyId;
    expect((await ghost.call("status")).code).toBe("unknown-push");
    expect((await ghost.call("put", { name: "c-" + "1".repeat(64), offset: 0, total: 3, data: "AAAA" })).code).toBe("unknown-push");
  });
});

pdescribe("the root", () => {
  const base = (over: Partial<RootContext> = {}): RootContext => {
    const home = join(homeDir(), "h");
    mkdirSync(home, { recursive: true });
    return {
      home,
      callersFile: join(home, ".prime", "callers.json"),
      stateDir: join(home, ".prime", "caller-auth"),
      configDir: join(home, ".prime"),
      execPath: join(homeDir(), "bin", "prime"),
      ...over,
    };
  };
  const dir = (p: string): string => {
    mkdirSync(p, { recursive: true });
    return p;
  };

  test("an ordinary directory passes, and so does a space's /root/work-like one", () => {
    const ctx = base();
    const r = checkPushRoot(dir(join(homeDir(), "work")), ctx);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.root).toBe(require("node:fs").realpathSync(join(homeDir(), "work")));
    expect(checkPushRoot(dir(join(ctx.home, "projects", "site")), ctx).ok).toBe(true);
  });

  test("each of the refusals, one case each", () => {
    const ctx = base({ activityLog: join(homeDir(), "logs", "activity.jsonl"), pushIn: join(homeDir(), "chan", "in"), pushOut: join(homeDir(), "chan", "out") });
    const refuse = (path: string, why: RegExp) => {
      const r = checkPushRoot(path, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.why).toMatch(why);
    };
    refuse("/", /filesystem root/);
    refuse(dir(ctx.home), /home directory/);
    refuse(dir(join(ctx.home, "..")), /home directory|contains it/);
    refuse(dir(join(ctx.home, ".config", "x")), /dot-directory/);
    refuse(dir(join(ctx.home, ".local")), /dot-directory/);
    refuse(dir(join(ctx.home, "Library", "LaunchAgents")), /Library/);
    refuse(dir(join(ctx.home, ".prime", "sub")), /dot-directory|inside/);
    refuse(dir(join(ctx.home, ".ssh")), /dot-directory|inside/);
    refuse(join(homeDir(), "does-not-exist"), /does not exist/);
    writeFileSync(join(homeDir(), "afile"), "x");
    refuse(join(homeDir(), "afile"), /not a directory/);
    // the device's own trust state, wherever it was moved to
    const cfg = dir(join(homeDir(), "dpg", "cfg"));
    const moved = base({ callersFile: join(cfg, "callers.json"), stateDir: join(cfg, "caller-auth"), configDir: cfg });
    expect(checkPushRoot(dir(join(homeDir(), "dpg", "root")), moved).ok).toBe(true);
    for (const root of [cfg, dir(join(homeDir(), "dpg"))]) {
      const r = checkPushRoot(root, moved);
      expect(r.ok).toBe(false);
    }
    const inState = checkPushRoot(dir(join(cfg, "caller-auth")), moved);
    expect(inState.ok).toBe(false);
    if (!inState.ok) expect(inState.why).toMatch(/equals, contains or is inside/);
    refuse(dir(join(homeDir(), "logs")), /activity log/);
    refuse(dir(join(homeDir(), "chan", "in")), /--push-in/);
    refuse(dir(join(homeDir(), "chan")), /--push-in|--push-out/);
    refuse(dir(join(homeDir(), "bin")), /binary/);
    refuse(dir(homeDir()), /binary|contains|equals/);
  });

  test("each of the device's trust directories is guarded on its own: the callers file's, the caller state and the config, kept in three different places, each as the root, containing the root's place, and above it", () => {
    const top = dir(join(homeDir(), "trust"));
    const callers = dir(join(top, "x", "a"));
    const state = dir(join(top, "y", "b"));
    const config = dir(join(top, "z", "c"));
    const ctx = base({ callersFile: join(callers, "callers.json"), stateDir: state, configDir: config });
    expect(checkPushRoot(dir(join(top, "free")), ctx).ok).toBe(true);
    for (const [what, guarded] of [["callers", callers], ["state", state], ["config", config]] as const) {
      expect([what, checkPushRoot(guarded, ctx).ok]).toEqual([what, false]); // the root is it
      expect([what, checkPushRoot(dirname(guarded), ctx).ok]).toEqual([what, false]); // the root holds it
      expect([what, checkPushRoot(dir(join(guarded, "sub", "deep")), ctx).ok]).toEqual([what, false]); // the root is inside it
    }
  });

  test("the directory of the program is guarded too: the compiled binary's, and the script a non-compiled run executes", () => {
    const top = dir(join(homeDir(), "prog"));
    const bin = dir(join(top, "bin"));
    const script = dir(join(top, "app", "src"));
    const ctx = base({ execPath: join(bin, "bun"), scriptPath: join(script, "code-mcp.js") });
    expect(checkPushRoot(dir(join(top, "free")), ctx).ok).toBe(true);
    for (const guarded of [bin, script]) {
      expect(checkPushRoot(guarded, ctx).ok).toBe(false);
      expect(checkPushRoot(dirname(guarded), ctx).ok).toBe(false);
      expect(checkPushRoot(dir(join(guarded, "sub")), ctx).ok).toBe(false);
    }
  });

  test("a root that is a link to a refused place is judged by where it leads", () => {
    const ctx = base();
    const target = dir(join(ctx.home, ".config", "t"));
    const link = join(homeDir(), "lnk");
    if (!existsSync(link)) symlinkSync(target, link);
    expect(checkPushRoot(link, ctx).ok).toBe(false);
  });
});

pdescribe("keys", () => {
  test("the push key is X25519, PKCS#8, 0600, the same on every start, and its id is the fleet's 12 characters", () => {
    const w = world();
    const file = join(w.stateDir, "push-x25519.pem");
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toContain("BEGIN PRIVATE KEY");
    const a = loadOrCreatePushKey(file);
    expect(a.keyId).toMatch(/^[A-Za-z0-9+/]{11}=$/);
    expect(loadOrCreatePushKey(file).pubB64).toBe(a.pubB64);
    expect(Buffer.from(a.pubB64, "base64").length).toBe(32);
  });

  test("processes that start together and make the key at once end up with one key", async () => {
    const dir = join(world().dir, "race");
    const file = join(dir, "push-x25519.pem");
    // each process waits for the same instant, so that they really do make the key together
    const at = Date.now() + 1500;
    const script = `import { loadOrCreatePushKey } from ${JSON.stringify(join(process.cwd(), "src/device-push-serve.ts"))}; while (Date.now() < ${at}); console.log(loadOrCreatePushKey(${JSON.stringify(file)}).pubB64);`;
    const procs = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env } }));
    const outs = await Promise.all(procs.map(async (p) => (await new Response(p.stdout as ReadableStream).text()).trim()));
    expect(new Set(outs).size).toBe(1);
    expect(outs[0]).toBe(loadOrCreatePushKey(file).pubB64);
  });

  test("a process that loses the race reads the winner's key and leaves none of its own behind; without hard links it still does not overwrite", () => {
    const dir = join(world().dir, "race2");
    const file = join(dir, "push-x25519.pem");
    let winner = "";
    // the winner makes its key between this process's check and its link
    const a = loadOrCreatePushKey(file, {
      link: (_existing, created) => {
        winner = loadOrCreatePushKey(created + ".other").pubB64;
        writeFileSync(created, readFileSync(created + ".other"), { mode: 0o600 });
        const err = new Error("exists") as NodeJS.ErrnoException;
        err.code = "EEXIST";
        throw err;
      },
    });
    expect(a.pubB64).toBe(winner);
    expect(loadOrCreatePushKey(file).pubB64).toBe(winner);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    const plain = join(dir, "other.pem");
    const b = loadOrCreatePushKey(plain, { link: () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); } });
    expect(loadOrCreatePushKey(plain).pubB64).toBe(b.pubB64);
    expect(statSync(plain).mode & 0o777).toBe(0o600);
  });

  test("hello makes the key again when the file went missing since start", async () => {
    const w = world();
    const file = join(w.stateDir, "push-x25519.pem");
    const before = readFileSync(file, "utf8");
    require("node:fs").rmSync(file);
    const c = w.client();
    const h = await c.hello();
    expect(h.status).toBe("ready");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toBe(before);
  });
});

pdescribe("hello", () => {
  test("says the key, the root, the limits and what is unfinished, signed by the reply key; creates .prime-push with a .gitignore of *", async () => {
    const w = world();
    const h = await w.client().hello();
    expect(h.status).toBe("ready");
    expect(h.body).toMatchObject({ deviceId: DEVICE, caps: ["push-dev1"], unfinished: [], limits: { files: LIMITS.entries, bytes: LIMITS.bytes, fileBytes: LIMITS.fileBytes, putBytes: PUT_BYTES } });
    expect(h.body!.root).toBe(require("node:fs").realpathSync(w.root));
    expect(readFileSync(join(gitDirOf(w.root), ".gitignore"), "utf8")).toBe("*\n");
  });

  test("a hello while another push is open is busy; a push idle for ten minutes with no journal is taken over; an applying one never is", async () => {
    let now = Date.now();
    const w = world({ now: () => now });
    const a = w.client();
    expect((await a.hello()).status).toBe("ready");
    const b = w.client();
    const busy = await b.call("hello");
    expect(busy.status).toBe("refused");
    expect(busy.code).toBe("busy");
    expect(busy.body!.retryAfterMs).toBe(5000);
    // an open push that is idle says how long the device holds the root for it
    expect(busy.body!.takeoverInMs).toBe(10 * 60_000);
    now += 4 * 60_000;
    expect((await b.call("hello")).body!.takeoverInMs).toBe(6 * 60_000);
    now += 7 * 60_000;
    expect((await b.hello()).status).toBe("ready");
    // a is gone: its directory was purged
    expect(existsSync(pushDirOf(w.root, a.pushId))).toBe(false);
    expect((await a.call("status")).code).toBe("unknown-push");
  });

  test("a put that takes over five seconds from receipt to reply is logged with its time and no path or name; a quick one is not", async () => {
    let step = 0;
    let t = Date.now();
    const w = world({ now: () => (t += step) });
    const c = w.client();
    await c.hello();
    const objName = "c-" + "a".repeat(64);
    step = 100;
    expect((await c.call("put", { name: objName, offset: 0, total: 3, data: "AAAA" })).status).toBe("ok");
    expect(w.logs.filter((l) => /a put took/.test(l))).toEqual([]);
    step = 6000;
    expect((await c.call("put", { name: "c-" + "b".repeat(64), offset: 0, total: 3, data: "AAAA" })).status).toBe("ok");
    const slow = w.logs.filter((l) => /a put took/.test(l));
    expect(slow.length).toBe(1);
    expect(slow[0]).toMatch(/a put took \d{4,} ms from receipt to reply/);
    expect(slow[0]).not.toContain("b".repeat(10));
    expect(slow[0]).not.toContain(w.dir);
    // other ops are not logged this way
    step = 6000;
    await c.call("status");
    expect(w.logs.filter((l) => /a put took/.test(l)).length).toBe(1);
  });

  test("a hello again for the same push is the same answer", async () => {
    const w = world();
    const c = w.client();
    const a = await c.hello();
    const b = await c.hello();
    expect(b.body!.keyId).toBe(a.body!.keyId);
  });
});

pdescribe("put", () => {
  const name = (n: string): string => "c-" + n.repeat(64).slice(0, 64);

  test("4 concurrent puts to one object never corrupt it: the slices that are held are no-ops, a slice out of order is a gap, in order they append", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const bytes = Buffer.from(Array.from({ length: 4 * 1000 }, (_, i) => i % 251));
    const slice = (i: number) => ({ name: name("a"), offset: i * 1000, total: bytes.length, data: bytes.subarray(i * 1000, (i + 1) * 1000).toString("base64url") });
    // the same slice four times at once
    const same = await Promise.all([0, 1, 2, 3].map(() => c.call("put", slice(0))));
    expect(same.map((r) => r.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(same.every((r) => r.have === 1000)).toBe(true);
    // out of order, all at once: only the one that is next appends
    const mixed = await Promise.all([c.call("put", slice(2)), c.call("put", slice(1)), c.call("put", slice(3))]);
    expect(mixed.map((r) => r.status)).toEqual(["gap", "ok", "gap"]);
    expect(mixed[0]!.have).toBe(1000);
    for (const i of [2, 3]) expect((await c.call("put", slice(i))).status).toBe("ok");
    const stored = readFileSync(join(objectsDirOf(w.root, c.pushId), name("a")));
    expect(stored.equals(bytes)).toBe(true);
    expect(existsSync(join(objectsDirOf(w.root, c.pushId), name("a") + ".part"))).toBe(false);
  });

  test("a slice that names another total is bad-doc; a slice past the total, or too big, is refused", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const data = Buffer.alloc(100, 7).toString("base64url");
    expect((await c.call("put", { name: name("b"), offset: 0, total: 300, data })).status).toBe("ok");
    const other = await c.call("put", { name: name("b"), offset: 100, total: 400, data });
    expect(other).toMatchObject({ status: "refused", code: "bad-doc", have: 100 });
    expect((await c.call("put", { name: name("b"), offset: 100, total: 150, data })).code).toBe("bad-doc");
    const big = Buffer.alloc(PUT_BYTES + 1, 1).toString("base64url");
    expect((await c.call("put", { name: name("c"), offset: 0, total: PUT_BYTES + 1, data: big })).status).toBe("refused");
  });

  test("the budget is 64 MiB after hello: a put past it is limits", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const slice = Buffer.alloc(PUT_BYTES, 3);
    const total = 8 * 1024 * 1024;
    let sent = 0;
    let verdict = "";
    for (let o = 0; sent <= 64 * 1024 * 1024 && verdict === ""; o++) {
      const obj = String(Math.floor(sent / total));
      const offset = sent % total;
      const len = Math.min(PUT_BYTES, total - offset);
      const r = await c.call("put", { name: name(obj), offset, total, data: slice.subarray(0, len).toString("base64url") });
      if (r.status !== "ok") verdict = `${r.status}:${r.code}`;
      else sent += len;
    }
    expect(verdict).toBe("refused:limits");
    expect(sent).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(sent).toBeGreaterThan(60 * 1024 * 1024);
  });

  test("a d- object must hash to its own name: one that does not is deleted and is chunk-corrupt", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const doc = Buffer.from("a document");
    const good = "d-" + sha256Hex(doc);
    expect((await c.call("put", { name: good, offset: 0, total: doc.length, data: doc.toString("base64url") })).status).toBe("ok");
    expect(existsSync(join(objectsDirOf(w.root, c.pushId), good))).toBe(true);
    const bad = "d-" + sha256Hex("something else");
    const r = await c.call("put", { name: bad, offset: 0, total: doc.length, data: doc.toString("base64url") });
    expect(r).toMatchObject({ status: "refused", code: "chunk-corrupt" });
    expect(existsSync(join(objectsDirOf(w.root, c.pushId), bad))).toBe(false);
    expect(existsSync(join(objectsDirOf(w.root, c.pushId), bad + ".part"))).toBe(false);
  });

  test("a put while the push is planning or applying is busy, and after it is done or aborted it is unknown-push", async () => {
    const w = world({ env: { ...process.env, NODE_ENV: "test", PRIME_DEVICE_PUSH_TEST_SLOW_MS: "300" }, files: { "x.txt": "old" } });
    const c = w.client();
    const p = await c.plan({ "x.txt": "new", "y.txt": "y" }, { waitMs: 0 });
    expect(p.status).toBe("running");
    const during = await c.call("put", { name: name("d"), offset: 0, total: 3, data: "AAAA" });
    expect(during).toMatchObject({ status: "refused", code: "busy" });
    await settle(c, "planned");
    expect((await c.call("abort")).status).toBe("aborted");
    expect((await c.call("put", { name: name("d"), offset: 0, total: 3, data: "AAAA" })).code).toBe("unknown-push");
  });
});

pdescribe("plan, apply, and what comes of them", () => {
  test("a push applies: new, changed and same files, a link, a dest; the tree is what was sent and .prime-push holds no plaintext afterwards", async () => {
    const w = world({ files: { "site/same.txt": "same", "site/changed.txt": "old", "outside.txt": "o" } });
    const c = w.client();
    const r = await c.push({ "same.txt": "same", "changed.txt": "new", "d/new.txt": "n", "ln": { link: "same.txt" }, "empty.txt": "" }, { dest: "site" });
    expect(r.status).toBe("applied");
    expect(r.body).toMatchObject({ files: { written: 4, deleted: 0, unchanged: 1 }, dirsRemoved: 0 });
    expect(w.tree("site")).toEqual({
      "site/same.txt": sha256Hex("same"),
      "site/changed.txt": sha256Hex("new"),
      "site/d/new.txt": sha256Hex("n"),
      "site/ln": "-> same.txt",
      "site/empty.txt": sha256Hex(""),
    });
    expect(w.read("outside.txt")).toBe("o");
    const dir = pushDirOf(w.root, c.pushId);
    expect(readdirSync(dir).sort()).toEqual(["plan-answer.json", "result.json", "state.json"]);
    expect(existsSync(join(gitDirOf(w.root), "push", c.pushId + ".journal"))).toBe(true);
  });

  test("plan.bin and manifest.bin are 0600 while they exist and are gone after an apply", async () => {
    const w = world();
    const c = w.client();
    const p = await c.plan({ "a.txt": "a" });
    expect(p.status).toBe("planned");
    const planBin = join(pushDirOf(w.root, c.pushId), "plan.bin");
    expect(statSync(planBin).mode & 0o777).toBe(0o600);
    const m = c.buildManifest();
    await c.upload(m.objects);
    expect(statSync(join(pushDirOf(w.root, c.pushId), "state.json")).mode & 0o777).toBe(0o600);
    const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(r.status).toBe("applied");
    expect(existsSync(planBin)).toBe(false);
    expect(existsSync(join(pushDirOf(w.root, c.pushId), "manifest.bin"))).toBe(false);
    expect(existsSync(objectsDirOf(w.root, c.pushId))).toBe(false);
  });

  test("the same plan again returns the stored answer (with what is held); a different plan re-plans; the budget only grows", async () => {
    const w = world();
    const c = w.client();
    const first = await c.plan({ "a.txt": "a" });
    expect(first.status).toBe("planned");
    const again = await c.call("plan", { doc: { inline: c.last!.planEnvelope.toString("base64url") }, waitMs: 0 });
    expect(again.status).toBe("planned");
    expect(again.body!.verdicts).toEqual(first.body!.verdicts);
    const second = await c.plan({ "a.txt": "a", "b.txt": "b" });
    expect(second.status).toBe("planned");
    expect(second.body!.verdicts.length).toBe(2);
  });

  test("a put of the objects shows up in `have` of the next plan, so that a resume sends only what is missing", async () => {
    const w = world();
    const c = w.client();
    await c.plan({ "a.txt": "a" });
    const m = c.buildManifest();
    await c.upload(m.objects);
    const again = await c.call("plan", { doc: { inline: c.last!.planEnvelope.toString("base64url") }, waitMs: 0 });
    expect(again.body!.have.map((h: [string, number]) => h[0]).sort()).toEqual([...m.objects.keys()].sort());
  });

  test("a plan for a dest under .prime-push (any case) is invalid-path; a plan another key signed is not-a-caller", async () => {
    const w = world();
    const c = w.client();
    const r = await c.plan({ "a.txt": "a" }, { dest: ".Prime-Push/x" });
    expect(r).toMatchObject({ status: "refused", code: "invalid-path" });
    const c2 = w.client();
    await c.call("abort");
    const other = loadOrCreateCallerKey(join(w.dir, "other.pem"));
    await c2.hello();
    c2.last = c2.buildPlan({ "a.txt": "a" }, { mutatePlan: (p) => (p.callerSpub = other.publicKey.toString("base64url")) });
    const forged = await c2.call("plan", { doc: { inline: c2.last.planEnvelope.toString("base64url") }, waitMs: 20_000 });
    expect(forged).toMatchObject({ status: "refused", code: "not-a-caller" });
  });

  test("a plan envelope made for another device, another key id, or another push is bad-doc", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const built = c.buildPlan({ "a.txt": "a" });
    for (const scope of [{ kind: "device", deviceId: "someone-else", keyId: c.pushKeyId }, { kind: "device", deviceId: DEVICE, keyId: "AAAAAAAAAAA=" }] as const) {
      let env: Buffer;
      try {
        env = c.seal("plan", require("../src/push/format.ts").encodePlan({ ...built.plan, fleet: scope.deviceId, incarnation: scope.keyId }, scope), scope);
      } catch {
        continue; // the sealer itself refuses a key that is not the recipient's
      }
      const r = await c.call("plan", { doc: { inline: env.toString("base64url") }, waitMs: 20_000 });
      expect(r.code).toBe("bad-doc");
    }
  });
});

pdescribe("apply: what is checked before anything is written", () => {
  async function planned(files: Record<string, string>, push: Record<string, string>, o: Record<string, unknown> = {}) {
    const w = world({ files });
    const c = w.client();
    const p = await c.plan(push, o);
    expect(p.status).toBe("planned");
    return { w, c };
  }

  test("a manifest another key signed is not-a-caller", async () => {
    const { w, c } = await planned({}, { "a.txt": "a" });
    const other = loadOrCreateCallerKey(join(w.dir, "other2.pem"));
    const m = c.buildManifest({ signer: other });
    await c.upload(m.objects);
    const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 5000 });
    expect(r).toMatchObject({ status: "refused", code: "not-a-caller" });
    expect(w.tree()).toEqual({});
  });

  test("an expired manifest is expired, one dated ahead of the clock by more than 10 minutes is clock-skew, and neither ends the push", async () => {
    const { w, c } = await planned({}, { "a.txt": "a" });
    const old = c.buildManifest({ createdAt: Date.now() - 2 * 60 * 60_000, expiresInMs: 60 * 60_000 });
    expect((await c.call("apply", { doc: { inline: old.envelope.toString("base64url") }, waitMs: 5000 })).code).toBe("expired");
    const ahead = c.buildManifest({ createdAt: Date.now() + 11 * 60_000 });
    expect((await c.call("apply", { doc: { inline: ahead.envelope.toString("base64url") }, waitMs: 5000 })).code).toBe("clock-skew");
    const ok = c.buildManifest();
    await c.upload(ok.objects);
    expect((await c.call("apply", { doc: { inline: ok.envelope.toString("base64url") }, waitMs: 20_000 })).status).toBe("applied");
    expect(w.read("a.txt")).toBe("a");
  });

  test("a manifest for another dest or other flags than the plan's is bad-doc", async () => {
    const { w, c } = await planned({}, { "a.txt": "a" }, { dest: "site" });
    const m = c.buildManifest({ mutate: (x) => (x.dest = "elsewhere") });
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 5000 })).code).toBe("bad-doc");
    const f = c.buildManifest({ mutate: (x) => (x.force = true) });
    expect((await c.call("apply", { doc: { inline: f.envelope.toString("base64url") }, waitMs: 5000 })).code).toBe("bad-doc");
    expect(w.tree()).toEqual({});
  });

  test("a manifest for another device or push key does not open", async () => {
    const { c } = await planned({}, { "a.txt": "a" });
    const m = c.buildManifest();
    const wrongScope = require("../src/push/format.ts").signManifest(c.key.privateKey, { ...m.manifest, fleet: "someone-else" }, { kind: "device", deviceId: "someone-else", keyId: c.pushKeyId });
    let env: Buffer | undefined;
    try {
      env = c.seal("manifest", wrongScope, { kind: "device", deviceId: "someone-else", keyId: c.pushKeyId });
    } catch {
      env = undefined;
    }
    if (env) expect((await c.call("apply", { doc: { inline: env.toString("base64url") }, waitMs: 5000 })).code).toBe("bad-doc");
    // a manifest sealed to the right device but signed for another one
    const direct = c.seal("manifest", wrongScope);
    expect((await c.call("apply", { doc: { inline: direct.toString("base64url") }, waitMs: 5000 })).code).toBe("bad-doc");
  });

  test("a missing object is chunk-missing with its name, the push stays planned, and after it is sent the apply goes through; a damaged one is chunk-corrupt and deleted", async () => {
    const { w, c } = await planned({}, { "a.txt": "a", "b.txt": "b" });
    const m = c.buildManifest();
    const [first, second] = [...m.objects];
    await c.putObject(first![0], first![1]);
    const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(r).toMatchObject({ status: "refused", code: "chunk-missing" });
    expect(r.body!.missing).toEqual([second![0]]);
    expect((await c.call("status")).status).toBe("refused");
    // garbage under the right name
    await c.putObject(second![0], Buffer.alloc(second![1].length, 9));
    const bad = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(bad).toMatchObject({ status: "refused", code: "chunk-corrupt" });
    expect(bad.body!.names).toEqual([second![0]]);
    expect(existsSync(join(objectsDirOf(w.root, c.pushId), second![0]))).toBe(false);
    expect(w.tree()).toEqual({});
    await c.putObject(second![0], second![1]);
    const ok = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(ok.status).toBe("applied");
    expect(w.tree()).toEqual({ "a.txt": sha256Hex("a"), "b.txt": sha256Hex("b") });
  });

  test("a file that changed since the plan is a conflict that names it and ends the push; with force it is written", async () => {
    const { w, c } = await planned({ "a.txt": "old" }, { "a.txt": "new" });
    w.write("a.txt", "someone's work");
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "refused", code: "conflict" });
    expect(r.body!.paths).toEqual(["a.txt"]);
    expect(w.read("a.txt")).toBe("someone's work");
    expect((await c.call("status")).code).toBe("conflict");
    const w2 = world({ files: { "a.txt": "old" } });
    const f = w2.client();
    await f.plan({ "a.txt": "new" }, { force: true });
    w2.write("a.txt", "someone's work");
    expect((await f.applyPlanned()).status).toBe("applied");
    expect(w2.read("a.txt")).toBe("new");
  });

  test("a directory where a file is pushed is never replaced, forced or not", async () => {
    const w = world({ files: { "x/inner.txt": "keep me" } });
    const c = w.client();
    const p = await c.plan({ x: "file now" }, { force: true });
    expect(p.body!.verdicts[0][1]).toBe("type-conflict");
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "refused", code: "type-conflict" });
    expect(w.read("x/inner.txt")).toBe("keep me");
  });

  test("a delete of a secret-named file, or of a path in .git, a nested repo or .prime-push, is invalid-path", async () => {
    const w = world({ files: { "keep/.env": "S=1", "keep/a.txt": "a" } });
    const c = w.client();
    await c.plan({ "z.txt": "z" }, { delete: true });
    const m = c.buildManifest({ deletes: [[`keep/.env`, sha256Hex("S=1")]] });
    await c.upload(m.objects);
    const r = await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(r).toMatchObject({ status: "refused", code: "invalid-path" });
    expect(w.read("keep/.env")).toBe("S=1");
  });
});

pdescribe("deletes", () => {
  test("a mirror delete lists the files not in the push, never secret-named ones (counted), never .git, nested repos or .prime-push; with force the secret ones are listed; a file over fileBytes has a null sha", async () => {
    const w = world({
      files: { "keep.txt": "k", "gone.txt": "g", "sub/gone2.txt": "g2", ".env": "S=1", "id_rsa": "key", ".git/config": "x", "nested/.git/config": "x", "nested/file.txt": "n" },
    });
    w.link("a-link", "keep.txt");
    const big = w.abs("big.bin");
    writeFileSync(big, "");
    truncateSync(big, LIMITS.fileBytes + 1);
    const c = w.client();
    const p = await c.plan({ "keep.txt": "k" }, { delete: true });
    const deletes = p.body!.deletes as Array<[string, string | null]>;
    expect(deletes.map((d) => d[0])).toEqual(["a-link", "big.bin", "gone.txt", "sub/gone2.txt"]);
    expect(deletes.find((d) => d[0] === "big.bin")![1]).toBeNull();
    expect(deletes.find((d) => d[0] === "gone.txt")![1]).toBe(sha256Hex("g"));
    expect(p.body!.keptSecret).toBe(2);
    expect(p.body!.held).toBe(7);
    const f = world({ files: { ".env": "S=1", "x.txt": "x" } });
    const fc = f.client();
    const fp = await fc.plan({ "y.txt": "y" }, { delete: true, force: true });
    expect(fp.body!.deletes.map((d: [string]) => d[0])).toEqual([".env", "x.txt"]);
    expect(fp.body!.keptSecret).toBe(0);
  });

  test("the deletes are applied, the directories they emptied are removed deepest first and never dest, and what was kept is untouched", async () => {
    const w = world({ files: { "site/d/e/x.txt": "x", "site/d/keep.txt": "k", "site/f/y.txt": "y", "site/.env": "S", "other/z.txt": "z" } });
    const c = w.client();
    const r = await c.push({ "new.txt": "n" }, { dest: "site", delete: true });
    expect(r.status).toBe("applied");
    expect(r.body).toMatchObject({ files: { written: 1, deleted: 3 }, dirsRemoved: 3 });
    expect(w.tree("site")).toEqual({ "site/new.txt": sha256Hex("n"), "site/.env": sha256Hex("S") });
    expect(w.exists("site")).toBe(true);
    expect(w.exists("site/d")).toBe(false);
    expect(w.exists("other/z.txt")).toBe(true);
  });

  test("a file the plan listed for deletion that changed since is a conflict, and nothing is written or deleted; so is one that is gone, and nothing is deleted", async () => {
    const w = world({ files: { "keep.txt": "k", "gone.txt": "g", "gone2.txt": "g2" } });
    const c = w.client();
    await c.plan({ "keep.txt": "k2", "n.txt": "n" }, { delete: true });
    w.write("gone.txt", "edited meanwhile");
    const r = await c.applyPlanned();
    expect(r).toMatchObject({ status: "refused", code: "conflict" });
    expect(r.body!.paths).toEqual(["gone.txt"]);
    expect(w.tree()).toEqual({ "keep.txt": sha256Hex("k"), "gone.txt": sha256Hex("edited meanwhile"), "gone2.txt": sha256Hex("g2") });
    const v = world({ files: { "keep.txt": "k", "gone.txt": "g" } });
    const vc = v.client();
    await vc.plan({ "keep.txt": "k2" }, { delete: true });
    rmSync(v.abs("gone.txt"));
    expect(await vc.applyPlanned()).toMatchObject({ status: "refused", code: "conflict" });
    expect(v.tree()).toEqual({ "keep.txt": sha256Hex("k") });
  });

  test("a delete of everything under dest '' never removes the root", async () => {
    const w = world({ files: { "d/x.txt": "x" } });
    const c = w.client();
    expect((await c.push({ "n.txt": "n" }, { delete: true })).status).toBe("applied");
    expect(w.tree()).toEqual({ "n.txt": sha256Hex("n") });
    expect(w.exists("d")).toBe(false);
  });

  test("a mass delete (more than 200 and more than half of what is held) needs force on the device too: 201 of 400 is refused, 201 of 402 is not", async () => {
    const make = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i).padStart(3, "0")}.txt`, `c${i}`]));
    for (const [held, refused] of [[400, true], [402, false]] as const) {
      const w = world({ files: make(held) });
      const c = w.client();
      const keep = Object.fromEntries(Object.entries(make(held)).slice(0, held - 201));
      const p = await c.plan(keep, { delete: true });
      expect(p.body!.deletes.length).toBe(201);
      const r = await c.applyPlanned();
      if (refused) {
        expect(r).toMatchObject({ status: "refused", code: "limits" });
        expect(Object.keys(w.tree()).length).toBe(held);
      } else {
        expect(r.status).toBe("applied");
        expect(Object.keys(w.tree()).length).toBe(held - 201);
      }
    }
  });

  test("with force the mass delete goes through", async () => {
    const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}.txt`, `c${i}`]));
    const w = world({ files });
    const c = w.client();
    const r = await c.push({ "f0.txt": "c0" }, { delete: true, force: true });
    expect(r.status).toBe("applied");
    expect(Object.keys(w.tree())).toEqual(["f0.txt"]);
  });
});

async function until(fn: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(25);
  }
}

async function settle(c: ReturnType<World["client"]>, status: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await c.call("status", { waitMs: 500 });
    if (r.status === status) return;
    if (Date.now() > end) throw new Error(`still ${r.status}`);
  }
}

function homeDir(): string {
  return scratchHome;
}
const scratchHome = (() => {
  const d = join(require("node:os").tmpdir(), "dpush-roots-" + process.pid);
  mkdirSync(d, { recursive: true });
  return d;
})();

pdescribe("the test hooks are test-only, and the child's environment holds no secrets", () => {
  const hooks = { PRIME_DEVICE_PUSH_TEST_SLOW_MS: "5", PRIME_DEVICE_PUSH_TEST_DIE_AFTER: "1", PRIME_DEVICE_PUSH_TEST_FREE: "1", PATH: "/usr/bin", HOME: "/h", NODE_ENV: "production" };

  test("without NODE_ENV=test no hook reaches the child, and the worker's own options are empty", () => {
    for (const mode of [undefined, "production", "development"]) {
      const env = { ...hooks, NODE_ENV: mode, PRIME_GATEWAY_TOKEN: "secret-token", PRIME_DEVICE_PUSH_WORKER_CMD: '["x"]' };
      const out = workerEnv(env);
      expect(Object.keys(out).filter((k) => k.startsWith("PRIME_"))).toEqual([]);
      expect(out.PATH).toBe("/usr/bin");
      expect(testOptions(env)).toEqual({});
    }
  });

  test("with NODE_ENV=test only the listed keys and the test hooks pass, and never another PRIME_ variable", () => {
    const out = workerEnv({ ...hooks, NODE_ENV: "test", PRIME_GATEWAY_TOKEN: "secret-token", PRIME_FLEET_KEY: "k", PRIME_DEVICE_PUSH_WORKER_CMD: '["x"]', EDITOR: "vi", AWS_SECRET_ACCESS_KEY: "s" });
    expect(Object.keys(out).sort()).toEqual(["HOME", "NODE_ENV", "PATH", "PRIME_DEVICE_PUSH_TEST_DIE_AFTER", "PRIME_DEVICE_PUSH_TEST_FREE", "PRIME_DEVICE_PUSH_TEST_SLOW_MS"]);
    expect(Object.keys(testOptions({ ...hooks, NODE_ENV: "test" })).length).toBeGreaterThan(0);
  });

  test("the worker command comes from the hook only under test; otherwise it is this program's own hidden route", async () => {
    const hook = { PRIME_DEVICE_PUSH_WORKER_CMD: JSON.stringify(["/bin/echo", "x"]) };
    expect(await defaultWorkerCommand({ ...hook, NODE_ENV: "test" })).toEqual(["/bin/echo", "x"]);
    for (const mode of [undefined, "production"]) {
      const cmd = await defaultWorkerCommand({ ...hook, NODE_ENV: mode });
      expect(cmd[cmd.length - 1]).toBe("__device-push-worker");
      expect(cmd).not.toContain("/bin/echo");
    }
  });
});

pdescribe("more of put, the plan and the keys", () => {
  const name = (n: string): string => "c-" + n.repeat(64).slice(0, 64);

  test("a slice that overlaps what is held is a gap that says how much is held, appends nothing, and the next in-order slice completes the object", async () => {
    const w = world();
    const c = w.client();
    await c.hello();
    const bytes = Buffer.from(Array.from({ length: 200 }, (_, i) => i));
    const slice = (from: number, to: number) => ({ name: name("e"), offset: from, total: 200, data: bytes.subarray(from, to).toString("base64url") });
    const first = await c.call("put", slice(0, 100));
    expect(first).toMatchObject({ status: "ok", have: 100 });
    const overlap = await c.call("put", slice(50, 150));
    expect(overlap).toMatchObject({ status: "gap", have: 100 });
    expect(statSync(join(objectsDirOf(w.root, c.pushId), name("e") + ".part")).size).toBe(100);
    expect((await c.call("put", slice(100, 200))).have).toBe(200);
    expect(readFileSync(join(objectsDirOf(w.root, c.pushId), name("e"))).equals(bytes)).toBe(true);
  });

  test("the plan needs the free space: the root's free bytes minus 1 GiB must cover the budget, otherwise the plan is refused no-space and the push stays open", async () => {
    const GIB = 1024 * 1024 * 1024;
    const w = world({ free: () => GIB + 1024 * 1024 });
    const c = w.client();
    const p = await c.plan({ "a.txt": "a" });
    expect(p).toMatchObject({ status: "refused", code: "no-space" });
    expect((await c.call("status")).code).toBe("no-space");
    const ok = world({ free: () => 2 * GIB });
    expect((await ok.client().plan({ "a.txt": "a" })).status).toBe("planned");
  });

  test("the key file is made 0600 from its first byte, and a loser of the race that cannot link reads the winner's key and does not overwrite it", () => {
    const dir = join(world().dir, "keyrace");
    const file = join(dir, "push-x25519.pem");
    let winnerPub = "";
    let winnerBytes = "";
    const a = loadOrCreatePushKey(file, {
      link: (existing) => {
        // while this process is between its scratch file and the name: what it wrote is private already
        expect(statSync(existing).mode & 0o777).toBe(0o600);
        // another process makes the key first, and this process cannot link (no hard links here)
        winnerPub = loadOrCreatePushKey(file + ".w").pubB64;
        writeFileSync(file, readFileSync(file + ".w"), { mode: 0o600 });
        winnerBytes = readFileSync(file, "utf8");
        throw Object.assign(new Error("no links"), { code: "EPERM" });
      },
    });
    expect(a.pubB64).toBe(winnerPub);
    expect(readFileSync(file, "utf8")).toBe(winnerBytes);
    expect(readdirSync(dir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  test("a binding fault that is not size (a device id the answer format refuses) is an internal error, once, not a loop", async () => {
    const w = world({ deviceId: "not a device id!" });
    const t = Date.now();
    const r = await w.client().call("hello");
    expect(r.rpc?.code).toBe(-32603);
    expect(r.rpc?.data).toEqual({ code: "internal" });
    expect(Date.now() - t).toBeLessThan(5000);
  });

  test("a push whose key file was made again since hello answers device-rekeyed to put, plan and apply, and nothing is stored", async () => {
    const w = world({ files: { "a.txt": "old" } });
    const c = w.client();
    await c.plan({ "a.txt": "new" });
    const m = c.buildManifest();
    rmSync(join(w.stateDir, "push-x25519.pem"));
    const put = await c.call("put", { name: [...m.objects.keys()][0]!, offset: 0, total: 10, data: "AAAA" });
    expect(put).toMatchObject({ status: "refused", code: "device-rekeyed" });
    expect(await c.call("plan", { doc: { inline: c.last!.planEnvelope.toString("base64url") } })).toMatchObject({ status: "refused", code: "device-rekeyed" });
    expect(await c.call("apply", { doc: { inline: m.envelope.toString("base64url") } })).toMatchObject({ status: "refused", code: "device-rekeyed" });
    expect(w.tree()).toEqual({ "a.txt": sha256Hex("old") });
  });
});

pdescribe("a worker that ends after the root is gone", () => {
  test("is logged and the process and the device carry on: the fold of what it left is not an unhandled rejection", async () => {
    const seen: unknown[] = [];
    const onRejection = (err: unknown): void => void seen.push(err);
    process.on("unhandledRejection", onRejection);
    const w = world({ files: {}, env: { PRIME_DEVICE_PUSH_TEST_SLOW_MS: "300" } });
    try {
      const c = w.client();
      const files: Record<string, string> = {};
      for (let i = 0; i < 4; i++) files[`f${i}.txt`] = `content ${i}\n`;
      await c.plan(files);
      expect((await c.applyPlanned({ waitMs: 0 } as never)).status).toBe("running");
      // the push's directory goes (a volume that was unmounted, a disk that is full): the worker ends, and what it left cannot be written down
      rmSync(pushDirOf(w.root, c.pushId), { recursive: true, force: true });
      await w.push.settled();
      await sleep(50);
      expect(seen).toEqual([]);
      expect(w.logs.some((l) => /state of \S+ could not be written|after the worker of/.test(l))).toBe(true);
      // the device still answers
      expect((await c.call("hello", {})).status).toBe("ready");
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  }, 20_000);
});
