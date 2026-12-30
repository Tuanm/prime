// MailTempIndexDO - the list of temporary mail addresses that have a mailbox, what each holds, and the cap on how many there may be.
//
// A temporary address (`tmp.<id>@<domain>` and its three spellings, src/mail-address.ts) needs no registration: whoever sends mail to one
// makes it. That is what bounds it here: before a mailbox is touched for a name nobody has used, this object says whether there is
// room. When there is not, it makes room: the address that has gone longest without mail (an empty one first) is closed and its mail
// deleted, because temporary mail is disposable and a stranger must not be able to keep the cap full. How often that may happen is
// itself limited (`MAIL_TEMP_EVICT_PER_HOUR`); past it a new name is refused until the next hour.
//
// Each row carries what the box holds (messages, bytes, the last arrival). The box reports it to /stat after every change, so the
// operator's list is one call to this object and not one call per box.
//
// It also looks after the list: a row that holds nothing and has been unused for the whole retention is closed (/sweep), a few at a
// time, from the daily cron and then from its own alarm until none are left. Box calls are made from here, object to object.
//
// One instance, named "global". Requests come only from the Worker and the boxes (src/mail-temp.ts, src/mail-do.ts), never from a client.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config";
import { readJsonObject } from "./do-body";
import { mailLimits, mailTempLimits } from "./config";
import { TEMP_BOX_RE } from "./mail-address";
import { SWEEP_BATCH } from "./mail-temp";
import { HitMeter, sendUsage } from "./usage";

interface Row extends Record<string, string | number | null> {
  id: string;
  created_at: number;
  last_at: number;
  count: number;
  bytes: number;
  last_received: number | null;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS temp (
     id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
     count INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, last_received INTEGER
   )`,
  // Names pushed out to make room, whose boxes still have to be emptied of what they held when they were pushed out.
  `CREATE TABLE IF NOT EXISTS closing (id TEXT PRIMARY KEY, evicted_at INTEGER NOT NULL)`,
  // How many names were pushed out in the current hour.
  `CREATE TABLE IF NOT EXISTS evicted (hour INTEGER PRIMARY KEY, n INTEGER NOT NULL)`,
];

const HOUR_MS = 3_600_000;
const SWEEP_CONTINUE_MS = 60_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

const COLUMNS = "id, created_at, last_at, count, bytes, last_received";

export class MailTempIndexDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    for (const statement of SCHEMA) this.sql.exec(statement);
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
      await this.sweep();
    });
  }

  private count(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp").one().n;
  }

  /** Ask a box to empty itself (it stays usable). `ifEmpty` makes it refuse when it holds, or is taking in, a message. */
  private async purgeBox(id: string, how: { ifEmpty?: boolean; before?: number }): Promise<{ ok: boolean; skipped: boolean; count: number; bytes: number; last_received: number | null }> {
    const alias = "tmp:" + id;
    const none = { ok: false, skipped: false, count: 0, bytes: 0, last_received: null };
    if (!this.env.MAILBOX) return none;
    try {
      const response = await this.env.MAILBOX.get(this.env.MAILBOX.idFromName(alias)).fetch("https://mailbox/purge", {
        method: "POST",
        headers: { "x-mail-alias": alias, "content-type": "application/json" },
        body: JSON.stringify({ reuse: true, ...(how.ifEmpty ? { if_empty: true } : {}), ...(how.before !== undefined ? { before: how.before } : {}) }),
      });
      const body = (await response.json().catch(() => ({}))) as { skipped?: unknown; count?: unknown; bytes?: unknown; last_received?: unknown };
      return {
        ok: response.status === 200,
        skipped: body.skipped === true,
        count: Number(body.count) || 0,
        bytes: Number(body.bytes) || 0,
        last_received: typeof body.last_received === "number" ? body.last_received : null,
      };
    } catch {
      return none;
    }
  }

  /**
   * Empty the boxes of the names that were pushed out, of the mail they held when they were. A name that came back (it is no longer
   * marked) is skipped, and is looked at again right before its box is asked, since the loop awaits between names; mail that arrived
   * after the name was pushed out is not touched by the box (it deletes only what was received up to that moment).
   */
  private async drain(limit: number): Promise<{ done: number; failed: number }> {
    const rows = this.sql.exec<{ id: string; evicted_at: number }>("SELECT id, evicted_at FROM closing ORDER BY evicted_at LIMIT ?", limit).toArray();
    let done = 0;
    let failed = 0;
    for (const row of rows) {
      const still = this.sql.exec<{ evicted_at: number }>("SELECT evicted_at FROM closing WHERE id = ?", row.id).toArray()[0];
      if (!still || still.evicted_at !== row.evicted_at) continue;
      const result = await this.purgeBox(row.id, { before: row.evicted_at });
      if (result.ok) {
        this.sql.exec("DELETE FROM closing WHERE id = ? AND evicted_at = ?", row.id, row.evicted_at);
        done++;
      } else failed++;
    }
    return { done, failed };
  }

  private async serve(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/list") {
      const rows = this.sql.exec<Row>(`SELECT ${COLUMNS} FROM temp ORDER BY COALESCE(last_received, last_at) DESC`).toArray();
      return json({ addresses: rows, max: mailTempLimits(this.env).maxAddresses });
    }
    if (request.method === "GET" && path === "/has") {
      const id = new URL(request.url).searchParams.get("id") ?? "";
      if (!TEMP_BOX_RE.test("tmp:" + id)) return json({ error: "invalid id" }, 400);
      const row = this.sql.exec<Row>(`SELECT ${COLUMNS} FROM temp WHERE id = ?`, id).toArray()[0];
      return row ? json({ ok: true, created_at: row.created_at, last_at: row.last_at }) : json({ error: "not-found" }, 404);
    }
    if (request.method !== "POST") return json({ error: "not found" }, 404);
    const body = (await readJsonObject(request)) as Record<string, unknown>;
    if (path === "/sweep") return json({ ok: true, ...(await this.sweep()) });
    const id = typeof body.id === "string" ? body.id : "";
    // The same shape as the box's name, so that nothing else can be listed, or later passed on to a box.
    if (!TEMP_BOX_RE.test("tmp:" + id)) return json({ error: "invalid id" }, 400);

    if (path === "/admit") return this.admit(id);
    if (path === "/stat") return this.stat(id, body);
    if (path === "/remove") {
      // Conditions let a caller that has just emptied a box close its row only if nothing has arrived since.
      const where = ["id = ?"];
      const params: (string | number)[] = [id];
      if (body.if_empty === true) where.push("count = 0");
      if (typeof body.if_last_at === "number") (where.push("last_at = ?"), params.push(body.if_last_at));
      const had = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM temp WHERE ${where.join(" AND ")}`, ...params).one().n > 0;
      if (had) this.sql.exec(`DELETE FROM temp WHERE ${where.join(" AND ")}`, ...params);
      return json({ ok: true, removed: had });
    }
    return json({ error: "not found" }, 404);
  }

  /**
   * Make room for one more row: when the cap is reached, push out the address that has gone longest without mail (an empty one first)
   * and note its box as one to empty. No await, so that however many requests arrive together the count never passes the cap.
   * Says no (and pushes nobody out) when this hour's allowance of pushing out is used up.
   */
  private makeRoom(now: number): { ok: boolean; evicted: number } {
    const limits = mailTempLimits(this.env);
    if (this.count() < limits.maxAddresses) return { ok: true, evicted: 0 };
    const hour = Math.floor(now / HOUR_MS);
    const used = this.sql.exec<{ n: number }>("SELECT n FROM evicted WHERE hour = ?", hour).toArray()[0]?.n ?? 0;
    const room = limits.evictPerHour > 0 ? limits.evictPerHour - used : Infinity;
    const need = this.count() - limits.maxAddresses + 1;
    if (room < need) return { ok: false, evicted: 0 };
    let evicted = 0;
    for (let i = 0; i < need; i++) {
      const victim = this.sql.exec<{ id: string }>("SELECT id FROM temp ORDER BY (count > 0), COALESCE(last_received, last_at) ASC LIMIT 1").toArray()[0];
      if (!victim) break;
      this.sql.exec("DELETE FROM temp WHERE id = ?", victim.id);
      this.sql.exec("INSERT INTO closing (id, evicted_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET evicted_at = excluded.evicted_at", victim.id, now);
      evicted++;
    }
    this.sql.exec("DELETE FROM evicted WHERE hour < ?", hour);
    this.sql.exec("INSERT INTO evicted (hour, n) VALUES (?, ?) ON CONFLICT(hour) DO UPDATE SET n = n + excluded.n", hour, evicted);
    return { ok: true, evicted };
  }

  /** The names are not logged: they were chosen by strangers. */
  private async closeEvicted(evicted: number): Promise<void> {
    if (evicted <= 0) return;
    console.warn("mail temp evicted " + JSON.stringify({ evicted }));
    await this.drain(evicted);
  }

  /** A message is about to be taken for this name: is there room, or can room be made? */
  private async admit(id: string): Promise<Response> {
    const now = Date.now();
    // Whatever happens next, this name is in use: it is not one to be emptied for having been pushed out earlier.
    this.sql.exec("DELETE FROM closing WHERE id = ?", id);
    const known = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp WHERE id = ?", id).one().n > 0;
    if (known) {
      this.sql.exec("UPDATE temp SET last_at = ? WHERE id = ?", now, id);
      return json({ ok: true, created: false });
    }
    const room = this.makeRoom(now);
    if (!room.ok) return json({ error: "temp-full" }, 507);
    this.sql.exec("INSERT INTO temp (id, created_at, last_at) VALUES (?, ?, ?)", id, now, now);
    await this.closeEvicted(room.evicted);
    return json({ ok: true, created: true, evicted: room.evicted });
  }

  /**
   * A box says what it holds. After an arrival (`ingest`) the row is made if it is missing (a box that took mail has a place in the
   * list, even if its name was pushed out while the message was on its way) and counts as used now; after anything else a row that is
   * gone stays gone. A row made this way also makes room, and when the hour's allowance of pushing out is used up it is made anyway:
   * the list is over its cap by what was in flight, and the next new name or the sweep brings it back.
   */
  private async stat(id: string, body: Record<string, unknown>): Promise<Response> {
    const count = Number(body.count);
    const bytes = Number(body.bytes);
    const last = body.last_received === null || body.last_received === undefined ? null : Number(body.last_received);
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(bytes) || bytes < 0 || (last !== null && !Number.isSafeInteger(last))) {
      return json({ error: "invalid stat" }, 400);
    }
    const now = Date.now();
    if (body.ingest !== true) {
      this.sql.exec("UPDATE temp SET count = ?, bytes = ?, last_received = ? WHERE id = ?", count, bytes, last, id);
      return json({ ok: true });
    }
    this.sql.exec("DELETE FROM closing WHERE id = ?", id);
    const known = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp WHERE id = ?", id).one().n > 0;
    let evicted = 0;
    if (known) this.sql.exec("UPDATE temp SET count = ?, bytes = ?, last_received = ?, last_at = ? WHERE id = ?", count, bytes, last, now, id);
    else {
      evicted = this.makeRoom(now).evicted;
      this.sql.exec("INSERT INTO temp (id, created_at, last_at, count, bytes, last_received) VALUES (?, ?, ?, ?, ?, ?)", id, now, now, count, bytes, last);
    }
    await this.closeEvicted(evicted);
    return json({ ok: true });
  }

  /**
   * Close the rows that hold nothing and have had no mail for the whole retention (which frees their places), and empty the boxes of
   * names that were pushed out. At most SWEEP_BATCH boxes a call; when more are waiting the alarm comes back for them.
   */
  private async sweep(): Promise<{ removed: number; failed: number; remaining: number }> {
    const retentionMs = mailLimits(this.env).retentionMs;
    const cutoff = Date.now() - retentionMs;
    let removed = 0;
    let failed = 0;
    const left = (await this.drain(SWEEP_BATCH)).failed;
    failed += left;
    const idle = this.sql
      .exec<{ id: string; last_at: number }>("SELECT id, last_at FROM temp WHERE count = 0 AND last_at < ? ORDER BY last_at ASC LIMIT ?", cutoff, SWEEP_BATCH)
      .toArray();
    for (const row of idle) {
      // The box has the last word on whether it is empty, and the row is closed only if nothing was seen since it was read.
      const purged = await this.purgeBox(row.id, { ifEmpty: true });
      if (!purged.ok) {
        failed++;
        continue;
      }
      if (purged.skipped) {
        // It holds mail after all (or is taking some in): the row says so now, and is no longer a candidate.
        this.sql.exec("UPDATE temp SET count = ?, bytes = ?, last_received = ?, last_at = ? WHERE id = ?", Math.max(1, purged.count), purged.bytes, purged.last_received, Date.now(), row.id);
        continue;
      }
      const gone = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp WHERE id = ? AND last_at = ? AND count = 0", row.id, row.last_at).one().n;
      if (gone > 0) {
        this.sql.exec("DELETE FROM temp WHERE id = ? AND last_at = ? AND count = 0", row.id, row.last_at);
        removed++;
      }
    }
    const remaining =
      this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp WHERE count = 0 AND last_at < ?", cutoff).one().n +
      this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM closing").one().n;
    // Failures are not retried at once (that would loop on a box that cannot be reached): the next daily run does.
    try {
      if (remaining > 0 && failed === 0) await this.ctx.storage.setAlarm(Date.now() + SWEEP_CONTINUE_MS);
      else if (remaining === 0) await this.ctx.storage.deleteAlarm();
    } catch {}
    return { removed, failed, remaining };
  }
}
