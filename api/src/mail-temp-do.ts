// MailTempIndexDO - the list of temporary mail addresses that have a mailbox, and the cap on how many there may be.
//
// A temporary address (`tmp.<id>@<domain>` and its three spellings, src/mail-address.ts) needs no registration: whoever sends mail to one
// makes it. That is what bounds it here: before a mailbox is touched for a name nobody has used, this object says whether there is
// room. It holds the names only (and when each was made and last used); what a box holds, it holds, and the operator's list asks each box.
//
// One instance, named "global". Requests come only from the Worker (src/mail-temp.ts), never from a client.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./config";
import { mailTempLimits } from "./config";
import { TEMP_BOX_RE } from "./mail-address";
import { HitMeter, sendUsage } from "./usage";

interface Row extends Record<string, string | number | null> {
  id: string;
  created_at: number;
  last_at: number;
}

const SCHEMA = [`CREATE TABLE IF NOT EXISTS temp (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_at INTEGER NOT NULL)`];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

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

  private async serve(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/list") {
      const rows = this.sql.exec<Row>("SELECT id, created_at, last_at FROM temp ORDER BY last_at DESC").toArray();
      return json({ addresses: rows.map((r) => ({ id: r.id, created_at: r.created_at, last_at: r.last_at })), max: mailTempLimits(this.env).maxAddresses });
    }
    if (request.method === "GET" && path === "/has") {
      const id = new URL(request.url).searchParams.get("id") ?? "";
      if (!TEMP_BOX_RE.test("tmp:" + id)) return json({ error: "invalid id" }, 400);
      const row = this.sql.exec<Row>("SELECT id, created_at, last_at FROM temp WHERE id = ?", id).toArray()[0];
      return row ? json({ ok: true, created_at: row.created_at, last_at: row.last_at }) : json({ error: "not-found" }, 404);
    }
    if (request.method !== "POST") return json({ error: "not found" }, 404);
    const body = (await request.json().catch(() => ({}))) as { id?: unknown };
    const id = typeof body.id === "string" ? body.id : "";
    // The same shape as the box's name, so that nothing else can be listed, or later passed on to a box.
    if (!TEMP_BOX_RE.test("tmp:" + id)) return json({ error: "invalid id" }, 400);

    if (path === "/admit") {
      const now = Date.now();
      const known = this.sql.exec<Row>("SELECT id FROM temp WHERE id = ?", id).toArray().length > 0;
      if (known) {
        this.sql.exec("UPDATE temp SET last_at = ? WHERE id = ?", now, id);
        return json({ ok: true, created: false });
      }
      const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp").one().n;
      if (count >= mailTempLimits(this.env).maxAddresses) return json({ error: "temp-full" }, 507);
      this.sql.exec("INSERT INTO temp (id, created_at, last_at) VALUES (?, ?, ?)", id, now, now);
      return json({ ok: true, created: true });
    }
    if (path === "/remove") {
      const had = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM temp WHERE id = ?", id).one().n > 0;
      this.sql.exec("DELETE FROM temp WHERE id = ?", id);
      return json({ ok: true, removed: had });
    }
    return json({ error: "not found" }, 404);
  }
}
