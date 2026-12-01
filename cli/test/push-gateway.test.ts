import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { callSigMessage, keyIdOf, parseCallSig, rawPublicKey, publicKeyFromRaw } from "../src/caller-key.ts";
import { PushGateway, PushGatewayError, PushTransportError, type MintedGet, type MintedPut, type PushGatewayConfig } from "../src/push/gateway.ts";
import { UrlRefused } from "../src/push/urls.ts";

const id = "ab".repeat(32);
const cName = `c-${id}`;
const dName = `d-${id}`;
const pushId = "A".repeat(22);
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const { privateKey } = generateKeyPairSync("ed25519");
const signerPub = rawPublicKey(privateKey);
const signer = { keyId: keyIdOf(signerPub), privateKey };

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  body: Buffer;
}
let seen: Seen[] = [];
let respond: (req: Request, body: Buffer) => Response | Promise<Response> = () => new Response("{}");
let gw: ReturnType<typeof Bun.serve>;
let store: ReturnType<typeof Bun.serve>;
let origin: string;
let storeHost: string;

beforeAll(() => {
  const handler = (tag: string) => async (req: Request) => {
    const body = Buffer.from(await req.arrayBuffer());
    seen.push({ method: req.method, path: tag + new URL(req.url).pathname, headers: req.headers, body });
    return respond(req, body);
  };
  gw = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler("gw:") });
  store = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler("r2:") });
  origin = `http://127.0.0.1:${gw.port}`;
  storeHost = `127.0.0.1:${store.port}`;
});
afterAll(() => {
  gw.stop(true);
  store.stop(true);
});

function client(extra: Partial<PushGatewayConfig> = {}): PushGateway {
  return new PushGateway({ gateway: origin, fleet: "acme", signer, authHeaders: { "x-prime-device": "laptop", "x-device-token": "tok" }, testHosts: [storeHost], ...extra });
}

function checkSig(req: Seen, route: string, sigBody: string): void {
  const parsed = parseCallSig(req.headers.get("x-prime-push-sig"));
  expect(parsed).toBeDefined();
  expect(parsed!.keyId).toBe(signer.keyId);
  const msg = callSigMessage(`push:acme/${route}`, parsed!.tsText, parsed!.nonce, sha(Buffer.from(sigBody)));
  expect(cryptoVerify(null, msg, publicKeyFromRaw(signerPub), parsed!.sig)).toBe(true);
}

const T = { timeoutMs: 5000 };

describe("push signature header", () => {
  test("v1.<keyId>.<ts>.<nonce>.<sig> over push:<fleet>/<route> and the body hash; fresh nonce each time", () => {
    const g = client({ now: () => 1_700_000_000_000 });
    const a = g.sigHeader("urls", "body");
    const b = g.sigHeader("urls", "body");
    expect(a.split(".").length).toBe(5);
    expect(a.startsWith(`v1.${signer.keyId}.1700000000000.`)).toBe(true);
    expect(a).not.toBe(b);
    const p = parseCallSig(a)!;
    const verifies = (target: string): boolean => cryptoVerify(null, callSigMessage(target, p.tsText, p.nonce, sha(Buffer.from("body"))), publicKeyFromRaw(signerPub), p.sig);
    expect(verifies("push:acme/urls")).toBe(true);
    // not valid for another route, another fleet, the bare fleet target, or a call target
    for (const other of ["missing", "del", "obj-put", "obj-get"]) expect(verifies(`push:acme/${other}`)).toBe(false);
    expect(verifies("push:acme")).toBe(false);
    expect(verifies("push:other/urls")).toBe(false);
    expect(verifies("fleet:acme@m1")).toBe(false);
  });

  test("each call signs for its own route", async () => {
    seen = [];
    respond = () => Response.json({ deleted: 1 });
    await client().del([dName], T);
    checkSig(seen[0]!, "del", seen[0]!.body.toString());
    const p = parseCallSig(seen[0]!.headers.get("x-prime-push-sig"))!;
    expect(cryptoVerify(null, callSigMessage("push:acme/urls", p.tsText, p.nonce, sha(seen[0]!.body)), publicKeyFromRaw(signerPub), p.sig)).toBe(false);
  });
});

describe("push-urls", () => {
  test("request body, signature over the exact body text, auth headers; the answer's URLs are checked", async () => {
    seen = [];
    const body = Buffer.from("x".repeat(100));
    respond = () =>
      Response.json({
        v: 1,
        mode: "presigned",
        ttlS: 900,
        items: [
          { name: cName, method: "PUT", url: `http://${storeHost}/prime-push/c/acme/${id}?X-Amz-Signature=1`, headers: { "content-length": "100", "x-amz-checksum-sha256": "abc=", authorization: "Bearer x", "x-evil": "1" } },
          { name: `c-${"cd".repeat(32)}`, present: true },
          { name: dName, method: "GET", url: `http://${storeHost}/prime-push/d/acme/${id}?X-Amz-Signature=2` },
        ],
      });
    const r = await client().urls(
      pushId,
      [
        { op: "put", name: cName, bytes: 100, sha256: sha(body) },
        { op: "put", name: `c-${"cd".repeat(32)}`, bytes: 5, sha256: "00".repeat(32) },
        { op: "get", name: dName },
      ],
      T,
    );
    expect(seen.length).toBe(1);
    const req = seen[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("gw:/fleets/acme/push-urls");
    expect(req.headers.get("x-prime-device")).toBe("laptop");
    expect(req.headers.get("x-device-token")).toBe("tok");
    const sent = JSON.parse(req.body.toString());
    expect(sent).toEqual({
      v: 1,
      pushId,
      items: [
        { op: "put", name: cName, bytes: 100, sha256: sha(body), replace: false },
        { op: "put", name: `c-${"cd".repeat(32)}`, bytes: 5, sha256: "00".repeat(32), replace: false },
        { op: "get", name: dName },
      ],
    });
    checkSig(req, "urls", req.body.toString());
    expect(r.mode).toBe("presigned");
    expect(r.items[0]).toMatchObject({ name: cName, method: "PUT", kind: "r2" });
    expect((r.items[0] as MintedPut).headers).toEqual({ "content-length": "100", "x-amz-checksum-sha256": "abc=" });
    expect(r.items[1]).toEqual({ name: `c-${"cd".repeat(32)}`, present: true });
    expect((r.items[2] as MintedGet).method).toBe("GET");
  });

  test("a hostile URL in the answer is refused before anything is sent to it", async () => {
    for (const url of ["https://127.0.0.1/prime-push/c/acme/" + id, "http://169.254.169.254/latest/meta-data", "https://evil.example.com/x", `${origin}/fleets/acme/push-urls`]) {
      respond = () => Response.json({ v: 1, mode: "presigned", ttlS: 900, items: [{ name: cName, method: "PUT", url }] });
      seen = [];
      await expect(client().urls(pushId, [{ op: "put", name: cName, bytes: 1, sha256: "00".repeat(32) }], T)).rejects.toThrow(UrlRefused);
      expect(seen.length).toBe(1); // only the gateway call itself
    }
  });

  test("answers that do not match the request are refused", async () => {
    const put = [{ op: "put", name: cName, bytes: 1, sha256: "00".repeat(32) }] as const;
    const cases: unknown[] = [
      { v: 1, mode: "presigned", items: [] },
      { v: 2, mode: "presigned", items: [{ name: cName, present: true }] },
      { v: 1, mode: "weird", items: [{ name: cName, present: true }] },
      { v: 1, mode: "presigned", items: [{ name: dName, present: true }] },
      { v: 1, mode: "presigned", items: [{ name: cName, method: "GET", url: `http://${storeHost}/prime-push/c/acme/${id}` }] },
      { v: 1, mode: "presigned", items: [null] },
      "nope",
      null,
    ];
    for (const c of cases) {
      respond = () => Response.json(c);
      await expect(client().urls(pushId, put, T)).rejects.toBeInstanceOf(PushGatewayError);
    }
    // present where a replacement was asked
    respond = () => Response.json({ v: 1, mode: "presigned", items: [{ name: cName, present: true }] });
    await expect(client().urls(pushId, [{ op: "put", name: cName, bytes: 1, sha256: "00".repeat(32), replace: true }], T)).rejects.toBeInstanceOf(PushGatewayError);
  });

  test("bad arguments are refused locally", async () => {
    const g = client();
    seen = [];
    await expect(g.urls("short", [{ op: "get", name: dName }], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [{ op: "get", name: "x-1" }], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [{ op: "put", name: cName, bytes: 9 * 1024 * 1024, sha256: "00".repeat(32) }], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [{ op: "put", name: dName, bytes: 1, sha256: "00".repeat(32), replace: true }], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [{ op: "put", name: cName, bytes: 1, sha256: "zz" }], T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, Array.from({ length: 257 }, () => ({ op: "get" as const, name: dName })), T)).rejects.toThrow(RangeError);
    await expect(g.urls(pushId, [{ op: "get", name: dName }], { timeoutMs: 0 })).rejects.toThrow(RangeError);
    expect(seen.length).toBe(0);
  });

  test("replace is carried in the request for chunk names", async () => {
    seen = [];
    respond = () => Response.json({ v: 1, mode: "stream", ttlS: 900, items: [{ name: cName, method: "PUT", url: `${origin}/fleets/acme/push-obj/${cName}`, headers: { "x-prime-sha256": "00".repeat(32) } }] });
    const r = await client().urls(pushId, [{ op: "put", name: cName, bytes: 1, sha256: "00".repeat(32), replace: true }], T);
    expect(JSON.parse(seen[0]!.body.toString()).items[0].replace).toBe(true);
    expect(r.mode).toBe("stream");
    expect(r.items[0]).toMatchObject({ kind: "gateway" });
  });
});

describe("push-missing and push-del", () => {
  test("missing and stale come back, and may only name what was asked", async () => {
    seen = [];
    const other = `c-${"cd".repeat(32)}`;
    respond = () => Response.json({ v: 1, missing: [cName], stale: [other] });
    const r = await client().missing([cName, other, `c-${"ef".repeat(32)}`], T);
    expect(r).toEqual({ missing: [cName], stale: [other] });
    expect(seen[0]!.path).toBe("gw:/fleets/acme/push-missing");
    checkSig(seen[0]!, "missing", seen[0]!.body.toString());
    respond = () => Response.json({ v: 1, missing: ["c-" + "99".repeat(32)], stale: [] });
    await expect(client().missing([cName], T)).rejects.toBeInstanceOf(PushGatewayError);
    respond = () => Response.json({ v: 1, missing: [] });
    expect(await client().missing([cName], T)).toEqual({ missing: [], stale: [] });
    await expect(client().missing([], T)).rejects.toThrow(RangeError);
  });

  test("del is for d- names, at most 16", async () => {
    seen = [];
    respond = () => Response.json({ deleted: 2 });
    expect(await client().del([dName, `d-${"cd".repeat(32)}`], T)).toBe(2);
    expect(seen[0]!.path).toBe("gw:/fleets/acme/push-del");
    await expect(client().del([cName], T)).rejects.toThrow(RangeError);
    await expect(client().del(Array.from({ length: 17 }, () => dName), T)).rejects.toThrow(RangeError);
    respond = () => Response.json({ ok: true });
    await expect(client().del([dName], T)).rejects.toBeInstanceOf(PushGatewayError);
  });
});

describe("object transfer", () => {
  const body = Buffer.from("ciphertext bytes ".repeat(50));
  const hash = sha(body);

  test("presigned PUT: content-length and the signed checksum from our own hash; nothing from the gateway's offer beyond the allowlist", async () => {
    seen = [];
    respond = () => new Response(null, { status: 200 });
    const minted: MintedPut = { name: cName, method: "PUT", kind: "r2", url: new URL(`http://${storeHost}/prime-push/c/acme/${id}?X-Amz-Signature=1`), headers: { "x-amz-checksum-sha256": "attacker-chosen=", "content-length": "1" } };
    expect(await client().put(minted, body, hash, T)).toBe("stored");
    const req = seen[0]!;
    expect(req.method).toBe("PUT");
    expect(req.path).toBe(`r2:/prime-push/c/acme/${id}`);
    expect(req.headers.get("x-amz-checksum-sha256")).toBe(Buffer.from(hash, "hex").toString("base64"));
    expect(req.headers.get("content-length")).toBe(String(body.length));
    expect(req.headers.get("x-prime-push-sig")).toBeNull();
    expect(req.headers.get("x-device-token")).toBeNull(); // the device credential never goes to the store
    expect(req.body.equals(body)).toBe(true);
  });

  test("stream-mode PUT: the push signature is over {name,sha256,bytes}; the replace header is sent when asked", async () => {
    seen = [];
    respond = () => Response.json({ stored: true });
    const minted: MintedPut = { name: cName, method: "PUT", kind: "gateway", url: new URL(`${origin}/fleets/acme/push-obj/${cName}`), headers: {} };
    expect(await client().put(minted, body, hash, { ...T, replace: true })).toBe("stored");
    const req = seen[0]!;
    expect(req.headers.get("x-prime-sha256")).toBe(hash);
    expect(req.headers.get("x-prime-replace")).toBe("1");
    expect(req.headers.get("x-device-token")).toBe("tok");
    expect(req.headers.get("content-length")).toBe(String(body.length));
    checkSig(req, "obj-put", JSON.stringify({ name: cName, sha256: hash, bytes: body.length }));
    respond = () => Response.json({ present: true });
    seen = [];
    expect(await client().put(minted, body, hash, T)).toBe("present");
    expect(seen[0]!.headers.get("x-prime-replace")).toBeNull();
  });

  test("a PUT whose hash is not the body's, or that is empty or too large, is refused locally", async () => {
    const minted: MintedPut = { name: cName, method: "PUT", kind: "r2", url: new URL(`http://${storeHost}/prime-push/c/acme/${id}`), headers: {} };
    seen = [];
    await expect(client().put(minted, body, "00".repeat(32), T)).rejects.toThrow(RangeError);
    await expect(client().put(minted, Buffer.alloc(0), sha(Buffer.alloc(0)), T)).rejects.toThrow(RangeError);
    expect(seen.length).toBe(0);
  });

  test("GET from the store carries no credentials; GET from the gateway is signed over {name}", async () => {
    seen = [];
    respond = () => new Response(body);
    const fromStore: MintedGet = { name: dName, method: "GET", kind: "r2", url: new URL(`http://${storeHost}/prime-push/d/acme/${id}?X-Amz-Signature=1`), headers: {} };
    expect((await client().get(fromStore, 10_000, T)).equals(body)).toBe(true);
    expect(seen[0]!.headers.get("x-device-token")).toBeNull();
    expect(seen[0]!.headers.get("x-prime-push-sig")).toBeNull();
    seen = [];
    const fromGw: MintedGet = { name: dName, method: "GET", kind: "gateway", url: new URL(`${origin}/fleets/acme/push-obj/${dName}`), headers: {} };
    await client().get(fromGw, 10_000, T);
    checkSig(seen[0]!, "obj-get", JSON.stringify({ name: dName }));
    expect(seen[0]!.headers.get("x-device-token")).toBe("tok");
  });

  test("a body longer than expected is cut off with an error, not downloaded", async () => {
    respond = () => new Response(Buffer.alloc(100_000));
    const m: MintedGet = { name: dName, method: "GET", kind: "r2", url: new URL(`http://${storeHost}/prime-push/d/acme/${id}`), headers: {} };
    await expect(client().get(m, 1000, T)).rejects.toMatchObject({ code: "too-big" });
    // a stream with no declared length
    respond = () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(500)); c.close(); } }));
    await expect(client().get(m, 1000, T)).rejects.toMatchObject({ code: "too-big" });
  });
});

describe("errors, timeouts, redirects", () => {
  test("a JSON error carries its status, code and retry-after", async () => {
    respond = () => Response.json({ error: "slow down", code: "rate-limited" }, { status: 429, headers: { "retry-after": "7" } });
    const err = await client().missing([cName], T).catch((e) => e);
    expect(err).toBeInstanceOf(PushGatewayError);
    expect(err).toMatchObject({ status: 429, code: "rate-limited", retryAfterS: 7, message: "slow down" });
    respond = () => Response.json({ error: "members lack push1", code: "members-lack-cap", members: ["m3"] }, { status: 409 });
    const e2 = await client().missing([cName], T).catch((e) => e);
    expect(e2.code).toBe("members-lack-cap");
    expect(e2.detail.members).toEqual(["m3"]);
  });

  test("only a 404 with no code is an old gateway; a coded 404 is a gateway with push that lacks the object", async () => {
    respond = () => new Response("not found", { status: 404 });
    expect(((await client().missing([cName], T).catch((e) => e)) as PushGatewayError).oldGateway).toBe(true);
    respond = () => Response.json({ error: "no such fleet action" }, { status: 404 });
    expect(((await client().missing([cName], T).catch((e) => e)) as PushGatewayError).oldGateway).toBe(true);
    respond = () => Response.json({ error: "x", code: 7 }, { status: 404 });
    expect(((await client().missing([cName], T).catch((e) => e)) as PushGatewayError).oldGateway).toBe(true);
    respond = () => Response.json({ error: "no such object", code: "not-found" }, { status: 404 });
    const coded = (await client().missing([cName], T).catch((e) => e)) as PushGatewayError;
    expect(coded.code).toBe("not-found");
    expect(coded.oldGateway).toBe(false);
    respond = () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    const g404: MintedGet = { name: dName, method: "GET", kind: "r2", url: new URL(`http://${storeHost}/prime-push/d/acme/${id}`), headers: {} };
    expect(((await client().get(g404, 100, T).catch((e) => e)) as PushGatewayError).oldGateway).toBe(false);
    // a 500 with no code is not an old gateway either
    respond = () => new Response("oops", { status: 500 });
    expect(((await client().missing([cName], T).catch((e) => e)) as PushGatewayError).oldGateway).toBe(false);
    respond = () => new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", { status: 403 });
    const m: MintedPut = { name: cName, method: "PUT", kind: "r2", url: new URL(`http://${storeHost}/prime-push/c/acme/${id}`), headers: {} };
    const e2 = (await client().put(m, Buffer.from("x"), sha(Buffer.from("x")), T).catch((e) => e)) as PushGatewayError;
    expect(e2).toMatchObject({ status: 403, code: "SignatureDoesNotMatch" });
    respond = () => new Response("oops", { status: 502 });
    expect(((await client().missing([cName], T).catch((e) => e)) as PushGatewayError).code).toBe("http-502");
  });

  test("a call that is not answered in time is a transport error with timedOut", async () => {
    respond = async () => {
      await Bun.sleep(400);
      return Response.json({ v: 1, missing: [], stale: [] });
    };
    const err = await client().missing([cName], { timeoutMs: 80 }).catch((e) => e);
    expect(err).toBeInstanceOf(PushTransportError);
    expect(err.timedOut).toBe(true);
  });

  test("a redirect is an error, never followed", async () => {
    seen = [];
    respond = () => new Response(null, { status: 302, headers: { location: `http://${storeHost}/stolen` } });
    const err = await client().missing([cName], T).catch((e) => e);
    expect(err).toBeInstanceOf(PushTransportError);
    expect(seen.every((s) => !s.path.endsWith("/stolen"))).toBe(true);
  });

  test("a refused connection is a transport error", async () => {
    const dead = new PushGateway({ gateway: "http://127.0.0.1:1", fleet: "acme", signer, authHeaders: {} });
    const err = await dead.missing([cName], T).catch((e) => e);
    expect(err).toBeInstanceOf(PushTransportError);
    expect(err.timedOut).toBe(false);
  });
});
