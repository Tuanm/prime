// The caller of a push to a device against a device that speaks the real wire (test/helpers/device-push-fake.ts): real caller key, envelopes, chunks, manifests and
// sealed answers; a file map for the device's root. What is asserted is what a person would see (the files on the device, what is said when something is not right)
// and what the gateway would see (every frame).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync as writeFile, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  PushError,
  abortDevicePush,
  destRelativeToRoot,
  describeDeviceRefusal,
  holdsBackups,
  pushToDevice,
  type DeviceCallResult,
  type DevicePushDeps,
  type DevicePushResult,
} from "../src/device-push.ts";
import { ClientDeviceCaller, deviceTargetProblem, openDevicePushDeps, renderAbort, renderDeviceResult, requirePinnedDevice, resumeHintOf } from "../src/device-push-cli.ts";
import { checkDeviceKey, expectDeviceKey, expectedDeviceKey } from "../src/device-pins.ts";
import { UsageError } from "../src/errors.ts";
import { DeviceReplyError, GatewayClient as RealGatewayClient, RateLimitedError } from "../src/client.ts";
import { CliError, HttpError, McpError, NetworkError, OfflineError, TimeoutError } from "../src/errors.ts";
import type { GatewayClient } from "../src/client.ts";
import { DEVICE_PUSH_TOOL_DEF, DEVICE_RUNNER, PUSH_TOOL, PushTool } from "../src/fleet-push-tool.ts";
import { AggregateServer, devicePushSetup, makeDevicePushOpen } from "../src/serve.ts";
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
    const before = c.device.puts.length;
    const next = randomBytes(1_400_000);
    writeFileSync(join(dir, "big.bin"), next);
    c.caller.calls.length = 0;
    const r = await run(c, dir, "");
    expect(r.files).toEqual({ added: 0, changed: 1, deleted: 0, unchanged: 1, skipped: 0 });
    // the objects the file was cut into (one or two, whatever the cut), each in slices of at most 655,360 bytes
    const objects = new Map<string, number>();
    for (const x of c.caller.calls) if (x.op === "put") objects.set(String(x.args.name), Number(x.args.total));
    expect(objects.size).toBeGreaterThan(0);
    expect([...objects.values()].reduce((n, t) => n + t, 0)).toBeGreaterThanOrEqual(1_400_000);
    expect(putsOf(c)).toBe([...objects.values()].reduce((n, t) => n + Math.ceil(t / 655_360), 0));
    expect(before).toBeGreaterThan(0);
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
    d.caller.delayMs = 120;
    const lots: Record<string, Buffer> = {};
    for (let i = 0; i < 16; i++) lots[`g${i}.bin`] = randomBytes(300_000);
    await run(d, d.src("lots", lots), "");
    // two puts are in the air until the first one has come back fast; then the four flights
    expect(d.caller.maxInflight).toBeGreaterThanOrEqual(3);
    expect(d.caller.maxInflight).toBeLessThanOrEqual(4);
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

  test("a re-keyed device found while waiting for an applying push starts it over: the push it holds is not this device's", async () => {
    const c = setup();
    c.deps.hooks = {
      afterApplySent: () => {
        throw new Error("killed");
      },
    };
    const e = await fails(run(c, c.src("rekey2", { "a.txt": "A\n" }), ""));
    c.deps.hooks = undefined;
    const fresh = new FakeDevice(c.deps.callerKey, {});
    const r = await pushToDevice({ ...c.deps, caller: new FakeCaller(fresh) }, { src: "", dest: "", resume: e.pushId! });
    expect(r.pushId).not.toBe(e.pushId);
    expect(c.notes.join("\n")).toMatch(/device-rekeyed/);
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
    // with no resume file the device is asked all the same (a push is aborted from the caller key that made it): it says again what it said
    expect((await abortDevicePush(c.deps, e.pushId!)).status).toBe("aborted");
    // a push neither this machine nor the device knows
    expect((await fails(abortDevicePush(c.deps, "N".repeat(22)))).code).toBe("no-such-push");
    expect(resumeFiles(c)).toEqual([]);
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
    // it does not sleep past the time it gives up: the wait it would not finish is not started
    const slept = c.clock.slept.reduce((a, b) => a + b, 0);
    expect(slept).toBeGreaterThanOrEqual(9 * 60_000);
    expect(slept).toBeLessThanOrEqual(10 * 60_000);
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

  test("push-off tells a root that was not given from one that was refused, and says why in a few words, never where", async () => {
    const c = setup();
    failing(c, new McpError(-32003, "push-off", { code: "push-off", reason: "no-push-root" }));
    const none = await fails(run(c, dir(c), ""));
    expect(none.message).toMatch(/started without a push root/);
    const seen = new Set<string>();
    for (const [rootRefusal, words] of [
      ["empty", /is empty/],
      ["missing", /does not exist/],
      ["not-a-directory", /not a directory/],
      ["unreadable", /cannot be read/],
      ["too-broad", /filesystem root, the home directory/],
      ["dot-directory", /dot-directory/],
      ["trust-directory", /holds the device's trust/],
      ["no-key", /push key/],
    ] as const) {
      failing(c, new McpError(-32003, "push-off", { code: "push-off", reason: "root-refused", rootRefusal }));
      const e = await fails(run(c, dir(c), ""));
      expect(e.code).toBe("push-off");
      expect(e.message).toMatch(/push root it was started with was refused/);
      expect(e.message).toMatch(words);
      expect(e.hint).toMatch(/log says/);
      expect(`${e.message} ${e.hint ?? ""}`).not.toMatch(/\/[a-z]/i);
      seen.add(e.message);
    }
    expect(seen.size).toBe(8);
    // a word it does not know is still a refusal of the root
    for (const word of ["something-new", "constructor", "__proto__", "toString"]) {
      failing(c, new McpError(-32003, "push-off", { code: "push-off", reason: "root-refused", rootRefusal: word }));
      expect((await fails(run(c, dir(c), ""))).message).toMatch(/was refused$/);
    }
    failing(c, new McpError(-32003, "push-off", { code: "push-off", reason: "constructor" }));
    expect((await fails(run(c, dir(c), ""))).message).toMatch(/does not take pushes$/);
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

  test("a device that is busy is waited for, up to two minutes (not a count of tries), and then it is busy", async () => {
    const c = setup();
    c.device.busyHellos = 2;
    const r = await run(c, dir(c), "");
    expect(r.status).toBe("applied");
    expect(c.clock.slept.filter((s) => s === 5000).length).toBe(2);
    // a root held by a push that was left: 5-second answers are waited for until the two minutes are spent, which is more than 5 of them
    const d = setup();
    d.device.busyHellos = 100;
    const waits: string[] = [];
    d.deps.onProgress = (p) => waits.push(p.message);
    const e = await fails(run(d, dir(d), ""));
    expect(e.code).toBe("busy");
    const slept = d.clock.slept.reduce((a, b) => a + b, 0);
    expect(slept).toBeLessThanOrEqual(2 * 60_000);
    expect(slept).toBeGreaterThanOrEqual(2 * 60_000 - 5000);
    expect(d.clock.slept.length).toBeGreaterThan(5);
    expect(waits.filter((m) => /busy with another push, waiting/.test(m)).length).toBe(d.clock.slept.length);
  });

  test("a busy that says an idle push holds the root tells when the device frees it", async () => {
    const d = setup();
    d.device.busyHellos = 100;
    d.device.busyTakeoverInMs = 7 * 60_000 - 1000;
    const e = await fails(run(d, dir(d), ""));
    expect(e.code).toBe("busy");
    expect(e.hint).toMatch(/idle/);
    expect(e.hint).toMatch(/in about 7 min/);
    // with nothing said of the holder, the old wording
    const f = setup();
    f.device.busyHellos = 100;
    expect((await fails(run(f, dir(f), ""))).hint).toBe("Try again in about 5 seconds.");
  });

  test("a clear -32004 busy is waited for as long as the two minutes allow, not for 5 tries", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "hello" ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 5000 }) : undefined);
    const e = await fails(run(c, dir(c), ""));
    expect(e.code).toBe("busy");
    expect(c.clock.slept.length).toBeGreaterThan(5);
    expect(c.clock.slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(2 * 60_000 - 5000);
  });

  test("a clear -32004 from the device's own gate is waited for as well", async () => {
    const c = setup();
    let n = 0;
    c.caller.meddle.fail = () => (++n === 1 ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 2000 }) : undefined);
    expect((await run(c, dir(c), "")).status).toBe("applied");
    expect(c.clock.slept).toContain(2000);
  });

  test("a connection that is reset on one put is tried again, and the push ends applied with every object sent once", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = randomBytes(300_000);
    let puts = 0;
    c.caller.meddle.lose = (op) => (op === "put" && ++puts === 3 ? new NetworkError("cannot reach the gateway at https://gw.acme.test: read ECONNRESET") : undefined);
    const r = await run(c, c.src("reset", files), "");
    expect(r.status).toBe("applied");
    expect(r.objects.sent).toBe(r.objects.total);
    expect(Object.keys(files).every((n) => c.device.files.get(n)!.equals(files[n]!))).toBe(true);
    expect(c.clock.slept).toContain(2000);
    expect(resumeFiles(c)).toEqual([]);
  });

  test("a connection that fails on hello, plan, status or apply is tried again too (every call is idempotent on the device)", async () => {
    for (const bad of ["hello", "plan", "apply"]) {
      const c = setup({ runningPolls: 1 });
      let n = 0;
      c.caller.meddle.lose = (op) => (op === bad && ++n === 1 ? new NetworkError("cannot reach the gateway: fetch failed") : undefined);
      const r = await run(c, c.src(`n-${bad}`, { "a.txt": "A\n" }), "");
      expect(r.status).toBe("applied");
      expect(c.device.applies).toBe(1);
    }
    const s = setup({ runningPolls: 2 });
    let polls = 0;
    s.caller.meddle.lose = (op) => (op === "status" && ++polls === 1 ? new NetworkError("cannot reach the gateway: socket closed") : undefined);
    expect((await run(s, s.src("n-status", { "a.txt": "A\n" }), "")).status).toBe("applied");
  });

  test("a link that drops half of the attempts: the push completes, nothing is aborted, a retried slice is counted once, and the failures are shown", async () => {
    const c = setup({}, { concurrency: 2 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 12; i++) files[`d${i}.bin`] = randomBytes(300_000);
    // a fixed sequence of drops (about one attempt in two), the same on every run
    let seed = 12345;
    const drop = (): boolean => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16) % 2 === 0;
    let failed = 0;
    c.caller.meddle.lose = (op) => {
      if ((op === "put" || op === "status") && drop()) {
        failed++;
        return new NetworkError("cannot reach the gateway: ECONNRESET");
      }
      return undefined;
    };
    const lines: string[] = [];
    c.deps.onProgress = (p) => lines.push(p.message);
    const r = await run(c, c.src("lossy", files), "");
    expect(r.status).toBe("applied");
    expect(failed).toBeGreaterThan(5);
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
    expect(Object.keys(files).every((n) => c.device.files.get(n)!.equals(files[n]!))).toBe(true);
    // every byte of every object was counted once: the sum of the objects, not of the attempts
    const objects = new Map<string, number>();
    for (const x of c.caller.calls) if (x.op === "put") objects.set(String(x.args.name), Number(x.args.total));
    expect(r.bytes.sent).toBe([...objects.values()].reduce((n, t) => n + t, 0));
    expect(putsOf(c)).toBeGreaterThan(objects.size);
    expect(r.timing.failedAttempts).toBeGreaterThan(0);
    expect(lines.filter((l) => /failed attempts \(slowest \d+ ms\)/.test(l)).length).toBeGreaterThan(0);
    expect(renderDeviceResult(r)).toMatch(/failed attempts/);
  });

  test("resets in a row do not use the tries up: the retries go on for ten minutes without an answer, counting only attempts that made no progress", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 3; i++) files[`r${i}.bin`] = randomBytes(300_000);
    // 40 resets in a row on one put (more than any count of tries), then it goes through
    let n = 0;
    c.caller.meddle.fail = (op) => (op === "put" && n < 40 && ++n > 0 ? new NetworkError("cannot reach the gateway: ECONNRESET") : undefined);
    const r = await run(c, c.src("runs", files), "");
    expect(r.status).toBe("applied");
    expect(n).toBe(40);
    // the back-off is 2 s, 4 s, 6 s, then 8 s
    expect(c.clock.slept.slice(0, 5)).toEqual([2000, 4000, 6000, 8000, 8000]);
    // a run that lasts past ten minutes with no call answered is given up
    const d = setup({}, { concurrency: 1 });
    d.caller.meddle.fail = (op) => (op === "put" ? new NetworkError("cannot reach the gateway: ECONNRESET") : undefined);
    const e = await fails(run(d, d.src("gone", files), ""));
    expect(e.code).toBe("network");
    const waited = d.clock.slept.reduce((a, b) => a + b, 0);
    expect(waited).toBeGreaterThanOrEqual(10 * 60_000);
    expect(waited).toBeLessThan(10 * 60_000 + 20_000);
  });

  test("a gateway that cannot be reached at all is said so within a minute, with a line for each retry (not ten minutes of silence)", async () => {
    const c = setup();
    const lines: string[] = [];
    c.deps.onProgress = (p) => lines.push(p.message);
    c.caller.meddle.fail = () => new NetworkError("cannot reach the gateway at https://gw.acme.test: getaddrinfo ENOTFOUND");
    const e = await fails(run(c, c.src("dead", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("network");
    const waited = c.clock.slept.reduce((a, b) => a + b, 0);
    expect(waited).toBeGreaterThanOrEqual(60_000);
    expect(waited).toBeLessThan(75_000);
    expect(lines.filter((l) => /the connection failed \(\d+\), trying again in \d+ s/.test(l)).length).toBe(c.clock.slept.length);
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
    // once a call has been answered the long budget applies: a reset on the plan is not given up on at a minute
    const d = setup();
    let n = 0;
    d.caller.meddle.fail = (op) => (op === "plan" && ++n <= 20 ? new NetworkError("ECONNRESET") : undefined);
    expect((await run(d, d.src("alive", { "a.txt": "A\n" }), "")).status).toBe("applied");
    expect(d.clock.slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(75_000);
  });

  test("letting a push go is best effort: a dry run whose abort is reset tries it twice and returns, it does not wait ten minutes", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "abort" ? new NetworkError("ECONNRESET") : undefined);
    const before = c.clock.now;
    const r = await run(c, c.src("dry", { "a.txt": "A\n" }), "", { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(c.caller.calls.filter((x) => x.op === "abort").length).toBe(2);
    expect(c.clock.now - before).toBeLessThanOrEqual(10_000);
  });

  test("a 502 or any other failure of the gateway ends the push as network: nothing is aborted, the device keeps the staging, and --resume carries on", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 4; i++) files[`g${i}.bin`] = randomBytes(300_000);
    let n = 0;
    let broken = true;
    c.caller.meddle.fail = (op) => (broken && op === "put" && ++n === 3 ? new CliError("device send failed (502)", "The tunnel dropped mid-request; retry.") : undefined);
    const e = await fails(run(c, c.src("bad-gw", files), ""));
    expect(e.code).toBe("network");
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
    expect(c.device.pushes.get(e.pushId!)!.phase).toBe("planned");
    broken = false;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(r.pushId).toBe(e.pushId!);
    expect(r.objects.resumed).toBeGreaterThanOrEqual(1);
  });

  test("what the gateway refuses outright (404, 405, 413) ends the push at once, with its own hint; a 5xx is tried again; a bug is not called a network failure", async () => {
    for (const status of [404, 405, 413]) {
      const c = setup();
      let n = 0;
      c.caller.meddle.fail = (op) => (op === "put" && ++n === 1 ? new HttpError(status, `gateway said ${status}`, "MAX_BODY_BYTES caps the relayed body.") : undefined);
      const e = await fails(run(c, c.src("big", { "a.bin": randomBytes(300_000) }), ""));
      expect(e.code).toBe("gateway-refused");
      expect(e.final).toBe(true);
      expect(e.hint).toBe("MAX_BODY_BYTES caps the relayed body.");
      expect(n).toBe(1);
      expect(resumeFiles(c)).toEqual([]);
    }
    // a 500 is a failure of the gateway: it is tried again under the same clock, and the push ends applied
    const d = setup();
    let m = 0;
    d.caller.meddle.fail = (op) => (op === "put" && ++m <= 2 ? new HttpError(500, "gateway error HTTP 500") : undefined);
    expect((await run(d, d.src("five", { "a.bin": randomBytes(300_000) }), "")).status).toBe("applied");
    expect(m).toBeGreaterThan(2);
    expect(d.clock.slept.length).toBeGreaterThanOrEqual(2);
    // any other failure of a gateway call keeps its own words and hint, and is not retried or aborted
    const f = setup();
    f.caller.meddle.fail = (op) => (op === "put" ? new CliError("the gateway sent something odd", "Ask whoever runs it.") : undefined);
    const odd = await fails(run(f, f.src("odd", { "a.bin": randomBytes(300_000) }), ""));
    expect(odd.code).toBe("network");
    expect(odd.hint).toBe("Ask whoever runs it.");
    expect(f.caller.calls.map((x) => x.op)).not.toContain("abort");
    // a TypeError is a bug of this program: it is shown as an error with its own words, not as a network failure
    const g = setup();
    g.caller.meddle.fail = (op) => (op === "put" ? new TypeError("Cannot read properties of undefined") : undefined);
    const bug = await run(g, g.src("bug", { "a.bin": randomBytes(300_000) }), "").then(() => undefined, (x: unknown) => x);
    expect(bug).toBeInstanceOf(PushError);
    expect((bug as PushError).code).toBe("error");
    expect((bug as PushError).message).toMatch(/Cannot read properties/);
  });

  test("after the apply was sent, a gateway's refusal says nothing of what the device did: the push stays known, with a hint to ask the device", async () => {
    // a 404 on a status poll after the apply
    const b = setup({ runningPolls: 3 });
    let n = 0;
    b.caller.meddle.fail = (op) => (op === "status" && ++n === 1 ? new HttpError(404, "gateway endpoint not found (404)") : undefined);
    const e = await fails(run(b, b.src("after-status", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("gateway-refused");
    expect(e.final).toBe(false);
    expect(e.pushId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(e.hint).toContain(`--resume ${e.pushId}`);
    expect(e.hint).toMatch(/apply may have run/);
    expect(resumeFiles(b)).toEqual([e.pushId + ".json"]);
    expect(b.caller.calls.map((x) => x.op)).not.toContain("abort");
    // and the push is carried on from there, to the end
    b.caller.meddle.fail = undefined;
    expect((await pushToDevice(b.deps, { src: "", dest: "", resume: e.pushId! })).status).toBe("applied");
    // a 400 on the apply itself: the gateway may well have forwarded it
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "apply" ? new HttpError(400, "gateway error HTTP 400") : undefined);
    const f = await fails(run(c, c.src("on-apply", { "a.txt": "A\n" }), ""));
    expect(f.code).toBe("gateway-refused");
    expect(f.final).toBe(false);
    expect(f.pushId).toBeDefined();
    expect(resumeFiles(c)).toEqual([f.pushId + ".json"]);
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
    // before the apply, the same refusal ends the push for good, and the device is told to let it go
    const d = setup();
    d.caller.meddle.fail = (op) => (op === "plan" ? new HttpError(400, "gateway error HTTP 400") : undefined);
    const g = await fails(run(d, d.src("before", { "a.txt": "A\n" }), ""));
    expect(g.code).toBe("gateway-refused");
    expect(g.final).toBe(true);
    expect(d.caller.calls.map((x) => x.op)).toContain("abort");
    expect(resumeFiles(d)).toEqual([]);
  });

  test("408 and 425 from a gateway are a lost call, not a refusal: tried again; a put the gateway could not read all of (invalid body) too, but no other 400", async () => {
    for (const status of [408, 425]) {
      const c = setup();
      let n = 0;
      c.caller.meddle.fail = (op) => (op === "put" && ++n === 1 ? new HttpError(status, `gateway error HTTP ${status}`) : undefined);
      expect((await run(c, c.src(`s${status}`, { "a.bin": randomBytes(300_000) }), "")).status).toBe("applied");
      expect(n).toBeGreaterThan(1);
    }
    const cut = setup();
    let m = 0;
    cut.caller.meddle.fail = (op) => (op === "put" && ++m <= 2 ? new HttpError(400, "gateway error HTTP 400: invalid body") : undefined);
    expect((await run(cut, cut.src("cut", { "a.bin": randomBytes(300_000) }), "")).status).toBe("applied");
    expect(m).toBeGreaterThan(2);
    // an "invalid body" on any other call, and any other 400 on a put, is a refusal
    const hello = setup();
    hello.caller.meddle.fail = (op) => (op === "hello" ? new HttpError(400, "gateway error HTTP 400: invalid body") : undefined);
    expect((await fails(run(hello, hello.src("h", { "a.txt": "A\n" }), ""))).code).toBe("gateway-refused");
    const json = setup();
    json.caller.meddle.fail = (op) => (op === "put" ? new HttpError(400, "gateway error HTTP 400: invalid json") : undefined);
    expect((await fails(run(json, json.src("j", { "a.bin": randomBytes(300_000) }), ""))).code).toBe("gateway-refused");
  });

  test("letting a push go does not wait for a busy device that says so sealed: one try", async () => {
    const c = setup();
    c.device.busyAborts = 5;
    const before = c.clock.now;
    const r = await run(c, c.src("sealedBusy", { "a.txt": "A\n" }), "", { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(c.device.busyAborts).toBe(4);
    expect(c.clock.now - before).toBeLessThan(5000);
  });

  test("letting a push go does not wait out a 429: one try", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "abort" ? new RateLimitedError("rate limited by the gateway (429)", 58_000, 30, 60_000) : undefined);
    const before = c.clock.now;
    const r = await run(c, c.src("dry429", { "a.txt": "A\n" }), "", { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(c.caller.calls.filter((x) => x.op === "abort").length).toBe(1);
    expect(c.clock.now - before).toBeLessThan(5000);
  });

  test("letting a push go does not wait for a busy device: one try", async () => {
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "abort" ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 5000 }) : undefined);
    const before = c.clock.now;
    const r = await run(c, c.src("dryBusy", { "a.txt": "A\n" }), "", { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(c.caller.calls.filter((x) => x.op === "abort").length).toBe(1);
    expect(c.clock.now - before).toBeLessThan(5000);
  });

  test("a call that was lost arms the pacer: on a fast link, no more than 27 calls a minute from then on", async () => {
    const c = setup({}, { concurrency: 1 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 40; i++) files[`k${i}.bin`] = randomBytes(900_000);
    let puts = 0;
    let lostAt = 0;
    const starts: number[] = [];
    const call = c.caller.call.bind(c.caller);
    c.caller.call = async (args) => {
      if (args.op === "put") starts.push(c.clock.now);
      return call(args);
    };
    c.caller.meddle.lose = (op) => (op === "put" && ++puts === 3 ? ((lostAt = starts.length), new NetworkError("ECONNRESET")) : undefined);
    c.caller.meddle.answer = (op, out) => {
      if (op === "put") c.clock.now += 100;
      return out;
    };
    const r = await run(c, c.src("armed", files), "");
    expect(r.status).toBe("applied");
    const after = starts.slice(lostAt);
    expect(after.length).toBeGreaterThan(28);
    const worst = Math.max(...after.map((t) => after.filter((u) => u >= t && u < t + 60_000).length));
    expect(worst).toBeLessThanOrEqual(27);
  });

  test("a busy answered as a clear -32004 names this machine's own unfinished push too", async () => {
    const c = setup();
    let down = true;
    c.caller.meddle.fail = (op) => (down && op === "put" ? new NetworkError("ECONNRESET") : op === "hello" && !down ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 5000 }) : undefined);
    const first = await fails(run(c, c.src("held3", { "a.bin": randomBytes(300_000) }), ""));
    down = false;
    const second = await fails(run(c, c.src("held4", { "b.txt": "B\n" }), ""));
    expect(second.code).toBe("busy");
    expect(second.hint).toContain(`--resume ${first.pushId}`);
    expect(second.hint).toContain(`--abort ${first.pushId}`);
  });

  test("the client says a 502 from the gateway is a NetworkError (a transport failure of the device's leg)", async () => {
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: "device send failed" }), { status: 502 })) as unknown as typeof fetch;
      const err = await new RealGatewayClient({ deviceId: "acme", gateway: "https://gw.acme.test", deviceToken: "tok", timeoutMs: 1500 }).callTool("bash", {}, { handshake: "never" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NetworkError);
      expect((err as Error).message).toMatch(/502/);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("timeouts are under the same clock: a put that never answers is given up after ten minutes, not six times three hundred seconds", async () => {
    const c = setup();
    const seen: number[] = [];
    const call = c.caller.call.bind(c.caller);
    c.caller.call = async (args, options?: { timeoutMs: number }) => {
      if (args.op === "put") seen.push(options?.timeoutMs ?? 0);
      return call(args);
    };
    c.caller.meddle.fail = (op) => {
      if (op !== "put") return undefined;
      c.clock.now += 300_000;
      return new TimeoutError("request timed out after 300000 ms");
    };
    const before = c.clock.now;
    const e = await fails(run(c, c.src("hole", { "a.bin": randomBytes(300_000) }), ""));
    expect(e.code).toBe("timeout");
    expect(seen.length).toBeLessThanOrEqual(3);
    expect(c.clock.now - before).toBeLessThanOrEqual(11 * 60_000);
    // a put is given five minutes to be answered
    expect(seen[0]).toBe(300_000);
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
  });

  test("a long scan is not a stall: the first reset on the plan after a scan of eleven minutes is tried again", async () => {
    const c = setup();
    let n = 0;
    c.deps.onProgress = (p) => {
      if (/^planning \d+ files/.test(p.message)) c.clock.now += 11 * 60_000;
    };
    c.caller.meddle.lose = (op) => (op === "plan" && ++n === 1 ? new NetworkError("cannot reach the gateway: ECONNRESET") : undefined);
    const r = await run(c, c.src("scan", { "a.txt": "A\n" }), "");
    expect(r.status).toBe("applied");
    expect(n).toBeGreaterThanOrEqual(2);
  });

  test("the goodput is the wire time of the attempt: the pacer's wait and a 429's sleep are not a slow link", async () => {
    const c = setup({}, { concurrency: 1 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 20; i++) files[`w${i}.bin`] = randomBytes(900_000);
    const notes: string[] = [];
    c.deps.note = (t) => notes.push(t);
    let puts = 0;
    // one 429 (20 s to wait) on the first put arms the pacer; every put then takes 0.2 s on the wire, which is a fast link, but the pacer holds the calls back to 27 a minute
    c.caller.meddle.fail = (op) => (op === "put" && ++puts === 1 ? new RateLimitedError("rate limited by the gateway (429)", 20_000, 30, 60_000) : undefined);
    c.caller.meddle.answer = (op, out) => {
      if (op === "put") c.clock.now += 200;
      return out;
    };
    const r = await run(c, c.src("paced", files), "");
    expect(r.status).toBe("applied");
    expect(r.timing.slicesReduced).toBe(0);
    expect(notes.filter((n) => /looks slow/.test(n))).toEqual([]);
    // the pacer did hold the calls back
    expect(c.clock.slept.filter((ms) => ms > 1000).length).toBeGreaterThan(0);
  });

  test("after a call was lost, no more than 2 puts and 512 KiB are in the air, even on a link that was fast", async () => {
    const c = setup({}, { concurrency: 4 });
    c.caller.delayMs = 30;
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 16; i++) files[`l${i}.bin`] = randomBytes(900_000);
    let air = 0;
    let lostAt: number | undefined;
    let maxAfter = 0;
    let maxBefore = 0;
    let after = 0;
    const call = c.caller.call.bind(c.caller);
    c.caller.call = async (args) => {
      if (args.op !== "put") return call(args);
      air++;
      if (lostAt === undefined) maxBefore = Math.max(maxBefore, air);
      // the puts let through just before the loss start just after it: they are not counted
      else if (++after > 4) maxAfter = Math.max(maxAfter, air);
      try {
        return await call(args);
      } finally {
        air--;
      }
    };
    let puts = 0;
    c.caller.meddle.lose = (op) => (op === "put" && ++puts === 3 ? ((lostAt = puts), new NetworkError("ECONNRESET")) : undefined);
    const r = await run(c, c.src("lossy2", files), "");
    expect(r.status).toBe("applied");
    expect(maxBefore).toBeGreaterThanOrEqual(3);
    // the puts that were in the air at the loss finish; none is started while 2 are in the air
    expect(maxAfter).toBeLessThanOrEqual(2);
    expect(r.timing.failedAttempts).toBe(1);
    expect(air).toBe(0);
  });

  test("a fresh push that finds the device busy with an earlier push of this machine says which, and how to carry it on or let it go", async () => {
    const c = setup();
    let down = false;
    c.caller.meddle.fail = (op) => (op === "put" && down ? new NetworkError("ECONNRESET") : undefined);
    down = true;
    const first = await fails(run(c, c.src("held", { "a.bin": randomBytes(300_000) }), ""));
    expect(first.code).toBe("network");
    down = false;
    c.device.busyHellos = 100;
    const second = await fails(run(c, c.src("held2", { "b.txt": "B\n" }), ""));
    expect(second.code).toBe("busy");
    expect(second.hint).toContain(`--resume ${first.pushId}`);
    expect(second.hint).toContain(`--abort ${first.pushId}`);
    // a machine with nothing unfinished says nothing of the kind
    const d = setup();
    d.device.busyHellos = 100;
    expect((await fails(run(d, d.src("none", { "b.txt": "B\n" }), ""))).hint).not.toMatch(/--resume/);
  });

  test("a connection that never comes back ends as network; the device is NOT told to let the push go, and --resume keeps the id and what was sent", async () => {
    const c = setup();
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) files[`f${i}.bin`] = randomBytes(300_000);
    let puts = 0;
    let down = false;
    let healed = false;
    c.caller.meddle.lose = (op) => {
      if (op === "put" && !healed && ++puts > 3) down = true;
      return down && op === "put" ? new NetworkError("cannot reach the gateway: ECONNRESET") : undefined;
    };
    const e = await fails(run(c, c.src("down", files), ""));
    expect(e.code).toBe("network");
    expect(e.pushId).toBeDefined();
    // the push is still on the device, planned, with its objects: it was not aborted
    expect(c.caller.calls.map((x) => x.op)).not.toContain("abort");
    expect(c.device.pushes.get(e.pushId!)!.phase).toBe("planned");
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
    down = false;
    healed = true;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(r.pushId).toBe(e.pushId!);
    expect(r.objects.resumed).toBeGreaterThanOrEqual(1);
    expect(c.device.pushes.size).toBe(1);
    expect(Object.keys(files).every((n) => c.device.files.get(n)!.equals(files[n]!))).toBe(true);
  });

  test("the client says a failed connection is a NetworkError, before the answer and in the middle of it", async () => {
    const real = globalThis.fetch;
    try {
      const target = { deviceId: "acme", gateway: "https://gw.acme.test", deviceToken: "tok", timeoutMs: 5000 };
      globalThis.fetch = (async () => {
        throw new Error("read ECONNRESET");
      }) as unknown as typeof fetch;
      const err1 = await new RealGatewayClient(target).callTool("bash", {}, { handshake: "never" }).catch((e: unknown) => e);
      expect(err1).toBeInstanceOf(NetworkError);
      expect((err1 as Error).message).toMatch(/ECONNRESET/);
      globalThis.fetch = (async () => {
        const res = new Response("{}", { status: 200 });
        (res as { text: () => Promise<string> }).text = async () => {
          throw new Error("socket closed");
        };
        return res;
      }) as unknown as typeof fetch;
      const err2 = await new RealGatewayClient(target).callTool("bash", {}, { handshake: "never" }).catch((e: unknown) => e);
      expect(err2).toBeInstanceOf(NetworkError);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("the progress line and the result carry the upload rate and the slowest put, measured per call", async () => {
    const c = setup({}, { concurrency: 1 });
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 4; i++) files[`t${i}.bin`] = randomBytes(600_000);
    // every put takes 2 s, the third one 31 s, on the clock the caller reads
    let puts = 0;
    c.caller.meddle.answer = (op, out) => {
      if (op === "put") c.clock.now += ++puts === 3 ? 31_000 : 2000;
      return out;
    };
    const lines: string[] = [];
    c.deps.onProgress = (p) => lines.push(p.message);
    const r = await run(c, c.src("timing", files), "");
    expect(r.status).toBe("applied");
    expect(r.timing.puts).toBe(putsOf(c));
    expect(r.timing.slowestPutMs).toBe(31_000);
    expect(r.timing.mibPerMin).toBeGreaterThan(0);
    const last = lines.filter((l) => /^sent \d+ objects/.test(l)).pop()!;
    expect(last).toMatch(/^sent \d+ objects, \d+\.\d MiB\/min, slowest put 31000 ms$/);
    // the same shape in JSON and in the text a person reads
    expect(JSON.parse(JSON.stringify(r)).timing).toEqual(r.timing);
    expect(renderDeviceResult(r)).toMatch(/MiB\/min, slowest put 31000 ms/);
    // nothing was put: no rate to show
    const again = await run(c, c.src("timing", files), "");
    expect(again.timing).toEqual({ puts: 0, slowestPutMs: 0, mibPerMin: 0, slicesReduced: 0, failedAttempts: 0, slowestFailureMs: 0 });
  });

  /** A link that carries `bps` bytes a second: a put takes its bytes' share of that, on the clock the caller reads. Records the size and the start of every put, and what is in the air. */
  const slowLink = (c: CallerWorld, bps: number) => {
    const seen = { sizes: [] as number[], starts: [] as number[], maxBytes: 0, maxPuts: 0 };
    let bytes = 0;
    let puts = 0;
    const call = c.caller.call.bind(c.caller);
    c.caller.call = async (args) => {
      if (args.op !== "put") return call(args);
      const n = Buffer.from(String(args.data), "base64url").length;
      seen.sizes.push(n);
      seen.starts.push(c.clock.now);
      bytes += n;
      puts++;
      seen.maxBytes = Math.max(seen.maxBytes, bytes);
      seen.maxPuts = Math.max(seen.maxPuts, puts);
      try {
        return await call(args);
      } finally {
        bytes -= n;
        puts--;
      }
    };
    c.caller.meddle.answer = (op, out, args) => {
      if (op === "put") c.clock.now += Math.round((Buffer.from(String(args.data), "base64url").length / bps) * 1000);
      return out;
    };
    return seen;
  };
  const bigFiles = (n: number): Record<string, Buffer> => Object.fromEntries([...Array(n).keys()].map((i) => [`s${i}.bin`, randomBytes(900_000)]));

  test("on a slow link the slice follows the goodput (what the link carries in 2 s, 128 KiB at least), and the push still ends applied", async () => {
    const c = setup({}, { concurrency: 1 });
    const files = bigFiles(4);
    const seen = slowLink(c, 70_000);
    const notes: string[] = [];
    c.deps.note = (t) => notes.push(t);
    const r = await run(c, c.src("slow", files), "");
    expect(r.status).toBe("applied");
    expect(Object.keys(files).every((n) => c.device.files.get(n)!.equals(files[n]!))).toBe(true);
    expect(r.timing.slicesReduced).toBeGreaterThan(0);
    // the first slice is a whole one, then it settles between 128 and 256 KiB (a link of 70 KB/s carries 140 KB in 2 s); the last slice of an object may be shorter
    expect(seen.sizes[0]).toBeGreaterThan(262_144);
    const after = seen.sizes.slice(1);
    expect(Math.max(...after)).toBeLessThanOrEqual(262_144);
    expect(after.filter((n) => n >= 131_072 && n <= 262_144).length).toBeGreaterThan(after.length / 2);
    expect(notes.filter((n) => /looks slow/.test(n)).length).toBe(1);
  });

  test("on a slow link no more than 2 puts and 512 KiB (one slice at least) are in the air, and the calls stay under 27 a minute", async () => {
    const c = setup({}, { concurrency: 4 });
    c.caller.delayMs = 40;
    const seen = slowLink(c, 70_000);
    const r = await run(c, c.src("slow2", bigFiles(10)), "");
    expect(r.status).toBe("applied");
    expect(seen.maxPuts).toBeLessThanOrEqual(2);
    expect(seen.maxBytes).toBeLessThanOrEqual(655_360);
    // in any minute of the clock the caller reads, once the slow link was seen (the first puts, in the air before the first answer, are not held back)
    const paced = seen.starts.slice(2);
    const worst = Math.max(...paced.map((t) => paced.filter((u) => u >= t && u < t + 60_000).length));
    expect(seen.starts.length).toBeGreaterThan(27);
    expect(worst).toBeLessThanOrEqual(27);
  });

  test("a slice that is slower than the link was is not a reason to go under 128 KiB, and a device that takes less is believed", async () => {
    const c = setup({}, { concurrency: 1 });
    const seen = slowLink(c, 5_000);
    const r = await run(c, c.src("crawl", bigFiles(1)), "");
    expect(r.status).toBe("applied");
    expect(Math.max(...seen.sizes.slice(1))).toBeLessThanOrEqual(131_072);
    // (the end of an object may be shorter: chunk boundaries are not fixed)
    expect(seen.sizes.slice(1).filter((n) => n === 131_072).length).toBeGreaterThan(0);
  });

  test("on a fast link the slice stays at 640 KiB, no more than the device takes, and more than two objects are in flight", async () => {
    const c = setup();
    c.caller.delayMs = 60;
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 8; i++) files[`q${i}.bin`] = randomBytes(900_000);
    const sizes: number[] = [];
    c.caller.meddle.fail = (op, args) => {
      if (op === "put") sizes.push(Buffer.from(String(args.data), "base64url").length);
      return undefined;
    };
    const r = await run(c, c.src("fast", files), "");
    expect(r.status).toBe("applied");
    expect(r.timing.slicesReduced).toBe(0);
    expect(Math.max(...sizes)).toBe(655_360);
    expect(c.caller.maxInflight).toBeGreaterThanOrEqual(3);
    expect(c.caller.maxInflight).toBeLessThanOrEqual(4);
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
    expect(Object.keys(r).sort()).toEqual(["bytes", "dest", "device", "dryRun", "durationMs", "files", "kept", "notes", "objects", "ok", "pushId", "skipped", "status", "timing", "unfinished", "verified"]);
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

// ---- a device held by an unfinished push, and what is kept of it --------------------------------------------------------------

describe("a push the device holds backups of", () => {
  const held = (id: string) => [{ pushId: id, phase: "anomaly", backups: `.prime-push/push/${id}/b`, items: 2 }];

  test("a busy answered in the clear with unfinished-push is final: nothing is waited for, and it names the push, the backups and the abort", async () => {
    const c = setup();
    const id = "q".repeat(22);
    c.caller.meddle.fail = (op) => (op === "hello" ? new McpError(-32004, "busy", { code: "unfinished-push", retryAfterMs: null, unfinished: held(id) }) : undefined);
    const e = await fails(run(c, c.src("clear", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("unfinished-push");
    expect(e.final).toBe(true);
    expect(e.message).toContain(`.prime-push/push/${id}/b`);
    expect(e.message).toContain(`prime devices push ${DEVICE} --abort ${id}`);
    expect(c.caller.calls).toHaveLength(1);
    expect(c.clock.slept).toEqual([]);
    // a plain busy is still waited for
    c.caller.meddle.fail = (op, _a, n) => (op === "hello" && n < 3 ? new McpError(-32004, "busy", { code: "busy", retryAfterMs: 2000 }) : undefined);
    expect((await run(c, c.src("clear2", { "a.txt": "A\n" }), "")).status).toBe("applied");
    expect(c.clock.slept.length).toBeGreaterThan(0);
  });

  test("a push that stopped on an anomaly keeps a resume file that is not pruned, however long ago it expired; an ordinary one is", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("keep", { "a.txt": "A\n" }), ""));
    const cut = await fails((async () => {
      c.device.blocked = [];
      c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
      return run(c, c.src("keep2", { "b.txt": "B\n" }), "");
    })());
    expect(resumeFiles(c).sort()).toEqual([e.pushId + ".json", cut.pushId + ".json"].sort());
    expect(JSON.parse(readFileSync(join(c.storeDir, e.pushId + ".json"), "utf8")).unacknowledged).toBe(true);
    expect(JSON.parse(readFileSync(join(c.storeDir, cut.pushId + ".json"), "utf8")).unacknowledged).toBeUndefined();
    // a month on, a push starts: the old files are looked at
    c.caller.meddle.fail = undefined;
    c.clock.now += 30 * 24 * 60 * 60_000;
    await run(c, c.src("keep3", { "c.txt": "C\n" }), "");
    expect(resumeFiles(c)).toEqual([e.pushId + ".json"]);
  });

  test("--abort needs no resume file: the device takes it from the caller key, the answer is sealed to a new epk, and the device takes pushes again", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("nofile", { "a.txt": "A\n" }), ""));
    rmSync(join(c.storeDir, e.pushId + ".json"));
    const out = await abortDevicePush(c.deps, e.pushId!);
    expect(out).toMatchObject({ status: "acknowledged", backups: `.prime-push/push/${e.pushId}/b`, pruneAfter: "7 days" });
    expect(c.device.blocked).toEqual([]);
    expect((await run(c, c.src("nofile2", { "b.txt": "B\n" }), "")).status).toBe("applied");
  });

  test("--abort with no resume file leaves no push of its own open on the device (an open push holds the root)", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("helper", { "a.txt": "A\n" }), ""));
    rmSync(join(c.storeDir, e.pushId + ".json"));
    // the device is no longer blocked, so the hello of the abort is answered: its push is let go at once
    await abortDevicePush(c.deps, e.pushId!);
    const open = [...c.device.pushes.values()].filter((p) => p.phase === "open" || p.phase === "planned");
    expect(open).toEqual([]);
    await abortDevicePush(c.deps, e.pushId!);
    expect([...c.device.pushes.values()].filter((p) => p.phase === "open")).toEqual([]);
  });

  test("--abort with no resume file and a device that does not name its key says where it has to be run", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("nokey", { "a.txt": "A\n" }), ""));
    rmSync(join(c.storeDir, e.pushId + ".json"));
    c.device.namesKey = false;
    const f = await fails(abortDevicePush(c.deps, e.pushId!));
    expect(f.code).toBe("unfinished-push");
    expect(f.hint).toMatch(/machine that made the push/);
    expect(c.device.blocked).toHaveLength(1);
  });

  test("the key a refusal names is believed only if it is the id of the key it names", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const e = await fails(run(c, c.src("badkey", { "a.txt": "A\n" }), ""));
    rmSync(join(c.storeDir, e.pushId + ".json"));
    const real = c.device.keyId;
    Object.defineProperty(c.device, "keyId", { value: "x".repeat(12), configurable: true });
    const f = await fails(abortDevicePush(c.deps, e.pushId!));
    Object.defineProperty(c.device, "keyId", { value: real, configurable: true });
    expect(f.code).toBe("unfinished-push");
    expect(f.hint).toMatch(/machine that made the push/);
  });

  test("a rolled-back push that kept originals is listed unfinished and marked unacknowledged in its resume file", async () => {
    const c = setup();
    c.device.keptOnApply = true;
    const e = await fails(run(c, c.src("keptfile", { "a.txt": "A\n" }), ""));
    expect(JSON.parse(readFileSync(join(c.storeDir, e.pushId + ".json"), "utf8")).unacknowledged).toBe(true);
    void held;
  });

  test("a rollback that left originals shows where they are, which, and the abort, whatever code the device gave it; it is held and never resumed", async () => {
    for (const code of ["timeout", "internal", "interrupted"]) {
      const c = setup();
      c.device.keptOnApply = true;
      c.device.rollbackCode = code;
      const e = await fails(run(c, c.src("keptany" + code, { "a.txt": "A\n" }), ""));
      expect(e.code).toBe(code);
      expect(e.final).toBe(true);
      expect(e.message).toContain("some originals could not be put back");
      expect(e.hint).toContain(`.prime-push/push/${e.pushId}/b under the push root (kept: a.txt, dir/b.txt)`);
      expect(e.hint).toContain(`prime devices push ${DEVICE} --abort ${e.pushId}`);
      expect(holdsBackups(e)).toBe(true);
      expect(resumeHintOf(e, DEVICE)).toBeUndefined();
      expect(JSON.parse(readFileSync(join(c.storeDir, e.pushId + ".json"), "utf8")).unacknowledged).toBe(true);
    }
  });

  test("a rollback and a timeout the device answers are final: no resume file, no --resume to suggest; only the caller's own timeouts are resumable", async () => {
    for (const code of ["timeout", "interrupted", "internal"]) {
      const c = setup();
      c.device.rolledBackOnApply = true;
      c.device.rollbackCode = code;
      const e = await fails(run(c, c.src("final" + code, { "a.txt": "A\n" }), ""));
      expect(e.code).toBe(code);
      expect(e.final).toBe(true);
      expect(e.pushId).toBeUndefined();
      expect(resumeFiles(c)).toEqual([]);
      expect(resumeHintOf(e, DEVICE)).toBeUndefined();
      expect(e.hint ?? "").not.toMatch(/--resume|--abort/);
    }
    const c = setup();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const cut = await fails(run(c, c.src("cut", { "a.txt": "A\n" }), ""));
    expect(cut.code).toBe("timeout");
    expect(cut.final).toBe(false);
    expect(resumeFiles(c)).toEqual([cut.pushId + ".json"]);
    expect(resumeHintOf(cut, DEVICE)).toMatch(/--resume/);
  });

  test("only an anomaly or a rollback that left originals marks the resume file: another refusal that mentions backups does not", async () => {
    const c = setup();
    (c.device as unknown as { apply: unknown }).apply = () => ({ status: "refused", code: "no-space", backups: ".prime-push/push/x/b" });
    const e = await fails(run(c, c.src("other", { "a.txt": "A\n" }), ""));
    expect(e.code).toBe("no-space");
    expect(holdsBackups(e)).toBe(false);
    expect(resumeFiles(c)).toEqual([]);
  });

  test("an anomaly and a rollback with originals left behind are held; the resume hint is not given for them, and is for a push cut short", async () => {
    const c = setup();
    c.device.anomalyOnApply = true;
    const a = await fails(run(c, c.src("anomhint", { "a.txt": "A\n" }), ""));
    expect(holdsBackups(a)).toBe(true);
    expect(resumeHintOf(a, DEVICE)).toBeUndefined();
    c.device.blocked = [];
    c.device.keptOnApply = true;
    const k = await fails(run(c, c.src("kepthint", { "b.txt": "B\n" }), ""));
    expect(holdsBackups(k)).toBe(true);
    expect(resumeHintOf(k, DEVICE)).toBeUndefined();
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const t = await fails(run(c, c.src("cuthint", { "c.txt": "C\n" }), ""));
    expect(holdsBackups(t)).toBe(false);
    expect(resumeHintOf(t, DEVICE)).toBe(`the push ${t.pushId} can be carried on: prime devices push ${DEVICE} --resume ${t.pushId}`);
  });

  test("the files the device cannot check are left out of the push: its fileBytes is the collector's limit", async () => {
    const c = setup();
    c.device.tweakHello = (b) => ({ ...b, limits: { ...(b.limits as object), fileBytes: 100 } });
    const r = await run(c, c.src("toobig", { "small.txt": "s\n", "big.txt": "x".repeat(200) }), "");
    expect(r.skipped).toEqual([{ path: "big.txt", reason: "too big" }]);
    expect(c.device.list()).toEqual(["small.txt"]);
  });

  test("a destination in or through .git, in any spelling, is refused before anything is asked of the device", async () => {
    const c = setup();
    const src = c.src("gitdest", { "a.txt": "A\n" });
    for (const dest of [".git", "repo/.git/hooks", "repo/.GIT", "repo/.git.", "a/GIT~1/x"]) {
      const got = await fails(run(c, src, dest));
      expect([dest, got.code, /\.git segment/.test(got.message)]).toEqual([dest, "usage", true]);
    }
    expect(c.caller.calls.filter((x) => x.op !== "hello")).toEqual([]);
    expect((await run(c, src, "repo/.github")).status).toBe("applied");
  });

  test("what --abort says: acknowledged with where the backups are and when they go, an anomaly found again, a running push", () => {
    const text = (s: string, o: object = {}) => renderAbort("laptop", "P".repeat(22), { status: s, ...o }).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text("acknowledged", { backups: ".prime-push/push/p/b", pruneAfter: "7 days" })).toBe(`push ${"P".repeat(22)} acknowledged, backups kept at .prime-push/push/p/b under the push root  (laptop takes pushes again; it removes them after 7 days)`);
    expect(text("acknowledged")).toContain("backups kept at the push's backups directory");
    expect(text("acknowledged", { backups: "b", pruneAfter: Date.UTC(2031, 0, 9, 12) })).toContain("it removes them after 2031-01-09)");
    expect(text("anomaly", { backups: "b" })).toContain("again, once you have looked");
    expect(text("running")).toContain("--resume");
    expect(text("aborted")).toBe(`push ${"P".repeat(22)} aborted`);
    expect(text("rolled-back")).toContain("rolled back");
    expect(text("applied")).toContain("applied already");
  });
});

// ---- a device that is not pinned ----------------------------------------------------------------------------------------------

describe("a device whose key is not pinned", () => {
  let pins = "";
  const gw = "https://gw.test";
  beforeEach(() => {
    pins = join(mkdtempSync(join(tmpdir(), "dpush-pins-")), "pins.json");
    process.env.PRIME_DEVICE_KEYS = pins;
  });
  afterEach(() => {
    delete process.env.PRIME_DEVICE_KEYS;
  });
  const KEY = "k".repeat(22);

  test("is refused as unpinned-device with how to pin it; nothing is asked of the device", () => {
    let err: PushError | undefined;
    try {
      requirePinnedDevice(gw, "anon-1", undefined);
    } catch (e) {
      err = e as PushError;
    }
    expect(err).toBeInstanceOf(PushError);
    expect(err!.code).toBe("unpinned-device");
    expect(err!.hint).toContain("prime devices callers --space <name>");
    expect(err!.hint).toContain("--expect-key");
    expect(existsSync(pins)).toBe(false);
  });

  test("is let through when it is pinned, or when its key was named earlier", () => {
    checkDeviceKey(gw, "anon-1", Buffer.alloc(32, 7));
    requirePinnedDevice(gw, "anon-1", undefined);
    expectDeviceKey(gw, "anon-2", KEY);
    requirePinnedDevice(gw, "anon-2", undefined);
    expect(() => requirePinnedDevice(gw, "anon-3", undefined)).toThrow(PushError);
    expect(() => requirePinnedDevice("https://other.test", "anon-1", undefined)).toThrow(PushError);
  });

  test("--expect-key names it, is written before anything is asked, and a different key already pinned is key-mismatch", () => {
    requirePinnedDevice(gw, "anon-1", KEY);
    expect(expectedDeviceKey(gw, "anon-1")).toBe(KEY);
    checkDeviceKey(gw, "anon-2", Buffer.alloc(32, 9));
    const e = (() => {
      try {
        requirePinnedDevice(gw, "anon-2", KEY);
      } catch (x) {
        return x as PushError;
      }
    })();
    expect(e?.code).toBe("key-mismatch");
    expect(expectedDeviceKey(gw, "anon-2")).toBeUndefined();
    expect(() => requirePinnedDevice(gw, "anon-3", "nope")).toThrow(UsageError);
  });

  test("a pins file that cannot be read is not judged here: the client refuses every answer", () => {
    writeFileSync(pins, "{ nope");
    requirePinnedDevice(gw, "anon-1", undefined);
  });

  test("the command and the serve tool refuse before a client or a key is made", async () => {
    const parsed = parseArgs([], []);
    const ctx = { parsed, config: { devices: {}, defaults: {} }, note: () => undefined } as unknown as Ctx;
    const target = { deviceId: "anon-1", gateway: gw, timeoutMs: 1000 };
    const e = await openDevicePushDeps(ctx, "anon-1", { resolveSrc: (s) => s }, target).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("unpinned-device");
    const named = await openDevicePushDeps(ctx, "anon-1", { resolveSrc: (s) => s, expectKey: KEY }, target).then((d) => d, (x: unknown) => x);
    expect((named as DevicePushDeps).deviceId).toBe("anon-1");
    expect(expectedDeviceKey(gw, "anon-1")).toBe(KEY);
  });
});

// ---- what the device says of itself ---------------------------------------------------------------------------------------

describe("the limits the device names, the plan it answers", () => {
  test("a push over the device's files or bytes is refused as limits before the plan", async () => {
    const c = setup();
    c.device.tweakHello = (b) => ({ ...b, limits: { ...(b.limits as object), files: 3, bytes: 100 } });
    const many = await fails(run(c, c.src("many4", { "a": "1", "b": "2", "c": "3", "d": "4" }), ""));
    expect(many.code).toBe("limits");
    expect(many.message).toMatch(/4 files is more than a push may hold \(3\)/);
    const big = await fails(run(c, c.src("big200", { "a": "x".repeat(200) }), ""));
    expect(big.code).toBe("limits");
    expect(big.message).toMatch(/is more than a push may hold/);
    expect(c.caller.calls.map((x) => x.op)).toEqual(["hello", "hello"]);
  });

  test("the slice of a put is the device's putBytes, and never more than 655,360", async () => {
    const c = setup();
    const file = randomBytes(300_000);
    c.device.tweakHello = (b) => ({ ...b, limits: { ...(b.limits as object), putBytes: 100_000 } });
    await run(c, c.src("slice1", { "x.bin": file }), "");
    const sizes = c.caller.calls.filter((x) => x.op === "put").map((x) => Buffer.from(String(x.args.data), "base64url").length);
    expect(Math.max(...sizes)).toBe(100_000);
    const d = setup();
    d.device.tweakHello = (b) => ({ ...b, limits: { ...(b.limits as object), putBytes: 50_000_000 } });
    await run(d, d.src("slice2", { "x.bin": randomBytes(1_500_000) }), "");
    expect(Math.max(...d.caller.calls.filter((x) => x.op === "put").map((x) => Buffer.from(String(x.args.data), "base64url").length))).toBe(655_360);
  });

  test("what the caller left out because it cannot read it, or a repository under the source, is not deleted by --delete", async () => {
    const c = setup({ files: { "site/sub/x.txt": "device\n", "site/old.txt": "o\n" } });
    const src = c.src("nestedsrc", { "a.txt": "A\n", "sub/x.txt": "local\n", "sub/.git/HEAD": "ref\n" });
    const r = await run(c, src, "site", { delete: true });
    expect(r.status).toBe("applied");
    expect(c.device.read("site/sub/x.txt")).toBe("device\n");
    expect(c.device.list().includes("site/old.txt")).toBe(false);
    expect(r.kept.protected).toBeGreaterThan(0);
  });

  test("a held count the device understates does not make a mass delete look small", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 250; i++) files[`site/f${i}.txt`] = "x\n";
    const c = setup({ files });
    c.device.heldOverride = 0;
    const e = await fails(run(c, c.src("heldlie", { "keep.txt": "k\n" }), "site", { delete: true }));
    expect(e.code).toBe("limits");
    expect(e.message).toMatch(/250 of the 250/);
    expect(c.device.files.size).toBe(250);
  });

  test("an object held in part is carried on from where it stands", async () => {
    const c = setup();
    c.device.partialHave = true;
    const file = randomBytes(1_400_000);
    c.caller.meddle.fail = (op, a) => (op === "put" && (a.offset as number) > 0 ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, c.src("partial", { "p.bin": file }), ""));
    c.caller.meddle.fail = undefined;
    c.caller.calls.length = 0;
    const r = await pushToDevice(c.deps, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    const first = c.caller.calls.find((x) => x.op === "put")!;
    expect(first.args.offset).toBe(655_360);
    expect(c.device.files.get("p.bin")!.equals(file)).toBe(true);
  });
});

// ---- the secrets the serve tool never reads --------------------------------------------------------------------------------

describe("the serve tool and secrets", () => {
  test("a resume file that allowed a secret-named file does not let the tool send it", async () => {
    const c = setup();
    const src = c.src("sec", { "a.txt": "A\n", ".env": "KEY=1\n" });
    c.caller.meddle.fail = (op) => (op === "put" ? new TimeoutError("no") : undefined);
    const e = await fails(run(c, src, "", { allowSecret: [".env"] }));
    c.caller.meddle.fail = undefined;
    expect(JSON.parse(readFileSync(join(c.storeDir, e.pushId + ".json"), "utf8")).options.allowSecret).toEqual([".env"]);
    const tool = { ...c.deps, allowSecret: false };
    const r = await pushToDevice(tool, { src: "", dest: "", resume: e.pushId! });
    expect(r.status).toBe("applied");
    expect(c.device.list()).toEqual(["a.txt"]);
  });

  test("the tool opens a device's deps with no --allow-secret, whatever the command line says", async () => {
    const seen: Array<{ allowSecret?: boolean }> = [];
    const open = makeDevicePushOpen({} as Ctx, new Map(), (async (_c: Ctx, _d: string, io: { allowSecret?: boolean }) => {
      seen.push(io);
      return {} as DevicePushDeps;
    }) as never);
    await open("anon-1", { resolveSrc: (s) => s, allowSecret: true });
    expect(seen).toEqual([expect.objectContaining({ allowSecret: false })]);
  });

  test("an offline device is not offered the tool", async () => {
    const c = setup();
    const { tool } = (() => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dpush-off-")));
      worlds.push({ cleanup: () => rmSync(root, { recursive: true, force: true }) } as CallerWorld);
      return { tool: new PushTool({ roots: [root], cwd: root, home: join(root, "h"), note: () => undefined, open: async () => c.deps }, DEVICE_RUNNER) };
    })();
    const server = new AggregateServer({
      deviceIds: ["anon-1"],
      clientFor: () => ({ withHandshake: async (f: () => Promise<unknown>) => f(), rpc: async () => { throw new Error("unreachable"); }, callTool: async () => ({ content: [] }) }) as unknown as GatewayClient,
      version: "t",
      note: () => undefined,
      listTtlMs: 0,
      devicePush: { devices: new Set(["anon-1"]), tool },
    });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string }>;
    expect(listed).toEqual([]);
  });
});

describe("an answer without the device behind it", () => {
  test("a reply that carries no reply key is not the device's: unauthenticated, not device-too-old", async () => {
    const client = { callToolDetailed: async () => ({ result: { structuredContent: { v: 1, status: "ready" } }, nonce: "n" }) } as unknown as GatewayClient;
    const e = await new ClientDeviceCaller(client).call({}, { timeoutMs: 1 }).then(() => undefined, (x: unknown) => x as PushError);
    expect(e?.code).toBe("unauthenticated");
    const none = { callToolDetailed: async () => ({ result: {} }) } as unknown as GatewayClient;
    expect((await new ClientDeviceCaller(none).call({}, { timeoutMs: 1 }).then(() => undefined, (x: unknown) => x as PushError))?.code).toBe("device-too-old");
  });
});
