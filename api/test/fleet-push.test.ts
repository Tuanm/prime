// The gateway's push routes, through the fleet routes and a real fleet object under a signed roster, with real signatures.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installStreamPolyfill, removeStreamPolyfill } from "./stream-polyfill";
import { chunkName, docName, fakeBucket, gateway, json, keyFor, newKey, PUSH_ID, pushSig, rosterFleet, sha256hex, type Gateway, type Key } from "./push-world";
import { CHUNK_OBJECT_MAX, DOC_OBJECT_MAX } from "../src/fleet-push";

const DAY = 86_400_000;
let g: Gateway;
let key: Key; // the caller's key (laptop)
let member: Key; // m2's

beforeEach(async () => {
  g = await gateway();
  key = g.roster.keys.laptop!;
  member = g.roster.keys.m2!;
});
afterEach(() => removeStreamPolyfill());

const urls = (items: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, pushId: PUSH_ID, items, ...extra });
const put = (name: string, bytes = 100, sha = "a".repeat(64), extra: Record<string, unknown> = {}) => ({ op: "put", name, bytes, sha256: sha, ...extra });
const askUrls = (items: unknown[], opts: { key?: Key; device?: string } = {}) =>
  g.send("/fleets/acme/push-urls", { body: urls(items), key: opts.key ?? key, device: opts.device });
const age = (name: string, days: number, bytes = new Uint8Array([1, 2, 3])) => g.bucket.objects.set(keyFor(name), { bytes, uploaded: new Date(Date.now() - days * DAY) });

describe("FLEET_PUSH", () => {
  const routes: Array<[string, string]> = [
    ["POST", "/fleets/acme/push-urls"],
    ["POST", "/fleets/acme/push-missing"],
    ["PUT", "/fleets/acme/push-obj/" + chunkName(1)],
    ["GET", "/fleets/acme/push-obj/" + chunkName(1)],
    ["POST", "/fleets/acme/push-del"],
  ];

  test("anything but on answers a clear JSON error on every route, before anything is asked of the fleet", async () => {
    for (const value of [undefined, "off", "", "yes", "1", "true"]) {
      const gw = await gateway({ env: { FLEET_PUSH: value } });
      for (const [method, path] of routes) {
        const res = await gw.send(path, { method, body: method === "POST" ? "{}" : undefined, key });
        expect(res.status).toBe(503);
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.json()).toMatchObject({ code: "push-off", error: "push is turned off on this gateway" });
      }
      expect(gw.objectCalls).toEqual([]);
    }
  });

  test("on (in either case) is on", async () => {
    for (const value of ["on", "ON", " On "]) {
      const gw = await gateway({ roster: g.roster, env: { FLEET_PUSH: value } });
      const res = await gw.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1)] }), key });
      expect(res.status).toBe(200);
    }
  });

  test("without the bucket binding the answer is 503 bucket-unavailable, as JSON", async () => {
    const gw = await gateway({ env: { PUSH_BUCKET: undefined } });
    const res = await gw.send("/fleets/acme/push-missing", { body: "{}", key });
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ code: "bucket-unavailable" });
  });

  test("a wrong method and an unknown sub-path are JSON refusals", async () => {
    const wrong = await g.send("/fleets/acme/push-urls", { method: "GET", key });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
    expect(await json(wrong)).toMatchObject({ code: "method-not-allowed" });
    const deep = await g.send("/fleets/acme/push-urls/x", { body: "{}", key });
    expect(deep.status).toBe(404);
    expect(await json(deep)).toMatchObject({ code: "no-such-route" });
    const badName = await g.send("/fleets/acme/push-obj/nope", { method: "GET", key: member, device: "m2" });
    expect(badName.status).toBe(400);
    expect(await json(badName)).toMatchObject({ code: "bad-request" });
  });
});

describe("who may ask", () => {
  const body = JSON.stringify({ v: 1, names: [chunkName(1)] });
  const missing = (o: Parameters<Gateway["send"]>[1] & object) => g.send("/fleets/acme/push-missing", { body, ...o });

  test("a caller (on the device that claimed its key) and a member (on its own) are let in", async () => {
    expect((await missing({ key })).status).toBe(200);
    expect((await missing({ key: member, device: "m2" })).status).toBe(200);
    expect((await missing({ key: g.roster.keys.m1!, device: "m1" })).status).toBe(200);
  });

  test("the fleet's own token is a transport too, for a caller's key and a member's", async () => {
    expect((await missing({ key, device: "acme" })).status).toBe(200);
    expect((await missing({ key: member, device: "acme" })).status).toBe(200);
    const gw = await gateway({ tokenOk: false });
    const res = await gw.send("/fleets/acme/push-missing", { body, key, device: "acme" });
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ code: "unauthorized" });
  });

  test("no device, or a device whose credential is not good, is 401, as JSON whatever the credential check answered", async () => {
    for (const device of [null, "nobody"]) {
      const res = await missing({ key, device });
      expect(res.status).toBe(401);
      expect(await json(res)).toMatchObject({ code: "unauthorized" });
    }
    expect(g.objectCalls).toEqual([]);
  });

  test("no signature, a malformed one, an old one and one of the future are 403 bad-push-sig", async () => {
    const stale = pushSig(key, body, { route: "missing", ts: Date.now() - 6 * 60_000 });
    const early = pushSig(key, body, { route: "missing", ts: Date.now() + 6 * 60_000 });
    for (const sigHeader of [undefined, "", "v1.a.b.c.d", "v2." + stale.slice(3), stale, early]) {
      const res = await missing(sigHeader === undefined ? {} : { sigHeader });
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "bad-push-sig" });
    }
    // Inside the five minutes either way is fine.
    expect((await missing({ sigHeader: pushSig(key, body, { route: "missing", ts: Date.now() - 4 * 60_000 }) })).status).toBe(200);
  });

  test("a signature over other bytes, another target or by another key is bad-push-sig, and a key that is not the roster's is not-a-caller", async () => {
    for (const o of [{ signed: body + " " }, { sigOver: { target: "fleet:acme@m1" } }, { sigOver: { target: "push:other" } }, { sigOver: { target: "push:acme" } }, { sigOver: { target: "push:acme/" } }]) {
      const res = await missing({ key, ...o });
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "bad-push-sig" });
    }
    // A key with the id of a roster key but not its secret.
    const forged = newKey();
    const header = pushSig({ ...forged, keyId: key.keyId }, body, { route: "missing" });
    expect(await json(await missing({ sigHeader: header }))).toMatchObject({ code: "bad-push-sig" });
    const rogue = await missing({ key: g.roster.keys.rogue! });
    expect(rogue.status).toBe(403);
    expect(await json(rogue)).toMatchObject({ code: "not-a-caller" });
  });

  test("a refusal of the credential check that carries no code (the gateway's own shape) is given one, with its status and retry-after", async () => {
    const shapes: Array<[() => Response, number, string, string | null]> = [
      [() => Response.json({ error: "unauthorized" }, { status: 401 }), 401, "unauthorized", null],
      [() => Response.json({ error: "rate limited", retryAfterMs: 30_000 }, { status: 429, headers: { "retry-after": "30" } }), 429, "rate-limited", "30"],
      [() => Response.json({ error: "TOKEN_PEPPER is not set" }, { status: 503, headers: { "retry-after": "5" } }), 503, "pepper-missing", "5"],
      [() => Response.json({ error: "locked", code: "device-locked" }, { status: 403 }), 403, "device-locked", null],
      [() => Response.json({ error: "forbidden" }, { status: 403 }), 403, "forbidden", null],
      [() => Response.json({ error: "gone" }, { status: 410 }), 410, "error", null],
    ];
    for (const [refusal, status, code, retry] of shapes) {
      const device = await gateway({ roster: g.roster, refusal, devices: [] });
      const byDevice = await device.send("/fleets/acme/push-missing", { body, key });
      expect(byDevice.status).toBe(status);
      expect(byDevice.headers.get("retry-after")).toBe(retry);
      expect(await json(byDevice)).toMatchObject({ code });
      const token = await gateway({ roster: g.roster, refusal, tokenOk: false });
      const byToken = await token.send("/fleets/acme/push-missing", { body, key, device: "acme" });
      expect(byToken.status).toBe(status);
      expect(await json(byToken)).toMatchObject({ code });
    }
    // The message of the refusal is kept, and so is what else it said.
    const kept = await gateway({ roster: g.roster, refusal: () => Response.json({ error: "rate limited", retryAfterMs: 30_000 }, { status: 429, headers: { "retry-after": "30" } }), devices: [] });
    expect(await (await kept.send("/fleets/acme/push-missing", { body, key })).json()).toEqual({ error: "rate limited", code: "rate-limited", retryAfterMs: 30_000 });
  });

  test("each route is signed for: what was signed for one route is refused at another, with the same body and key", async () => {
    const names = JSON.stringify({ v: 1, names: [docName(1)] });
    const route = (name: string, sigRoute: string, method = "POST", extra: Record<string, unknown> = {}) =>
      g.send("/fleets/acme/" + name, { method, body: method === "POST" ? names : undefined, key: member, device: "m2", sigOver: { route: sigRoute }, ...extra });
    // Signed for missing, sent to del: refused, and nothing is deleted.
    age(docName(1), 0);
    const crossed = await route("push-del", "missing");
    expect(crossed.status).toBe(403);
    expect(await json(crossed)).toMatchObject({ code: "bad-push-sig" });
    expect(g.bucket.objects.has(keyFor(docName(1)))).toBe(true);
    // Signed for its own, it goes through.
    expect((await route("push-del", "del")).status).toBe(200);
    // The same, the other way round and across the rest.
    for (const [path, wrong] of [
      ["push-missing", "del"],
      ["push-missing", "urls"],
      ["push-urls", "missing"],
    ] as const) {
      const res = await route(path, wrong);
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "bad-push-sig" });
    }
    // A read signed for the write of the same name, and the write for the read.
    age(docName(2), 0, new Uint8Array([1]));
    const asRead = await g.send("/fleets/acme/push-obj/" + docName(2), { method: "GET", key: member, device: "m2", signed: JSON.stringify({ name: docName(2) }), sigOver: { route: "obj-put" } });
    expect(await json(asRead)).toMatchObject({ code: "bad-push-sig" });
    const sha = sha256hex("x");
    const asWrite = await g.send("/fleets/acme/push-obj/" + docName(3), {
      method: "PUT",
      body: "x",
      key,
      signed: JSON.stringify({ name: docName(3), sha256: sha, bytes: 1 }),
      sigOver: { route: "obj-get" },
      headers: { "x-prime-sha256": sha },
    });
    expect(await json(asWrite)).toMatchObject({ code: "bad-push-sig" });
    expect(g.bucket.objects.has(keyFor(docName(3)))).toBe(false);
  });

  test("a caller key taken out of the roster stops working at once", async () => {
    expect((await missing({ key })).status).toBe(200);
    expect(await g.roster.post(g.roster.entry("caller-remove", { spub: key.pub }))).toBe(200);
    expect(await json(await missing({ key }))).toMatchObject({ code: "not-a-caller" });
  });

  test("a key used from a device it does not belong to is not-a-caller (a caller's from a stranger, a member's from a caller's device)", async () => {
    expect(await json(await missing({ key, device: "stranger" }))).toMatchObject({ code: "not-a-caller" });
    expect(await json(await missing({ key: member, device: "laptop" }))).toMatchObject({ code: "not-a-caller" });
  });

  test("a member that was removed from the roster is refused with its old key, on every route, and the members that stay are not", async () => {
    const m2Body = JSON.stringify({ v: 1, names: [docName(1)] });
    const m2 = (path: string) => g.send("/fleets/acme/" + path, { body: m2Body, key: member, device: "m2" });
    expect((await m2("push-missing")).status).toBe(200);
    const { callObject } = await import("./push-world");
    const fence = await callObject(g.roster.w, "/remove-fence", "operator", "admin", { deviceId: "m2" });
    expect(fence.status).toBe(200);
    expect(await g.roster.post(g.roster.entry("remove", { device: "m2", seqAt: fence.json.seqAt }))).toBe(200);
    for (const path of ["push-missing", "push-urls", "push-del"]) {
      const res = await m2(path);
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "not-a-caller" });
    }
    const read = await g.send("/fleets/acme/push-obj/" + docName(1), { method: "GET", key: member, device: "m2", signed: JSON.stringify({ name: docName(1) }) });
    expect(await json(read)).toMatchObject({ code: "not-a-caller" });
    expect((await g.send("/fleets/acme/push-missing", { body: m2Body, key: g.roster.keys.m1!, device: "m1" })).status).toBe(200);
  });

  test("a member whose signing key was rotated is refused with the old key, and let in with the new", async () => {
    const next = newKey();
    expect(await g.roster.post(g.roster.entry("rotate-self", { device: "m2", spub: next.pub, seqAt: 0 }, member), "m2", "device")).toBe(200);
    const body = JSON.stringify({ v: 1, names: [docName(1)] });
    const old = await g.send("/fleets/acme/push-missing", { body, key: member, device: "m2" });
    expect(old.status).toBe(403);
    expect(await json(old)).toMatchObject({ code: "not-a-caller" });
    expect((await g.send("/fleets/acme/push-missing", { body, key: next, device: "m2" })).status).toBe(200);
    expect((await g.send("/fleets/acme/push-del", { body, key: next, device: "m2" })).status).toBe(200);
  });

  test("a viewer is refused, with its own key on its own device", async () => {
    const res = await missing({ key: g.roster.keys.v1!, device: "v1" });
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: "viewer" });
  });

  test("a fleet object that cannot be reached is 503 fleet-unreachable, as JSON", async () => {
    const gw = await gateway({ roster: g.roster, env: { FLEET: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("Durable Object reset"); } }) } } });
    const res = await gw.send("/fleets/acme/push-missing", { body, key });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await json(res)).toMatchObject({ code: "fleet-unreachable" });
  });

  test("the rate is held per key: 429 with retry-after after the limit, and another key is not held to it", async () => {
    const gw = await gateway({ roster: g.roster, env: { PUSH_RATE_MAX: "3" } });
    const ask = (k: Key, device: string) => gw.send("/fleets/acme/push-missing", { body, key: k, device });
    for (let i = 0; i < 3; i++) expect((await ask(key, "laptop")).status).toBe(200);
    const limited = await ask(key, "laptop");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(await json(limited)).toMatchObject({ code: "rate-limited" });
    expect((await ask(member, "m2")).status).toBe(200);
  });
});

describe("a paused fleet", () => {
  test("refuses every push route by the head of the action, push-obj/<name> too, without waking the object", async () => {
    const gw = await gateway({ paused: true });
    for (const [method, path] of [
      ["POST", "/fleets/acme/push-urls"],
      ["POST", "/fleets/acme/push-missing"],
      ["POST", "/fleets/acme/push-del"],
      ["PUT", "/fleets/acme/push-obj/" + chunkName(1)],
      ["GET", "/fleets/acme/push-obj/" + docName(1)],
    ] as const) {
      const res = await gw.send(path, { method, body: method === "POST" ? "{}" : undefined, key, headers: { "x-prime-sha256": "a".repeat(64) } });
      expect(res.status).toBe(409);
      expect(await json(res)).toMatchObject({ code: "paused", paused: true });
      expect(res.headers.get("retry-after")).toBe("60");
    }
    expect(gw.objectCalls).toEqual([]);
  });

  test("is refused by the fleet's own word as well, when the registry's copy has not heard", async () => {
    expect((await g.send("/fleets/acme/push-missing", { body: "{}", key })).status).toBe(400); // not paused: gets as far as the body
    const { callObject } = await import("./push-world");
    await callObject(g.roster.w, "/meta", "operator", "admin", { disabled: true });
    const res = await g.send("/fleets/acme/push-missing", { body: "{}", key });
    expect(res.status).toBe(409);
    expect(await json(res)).toMatchObject({ code: "paused" });
  });

  test("lets the fleet go on when it is resumed", async () => {
    g.paused.value = true;
    expect((await g.send("/fleets/acme/push-missing", { body: "{}", key })).status).toBe(409);
    g.paused.value = false;
    expect((await g.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1)] }), key })).status).toBe(200);
  });
});

describe("the capability gate", () => {
  test("names the members that cannot push, on every route that sends something, and not a viewer", async () => {
    g.roster.setCaps("m2", ["inline"]);
    g.roster.setCaps("v1", []);
    const urlsRes = await askUrls([put(chunkName(1))]);
    expect(urlsRes.status).toBe(409);
    expect(await json(urlsRes)).toMatchObject({ code: "members-lack-cap", members: ["m2"] });
    const missing = await g.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1)] }), key });
    expect(await json(missing)).toMatchObject({ code: "members-lack-cap", members: ["m2"] });
    const obj = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: "abc", key, headers: { "x-prime-sha256": sha256hex("abc") }, signed: JSON.stringify({ name: chunkName(1), sha256: sha256hex("abc"), bytes: 3 }) });
    expect(await json(obj)).toMatchObject({ code: "members-lack-cap", members: ["m2"] });
    expect(g.bucket.objects.size).toBe(0);
  });

  test("names every one that cannot, and lets the members' own reads and deletes through", async () => {
    g.roster.setCaps("m1", []);
    g.roster.setCaps("m2", []);
    expect(await json(await askUrls([put(chunkName(1))]))).toMatchObject({ members: ["m1", "m2"] });
    g.bucket.objects.set(keyFor(docName(1)), { bytes: new Uint8Array([9]), uploaded: new Date() });
    const read = await g.send("/fleets/acme/push-obj/" + docName(1), { method: "GET", key: member, device: "m2", signed: JSON.stringify({ name: docName(1) }) });
    expect(read.status).toBe(200);
    const del = await g.send("/fleets/acme/push-del", { body: JSON.stringify({ v: 1, names: [docName(1)] }), key: member, device: "m2" });
    expect(del.status).toBe(200);
  });
});

describe("push-urls", () => {
  test("mints a stream URL and the headers to send for an object that is missing", async () => {
    const sha = "b".repeat(64);
    const res = await askUrls([put(chunkName(1), 2101333, sha), put(docName(2), 500, sha)]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      v: 1,
      mode: "stream",
      ttlS: 900,
      items: [
        { name: chunkName(1), method: "PUT", url: "https://gateway/fleets/acme/push-obj/" + chunkName(1), headers: { "content-length": "2101333", "x-prime-sha256": sha } },
        { name: docName(2), method: "PUT", url: "https://gateway/fleets/acme/push-obj/" + docName(2), headers: { "content-length": "500", "x-prime-sha256": sha } },
      ],
    });
  });

  test("mints only for the missing and the stale: a fresh object is present, with no URL", async () => {
    age(chunkName(1), 1);
    age(chunkName(2), 6);
    const res = await json(await askUrls([put(chunkName(1)), put(chunkName(2)), put(chunkName(3))]));
    expect(res.items[0]).toEqual({ name: chunkName(1), present: true });
    expect(res.items[1]).toMatchObject({ name: chunkName(2), method: "PUT" });
    expect(res.items[2]).toMatchObject({ name: chunkName(3), method: "PUT" });
  });

  test("the age that is stale is the gateway's setting", async () => {
    const gw = await gateway({ roster: g.roster, env: { PUSH_REUSE_MAX_AGE_S: "60" }, bucket: g.bucket });
    g.bucket.objects.set(keyFor(chunkName(1)), { bytes: new Uint8Array([1]), uploaded: new Date(Date.now() - 120_000) });
    const res = await json(await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1))]), key }));
    expect(res.items[0]).toMatchObject({ method: "PUT" });
  });

  test("replace gives a URL for a fresh chunk and is ignored for a document", async () => {
    age(chunkName(1), 1);
    age(docName(1), 1);
    const res = await json(await askUrls([put(chunkName(1), 100, "a".repeat(64), { replace: true }), put(docName(1), 100, "a".repeat(64), { replace: true })]));
    expect(res.items[0]).toMatchObject({ name: chunkName(1), method: "PUT" });
    expect(res.items[1]).toEqual({ name: docName(1), present: true });
  });

  test("presigned, when the account's credentials are all set: R2 URLs for the object's key, with the checksum signed", async () => {
    const host = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
    const gw = await gateway({ roster: g.roster, bucket: g.bucket, env: { PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_SECRET_ACCESS_KEY: "SECRET", PUSH_R2_ACCOUNT_HOST: host, PUSH_URL_TTL_S: "600" } });
    const sha = "ab".repeat(32);
    const res = await json(await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(7), 2048, sha), { op: "get", name: docName(8) }]), key: member, device: "m2" }));
    expect(res).toMatchObject({ v: 1, mode: "presigned", ttlS: 600 });
    const [putItem, getItem] = res.items;
    const putUrl = new URL(putItem.url);
    expect(putUrl.host).toBe(host);
    expect(putUrl.pathname).toBe("/prime-push/c/acme/" + chunkName(7).slice(2));
    expect(putUrl.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host;x-amz-checksum-sha256");
    expect(putUrl.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(putItem.method).toBe("PUT");
    expect(putItem.headers).toEqual({ "content-length": "2048", "x-amz-checksum-sha256": Buffer.from(sha, "hex").toString("base64") });
    const getUrl = new URL(getItem.url);
    expect(getUrl.pathname).toBe("/prime-push/d/acme/" + docName(8).slice(2));
    expect(getUrl.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(getItem.headers).toBeUndefined();
  });

  test("the presign settings are all or nothing, and the host must be an R2 endpoint", async () => {
    const host = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
    const mode = async (env: Record<string, unknown>) => {
      const gw = await gateway({ roster: g.roster, env });
      return (await json(await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1))]), key }))).mode;
    };
    expect(await mode({ PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_ACCOUNT_HOST: host })).toBe("stream");
    expect(await mode({ PUSH_R2_SECRET_ACCESS_KEY: "S", PUSH_R2_ACCESS_KEY_ID: "AKID" })).toBe("stream");
    expect(await mode({ PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_SECRET_ACCESS_KEY: "S", PUSH_R2_ACCOUNT_HOST: "evil.example.com" })).toBe("stream");
    expect(await mode({ PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_SECRET_ACCESS_KEY: "S", PUSH_R2_ACCOUNT_HOST: "0123456789abcdef0123456789abcdef.eu.r2.cloudflarestorage.com" })).toBe("presigned");
    expect(await mode({ PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_SECRET_ACCESS_KEY: "S", PUSH_R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef" })).toBe("presigned");
  });

  test("a get is for a member: a caller's is get-not-allowed, and a member's gets a URL", async () => {
    const denied = await askUrls([{ op: "get", name: docName(1) }]);
    expect(denied.status).toBe(403);
    expect(await json(denied)).toMatchObject({ code: "get-not-allowed" });
    const ok = await json(await askUrls([{ op: "get", name: docName(1) }], { key: member, device: "m2" }));
    expect(ok.items[0]).toEqual({ name: docName(1), method: "GET", url: "https://gateway/fleets/acme/push-obj/" + docName(1) });
  });

  test("size limits: a chunk object is at most 8 MiB and 64 KiB, a document 32 MiB; at the limit is fine", async () => {
    expect(CHUNK_OBJECT_MAX).toBe(8 * 1024 * 1024 + 64 * 1024);
    expect(DOC_OBJECT_MAX).toBe(32 * 1024 * 1024);
    expect((await askUrls([put(chunkName(1), CHUNK_OBJECT_MAX), put(docName(1), DOC_OBJECT_MAX)])).status).toBe(200);
    const bigChunk = await askUrls([put(chunkName(2), CHUNK_OBJECT_MAX + 1)]);
    expect(bigChunk.status).toBe(413);
    expect(await json(bigChunk)).toMatchObject({ code: "object-too-big", name: chunkName(2), limit: CHUNK_OBJECT_MAX });
    const bigDoc = await askUrls([put(docName(2), DOC_OBJECT_MAX + 1)]);
    expect(bigDoc.status).toBe(413);
    expect(await json(bigDoc)).toMatchObject({ code: "object-too-big" });
  });

  test("at most 256 items, and a body that is too big is refused before it is read in full", async () => {
    const items = (n: number) => Array.from({ length: n }, (_, i) => put(chunkName(i + 1)));
    expect((await askUrls(items(256))).status).toBe(200);
    const many = await askUrls(items(257));
    expect(many.status).toBe(413);
    expect(await json(many)).toMatchObject({ code: "too-many-items", limit: 256 });
    const huge = await g.send("/fleets/acme/push-urls", { body: "x".repeat(300 * 1024), key });
    expect(huge.status).toBe(413);
    expect(await json(huge)).toMatchObject({ code: "body-too-big" });
  });

  test("malformed requests are 400 bad-request", async () => {
    const bad: unknown[] = [
      "not json",
      "[]",
      JSON.stringify({ v: 2, pushId: PUSH_ID, items: [put(chunkName(1))] }),
      JSON.stringify({ v: 1, pushId: "short", items: [put(chunkName(1))] }),
      JSON.stringify({ v: 1, pushId: PUSH_ID, items: [] }),
      JSON.stringify({ v: 1, pushId: PUSH_ID }),
      urls([put("c-xyz")]),
      urls([put(chunkName(1)), put(chunkName(1))]),
      urls([{ op: "delete", name: chunkName(1) }]),
      urls([put(chunkName(1), 0)]),
      urls([put(chunkName(1), 1.5)]),
      urls([put(chunkName(1), 10, "nothex")]),
      urls([put(chunkName(1), 10, "A".repeat(64))]),
      urls([put(chunkName(1), 10, "a".repeat(64), { replace: "yes" })]),
      urls([null]),
    ];
    for (const body of bad) {
      const res = await g.send("/fleets/acme/push-urls", { body: body as string, key });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ code: "bad-request" });
    }
  });

  describe("the budget", () => {
    const HOST = "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
    const presigned = { PUSH_R2_ACCESS_KEY_ID: "AKID", PUSH_R2_SECRET_ACCESS_KEY: "SECRET", PUSH_R2_ACCOUNT_HOST: HOST };

    test("presigned, where the bytes do not pass here, it is asked for the bytes and the puts that get a URL, and not for what is present", async () => {
      const gw = await gateway({ roster: g.roster, bucket: g.bucket, env: presigned });
      age(chunkName(1), 1);
      await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1), 1000), put(chunkName(2), 2000), put(docName(3), 300)]), key });
      expect(gw.budgetAsks).toEqual([{ bytes: 2300, classA: 2 }]);
      gw.budgetAsks.length = 0;
      await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1), 1000)]), key });
      expect(gw.budgetAsks).toEqual([]);
    });

    test("through the Worker push-urls asks nothing: each push-obj is admitted for its own bytes", async () => {
      await askUrls([put(chunkName(1), 1000), put(docName(3), 300)]);
      expect(g.budgetAsks).toEqual([]);
    });

    test("a spent budget is 507 with the code budget, and no URL is minted (presigned)", async () => {
      const gw = await gateway({ roster: g.roster, env: presigned, budget: { status: 507, body: { error: "monthly R2 budget would be exceeded", projected_usd: 5.2 } } });
      const res = await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1))]), key });
      expect(res.status).toBe(507);
      const body = await json(res);
      expect(body).toMatchObject({ code: "budget", error: "monthly R2 budget would be exceeded", projected_usd: 5.2 });
      expect(body.items).toBeUndefined();
    });
  });

  test("a bucket that cannot say what it holds is 503, not a guess", async () => {
    g.bucket.failHead = true;
    const res = await askUrls([put(chunkName(1))]);
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ code: "bucket-unavailable" });
    expect(g.budgetAsks).toEqual([]);
  });
});

describe("push-missing", () => {
  test("lists the missing and the stale, and leaves out what is fresh", async () => {
    age(chunkName(1), 1);
    age(chunkName(2), 6);
    age(docName(3), 0);
    const res = await json(await g.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1), chunkName(2), chunkName(4), docName(3)] }), key }));
    expect(res).toEqual({ v: 1, missing: [chunkName(4)], stale: [chunkName(2)] });
  });

  test("looks up 256 names a group of sixteen at a time, once each, and takes no more than 256", async () => {
    const names = Array.from({ length: 256 }, (_, i) => chunkName(i + 1));
    const res = await g.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names }), key });
    expect(res.status).toBe(200);
    expect(g.bucket.log.filter((l) => l.startsWith("head:")).length).toBe(256);
    const over = await g.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [...names, chunkName(999)] }), key });
    expect(over.status).toBe(413);
    expect(await json(over)).toMatchObject({ code: "too-many-items" });
  });

  test("a bad name or body is 400", async () => {
    for (const body of ["{}", JSON.stringify({ v: 1, names: [] }), JSON.stringify({ v: 1, names: ["c-1"] }), JSON.stringify({ v: 1, names: "c" })]) {
      const res = await g.send("/fleets/acme/push-missing", { body, key });
      expect(res.status).toBe(400);
      await json(res);
    }
  });
});

describe("push-obj", () => {
  const bytes = new TextEncoder().encode("the ciphertext of a chunk");
  const sha = sha256hex(bytes);
  const putObj = (name: string, o: { body?: Uint8Array | string; sha?: string; key?: Key; device?: string; headers?: Record<string, string>; signed?: string } = {}) => {
    const body = o.body ?? bytes;
    const length = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
    const claimed = o.sha ?? sha;
    return g.send("/fleets/acme/push-obj/" + name, {
      method: "PUT",
      body,
      key: o.key ?? key,
      device: o.device,
      // What the signature covers: the name, the hash named and the length.
      signed: o.signed ?? JSON.stringify({ name, sha256: claimed, bytes: length }),
      headers: { "x-prime-sha256": claimed, ...o.headers },
    });
  };

  for (const stream of [true, false]) {
    describe(stream ? "streamed through a fixed-length stream" : "held and checked when the runtime has no such stream", () => {
      beforeEach(() => (stream ? installStreamPolyfill() : removeStreamPolyfill()));

      test("stores the object under its key, and says so", async () => {
        const res = await putObj(chunkName(1));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ v: 1, ok: true, name: chunkName(1), bytes: bytes.byteLength });
        expect(g.bucket.objects.get(keyFor(chunkName(1)))!.bytes).toEqual(bytes);
        expect((await putObj(docName(2), { key: member, device: "m2" })).status).toBe(200);
        expect(g.bucket.objects.has("d/acme/" + docName(2).slice(2))).toBe(true);
      });

      test("a body that is not the object named stores nothing: 400 body-mismatch", async () => {
        const res = await putObj(chunkName(1), { body: "some other bytes", sha, signed: JSON.stringify({ name: chunkName(1), sha256: sha, bytes: 16 }) });
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ code: "body-mismatch" });
        expect(g.bucket.objects.size).toBe(0);
      });

      test("a fresh object is not written again, and the body is dropped: 200 present", async () => {
        age(chunkName(1), 1, new Uint8Array([7]));
        const res = await putObj(chunkName(1));
        expect(await res.json()).toEqual({ v: 1, name: chunkName(1), present: true });
        expect(g.bucket.objects.get(keyFor(chunkName(1)))!.bytes).toEqual(new Uint8Array([7]));
        expect(g.bucket.log.some((l) => l.startsWith("put:"))).toBe(false);
      });

      test("a stale one is written again, and a fresh chunk is when replace is said; a fresh document never is", async () => {
        age(chunkName(1), 6, new Uint8Array([7]));
        expect((await putObj(chunkName(1))).status).toBe(200);
        expect(g.bucket.objects.get(keyFor(chunkName(1)))!.bytes).toEqual(bytes);
        age(chunkName(2), 1, new Uint8Array([7]));
        expect(await (await putObj(chunkName(2), { headers: { "x-prime-replace": "1" } })).json()).toMatchObject({ ok: true });
        expect(g.bucket.objects.get(keyFor(chunkName(2)))!.bytes).toEqual(bytes);
        age(docName(3), 1, new Uint8Array([7]));
        expect(await (await putObj(docName(3), { headers: { "x-prime-replace": "1" } })).json()).toMatchObject({ present: true });
        expect(g.bucket.objects.get(keyFor(docName(3)))!.bytes).toEqual(new Uint8Array([7]));
      });
    });
  }

  test("what the signature covers is the name, the hash and the length: another name, hash or length is bad-push-sig", async () => {
    for (const signed of [
      JSON.stringify({ name: chunkName(2), sha256: sha, bytes: bytes.byteLength }),
      JSON.stringify({ name: chunkName(1), sha256: "c".repeat(64), bytes: bytes.byteLength }),
      JSON.stringify({ name: chunkName(1), sha256: sha, bytes: bytes.byteLength + 1 }),
      JSON.stringify({ sha256: sha, name: chunkName(1), bytes: bytes.byteLength }),
    ]) {
      const res = await putObj(chunkName(1), { signed });
      expect(res.status).toBe(403);
      expect(await json(res)).toMatchObject({ code: "bad-push-sig" });
    }
    expect(g.bucket.objects.size).toBe(0);
  });

  describe("the budget", () => {
    beforeEach(() => installStreamPolyfill());

    test("going straight to push-obj counts against it, for the object's own bytes and one write", async () => {
      expect((await putObj(chunkName(1))).status).toBe(200);
      expect(g.budgetAsks).toEqual([{ bytes: bytes.byteLength, classA: 1 }]);
      expect(g.budgetReleases).toEqual([]);
    });

    test("push-urls and then push-obj count the object once", async () => {
      const minted = await json(await g.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1), bytes.byteLength, sha)]), key }));
      expect(minted.items[0]).toMatchObject({ method: "PUT", headers: { "content-length": String(bytes.byteLength), "x-prime-sha256": sha } });
      expect(g.budgetAsks).toEqual([]);
      expect((await putObj(chunkName(1))).status).toBe(200);
      expect(g.budgetAsks).toEqual([{ bytes: bytes.byteLength, classA: 1 }]);
    });

    test("a spent budget refuses the PUT with 507 and stores nothing", async () => {
      const gw = await gateway({ roster: g.roster, budget: { status: 507, body: { error: "monthly R2 budget would be exceeded" } } });
      const name = chunkName(1);
      const res = await gw.send("/fleets/acme/push-obj/" + name, {
        method: "PUT",
        body: bytes,
        key,
        signed: JSON.stringify({ name, sha256: sha, bytes: bytes.byteLength }),
        headers: { "x-prime-sha256": sha },
      });
      expect(res.status).toBe(507);
      expect(await json(res)).toMatchObject({ code: "budget" });
      expect(gw.bucket.objects.size).toBe(0);
    });

    test("an object that is present is not admitted again, and one that was not stored gives its bytes back", async () => {
      age(chunkName(1), 1);
      await putObj(chunkName(1));
      expect(g.budgetAsks).toEqual([]);
      const mismatched = await putObj(chunkName(2), { body: "some other bytes", sha, signed: JSON.stringify({ name: chunkName(2), sha256: sha, bytes: 16 }) });
      expect(mismatched.status).toBe(400);
      expect(g.budgetAsks).toEqual([{ bytes: 16, classA: 1 }]);
      expect(g.budgetReleases).toEqual([16]);
    });
  });

  test("the header, the length and the size are checked before anything is read or asked", async () => {
    const noSha = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: bytes, key });
    expect(noSha.status).toBe(400);
    expect(await json(noSha)).toMatchObject({ code: "bad-request" });
    const noLength = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: bytes, key, contentLength: null, headers: { "x-prime-sha256": sha } });
    expect(noLength.status).toBe(411);
    expect(await json(noLength)).toMatchObject({ code: "length-required" });
    for (const contentLength of ["0", "abc", "-5"]) {
      const bad = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: bytes, key, headers: { "x-prime-sha256": sha, "content-length": contentLength } });
      expect(bad.status).toBe(411);
    }
    const tooBig = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: bytes, key, headers: { "x-prime-sha256": sha, "content-length": String(CHUNK_OBJECT_MAX + 1) } });
    expect(tooBig.status).toBe(413);
    expect(await json(tooBig)).toMatchObject({ code: "object-too-big" });
    const bigDoc = await g.send("/fleets/acme/push-obj/" + docName(1), { method: "PUT", body: bytes, key, headers: { "x-prime-sha256": sha, "content-length": String(DOC_OBJECT_MAX + 1) } });
    expect(bigDoc.status).toBe(413);
    expect(g.objectCalls).toEqual([]);
  });

  test("a bucket that cannot say whether the object is there is 503, and nothing is written", async () => {
    g.bucket.failHead = true;
    const res = await putObj(chunkName(1));
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ code: "bucket-unavailable" });
  });

  test("a viewer, an outsider and an unsigned request are refused", async () => {
    expect(await json(await putObj(chunkName(1), { key: g.roster.keys.v1!, device: "v1" }))).toMatchObject({ code: "viewer" });
    expect(await json(await putObj(chunkName(1), { key: g.roster.keys.rogue! }))).toMatchObject({ code: "not-a-caller" });
    const unsigned = await g.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: bytes, headers: { "x-prime-sha256": sha } });
    expect(await json(unsigned)).toMatchObject({ code: "bad-push-sig" });
    expect(g.bucket.objects.size).toBe(0);
  });

  describe("GET", () => {
    const get = (name: string, o: { key?: Key; device?: string; signed?: string } = {}) =>
      g.send("/fleets/acme/push-obj/" + name, { method: "GET", key: o.key ?? member, device: o.device ?? "m2", signed: o.signed ?? JSON.stringify({ name }) });

    test("a member reads the object back, as it was stored", async () => {
      age(docName(1), 0, bytes);
      const res = await get(docName(1));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    });

    test("a caller may not, an unknown object is 404, and the signature covers the name", async () => {
      age(docName(1), 0, bytes);
      const caller = await get(docName(1), { key, device: "laptop" });
      expect(caller.status).toBe(403);
      expect(await json(caller)).toMatchObject({ code: "get-not-allowed" });
      const none = await get(docName(2));
      expect(none.status).toBe(404);
      expect(await json(none)).toMatchObject({ code: "not-found" });
      const other = await get(docName(1), { signed: JSON.stringify({ name: docName(2) }) });
      expect(await json(other)).toMatchObject({ code: "bad-push-sig" });
    });
  });
});

describe("push-del", () => {
  const del = (names: unknown, o: { key?: Key; device?: string } = {}) =>
    g.send("/fleets/acme/push-del", { body: JSON.stringify({ v: 1, names }), key: o.key ?? member, device: o.device ?? "m2" });

  test("a member takes documents away, and the chunks stay", async () => {
    age(docName(1), 0);
    age(docName(2), 0);
    age(chunkName(1), 0);
    const res = await del([docName(1), docName(2)]);
    expect(await res.json()).toEqual({ v: 1, deleted: 2 });
    expect([...g.bucket.objects.keys()]).toEqual([keyFor(chunkName(1))]);
  });

  test("only d- names, at most sixteen, and nothing is deleted by a refused request", async () => {
    age(docName(1), 0);
    age(chunkName(1), 0);
    const chunk = await del([docName(1), chunkName(1)]);
    expect(chunk.status).toBe(400);
    expect(await json(chunk)).toMatchObject({ code: "bad-request" });
    const names = Array.from({ length: 17 }, (_, i) => docName(i + 1));
    const many = await del(names);
    expect(many.status).toBe(413);
    expect(await json(many)).toMatchObject({ code: "too-many-items", limit: 16 });
    expect((await del(names.slice(0, 16))).status).toBe(200);
    expect(g.bucket.objects.has(keyFor(chunkName(1)))).toBe(true);
    expect((await del([])).status).toBe(400);
  });

  test("a caller may not, nor a viewer, nor a key that is not the roster's", async () => {
    age(docName(1), 0);
    const caller = await del([docName(1)], { key, device: "laptop" });
    expect(caller.status).toBe(403);
    expect(await json(caller)).toMatchObject({ code: "not-a-member" });
    expect(await json(await del([docName(1)], { key: g.roster.keys.v1!, device: "v1" }))).toMatchObject({ code: "viewer" });
    expect(await json(await del([docName(1)], { key: g.roster.keys.rogue!, device: "m2" }))).toMatchObject({ code: "not-a-caller" });
    expect(g.bucket.objects.has(keyFor(docName(1)))).toBe(true);
  });
});

describe("a fleet that is not the signer's", () => {
  test("a key of this fleet's roster is nothing at another fleet, and a fleet with no roster knows no key", async () => {
    const other = await rosterFleet();
    const gw = await gateway({ roster: other });
    // The key is signed for push:acme and the other fleet is also called acme in these tests, so it is the keys that tell them apart.
    const res = await gw.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1)] }), key });
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ code: "not-a-caller" });
    other.w.data.delete("roster");
    const none = await gw.send("/fleets/acme/push-missing", { body: JSON.stringify({ v: 1, names: [chunkName(1)] }), key: other.keys.laptop! });
    expect(await json(none)).toMatchObject({ code: "not-a-caller" });
  });

  test("the bucket of the fleet sweep is never touched", async () => {
    const swept = fakeBucket();
    const gw = await gateway({ roster: g.roster, env: { BUCKET: swept } });
    await gw.send("/fleets/acme/push-urls", { body: urls([put(chunkName(1))]), key });
    await gw.send("/fleets/acme/push-obj/" + chunkName(1), { method: "PUT", body: "x", key, headers: { "x-prime-sha256": sha256hex("x") }, signed: JSON.stringify({ name: chunkName(1), sha256: sha256hex("x"), bytes: 1 }) });
    expect(swept.log).toEqual([]);
  });
});
