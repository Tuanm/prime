// End-to-end test for the mailbox (see src/mail-routes.ts and src/mail-do.ts).
//
// Boots local wrangler instances with small limits and a miniflare-simulated R2 bucket, Durable Object SQLite and send_email binding, so
// the whole path runs offline: inbound mail through miniflare's email endpoint (POST /cdn-cgi/local/email), the read API, isolation,
// quotas, retention by alarm, purge on removal, rename, sending, and the off switch. Nothing is sent anywhere: the local send_email
// binding only logs. MAIL_DOMAIN is the placeholder from wrangler.dev.toml.
//
//   bun test/mail.ts

import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { rmSync } from "node:fs";
import { openBase } from "../../cli/src/push/hpke";
import { port, requireFreePort } from "./ports";

const ROOT = import.meta.dir + "/..";
const WRANGLER = ROOT + "/node_modules/.bin/wrangler";
const PORT = port(8831);
const PORT_OFF = port(8832);
const PORT_GC = port(8833);
const PORT_TEMP = port(8834);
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
  await requireFreePort(p);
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

  // ---- client-held mailbox encryption through the real Worker ----
  {
    const kp = generateKeyPairSync("x25519");
    const pubDer = kp.publicKey.export({ format: "der", type: "spki" });
    const secDer = kp.privateKey.export({ format: "der", type: "pkcs8" });
    const pub = new Uint8Array(pubDer.subarray(pubDer.length - 32));
    const sec = new Uint8Array(secDer.subarray(secDer.length - 32));
    const pubB64u = Buffer.from(pub).toString("base64url");
    const asE = basic("demo");
    const off = await json("/api/mail/e2ee", { headers: asE });
    check("mail E2EE status starts off", off.status === 200 && off.body.enabled === false && off.body.key_id === null, JSON.stringify(off.body));
    const on = await json("/api/mail/e2ee", { method: "POST", headers: { ...asE, "content-type": "application/json" }, body: JSON.stringify({ public_key: pubB64u }) });
    check("register a mail key", on.status === 200 && on.body.enabled === true && on.body.key_id === pubB64u, JSON.stringify(on.body));
    const sealedBytes = message("Sealed code", "Secret code: 889900", "sender@example.org");
    const sealedDeliver = await deliver(addrDemo, sealedBytes);
    check("mail to an encrypted box is accepted", sealedDeliver.outcome === "ok", JSON.stringify(sealedDeliver));
    const sealedList = await json("/api/mail/messages", { headers: asE });
    const sealedMeta = sealedList.body.messages[0];
    check("the list marks it e2ee", sealedMeta?.e2ee === true && sealedMeta.subject === "Sealed code", JSON.stringify(sealedMeta));
    const sealedRaw = await fetch(`${B}/api/mail/messages/${sealedMeta.id}/raw`, { headers: asE });
    const sealedText = await sealedRaw.text();
    check("the stored raw response is an E2EE envelope", sealedRaw.headers.get("x-prime-e2ee") === "1" && sealedText.includes('"kind":"mail-e2ee"') && !sealedText.includes("889900"), sealedText.slice(0, 120));
    const env = JSON.parse(sealedText) as { keyId: string; epk: string; ct: string };
    const info = Buffer.from("prime-mail-e2ee-v1\n" + env.keyId, "utf8");
    const opened = openBase(Buffer.from(env.epk, "base64url"), sec, info, info, Buffer.from(env.ct, "base64url"));
    check("the stored envelope opens with the device key", opened.equals(Buffer.from(sealedBytes)));
    const textView = await json(`/api/mail/messages/${sealedMeta.id}?format=text`, { headers: asE });
    check("the text view asks the client to decrypt", textView.body.e2ee === true && textView.body.text === "", JSON.stringify(textView.body));
    const clear = await json("/api/mail/e2ee", { method: "DELETE", headers: asE });
    check("mail E2EE can be turned off", clear.status === 200 && clear.body.enabled === false);
  }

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

/** Temporary addresses (tmp./temp. + id: the operator's, read only through /admin) and the /mails page's API for a buddy. */
async function mainTemp(B: string): Promise<void> {
  const json = async (path: string, init?: RequestInit) => {
    const r = await fetch(B + path, init);
    let body: any = {};
    try {
      body = await r.clone().json();
    } catch {}
    return { status: r.status, body, headers: r.headers, response: r };
  };
  const admin = (method: string, path: string, body?: unknown) =>
    fetch(B + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const deliver = async (to: string, bytes: Uint8Array, from = "sender@example.org") => {
    const r = await fetch(`${B}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST", body: bytes });
    const text = await r.text();
    return { status: r.status, outcome: r.status === 200 ? "ok" : text.startsWith("Worker rejected email") ? "reject" : "error", text };
  };
  const reg = await admin("POST", "/admin/api/devices", { deviceId: "demo", token: "demo" });
  if (!reg.ok) throw new Error("could not register demo");
  const addr: string = (await json("/api/mail", { headers: basic("demo") })).body.address;

  // ---- the four spellings share one box, and the case and a +tag do not matter ----
  for (const to of ["tmp.signup", "tmp_signup", "temp.signup", "TEMP_Signup+news"]) {
    const r = await deliver(`${to}@${DOMAIN}`, message("Welcome " + to, "Your code is 424242."));
    check(`${to}@ is accepted`, r.outcome === "ok", r.text);
  }
  const list = await json("/admin/api/mail/temp");
  const row = list.body.addresses?.find((a: { id: string }) => a.id === "signup");
  check("one address, four messages, in the list", list.status === 200 && list.body.addresses.length === 1 && row?.count === 4 && row.address === `tmp.signup@${DOMAIN}` && row.bytes > 0 && row.last_received, JSON.stringify(list.body));
  const msgs = await json("/admin/api/mail/temp/signup/messages");
  check("its messages are listed newest first", msgs.body.messages?.length === 4 && msgs.body.messages[0].subject === "Welcome TEMP_Signup+news", JSON.stringify(msgs.body.messages?.map((m: { subject: string }) => m.subject)));
  const id0 = msgs.body.messages[3].id;
  const full = await json(`/admin/api/mail/temp/signup/messages/${id0}?format=full`);
  check("a message can be read: text and headers", full.status === 200 && full.body.text?.includes("424242") && Array.isArray(full.body.headers) && full.body.headers.some((h: { name: string }) => h.name.toLowerCase() === "subject"), JSON.stringify(full.body).slice(0, 300));
  const raw = await fetch(`${B}/admin/api/mail/temp/signup/messages/${id0}/raw`);
  const rawText = await raw.text();
  check("and downloaded raw", raw.status === 200 && rawText.includes("Subject: Welcome tmp.signup") && (raw.headers.get("content-disposition") ?? "").includes("attachment"));

  // ---- precedence: a device alias is a device's, whatever else it looks like; others are no mailbox ----
  check("a device alias still delivers to the device", (await deliver(addr, message("to a device"))).outcome === "ok" && (await json("/api/mail/messages", { headers: basic("demo") })).body.messages.length === 1);
  check("a name that is only like tmp is refused", (await deliver(`tmpx@${DOMAIN}`, message("x"))).text.includes("5.1.1") && (await deliver(`tmp.@${DOMAIN}`, message("x"))).text.includes("5.1.1"));
  check("and the device's box has nothing of the temporary mail", (await json("/api/mail/messages", { headers: basic("demo") })).body.messages.every((m: { subject: string }) => !m.subject.startsWith("Welcome")));

  // ---- device tokens never reach a temporary box ----
  const ids = (await json("/admin/api/mail/temp")).body.addresses.map((a: { id: string }) => a.id).join();
  // The device routes pick the box from the registry by the authenticated device. A header or query naming a temporary box changes nothing.
  for (const path of ["/api/mail/messages?alias=tmp:signup&box=tmp:signup", "/api/mail"]) {
    const r = await json(path, { headers: { ...basic("demo"), "x-mail-alias": "tmp:signup" } });
    check(`${path.split("?")[0]} naming a temporary box still answers from the device's own`, r.status === 200 && JSON.stringify(r.body).indexOf("Welcome") === -1, JSON.stringify(r.body).slice(0, 200));
  }
  const spoofSend = await json("/api/mail/send", { method: "POST", headers: { ...basic("demo"), "content-type": "application/json", "x-mail-alias": "tmp:signup" }, body: JSON.stringify({ to: ["a@example.net"], subject: "x", text: "x", from: `tmp.signup@${DOMAIN}` }) });
  check("a send names no temporary address as its sender", spoofSend.status === 200 && spoofSend.body.from === `${addr.split("@")[0]}@${DOMAIN}`, JSON.stringify(spoofSend.body));
  check("a temporary address has no sent mail", (await json("/admin/api/mail/temp/signup/messages?dir=out")).body.messages.every((m: { dir: string }) => m.dir === "in"));
  check("the temporary addresses are the same after all of that", (await json("/admin/api/mail/temp")).body.addresses.map((a: { id: string }) => a.id).join() === ids);

  // ---- bounds: 3 addresses, 4 messages a box (see the worker's vars) ----
  check("a second address", (await deliver(`tmp.b@${DOMAIN}`, message("b"))).outcome === "ok");
  check("a third address", (await deliver(`tmp.c@${DOMAIN}`, message("c"))).outcome === "ok");
  check("known addresses go on receiving", (await deliver(`tmp.b@${DOMAIN}`, message("b2"))).outcome === "ok");
  for (const i of [3, 4]) await deliver(`tmp.b@${DOMAIN}`, message("b" + i));
  const full5 = await deliver(`tmp.b@${DOMAIN}`, message("b5"));
  check("a box with four messages is full: 552 5.2.2", full5.outcome === "reject" && full5.text.includes("552 5.2.2"), full5.text);
  const big = await deliver(`tmp.c@${DOMAIN}`, message("big", "x".repeat(4000)));
  check("a message over the per-message limit is refused: 552 5.3.4", big.outcome === "reject" && big.text.includes("552 5.3.4"), big.text);

  // ---- delete ----
  const del1 = await admin("DELETE", `/admin/api/mail/temp/signup/messages/${id0}`);
  check("delete one message", del1.status === 200 && (await json("/admin/api/mail/temp/signup/messages")).body.messages.length === 3);
  const delMany = await admin("DELETE", "/admin/api/mail/temp/signup/messages?all=1");
  check("delete all the mail of an address", delMany.status === 200 && (await json("/admin/api/mail/temp/signup/messages")).body.messages.length === 0);
  check("an address with no mail is still in the list", (await json("/admin/api/mail/temp")).body.addresses.some((a: { id: string }) => a.id === "signup"));
  const gone = await admin("DELETE", "/admin/api/mail/temp/signup");
  check("delete the address", gone.status === 200 && !(await json("/admin/api/mail/temp")).body.addresses.some((a: { id: string }) => a.id === "signup"));
  check("it frees a place for a new one", (await deliver(`tmp.d@${DOMAIN}`, message("d"))).outcome === "ok" && (await json("/admin/api/mail/temp")).body.addresses.length === 3);
  // ---- at the cap a new name pushes out the one that has gone longest without mail, once an hour's allowance (1 here) ----
  const listOf = async () => ((await json("/admin/api/mail/temp")).body.addresses as { id: string; count: number }[]).map((a) => a.id).sort().join();
  check("the list says what each address holds without asking the boxes", (await json("/admin/api/mail/temp")).body.addresses.every((a: { count: number; bytes: number; last_received: number }) => a.count > 0 && a.bytes > 0 && a.last_received > 0));
  const fifth = await deliver(`tmp.e@${DOMAIN}`, message("e"));
  check("a new name at the cap is accepted and pushes out the address longest without mail (c)", fifth.outcome === "ok" && (await listOf()) === "b,d,e", await listOf());
  check("the address pushed out is gone, mail and all", (await json("/admin/api/mail/temp/c/messages")).status === 404);
  const sixth = await deliver(`tmp.f@${DOMAIN}`, message("f"));
  check("how often that may happen is limited: past it a new name is refused, permanently (550 5.4.5)", sixth.outcome === "reject" && sixth.text.includes("550 5.4.5"), sixth.text);
  check("and a refused name makes nothing", (await listOf()) === "b,d,e" && (await json("/admin/api/mail/temp/f/messages")).status === 404);
  check("an unknown address is 404, a malformed one 400", (await json("/admin/api/mail/temp/nothing/messages")).status === 404 && (await json("/admin/api/mail/temp/BAD%20ID/messages")).status === 400);

  // ---- /mails: the page and the session ----
  const page = await fetch(B + "/mails");
  const pageText = await page.text();
  check("/mails without a session is the sign-in form", page.status === 200 && pageText.includes('id="gate"') && !pageText.includes(addr) && (page.headers.get("content-security-policy") ?? "").includes("default-src 'none'"));
  const login = await fetch(B + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "demo", token: "demo" }) });
  const setCookie = login.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  check("signing in sets an HttpOnly SameSite=Strict cookie", login.status === 200 && /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie));
  const signed = await (await fetch(B + "/mails", { headers: { cookie } })).text();
  check("with the session /mails is the mailbox page, not the form", signed.includes('id="list"') && !signed.includes('id="gate"'));
  const withCookie = (init: RequestInit = {}) => ({ ...init, headers: { cookie, ...(init.headers as Record<string, string> | undefined) } });
  const own = await json("/api/mail/messages", withCookie());
  check("the session reads the device's mail", own.status === 200 && own.body.messages.length === 1);
  const mid = own.body.messages[0].id;
  const f = await json(`/api/mail/messages/${mid}?format=full`, withCookie());
  check("a message in full: headers and html flag", f.status === 200 && f.body.has_html === false && f.body.headers.length > 3);
  const html = await fetch(`${B}/api/mail/messages/${mid}/html`, withCookie());
  check("no html part: 404", html.status === 404);
  const cross = await fetch(`${B}/api/mail/messages/${mid}`, { method: "DELETE", headers: { cookie, "sec-fetch-site": "same-site" } });
  check("a delete by the cookie from another site is refused", cross.status === 403);
  const badOrigin = await fetch(`${B}/api/mail/messages/${mid}`, { method: "DELETE", headers: { cookie, origin: "https://evil.example" } });
  check("a delete by the cookie with a foreign Origin is refused", badOrigin.status === 403);
  check("and nothing was deleted", (await json("/api/mail/messages", withCookie())).body.messages.length === 1);
  const sameOrigin = await fetch(`${B}/api/mail/messages?ids=${mid},999`, { method: "DELETE", headers: { cookie, origin: B, "sec-fetch-site": "same-origin" } });
  check("a same-origin delete of ids works", sameOrigin.status === 200 && (await json("/api/mail/messages", withCookie())).body.messages.length === 0);
  const out = await fetch(B + "/api/session", { method: "DELETE", headers: { cookie, origin: B, "sec-fetch-site": "same-origin" } });
  check("signing out clears the cookie", out.status === 200 && /Max-Age=0|expires=/i.test(out.headers.get("set-cookie") ?? ""));
  const anon = await (await fetch(B + "/api/devices/anonymous", { method: "POST" })).json() as { deviceId: string; token: string };
  const anonLogin = await fetch(B + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: anon.deviceId, token: anon.token }) });
  const anonCookie = (anonLogin.headers.get("set-cookie") ?? "").split(";")[0]!;
  check("an anonymous device has no mailbox through the page either", anonLogin.status !== 200 || (await fetch(B + "/api/mail", { headers: { cookie: anonCookie } })).status === 401);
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
// Temporary mailboxes: 3 addresses, 4 messages a box, 2 KiB a message (the hourly limit is covered by the unit tests).
const stopTemp = await startWorker(PORT_TEMP, ["MAIL_TEMP_MAX_ADDRESSES:3", "MAIL_TEMP_EVICT_PER_HOUR:1", "MAIL_TEMP_MAX_BOX_MESSAGES:4", "MAIL_TEMP_MAX_MESSAGE_BYTES:2048", "MAIL_TEMP_IN_PER_HOUR:5"]);
try {
  await main(`http://127.0.0.1:${PORT}`);
  await mainOff(`http://127.0.0.1:${PORT_OFF}`);
  await mainGc(`http://127.0.0.1:${PORT_GC}`);
  await mainTemp(`http://127.0.0.1:${PORT_TEMP}`);
} catch (err) {
  check("unexpected error", false, err instanceof Error ? err.message : String(err));
} finally {
  stop();
  stopOff();
  stopGc();
  stopTemp();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("\nFailures:\n" + failures.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}
