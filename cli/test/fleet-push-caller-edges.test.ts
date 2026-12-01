// What a push does when it ends in an unclear way: an answer that cannot be believed after the apply was sent, a push the primary holds or is publishing,
// a resume file met by a surface with other rules, and the id a surface is told.
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, realpathSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";

import { rosterHeadWire } from "../src/fleet-push-apply.ts";
import { ClientCaller } from "../src/fleet-push-cli.ts";
import { PushError, abortPush, pushToFleet, type PushDeps } from "../src/fleet-push.ts";
import { PushTool } from "../src/fleet-push-tool.ts";
import { callerWorld, signedAs, type CallerWorld } from "./helpers/push-caller-world.ts";
import { FLEET, PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: Array<{ w: PushWorld; c: CallerWorld }> = [];
async function setup(over: Partial<PushDeps> = {}): Promise<{ w: PushWorld; c: CallerWorld }> {
  const w = new PushWorld();
  await w.firstSnapshot();
  const c = callerWorld(w, over);
  worlds.push({ w, c });
  return { w, c };
}
afterEach(() => {
  for (const { w, c } of worlds.splice(0)) {
    c.cleanup();
    w.close();
  }
});

const resumeIds = (c: CallerWorld): string[] => readdirSync(c.storeDir).filter((n) => /^[A-Za-z0-9_-]{22}\.json$/.test(n)).map((n) => n.replace(/\.json$/, ""));
const toolFor = (c: CallerWorld, roots: string[], deps: Partial<PushDeps> = {}): PushTool =>
  new PushTool({ roots, cwd: roots[0]!, home: join(roots[0]!, "no-home"), note: () => undefined, open: async (_f, io) => ({ ...c.deps, ...deps, resolveSrc: io.resolveSrc, onProgress: io.onProgress, allowSecret: false }) });

describe("an answer that cannot be believed after the apply was sent", () => {
  test("keeps the resume file: the primary may have applied the push, and --resume and --abort must still know it", async () => {
    const { c } = await setup();
    let applied = false;
    c.caller.meddle.answer = (op, sc) => {
      if (op === "apply") applied = true;
      if (op !== "status") return sc;
      const a = String(sc.answer ?? "");
      const at = a.length - 10;
      return a ? { ...sc, answer: a.slice(0, at) + (a[at] === "A" ? "B" : "A") + a.slice(at + 1) } : { ...sc, status: "running" };
    };
    const dir = c.src("forged-status", { "a.txt": "A\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(applied).toBe(true);
    expect(err.code).toBe("unauthenticated");
    expect(err.pushId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(resumeIds(c)).toEqual([err.pushId!]);
  });

  test("before the apply was sent, a push that cannot go on leaves nothing to resume", async () => {
    const w = new PushWorld({}, { files: { "README.md": "hello\n", "thing/inner.txt": "i\n" } });
    await w.firstSnapshot();
    const c = callerWorld(w);
    worlds.push({ w, c });
    const dir = c.src("early", { thing: "now a file\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("type-conflict");
    expect(resumeIds(c)).toEqual([]);
  });

  test("a verified refusal ends the push for good: its resume file goes", async () => {
    const { w, c } = await setup();
    c.deps.caller = signedAs(w, c, "apply", { status: "refused", code: "conflict", paths: ["a.txt"] });
    const dir = c.src("refused", { "a.txt": "A\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("conflict");
    expect(resumeIds(c)).toEqual([]);
  });
});

describe("a push the primary holds, or is publishing", () => {
  test("held: not published, and the error names the id to resume with", async () => {
    const { w, c } = await setup();
    c.deps.caller = signedAs(w, c, "status", { status: "held", code: "unresolved" });
    const dir = c.src("held", { "a.txt": "A\n" });
    const err = (await pushToFleet(c.deps, { src: dir, dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("held");
    expect(err.message).toMatch(/not published: dev-a is holding it/);
    expect(err.pushId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(resumeIds(c)).toEqual([err.pushId!]);
  });

  test("held, through the tool: the result names the id to resume with", async () => {
    const { w, c } = await setup();
    c.deps.caller = signedAs(w, c, "status", { status: "held", code: "unresolved" });
    const tool = toolFor(c, [realpathSync.native(c.srcRoot)]);
    const r = await tool.call(FLEET, { src: c.src("held2", { "b.txt": "B\n" }), dest: "", wait_s: 60 });
    expect(r.isError).toBe(true);
    const id = r.structuredContent!.pushId as string;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(r.content[0]!.text).toContain(id);
  });

  test("--abort of a push that is being published says so, and keeps the push", async () => {
    const { w, c } = await setup();
    const dir = c.src("publishing", { "a.txt": "A\n" });
    await pushToFleet({ ...c.deps, hooks: { afterApplySent: () => { throw new PushError("network", "cut"); } } }, { src: dir, dest: "" }).catch(() => undefined);
    const [id] = resumeIds(c);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const deps = { ...c.deps, caller: signedAs(w, c, "abort", { status: "running", phase: "publishing", bytes: 0 }) };
    const said = await abortPush(deps, id!);
    expect(said).toMatchObject({ pushId: id, status: "running", seq: null });
    expect(resumeIds(c)).toEqual([id!]);
  });
});

describe("the tool of prime serve and a push that was started elsewhere", () => {
  test("a resume file whose source is outside the roots is not read, also when the push has to be sent again", async () => {
    const { w, c } = await setup();
    const outside = c.src("outside-root", { "private.txt": "outside the push root\n" });
    const root = c.src("the-root", { "x.txt": "x\n" });
    // The push was cut after its apply was sent; then the primary says it cannot read the documents, so the source would be read again.
    await pushToFleet({ ...c.deps, hooks: { afterApplySent: () => { throw new PushError("network", "cut"); } } }, { src: outside, dest: "" }).catch(() => undefined);
    const [id] = resumeIds(c);
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const tool = toolFor(c, [realpathSync.native(root)], { caller: signedAs(w, c, "apply", { status: "refused", code: "bad-doc" }) });
    const r = await tool.call(FLEET, { resume: id, wait_s: 60 });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ code: "outside-push-root" });
    expect(w.state().pushLedger?.pushes ?? []).toEqual([]);
  });

  test("--allow-secret of the command line does not carry over into the tool", async () => {
    const { c } = await setup();
    const dir = c.src("allow", { "ok.txt": "ok\n", "creds.txt": "api_key = 'sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaa'\n" });
    await pushToFleet({ ...c.deps, hooks: { afterBatch: () => { throw new PushError("network", "cut"); } } }, { src: dir, dest: "", allowSecret: ["creds.txt"] }).catch(() => undefined);
    const [id] = resumeIds(c);
    const seen: Array<readonly string[] | undefined> = [];
    const tool = toolFor(c, [realpathSync.native(c.srcRoot)], { hooks: undefined });
    // Resumed by the tool, the push is made without the option: the file with a secret is left out.
    const r = await tool.call(FLEET, { resume: id, wait_s: 60 });
    void seen;
    const left = (r.structuredContent as { skipped?: Array<{ path: string }> }).skipped ?? [];
    expect(left.map((x) => x.path)).toContain("creds.txt");
  });

  test("the answer to a push that outlasts wait_s names the push, even when nothing has been reported yet", async () => {
    const { c } = await setup();
    const dir = c.src("slow", { "a.txt": "A\n" });
    writeFileSync(join(dir, "b.txt"), "B\n");
    const slow = { roster: async (f: boolean) => { await new Promise((r) => setTimeout(r, 400)); return c.deps.roster(f); } };
    const tool = toolFor(c, [realpathSync.native(c.srcRoot)], slow);
    const real = globalThis.setTimeout;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => real(fn, ms === 5000 ? 30 : ms, ...rest)) as typeof setTimeout;
    let r;
    try {
      r = await tool.call(FLEET, { src: dir, dest: "", wait_s: 5 });
    } finally {
      globalThis.setTimeout = real;
    }
    expect(r.structuredContent).toMatchObject({ status: "running" });
    expect(r.structuredContent!.pushId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const done = await tool.call(FLEET, { resume: r.structuredContent!.pushId as string, wait_s: 60 });
    expect(done.structuredContent).toMatchObject({ status: "published" });
  });
});

describe("the call to the primary through the client", () => {
  const client = (reply: { result?: unknown; nonce?: string; member?: string }) =>
    new ClientCaller({ callToolDetailed: async () => reply, resetMember: () => undefined } as never);

  test("an answer that is not a push answer, or that names no member or nonce, is not passed on", async () => {
    for (const reply of [{ result: {}, nonce: "n", member: "m" }, { result: { structuredContent: { a: 1 } }, member: "m" }, { result: { structuredContent: { a: 1 } }, nonce: "n" }, { result: { structuredContent: [1] }, nonce: "n", member: "m" }]) {
      const err = (await client(reply).call({}, { timeoutMs: 1, fresh: false }).catch((e: unknown) => e)) as PushError;
      expect(err).toBeInstanceOf(PushError);
      expect(err.code).toBe("push-unavailable");
    }
    expect(await client({ result: { structuredContent: { a: 1 } }, nonce: "n", member: "m" }).call({}, { timeoutMs: 1, fresh: false })).toEqual({ structured: { a: 1 }, nonce: "n", member: "m" });
  });
});

describe("an answer that is signed by the member and still not one to act on", () => {
  const chunkObjects = (w: PushWorld): string[] => [...w.store.objects.keys()].filter((n) => n.startsWith("c-"));
  const head = (w: PushWorld) => rosterHeadWire(w.roster.head);

  test("a hello that names a roster this machine has not verified is refused before anything is read", async () => {
    const { w, c } = await setup();
    c.deps.caller = signedAs(w, c, "hello", { status: "ready", rosterHead: { n: 999, hash: "ab".repeat(32) }, caps: ["push1"], limits: {} });
    const err = (await pushToFleet(c.deps, { src: c.src("h1", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("roster-stale");
    expect(chunkObjects(w)).toEqual([]);
  });

  test("a hello of a member that does not advertise push is refused as such", async () => {
    const { w, c } = await setup();
    c.deps.caller = signedAs(w, c, "hello", { status: "ready", rosterHead: head(w), caps: [], limits: {} });
    const err = (await pushToFleet(c.deps, { src: c.src("h2", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("push-unavailable");
    expect(err.message).toMatch(/does not advertise push/);
  });

  test("a plan answer that is signed and not valid for the plan is refused, and nothing is uploaded", async () => {
    const { w, c } = await setup();
    // right head, right member, but its verdicts do not cover the plan's entries
    c.deps.caller = signedAs(w, c, "plan", { status: "planned", v: 1, rosterHead: head(w), headSeq: 1, dest: { kind: null }, verdicts: [], deletes: [], projected: { wholeBytes: 1, limit: 100, ok: true }, limits: { files: 20000, bytes: 1 << 29, fileBytes: 1 << 28 } });
    const err = (await pushToFleet(c.deps, { src: c.src("p1", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("unauthenticated");
    expect(chunkObjects(w)).toEqual([]);
    expect(w.gateway.head!.seq).toBe(1);
  });

  test("a published answer with no snapshot, or for another content than this push's, or that says nothing of which, is not a success", async () => {
    const attempt = async (body: Record<string, unknown>): Promise<PushError> => {
      const { w, c } = await setup();
      c.deps.caller = signedAs(w, c, "apply", body);
      return (await pushToFleet(c.deps, { src: c.src("pub", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    };
    const noSeq = await attempt({ status: "published", root32: "0".repeat(32) });
    expect(noSeq.code).toBe("unauthenticated");
    expect(noSeq.message).toMatch(/published, but with no snapshot/);
    expect((await attempt({ status: "published", seq: 9, root32: "0".repeat(32) })).code).toBe("pushid-reused");
    const unsaid = await attempt({ status: "published", seq: 9 });
    expect(unsaid.code).toBe("unauthenticated");
    expect(unsaid.message).toMatch(/does not say which push it is for/);
  });

  test("an answer of a member that the roster lists as a viewer is not believed", async () => {
    const { w, c } = await setup();
    c.deps.roster = async () => ({ ...w.roster, tenures: w.roster.tenures.map((t) => (t.device === "dev-a" ? { ...t, role: "viewer" as const } : t)) });
    const err = (await pushToFleet(c.deps, { src: c.src("v1", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
    expect(err.code).toBe("unauthenticated");
  });

  test("what is sealed is sealed to the members that are not viewers, and to no viewer", async () => {
    const { w, c } = await setup();
    const viewerKey = generateKeyPairSync("x25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
    const dev = w.roster.tenures.find((t) => t.device === "dev-a")!;
    c.deps.roster = async () => ({ ...w.roster, tenures: [...w.roster.tenures, { ...dev, device: "dev-v", xpub: viewerKey, role: "viewer" as const }] });
    await pushToFleet(c.deps, { src: c.src("w1", { "a.txt": "A\n" }), dest: "" });
    // The documents as they went to the primary (inline in the call: they are small).
    const putDocs = c.caller.calls.map((x) => (x.args.doc as { inline?: string } | undefined)?.inline).filter((t): t is string => typeof t === "string").map((t) => Buffer.from(t, "base64url"));
    expect(putDocs.length).toBeGreaterThanOrEqual(2);
    for (const bytes of putDocs) {
      const kind = putDocs.indexOf(bytes) === 0 ? "plan" : "manifest";
      const text = bytes.toString("utf8");
      expect(text).toContain('"dev-a"');
      expect(text).not.toContain("dev-v");
      void kind;
    }
  });
});
