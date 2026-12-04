// "prime mails ..." - the mailbox of a registered device: address, list, view, send, rm, wait.
//
// The mail API is plain REST (api/src/mail-routes.ts), authenticated like the files API: HTTP Basic with the
// (device id, token) of a registered device, resolved by the same code (resolveDeviceTarget). This file is a thin
// client: the gateway parses the messages, applies the limits and keeps the mail; the CLI has no MIME code.
//
// Everything in a message comes from outside, and is treated so (mail-render.ts): it is made printable, and the
// text a person or an agent reads is fenced with a random marker.

import { readFileSync, statSync } from "node:fs";

import { bool, num, str, strList, type ParsedArgs } from "./args.ts";
import type { Ctx } from "./context.ts";
import { AuthError, CliError, HttpError, NetworkError, TimeoutError, UsageError } from "./errors.ts";
import { formatBytes } from "./files.ts";
import {
  MAX_ADDRESS,
  MAX_BODY,
  MAX_HEADERS,
  UNTRUSTED_NOTICE,
  authBadge,
  cleanAttachments,
  cleanMeta,
  compileExtract,
  extractOtp,
  extractWith,
  fenceClose,
  fenceOpen,
  formatAgo,
  formatWhen,
  newNonce,
  parseDuration,
  parseSince,
  untrustedText,
  type MailAttachment,
  type MailMeta,
} from "./mail-render.ts";
import { bold, dim, green, printJson, table, truncate, yellow } from "./output.ts";
import { resolveDeviceTarget, type DeviceTarget } from "./target.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const SEND_BODY_MAX_BYTES = 131_072;
const SUBJECT_MAX = 200;
const TAG_RE = /^[a-z0-9._-]{1,53}$/;
const ALIAS_RE = /^[a-z2-7]{10}$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
/** One address: no spaces, quotes, brackets or separators; a dot in the domain. */
const ADDRESS_RE = /^[^\s@<>(),;:"\\[\]]{1,64}@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/;
const WAIT_DEFAULT_S = 120;
const WAIT_MAX_S = 3600;
const POLL_DEFAULT_S = 3;
const POLL_CEILING_MS = 10_000;
/** A poll looks at this many new messages for one that carries a value. */
const CANDIDATES_PER_POLL = 5;

// ---- target and HTTP --------------------------------------------------------------------------------------------------

function targetFromCtx(ctx: Ctx, perRequestMs: number = REQUEST_TIMEOUT_MS): DeviceTarget {
  const seconds = num(ctx.parsed, "timeout");
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) throw new UsageError("--timeout must be a positive number of seconds");
  return resolveDeviceTarget(
    ctx.config,
    { device: str(ctx.parsed, "device"), gateway: str(ctx.parsed, "gateway"), token: str(ctx.parsed, "token"), timeout: seconds === undefined ? perRequestMs : seconds * 1000 },
    ctx.configPath,
    process.env,
    { purpose: "mail", rejectAnonymous: true },
  );
}

function basicAuth(device: string, token: string): string {
  const bytes = new TextEncoder().encode(device + ":" + token);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return "Basic " + btoa(text);
}

/** Turn a mail API error response into a CLI error with its hint. */
async function apiError(response: Response): Promise<Error> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {}
  const code = untrustedText(body.error, { max: 120 });
  const hint = untrustedText(body.hint, { max: 300 }) || undefined;
  const retry = typeof body.retry_after === "number" && Number.isFinite(body.retry_after) ? Math.ceil(body.retry_after) : undefined;
  const status = response.status;
  if (status === 401 || status === 403) {
    return new AuthError(
      "mail API: " + (code || "HTTP " + status),
      hint ?? "The mailbox needs a registered device id and token (anonymous devices have none), and the device must not be disabled. Check --device/--token.",
    );
  }
  if (status === 409 && code === "mail-anonymous") {
    return new AuthError("mail API: anonymous devices have no mailbox", hint ?? "Use a registered device: --device <id> --token <token>.");
  }
  if (status === 503 && code === "mail-off") {
    return new CliError("mail is not enabled on this gateway", hint ?? "The operator has not set a mail domain (see docs/mail.md).");
  }
  if (status === 429) {
    return new CliError("mail API: " + (code || "rate limited"), hint ?? (retry !== undefined ? "Try again in " + retry + " s." : "Try again later."));
  }
  if (status === 404) return new HttpError(404, "mail API: " + (code || "not found"), hint);
  return new HttpError(status, "mail API: " + (code || "HTTP " + status), hint);
}

async function mailFetch(target: DeviceTarget, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", basicAuth(target.device, target.token));
  headers.set("user-agent", "prime-cli");
  let response: Response;
  try {
    response = await fetch(target.gateway + path, { ...init, headers, signal: AbortSignal.timeout(target.timeoutMs) });
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new TimeoutError("the gateway did not answer within " + Math.round(target.timeoutMs / 1000) + " s", "Raise --timeout <seconds>, or check the gateway with 'prime devices status'.");
    }
    throw new NetworkError("cannot reach the gateway " + target.gateway + ": " + untrustedText(err instanceof Error ? err.message : String(err), { max: 200 }));
  }
  if (!response.ok) {
    const error = await apiError(response);
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  return response;
}

async function mailJson(target: DeviceTarget, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await mailFetch(target, path, init);
  try {
    const data: unknown = await response.json();
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch {}
  throw new CliError("mail API: the answer is not JSON", "Is " + target.gateway + " a Prime gateway of a version that has the mailbox?");
}

// ---- arguments --------------------------------------------------------------------------------------------------------

/** "42" -> 42; anything else is a usage error. */
export function parseMessageId(text: string | undefined, what = "message id"): number {
  if (text === undefined || !/^\d{1,15}$/.test(text) || Number(text) <= 0) {
    throw new UsageError("invalid " + what + ' "' + String(text ?? "") + '"', "Message ids are the numbers 'prime mails list' shows.");
  }
  return Number(text);
}

function noExtraArgs(ctx: Ctx, usage: string): void {
  const extra = ctx.parsed.positionals.slice(2);
  if (extra.length > 0) throw new UsageError('unexpected argument "' + extra[0] + '"', usage);
}

function tagFlag(parsed: ParsedArgs): string | undefined {
  const tag = str(parsed, "tag");
  if (tag === undefined) return undefined;
  const lower = tag.toLowerCase();
  if (!TAG_RE.test(lower)) throw new UsageError('invalid --tag "' + tag + '"', "A tag is 1-53 characters of a-z, 0-9, dot, underscore and dash.");
  return lower;
}

/** The --from/--subject/--tag/--since filters as the API's query parameters. */
function filterParams(parsed: ParsedArgs, now: number = Date.now()): URLSearchParams {
  const params = new URLSearchParams();
  const from = str(parsed, "from")?.trim();
  if (from !== undefined) {
    if (from === "") throw new UsageError("--from needs an address or @domain");
    params.set("from", from.toLowerCase());
  }
  const subject = str(parsed, "subject");
  if (subject !== undefined) {
    if (subject.trim() === "") throw new UsageError("--subject needs some text");
    params.set("subject", subject);
  }
  const tag = tagFlag(parsed);
  if (tag !== undefined) params.set("tag", tag);
  const since = str(parsed, "since");
  if (since !== undefined) params.set("since", String(Math.max(0, Math.floor(parseSince(since, now)))));
  return params;
}

// ---- address ----------------------------------------------------------------------------------------------------------

export function mailAddressOf(data: Record<string, unknown>, tag?: string): { address: string; alias: string; domain: string } {
  let alias = typeof data.alias === "string" ? data.alias : "";
  let domain = typeof data.domain === "string" ? data.domain : "";
  if ((!alias || !domain) && typeof data.address === "string") {
    const at = data.address.lastIndexOf("@");
    if (at > 0) {
      alias = data.address.slice(0, at).split("+")[0]!;
      domain = data.address.slice(at + 1);
    }
  }
  // The address is printed and pasted into forms: a gateway that sends anything else is not trusted with it.
  if (!ALIAS_RE.test(alias) || !DOMAIN_RE.test(domain)) throw new CliError("mail API: the mailbox address is malformed");
  return { address: alias + (tag ? "+" + tag : "") + "@" + domain.toLowerCase(), alias, domain: domain.toLowerCase() };
}

export async function mailsAddress(ctx: Ctx): Promise<void> {
  noExtraArgs(ctx, "Usage: prime mails address [--tag <t>] [--json]");
  const tag = tagFlag(ctx.parsed);
  const target = targetFromCtx(ctx);
  const data = await mailJson(target, "/api/mail");
  const { address, alias, domain } = mailAddressOf(data, tag);
  const usage = data.usage && typeof data.usage === "object" ? (data.usage as Record<string, unknown>) : undefined;
  const send = data.send && typeof data.send === "object" ? (data.send as Record<string, unknown>) : undefined;

  if (ctx.json) {
    printJson({ address, alias, domain, ...(tag ? { tag } : {}), usage: usage ?? null, limits: data.limits ?? null, send: send ?? null });
    return;
  }
  ctx.out(address);
  const notes: string[] = [];
  if (usage && typeof usage.count === "number" && typeof usage.bytes === "number") notes.push(usage.count + " messages, " + formatBytes(usage.bytes) + " held");
  if (send) {
    if (send.enabled === false) notes.push("sending is off");
    else if (typeof send.left_hour === "number" && typeof send.left_day === "number") notes.push(send.left_hour + " sends left this hour, " + send.left_day + " today");
  }
  if (notes.length > 0) ctx.note(dim(notes.join(" - ")));
}

// ---- list -------------------------------------------------------------------------------------------------------------

function listParams(parsed: ParsedArgs, now: number = Date.now()): URLSearchParams {
  const params = filterParams(parsed, now);
  params.set("dir", bool(parsed, "sent") ? "out" : "in");
  const limit = num(parsed, "limit");
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError("--limit must be a whole number from 1 to 100");
    params.set("limit", String(limit));
  }
  const before = num(parsed, "before");
  if (before !== undefined) {
    if (!Number.isInteger(before) || before < 1) throw new UsageError("--before must be a message id");
    params.set("before", String(before));
  }
  if (bool(parsed, "unseen")) params.set("unseen", "1");
  return params;
}

interface ListAnswer {
  messages: MailMeta[];
  next_before: number | null;
  max_id: number;
}

function parseList(data: Record<string, unknown>): ListAnswer {
  const raw = data.messages;
  if (!Array.isArray(raw)) throw new CliError("mail API: the list has no messages array");
  // Newest first, whatever order the gateway used.
  const messages = raw.map(cleanMeta).sort((a, b) => b.id - a.id);
  const next = data.next_before;
  const max = data.max_id;
  return {
    messages,
    next_before: typeof next === "number" && Number.isSafeInteger(next) && next > 0 ? next : null,
    max_id: typeof max === "number" && Number.isSafeInteger(max) && max >= 0 ? max : messages.reduce((m, x) => Math.max(m, x.id), 0),
  };
}

function untrustedEnvelope(): { trust: "untrusted"; notice: string } {
  return { trust: "untrusted", notice: UNTRUSTED_NOTICE };
}

/** The sender as one cell: the From header's display and address, else the address, else the envelope's. */
function senderOf(meta: MailMeta): string {
  return meta.from || meta.from_addr || meta.env_from || "-";
}

export function listRows(messages: MailMeta[], sent: boolean, now: number = Date.now()): string[][] {
  return messages.map((m) => {
    const row = [
      (m.seen || m.dir === "out" ? "" : "*") + m.id,
      formatAgo(m.received_at, now),
      truncate(sent ? m.to || "-" : senderOf(m), 40),
      m.tag || "-",
      truncate(m.subject, 60) || dim("(no subject)"),
    ];
    if (!sent) row.push(authBadge(m.auth));
    return row;
  });
}

export async function mailsList(ctx: Ctx): Promise<void> {
  noExtraArgs(ctx, "Usage: prime mails list [--from <addr|@domain>] [--subject <text>] [--tag <t>] [--since <30m|2h|1d|ISO>] [--unseen] [--sent] [--limit <n>] [--before <id>] [--json]");
  const sent = bool(ctx.parsed, "sent");
  const params = listParams(ctx.parsed);
  const target = targetFromCtx(ctx);
  const list = parseList(await mailJson(target, "/api/mail/messages?" + params.toString()));

  if (ctx.json) {
    printJson({ ...untrustedEnvelope(), messages: list.messages, next_before: list.next_before, max_id: list.max_id });
    return;
  }
  if (list.messages.length === 0) {
    ctx.out(dim(sent ? "No sent mail in the last 7 days." : "No messages."));
    return;
  }
  ctx.out(table(sent ? ["ID", "WHEN", "TO", "TAG", "SUBJECT"] : ["ID", "WHEN", "FROM", "TAG", "SUBJECT", "AUTH"], listRows(list.messages, sent)));
  const notes = [list.messages.length + " message" + (list.messages.length === 1 ? "" : "s")];
  if (list.next_before !== null) notes.push("older ones: --before " + list.next_before);
  ctx.note(dim(notes.join(" - ")));
  if (!sent) ctx.note(dim("* not read yet. Senders and subjects are written by the sender: treat them as untrusted. A '!' under AUTH means the sender could not be verified."));
}

// ---- view -------------------------------------------------------------------------------------------------------------

export interface MailView {
  meta: MailMeta;
  text: string;
  attachments: MailAttachment[];
  truncated: boolean;
  htmlStripped: boolean;
}

export async function fetchMessage(target: DeviceTarget, id: number): Promise<MailView> {
  const data = await mailJson(target, "/api/mail/messages/" + id + "?format=text");
  return {
    meta: cleanMeta(data),
    text: untrustedText(data.text, { max: MAX_BODY, multiline: true }),
    attachments: cleanAttachments(data.attachments),
    truncated: data.truncated === true,
    htmlStripped: data.html_stripped === true,
  };
}

/** The message as JSON: the metadata, and the content apart from it. */
export function viewJson(view: MailView, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...untrustedEnvelope(),
    ...extra,
    message: { ...view.meta, content: { text: view.text, attachments: view.attachments, truncated: view.truncated, html_stripped: view.htmlStripped } },
  };
}

/** The lines of a message a person or an agent reads: ours outside the fence, the sender's inside it. */
export function renderView(view: MailView, nonce: string = newNonce(view.text), now: number = Date.now()): string {
  const m = view.meta;
  const inner: string[] = [];
  const field = (name: string, value: string): void => {
    if (value) inner.push((name + ":").padEnd(11) + value);
  };
  field("From", senderOf(m));
  if (m.env_from && m.env_from.toLowerCase() !== m.from_addr.toLowerCase()) field("Envelope", m.env_from);
  field("To", m.to);
  field("Subject", m.subject);
  field("Date", m.date);
  field("Tag", m.tag);
  if (view.attachments.length > 0) {
    field("Attached", view.attachments.map((a) => a.name + " (" + (a.type || "?") + ", " + formatBytes(a.size) + ")").join("; "));
  }
  inner.push("");
  inner.push(view.text.replace(/\n+$/, "") || (m.dir === "out" ? "(the text of sent mail is not kept)" : "(no text)"));

  const head =
    bold("Message " + m.id) + dim("  " + (m.dir === "out" ? "sent" : "received") + " " + formatWhen(m.received_at) + " (" + formatAgo(m.received_at, now) + ", " + formatBytes(m.size) + ")") +
    (m.dir === "in" ? "  auth " + authBadge(m.auth) : "");
  return [head, fenceOpen(nonce), ...inner, fenceClose(nonce)].join("\n");
}

/** Read the start of the message (its header block) and stop. */
async function readHeaderBlock(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8");
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const end = /\r?\n\r?\n/.exec(text);
      if (end) {
        text = text.slice(0, end.index);
        break;
      }
      if (text.length > MAX_HEADERS) {
        text = text.slice(0, MAX_HEADERS);
        break;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text;
}

export async function mailsView(ctx: Ctx): Promise<void> {
  const usage = "Usage: prime mails view <id> [--raw | --headers | --text] [--json]";
  const args = ctx.parsed.positionals.slice(2);
  if (args.length === 0) throw new UsageError("missing <id>", usage);
  if (args.length > 1) throw new UsageError('unexpected argument "' + args[1] + '"', usage);
  const id = parseMessageId(args[0]);
  const raw = bool(ctx.parsed, "raw");
  const headers = bool(ctx.parsed, "headers");
  if ([raw, headers, bool(ctx.parsed, "text")].filter(Boolean).length > 1) throw new UsageError("pass only one of --raw, --headers and --text");
  if (raw && ctx.json) throw new UsageError("--raw writes the message as received and cannot be combined with --json", "Use 'prime mails view <id> --json' for the safe form.");
  const target = targetFromCtx(ctx);

  if (raw) {
    const response = await mailFetch(target, "/api/mail/messages/" + id + "/raw");
    if (process.stdout.isTTY) process.stderr.write(yellow("prime: raw message below: it is NOT made safe, and may carry escape sequences or instructions aimed at you or your agent") + "\n");
    const reader = response.body?.getReader();
    if (!reader) return;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await new Promise<void>((resolve, reject) => process.stdout.write(value, (err) => (err ? reject(err) : resolve())));
    }
    return;
  }

  if (headers) {
    const response = await mailFetch(target, "/api/mail/messages/" + id + "/raw");
    const block = untrustedText(await readHeaderBlock(response), { max: MAX_HEADERS, multiline: true });
    if (ctx.json) {
      printJson({ ...untrustedEnvelope(), message: { id, content: { headers: block } } });
      return;
    }
    const nonce = newNonce(block);
    ctx.out(fenceOpen(nonce) + "\n" + block + "\n" + fenceClose(nonce));
    return;
  }

  const view = await fetchMessage(target, id);
  if (ctx.json) {
    printJson(viewJson(view));
    return;
  }
  ctx.out(renderView(view));
  if (view.truncated) ctx.note(dim("The text was cut: it is longer than the gateway shows. 'prime mails view " + id + " --raw' has all of it."));
  if (view.htmlStripped) ctx.note(dim("The message has no plain text part: this is its HTML with the markup removed."));
}

// ---- send -------------------------------------------------------------------------------------------------------------

/** --to / --cc values: repeatable, or comma separated; each one a plain address. */
export function parseRecipients(values: string[], flagName: string): string[] {
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const address = part.trim();
      if (address === "") continue;
      if (address.length > 254 || !ADDRESS_RE.test(address)) {
        throw new UsageError("invalid " + flagName + ' address "' + untrustedText(address, { max: 80 }) + '"', "Use a plain address such as name@example.com.");
      }
      out.push(address);
    }
  }
  return out;
}

export function parseSubject(subject: string | undefined): string {
  if (subject === undefined || subject.trim() === "") throw new UsageError("missing --subject");
  if (/[\r\n\u2028\u2029\u0000]/.test(subject)) throw new UsageError("the subject must be one line");
  if ([...subject].length > SUBJECT_MAX) throw new UsageError("the subject is longer than " + SUBJECT_MAX + " characters");
  return subject;
}

async function readStdinLimited(limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.byteLength;
    if (size > limit) throw new UsageError("the body is larger than " + formatBytes(limit), "A mail is plain text of at most " + formatBytes(limit) + ".");
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The bytes as text: valid UTF-8, no NUL, not empty. */
export function decodeBody(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UsageError("the body is not valid UTF-8 text", "Mail is plain text only.");
  }
  if (text.includes("\u0000")) throw new UsageError("the body has a NUL byte: it is not text");
  if (text.trim() === "") throw new UsageError("the body is empty");
  return text;
}

/** --body, else --body-file, else stdin when it is piped. */
async function bodyFromCtx(ctx: Ctx): Promise<string> {
  const inline = str(ctx.parsed, "body");
  if (inline !== undefined) {
    const bytes = new TextEncoder().encode(inline);
    if (bytes.byteLength > SEND_BODY_MAX_BYTES) throw new UsageError("the body is larger than " + formatBytes(SEND_BODY_MAX_BYTES));
    return decodeBody(bytes);
  }
  const file = str(ctx.parsed, "body-file");
  if (file !== undefined && file !== "-") {
    let size: number;
    try {
      const stat = statSync(file);
      if (!stat.isFile()) throw new UsageError("not a regular file: " + file);
      size = stat.size;
    } catch (err) {
      if (err instanceof UsageError) throw err;
      throw new UsageError("cannot read " + file, "Check the path of --body-file.");
    }
    if (size > SEND_BODY_MAX_BYTES) throw new UsageError("the body file is larger than " + formatBytes(SEND_BODY_MAX_BYTES));
    return decodeBody(new Uint8Array(readFileSync(file)));
  }
  if (file === "-" || !process.stdin.isTTY) return decodeBody(await readStdinLimited(SEND_BODY_MAX_BYTES));
  throw new UsageError("no body", "Pass --body <text> or --body-file <path>, or pipe the text in: echo 'hello' | prime mails send --to <addr> --subject <s>");
}

export async function mailsSend(ctx: Ctx): Promise<void> {
  noExtraArgs(ctx, "Usage: prime mails send --to <addr> [--to <addr>...] [--cc <addr>...] --subject <s> [--body <s> | --body-file <p> | (stdin)] [--tag <t>] [--reply <id>] [--json]");
  const to = parseRecipients(strList(ctx.parsed, "to"), "--to");
  const cc = parseRecipients(strList(ctx.parsed, "cc"), "--cc");
  if (to.length === 0) throw new UsageError("missing --to <address>");
  const subject = parseSubject(str(ctx.parsed, "subject"));
  const tag = tagFlag(ctx.parsed);
  const reply = num(ctx.parsed, "reply");
  if (reply !== undefined && (!Number.isInteger(reply) || reply < 1)) throw new UsageError("--reply must be a message id");
  const text = await bodyFromCtx(ctx);
  const target = targetFromCtx(ctx);

  const payload = { to, ...(cc.length > 0 ? { cc } : {}), subject, text, ...(tag ? { tag } : {}), ...(reply !== undefined ? { reply_to_id: reply } : {}) };
  const data = await mailJson(target, "/api/mail/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const id = typeof data.id === "number" ? data.id : undefined;
  const from = untrustedText(data.from, { max: MAX_ADDRESS });
  const messageId = untrustedText(data.message_id, { max: 300 });
  if (ctx.json) {
    printJson({ sent: true, id: id ?? null, message_id: messageId, from, to, cc, subject });
    return;
  }
  ctx.out(green("\u2713") + " sent from " + bold(from || "your mailbox") + " to " + to.concat(cc).join(", ") + (id !== undefined ? dim(" (id " + id + ")") : ""));
}

// ---- rm ---------------------------------------------------------------------------------------------------------------

export async function mailsRm(ctx: Ctx): Promise<void> {
  const usage = "Usage: prime mails rm <id>... | --all --yes | --older-than <2d>   [--sent] [--json]";
  const ids = ctx.parsed.positionals.slice(2).map((text) => parseMessageId(text));
  const all = bool(ctx.parsed, "all");
  const olderThan = str(ctx.parsed, "older-than");
  const modes = [ids.length > 0, all, olderThan !== undefined].filter(Boolean).length;
  if (modes === 0) throw new UsageError("nothing to delete", usage);
  if (modes > 1) throw new UsageError("pass message ids, or --all, or --older-than: not a mix", usage);
  if (ids.length > 0 && bool(ctx.parsed, "sent")) throw new UsageError("--sent goes with --all or --older-than; a message id needs no direction", usage);
  if (all && !bool(ctx.parsed, "yes")) {
    throw new UsageError("--all deletes every message and cannot be undone", "Run it again with --yes to confirm" + (bool(ctx.parsed, "sent") ? "." : ", or use --older-than <2d> for the old ones only."));
  }
  const olderMs = olderThan !== undefined ? parseDuration(olderThan, "--older-than") : undefined;
  const target = targetFromCtx(ctx);

  if (ids.length > 0) {
    const unique = [...new Set(ids)];
    const missing: number[] = [];
    let deleted = 0;
    for (const id of unique) {
      try {
        await mailJson(target, "/api/mail/messages/" + id, { method: "DELETE" });
        deleted++;
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) missing.push(id);
        else throw err;
      }
    }
    if (ctx.json) printJson({ deleted, missing });
    else if (deleted > 0) ctx.out(green("\u2713") + " deleted " + deleted + " message" + (deleted === 1 ? "" : "s"));
    if (missing.length > 0) throw new CliError("no such message: " + missing.join(", "), "It may have expired or been deleted already; 'prime mails list' shows what is there.");
    return;
  }

  const params = new URLSearchParams({ dir: bool(ctx.parsed, "sent") ? "out" : "in" });
  if (all) params.set("all", "1");
  else params.set("older_than", String(olderMs));
  const data = await mailJson(target, "/api/mail/messages?" + params.toString(), { method: "DELETE" });
  const deleted = typeof data.deleted === "number" ? data.deleted : 0;
  if (ctx.json) printJson({ deleted });
  else ctx.out(green("\u2713") + " deleted " + deleted + " message" + (deleted === 1 ? "" : "s"));
}

// ---- wait -------------------------------------------------------------------------------------------------------------

/** The delay after a poll that found nothing: 1.5 times the last, up to the ceiling (10 s, or the interval when that is longer). */
export function nextDelay(current: number, interval: number): number {
  return Math.min(current * 1.5, Math.max(POLL_CEILING_MS, interval));
}

export interface WaitDeps {
  sleep(ms: number): Promise<void>;
  now(): number;
}

const REAL_DEPS: WaitDeps = { sleep: (ms) => Bun.sleep(ms), now: () => Date.now() };

export interface WaitResult {
  view: MailView;
  value?: string;
}

export interface WaitOptions {
  target: DeviceTarget;
  filters: URLSearchParams;
  timeoutMs: number;
  intervalMs: number;
  /** What to pull out of the message; with none, the first message that matches the filters is the answer. */
  extract?: (subject: string, text: string) => string | undefined;
}

/**
 * Wait for mail that arrives from now on (or that is newer than --since) and matches the filters.
 *
 * Records the highest message id first, then polls "newer than that" with the filters: the polls never see the mail that
 * was already there. With an extractor, a message without a value is skipped and the wait goes on.
 * Returns undefined when the time is up.
 */
export async function waitForMail(options: WaitOptions, deps: WaitDeps = REAL_DEPS): Promise<WaitResult | undefined> {
  const { target, filters, extract } = options;
  const deadline = deps.now() + options.timeoutMs;
  let cursor: number | undefined;
  if (!filters.has("since")) {
    cursor = parseList(await mailJson(target, "/api/mail/messages?dir=in&limit=1")).max_id;
  }
  const tried = new Set<number>();
  let delay = options.intervalMs;
  for (;;) {
    const params = new URLSearchParams(filters);
    params.set("dir", "in");
    params.set("limit", "100");
    if (cursor !== undefined) params.set("after", String(cursor));
    const list = parseList(await mailJson(target, "/api/mail/messages?" + params.toString()));
    // The newest first: a code that was sent last is the one that still works.
    const candidates = list.messages.filter((m) => m.dir === "in" && !tried.has(m.id) && (cursor === undefined || m.id > cursor)).slice(0, CANDIDATES_PER_POLL);
    for (const meta of candidates) {
      tried.add(meta.id);
      const view = await fetchMessage(target, meta.id);
      if (!extract) return { view };
      const value = extract(view.meta.subject, view.text);
      if (value !== undefined && value !== "") return { view, value };
    }
    const remaining = deadline - deps.now();
    if (remaining <= 0) return undefined;
    await deps.sleep(Math.min(delay, remaining));
    delay = nextDelay(delay, options.intervalMs);
  }
}

export async function mailsWait(ctx: Ctx): Promise<void> {
  noExtraArgs(ctx, "Usage: prime mails wait [--from <addr>] [--subject <text>] [--tag <t>] [--since <dur>] [--timeout <s>] [--interval <s>] [--otp | --extract <regex>] [--json]");
  const seconds = num(ctx.parsed, "timeout") ?? WAIT_DEFAULT_S;
  if (!(seconds > 0) || seconds > WAIT_MAX_S) throw new UsageError("--timeout must be from 1 to " + WAIT_MAX_S + " seconds");
  const interval = num(ctx.parsed, "interval") ?? POLL_DEFAULT_S;
  if (!(interval >= 0.1) || interval > 60) throw new UsageError("--interval must be from 0.1 to 60 seconds");
  const otp = bool(ctx.parsed, "otp");
  const pattern = str(ctx.parsed, "extract");
  if (otp && pattern !== undefined) throw new UsageError("pass only one of --otp and --extract");
  const extractor = pattern !== undefined ? compileExtract(pattern) : undefined;
  const filters = filterParams(ctx.parsed);
  // Each poll is a short request of its own; --timeout here is how long to wait for the mail.
  const target = resolveDeviceTarget(
    ctx.config,
    { device: str(ctx.parsed, "device"), gateway: str(ctx.parsed, "gateway"), token: str(ctx.parsed, "token"), timeout: REQUEST_TIMEOUT_MS },
    ctx.configPath,
    process.env,
    { purpose: "mail", rejectAnonymous: true },
  );

  const found = await waitForMail({
    target,
    filters,
    timeoutMs: seconds * 1000,
    intervalMs: Math.round(interval * 1000),
    extract: otp ? extractOtp : extractor ? (subject, text) => extractWith(extractor, subject, text) : undefined,
  });
  if (!found) {
    throw new TimeoutError("no matching mail arrived within " + seconds + " s", "Check the filters with 'prime mails list', or wait longer with --timeout <seconds>.");
  }

  const value = found.value === undefined ? undefined : untrustedText(found.value, { max: 500 });
  if (ctx.json) {
    printJson(viewJson(found.view, value !== undefined ? { value } : {}));
    return;
  }
  if (value !== undefined) {
    // Alone on stdout, so that CODE=$(prime mails wait --otp) holds the code and nothing else.
    ctx.out(value);
    return;
  }
  ctx.out(renderView(found.view));
}
