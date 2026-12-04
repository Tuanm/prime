// End-to-end test for the mailbox (see src/mail-routes.ts and src/mail-do.ts).
//
// Boots local wrangler instances with small limits and a miniflare-simulated R2 bucket, Durable Object SQLite and send_email binding, so
// the whole path runs offline: inbound mail through miniflare's email endpoint (POST /cdn-cgi/local/email), the read API, isolation,
// quotas, retention by alarm, purge on removal, rename, sending, and the off switch. Nothing is sent anywhere: the local send_email
// binding only logs. MAIL_DOMAIN is the placeholder from wrangler.dev.toml.
//
//   bun test/mail.ts

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { port } from "./ports";

const ROOT = import.meta.dir + "/..";
const WRANGLER = ROOT + "/node_modules/.bin/wrangler";
const PORT = port(8831);
const PORT_OFF = port(8832);
const PORT_GC = port(8833);
const DOMAIN = "mail.example.com";

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, why = ""): void {
  if (condition) {
    pass++;
    console.log("PASS " + name);
  } else {
    fail++;
    failures.push(`${name}: ${why}`);
    console.log(`FAIL ${name}: ${why || "assertion failed"}`);
  }
}

const basic = (id: string, token = id) => ({ authorization: "Basic " + btoa(`${id}:${token}`) });

async function startWorker(p: number, vars: string[]): Promise<() => void> {
  rmSync(ROOT + `/.wrangler/state-${p}`, { recursive: true, force: true });
  const proc = spawn(
    "node",
    [WRANGLER, "dev", "--local", "-c", ROOT + "/wrangler.dev.toml", "--port", String(p), "--ip", "127.0.0.1", "--persist-to", ROOT + `/.wrangler/state-${p}`, ...vars.flatMap((v) => ["--var", v])],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const log: string[] = [];
  const keep = (chunk: Buffer) => {
    log.push(chunk.toString());
    while (log.length > 60) log.shift();
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  for (let i = 0; i < 1200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/admin/api/devices`);
      if (r.status < 500) return () => proc.kill();
    } catch {}
    await Bun.sleep(250);
  }
  proc.kill();
  throw new Error(`wrangler did not become ready on ${p}\n${log.join("").slice(-1200)}`);
}

let n = 0;
function message(subject: string, body = "hello", from = "sender@example.org", to = "x"): Uint8Array {
  n++;
  return new TextEncoder().encode(
    [
      `From: Sender <${from}>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <m${n}-${Date.now()}@example.org>`,
      "Date: Tue, 1 Dec 2026 10:00:00 +0000",
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
      "",
    ].join("\r\n"),
  );
}

async function main(B: string): Promise<void> {
  const json = async (path: string, init?: RequestInit) => {
    const r = await fetch(B + path, init);
    let body: any = {};
    try {
      body = await r.clone().json();
    } catch {}
    return { status: r.status, body, headers: r.headers, response: r };
  };
  const as = (id: string) => ({ headers: basic(id) });
  const admin = (method: string, path: string, body?: unknown) =>
    fetch(B + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  /** Mail in, the way Email Routing hands it to the Worker. */
  const deliver = async (to: string, bytes: Uint8Array, from = "sender@example.org") => {
    const r = await fetch(`${B}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST", body: bytes });
    const text = await r.text();
    // miniflare answers 200 when the handler took the message and 400 "Worker rejected email with the following reason: ..." when it refused.
    const reason = /^Worker rejected email with the following reason: (.*)$/s.exec(text)?.[1];
    return { status: r.status, outcome: r.status === 200 ? "ok" : reason !== undefined ? "reject" : "error", reason };
  };

  for (const id of ["demo", "other", "third"]) {
    const r = await admin("POST", "/admin/api/devices", { deviceId: id, token: id });
    if (!r.ok) throw new Error("could not register " + id);
  }

  // ---- auth ----
  check("no credentials -> 401", (await json("/api/mail")).status === 401);
  check("wrong password -> 401", (await json("/api/mail", { headers: basic("demo", "nope") })).status === 401);
  const anon = await fetch(B + "/api/devices/anonymous", { method: "POST" });
  const anonBody = (await anon.json().catch(() => ({}))) as { deviceId?: string; token?: string };
  check("an anonymous device could be made", Boolean(anonBody.deviceId && anonBody.token));
  check("an anonymous device has no mailbox: 401", (await json("/api/mail", { headers: basic(anonBody.deviceId ?? "", anonBody.token ?? "") })).status === 401);

  // ---- address ----
  const demo = await json("/api/mail", as("demo"));
  const other = await json("/api/mail", as("other"));
  check("GET /api/mail gives an address on the domain", demo.status === 200 && demo.body.address === `${demo.body.alias}@${DOMAIN}` && /^[a-z2-7]{10}$/.test(demo.body.alias), JSON.stringify(demo.body));
  check("another device has another address", other.body.alias !== demo.body.alias);
  check("the address is the same on the next call", (await json("/api/mail", as("demo"))).body.alias === demo.body.alias);
  check("the address does not contain the device id", !demo.body.address.includes("demo"));
  const addrDemo: string = demo.body.address;
  const addrOther: string = other.body.address;

  // ---- inbound ----
  const first = await deliver(addrDemo.replace("@", "+GitHub@"), message("Your code is 424242", "Code: 424242"), "Bounce@Example.org");
  check("a message to a known address is accepted", first.status === 200 && first.outcome === "ok", JSON.stringify(first));
  await deliver(addrDemo, message("Hello"));
  const list = await json("/api/mail/messages", as("demo"));
  check("two messages listed, newest first", list.body.messages?.length === 2 && list.body.messages[0].subject === "Hello" && list.body.messages[1].subject === "Your code is 424242", JSON.stringify(list.body));
  const msg1 = list.body.messages[1];
  check("tag, sender and envelope are recorded", msg1.tag === "github" && msg1.from_addr === "sender@example.org" && msg1.env_from === "bounce@example.org" && msg1.seen === false, JSON.stringify(msg1));
  check("max_id is the newest id", list.body.max_id === list.body.messages[0].id);
  check("filter by tag", (await json("/api/mail/messages?tag=github", as("demo"))).body.messages.length === 1);
  check("filter by subject", (await json("/api/mail/messages?subject=hello", as("demo"))).body.messages.length === 1);
  check("after the newest id: nothing", (await json(`/api/mail/messages?after=${list.body.max_id}`, as("demo"))).body.messages.length === 0);

  const view = await json(`/api/mail/messages/${msg1.id}?format=text`, as("demo"));
  check("the text view has the body", view.status === 200 && view.body.text.trim() === "Code: 424242" && view.body.truncated === false, JSON.stringify(view.body));
  check("viewing marks it read", (await json(`/api/mail/messages/${msg1.id}`, as("demo"))).body.seen === true);
  check("unseen filter", (await json("/api/mail/messages?unseen=1", as("demo"))).body.messages.length === 1);
  const raw = await fetch(`${B}/api/mail/messages/${msg1.id}/raw`, as("demo"));
  const rawText = await raw.text();
  check("raw is the message as received", raw.status === 200 && raw.headers.get("content-type") === "message/rfc822" && rawText.includes("Subject: Your code is 424242"), rawText.slice(0, 100));

  // ---- refusals ----
  const unknown = await deliver(`abcdefghij@${DOMAIN}`, message("nobody"));
  check("an unknown alias is refused", unknown.outcome === "reject", JSON.stringify(unknown));
  check("the reason is a permanent 5.1.1", (unknown.reason ?? "").includes("5.1.1"), String(unknown.reason));
  const foreign = await deliver(`${demo.body.alias}@other.example.net`, message("wrong domain"));
  check("another domain is refused", (foreign.reason ?? "").includes("5.1.2"), JSON.stringify(foreign));
  check("refused mail left nothing in the box", (await json("/api/mail/messages", as("demo"))).body.messages.length === 2);

  // ---- isolation ----
  await deliver(addrOther, message("for other"));
  const otherList = await json("/api/mail/messages", as("other"));
  check("another device sees only its own mail", otherList.body.messages.length === 1 && otherList.body.messages[0].subject === "for other");
  // ids are per box: find an id that exists only for `other`
  const otherId = otherList.body.messages[0].id;
  const demoIds = new Set((await json("/api/mail/messages", as("demo"))).body.messages.map((m: { id: number }) => m.id));
  if (!demoIds.has(otherId)) {
    check("an id of another box is 404", (await json(`/api/mail/messages/${otherId}`, as("demo"))).status === 404);
  } else {
    check("the same id in two boxes is two different messages", (await json(`/api/mail/messages/${otherId}`, as("demo"))).body.subject !== "for other");
  }
  check("deleting in one box leaves the other's", (await json("/api/mail/messages?all=1", { ...as("third"), method: "DELETE" })).body.deleted === 0 && (await json("/api/mail/messages", as("other"))).body.messages.length === 1);

  // ---- quotas ----
  for (let i = 0; i < 3; i++) await deliver(addrOther, message("fill " + i));
  const full = await deliver(addrOther, message("one too many"));
  check("a full box refuses new mail (552)", (full.reason ?? "").includes("5.2.2"), JSON.stringify(full));
  const cleared = await json("/api/mail/messages?all=1", { ...as("other"), method: "DELETE" });
  check("rm --all empties it", cleared.status === 200 && cleared.body.deleted === 3 + 1 && (await json("/api/mail", as("other"))).body.usage.count === 0, JSON.stringify(cleared.body));
  check("and mail is accepted again", (await deliver(addrOther, message("again"))).outcome === "ok");
  const big = await deliver(addrOther, message("big", "x".repeat(3000)));
  check("a message over the size limit is refused", (big.reason ?? "").includes("5.3.4"), JSON.stringify(big));

  // ---- delete ----
  const one = (await json("/api/mail/messages", as("demo"))).body.messages[0].id;
  check("delete one", (await json(`/api/mail/messages/${one}`, { ...as("demo"), method: "DELETE" })).body.ok === true);
  check("it is gone", (await json(`/api/mail/messages/${one}`, as("demo"))).status === 404);
  check("delete with nothing said is 400", (await json("/api/mail/messages", { ...as("demo"), method: "DELETE" })).status === 400);

  // ---- send ----
  const sendBody = { to: ["friend@example.net"], subject: "Hello", text: "Hi there", tag: "loop" };
  const sent = await json("/api/mail/send", { method: "POST", headers: { ...basic("demo"), "content-type": "application/json" }, body: JSON.stringify(sendBody) });
  check("send: from is the device's own tagged address, whatever is asked", sent.status === 200 && sent.body.from === `${demo.body.alias}+loop@${DOMAIN}`, JSON.stringify(sent.body));
  const forged = await json("/api/mail/send", { method: "POST", headers: { ...basic("demo"), "content-type": "application/json" }, body: JSON.stringify({ ...sendBody, from: "boss@example.net" }) });
  check("a from in the request is ignored", forged.status === 200 && forged.body.from === `${demo.body.alias}+loop@${DOMAIN}`);
  const third = await json("/api/mail/send", { method: "POST", headers: { ...basic("demo"), "content-type": "application/json" }, body: JSON.stringify(sendBody) });
  check("the third send in the hour is 429 with a retry time", third.status === 429 && Number(third.headers.get("retry-after")) > 0, JSON.stringify(third.body));
  const plain = await json("/api/mail/send", { method: "POST", headers: { ...basic("other"), "content-type": "text/plain" }, body: JSON.stringify(sendBody) });
  check("a send that is not declared as JSON is 415", plain.status === 415 && plain.body.error === "unsupported-media-type", JSON.stringify(plain.body));
  const crossSite = await json("/api/mail/send", { method: "POST", headers: { ...basic("other"), "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: JSON.stringify(sendBody) });
  check("a send started by a page of another site is 403", crossSite.status === 403 && crossSite.body.error === "cross-site", JSON.stringify(crossSite.body));
  const injected = await json("/api/mail/send", { method: "POST", headers: { ...basic("other"), "content-type": "application/json" }, body: JSON.stringify({ ...sendBody, subject: "a\r\nBcc: z@example.net" }) });
  check("a line break in the subject is refused", injected.status === 400);
  const sentList = await json("/api/mail/messages?dir=out", as("demo"));
  check("sent mail is listed, with no body kept", sentList.body.messages.length === 2 && sentList.body.messages[0].dir === "out");
  const info = await json("/api/mail", as("demo"));
  check("the send allowance shows what is left", info.body.send.enabled === true && info.body.send.left_hour === 0, JSON.stringify(info.body.send));

  // ---- rename keeps the mailbox, removal purges it and retires the address ----
  const renamed = await admin("POST", "/admin/api/devices", { deviceId: "demo-renamed", replaces: "demo" });
  check("a device can be renamed", renamed.ok, String(renamed.status));
  await Bun.sleep(2500);
  const after = await json("/api/mail", { headers: basic("demo-renamed", "demo") });
  check("the address follows the rename", after.status === 200 && after.body.alias === demo.body.alias, JSON.stringify(after.body));
  check("and so does the mail", (await json("/api/mail/messages", { headers: basic("demo-renamed", "demo") })).body.messages.length >= 1);
  await admin("DELETE", "/admin/api/devices/demo-renamed");
  await Bun.sleep(2500);
  const removed = await deliver(addrDemo, message("after removal"));
  check("mail to a removed device's address is refused", (removed.reason ?? "").includes("5.1.1"), JSON.stringify(removed));
  check("the removed device is locked out", (await json("/api/mail", { headers: basic("demo-renamed", "demo") })).status === 401);
  await admin("POST", "/admin/api/devices", { deviceId: "demo", token: "demo" });
  await Bun.sleep(2500);
  const reborn = await json("/api/mail", as("demo"));
  check("the same id registered again gets a different address", reborn.status === 200 && reborn.body.alias !== demo.body.alias, JSON.stringify(reborn.body));
  check("the new box is empty", (await json("/api/mail/messages", as("demo"))).body.messages.length === 0);
}

async function mainOff(B: string): Promise<void> {
  await fetch(B + "/admin/api/devices", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceId: "demo", token: "demo" }) });
  const r = await fetch(B + "/api/mail", { headers: basic("demo") });
  check("without MAIL_DOMAIN the API answers 503 mail-off", r.status === 503 && ((await r.json()) as { error?: string }).error === "mail-off");
  const inbound = await fetch(`${B}/cdn-cgi/local/email?from=a@example.org&to=abcdefghij@${DOMAIN}`, { method: "POST", body: message("x") });
  const text = await inbound.text();
  check("and inbound mail is refused", inbound.status === 400 && text.includes("5.7.1"), text.slice(0, 200));
}

async function mainGc(B: string): Promise<void> {
  await fetch(B + "/admin/api/devices", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceId: "demo", token: "demo" }) });
  const addr = ((await (await fetch(B + "/api/mail", { headers: basic("demo") })).json()) as { address: string }).address;
  const r = await fetch(`${B}/cdn-cgi/local/email?from=a@example.org&to=${encodeURIComponent(addr)}`, { method: "POST", body: message("short lived") });
  check("a message arrives", r.status === 200);
  const count = async () => ((await (await fetch(B + "/api/mail/messages", { headers: basic("demo") })).json()) as { messages: unknown[] }).messages.length;
  check("it is listed", (await count()) === 1);
  let gone = false;
  for (let i = 0; i < 60 && !gone; i++) {
    await Bun.sleep(1000);
    gone = (await count()) === 0;
  }
  check("the box's own alarm deletes it after the retention", gone);
  const usage = ((await (await fetch(B + "/api/mail", { headers: basic("demo") })).json()) as { usage: { count: number; bytes: number } }).usage;
  check("and the usage drops with it", usage.count === 0 && usage.bytes === 0, JSON.stringify(usage));
}

// Small limits so every cap is reachable: 3 messages a box, 2 KiB a message, 2 sends an hour.
const stop = await startWorker(PORT, [
  "MAIL_MAX_BOX_MESSAGES:4",
  "MAIL_MAX_MESSAGE_BYTES:2048",
  "MAIL_SEND_PER_HOUR:2",
  "MAIL_SEND_GLOBAL_PER_DAY:50",
]);
// A retention of about three seconds, to see the alarm do its work.
const stopGc = await startWorker(PORT_GC, ["MAIL_RETENTION_DAYS:0.00004"]);
// MAIL_DOMAIN is the placeholder in wrangler.dev.toml; an empty value turns the feature off.
const stopOff = await startWorker(PORT_OFF, ["MAIL_DOMAIN:"]);
try {
  await main(`http://127.0.0.1:${PORT}`);
  await mainOff(`http://127.0.0.1:${PORT_OFF}`);
  await mainGc(`http://127.0.0.1:${PORT_GC}`);
} catch (err) {
  check("unexpected error", false, err instanceof Error ? err.message : String(err));
} finally {
  stop();
  stopOff();
  stopGc();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("\nFailures:\n" + failures.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}
