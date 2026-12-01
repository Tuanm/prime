// The places where a push meets the rest of the agent: what a space does when it stops offering push while a push is in flight, how podman's answer is
// kept, what a round does for a push whose tree did not change, and what a push's publish records.
import { afterEach, describe, expect, test } from "bun:test";

import { notePushPublished, round } from "../src/fleet-daemon.ts";
import { readPublishNotes } from "../src/fleet-publish-notes.ts";
import { lastPodmanInfo, warmPushCaps } from "../src/fleet-push-host.ts";
import { updateFleetState } from "../src/fleets.ts";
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
    // The failure did not become "no answer": inside the next time to live nothing is asked.
    await warmPushCaps(loop, Date.now() + 60_000, ask(new Error("again")));
    expect(seen.length).toBe(afterFirst + 1);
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
