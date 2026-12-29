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
  parseSpan,
  untrustedText,
  type MailAttachment,
  type MailMeta,
} from "./mail-render.ts";
import { parseMessage } from "./mail-mime.ts";
import { bold, dim, green, printJson, table, truncate, yellow } from "./output.ts";
import { resolveDeviceTarget, type DeviceTarget } from "./target.ts";
import {
  ensureMailKeyring,
  loadMailKeyring,
  mailKeysPath,
  MailE2eeError,
  openMailEnvelope,
  rotateMailKeyring,
} from "./mail-e2ee.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const SEND_BODY_MAX_BYTES = 131_072;
const SUBJECT_MAX = 200;
const TAG_RE = /^[a-z0-9._-]{1,53}$/;
const ALIAS_RE = /^[a-z2-7]{10}$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
/** One address: no spaces, quotes, brackets or separators; a dot in the domain. */
const ADDRESS_RE = /^[^\s\u0000-\u001f\u007f@<>(),;:"\\[\]]{1,64}@[^\s\u0000-\u001f\u007f@<>(),;:"\\[\]]+\.[^\s\u0000-\u001f\u007f@<>(),;:"\\[\]]+$/;
const WAIT_DEFAULT_MS = 120_000;
const WAIT_MAX_MS = 3_600_000;
const POLL_DEFAULT_MS = 3000;
const POLL_CEILING_MS = 10_000;
/** wait also takes unseen mail that came in this long before it started: the code was sent a moment before the command ran. */
const LOOKBACK_MS = 60_000;
/** A request that sends no byte of the body on stdin for this long is not coming. */
const STDIN_IDLE_MS = 10_000;
/** What the gateway takes of a send request: the body limit and room for the envelope (mail-send.ts). */
const SEND_REQUEST_MAX_BYTES = SEND_BODY_MAX_BYTES + 32_768;
/** A poll looks at this many new messages for one that carries a value. */
const CANDIDATES_PER_POLL = 5;

// ---- target and HTTP --------------------------------------------------------------------------------------------------

/** The per-request time: --timeout (milliseconds, or 30s, 2m), at most ten minutes. */
function requestTimeoutMs(parsed: ParsedArgs): number {
  const given = str(parsed, "timeout");
  return given === undefined ? REQUEST_TIMEOUT_MS : parseSpan(given, "--timeout", { min: 100, max: 600_000 });
}

function targetFromCtx(ctx: Ctx): DeviceTarget {
  return resolveDeviceTarget(
    ctx.config,
    { device: str(ctx.parsed, "device"), gateway: str(ctx.parsed, "gateway"), token: str(ctx.parsed, "token"), timeout: requestTimeoutMs(ctx.parsed) },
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

/** An HTTP error of the mail API; wait retries the ones that may pass (429, 5xx), and honours how long the gateway says to wait. */
export class MailHttpError extends HttpError {
  constructor(
    status: number,
    message: string,
    hint?: string,
    readonly retryAfterMs?: number,
  ) {
    super(status, message, hint);
  }
}

/** Turn a mail API error response into a CLI error with its hint. */
async function apiError(response: Response): Promise<Error> {
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {}
  const code = untrustedText(body.error, { max: 120 });
  const hint = untrustedText(body.hint, { max: 300 }) || undefined;
  const headerRetry = Number(response.headers.get("retry-after"));
  const retry =
    typeof body.retry_after === "number" && Number.isFinite(body.retry_after) && body.retry_after >= 0
      ? Math.ceil(body.retry_after)
      : Number.isFinite(headerRetry) && headerRetry > 0
        ? Math.ceil(headerRetry)
        : undefined;
  const retryAfterMs = retry === undefined ? undefined : Math.min(retry, 300) * 1000;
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
    return new MailHttpError(429, "mail API: " + (code || "rate limited"), hint ?? (retry !== undefined ? "Try again in " + retry + " s." : "Try again later."), retryAfterMs);
  }
  return new MailHttpError(status, "mail API: " + (code || (status === 404 ? "not found" : "HTTP " + status)), hint, retryAfterMs);
}

/**
 * One request. The time limit covers the whole answer, unless `headersOnly`: for a message that streams (--raw) it covers
 * only the wait for the answer to begin, so that a large message on a slow link is not cut off half way.
 */
async function mailFetch(target: DeviceTarget, path: string, init: RequestInit = {}, options: { headersOnly?: boolean } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", basicAuth(target.device, target.token));
  headers.set("user-agent", "prime-cli");
  let response: Response;
  const controller = options.headersOnly ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), target.timeoutMs) : undefined;
  try {
    response = await fetch(target.gateway + path, { ...init, headers, signal: controller ? controller.signal : AbortSignal.timeout(target.timeoutMs) });
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new TimeoutError("the gateway did not answer within " + Math.round(target.timeoutMs / 1000) + " s", "Raise --timeout (milliseconds, or 60s), or check the gateway with 'prime devices status'.");
    }
    throw new NetworkError("cannot reach the gateway " + target.gateway + ": " + untrustedText(err instanceof Error ? err.message : String(err), { max: 200 }));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!response.ok) {
    const error = await apiError(response);
    void response.body?.cancel().catch(() => {});
    throw error;
  }
  return response;
}

/** The answer as JSON, and the gateway's own clock (ms since the epoch, from the Date header) when it gave one. */
async function mailJsonAt(target: DeviceTarget, path: string, init: RequestInit = {}): Promise<{ data: Record<string, unknown>; serverTime?: number }> {
  const response = await mailFetch(target, path, init);
  const date = Date.parse(response.headers.get("date") ?? "");
  try {
    const data: unknown = await response.json();
    if (data && typeof data === "object" && !Array.isArray(data)) return { data: data as Record<string, unknown>, ...(Number.isFinite(date) ? { serverTime: date } : {}) };
  } catch {}
  throw new CliError("mail API: the answer is not JSON", "Is " + target.gateway + " a Prime gateway of a version that has the mailbox?");
}

async function mailJson(target: DeviceTarget, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  return (await mailJsonAt(target, path, init)).data;
}

/** The part of a stream reader that readChunk needs. */
export interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
}

/** Longest a streamed message may send nothing before it is given up on. */
export const STALL_MS = 60_000;

/** One read of a stream, which fails when no byte comes for `stallMs`: a stream that stops half way must not hang the command. */
export async function readChunk(reader: ChunkReader, stallMs: number = STALL_MS): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // reject first: closing the stream ends the pending read, which must not win the race
      reject(new TimeoutError("the gateway stopped sending the message (nothing for " + Math.round(stallMs / 1000) + " s)", "Try again."));
      void reader.cancel().catch(() => {});
    }, stallMs);
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
  if (list.messages.some((m) => m.e2ee)) ctx.note(dim("Some messages are end-to-end encrypted; 'prime mails view' opens them locally with the mail key."));
}

// ---- view -------------------------------------------------------------------------------------------------------------

export interface MailView {
  meta: MailMeta;
  text: string;
  attachments: MailAttachment[];
  truncated: boolean;
  htmlStripped: boolean;
}

function mailE2eeCliError(err: unknown, path: string): unknown {
  if (!(err instanceof MailE2eeError)) return err;
  if (err.code === "no-key") {
    return new CliError("mail E2EE: " + err.message, "Restore the mail keyring (default " + path + ", or PRIME_MAIL_KEYS) from the machine that enabled it.");
  }
  if (err.code === "bad-keyring") return new CliError("mail E2EE: " + err.message, "Fix or restore the keyring at " + path + " (or set PRIME_MAIL_KEYS).");
  return new CliError("mail E2EE: " + err.message, "The message may be damaged, or the keyring is not the one used when it arrived.");
}

async function readResponseText(response: Response, max = 32 * 1024 * 1024): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readChunk(reader);
      if (done || !value) break;
      total += value.byteLength;
      if (total > max) throw new CliError("the message is larger than this client accepts");
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(out);
}

async function fetchEncryptedMessage(target: DeviceTarget, id: number, data: Record<string, unknown>, keyringPath: string): Promise<MailView> {
  let opened: { bytes: Buffer; keyId: string };
  try {
    const response = await mailFetch(target, "/api/mail/messages/" + id + "/raw");
    if (response.headers.get("x-prime-e2ee") !== "1") throw new MailE2eeError("bad-envelope", "the gateway did not return an encrypted message");
    const text = await readResponseText(response);
    opened = openMailEnvelope(text, loadMailKeyring(keyringPath));
  } catch (err) {
    throw mailE2eeCliError(err, keyringPath);
  }
  const parsed = parseMessage(new Uint8Array(opened.bytes), { maxText: MAX_BODY, maxDepth: 8, maxParts: 100 });
  return {
    meta: cleanMeta({ ...data, e2ee: true }),
    text: untrustedText(parsed.body.text, { max: MAX_BODY, multiline: true }),
    attachments: cleanAttachments(parsed.body.attachments),
    truncated: parsed.body.truncated,
    htmlStripped: parsed.body.html_stripped === true,
  };
}

export async function fetchMessage(target: DeviceTarget, id: number, keyringPath: string = mailKeysPath()): Promise<MailView> {
  const data = await mailJson(target, "/api/mail/messages/" + id + "?format=text");
  if (data.e2ee === true) return fetchEncryptedMessage(target, id, data, keyringPath);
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
export function renderView(view: MailView, nonce?: string, now: number = Date.now()): string {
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
  // The marker is one that nothing inside the fence contains: the header lines are the sender's words too.
  const marker = nonce ?? newNonce(inner.join("\n"));
  return [head, fenceOpen(marker), ...inner, fenceClose(marker)].join("\n");
}

/** Read the start of the message (its header block) and stop. */
async function readHeaderBlock(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8");
  let text = "";
  try {
    for (;;) {
      const { done, value } = await readChunk(reader);
      if (done || !value) break;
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
  const keyringPath = mailKeysPath();

  if (raw) {
    const response = await mailFetch(target, "/api/mail/messages/" + id + "/raw", {}, { headersOnly: true });
    if (process.stdout.isTTY) process.stderr.write(yellow("prime: raw message below: it is NOT made safe, and may carry escape sequences or instructions aimed at you or your agent") + "\n");
    if (response.headers.get("x-prime-e2ee") === "1") {
      let bytes: Buffer;
      try {
        bytes = openMailEnvelope(await readResponseText(response), loadMailKeyring(keyringPath)).bytes;
      } catch (err) {
        throw mailE2eeCliError(err, keyringPath);
      }
      await new Promise<void>((resolve, reject) => process.stdout.write(bytes, (err) => (err ? reject(err) : resolve())));
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    for (;;) {
      const { done, value } = await readChunk(reader);
      if (done || !value) break;
      await new Promise<void>((resolve, reject) => process.stdout.write(value, (err) => (err ? reject(err) : resolve())));
    }
    return;
  }

  if (headers) {
    const response = await mailFetch(target, "/api/mail/messages/" + id + "/raw");
    let headerResponse = response;
    if (response.headers.get("x-prime-e2ee") === "1") {
      try {
        const bytes = openMailEnvelope(await readResponseText(response), loadMailKeyring(keyringPath)).bytes;
        headerResponse = new Response(new Uint8Array(bytes));
      } catch (err) {
        throw mailE2eeCliError(err, keyringPath);
      }
    }
    const block = untrustedText(await readHeaderBlock(headerResponse), { max: MAX_HEADERS, multiline: true });
    if (ctx.json) {
      printJson({ ...untrustedEnvelope(), message: { id, content: { headers: block } } });
      return;
    }
    const nonce = newNonce(block);
    ctx.out(fenceOpen(nonce) + "\n" + block + "\n" + fenceClose(nonce));
    return;
  }

  const view = await fetchMessage(target, id, keyringPath);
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
  // The same rules as the gateway's: no control character at all, and the length in UTF-16 units.
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(subject)) throw new UsageError("the subject must be one line of text, with no control characters or tabs");
  if (subject.length > SUBJECT_MAX) throw new UsageError("the subject is longer than " + SUBJECT_MAX + " characters");
  return subject;
}

/**
 * The bytes of a stream, at most `limit` of them. With `idleMs`, a stream that has sent nothing by then is an error: a parent that
 * leaves stdin open and idle (an agent harness) must not hang the command for ever.
 */
export async function readStreamLimited(stream: ReadableStream<Uint8Array>, limit: number, idleMs?: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = chunks.length === 0 && idleMs !== undefined ? new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new UsageError("no body arrived on stdin within " + Math.round(idleMs / 1000) + " s", "Pass --body <text> or --body-file <path>, or pipe the text in and close the pipe.")), idleMs))) : undefined;
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await (wait ? Promise.race([reader.read(), wait]) : reader.read());
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new UsageError("the body is larger than " + formatBytes(limit), "A mail is plain text of at most " + formatBytes(limit) + ".");
      chunks.push(chunk.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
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
  // "--body-file -" asked for stdin and may wait for it; an implicit stdin that never sends a byte is not a body.
  if (file === "-") return decodeBody(await readStreamLimited(Bun.stdin.stream(), SEND_BODY_MAX_BYTES));
  if (!process.stdin.isTTY) return decodeBody(await readStreamLimited(Bun.stdin.stream(), SEND_BODY_MAX_BYTES, STDIN_IDLE_MS));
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
  const encoded = JSON.stringify(payload);
  if (new TextEncoder().encode(encoded).byteLength > SEND_REQUEST_MAX_BYTES) {
    throw new UsageError("the mail is too large once it is encoded (" + formatBytes(SEND_REQUEST_MAX_BYTES) + " at most)", "Line breaks and quotes take two bytes each in the request: shorten the body.");
  }
  const data = await mailJson(target, "/api/mail/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: encoded,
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
  const usage = "Usage: prime mails rm <id>... | (--all --yes | --older-than <2d>) [--sent] [--json]";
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
        else {
          if (deleted > 0) ctx.note("deleted " + deleted + " of " + unique.length + " before the error");
          throw err;
        }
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
  /** Take only mail whose sender checks passed (AUTH ok): set when --from names the sender, which the From header cannot prove. */
  requireAuth?: boolean;
  /** Also take unseen mail that came in this long before the wait began (0: none). Unused when the filters carry --since. */
  lookbackMs?: number;
  /** A line for the person or agent that waits (stderr). */
  note?: (text: string) => void;
  /** Keyring used to open encrypted messages, if any are fetched. */
  keyringPath?: string;
}

/** A failure that a later try may not have: the network, a slow answer, a rate limit, a gateway that is busy or being deployed. */
export function isTransient(err: unknown): boolean {
  if (err instanceof NetworkError || err instanceof TimeoutError) return true;
  return err instanceof HttpError && (err.status === 429 || err.status >= 500);
}

/**
 * Wait for mail that arrives from now on and matches the filters.
 *
 * Records the highest message id first, then polls "newer than that" with the filters: the polls never see the mail that
 * was already there. The first poll also takes unseen mail from the last minute before the wait began (a code is often sent
 * a moment before the command that waits for it runs), unless --since says how far back to look. With an extractor, a
 * message without a value is skipped and the wait goes on; with `requireAuth`, so is one whose sender checks failed.
 * A transient failure is waited out until the time is up. Returns undefined when the time is up.
 */
export async function waitForMail(options: WaitOptions, deps: WaitDeps = REAL_DEPS): Promise<WaitResult | undefined> {
  const { target, filters, extract } = options;
  const start = deps.now();
  const deadline = start + options.timeoutMs;
  const hasSince = filters.has("since");
  const lookbackMs = !hasSince && (options.lookbackMs ?? 0) > 0 ? options.lookbackMs! : 0;
  // "A minute before" is the gateway's minute: it stamps the mail with its own clock. Until it has said what time it is, this machine's.
  let lookbackFrom: number | undefined = lookbackMs > 0 ? start - lookbackMs : undefined;
  let cursor: number | undefined;
  let lookbackDone = lookbackFrom === undefined;
  const tried = new Set<number>();
  let delay = options.intervalMs;
  let noted = false;
  // No request may run past the deadline: its time limit is what is left, and at most the usual one.
  const within = (): DeviceTarget => ({ ...target, timeoutMs: Math.max(1000, Math.min(target.timeoutMs, deadline - deps.now())) });

  for (;;) {
    try {
      if (!hasSince && cursor === undefined) {
        const first = await mailJsonAt(within(), "/api/mail/messages?dir=in&limit=1");
        cursor = parseList(first.data).max_id;
        // Trust its clock when it is plausible (within a day of ours): a skewed laptop must not lose the lookback.
        if (lookbackMs > 0 && first.serverTime !== undefined && Math.abs(first.serverTime - deps.now()) < 86_400_000) {
          lookbackFrom = first.serverTime - (deps.now() - start) - lookbackMs;
        }
      }
      const params = new URLSearchParams(filters);
      params.set("dir", "in");
      params.set("limit", "100");
      const lookbackPoll = !lookbackDone && lookbackFrom !== undefined;
      if (lookbackPoll) {
        params.set("since", String(Math.max(0, Math.floor(lookbackFrom!))));
        params.set("unseen", "1");
      } else if (cursor !== undefined) {
        params.set("after", String(cursor));
      }
      const list = parseList(await mailJson(within(), "/api/mail/messages?" + params.toString()));
      lookbackDone = true;
      // The newest first: a code that was sent last is the one that still works.
      const candidates: MailMeta[] = [];
      for (const m of list.messages) {
        if (m.dir !== "in" || tried.has(m.id) || (!lookbackPoll && cursor !== undefined && m.id <= cursor)) continue;
        if (options.requireAuth && authBadge(m.auth) !== "ok") {
          tried.add(m.id);
          options.note?.("skipped mail " + m.id + " from " + (senderOf(m) || "?") + ": it failed the sender checks (" + authBadge(m.auth) + "), so --from proves nothing. --allow-unauthenticated takes such mail.");
          continue;
        }
        candidates.push(m);
        if (candidates.length >= CANDIDATES_PER_POLL) break;
      }
      for (const meta of candidates) {
        let view: MailView;
        try {
          view = await fetchMessage(within(), meta.id, options.keyringPath ?? mailKeysPath());
        } catch (err) {
          // Deleted between the list and the read: not this one. Any other failure leaves it untried: the next poll reads it again.
          if (err instanceof HttpError && err.status === 404) {
            tried.add(meta.id);
            continue;
          }
          throw err;
        }
        tried.add(meta.id);
        if (!extract) return { view };
        const value = extract(view.meta.subject, view.text);
        if (value !== undefined && value !== "") return { view, value };
      }
    } catch (err) {
      if (!isTransient(err)) throw err;
      if (!noted) {
        options.note?.("the gateway did not answer as it should (" + (err instanceof Error ? err.message : String(err)) + "): trying again until the time is up");
        noted = true;
      }
      const remaining = deadline - deps.now();
      if (remaining <= 0) throw err;
      const retryAfter = err instanceof MailHttpError ? (err.retryAfterMs ?? 0) : 0;
      await deps.sleep(Math.min(Math.max(delay, retryAfter), remaining));
      delay = nextDelay(delay, options.intervalMs);
      continue;
    }
    const remaining = deadline - deps.now();
    if (remaining <= 0) return undefined;
    await deps.sleep(Math.min(delay, remaining));
    delay = nextDelay(delay, options.intervalMs);
  }
}

export async function mailsWait(ctx: Ctx): Promise<void> {
  noExtraArgs(ctx, "Usage: prime mails wait [--from <addr>] [--subject <text>] [--tag <t>] [--since <dur>] [--timeout <ms|2m>] [--interval <ms|3s>] [--otp | --extract <regex>] [--allow-unauthenticated] [--json]");
  const timeoutText = str(ctx.parsed, "timeout");
  const timeoutMs = timeoutText === undefined ? WAIT_DEFAULT_MS : parseSpan(timeoutText, "--timeout", { min: 1000, max: WAIT_MAX_MS });
  const intervalText = str(ctx.parsed, "interval");
  const intervalMs = intervalText === undefined ? POLL_DEFAULT_MS : parseSpan(intervalText, "--interval", { min: 100, max: 60_000 });
  const otp = bool(ctx.parsed, "otp");
  const pattern = str(ctx.parsed, "extract");
  if (otp && pattern !== undefined) throw new UsageError("pass only one of --otp and --extract");
  const extractor = pattern !== undefined ? compileExtract(pattern) : undefined;
  const filters = filterParams(ctx.parsed);
  const requireAuth = filters.has("from") && !bool(ctx.parsed, "allow-unauthenticated");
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
    timeoutMs,
    intervalMs,
    extract: otp ? extractOtp : extractor ? (subject, text) => extractWith(extractor, subject, text) : undefined,
    requireAuth,
    lookbackMs: LOOKBACK_MS,
    note: (text) => ctx.note(dim("prime: " + text)),
    keyringPath: mailKeysPath(),
  });
  if (!found) {
    throw new TimeoutError("no matching mail arrived within " + Math.round(timeoutMs / 1000) + " s", "Check the filters with 'prime mails list', or wait longer with --timeout (milliseconds, or 5m).");
  }

  const value = found.value === undefined ? undefined : untrustedText(found.value, { max: 500 });
  const badge = authBadge(found.view.meta.auth);
  if (value !== undefined && badge !== "ok") {
    // Always on stderr, quiet or not: the value below may have been written by anyone.
    process.stderr.write(
      yellow("prime: warning: ") + (badge === "-" ? "the sender of this mail could not be verified" : "this mail failed the sender checks (" + badge + ")") + "; the value may be forged\n",
    );
  }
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


// ---- E2EE key management ----------------------------------------------------------------------------------------------

/** `prime mails e2ee [status|enable|rotate|disable]`: register the local mail key with the mailbox. */
export async function mailsE2ee(ctx: Ctx): Promise<void> {
  const action = ctx.parsed.positionals[2] ?? "status";
  if (ctx.parsed.positionals.length > 3) throw new UsageError('unexpected argument "' + ctx.parsed.positionals[3] + '"', "Usage: prime mails e2ee [status|enable|rotate|disable]");
  if (!["status", "enable", "rotate", "disable"].includes(action)) {
    throw new UsageError('unknown mails e2ee command "' + action + '"', "Valid: enable, disable, status, rotate.");
  }
  const target = targetFromCtx(ctx);
  const keyPath = mailKeysPath();
  if (action === "status") {
    const data = await mailJson(target, "/api/mail/e2ee");
    let keyring;
    try {
      keyring = loadMailKeyring(keyPath);
    } catch (err) {
      throw mailE2eeCliError(err, keyPath);
    }
    const local = keyring.current || null;
    const remote = typeof data.key_id === "string" ? untrustedText(data.key_id, { max: 200 }) : null;
    const enabled = data.enabled === true;
    if (ctx.json) {
      printJson({ enabled, key_id: remote, local_key_id: local, keys_path: keyPath, keys: Object.keys(keyring.keys) });
      return;
    }
    ctx.out("gateway encryption: " + (enabled ? "on" : "off"));
    if (enabled) ctx.out("  gateway key  " + remote);
    ctx.out("  local key    " + (local ?? "(none)"));
    ctx.out("  keyring      " + keyPath);
    if (enabled && local !== remote) ctx.note(dim("This machine's current key is not the gateway's: enable or rotate to use the local key, or restore the old keyring to read old mail."));
    return;
  }
  if (action === "disable") {
    const data = await mailJson(target, "/api/mail/e2ee", { method: "DELETE" });
    if (data.enabled === true) throw new CliError("mail E2EE: the gateway still reports encryption enabled");
    if (ctx.json) printJson({ enabled: data.enabled === true });
    else ctx.out(green("\u2713") + " mailbox encryption off (new mail is stored as before; old encrypted mail still needs its key)");
    return;
  }
  if (action === "rotate") {
    let rotated: ReturnType<typeof rotateMailKeyring>;
    try {
      rotated = rotateMailKeyring(keyPath);
    } catch (err) {
      throw mailE2eeCliError(err, keyPath);
    }
    const data = await mailJson(target, "/api/mail/e2ee", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ public_key: rotated.keyring.current }),
    });
    if (data.enabled !== true || data.key_id !== rotated.keyring.current) {
      throw new CliError(
        "mail E2EE: the gateway did not confirm this machine's key",
        "The local keyring already has the new key, but the mailbox did not report it as current. Run 'prime mails e2ee status' and 'prime mails e2ee enable'.",
      );
    }
    const reported = untrustedText(data.key_id, { max: 200 });
    if (ctx.json) printJson({ enabled: data.enabled === true, key_id: reported, previous_key_id: rotated.previous || null, keys_path: keyPath });
    else {
      ctx.out(green("\u2713") + " rotated mail key to " + bold(reported));
      ctx.out("  previous  " + (rotated.previous || "(none)") + dim(" (kept in " + keyPath + ")"));
    }
    return;
  }
  let keyring;
  try {
    keyring = ensureMailKeyring(keyPath);
  } catch (err) {
    throw mailE2eeCliError(err, keyPath);
  }
  const data = await mailJson(target, "/api/mail/e2ee", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: keyring.current }),
  });
  if (data.enabled !== true || data.key_id !== keyring.current) {
    throw new CliError(
      "mail E2EE: the gateway did not confirm this machine's key",
      "Run 'prime mails e2ee status'. The local keyring is unchanged; retry enable once the gateway is reachable.",
    );
  }
  const reported = untrustedText(data.key_id, { max: 200 });
  if (ctx.json) {
    printJson({ enabled: data.enabled === true, key_id: reported, keys_path: keyPath });
    return;
  }
  ctx.out(green("\u2713") + " mailbox encryption on (key " + reported + ")");
  ctx.out("  keyring   " + keyPath);
  ctx.note(dim("New received mail is stored sealed to this key and read with 'prime mails view'. External senders and recipients still exchange plain mail with the gateway."));
}
