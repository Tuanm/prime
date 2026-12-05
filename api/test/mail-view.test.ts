// Reading a message in full: its headers, HTML part and attachments, on a device's own routes; and the code the pages share to show one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DOMAIN, makeWorld, installWorld, restoreWorld } from "./mail-world";
import { rfc822 } from "./mail-fakes";
import { parseMessage } from "../src/mail-mime";
import { dispositionName, htmlCsp } from "../src/mail-view";
import { MAIL_VIEW_SCRIPT } from "../src/mail-ui-shared";

const enc = (s: string) => new TextEncoder().encode(s);
const crlf = (lines: string[]) => enc(lines.join("\r\n"));

beforeAll(installWorld);
afterAll(restoreWorld);

const BIN = Uint8Array.from([0, 1, 2, 250, 251, 252, 10, 13, 61, 255]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

function rich(): Uint8Array {
  return crlf([
    "Received: from mx.example.net by mx.cloudflare.net",
    "From: =?UTF-8?Q?Ren=C3=A9e?= <renee@example.org>",
    "Subject: =?UTF-8?B?w6l0w6k=?= report",
    "X-Long: one",
    " two",
    'Content-Type: multipart/mixed; boundary="OUT"',
    "",
    "--OUT",
    'Content-Type: multipart/alternative; boundary="ALT"',
    "",
    "--ALT",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "caf=C3=A9 =3D ok",
    "--ALT",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>caf\u00e9</p>",
    "--ALT--",
    "--OUT",
    'Content-Type: application/octet-stream; name="data.bin"',
    'Content-Disposition: attachment; filename="data.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    b64(BIN),
    "--OUT",
    "Content-Type: text/csv",
    'Content-Disposition: attachment; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.csv',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "a,b=3D1",
    "--OUT--",
    "",
  ]);
}

describe("parseMessage", () => {
  test("headers decoded and unfolded, text, html and attachments", () => {
    const m = parseMessage(rich());
    expect(m.headers.map((h) => h.name)).toEqual(["received", "from", "subject", "x-long", "content-type"]);
    expect(m.headers.find((h) => h.name === "from")!.value).toBe("Renée <renee@example.org>");
    expect(m.headers.find((h) => h.name === "subject")!.value).toBe("été report");
    expect(m.headers.find((h) => h.name === "x-long")!.value).toBe("one two");
    expect(m.body.text).toBe("café = ok");
    expect(m.html).toBe("<p>café</p>");
    expect(m.body.attachments).toEqual([
      { name: "data.bin", type: "application/octet-stream", size: BIN.length },
      { name: "résumé.csv", type: "text/csv", size: "a,b=3D1".length },
    ]);
  });
  test("an attachment is decoded by its own encoding, byte for byte", () => {
    const m = parseMessage(rich());
    expect(Array.from(m.attachment(0)!)).toEqual(Array.from(BIN));
    expect(new TextDecoder().decode(m.attachment(1)!)).toBe("a,b=1");
    expect(m.attachment(2)).toBeNull();
    expect(m.attachment(-1)).toBeNull();
    expect(m.attachment(1.5)).toBeNull();
  });
  test("a text part that is not plain or html is an attachment; with no html the html is empty", () => {
    const m = parseMessage(crlf(["Subject: x", "Content-Type: text/calendar", "", "BEGIN:VCALENDAR"]));
    expect(m.html).toBe("");
    expect(m.body.attachments).toHaveLength(1);
    expect(m.body.text).toBe("");
  });
  test("the text API is unchanged: parseMessage(...).body is what parseBody gives", async () => {
    const { parseBody } = await import("../src/mail-mime");
    expect(parseMessage(rich()).body).toEqual(parseBody(rich()));
  });
  test("hostile input never throws and stays bounded", () => {
    const deep = "Content-Type: multipart/mixed; boundary=a\r\n\r\n" + "--a\r\nContent-Type: multipart/mixed; boundary=a\r\n\r\n".repeat(300);
    for (const raw of [new Uint8Array(0), enc("\u0000\u0001"), enc(deep), enc("X: " + "y".repeat(200_000)), enc("A: b\r\n".repeat(5000) + "\r\nbody")]) {
      const m = parseMessage(raw);
      expect(m.headers.length).toBeLessThanOrEqual(200);
      for (const h of m.headers) expect(h.value.length).toBeLessThanOrEqual(1000);
      expect(m.attachment(0)).toBeNull();
    }
  });
});

describe("the name an attachment is saved under", () => {
  test("no path, no control or bidi characters, no quotes; the real name goes in filename*", () => {
    const d = dispositionName('..\\..\\evil\u202egpj.exe"\r\nX: y');
    expect(d).not.toMatch(/[\r\n\u202e"\\\/](?!.*filename\*)/);
    expect(d.startsWith("attachment; filename=\"")).toBe(true);
    expect(d).not.toContain("\r");
    expect(d).not.toContain("\u202e");
    expect(d).not.toContain("/");
    expect(dispositionName("résumé.csv")).toBe("attachment; filename=\"r_sum_.csv\"; filename*=UTF-8''r%C3%A9sum%C3%A9.csv");
    expect(dispositionName("")).toContain('filename="attachment"');
    expect(dispositionName("a".repeat(500)).length).toBeLessThan(500);
  });

  test("a name cut in the middle of an emoji is still a name: no lone surrogate, no throw", () => {
    const cut = dispositionName("a".repeat(149) + "\u{1F600}b");
    expect(cut).toContain("filename*=UTF-8''" + "a".repeat(149));
    expect(cut).not.toMatch(/%ED%A|%ED%B/); // no encoded surrogate
    expect(() => dispositionName("a".repeat(149) + "\u{1F600}b")).not.toThrow();
    // A lone surrogate that arrives that way is replaced, not thrown at.
    expect(() => dispositionName("x\ud83d.txt")).not.toThrow();
    expect(dispositionName("x\ud83d.txt")).toContain('filename="x_.txt"');
    expect(dispositionName("\ude00y")).toContain('filename="_y"');
    // Whole characters are what counts: 150 emoji are kept as 150, not 75.
    expect(decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(dispositionName("\u{1F600}".repeat(200)))![1]!).length).toBe(300);
  });
});

describe("the HTML CSP", () => {
  test("allows no script, frame, form or fetch; images only when asked", () => {
    const off = htmlCsp(false);
    expect(off.split("; ")).toEqual(["sandbox", "default-src 'none'", "style-src 'unsafe-inline'", "img-src data:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"]);
    expect(htmlCsp(true)).toContain("img-src https: data:");
    for (const csp of [off, htmlCsp(true)]) {
      expect(csp).not.toContain("allow-");
      expect(csp).not.toContain("script-src");
      expect(csp).not.toContain("connect-src");
    }
  });
});

describe("a device reads its own mail in full", () => {
  async function setup() {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    await w.deliver(`${alias}@${DOMAIN}`, rich());
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "plain" }, "just text"));
    return { w, a, alias };
  }
  test("format=full adds the headers and says whether there is HTML; marks it read", async () => {
    const { w, a } = await setup();
    const full = await w.api("GET", "/api/mail/messages/1?format=full", { as: a });
    expect(full.status).toBe(200);
    expect(full.json.text).toBe("café = ok");
    expect(full.json.has_html).toBe(true);
    expect(full.json.headers.length).toBe(5);
    expect(full.json.attachments).toHaveLength(2);
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).json.seen).toBe(true);
    expect((await w.api("GET", "/api/mail/messages/2?format=full", { as: a })).json.has_html).toBe(false);
  });
  test("format=text is as it was: no headers, no flag", async () => {
    const { w, a } = await setup();
    const text = await w.api("GET", "/api/mail/messages/1?format=text", { as: a });
    expect(text.json.headers).toBeUndefined();
    expect(text.json.has_html).toBeUndefined();
  });
  test("the HTML part is served as its own document under the sandbox CSP, and opening it does not mark the message read", async () => {
    const { w, a } = await setup();
    const html = await w.api("GET", "/api/mail/messages/1/html", { as: a });
    expect(html.status).toBe(200);
    expect(html.text.startsWith("<p>café</p>")).toBe(true);
    // its links and fields take no click: the style comes after the sender's, with an !important of its own
    expect(html.text).toMatch(/<style>html a,[^<]*pointer-events:none!important[^<]*<\/style>$/);
    expect(html.headers.get("content-security-policy")).toBe(htmlCsp(false));
    expect(html.headers.get("cache-control")).toBe("no-store");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await w.api("GET", "/api/mail/messages/1", { as: a })).json.seen).toBe(false);
    expect((await w.api("GET", "/api/mail/messages/1/html?images=1", { as: a })).headers.get("content-security-policy")).toBe(htmlCsp(true));
    expect((await w.api("GET", "/api/mail/messages/1/html?images=yes", { as: a })).status).toBe(400);
    expect((await w.api("GET", "/api/mail/messages/2/html", { as: a })).json.error).toBe("no-html");
    expect((await w.api("POST", "/api/mail/messages/1/html", { as: a })).status).toBe(405);
  });
  test("an attachment is downloaded decoded, as opaque bytes", async () => {
    const { w, a } = await setup();
    const res = await w.api("GET", "/api/mail/messages/1/attachments/0", { as: a });
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.response!.arrayBuffer()))).toEqual(Array.from(BIN));
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toContain('filename="data.bin"');
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    const second = await w.api("GET", "/api/mail/messages/1/attachments/1", { as: a });
    expect(second.headers.get("content-disposition")).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.csv");
    expect((await w.api("GET", "/api/mail/messages/1/attachments/2", { as: a })).json.error).toBe("no-attachment");
    expect((await w.api("GET", "/api/mail/messages/1/attachments/x", { as: a })).status).toBe(404);
    expect((await w.api("GET", "/api/mail/messages/9/attachments/0", { as: a })).status).toBe(404);
  });
  test("a sent record has no body, html or attachment", async () => {
    const { w, a } = await setup();
    const sent = await w.api("POST", "/api/mail/send", { as: a, body: { to: ["x@example.org"], subject: "s", text: "t" } });
    expect(sent.status).toBe(200);
    const id = sent.json.id;
    const full = await w.api("GET", `/api/mail/messages/${id}?format=full`, { as: a });
    expect(full.json).toMatchObject({ text: "", attachments: [], headers: [], has_html: false });
    expect((await w.api("GET", `/api/mail/messages/${id}/html`, { as: a })).status).toBe(404);
    expect((await w.api("GET", `/api/mail/messages/${id}/attachments/0`, { as: a })).status).toBe(404);
    expect((await w.api("GET", `/api/mail/messages/${id}/raw`, { as: a })).status).toBe(404);
  });
});

describe("delete by id", () => {
  async function six() {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    for (let i = 1; i <= 6; i++) await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "m" + i }, "b"));
    return { w, a };
  }
  test("the ids named go, in this device's box only, and the rest stay", async () => {
    const { w, a } = await six();
    expect((await w.api("DELETE", "/api/mail/messages?ids=2,4,99", { as: a })).json.deleted).toBe(2);
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages.map((m: { id: number }) => m.id)).toEqual([6, 5, 3, 1]);
  });
  test("a bad list is refused and nothing goes", async () => {
    const { w, a } = await six();
    const hundredOne = Array.from({ length: 101 }, (_, i) => i + 1).join(",");
    for (const ids of ["", "0", "1,,2", "1,x", "-1", "1;2", "01", hundredOne]) {
      expect((await w.api("DELETE", "/api/mail/messages?ids=" + encodeURIComponent(ids), { as: a })).status).toBe(400);
    }
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toHaveLength(6);
  });
  test("ids and dir together: the other direction is left alone", async () => {
    const { w, a } = await six();
    expect((await w.api("DELETE", "/api/mail/messages?ids=1,2&dir=out", { as: a })).json.deleted).toBe(0);
    expect((await w.api("DELETE", "/api/mail/messages?ids=1,2&dir=in", { as: a })).json.deleted).toBe(2);
  });
});

describe("a change made with the page's session cookie", () => {
  async function signedIn() {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "m" }, "b"));
    const s = await w.session({ device: a.deviceId, token: a.token });
    expect(s.status).toBe(200);
    return { w, a, cookie: s.cookie! };
  }
  test("reads and changes from the gateway's own origin work", async () => {
    const { w, cookie } = await signedIn();
    expect((await w.api("GET", "/api/mail/messages", { cookie })).json.messages).toHaveLength(1);
    expect((await w.api("DELETE", "/api/mail/messages/1", { cookie, headers: { "sec-fetch-site": "same-origin", origin: "https://gw.example.test" } })).status).toBe(200);
  });
  test("a change from another origin, or another site of the same domain, is refused; a read is not", async () => {
    const { w, cookie } = await signedIn();
    for (const headers of [{ "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { origin: "https://other.gw.example.test" }, { origin: "null" }]) {
      expect((await w.api("DELETE", "/api/mail/messages?all=1", { cookie, headers })).status).toBe(403);
      expect((await w.api("POST", "/api/mail/send", { cookie, headers, body: { to: ["a@example.org"], subject: "s", text: "t" } })).status).toBe(403);
    }
    expect((await w.api("GET", "/api/mail/messages", { cookie, headers: { "sec-fetch-site": "same-site" } })).status).toBe(200);
    expect((await w.api("GET", "/api/mail/messages", { cookie })).json.messages).toHaveLength(1);
  });
  test("a send from a form (not JSON) is refused with the cookie too", async () => {
    const { w, cookie } = await signedIn();
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      expect((await w.api("POST", "/api/mail/send", { cookie, rawBody: JSON.stringify({ to: ["a@example.org"], subject: "s", text: "t" }), contentType })).status).toBe(415);
    }
    expect(w.sent).toEqual([]);
  });
  test("a script that signs each request itself (Basic) is not held to the page's origin rules", async () => {
    const { w, a } = await signedIn();
    expect((await w.api("DELETE", "/api/mail/messages/1", { as: a, headers: { "sec-fetch-site": "same-site" } })).status).toBe(200);
  });
});

describe("the script the pages share", () => {
  // The script defines functions for a page to call; here they are called on their own.
  const lib = new Function(MAIL_VIEW_SCRIPT + "; return { mailClean, mailAuth, mailSender, mailBytes, mailAgo };")() as {
    mailClean: (s: unknown, max?: number, multi?: boolean) => string;
    mailAuth: (s: string) => { kind: string; text: string; title: string };
    mailSender: (m: Record<string, string>) => { addr: string; name: string; warn: string; env: string };
    mailBytes: (n: number) => string;
    mailAgo: (at: number, now: number) => string;
  };
  test("mailClean removes what makes text lie, and keeps what is text", () => {
    expect(lib.mailClean("invoice\u202egpj.exe")).toBe("invoicegpj.exe");
    expect(lib.mailClean("a\u200bb\u2060c\ufeffd\u00ade")).toBe("abcde");
    expect(lib.mailClean("hid\u{e0041}den")).toBe("hidden");
    expect(lib.mailClean("x\u001b[31mred\u001b[0m y")).toBe("xred y");
    expect(lib.mailClean("x\u001b]0;title\u0007y")).toBe("xy");
    expect(lib.mailClean("a\u0000b\u0007c\u007fd\u0085e")).toBe("abcd e");
    expect(lib.mailClean("line one\nline   two\ttab")).toBe("line one line two tab");
    expect(lib.mailClean("a\u2066b\u2069c")).toBe("abc");
    expect(lib.mailClean("é 日本 😀 ok")).toBe("é 日本 😀 ok");
    expect(lib.mailClean(null)).toBe("");
    expect(lib.mailClean({ toString() { return "x"; } })).toBe("");
  });
  test("a body keeps its line breaks and tabs, and its length is cut", () => {
    expect(lib.mailClean("a\r\nb\rc\u2028d\te", 100, true)).toBe("a\nb\nc\nd\te");
    expect(lib.mailClean("x".repeat(500), 10)).toBe("xxxxxxxxxx\u2026");
    expect(lib.mailClean("y".repeat(50), 10, true)).toContain("[... cut:");
    // never half of a surrogate pair
    expect(lib.mailClean("a😀😀😀", 3)).toBe("a😀\u2026");
    expect(lib.mailClean("z".repeat(5_000_000), 20).length).toBeLessThan(25);
  });
  test("the verdict on the sender", () => {
    expect(lib.mailAuth("spf=pass dkim=pass dmarc=pass").kind).toBe("ok");
    expect(lib.mailAuth("spf=fail dkim=pass dmarc=pass").kind).toBe("ok");
    const bad = lib.mailAuth("spf=pass dkim=none dmarc=fail");
    expect(bad.kind).toBe("bad");
    expect(bad.text).toBe("failed: dkim=none dmarc=fail");
    expect(lib.mailAuth("spf=pass dkim=pass").kind).toBe("ok");
    expect(lib.mailAuth("spf=softfail").kind).toBe("bad");
    expect(lib.mailAuth("").kind).toBe("unk");
    expect(lib.mailAuth("dmarc=pass; X-hidden=pass").kind).toBe("ok");
  });
  test("a name that is an address that is not the sender's is flagged; the address comes first", () => {
    const spoof = lib.mailSender({ from: '"security@bank.example" <phish@evil.example>', from_addr: "phish@evil.example", env_from: "bounce@evil.example" });
    expect(spoof.addr).toBe("phish@evil.example");
    expect(spoof.name).toBe("security@bank.example");
    expect(spoof.warn).toContain("security@bank.example");
    const fine = lib.mailSender({ from: '"GitHub" <noreply@github.example>', from_addr: "noreply@github.example", env_from: "bounce@mail.github.example" });
    expect(fine.warn).toBe("");
    expect(fine.name).toBe("GitHub");
    expect(fine.env).toBe("sent through bounce@mail.github.example");
    expect(lib.mailSender({ from: "noreply@github.example", from_addr: "noreply@github.example", env_from: "noreply@github.example" })).toMatchObject({ name: "", warn: "", env: "" });
    // the same address in the name is not a spoof
    expect(lib.mailSender({ from: '"a@b.example" <a@b.example>', from_addr: "a@b.example", env_from: "" }).warn).toBe("");
    // bidi in the name does not hide the address
    expect(lib.mailSender({ from: '"x\u202e@evil.example" <a@b.example>', from_addr: "a@b.example", env_from: "" }).name).toBe("x@evil.example");
    expect(lib.mailSender({ from: "", from_addr: "", env_from: "" }).addr).toBe("(no address)");
  });
  test("sizes and ages", () => {
    expect(lib.mailBytes(0)).toBe("0 B");
    expect(lib.mailBytes(1536)).toBe("1.5 KiB");
    expect(lib.mailBytes(5 * 1048576)).toBe("5.0 MiB");
    const now = 1_000_000_000_000;
    expect(lib.mailAgo(now - 10_000, now)).toBe("now");
    expect(lib.mailAgo(now - 5 * 60_000, now)).toBe("5m ago");
    expect(lib.mailAgo(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(lib.mailAgo(now - 3 * 86_400_000, now)).toBe("3d ago");
    expect(lib.mailAgo(0, now)).toBe("-");
  });
});
