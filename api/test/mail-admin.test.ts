// The operator's routes for the temporary mailboxes: what they show and do, and who may call them.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { DOMAIN, makeWorld, installWorld, restoreWorld } from "./mail-world";
import { rfc822 } from "./mail-fakes";

mock.module("@cloudflare/containers", () => ({ Container: class {} }));
const { default: worker } = await import("../src/index");

const text = (subject: string, body = "hello", extra: Record<string, string> = {}) =>
  rfc822({ "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", From: "Sender <sender@example.org>", Subject: subject, ...extra }, body);

const PNG_B64 = btoa("\u0089PNG-not-really-a-picture");
function multipart(): Uint8Array {
  const lines = [
    "From: Billing <billing@example.org>",
    "Subject: Invoice =?UTF-8?Q?=C3=A9t=C3=A9?=",
    'Content-Type: multipart/mixed; boundary="B1"',
    "",
    "--B1",
    'Content-Type: multipart/alternative; boundary="B2"',
    "",
    "--B2",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Plain body",
    "--B2",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p style="color:red">Rich <b>body</b></p><script>alert(1)</script><img src="https://tracker.example.net/p.gif">',
    "--B2--",
    "--B1",
    'Content-Type: image/png; name="pic.png"',
    'Content-Disposition: attachment; filename="pic.png"',
    "Content-Transfer-Encoding: base64",
    "",
    PNG_B64,
    "--B1--",
    "",
  ];
  return new TextEncoder().encode(lines.join("\r\n"));
}

beforeAll(installWorld);
afterAll(restoreWorld);

async function withMail() {
  const w = await makeWorld();
  await w.deliver(`tmp.shop@${DOMAIN}`, text("Welcome", "your code is 424242"), { from: "bounce@example.org" });
  await w.deliver(`temp_shop+promo@${DOMAIN}`, multipart());
  await w.deliver(`tmp.other@${DOMAIN}`, text("Other box"));
  return w;
}

describe("the list of temporary addresses", () => {
  test("shows each address with its count, size and last received, and the limits", async () => {
    const w = await withMail();
    const res = await w.admin("GET", "/admin/api/mail/temp");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.json).toMatchObject({ enabled: true, domain: DOMAIN, max_addresses: 200 });
    expect(res.json.limits).toMatchObject({ max_box_messages: 100, in_per_hour: 30, retention_days: 7 });
    const byId = Object.fromEntries(res.json.addresses.map((a: { id: string }) => [a.id, a]));
    expect(byId.shop).toMatchObject({ address: `tmp.shop@${DOMAIN}`, count: 2 });
    expect(byId.shop.bytes).toBeGreaterThan(100);
    expect(byId.other.count).toBe(1);
    expect(byId.shop.last_received).toBeGreaterThanOrEqual(byId.shop.created_at);
  });
  test("an empty list is an empty list", async () => {
    const w = await makeWorld();
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toEqual([]);
  });
  test("is 503 without the bindings or the domain, and only GET", async () => {
    const off = await makeWorld({ MAIL_TEMP_INDEX: undefined });
    expect((await off.admin("GET", "/admin/api/mail/temp")).status).toBe(503);
    const none = await makeWorld({ MAIL_DOMAIN: undefined });
    expect((await none.admin("GET", "/admin/api/mail/temp")).status).toBe(503);
    const w = await makeWorld();
    expect((await w.admin("POST", "/admin/api/mail/temp", { body: {} })).status).toBe(405);
    expect((await w.admin("GET", "/admin/api/mail/nothing")).status).toBe(404);
  });
});

describe("messages of one address", () => {
  test("lists newest first with the device's filters, received mail only", async () => {
    const w = await withMail();
    const all = await w.admin("GET", "/admin/api/mail/temp/shop/messages");
    expect(all.json.messages.map((m: { subject: string }) => m.subject)).toEqual(["Invoice été", "Welcome"]);
    expect(all.json.max_id).toBe(2);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?tag=promo")).json.messages).toHaveLength(1);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?subject=welc")).json.messages).toHaveLength(1);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?from=@example.org")).json.messages).toHaveLength(2);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?unseen=1")).json.messages).toHaveLength(2);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?limit=1")).json.next_before).toBe(2);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?limit=x")).status).toBe(400);
    // a temporary box has nothing sent: dir=out still lists received mail
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages?dir=out")).json.messages).toHaveLength(2);
  });
  test("a view: the text and the headers, marking it read; metadata alone does not", async () => {
    const w = await withMail();
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1")).json.seen).toBe(false);
    const full = await w.admin("GET", "/admin/api/mail/temp/shop/messages/1?format=full");
    expect(full.status).toBe(200);
    expect(full.json.text).toBe("your code is 424242");
    expect(full.json.has_html).toBe(false);
    expect(full.json.headers.map((h: { name: string }) => h.name)).toEqual(["authentication-results", "from", "subject"]);
    expect(full.json.headers.find((h: { name: string }) => h.name === "from").value).toBe("Sender <sender@example.org>");
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1")).json.seen).toBe(true);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/2")).json.seen).toBe(false);
    const plain = await w.admin("GET", "/admin/api/mail/temp/shop/messages/1?format=text");
    expect(plain.json.headers).toBeUndefined();
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1?format=nope")).status).toBe(400);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/99?format=text")).status).toBe(404);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/0")).status).toBe(400);
  });
  test("the raw message downloads exactly as it arrived, as an attachment that no browser renders", async () => {
    const w = await withMail();
    const res = await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/raw");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("message/rfc822");
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.text).toBe(new TextDecoder().decode(multipart()));
  });
  test("the HTML part comes with a CSP that allows no script, frame, form or fetch; images only on request", async () => {
    const w = await withMail();
    const off = await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/html");
    expect(off.status).toBe(200);
    expect(off.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = off.headers.get("content-security-policy")!;
    expect(csp).toContain("sandbox");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src data:");
    expect(csp).not.toContain("https:");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("script-src");
    expect(off.text).toContain("Rich <b>body</b>");
    const on = await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/html?images=1");
    expect(on.headers.get("content-security-policy")).toContain("img-src https: data:");
    expect(on.headers.get("content-security-policy")).toContain("sandbox");
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/html?images=2")).status).toBe(400);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1/html")).status).toBe(404); // a plain message has none
    const full = await w.admin("GET", "/admin/api/mail/temp/shop/messages/2?format=full");
    expect(full.json.has_html).toBe(true);
    expect(full.json.text).toBe("Plain body");
    expect(full.json.attachments).toEqual([{ name: "pic.png", type: "image/png", size: "\u0089PNG-not-really-a-picture".length }]);
  });
  test("an attachment downloads decoded, as opaque bytes, under any type the sender claims", async () => {
    const w = await withMail();
    const res = await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/attachments/0");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toContain('attachment; filename="pic.png"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    const bytes = new Uint8Array(await res.response!.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)));
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/2/attachments/1")).status).toBe(404);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1/attachments/0")).status).toBe(404);
  });
  test("a view of an object that has left the bucket is 410", async () => {
    const w = await withMail();
    w.bucket.objects.clear();
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1?format=text")).status).toBe(410);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/1/raw")).status).toBe(410);
  });
});

describe("deleting", () => {
  test("one message, its object with it", async () => {
    const w = await withMail();
    const before = w.bucket.objects.size;
    expect((await w.admin("DELETE", "/admin/api/mail/temp/shop/messages/1")).json).toEqual({ ok: true });
    expect(w.bucket.objects.size).toBe(before - 1);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/shop/messages/1")).status).toBe(404);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages")).json.messages).toHaveLength(1);
  });
  test("several by id, all, and older than; nothing named is a 400", async () => {
    const w = await makeWorld();
    for (let i = 1; i <= 6; i++) await w.deliver(`tmp.box@${DOMAIN}`, text("m" + i));
    expect((await w.admin("DELETE", "/admin/api/mail/temp/box/messages?ids=1,2")).json.deleted).toBe(2);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/box/messages?ids=1,x")).status).toBe(400);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/box/messages?before=5")).json.deleted).toBe(2);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/box/messages")).status).toBe(400);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/box/messages?all=1")).json.deleted).toBe(2);
    expect(w.bucket.objects.size).toBe(0);
    // the address is still listed (empty): deleting its mail is not deleting it
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toHaveLength(1);
  });
  test("the whole address: mail, objects and its place in the list go; the name can take mail again", async () => {
    const w = await withMail();
    const res = await w.admin("DELETE", "/admin/api/mail/temp/shop");
    expect(res.json).toMatchObject({ ok: true, deleted: 2 });
    expect([...w.bucket.objects.keys()].some((k) => k.startsWith("tmp:shop/"))).toBe(false);
    expect([...w.bucket.objects.keys()].some((k) => k.startsWith("tmp:other/"))).toBe(true);
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses.map((a: { id: string }) => a.id)).toEqual(["other"]);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages")).status).toBe(404);
    expect((await w.deliver(`tmp.shop@${DOMAIN}`, text("again"))).rejects).toEqual([]);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages")).json.messages).toHaveLength(1);
  });
});

describe("names that are not an address on the list", () => {
  test("make nothing: not found, and no box is created for them", async () => {
    const w = await makeWorld();
    expect((await w.admin("GET", "/admin/api/mail/temp/ghost/messages")).status).toBe(404);
    expect((await w.admin("DELETE", "/admin/api/mail/temp/ghost")).status).toBe(404);
    expect((await w.admin("GET", "/admin/api/mail/temp/ghost/messages/1?format=text")).status).toBe(404);
    expect(w.mailboxes.instances.size).toBe(0);
  });
  test("a malformed name is a 400 before anything is asked of the index", async () => {
    const w = await makeWorld();
    for (const id of ["UPPER", "a%2Fb", "a%3Ab", "-x", ".x", "a".repeat(61), "%00"]) {
      expect((await w.admin("GET", `/admin/api/mail/temp/${id}/messages`)).status).toBe(400);
    }
    expect(w.temp.calls).toEqual([]);
  });
  test("a bad message id, a bad method", async () => {
    const w = await withMail();
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages/abc")).status).toBe(400);
    expect((await w.admin("POST", "/admin/api/mail/temp/shop/messages", { body: {} })).status).toBe(405);
    expect((await w.admin("PUT", "/admin/api/mail/temp/shop")).status).toBe(405);
    expect((await w.admin("POST", "/admin/api/mail/temp/shop/messages/1")).status).toBe(405);
  });
});

// ---- who may call: the worker's own gate, with a real Access assertion ----

const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256" };
const TEAM = "mail-team.example.com";
const AUD = "mail-aud";
const b64 = (t: string) => btoa(t).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function assertion(email = "ops@example.com", extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" })) + "." + b64(JSON.stringify({ iss: "https://" + TEAM, aud: [AUD], exp: now + 600, nbf: now - 10, email, ...extra }));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(head)));
  let raw = "";
  for (const byte of sig) raw += String.fromCharCode(byte);
  return head + "." + b64(raw);
}

describe("authorization: only a request Cloudflare Access let through reaches them", () => {
  let realFetch: typeof fetch;
  const realWarn = console.warn;
  beforeAll(() => {
    realFetch = globalThis.fetch;
    console.warn = () => {};
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (u === "https://" + TEAM + "/cdn-cgi/access/certs") return Response.json({ keys: [jwk] });
      return realFetch(input as never, init);
    }) as typeof fetch;
  });
  afterAll(() => {
    console.warn = realWarn;
    globalThis.fetch = realFetch;
  });

  async function gateway(vars: Record<string, string | undefined> = {}) {
    const w = await withMail();
    const env = { ...w.env, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ...vars } as Record<string, unknown>;
    const call = (method: string, path: string, init: { headers?: Record<string, string>; body?: string } = {}) =>
      worker.fetch(new Request("https://gw.example.test" + path, { method, headers: init.headers, body: init.body }), env as never);
    return { w, env, call };
  }
  const ROUTES: [string, string][] = [
    ["GET", "/admin/api/mail/temp"],
    ["GET", "/admin/api/mail/temp/shop/messages"],
    ["GET", "/admin/api/mail/temp/shop/messages/1?format=full"],
    ["GET", "/admin/api/mail/temp/shop/messages/1/raw"],
    ["GET", "/admin/api/mail/temp/shop/messages/2/html"],
    ["GET", "/admin/api/mail/temp/shop/messages/2/attachments/0"],
    ["DELETE", "/admin/api/mail/temp/shop/messages/1"],
    ["DELETE", "/admin/api/mail/temp/shop/messages?all=1"],
    ["DELETE", "/admin/api/mail/temp/shop"],
  ];

  test("no assertion: 403, and nothing was read or deleted", async () => {
    const { w, call } = await gateway();
    for (const [method, path] of ROUTES) {
      const res = await call(method, path);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("admin requires Cloudflare Access");
    }
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toHaveLength(2);
    expect((await w.admin("GET", "/admin/api/mail/temp/shop/messages")).json.messages).toHaveLength(2);
  });
  test("a device's credential opens nothing here: Basic, X-Device-*, its page session, a gateway token", async () => {
    const { w, call } = await gateway();
    const a = await w.register("acme-a");
    const basic = "Basic " + btoa(a.deviceId + ":" + a.token);
    const session = "mcp_device=" + btoa(a.deviceId + ":" + a.token).replace(/=+$/, "");
    for (const headers of [{ authorization: basic }, { "x-device-id": a.deviceId, "x-device-token": a.token }, { cookie: session }, { authorization: "Bearer " + a.token }, { "cf-access-token": a.token }]) {
      for (const [method, path] of ROUTES) expect((await call(method, path, { headers })).status).toBe(403);
    }
  });
  test("an assertion for another application, another team, a forged or an expired one: 403", async () => {
    const { call } = await gateway();
    // A character in the middle of the signature: the last one carries padding bits, and changing only those leaves the same signature.
    const forged = (await assertion()).replace(/(\.[A-Za-z0-9_-]{20})([A-Za-z0-9_-])/g, (_all, head: string, c: string) => head + (c === "A" ? "B" : "A"));
    for (const token of [await assertion("ops@example.com", { aud: ["other"] }), await assertion("ops@example.com", { iss: "https://elsewhere.example.com" }), await assertion("ops@example.com", { exp: 1 }), forged]) {
      expect((await call("GET", "/admin/api/mail/temp", { headers: { "cf-access-jwt-assertion": token } })).status).toBe(403);
      expect((await call("DELETE", "/admin/api/mail/temp/shop", { headers: { "cf-access-jwt-assertion": token } })).status).toBe(403);
    }
  });
  test("a valid assertion (header or the Access cookie) reads and deletes", async () => {
    const { call } = await gateway();
    const token = await assertion();
    const list = await call("GET", "/admin/api/mail/temp", { headers: { "cf-access-jwt-assertion": token } });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { addresses: unknown[] }).addresses).toHaveLength(2);
    const viaCookie = await call("GET", "/admin/api/mail/temp/shop/messages/1?format=full", { headers: { cookie: "CF_Authorization=" + token } });
    expect(viaCookie.status).toBe(200);
    expect(((await viaCookie.json()) as { text: string }).text).toBe("your code is 424242");
    expect((await call("DELETE", "/admin/api/mail/temp/shop/messages/1", { headers: { "cf-access-jwt-assertion": token } })).status).toBe(200);
  });
  test("a change from another site, or as a form, is refused even with a valid assertion", async () => {
    const { w, call } = await gateway();
    const token = await assertion();
    const base = { "cf-access-jwt-assertion": token };
    expect((await call("DELETE", "/admin/api/mail/temp/shop", { headers: { ...base, origin: "https://evil.example.net" } })).status).toBe(403);
    expect((await call("DELETE", "/admin/api/mail/temp/shop", { headers: { ...base, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call("DELETE", "/admin/api/mail/temp/shop/messages?all=1", { headers: { ...base, "content-type": "text/plain" }, body: "x" })).status).toBe(403);
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toHaveLength(2);
    expect((await call("DELETE", "/admin/api/mail/temp/shop/messages/1", { headers: { ...base, origin: "https://gw.example.test", "sec-fetch-site": "same-origin" } })).status).toBe(200);
  });
  test("when emails are listed only a listed identity operates", async () => {
    const { call } = await gateway({ FLEET_OPERATOR_EMAILS: "ops@example.com" });
    expect((await call("GET", "/admin/api/mail/temp", { headers: { "cf-access-jwt-assertion": await assertion("ops@example.com") } })).status).toBe(200);
    expect((await call("GET", "/admin/api/mail/temp", { headers: { "cf-access-jwt-assertion": await assertion("other@example.com") } })).status).toBe(403);
  });
  test("a gateway with no Access configured refuses (the gate fails closed); ADMIN_ACCESS=off is for local runs", async () => {
    const { call } = await gateway({ ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined });
    expect((await call("GET", "/admin/api/mail/temp")).status).toBe(403);
    const dev = await gateway({ ADMIN_ACCESS: "off" });
    expect((await dev.call("GET", "/admin/api/mail/temp")).status).toBe(200);
  });
  test("the device routes are not an alternative path: /api/mail never serves a temporary address", async () => {
    const { w, call } = await gateway();
    const a = await w.register("acme-a");
    const headers = { authorization: "Basic " + btoa(a.deviceId + ":" + a.token) };
    const res = await call("GET", "/api/mail/messages", { headers });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { messages: unknown[] }).messages).toEqual([]);
  });
});
