// The places where a push meets the rest of the agent: what a space does when it stops offering push while a push is in flight, how podman's answer is
// kept, what a round does for a push whose tree did not change, and what a push's publish records.
import { afterEach, describe, expect, test } from "bun:test";

import { notePushPublished, noteCapsDrift, round } from "../src/fleet-daemon.ts";
import { readPublishNotes } from "../src/fleet-publish-notes.ts";
import { capsOfSpace, lastPodmanInfo, warmPushCaps } from "../src/fleet-push-host.ts";
import { updateFleetState } from "../src/fleets.ts";
import { ENTRYPOINT_VERSION } from "../src/spaces.ts";
import { listJournals } from "../src/push/apply-fs.ts";
import { PushError, pushToFleet } from "../src/fleet-push.ts";
import { callerWorld, signedAs } from "./helpers/push-caller-world.ts";
import { PushWorld } from "./helpers/push-world.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const worlds: PushWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inline = (d: Buffer) => ({ doc: { inline: d.toString("base64url") } });

function loopOf(w: PushWorld) {
  // What a round reads of a space; the agent's own type is not exported whole.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loop: any = {
    ...w.loop,
    space: { secret_dir: w.secretDir },
    dirty: true,
    claim: false,
    claimAt: 0,
    headDirty: false,
    lastHeadCheck: 0,
    lastPublish: 0,
    lastCheck: 0,
    primary: true,
    lastBootstrap: Date.now(),
    timing: {},
    paused: false,
    events: { connected: true },
    push: { engine: w.engine, stop() {} },
  };
  return loop;
}

describe("a space that stops offering push while a push is in flight", () => {
  test("still answers the status and the abort of that push; only what starts something is refused", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const realLedger = w.env.headLedger;
    let n = 0;
    w.env.headLedger = async () => {
      if (++n === 2) await sleep(300);
      return realLedger();
    };
    const b = w.build([{ path: "a.txt", content: "a\n" }]);
    await w.call("plan", b, inline(b.planDoc));
    n = 0;
    const accepted = await w.call("apply", b, inline(b.manifestDoc));
    expect(accepted?.status).toBe("accepted");
    w.offers = false; // e.g. the question put to podman failed
    const status = await w.call("status", b, {});
    expect(status?.code).not.toBe("push-unavailable");
    expect(["accepted", "running", "published"]).toContain(status?.status ?? "");
    // What would start another push is refused.
    const again = w.build([{ path: "b.txt", content: "b\n" }]);
    const hello = await w.call("hello", again, {});
    expect(hello).toMatchObject({ status: "refused", code: "push-unavailable" });
    expect((await w.call("plan", again, inline(again.planDoc)))?.code).toBe("push-unavailable");
    w.offers = true;
    expect((await w.settle(b))?.status).toBe("published");
  });
});

describe("podman's answer about the uid map", () => {
  test("the last good answer is kept when asking again fails, and the next question is not asked at once", async () => {
    // (push is not offered on Windows: nothing is asked of podman there)
    if (process.platform === "win32") return;
    const space = {};
    const loop = { space, runtime: { kind: "podman" } as never };
    const seen: string[] = [];
    const ask = (answer: unknown) => async () => {
      seen.push("asked");
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const t0 = Date.now();
    const good = { host: { idMappings: { uidmap: [{ container_id: 0, host_id: 1000, size: 1 }] } } };
    await warmPushCaps(loop, t0, ask(good));
    expect(lastPodmanInfo(loop)).toEqual(good);
    const afterFirst = seen.length;
    // Later than the time to live: it is asked again, and it fails.
    await warmPushCaps(loop, t0 + 11 * 60_000, ask(new Error("podman is busy")));
    await sleep(20);
    expect(seen.length).toBe(afterFirst + 1);
    expect(lastPodmanInfo(loop)).toEqual(good);
    // The failure did not become "no answer": inside the short time before it is asked again nothing is asked, and the good answer is still used.
    await warmPushCaps(loop, Date.now() + 10_000, ask(new Error("again")));
    expect(seen.length).toBe(afterFirst + 1);
    expect(lastPodmanInfo(loop)).toEqual(good);
  });
});

describe("a round for a push whose tree is the one the fleet holds", () => {
  test("is still published: the written push waits for its ledger entry, which only a publish gives it", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    w.env.hooks = {
      afterWrite: () => {
        throw new Error("the agent was killed");
      },
    };
    const { b } = await w.push([{ path: "a.txt", content: "a\n" }]);
    w.env.hooks = undefined;
    expect(listJournals(w.gitDir).journals.map((j) => j.phase)).toEqual(["written"]);
    // The member's record says the tree it holds is this one already (a push that was published but whose ledger entry was not recorded).
    const tree = await w.env.treeNow();
    updateFleetState(w.configPath, "acme", "a", { tree: typeof tree === "string" ? tree : (tree as { tree?: string }).tree } as never);
    const said: string[] = [];
    await round(loopOf(w), { heartbeatMs: 5000, backstopMs: 0, settleMs: 0 }, (what) => void said.push(what));
    expect(w.state().pushLedger?.pushes.map((e) => e[0])).toEqual([b.pushId]);
    expect(listJournals(w.gitDir).journals).toEqual([]);
  });
});

describe("the publish of a push", () => {
  test("looks at the size of the tree as a round's publish does", () => {
    const w = new PushWorld();
    worlds.push(w);
    const loop = loopOf(w);
    notePushPublished(loop, { seq: 2, manifestKey: "", treeSize: { bytes: 95, cap: 100, top: [] } });
    expect(readPublishNotes(w.paths.keyFile).headroom).toMatchObject({ level: "near", bytes: 95, cap: 100 });
    notePushPublished(loop, { seq: 3, manifestKey: "", treeSize: { bytes: 101, cap: 100, top: [] } });
    expect(readPublishNotes(w.paths.keyFile).headroom?.level).toBe("over");
  });
});

describe("a primary that has another push waiting to be published", () => {
  test("the primary answers a second push with push-waiting (not head-moved) while the first waits for its publish", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    w.env.hooks = {
      afterWrite: () => {
        throw new Error("the agent was killed");
      },
    };
    await w.push([{ path: "a.txt", content: "a\n" }]);
    w.env.hooks = undefined;
    const { done } = await w.push([{ path: "b.txt", content: "b\n" }]);
    expect(done).toMatchObject({ status: "retry", code: "push-waiting" });
  });

  test("says so with its own code, and the caller gives up after a few tries and says why, instead of asking for ever", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const c = callerWorld(w);
    try {
      c.deps.caller = signedAs(w, c, "apply", { status: "retry", code: "push-waiting", retryAfterMs: 1 });
      const err = (await pushToFleet(c.deps, { src: c.src("waiting", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
      expect(err).toBeInstanceOf(PushError);
      expect(err.code).toBe("push-waiting");
      expect(err.message).toMatch(/has another push written that waits to be published/);
    } finally {
      c.cleanup();
    }
  });
});

describe("the places a primary has for pushes", () => {
  test("a push that was only planned lets its place go after a few minutes, and a busy answer says when one frees up", async () => {
    let t = Date.now();
    const w = new PushWorld({ now: () => t });
    worlds.push(w);
    await w.firstSnapshot();
    const planned = [];
    for (let i = 0; i < 4; i++) {
      const b = w.build([{ path: `f${i}.txt`, content: "x\n" }]);
      expect((await w.call("plan", b, inline(b.planDoc)))?.status).toBe("planned");
      planned.push(b);
    }
    const fifth = w.build([{ path: "f5.txt", content: "x\n" }]);
    const busy = await w.call("plan", fifth, inline(fifth.planDoc));
    expect(busy).toMatchObject({ status: "refused", code: "busy" });
    // The outbox keeps the clear retry-after next to the signed answer.
    const clear = w.outAnswer(fifth.pushId) as { retryAfterMs?: number } | undefined;
    expect(clear?.retryAfterMs).toBeGreaterThan(0);
    expect(clear?.retryAfterMs).toBeLessThanOrEqual(3 * 60_000);
    t += 4 * 60_000;
    expect((await w.call("plan", fifth, inline(fifth.planDoc)))?.status).toBe("planned");
  });

  test("a session that is asked about again keeps its place; one that is aborted gives it up at once", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const bs = [];
    for (let i = 0; i < 4; i++) {
      const b = w.build([{ path: `g${i}.txt`, content: "x\n" }]);
      await w.call("plan", b, inline(b.planDoc));
      bs.push(b);
    }
    const extra = w.build([{ path: "g9.txt", content: "x\n" }]);
    expect((await w.call("plan", extra, inline(extra.planDoc)))?.code).toBe("busy");
    expect((await w.call("abort", bs[0]!, {}))?.status).toBe("aborted");
    expect((await w.call("plan", extra, inline(extra.planDoc)))?.status).toBe("planned");
  });
});

describe("pushes that went nowhere do not use up the primary's places", () => {
  test("five dry runs, then a real push goes through (each dry run tells the primary to let its place go)", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const c = callerWorld(w);
    try {
      for (let i = 0; i < 5; i++) {
        const r = await pushToFleet(c.deps, { src: c.src("dry" + i, { [`d${i}.txt`]: "x\n" }), dest: "", dryRun: true });
        expect(r.status).toBe("dry-run");
      }
      const real = await pushToFleet(c.deps, { src: c.src("real", { "r.txt": "r\n" }), dest: "" });
      expect(real.status).toBe("published");
      expect(c.caller.calls.filter((x) => x.op === "abort").length).toBe(5);
    } finally {
      c.cleanup();
    }
  });

  test("five refused pushes, then a real push goes through", async () => {
    const w = new PushWorld({}, { files: { "README.md": "hello\n", "thing/inner.txt": "i\n" } });
    worlds.push(w);
    await w.firstSnapshot();
    const c = callerWorld(w);
    try {
      for (let i = 0; i < 5; i++) {
        const err = (await pushToFleet(c.deps, { src: c.src("conflict" + i, { thing: "a file\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
        expect(err.code).toBe("type-conflict");
      }
      const real = await pushToFleet(c.deps, { src: c.src("fine", { "ok.txt": "ok\n" }), dest: "" });
      expect(real.status).toBe("published");
    } finally {
      c.cleanup();
    }
  });

  test("when every place is taken the caller waits for the time the primary names, and says it if that is not enough", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const c = callerWorld(w);
    try {
      const slept: number[] = [];
      c.deps.sleep = async (ms) => void slept.push(ms);
      c.deps.caller = signedAs(w, c, "plan", { status: "refused", code: "busy", retryAfterMs: 42_000 });
      const err = (await pushToFleet(c.deps, { src: c.src("busy", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
      expect(err.code).toBe("busy");
      expect(err.hint).toBe("A place frees up in about 42 seconds: try again then.");
      // the whole wait is bounded (two minutes): two of 42 s, and the third would pass it
      expect(slept).toEqual([42_000, 42_000]);
    } finally {
      c.cleanup();
    }
  });
});

describe("the places of a primary that are in use", () => {
  async function plannedSessions() {
    let t = Date.now();
    const w = new PushWorld({ now: () => t });
    worlds.push(w);
    await w.firstSnapshot();
    const b = w.build([{ path: "k.txt", content: "k\n" }]);
    expect((await w.call("plan", b, { doc: { inline: b.planDoc.toString("base64url") } }))?.status).toBe("planned");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessions = (w.engine as any).sessions as Map<string, Record<string, unknown>>;
    const other = async (name: string) => {
      const o = w.build([{ path: name, content: "o\n" }]);
      await w.call("plan", o, { doc: { inline: o.planDoc.toString("base64url") } });
      return o;
    };
    return { w, b, sessions, other, later: (ms: number) => void (t += ms) };
  }

  test("an idle session is let go after the idle time, and the same session with a manifest in flight, a publish or a download is not", async () => {
    for (const busy of ["applying", "publishing", "prefetch"] as const) {
      const { b, sessions, other, later } = await plannedSessions();
      const s = sessions.get(b.pushId)!;
      s[busy] = busy === "publishing" ? true : new Promise(() => undefined);
      later(10 * 60_000);
      await other("o1.txt");
      expect(sessions.has(b.pushId)).toBe(true);
      s[busy] = busy === "publishing" ? false : undefined;
      later(10 * 60_000);
      await other("o2.txt");
      expect(sessions.has(b.pushId)).toBe(false);
    }
  });
});

describe("what a member tells the fleet it can do", () => {
  const podmanLoop = (): never => ({ space: { entrypoint: ENTRYPOINT_VERSION }, runtime: { kind: "podman", bin: "podman" }, lastBootstrap: 123, announcedCaps: undefined }) as never;
  const good = { host: { security: { rootless: true }, idMappings: { uidmap: [{ container_id: 0, host_id: process.getuid?.() ?? 0, size: 1 }] } } };

  test.skipIf(process.platform !== "linux")("a cold start where podman answers after the first bootstrap announces push1 on the next look, with no restart", async () => {
    const loop = podmanLoop() as unknown as { space: object; runtime: unknown; lastBootstrap: number; announcedCaps?: string };
    let release: (v: unknown) => void = () => {};
    // The first bootstrap says what it knows then (podman has not answered), and the fleet was told no push1.
    const asking = warmPushCaps(loop as never, Date.now(), () => new Promise((r) => (release = r)));
    loop.announcedCaps = capsOfSpace(loop as never).join(",");
    expect(loop.announcedCaps).not.toContain("push1");
    expect(noteCapsDrift(loop as never)).toBe(false);
    release(good);
    await asking;
    // Podman answered: the place is taken again at once, which says it.
    expect(noteCapsDrift(loop as never)).toBe(true);
    expect(loop.lastBootstrap).toBe(0);
  });

  test.skipIf(process.platform === "win32")("push1 that turns on is announced, and push1 that turns off is withdrawn, each by taking the place again (and not in a tight loop)", () => {
    const loop = { space: { entrypoint: ENTRYPOINT_VERSION }, runtime: { kind: "apple" }, lastBootstrap: 123 } as unknown as { lastBootstrap: number; announcedCaps?: string; capsRetryAt?: number };
    process.env.PRIME_FLEET_PUSH = "off";
    try {
      loop.announcedCaps = capsOfSpace(loop as never).join(",");
      expect(loop.announcedCaps).not.toContain("push1");
      delete process.env.PRIME_FLEET_PUSH;
      expect(noteCapsDrift(loop as never)).toBe(true);
      expect(loop.lastBootstrap).toBe(0);
      loop.announcedCaps = capsOfSpace(loop as never).join(",");
      expect(loop.announcedCaps).toContain("push1");
      loop.lastBootstrap = 5;
      expect(noteCapsDrift(loop as never)).toBe(false);
      process.env.PRIME_FLEET_PUSH = "off";
      // inside the pause after the last announcement
      expect(noteCapsDrift(loop as never, Date.now() + 1)).toBe(false);
      expect(noteCapsDrift(loop as never, Date.now() + 60_000)).toBe(true);
      expect(loop.lastBootstrap).toBe(0);
    } finally {
      delete process.env.PRIME_FLEET_PUSH;
    }
  });

  test.skipIf(process.platform === "win32")("a round takes the place again when what the member can say has changed since the fleet was told", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const loop = loopOf(w) as unknown as { announcedCaps?: string; lastBootstrap: number; runtime?: unknown };
    loop.announcedCaps = "meta2";
    loop.lastBootstrap = Date.now();
    await round(loop as never, { heartbeatMs: 60_000, backstopMs: 0, settleMs: 0 }, () => undefined);
    expect(loop.announcedCaps).toBe(capsOfSpace(loop as never).join(","));
    expect(loop.announcedCaps).not.toBe("meta2");
  });

  test("a member that has not announced anything yet is left to its first bootstrap", () => {
    const loop = podmanLoop() as unknown as { lastBootstrap: number };
    expect(noteCapsDrift(loop as never)).toBe(false);
    expect(loop.lastBootstrap).toBe(123);
  });
});

describe("what a caller waits for a primary with no free place", () => {
  test("a retry-after that nobody signed is cut to a minute, and the waits add up to no more than two minutes", async () => {
    const w = new PushWorld();
    worlds.push(w);
    await w.firstSnapshot();
    const c = callerWorld(w);
    try {
      const slept: number[] = [];
      c.deps.sleep = async (ms) => void slept.push(ms);
      c.caller.meddle.answer = (op, sc) => (op === "plan" ? { v: 1, pushId: sc.pushId, member: sc.member, status: "refused", code: "busy", retryAfterMs: 10 * 60_000 } : sc);
      const err = (await pushToFleet(c.deps, { src: c.src("busy-unsigned", { "a.txt": "A\n" }), dest: "" }).catch((e: unknown) => e)) as PushError;
      expect(err.code).toBe("busy");
      expect(slept).toEqual([60_000, 60_000]);
    } finally {
      c.cleanup();
    }
  });
});
