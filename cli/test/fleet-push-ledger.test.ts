import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEDGER_BROKEN_HOLD_MS,
  LEDGER_BROKEN_SKEW_MS,
  LedgerFullError,
  PUSH_LEDGER_GRACE_MS,
  PUSH_LEDGER_MAX,
  carryPushes,
  generateMemberKeyPair,
  ledgerRefuses,
  observeLedger,
  openPayload,
  pushEntriesFrom,
  pushLedgerFrom,
  sealManyForMembers,
  type PushEntry,
  type SnapshotMeta,
} from "../src/fleet-crypto";
import * as agent from "../src/fleet-agent";
import { loadOrCreateKeyPair, publish, pull, withChain, type MemberPaths } from "../src/fleet-agent";
import { forgetIncarnationAnswers, withOpenedMeta, metaBindingOf } from "../src/fleet-trust";
import {
  PublishAmbiguousError,
  PublishError,
  PublishFencedError,
  PublishPostponed,
  SnapshotTooBigError,
  isDoubt,
  type FleetCredentials,
  type FleetManifest,
} from "../src/fleet-transport";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const HOUR = 60 * 60 * 1000;
const entry = (id: string, seq: number, exp: number, root = "r".repeat(32)): PushEntry => [id, seq, exp, root];

describe("the push ledger of a snapshot", () => {
  test("entries that are not well formed are left out, and a value that is not a list is no ledger", () => {
    expect(pushEntriesFrom(undefined)).toBeUndefined();
    expect(pushEntriesFrom({})).toBeUndefined();
    expect(pushEntriesFrom([])).toEqual([]);
    const good = entry("a", 1, 5);
    expect(pushEntriesFrom([good, ["b", 1, 2], ["", 1, 2, "r"], ["c", -1, 2, "r"], ["d", 1.5, 2, "r"], ["e", 1, "2", "r"], "x", null])).toEqual([good]);
  });

  test("a ledger read is cut at the most one lists", () => {
    const many = Array.from({ length: PUSH_LEDGER_MAX + 20 }, (_, i) => entry("p" + i, 1, 10));
    expect(pushEntriesFrom(many)!.length).toBe(PUSH_LEDGER_MAX);
  });

  test("carry-on keeps an entry until an hour after it expires, and adds the new one", () => {
    const now = 1_000_000_000;
    const fresh = entry("fresh", 3, now + HOUR);
    const justExpired = entry("just-expired", 2, now - 1000);
    const lapsed = entry("lapsed", 1, now - PUSH_LEDGER_GRACE_MS);
    const added = entry("new", 4, now + 6 * HOUR);
    expect(carryPushes([lapsed, justExpired, fresh], [added], now)).toEqual([justExpired, fresh, added]);
  });

  test("an entry listed already keeps the sequence it was first published at", () => {
    const now = 1_000_000_000;
    const first = entry("same", 3, now + HOUR);
    expect(carryPushes([first], [entry("same", 9, now + HOUR)], now)).toEqual([first]);
  });

  test("a push that is added is listed even when it already looks expired", () => {
    const now = 1_000_000_000;
    const old = entry("old", 5, now - 2 * HOUR);
    expect(carryPushes([], [old], now)).toEqual([old]);
  });

  test("more than the most a snapshot lists is refused, not cut", () => {
    const now = 1_000_000_000;
    const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i) => entry("p" + i, 1, now + HOUR));
    expect(carryPushes(full, [], now).length).toBe(PUSH_LEDGER_MAX);
    expect(() => carryPushes(full, [entry("one-more", 2, now + HOUR)], now)).toThrow(LedgerFullError);
  });

  test("the state read from a file is believed only when it is a ledger", () => {
    expect(pushLedgerFrom(undefined)).toBeUndefined();
    expect(pushLedgerFrom({ seq: "1", pushes: [] })).toBeUndefined();
    expect(pushLedgerFrom({ seq: 1 })).toBeUndefined();
    expect(pushLedgerFrom({ seq: 1, pushes: [entry("a", 1, 2), ["bad"]], brokenAt: 7 })).toEqual({ seq: 1, pushes: [entry("a", 1, 2)], brokenAt: 7 });
    expect(pushLedgerFrom({ seq: 1, pushes: [], brokenAt: "x" })).toEqual({ seq: 1, pushes: [] });
  });
});

describe("ledger-broken: a ledger lost, and what is refused for it", () => {
  const now = 2_000_000_000;
  const live = entry("live", 4, now + 3 * HOUR);

  test("a first sight of a snapshot has nothing to lose", () => {
    expect(observeLedger(undefined, 5, undefined, now)).toEqual({ seq: 5, pushes: [] });
    expect(observeLedger(undefined, 5, [live], now)).toEqual({ seq: 5, pushes: [live] });
  });

  test("the entries are carried on and nothing latches", () => {
    const state = observeLedger({ seq: 4, pushes: [live] }, 5, [live, entry("next", 5, now + HOUR)], now);
    expect(state.brokenAt).toBeUndefined();
    expect(state.seq).toBe(5);
  });

  test("an unexpired entry that goes missing latches, whether the field is gone or only the entry", () => {
    expect(observeLedger({ seq: 4, pushes: [live] }, 5, undefined, now)).toEqual({ seq: 5, pushes: [], brokenAt: now });
    expect(observeLedger({ seq: 4, pushes: [live] }, 5, [], now)).toEqual({ seq: 5, pushes: [], brokenAt: now });
    const other = entry("other", 5, now + HOUR);
    expect(observeLedger({ seq: 4, pushes: [live] }, 5, [other], now)).toEqual({ seq: 5, pushes: [other], brokenAt: now });
  });

  test("an empty or expired ledger loses nothing, so a rolling upgrade or downgrade does not latch", () => {
    expect(observeLedger({ seq: 4, pushes: [] }, 5, undefined, now).brokenAt).toBeUndefined();
    const expired = entry("expired", 3, now - 1);
    expect(observeLedger({ seq: 4, pushes: [expired] }, 5, undefined, now).brokenAt).toBeUndefined();
  });

  test("a snapshot at or before the one already seen says nothing new", () => {
    const state = { seq: 5, pushes: [live] };
    expect(observeLedger(state, 5, undefined, now)).toBe(state);
    expect(observeLedger(state, 3, undefined, now)).toBe(state);
  });

  test("only manifests made before the loss was seen are refused", () => {
    const state = { seq: 5, pushes: [], brokenAt: now };
    expect(ledgerRefuses(state, now - HOUR, now + 1000)).toBe(true);
    expect(ledgerRefuses(state, now, now + 1000)).toBe(true);
    // A manifest made a little after (a clock that is ahead) is still held against; one made well after is of the new ledger.
    expect(ledgerRefuses(state, now + LEDGER_BROKEN_SKEW_MS, now + 1000)).toBe(true);
    expect(ledgerRefuses(state, now + LEDGER_BROKEN_SKEW_MS + 1, now + 1000)).toBe(false);
    expect(ledgerRefuses({ seq: 5, pushes: [] }, now - HOUR, now)).toBe(false);
    expect(ledgerRefuses(undefined, 0, now)).toBe(false);
  });

  test("the latch clears by itself 25 hours after the loss was seen", () => {
    expect(LEDGER_BROKEN_HOLD_MS).toBe(25 * HOUR);
    const state = { seq: 5, pushes: [], brokenAt: now };
    expect(ledgerRefuses(state, now - HOUR, now + 25 * HOUR - 1)).toBe(true);
    expect(ledgerRefuses(state, now - HOUR, now + 25 * HOUR)).toBe(false);
    // And the next snapshot seen drops a latch that has run out, but keeps one that has not.
    expect(observeLedger(state, 6, [], now + 25 * HOUR).brokenAt).toBeUndefined();
    expect(observeLedger(state, 6, [], now + HOUR).brokenAt).toBe(now);
  });

  test("a second loss moves the latch to when it was seen", () => {
    const first = observeLedger({ seq: 4, pushes: [live] }, 5, [], now);
    const again = observeLedger({ ...first, pushes: [live] }, 6, [], now + HOUR);
    expect(again.brokenAt).toBe(now + HOUR);
  });
});

describe("the ledger in sealed metadata", () => {
  const sender = generateMemberKeyPair();
  const member = generateMemberKeyPair();
  const binding = (seq: number) => ({ fleet: "acme", seq, parentSeq: seq - 1, parentManifest: "m", full: false, packHash: "p".repeat(64), deltaHash: null, senderPublicKey: sender.publicKey, incarnation: "inc" });
  const open = (meta: SnapshotMeta, seq = 3) => {
    const sealed = sealManyForMembers([Buffer.from("pack")], [{ memberId: "m1", publicKey: member.publicKey }], sender.privateKey, sender.publicKey);
    const blob = sealed.sealMeta(binding(seq), meta);
    const opened = openPayload(sealed.ciphertexts[0]!, sealed.wrapped, sender.publicKey, "m1", member.privateKey)!;
    return { blob, opened, back: opened.openMeta(binding(seq), blob) };
  };

  test("a new reader reads the ledger a publisher sealed, and an empty one", () => {
    const list = [entry("a", 2, 99)];
    expect(open({ tipCommit: "c", tree: "t", pushes: list }).back?.pushes).toEqual(list);
    expect(open({ tipCommit: "c", tree: "t", pushes: [] }).back?.pushes).toEqual([]);
  });

  test("a new reader meets metadata of a publisher that has no ledger, and sees none", () => {
    const { back } = open({ tipCommit: "c", tree: "t", roster: "a:b", actor: { x: 1 } });
    expect(back).not.toBeNull();
    expect(back!.tipCommit).toBe("c");
    expect(back!.pushes).toBeUndefined();
    expect(pushEntriesFrom(back!.pushes)).toBeUndefined();
    // Taken in at a member that knew entries, the missing field is a loss; with none known it is not.
    expect(observeLedger(undefined, 3, back!.pushes).brokenAt).toBeUndefined();
  });

  test("a reader that predates the field reads the rest of the metadata as it always did", () => {
    // `withOpenedMeta` is the reader's own check of commit, tree and roster, and knows nothing of `pushes`.
    const { blob, opened } = open({ tipCommit: "c1", tree: "t1", roster: "a:b", pushes: [entry("a", 2, 99)] });
    const m: FleetManifest = {
      fleet: "acme", seq: 3, tipCommit: "", tree: "", packKey: "k", packHash: "p".repeat(64), packBytes: 4, full: false, parentManifest: "m", parentSeq: 2,
      senderPublicKey: sender.publicKey, wrapped: [], incarnation: "inc", epoch: 0, createdAt: 1, meta: blob,
    };
    const read = withOpenedMeta(m, m.packHash, null, opened);
    expect(read.tipCommit).toBe("c1");
    expect(read.tree).toBe("t1");
    expect(read.roster).toBe("a:b");
    expect(JSON.stringify(read)).not.toContain("pushes");
    expect(metaBindingOf(m, m.packHash, null).seq).toBe(3);
  });

  test("the ledger is kept when the optional parts are dropped for size, and a ledger that cannot fit is refused", () => {
    const list = Array.from({ length: PUSH_LEDGER_MAX }, (_, i) => entry("p" + i, 1, 9_999_999_999_999));
    const big = { tipCommit: "c", tree: "t", kept: ["x".repeat(70_000)], actor: { text: "y".repeat(10_000) }, pushes: list };
    const { back } = open(big);
    expect(back?.pushes).toEqual(list);
    expect(back?.kept).toBeUndefined();
    expect(() => open({ tipCommit: "c", tree: "t", pushes: [entry("x".repeat(70_000), 1, 2)] })).toThrow(LedgerFullError);
  });
});

describe("the typed publish errors", () => {
  test("each is an Error with its message, and names the outcome a caller acts on", () => {
    const cases: Array<[PublishError, string, string]> = [
      [new PublishPostponed("later"), "postponed", "PublishPostponed"],
      [new PublishFencedError("fenced"), "fenced", "PublishFencedError"],
      [new SnapshotTooBigError("big", { bytes: 2, limit: 1 }), "too-big", "SnapshotTooBigError"],
      [new PublishAmbiguousError("who knows"), "ambiguous", "PublishAmbiguousError"],
    ];
    for (const [err, outcome, name] of cases) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(PublishError);
      expect(err.outcome).toBe(outcome as PublishError["outcome"]);
      expect(err.name).toBe(name);
    }
    expect(new SnapshotTooBigError("big", { bytes: 2, limit: 1 }).sizes).toEqual({ bytes: 2, limit: 1 });
    expect(new PublishAmbiguousError("x", { cause: "net" }).cause).toBe("net");
  });

  test("they are not told apart from a plain Error by the way a request's doubt is judged", () => {
    expect(isDoubt(new PublishAmbiguousError("x"))).toBe(isDoubt(new Error("x")));
    expect(isDoubt(new PublishFencedError("x"))).toBe(isDoubt(new Error("x")));
  });

  test("the agent still names PublishPostponed, and it is the same class", () => {
    expect(agent.PublishPostponed).toBe(PublishPostponed);
  });
});

/** A gateway that stores bytes, with the faults a test asks for: what the snapshot request answers, and the role. */
class Gateway {
  payloads = new Map<string, Buffer>();
  head: { seq: number; manifestKey: string; manifestHash: string; epoch: number } | null = null;
  members = new Map<string, { deviceId: string; role: string; pubkey?: string }>();
  primary = "";
  applied = new Map<string, number>();
  /** An answer for the snapshot request instead of storing it (undefined: store it); a throw is a request that got no answer. */
  snapshotFault?: () => Response;
  roleStatus = 200;
  roleExtra: Record<string, unknown> = {};

  seed(deviceId: string, pubkey: string): void {
    this.members.set(deviceId, { deviceId, role: "member", pubkey });
    if (!this.primary) this.primary = deviceId;
  }

  async handle(deviceId: string, method: string, path: string, body?: Buffer | string): Promise<Response> {
    const parts = path.split("/").filter(Boolean);
    const kind = parts[2];
    const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    if (kind === "head" && method === "GET") return this.head ? Response.json({ head: this.head }) : new Response("{}", { status: 404 });
    if (kind === "role" && method === "GET") {
      if (this.roleStatus !== 200) return new Response("{}", { status: this.roleStatus });
      return Response.json({ member: this.members.has(deviceId), primary: deviceId === this.primary, epoch: 1, ...this.roleExtra });
    }
    if (kind === "applied" && method === "POST") {
      const b = JSON.parse(String(body ?? "{}")) as { seq: number };
      this.applied.set(deviceId, Math.max(this.applied.get(deviceId) ?? 0, b.seq ?? 0));
      return Response.json({ ok: true });
    }
    if (kind === "members" && method === "GET") return Response.json({ members: [...this.members.values()] });
    if (kind === "keys" && method === "GET") return Response.json({ members: [...this.members.values()].map((m) => ({ deviceId: m.deviceId, pubkey: m.pubkey })) });
    if (kind === "snapshot" && method === "POST") {
      if (this.snapshotFault) return this.snapshotFault();
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
      const len = bytes.readUInt32BE(0);
      const pack = bytes.subarray(4 + len);
      const manifest = JSON.parse(bytes.subarray(4, 4 + len).toString("utf8")) as Record<string, unknown>;
      manifest.packKey = "fleets/x/packs/" + hash(pack);
      manifest.packHash = hash(pack);
      const finalManifest = Buffer.from(JSON.stringify(manifest), "utf8");
      const manifestKey = "fleets/x/manifests/" + hash(finalManifest);
      this.payloads.set(String(manifest.packKey), pack);
      this.payloads.set(manifestKey, finalManifest);
      const current = this.head?.seq ?? 0;
      if ((this.applied.get(deviceId) ?? 0) < current) return Response.json({ error: "catch up first", required: current }, { status: 409 });
      this.head = { seq: Number(manifest.seq), manifestKey, manifestHash: hash(finalManifest), epoch: 1 };
      return Response.json({ ok: true, seq: manifest.seq, manifestKey });
    }
    if ((kind === "packs" || kind === "manifests") && method === "POST") {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""));
      const key = "fleets/x/" + kind + "/" + hash(bytes);
      this.payloads.set(key, bytes);
      return Response.json({ ok: true, key, hash: hash(bytes), size: bytes.length });
    }
    if ((kind === "packs" || kind === "manifests") && method === "GET") {
      const id = parts[3] ?? "";
      const found = [...this.payloads.entries()].find(([k]) => k.endsWith("/" + id));
      return found ? new Response(found[1]) : Response.json({ error: "no such payload" }, { status: 404 });
    }
    return Response.json({ error: "no route" }, { status: 404 });
  }
}

const creds = (deviceId: string): FleetCredentials => ({ gateway: "http://fake", deviceId, deviceToken: "t", timeoutMs: 5000 });
const realFetch = globalThis.fetch;
afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = realFetch;
});

function useGateway(gateway: Gateway): void {
  (globalThis as { fetch: unknown }).fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer | string }) =>
    gateway.handle(init.headers["x-prime-device"] ?? "", init.method, new URL(url).pathname, init.body)) as unknown as typeof fetch;
}

interface World {
  root: string;
  gateway: Gateway;
  a: MemberPaths;
  b: MemberPaths;
}

function world(): World {
  forgetIncarnationAnswers();
  const root = mkdtempSync(join(tmpdir(), "fleet-ledger-"));
  const gateway = new Gateway();
  const mk = (name: string): MemberPaths => {
    const work = join(root, name + "-work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "a.txt"), "hello");
    return { work, gitDir: join(root, name + "-meta"), keyFile: join(root, name + ".key") };
  };
  const a = mk("a");
  const b = mk("b");
  gateway.seed("dev-a", loadOrCreateKeyPair(a.keyFile).publicKey);
  gateway.seed("dev-b", loadOrCreateKeyPair(b.keyFile).publicKey);
  useGateway(gateway);
  return { root, gateway, a, b };
}

/** Change a file so the next publish has something to publish. */
function touch(paths: MemberPaths, text: string): void {
  writeFileSync(join(paths.work, "a.txt"), text);
}

describe("publishing the ledger", () => {
  test("every snapshot carries a ledger, empty when there are no pushes, and a replica reads it", async () => {
    const w = world();
    try {
      const first = await publish(creds("dev-a"), "x", w.a, null);
      expect(first.pushLedger).toEqual({ seq: 1, pushes: [] });
      const pulled = await pull(creds("dev-b"), "x", w.b, 0);
      expect(pulled.pushes).toEqual([]);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a push is listed at the sequence it was published in, and carried by the publishes after it until it expires", async () => {
    const w = world();
    try {
      const exp = Date.now() + 6 * HOUR;
      const push = { id: "push-1", exp, root: "ab".repeat(16) };
      const first = await publish(creds("dev-a"), "x", w.a, null, 0, 0, undefined, { push });
      expect(first.pushLedger.pushes).toEqual([["push-1", 1, exp, push.root]]);
      expect((await pull(creds("dev-b"), "x", w.b, 0)).pushes).toEqual([["push-1", 1, exp, push.root]]);

      // The next publish, with the ledger the member recorded: the entry is carried on, not added again.
      touch(w.a, "two");
      const second = await publish(creds("dev-a"), "x", w.a, first.commit, 1, first.members, first.roster, withChain({ pushLedger: first.pushLedger }));
      expect(second.pushLedger).toEqual({ seq: 2, pushes: [["push-1", 1, exp, push.root]] });
      expect((await pull(creds("dev-b"), "x", w.b, 1)).pushes).toEqual([["push-1", 1, exp, push.root]]);

      // A publish that is given the push again (a journal not yet finalised) lists it once, at the sequence it first had.
      touch(w.a, "three");
      const third = await publish(creds("dev-a"), "x", w.a, second.commit, 2, second.members, second.roster, { pushLedger: second.pushLedger, push });
      expect(third.pushLedger.pushes).toEqual([["push-1", 1, exp, push.root]]);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("an entry that expired more than an hour ago is dropped by the next publish, one that expired less long ago is kept", async () => {
    const w = world();
    try {
      const now = Date.now();
      const kept = entry("kept", 1, now - 10 * 60 * 1000);
      const gone = entry("gone", 1, now - PUSH_LEDGER_GRACE_MS - 1000);
      const made = await publish(creds("dev-a"), "x", w.a, null, 0, 0, undefined, { pushLedger: { seq: 0, pushes: [kept, gone] } });
      expect(made.pushLedger.pushes).toEqual([kept]);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a member that has just caught up carries the head's own ledger on, and sees what the head lost", async () => {
    const w = world();
    try {
      // dev-a publishes a snapshot that lists nothing, though dev-b knew of a push that had not expired.
      const first = await publish(creds("dev-a"), "x", w.a, null);
      expect(first.seq).toBe(1);
      const exp = Date.now() + 5 * HOUR;
      const known = { seq: 0, pushes: [entry("lost", 1, exp)] };
      w.gateway.primary = "dev-b";
      const second = await publish(creds("dev-b"), "x", w.b, null, 0, 0, undefined, { pushLedger: known });
      expect(second.seq).toBe(2);
      expect(second.pushLedger.pushes).toEqual([]);
      expect(second.pushLedger.brokenAt).toBeGreaterThan(0);
      // The latch rides on: the next publish, given what this one returned, still holds it.
      touch(w.b, "again");
      const third = await publish(creds("dev-b"), "x", w.b, second.commit, 2, second.members, second.roster, { pushLedger: second.pushLedger });
      expect(third.pushLedger.brokenAt).toBe(second.pushLedger.brokenAt);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a member that caught up to a head with a ledger carries the head's entries, not the older ones it knew", async () => {
    const w = world();
    try {
      const exp = Date.now() + 5 * HOUR;
      const push = { id: "kept-push", exp, root: "cd".repeat(16) };
      await publish(creds("dev-a"), "x", w.a, null, 0, 0, undefined, { push });
      w.gateway.primary = "dev-b";
      const second = await publish(creds("dev-b"), "x", w.b, null, 0, 0, undefined, {});
      expect(second.pushLedger).toEqual({ seq: 2, pushes: [["kept-push", 1, exp, push.root]] });
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a ledger that is too long to add to is refused before anything is sent", async () => {
    const w = world();
    try {
      const exp = Date.now() + 5 * HOUR;
      const full = Array.from({ length: PUSH_LEDGER_MAX }, (_, i) => entry("p" + i, 1, exp));
      await expect(publish(creds("dev-a"), "x", w.a, null, 0, 0, undefined, { pushLedger: { seq: 0, pushes: full }, push: { id: "one-more", exp, root: "r" } })).rejects.toBeInstanceOf(LedgerFullError);
      expect(w.gateway.head).toBeNull();
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("withChain passes the recorded ledger on, and leaves the options it was given as they were", () => {
    const ledger = { seq: 3, pushes: [entry("a", 1, 2)] };
    const given = { wholeTree: true };
    expect(withChain({ pushLedger: ledger }, given)).toEqual({ wholeTree: true, pushLedger: ledger });
    expect(given).toEqual({ wholeTree: true });
    expect(withChain({})).toEqual({});
  });
});

describe("what a publish throws", () => {
  const publishOnce = (w: World) => publish(creds("dev-a"), "x", w.a, null);

  test("a refusal of the snapshot with a 409 is a fenced publish, and says what it always said", async () => {
    const w = world();
    try {
      w.gateway.snapshotFault = () => Response.json({ error: "stale head" }, { status: 409 });
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishFencedError);
      expect((err as Error).message).toBe("the fleet head moved while publishing: stale head");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a 5xx after the snapshot was sent is ambiguous", async () => {
    const w = world();
    try {
      w.gateway.snapshotFault = () => Response.json({ error: "boom" }, { status: 503 });
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishAmbiguousError);
      expect((err as Error).message).toBe("the fleet head moved while publishing: boom");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a request that gets no answer is ambiguous, with the request's own message", async () => {
    const w = world();
    try {
      w.gateway.snapshotFault = () => {
        throw new TypeError("connection reset");
      };
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishAmbiguousError);
      expect((err as Error).message).toBe("connection reset");
      expect(((err as PublishAmbiguousError).cause as Error).name).toBe("TypeError");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("another refusal stays a plain error", async () => {
    const w = world();
    try {
      w.gateway.snapshotFault = () => Response.json({ error: "no" }, { status: 403 });
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(PublishError);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a snapshot the gateway says is too big is a too-big publish", async () => {
    const w = world();
    try {
      w.gateway.snapshotFault = () => Response.json({ error: "too big" }, { status: 413 });
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SnapshotTooBigError);
      expect((err as Error).message).toBe("too big");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a snapshot over the gateway's limit is a too-big publish before anything is sent", async () => {
    const w = world();
    try {
      w.gateway.roleExtra = { snapshotLimit: 10 };
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SnapshotTooBigError);
      expect((err as Error).message).toContain("the work tree is too big to publish");
      expect((err as SnapshotTooBigError).sizes?.limit).toBe(10);
      expect(w.gateway.head).toBeNull();
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test("a fleet that cannot be asked which one it is is a postponed publish", async () => {
    const w = world();
    try {
      w.gateway.roleStatus = 503;
      const err = await publishOnce(w).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishPostponed);
      expect(err).toBeInstanceOf(PublishError);
      expect((err as PublishError).outcome).toBe("postponed");
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });
});
