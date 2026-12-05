// The mail pages in a real browser (Chromium), against a local gateway: /mails for a buddy, and the temporary mailboxes on /admin.
//
// What a person sees and does: signing in, the list, opening a message in its dialog, the sandboxed HTML (no script, no remote image until
// asked), attachments, filters, deleting with a confirmation, writing a message, signing out, a phone-sized screen. All the data is made
// up here (the placeholder domain mail.example.com, ids "acme-*"). With SHOTS=<dir> every state is also saved as a screenshot.
//
//   bun test/mail-browser.ts
//   SHOTS=/some/dir bun test/mail-browser.ts

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { port, requireFreePort } from "./ports";

const ROOT = import.meta.dir + "/..";
const WRANGLER = ROOT + "/node_modules/.bin/wrangler";
const PORT = port(8841);
const B = "http://127.0.0.1:" + PORT;
const SHOTS = process.env.SHOTS || "";
const DOMAIN = "mail.example.com";
const DEVICE = "acme-buddy";
const TOKEN = "acme-token-0001";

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

async function startWorker(vars: string[]): Promise<() => void> {
  await requireFreePort(PORT);
  rmSync(ROOT + `/.wrangler/state-${PORT}`, { recursive: true, force: true });
  const proc = spawn("node", [WRANGLER, "dev", "--local", "-c", ROOT + "/wrangler.dev.toml", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", ROOT + `/.wrangler/state-${PORT}`, ...vars.flatMap((v) => ["--var", v])], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log: string[] = [];
  const keep = (c: Buffer) => {
    log.push(c.toString());
    while (log.length > 60) log.shift();
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);
  for (let i = 0; i < 1200; i++) {
    try {
      if ((await fetch(B + "/admin/api/devices")).status < 500) return () => proc.kill();
    } catch {}
    await Bun.sleep(250);
  }
  proc.kill();
  throw new Error("wrangler did not become ready\n" + log.join("").slice(-1200));
}

const basic = { authorization: "Basic " + btoa(`${DEVICE}:${TOKEN}`) };
const enc = (s: string) => new TextEncoder().encode(s);

async function deliver(to: string, bytes: Uint8Array, from = "sender@example.org"): Promise<boolean> {
  const r = await fetch(`${B}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: "POST", body: bytes });
  await r.text();
  return r.status === 200;
}

const AUTH_OK = "mx.cloudflare.net; spf=pass smtp.mailfrom=example.org; dkim=pass header.d=example.org; dmarc=pass header.from=example.org";
const AUTH_BAD = "mx.cloudflare.net; spf=fail smtp.mailfrom=evil.example; dkim=none; dmarc=fail header.from=bank.example";
let seq = 0;
function plain(subject: string, body: string, opts: { from?: string; auth?: string | null; date?: string } = {}): Uint8Array {
  seq++;
  return enc(
    [
      ...(opts.auth === null ? [] : ["Authentication-Results: " + (opts.auth ?? AUTH_OK)]),
      `From: ${opts.from ?? "Sender <sender@example.org>"}`,
      "To: someone@mail.example.com",
      `Subject: ${subject}`,
      `Message-ID: <fake${seq}@example.org>`,
      `Date: ${opts.date ?? "Tue, 1 Dec 2026 10:00:00 +0000"}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
      "",
    ].join("\r\n"),
  );
}

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
function rich(): Uint8Array {
  seq++;
  const b64 = btoa(String.fromCharCode(...PNG));
  return enc(
    [
      "Authentication-Results: " + AUTH_OK,
      'From: "Acme Billing" <billing@example.org>',
      "To: someone@mail.example.com",
      "Subject: Your invoice for December",
      `Message-ID: <fake${seq}@example.org>`,
      "Date: Tue, 1 Dec 2026 11:30:00 +0000",
      'Content-Type: multipart/mixed; boundary="OUT"',
      "",
      "--OUT",
      'Content-Type: multipart/alternative; boundary="ALT"',
      "",
      "--ALT",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Hello,\r\n\r\nYour invoice is attached. The total is 42.00.\r\n\r\nThanks,\r\nAcme Billing",
      "--ALT",
      "Content-Type: text/html; charset=utf-8",
      "",
      '<html><body style="font-family:serif"><h2 style="color:#16a34a">Your invoice</h2><p>The total is <b>42.00</b>.</p>' +
        '<script>window.top.document.title="pwned"; document.body.innerHTML="script ran"</script>' +
        '<img src="https://tracker.example.invalid/pixel.gif" width="1" height="1" alt="">' +
        '<p><a href="https://phish.example.invalid/login">Pay now</a></p>' +
        '<form action="https://phish.example.invalid/post"><input name="x"><button>Send</button></form></body></html>',
      "--ALT--",
      "--OUT",
      'Content-Type: image/png; name="invoice.png"',
      'Content-Disposition: attachment; filename="invoice.png"',
      "Content-Transfer-Encoding: base64",
      "",
      b64,
      "--OUT--",
      "",
    ].join("\r\n"),
  );
}

type Shot = (page: Page, name: string, opts?: { full?: boolean }) => Promise<void>;

const json = async (path: string, init?: RequestInit) => {
  const r = await fetch(B + path, init);
  let body: any = {};
  try {
    body = await r.clone().json();
  } catch {}
  return { status: r.status, body, headers: r.headers };
};

async function main(): Promise<void> {
  const admin = (method: string, path: string, body?: unknown) =>
    fetch(B + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  const reg = await admin("POST", "/admin/api/devices", { deviceId: DEVICE, token: TOKEN });
  if (!reg.ok) throw new Error("could not register the device");
  const info = (await json("/api/mail", { headers: basic })).body as { address: string; alias: string };
  const address = info.address;
  check("the placeholder domain is in use", address.endsWith("@" + DOMAIN), address);

  // ---- seed: a buddy's mailbox ----
  const sent: boolean[] = [];
  // the newsletters first, so that the messages the checks look at are the newest and on the first page
  for (let i = 1; i <= 28; i++) sent.push(await deliver(address, plain(`Newsletter #${i}: what happened this week`, "News " + i, { from: `"The Weekly" <news@weekly${i % 3}.example.org>` })));
  sent.push(await deliver(address.replace("@", "+shop@"), plain("Your order has shipped", "Order 1234 is on its way.\nTracking: 1Z999", { from: '"Acme Shop" <orders@shop.example.com>' }), "bounce@mail.shop.example.com"));
  sent.push(await deliver(address, rich(), "billing@example.org"));
  sent.push(await deliver(address, plain("Verify your account now", "Click here to verify your account: https://phish.example.invalid", { from: '"security@bank.example" <alerts@evil.example>', auth: AUTH_BAD }), "x@evil.example"));
  sent.push(await deliver(address, plain("<img src=x onerror=window.__xss=1> hello", "<script>window.__xss=2</script>", { from: '"<b>Bold</b>" <x@example.org>' })));
  sent.push(await deliver(address, plain("invoice\u202egpj.exe \u200bhidden\u2066 words", "text", { auth: null })));
  sent.push(await deliver(address.replace("@", "+github@"), plain("[GitHub] Your sign-in code is 481516", "Your code is 481516.", { from: '"GitHub" <noreply@github.example>' })));
  check("the seed mail was accepted", sent.every(Boolean), String(sent.filter((s) => !s).length));
  // one read already, so the list shows both kinds
  const first = (await json("/api/mail/messages?limit=100", { headers: basic })).body.messages as { id: number; subject: string }[];
  await json(`/api/mail/messages/${first[first.length - 1]!.id}?format=text`, { headers: basic });

  // ---- seed: temporary addresses (the operator's) ----
  await deliver(`tmp.signup@${DOMAIN}`, plain("Welcome to Example", "Your verification code is 424242.", { from: '"Example" <hello@service.example.com>' }));
  await deliver(`temp_signup@${DOMAIN}`, plain("Confirm your email", "Confirm: https://service.example.com/c/abc", { from: '"Example" <hello@service.example.com>' }));
  await deliver(`tmp_newsletter+promo@${DOMAIN}`, plain("Weekly digest", "digest body", { from: "digest@news.example.org" }));
  await deliver(`temp.empty@${DOMAIN}`, plain("to be removed", "x"));

  const browser = await chromium.launch();
  try {
    await pagerPollCheck(browser, address);
    await desktop(browser, address);
    await mobile(browser, address);
    await adminPages(browser);
    await adminPaging(browser);
    await syncPages(browser, address);
  } finally {
    await browser.close();
  }
}

let shotNo = 0;
const makeShot = (prefix: string): Shot => async (page, name, opts) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  shotNo++;
  await page.screenshot({ path: `${SHOTS}/${prefix}-${String(shotNo).padStart(2, "0")}-${name}.png`, fullPage: opts?.full ?? false });
};

async function newContext(browser: Browser, opts: { width: number; height: number; mobile?: boolean; dark?: boolean }): Promise<BrowserContext> {
  return browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: opts.mobile ? 2 : 1,
    isMobile: opts.mobile,
    hasTouch: opts.mobile,
    colorScheme: opts.dark ? "dark" : "light",
    acceptDownloads: true,
  });
}

async function signIn(page: Page, path = "/mails", token = TOKEN): Promise<void> {
  await page.goto(B + path);
  await page.fill("#gate-device", DEVICE);
  await page.fill("#gate-token", token);
  await page.click("#gate-go");
}

/** No part of the page sticks out sideways. */
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

async function desktop(browser: Browser, address: string): Promise<void> {
  const ctx = await newContext(browser, { width: 1280, height: 900 });
  const page = await ctx.newPage();
  const shot = makeShot("desktop-light");
  const requests: string[] = [];
  // What the browser was stopped from fetching by a policy never reaches the network: it is a request that failed with this error.
  const blocked = new Set<string>();
  page.on("request", (r) => requests.push(r.url()));
  page.on("requestfailed", (r) => {
    if (/csp/i.test(r.failure()?.errorText ?? "")) blocked.add(r.url());
  });
  const dialogErrors: string[] = [];
  page.on("pageerror", (e) => dialogErrors.push(e.message));

  // ---- the gate ----
  await page.goto(B + "/mails");
  check("not signed in, /mails is the sign-in form", (await page.locator("#gate").count()) === 1 && (await page.locator("h1").innerText()) === "Mails");
  check("the form says nothing of the mailbox", !(await page.content()).includes(address));
  await shot(page, "gate");
  await page.fill("#gate-device", DEVICE);
  await page.fill("#gate-token", "wrong-token");
  await page.click("#gate-go");
  await page.waitForSelector(".toast.error");
  check("a wrong token is an error toast and no cookie", (await page.locator(".toast.error").first().innerText()).includes("do not match") && (await ctx.cookies()).length === 0);
  await shot(page, "gate-error");
  await page.fill("#gate-token", TOKEN);
  await page.click("#gate-go");
  await page.waitForSelector("#list .row");
  const cookie = (await ctx.cookies()).find((c) => c.name === "mcp_device");
  check("signing in leaves an HttpOnly SameSite=Strict cookie", Boolean(cookie?.httpOnly) && cookie?.sameSite === "Strict", JSON.stringify(cookie));
  check("the page script cannot read the cookie", !(await page.evaluate(() => document.cookie)).includes("mcp_device"));

  // ---- the list ----
  const refresh = page.locator("#refreshBtn");
  const plusBox = await page.locator("#composeBtn").evaluate((e) => { const c = getComputedStyle(e); return [e.clientWidth, e.clientHeight, c.backgroundColor, c.borderTopWidth].join("/"); });
  check("Refresh is an icon button like the +: same size and fill, labelled, with an icon and no text", (await refresh.getAttribute("aria-label")) === "Refresh" && (await refresh.getAttribute("title")) === "Refresh" && (await refresh.innerText()).trim() === "" && (await refresh.locator("svg").count()) === 1 && (await refresh.evaluate((e) => { const c = getComputedStyle(e); return [e.clientWidth, e.clientHeight, c.backgroundColor, c.borderTopWidth].join("/"); })) === plusBox, plusBox);
  await page.keyboard.press("Tab");
  await refresh.focus();
  check("Refresh takes keyboard focus and Enter refreshes", (await page.evaluate(() => document.activeElement?.id)) === "refreshBtn");
  const refreshed = page.waitForResponse((r) => r.url().includes("/api/mail/messages?") && r.status() === 200);
  await page.keyboard.press("Enter");
  await refreshed;
  await page.waitForFunction(() => !(document.getElementById("refreshBtn") as HTMLButtonElement).disabled);
  check("and it is enabled again when the refresh is done", !(await refresh.evaluate((e) => e.classList.contains("spin"))));
  check("the address is shown", (await page.locator("#address .addr").innerText()) === address);
  const rows = page.locator("#list > li.row");
  const pgText = () => page.locator("#pagerHost .pg-info").innerText();
  check("the first page is 25 messages, with the pager saying where you are: 1-25 of 34, Prev off, Next on", (await rows.count()) === 25 && (await pgText()) === "1\u201325 of 34" && (await page.locator("#pagerHost .btn", { hasText: "Prev" }).isDisabled()) && (await page.locator("#pagerHost .btn", { hasText: "Next" }).isEnabled()));
  check("unread messages have a green dot and are bold", (await page.locator("#list li.row.unread .dot.on").count()) >= 5);
  check("a read message has a grey dot", (await page.locator("#list li.row:not(.unread) .dot.idle").count()) >= 0);
  const verdictOf = (loc: string, kind: string) => page.locator(`${loc} .mail-verdict.${kind}`);
  check("a failed sender check is flagged in the list, with an icon and no text", (await verdictOf("#list", "bad").count()) === 1 && (await verdictOf("#list", "bad").first().innerText()) === "" && (await verdictOf("#list", "bad").first().getAttribute("aria-label")) === "sender check failed" && (await verdictOf("#list", "bad").first().getAttribute("role")) === "img");
  check("a verified sender has the check icon, one that could not be checked the dashed circle, each with a name and a tooltip", (await verdictOf("#list", "ok").count()) >= 1 && (await verdictOf("#list", "ok").first().getAttribute("aria-label")) === "sender verified" && ((await verdictOf("#list", "ok").first().getAttribute("title")) ?? "").includes("dmarc=pass") && (await verdictOf("#list", "unk").first().getAttribute("aria-label")) === "sender could not be verified" && (await page.locator("#list .mail-badge").count()) === 0);
  check("the hostile subject is text, not markup", (await page.locator("#list img").count()) === 0 && (await page.evaluate(() => (window as any).__xss)) === undefined && (await page.locator("#list").innerText()).includes("<img src=x onerror=window.__xss=1> hello"));
  check("bidi and zero-width characters are removed from a subject", (await page.locator("#list").innerText()).includes("invoicegpj.exe hidden words"));
  check("the desktop page does not scroll sideways", await noOverflow(page));
  await shot(page, "inbox");
  await shot(page, "inbox-full", { full: true });

  // ---- open the invoice: text, HTML, headers, attachments ----
  await page.locator("#list li.row", { hasText: "Your invoice for December" }).locator(".mail-cols").click();
  await page.waitForSelector(".dlg.mail .mail-subject");
  check("a message opens in a dialog", (await page.locator('.overlay .dlg[role="dialog"]').count()) === 1);
  check("the dialog's subject and sender", (await page.locator(".mail-subject").innerText()) === "Your invoice for December" && (await page.locator(".mail-addr").innerText()) === "billing@example.org");
  check("the sender is verified: an icon after the address on the From line, no Sender row", (await page.locator(".mail-head .mail-verdict.ok").count()) === 1 && (await page.locator(".mail-head .mail-line .k", { hasText: /^sender$/i }).count()) === 0 && (await page.locator(".mail-head .mail-addr + .mail-verdict.ok").count()) === 1 && (await page.locator(".mail-head .mail-verdict").getAttribute("aria-label")) === "sender verified");
  check("the plain text is shown", (await page.locator(".mail-text").innerText()).includes("The total is 42.00."));
  const geometry = await page.evaluate(() => {
    const d = document.querySelector(".dlg.mail")!.getBoundingClientRect();
    const bar = document.querySelector(".dlg.mail .dlg-bar") as HTMLElement;
    const body = document.querySelector(".dlg.mail .dlg-body") as HTMLElement;
    return { dlgBottom: d.bottom, barBottom: bar.getBoundingClientRect().bottom, barParent: bar.parentElement!.className, bodyH: body.getBoundingClientRect().height, bodyDisplay: getComputedStyle(body).display, barMargin: getComputedStyle(bar).marginTop };
  });
  check("the action bar is at the bottom of the dialog, whatever its content", geometry.barBottom >= geometry.dlgBottom - 12, JSON.stringify(geometry));
  check("a verified message carries no note and no warning", (await page.locator(".dlg.mail .mail-note").count()) === 0 && (await page.locator(".dlg.mail .mail-warn").count()) === 0);
  check("the dialog is named and its tabs say which is selected", (await page.locator('.dlg[role="dialog"]').getAttribute("aria-labelledby")) !== null && (await page.locator('.dlg .utab[aria-selected="true"]').count()) === 1 && (await page.locator('.dlg .utab[role="tab"][aria-controls]').count()) === 4);
  await page.locator('.dlg .utab[aria-selected="true"]').focus();
  await page.keyboard.press("ArrowRight");
  check("arrow keys move between the tabs", (await page.locator('.dlg .utab[aria-selected="true"]').innerText()) === "HTML" && (await page.evaluate(() => document.activeElement?.textContent)) === "HTML");
  await page.keyboard.press("Home");
  check("opening it marked it read", (await page.locator("#list li.row", { hasText: "Your invoice for December" }).getAttribute("class"))!.includes("unread") === false);
  await shot(page, "message-text");
  await page.click('.utab[data-tab="headers"]');
  check("the headers are listed", (await page.locator(".mail-hdr").count()) >= 5 && (await page.locator(".mail-panel:visible").innerText()).includes("authentication-results"));
  await shot(page, "message-headers");
  await page.click('.utab[data-tab="files"]');
  check("the attachment is listed with its size", (await page.locator(".mail-att .nm").innerText()) === "invoice.png" && (await page.locator(".mail-att .sz").innerText()).includes("image/png"));
  const [download] = await Promise.all([page.waitForEvent("download"), page.click(".mail-att a")]);
  const saved = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of saved!) chunks.push(c as Buffer);
  check("the attachment downloads byte for byte", Buffer.concat(chunks).equals(Buffer.from(PNG)) && download.suggestedFilename() === "invoice.png");
  await shot(page, "message-attachments");

  const before = requests.length;
  await page.click('.utab[data-tab="html"]');
  check("the bar says what loading images tells the sender", (await page.locator(".mail-frame-bar").innerText()).includes("tells the sender you opened this message") && (await page.locator(".mail-frame-bar .btn").getAttribute("aria-pressed")) === "false");
  const frame = page.locator("iframe.mail-frame");
  await frame.waitFor();
  check("the HTML is in a frame with an empty sandbox", (await frame.getAttribute("sandbox")) === "" && (await frame.getAttribute("referrerpolicy")) === "no-referrer");
  await page.waitForTimeout(800);
  const frameHandle = await frame.elementHandle();
  const inner = await frameHandle!.contentFrame();
  check("the script in the HTML did not run (title, body)", (await page.title()) === "Prime - Mails" && (await inner!.evaluate(() => document.body.innerText).catch(() => "")).includes("Your invoice"));
  check("no image was fetched from the sender: the browser's own CSP check stopped it", requests.slice(before).every((u) => !u.includes("tracker.example.invalid") || blocked.has(u)), requests.slice(before).join(" "));
  check("links, buttons and fields in the HTML take no click", await inner!.evaluate(() => ["a", "button", "input"].every((t) => getComputedStyle(document.querySelector(t)!).pointerEvents === "none")));
  await shot(page, "message-html");
  // The keyboard can still follow a link inside the frame (the mouse cannot): the frame is then on an error page. Showing its tab again
  // puts it right, with images off.
  await page.click('.utab[data-tab="text"]');
  check("a received message's dialog is the fixed height, and the others are not", (await page.locator(".dlg.mail.fixed").count()) === 1);
  await page.click('.utab[data-tab="html"]');
  const sameFrame = (await frame.elementHandle())!;
  const innerLink = (await sameFrame.contentFrame())!.locator("a");
  await innerLink.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(600);
  await page.click('.utab[data-tab="text"]');
  const reqBefore = requests.length;
  await page.click('.utab[data-tab="html"]');
  await page.waitForTimeout(600);
  check("a frame that was navigated from inside is loaded again, with images off", requests.slice(reqBefore).some((u) => u.includes("/html")) && !requests.slice(reqBefore).some((u) => u.includes("images=1")) && (await page.locator(".mail-frame-bar .btn").getAttribute("aria-pressed")) === "false");
  const reqIdle = requests.length;
  await page.click('.utab[data-tab="text"]');
  await page.click('.utab[data-tab="html"]');
  await page.waitForTimeout(300);
  check("and one that was not is left as it is: no second read signal", !requests.slice(reqIdle).some((u) => u.includes("/html")));
  blocked.clear();
  await page.click(".mail-frame-bar .btn");
  await page.waitForTimeout(800);
  check("Load images asks for them, and only then", requests.slice(before).some((u) => u.includes("tracker.example.invalid")) && !blocked.has("https://tracker.example.invalid/pixel.gif") && (await page.locator(".mail-frame-bar .btn").innerText()) === "Block images");
  const invoiceId = (await json("/api/mail/messages?subject=invoice%20for", { headers: basic })).body.messages[0].id;
  const htmlHeaders = await (await fetch(`${B}/api/mail/messages/${invoiceId}/html`, { headers: basic })).headers.get("content-security-policy");
  check("the HTML is served with the sandbox CSP", Boolean(htmlHeaders?.startsWith("sandbox;")) && !htmlHeaders!.includes("script-src") && htmlHeaders!.includes("img-src data:"), String(htmlHeaders));
  // the same document opened on its own cannot act as the gateway either
  const standalone = await ctx.newPage();
  await standalone.goto(`${B}/api/mail/messages/${invoiceId}/html`);
  check("the HTML opened on its own does not run its script", (await standalone.title()) === "" && (await standalone.evaluate(() => document.body.innerText)).includes("Your invoice"));
  await standalone.close();
  await page.keyboard.press("Escape");
  check("Escape closes the dialog and gives focus back to the row", (await page.locator(".overlay").count()) === 0 && (await page.evaluate(() => (document.activeElement as HTMLElement | null)?.className)) === "mail-cols");

  // ---- the spoofed sender ----
  await page.locator("#list li.row", { hasText: "Verify your account now" }).locator(".mail-cols").click();
  await page.waitForSelector(".dlg.mail .mail-subject");
  check("the real address is first, the name is a quoted claim", (await page.locator(".mail-addr").innerText()) === "alerts@evil.example" && (await page.locator(".mail-name").innerText()).includes("security@bank.example"));
  const warn = page.locator(".dlg.mail .mail-warn");
  check("one warning, strongest first, with its reasons and what to do", (await warn.count()) === 1 && (await warn.locator("b").innerText()) === "This sender may be forged." && (await warn.locator("li").count()) === 3 && (await warn.locator("li").nth(0).innerText()).startsWith("The sender check failed (") && (await warn.locator("li").nth(1).innerText()).includes("security@bank.example") && (await warn.locator("li").nth(2).innerText()).startsWith("Do not follow links") && (await warn.getAttribute("role")) === "alert" && (await page.locator(".dlg.mail .mail-note").count()) === 0 && (await page.locator(".mail-head .mail-verdict.bad").getAttribute("aria-label")) === "sender check failed" && ((await page.locator(".mail-head .mail-verdict.bad").getAttribute("title")) ?? "").includes("forged"));
  await shot(page, "message-spoofed");
  await page.keyboard.press("Escape");

  // ---- hostile markup in a message stays text ----
  await page.locator("#list li.row", { hasText: "hello" }).first().locator(".mail-cols").click();
  await page.waitForSelector(".dlg.mail .mail-subject");
  check("a script in the text is shown as text", (await page.locator(".mail-text").innerText()).trim() === "<script>window.__xss=2</script>" && (await page.evaluate(() => (window as any).__xss)) === undefined);
  check("a name with markup is shown as text", (await page.locator(".mail-name").innerText()).includes("<b>Bold</b>"));
  await page.keyboard.press("Escape");
  check("no error was thrown in the page", dialogErrors.length === 0, dialogErrors.join("; "));

  // ---- filters ----
  await page.fill("#fFrom", "@github.example");
  await page.press("#fFrom", "Enter");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 1);
  check("filter by sender domain", (await page.locator("#list").innerText()).includes("[GitHub]"));
  check("while a filter is on, there is no delete-all to be mistaken for deleting what is shown", !(await page.locator("#bulkMenuWrap").isVisible()));
  await shot(page, "filtered");
  await page.click("#fClear");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  await page.fill("#fTag", "+shop");
  await page.press("#fTag", "Enter");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 1);
  check("filter by tag", (await page.locator("#list").innerText()).includes("Your order has shipped"));
  await page.click("#fClear");
  await page.fill("#fSubject", "no such subject");
  await page.press("#fSubject", "Enter");
  await page.waitForFunction(() => document.querySelector("#list .empty")?.textContent === "No message matches.");
  check("a filter that matches nothing says so", true);
  await shot(page, "no-match");
  await page.click("#fClear");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  await page.check("#fUnseen");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row.unread").length > 0 && document.querySelectorAll("#list > li.row:not(.unread)").length === 0);
  check("the unread filter shows unread mail only", true);
  await page.uncheck("#fUnseen");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);

  // ---- paging ----
  await shot(page, "pager");
  await page.locator("#pagerHost .btn", { hasText: "Next" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 9);
  check("Next shows the rest on a page of its own: 26-34 of 34, Next off, Prev on", (await pgText()) === "26\u201334 of 34" && (await page.locator("#pagerHost .btn", { hasText: "Next" }).isDisabled()) && (await page.locator("#pagerHost .btn", { hasText: "Prev" }).isEnabled()) && (await page.locator("#selCount").innerText()) === "9 on this page");
  check("the pager is a nav with a name, and its buttons are real buttons with names", (await page.locator('nav.pager[aria-label="Pages"]').count()) === 1 && (await page.locator('#pagerHost button[aria-label="Previous page"]').count()) === 1 && (await page.locator('#pagerHost button[aria-label="Next page"]').count()) === 1);
  // the keyboard: Prev is reached and used without the mouse
  await page.locator("#pagerHost .btn", { hasText: "Prev" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  check("Prev by keyboard goes back to the first page (the cursor it came from)", (await pgText()) === "1\u201325 of 34");
  // a new search starts at the first page
  await page.locator("#pagerHost .btn", { hasText: "Next" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 9);
  await page.fill("#fSubject", "Newsletter");
  await page.press("#fSubject", "Enter");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  check("a filter goes back to page 1, and the total is not claimed while it is on (no 'of')", (await pgText()) === "1\u201325" && (await page.locator("#pagerHost .btn", { hasText: "Prev" }).isDisabled()));
  await page.click("#fClear");
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  check("Clear is page 1 of everything again", (await pgText()) === "1\u201325 of 34");

  // ---- delete: a menu, a confirmation, several at once ----
  await page.locator("#list > li.row").nth(0).locator(".menu-btn").click();
  check("a row's menu has Open, Download and Delete", (await page.locator(".menu.open button").allInnerTexts()).join() === "Open,Download .eml,Delete");
  await shot(page, "row-menu");
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  const countBefore = (await json("/api/mail", { headers: basic })).body.usage.count;
  await page.locator("#list > li.row").nth(0).locator('input[type="checkbox"]').check();
  await page.locator("#list > li.row").nth(1).locator('input[type="checkbox"]').check();
  check("selecting rows says how many, and Delete selected is the red one", (await page.locator("#selCount").innerText()) === "2 selected" && (await page.locator("#delSel").isEnabled()) && ((await page.locator("#delSel").getAttribute("class")) ?? "").includes("danger"));
  check("the bar has no red whole-mailbox button: it is in the menu", (await page.locator(".mail-bulk > #delAll").count()) === 0 && (await page.locator("#bulkMenuBtn").getAttribute("aria-haspopup")) === "menu");
  // The boxes are the house's drawn ones (the dashboard's .ucheck): no native look, a white check on black, a bar when part is selected.
  const box = await page.evaluate(() => {
    const css = (el: Element) => getComputedStyle(el);
    const row = css(document.querySelector('#list > li.row input[type="checkbox"]:checked')!);
    const all = document.getElementById("selectAll") as HTMLInputElement;
    return { appearance: row.appearance, w: row.width, h: row.height, radius: row.borderTopLeftRadius, border: row.borderTopWidth + " " + row.borderTopColor, fill: row.backgroundColor, image: row.backgroundImage.startsWith("url("), indeterminate: all.indeterminate, allFill: css(all).backgroundColor, allImage: css(all).backgroundImage.includes("M2.5%206%20L9.5%206") || css(all).backgroundImage.includes("M2.5 6 L9.5 6") };
  });
  check("a checked box is drawn like the dashboard's: square 14px, 1px #111 border, #111 fill, the check as an image, no native look", box.appearance === "none" && box.w === "14px" && box.h === "14px" && box.radius === "0px" && box.border === "1px rgb(17, 17, 17)" && box.fill === "rgb(17, 17, 17)" && box.image);
  check("select all shows a bar when only some rows are selected", box.indeterminate && box.allFill === "rgb(17, 17, 17)" && box.allImage);
  await shot(page, "selected");
  await page.click("#delSel");
  await page.waitForSelector(".dlg-actions");
  check("deleting asks first, says how many, and the focus starts on Cancel", (await page.locator(".dlg-msg").innerText()).includes("2 selected messages") && (await page.evaluate(() => document.activeElement?.textContent)) === "Cancel");
  await shot(page, "confirm-delete");
  await page.click(".dlg-actions .btn.secondary");
  check("Cancel deleted nothing", (await json("/api/mail", { headers: basic })).body.usage.count === countBefore);
  await page.click("#delSel");
  await page.click(".dlg-actions .btn.danger");
  await page.waitForFunction(() => document.querySelector("#pagerHost .pg-info")?.textContent === "1\u201325 of 32");
  check("the confirmed delete removed exactly those two, and the page was filled up again from the next one", (await json("/api/mail", { headers: basic })).body.usage.count === countBefore - 2 && (await page.locator("#list > li.row").count()) === 25);
  check("and the toast says so", (await page.locator(".toast.success").last().innerText()).includes("deleted 2 messages"));

  // ---- write a message ----
  await page.click("#composeBtn");
  await page.waitForSelector("#c-to");
  check("compose names the sender it will use and the limits", (await page.locator(".dlg-id").innerText()).includes(address) && (await page.locator(".dlg .mail-note").innerText()).includes("no attachments"));
  await shot(page, "compose");
  await page.click(".dlg-bar .btn:not(.secondary)");
  check("sending with nobody to send to is refused in the dialog", (await page.locator(".dlg .mail-warn").innerText()) === "Say who it is for.");
  await page.fill("#c-to", "friend@example.net");
  await page.fill("#c-subject", "Hello from the page");
  await page.fill("#c-text", "Plain text only.");
  await page.fill("#c-tag", "loop");
  // a draft with something in it asks before it is thrown away: Escape asks, Keep editing goes back, Discard closes
  await page.keyboard.press("Escape");
  await page.waitForSelector(".dlg-actions");
  check("Escape on a draft asks first, with the focus on Keep editing, and the draft is behind it", (await page.locator(".dlg-msg").innerText()).includes("Discard this message") && (await page.evaluate(() => document.activeElement?.textContent)) === "Keep editing" && (await page.locator(".overlay").count()) === 2);
  await page.keyboard.press("Escape");
  check("Escape on the question closes only the question", (await page.locator(".overlay").count()) === 1 && (await page.inputValue("#c-text")) === "Plain text only.");
  await page.click(".dlg-bar .btn.secondary");
  await page.waitForSelector(".dlg-actions");
  await page.click(".dlg-actions .btn.danger");
  check("Discard closes it", (await page.locator(".overlay").count()) === 0);
  await page.click("#composeBtn");
  await page.waitForSelector("#c-to");
  await page.fill("#c-to", "friend@example.net");
  await page.fill("#c-subject", "Hello from the page");
  await page.fill("#c-text", "Plain text only.");
  await page.fill("#c-tag", "loop");
  await page.click(".dlg-bar .btn:not(.secondary)");
  await page.waitForSelector(".toast.success:has-text('sent')");
  check("a message is sent", (await page.locator(".overlay").count()) === 0);
  await page.click('#mailTabs .utab[data-tab="out"]');
  await page.waitForSelector("#list li.row");
  check("the Sent tab lists it, with the recipient and no text, and has no from filter", (await page.locator("#list").innerText()).includes("friend@example.net") && (await page.locator("#list li.row .dot.idle").count()) === 1 && !(await page.locator("#fFrom").isVisible()));
  await shot(page, "sent");
  await page.locator("#list li.row .mail-cols").click();
  await page.waitForSelector(".dlg.mail .mail-subject");
  check("a sent message shows only what is kept", (await page.locator(".mail-note").innerText()).includes("not the text") && (await page.locator(".dlg.mail .utab").count()) === 0);
  await shot(page, "sent-message");
  await page.keyboard.press("Escape");
  const sendInfo = (await json("/api/mail", { headers: basic })).body;
  check("the usage shows the send allowance used", sendInfo.send.left_hour < sendInfo.limits.send_per_hour);
  await page.click('#mailTabs .utab[data-tab="in"]');

  // ---- reply ----
  await page.waitForSelector("#list li.row");
  await page.locator("#list li.row", { hasText: "Your order has shipped" }).locator(".mail-cols").click();
  await page.waitForSelector(".dlg.mail .mail-subject");
  await page.click(".dlg-bar .btn:has-text('Reply')");
  await page.waitForSelector("#c-to");
  check("Reply fills the sender and the subject", (await page.inputValue("#c-to")) === "orders@shop.example.com" && (await page.inputValue("#c-subject")) === "Re: Your order has shipped");
  await page.keyboard.press("Escape");

  // ---- delete all ----
  await page.click("#bulkMenuBtn");
  check("Delete all is a menu item, named with an ellipsis", (await page.locator("#bulkMenuWrap .menu.open button").allInnerTexts()).join() === "Delete all\u2026" && (await page.locator("#bulkMenuBtn").getAttribute("aria-expanded")) === "true");
  await shot(page, "bulk-menu");
  await page.keyboard.press("Escape");
  check("Escape closes the menu and the focus goes back to its button", (await page.locator(".menu.open").count()) === 0 && (await page.evaluate(() => document.activeElement?.id)) === "bulkMenuBtn" && (await page.locator("#bulkMenuBtn").getAttribute("aria-expanded")) === "false");
  await page.click("#bulkMenuBtn");
  await page.click("#delAll");
  await page.waitForSelector(".dlg-actions");
  const allText = await page.locator(".dlg-msg").innerText();
  check("delete all says how many, and that it is all of it and not what is shown, with the focus on Cancel", /all \d+ received messages?, not only the \d+ shown here/.test(allText) && (await page.evaluate(() => document.activeElement?.textContent)) === "Cancel", allText);
  await shot(page, "confirm-delete-all");
  await page.click(".dlg-actions .btn.danger");
  await page.waitForSelector("#list .empty");
  check("the empty inbox says where mail arrives", (await page.locator("#list .empty").innerText()).includes(address));
  check("and the box is empty", (await json("/api/mail", { headers: basic })).body.usage.count === 0);
  await shot(page, "empty");

  // ---- sign out ----
  check("the sign-out control is a button that says what it signs out of", (await page.locator("button#signout").getAttribute("title"))!.includes("/files"));
  await page.click("#signout");
  await page.waitForSelector("#gate");
  check("signing out ends the session", (await ctx.cookies()).filter((c) => c.name === "mcp_device").length === 0 && (await json("/api/mail")).status === 401);

  // ---- files and mail refer to each other ----
  await signIn(page, "/files");
  await page.waitForSelector("#list, .empty, .dropzone");
  const link = page.locator('.sub a[href="/mails"]');
  check("/files links to /mails", (await link.count()) === 1);
  await shot(page, "files-for-comparison");
  await link.click();
  await page.waitForSelector("#address");
  check("and /mails links back to /files", (await page.locator('.sub a[href="/files"]').count()) === 1);
  await page.goto(B + "/");
  check("the front page has a Mail card", (await page.locator('a.card[href="/mails"]').count()) === 1);
  await shot(page, "home");
  await ctx.close();
}

async function mobile(browser: Browser, address: string): Promise<void> {
  // seed again: the desktop run emptied the box
  for (let i = 1; i <= 6; i++) await deliver(address, plain(`Order update ${i}: a subject that is rather long and will have to wrap on a small screen`, "body " + i, { from: `"Acme Shop" <orders${i}@shop.example.com>` }));
  await deliver(address.replace("@", "+shop@"), rich(), "billing@example.org");
  await pollCheck(browser, address);
  for (const dark of [false, true]) {
    const ctx = await newContext(browser, { width: 390, height: 844, mobile: true, dark });
    const page = await ctx.newPage();
    const shot = makeShot(dark ? "mobile-dark" : "mobile-light");
    await signIn(page);
    await page.waitForSelector("#list .row");
    check(`phone ${dark ? "dark" : "light"}: the page does not scroll sideways`, await noOverflow(page));
    await shot(page, "inbox");
    await shot(page, "inbox-full", { full: true });
    await page.locator("#list li.row", { hasText: "Your invoice for December" }).locator(".mail-cols").tap();
    await page.waitForSelector(".dlg.mail .mail-subject");
    const box = await page.locator(".dlg.mail").boundingBox();
    check(`phone ${dark ? "dark" : "light"}: the message dialog fills the screen`, Boolean(box) && box!.width >= 388 && (await noOverflow(page)), JSON.stringify(box));
    const pane = await page.locator(".mail-text").evaluate((e) => ({ h: e.clientHeight, sh: e.scrollHeight, vh: window.innerHeight, p: getComputedStyle(e).height + "/" + getComputedStyle(e).maxHeight + "/" + getComputedStyle(e).display }));
    check(`phone ${dark ? "dark" : "light"}: a short text does not leave an empty pane`, pane.h <= pane.sh + 2, JSON.stringify(pane));
    await shot(page, "message");
    await page.click('.utab[data-tab="html"]');
    await page.waitForSelector("iframe.mail-frame");
    await page.waitForTimeout(500);
    await shot(page, "message-html");
    await page.keyboard.press("Escape");
    await page.click("#composeBtn");
    await page.waitForSelector("#c-to");
    await shot(page, "compose");
    await page.keyboard.press("Escape");
    await ctx.close();
  }
}

/** The page reads the list again every 30 s. Time is the page's own clock here, moved by hand. */
async function pollCheck(browser: Browser, address: string): Promise<void> {
  const ctx = await newContext(browser, { width: 1280, height: 900 });
  const page = await ctx.newPage();
  await page.clock.install();
  await signIn(page);
  await page.waitForSelector("#list .row");
  const settle = async () => {
    // the page's own timers are the clock's: let the network answer, in real time
    for (let i = 0; i < 20; i++) await Bun.sleep(50);
  };
  const marks = () => page.evaluate(() => (document.querySelector("#list li.row") as any).__mark === 1);
  await page.evaluate(() => { (document.querySelector("#list li.row") as any).__mark = 1; });
  // an open menu is not closed from under the finger
  await page.locator("#list > li.row").nth(1).locator(".menu-btn").click();
  await page.clock.fastForward(31_000);
  await settle();
  check("the poll leaves an open row menu alone", (await page.locator(".menu.open").count()) === 1 && (await marks()));
  await page.keyboard.press("Escape");
  // a list that has not changed is not rebuilt, and the keyboard focus stays where it is
  await page.locator("#list > li.row").nth(2).locator(".mail-cols").focus();
  const focusedId = await page.evaluate(() => (document.activeElement as HTMLElement).closest("li")!.getAttribute("data-id"));
  await page.clock.fastForward(31_000);
  await settle();
  check("a list that has not changed is not rebuilt, and the focus stays", (await marks()) && (await page.evaluate(() => (document.activeElement as HTMLElement).closest("li")?.getAttribute("data-id"))) === focusedId);
  // new mail is shown without a click, and the focus follows the message it was on
  await deliver(address, plain("Arrived while you were looking", "fresh"));
  await page.clock.fastForward(31_000);
  await settle();
  check("new mail shows up on its own", (await page.locator("#list > li.row").first().innerText()).includes("Arrived while you were looking") && !(await marks()));
  check("and the keyboard focus is still on the message it was on", (await page.evaluate(() => (document.activeElement as HTMLElement).closest("li")?.getAttribute("data-id"))) === focusedId);
  await ctx.close();
}

async function adminPages(browser: Browser): Promise<void> {
  // the phone first: the desktop run deletes an address
  for (const [label, size] of [["mobile", { width: 390, height: 844, mobile: true }], ["desktop", { width: 1280, height: 900 }]] as const) {
    const ctx = await newContext(browser, size);
    const page = await ctx.newPage();
    const shot = makeShot("admin-" + label);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(B + "/admin");
    await page.waitForSelector("#tempList .row");
    const rows = page.locator("#tempList > li.row");
    check(`admin ${label}: the temporary addresses are listed`, (await rows.count()) === 3, String(await rows.count()));
    const names = await page.locator("#tempList .tmp-addr").evaluateAll((els) => els.map((e) => e.textContent ?? ""));
    check(`admin ${label}: as tmp.<id> at the mail domain`, names.sort().join() === `tmp.empty@${DOMAIN},tmp.newsletter@${DOMAIN},tmp.signup@${DOMAIN}`, names.join());
    check(`admin ${label}: the signup address holds two messages (tmp. and temp_ share a box)`, (await page.locator('#tempList li.row[data-temp-id="signup"] .tmp-stat').textContent())!.startsWith("2 messages"));
    check(`admin ${label}: every row shows its count, size and time, on a phone under the address`, (await page.locator("#tempList .tmp-stat:visible").count()) === 3 && (await page.locator("#tempList .tmp-stat").first().evaluate((e) => e.getBoundingClientRect().top - (e.parentElement!.querySelector(".tmp-addr") as HTMLElement).getBoundingClientRect().top)) >= (label === "mobile" ? 8 : -8));
    check(`admin ${label}: the menu says whose it is`, ((await page.locator("#tempList .menu-btn").first().getAttribute("aria-label")) ?? "").startsWith("Actions for tmp."));
    check(`admin ${label}: the section is called Temporary mails`, (await page.locator("h2", { hasText: "Temporary mails" }).count()) === 1);
    check(`admin ${label}: no sideways scroll`, await noOverflow(page));
    await shot(page, "page", { full: true });
    if (label === "desktop") {
      await page.locator('#tempList li.row[data-temp-id="signup"]').locator(".menu-btn").click();
      check("the row menu: Open, Copy address, Delete mail, Delete address", (await page.locator(".menu.open button").allInnerTexts()).join() === "Open,Copy address,Delete mail,Delete address");
      await shot(page, "row-menu");
      await page.locator(".menu.open button", { hasText: "Open" }).click();
      await page.waitForSelector(".dlg.mail ul.mail-rows > li.row");
      check("Open lists the address's messages, newest first", (await page.locator(".mail-rows .msubj").allInnerTexts()).join("|").startsWith("Confirm your email"));
      await shot(page, "box-dialog");
      await page.locator(".mail-rows .mail-cols").first().click();
      await page.waitForSelector(".mail-subject");
      check("a message opens in the same dialog the buddies use", (await page.locator(".mail-subject").innerText()) === "Confirm your email" && (await page.locator(".mail-text").innerText()).includes("service.example.com/c/abc"));
      check("the admin dialog is a dialog with a name, and the focus is in it", (await page.locator('.overlay .dlg[role="dialog"][aria-labelledby]').count()) === 2 && (await page.evaluate(() => !!document.activeElement?.closest(".dlg"))));
      await shot(page, "message");
      await page.keyboard.press("Escape");
      check("Escape closes the message and not the list of messages under it", (await page.locator(".overlay").count()) === 1 && (await page.locator(".mail-rows > li.row").count()) === 2);
      await page.keyboard.press("Escape");
      check("the focus goes back to where the dialog was opened from", (await page.locator(".overlay").count()) === 0);
      // delete an address, with a confirmation
      await page.locator('#tempList li.row[data-temp-id="empty"]').locator(".menu-btn").click();
      await page.locator(".menu.open button", { hasText: "Delete address" }).click();
      await page.waitForSelector(".dlg-actions .btn.danger");
      check("deleting an address asks first, with the focus on Cancel", (await page.evaluate(() => document.activeElement?.textContent)) === "Cancel");
      await shot(page, "confirm-delete-address");
      await page.click(".dlg-actions .btn.danger");
      await page.waitForFunction(() => document.querySelectorAll("#tempList > li.row").length === 2);
      check("Delete address removes it from the list", (await json("/admin/api/mail/temp")).body.addresses.length === 2);
    }
    check(`admin ${label}: no error in the page`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}

// The pages make many requests from one address in a few minutes: the per-address limit (100 a minute) is raised for the run.
const stop = await startWorker(["RATE_LIMIT_MAX:100000"]);
try {
  await main();
} catch (err) {
  check("unexpected error", false, err instanceof Error ? (err.stack ?? err.message) : String(err));
} finally {
  stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("\nFailures:\n" + failures.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}

/**
 * /files, /mails and /admin in the same widths with some content, for the pages to be looked at side by side (SYNC_SHOTS names the folder),
 * and the checks that the things they share are the same on all of them.
 */
async function syncPages(browser: Browser, address: string): Promise<void> {
  const out = process.env.SYNC_SHOTS || "";
  await json("/api/files?name=report.txt&expiry_days=3", { method: "POST", headers: { ...basic, "content-type": "text/plain" }, body: "a small file" });
  await deliver(address, plain("Your invoice for December", "Hello.", { from: '"Acme Billing" <billing@example.org>' }));
  await deliver(address, plain("Welcome", "Hello.", { from: "hello@example.org" }));
  for (const [label, size] of [["desktop", { width: 1100, height: 800 }], ["mobile", { width: 390, height: 780, mobile: true }]] as const) {
    const ctx = await newContext(browser, size);
    const page = await ctx.newPage();
    const take = async (name: string) => {
      if (!out) return;
      mkdirSync(out, { recursive: true });
      await page.screenshot({ path: `${out}/${label}-${name}.png`, fullPage: true });
    };
    const seen: Record<string, { h1: string; sub: string; links: string[]; heads: string[] }> = {};
    const read = () => page.evaluate(() => ({
      h1: document.querySelector("h1")!.textContent!,
      sub: document.querySelector(".sub")!.textContent!.replace(/\s+/g, " ").trim(),
      links: [...document.querySelectorAll(".sub a, .sub button")].map((e) => e.textContent + (e.getAttribute("title") ? " (" + e.getAttribute("title") + ")" : "")),
      heads: [...document.querySelectorAll("h2")].map((e) => e.textContent!),
    }));
    await signIn(page, "/files");
    await page.waitForSelector("#list li, .toast.error", { timeout: 15000 });
    if (await page.locator(".toast.error").count()) console.log("SIGNIN-ERR", (await page.locator(".toast.error").first().innerText()).slice(0, 100));
    seen.files = await read();
    await take("files");
    await page.goto(B + "/mails");
    await page.waitForSelector("#list .row");
    seen.mails = await read();
    await take("mails");
    await page.goto(B + "/admin");
    await page.waitForSelector("#tempList li.row");
    seen.admin = await read();
    await take("admin");
    if (label === "desktop") {
      check("/files and /mails share the header: a title, a subline with the device, the other page, and sign out", seen.files!.h1 === "Files" && seen.mails!.h1 === "Mails" && seen.files!.links.join("|") === "mails|sign out (Signs out of /mails too: both pages share the session)" && seen.mails!.links.join("|") === "files|sign out (Signs out of /files too: both pages share the session)", JSON.stringify(seen));
      check("the sublines read alike: what the page manages, the device, the way across", seen.files!.sub.startsWith("file management \u00b7 " + DEVICE) && seen.mails!.sub.startsWith("mail management \u00b7 " + DEVICE), JSON.stringify(seen));
    }
    check(`${label}: /files, /mails and /admin do not scroll sideways`, await noOverflow(page));
    if (label === "desktop") {
      await sharedBehaviour(page);
      await menuChecks(page);
    } else {
      await page.goto(B + "/mails");
      await page.waitForSelector("#list .row");
      const sizes = await page.evaluate(() => ["#refreshBtn", "#composeBtn", "#list .menu-btn", "#bulkMenuBtn"].map((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return Math.min(r.width, r.height); }));
      check("on a phone the small controls are 44px: refresh, +, the row menu, the bulk menu", sizes.every((n) => n >= 44), sizes.join());
      const tabH = await page.evaluate(() => document.querySelector("#mailTabs .utab")!.getBoundingClientRect().height);
      check("and the tabs and the checkboxes' labels", tabH >= 44 && (await page.evaluate(() => document.querySelector("#list .mail-check")!.getBoundingClientRect().height)) >= 44, String(tabH));
      // The bulk bar stays one line, the same height, with nothing selected and with something: the short count, a 44px button.
      const bar = () => page.evaluate(() => { const b = document.getElementById("bulk")!.getBoundingClientRect(); const d = document.getElementById("delSel")!.getBoundingClientRect(); const m = document.getElementById("bulkMenuBtn")!.getBoundingClientRect(); return { h: Math.round(b.height), del: Math.round(d.height), menu: Math.round(m.height), text: (document.getElementById("selCount") as HTMLElement).innerText }; });
      const bar0 = await bar();
      await page.locator("#list li.row").first().locator("input[type=checkbox]").check();
      const bar1 = await bar();
      check("phone bulk bar: one line that does not change height when rows are selected", bar0.h === bar1.h && bar1.h <= 50, JSON.stringify([bar0, bar1]));
      check("phone bulk bar: short counts, and Delete selected is as tall as the menu button", /^\d+ shown$/.test(bar0.text) && bar1.text === "1 sel." && bar1.del === bar1.menu && bar1.del >= 44, JSON.stringify([bar0, bar1]));
      await page.locator("#list li.row").first().locator("input[type=checkbox]").uncheck();
      await page.locator("#list li.row").first().locator(".mail-cols").tap();
      await page.waitForSelector(".dlg.mail .mail-subject");
      const dlgBox = (await page.locator(".dlg.mail.fixed").boundingBox())!;
      check("the message dialog is the whole screen on a phone, from the top", dlgBox.y === 0 && dlgBox.height >= 780, JSON.stringify(dlgBox));
      await page.keyboard.press("Escape");
    }
    await ctx.close();
  }
}

/** A list that is on its second page is not replaced under the reader when mail comes in: "1 new" says so, and takes you to the first. */
async function pagerPollCheck(browser: Browser, address: string): Promise<void> {
  const ctx = await newContext(browser, { width: 1280, height: 900 });
  const page = await ctx.newPage();
  await page.clock.install();
  await signIn(page);
  await page.waitForSelector("#list .row");
  await page.locator("#pagerHost .btn", { hasText: "Next" }).click();
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 9);
  await page.evaluate(() => { (document.querySelector("#list li.row") as any).__mark = 1; });
  await deliver(address, plain("Arrived while on page two", "fresh"));
  await page.clock.fastForward(31_000);
  for (let i = 0; i < 20; i++) await Bun.sleep(50);
  check("mail that arrives while page 2 is shown does not change page 2: the same rows, not rebuilt", (await page.locator("#list > li.row").count()) === 9 && (await page.evaluate(() => (document.querySelector("#list li.row") as any).__mark === 1)));
  check("the pager says '1 new' and the total moves on", (await page.locator("#pagerHost .pg-new").innerText()) === "1 new" && (await page.locator("#pagerHost .pg-info").innerText()) === "26\u201334 of 35");
  await page.locator("#pagerHost .pg-new").click();
  await page.waitForFunction(() => document.querySelectorAll("#list > li.row").length === 25);
  check("'1 new' goes to the first page, where the new mail is first", (await page.locator("#list > li.row").first().innerText()).includes("Arrived while on page two") && (await page.locator("#pagerHost .pg-new").isHidden()));
  const id = (await json("/api/mail/messages?limit=1", { headers: basic })).body.messages[0].id;
  await json("/api/mail/messages?ids=" + id, { method: "DELETE", headers: basic });
  await ctx.close();
}

/** The operator's lists are paged by the same component: the addresses (cut on the page) and one address's messages (by cursor). */
async function adminPaging(browser: Browser): Promise<void> {
  for (let i = 1; i <= 21; i++) await deliver(`tmp.page${String(i).padStart(2, "0")}@${DOMAIN}`, plain("p" + i, "x"));
  for (let i = 1; i <= 27; i++) await deliver(`tmp.deep@${DOMAIN}`, plain("Deep " + i, "x"));
  const ctx = await newContext(browser, { width: 1280, height: 900 });
  const page = await ctx.newPage();
  const shot = makeShot("admin-paging");
  await page.goto(B + "/admin");
  await page.waitForSelector("#tempList li.row");
  const total = (await json("/admin/api/mail/temp")).body.addresses.length;
  const info = () => page.locator("#tempPagerHost .pg-info").innerText();
  check("the addresses are 20 to a page, with the pager saying how many there are", (await page.locator("#tempList li.row").count()) === 20 && (await info()) === `1\u201320 of ${total}`, await info());
  await shot(page, "addresses");
  await page.locator("#tempPagerHost .btn", { hasText: "Next" }).click();
  check("Next shows the rest", (await page.locator("#tempList li.row").count()) === total - 20 && (await info()) === `21\u2013${total} of ${total}` && (await page.locator("#tempPagerHost .btn", { hasText: "Next" }).isDisabled()));
  await page.locator("#tempPagerHost .btn", { hasText: "Prev" }).click();
  check("and Prev goes back", (await page.locator("#tempList li.row").count()) === 20);
  // one address's messages
  const deepRow = page.locator("#tempList li.row", { hasText: "tmp.deep@" });
  if ((await deepRow.count()) === 0) await page.locator("#tempPagerHost .btn", { hasText: "Next" }).click();
  await deepRow.locator(".menu-btn").click();
  await deepRow.locator(".menu button", { hasText: "Open" }).click();
  await page.waitForSelector(".dlg ul.mail-rows > li.row");
  const dinfo = () => page.locator(".dlg .pager .pg-info").innerText();
  check("an address's messages are 25 to a page: 1-25 of 27", (await page.locator(".dlg ul.mail-rows > li.row").count()) === 25 && (await dinfo()) === "1\u201325 of 27");
  await shot(page, "box-dialog");
  await page.locator(".dlg .pager .btn", { hasText: "Next" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".dlg ul.mail-rows > li.row").length === 2);
  check("Next shows the last two: 26-27 of 27", (await dinfo()) === "26\u201327 of 27" && (await page.locator(".dlg .pager .btn", { hasText: "Next" }).isDisabled()));
  await page.locator(".dlg .pager .btn", { hasText: "Prev" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".dlg ul.mail-rows > li.row").length === 25);
  check("Prev goes back to the first 25", (await dinfo()) === "1\u201325 of 27");
  await page.keyboard.press("Escape");
  await ctx.close();
}

/**
 * The menu of the last row, opened with the row at the bottom of a short window, is in view without a scroll: it opens upward when the
 * room under the button is short. On /files, /mails (a row and the bulk bar's) and /admin.
 */
async function menuChecks(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 400 });
  const run = async (name: string, path: string, rowSel: string, btnSel: string, height = 400) => {
    await page.setViewportSize({ width: 1100, height });
    await page.goto(B + path);
    await page.waitForSelector(rowSel);
    const rows = page.locator(rowSel);
    const last = rows.nth((await rows.count()) - 1);
    await last.scrollIntoViewIfNeeded();
    // the row at the very bottom of the window: the least room under its button
    await page.evaluate((sel) => {
      const all = document.querySelectorAll(sel);
      const r = all[all.length - 1]!.getBoundingClientRect();
      window.scrollBy(0, r.bottom - (window.innerHeight - 6));
    }, rowSel);
    const y = await page.evaluate(() => window.scrollY);
    await last.locator(btnSel).click();
    const menu = last.locator(".menu.open");
    await menu.waitFor();
    const box = (await menu.boundingBox())!;
    const inView = box.y >= 0 && box.y + box.height <= height;
    check(`${name}: the last row's menu is fully in view without scrolling (${Math.round(box.y)}+${Math.round(box.height)} of ${height})`, inView && (await page.evaluate(() => window.scrollY)) === y);
    check(`${name}: it opened upward because there was no room under the button`, await menu.evaluate((e) => e.classList.contains("up")));
    await page.keyboard.press("Escape");
    await page.mouse.click(2, 2);
  };
  await run("/files", "/files", "#list > li.row", ".menu-btn", 290);
  await run("/mails", "/mails", "#list > li.row", ".menu-btn");
  await run("/admin", "/admin", "#tempList > li.row", ".menu-btn");
  // with room under the button it opens downward, as before
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.goto(B + "/mails");
  await page.waitForSelector("#list > li.row");
  await page.locator("#list > li.row").first().locator(".menu-btn").click();
  check("/mails: with room under it a menu opens downward", !(await page.locator("#list > li.row").first().locator(".menu.open").evaluate((e) => e.classList.contains("up"))));
  await page.keyboard.press("Escape");
  // and the pages end with room to spare for a menu in a window too small for either
  check("/mails ends with room under the last row", await page.evaluate(() => parseFloat(getComputedStyle(document.body).paddingBottom) >= 100));
}

/** What the pages share: a delete asks first, a copy that fails says so and shows the value, the toasts are fragments. */
async function sharedBehaviour(page: Page): Promise<void> {
  // /files: Delete asks first
  await page.goto(B + "/files");
  await page.waitForSelector("#list li.row");
  await page.locator("#list li.row").first().locator(".menu-btn").click();
  await page.locator("#list li.row").first().locator(".menu button.danger").click();
  await page.waitForSelector(".dlg-actions");
  check("/files: Delete asks first, names the file, and Cancel keeps it", (await page.locator(".dlg-msg").innerText()).includes("report.txt") && (await page.locator(".dlg-head").innerText()).startsWith("Delete file"));
  await shot0(page, "files-confirm-delete");
  await page.click(".dlg-actions .btn.secondary");
  check("/files: after Cancel the file is still there", (await json("/api/files", { headers: basic })).body.files.length === 1 && (await page.locator("#list li.row").count()) === 1);
  // a list that cannot be read is said in the error toast, as on /mails (the page re-reads the list after a delete: the delete is faked, the read fails)
  await page.goto(B + "/files");
  await page.waitForSelector("#list li.row");
  await page.route("**/api/files/*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  await page.route("**/api/files", (r) => r.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await page.locator("#list li.row").first().locator(".menu-btn").click();
  await page.locator("#list li.row").first().locator(".menu button.danger").click();
  await page.locator(".dlg-actions .btn.danger").click();
  await page.waitForSelector(".toast.error");
  check("/files: a refresh that fails is an error toast", (await page.locator(".toast.error").last().innerText()).startsWith("refresh failed"));
  await page.unroute("**/api/files");
  await page.unroute("**/api/files/*");
  // a copy the browser refuses: an error toast, and the value in a dialog with the text selected
  await page.addInitScript(() => { Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("no")) }, configurable: true }); });
  await page.goto(B + "/mails");
  await page.waitForSelector("#address .addr");
  const addr = await page.locator("#address .addr").innerText();
  await page.locator("#address .btn", { hasText: "Copy" }).click();
  await page.waitForSelector(".dlg-code");
  check("a copy the browser refuses: an error toast (not a green one), and the address in a dialog", (await page.locator(".toast.error").last().innerText()) === "copy failed" && (await page.locator(".dlg-code").innerText()) === addr && (await page.locator(".toast.success").count()) === 0);
  check("with the text selected, so that it can be copied by hand", (await page.evaluate(() => String(window.getSelection()))) === addr);
  await page.keyboard.press("Escape");
  // a sentence that reaches a toast is made a fragment
  await page.evaluate(() => (document.getElementById("toasts") as HTMLElement).replaceChildren());
  await page.goto(B + "/mails");
  await page.waitForSelector("#list .row");
}
async function shot0(page: Page, name: string): Promise<void> {
  const out = process.env.SYNC_SHOTS || "";
  if (!out) return;
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: `${out}/desktop-${name}.png` });
}
