// /api/mail (read side) and the inbound handler, through the real route handlers over real registry and mailbox objects.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DOMAIN, makeWorld, tick, installWorld, restoreWorld } from "./mail-world";
import { rfc822 } from "./mail-fakes";
import { resetMailAliasCache } from "../src/mail-routes";

const mail = (subject: string, body = "hello", from = "Sender <sender@example.org>", extra: Record<string, string> = {}) =>
  rfc822(
    { "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", From: from, Subject: subject, "Message-ID": `<${subject.replace(/\W/g, "")}@example.org>`, ...extra },
    body,
  );

async function twoDevices(vars: Record<string, string | undefined> = {}) {
  const w = await makeWorld(vars);
  const a = await w.register("acme-a");
  const b = await w.register("acme-b");
  const aliasA = await w.aliasOf(a);
  const aliasB = await w.aliasOf(b);
  return { w, a, b, aliasA, aliasB, addrA: `${aliasA}@${DOMAIN}`, addrB: `${aliasB}@${DOMAIN}` };
}

beforeAll(installWorld);
afterAll(restoreWorld);

describe("auth and switches", () => {
  test("paths that are not /api/mail are not ours", async () => {
    const w = await makeWorld();
    expect((await w.api("GET", "/api/files")).status).toBe(0);
    expect((await w.api("GET", "/api/mailing")).status).toBe(0);
  });
  test("no credential, a wrong token, an unknown device: 401", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail")).status).toBe(401);
    expect((await w.api("GET", "/api/mail", { as: { deviceId: "acme-a", token: "wrong" } })).status).toBe(401);
    expect((await w.api("GET", "/api/mail", { as: { deviceId: "acme-ghost", token: "x" } })).status).toBe(401);
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(200);
  });
  test("every route needs the credential", async () => {
    const w = await makeWorld();
    for (const [method, path] of [
      ["GET", "/api/mail"],
      ["GET", "/api/mail/messages"],
      ["DELETE", "/api/mail/messages?all=1"],
      ["GET", "/api/mail/messages/1"],
      ["GET", "/api/mail/messages/1/raw"],
      ["DELETE", "/api/mail/messages/1"],
      ["POST", "/api/mail/send"],
    ] as const) {
      expect((await w.api(method, path)).status).toBe(401);
    }
  });
  test("an anonymous device has no mailbox: 401 on everything", async () => {
    const w = await makeWorld();
    const anon = await w.registerAnonymous();
    expect(anon.deviceId).toMatch(/^anon-/);
    for (const path of ["/api/mail", "/api/mail/messages", "/api/mail/messages/1"]) expect((await w.api("GET", path, { as: anon })).status).toBe(401);
    expect((await w.api("POST", "/api/mail/send", { as: anon, body: {} })).status).toBe(401);
  });
  test("a disabled device is 403, and works again when enabled", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    await w.registry("/setstate", { deviceId: "acme-a", disabled: true });
    tick();
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(403);
    await w.registry("/setstate", { deviceId: "acme-a", disabled: false });
    tick();
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(200);
  });
  test("without MAIL_DOMAIN everything is 503 mail-off: the kill switch", async () => {
    const w = await makeWorld({ MAIL_DOMAIN: undefined });
    const a = await w.register("acme-a");
    for (const [method, path] of [["GET", "/api/mail"], ["GET", "/api/mail/messages"], ["POST", "/api/mail/send"]] as const) {
      const res = await w.api(method, path, { as: a, body: method === "POST" ? {} : undefined });
      expect(res.status).toBe(503);
      expect(res.json.error).toBe("mail-off");
    }
    // a blank value is the same as none
    const blank = await makeWorld({ MAIL_DOMAIN: "  " });
    expect((await blank.api("GET", "/api/mail", { as: await blank.register("acme-a") })).status).toBe(503);
  });
  test("bindings missing: 503, not a crash", async () => {
    const w = await makeWorld({ MAIL_BUCKET: undefined });
    expect((await w.api("GET", "/api/mail", { as: await w.register("acme-a") })).status).toBe(503);
  });
  test("the per-address limiter applies", async () => {
    const w = await makeWorld();
    w.limiter.allowed = false;
    expect((await w.api("GET", "/api/mail")).status).toBe(429);
  });
  test("a removed device is cut off", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(200);
    await w.registry("/remove", { deviceId: "acme-a" });
    tick();
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(401);
  });
  test("a device removed while its credential is still cached is 401, not a missing page", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(200);
    await w.registry("/remove", { deviceId: "acme-a" });
    // No tick: the device map (kept for a moment) still holds the device, and so the credential passes; the alias is looked up afresh.
    resetMailAliasCache();
    const res = await w.api("GET", "/api/mail", { as: a });
    expect(res.status).toBe(401);
  });
  test("an unknown path under /api/mail is 404, a wrong method 405", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail/nothing", { as: a })).status).toBe(404);
    expect((await w.api("POST", "/api/mail", { as: a })).status).toBe(405);
    expect((await w.api("PUT", "/api/mail/messages", { as: a })).status).toBe(405);
    expect((await w.api("POST", "/api/mail/messages/1", { as: a })).status).toBe(405);
    expect((await w.api("DELETE", "/api/mail/messages/1/raw", { as: a })).status).toBe(405);
  });
});

describe("GET /api/mail", () => {
  test("address, usage, limits and the send allowance", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const res = await w.api("GET", "/api/mail", { as: a });
    expect(res.status).toBe(200);
    expect(res.json.alias).toMatch(/^[a-z2-7]{10}$/);
    expect(res.json.address).toBe(`${res.json.alias}@${DOMAIN}`);
    expect(res.json.domain).toBe(DOMAIN);
    expect(res.json.usage).toEqual({ count: 0, bytes: 0 });
    expect(res.json.limits).toEqual({
      max_message_bytes: 5242880,
      max_box_bytes: 67108864,
      max_box_messages: 1000,
      retention_days: 7,
      send_max_recipients: 5,
      send_max_body_bytes: 131072,
      send_per_hour: 10,
      send_per_day: 30,
    });
    expect(res.json.send).toEqual({ enabled: true, left_hour: 10, left_day: 30 });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  test("the same alias every time, and never the device id", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const first = await w.aliasOf(a);
    tick();
    expect(await w.aliasOf(a)).toBe(first);
    expect(JSON.stringify((await w.api("GET", "/api/mail", { as: a })).json)).not.toContain("acme-a");
  });
  test("usage follows what arrives", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const addr = (await w.api("GET", "/api/mail", { as: a })).json.address as string;
    const bytes = mail("Hi");
    await w.deliver(addr, bytes);
    expect((await w.api("GET", "/api/mail", { as: a })).json.usage).toEqual({ count: 1, bytes: bytes.byteLength });
  });
  test("send off is shown", async () => {
    const w = await makeWorld({ MAIL_SEND: "off" });
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail", { as: a })).json.send.enabled).toBe(false);
  });
});

describe("inbound", () => {
  test("a message to a device's address is stored, with its tag", async () => {
    const { w, a, addrA, aliasA } = await twoDevices();
    const res = await w.deliver(addrA.replace("@", "+GitHub@"), mail("Your code is 123456"), { from: "Bounce@Example.org" });
    expect(res).toEqual({ rejects: [], thrown: null });
    const list = await w.api("GET", "/api/mail/messages", { as: a });
    expect(list.json.messages).toHaveLength(1);
    expect(list.json.messages[0]).toMatchObject({
      id: 1,
      dir: "in",
      tag: "github",
      subject: "Your code is 123456",
      from: "Sender <sender@example.org>",
      from_addr: "sender@example.org",
      env_from: "bounce@example.org",
      to: `${aliasA}+github@${DOMAIN}`,
      auth: "spf=pass dkim=pass dmarc=pass",
      seen: false,
    });
    expect(w.bucket.objects.size).toBe(1);
  });
  test("an unknown alias is refused, and no mailbox object is made for it", async () => {
    const w = await makeWorld();
    const res = await w.deliver(`abcdefghij@${DOMAIN}`, mail("x"));
    expect(res.rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(w.mailboxes.instances.size).toBe(0);
    expect(w.bucket.puts).toEqual([]);
  });
  test("another domain, a non-alias, a quoted address", async () => {
    const { w, addrA, aliasA } = await twoDevices();
    expect((await w.deliver(`${aliasA}@other.example.net`, mail("x"))).rejects).toEqual(["550 5.1.2 unknown domain"]);
    expect((await w.deliver(`info@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect((await w.deliver(`"${aliasA}"@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(w.bucket.puts).toEqual([]);
    expect(addrA).toContain(aliasA);
  });
  test("a retired alias and a disabled device are refused", async () => {
    const { w, addrA, a } = await twoDevices();
    await w.registry("/setstate", { deviceId: "acme-a", disabled: true });
    tick(); // the admin routes drop the gateway's short memory of devices when they change one
    expect((await w.deliver(addrA, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    await w.registry("/setstate", { deviceId: "acme-a", disabled: false });
    tick();
    expect((await w.deliver(addrA, mail("x"))).rejects).toEqual([]);
    await w.registry("/remove", { deviceId: "acme-a" });
    tick();
    expect((await w.deliver(addrA, mail("y"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(a.deviceId).toBe("acme-a");
  });
  test("a device that has not asked for its address yet has none", async () => {
    const w = await makeWorld();
    await w.register("acme-a");
    expect((await w.deliver(`abcdefghij@${DOMAIN}`, mail("x"))).rejects.length).toBe(1);
  });
  test("a message over the size limit is refused from its declared size, before it is read", async () => {
    const { w, addrA } = await twoDevices({ MAIL_MAX_MESSAGE_BYTES: "300" });
    const res = await w.deliver(addrA, mail("big", "x".repeat(1000)));
    expect(res.rejects).toEqual(["552 5.3.4 message too large"]);
    expect(w.bucket.puts).toEqual([]);
  });
  test("a full mailbox is refused with a permanent 552", async () => {
    const { w, addrA, a } = await twoDevices({ MAIL_MAX_BOX_MESSAGES: "1" });
    expect((await w.deliver(addrA, mail("1"))).rejects).toEqual([]);
    expect((await w.deliver(addrA, mail("2"))).rejects).toEqual(["552 5.2.2 mailbox full"]);
    // and mail is accepted again once the box is emptied
    await w.api("DELETE", "/api/mail/messages?all=1", { as: a });
    expect((await w.deliver(addrA, mail("3"))).rejects).toEqual([]);
  });
  test("a flood is refused past the hourly limit", async () => {
    const { w, addrA } = await twoDevices({ MAIL_IN_PER_HOUR: "2" });
    await w.deliver(addrA, mail("1"));
    await w.deliver(addrA, mail("2"));
    expect((await w.deliver(addrA, mail("3"))).rejects).toEqual(["550 5.7.1 too many messages, try later"]);
  });
  test("without MAIL_DOMAIN every message is refused", async () => {
    const w = await makeWorld({ MAIL_DOMAIN: undefined });
    expect((await w.deliver(`abcdefghij@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.7.1 mail is not accepted here"]);
  });
  test("a store that fails throws, so the sender is told to retry and not that the address is bad", async () => {
    const { w, addrA } = await twoDevices();
    w.bucket.failPut = true;
    const orig = console.error;
    console.error = () => {};
    let res;
    try {
      res = await w.deliver(addrA, mail("x"));
    } finally {
      console.error = orig;
    }
    expect(res.rejects).toEqual([]);
    expect(res.thrown).toBeInstanceOf(Error);
  });
  test("a message that is never forwarded or answered", async () => {
    const { w, addrA } = await twoDevices();
    await w.deliver(addrA, mail("x"));
    expect(w.sent).toEqual([]);
  });
});

describe("inbound: what the registry is asked", () => {
  test("a run of mail to addresses nobody holds costs the registry one request, not one each", async () => {
    const w = await makeWorld();
    await w.register("acme-a");
    const before = w.registries.calls.filter((c) => c === "/mail/resolve").length;
    for (let i = 0; i < 5; i++) expect((await w.deliver(`abcdefghij@${DOMAIN}`, mail("spam " + i))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(w.registries.calls.filter((c) => c === "/mail/resolve").length - before).toBe(1);
  });
  test("an address that is held is looked up once too, and mail goes on arriving", async () => {
    const { w, a, addrA } = await twoDevices();
    const before = w.registries.calls.filter((c) => c === "/mail/resolve").length;
    for (let i = 0; i < 3; i++) await w.deliver(addrA, mail("m" + i));
    expect(w.registries.calls.filter((c) => c === "/mail/resolve").length - before).toBe(1);
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toHaveLength(3);
  });
  test("the answer is dropped when the admin routes change a device, and a short time later in any case", async () => {
    const { w, addrA } = await twoDevices();
    expect((await w.deliver(addrA, mail("1"))).rejects).toEqual([]);
    await w.registry("/setstate", { deviceId: "acme-a", disabled: true });
    tick(); // what the admin route does
    expect((await w.deliver(addrA, mail("2"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    await w.registry("/setstate", { deviceId: "acme-a", disabled: false });
    tick();
    expect((await w.deliver(addrA, mail("3"))).rejects).toEqual([]);
  });
  test("a removed device's address stays refused even while the old answer is cached: the box itself is closed", async () => {
    const { w, addrA } = await twoDevices();
    expect((await w.deliver(addrA, mail("1"))).rejects).toEqual([]);
    await w.registry("/remove", { deviceId: "acme-a" });
    await (w.registries.peek("global") as unknown as { ctx: { settle(): Promise<void> } }).ctx.settle();
    // no tick: this isolate still believes the address is held
    expect((await w.deliver(addrA, mail("2"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(w.bucket.objects.size).toBe(0);
  });
  test("a registry that cannot answer is a thrown error, and is not remembered", async () => {
    const { w, addrA } = await twoDevices();
    const real = w.registries.get;
    w.registries.get = (() => ({ fetch: async () => new Response("{}", { status: 500 }) })) as never;
    expect((await w.deliver(addrA, mail("1"))).thrown).toBeInstanceOf(Error);
    w.registries.get = real;
    expect((await w.deliver(addrA, mail("2"))).rejects).toEqual([]);
  });
  test("a store that fails is logged by status and code, with no address", async () => {
    const { w, addrA } = await twoDevices();
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      w.bucket.failPut = true;
      await w.deliver(addrA, mail("x"));
    } finally {
      console.error = orig;
    }
    expect(logged.join("\n")).toContain("mail ingest failed");
    expect(logged.join("\n")).toContain('"status":502');
    expect(logged.join("\n")).not.toContain("@");
  });
});

describe("cross-site requests", () => {
  test("a request that changes anything and comes from a page of another site is 403, before the credential is looked at", async () => {
    const { w, a } = await twoDevices();
    for (const [method, path] of [["POST", "/api/mail/send"], ["DELETE", "/api/mail/messages?all=1"], ["DELETE", "/api/mail/messages/1"]] as const) {
      const res = await w.api(method, path, { as: a, headers: { "sec-fetch-site": "cross-site" }, body: method === "POST" ? { to: ["x@example.org"], subject: "s", text: "t" } : undefined });
      expect(res.status).toBe(403);
      expect(res.json.error).toBe("cross-site");
    }
    expect(w.sent).toEqual([]);
  });
  test("same-origin, same-site and none (a script) are let through", async () => {
    const { w, a } = await twoDevices();
    for (const site of ["same-origin", "same-site", "none"]) {
      expect((await w.api("DELETE", "/api/mail/messages?all=1", { as: a, headers: { "sec-fetch-site": site } })).status).toBe(200);
    }
    // reading is not refused: a page cannot read the answer without CORS, which the gateway never sends
    expect((await w.api("GET", "/api/mail", { as: a, headers: { "sec-fetch-site": "cross-site" } })).status).toBe(200);
  });
});

describe("isolation", () => {
  test("a device sees only its own mail, and an id of another's box is 404", async () => {
    const { w, a, b, addrA, addrB } = await twoDevices();
    await w.deliver(addrA, mail("for A"));
    await w.deliver(addrB, mail("for B one"));
    await w.deliver(addrB, mail("for B two"));
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages.map((m: { subject: string }) => m.subject)).toEqual(["for A"]);
    expect((await w.api("GET", "/api/mail/messages", { as: b })).json.messages.map((m: { subject: string }) => m.subject)).toEqual(["for B two", "for B one"]);
    // A's only message has id 1 in A's box; id 2 exists only in B's
    expect((await w.api("GET", "/api/mail/messages/2", { as: a })).status).toBe(404);
    expect((await w.api("GET", "/api/mail/messages/2/raw", { as: a })).status).toBe(404);
    expect((await w.api("DELETE", "/api/mail/messages/2", { as: a })).status).toBe(404);
    expect((await w.api("GET", "/api/mail/messages/2", { as: b })).status).toBe(200);
    // clearing A's box leaves B's alone
    await w.api("DELETE", "/api/mail/messages?all=1", { as: a });
    expect((await w.api("GET", "/api/mail/messages", { as: b })).json.messages).toHaveLength(2);
  });
  test("the request cannot name another mailbox", async () => {
    const { w, a, aliasB, addrB } = await twoDevices();
    await w.deliver(addrB, mail("secret for B"));
    for (const path of [`/api/mail/messages?alias=${aliasB}`, `/api/mail/messages?to=${addrB}`]) {
      expect((await w.api("GET", path, { as: a, headers: { "x-mail-alias": aliasB } })).json.messages).toEqual([]);
    }
  });
});

describe("list", () => {
  test("filters, paging and the cursor, through the API", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA.replace("@", "+gh@"), mail("Your GitHub code", "c", "GitHub <noreply@github.example>"));
    await w.deliver(addrA, mail("Hello"));
    await w.deliver(addrA, mail("Hello again"));
    const ids = async (q: string) => (await w.api("GET", "/api/mail/messages" + q, { as: a })).json.messages.map((m: { id: number }) => m.id);
    expect(await ids("")).toEqual([3, 2, 1]);
    expect(await ids("?tag=gh")).toEqual([1]);
    expect(await ids("?from=@github.example")).toEqual([1]);
    expect(await ids("?subject=hello")).toEqual([3, 2]);
    expect(await ids("?after=1")).toEqual([3, 2]);
    expect(await ids("?limit=1&before=3")).toEqual([2]);
    expect(await ids("?unseen=1")).toEqual([3, 2, 1]);
    expect((await w.api("GET", "/api/mail/messages?limit=1", { as: a })).json).toMatchObject({ next_before: 3, max_id: 3 });
    expect((await w.api("GET", "/api/mail/messages?dir=out", { as: a })).json).toEqual({ messages: [], next_before: null, max_id: 0 });
  });
  test("bad parameters are 400", async () => {
    const { w, a } = await twoDevices();
    for (const q of ["?dir=sideways", "?after=-1", "?before=abc", "?since=1.5", "?limit=x", "?unseen=yes", "?subject=" + "x".repeat(201), "?after=99999999999999999999"]) {
      expect((await w.api("GET", "/api/mail/messages" + q, { as: a })).status).toBe(400);
    }
  });
  test("listing never reads R2", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA, mail("x"));
    w.bucket.gets.length = 0;
    await w.api("GET", "/api/mail/messages", { as: a });
    await w.api("GET", "/api/mail", { as: a });
    await w.api("GET", "/api/mail/messages/1", { as: a });
    expect(w.bucket.gets).toEqual([]);
    expect(w.bucket.lists).toBe(0);
  });
});

describe("view", () => {
  test("meta by default, and it does not mark the message read", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA, mail("Hi"));
    const meta = await w.api("GET", "/api/mail/messages/1", { as: a });
    expect(meta.status).toBe(200);
    expect(meta.json).toMatchObject({ id: 1, subject: "Hi", seen: false });
    expect(meta.json.text).toBeUndefined();
    expect((await w.api("GET", "/api/mail/messages/1?format=meta", { as: a })).json.seen).toBe(false);
  });
  test("format=text parses the body, marks it read, and says what was attached", async () => {
    const { w, a, addrA } = await twoDevices();
    const body = [
      "Content-Type: multipart/mixed; boundary=zz",
      "",
      "--zz",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Your code is 424242",
      "--zz",
      "Content-Type: application/pdf; name=a.pdf",
      "Content-Disposition: attachment; filename=a.pdf",
      "Content-Transfer-Encoding: base64",
      "",
      btoa("pdf-bytes"),
      "--zz--",
      "",
    ].join("\r\n");
    await w.deliver(addrA, new TextEncoder().encode(`Subject: Code\r\nFrom: x@example.org\r\n${body}`));
    const res = await w.api("GET", "/api/mail/messages/1?format=text", { as: a });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: 1, subject: "Code", text: "Your code is 424242", truncated: false, seen: true });
    expect(res.json.attachments).toEqual([{ name: "a.pdf", type: "application/pdf", size: 9 }]);
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).json.seen).toBe(true);
  });
  test("a long message is shown from its first bytes and says so", async () => {
    const { w, a, addrA } = await twoDevices({ MAIL_VIEW_MAX_TEXT: "50" });
    await w.deliver(addrA, mail("Long", "z".repeat(400)));
    const res = await w.api("GET", "/api/mail/messages/1?format=text", { as: a });
    expect(res.json.text.length).toBe(50);
    expect(res.json.truncated).toBe(true);
  });
  test("raw returns the bytes as received, as an attachment", async () => {
    const { w, a, addrA } = await twoDevices();
    const bytes = mail("Raw", "line one\r\nline two");
    await w.deliver(addrA, bytes);
    const res = await w.api("GET", "/api/mail/messages/1/raw", { as: a });
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.response!.arrayBuffer())).toEqual(bytes);
    expect(res.headers.get("content-type")).toBe("message/rfc822");
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).json.seen).toBe(true);
  });
  test("an object that expired from the bucket is 410", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA, mail("x"));
    w.bucket.objects.clear();
    expect((await w.api("GET", "/api/mail/messages/1/raw", { as: a })).status).toBe(410);
    expect((await w.api("GET", "/api/mail/messages/1?format=text", { as: a })).status).toBe(410);
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).status).toBe(200);
  });
  test("a sent message has metadata only", async () => {
    const { w, a, aliasA } = await twoDevices();
    await w.box(aliasA).state.db.run("INSERT INTO msg (dir, received_at, size, env_from, rcpt, subject) VALUES ('out', 1, 3, 'a', 'b@example.org', 'Sent one')");
    const text = await w.api("GET", "/api/mail/messages/1?format=text", { as: a });
    expect(text.json).toMatchObject({ dir: "out", subject: "Sent one", text: "", attachments: [] });
    expect((await w.api("GET", "/api/mail/messages/1/raw", { as: a })).status).toBe(404);
  });
  test("bad ids and formats", async () => {
    const { w, a } = await twoDevices();
    for (const id of ["0", "abc", "-1", "1.5", "1e3", "01", "9".repeat(16)]) expect((await w.api("GET", "/api/mail/messages/" + id, { as: a })).status).toBe(400);
    expect((await w.api("GET", "/api/mail/messages/1?format=html", { as: a })).status).toBe(400);
    expect((await w.api("GET", "/api/mail/messages/7", { as: a })).status).toBe(404);
  });
});

describe("delete", () => {
  test("one message: row and object", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA, mail("1"));
    await w.deliver(addrA, mail("2"));
    expect((await w.api("DELETE", "/api/mail/messages/1", { as: a })).json).toEqual({ ok: true });
    expect(w.bucket.objects.size).toBe(1);
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).status).toBe(404);
    expect((await w.api("DELETE", "/api/mail/messages/1", { as: a })).status).toBe(404);
  });
  test("bulk: all, before, older_than (an age), and dir", async () => {
    const { w, a, addrA, aliasA } = await twoDevices();
    for (const s of ["1", "2", "3", "4"]) await w.deliver(addrA, mail(s));
    expect((await w.api("DELETE", "/api/mail/messages?before=3", { as: a })).json).toEqual({ deleted: 2 });
    w.box(aliasA).state.db.run("UPDATE msg SET received_at = ? WHERE id = 3", [Date.now() - 5 * 86_400_000]);
    expect((await w.api("DELETE", `/api/mail/messages?older_than=${2 * 86_400_000}`, { as: a })).json).toEqual({ deleted: 1 });
    expect((await w.api("DELETE", "/api/mail/messages?all=1&dir=out", { as: a })).json).toEqual({ deleted: 0 });
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toHaveLength(1);
    expect((await w.api("DELETE", "/api/mail/messages?all=1", { as: a })).json).toEqual({ deleted: 1 });
    expect(w.bucket.objects.size).toBe(0);
  });
  test("without saying what to delete, nothing is deleted", async () => {
    const { w, a, addrA } = await twoDevices();
    await w.deliver(addrA, mail("1"));
    expect((await w.api("DELETE", "/api/mail/messages", { as: a })).status).toBe(400);
    expect((await w.api("DELETE", "/api/mail/messages?all=0", { as: a })).status).toBe(400);
    expect((await w.api("DELETE", "/api/mail/messages?before=x", { as: a })).status).toBe(400);
    expect((await w.api("DELETE", "/api/mail/messages?all=1&dir=sideways", { as: a })).status).toBe(400);
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toHaveLength(1);
  });
});

describe("device removal and rename", () => {
  test("removal purges the mailbox and retires the alias", async () => {
    const { w, a, addrA, aliasA } = await twoDevices();
    await w.deliver(addrA, mail("1"));
    expect(w.bucket.objects.size).toBe(1);
    await w.registry("/remove", { deviceId: "acme-a" });
    await (w.registries.peek("global") as unknown as { ctx: { settle(): Promise<void> } }).ctx.settle();
    expect(w.bucket.objects.size).toBe(0);
    expect((await w.deliver(addrA, mail("2"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    // the same id again gets another address
    tick();
    const again = await w.register("acme-a");
    expect(await w.aliasOf(again)).not.toBe(aliasA);
    expect(a.deviceId).toBe(again.deviceId);
  });
  test("a rename keeps the mailbox and its mail", async () => {
    const { w, a, addrA, aliasA } = await twoDevices();
    await w.deliver(addrA, mail("kept"));
    await w.registry("/upsert", { deviceId: "acme-renamed", replaces: "acme-a" });
    tick();
    const renamed = { deviceId: "acme-renamed", token: a.token };
    expect((await w.api("GET", "/api/mail", { as: renamed })).json.alias).toBe(aliasA);
    expect((await w.api("GET", "/api/mail/messages", { as: renamed })).json.messages[0].subject).toBe("kept");
    expect((await w.api("GET", "/api/mail", { as: a })).status).toBe(401);
  });
});

describe("retention sweep", () => {
  test("asks every box to delete what is past its retention", async () => {
    const { w, a, addrA, addrB, aliasA } = await twoDevices({ MAIL_RETENTION_DAYS: "1" });
    await w.deliver(addrA, mail("old"));
    await w.deliver(addrA, mail("new"));
    await w.deliver(addrB, mail("b"));
    w.box(aliasA).state.db.run("UPDATE msg SET received_at = ? WHERE id = 1", [Date.now() - 2 * 86_400_000]);
    const report = await w.sweep();
    expect(report).toMatchObject({ boxes: 2, deleted: 1, failed: 0 });
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages.map((m: { subject: string }) => m.subject)).toEqual(["new"]);
  });
  test("a box that fails is counted and does not stop the others", async () => {
    const { w, addrA } = await twoDevices();
    await w.deliver(addrA, mail("x"));
    const real = w.mailboxes.get;
    let first = true;
    w.mailboxes.get = ((id: string) => {
      if (first) {
        first = false;
        return { fetch: async () => Promise.reject(new Error("down")) };
      }
      return real(id);
    }) as never;
    const report = await w.sweep();
    expect(report.boxes).toBe(2);
    expect(report.failed).toBe(1);
  });
  test("no mailbox binding: nothing to do", async () => {
    const w = await makeWorld({ MAILBOX: undefined });
    await w.register("acme-a");
    expect(await w.sweep()).toMatchObject({ boxes: 0, deleted: 0, failed: 0 });
  });
});
