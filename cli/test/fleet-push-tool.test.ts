// The `push` tool of `prime serve`: listed for a fleet, answered here (a tool of the fleet with the same name loses), limited to the push roots,
// and a push that outlasts the wait goes on in the background until it is asked for again.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GatewayClient } from "../src/client.ts";
import { PushTool, PUSH_TOOL } from "../src/fleet-push-tool.ts";
import type { PushDeps } from "../src/fleet-push.ts";
import { AggregateServer } from "../src/serve.ts";
import { callerWorld, ELSEWHERE, type CallerWorld } from "./helpers/push-caller-world.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function world(over: Partial<PushDeps> = {}): Promise<{ w: PushWorld; c: CallerWorld; root: string; tool: PushTool; progress: Array<Record<string, unknown>>; notes: string[] }> {
  const w = new PushWorld();
  await w.firstSnapshot();
  const c = callerWorld(w, over);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "push-tool-")));
  cleanups.push(() => {
    c.cleanup();
    w.close();
    rmSync(root, { recursive: true, force: true });
  });
  const progress: Array<Record<string, unknown>> = [];
  const notes: string[] = [];
  const tool = new PushTool({
    roots: [root],
    cwd: root,
    home: join(root, "no-home"),
    note: (t) => notes.push(t),
    progress: (token, p) => progress.push({ token, ...p }),
    open: async (_fleet, io) => ({ ...c.deps, resolveSrc: io.resolveSrc, onProgress: io.onProgress, note: io.note }),
  });
  return { w, c, root, tool, progress, notes };
}

describe("the push tool", () => {
  test("copies a file from inside the root, and says it in text and in structured content", async () => {
    const { w, root, tool } = await world();
    writeFileSync(join(root, "a.txt"), "A\n");
    const r = await tool.call("acme", { src: "a.txt", dest: "docs/a.txt" });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ ok: true, status: "published", seq: 2, files: { added: 1 } });
    expect(r.content[0]!.text).toMatch(/^pushed to acme as snapshot 2/);
    expect(w.read("docs/a.txt")).toBe("A\n");
  });

  test("a source outside the roots, in a sensitive directory or not there is refused before anything is asked of the fleet", async () => {
    const { c, root, tool } = await world();
    mkdirSync(join(root, "no-home", ".ssh"), { recursive: true });
    writeFileSync(join(root, "no-home", ".ssh", "id"), "k");
    for (const [src, code] of [["..", "outside-push-root"], [ELSEWHERE, "outside-push-root"], ["nope", "not-found"]] as const) {
      const r = await tool.call("acme", { src, dest: "x" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ ok: false, code });
    }
    const sensitive = new PushTool({ roots: [join(root, "no-home")], cwd: root, home: join(root, "no-home"), note: () => {}, open: async (_f, io) => ({ ...c.deps, resolveSrc: io.resolveSrc }) });
    const r = await sensitive.call("acme", { src: join(root, "no-home", ".ssh"), dest: "x" });
    expect(r.structuredContent).toMatchObject({ ok: false, code: "sensitive-directory" });
    expect(c.caller.calls).toEqual([]);
  });

  test("arguments are checked: src and dest, types, resume", async () => {
    const { tool } = await world();
    for (const args of [{}, { src: "a" }, { src: 1, dest: "x" }, { src: "a", dest: "x", delete: "yes" }, { src: "a", dest: "x", exclude: "*.log" }, { resume: "short" }, { src: "a", dest: "x", wait_s: 1.5 }]) {
      const r = await tool.call("acme", args);
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "usage" });
    }
  });

  test("a push that outlasts the wait answers running with its id, and resume waits for it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { w, root, tool } = await world({ hooks: { afterApplySent: () => gate } });
    writeFileSync(join(root, "a.txt"), "A\n");
    // The smallest wait is 5 s: use a clock that does not wait that long.
    const real = globalThis.setTimeout;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => real(fn, ms === 5000 ? 1500 : ms, ...rest)) as typeof setTimeout;
    let first;
    try {
      first = await tool.call("acme", { src: "a.txt", dest: "", wait_s: 5 }, "tok-1");
    } finally {
      globalThis.setTimeout = real;
    }
    expect(first.structuredContent).toMatchObject({ ok: true, status: "running", phase: "apply" });
    const id = first.structuredContent!.pushId as string;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(first.content[0]!.text).toContain(`{"resume":"${id}"}`);
    release();
    const second = await tool.call("acme", { resume: id });
    expect(second.structuredContent).toMatchObject({ status: "published", pushId: id });
    expect(w.read("a.txt")).toBe("A\n");
  });

  test("a push that was cut short names its id, and resuming it is judged by the push roots again", async () => {
    const { root, tool, c } = await world({ hooks: { afterBatch: () => { throw new Error("the connection dropped"); } } });
    writeFileSync(join(root, "a.txt"), "A\n");
    const cut = await tool.call("acme", { src: "a.txt", dest: "" });
    expect(cut.isError).toBe(true);
    const id = cut.structuredContent!.pushId as string;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(cut.content[0]!.text).toContain(`{"resume":"${id}"}`);
    // A tool of another server, whose roots are elsewhere, is given that id: the source in the resume file is outside its roots.
    const elsewhere = new PushTool({ roots: [join(root, "no-home")], cwd: root, home: join(root, "no-home"), note: () => {}, open: async (_f, io) => ({ ...c.deps, resolveSrc: io.resolveSrc }) });
    const refused = await elsewhere.call("acme", { resume: id });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ ok: false, code: "outside-push-root" });
  });

  test("a failure is a tool error that says what to do", async () => {
    const { root, tool, c } = await world();
    writeFileSync(join(root, "a.txt"), "A\n");
    (c.deps.gateway as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async () => new Response(JSON.stringify({ error: "x", code: "push-off" }), { status: 503 })) as unknown as typeof fetch;
    const r = await tool.call("acme", { src: "a.txt", dest: "" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("prime serve: acme: push: push is turned off on this gateway");
    expect(JSON.parse(JSON.stringify(r.structuredContent))).toMatchObject({ ok: false, code: "push-off" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("A\n");
  });
});

describe("prime serve with a fleet", () => {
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

  test("<fleet>__push is listed, and answered here: the push of the fleet's own is dropped, with one note", async () => {
    const { tool } = await world();
    const calls: string[] = [];
    const notes: string[] = [];
    const server = new AggregateServer({
      deviceIds: ["acme", "plain"],
      clientFor: (id) => fakeClient(id === "acme" ? [{ name: "push" }, { name: "shell" }] : [{ name: "push" }], calls),
      version: "t",
      note: (t) => notes.push(t),
      listTtlMs: 0,
      push: { fleetOf: (id) => (id === "acme" ? "acme" : undefined), tool },
    });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string; description: string }>;
    expect(listed.map((t) => t.name).sort()).toEqual(["acme__push", "acme__shell", "plain__push"]);
    expect(listed.find((t) => t.name === "acme__push")!.description).toBe(`[acme] ${PUSH_TOOL.description}`);
    expect(listed.find((t) => t.name === "plain__push")!.description).toBe("[plain] push");
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(notes.filter((n) => n.includes("acme has a tool called push")).length).toBe(1);
    const refused = (await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "acme__push", arguments: { src: ELSEWHERE, dest: "x" } } })) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toMatch(/outside push root/);
    await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "plain__push", arguments: {} } });
    expect(calls).toEqual(["push"]);
  });

  test("with no push configured (no root, push off) the fleet keeps its own tools and gets no local push", async () => {
    const calls: string[] = [];
    const server = new AggregateServer({ deviceIds: ["acme"], clientFor: () => fakeClient([{ name: "push" }], calls), version: "t", note: () => {}, listTtlMs: 0 });
    const listed = ((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as any).result.tools as Array<{ name: string }>;
    expect(listed.map((t) => t.name)).toEqual(["acme__push"]);
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "acme__push", arguments: {} } });
    expect(calls).toEqual(["push"]);
  });
});
