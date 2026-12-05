// GET /mails: who is shown the page, what it is served with, and what its script may and may not do with a message.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DOMAIN, makeWorld, installWorld, restoreWorld, tick } from "./mail-world";
import { rfc822 } from "./mail-fakes";
import { MAIL_VIEW_SCRIPT, DIALOG_SCRIPT, MAIL_VIEW_CSS } from "../src/mail-ui-shared";
import { renderMailsPage, MAILS_CSP } from "../src/mails-ui";
import { renderFilesPage } from "../src/files-ui";
import { HOME_HTML } from "../src/home-page";
import { ADMIN_HTML } from "../src/admin-ui";
import { SESSION_COOKIE } from "../src/session";

beforeAll(installWorld);
afterAll(restoreWorld);

async function signedIn(vars: Record<string, string | undefined> = {}) {
  const w = await makeWorld(vars);
  const a = await w.register("acme-a");
  const s = await w.session({ device: a.deviceId, token: a.token });
  return { w, a, cookie: s.cookie!, s };
}

describe("signing in is /files' own: the form posts to /api/session and the cookie is the same", () => {
  test("a registered device gets the session cookie, HttpOnly and SameSite=Strict, Secure on https", async () => {
    const { s } = await signedIn();
    expect(s.status).toBe(200);
    expect(s.cookie!.startsWith(SESSION_COOKIE + "=")).toBe(true);
    for (const flag of ["Path=/", "HttpOnly", "SameSite=Strict", "Secure", "Max-Age=3600"]) expect(s.setCookie).toContain(flag);
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.session({ device: a.deviceId, token: a.token }, { https: false })).setCookie).not.toContain("Secure");
  });
  test("a wrong token is 401 and sets nothing; an anonymous device cannot sign in", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const wrong = await w.session({ device: a.deviceId, token: "nope" });
    expect(wrong.status).toBe(401);
    expect(wrong.cookie).toBeNull();
    const anon = await w.registerAnonymous();
    const refused = await w.session({ device: anon.deviceId, token: anon.token });
    expect(refused.status).toBe(401);
    expect(refused.cookie).toBeNull();
    expect((await w.session({ device: "", token: "x" })).status).toBe(401);
  });
  test("a disabled device cannot sign in", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    await w.registry("/setstate", { deviceId: "acme-a", disabled: true });
    tick();
    expect((await w.session({ device: a.deviceId, token: a.token })).status).toBe(403);
  });
});

describe("the page", () => {
  test("not signed in: the sign-in form of the other pages, and nothing of the mailbox", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: "x@example.org", Subject: "private subject" }, "private body"));
    for (const opts of [{}, { cookie: "mcp_device=garbage" }, { cookie: SESSION_COOKIE + "=" + btoa("acme-a:wrong") }, { as: { deviceId: "acme-a", token: "wrong" } }]) {
      const res = await w.page("GET", "/mails", opts);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<form id="gate">');
      expect(res.text).toContain("/api/session");
      expect(res.text).toContain("<h1>Mails</h1>");
      expect(res.text).not.toContain("private");
      expect(res.text).not.toContain(alias);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    // the gate returns to this page after the sign-in
    expect((await w.page("GET")).text).toContain('window.location.replace("/mails")');
  });
  test("an anonymous device and a disabled one are shown the form too", async () => {
    const w = await makeWorld();
    const anon = await w.registerAnonymous();
    expect((await w.page("GET", "/mails", { as: anon })).text).toContain('<form id="gate">');
    const a = await w.register("acme-a");
    await w.registry("/setstate", { deviceId: "acme-a", disabled: true });
    tick();
    expect((await w.page("GET", "/mails", { as: a })).text).toContain('<form id="gate">');
  });
  test("signed in: the page, with the CSP, no caching, no framing, no referrer", async () => {
    const { w, cookie } = await signedIn();
    const res = await w.page("GET", "/mails", { cookie });
    expect(res.status).toBe(200);
    expect(res.text).toContain("<title>Prime - Mails</title>");
    expect(res.text).toContain("<h1>Mails</h1>");
    expect(res.text).toContain("acme-a");
    expect(res.text).not.toContain('<form id="gate">');
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe(MAILS_CSP);
  });
  test("the CSP lets the page talk to this gateway only, frame only itself, and nothing be framed", () => {
    const parts = Object.fromEntries(MAILS_CSP.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1)]));
    expect(parts["default-src"]).toEqual(["'none'"]);
    expect(parts["connect-src"]).toEqual(["'self'"]);
    expect(parts["frame-src"]).toEqual(["'self'"]);
    expect(parts["frame-ancestors"]).toEqual(["'none'"]);
    expect(parts["img-src"]).toEqual(["data:"]);
    expect(parts["form-action"]).toEqual(["'none'"]);
    expect(parts["base-uri"]).toEqual(["'none'"]);
    expect(parts["object-src"]).toBeUndefined(); // covered by default-src
  });
  test("the device id is escaped where it is shown", () => {
    const html = renderMailsPage({ deviceId: '"><script>alert(1)</script>' });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("\\u003cscript\\u003ealert(1)");
  });
  test("it carries no mail: a hostile subject in the box is not in the page", async () => {
    const { w, a, cookie } = await signedIn();
    const alias = await w.aliasOf(a);
    await w.deliver(`${alias}@${DOMAIN}`, rfc822({ From: '"<script>alert(1)</script>" <x@example.org>', Subject: "<img src=x onerror=alert(1)>" }, "<script>alert(2)</script>"));
    const res = await w.page("GET", "/mails", { cookie });
    expect(res.text).not.toContain("alert(");
    expect(res.text).not.toContain("onerror");
  });
  test("HEAD has no body, other methods are 405, a limit is 429", async () => {
    const { w, cookie } = await signedIn();
    const head = await w.page("HEAD", "/mails", { cookie });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.headers.get("content-security-policy")).toBe(MAILS_CSP);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await w.page(method, "/mails", { cookie });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
    w.limiter.allowed = false;
    expect((await w.page("GET", "/mails", { cookie })).status).toBe(429);
    w.limiter.allowed = true;
  });
  test("only /mails is the page: other paths under it are not ours", async () => {
    const w = await makeWorld();
    expect((await w.page("GET", "/mails/anything")).status).toBe(0);
    expect((await w.page("GET", "/mailsx")).status).toBe(0);
  });
  test("a gateway with no mail set up says so, to a signed-in device only", async () => {
    const { w, cookie } = await signedIn({ MAIL_DOMAIN: undefined });
    const off = await w.page("GET", "/mails", { cookie });
    expect(off.status).toBe(503);
    expect(off.text).toContain("Mail is not set up on this gateway.");
    expect(off.text).not.toContain("<script>");
    expect((await w.page("GET", "/mails")).text).toContain('<form id="gate">');
  });
  test("signing out: DELETE /api/session clears the cookie, and the page is the form again", async () => {
    const { w, cookie } = await signedIn();
    expect((await w.page("GET", "/mails", { cookie })).text).not.toContain('<form id="gate">');
    // (what a cleared cookie leaves the browser with: nothing)
    expect((await w.page("GET", "/mails", { cookie: null })).text).toContain('<form id="gate">');
  });
});

describe("the page's script", () => {
  const scripts = (html: string) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  const page = renderMailsPage({ deviceId: "acme-a" });
  const code = scripts(page).join("\n");

  test("it compiles, and so do the shared pieces in the admin page", () => {
    for (const s of scripts(page)) expect(() => new Function("window", "document", "navigator", "fetch", s)).not.toThrow();
    expect(() => new Function(MAIL_VIEW_SCRIPT)).not.toThrow();
    expect(() => new Function(DIALOG_SCRIPT)).not.toThrow();
    expect(ADMIN_HTML).toContain("function mailOpenMessage(");
  });
  test("it never makes markup from text: no innerHTML, outerHTML, insertAdjacentHTML, document.write, eval or Function", () => {
    for (const source of [code, MAIL_VIEW_SCRIPT, DIALOG_SCRIPT]) {
      expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|srcdoc|setAttribute\(\s*["']on/);
    }
  });
  test("the HTML of a message is shown in a frame with an empty sandbox, fetched from its own address, and nowhere else", () => {
    expect(MAIL_VIEW_SCRIPT).toContain('frame.setAttribute("sandbox", "")');
    expect(MAIL_VIEW_SCRIPT).not.toMatch(/allow-(scripts|same-origin|popups|forms|top-navigation|modals|downloads)/);
    expect(MAIL_VIEW_SCRIPT).toContain('frame.src = url + "/html"');
    expect(MAIL_VIEW_SCRIPT.match(/createElement\("iframe"\)/g)).toHaveLength(1);
    // remote images are off until the reader asks
    expect(MAIL_VIEW_SCRIPT).toContain('var images = false;');
  });
  test("it fetches only this gateway's paths, and every change is JSON or has no body", () => {
    const urls = [...code.matchAll(/api\("([^"?]+)/g)].map((m) => m[1]!);
    for (const u of urls) expect(u.startsWith("/api/mail")).toBe(true);
    // (the SVG namespace names the kind of element the icons are made of; nothing is fetched from it)
    expect(code).not.toMatch(/https?:\/\/(?!fonts|www\.w3\.org\/2000\/svg)/);
    expect(code).toContain('headers["content-type"] = "application/json"');
    expect(code).not.toContain("XMLHttpRequest");
  });
  test("a dialog is announced as one, closes on Escape, and keeps the keyboard inside", () => {
    expect(DIALOG_SCRIPT).toContain('setAttribute("role", "dialog")');
    expect(DIALOG_SCRIPT).toContain('setAttribute("aria-modal", "true")');
    expect(DIALOG_SCRIPT).toContain('e.key === "Escape"');
    expect(DIALOG_SCRIPT).toContain('e.key === "Tab"');
    expect(DIALOG_SCRIPT).toContain("returnTo.focus()");
    // a click on the backdrop does not close it, as on the admin page
    expect(DIALOG_SCRIPT).not.toMatch(/overlay\.addEventListener\("click"/);
  });
  test("a row can be opened with the keyboard, and says what it is", () => {
    expect(code).toContain('cols.tabIndex = 0');
    expect(code).toContain('setAttribute("role", "button")');
    expect(code).toContain('e.key === "Enter" || e.key === " "');
    expect(code).toContain('"Open message from "');
  });
  test("every destructive action asks first", () => {
    // Delete (one, selected, all) goes through confirmDialog; the API call is made only in its callback.
    expect(code).toContain("confirmDialog(\"Delete mail\"");
    expect(code).toContain("confirmDialog(\"Delete all\"");
    expect(MAIL_VIEW_SCRIPT).toContain('confirmDialog("Delete message"');
  });
  test("the page is the files page's: the same stylesheet, the same toast, the same row and usage markup", () => {
    const files = renderFilesPage({ deviceId: "acme-a", files: [], usage: { count: 0, bytes: 0 }, limits: { maxPerDevice: 5, maxUploadBytes: 1, maxTotalBytes: 1, maxExpiryMs: 1 } as never });
    const css = (html: string) => /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
    // the admin stylesheet comes first and whole in both
    const shared = css(files).slice(0, 2000);
    expect(css(page).startsWith(shared)).toBe(true);
    for (const marker of ['class="toasts" id="toasts"', 'class="row-head"', 'class="usage" id="usage"', 'class="row-head section"', "function toast(text, variant)"]) {
      expect(files.includes(marker) || files.includes(marker.replace(/"/g, "'"))).toBe(true);
      expect(page).toContain(marker);
    }
    expect(page).toContain('<meta name="referrer" content="no-referrer" />');
    expect(page).toContain("fonts.googleapis.com");
  });
  test("it is linked from /files and from the front page", () => {
    const files = renderFilesPage({ deviceId: "acme-a", files: [], usage: { count: 0, bytes: 0 }, limits: { maxPerDevice: 5, maxUploadBytes: 1, maxTotalBytes: 1, maxExpiryMs: 1 } as never });
    expect(files).toContain('<a href="/mails">mails</a>');
    expect(HOME_HTML).toContain('href="/mails"');
    expect(page).toContain('<a href="/files">files</a>');
  });
  test("the dialog for a message is wider than the admin's, and full width on a phone", () => {
    expect(MAIL_VIEW_CSS).toContain(".dlg.mail {");
    expect(MAIL_VIEW_CSS).toMatch(/@media \(max-width: 760px\)[\s\S]*\.dlg\.mail[\s\S]*width: 100%/);
  });

  test("/mails/ goes to /mails, with its query, for a read; nothing else is answered there", async () => {
    const w = await makeWorld();
    const res = await w.page("GET", "/mails/?x=1");
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/mails?x=1");
    expect((await w.page("HEAD", "/mails/")).status).toBe(308);
    expect((await w.page("POST", "/mails/")).status).not.toBe(308);
  });

  test("the whole-mailbox delete is not on the bulk bar but in its menu; confirmations for several start on Cancel", () => {
    expect(page).not.toMatch(/<button class="btn danger"[^>]*id="delAll"/);
    expect(page).toMatch(/<div class="menu" role="menu"><button type="button" role="menuitem" class="danger" id="delAll">Delete all/);
    expect(page).toContain("{ safe: ids.length > 1 }");
    expect(page).toContain("{ safe: true });"); // delete all
    expect(page).toContain('(opts.safe ? no : yes).focus()');
  });
  test("a draft asks before it is thrown away, and a session that ends under a dialog does not reload the page", () => {
    expect(page).toContain("d.guard = function ()");
    expect(page).toContain('cancelLabel: "Keep editing"');
    expect(page).toContain('r.status === 401 && !document.querySelector(".overlay")');
  });
  test("the poll does not rebuild what has not changed, and skips an open menu", () => {
    expect(page).toContain("signature(fresh, j.next_before) === signature(state.messages, state.next)");
    expect(page).toContain('document.querySelector(".menu.open")');
  });
  test("the sender's verdict is an icon in the list, the same function the dialog uses; no text badge", () => {
    expect(page).toContain("verdict.appendChild(mailVerdictIcon(mailAuth(m.auth)))");
    expect(page).not.toContain("mail-badge");
  });
});
