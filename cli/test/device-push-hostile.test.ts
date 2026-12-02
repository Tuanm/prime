// The hostile ones, through the real code-mcp behind a stub gateway: nothing readable on the wire (success and error paths), outsiders change nothing,
// an altered or replayed frame is refused, the tunnel keeps answering during a push, and the gates are the same in the real stack.

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { addCaller, loadOrCreateCallerKey } from "../src/caller-key.ts";
import { gitDirOf, pushDirOf } from "../src/device-push-worker.ts";
import { newPushId } from "../src/push/answer.ts";
import { writeJournal } from "../src/push/apply-fs.ts";
import { sha256Hex } from "../src/push/format.ts";
import { Client, pdescribe, sleep } from "./helpers/device-push-world.ts";
import { TunnelDevice, writeTree } from "./helpers/device-push-tunnel.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const devices: TunnelDevice[] = [];
async function device(options: ConstructorParameters<typeof TunnelDevice>[0] = {}): Promise<TunnelDevice> {
  const d = new TunnelDevice(options);
  devices.push(d);
  await d.start();
  return d;
}
afterAll(() => {
  for (const d of devices) d.stop();
});

const client = (d: TunnelDevice, key = d.caller): Client => new Client(undefined, d, key);

const FILES = {
  "plans/q3-budget-final.txt": "CONTENT-SAMPLE-alpha-0123456789-the-end",
  "deep-module/inner-handler.ts": "export const handler = () => 'beta-sample-9876543210-zzzz';",
  "README-secret-launch.md": "launch codes: gamma-sample-abcdefghijklmnop-qrstuvwxyz",
};

/** What must not be found in anything that crossed the gateway. */
function leaks(wire: string[], files: Record<string, string>, extra: string[] = []): string[] {
  const text = wire.join("\n");
  const found: string[] = [];
  const probes = new Set<string>(extra);
  for (const [path, content] of Object.entries(files)) {
    probes.add(path);
    for (const seg of path.split("/")) if (seg.length >= 6) probes.add(seg);
    probes.add(sha256Hex(content));
    const bytes = Buffer.from(content);
    for (let i = 0; i + 16 <= bytes.length; i++) probes.add(bytes.subarray(i, i + 16).toString("latin1"));
    probes.add(Buffer.from(content).toString("base64").slice(0, 24));
  }
  for (const p of probes) if (text.includes(p)) found.push(p);
  return found;
}

pdescribe("through the real code-mcp", () => {
  test("a whole push works, and the frames hold no path and no 16 bytes of content, on success and on every error path", async () => {
    const d = await device();
    const c = client(d);
    writeTree(d.root, { "plans/old-notes.txt": "something that was here before", "deep-module/inner-handler.ts": "export const old = 1;" });
    const wireStart = d.wire.length;

    // success
    const ok = await c.push(FILES, { dest: "site", delete: true });
    expect(ok.status).toBe("applied");
    expect(readFileSync(join(d.root, "site", "plans", "q3-budget-final.txt"), "utf8")).toBe(FILES["plans/q3-budget-final.txt"]!);

    // error paths: a file changed since the plan (conflict), an expired manifest, a missing object, a bad document, an unknown push, a stranger
    const c2 = client(d);
    await c2.plan({ ...FILES, "extra-secret-plan.txt": "delta-sample-zyxwvutsrqponmlk" }, { dest: "site2" });
    expect((await c2.applyPlanned()).status).toBe("applied");
    const c3 = client(d);
    await c3.plan({ "plans/q3-budget-final.txt": "epsilon-sample-0000111122223333-changed" }, { dest: "site" });
    writeTree(d.root, { "site/plans/q3-budget-final.txt": "someone else changed it meanwhile 1234567890" });
    expect((await c3.applyPlanned()).code).toBe("conflict");
    const c4 = client(d);
    await c4.plan(FILES, { dest: "site3" });
    const expired = c4.buildManifest({ createdAt: Date.now() - 2 * 3_600_000 });
    expect((await c4.call("apply", { doc: { inline: expired.envelope.toString("base64url") }, waitMs: 5000 })).code).toBe("expired");
    const fresh = c4.buildManifest();
    const first = [...fresh.objects][0]!;
    await c4.putObject(first[0], first[1]);
    const missing = await c4.call("apply", { doc: { inline: fresh.envelope.toString("base64url") }, waitMs: 20_000 });
    expect(missing.code).toBe("chunk-missing");
    expect((await c4.call("apply", { doc: { inline: "AAAA" }, waitMs: 0 })).code).toBe("bad-doc");
    const ghost = client(d);
    ghost.pushKey = c4.pushKey;
    ghost.pushKeyId = c4.pushKeyId;
    expect((await ghost.call("status")).code).toBe("unknown-push");
    const stranger = loadOrCreateCallerKey(join(d.dir, "stranger.pem"));
    const refused = await client(d, stranger).call("hello");
    expect(refused.rpc?.code).toBe(-32001);
    expect((await client(d).raw({ op: "plan" })).response.error.code).toBe(-32602);

    const wire = d.wire.slice(wireStart);
    expect(wire.length).toBeGreaterThan(10);
    const allFiles = { ...FILES, "extra-secret-plan.txt": "delta-sample-zyxwvutsrqponmlk", "site/plans/q3-budget-final.txt": "someone else changed it meanwhile 1234567890" };
    expect(leaks(wire, allFiles, ["site2", "inner-handler"])).toEqual([]);
    // and the device's log says what the gateway never hears, without the people on the wire hearing it
    expect(d.stderr.join("")).not.toContain("CONTENT-SAMPLE");
  }, 120_000);

  test("the error paths that carry a path or a name in their answer stay sealed too: invalid-path, type-conflict, a mass delete, an internal error that names a path, an unfinished push's backups, and hello's root", async () => {
    const d = await device();
    const files: Record<string, string> = {
      "blocker-dir/inner-file-name.txt": "INNER-CONTENT-0123456789-abcdef",
      "bulk-mirror/keep-this-one.txt": "KEEP-CONTENT-0123456789-abcdef",
      "forged-target.txt": "FORGED-CONTENT-0123456789-abcdef",
    };
    for (let i = 0; i < 201; i++) files[`bulk-mirror/surplus-${String(i).padStart(3, "0")}.txt`] = `surplus ${i}`;
    writeTree(d.root, files);
    const wireStart = d.wire.length;
    const end = async (c: Client): Promise<void> => void (await c.call("abort"));

    // invalid-path: a forged manifest for the reserved area
    const a = client(d);
    await a.plan({ "fine-name.txt": "FINE-CONTENT-0123456789-abcdef" });
    const forged = a.buildManifest({ mutate: (x) => (x.entries[0]!.path = ".prime-push/forged-journal-name.json") });
    await a.upload(forged.objects);
    expect((await a.call("apply", { doc: { inline: forged.envelope.toString("base64url") }, waitMs: 20_000 })).code).toBe("invalid-path");
    await end(a);

    // type-conflict: a file planned where a directory is
    const b = client(d);
    const pb = await b.plan({ "blocker-dir": "NOW-A-FILE-0123456789-abcdef" }, { force: true });
    expect(pb.body!.verdicts[0][1]).toBe("type-conflict");
    expect((await b.applyPlanned()).code).toBe("type-conflict");
    await end(b);

    // a mass delete the device refuses
    const m = client(d);
    await m.plan({ "bulk-mirror/keep-this-one.txt": files["bulk-mirror/keep-this-one.txt"]! }, { delete: true });
    expect((await m.applyPlanned()).code).toBe("limits");
    await end(m);

    // an internal error whose own text names a path of the device
    const e = client(d);
    await e.hello();
    rmSync(pushDirOf(d.root, e.pushId), { recursive: true });
    const internal = await e.plan({ "any-name.txt": "ANY-CONTENT-0123456789-abcdef" });
    expect(internal).toMatchObject({ status: "refused", code: "internal" });
    expect(String(internal.body!.detail)).toContain(d.root);

    // an unfinished push: hello says where its originals are (relative to the root), sealed
    const planted = newPushId();
    mkdirSync(join(pushDirOf(d.root, planted), "b"), { recursive: true });
    writeJournal(gitDirOf(d.root), { v: 1, pushId: planted, phase: "anomaly", exp: Date.now() + 1e9, root: "0".repeat(32), publisher: "", builtOn: 0, docs: [], items: [], startedAt: Date.now() });
    await sleep(50);
    const h = await client(d).call("hello");
    expect(h).toMatchObject({ status: "refused", code: "unfinished-push" });
    expect(h.body!.unfinished[0].backups).toContain(planted);

    const wire = d.wire.slice(wireStart);
    expect(wire.length).toBeGreaterThan(20);
    const probes = [d.root, d.dir, basename(d.dir), basename(d.root), planted, "forged-journal-name", ".prime-push/", "backups"];
    expect(leaks(wire, { ...files, "fine-name.txt": "FINE-CONTENT-0123456789-abcdef", "any-name.txt": "ANY-CONTENT-0123456789-abcdef" }, probes)).toEqual([]);
    expect(d.stderr.join("")).not.toContain("INNER-CONTENT");
  }, 120_000);

  test("an outsider changes nothing: -32001, no .prime-push, the same listing; so does an unsigned call, an altered frame, and a replayed one", async () => {
    const d = await device();
    writeTree(d.root, { "keep.txt": "keep" });
    const before = readdirSync(d.root).sort();
    const stranger = loadOrCreateCallerKey(join(d.dir, "stranger.pem"));
    const out = client(d, stranger);
    expect((await out.call("hello")).rpc?.code).toBe(-32001);
    const unsigned = client(d);
    const u = await unsigned.raw({ op: "hello" }, { noKey: true });
    expect(u.response.error.code).toBe(-32001);
    expect(readdirSync(d.root).sort()).toEqual(before);

    // a frame altered after it was signed does not run
    const c = client(d);
    const hello = await c.hello();
    expect(hello.status).toBe("ready");
    const altered = await c.raw({ op: "status" }, { tamper: (raw: string) => raw.replace("status", "abort") });
    expect(altered.response.error?.code).toBe(-32001);
    expect((await c.call("status")).status).toBe("open");

    // a call that ran is not run again from the same nonce
    const data = Buffer.alloc(100, 5).toString("base64url");
    const name = "c-" + "a".repeat(64);
    const first = await c.raw({ op: "put", name, offset: 0, total: 200, data }, { nonce: "replayreplayreplayrepl" });
    expect(first.response.result.structuredContent.have).toBe(100);
    const again = await c.raw({ op: "put", name, offset: 100, total: 200, data }, { nonce: "replayreplayreplayrepl" });
    expect(again.response.error.code).toBe(-32001);
    expect((await c.call("put", { name, offset: 100, total: 200, data })).have).toBe(200);
    expect(existsSync(join(d.root, ".prime-push"))).toBe(true); // the hello of the owner made it
    const other = await device();
    writeTree(other.root, { "keep.txt": "keep" });
    const o = client(other, loadOrCreateCallerKey(join(other.dir, "stranger.pem")));
    await o.call("hello");
    expect(existsSync(join(other.root, ".prime-push"))).toBe(false);
  }, 120_000);

  test("the tunnel keeps answering during a push: a ping is never slower than 2 s while the child scans and applies, nor during a long status poll", async () => {
    const d = await device({ env: { PRIME_DEVICE_PUSH_TEST_SLOW_MS: "250" } });
    const files = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`d${i % 6}/f${i}.txt`, `old ${i}`]));
    writeTree(d.root, files);
    const c = client(d);
    const next = Object.fromEntries(Object.entries(files).map(([k, v], i) => [k, i < 6 ? v.replace("old", "new") : v]));
    const rtts: number[] = [];
    let busy = true;
    const pinger = (async () => {
      while (busy) {
        rtts.push(await d.ping());
        await sleep(20);
      }
    })();
    const p = await c.plan(next, { delete: true, waitMs: 0 });
    expect(p.status).toBe("running");
    // a status that waits holds nothing up either
    const waited = c.call("status", { waitMs: 3000 });
    for (;;) {
      const s = await c.call("status", { waitMs: 500 });
      if (s.status === "planned") {
        c.adopt(s);
        break;
      }
    }
    await waited;
    const m = c.buildManifest();
    await c.upload(m.objects);
    expect((await c.call("apply", { doc: { inline: m.envelope.toString("base64url") }, waitMs: 0 })).status).toBe("running");
    for (;;) {
      const s = await c.call("status", { waitMs: 1000 });
      if (s.status === "applied") break;
      expect(s.status).toBe("running");
    }
    busy = false;
    await pinger;
    expect(rtts.length).toBeGreaterThan(10);
    expect(Math.max(...rtts)).toBeLessThan(2000);
  }, 180_000);

  test("the gates are the same in the real stack: no root and a disallowed tool are push-off, with a fixed reason", async () => {
    const none = await device({ pushRoot: null });
    const r = await client(none).call("hello");
    expect(r.rpc?.data).toEqual({ code: "push-off", reason: "no-push-root" });
    const denied = await device({ args: ["--disallowed-tools", "bash,prime.push"] });
    expect((await client(denied).call("hello")).rpc?.data.reason).toBe("disallowed");
    expect(JSON.stringify(r.raw)).not.toContain(none.dir);
  }, 120_000);

  test("a root that holds the callers file is refused with one log line, and the reply says that it was refused, in a word, and never where", async () => {
    // the root is the directory the callers file and the caller state are in
    const d = await device({ pushRoot: "config" });
    const r = await client(d).call("hello");
    expect(r.rpc?.data).toEqual({ code: "push-off", reason: "root-refused", rootRefusal: "trust-directory" });
    expect(JSON.stringify(r.raw)).not.toContain(d.dir);
    const lines = d.stderr.join("").split("\n").filter((l) => l.includes("device push is off"));
    expect(lines.length).toBe(1);
  }, 60_000);

  test("a key limited to other tools cannot push; one allowed prime.push can, and nothing else", async () => {
    const d = await device({ tools: ["ping"] });
    const limited = await client(d).call("hello");
    expect(limited.rpc?.code).toBe(-32001);
    expect(existsSync(join(d.root, ".prime-push"))).toBe(false);
    const key2 = loadOrCreateCallerKey(join(d.dir, "pushonly.pem"));
    addCaller(d.callers, { pub: key2.publicKey, tools: ["prime.push"] });
    const c = client(d, key2);
    expect((await c.hello()).status).toBe("ready");
    const bash = await d.send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "bash", arguments: { command: "id" } } }, { key: key2 });
    expect(bash.response.error.code).toBe(-32001);
  }, 60_000);

  test("every call is journaled in the activity log as prime.push, with the key that signed it and never the arguments", async () => {
    const d = await device({ activityLog: true });
    const c = client(d);
    await c.hello();
    await c.plan({ "secret-file-name.txt": "x" });
    const file = join(d.dir, "activity.jsonl");
    for (let i = 0; i < 60 && !existsSync(file); i++) await sleep(100);
    await sleep(300);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const pushes = lines.filter((l) => l.tool === "prime.push");
    expect(pushes.length).toBeGreaterThanOrEqual(2);
    expect(pushes.every((l) => l.caller === d.caller.keyId)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain("secret-file-name");
  }, 60_000);
});
