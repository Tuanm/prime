// POST /api/mail/send: what a device may send, from where, how much, and what happens when Cloudflare says no.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DOMAIN, makeWorld, installWorld, restoreWorld } from "./mail-world";
import { mapSendError, validateSend } from "../src/mail-send";
import { mailLimits, type Env } from "../src/config";
import { rfc822 } from "./mail-fakes";

const send = (w: Awaited<ReturnType<typeof makeWorld>>, as: { deviceId: string; token: string }, body: unknown) => w.api("POST", "/api/mail/send", { as, body });
const ok = { to: ["friend@example.org"], subject: "Hello", text: "Hi there" };

async function world(vars: Record<string, string | undefined> = {}) {
  const w = await makeWorld(vars);
  const a = await w.register("acme-a");
  const alias = await w.aliasOf(a);
  return { w, a, alias };
}

let logs: string[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logs = [];
  spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.join(" ")));
});
afterEach(() => spy.mockRestore());

beforeAll(installWorld);
afterAll(restoreWorld);

describe("a send", () => {
  test("goes from the device's own address and nowhere else, with no display name", async () => {
    const { w, a, alias } = await world();
    const res = await send(w, a, { ...ok, from: "boss@example.org", sender: "x@example.org", headers: { "X-Evil": "1" }, reply_to: "x@y.org" });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ id: 1, message_id: "<cf-1@example.invalid>", from: `${alias}@${DOMAIN}` });
    expect(w.sent).toEqual([{ from: `${alias}@${DOMAIN}`, to: ["friend@example.org"], subject: "Hello", text: "Hi there" }]);
    // nothing of the device's id anywhere in what goes out
    expect(JSON.stringify(w.sent)).not.toContain("acme-a");
  });
  test("with a tag, from alias+tag", async () => {
    const { w, a, alias } = await world();
    const res = await send(w, a, { ...ok, tag: "loop" });
    expect(res.json.from).toBe(`${alias}+loop@${DOMAIN}`);
    expect(w.sent[0]!.from).toBe(`${alias}+loop@${DOMAIN}`);
  });
  test("cc goes through, and a recipient on both lines is sent to once", async () => {
    const { w, a } = await world();
    await send(w, a, { to: ["A@example.org", "b@example.org", "a@example.org"], cc: ["b@example.org", "c@example.org"], subject: "s", text: "t" });
    expect(w.sent[0]!.to).toEqual(["a@example.org", "b@example.org"]);
    expect(w.sent[0]!.cc).toEqual(["c@example.org"]);
  });
  test("refuses an oversized recipient list before validating every element", async () => {
    const { w, a } = await world();
    const many = Array.from({ length: 2000 }, (_, i) => "u" + i + "@example.org");
    const res = await send(w, a, { to: many, subject: "s", text: "t" });
    expect(res.status).toBe(400);
    expect(res.json).toMatchObject({ error: "too-many-recipients" });
  });
  test("is kept as metadata in the sent list, with no body", async () => {
    const { w, a, alias } = await world();
    await send(w, a, { ...ok, tag: "x" });
    const out = await w.api("GET", "/api/mail/messages?dir=out", { as: a });
    expect(out.json.messages).toEqual([
      expect.objectContaining({ id: 1, dir: "out", to: "friend@example.org", subject: "Hello", message_id: "<cf-1@example.invalid>", tag: "x", env_from: `${alias}+x@${DOMAIN}`, seen: true, size: 8 }),
    ]);
    expect(w.bucket.puts).toEqual([]);
    // and it is not in the inbox
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toEqual([]);
  });
  test("the log has the alias, a count and the message id: no address, subject or text", async () => {
    const { w, a, alias } = await world();
    await send(w, a, { to: ["secret-person@example.org"], subject: "Very private subject", text: "very private text" });
    const line = logs.filter((l) => l.startsWith("mail sent")).join("\n");
    expect(line).toContain(alias);
    expect(line).toContain("<cf-1@example.invalid>");
    expect(logs.join("\n")).not.toMatch(/secret-person|private subject|private text|acme-a/);
  });
  test("a reply carries In-Reply-To and References from the device's own message", async () => {
    const { w, a, alias } = await world();
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "Question", "Message-ID": "<q1@example.org>" }, "?"));
    const res = await send(w, a, { ...ok, reply_to_id: 1 });
    expect(res.status).toBe(200);
    expect(w.sent[0]!.headers).toEqual({ "In-Reply-To": "<q1@example.org>", References: "<q1@example.org>" });
    expect((await w.api("GET", "/api/mail/messages?dir=out", { as: a })).json.messages[0].message_id).toBe("<cf-1@example.invalid>");
  });
  test("a reply to a message with a Message-ID that is not safe to echo sends no thread headers", async () => {
    const { w, a, alias } = await world();
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "Q", "Message-ID": "<a b>" }, "?"));
    await send(w, a, { ...ok, reply_to_id: 1 });
    expect(w.sent[0]!.headers).toBeUndefined();
  });
  test("a reply to a message that is not in the device's own box is 404 and sends nothing", async () => {
    const { w, a } = await world();
    const b = await w.register("acme-b");
    await w.deliver(`${await w.aliasOf(b)}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "Q", "Message-ID": "<qb@example.org>" }, "?"));
    const res = await send(w, a, { ...ok, reply_to_id: 1 });
    expect(res.status).toBe(404);
    expect(w.sent).toEqual([]);
  });
});

describe("refusals before anything is counted", () => {
  const bad: [string, unknown, string][] = [
    ["not an object", [1], "invalid-request"],
    ["no recipient", { subject: "s", text: "t" }, "no-recipient"],
    ["empty to", { to: [], subject: "s", text: "t" }, "no-recipient"],
    ["to is a string", { to: "a@example.org", subject: "s", text: "t" }, "invalid-recipient"],
    ["a recipient with a display name", { to: ["Name <a@example.org>"], subject: "s", text: "t" }, "invalid-recipient"],
    ["a recipient that injects a header", { to: ["a@example.org\r\nBcc: z@example.org"], subject: "s", text: "t" }, "invalid-recipient"],
    ["a comma list in one recipient", { to: ["a@example.org,b@example.org"], subject: "s", text: "t" }, "invalid-recipient"],
    ["too many recipients", { to: ["1@example.org", "2@example.org", "3@example.org"], cc: ["4@example.org", "5@example.org", "6@example.org"], subject: "s", text: "t" }, "too-many-recipients"],
    ["a subject with a line break", { ...ok, subject: "a\r\nBcc: z@example.org" }, "invalid-subject"],
    ["a subject with a control character", { ...ok, subject: "a\u001b[31m" }, "invalid-subject"],
    ["a subject with U+2028", { ...ok, subject: "a\u2028b" }, "invalid-subject"],
    ["an empty subject", { ...ok, subject: "  " }, "invalid-subject"],
    ["a long subject", { ...ok, subject: "x".repeat(201) }, "invalid-subject"],
    ["no text", { to: ok.to, subject: "s" }, "invalid-body"],
    ["an empty text", { ...ok, text: "" }, "invalid-body"],
    ["a NUL in the text", { ...ok, text: "a\u0000b" }, "invalid-body"],
    ["an html text field of the wrong type", { ...ok, text: { html: "<b>" } }, "invalid-body"],
    ["a text over the limit", { ...ok, text: "é".repeat(70_000) }, "body-too-large"],
    ["a bad tag", { ...ok, tag: "Has Space" }, "invalid-tag"],
    ["an uppercase tag", { ...ok, tag: "CI" }, "invalid-tag"],
    ["a long tag", { ...ok, tag: "a".repeat(54) }, "invalid-tag"],
    ["a reply id that is not a number", { ...ok, reply_to_id: "1" }, "invalid-reply"],
    ["a reply id of 0", { ...ok, reply_to_id: 0 }, "invalid-reply"],
  ];
  for (const [name, body, code] of bad) {
    test(name, async () => {
      const { w, a } = await world();
      const res = await send(w, a, body);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe(code);
      expect(w.sent).toEqual([]);
      // nothing was taken from the allowance
      expect((await w.api("GET", "/api/mail", { as: a })).json.send).toEqual({ enabled: true, left_hour: 10, left_day: 30 });
    });
  }
  test("not JSON, and not UTF-8", async () => {
    const { w, a } = await world();
    expect((await w.api("POST", "/api/mail/send", { as: a, rawBody: "{nope" })).json.error).toBe("invalid-json");
    expect((await w.api("POST", "/api/mail/send", { as: a, rawBody: "" })).json.error).toBe("invalid-json");
  });
  test("a body past the limit is 413 and is not parsed", async () => {
    const { w, a } = await world();
    const res = await w.api("POST", "/api/mail/send", { as: a, rawBody: JSON.stringify({ ...ok, text: "x".repeat(200_000) }) });
    expect(res.status).toBe(413);
    expect(w.sent).toEqual([]);
  });
  test("a body that is not declared as JSON is 415 and counts for nothing: a cross-site form cannot post application/json", async () => {
    const { w, a } = await world();
    for (const type of ["text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx"]) {
      expect((await w.api("POST", "/api/mail/send", { as: a, rawBody: JSON.stringify(ok), contentType: type })).status).toBe(415);
    }
    const plain = await w.api("POST", "/api/mail/send", { as: a, rawBody: JSON.stringify({ ...ok, p: "=" }), contentType: "text/plain" });
    expect(plain.status).toBe(415);
    expect(plain.json.error).toBe("unsupported-media-type");
    const none = await w.api("POST", "/api/mail/send", { as: a, rawBody: JSON.stringify(ok), contentType: "" });
    expect(none.status).toBe(415);
    expect(w.sent).toEqual([]);
    expect((await w.api("GET", "/api/mail", { as: a })).json.send.left_hour).toBe(10);
    // with the right type, and a charset, it goes
    expect((await w.api("POST", "/api/mail/send", { as: a, rawBody: JSON.stringify(ok), contentType: "Application/JSON; charset=utf-8" })).status).toBe(200);
  });
  test("only POST", async () => {
    const { w, a } = await world();
    expect((await w.api("GET", "/api/mail/send", { as: a })).status).toBe(405);
  });
});

describe("limits", () => {
  test("per hour, counted per recipient: the next one is 429 with a retry time", async () => {
    const { w, a } = await world({ MAIL_SEND_PER_HOUR: "3" });
    expect((await send(w, a, { ...ok, to: ["1@example.org", "2@example.org"] })).status).toBe(200);
    expect((await send(w, a, ok)).status).toBe(200);
    const limited = await send(w, a, ok);
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe("send-limit-hour");
    expect(limited.json.retry_after).toBeGreaterThan(0);
    expect(limited.headers.get("retry-after")).toBe(String(limited.json.retry_after));
    expect(w.sent).toHaveLength(2);
    // and the device sees it
    expect((await w.api("GET", "/api/mail", { as: a })).json.send).toMatchObject({ left_hour: 0 });
  });
  test("a message with more recipients than are left is refused whole", async () => {
    const { w, a } = await world({ MAIL_SEND_PER_HOUR: "2" });
    expect((await send(w, a, { to: ["1@example.org"], cc: ["2@example.org", "3@example.org"], subject: "s", text: "t" })).status).toBe(429);
    expect(w.sent).toEqual([]);
    expect((await send(w, a, { to: ["1@example.org", "2@example.org"], subject: "s", text: "t" })).status).toBe(200);
  });
  test("per day", async () => {
    const { w, a } = await world({ MAIL_SEND_PER_HOUR: "0", MAIL_SEND_PER_DAY: "2" });
    await send(w, a, ok);
    await send(w, a, ok);
    const res = await send(w, a, ok);
    expect(res.status).toBe(429);
    expect(res.json.error).toBe("send-limit-day");
  });
  test("across all devices", async () => {
    const { w, a } = await world({ MAIL_SEND_GLOBAL_PER_DAY: "2" });
    const b = await w.register("acme-b");
    expect((await send(w, a, ok)).status).toBe(200);
    expect((await send(w, b, ok)).status).toBe(200);
    const res = await send(w, a, ok);
    expect(res.status).toBe(429);
    expect(res.json.error).toBe("send-limit-global");
    expect(w.sent).toHaveLength(2);
    // the device's own allowance was given back when the account's said no
    expect((await w.api("GET", "/api/mail", { as: a })).json.send.left_hour).toBe(9);
  });
  test("each device has its own allowance", async () => {
    const { w, a } = await world({ MAIL_SEND_PER_HOUR: "1" });
    const b = await w.register("acme-b");
    expect((await send(w, a, ok)).status).toBe(200);
    expect((await send(w, a, ok)).status).toBe(429);
    expect((await send(w, b, ok)).status).toBe(200);
  });
  test("MAIL_SEND off: 503, and nothing is counted", async () => {
    const { w, a } = await world({ MAIL_SEND: "off" });
    const res = await send(w, a, ok);
    expect(res.status).toBe(503);
    expect(res.json.error).toBe("mail-send-off");
    expect(w.sent).toEqual([]);
    // reading still works
    expect((await w.api("GET", "/api/mail/messages", { as: a })).status).toBe(200);
  });
  test("no send_email binding: 503 not ready", async () => {
    const { w, a } = await world({ MAIL_OUT: undefined });
    const res = await send(w, a, ok);
    expect(res.status).toBe(503);
    expect(res.json.error).toBe("mail-send-not-ready");
  });
});

describe("what Cloudflare says", () => {
  const fail = (code: string) => Object.assign(new Error("cf says " + code), { code });
  const left = async (w: Awaited<ReturnType<typeof makeWorld>>, a: { deviceId: string; token: string }) => (await w.api("GET", "/api/mail", { as: a })).json.send.left_hour as number;

  test("a rate limit is 429 with a retry time, and counts as an attempt", async () => {
    const { w, a } = await world();
    w.outcome.error = fail("E_RATE_LIMIT_EXCEEDED");
    const res = await send(w, a, ok);
    expect(res.status).toBe(429);
    expect(res.json.error).toBe("rate-limited");
    expect(res.json.retry_after).toBeGreaterThan(0);
    expect(await left(w, a)).toBe(9);
  });
  test("a daily limit is 429", async () => {
    const { w, a } = await world();
    w.outcome.error = fail("E_DAILY_LIMIT_EXCEEDED");
    expect((await send(w, a, ok)).status).toBe(429);
  });
  test("a suppressed recipient is 422, and the allowance is given back", async () => {
    const { w, a } = await world();
    w.outcome.error = fail("E_RECIPIENT_SUPPRESSED");
    const res = await send(w, a, ok);
    expect(res.status).toBe(422);
    expect(res.json.error).toBe("recipient-suppressed");
    expect(await left(w, a)).toBe(10);
  });
  test("a domain that is not onboarded is 503 not-ready, and the allowance is given back", async () => {
    const { w, a } = await world({ MAIL_SEND_GLOBAL_PER_DAY: "5" });
    for (const code of ["E_SENDER_DOMAIN_NOT_AVAILABLE", "E_EMAIL_SENDING_NOT_READY"]) {
      w.outcome.error = fail(code);
      const res = await send(w, a, ok);
      expect(res.status).toBe(503);
      expect(res.json.error).toBe("mail-send-not-ready");
    }
    expect(await left(w, a)).toBe(10);
    // the account's allowance too
    w.outcome.error = undefined;
    for (let i = 0; i < 5; i++) expect((await send(w, a, ok)).status).toBe(200);
  });
  test("a suspended account is 503", async () => {
    const { w, a } = await world();
    w.outcome.error = fail("E_ACCOUNT_SUSPENDED");
    const res = await send(w, a, ok);
    expect(res.status).toBe(503);
    expect(res.json.error).toBe("mail-send-suspended");
    expect(await left(w, a)).toBe(10);
  });
  test("anything else is 502, counts as an attempt, and leaves no sent row", async () => {
    const { w, a } = await world();
    w.outcome.error = new Error("boom: secret-person@example.org");
    const res = await send(w, a, ok);
    expect(res.status).toBe(502);
    expect(res.json.error).toBe("mail-send-failed");
    expect(JSON.stringify(res.json)).not.toContain("boom");
    expect(await left(w, a)).toBe(9);
    expect((await w.api("GET", "/api/mail/messages?dir=out", { as: a })).json.messages).toEqual([]);
    expect(logs.join("\n")).not.toContain("secret-person");
  });
  test("mapSendError", () => {
    expect(mapSendError({ code: "E_RECIPIENT_SUPPRESSED" })).toMatchObject({ status: 422, refund: true });
    expect(mapSendError({ code: "E_RATE_LIMIT_EXCEEDED" })).toMatchObject({ status: 429, refund: false });
    expect(mapSendError(null)).toMatchObject({ status: 502, refund: false });
    expect(mapSendError("x")).toMatchObject({ status: 502 });
  });
});

describe("validateSend", () => {
  const limits = mailLimits({} as Env);
  test("a valid request in its normal form", () => {
    expect(validateSend({ to: ["A@Example.org"], subject: "s", text: "t", tag: "x", reply_to_id: 4 }, limits)).toEqual({
      to: ["a@example.org"],
      cc: [],
      subject: "s",
      text: "t",
      tag: "x",
      replyId: 4,
    });
  });
  test("the recipient limit is the configured one", () => {
    const five = ["1", "2", "3", "4", "5"].map((n) => n + "@example.org");
    expect("error" in validateSend({ to: five, subject: "s", text: "t" }, limits)).toBe(false);
    expect(validateSend({ to: [...five, "6@example.org"], subject: "s", text: "t" }, limits)).toMatchObject({ error: "too-many-recipients" });
    expect("error" in validateSend({ to: [...five, "6@example.org"], subject: "s", text: "t" }, { ...limits, sendMaxRecipients: 6 })).toBe(false);
  });
  test("text is measured in bytes, not characters", () => {
    expect(validateSend({ ...ok, text: "é".repeat(100) }, { ...limits, sendMaxBodyBytes: 150 })).toMatchObject({ error: "body-too-large" });
    expect("error" in validateSend({ ...ok, text: "é".repeat(100) }, { ...limits, sendMaxBodyBytes: 200 })).toBe(false);
  });
});
