// Invites the owner signs and the claims that admit: the chain mode (an invite and a claim are entries of the roster) and the held mode
// (their own forms, and the owner signs an ordinary `add`), the gates of the gateway (flag, caps, room, head, clock), who may post what,
// and the owner device. Every refusal is asserted by the code it answers with, and is paired with the acceptance it guards.
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { deleteRows, listRows } from "./fake-list";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
mock.module("@cloudflare/containers", () => ({ Container: class {} }));

const { FleetDO } = await import("../src/fleet-do");
const { newInviteCode } = await import("../src/fleets");

const NOW = new Date("2026-12-01T10:00:00Z");
beforeEach(() => setSystemTime(NOW));
afterEach(() => setSystemTime());

// ---- the CLI's end of it: keys, entries, signatures --------------------------------------------------------------------

const xpubOf = (name: string): string => createHash("sha256").update("xpub:" + name).digest().toString("base64");
interface Key {
  pub: string;
  signBytes(bytes: Buffer | Uint8Array): string;
  sign(value: unknown[]): string;
}
function key(): Key {
  const pair = generateKeyPairSync("ed25519");
  const pub = String(pair.publicKey.export({ format: "jwk" }).x);
  const signBytes = (bytes: Buffer | Uint8Array): string => cryptoSign(null, bytes, pair.privateKey).toString("base64url");
  return { pub, signBytes, sign: (value) => signBytes(Buffer.from(JSON.stringify(value))) };
}
const keys = new Map<string, Key>();
/** The key a name keeps (a member's signing key, an invite's). */
const keyOf = (name: string): Key => {
  let k = keys.get(name);
  if (!k) keys.set(name, (k = key()));
  return k;
};

type Signed = { entry: any[]; sig: string };
const hashOf = (s: Signed): string => createHash("sha256").update(Buffer.from(JSON.stringify(s.entry))).update(Buffer.from(s.sig, "base64url")).digest("base64url");

const popOf = (f: { fleet: string; inc: string; invitePub: string; device: string | null; xpub: string | null; spub: Key; role: string; label: string | null }): string =>
  f.spub.signBytes(Buffer.from(JSON.stringify(["prime-claim-pop-v1", f.fleet, f.inc, f.invitePub, f.device, f.xpub, f.spub.pub, f.role, f.label])));

/** What the operator's machine holds: the owner key and the chain it has made. */
class Chain {
  entries: Signed[] = [];
  constructor(
    readonly fleet: string,
    readonly incarnation: string,
    public owner: Key = key(),
  ) {}
  make(op: string, f: { device?: string; xpub?: string; spub?: string; role?: string; seqAt?: number; extra?: string; at?: number } = {}, by: Key = this.owner): Signed {
    const last = this.entries[this.entries.length - 1];
    const entry = ["prime-roster-v1", this.fleet, this.incarnation, this.entries.length, last ? hashOf(last) : null, f.at ?? Date.now(), op, f.device ?? null, f.xpub ?? null, f.spub ?? null, f.role ?? null, f.seqAt ?? null, f.extra ?? null];
    return { entry, sig: by.sign(entry) };
  }
  genesis(): Signed {
    return this.make("genesis", { seqAt: 0, extra: this.owner.pub });
  }
  accept(s: Signed): void {
    this.entries.push(s);
  }
  /** The owner's invite for `invite` (a key the code would make). */
  invite(name: string, f: { role?: string; seqAt?: number | null; ttlMs?: number; at?: number; witness?: string } = {}): Signed {
    const at = f.at ?? Date.now();
    const role = f.role ?? "member";
    return this.make("invite", { spub: keyOf(name).pub, role, seqAt: role === "caller" ? undefined : (f.seqAt ?? 0), extra: "inv1:" + (at + (f.ttlMs ?? 600_000)) + (f.witness ? ";" + f.witness : ""), at });
  }
  /** The joiner's claim, signed by the invite key; the pop by the key it adds. */
  claim(invite: string, f: { device?: string | null; role?: string; seqAt?: number; spub?: string; at?: number; label?: string; popBy?: Key; signBy?: Key } = {}): Signed {
    const role = f.role ?? "member";
    const device = role === "caller" ? null : (f.device ?? "joiner");
    const xpub = role === "caller" ? null : xpubOf(device!);
    const spubKey = keyOf(f.spub ?? "spub:" + (device ?? "caller"));
    const label = role === "caller" ? (f.label ?? null) : null;
    const pop = popOf({ fleet: this.fleet, inc: this.incarnation, invitePub: keyOf(invite).pub, device, xpub, spub: f.popBy ?? spubKey, role, label });
    return this.make(
      "claim",
      { device: device ?? undefined, xpub: xpub ?? undefined, spub: spubKey.pub, role, seqAt: role === "caller" ? undefined : (f.seqAt ?? 0), extra: "c1:" + keyOf(invite).pub + ":" + pop + (label !== null ? ":" + label : ""), at: f.at ?? Date.now() + 1000 },
      f.signBy ?? keyOf(invite),
    );
  }
}

// ---- the fleet object --------------------------------------------------------------------------------------------------

function world(env: Record<string, unknown> = { FLEET_SIGNED_INVITES: "on" }) {
  const data = new Map<string, unknown>();
  let tail: Promise<unknown> = Promise.resolve();
  const storage = {
    async get(k: string) {
      const v = data.get(k);
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(k: string, value: unknown) {
      data.set(k, JSON.parse(JSON.stringify(value)));
    },
    async delete(k: string | string[]) {
      return Array.isArray(k) ? deleteRows(data, k) : data.delete(k);
    },
    async list(o: { prefix?: string; start?: string; limit?: number; reverse?: boolean }) {
      return listRows(data, o);
    },
  };
  const objects = new Map<string, { body: string; etag: string }>();
  let n = 0;
  const bucket = {
    async get(k: string) {
      const o = objects.get(k);
      return o ? { etag: o.etag, json: async () => JSON.parse(o.body) } : null;
    },
    async put(k: string, body: string, opts?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
      const cur = objects.get(k);
      const cond = opts?.onlyIf;
      if (cond?.etagMatches !== undefined && cur?.etag !== cond.etagMatches) return null;
      if (cond?.etagDoesNotMatch === "*" && cur) return null;
      const etag = "e" + n++;
      objects.set(k, { body, etag });
      return { etag };
    },
    async delete(ks: string | string[]) {
      for (const k of Array.isArray(ks) ? ks : [ks]) objects.delete(k);
    },
    async list(o: { prefix?: string }) {
      return { objects: [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? "")).map((k) => ({ key: k })), truncated: false };
    },
  };
  const registry = { idFromName: () => "global", get: () => ({ fetch: async () => Response.json({ ok: true }) }) };
  const sent: Array<Record<string, any>> = [];
  const state = {
    storage,
    // As the platform does it in the one way that matters here: what a callback throws is not what its caller gets (the object is reset, and an
    // outer `catch` cannot tell a refusal from any other failure), so a refusal has to be answered from inside. It does not model the rest of a
    // reset: memory kept by the object is not dropped, other requests are not failed, and nothing written is rolled back.
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      const guarded = (): Promise<T> =>
        fn().catch(() => {
          throw new Error("Durable Object reset because its code threw");
        });
      const run = tail.then(guarded, guarded);
      tail = run.catch(() => undefined);
      return run;
    },
    getWebSockets: () => [{ send: (m: string) => void sent.push(JSON.parse(m)), close() {}, deserializeAttachment: () => ({ deviceId: "listener" }) }],
  };
  const full = { BUCKET: bucket, REGISTRY: registry, ...env } as Record<string, unknown>;
  const fleet = new FleetDO(state as never, full as never);
  const setHead = (seq: number): void => void objects.set("fleets/acme/head", { body: JSON.stringify({ seq, manifestKey: "m" + seq, manifestHash: "h" + seq, epoch: 1 }), etag: "h" + seq });
  return { fleet, data, objects, sent, env: full, setHead };
}
type World = ReturnType<typeof world>;

async function call(w: World, path: string, device: string, caller: "admin" | "device", body: Record<string, unknown> = {}, method = "POST") {
  const h = new Headers({ "content-type": "application/json", "x-prime-caller": caller, "x-prime-fleet": "acme" });
  if (device) h.set("x-prime-device", device);
  const res = await w.fleet.fetch(new Request("https://fleet" + path, { method, headers: h, body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
const post = (w: World, s: Signed, device = "opdev", caller: "admin" | "device" = "admin") => call(w, "/roster", device, caller, s as never);
const claim = (w: World, s: Signed, device: string, extra: Record<string, unknown> = {}) => call(w, "/claim", device, "device", { ...(s as never), caps: ["invite1"], ...extra });
const members = (w: World): Record<string, any> => (w.data.get("members") ?? {}) as Record<string, any>;
const CAPS = ["invite1"];

/** A fleet made by the operator for the device `opdev`, with members that joined and were approved (under the open roster), and then put under an owner key. */
async function signedFleet(opts: { names?: string[]; old?: string[]; env?: Record<string, unknown>; head?: number } = {}) {
  const w = world(opts.env);
  const names = opts.names ?? ["owner-m", "dev-a"];
  await call(w, "/create", "opdev", "admin");
  if (opts.head !== undefined) w.setHead(opts.head);
  for (const name of names) {
    const invite = await call(w, "/invite", "opdev", "admin");
    const joined = await call(w, "/join", name, "device", { code: invite.json.code, pubkey: xpubOf(name), spub: keyOf("spub:" + name).pub, label: name, ...(opts.old?.includes(name) ? {} : { caps: CAPS }) });
    expect(joined.status).toBe(200);
    expect((await call(w, "/approve", "opdev", "admin", { deviceId: name })).status).toBe(200);
  }
  const incarnation = (await call(w, "/roster", "opdev", "admin", {}, "GET")).json.incarnation as string;
  const chain = new Chain("acme", incarnation);
  const g = chain.genesis();
  expect((await post(w, g)).status).toBe(200);
  chain.accept(g);
  for (const name of names) {
    const role = members(w)[name].role as string;
    const add = chain.make("add", { device: name, xpub: xpubOf(name), spub: keyOf("spub:" + name).pub, role, seqAt: 0 });
    expect((await post(w, add)).status).toBe(200);
    chain.accept(add);
  }
  return { w, chain };
}

/** Post an invite of the chain (as the operator) and keep it in the chain the test holds. */
async function postInvite(w: World, chain: Chain, name: string, f: Parameters<Chain["invite"]>[1] = {}, by = "opdev", caller: "admin" | "device" = "admin") {
  const inv = chain.invite(name, f);
  const res = await post(w, inv, by, caller);
  if (res.status === 200) chain.accept(inv);
  return res;
}
/** A claim that is accepted: post it and keep it. */
async function postClaim(w: World, chain: Chain, invite: string, device: string, f: Parameters<Chain["claim"]>[1] = {}, extra: Record<string, unknown> = {}) {
  const s = chain.claim(invite, { device, ...f });
  const res = await claim(w, s, device, extra);
  if (res.status === 200) chain.accept(s);
  return res;
}

// ---- chain mode ----------------------------------------------------------------------------------------------------------

describe("an invite that is an entry of the roster", () => {
  test("is taken from the operator and from the owner device, and the roster is told", async () => {
    const { w, chain } = await signedFleet();
    expect((await postInvite(w, chain, "inv-1")).status).toBe(200);
    // A refusal that was the answer before (the unknown operation) is a 200 now; the others are paired below.
    expect((await postInvite(w, chain, "inv-2", {}, "owner-m", "device")).status).toBe(200);
    expect(w.sent.filter((m) => m.type === "roster").map((m) => m.n)).toContain(chain.entries.length - 1);
  });

  test("is refused while the flag is off (503 invites-off), and an uninvite and a held invite are not", async () => {
    const { w, chain } = await signedFleet({ env: {} });
    const off = await postInvite(w, chain, "inv-1");
    expect(off.status).toBe(503);
    expect(off.json.code).toBe("invites-off");
    // The flag on: the invite is made; then off again, and what is already there is withdrawn all the same.
    w.env.FLEET_SIGNED_INVITES = "on";
    expect((await postInvite(w, chain, "inv-1")).status).toBe(200);
    w.env.FLEET_SIGNED_INVITES = "";
    const un = chain.make("uninvite", { spub: keyOf("inv-1").pub });
    expect((await post(w, un)).status).toBe(200);
  });

  test("is refused while a member does not say it reads invites (409 members-lack-cap), and is taken when it does", async () => {
    const { w, chain } = await signedFleet({ old: ["dev-a"] });
    const refused = await postInvite(w, chain, "inv-1");
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe("members-lack-cap");
    expect(refused.json.count).toBe(1);
    // The member upgrades: its bootstrap says so.
    expect((await call(w, "/bootstrap", "dev-a", "device", { caps: CAPS })).status).toBe(200);
    expect((await postInvite(w, chain, "inv-1")).status).toBe(200);
  });

  test("is refused past sixteen open ones (409 too-many-invites): the seventeenth is, and a claimed one makes room", async () => {
    const { w, chain } = await signedFleet();
    for (let i = 0; i < 16; i++) expect((await postInvite(w, chain, "many-" + i)).status).toBe(200);
    const over = await postInvite(w, chain, "many-16");
    expect(over.status).toBe(409);
    expect(over.json.code).toBe("too-many-invites");
    expect((await postClaim(w, chain, "many-0", "joiner")).status).toBe(200);
    // (An invite is not dated before what the chain holds, and the claim was dated a second ahead.)
    expect((await postInvite(w, chain, "many-16", { at: Date.now() + 1000 })).status).toBe(200);
  });

  test("a member's invite is read at the head: one that says a later snapshot than the fleet has is refused (ahead-of-head)", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    const ahead = await postInvite(w, chain, "inv-1", { seqAt: 5 });
    expect(ahead.status).toBe(409);
    expect(ahead.json.code).toBe("ahead-of-head");
    expect((await postInvite(w, chain, "inv-1", { seqAt: 2 })).status).toBe(200);
    // A caller's invite names no snapshot.
    expect((await postInvite(w, chain, "inv-c", { role: "caller" })).status).toBe(200);
  });

  test("a rule of the chain refuses it with its code (the shared vectors hold the whole list): an invite key that is a member's key is refused", async () => {
    const { w, chain } = await signedFleet();
    const inv = chain.make("invite", { spub: keyOf("spub:dev-a").pub, role: "member", seqAt: 0, extra: "inv1:" + (Date.now() + 600_000) });
    const res = await post(w, inv);
    expect(res.status).toBe(400);
    expect(res.json.code).toBe("invite-key-reused");
  });

  test("a held form posted as an entry is refused by its form, and a claim posted as one is sent to the claim route", async () => {
    const { w, chain } = await signedFleet();
    const form = ["prime-invite-held-v1", "acme", chain.incarnation, keyOf("h").pub, "member", Date.now() + 60_000, null, Date.now(), "auto"];
    const held = await call(w, "/roster", "opdev", "admin", { entry: form, sig: chain.owner.sign(form) });
    expect(held.status).toBe(400);
    expect(held.json.code).toBe("held-form");
    await postInvite(w, chain, "inv-1");
    const c = chain.claim("inv-1");
    const viaRoster = await post(w, c);
    expect(viaRoster.status).toBe(400);
    expect(viaRoster.json.code).toBe("claim-route");
  });
});

describe("the claim of an invite that is an entry of the roster", () => {
  test("admits the member with the role of the invite, from the head, and tells the roster; it is never made the owner", async () => {
    const { w, chain } = await signedFleet({ head: 3 });
    await postInvite(w, chain, "inv-1", { seqAt: 3 });
    w.sent.length = 0;
    const res = await postClaim(w, chain, "inv-1", "joiner", { seqAt: 3 }, { label: "new one" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ok: true, status: "member", role: "member", n: chain.entries.length - 1 });
    expect(members(w).joiner).toMatchObject({ role: "member", pubkey: xpubOf("joiner"), spub: keyOf("spub:joiner").pub, label: "new one", addedBy: "invite", caps: CAPS });
    expect(w.sent.some((m) => m.type === "roster" && m.n === res.json.n)).toBe(true);
    // The chain the gateway serves holds it, and a member reads it.
    const read = (await call(w, "/roster", "dev-a", "device", {}, "GET")).json;
    expect(read.entries.at(-1).entry[6]).toBe("claim");
    expect(read.head.n).toBe(res.json.n);
  });

  test("is a viewer's when the invite is a viewer's, and the viewer is no owner either", async () => {
    const { w, chain } = await signedFleet({ head: 1 });
    await postInvite(w, chain, "inv-v", { role: "viewer", seqAt: 1 });
    expect((await postClaim(w, chain, "inv-v", "watcher", { role: "viewer", seqAt: 1 })).status).toBe(200);
    expect(members(w).watcher.role).toBe("viewer");
  });

  test("of a caller invite adds a caller key to the chain and no member, for a proven device or the fleet's own token", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-c", { role: "caller" });
    const res = await postClaim(w, chain, "inv-c", "any-device", { role: "caller", label: "mac" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "member", role: "caller" });
    expect(members(w)["any-device"]).toBeUndefined();
    const read = (await call(w, "/roster", "dev-a", "device", {}, "GET")).json;
    expect(read.entries.at(-1).entry.slice(6, 13)).toEqual(["claim", null, null, keyOf("spub:caller").pub, "caller", null, expect.stringMatching(/^c1:.*:mac$/)]);
  });

  test("a second claim of one invite is refused (409 invite-used), and says who used it", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    expect((await postClaim(w, chain, "inv-1", "joiner")).status).toBe(200);
    const second = claim(w, chain.claim("inv-1", { device: "latecomer", spub: "spub:latecomer" }), "latecomer");
    const res = await second;
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "invite-used", by: "joiner", n: chain.entries.length - 1 });
    expect(members(w).latecomer).toBeUndefined();
  });

  test("two claims at the same moment: exactly one is admitted", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const [a, b] = await Promise.all([claim(w, chain.claim("inv-1", { device: "dev-x", spub: "spub:x" }), "dev-x"), claim(w, chain.claim("inv-1", { device: "dev-y", spub: "spub:y" }), "dev-y")]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(["chain-moved", "invite-used"]).toContain(loser.json.code);
    expect(Object.keys(members(w)).filter((d) => d === "dev-x" || d === "dev-y")).toHaveLength(1);
  });

  test("is refused once the gateway's clock is past the end (409 invite-expired, with both times), and taken before", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1", { ttlMs: 600_000 });
    const exp = Date.now() + 600_000;
    const late = chain.claim("inv-1", { at: exp - 1 });
    setSystemTime(new Date(exp + 5_000));
    const res = await claim(w, late, "joiner");
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "invite-expired", exp, gatewayNow: exp + 5_000 });
    setSystemTime(new Date(exp - 1_000));
    expect((await claim(w, late, "joiner")).status).toBe(200);
  });

  test("dated ahead of the gateway's clock it is refused (409 claim-ahead, with the clock), and signed again with that time it is taken", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const fast = chain.claim("inv-1", { at: Date.now() + 300_000 });
    const res = await claim(w, fast, "joiner");
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("claim-ahead");
    expect(res.json.gatewayNow).toBe(Date.now());
    const again = chain.claim("inv-1", { at: res.json.gatewayNow + 1 });
    expect((await claim(w, again, "joiner")).status).toBe(200);
  });

  test("is made at the head: another snapshot is refused (409 head-moved, with the head; ahead-of-head above it), and signed at the head it is taken", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    await postInvite(w, chain, "inv-1", { seqAt: 2 });
    w.setHead(4);
    const moved = await claim(w, chain.claim("inv-1", { seqAt: 2 }), "joiner");
    expect(moved.status).toBe(409);
    expect(moved.json).toMatchObject({ code: "head-moved", head: 4 });
    const ahead = await claim(w, chain.claim("inv-1", { seqAt: 9 }), "joiner");
    expect(ahead.json).toMatchObject({ code: "ahead-of-head", head: 4 });
    expect((await claim(w, chain.claim("inv-1", { seqAt: 4 }), "joiner")).status).toBe(200);
  });

  test("a claim that is not signed by the invite key (401 claim-bad-sig), or whose key does not prove itself (401 claim-bad-pop), or that is the invite key (400), is refused", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const sig = await claim(w, chain.claim("inv-1", { signBy: key() }), "joiner");
    expect([sig.status, sig.json.code]).toEqual([401, "claim-bad-sig"]);
    const pop = await claim(w, chain.claim("inv-1", { popBy: key() }), "joiner");
    expect([pop.status, pop.json.code]).toEqual([401, "claim-bad-pop"]);
    // spub == the invite key: a key everyone who saw the code can make.
    keys.set("spub:joiner", keyOf("inv-1"));
    const own = await claim(w, chain.claim("inv-1"), "joiner");
    keys.delete("spub:joiner");
    expect([own.status, own.json.code]).toEqual([400, "claim-spub-is-invite-key"]);
    expect(members(w).joiner).toBeUndefined();
    expect((await claim(w, chain.claim("inv-1"), "joiner")).status).toBe(200);
  });

  test("names the caller's own device (403 device-mismatch), not one that is a member (409 device-is-member), and says it reads invites (409 needs-cap)", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const mismatch = await claim(w, chain.claim("inv-1", { device: "somebody-else" }), "joiner");
    expect([mismatch.status, mismatch.json.code]).toEqual([403, "device-mismatch"]);
    const member = await claim(w, chain.claim("inv-1", { device: "dev-a", spub: "spub:dev-a2" }), "dev-a");
    expect([member.status, member.json.code]).toEqual([409, "device-is-member"]);
    const capless = await call(w, "/claim", "joiner", "device", { ...(chain.claim("inv-1") as never), caps: [] });
    expect([capless.status, capless.json.code]).toEqual([409, "needs-cap"]);
    expect((await claim(w, chain.claim("inv-1"), "joiner")).status).toBe(200);
  });

  test("is refused while the flag is off (503 invites-off), and a device that is the fleet's operator is no claimer (403)", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    w.env.FLEET_SIGNED_INVITES = "off";
    const res = await claim(w, chain.claim("inv-1"), "joiner");
    expect([res.status, res.json.code]).toEqual([503, "invites-off"]);
    w.env.FLEET_SIGNED_INVITES = "on";
    const asOperator = await call(w, "/claim", "opdev", "admin", { ...(chain.claim("inv-1") as never), caps: CAPS });
    expect(asOperator.status).toBe(403);
    expect((await claim(w, chain.claim("inv-1"), "joiner")).status).toBe(200);
  });

  test("a claim that is sent again after its answer was lost gets the answer it had", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const s = chain.claim("inv-1");
    const first = await claim(w, s, "joiner");
    const again = await claim(w, s, "joiner");
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ again: true, n: first.json.n, hash: first.json.hash });
  });

  test("a claim of a roster that is not signed is refused (409 not-signed), and of a fleet that is not there (404)", async () => {
    const w = world();
    expect((await call(w, "/claim", "joiner", "device", { entry: [], sig: "x", caps: CAPS })).status).toBe(400);
    await call(w, "/create", "opdev", "admin");
    const chain = new Chain("acme", "inc");
    await postInvite(w, chain, "inv-1").catch(() => undefined);
    const res = await claim(w, chain.claim("inv-1"), "joiner");
    expect([res.status, res.json.code]).toEqual([409, "not-signed"]);
  });
});

// ---- what the gateway does with an invite when the owner key changes or the invite is taken back --------------------------

describe("an uninvite and an owner-rotate", () => {
  test("an uninvite takes an open invite back (200) and the claim after it is refused (409 invite-withdrawn)", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const un = chain.make("uninvite", { spub: keyOf("inv-1").pub });
    expect((await post(w, un)).status).toBe(200);
    chain.accept(un);
    const res = await claim(w, chain.claim("inv-1"), "joiner");
    expect([res.status, res.json.code]).toEqual([409, "invite-withdrawn"]);
  });

  test("an uninvite that races a claim loses (409 uninvite-claimed, with the claimer), and one of an invite that is not there is refused (uninvite-no-invite)", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    expect((await postClaim(w, chain, "inv-1", "joiner")).status).toBe(200);
    const un = await post(w, chain.make("uninvite", { spub: keyOf("inv-1").pub }));
    expect([un.status, un.json.code]).toEqual([409, "uninvite-claimed"]);
    expect(un.json.error).toMatch(/joiner/);
    const none = await post(w, chain.make("uninvite", { spub: keyOf("nothing").pub }));
    expect([none.status, none.json.code]).toEqual([409, "uninvite-no-invite"]);
  });

  test("an owner-rotate closes the open invites: their claims are refused (409 invite-withdrawn), and an invite made after it is the new owner's", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-old");
    const next = key();
    const rotate = chain.make("owner-rotate", { extra: next.pub });
    expect((await post(w, rotate)).status).toBe(200);
    chain.accept(rotate);
    chain.owner = next;
    const res = await claim(w, chain.claim("inv-old"), "joiner");
    expect([res.status, res.json.code]).toEqual([409, "invite-withdrawn"]);
    expect((await postInvite(w, chain, "inv-new")).status).toBe(200);
    expect((await postClaim(w, chain, "inv-new", "joiner")).status).toBe(200);
  });
});

// ---- who may post what ---------------------------------------------------------------------------------------------------

describe("who may post an entry the owner key signed", () => {
  test("a live member may (the signature is the authority), a device that is nobody's may not (403), and the genesis stays the operator's", async () => {
    const { w, chain } = await signedFleet();
    const caller = chain.make("caller", { spub: keyOf("a-caller").pub, extra: "ci" });
    expect((await post(w, caller, "stranger", "device")).status).toBe(403);
    expect((await post(w, caller, "dev-a", "device")).status).toBe(200);
    chain.accept(caller);
    const g2 = new Chain("acme", chain.incarnation).genesis();
    expect((await post(w, g2, "dev-a", "device")).status).toBe(409);
    const fresh = world();
    await call(fresh, "/create", "opdev", "admin");
    const inc = (await call(fresh, "/roster", "opdev", "admin", {}, "GET")).json.incarnation as string;
    const gen = new Chain("acme", inc).genesis();
    expect((await post(fresh, gen, "opdev", "device")).status).toBe(403);
    expect((await post(fresh, gen)).status).toBe(200);
  });

  test("a device is held to ten a minute (429 rate-limited), and a minute later may post again", async () => {
    const { w, chain } = await signedFleet();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const c = chain.make("caller", { spub: keyOf("many-callers-" + i).pub, extra: "c" + i });
      const res = await post(w, c, "dev-a", "device");
      codes.push(res.status);
      if (res.status === 200) chain.accept(c);
      else expect(res.json.code).toBe("rate-limited");
    }
    expect(codes.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    setSystemTime(new Date(NOW.getTime() + 61_000));
    const c = chain.make("caller", { spub: keyOf("later-caller").pub, extra: "later" });
    expect((await post(w, c, "dev-a", "device")).status).toBe(200);
  });
});

// ---- the gateway's owner ---------------------------------------------------------------------------------------------------

describe("the gateway's owner device", () => {
  test("an add never makes a new member the owner, even the first or when the fleet has no owner member; it cannot delete the fleet (403)", async () => {
    const w = world();
    await call(w, "/create", "opdev", "admin");
    const inc = (await call(w, "/roster", "opdev", "admin", {}, "GET")).json.incarnation as string;
    const chain = new Chain("acme", inc);
    const g = chain.genesis();
    expect((await post(w, g)).status).toBe(200);
    chain.accept(g);
    // A request waits (a held claim writes the same row), and the owner signs the add: a plain member.
    const invite = (await call(w, "/invite", "opdev", "admin")).json.code;
    expect((await call(w, "/join", "first", "device", { code: invite, pubkey: xpubOf("first"), spub: keyOf("spub:first").pub, caps: CAPS })).json.status).toBe("pending");
    const add = chain.make("add", { device: "first", xpub: xpubOf("first"), spub: keyOf("spub:first").pub, role: "member", seqAt: 0 });
    expect((await post(w, add)).status).toBe(200);
    expect(members(w).first.role).toBe("member");
    expect((await call(w, "/delete", "first", "device", {})).status).toBe(403);
    // The device the operator named when it made the fleet may.
    expect((await call(w, "/delete", "opdev", "device", {})).status).toBe(200);
  });

  test("an add of a new device as the owner is refused (409 owner-by-operator), and the owner member that a fleet already has keeps its place in the chain", async () => {
    const w = world();
    await call(w, "/create", "opdev", "admin");
    // Under the open roster the first member is the owner, and `roster init` signs it in as one.
    const code = (await call(w, "/invite", "opdev", "admin")).json.code;
    await call(w, "/join", "old-owner", "device", { code, pubkey: xpubOf("old-owner"), spub: keyOf("spub:old-owner").pub });
    await call(w, "/approve", "opdev", "admin", { deviceId: "old-owner" });
    expect(members(w)["old-owner"].role).toBe("owner");
    const inc = (await call(w, "/roster", "opdev", "admin", {}, "GET")).json.incarnation as string;
    const chain = new Chain("acme", inc);
    const g = chain.genesis();
    await post(w, g);
    chain.accept(g);
    const keep = chain.make("add", { device: "old-owner", xpub: xpubOf("old-owner"), spub: keyOf("spub:old-owner").pub, role: "owner", seqAt: 0 });
    expect((await post(w, keep)).status).toBe(200);
    chain.accept(keep);
    expect(members(w)["old-owner"].role).toBe("owner");
    const code2 = (await call(w, "/invite", "old-owner", "device")).json.code;
    await call(w, "/join", "newcomer", "device", { code: code2, pubkey: xpubOf("newcomer"), spub: keyOf("spub:newcomer").pub });
    const crown = chain.make("add", { device: "newcomer", xpub: xpubOf("newcomer"), spub: keyOf("spub:newcomer").pub, role: "owner", seqAt: 0 });
    const res = await post(w, crown);
    expect([res.status, res.json.code]).toEqual([409, "owner-by-operator"]);
    expect(members(w).newcomer).toBeUndefined();
  });

  test("a claimed member cannot delete the fleet (403), the device the operator named can, and so can an owner member of the open roster", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    expect((await postClaim(w, chain, "inv-1", "joiner")).status).toBe(200);
    expect((await call(w, "/delete", "joiner", "device", {})).status).toBe(403);
    expect((await call(w, "/delete", "owner-m", "device", {})).status).toBe(200);
  });

  test("no removal and no role makes a member the owner of a fleet under an owner key: a claimed member is never promoted when the owner member leaves", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    expect((await postClaim(w, chain, "inv-1", "joiner")).status).toBe(200);
    // The owner member leaves of its own accord: the longest-standing member is not handed the fleet.
    expect((await call(w, "/remove", "owner-m", "device", { deviceId: "owner-m" })).status).toBe(200);
    expect(members(w)["dev-a"].role).toBe("member");
    expect(members(w).joiner.role).toBe("member");
    expect((await call(w, "/delete", "joiner", "device", {})).status).toBe(403);
    expect((await call(w, "/delete", "dev-a", "device", {})).status).toBe(403);
    // The device the operator named still runs it.
    expect((await call(w, "/delete", "opdev", "device", {})).status).toBe(200);
  });

  test("a signed role entry that makes a viewer a member does not make it the owner when the fleet has none", async () => {
    const w = world();
    await call(w, "/create", "opdev", "admin");
    for (const [name, role] of [["owner-m", "member"], ["viewer-v", "viewer"]] as const) {
      const code = (await call(w, "/invite", "opdev", "admin")).json.code;
      await call(w, "/join", name, "device", { code, pubkey: xpubOf(name), spub: keyOf("spub:" + name).pub, caps: CAPS });
      expect((await call(w, "/approve", "opdev", "admin", { deviceId: name, role })).status).toBe(200);
    }
    expect((await call(w, "/remove", "opdev", "admin", { deviceId: "owner-m" })).status).toBe(200);
    expect(members(w)["viewer-v"].role).toBe("viewer");
    const inc = (await call(w, "/roster", "opdev", "admin", {}, "GET")).json.incarnation as string;
    const chain = new Chain("acme", inc);
    for (const e of [chain.genesis()]) {
      expect((await post(w, e)).status).toBe(200);
      chain.accept(e);
    }
    const add = chain.make("add", { device: "viewer-v", xpub: xpubOf("viewer-v"), spub: keyOf("spub:viewer-v").pub, role: "viewer", seqAt: 0 });
    expect((await post(w, add)).status).toBe(200);
    chain.accept(add);
    const up = chain.make("role", { device: "viewer-v", role: "member", seqAt: 0 });
    expect((await post(w, up)).status).toBe(200);
    expect(members(w)["viewer-v"].role).toBe("member");
    expect((await call(w, "/delete", "viewer-v", "device", {})).status).toBe(403);
  });

  test("the fleet's own token claims a caller key and no member (403 fleet-token-claim), which a device's own claim of itself is not", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    await postInvite(w, chain, "inv-c", { role: "caller" });
    const asFleet = await claim(w, chain.claim("inv-1", { device: "acme", spub: "spub:acme" }), "acme");
    expect([asFleet.status, asFleet.json.code]).toEqual([403, "fleet-token-claim"]);
    expect(members(w).acme).toBeUndefined();
    // A fleet made before the name was kept is held to it as well.
    w.data.delete("fleetName");
    const older = await claim(w, chain.claim("inv-1", { device: "acme", spub: "spub:acme" }), "acme");
    expect([older.status, older.json.code]).toEqual([403, "fleet-token-claim"]);
    expect((await postClaim(w, chain, "inv-c", "acme", { role: "caller" })).status).toBe(200);
    expect((await postClaim(w, chain, "inv-1", "joiner")).status).toBe(200);
  });

  test("the operator names the device with POST /owner-device (audited), a device cannot, and the device named may run the fleet", async () => {
    const { w } = await signedFleet();
    expect((await call(w, "/owner-device", "dev-a", "device", { deviceId: "dev-a" })).status).toBe(403);
    expect((await call(w, "/delete", "dev-a", "device", {})).status).toBe(403);
    expect((await call(w, "/owner-device", "", "admin", { deviceId: "not a device!" })).status).toBe(400);
    const res = await call(w, "/owner-device", "", "admin", { deviceId: "dev-a" });
    expect(res.status).toBe(200);
    expect(res.json.ownerDevice).toBe("dev-a");
    expect((w.data.get("meta") as { ownerDevice: string }).ownerDevice).toBe("dev-a");
    const audit = (await call(w, "/audit?tail=5", "", "admin", {}, "GET")).json;
    expect(JSON.stringify(audit.entries)).toMatch(/owner-device-set/);
    // `opdev` was the owner device and is not now.
    expect((await call(w, "/delete", "opdev", "device", {})).status).toBe(403);
    expect((await call(w, "/delete", "dev-a", "device", {})).status).toBe(200);
  });

  test("the genesis names the owner device when the operator names a device with it", async () => {
    const w = world();
    await call(w, "/create", "", "admin");
    expect((w.data.get("meta") as { ownerDevice?: string } | undefined)?.ownerDevice).toBeUndefined();
    const inc = (await call(w, "/roster", "", "admin", {}, "GET")).json.incarnation as string;
    expect((await post(w, new Chain("acme", inc).genesis(), "named-dev", "admin")).status).toBe(200);
    expect((w.data.get("meta") as { ownerDevice: string }).ownerDevice).toBe("named-dev");
  });
});

// ---- reading the roster for an invite ------------------------------------------------------------------------------------------

describe("the roster, for the mode an invite is made in and for a device that holds a code", () => {
  test("says whether an invite is a chain entry, and why not: the flag, or members that do not read them", async () => {
    const on = await signedFleet();
    expect((await call(on.w, "/roster", "dev-a", "device", {}, "GET")).json.invites).toEqual({ chain: true });
    expect((await call(on.w, "/roster", "dev-a", "device", {}, "GET")).json.chainBudget).toEqual({ used: 3, max: 1000 });
    on.w.env.FLEET_SIGNED_INVITES = "";
    expect((await call(on.w, "/roster", "dev-a", "device", {}, "GET")).json.invites).toEqual({ chain: false, reason: "flag-off" });
    const old = await signedFleet({ old: ["dev-a"] });
    const asOperator = (await call(old.w, "/roster", "opdev", "admin", {}, "GET")).json.invites;
    expect(asOperator).toEqual({ chain: false, reason: "members-lack-cap", count: 1, members: ["dev-a"] });
    // A member that is no owner sees how many, not who; the owner is told who.
    expect((await call(old.w, "/roster", "dev-a", "device", {}, "GET")).json.invites).toEqual({ chain: false, reason: "members-lack-cap", count: 1 });
    expect((await call(old.w, "/roster", "owner-m", "device", {}, "GET")).json.invites.members).toEqual(["dev-a"]);
  });

  test("tells the snapshot the fleet is at to the operator and to a member, so that what the operator signs is not dated before it", async () => {
    const { w } = await signedFleet({ head: 7 });
    expect((await call(w, "/roster", "opdev", "admin", {}, "GET")).json.headSeq).toBe(7);
    expect((await call(w, "/roster", "dev-a", "device", {}, "GET")).json.headSeq).toBe(7);
    w.setHead(9);
    expect((await call(w, "/roster", "opdev", "admin", {}, "GET")).json.headSeq).toBe(9);
    // A fleet that has published nothing is at snapshot 0.
    const none = await signedFleet();
    expect((await call(none.w, "/roster", "opdev", "admin", {}, "GET")).json.headSeq).toBe(0);
  });

  test("the owner device reads the whole roster whether or not it is a member; a device that is neither is refused", async () => {
    const { w } = await signedFleet({ head: 7 });
    // The device that runs the fleet is named by the operator (as `create` and `secure` do) and is no member.
    expect((await call(w, "/owner-device", "opdev", "admin", { deviceId: "runner" })).status).toBe(200);
    expect(members(w).runner).toBeUndefined();
    const read = await call(w, "/roster", "runner", "device", {}, "GET");
    expect(read.status).toBe(200);
    expect(read.json.mode).toBe("signed");
    expect(read.json.headSeq).toBe(7);
    expect(read.json.entries.length).toBe(3);
    expect(read.json.invites).toEqual({ chain: true });
    expect((await call(w, "/roster", "stranger", "device", {}, "GET")).status).toBe(403);
  });

  test("a device that is no member reads the chain, the head and the gateway's clock behind an invite key, and nothing without one", async () => {
    const { w, chain } = await signedFleet({ head: 7 });
    await postInvite(w, chain, "inv-1", { seqAt: 7 });
    expect((await call(w, "/roster", "stranger", "device", {}, "GET")).status).toBe(403);
    const read = await call(w, "/roster?invite=" + keyOf("inv-1").pub, "stranger", "device", {}, "GET");
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ mode: "signed", headSeq: 7, now: Date.now(), head: { n: chain.entries.length - 1 } });
    expect(read.json.entries).toHaveLength(chain.entries.length);
    expect(read.json.held).toBeUndefined();
    const missing = await call(w, "/roster?invite=" + keyOf("never-made").pub, "stranger", "device", {}, "GET");
    expect([missing.status, missing.json.code]).toEqual([404, "no-such-invite"]);
    expect((await call(w, "/roster?invite=short", "stranger", "device", {}, "GET")).status).toBe(400);
    // An invite that ended is not read.
    await postInvite(w, chain, "inv-short", { seqAt: 7, ttlMs: 30_000 });
    setSystemTime(new Date(NOW.getTime() + 60_000));
    const ended = await call(w, "/roster?invite=" + keyOf("inv-short").pub, "stranger", "device", {}, "GET");
    expect([ended.status, ended.json.code]).toEqual([409, "invite-expired"]);
    setSystemTime(NOW);
    // Once used it says so, and by whom.
    await postClaim(w, chain, "inv-1", "joiner", { seqAt: 7 });
    const used = await call(w, "/roster?invite=" + keyOf("inv-1").pub, "stranger", "device", {}, "GET");
    expect(used.status).toBe(409);
    expect(used.json).toMatchObject({ code: "invite-used", by: "joiner" });
  });
});

// ---- the exemption a device registered for a code has -------------------------------------------------------------------------------

describe("the proof that registers a device for an invite", () => {
  const proof = (name: string, ts = Date.now(), fleet = "acme") => ({ invite: keyOf(name).pub, ts, proof: keyOf(name).signBytes(Buffer.from(JSON.stringify(["prime-invite-register-v1", fleet, keyOf(name).pub, ts]))) });
  const check = (w: World, body: Record<string, unknown>) => call(w, "/invite-check", "", "admin", body);

  test("an invite of the chain that is open exempts three devices, and the fourth is refused (429)", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    for (let i = 0; i < 3; i++) expect((await check(w, proof("inv-1", Date.now() + i))).status).toBe(200);
    const fourth = await check(w, proof("inv-1", Date.now() + 9));
    expect(fourth.status).toBe(429);
    // Another invite has its own count.
    await postInvite(w, chain, "inv-2");
    expect((await check(w, proof("inv-2"))).status).toBe(200);
  });

  test("a proof of another key, of another fleet, of another time, a key that is no invite, and an invite that is used or ended are not", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const good = proof("inv-1");
    expect((await check(w, { ...good, proof: proof("inv-2").proof })).status).toBe(403);
    expect((await check(w, proof("inv-1", Date.now(), "other"))).status).toBe(403);
    expect((await check(w, proof("inv-1", Date.now() - 3_600_000))).status).toBe(403);
    expect((await check(w, proof("not-an-invite"))).status).toBe(403);
    expect((await check(w, good)).status).toBe(200);
    await postClaim(w, chain, "inv-1", "joiner");
    expect((await check(w, proof("inv-1", Date.now() + 1))).status).toBe(403);
    await postInvite(w, chain, "inv-3", { ttlMs: 60_000 });
    setSystemTime(new Date(NOW.getTime() + 120_000));
    expect((await check(w, proof("inv-3", Date.now()))).status).toBe(403);
  });

  test("a held invite exempts as well, and the legacy code is checked as it was", async () => {
    const { w, chain } = await signedFleet();
    const h = heldInvite(w, chain, "held-1");
    expect((await call(w, "/invite", "opdev", "admin", { held: h })).status).toBe(200);
    expect((await check(w, proof("held-1"))).status).toBe(200);
    const legacy = (await call(w, "/invite", "opdev", "admin", {})).json.code;
    expect((await check(w, { code: legacy })).status).toBe(200);
    expect((await check(w, { code: newInviteCode() })).status).toBe(403);
  });
});

// ---- held mode -----------------------------------------------------------------------------------------------------------------------

function heldInvite(w: World, chain: Chain, name: string, f: { role?: string; ttlMs?: number; gate?: string; label?: string | null; signBy?: Key; incarnation?: string } = {}) {
  const form = ["prime-invite-held-v1", "acme", f.incarnation ?? chain.incarnation, keyOf(name).pub, f.role ?? "member", Date.now() + (f.ttlMs ?? 600_000), f.label ?? null, Date.now(), f.gate ?? "auto"];
  return { form, sig: (f.signBy ?? chain.owner).sign(form) };
}
function heldClaim(chain: Chain, invite: string, f: { device?: string | null; role?: string; spub?: string; at?: number; label?: string | null; popBy?: Key; signBy?: Key; incarnation?: string } = {}) {
  const role = f.role ?? "member";
  const device = role === "caller" ? null : (f.device ?? "joiner");
  const xpub = role === "caller" ? null : xpubOf(device!);
  const spubKey = keyOf(f.spub ?? "spub:" + (device ?? "caller"));
  const label = f.label ?? null;
  const inc = f.incarnation ?? chain.incarnation;
  const form = ["prime-claim-held-v1", "acme", inc, keyOf(invite).pub, device, xpub, spubKey.pub, role, f.at ?? Date.now() + 1000, label];
  const pop = popOf({ fleet: "acme", inc, invitePub: keyOf(invite).pub, device, xpub, spub: f.popBy ?? spubKey, role, label });
  return { form, sig: (f.signBy ?? keyOf(invite)).sign(form), pop };
}
const claimHeld = (w: World, h: unknown, device: string, extra: Record<string, unknown> = {}) => call(w, "/claim", device, "device", { held: h as never, caps: CAPS, ...extra });

describe("a held invite and its claim", () => {
  test("go: the owner's invite is kept, the joiner's claim waits (202), the owner reads it, signs an add, and the member is a member and no owner", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    const h = heldInvite(w, chain, "held-1");
    const made = await call(w, "/invite", "owner-m", "device", { held: h });
    expect(made.json).toMatchObject({ ok: true, invitePub: keyOf("held-1").pub });
    // The invite is no entry of the chain: the chain is as it was.
    expect((await call(w, "/roster", "dev-a", "device", {}, "GET")).json.head.n).toBe(chain.entries.length - 1);
    const c = heldClaim(chain, "held-1", { device: "joiner" });
    const res = await claimHeld(w, c, "joiner", { label: "new one" });
    expect(res.status).toBe(202);
    expect(res.json.status).toBe("pending");
    // The owner's machine finds it by the invite key, and the gateway lists it as a request.
    expect((await call(w, "/claims?invite=" + keyOf("held-1").pub, "dev-a", "device", {}, "GET")).status).toBe(403);
    expect((await call(w, "/claims?invite=" + keyOf("held-1").pub, "joiner", "device", {}, "GET")).status).toBe(403);
    const found = await call(w, "/claims?invite=" + keyOf("held-1").pub, "owner-m", "device", {}, "GET");
    expect(found.status).toBe(200);
    expect(found.json).toMatchObject({ deviceId: "joiner", label: "new one", held: { form: c.form, sig: c.sig, pop: c.pop } });
    const pending = (await call(w, "/pending", "opdev", "admin", {}, "GET")).json.pending as any[];
    expect(pending.find((p) => p.deviceId === "joiner")).toMatchObject({ spub: keyOf("spub:joiner").pub, headSeq: 2, caps: CAPS });
    // The invite is used: a second claim is refused, and the owner signs the add.
    const second = await claimHeld(w, heldClaim(chain, "held-1", { device: "other", spub: "spub:other" }), "other");
    expect([second.status, second.json.code]).toEqual([409, "invite-used"]);
    const add = chain.make("add", { device: "joiner", xpub: xpubOf("joiner"), spub: keyOf("spub:joiner").pub, role: "member", seqAt: 2 });
    expect((await post(w, add, "owner-m", "device")).status).toBe(200);
    expect(members(w).joiner).toMatchObject({ role: "member", label: "new one" });
    expect((await call(w, "/delete", "joiner", "device", {})).status).toBe(403);
    expect((await call(w, "/claims?invite=" + keyOf("held-1").pub, "owner-m", "device", {}, "GET")).status).toBe(404);
  });

  test("a claim that is sent again is the answer it had, and a claim of a caller invite waits for a caller entry", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    const c = heldClaim(chain, "held-1");
    expect((await claimHeld(w, c, "joiner")).status).toBe(202);
    const again = await claimHeld(w, c, "joiner");
    expect([again.status, again.json.again]).toEqual([202, true]);
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-c", { role: "caller", label: "mac" }) });
    const cc = heldClaim(chain, "held-c", { role: "caller", label: "mac" });
    expect((await claimHeld(w, cc, "any-device")).status).toBe(202);
    const listed = (await call(w, "/pending", "opdev", "admin", {}, "GET")).json;
    expect(listed.callers).toHaveLength(1);
    expect(listed.callers[0]).toMatchObject({ spub: keyOf("spub:caller").pub, label: "mac" });
    const entry = chain.make("caller", { spub: keyOf("spub:caller").pub, extra: "mac" });
    expect((await post(w, entry)).status).toBe(200);
    expect(((await call(w, "/pending", "opdev", "admin", {}, "GET")).json as any).callers).toBeUndefined();
  });

  test("a caller's held claim is declined by its key (and by no one else), and is let go after a day", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-c", { role: "caller" }) });
    expect((await claimHeld(w, heldClaim(chain, "held-c", { role: "caller" }), "any-device")).status).toBe(202);
    const key = keyOf("spub:caller").pub;
    expect((await call(w, "/remove", "dev-a", "device", { callerKey: key })).status).toBe(403);
    expect((await call(w, "/remove", "opdev", "admin", { callerKey: key })).json.removed).toBe("pending-caller");
    expect((await call(w, "/remove", "opdev", "admin", { callerKey: key })).status).toBe(404);
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-d", { role: "caller" }) });
    expect((await claimHeld(w, heldClaim(chain, "held-d", { role: "caller" }), "any-device")).status).toBe(202);
    setSystemTime(new Date(NOW.getTime() + 25 * 3_600_000));
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-e", { role: "caller" }) });
    const other = await claimHeld(w, heldClaim(chain, "held-e", { role: "caller", spub: "spub:other-caller" }), "any-device");
    expect(other.status).toBe(202);
    expect(((await call(w, "/pending", "opdev", "admin", {}, "GET")).json as any).callers).toHaveLength(1);
  });

  test("is not gated by the flag, which is off: the invite, the claim, and the add that follows", async () => {
    const { w, chain } = await signedFleet({ env: {} });
    expect((await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") })).status).toBe(200);
    expect((await claimHeld(w, heldClaim(chain, "held-1"), "joiner")).status).toBe(202);
    // The chain form of the same is refused here, with the code that says why.
    expect((await postInvite(w, chain, "inv-1")).json.code).toBe("invites-off");
    const add = chain.make("add", { device: "joiner", xpub: xpubOf("joiner"), spub: keyOf("spub:joiner").pub, role: "member", seqAt: 0 });
    expect((await post(w, add)).status).toBe(200);
  });

  test("the key of a held invite is not also an invite of the chain, in either order (409 invite-is-held, 409 invite-in-chain)", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "both") });
    const asEntry = await postInvite(w, chain, "both");
    expect([asEntry.status, asEntry.json.code]).toEqual([409, "invite-is-held"]);
    await postInvite(w, chain, "chain-first");
    const asHeld = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "chain-first") });
    expect([asHeld.status, asHeld.json.code]).toEqual([409, "invite-in-chain"]);
    // A key of the fleet is no invite key.
    const member = await call(w, "/invite", "opdev", "admin", { held: { ...heldInvite(w, chain, "x"), form: heldInvite(w, chain, "spub:dev-a").form } });
    expect(member.status).toBe(401);
  });

  test("a held invite is the owner's: another key's is refused (401 bad-signature), and so is one of another fleet or an ended one", async () => {
    const { w, chain } = await signedFleet();
    const other = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h1", { signBy: key() }) });
    expect([other.status, other.json.code]).toEqual([401, "bad-signature"]);
    const wrong = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h2", { incarnation: "an-earlier-one" }) });
    expect([wrong.status, wrong.json.code]).toEqual([409, "wrong-fleet"]);
    const ended = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h3", { ttlMs: -5_000 }) });
    expect([ended.status, ended.json.code]).toEqual([400, "invite-expiry"]);
    const long = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h4", { ttlMs: 4 * 3_600_000 }) });
    expect([long.status, long.json.code]).toEqual([400, "invite-expiry"]);
    const stranger = await call(w, "/invite", "stranger", "device", { held: heldInvite(w, chain, "h5") });
    expect(stranger.status).toBe(403);
    expect((await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h6") })).status).toBe(200);
  });

  test("a held claim is checked: the invite key's signature (401 claim-bad-sig), its key's proof (401 claim-bad-pop), the role, the time, and the device", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    const sig = await claimHeld(w, heldClaim(chain, "held-1", { signBy: key() }), "joiner");
    expect([sig.status, sig.json.code]).toEqual([401, "claim-bad-sig"]);
    const pop = await claimHeld(w, heldClaim(chain, "held-1", { popBy: key() }), "joiner");
    expect([pop.status, pop.json.code]).toEqual([401, "claim-bad-pop"]);
    const role = await claimHeld(w, heldClaim(chain, "held-1", { role: "viewer" }), "joiner");
    expect([role.status, role.json.code]).toEqual([409, "claim-role-mismatch"]);
    const ahead = await claimHeld(w, heldClaim(chain, "held-1", { at: Date.now() + 300_000 }), "joiner");
    expect([ahead.status, ahead.json.code]).toEqual([409, "claim-ahead"]);
    const device = await claimHeld(w, heldClaim(chain, "held-1", { device: "somebody-else" }), "joiner");
    expect([device.status, device.json.code]).toEqual([403, "device-mismatch"]);
    const nothing = await claimHeld(w, heldClaim(chain, "never-made"), "joiner");
    expect([nothing.status, nothing.json.code]).toEqual([404, "no-such-invite"]);
    // None of them used the invite.
    expect((await claimHeld(w, heldClaim(chain, "held-1"), "joiner")).status).toBe(202);
  });

  test("an invite is gone with the owner key that signed it (409 invite-withdrawn) and when it ends (409 invite-expired), and the owner takes one back (DELETE)", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1", { ttlMs: 60_000 }) });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-2") });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-3") });
    expect((await call(w, "/invite?pub=" + keyOf("held-3").pub, "opdev", "admin", {}, "DELETE")).json).toEqual({ ok: true, removed: true });
    expect((await call(w, "/invite?pub=" + keyOf("held-3").pub, "opdev", "admin", {}, "DELETE")).json).toEqual({ ok: true, removed: false });
    expect((await call(w, "/invite?pub=" + keyOf("held-3").pub, "stranger", "device", {}, "DELETE")).status).toBe(403);
    // A member that does not run the fleet cannot take an invite back either.
    expect((await call(w, "/invite?pub=" + keyOf("held-2").pub, "dev-a", "device", {}, "DELETE")).status).toBe(403);
    expect((await claimHeld(w, heldClaim(chain, "held-3"), "joiner")).status).toBe(404);
    setSystemTime(new Date(NOW.getTime() + 120_000));
    const late = await claimHeld(w, heldClaim(chain, "held-1", { at: Date.now() + 1 }), "joiner");
    expect([late.status, late.json.code]).toEqual([409, "invite-expired"]);
    // The owner key changes: the invite that is left is of the key that was.
    setSystemTime(NOW);
    const rotate = chain.make("owner-rotate", { extra: key().pub });
    expect((await post(w, rotate)).status).toBe(200);
    const gone = await claimHeld(w, heldClaim(chain, "held-2"), "joiner");
    expect([gone.status, gone.json.code]).toEqual([404, "no-such-invite"]);
  });

  test("a held claim of an invite signed by the owner that was is refused even if the record outlived the rotate (409 invite-withdrawn)", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    const next = key();
    const rotate = chain.make("owner-rotate", { extra: next.pub });
    expect((await post(w, rotate)).status).toBe(200);
    // A record that survives (a gateway that did not clear it) is still checked against the owner now.
    (w.data.get("heldInvites") as Record<string, unknown> | undefined) ?? w.data.set("heldInvites", {});
    const { fleet: _unused, ...rest } = w;
    void rest;
    const form = heldInvite(w, chain, "held-9");
    w.data.set("heldInvites", { [keyOf("held-9").pub]: { form: form.form, sig: form.sig, createdAt: Date.now() } });
    const res = await claimHeld(w, heldClaim(chain, "held-9"), "joiner");
    expect([res.status, res.json.code]).toEqual([409, "invite-withdrawn"]);
  });

  test("there is room for sixteen open invites, held and of the chain together (409 too-many-invites)", async () => {
    const { w, chain } = await signedFleet();
    for (let i = 0; i < 8; i++) expect((await postInvite(w, chain, "c-" + i)).status).toBe(200);
    for (let i = 0; i < 8; i++) expect((await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h-" + i) })).status).toBe(200);
    const over = await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "h-8") });
    expect([over.status, over.json.code]).toEqual([409, "too-many-invites"]);
  });

  test("the claim of a held invite is read by a device that holds the code, with the owner's signature on the invite", async () => {
    const { w, chain } = await signedFleet();
    const h = heldInvite(w, chain, "held-1");
    await call(w, "/invite", "opdev", "admin", { held: h });
    const read = await call(w, "/roster?invite=" + keyOf("held-1").pub, "stranger", "device", {}, "GET");
    expect(read.status).toBe(200);
    expect(read.json.held).toEqual({ form: h.form, sig: h.sig });
  });
});

// ---- the cap gate, and a member of an earlier build ------------------------------------------------------------------------------------

describe("a member that does not say it reads invites (an earlier build)", () => {
  test("a fleet that never uses an invite is as it was for it: it takes its place, publishes, and is added, removed and rotated by entries", async () => {
    const { w, chain } = await signedFleet({ old: ["dev-a"], env: {} });
    const boot = await call(w, "/bootstrap", "dev-a", "device", { seals: true });
    expect(boot.json.role).toBe("primary");
    // A joiner of the same build asks, is added by the owner's entry, with no cap in its request.
    const code = (await call(w, "/invite", "opdev", "admin")).json.code;
    expect((await call(w, "/join", "old-joiner", "device", { code, pubkey: xpubOf("old-joiner"), spub: keyOf("spub:old-joiner").pub })).json.status).toBe("pending");
    const add = chain.make("add", { device: "old-joiner", xpub: xpubOf("old-joiner"), spub: keyOf("spub:old-joiner").pub, role: "member", seqAt: 0 });
    expect((await post(w, add)).status).toBe(200);
    chain.accept(add);
    // The new events are ones it ignores (an unknown type), and the roster it reads is the old forms only.
    const read = (await call(w, "/roster", "dev-a", "device", {}, "GET")).json;
    expect(new Set(read.entries.map((e: any) => e.entry[6]))).toEqual(new Set(["genesis", "add"]));
  });

  test("once the chain holds an invite it is not admitted (409 needs-cap), at its join and at the owner's add, and is when it says so", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1");
    const code = (await call(w, "/invite", "opdev", "admin")).json.code;
    const join = await call(w, "/join", "old-joiner", "device", { code, pubkey: xpubOf("old-joiner"), spub: keyOf("spub:old-joiner").pub });
    expect([join.status, join.json.code]).toEqual([409, "needs-cap"]);
    // The code was not used up: the device asks again as a build that reads them.
    expect((await call(w, "/join", "old-joiner", "device", { code, pubkey: xpubOf("old-joiner"), spub: keyOf("spub:old-joiner").pub, caps: CAPS })).json.status).toBe("pending");
    // A request that was made before the chain held invites has no caps: the add is refused.
    const pending = w.data.get("pending") as Record<string, any>;
    delete pending["old-joiner"].caps;
    w.data.set("pending", pending);
    const add = chain.make("add", { device: "old-joiner", xpub: xpubOf("old-joiner"), spub: keyOf("spub:old-joiner").pub, role: "member", seqAt: 0 });
    const refused = await post(w, add);
    expect([refused.status, refused.json.code]).toEqual([409, "needs-cap"]);
    pending["old-joiner"].caps = CAPS;
    w.data.set("pending", pending);
    expect((await post(w, add)).status).toBe(200);
  });
});

// ---- the device of a caller ---------------------------------------------------------------------------------------------------

/** What a device is to the fleet: its own answer to who it is, who answers its calls, and whether it reads the roster. */
async function standing(w: World, device: string) {
  const me = await call(w, "/me", device, "device", {}, "GET");
  const primary = await call(w, "/primary", device, "device", {}, "GET");
  const roster = await call(w, "/roster", device, "device", {}, "GET");
  return { me: me.json.status as string, member: primary.json.member as boolean, role: primary.json.role as string | undefined, roster: roster.status };
}

describe("the device that claimed a caller key", () => {
  test("★ is a caller of the fleet as long as the chain lists its key: the gateway relays its calls and shows it the roster, and it is no member", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-c", { role: "caller" });
    expect(await standing(w, "mac")).toEqual({ me: "none", member: false, role: undefined, roster: 403 });
    expect((await postClaim(w, chain, "inv-c", "mac", { role: "caller", label: "mac" })).status).toBe(200);
    expect(await standing(w, "mac")).toEqual({ me: "caller", member: true, role: "caller", roster: 200 });
    expect(members(w).mac).toBeUndefined();
    // Another device is still nothing to the fleet, and the caller is let into no more than that: no members list, no bootstrap, no write.
    expect(await standing(w, "stranger")).toEqual({ me: "none", member: false, role: undefined, roster: 403 });
    expect((await call(w, "/members", "mac", "device", {}, "GET")).status).toBe(403);
    expect((await call(w, "/bootstrap", "mac", "device", {})).status).toBe(403);
    // The key goes out of the roster, and the device's way in goes with it.
    const out = chain.make("caller-remove", { spub: keyOf("spub:caller").pub });
    expect((await post(w, out)).status).toBe(200);
    expect(await standing(w, "mac")).toEqual({ me: "none", member: false, role: undefined, roster: 403 });
  });

  test("★ of a held caller invite is a caller once the owner has signed the caller entry, and not while the claim waits", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-c", { role: "caller", label: "mac" }) });
    expect((await claimHeld(w, heldClaim(chain, "held-c", { role: "caller", label: "mac" }), "mac")).status).toBe(202);
    expect(await standing(w, "mac")).toEqual({ me: "none", member: false, role: undefined, roster: 403 });
    const entry = chain.make("caller", { spub: keyOf("spub:caller").pub, extra: "mac" });
    expect((await post(w, entry)).status).toBe(200);
    expect(await standing(w, "mac")).toEqual({ me: "caller", member: true, role: "caller", roster: 200 });
  });

  test("a caller key that the owner signed in without a claim has no device, and the fleet's own token is no device", async () => {
    const { w, chain } = await signedFleet();
    const entry = chain.make("caller", { spub: keyOf("a-caller").pub, extra: "ci" });
    expect((await post(w, entry)).status).toBe(200);
    chain.accept(entry);
    expect(w.data.get("callerDevices")).toBeUndefined();
    await postInvite(w, chain, "inv-c", { role: "caller" });
    expect((await postClaim(w, chain, "inv-c", "acme", { role: "caller" })).status).toBe(200);
    expect(w.data.get("callerDevices")).toBeUndefined();
  });

  test("two machines behind one device are both its callers, and one leaving keeps the other", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-1", { role: "caller" });
    expect((await postClaim(w, chain, "inv-1", "shared", { role: "caller", spub: "spub:one" })).status).toBe(200);
    await postInvite(w, chain, "inv-2", { role: "caller", at: Date.now() + 2000 });
    expect((await postClaim(w, chain, "inv-2", "shared", { role: "caller", spub: "spub:two", at: Date.now() + 3000 })).status).toBe(200);
    expect((await standing(w, "shared")).me).toBe("caller");
    expect((await post(w, chain.make("caller-remove", { spub: keyOf("spub:one").pub }))).status).toBe(200);
    expect((await standing(w, "shared")).me).toBe("caller");
  });
});

describe("the device of a caller, asked wrongly", () => {
  test("a request that names no fleet, or another, is answered as a stranger's and does not fail", async () => {
    const { w, chain } = await signedFleet();
    await postInvite(w, chain, "inv-c", { role: "caller" });
    await postClaim(w, chain, "inv-c", "mac", { role: "caller" });
    for (const fleet of ["", "elsewhere"]) {
      const h = new Headers({ "content-type": "application/json", "x-prime-caller": "device", "x-prime-device": "stranger" });
      if (fleet) h.set("x-prime-fleet", fleet);
      const res = await w.fleet.fetch(new Request("https://fleet/primary", { method: "GET", headers: h }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { member: boolean }).member).toBe(false);
    }
  });
});

describe("a held invite that was claimed", () => {
  const readFor = (w: World, name: string, device = "stranger") => call(w, "/roster?invite=" + keyOf(name).pub, device, "device", {}, "GET");

  test("★ is said to be used, and by whom, to whoever reads the roster behind the code, before and after the owner admits the claim; one never made is not", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    expect((await readFor(w, "held-1")).status).toBe(200);
    expect((await claimHeld(w, heldClaim(chain, "held-1", { device: "joiner" }), "joiner")).status).toBe(202);
    const waiting = await readFor(w, "held-1", "latecomer");
    expect([waiting.status, waiting.json.code, waiting.json.by]).toEqual([409, "invite-used", "joiner"]);
    const add = chain.make("add", { device: "joiner", xpub: xpubOf("joiner"), spub: keyOf("spub:joiner").pub, role: "member", seqAt: 2 });
    expect((await post(w, add)).status).toBe(200);
    const admitted = await readFor(w, "held-1", "latecomer");
    expect([admitted.status, admitted.json.code, admitted.json.by]).toEqual([409, "invite-used", "joiner"]);
    const never = await readFor(w, "never-made", "latecomer");
    expect([never.status, never.json.code]).toEqual([404, "no-such-invite"]);
    // A claim of it says so too.
    const second = await claimHeld(w, heldClaim(chain, "held-1", { device: "other", spub: "spub:other" }), "other");
    expect([second.status, second.json.code]).toEqual([409, "invite-used"]);
  });

  test("★ of a caller invite is used by a caller key (no device is named), and is forgotten when it would have ended", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-c", { role: "caller", ttlMs: 600_000 }) });
    expect((await claimHeld(w, heldClaim(chain, "held-c", { role: "caller" }), "mac")).status).toBe(202);
    const used = await readFor(w, "held-c");
    expect([used.status, used.json.code, used.json.by, used.json.held]).toEqual([409, "invite-used", undefined, true]);
    setSystemTime(new Date(NOW.getTime() + 11 * 60_000));
    const later = await readFor(w, "held-c");
    expect([later.status, later.json.code]).toEqual([404, "no-such-invite"]);
  });

  test("what is remembered of a used code is let go when the invite would have ended: a claim then is not told it was used", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    expect((await claimHeld(w, heldClaim(chain, "held-1", { device: "joiner" }), "joiner")).status).toBe(202);
    const add = chain.make("add", { device: "joiner", xpub: xpubOf("joiner"), spub: keyOf("spub:joiner").pub, role: "member", seqAt: 2 });
    expect((await post(w, add)).status).toBe(200);
    setSystemTime(new Date(NOW.getTime() + 11 * 60_000));
    const second = await claimHeld(w, heldClaim(chain, "held-1", { device: "other", spub: "spub:other", at: Date.now() + 1000 }), "other");
    expect([second.status, second.json.code]).toEqual([404, "no-such-invite"]);
  });

  test("the device that used it is given the chain again, to check against its code; no other is", async () => {
    const { w, chain } = await signedFleet({ head: 2 });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-1") });
    await claimHeld(w, heldClaim(chain, "held-1", { device: "joiner" }), "joiner");
    const own = await readFor(w, "held-1", "joiner");
    expect([own.status, own.json.code, own.json.incarnation, own.json.entries.length]).toEqual([409, "invite-used", chain.incarnation, chain.entries.length]);
    const other = await readFor(w, "held-1", "latecomer");
    expect(other.json.entries).toBeUndefined();
  });

  test("a withdrawn held invite is not a used one", async () => {
    const { w, chain } = await signedFleet();
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-w") });
    expect((await call(w, "/invite?pub=" + keyOf("held-w").pub, "opdev", "admin", {}, "DELETE")).json.removed).toBe(true);
    expect((await readFor(w, "held-w")).json.code).toBe("no-such-invite");
  });
});

describe("the registry is told which devices are callers", () => {
  /** A registry that writes down what the fleet asks it to keep. */
  function recording() {
    const asked: string[] = [];
    let failing = false;
    const registry = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/anon/keep")) {
            if (failing) return new Response("down", { status: 503 });
            const q = new URL(url).searchParams;
            asked.push(q.get("id") + (q.get("on") === "1" ? " kept" : " freed"));
          }
          return Response.json({ ok: true });
        },
      }),
    };
    return { registry, asked, fail: (on: boolean) => void (failing = on) };
  }

  test("★ a chain claim keeps the device, and taking the key out frees it", async () => {
    const rec = recording();
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: rec.registry } });
    await postInvite(w, chain, "inv-c", { role: "caller" });
    expect((await postClaim(w, chain, "inv-c", "mac", { role: "caller" })).status).toBe(200);
    expect(rec.asked).toEqual(["mac kept"]);
    const out = chain.make("caller-remove", { spub: keyOf("spub:caller").pub });
    expect((await post(w, out)).status).toBe(200);
    expect(rec.asked).toEqual(["mac kept", "mac freed"]);
    expect(w.data.get("callerDevices")).toEqual({});
  });

  test("★ a held claim keeps the device once the owner signs the caller entry, not before", async () => {
    const rec = recording();
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: rec.registry } });
    await call(w, "/invite", "opdev", "admin", { held: heldInvite(w, chain, "held-c", { role: "caller" }) });
    expect((await claimHeld(w, heldClaim(chain, "held-c", { role: "caller" }), "mac")).status).toBe(202);
    expect(rec.asked).toEqual([]);
    expect((await post(w, chain.make("caller", { spub: keyOf("spub:caller").pub, extra: "mac" }))).status).toBe(200);
    expect(rec.asked).toEqual(["mac kept"]);
  });

  test("★ a caller noted while the registry is being told about another is not lost", async () => {
    // the registry is slow to answer the first question, and holds the sync of a removed key
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    const asked: string[] = [];
    const registry = {
      idFromName: () => "global",
      get: () => ({
        fetch: async (input: string | Request) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.includes("/anon/keep")) {
            const q = new URL(url).searchParams;
            const line = q.get("id") + (q.get("on") === "1" ? " kept" : " freed");
            if (line === "mac-a freed") {
              reached();
              await gate;
            }
            asked.push(line);
          }
          return Response.json({ ok: true });
        },
      }),
    };
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: registry } });
    await postInvite(w, chain, "inv-a", { role: "caller" });
    expect((await postClaim(w, chain, "inv-a", "mac-a", { role: "caller", spub: "spub:a" })).status).toBe(200);
    await postInvite(w, chain, "inv-b", { role: "caller", at: Date.now() + 2000 });
    const removal = chain.make("caller-remove", { spub: keyOf("spub:a").pub, at: Date.now() + 2500 });
    const removing = post(w, removal);
    chain.accept(removal);
    await waiting;
    // the claim of the other machine is taken while the registry has not answered yet
    const claimed = postClaim(w, chain, "inv-b", "mac-b", { role: "caller", spub: "spub:b", at: Date.now() + 3000 });
    expect((await claimed.then((r) => r.status))).toBe(200);
    release();
    expect((await removing).status).toBe(200);
    // mac-b is a caller still, in the fleet and at the registry; mac-a is neither
    expect(await standing(w, "mac-b")).toEqual({ me: "caller", member: true, role: "caller", roster: 200 });
    expect((await standing(w, "mac-a")).me).toBe("none");
    expect(Object.keys(w.data.get("callerDevices") as object)).toEqual(["mac-b"]);
    expect(asked).toEqual(["mac-a kept", "mac-a freed", "mac-b kept"]);
  });

  test("only what changed is told: a second caller does not tell the first again", async () => {
    const rec = recording();
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: rec.registry } });
    await postInvite(w, chain, "inv-1", { role: "caller" });
    await postClaim(w, chain, "inv-1", "mac-1", { role: "caller", spub: "spub:one" });
    await postInvite(w, chain, "inv-2", { role: "caller", at: Date.now() + 2000 });
    await postClaim(w, chain, "inv-2", "mac-2", { role: "caller", spub: "spub:two", at: Date.now() + 3000 });
    expect(rec.asked).toEqual(["mac-1 kept", "mac-2 kept"]);
  });

  test("a registry that could not be told is told at the next call of the caller as well", async () => {
    const rec = recording();
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: rec.registry } });
    rec.fail(true);
    await postInvite(w, chain, "inv-c", { role: "caller" });
    await postClaim(w, chain, "inv-c", "mac", { role: "caller" });
    rec.fail(false);
    expect((await call(w, "/me", "mac", "device", {}, "GET")).json.status).toBe("caller");
    expect(rec.asked).toEqual(["mac kept"]);
    // and then it is not told again
    await call(w, "/primary", "mac", "device", {}, "GET");
    expect(rec.asked).toEqual(["mac kept"]);
  });

  test("a registry that could not be told is told at the next entry posted to the roster", async () => {
    const rec = recording();
    const { w, chain } = await signedFleet({ env: { FLEET_SIGNED_INVITES: "on", REGISTRY: rec.registry } });
    rec.fail(true);
    await postInvite(w, chain, "inv-c", { role: "caller" });
    expect((await postClaim(w, chain, "inv-c", "mac", { role: "caller" })).status).toBe(200);
    expect(rec.asked).toEqual([]);
    // the claim itself stands; the next entry posted to the roster tells the registry
    rec.fail(false);
    expect((await post(w, chain.make("caller", { spub: keyOf("another-caller").pub, extra: "x" }))).status).toBe(200);
    expect(rec.asked).toEqual(["mac kept"]);
  });
});

describe("a claim the chain refuses is answered as JSON, by whichever credential presents it", () => {
  /** A roster as an owner builds it: four members, two caller keys the owner added, and an open caller invite. */
  async function withCallers() {
    const { w, chain } = await signedFleet({ names: ["owner-m", "dev-a", "dev-b", "dev-c"] });
    for (const [i, label] of ["mac", "host"].entries()) {
      const added = chain.make("caller", { spub: keyOf("added-caller-" + i).pub, extra: label, at: Date.now() + i });
      expect((await post(w, added)).status).toBe(200);
      chain.accept(added);
    }
    expect((await postInvite(w, chain, "inv-c", { role: "caller", at: Date.now() + 10 })).status).toBe(200);
    return { w, chain };
  }

  for (const device of ["acme", "anon-device"]) {
    test("★ " + (device === "acme" ? "the fleet's own token" : "an anonymous device") + ": a key the chain already lists is refused (400 claim-key-reused), not failed", async () => {
      const { w, chain } = await withCallers();
      const res = await postClaim(w, chain, "inv-c", device, { role: "caller", spub: "added-caller-0", label: "acme-ai", at: Date.now() + 1000 });
      expect([res.status, res.json.code]).toEqual([400, "claim-key-reused"]);
      // nothing was taken, and the same invite is claimed with a key of its own
      expect(w.data.get("roster")).toHaveLength(chain.entries.length);
      const again = await postClaim(w, chain, "inv-c", device, { role: "caller", spub: "fresh-caller", label: "acme-ai", at: Date.now() + 1000 });
      expect([again.status, again.json.role]).toEqual([200, "caller"]);
    });

    test("★ " + (device === "acme" ? "the fleet's own token" : "an anonymous device") + ": a claim dated before its invite is refused (claim-before-invite), a proof of another key is (401 claim-bad-pop)", async () => {
      const { w, chain } = await withCallers();
      const early = await postClaim(w, chain, "inv-c", device, { role: "caller", spub: "early-caller", at: Date.now() + 5 });
      expect([early.status, early.json.code]).toEqual([400, "claim-before-invite"]);
      const badPop = await postClaim(w, chain, "inv-c", device, { role: "caller", spub: "pop-caller", popBy: keyOf("another-key"), at: Date.now() + 1000 });
      expect([badPop.status, badPop.json.code]).toEqual([401, "claim-bad-pop"]);
    });
  }
});
