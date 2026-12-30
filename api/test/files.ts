// End-to-end test for the temporary-file feature (see src/files-routes.ts).
//
// Boots one local wrangler instance with deliberately tiny limits and an
// miniflare-simulated R2 bucket, so the whole pipeline runs offline:
// Basic auth, streaming upload (known length and chunked), download, Range,
// protected keys, device isolation, all four quotas, and expiry reaping.
//
//   bun test/files.ts

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { runPage, type FakeEl } from "./page-script";
import { port } from "./ports";

const ROOT = import.meta.dir + "/..";
const WRANGLER = ROOT + "/node_modules/.bin/wrangler";
const PORT = port(8819);
const BASE = `http://127.0.0.1:${PORT}`;

// Small enough that the caps are reachable with a few hundred bytes.
const MAX_UPLOAD = 1000;
const MAX_TOTAL = 2500;
const MAX_FILES = 3;
const MAX_EXPIRY_MS = 86400000; // fixtures live a day, so a slow run cannot expire them mid-suite

let pass = 0;
let fail = 0;
const failures: string[] = [];

function ok(name: string): void {
  pass++;
  console.log("PASS " + name);
}
function bad(name: string, why: string): void {
  fail++;
  failures.push(`${name}: ${why}`);
  console.log(`FAIL ${name}: ${why}`);
}
function check(name: string, condition: boolean, why = ""): void {
  if (condition) ok(name);
  else bad(name, why || "assertion failed");
}
function checkIncludes(name: string, haystack: string, needle: string): void {
  check(name, haystack.includes(needle), `${JSON.stringify(needle)} not in ${haystack.slice(0, 160)}`);
}

function basic(deviceId: string, token: string): Record<string, string> {
  return { authorization: "Basic " + btoa(`${deviceId}:${token}`) };
}

const DEMO = basic("demo", "demo");
const OTHER = basic("other", "other");

async function startWorker(port: number, vars: string[] = []): Promise<() => void> {
  // Fresh state per instance, so a previous run's files cannot fill a quota and
  // turn this one red.
  rmSync(ROOT + `/.wrangler/state-${port}`, { recursive: true, force: true });
  const proc = spawn(
    "node",
    [
      WRANGLER, "dev", "--local",
      "-c", ROOT + "/wrangler.dev.toml",
      "--port", String(port), "--ip", "127.0.0.1",
      "--persist-to", ROOT + `/.wrangler/state-${port}`,
      ...vars.flatMap((v) => ["--var", v]),
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );

  // A cold wrangler takes seconds on an idle machine and much longer on a busy
  // one, so wait generously and keep the tail of its output: a timeout that says
  // only "not ready" wastes the whole run.
  const log: string[] = [];
  const keep = (chunk: Buffer) => {
    log.push(chunk.toString());
    while (log.length > 60) log.shift();
  };
  proc.stdout?.on("data", keep);
  proc.stderr?.on("data", keep);

  const startedAt = Date.now();
  // Five minutes: a loaded machine (a browser with dozens of renderers is enough)
  // can stretch a cold start from ~6s to well over a minute.
  for (let i = 0; i < 1200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/admin/api/devices`);
      if (r.status < 500) return () => proc.kill();
    } catch {}
    await Bun.sleep(250);
  }
  proc.kill();
  const waited = Math.round((Date.now() - startedAt) / 1000);
  throw new Error(
    `wrangler did not become ready on ${port} after ${waited}s\n--- its output ---\n${log.join("").slice(-1200)}`,
  );
}

interface UploadResult {
  status: number;
  body: any;
}

async function upload(
  body: BodyInit,
  query: string,
  headers: Record<string, string> = DEMO,
  extra: RequestInit = {},
): Promise<UploadResult> {
  const response = await fetch(`${BASE}/api/files?${query}`, { method: "POST", headers, body, ...extra });
  let parsed: any = {};
  try {
    parsed = await response.json();
  } catch {}
  return { status: response.status, body: parsed };
}

async function listIds(headers: Record<string, string> = DEMO): Promise<string[]> {
  const response = await fetch(BASE + "/api/files", { headers });
  const json = (await response.json()) as { files: { id: string }[] };
  return (json.files ?? []).map((f) => f.id);
}

async function main(): Promise<void> {
  const bytes = (n: number, fill = 0x61) => new Uint8Array(n).fill(fill);
  const small = bytes(100);
  const tooBig = bytes(2000);

  // Register the devices the way the admin UI does.
  for (const id of ["demo", "other"]) {
    const r = await fetch(BASE + "/admin/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: id, token: id }),
    });
    if (!r.ok) throw new Error(`could not register ${id}: ${r.status}`);
  }

  // ---- auth ----
  check("no credentials -> 401", (await fetch(BASE + "/api/files")).status === 401);
  check("wrong password -> 401", (await fetch(BASE + "/api/files", { headers: basic("demo", "nope") })).status === 401);
  check("unregistered device -> 401", (await fetch(BASE + "/api/files", { headers: basic("ghost", "ghost") })).status === 401);
  check("valid credentials -> 200", (await fetch(BASE + "/api/files", { headers: DEMO })).status === 200);

  // ---- trailing slashes land on the page, not on a bare 404 ----
  for (const [from, to] of [["/files/", "/files"], ["/connect/", "/connect"], ["/connect/demo/", "/connect/demo"]]) {
    const r = await fetch(BASE + from, { redirect: "manual" });
    check("GET " + from + " redirects to " + to, r.status === 308 && (r.headers.get("location") ?? "").endsWith(to), r.status + " " + (r.headers.get("location") ?? ""));
  }
  // A POST is not redirected (that path belongs to MCP clients, not pages).
  const posted = await fetch(BASE + "/device/", { method: "POST", redirect: "manual", body: "{}" });
  check("a POST to /device/ is not redirected", posted.status !== 308, String(posted.status));

  // ---- a disabled (deactivated) device is refused everywhere ----
  {
    const set = (disabled: boolean) =>
      fetch(BASE + "/admin/api/devices/other/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled }),
      });
    check("disable a device -> 200", (await set(true)).status === 200);
    const other = basic("other", "other");
    check("disabled: files API -> 403", (await fetch(BASE + "/api/files", { headers: other })).status === 403);
    const gateDisabled = await fetch(BASE + "/files", { headers: other });
    check("disabled: /files page shows the sign-in form (no content)", gateDisabled.status === 200 && (await gateDisabled.text()).includes('id="gate-device"'));
    const mcpDisabled = await fetch(BASE + "/sandbox", { headers: other });
    check("disabled: /sandbox page shows the sign-in form", mcpDisabled.status === 200 && (await mcpDisabled.text()).includes('id="gate-token"'));
    check("disabled: upload -> 403", (await fetch(BASE + "/api/files?name=x&expiry_days=1", { method: "POST", headers: other, body: bytes(10) })).status === 403);
    check("disabled: WebSocket ticket -> 403", (await fetch(BASE + "/sandbox?ticket=1", { method: "POST", headers: { ...other, "x-sandbox": "1" } })).status === 403);
    check("disabled device's own page is unaffected for others", (await fetch(BASE + "/api/files", { headers: DEMO })).status === 200);
    check("re-enable -> 200", (await set(false)).status === 200);
    check("re-enabled: files API -> 200", (await fetch(BASE + "/api/files", { headers: other })).status === 200);
  }

  // ---- upload ----
  const created = await upload(small, "name=hello.txt&expiry_days=1");
  check("upload -> 201", created.status === 201, JSON.stringify(created.body));
  const helloId: string = created.body.file?.id;
  checkIncludes("response carries a download url", JSON.stringify(created.body), `/api/files/${helloId}`);
  check("reported size is the measured size", created.body.file?.size === 100, String(created.body.file?.size));
  check("missing ?name -> 400", (await upload(small, "expiry_days=1")).status === 400);
  check("empty body -> 400", (await fetch(BASE + "/api/files?name=x", { method: "POST", headers: DEMO, body: new Uint8Array(0) })).status === 400);

  // Chunked (unknown length) takes the multipart path.
  const chunkedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(small);
      controller.close();
    },
  });
  const chunked = await upload(chunkedStream, "name=chunked.txt&expiry_days=1", DEMO, { duplex: "half" } as RequestInit);
  check("chunked upload -> 201", chunked.status === 201, JSON.stringify(chunked.body));
  const chunkedId: string = chunked.body.file?.id;

  // ---- size cap ----
  const oversized = await upload(tooBig, "name=big.bin&expiry_days=1");
  check("over the size cap -> 413", oversized.status === 413, JSON.stringify(oversized.body));
  checkIncludes("413 reports the limit", JSON.stringify(oversized.body), "limit_bytes");
  const streamedTooBig = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(tooBig);
      controller.close();
    },
  });
  check(
    "over-cap chunked upload -> 413",
    (await upload(streamedTooBig, "name=big2.bin&expiry_days=1", DEMO, { duplex: "half" } as RequestInit)).status === 413,
  );

  // ---- expiry cap ----
  // Must be well past the configured ceiling, not merely at it: at the ceiling is
  // allowed, and a file that sneaks in here would fill the 3-file quota for
  // everything that follows.
  const filesBeforeRefusals = (await listIds()).length;
  const tooLong = await upload(small, "name=long.bin&expiry_days=30");
  check("expiry beyond the cap -> 400", tooLong.status === 400, String(tooLong.status));
  checkIncludes("the refusal names the ceiling", JSON.stringify(tooLong.body), "expiry exceeds");
  check("expiry in the past -> 400", (await upload(small, "name=past.bin&expiry_days=0")).status === 400);
  check(
    "neither refusal created a file",
    (await listIds()).length === filesBeforeRefusals,
    `${filesBeforeRefusals} -> ${(await listIds()).length}`,
  );

  // ---- download ----
  const download = await fetch(`${BASE}/api/files/${helloId}`, { headers: DEMO });
  check("plain download -> 200", download.status === 200, String(download.status));
  checkIncludes("content-disposition is an attachment", download.headers.get("content-disposition") ?? "", "attachment");
  check("downloaded bytes match", (await download.arrayBuffer()).byteLength === 100);
  const ranged = await fetch(`${BASE}/api/files/${helloId}`, { headers: { ...DEMO, range: "bytes=0-4" } });
  check("ranged download -> 206", ranged.status === 206, String(ranged.status));
  checkIncludes("content-range present", ranged.headers.get("content-range") ?? "", "bytes 0-4/");
  check("unknown id -> 404", (await fetch(`${BASE}/api/files/${"0".repeat(32)}`, { headers: DEMO })).status === 404);
  // Every page is titled "Prime - ...", the download page and the not-found page too.
  const dlPage = await (await fetch(`${BASE}/files/${helloId}`)).text();
  checkIncludes("the download page's title has the Prime prefix", dlPage, "<title>Prime - Download ");
  checkIncludes("so does the page for a file that is not there", await (await fetch(`${BASE}/files/${"0".repeat(32)}`)).text(), "<title>Prime - File not available</title>");
  check("malformed id -> 400", (await fetch(`${BASE}/api/files/nope`, { headers: DEMO })).status === 400);
  check("chunked content round-trips", (await (await fetch(`${BASE}/api/files/${chunkedId}`, { headers: DEMO })).arrayBuffer()).byteLength === 100);

  // ---- end-to-end encrypted files: opaque bytes and metadata, headers round-trip ----
  {
    const cipher = bytes(120, 0x5a);
    const meta = "Z".repeat(48);
    const encUpload = await fetch(`${BASE}/api/files?name=encrypted-deadbeef&expiry_days=1`, {
      method: "POST",
      headers: { ...DEMO, "content-type": "application/vnd.prime.e2ee", "x-prime-file-e2ee": "1", "x-prime-file-e2ee-meta": meta },
      body: cipher,
    });
    const encBody: any = await encUpload.json().catch(() => ({}));
    const encId: string = encBody.file?.id;
    check("encrypted upload -> 201", encUpload.status === 201, JSON.stringify(encBody).slice(0, 200));
    check("the record carries e2ee and the opaque metadata", encBody.file?.e2ee === true && encBody.file?.e2ee_meta === meta, JSON.stringify(encBody.file));
    const encDown = await fetch(`${BASE}/api/files/${encId}`, { headers: DEMO });
    check("encrypted download headers round-trip", encDown.headers.get("x-prime-file-e2ee") === "1" && encDown.headers.get("x-prime-file-e2ee-meta") === meta, String(encDown.headers.get("x-prime-file-e2ee-meta")));
    check("encrypted bytes are stored unchanged", new Uint8Array(await encDown.arrayBuffer()).every((b) => b === 0x5a));
    const encList: any = await (await fetch(`${BASE}/api/files`, { headers: DEMO })).json();
    check("the list exposes the opaque metadata", encList.files.some((f: any) => f.id === encId && f.e2ee === true && f.e2ee_meta === meta));
    const badMeta = await fetch(`${BASE}/api/files?name=encrypted-bad&expiry_days=1`, {
      method: "POST",
      headers: { ...DEMO, "content-type": "application/vnd.prime.e2ee", "x-prime-file-e2ee": "1", "x-prime-file-e2ee-meta": "not base64!" },
      body: cipher,
    });
    check("an invalid E2EE metadata header -> 400", badMeta.status === 400, String(badMeta.status));
    await fetch(`${BASE}/api/files/${encId}`, { method: "DELETE", headers: DEMO });
  }

  // ---- protected files: the key travels in a header, never in the URL ----
  const protectedUpload = await upload(small, "name=secret.txt&expiry_days=1&key=sesame");
  const secretId: string = protectedUpload.body.file?.id;
  check("protected upload -> 201", protectedUpload.status === 201);
  check(
    "the API download url carries no key",
    !String(protectedUpload.body.file?.download_url ?? "").includes("sesame"),
    String(protectedUpload.body.file?.download_url),
  );
  check(
    "the shareable page url carries no key either",
    !String(protectedUpload.body.file?.page_url ?? "").includes("sesame"),
    String(protectedUpload.body.file?.page_url),
  );
  check("no key -> 401", (await fetch(`${BASE}/api/files/${secretId}`)).status === 401);
  check(
    "a query-string key is NOT accepted by the API",
    (await fetch(`${BASE}/api/files/${secretId}?key=sesame`)).status === 401,
  );
  check(
    "wrong header key -> 401",
    (await fetch(`${BASE}/api/files/${secretId}`, { headers: { "X-File-Key": "nope" } })).status === 401,
  );
  check(
    "right header key -> 200",
    (await fetch(`${BASE}/api/files/${secretId}`, { headers: { "x-file-key": "sesame" } })).status === 200,
  );
  check("the 401 explains the header", (await (await fetch(`${BASE}/api/files/${secretId}`)).text()).includes("X-File-Key"));
  check("owner bypasses the key", (await fetch(`${BASE}/api/files/${secretId}`, { headers: DEMO })).status === 200);

  // The page still accepts ?key= (a browser navigation cannot set a header) and
  // then hands it to the API as a header instead of putting it back in a URL.
  const lockedPage = await fetch(`${BASE}/files/${secretId}`);
  const lockedHtml = await lockedPage.text();
  check("locked page renders -> 200", lockedPage.status === 200);
  checkIncludes("locked page asks for the key", lockedHtml, 'id="keyForm"');
  // The control that fetches the file is drawn as the download icon, not a bare
  // arrow - it does the same job as the button an unprotected file gets.
  checkIncludes("the unlock control is the download button", lockedHtml, 'class="dl" type="submit"');
  check("locked page does not leak the key", !lockedHtml.includes("sesame"));
  // A key in the URL must not unlock anything: the link is shareable, the key is
  // not, so a URL key is ignored exactly like a wrong one.
  const urlKeyPage = await fetch(`${BASE}/files/${secretId}?key=sesame`);
  const urlKeyHtml = await urlKeyPage.text();
  checkIncludes("a key in the URL does not unlock the page", urlKeyHtml, 'id="keyForm"');
  check("a key in the URL is not echoed into the page", !urlKeyHtml.includes("sesame"));

  // The owner, whose credentials authorise them, does get the download control -
  // and still without the key appearing anywhere in the page.
  const ownerPage = await fetch(`${BASE}/files/${secretId}`, { headers: DEMO });
  const ownerHtml = await ownerPage.text();
  checkIncludes("the owner's page offers a download control", ownerHtml, 'id="dlBtn"');
  check("the owner's page carries no key either", !ownerHtml.includes("sesame"));
  checkIncludes("the download script can send a key header", ownerHtml, "X-File-Key");

  // The download page leads with a padlock instead of a status dot, and no longer
  // spells out "(protected)" in a column of its own.
  checkIncludes("a protected file shows a padlock", urlKeyHtml, 'title="protected"');
  check("the (protected) label is gone", !urlKeyHtml.includes("(protected)"));
  check("the download page has no key column", !urlKeyHtml.includes('class="fkey'));
  // Its prompt reads like the management page's key box: no box, just an underline.
  const kformRule = /.kform input \{([^}]*)\}/.exec(urlKeyHtml)?.[1] ?? "";
  check("the prompt input has no border box", !kformRule.includes("border: 1px"), kformRule.trim().slice(0, 80));

  // ---- changing a key after the fact ----
  const patch = (body: unknown, headers = DEMO) =>
    fetch(`${BASE}/api/files/${secretId}`, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const rotated = await patch({ key: "rotated" });
  const rotatedBody: any = await rotated.json();
  check("PATCH rotates the key -> 200", rotated.status === 200, JSON.stringify(rotatedBody).slice(0, 120));
  check("the old key no longer works", (await fetch(`${BASE}/api/files/${secretId}`, { headers: { "X-File-Key": "sesame" } })).status === 401);
  check("the new key works", (await fetch(`${BASE}/api/files/${secretId}`, { headers: { "X-File-Key": "rotated" } })).status === 200);

  const clearedKey = await patch({ key: "" });
  const clearedBody: any = await clearedKey.json();
  check("PATCH clears the key -> 200", clearedKey.status === 200, JSON.stringify(clearedBody).slice(0, 120));
  check("a cleared file downloads without a key", (await fetch(`${BASE}/api/files/${secretId}`)).status === 200);
  check("a cleared file is no longer protected", clearedBody.file?.protected === false, JSON.stringify(clearedBody.file?.protected));

  const foreign = await patch({ key: "mine" }, OTHER);
  check("another device cannot change the key", foreign.status === 404, String(foreign.status));
  const badKey = await patch({ key: "x".repeat(300) });
  check("an over-long key -> 400", badKey.status === 400, String(badKey.status));

  // Put it back so the later page assertions still see a protected file.
  await patch({ key: "sesame" });

  // ---- device isolation ----
  check("another device sees none of these files", (await listIds(OTHER)).length === 0);
  check("another device cannot delete them", (await fetch(`${BASE}/api/files/${helloId}`, { method: "DELETE", headers: OTHER })).status === 200);
  check("the file survives that attempt", (await fetch(`${BASE}/api/files/${helloId}`, { headers: DEMO })).status === 200);

  // ---- pages ----
  // The pages ask for the pair in their own form instead of a Basic-auth prompt,
  // and send none of their content until it checks out.
  const gate = await fetch(BASE + "/files");
  const gateHtml = await gate.text();
  check("GET /files without auth -> the sign-in form", gate.status === 200 && gateHtml.includes('id="gate-device"') && gateHtml.includes('id="gate-token"'));
  check("...and no file content", !gateHtml.includes("__FILES__") && !gateHtml.includes("dropzone"));
  const mcpGate = await fetch(BASE + "/sandbox");
  check("GET /sandbox without auth -> the sign-in form", mcpGate.status === 200 && (await mcpGate.text()).includes('id="gate-device"'));
  // signing in sets a cookie the pages then accept
  const signIn = await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "demo", token: "demo" }) });
  const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0];
  check("POST /api/session -> 200 + HttpOnly cookie", signIn.status === 200 && /mcp_device=/.test(cookie) && /HttpOnly/.test(signIn.headers.get("set-cookie") ?? ""), String(signIn.status));
  const withCookie = await fetch(BASE + "/files", { headers: { cookie } });
  const withCookieHtml = await withCookie.text();
  check("the cookie renders the real page", withCookie.status === 200 && withCookieHtml.includes("__FILES__"), String(withCookie.status));
  check("...and the files API accepts it too", (await fetch(BASE + "/api/files", { headers: { cookie } })).status === 200);
  check(
    "a cross-site mutation with the session cookie is refused",
    (await fetch(BASE + "/api/files?name=csrf.txt", { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site", "content-type": "application/octet-stream" }, body: "x" })).status === 403 &&
      (await fetch(BASE + "/api/files/" + "a".repeat(32), { method: "DELETE", headers: { cookie, origin: "https://evil.example" } })).status === 403 &&
      (await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ device: "demo", token: "demo" }) })).status === 403,
  );
  check("a wrong pair -> 401", (await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "demo", token: "nope" }) })).status === 401);
  check("a form-shaped sign-in is refused -> 415", (await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ device: "demo", token: "demo" }) })).status === 415);
  check("an unknown device -> 401", (await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "ghost", token: "x" }) })).status === 401);
  check("a disabled device -> 403", (await (async () => {
    await fetch(BASE + "/admin/api/devices/other/state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled: true }) });
    const r = await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "other", token: "other" }) });
    await fetch(BASE + "/admin/api/devices/other/state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ disabled: false }) });
    return r;
  })()).status === 403);
  // A session belongs to one device: it opens that device's pages only.
  const otherCookie = (((await (await fetch(BASE + "/api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "demo", token: "demo" }) })).headers.get("set-cookie")) ?? "").split(";")[0]);
  const otherPage = await fetch(BASE + "/connect/other", { headers: { cookie: otherCookie, accept: "text/html" } });
  const otherHtml = await otherPage.text();
  check("a session for one device does not open another device's sandbox page", otherPage.status === 200 && otherHtml.includes('id="gate-device"') && otherHtml.includes('value="other"') && !otherHtml.includes('id="connect"'));
  check("GET /api/session without a cookie -> 401", (await fetch(BASE + "/api/session")).status === 401);
  const probe = await fetch(BASE + "/api/session", { headers: { cookie } });
  const probeBody = (await probe.json()) as { ok?: boolean; device?: string };
  check("GET /api/session with the cookie -> who is signed in", probe.status === 200 && probeBody.ok === true && probeBody.device === "demo", JSON.stringify(probeBody));
  const out = await fetch(BASE + "/api/session", { method: "DELETE", headers: { cookie } });
  check("DELETE /api/session clears it", out.status === 200 && /Max-Age=0/.test(out.headers.get("set-cookie") ?? ""));
  const page = await fetch(BASE + "/files", { headers: DEMO });
  const pageHtml = await page.text();
  check("GET /files -> 200", page.status === 200);
  checkIncludes("page names the device", pageHtml, "file management &middot; demo");
  checkIncludes("page embeds the file list", pageHtml, "hello.txt");
  checkIncludes("page has the upload control", pageHtml, 'id="picker"');
  // The page is just the list and the + button: expiry is an ordering, not a
  // filter, and both key and expiry stay REST-API options.
  check("page has no expiry control", !pageHtml.includes('id="days"'));
  check("page has no protection-key input", !pageHtml.includes('id="key"') && !pageHtml.includes("optional protection key"));
  checkIncludes("rows show the file size", pageHtml, "fsize");
  // The owner can still share or download a protected file, but the key itself is
  // never rendered back at them.
  checkIncludes("protected keys are masked in the list", pageHtml, "\u2022\u2022\u2022\u2022\u2022\u2022");
  // A file row carries four columns plus a menu, so the page needs the 720px column
  // every page has or the filename collapses to an ellipsis.
  checkIncludes("files pages are wider than the admin page", pageHtml, "width: 720px");
  // CSS source order decides between rules of equal specificity: a media query
  // placed before the rules it overrides silently does nothing. That bug shipped
  // once and only showed up in a screenshot, so pin the ordering down here.
  check(
    "narrow-screen overrides come after the rules they override",
    pageHtml.lastIndexOf("@media (max-width: 760px)") > pageHtml.indexOf(".fname {"),
    "the mobile block must be last in the stylesheet",
  );

  // ---- the page's own JavaScript, actually executed ----
  // The page code is assembled inside strings, so tsc cannot see a reference to
  // something that no longer exists - and two such bugs shipped before this
  // existed. Running it in a fake DOM turns them into failures here.
  const ui = runPage(pageHtml);
  check("the page script runs without throwing", ui.errors.length === 0, ui.errors.join(" | "));

  ui.pick({ name: "queued.bin", size: 1000, type: "application/octet-stream" });
  const box = ui.els.list!.descendants().find((n) => n.dataset.qid);
  check("choosing a file queues a card", Boolean(box), "no queued row with a qid");
  checkIncludes("the queued card shows its size", box?.descendants().map((c) => c.textContent).join(" ") ?? "", "1000 B");

  const menuEl = box!.descendants().find((n) => n.classList.contains("menu"));
  box!.descendants().find((n) => n.classList.contains("menu-btn"))!.click();
  check("clicking the menu button opens the menu", menuEl!.classList.contains("open"), menuEl!.className);

  let threw: string | null = null;
  try {
    ui.menuClick(box!, "Upload");
  } catch (err) {
    threw = err instanceof Error ? err.message : String(err);
  }
  check("choosing a menu entry closes the menu", !menuEl!.classList.contains("open"), menuEl!.className);
  check("clicking Upload does not throw", threw === null, threw ?? "");
  const request = ui.requests[0];
  check("it posts to the files API", Boolean(request) && request!.method === "POST" && request!.url.startsWith("/api/files?name=queued.bin"), JSON.stringify(request?.url));
  check("it uploads the chosen file", request?.body instanceof Object && (request?.body as { name?: string }).name === "queued.bin");

  // Halfway through, the card itself should be half filled.
  request!.upload.onprogress?.({ lengthComputable: true, loaded: 500, total: 1000 });
  checkIncludes("progress paints the card", box!.style.background ?? "", "50%");
  checkIncludes("the upload is announced by a toast", ui.els.toasts!.descendants().map((n) => n.textContent).join(" "), "uploading queued.bin");

  // Clicking a menu entry must close the menu (it stayed open before).
  const uploadMenu = box!.descendants().find((n) => n.classList.contains("menu"));
  check("the row has a menu", Boolean(uploadMenu));

  // ---- the + card: click to choose, or drop files onto it ----
  // A fresh run so this does not disturb the harness above.
  const dz = runPage(pageHtml);
  const findZone = () => dz.els.list!.descendants().find((n) => n.classList.contains("dropzone"));
  check("no + card is shown until asked for", findZone() === undefined);

  dz.els.addBtn!.click();
  const zone = findZone();
  check("+ adds the drop card", Boolean(zone), "no .dropzone after clicking +");
  check("the card invites a click or a drop", (zone?.textContent ?? "").length > 0, zone?.textContent);

  zone!.click();
  check("clicking the card opens the file picker", dz.els.picker!.clicked > 0, String(dz.els.picker!.clicked));

  // Dropping is the other way in: each dropped file becomes its own card.
  zone!.fire("dragover", { preventDefault() {}, dataTransfer: { files: [] } });
  check("dragging over highlights the card", zone!.classList.contains("over"), zone!.className);
  zone!.fire("drop", {
    preventDefault() {},
    dataTransfer: { files: [{ name: "dropped-a.bin", size: 10 }, { name: "dropped-b.bin", size: 20 }] },
  });
  const queuedNames = dz.els.list!.descendants().filter((n) => n.dataset.qid).map(
    (row) => row.descendants().find((c) => c.classList.contains("fname"))?.textContent ?? "",
  );
  check("dropping files queues a card each", queuedNames.length === 2, JSON.stringify(queuedNames));
  checkIncludes("the queued cards are named", JSON.stringify(queuedNames), "dropped-a.bin");
  check("the card stays for more files", Boolean(findZone()));

  dz.els.addBtn!.click();
  check("+ again puts the card away", findZone() === undefined);

  // Delete asks first, in the page's own dialog (the browser check clicks through it): until it is answered nothing is sent.
  const del = runPage(pageHtml);
  const delButton = del.els.list!.descendants().find((n) => n.tag === "button" && n.textContent === "Delete");
  check("a file row offers Delete", Boolean(delButton));
  delButton!.click();
  check(
    "Delete asks first: no request goes out until the dialog is answered",
    !del.fetches.some((f) => f.method === "DELETE"),
    JSON.stringify(del.fetches.map((f) => f.method)),
  );

  // ---- editing a protection key in place ----
  const keyBoxes = ui.els
    .list!.descendants()
    .filter((n) => n.tag === "input" && n.classList.contains("fkey"));
  check("file rows have an editable key box", keyBoxes.length >= 1, String(keyBoxes.length));
  check("a queued row's key box is read-only", box!.descendants().some((n) => n.classList.contains("fkey") && n.readOnly));

  // Two separate words on purpose: the admin page already uses Save for "commit
  // my edits", so the file action must not borrow it.
  const menuLabels = ui.els.list!.descendants().filter((n) => n.tag === "button").map((n) => n.textContent);
  check(
    "a file row offers Download and Save as separate actions",
    menuLabels.includes("Download") && menuLabels.includes("Save"),
    JSON.stringify(menuLabels),
  );

  // Choosing Download streams that file from the API.
  ui.window.location = "";
  ui.els.list!.descendants().find((n) => n.tag === "button" && n.textContent === "Download")!.click();
  checkIncludes("Download streams the file", String(ui.window.location ?? ""), "/api/files/");

  const maskedKey = keyBoxes.find((n) => n.value.includes("\u2022"));
  check("a protected file shows a mask, not the key", Boolean(maskedKey), JSON.stringify(keyBoxes.map((b) => b.value)));

  // The Save in the same row as the key box under test.
  const rowOf = (el: FakeEl) => ui.els.list!.descendants().find((n) => n.classList.contains("row") && n.descendants().includes(el));
  const saveOf = (el: FakeEl) => rowOf(el)?.descendants().find((n) => n.tag === "button" && n.textContent === "Save");

  check("Save starts disabled", saveOf(maskedKey!)?.disabled === true, String(saveOf(maskedKey!)?.disabled));

  ui.fetches.length = 0;
  maskedKey!.value = "fresh-key";
  maskedKey!.fire("input");
  check("editing the key enables Save", saveOf(maskedKey!)?.disabled === false, String(saveOf(maskedKey!)?.disabled));

  maskedKey!.blur();
  check("blurring alone saves nothing", ui.fetches.length === 0, JSON.stringify(ui.fetches.map((f) => f.method)));

  saveOf(maskedKey!)!.click();
  const keyPatch = ui.fetches.find((f) => f.method === "PATCH");
  check("clicking Save sends the PATCH", Boolean(keyPatch), JSON.stringify(ui.fetches.map((f) => f.method)));
  checkIncludes("the PATCH carries the new key", String(keyPatch?.body ?? ""), "fresh-key");

  // Clearing the box is a change too.
  ui.fetches.length = 0;
  maskedKey!.value = "";
  maskedKey!.fire("input");
  check("clearing the box enables Save", saveOf(maskedKey!)?.disabled === false, String(saveOf(maskedKey!)?.disabled));
  saveOf(maskedKey!)!.click();
  const cleared = ui.fetches.find((f) => f.method === "PATCH");
  check("clearing the box removes the protection", cleared?.body === '{"key":""}', String(cleared?.body));

  // An untouched mask is not a change, so Save stays inert.
  ui.fetches.length = 0;
  maskedKey!.value = "\u2022\u2022\u2022\u2022\u2022\u2022";
  maskedKey!.fire("input");
  check("an untouched mask leaves Save disabled", saveOf(maskedKey!)?.disabled === true, String(saveOf(maskedKey!)?.disabled));
  saveOf(maskedKey!)!.click();
  check("a disabled Save sends nothing", ui.fetches.length === 0, JSON.stringify(ui.fetches.map((f) => f.method)));

  // A failure must tint the card rather than only writing a line.
  const failing = runPage(pageHtml);
  failing.pick({ name: "bad.bin", size: 1000 });
  failing.menuClick(failing.els.list!.descendants().find((n) => n.dataset.qid)!, "Upload");
  const badRequest = failing.requests[0]!;
  (badRequest.xhr as { status: number }).status = 413;
  (badRequest.xhr as { responseText: string }).responseText = JSON.stringify({ error: "file too large" });
  badRequest.onload?.();
  checkIncludes("a failed upload tints its card", failing.els.list!.descendants().find((n) => n.dataset.qid)?.style.background ?? "", "#fee2e2");
  checkIncludes("a failed upload explains itself in a toast", failing.els.toasts!.descendants().map((n) => n.textContent).join(" "), "file too large");
  const downloadPage = await fetch(`${BASE}/files/${helloId}`);
  const downloadHtml = await downloadPage.text();
  check("GET /files/{id} -> 200", downloadPage.status === 200);
  checkIncludes("download page shows the name", downloadHtml, "hello.txt");
  checkIncludes("download page links the bytes", downloadHtml, `/api/files/${helloId}`);
  checkIncludes("an unprotected file shows an open padlock", downloadHtml, 'title="no key needed"');
  checkIncludes("pages carry a no-referrer policy", page.headers.get("referrer-policy") ?? "", "no-referrer");
  checkIncludes("downloads are sniff-proof", download.headers.get("x-content-type-options") ?? "", "nosniff");
  checkIncludes("pages are sniff-proof", page.headers.get("x-content-type-options") ?? "", "nosniff");
  check("unknown page -> 404", (await fetch(`${BASE}/files/${"0".repeat(32)}`)).status === 404);

  // ---- delete ----
  // helloId has been downloaded several times by now, so the worker's owner
  // cache holds it: deletion must still win over that cache.
  check(
    "repeat downloads still resolve after caching",
    (await fetch(`${BASE}/api/files/${helloId}`, { headers: DEMO })).status === 200,
  );
  check("delete -> 200", (await fetch(`${BASE}/api/files/${helloId}`, { method: "DELETE", headers: DEMO })).status === 200);
  check("deleted file -> 404", (await fetch(`${BASE}/api/files/${helloId}`, { headers: DEMO })).status === 404);
  check("deleted page -> 404", (await fetch(`${BASE}/files/${helloId}`)).status === 404);

  // ---- per-device file cap ----
  for (const id of await listIds()) await fetch(`${BASE}/api/files/${id}`, { method: "DELETE", headers: DEMO });
  for (let i = 0; i < MAX_FILES; i++) {
    const r = await upload(small, `name=cap${i}.bin&expiry_days=1`);
    check(`cap file ${i + 1} accepted`, r.status === 201, JSON.stringify(r.body));
  }
  const overFiles = await upload(small, "name=cap-extra.bin&expiry_days=1");
  check("one file too many -> 409", overFiles.status === 409, JSON.stringify(overFiles.body));
  checkIncludes("409 explains the limit", JSON.stringify(overFiles.body), "file limit reached");

  // ---- the quota check is atomic under concurrency ----
  // The check-then-insert lives in one Durable Object operation, so a burst must
  // not be able to exceed the cap. Fired together, `MAX_FILES + 3` uploads have
  // to produce exactly MAX_FILES successes.
  for (const id of await listIds()) await fetch(`${BASE}/api/files/${id}`, { method: "DELETE", headers: DEMO });
  const burst = await Promise.all(
    Array.from({ length: MAX_FILES + 3 }, (_, i) => upload(small, `name=race${i}.bin&expiry_days=1`)),
  );
  const accepted = burst.filter((r) => r.status === 201).length;
  const refused = burst.filter((r) => r.status === 409).length;
  check(
    `${MAX_FILES + 3} concurrent uploads stop exactly at the ${MAX_FILES}-file cap`,
    accepted === MAX_FILES && refused === 3,
    `201s=${accepted} 409s=${refused} other=${burst.length - accepted - refused}`,
  );

  // ---- total-bytes cap ----
  for (const id of await listIds()) await fetch(`${BASE}/api/files/${id}`, { method: "DELETE", headers: DEMO });
  const nineHundred = bytes(900);
  check("900 B accepted", (await upload(nineHundred, "name=t1.bin&expiry_days=1")).status === 201);
  check("second 900 B accepted", (await upload(nineHundred, "name=t2.bin&expiry_days=1")).status === 201);
  const overTotal = await upload(nineHundred, "name=t3.bin&expiry_days=1");
  check("third would pass the total cap -> 413", overTotal.status === 413, JSON.stringify(overTotal.body));

  // ---- expiry reaping ----
  for (const id of await listIds()) await fetch(`${BASE}/api/files/${id}`, { method: "DELETE", headers: DEMO });
  const expiring = await upload(small, "name=gone.bin&expires_in=1");
  const expiringId: string = expiring.body.file?.id;
  check("short-lived upload -> 201", expiring.status === 201);
  check("visible before expiry", (await fetch(`${BASE}/api/files/${expiringId}`, { headers: DEMO })).status === 200);
  await Bun.sleep(2500);
  check("gone from the list after expiry", !(await listIds()).includes(expiringId));
  check("download after expiry -> 404", (await fetch(`${BASE}/api/files/${expiringId}`, { headers: DEMO })).status === 404);
  check("page after expiry -> 404", (await fetch(`${BASE}/files/${expiringId}`)).status === 404);
  check("the slot is reusable after expiry", (await upload(small, "name=after.bin&expires_in=1")).status === 201);

  // ---- multipart boundaries ----
  // The tiny limits above cannot exercise a body larger than one R2 part, so a
  // second instance runs with the real defaults. The body is pushed in odd-sized
  // chunks so they straddle the 5 MiB part boundaries, which is exactly the
  // copying loop in putChunked that a single-part upload never reaches.
  const BIG_PORT = port(8822);
  const BIG_BASE = `http://127.0.0.1:${BIG_PORT}`;
  const stopBig = await startWorker(BIG_PORT);
  try {
    await fetch(BIG_BASE + "/admin/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "demo", token: "demo" }),
    });

    const PART = 5 * 1024 * 1024;
    const total = PART * 2 + 12345; // two full parts and a short tail
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i++) payload[i] = (i * 31 + 7) & 0xff;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let offset = 0;
        while (offset < total) {
          const size = Math.min(700_000, total - offset);
          controller.enqueue(payload.subarray(offset, offset + size));
          offset += size;
        }
        controller.close();
      },
    });

    const bigUpload = await fetch(`${BIG_BASE}/api/files?name=multipart.bin&expiry_days=1`, {
      method: "POST",
      headers: DEMO,
      body: stream,
      duplex: "half",
    } as RequestInit);
    const bigJson: any = await bigUpload.json().catch(() => ({}));
    check("chunked upload spanning three parts -> 201", bigUpload.status === 201, JSON.stringify(bigJson).slice(0, 200));
    check("reported size is the full body", bigJson.file?.size === total, `${bigJson.file?.size} vs ${total}`);

    const bigDown = await fetch(`${BIG_BASE}/api/files/${bigJson.file?.id}`, { headers: DEMO });
    const received = new Uint8Array(await bigDown.arrayBuffer());
    let identical = received.length === total;
    if (identical) {
      for (let i = 0; i < total; i++) {
        if (received[i] !== payload[i]) {
          identical = false;
          break;
        }
      }
    }
    check(`all parts reassemble byte-identically (${(total / 1048576).toFixed(1)} MiB)`, identical, `${received.length} bytes`);

    // ---- the list is ordered by expiry, earliest first ----
    // Uploaded out of order on purpose: the list must lead with whatever expires
    // soonest, not with the newest upload.
    for (const [name, days] of [["sort-3d.bin", 3], ["sort-7d.bin", 7], ["sort-1d.bin", 1]] as const) {
      const r = await fetch(`${BIG_BASE}/api/files?name=${name}&expiry_days=${days}`, { method: "POST", headers: DEMO, body: small });
      check(`${name} uploaded`, r.status === 201, String(r.status));
    }
    const listed = ((await (await fetch(`${BIG_BASE}/api/files`, { headers: DEMO })).json()) as any).files as {
      name: string;
      expires_at: string;
    }[];
    const expiries = listed.map((f) => Date.parse(f.expires_at));
    // The whole list must be non-decreasing by expiry, whatever else is in it...
    check(
      "the list is ordered by expiry",
      JSON.stringify(expiries) === JSON.stringify([...expiries].sort((a, b) => a - b)),
      JSON.stringify(listed.map((f) => `${f.name}@${f.expires_at}`)),
    );
    // ...and specifically that the three just uploaded lead in that order.
    const names = listed.map((f) => f.name);
    const relative = ["sort-1d.bin", "sort-3d.bin", "sort-7d.bin"].map((n) => names.indexOf(n));
    check(
      "an earlier expiry outranks a later upload",
      relative.every((position, i) => position >= 0 && (i === 0 || position > relative[i - 1]!)),
      JSON.stringify(names),
    );

    // A Range request against the same object exercises the cached owner lookup.
    const midRange = await fetch(`${BIG_BASE}/api/files/${bigJson.file?.id}`, {
      headers: { ...DEMO, range: `bytes=${PART}-4294967295` },
    });
    check("range across a part boundary -> 206", midRange.status === 206, String(midRange.status));

    // ---- the protection key can be set at creation through a header ----
    // One upload carrying both: the header must be the one that counts, so a
    // client never has to put the secret in a URL.
    const headerKeyed = await fetch(`${BIG_BASE}/api/files?name=header-key.txt&expiry_days=1&key=from-query`, {
      method: "POST",
      headers: { ...DEMO, "content-type": "text/plain", "x-file-key": "from-header" },
      body: "header keyed",
    });
    const headerKeyedBody: any = await headerKeyed.json().catch(() => ({}));
    const headerKeyedId: string = headerKeyedBody.file?.id;
    check("an upload with an X-File-Key header -> 201", headerKeyed.status === 201, String(headerKeyed.status));
    check("it is protected from the moment it exists", headerKeyedBody.file?.protected === true);
    check(
      "the header key unlocks it",
      (await fetch(`${BIG_BASE}/api/files/${headerKeyedId}`, { headers: { "x-file-key": "from-header" } })).status === 200,
    );
    check(
      "the header wins over a query key",
      (await fetch(`${BIG_BASE}/api/files/${headerKeyedId}`, { headers: { "x-file-key": "from-query" } })).status === 401,
    );
  } finally {
    stopBig();
  }

  // ---- the monthly R2 budget ----
  // The free allowance is excluded here so that a few hundred bytes can reach
  // the cap; otherwise the first 10 GB are free and nothing small is ever
  // refused.
  const BUDGET_PORT = port(8833);
  const BUDGET_BASE = `http://127.0.0.1:${BUDGET_PORT}`;
  const stopBudget = await startWorker(BUDGET_PORT, [
    "R2_BUDGET_USD_MONTH:0.0000001",
    "R2_FREE_STORAGE_GB:0",
  ]);
  try {
    await fetch(BUDGET_BASE + "/admin/api/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "demo", token: "demo" }),
    });
    const status: any = await (await fetch(`${BUDGET_BASE}/api/files`, { headers: DEMO })).json();
    check("the budget is reported with the list", status.budget?.budget_usd === 0.0000001, JSON.stringify(status.budget));
    checkIncludes("the budget reports its byte ceiling", JSON.stringify(status.budget), "max_bytes");

    // The cap is derived from the budget: with a $0.0000001 ceiling and no free
    // allowance that is a few kilobytes, so 20 KiB cannot fit.
    const tooBig = new Uint8Array(20_000);
    const refused = await fetch(`${BUDGET_BASE}/api/files?name=too-big.bin&expiry_days=1`, {
      method: "POST",
      headers: { ...DEMO, "content-length": String(tooBig.byteLength) },
      body: tooBig,
    });
    check("an upload past the budget -> 507", refused.status === 507, String(refused.status));
    checkIncludes("the refusal names the budget", await refused.text(), "budget");

    const fits = await fetch(`${BUDGET_BASE}/api/files?name=fits.bin&expiry_days=1`, {
      method: "POST",
      headers: { ...DEMO, "content-length": String(small.byteLength) },
      body: small,
    });
    check("an upload inside the remaining budget still works", fits.status === 201, String(fits.status));

    // And the page still renders, showing the cap rather than failing.
    const budgetPage = await fetch(`${BUDGET_BASE}/files`, { headers: DEMO });
    check("the page still renders at the cap", budgetPage.status === 200, String(budgetPage.status));
    // The storage budget is part of the usage card now, not a line of its own.
    const budgetPageText = await budgetPage.text();
    checkIncludes("the page shows the usage card", budgetPageText, 'id="usage"');
    checkIncludes("with the budget in it", budgetPageText, "__BUDGET__");
  } finally {
    stopBudget();
  }
}

// Tiny limits so the quotas are reachable with a few hundred bytes.
const stop = await startWorker(PORT, [
  `FILES_MAX_UPLOAD_BYTES:${MAX_UPLOAD}`,
  `FILES_MAX_TOTAL_BYTES:${MAX_TOTAL}`,
  `FILES_MAX_PER_DEVICE:${MAX_FILES}`,
  `FILES_MAX_EXPIRY_MS:${MAX_EXPIRY_MS}`,
]);
try {
  await main();
} catch (err) {
  bad("unexpected error", err instanceof Error ? err.message : String(err));
} finally {
  stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log("\nFailures:\n" + failures.map((f) => "  - " + f).join("\n"));
  process.exit(1);
}
