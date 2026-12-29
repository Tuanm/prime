// MailboxDO - one instance per mail alias, holding that mailbox's message *metadata* in its own SQLite database and enforcing its
// quotas. The raw messages live in R2 (MAIL_BUCKET) under `<alias>/<random>`; they are streamed there and never held in memory.
//
// Why one object per alias and not one shared database: a mailbox cannot be read through another's object, so no query that
// forgets a `WHERE` can show one device the mail of another, and the quota counts are exact because an object serves one request
// at a time between its awaits.
//
// Listing reads this database only (never R2). The header fields a list shows are read from the first 64 KiB of the message while
// it streams past on its way to R2, so there is no second read of the object.
//
// A temporary mailbox (`tmp:<id>`, see src/mail-temp.ts) is the same object with tighter limits, no sending, and no owner: only the
// operator reads it, through the admin routes.
//
// Requests come only from the Worker (src/mail-routes.ts), never from a client, and carry the alias in x-mail-alias.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config";
import { mailLimits, mailTempLimits, type MailLimits } from "./config";
import { ALIAS_RE, formatAddress, isTempBox, tempIdOf } from "./mail-address";
import { oneLine, summarizeHeaders } from "./mail-mime";
import { parseMailPublicKey, sealMailEnvelope } from "./mail-e2ee";
import { HitMeter, sendUsage } from "./usage";

/** The part of a message the headers are read from. */
export const HEAD_BYTES = 64 * 1024;
const PAGE_MAX = 100;
const PAGE_DEFAULT = 20;
const DELETE_BATCH = 500;
const DELETE_ROUNDS = 100;

type Value = ArrayBuffer | string | number | null;
interface MsgRow extends Record<string, Value> {
  id: number;
  dir: string;
  received_at: number;
  r2_key: string | null;
  size: number;
  tag: string;
  env_from: string;
  hdr_from: string;
  from_addr: string;
  rcpt: string;
  subject: string;
  date_hdr: string;
  message_id: string;
  in_reply_to: string;
  auth: string;
  seen: number;
  e2ee: number;
}

/** What a list or a view says of one message. */
export interface MailMeta {
  id: number;
  dir: "in" | "out";
  received_at: number;
  size: number;
  tag: string;
  from: string;
  from_addr: string;
  env_from: string;
  to: string;
  subject: string;
  date: string;
  message_id: string;
  auth: string;
  seen: boolean;
  e2ee?: boolean;
}

function meta(row: MsgRow): MailMeta {
  return {
    id: row.id,
    dir: row.dir === "out" ? "out" : "in",
    received_at: row.received_at,
    size: row.size,
    tag: row.tag,
    from: row.hdr_from,
    from_addr: row.from_addr,
    env_from: row.env_from,
    to: row.rcpt,
    subject: row.subject,
    date: row.date_hdr,
    message_id: row.message_id,
    auth: row.auth,
    seen: row.seen === 1,
    ...(row.e2ee === 1 ? { e2ee: true } : {}),
  };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS msg (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    dir         TEXT NOT NULL CHECK (dir IN ('in','out')),
    received_at INTEGER NOT NULL,
    r2_key      TEXT,
    size        INTEGER NOT NULL,
    tag         TEXT NOT NULL DEFAULT '',
    env_from    TEXT NOT NULL,
    hdr_from    TEXT NOT NULL DEFAULT '',
    from_addr   TEXT NOT NULL DEFAULT '',
    rcpt        TEXT NOT NULL,
    subject     TEXT NOT NULL DEFAULT '',
    date_hdr    TEXT NOT NULL DEFAULT '',
    message_id  TEXT NOT NULL DEFAULT '',
    in_reply_to TEXT NOT NULL DEFAULT '',
    auth        TEXT NOT NULL DEFAULT '',
    seen        INTEGER NOT NULL DEFAULT 0,
    e2ee        INTEGER NOT NULL DEFAULT 0
  )`,
  "CREATE INDEX IF NOT EXISTS msg_time ON msg(dir, received_at)",
  "CREATE INDEX IF NOT EXISTS msg_tag ON msg(tag, received_at)",
  "CREATE INDEX IF NOT EXISTS msg_from ON msg(from_addr, received_at)",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
];

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

/** `LIKE` pattern text with its wildcards made literal (used with ESCAPE '\'). */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/** A temporary box that is purged but stays in use leaves objects younger than this: one may belong to a message being stored. */
const ORPHAN_GRACE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export class MailboxDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** Messages and bytes whose upload is in flight: counted against the box before they are rows. */
  private pendingCount = 0;
  private pendingBytes = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.init();
  }

  private init(): void {
    for (const statement of SCHEMA) this.sql.exec(statement);
    // Existing mailbox databases predate the e2ee column.
    try {
      this.sql.exec("ALTER TABLE msg ADD COLUMN e2ee INTEGER NOT NULL DEFAULT 0");
    } catch {}
  }

  private readonly meter = new HitMeter((add) => {
    sendUsage(this.env.REGISTRY.get(this.env.REGISTRY.idFromName("global")), add);
  });

  async fetch(request: Request): Promise<Response> {
    this.meter.hit();
    return this.meter.busy(() => this.serve(request));
  }

  async alarm(): Promise<void> {
    await this.meter.alarm(async () => {
      await this.gc();
    });
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const alias = request.headers.get("x-mail-alias") ?? "";
    // A body this object will not read is cancelled, so that the runtime does not log a read after the answer.
    const refuse = (status: number, error: string): Response => {
      request.body?.cancel().catch(() => {});
      return json({ error }, status);
    };
    if (!ALIAS_RE.test(alias) && !isTempBox(alias)) return refuse(400, "invalid alias");
    // The object is named by its alias; this makes a request that names another a refusal, not a read.
    const pinned = this.getMeta("alias");
    if (pinned === undefined) this.setMeta("alias", alias);
    else if (pinned !== alias) return refuse(409, "alias mismatch");

    const path = url.pathname;
    const post = request.method === "POST";
    if (post && path === "/ingest") return this.ingest(request, url, alias);
    if (post && path === "/delete-many") return this.deleteMany(request);
    // A temporary mailbox never sends: it has no owner whose address a message could come from.
    if (post && (path === "/send-admit" || path === "/send-refund" || path === "/record-out") && isTempBox(alias)) return refuse(403, "temp-no-send");
    if (post && path === "/send-admit") return this.sendAdmit(request);
    if (post && path === "/send-refund") return this.sendRefund(request);
    if (post && path === "/record-out") return this.recordOut(request, alias);
    if (path === "/e2ee") {
      if (isTempBox(alias)) return refuse(403, "temp-no-e2ee");
      if (post) return this.setE2ee(request);
      if (request.method === "DELETE") {
        this.sql.exec("DELETE FROM meta WHERE k = ?", "e2ee_pub");
        return json({ ok: true, enabled: false });
      }
      return refuse(405, "method not allowed");
    }
    if (post && path === "/gc") return json({ ok: true, deleted: await this.gc() });
    if (post && path === "/purge") return json({ ok: true, ...(await this.purge(alias, request)) });
    if (request.method === "GET" && path === "/list") return this.list(url);
    if (request.method === "GET" && path === "/info") return json(this.info());
    if (request.method === "GET" && path === "/get") return this.get(url);
    if (request.method === "POST" && path === "/delete") return this.deleteOne(request);
    return refuse(404, "not found");
  }

  // ---- small helpers --------------------------------------------------------

  private isRetired(): boolean {
    return this.getMeta("retired") === "1";
  }

  private rows(query: string, ...bindings: Value[]): MsgRow[] {
    return this.sql.exec<MsgRow>(query, ...bindings).toArray();
  }

  private getMeta(key: string): string | undefined {
    const rows = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key).toArray();
    return rows[0]?.v;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, value);
  }

  /** The counter of a window (an hour or a day), and, if `add` is given, raised by it. Counters of older windows are dropped. */
  private window(prefix: string, bucket: number, add = 0): number {
    const key = prefix + ":" + bucket;
    const rows = this.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", key).toArray();
    const current = rows[0] ? Number(rows[0].v) || 0 : 0;
    if (add === 0) return current;
    const next = Math.max(0, current + add);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM meta WHERE k LIKE ? AND k <> ?", prefix + ":%", key);
      this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, String(next));
    });
    return next;
  }

  /** Inbound messages and their bytes (what the box limits count). */
  private usage(): { count: number; bytes: number } {
    const r = this.sql.exec<{ n: number; b: number }>("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM msg WHERE dir = 'in'").toArray()[0];
    return { count: r?.n ?? 0, bytes: r?.b ?? 0 };
  }

  private sendLeft(limits: MailLimits, now = Date.now()): { left_hour: number | null; left_day: number | null } {
    const usedHour = this.window("out_hour", Math.floor(now / HOUR_MS));
    const usedDay = this.window("out_day", Math.floor(now / DAY_MS));
    return {
      left_hour: limits.sendPerHour > 0 ? Math.max(0, limits.sendPerHour - usedHour) : null,
      left_day: limits.sendPerDay > 0 ? Math.max(0, limits.sendPerDay - usedDay) : null,
    };
  }

  private info(): { count: number; bytes: number; last_received: number | null; left_hour: number | null; left_day: number | null; e2ee?: { enabled: boolean; key_id: string | null } } {
    const last = this.sql.exec<{ t: number | null }>("SELECT MAX(received_at) AS t FROM msg WHERE dir = 'in'").toArray()[0]?.t ?? null;
    const pub = this.getMeta("e2ee_pub");
    return { ...this.usage(), last_received: last, ...this.sendLeft(mailLimits(this.env)), ...(pub ? { e2ee: { enabled: true, key_id: pub } } : {}) };
  }

  private mailPublicKey(): { keyId: string; raw: Uint8Array } | "invalid" | undefined {
    if (isTempBox(this.getAliasForE2ee())) return undefined;
    const stored = this.getMeta("e2ee_pub");
    if (stored === undefined) return undefined;
    // A stored key that no longer parses must refuse new mail, never silently fall back to plaintext storage.
    return parseMailPublicKey(stored) ?? "invalid";
  }

  private getAliasForE2ee(): string {
    return this.getMeta("alias") ?? "";
  }

  private async setE2ee(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { public_key?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid public_key" }, 400);
    const parsed = parseMailPublicKey(body.public_key);
    if (!parsed) return json({ error: "invalid public_key" }, 400);
    try {
      // A low-order or otherwise unusable X25519 point would make every later ingest fail; refuse it at registration.
      await sealMailEnvelope(new Uint8Array(0), parsed.keyId, parsed.raw);
    } catch {
      return json({ error: "invalid public_key" }, 400);
    }
    this.setMeta("e2ee_pub", parsed.keyId);
    return json({ ok: true, enabled: true, key_id: parsed.keyId });
  }

  /**
   * A temporary box tells the index what it holds, after every change, so that the operator's list is one call and the index can
   * tell an empty address from a full one. Best effort: a failure leaves the list a little stale until the next change, and
   * nothing depends on it for correctness (the box enforces its own limits). `ingest` marks an arrival.
   */
  private async syncIndex(alias: string, ingest = false): Promise<void> {
    const id = tempIdOf(alias);
    const ns = this.env.MAIL_TEMP_INDEX;
    if (id === null || !ns) return;
    try {
      const info = this.info();
      const response = await ns.get(ns.idFromName("global")).fetch("https://index/stat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, count: info.count, bytes: info.bytes, last_received: info.last_received, ingest }),
      });
      await response.body?.cancel();
    } catch {}
  }

  /** What this box may hold: a device's limits, or the tighter ones of a temporary box. */
  private limitsFor(alias: string): MailLimits {
    const device = mailLimits(this.env);
    if (!isTempBox(alias)) return device;
    const temp = mailTempLimits(this.env);
    return { ...device, maxMessageBytes: temp.maxMessageBytes, maxBoxBytes: temp.maxBoxBytes, maxBoxMessages: temp.maxBoxMessages, inPerHour: temp.inPerHour };
  }

  // ---- inbound --------------------------------------------------------------

  private async ingest(request: Request, url: URL, alias: string): Promise<Response> {
    const bucket = this.env.MAIL_BUCKET;
    const limits = this.limitsFor(alias);
    const size = Number(url.searchParams.get("size"));
    if (!bucket) return this.refuseBody(request, 503, "mail-off");
    if (!Number.isSafeInteger(size) || size < 0) return this.refuseBody(request, 400, "invalid size");
    if (size > limits.maxMessageBytes) return this.refuseBody(request, 413, "message-too-large");
    if (size > 0 && !request.body) return this.refuseBody(request, 400, "missing body");
    // The device is gone: this alias is never held again.
    if (this.isRetired()) return this.refuseBody(request, 410, "retired");
    const mailKey = this.mailPublicKey();
    if (mailKey === "invalid") return this.refuseBody(request, 503, "mail-key-invalid");

    const now = Date.now();
    // Reserve before the first byte moves. Nothing here awaits, so no other request sees the box between the check and the claim.
    const used = this.usage();
    if (used.count + this.pendingCount + 1 > limits.maxBoxMessages || used.bytes + this.pendingBytes + size > limits.maxBoxBytes) {
      return this.refuseBody(request, 507, "mailbox-full");
    }
    if (limits.inPerHour > 0) {
      const hour = Math.floor(now / HOUR_MS);
      if (this.window("in_hour", hour) >= limits.inPerHour) return this.refuseBody(request, 429, "rate-limited");
      this.window("in_hour", hour, 1);
    }
    this.pendingCount += 1;
    this.pendingBytes += size;

    const key = alias + "/" + randomKey();
    let head: Uint8Array = new Uint8Array(0);
    const capture = captureHead(HEAD_BYTES);
    /** The message did not arrive: the claim on the box and the slot in the hour are given back. */
    const giveBack = (): void => {
      this.pendingCount -= 1;
      this.pendingBytes -= size;
      if (limits.inPerHour > 0) this.window("in_hour", Math.floor(Date.now() / HOUR_MS), -1);
    };
    let encrypted = false;
    try {
      if (mailKey) {
        const raw = size === 0 ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());
        if (size > 0 && raw.byteLength !== size) {
          giveBack();
          return json({ error: "length-mismatch" }, 502);
        }
        head = raw.subarray(0, Math.min(raw.byteLength, HEAD_BYTES));
        const envelope = await sealMailEnvelope(raw, mailKey.keyId, mailKey.raw);
        await bucket.put(key, envelope, { httpMetadata: { contentType: "application/json" } });
        encrypted = true;
      } else if (size === 0) {
        await bucket.put(key, new Uint8Array(0), { httpMetadata: { contentType: "message/rfc822" } });
      } else {
        const fixed = new FixedLengthStream(size);
        const piped = request.body!.pipeThrough(capture.stream).pipeTo(fixed.writable);
        // If the put fails first, the pipe's own failure must not surface as an unhandled rejection.
        piped.catch(() => {});
        await bucket.put(key, fixed.readable, { httpMetadata: { contentType: "message/rfc822" } });
        await piped;
        head = capture.head();
      }
      this.meter.r2("write");
    } catch {
      giveBack();
      try {
        await bucket.delete(key);
      } catch {}
      // The put is told the length up front, so a message whose bytes are not that many fails here. If that were to happen to every
      // message (the declared size not being the size of the stream), nothing would be stored, so it gets a line of its own.
      const seen = capture.total();
      const mismatch = size > 0 && !encrypted && (seen > size || (capture.ended() && seen !== size));
      if (mismatch) console.error("mail ingest length mismatch " + JSON.stringify({ alias, declared: size, seen }));
      return json({ error: mismatch ? "length-mismatch" : "store-failed" }, 502);
    }

    // Purged while the bytes were on their way: nothing may be left behind for an address nobody holds.
    if (this.isRetired()) {
      giveBack();
      try {
        await bucket.delete(key);
      } catch {}
      return json({ error: "retired" }, 410);
    }

    let id: number;
    try {
      const s = summarizeHeaders(head);
      const q = (v: string | null, max: number): string => oneLine(v ?? "", max).toLowerCase();
      const row = this.sql
        .exec<{ id: number }>(
          `INSERT INTO msg (dir, received_at, r2_key, size, tag, env_from, hdr_from, from_addr, rcpt, subject, date_hdr, message_id, in_reply_to, auth, e2ee)
           VALUES ('in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          now, key, size, q(url.searchParams.get("tag"), 53), q(url.searchParams.get("from"), 320), s.hdrFrom, s.fromAddr,
          q(url.searchParams.get("rcpt"), 320), s.subject, s.date, s.messageId, s.inReplyTo, s.auth, encrypted ? 1 : 0,
        )
        .one();
      id = row.id;
    } catch {
      giveBack();
      try {
        await bucket.delete(key);
      } catch {}
      return json({ error: "store-failed" }, 502);
    }
    this.pendingCount -= 1;
    this.pendingBytes -= size;
    await this.arm();
    await this.syncIndex(alias, true);
    return json({ ok: true, id });
  }

  private refuseBody(request: Request, status: number, error: string): Response {
    request.body?.cancel().catch(() => {});
    return json({ error }, status);
  }

  // ---- reading --------------------------------------------------------------

  private list(url: URL): Response {
    const q = url.searchParams;
    const dir = q.get("dir") === "out" ? "out" : "in";
    const limit = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(q.get("limit") ?? PAGE_DEFAULT)) || PAGE_DEFAULT));
    const where = ["dir = ?"];
    const params: Value[] = [dir];
    const int = (name: string): number | null => {
      const raw = q.get(name);
      if (raw === null || raw === "") return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    };
    const after = int("after");
    const before = int("before");
    const since = int("since");
    if (after !== null) (where.push("id > ?"), params.push(after));
    if (before !== null) (where.push("id < ?"), params.push(before));
    if (since !== null) (where.push("received_at >= ?"), params.push(since));
    const tag = q.get("tag");
    if (tag) (where.push("tag = ?"), params.push(tag.toLowerCase()));
    const from = q.get("from")?.trim().toLowerCase();
    if (from) {
      // "@domain" is a suffix, an address with an "@" inside is exact, anything else is the start of the address.
      if (from.startsWith("@")) (where.push("from_addr LIKE ? ESCAPE '\\'"), params.push("%" + likeEscape(from)));
      else if (from.includes("@")) (where.push("from_addr = ?"), params.push(from));
      else (where.push("from_addr LIKE ? ESCAPE '\\'"), params.push(likeEscape(from) + "%"));
    }
    const subject = q.get("subject");
    if (subject) (where.push("subject LIKE ? ESCAPE '\\'"), params.push("%" + likeEscape(subject) + "%"));
    if (q.get("unseen") === "1") where.push("seen = 0");

    const page = this.rows(`SELECT * FROM msg WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...params, limit);
    const maxId = this.sql.exec<{ m: number | null }>("SELECT MAX(id) AS m FROM msg WHERE dir = ?", dir).toArray()[0]?.m ?? 0;
    return json({
      messages: page.map(meta),
      next_before: page.length === limit ? page[page.length - 1]!.id : null,
      max_id: maxId,
    });
  }

  /** One message. With `seen=1` it is marked read. The key of the stored bytes goes back to the Worker only. */
  private get(url: URL): Response {
    const id = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "invalid id" }, 400);
    const row = this.rows("SELECT * FROM msg WHERE id = ?", id)[0];
    if (!row) return json({ error: "not-found" }, 404);
    if (url.searchParams.get("seen") === "1" && row.seen === 0) {
      this.sql.exec("UPDATE msg SET seen = 1 WHERE id = ?", id);
      row.seen = 1;
    }
    return json({ message: meta(row), r2_key: row.r2_key });
  }

  // ---- deleting -------------------------------------------------------------

  private async deleteKeys(keys: string[]): Promise<void> {
    const bucket = this.env.MAIL_BUCKET;
    if (!bucket || keys.length === 0) return;
    for (let i = 0; i < keys.length; i += 1000) {
      try {
        await bucket.delete(keys.slice(i, i + 1000)); // deleting is free: not counted
      } catch {
        // The rows go regardless: the bucket's lifecycle removes what a failed delete leaves.
      }
    }
  }

  /** Delete rows matching a condition, and their objects, in batches. Returns how many rows went. */
  private async deleteWhere(where: string, params: Value[]): Promise<number> {
    let deleted = 0;
    for (let round = 0; round < DELETE_ROUNDS; round++) {
      const batch = this.rows(`SELECT id, r2_key FROM msg WHERE ${where} ORDER BY id LIMIT ?`, ...params, DELETE_BATCH);
      if (batch.length === 0) break;
      await this.deleteKeys(batch.map((r) => r.r2_key).filter((k): k is string => typeof k === "string"));
      const marks = batch.map(() => "?").join(",");
      this.sql.exec(`DELETE FROM msg WHERE id IN (${marks})`, ...batch.map((r) => r.id));
      deleted += batch.length;
      if (batch.length < DELETE_BATCH) break;
    }
    return deleted;
  }

  private async deleteOne(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown };
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "invalid id" }, 400);
    const deleted = await this.deleteWhere("id = ?", [id]);
    await this.arm();
    if (deleted > 0) await this.syncIndex(this.getMeta("alias") ?? "");
    if (deleted === 0) return json({ error: "not-found" }, 404);
    return json({ ok: true });
  }

  private async deleteMany(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { all?: unknown; before?: unknown; older_than?: unknown; dir?: unknown; ids?: unknown };
    const where: string[] = [];
    const params: Value[] = [];
    if (body.dir === "in" || body.dir === "out") (where.push("dir = ?"), params.push(body.dir));
    let scoped = false;
    if (body.before !== undefined) {
      const before = Number(body.before);
      if (!Number.isSafeInteger(before) || before <= 0) return json({ error: "invalid before" }, 400);
      where.push("id < ?");
      params.push(before);
      scoped = true;
    }
    if (body.older_than !== undefined) {
      const age = Number(body.older_than);
      if (!Number.isFinite(age) || age < 0) return json({ error: "invalid older_than" }, 400);
      where.push("received_at < ?");
      params.push(Date.now() - age);
      scoped = true;
    }
    if (body.ids !== undefined) {
      const ids = Array.isArray(body.ids) ? body.ids.map(Number) : [];
      if (ids.length === 0 || ids.length > 100 || !ids.every((n) => Number.isSafeInteger(n) && n > 0)) return json({ error: "invalid ids" }, 400);
      where.push(`id IN (${ids.map(() => "?").join(",")})`);
      params.push(...ids);
      scoped = true;
    }
    if (!scoped && body.all !== true) return json({ error: "say what to delete: all, before or older_than" }, 400);
    const deleted = await this.deleteWhere(where.length ? where.join(" AND ") : "1 = 1", params);
    await this.arm();
    if (deleted > 0) await this.syncIndex(this.getMeta("alias") ?? "");
    return json({ ok: true, deleted });
  }

  // ---- retention ------------------------------------------------------------

  /** Delete what is older than the retention, and arm the alarm for the next expiry. */
  private async gc(): Promise<number> {
    const limits = mailLimits(this.env);
    const deleted = await this.deleteWhere("received_at < ?", [Date.now() - limits.retentionMs]);
    await this.arm();
    if (deleted > 0) await this.syncIndex(this.getMeta("alias") ?? "");
    return deleted;
  }

  /** Set the alarm to the moment the oldest message expires, or clear it when the box is empty. */
  private async arm(): Promise<void> {
    const oldest = this.sql.exec<{ t: number | null }>("SELECT MIN(received_at) AS t FROM msg").toArray()[0]?.t ?? null;
    try {
      if (oldest === null) await this.ctx.storage.deleteAlarm();
      else await this.ctx.storage.setAlarm(Math.max(oldest + mailLimits(this.env).retentionMs, Date.now() + 1000));
    } catch {}
  }

  /**
   * Remove everything this box holds: the device is gone. Safe to repeat. A temporary box asked with `{"reuse": true}` is emptied
   * but not retired, so the same address can take mail again; a device's box never is.
   */
  private async purge(alias: string, request: Request): Promise<{ deleted: number; skipped?: true; count?: number; bytes?: number; last_received?: number | null }> {
    const body = (await request.json().catch(() => ({}))) as { reuse?: unknown; if_empty?: unknown; before?: unknown };
    const reuse = body.reuse === true && isTempBox(alias);
    const started = Date.now();
    // Only what was received up to a moment: a name that was pushed out is emptied of what it held then, not of mail that came in
    // after, and an object whose message is still arriving is not touched (no scan, no delete-all).
    if (reuse && body.before !== undefined) {
      const before = Number(body.before);
      if (!Number.isFinite(before) || before <= 0) return { deleted: 0 };
      const deleted = await this.deleteWhere("received_at <= ?", [before]);
      await this.arm();
      await this.syncIndex(alias);
      return { deleted };
    }
    // "Only if empty" is the box's own check, made where no message can slip in between the look and the purge: a box that holds mail,
    // or is taking some in, is left alone and says what it holds.
    const onlyIfEmpty = reuse && body.if_empty === true;
    if (onlyIfEmpty) {
      const held = this.info();
      if (held.count > 0 || this.pendingCount > 0) return { deleted: 0, skipped: true, count: Math.max(held.count, this.pendingCount), bytes: held.bytes, last_received: held.last_received };
    }
    // First, so that an upload still on its way finds the box closed and removes its own object.
    if (!reuse) this.setMeta("retired", "1");
    // An empty box has nothing to delete and nothing to list: a scan of its prefix would remove the object of a message that is arriving.
    const deleted = onlyIfEmpty ? 0 : await this.deleteWhere("1 = 1", []);
    const bucket = this.env.MAIL_BUCKET;
    // Objects no row names (an upload that died between the object and its row). A box that stays usable (reuse) leaves the recent ones,
    // which may be a message whose row is about to be written; the bucket's lifecycle takes what is left.
    if (bucket && !onlyIfEmpty && !(reuse && this.pendingCount > 0)) {
      const keep = reuse ? started - ORPHAN_GRACE_MS : Infinity;
      let cursor: string | undefined;
      for (let round = 0; round < DELETE_ROUNDS; round++) {
        const listed = await bucket.list({ prefix: alias + "/", limit: 1000, ...(cursor ? { cursor } : {}) });
        this.meter.r2("write");
        const old = listed.objects.filter((o) => o.uploaded.getTime() < keep).map((o) => o.key);
        if (old.length > 0) await bucket.delete(old);
        if (!listed.truncated) break;
        cursor = listed.cursor;
        if (!cursor) break;
      }
    }
    if (reuse) {
      // A box that stays in use is not wiped (delete-all would take a row written by a message that finished a moment ago): its rows
      // were deleted above, and the alarm is set for whatever is left.
      await this.arm();
      await this.syncIndex(alias);
      return { deleted };
    }
    try {
      await this.ctx.storage.deleteAlarm();
    } catch {}
    await this.ctx.storage.deleteAll();
    this.init();
    this.setMeta("retired", "1");
    return { deleted };
  }

  // ---- sending --------------------------------------------------------------

  /** Take `n` recipients from the device's hour and day allowances, or say when it may try again. */
  private async sendAdmit(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { n?: unknown; reply_id?: unknown };
    const n = Number(body.n);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) return json({ error: "invalid n" }, 400);
    const limits = mailLimits(this.env);
    let reply: { message_id: string } | null = null;
    if (body.reply_id !== undefined && body.reply_id !== null) {
      const id = Number(body.reply_id);
      const row = Number.isSafeInteger(id) && id > 0 ? this.rows("SELECT * FROM msg WHERE id = ? AND dir = 'in'", id)[0] : undefined;
      if (!row) return json({ error: "reply-not-found" }, 404);
      reply = { message_id: row.message_id };
    }
    const now = Date.now();
    const hour = Math.floor(now / HOUR_MS);
    const day = Math.floor(now / DAY_MS);
    const usedHour = this.window("out_hour", hour);
    const usedDay = this.window("out_day", day);
    if (limits.sendPerHour > 0 && usedHour + n > limits.sendPerHour) {
      return json({ error: "send-limit-hour", retry_after: Math.max(1, Math.ceil(((hour + 1) * HOUR_MS - now) / 1000)) }, 429);
    }
    if (limits.sendPerDay > 0 && usedDay + n > limits.sendPerDay) {
      return json({ error: "send-limit-day", retry_after: Math.max(1, Math.ceil(((day + 1) * DAY_MS - now) / 1000)) }, 429);
    }
    this.window("out_hour", hour, n);
    this.window("out_day", day, n);
    return json({ ok: true, reply, ...this.sendLeft(limits, now) });
  }

  /** Give recipients back: the message was not accepted for sending. */
  private async sendRefund(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { n?: unknown };
    const n = Number(body.n);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) return json({ error: "invalid n" }, 400);
    const now = Date.now();
    this.window("out_hour", Math.floor(now / HOUR_MS), -n);
    this.window("out_day", Math.floor(now / DAY_MS), -n);
    return json({ ok: true });
  }

  /** Note a message that was sent: metadata only, no body, so that `list --sent` and the device's own audit have it for the retention. */
  private async recordOut(request: Request, alias: string): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      to?: unknown; subject?: unknown; message_id?: unknown; size?: unknown; tag?: unknown; in_reply_to?: unknown; domain?: unknown;
    };
    const to = Array.isArray(body.to) ? body.to.filter((x): x is string => typeof x === "string").join(",").slice(0, 1000) : "";
    const tag = typeof body.tag === "string" ? body.tag.slice(0, 53) : "";
    const own = typeof body.domain === "string" ? formatAddress(alias, body.domain, tag) : alias;
    const text = (v: unknown, max: number): string => (typeof v === "string" ? oneLine(v, max) : "");
    const size = Number.isSafeInteger(body.size) && (body.size as number) >= 0 ? (body.size as number) : 0;
    const row = this.sql
      .exec<{ id: number }>(
        `INSERT INTO msg (dir, received_at, r2_key, size, tag, env_from, hdr_from, from_addr, rcpt, subject, message_id, in_reply_to, seen)
         VALUES ('out', ?, NULL, ?, ?, ?, '', ?, ?, ?, ?, ?, 1) RETURNING id`,
        Date.now(), size, tag, own, own, to, text(body.subject, 998), text(body.message_id, 998), text(body.in_reply_to, 998),
      )
      .one();
    await this.arm();
    return json({ ok: true, id: row.id });
  }
}

// ---- streaming helpers --------------------------------------------------------

/** A pass-through stream that keeps a copy of the first `max` bytes that go through it, and counts all of them. */
export function captureHead(max: number): {
  stream: TransformStream<Uint8Array, Uint8Array>;
  head: () => Uint8Array;
  /** Bytes that have gone through. */
  total: () => number;
  /** The source finished: every byte it had went through. */
  ended: () => boolean;
} {
  const kept = new Uint8Array(max);
  let filled = 0;
  let total = 0;
  let ended = false;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (filled < max) {
        const take = Math.min(max - filled, chunk.byteLength);
        kept.set(chunk.subarray(0, take), filled);
        filled += take;
      }
      controller.enqueue(chunk);
    },
    flush() {
      ended = true;
    },
  });
  return { stream, head: () => kept.slice(0, filled), total: () => total, ended: () => ended };
}

function randomKey(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
