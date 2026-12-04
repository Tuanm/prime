// Reading mail: header blocks, RFC 2047, the Cloudflare verdicts, and bodies (multipart, encodings, HTML, bombs).
import { describe, expect, test } from "bun:test";
import {
  cloudflareAuth,
  decodeEncodedWords,
  decodeQuotedPrintable,
  firstAddress,
  htmlToText,
  parseBody,
  parseHeaders,
  summarizeHeaders,
} from "../src/mail-mime";

const enc = (s: string) => new TextEncoder().encode(s);
const crlf = (s: string) => s.replace(/\n/g, "\r\n");
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

describe("parseHeaders", () => {
  test("unfolds continuation lines and stops at the blank line", () => {
    const { fields, bodyStart } = parseHeaders("Subject: one\r\n two\r\n\tthree\r\nFrom: a@example.com\r\n\r\nbody");
    expect(fields).toEqual([
      { name: "subject", value: "one two three" },
      { name: "from", value: "a@example.com" },
    ]);
    expect("Subject: one\r\n two\r\n\tthree\r\nFrom: a@example.com\r\n\r\nbody".slice(bodyStart)).toBe("body");
  });
  test("bare LF line ends, junk lines and no blank line", () => {
    const { fields } = parseHeaders("A: 1\nnot a header\nB: 2");
    expect(fields.map((f) => f.name)).toEqual(["a", "b"]);
  });
  test("a field name with a space is not a field", () => {
    expect(parseHeaders("Bad Name: x\r\nGood: y\r\n").fields).toEqual([{ name: "good", value: "y" }]);
  });
  test("the number of fields is bounded", () => {
    const many = Array.from({ length: 1000 }, (_, i) => `X-${i}: v`).join("\r\n");
    expect(parseHeaders(many, 50).fields.length).toBe(50);
  });
});

describe("decodeEncodedWords", () => {
  test("B and Q in UTF-8", () => {
    expect(decodeEncodedWords("=?UTF-8?B?SGVsbG8gd29ybGQ=?=")).toBe("Hello world");
    expect(decodeEncodedWords("=?utf-8?Q?caf=C3=A9_au_lait?=")).toBe("café au lait");
  });
  test("ISO-8859-1", () => {
    expect(decodeEncodedWords("=?ISO-8859-1?Q?caf=E9?=")).toBe("café");
    expect(decodeEncodedWords("=?iso-8859-1?B?Y2Fm6Q==?=")).toBe("café");
  });
  test("adjacent encoded words join without the space between them", () => {
    expect(decodeEncodedWords("=?UTF-8?Q?a?= =?UTF-8?Q?b?=")).toBe("ab");
    expect(decodeEncodedWords("=?UTF-8?Q?a?= plain =?UTF-8?Q?b?=")).toBe("a plain b");
  });
  test("an unknown charset is read as UTF-8, and a malformed word is left alone", () => {
    expect(decodeEncodedWords("=?x-unknown?Q?ok?=")).toBe("ok");
    expect(decodeEncodedWords("=?UTF-8?Z?abc?=")).toBe("=?UTF-8?Z?abc?=");
    expect(decodeEncodedWords("=?UTF-8?B?!!!?=")).toBe("");
    expect(decodeEncodedWords("no words here")).toBe("no words here");
  });
  test("a language tag on the charset", () => {
    expect(decodeEncodedWords("=?UTF-8*en?Q?hi?=")).toBe("hi");
  });
});

describe("quoted-printable", () => {
  test("a crafted body of stray = signs is decoded in linear time", () => {
    const started = Date.now();
    const out = decodeQuotedPrintable("=x".repeat(2_000_000));
    expect(out.length).toBe(4_000_000);
    expect(Date.now() - started).toBeLessThan(1500);
  });
  test("an escape cut off by the end of the input", () => {
    expect(new TextDecoder().decode(decodeQuotedPrintable("a=4"))).toBe("a=4");
    expect(new TextDecoder().decode(decodeQuotedPrintable("a="))).toBe("a=");
  });
  test("lower-case hex and a soft break with trailing blanks", () => {
    expect(new TextDecoder().decode(decodeQuotedPrintable("caf=c3=a9 =  \r\nok"))).toBe("café ok");
  });
  test("escapes and soft line breaks", () => {
    expect(new TextDecoder().decode(decodeQuotedPrintable("a=3Db =\r\nc=\nd"))).toBe("a=b cd");
  });
  test("a stray = is kept", () => {
    expect(new TextDecoder().decode(decodeQuotedPrintable("100% = ok"))).toBe("100% = ok");
  });
});

describe("firstAddress", () => {
  test("from a display form, a bare address and junk", () => {
    expect(firstAddress('"GitHub" <No-Reply@GitHub.com>')).toBe("no-reply@github.com");
    expect(firstAddress("user@example.com")).toBe("user@example.com");
    expect(firstAddress("nobody")).toBe("");
    expect(firstAddress("a <b@x.org>, c <d@y.org>")).toBe("b@x.org");
  });
});

describe("cloudflareAuth", () => {
  const fields = (raw: string) => parseHeaders(raw + "\r\n\r\n").fields;
  test("the verdicts of the first field, when it is Cloudflare's", () => {
    const f = fields("Authentication-Results: mx.cloudflare.net; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=a@example.com; dmarc=fail header.from=example.com");
    expect(cloudflareAuth(f)).toBe("spf=pass dkim=pass dmarc=fail");
  });
  test("a field below Cloudflare's that claims to be Cloudflare's makes the verdict unknown, not the forger's", () => {
    // the sender wrote the second one: which of the two is Cloudflare's cannot be told from the message alone, so neither is believed
    const f = fields("Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none\r\nAuthentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass");
    expect(cloudflareAuth(f)).toBe("");
  });
  test("a forger's field ABOVE Cloudflare's is never taken for it", () => {
    const f = fields("Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass\r\nAuthentication-Results: mx.cloudflare.net; spf=fail; dmarc=fail");
    expect(cloudflareAuth(f)).toBe("");
    // and a forger's field of another name above the real one is the topmost, so nothing is believed either
    const g = fields("Authentication-Results: mail.evil.example; dmarc=pass\r\nAuthentication-Results: mx.cloudflare.net; dmarc=fail");
    expect(cloudflareAuth(g)).toBe("");
  });
  test("a sender's field of another server below Cloudflare's does not change the verdict", () => {
    const f = fields("Authentication-Results: mx.cloudflare.net; spf=fail; dmarc=fail\r\nAuthentication-Results: mail.evil.example; spf=pass; dmarc=pass");
    expect(cloudflareAuth(f)).toBe("spf=fail dmarc=fail");
  });
  test("a first field that is not Cloudflare's gives nothing, even if a later one claims to be", () => {
    const f = fields("Authentication-Results: evil.example; spf=pass; dkim=pass; dmarc=pass\r\nAuthentication-Results: mx.cloudflare.net; spf=pass");
    expect(cloudflareAuth(f)).toBe("");
  });
  test("a method name inside a quoted value or a comment is not a verdict", () => {
    const f = fields('Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom="x; dmarc=pass"@example.org; dkim=none header.i="@a; dkim=pass"');
    expect(cloudflareAuth(f)).toBe("spf=fail dkim=none");
    expect(cloudflareAuth(fields("Authentication-Results: mx.cloudflare.net; dmarc=fail reason=\"dmarc=pass\""))).toBe("dmarc=fail");
  });
  test("a method that is only part of another word, or has no clause of its own, is not read", () => {
    expect(cloudflareAuth(fields("Authentication-Results: mx.cloudflare.net; x-dmarc=pass; notspf=pass; spf=softfail"))).toBe("spf=softfail");
    expect(cloudflareAuth(fields("Authentication-Results: mx.cloudflare.net; dmarc = pass header.from=example.org"))).toBe("dmarc=pass");
  });
  test("the first result of a method counts (a second DKIM signature does not override it)", () => {
    expect(cloudflareAuth(fields("Authentication-Results: mx.cloudflare.net; dkim=fail header.d=a.example; dkim=pass header.d=b.example"))).toBe("dkim=fail");
  });
  test("the version after the server id is allowed", () => {
    expect(cloudflareAuth(fields("Authentication-Results: mx.cloudflare.net 1; spf=pass"))).toBe("spf=pass");
  });
  test("comments are not read as results", () => {
    const f = fields("Authentication-Results: mx.cloudflare.net; spf=fail (dkim=pass in a comment)");
    expect(cloudflareAuth(f)).toBe("spf=fail");
  });
  test("none at all", () => {
    expect(cloudflareAuth(fields("Subject: x"))).toBe("");
  });
});

describe("summarizeHeaders", () => {
  test("what a list shows", () => {
    const head = enc(
      crlf(`Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass
From: =?UTF-8?B?R2l0SHVi?= <Noreply@Example.com>
Subject: =?UTF-8?Q?Your_code_is_123456?=
Date: Tue, 1 Dec 2026 10:00:00 +0000
Message-ID: <abc@example.com>
In-Reply-To: <prev@example.com>

body`),
    );
    expect(summarizeHeaders(head)).toEqual({
      hdrFrom: "GitHub <Noreply@Example.com>",
      fromAddr: "noreply@example.com",
      subject: "Your code is 123456",
      date: "Tue, 1 Dec 2026 10:00:00 +0000",
      messageId: "<abc@example.com>",
      inReplyTo: "<prev@example.com>",
      auth: "spf=pass dkim=pass dmarc=pass",
    });
  });
  test("a subject cannot carry a line break or control characters", () => {
    const s = summarizeHeaders(enc("Subject: =?UTF-8?Q?a=0D=0AX-Evil:_1=1B[31m?=\r\n\r\n"));
    expect(s.subject).not.toMatch(/[\r\n\x1b]/);
  });
  test("UTF-8 in a raw header (SMTPUTF8) is read as UTF-8", () => {
    expect(summarizeHeaders(enc("Subject: café\r\n\r\n")).subject).toBe("café");
  });
  test("long fields are cut", () => {
    expect(summarizeHeaders(enc("Subject: " + "x".repeat(5000) + "\r\n\r\n")).subject.length).toBe(998);
  });
  test("an empty or headerless message", () => {
    expect(summarizeHeaders(new Uint8Array(0)).subject).toBe("");
    expect(summarizeHeaders(enc("just text")).fromAddr).toBe("");
  });
});

describe("htmlToText", () => {
  test("tags go, block tags break lines, entities decode", () => {
    expect(htmlToText("<p>Hello&nbsp;<b>world</b> &amp; &lt;you&gt;</p><p>Next&#33;</p>")).toBe("Hello world & <you>\n\nNext!");
  });
  test("script, style, head and comments are dropped", () => {
    const t = htmlToText("<head><title>T</title></head><style>a{}</style><script>alert(1)</script><!-- c -->text<br>more");
    expect(t).toBe("text\nmore");
  });
  test("an unclosed tag or comment does not hang or throw", () => {
    expect(htmlToText("a < b <b")).toBe("a < b <b");
    expect(htmlToText("x<!-- never closed")).toBe("x");
    expect(htmlToText("<script>never closed")).toBe("");
  });
  test("numeric entities are bounded to real characters", () => {
    expect(htmlToText("&#x41;&#66;&#0;&#xD800;&#9999999;")).toBe("AB");
  });
  test("a long run of < is linear", () => {
    const started = Date.now();
    htmlToText("<".repeat(200_000));
    htmlToText("<a ".repeat(100_000));
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("parseBody", () => {
  test("a plain message", () => {
    const r = parseBody(enc(crlf("Content-Type: text/plain; charset=utf-8\n\nhello\nworld\n")));
    expect(r.text).toBe("hello\nworld\n");
    expect(r.attachments).toEqual([]);
    expect(r.truncated).toBe(false);
  });
  test("no content-type is plain text", () => {
    expect(parseBody(enc("Subject: x\r\n\r\nhi")).text).toBe("hi");
  });
  test("quoted-printable and base64 bodies in their charsets", () => {
    expect(parseBody(enc(crlf("Content-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: quoted-printable\n\ncaf=E9 =\nok"))).text).toBe("café ok");
    expect(parseBody(enc(crlf(`Content-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: base64\n\n${b64("héllo wörld")}\n`))).text.trim()).toBe("héllo wörld");
  });
  test("multipart/alternative prefers the plain part and ignores the HTML", () => {
    const msg = crlf(`Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/plain

plain version
--b1
Content-Type: text/html

<p>html version</p>
--b1--
`);
    const r = parseBody(enc(msg));
    expect(r.text).toBe("plain version");
    expect(r.html_stripped).toBeUndefined();
  });
  test("HTML only: stripped, and it says so", () => {
    const r = parseBody(enc(crlf("Content-Type: text/html\n\n<h1>Code</h1><p>123456</p>")));
    expect(r.text).toBe("Code\n\n123456");
    expect(r.html_stripped).toBe(true);
  });
  test("nested multipart with an attachment", () => {
    const msg = crlf(`Content-Type: multipart/mixed; boundary=outer

--outer
Content-Type: multipart/alternative; boundary=inner

--inner
Content-Type: text/plain

the text
--inner--
--outer
Content-Type: application/pdf; name="report.pdf"
Content-Disposition: attachment; filename="report.pdf"
Content-Transfer-Encoding: base64

${b64("0123456789")}
--outer--
`);
    const r = parseBody(enc(msg));
    expect(r.text).toBe("the text");
    expect(r.attachments).toEqual([{ name: "report.pdf", type: "application/pdf", size: 10 }]);
  });
  test("attachment names: RFC 2231 and RFC 2047, and nothing that breaks a line", () => {
    const msg = crlf(`Content-Type: multipart/mixed; boundary=b

--b
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=utf-8''na%C3%AFve.bin

x
--b
Content-Type: application/octet-stream; name="=?UTF-8?Q?caf=C3=A9.txt?="

y
--b--
`);
    const r = parseBody(enc(msg));
    expect(r.attachments.map((a) => a.name)).toEqual(["naïve.bin", "café.txt"]);
  });
  test("a text/csv part is listed, not read as the message", () => {
    const msg = crlf(`Content-Type: multipart/mixed; boundary=b

--b
Content-Type: text/plain

hello
--b
Content-Type: text/csv; name=a.csv

1,2,3
--b--
`);
    const r = parseBody(enc(msg));
    expect(r.text).toBe("hello");
    expect(r.attachments).toEqual([{ name: "a.csv", type: "text/csv", size: 5 }]);
  });
  test("a fake boundary inside a body does not split it", () => {
    const msg = crlf(`Content-Type: multipart/mixed; boundary=b

--b
Content-Type: text/plain

line --b not at the start
--b--
`);
    expect(parseBody(enc(msg)).text).toBe("line --b not at the start");
  });
  test("a missing closing delimiter still yields the last part", () => {
    expect(parseBody(enc(crlf("Content-Type: multipart/mixed; boundary=b\n\n--b\nContent-Type: text/plain\n\nlast part\n"))).text.trim()).toBe("last part");
  });
  test("a missing boundary parameter gives nothing and does not throw", () => {
    expect(parseBody(enc("Content-Type: multipart/mixed\r\n\r\nstuff")).text).toBe("");
  });
  test("depth beyond 8 is cut off and flagged", () => {
    let msg = "text-at-the-bottom";
    for (let i = 12; i >= 0; i--) {
      msg = `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n${msg}\r\n--b${i}--\r\n`;
    }
    const r = parseBody(enc(msg));
    expect(r.truncated).toBe(true);
    expect(r.text).toBe("");
  });
  test("ten thousand parts are bounded", () => {
    let msg = "Content-Type: multipart/mixed; boundary=b\r\n\r\n";
    for (let i = 0; i < 10_000; i++) msg += "--b\r\nContent-Type: text/plain\r\n\r\npart " + i + "\r\n";
    msg += "--b--\r\n";
    const started = Date.now();
    const r = parseBody(enc(msg));
    expect(r.truncated).toBe(true);
    expect(r.text.split("part ").length - 1).toBeLessThanOrEqual(100);
    expect(Date.now() - started).toBeLessThan(2000);
  });
  test("text is cut at the budget and flagged", () => {
    const r = parseBody(enc("Content-Type: text/plain\r\n\r\n" + "a".repeat(5000)), { maxText: 100, maxDepth: 8, maxParts: 100 });
    expect(r.text.length).toBe(100);
    expect(r.truncated).toBe(true);
  });
  test("a message the caller already had to cut says so", () => {
    expect(parseBody(enc("\r\nhi"), { maxText: 100, maxDepth: 8, maxParts: 100, inputTruncated: true }).truncated).toBe(true);
  });
  test("garbage never throws", () => {
    const bytes = new Uint8Array(5000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
    expect(() => parseBody(bytes)).not.toThrow();
    expect(() => parseBody(new Uint8Array(0))).not.toThrow();
    expect(() => parseBody(enc("Content-Type: multipart/mixed; boundary=\r\n\r\n------"))).not.toThrow();
  });
  test("NUL is dropped and CRLF becomes LF", () => {
    expect(parseBody(enc("Content-Type: text/plain\r\n\r\na\u0000b\r\nc")).text).toBe("ab\nc");
  });
});
