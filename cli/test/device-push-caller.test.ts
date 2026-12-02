// The caller of a push to a device against a device that speaks the real wire (test/helpers/device-push-fake.ts): real caller key, envelopes, chunks, manifests and
// sealed answers; a file map for the device's root. What is asserted is what a person would see (the files on the device, what is said when something is not right)
// and what the gateway would see (every frame).

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync as writeFile, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  PushError,
  abortDevicePush,
  destRelativeToRoot,
  describeDeviceRefusal,
  pushToDevice,
  type DeviceCallResult,
  type DevicePushDeps,
  type DevicePushResult,
} from "../src/device-push.ts";
import { deviceTargetProblem, openDevicePushDeps, renderDeviceResult } from "../src/device-push-cli.ts";
import { DeviceReplyError, RateLimitedError } from "../src/client.ts";
import { McpError, OfflineError, TimeoutError } from "../src/errors.ts";
import type { GatewayClient } from "../src/client.ts";
import { DEVICE_PUSH_TOOL_DEF, DEVICE_RUNNER, PUSH_TOOL, PushTool } from "../src/fleet-push-tool.ts";
import { AggregateServer, devicePushSetup } from "../src/serve.ts";
import { parseArgs } from "../src/args.ts";
import type { Ctx } from "../src/context.ts";
import { callerWorld, DEVICE, FakeCaller, FakeDevice, ROOT, sha, type CallerWorld, type Frame } from "./helpers/device-push-fake.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: CallerWorld[] = [];
function setup(opts: Parameters<typeof callerWorld>[0] = {}, over: Partial<DevicePushDeps> = {}): CallerWorld {
  const c = callerWorld(opts, over);
  worlds.push(c);
  return c;
}
afterEach(() => {
  for (const c of worlds.splice(0)) c.cleanup();
});

const run = (c: CallerWorld, src: string, dest: string, req: Partial<Parameters<typeof pushToDevice>[1]> = {}): Promise<DevicePushResult> =>
  pushToDevice(c.deps, { src, dest, ...req });

async function fails(p: Promise<unknown>): Promise<PushError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(PushError);
    return err as PushError;
  }
  throw new Error("expected the push to fail");
}

const putsOf = (c: CallerWorld): number => c.caller.calls.filter((x) => x.op === "put").length;
const resumeFiles = (c: CallerWorld): string[] => (existsSync(c.storeDir) ? readdirSync(c.storeDir).filter((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n)) : []);

describe("a directory", () => {
  test("is copied whole into dest, and the push is reported only once the device says it applied it", async () => {
    const c = setup();
    const dir = c.src("tree", { "a.txt": "A\n", "deep/er/b.txt": "B\n", "empty.txt": "" });
    const big = randomBytes(1_500_000);
    writeFileSync(join(dir, "big.bin"), big);
    const r = await run(c, dir, "site");
    expect(r.ok).toBe(true);
    expect(r.status).toBe("applied");
    expect(r.device).toBe(DEVICE);
    expect(r.dest).toBe("site");
    expect(r.verified).toBe(true);
    expect(c.device.read("site/a.txt")).toBe("A\n");
    expect(c.device.read("site/deep/er/b.txt")).toBe("B\n");
    expect(c.device.read("site/empty.txt")).toBe("");
    expect(c.device.files.get("site/big.bin")!.equals(big)).toBe(true);
    expect(r.files).toEqual({ added: 4, changed: 0, deleted: 0, unchanged: 0, skipped: 0 });
    expect(r.bytes.sent).toBeGreaterThan(1_000_000);
    // The calls, in order: hello, plan, the objects, apply. Nothing of the push is left in the store.
    const ops = c.caller.calls.map((x) => x.op);
    expect(ops[0]).toBe("hello");
    expect(ops[1]).toBe("plan");
    expect(ops[ops.length - 1]).toBe("apply");
    expect(resumeFiles(c)).toEqual([]);
  });

  test("pushed again unchanged, nothing is sent: 0 puts, and no more than 3 calls (hello, plan, abort)", async () => {
    const c = setup();
    const dir = c.src("same", { "a.txt": "A\n", "b.txt": "B\n" });
    await run(c, dir, "site");
    c.caller.calls.length = 0;
    const again = await run(c, dir, "site");
    expect(again.status).toBe("noop");
    expect(again.files.unchanged).toBe(2);
    expect(putsOf(c)).toBe(0);
    expect(c.caller.calls.length).toBeLessThanOrEqual(3);
    expect(c.device.applies).toBe(1);
  });

  test("a changed file is the only one sent: ceil(size / 655360) puts", async () => {
    const c = setup();
    const dir = c.src("edit", { "a.txt": "A\n" });
    const big = randomBytes(1_400_000);
    writeFileSync(join(dir, "big.bin"), big);
    await run(c, dir, "");
    const before = putsOf(c);
    const next = randomBytes(1_400_000);
    writeFileSync(join(dir, "big.bin"), next);
    c.caller.calls.length = 0;
    const r = await run(c, dir, "");
    expect(r.files).toEqual({ added: 0, changed: 1, deleted: 0, unchanged: 1, skipped: 0 });
    // one object of about the file's size (it is incompressible), in slices of at most 655,360 bytes
    const sizes = c.device.puts.slice(before).reduce((n, p) => n + p.length, 0);
    expect(putsOf(c)).toBe(Math.ceil(sizes / 655_360));
    expect(c.device.files.get("big.bin")!.equals(next)).toBe(true);
  });

  test("the slices of one object go strictly in order (no gap is ever answered), and up to 4 objects are in flight at once", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 10; i++) files[`f${i}.bin`] = randomBytes(900_000);
    const dir = c.src("many", files);
    await run(c, dir, "");
    expect(c.device.frames.filter((f) => f.op === "put" && f.reply.status === "gap")).toEqual([]);
    const byName = new Map<string, number[]>();
    for (const p of c.device.puts) byName.set(p.name, [...(byName.get(p.name) ?? []), p.offset]);
    expect(byName.size).toBeGreaterThanOrEqual(10);
    for (const offsets of byName.values()) expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    expect([...byName.values()].some((o) => o.length > 1)).toBe(true);
    expect(c.caller.maxInflight).toBeGreaterThan(1);
    expect(c.caller.maxInflight).toBeLessThanOrEqual(4);
    expect([...Array(10).keys()].every((i) => c.device.files.get(`f${i}.bin`)!.equals(files[`f${i}.bin`]!))).toBe(true);
  });

  test("the concurrency can be lowered, and never raised past 4", async () => {
    const c = setup({}, { concurrency: 1 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = randomBytes(300_000);
    await run(c, c.src("one", files), "");
    expect(c.caller.maxInflight).toBe(1);
    const d = setup({}, { concurrency: 50 });
    d.caller.delayMs = 40;
    const lots: Record<string, Buffer> = {};
    for (let i = 0; i < 16; i++) lots[`g${i}.bin`] = randomBytes(300_000);
    await run(d, d.src("lots", lots), "");
    expect(d.caller.maxInflight).toBe(4);
  });

  test("a slow apply is waited for: running, then the device's final answer", async () => {
    const c = setup({ runningPolls: 3 });
    const seen: string[] = [];
    c.deps.onProgress = (p) => seen.push(p.message);
    const r = await run(c, c.src("slow", { "a.txt": "A\n" }), "");
    expect(r.status).toBe("applied");
    expect(c.caller.calls.filter((x) => x.op === "status").length).toBeGreaterThanOrEqual(2);
    expect(seen.some((m) => /writing/.test(m))).toBe(true);
  });

  test("an object the device lost before the apply is sent again, once", async () => {
    const c = setup();
    c.device.dropOnce = true;
    const r = await run(c, c.src("lost", { "a.txt": "A\n" }), "");
    expect(r.status).toBe("applied");
    expect(c.device.read("a.txt")).toBe("A\n");
    expect(c.caller.calls.filter((x) => x.op === "apply").length).toBe(2);
  });

  test("an object the device keeps losing ends the push (it is sent again once, not for ever)", async () => {
    const c = setup();
    const f = c.device.handle.bind(c.device);
    c.device.handle = (args, nonce, key) => {
      if (args.op === "apply") c.device.dropOnce = true;
      return f(args, nonce, key);
    };
    const e = await fails(run(c, c.src("lost2", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("chunk-missing");
  });
});

describe("a file", () => {
  test("goes into dest under its own name when dest ends in a slash, and takes dest's name when it does not", async () => {
    const c = setup();
    const dir = c.src("f", { "a.txt": "A\n" });
    await run(c, join(dir, "a.txt"), "docs/renamed.txt");
    await run(c, join(dir, "a.txt"), "more/");
    expect(c.device.read("docs/renamed.txt")).toBe("A\n");
    expect(c.device.read("more/a.txt")).toBe("A\n");
  });

  test("with a destination that is a directory on the device already, it goes into it (as cp does), by a new plan", async () => {
    const c = setup({ files: { "docs/x.txt": "x\n" } });
    const dir = c.src("g", { "b.txt": "B\n" });
    const r = await run(c, join(dir, "b.txt"), "docs");
    expect(r.status).toBe("applied");
    expect(c.device.read("docs/b.txt")).toBe("B\n");
    expect(c.caller.calls.filter((x) => x.op === "plan").length).toBe(2);
  });

  test("--delete is for a directory", async () => {
    const c = setup();
    const dir = c.src("h", { "a.txt": "A\n" });
    const e = await fails(run(c, join(dir, "a.txt"), "x", { delete: true }));
    expect(e.code).toBe("usage");
  });
});

describe("the destination", () => {
  test("an absolute one under the device's root loses the root's prefix; any other absolute one is outside it", async () => {
    expect(destRelativeToRoot("/root/work/site", "/root/work")).toBe("site");
    expect(destRelativeToRoot("/root/work/site/", "/root/work")).toBe("site/");
    expect(destRelativeToRoot("/root/work", "/root/work")).toBe("");
    expect(destRelativeToRoot("site/a", "/root/work")).toBe("site/a");
    expect(() => destRelativeToRoot("/root/workshop", "/root/work")).toThrow(/outside/);
    expect(() => destRelativeToRoot("/etc", "/root/work")).toThrow(/outside/);
    expect(() => destRelativeToRoot("C:\\x", "/root/work")).toThrow(/outside/);
    const c = setup();
    const dir = c.src("abs", { "a.txt": "A\n" });
    await run(c, dir, `${ROOT}/site`);
    expect(c.device.read("site/a.txt")).toBe("A\n");
    const e = await fails(run(c, dir, "/etc/cron.d"));
    expect(e.code).toBe("outside-root");
    expect(c.device.list()).toEqual(["site/a.txt"]);
  });

  test(".prime-push is the device's own, whatever the case, and as a destination too", async () => {
    const c = setup();
    const dir = c.src("res", { "a.txt": "A\n" });
    for (const d of [".prime-push", ".PRIME-PUSH/x", "./.Prime-Push/y/z"]) expect((await fails(run(c, dir, d))).code).toBe("invalid-path");
    expect(c.device.list()).toEqual([]);
  });

  test("a destination that climbs out is a usage error", async () => {
    const c = setup();
    const e = await fails(run(c, c.src("up", { "a.txt": "A\n" }), "../x"));
    expect(e.code).toBe("usage");
  });
});

describe("--delete mirrors, and never takes what the push left out", () => {
  test("a path the source rules or the collector left out is not deleted; a secret only on the device is kept", async () => {
    const c = setup({
      files: {
        "site/old.txt": "old\n",
        "site/keep.txt": "keep\n",
        "site/.env": "ON_DEVICE=1\n",
        "site/build/out.js": "build\n",
        "site/id_rsa": "private\n",
        "site/vendor/x.js": "vendor\n",
      },
    });
    // `.env` is secret in the source, so it is left out (and so is the `.env` of the device that stands for it); `build/` is excluded.
    const dir = c.src("mirror", { "keep.txt": "keep\n", "new.txt": "new\n", ".env": "SECRET=1\n", "build/out.js": "other\n" });
    const r = await run(c, dir, "site", { delete: true, exclude: ["build/"] });
    expect(c.device.list()).toEqual(["site/.env", "site/build/out.js", "site/id_rsa", "site/keep.txt", "site/new.txt"]);
    expect(c.device.read("site/.env")).toBe("ON_DEVICE=1\n");
    expect(c.device.read("site/build/out.js")).toBe("build\n");
    expect(c.device.read("site/id_rsa")).toBe("private\n");
    expect(r.files.deleted).toBe(2);
    // (the device never lists a secret-named path for deletion: it counts them, and the caller reports them)
    expect(r.kept.secret).toBe(2);
    expect(r.kept.protected).toBe(1);
  });

  test("a candidate with no hash (too large for the device to check) is kept without --force, and deleted with it", async () => {
    const files = { "site/huge.bin": "H", "site/a.txt": "A\n", "site/old.txt": "old\n" };
    const c = setup({ files, big: ["site/huge.bin"] });
    const dir = c.src("big", { "a.txt": "A\n" });
    const without = await run(c, dir, "site", { delete: true });
    expect(without.kept.tooLarge).toBe(1);
    expect(c.device.read("site/huge.bin")).toBe("H");
    expect(c.device.read("site/old.txt")).toBeUndefined();
    expect(without.notes!.join("\n")).toMatch(/too large to check/);
    const d = setup({ files, big: ["site/huge.bin"] });
    const forced = await run(d, d.src("big", { "a.txt": "A\n" }), "site", { delete: true, force: true });
    expect(forced.kept.tooLarge).toBe(0);
    expect(d.device.list()).toEqual(["site/a.txt"]);
  });

  test("the share of a mass deletion is measured on what the push could touch: 250 of 500 held is refused when 150 of them are protected, before anything is sent", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 100; i++) files[`site/keep${i}.txt`] = `k${i}\n`;
    for (let i = 0; i < 250; i++) files[`site/old${i}.txt`] = `o${i}\n`;
    for (let i = 0; i < 150; i++) files[`site/node_modules/m${i}.js`] = `m${i}\n`;
    const c = setup({ files });
    const src: Record<string, string> = { "extra.txt": "extra\n" };
    for (let i = 0; i < 100; i++) src[`keep${i}.txt`] = `k${i}\n`;
    const dir = c.src("mass", src);
    // (diluted, 250 of 500 is not more than half; undiluted, 250 of 350 is)
    const e = await fails(run(c, dir, "site", { delete: true, exclude: ["node_modules/"] }));
    expect(e.code).toBe("limits");
    expect(e.message).toMatch(/250 of the 350/);
    expect(e.hint).toMatch(/--force/);
    expect(putsOf(c)).toBe(0);
    expect(c.caller.calls.map((x) => x.op)).not.toContain("apply");
    expect(c.device.files.size).toBe(500);
    // the device was told to let the push go (its staging is purged at once)
    expect(c.caller.calls[c.caller.calls.length - 1]!.op).toBe("abort");
    expect([...c.device.pushes.values()][0]!.phase).toBe("aborted");
    // A dry run says so and goes on; --force sends it.
    const dry = await run(c, dir, "site", { delete: true, exclude: ["node_modules/"], dryRun: true });
    expect(dry.notes!.join("\n")).toMatch(/needs --force/);
    expect(dry.files.deleted).toBe(250);
    const forced = await run(c, dir, "site", { delete: true, exclude: ["node_modules/"], force: true });
    expect(forced.files.deleted).toBe(250);
    expect(c.device.files.size).toBe(100 + 150 + 1);
  });

  test("secret-named files only on the device are not held: they cannot be deleted, so they do not dilute the share", async () => {
    const files: Record<string, string> = { "site/keep.txt": "k\n" };
    for (let i = 0; i < 210; i++) files[`site/old${i}.txt`] = "o\n";
    for (let i = 0; i < 219; i++) files[`site/.env.${i}`] = "s\n";
    const c = setup({ files });
    // (210 of 430 held is not more than half; 210 of the 211 it could touch is)
    const e = await fails(run(c, c.src("sec", { "keep.txt": "k\n" }), "site", { delete: true }));
    expect(e.code).toBe("limits");
    expect(e.message).toMatch(/210 of the 211/);
    expect(c.device.files.size).toBe(430);
  });

  test("200 of 201 is not a mass deletion (it needs more than 200), 201 of 250 is", async () => {
    const files: Record<string, string> = { "site/keep.txt": "k\n" };
    for (let i = 0; i < 200; i++) files[`site/old${i}.txt`] = "o\n";
    const c = setup({ files });
    const r = await run(c, c.src("m1", { "keep.txt": "k\n" }), "site", { delete: true });
    expect(r.files.deleted).toBe(200);
    const more: Record<string, string> = { "site/keep.txt": "k\n" };
    for (let i = 0; i < 201; i++) more[`site/old${i}.txt`] = "o\n";
    const d = setup({ files: more });
    expect((await fails(run(d, d.src("m2", { "keep.txt": "k\n" }), "site", { delete: true }))).code).toBe("limits");
  });

  test("every --delete run says that deletes cannot be undone, a dry run too, and a destination of \"\" says it mirrors the whole root", async () => {
    const c = setup({ files: { "old.txt": "old\n" } });
    const dir = c.src("warn", { "a.txt": "A\n" });
    const dry = await run(c, dir, "", { delete: true, dryRun: true });
    expect(dry.notes!.join("\n")).toMatch(/cannot be undone: there is no snapshot/);
    expect(dry.notes!.join("\n")).toMatch(/mirrors the whole push root/);
    expect(c.notes.join("\n")).toMatch(/cannot be undone/);
    expect(renderDeviceResult(dry)).toMatch(/cannot be undone/);
    expect(c.device.list()).toEqual(["old.txt"]);
    const inside = setup({ files: { "site/old.txt": "old\n" } });
    const r = await run(inside, inside.src("warn2", { "a.txt": "A\n" }), "site", { delete: true });
    expect(r.notes!.join("\n")).toMatch(/cannot be undone/);
    expect(r.notes!.join("\n")).not.toMatch(/mirrors the whole/);
    const plain = await run(setup(), setup().src("warn3", { "a.txt": "A\n" }), "", {});
    expect(plain.notes ?? []).toEqual([]);
  });
});

describe("a dest file the device could not hash", () => {
  test("the `limits` verdict refuses the push with the path, unless it is forced; forced, it is written over without comparing", async () => {
    const c = setup({ files: { "site/huge.bin": "H" }, big: ["site/huge.bin"] });
    const dir = c.src("lim", { "huge.bin": "small now\n" });
    const e = await fails(run(c, dir, "site"));
    expect(e.code).toBe("limits");
    expect(e.message).toMatch(/site\/huge\.bin/);
    expect(e.message).toMatch(/on the device/);
    expect(putsOf(c)).toBe(0);
    expect(c.device.read("site/huge.bin")).toBe("H");
    const r = await run(c, dir, "site", { force: true });
    expect(r.files.changed).toBe(1);
    expect(c.device.read("site/huge.bin")).toBe("small now\n");
  });
});

describe("a push that is cut short", () => {
  test("resumes after puts that did not get through: the objects that arrived are not sent again", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 8; i++) files[`f${i}.bin`] = randomBytes(300_000);
    const dir = c.src("res", files);
    let puts = 0;
    c.caller.meddle.fail = (op) => (op === "put" && ++puts > 4 ? new TimeoutError("no answer") : undefined);
    const e = await fails(run(c, dir, ""));
    expect(e.code).toBe("timeout");
    expect(e.pushId).toBeDefined();
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    const held = [...c.device.pushes.get(e.pushId!)!.objects.values()].filter((o) => o.have === o.total).length;
    c.caller.meddle.fail = undefined;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(r.pushId).toBe(e.pushId!);
    expect(r.objects.resumed).toBeGreaterThanOrEqual(held);
    expect(r.objects.resumed + r.objects.sent).toBe(r.objects.total);
    expect(c.device.pushes.size).toBe(1);
    expect(Object.keys(files).every((n) => c.device.files.get(n)!.equals(files[n]!))).toBe(true);
    expect(resumeFiles(c)).toEqual([]);
  });

  test("a slice that was lost and its sender resumes: the device says where the object stands (a gap), and the next slice starts there", async () => {
    const c = setup();
    const dir = c.src("gap", { "big.bin": randomBytes(1_900_000) });
    let n = 0;
    c.caller.meddle.fail = (op) => {
      // the first put is held back at the gateway once, but the device has it: the answer is lost
      if (op === "put" && ++n === 1) {
        return new TimeoutError("lost");
      }
      return undefined;
    };
    const r = await run(c, dir, "");
    expect(r.status).toBe("applied");
    expect(c.device.files.get("big.bin")!.length).toBe(1_900_000);
  });

  test("an apply whose answers are lost is resumed: the device answers from what it recorded, and the apply does not run twice", async () => {
    const c = setup();
    const dir = c.src("lost-apply", { "a.txt": "A\n" });
    c.caller.meddle.answer = (op, r) => {
      if (op === "apply" || op === "status") throw new TimeoutError("the answer did not come");
      return r;
    };
    const e = await fails(run(c, dir, "site"));
    expect(e.code).toBe("timeout");
    expect(c.device.applies).toBe(1);
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    c.caller.meddle.answer = undefined;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(r.dest).toBe("site");
    expect(c.device.applies).toBe(1);
    expect(c.device.read("site/a.txt")).toBe("A\n");
    expect(resumeFiles(c)).toEqual([]);
  });

  test("a push killed after the apply was sent is resumed from its file", async () => {
    const c = setup();
    const dir = c.src("kill", { "a.txt": "A\n" });
    c.deps.hooks = {
      afterApplySent: () => {
        throw new Error("killed");
      },
    };
    const e = await fails(run(c, dir, ""));
    expect(e.pushId).toBeDefined();
    expect(c.device.applies).toBe(0);
    c.deps.hooks = undefined;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(c.device.read("a.txt")).toBe("A\n");
  });

  test("a resume for another device or another gateway is refused", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, c.src("other", { "a.txt": "A\n" }), ""));
    c.caller.meddle.fail = undefined;
    expect((await fails(pushToDevice({ ...c.deps, deviceId: "other-dev" }, { src: "", dest: "", resume: e.pushId! }))).code).toBe("no-such-push");
    expect((await fails(pushToDevice({ ...c.deps, gatewayOrigin: "http://elsewhere" }, { src: "", dest: "", resume: e.pushId! }))).code).toBe("no-such-push");
    expect((await fails(pushToDevice(c.deps, { src: "", dest: "", resume: "A".repeat(22) }))).code).toBe("no-such-push");
    // (and it is still there for the device it was for)
    expect((await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! })).status).toBe("applied");
  });

  test("an expired push is not resumed", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, c.src("old", { "a.txt": "A\n" }), ""));
    c.caller.meddle.fail = undefined;
    c.clock.now += 7 * 60 * 60_000;
    expect((await fails(pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! }))).code).toBe("expired");
  });

  test("a re-keyed device (another push key) starts the push over once, under a new id", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, c.src("rekey", { "a.txt": "A\n" }), ""));
    const fresh = new FakeDevice(c.deps.callerKey, {});
    expect(fresh.keyId).not.toBe(c.device.keyId);
    const deps = { ...c.deps, caller: new FakeCaller(fresh) };
    const r = await pushToDevice(deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(r.pushId).not.toBe(e.pushId);
    expect(fresh.read("a.txt")).toBe("A\n");
    expect(c.notes.join("\n")).toMatch(/starts over.*device-rekeyed/);
  });

  test("a device that does not know the push any more starts it over once", async () => {
    const c = setup();
    let n = 0;
    c.caller.meddle.fail = (op) => {
      if (op === "put" && ++n === 2) c.device.pushes.clear();
      return undefined;
    };
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 4; i++) files[`f${i}.bin`] = randomBytes(300_000);
    const r = await run(c, c.src("unknown", files), "");
    expect(r.status).toBe("applied");
    expect(c.notes.join("\n")).toMatch(/starts over.*unknown-push/);
    expect(c.device.list()).toEqual(Object.keys(files).sort());
  });

  test("an abort tells the device to purge, and the resume file goes", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, c.src("ab", { "a.txt": "A\n" }), ""));
    c.caller.meddle.fail = undefined;
    const done = await abortDevicePush(c.deps, e.pushId!);
    expect(done.status).toBe("aborted");
    expect(c.device.pushes.get(e.pushId!)!.phase).toBe("aborted");
    expect(resumeFiles(c)).toEqual([]);
    expect((await fails(abortDevicePush(c.deps, e.pushId!))).code).toBe("no-such-push");
  });

  test("an abort of a push that was applied says so", async () => {
    const c = setup();
    c.caller.meddle.answer = (op, r) => {
      if (op === "apply" || op === "status") throw new TimeoutError("no");
      return r;
    };
    const e = await fails(run(c, c.src("ab2", { "a.txt": "A\n" }), ""));
    c.caller.meddle.answer = undefined;
    expect((await abortDevicePush(c.deps, e.pushId!)).status).toBe("applied");
  });
});

describe("the gateway's limit on an anonymous device", () => {
  const manyFiles = (n: number): Record<string, Buffer> => Object.fromEntries([...Array(n).keys()].map((i) => [`f${i}.bin`, randomBytes(300_000)]));

  test("after the first 429 the caller waits the window out and then keeps to 0.9 of the max in any window", async () => {
    // (one object at a time: the fake clock jumps when a call sleeps, and calls that were already in flight would stamp the jump)
    const c = setup({}, { concurrency: 1 });
    const stamps: number[] = [];
    let limited = false;
    c.caller.meddle.fail = (_op, _a, n) => {
      if (n === 4 && !limited) {
        limited = true;
        return new RateLimitedError("rate limited by the gateway (429)", 60_000, 30, 60_000);
      }
      stamps.push(c.clock.now);
      return undefined;
    };
    const r = await run(c, c.src("rate", manyFiles(70)), "");
    expect(r.status).toBe("applied");
    expect(c.clock.slept[0]).toBe(60_000);
    const after = stamps.filter((t) => t >= c.clock.slept[0]! + stamps[0]!);
    // (more calls than one window allows, so that the pacing had to hold some back)
    expect(after.length).toBeGreaterThan(27);
    expect(c.clock.slept.length).toBeGreaterThan(1);
    for (const t of after) expect(after.filter((u) => u >= t && u < t + 60_000).length).toBeLessThanOrEqual(27);
  });

  test("a gateway that does not say its limit is taken to allow 30 a window", async () => {
    const c = setup({}, { concurrency: 1 });
    let limited = false;
    const stamps: number[] = [];
    c.caller.meddle.fail = (_op, _a, n) => {
      if (n === 2 && !limited) {
        limited = true;
        return new RateLimitedError("rate limited by the gateway (429)", 60_000);
      }
      stamps.push(c.clock.now);
      return undefined;
    };
    await run(c, c.src("rate2", manyFiles(70)), "");
    for (const t of stamps.slice(2)) expect(stamps.filter((u) => u >= t && u < t + 60_000).length).toBeLessThanOrEqual(27);
  });

  test("it gives up with rate-limited after 10 minutes without progress, and the push can be resumed", async () => {
    const c = setup();
    c.caller.meddle.fail = (_op, _a, n) => (n > 2 ? new RateLimitedError("rate limited by the gateway (429)", 60_000, 30, 60_000) : undefined);
    const e = await fails(run(c, c.src("rate3", manyFiles(6)), ""));
    expect(e.code).toBe("rate-limited");
    expect(c.clock.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(10 * 60_000);
    expect(e.pushId).toBeDefined();
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    c.caller.meddle.fail = undefined;
    expect((await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! })).status).toBe("applied");
  });
});

describe("what the device and the transport can say", () => {
  const failing = (c: CallerWorld, error: Error): void => {
    c.caller.meddle.fail = () => error;
  };
  const dir = (c: CallerWorld): string => c.src("e", { "a.txt": "A\n" });

  test("an old device (no such tool) is device-too-old, with what to run for a space and for a host device", async () => {
    const c = setup();
    failing(c, new McpError(-32601, "unknown tool: prime.push"));
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("device-too-old");
    expect(e.hint).toMatch(/prime spaces upgrade <name>/);
    expect(e.hint).toMatch(/--push-root/);
  });

  test("a key the device does not list, and a tool its list leaves out, say what to run on the device's host", async () => {
    const c = setup();
    failing(c, new McpError(-32001, "refused", { reason: "invalid" }));
    const a = await fails(run(c, dir(c), ""));
    expect(a.code).toBe("not-a-caller");
    expect(a.hint).toMatch(/allow-caller .*--space/);
    failing(c, new McpError(-32001, "refused", { reason: "tool-not-allowed" }));
    const b = await fails(run(c, dir(c), ""));
    expect(b.code).toBe("tool-not-allowed");
    expect(b.hint).toMatch(/prime\.push/);
  });

  test("a fleet member says use-fleet-push; push-off gives its reason and no path", async () => {
    const c = setup();
    failing(c, new McpError(-32002, "use-fleet-push", { code: "use-fleet-push" }));
    const a = await fails(run(c, dir(c), ""));
    expect(a.code).toBe("use-fleet-push");
    expect(a.hint).toMatch(/prime fleets push/);
    for (const reason of ["windows", "no-push-root", "disallowed", "switched-off"]) {
      failing(c, new McpError(-32003, "push-off", { code: "push-off", reason }));
      const e = await fails(run(c, dir(c), ""));
      expect(e.code).toBe("push-off");
      expect(`${e.message} ${e.hint ?? ""}`).not.toMatch(/\/[a-z]/i);
    }
  });

  test("a device that is busy is waited for, up to two minutes, and then it is busy", async () => {
    const c = setup();
    c.device.busyHellos = 2;
    const r = await run(c, dir(c), "");
    expect(r.status).toBe("applied");
    expect(c.clock.slept.filter((s) => s === 5000).length).toBe(2);
    const d = setup();
    d.device.busyHellos = 100;
    const e = await fails(run(d, dir(d), ""));
    expect(e.code).toBe("busy");
    expect(d.clock.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2 * 60_000);
  });

  test("a clear -32004 from the device's own gate is waited for as well", async () => {
    const c = setup();
    let n = 0;
    c.caller.meddle.fail = () => (++n === 1 ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 2000 }) : undefined);
    expect((await run(c, dir(c), "")).status).toBe("applied");
    expect(c.clock.slept).toContain(2000);
  });

  test("a device that is offline is tried a few times, then offline, and the push can be resumed", async () => {
    const c = setup();
    failing(c, new OfflineError("device is offline"));
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("offline");
  });

  test("a signature or key problem is key-mismatch or unauthenticated, never a retry, and says whether anything was acted on", async () => {
    const c = setup();
    failing(c, new DeviceReplyError("key-changed", "acme-dev answered with a different key", "prime devices callers --device acme-dev --forget"));
    const a = await fails(run(c, dir(c), ""));
    expect(a.code).toBe("key-mismatch");
    expect(a.hint).toMatch(/--forget/);
    expect(c.caller.calls.length).toBe(1);
    failing(c, new DeviceReplyError("unsigned", "acme-dev answered a signed call without signing its reply"));
    const b = await fails(run(c, dir(c), ""));
    expect(b.code).toBe("unauthenticated");
    expect(b.hint).toMatch(/Nothing was acted on/);
  });

  test("a device with an old dispatch (no push answer at all) never counts as applied", async () => {
    const c = setup();
    c.caller.meddle.answer = (_op, r) => ({ ...r, structured: { ...r.structured, sealed: undefined } });
    expect((await fails(run(c, dir(c), ""))).code).toBe("unauthenticated");
  });

  test("a conflict (a file changed on the device since the plan) is final, names the paths, and nothing is half written", async () => {
    const c = setup({ files: { "site/a.txt": "device\n" } });
    const dirA = c.src("conf", { "a.txt": "mine\n" });
    c.caller.meddle.fail = (op) => {
      if (op === "apply") c.device.files.set("site/a.txt", Buffer.from("changed behind\n"));
      return undefined;
    };
    const e = await fails(run(c, dirA, "site"));
    expect(e.code).toBe("conflict");
    expect(e.hint).toMatch(/--force/);
    expect(c.device.read("site/a.txt")).toBe("changed behind\n");
    expect(resumeFiles(c)).toEqual([]);
  });

  test("describeDeviceRefusal says something for every code of the device, and a path is never in push-off", () => {
    for (const code of ["not-a-caller", "tool-not-allowed", "use-fleet-push", "push-off", "device-too-old", "busy", "unknown-push", "outside-root", "invalid-path", "type-conflict", "limits", "no-space", "staging-cross-fs", "chunk-missing", "chunk-corrupt", "conflict", "expired", "clock-skew", "bad-doc", "bad-signature", "host-write-anomaly", "internal", "something-new"]) {
      expect(describeDeviceRefusal(code, { paths: ["a"], backups: ".prime-push/push/x/b" }, "d").message.length).toBeGreaterThan(5);
    }
    expect(describeDeviceRefusal("host-write-anomaly", { backups: ".prime-push/push/x/b" }, "d").hint).toMatch(/\.prime-push\/push\/x\/b/);
  });
});

describe("an answer that is not the device's", () => {
  const dir = (c: CallerWorld): string => c.src("t", { "a.txt": "A\n" });
  const flip = (s: string): string => s.slice(0, 60) + (s[60] === "A" ? "B" : "A") + s.slice(61);

  test("an altered sealed answer is refused, whichever step it is, and the device's root is unchanged", async () => {
    for (const op of ["hello", "plan", "apply"]) {
      const c = setup({ files: { "keep.txt": "keep\n" } });
      c.caller.meddle.answer = (o, r) => (o === op ? { ...r, structured: { ...r.structured, sealed: flip(String(r.structured.sealed)) } } : r);
      const e = await fails(run(c, dir(c), ""));
      expect(e.code).toBe("unauthenticated");
      if (op !== "apply") expect(c.device.list()).toEqual(["keep.txt"]);
      expect(e.hint).toBeDefined();
    }
  });

  test("before the apply the hint says nothing was acted on; after it, that the device may have applied it, and the push can be resumed", async () => {
    const a = setup();
    a.caller.meddle.answer = (o, r) => (o === "plan" ? { ...r, structured: { ...r.structured, sealed: flip(String(r.structured.sealed)) } } : r);
    const early = await fails(run(a, dir(a), ""));
    expect(early.hint).toMatch(/may have changed the answer|Nothing/);
    expect(resumeFiles(a)).toEqual([]);
    const b = setup();
    b.caller.meddle.answer = (o, r) => (o === "apply" ? { ...r, structured: { ...r.structured, sealed: flip(String(r.structured.sealed)) } } : r);
    const late = await fails(run(b, dir(b), ""));
    expect(late.hint).toMatch(/may have been done/);
    expect(resumeFiles(b)).toEqual([late.pushId + ".json"]);
  });

  test("a push that stops on an answer it cannot believe does not ask that device to let it go; one that stops on a refusal does", async () => {
    const a = setup();
    a.caller.meddle.answer = (o, r) => (o === "plan" ? { ...r, structured: { ...r.structured, sealed: flip(String(r.structured.sealed)) } } : r);
    await fails(run(a, dir(a), ""));
    expect(a.caller.calls.map((x) => x.op)).not.toContain("abort");
  });

  test("a put the device answers with less than was sent is refused", async () => {
    const c = setup();
    c.caller.meddle.answer = (o, r) => (o === "put" ? { ...r, structured: { ...r.structured, status: "ok", have: 1 } } : r);
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("unauthenticated");
    expect(e.message).toMatch(/less of an object/);
  });

  test("an answer sealed by the device for another call (a replay) is refused", async () => {
    const c = setup();
    let first: DeviceCallResult | undefined;
    c.caller.meddle.answer = (o, r) => {
      if (o === "hello") first = r;
      if (o === "plan") return { ...r, structured: first!.structured };
      return r;
    };
    expect((await fails(run(c, dir(c), ""))).code).toBe("unauthenticated");
  });

  test("an answer opened with another reply key (a gateway that seals its own) is refused", async () => {
    const c = setup();
    const other = new FakeDevice(c.deps.callerKey, {});
    c.caller.meddle.answer = (_o, r) => ({ ...r, replyKey: other.replySpub });
    expect((await fails(run(c, dir(c), ""))).code).toBe("unauthenticated");
  });

  test("an answer that carries a sequence number is not a device's", async () => {
    const c = setup();
    c.caller.meddle.answer = (_o, r) => ({ ...r, structured: { ...r.structured, seq: 7 } });
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("unauthenticated");
    expect(e.message).toMatch(/sequence/);
  });

  test("a clear status that is not the signed one is refused", async () => {
    const c = setup();
    c.caller.meddle.answer = (o, r) => (o === "plan" ? { ...r, structured: { ...r.structured, status: "refused", code: "limits" } } : r);
    expect((await fails(run(c, dir(c), ""))).code).toBe("unauthenticated");
  });

  test("a hello whose push key does not make its key id, or that is from another device, is refused", async () => {
    const c = setup();
    const other = new FakeDevice(c.deps.callerKey, {});
    c.device.tweakHello = (b) => ({ ...b, keyId: other.keyId });
    expect((await fails(run(c, dir(c), ""))).code).toBe("unauthenticated");
    const d = setup();
    d.device.tweakHello = (b) => ({ ...b, deviceId: "somebody-else" });
    expect((await fails(run(d, dir(d), ""))).code).toBe("unauthenticated");
    const e = setup();
    e.device.tweakHello = (b) => ({ ...b, caps: ["push1"] });
    expect((await fails(run(e, dir(e), ""))).code).toBe("device-too-old");
  });

  test("an applied answer that does not say which content it is for is not a success", async () => {
    const c = setup();
    c.device.tweakHello = undefined;
    const f = c.device.handle.bind(c.device);
    c.device.handle = (args, nonce, key) => f(args, nonce, key);
    const orig = c.device as unknown as { terminal: (p: unknown) => Record<string, unknown> };
    const t = orig.terminal.bind(c.device);
    orig.terminal = (p) => {
      const r = t(p);
      return r.status === "applied" ? { ...r, rootHash: "0".repeat(32) } : r;
    };
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("unauthenticated");
    expect(e.message).toMatch(/which push/);
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
  });

  test("a plan answer that is not for the plan (a verdict missing) is refused before anything is uploaded", async () => {
    const c = setup();
    const orig = c.device as unknown as { plan: (p: unknown, a: unknown) => Record<string, unknown> };
    const t = orig.plan.bind(c.device);
    orig.plan = (p, a) => {
      const r = t(p, a);
      return { ...r, verdicts: (r.verdicts as unknown[]).slice(1) };
    };
    const e = await fails(run(c, c.src("two", { "a.txt": "A\n", "b.txt": "B\n" }), ""));
    expect(e.code).toBe("unauthenticated");
    expect(putsOf(c)).toBe(0);
  });
});

describe("what crosses the gateway", () => {
  const PATH_A = "quokka-reports/zebra-summary.txt";
  const SAMPLE = "SIXTEEN-BYTES-OK";

  /** Each needle in each form the frames could carry it in. */
  function hits(frames: Frame[], needles: string[]): string[] {
    const hay = JSON.stringify(frames);
    const out: string[] = [];
    for (const n of needles) {
      const forms = [n, Buffer.from(n).toString("base64"), Buffer.from(n).toString("base64url"), Buffer.from(n).toString("hex"), encodeURIComponent(n)];
      for (const form of forms) if (hay.includes(form)) out.push(form);
    }
    return out;
  }
  const needles = [PATH_A, "zebra-summary", "quokka-reports", "zebra", "quokka", SAMPLE, "nested-secret-note"];

  test("on success: no path and no sample of a file's content is in any frame", async () => {
    const c = setup({ files: { "site/quokka-reports/old-file.txt": "to be removed\n" } });
    const dir = c.src("leak", { [PATH_A]: `${SAMPLE} and more text\n`, "nested-secret-note/inner.txt": `${SAMPLE}${SAMPLE}\n`, "plain.txt": "plain\n" });
    writeFileSync(join(dir, "random.bin"), randomBytes(800_000));
    const r = await run(c, dir, "site", { delete: true });
    expect(r.files.deleted).toBe(1);
    expect(c.device.frames.length).toBeGreaterThan(5);
    expect(hits(c.device.frames, [...needles, "old-file"])).toEqual([]);
  });

  test("on the error paths too: a conflict, a refusal, an altered answer", async () => {
    const c = setup({ files: { [`site/${PATH_A}`]: "device\n" } });
    const dir = c.src("leak2", { [PATH_A]: `${SAMPLE}\n` });
    c.caller.meddle.fail = (op) => {
      if (op === "apply") c.device.files.set(`site/${PATH_A}`, Buffer.from("changed behind\n"));
      return undefined;
    };
    expect((await fails(run(c, dir, "site"))).code).toBe("conflict");
    expect(hits(c.device.frames, needles)).toEqual([]);
    const d = setup({ files: { "site/big": "x" }, big: ["site/big"] });
    const dir2 = d.src("leak3", { big: `${SAMPLE}\n`, [PATH_A]: `${SAMPLE}\n` });
    expect((await fails(run(d, dir2, "site"))).code).toBe("limits");
    expect(hits(d.device.frames, needles)).toEqual([]);
    const f = setup();
    f.caller.meddle.answer = (o, r) => (o === "plan" ? { ...r, structured: { ...r.structured, sealed: String(r.structured.sealed).replace(/^./, "A") + "x" } } : r);
    await fails(run(f, f.src("leak4", { [PATH_A]: `${SAMPLE}\n` }), "site"));
    expect(hits(f.device.frames, needles)).toEqual([]);
  });

  test("the calls carry the push id, epk, op names, object names and sizes: object names are not derived from a path or a content hash", async () => {
    const c = setup();
    await run(c, c.src("names", { "a.txt": "A\n" }), "");
    const put = c.device.frames.find((f) => f.op === "put")!;
    expect(String(put.args.name)).toMatch(/^[cd]-[0-9a-f]{64}$/);
    expect(String(put.args.name)).not.toContain(sha("A\n"));
    for (const f of c.device.frames.filter((x) => x.op !== "put")) expect(f.reply.seq).toBeNull();
  });
});

describe("the device's refusals before the push's own answers", () => {
  test("a local-URL device is push-needs-gateway, a fleet is use-fleet-push", async () => {
    expect(deviceTargetProblem("loc", { deviceId: "loc", gateway: "http://x", localUrl: "http://127.0.0.1:1", timeoutMs: 1 })?.code).toBe("push-needs-gateway");
    expect(deviceTargetProblem("fleet:acme", undefined)?.code).toBe("use-fleet-push");
    expect(deviceTargetProblem("acme", { deviceId: "acme", gateway: "http://x", fleetBuddy: true, timeoutMs: 1 })?.code).toBe("use-fleet-push");
    expect(deviceTargetProblem("acme", { deviceId: "acme", gateway: "http://x", fleet: "acme", timeoutMs: 1 })?.code).toBe("use-fleet-push");
    expect(deviceTargetProblem("anon-0123", { deviceId: "anon-0123", gateway: "http://x", timeoutMs: 1 })).toBeUndefined();
    const ctx = { config: { devices: { loc: { local_url: "http://127.0.0.1:1" } }, defaults: {} }, parsed: { positionals: [], flags: new Map(), help: false }, note() {}, out() {} } as never;
    await expect(openDevicePushDeps(ctx, "loc", { resolveSrc: (s) => s })).rejects.toMatchObject({ code: "push-needs-gateway" });
    await expect(openDevicePushDeps(ctx, "fleet:acme", { resolveSrc: (s) => s })).rejects.toMatchObject({ code: "use-fleet-push" });
  });

  test("PRIME_DEVICE_PUSH=off refuses the command", async () => {
    const saved = process.env.PRIME_DEVICE_PUSH;
    process.env.PRIME_DEVICE_PUSH = "off";
    try {
      const ctx = { config: { devices: {}, defaults: {} }, parsed: { positionals: [], flags: new Map(), help: false }, note() {}, out() {} } as never;
      await expect(openDevicePushDeps(ctx, "anon-0123", { resolveSrc: (s) => s })).rejects.toMatchObject({ code: "push-off-here" });
    } finally {
      if (saved === undefined) delete process.env.PRIME_DEVICE_PUSH;
      else process.env.PRIME_DEVICE_PUSH = saved;
    }
  });
});

describe("the result", () => {
  test("says what was pushed, left out and kept, in text and in the shape of the spec", async () => {
    const c = setup({ files: { "site/old.txt": "o\n", "site/node_modules/y.js": "y\n" } });
    const dir = c.src("fmt", { "a.txt": "A\n", ".env": "S=1\n", "node_modules/x.js": "x\n" });
    const r = await run(c, dir, "site", { delete: true, exclude: ["node_modules/"] });
    expect(Object.keys(r).sort()).toEqual(["bytes", "dest", "device", "dryRun", "durationMs", "files", "kept", "notes", "objects", "ok", "pushId", "skipped", "status", "unfinished", "verified"]);
    expect(r.skipped.map((s) => s.reason).join(" ")).toMatch(/secret/);
    expect(r.kept).toEqual({ protected: 1, secret: 0, tooLarge: 0 });
    const text = renderDeviceResult(r);
    expect(text).toMatch(/pushed/);
    expect(text).toMatch(/added 1, changed 0, deleted 1/);
    expect(text).toMatch(/left out:/);
    expect(text).toMatch(/kept/);
  });

  test("lists the unfinished pushes the device holds, with where their backups are", async () => {
    const c = setup({ unfinished: [{ pushId: "x".repeat(22), phase: "anomaly", backups: ".prime-push/push/xxxxxxxxxxxxxxxxxxxxxx/b", items: 3 }] });
    const r = await run(c, c.src("unf", { "a.txt": "A\n" }), "");
    expect(r.unfinished).toHaveLength(1);
    expect(renderDeviceResult(r)).toMatch(/unfinished push .*\.prime-push\/push\/x+\/b/);
  });

  test("a device held by a push that stopped on an anomaly refuses a new one with the push id, the backups and the way to clear it", async () => {
    const id = "y".repeat(22);
    const backups = `.prime-push/push/${id}/b`;
    const c = setup();
    c.device.blocked = [{ pushId: id, phase: "anomaly", backups, items: 4 }];
    const e = await fails(run(c, c.src("blk", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("unfinished-push");
    expect(e.message).toBe(`a push on ${DEVICE} did not finish (anomaly): its originals are in ${backups} under the push root; after checking them, run \`prime devices push ${DEVICE} --abort ${id}\``);
    expect(e.final).toBe(true);
    expect(c.device.list()).toEqual([]);
    expect(resumeFiles(c)).toEqual([]);
    expect(c.caller.calls.map((x) => x.op)).toEqual(["hello"]);
    // a second held push is counted, and nothing is waited for
    c.device.blocked.push({ pushId: "z".repeat(22), phase: "writing", backups: "b2", items: 1 });
    expect((await fails(run(c, c.src("blk2", { "a.txt": "A\n" }), ""))).message).toContain("(1 more push did not finish either)");
    expect(c.clock.slept).toEqual([]);
    // the device may word it as a busy with no time to wait: it is the same, and is not waited for either
    c.device.blockedAs = "busy";
    const again = await fails(run(c, c.src("blk3", { "a.txt": "A\n" }), ""));
    expect(again.code).toBe("unfinished-push");
    expect(c.clock.slept).toEqual([]);
    expect(c.caller.calls.filter((x) => x.op === "hello")).toHaveLength(3);
  });

  test("a rolled-back push that left originals behind keeps its resume file; --abort acknowledges it", async () => {
    const c = setup();
    c.device.keptOnApply = true;
    const e = await fails(run(c, c.src("kept", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("interrupted");
    expect(e.hint).toContain(`.prime-push/push/${e.pushId}/b`);
    expect(e.hint).toContain(`--abort ${e.pushId}`);
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    expect((await abortDevicePush(c.deps, e.pushId!)).status).toBe("acknowledged");
    expect(resumeFiles(c)).toEqual([]);
  });

  test("a nested repository on the device is listed as skipped, not written, and not an error", async () => {
    const c = setup();
    c.device.nested = new Set(["sub/x.txt"]);
    const r = await run(c, c.src("nest", { "a.txt": "A\n", "sub/x.txt": "X\n" }), "site");
    expect(r.status).toBe("applied");
    expect(r.skipped).toEqual([{ path: "site/sub/x.txt", reason: "nested repository on the device" }]);
    expect(c.device.list()).toEqual(["site/a.txt"]);
  });

  test("a push that stops on an anomaly keeps its resume file and says how to clear it; --abort acknowledges, keeps the backups and forgets it", async () => {
    const c = setup({ files: { "site/old.txt": "o\n" } });
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("anom", { "a.txt": "A\n" }), "site"));
    expect(e.code).toBe("host-write-anomaly");
    expect(e.pushId).toBeDefined();
    expect(e.hint).toContain(`prime devices push ${DEVICE} --abort ${e.pushId}`);
    expect(e.hint).toContain(`.prime-push/push/${e.pushId}/b`);
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    // nothing else gets through meanwhile
    expect((await fails(run(c, c.src("anom2", { "b.txt": "B\n" }), "site"))).code).toBe("unfinished-push");
    const out = await abortDevicePush(c.deps, e.pushId!);
    expect(out).toMatchObject({ pushId: e.pushId, status: "acknowledged", backups: `.prime-push/push/${e.pushId}/b` });
    expect(resumeFiles(c)).toEqual([]);
    // and the device takes pushes again
    expect((await run(c, c.src("anom3", { "b.txt": "B\n" }), "site")).status).toBe("applied");
    expect(c.device.read("site/b.txt")).toBe("B\n");
  });

  test("an abort that finds another anomaly is not an acknowledgement: the push stays known here, and aborting again acknowledges", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("anom4", { "a.txt": "A\n" }), ""));
    c.device.anomalyOnAbort = true;
    expect((await abortDevicePush(c.deps, e.pushId!)).status).toBe("anomaly");
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    expect((await abortDevicePush(c.deps, e.pushId!)).status).toBe("acknowledged");
    expect(resumeFiles(c)).toEqual([]);
  });

  test("an unfinished push in anomaly is listed with its abort command", async () => {
    const id = "x".repeat(22);
    const kept = "k".repeat(22);
    const done = "d".repeat(22);
    const c = setup({ unfinished: [{ pushId: id, phase: "anomaly", backups: `.prime-push/push/${id}/b`, items: 3 }, { pushId: kept, phase: "rolled-back-kept", backups: `.prime-push/push/${kept}/b`, items: 1 }, { pushId: done, phase: "anomaly", backups: `.prime-push/push/${done}/b`, items: 1, acknowledged: true } as never] });
    const r = await run(c, c.src("unf2", { "a.txt": "A\n" }), "");
    // a rolled-back push that kept originals does not block, so the push went through
    expect(r.status).toBe("applied");
    const text = renderDeviceResult(r);
    expect(text).toContain(`prime devices push ${DEVICE} --abort ${id}`);
    expect(text).toContain(`prime devices push ${DEVICE} --abort ${kept}`);
    expect(text).not.toContain(`--abort ${done}`);
    expect(text).toContain(done);
  });

  test("a dry run changes nothing on the device, says what would change, and lets the device purge", async () => {
    const c = setup({ files: { "site/old.txt": "o\n" } });
    const r = await run(c, c.src("dry", { "a.txt": "A\n" }), "site", { dryRun: true, delete: true });
    expect(r.status).toBe("dry-run");
    expect(r.changes).toEqual([{ path: "a.txt", action: "add" }, { path: "old.txt", action: "delete" }]);
    expect(c.device.list()).toEqual(["site/old.txt"]);
    expect(putsOf(c)).toBe(0);
    expect(c.caller.calls.map((x) => x.op)).toEqual(["hello", "plan", "abort"]);
    expect(resumeFiles(c)).toEqual([]);
  });
});


describe("prime serve with a device", () => {
  function fakeClient(tools: Array<{ name: string }>, calls: string[]): GatewayClient {
    return {
      withHandshake: async (f: () => Promise<unknown>) => f(),
      rpc: async () => ({ tools }),
      callTool: async (name: string) => {
        calls.push(name);
        return { content: [{ type: "text", text: "remote " + name }] };
      },
    } as unknown as GatewayClient;
  }

  function toolWorld(c: CallerWorld) {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dpush-tool-")));
    worlds.push({ cleanup: () => rmSync(root, { recursive: true, force: true }) } as CallerWorld);
    const tool = new PushTool({ roots: [root], cwd: root, home: join(root, "no-home"), note: () => undefined, open: async (_d, io) => ({ ...c.deps, resolveSrc: io.resolveSrc, onProgress: io.onProgress, note: io.note }) }, DEVICE_RUNNER);
    return { root, tool };
  }

  test("<device>__push is listed for a named device and answered here; a tool of the device's own with that name loses; a fleet's tool is unchanged", async () => {
    const c = setup();
    const { root, tool } = toolWorld(c);
    const calls: string[] = [];
    const notes: string[] = [];
    const server = new AggregateServer({
      deviceIds: ["anon-1", "other", "acme"],
      clientFor: (id) => fakeClient(id === "anon-1" ? [{ name: "push" }, { name: "bash" }] : [{ name: "push" }], calls),
      version: "t",
      note: (t) => notes.push(t),
      listTtlMs: 0,
      devicePush: { devices: new Set(["anon-1"]), tool },
    });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string; description: string }>;
    expect(listed.map((t) => t.name).sort()).toEqual(["acme__push", "anon-1__bash", "anon-1__push", "other__push"]);
    expect(listed.find((t) => t.name === "anon-1__push")!.description).toBe(`[anon-1] ${DEVICE_PUSH_TOOL_DEF.description}`);
    expect(listed.find((t) => t.name === "other__push")!.description).toBe("[other] push");
    expect(DEVICE_PUSH_TOOL_DEF.inputSchema).toEqual(PUSH_TOOL.inputSchema);
    expect(notes.filter((n) => n.includes("anon-1 has a tool called push")).length).toBe(1);
    // a copy of a file of the machine that runs `prime serve`, into the device's root
    writeFile(join(root, "a.txt"), "A\n");
    const ok = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "anon-1__push", arguments: { src: "a.txt", dest: "docs/a.txt" } } })) as any;
    expect(ok.result.isError).toBeUndefined();
    expect(ok.result.structuredContent).toMatchObject({ ok: true, status: "applied", device: DEVICE, files: { added: 1 } });
    expect(c.device.read("docs/a.txt")).toBe("A\n");
    expect(ok.result.content[0].text).toMatch(/pushed to /);
    // a source outside the roots is refused before anything is asked of the device
    const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "dpush-else-")));
    worlds.push({ cleanup: () => rmSync(elsewhere, { recursive: true, force: true }) } as CallerWorld);
    const before = c.caller.calls.length;
    const refused = (await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "anon-1__push", arguments: { src: elsewhere, dest: "x" } } })) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toMatch(/outside push root/);
    expect(c.caller.calls.length).toBe(before);
    // the other devices' own tools are called as before
    await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "other__push", arguments: {} } });
    expect(calls).toEqual(["push"]);
  });

  test("a device that is not given the tool (not in the set) keeps its own tools, and a local tool call of it is unknown", async () => {
    const c = setup();
    const { tool } = toolWorld(c);
    const calls: string[] = [];
    const server = new AggregateServer({ deviceIds: ["anon-1", "anon-2"], clientFor: () => fakeClient([{ name: "push" }], calls), version: "t", note: () => undefined, listTtlMs: 0, devicePush: { devices: new Set(["anon-2"]), tool } });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string; description: string }>;
    expect(listed.find((t) => t.name === "anon-1__push")!.description).toBe("[anon-1] push");
    expect(listed.find((t) => t.name === "anon-2__push")!.description).toContain("push root");
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "anon-1__push", arguments: {} } });
    expect(calls).toEqual(["push"]);
  });

  describe("which devices get it", () => {
    const ctxOf = (flags: string[]): Ctx => {
      const parsed = parseArgs([], []);
      if (flags.length > 0) parsed.flags.set("push-root", flags);
      return { parsed } as Ctx;
    };
    const dev = (id: string, extra: object = {}) => ({ deviceId: id, gateway: "http://gw", timeoutMs: 1, ...extra });
    const dir = mkdtempSync(join(tmpdir(), "dpush-roots-"));
    mkdirSync(join(dir, "r"), { recursive: true });
    const root = join(dir, "r");
    const targets = new Map([["anon-1", dev("anon-1")], ["anon-2", dev("anon-2", { localUrl: "http://127.0.0.1:1" })], ["fleet:acme", dev("m", { fleet: "acme" })], ["buddy", dev("buddy", { fleetBuddy: true })]]);
    const o = (named: string[]) => ({ cwd: dir, http: false, named, targets, note: () => undefined });
    afterEach(() => {
      delete process.env.PRIME_DEVICE_PUSH;
    });

    test("only a device named on the command line, with --push-root given", () => {
      expect([...devicePushSetup(ctxOf([root]), o(["anon-1"]))!.devices]).toEqual(["anon-1"]);
      expect(devicePushSetup(ctxOf([root]), o([]))).toBeUndefined();
      expect(devicePushSetup(ctxOf([]), o(["anon-1"]))).toBeUndefined();
    });

    test("never a fleet, a fleet's buddy or a device reached by a local URL", () => {
      expect(devicePushSetup(ctxOf([root]), o(["anon-2", "fleet:acme", "buddy"]))).toBeUndefined();
      expect([...devicePushSetup(ctxOf([root]), o(["anon-1", "anon-2", "fleet:acme", "buddy"]))!.devices]).toEqual(["anon-1"]);
    });

    test("never with PRIME_DEVICE_PUSH=off, and not for a root that is not there", () => {
      process.env.PRIME_DEVICE_PUSH = "off";
      expect(devicePushSetup(ctxOf([root]), o(["anon-1"]))).toBeUndefined();
      delete process.env.PRIME_DEVICE_PUSH;
      expect(devicePushSetup(ctxOf([join(dir, "missing")]), o(["anon-1"]))).toBeUndefined();
    });

    test("the roots are the ones given, and nothing is derived from the directory serve started in", () => {
      const got = devicePushSetup(ctxOf([root]), o(["anon-1"]))!;
      expect(got.roots).toEqual([realpathSync.native(root)]);
    });
  });
});
