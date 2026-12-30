// Sending mail: POST /api/mail/send.
//
// What a device may send is deliberately small: plain text, a few recipients, from its own address and nowhere else. The gateway
// builds `from` itself (the caller cannot name another mailbox, the domain or a display name), sets no custom headers except the
// threading ones taken from a message the device itself holds, and counts every recipient against a per-device hour and day
// allowance and a global day allowance before anything is handed to Cloudflare.

import type { Env, MailLimits } from "./config";
import { formatAddress, SEND_TAG_RE, validSendAddress } from "./mail-address";
import { readBounded } from "./body";

const SUBJECT_MAX = 200;
/** The request body: the text limit plus room for the JSON around it. */
const BODY_ENVELOPE_BYTES = 32 * 1024;

const NO_STORE = { "cache-control": "no-store" } as const;

function jsonError(status: number, error: string, extra: Record<string, unknown> = {}): Response {
  const retry: Record<string, string> = typeof extra.retry_after === "number" ? { "retry-after": String(Math.ceil(extra.retry_after)) } : {};
  return new Response(JSON.stringify({ error, ...extra }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...retry },
  });
}

export interface SendRequest {
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  tag: string;
  replyId: number | null;
}

/** Check a send request. Returns the request in the shape the rest uses, or the reason it is refused. */
export function validateSend(raw: unknown, limits: MailLimits): SendRequest | { error: string; hint?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "invalid-request", hint: "the body must be a JSON object" };
  const body = raw as Record<string, unknown>;

  const list = (value: unknown, name: string): string[] | { error: string; hint?: string } => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) return { error: "invalid-recipient", hint: name + " must be a list of addresses" };
    // Refuse an oversized list before validating or de-duplicating any of it: the work is linear in what was sent,
    // and a body cap alone still allows tens of thousands of short strings.
    if (value.length > limits.sendMaxRecipients) {
      return { error: "too-many-recipients", hint: "at most " + limits.sendMaxRecipients + " recipients" };
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of value) {
      const address = validSendAddress(item);
      if (address === null) return { error: "invalid-recipient", hint: "not an address a message can be sent to" };
      if (!seen.has(address)) {
        seen.add(address);
        out.push(address);
      }
    }
    return out;
  };
  const to = list(body.to, "to");
  if (!Array.isArray(to)) return to;
  const cc = list(body.cc, "cc");
  if (!Array.isArray(cc)) return cc;
  // A recipient on both lines is counted, and sent to, once.
  const toSet = new Set(to);
  const copies = cc.filter((a) => !toSet.has(a));
  if (to.length === 0) return { error: "no-recipient", hint: "to is required" };
  if (to.length + copies.length > limits.sendMaxRecipients) {
    return { error: "too-many-recipients", hint: "at most " + limits.sendMaxRecipients + " recipients" };
  }

  const subject = body.subject;
  // eslint-disable-next-line no-control-regex
  if (typeof subject !== "string" || subject.trim() === "" || subject.length > SUBJECT_MAX || /[\u0000-\u001f\u007f\u2028\u2029]/.test(subject)) {
    return { error: "invalid-subject", hint: "1-" + SUBJECT_MAX + " characters, one line" };
  }

  const text = body.text;
  if (typeof text !== "string" || text === "") return { error: "invalid-body", hint: "text is required" };
  if (text.includes("\u0000")) return { error: "invalid-body", hint: "text must not contain NUL" };
  // Encoded here, so the bytes counted are the bytes sent.
  if (new TextEncoder().encode(text).byteLength > limits.sendMaxBodyBytes) return { error: "body-too-large", hint: "at most " + limits.sendMaxBodyBytes + " bytes" };

  let tag = "";
  if (body.tag !== undefined && body.tag !== null && body.tag !== "") {
    if (typeof body.tag !== "string" || !SEND_TAG_RE.test(body.tag)) return { error: "invalid-tag", hint: "1-53 of a-z 0-9 . _ -" };
    tag = body.tag;
  }

  let replyId: number | null = null;
  const reply = body.reply_to_id;
  if (reply !== undefined && reply !== null) {
    if (typeof reply !== "number" || !Number.isSafeInteger(reply) || reply <= 0) return { error: "invalid-reply", hint: "reply_to_id is a message id" };
    replyId = reply;
  }
  return { to, cc: copies, subject, text, tag, replyId };
}

/** How Cloudflare's refusal reads to a caller, and whether the message was surely not accepted (so the allowance is given back). */
export function mapSendError(error: unknown): { status: number; error: string; refund: boolean; retryAfter?: number } {
  const code = typeof (error as { code?: unknown } | null)?.code === "string" ? ((error as { code: string }).code) : "";
  switch (code) {
    case "E_RATE_LIMIT_EXCEEDED":
    case "E_DAILY_LIMIT_EXCEEDED":
      // Counted: the attempt reached the sender, and the conservative reading is that it used an allowance.
      return { status: 429, error: "rate-limited", refund: false, retryAfter: code === "E_DAILY_LIMIT_EXCEEDED" ? 3600 : 60 };
    case "E_RECIPIENT_SUPPRESSED":
      return { status: 422, error: "recipient-suppressed", refund: true };
    case "E_SENDER_DOMAIN_NOT_AVAILABLE":
    case "E_EMAIL_SENDING_NOT_READY":
      return { status: 503, error: "mail-send-not-ready", refund: true };
    case "E_ACCOUNT_SUSPENDED":
      return { status: 503, error: "mail-send-suspended", refund: true };
    default:
      return { status: 502, error: "mail-send-failed", refund: false };
  }
}

/** A Message-ID as a header value: <...> with nothing in it that could end the line or the field. */
function threadId(value: unknown): string | null {
  return typeof value === "string" && /^<[^\s<>]{1,900}>$/.test(value.trim()) ? value.trim() : null;
}

export interface SendContext {
  request: Request;
  env: Env;
  alias: string;
  domain: string;
  limits: MailLimits;
  /** A call to this device's mailbox object. */
  box: (path: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
  /** A call to the registry's global send allowance. */
  registry: (path: string, body: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
}

export async function handleSend(ctx: SendContext): Promise<Response> {
  const { request, env, alias, domain, limits } = ctx;
  if (request.method !== "POST") return jsonError(405, "method not allowed", { allow: "POST" });
  // A cross-site form can post a text/plain body that happens to read as JSON, with the credential a browser keeps for this origin. It cannot
  // set a content type of application/json without a preflight, which the gateway never answers.
  const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/json") {
    request.body?.cancel().catch(() => {});
    return jsonError(415, "unsupported-media-type", { hint: "send JSON with content-type: application/json" });
  }
  if (!limits.sendEnabled) return jsonError(503, "mail-send-off");
  if (!env.MAIL_OUT) return jsonError(503, "mail-send-not-ready", { hint: "the send_email binding MAIL_OUT is not configured" });

  const read = await readBounded(request, limits.sendMaxBodyBytes + BODY_ENVELOPE_BYTES);
  if (read instanceof Response) return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read));
  } catch {
    return jsonError(400, "invalid-json");
  }
  const send = validateSend(parsed, limits);
  if ("error" in send) return jsonError(400, send.error, send.hint ? { hint: send.hint } : {});

  const n = send.to.length + send.cc.length;

  // The device's own allowance first (it also looks up the message being replied to), then the account's.
  const admitted = await ctx.box("/send-admit", { n, reply_id: send.replyId });
  if (admitted.status === 404) return jsonError(404, "reply-not-found");
  if (admitted.status === 429) return jsonError(429, String(admitted.body.error ?? "send-limit"), { retry_after: Number(admitted.body.retry_after) || 60 });
  if (admitted.status !== 200) return jsonError(502, "mail-send-failed");
  const refund = async (): Promise<void> => {
    await ctx.box("/send-refund", { n }).catch(() => {});
    await ctx.registry("/mail/send-admit", { n: -n }).catch(() => {});
  };
  const global = await ctx.registry("/mail/send-admit", { n }).catch(() => ({ status: 503, body: {} as Record<string, unknown> }));
  if (global.status !== 200) {
    await ctx.box("/send-refund", { n }).catch(() => {});
    if (global.status === 429) return jsonError(429, "send-limit-global", { retry_after: Number(global.body.retry_after) || 3600 });
    return jsonError(503, "mail-send-not-ready");
  }

  const from = formatAddress(alias, domain, send.tag);
  const reply = admitted.body.reply as { message_id?: unknown } | null | undefined;
  const parent = threadId(reply?.message_id);
  const headers: Record<string, string> = parent ? { "In-Reply-To": parent, References: parent } : {};

  let messageId: string;
  try {
    const result = await env.MAIL_OUT.send({
      from,
      to: send.to,
      ...(send.cc.length ? { cc: send.cc } : {}),
      subject: send.subject,
      text: send.text,
      ...(parent ? { headers } : {}),
    });
    messageId = typeof result?.messageId === "string" ? result.messageId : "";
  } catch (error) {
    const mapped = mapSendError(error);
    if (mapped.refund) await refund();
    // Only the alias and the outcome: no address, no subject.
    console.log("mail send failed " + JSON.stringify({ alias, status: mapped.status, error: mapped.error }));
    return jsonError(mapped.status, mapped.error, mapped.retryAfter ? { retry_after: mapped.retryAfter } : {});
  }

  console.log("mail sent " + JSON.stringify({ alias, recipients: n, messageId }));
  let id: number | null = null;
  try {
    const recorded = await ctx.box("/record-out", {
      to: [...send.to, ...send.cc],
      subject: send.subject,
      message_id: messageId,
      size: new TextEncoder().encode(send.text).byteLength,
      tag: send.tag,
      in_reply_to: parent ?? "",
      domain,
    });
    if (recorded.status === 200 && typeof recorded.body.id === "number") id = recorded.body.id;
  } catch {
    // The message is sent; only its row in the sent list is missing.
  }
  return new Response(JSON.stringify({ id, message_id: messageId, from }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE },
  });
}
