// Reading one stored message: its metadata, its text, its raw bytes, its HTML part and its attachments.
//
// One function serves a device's own mailbox (src/mail-routes.ts) and a temporary mailbox the operator reads (src/mail-admin.ts), so
// the two cannot differ in what they show or in what they refuse. The caller has already decided whose box this is; the object key the
// box returns is checked against that box's name here, and nothing else in a request picks an object.

import type { Env, MailLimits } from "./config";
import { parseMessage, type ParseBudget } from "./mail-mime";
import type { MailMeta } from "./mail-do";

/** The most of a message read from R2 to show its text. A longer one is shown from its first bytes, and says so. */
export const VIEW_MAX_BYTES = 4 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

export type BoxCall = (path: string, init?: RequestInit) => Promise<{ status: number; body: Record<string, unknown> }>;

export function jsonError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  const retry: Record<string, string> = typeof extra.retry_after === "number" ? { "retry-after": String(Math.ceil(extra.retry_after)) } : {};
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...retry },
  });
}

export function jsonOk(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE } });
}

/** What of a message is asked for. */
export type View =
  | { kind: "meta" }
  | { kind: "text" }
  | { kind: "full" }
  | { kind: "raw" }
  | { kind: "html"; images: boolean }
  | { kind: "attachment"; index: number };

export interface ViewContext {
  env: Env;
  /** The box's own name: a device's alias, or `tmp:<id>`. Every object key must start with it. */
  alias: string;
  box: BoxCall;
  limits: MailLimits;
}

/**
 * The CSP of an HTML body served to be framed. `sandbox` without any allow-* keeps it from running a script, opening a window, a
 * form, or being treated as the gateway's origin even when it is opened on its own; nothing may be fetched, except images when the
 * reader has asked to see them. `frame-ancestors 'self'` lets only the gateway's own page frame it.
 */
export function htmlCsp(images: boolean): string {
  return [
    "sandbox",
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src " + (images ? "https: data:" : "data:"),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/**
 * Appended to the HTML of a message: its links, buttons and fields look as the sender made them but take no click (and so go nowhere),
 * which is what the page says about them. This is for the reader's sake; what keeps the sender out is the sandbox and the policy above.
 */
const INERT_STYLE = "<style>html a,html area,html button,html input,html select,html textarea,html label,html summary{pointer-events:none!important;cursor:default!important}</style>";

/**
 * A file name for Content-Disposition: ASCII for old readers, the real one as RFC 5987 `filename*`. The name is cut by characters,
 * never in the middle of one (a cut emoji is a lone surrogate, which `encodeURIComponent` refuses), and a name that still cannot be
 * encoded is given as its ASCII form only: a download never fails because of what its name holds.
 */
export function dispositionName(name: string): string {
  const stripped = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff/\\:*?"<>|]+/g, "_");
  // A lone surrogate (from a cut elsewhere, or sent that way) is replaced before anything counts or encodes characters.
  const whole = stripped.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "_");
  const clean = Array.from(whole).slice(0, 150).join("").trim() || "attachment";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_");
  const head = 'attachment; filename="' + ascii + '"';
  try {
    return head + "; filename*=UTF-8''" + encodeURIComponent(clean).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  } catch {
    return head;
  }
}

/** Answer a request to read message `id` of the box in `ctx`. */
export async function viewMessage(ctx: ViewContext, id: number, view: View): Promise<Response> {
  const { env, alias, box, limits } = ctx;
  const reading = view.kind !== "meta";
  // Opening the text marks the message read; the pieces a page asks for afterwards (HTML, an attachment, the raw bytes) do not need to.
  const marks = view.kind === "text" || view.kind === "full" || view.kind === "raw";
  const found = await box(`/get?id=${id}${marks ? "&seen=1" : ""}`);
  if (found.status === 404) return jsonError(404, "not-found");
  if (found.status !== 200) return jsonError(502, "mail-unavailable");
  const message = found.body.message as MailMeta;
  const key = typeof found.body.r2_key === "string" ? found.body.r2_key : null;
  if (!reading) return jsonOk(message);

  // Sent messages keep no body.
  if (key === null) {
    if (view.kind === "raw") return jsonError(404, "no-body", { hint: "sent messages keep their metadata only" });
    if (view.kind === "html" || view.kind === "attachment") return jsonError(404, "no-body");
    return jsonOk({ ...message, text: "", attachments: [], truncated: false, ...(view.kind === "full" ? { headers: [], has_html: false } : {}) });
  }
  // The key is the box's own: never read one that is not under this alias.
  if (!key.startsWith(alias + "/")) return jsonError(500, "mail-unavailable");
  const bucket = env.MAIL_BUCKET;
  if (!bucket) return jsonError(503, "mail-off");

  // Client-held encrypted content: the gateway has only ciphertext and the metadata needed to list it.
  if (message.e2ee === true) {
    if (view.kind === "raw") {
      const object = await bucket.get(key);
      if (!object) return jsonError(410, "gone");
      return new Response(object.body, {
        headers: {
          "content-type": "application/vnd.prime.e2ee+json",
          "content-length": String(object.size),
          "content-disposition": 'attachment; filename="message.eml.e2ee"',
          "x-prime-e2ee": "1",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          ...NO_STORE,
        },
      });
    }
    if (view.kind === "html" || view.kind === "attachment") {
      return jsonError(409, "e2ee-message", { hint: "This message is end-to-end encrypted; read it with 'prime mails view' where the device's mail key is available." });
    }
    return jsonOk({
      ...message,
      e2ee: true,
      text: "",
      attachments: [],
      truncated: false,
      ...(view.kind === "full" ? { headers: [], has_html: false } : {}),
    });
  }
  if (view.kind === "raw") {
    const object = await bucket.get(key);
    if (!object) return jsonError(410, "gone");
    return new Response(object.body, {
      headers: {
        "content-type": "message/rfc822",
        "content-length": String(object.size),
        "content-disposition": 'attachment; filename="message.eml"',
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        ...NO_STORE,
      },
    });
  }

  // An attachment can be anywhere in the message, so it is read whole (a message is at most the inbound size limit); the text and
  // the HTML are read from the first VIEW_MAX_BYTES.
  const whole = view.kind === "attachment";
  const wanted = whole ? message.size : Math.min(message.size, VIEW_MAX_BYTES);
  const object = wanted === 0 ? null : await bucket.get(key, whole ? undefined : { range: { offset: 0, length: wanted } });
  if (wanted > 0 && !object) return jsonError(410, "gone");
  const bytes = object ? new Uint8Array(await object.arrayBuffer()) : new Uint8Array(0);
  const budget: ParseBudget = { maxText: limits.viewMaxText, maxDepth: 8, maxParts: 100, inputTruncated: !whole && message.size > VIEW_MAX_BYTES };
  const parsed = parseMessage(bytes, budget);

  if (view.kind === "html") {
    if (parsed.html.trim() === "") return jsonError(404, "no-html");
    return new Response(parsed.html + INERT_STYLE, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": htmlCsp(view.images),
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...NO_STORE,
      },
    });
  }
  if (view.kind === "attachment") {
    const info = parsed.body.attachments[view.index];
    const data = info ? parsed.attachment(view.index) : null;
    if (!info || !data) return jsonError(404, "no-attachment");
    // Whatever the sender says the type is, it is served as opaque bytes: a browser must not render it.
    return new Response(data as unknown as BodyInit, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(data.byteLength),
        "content-disposition": dispositionName(info.name),
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox",
        ...NO_STORE,
      },
    });
  }
  const extra = view.kind === "full" ? { headers: parsed.headers, has_html: parsed.html.trim() !== "" } : {};
  return jsonOk({ ...message, ...parsed.body, ...extra });
}
