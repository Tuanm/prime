// Temporary mailboxes: mail to `tmp.<id>`, `tmp_<id>`, `temp.<id>` or `temp_<id>` at the mail domain is kept, and only the operator reads it.
//
// They replace a forwarder Worker that matched the same names. Nothing is forwarded or answered, and nothing can be sent from one.
// Each address is a MailboxDO named `tmp:<id>` (the same object, streaming and retention as a device's box, with tighter limits:
// `mailTempLimits`), and the names that exist are listed in the MailTempIndexDO, which also caps how many there may be. No device
// credential reaches them: the device routes name a box by the alias the registry holds for the authenticated device, and a temporary
// name is not one (a ":" is not in an alias).
//
// What bounds the cost of a name anyone can make up: the number of addresses, the size, count and hourly rate of a box, and the seven
// days. A flood of new names is stopped by the cap, and an isolate does not even ask again for a few seconds.

import type { Env } from "./config";
import { mailTempLimits } from "./config";
import { isTempBox } from "./mail-address";

const ADMIT_TTL_MS = 60_000;
const FULL_TTL_MS = 10_000;
const ADMIT_CACHE_MAX = 500;

// Names this isolate has just had admitted, so that a run of mail to one address asks the index once a minute, not once a message.
// A box enforces its own limits on every message regardless. When the index says it is full, every unknown name is refused for a few
// seconds without asking: that is what keeps a flood of made-up names from costing a request each.
const admitted = new Map<string, number>();
let fullUntil = 0;

/** Forget what this isolate has been told (the clock moved, or a test). */
export function resetTempCache(): void {
  admitted.clear();
  fullUntil = 0;
}

function indexStub(env: Env): DurableObjectStub {
  return env.MAIL_TEMP_INDEX!.get(env.MAIL_TEMP_INDEX!.idFromName("global"));
}

export async function indexCall(env: Env, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await indexStub(env).fetch("https://index" + path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {}
  return { status: response.status, body: parsed };
}

/** Whether there is room for a temporary address: "ok", or "full" when the cap is reached and the name is new. Throws when the index cannot say. */
export async function admitTemp(env: Env, id: string): Promise<"ok" | "full"> {
  const now = Date.now();
  const hit = admitted.get(id);
  if (hit !== undefined && now - hit >= 0 && now - hit < ADMIT_TTL_MS) return "ok";
  if (now < fullUntil && !admitted.has(id)) return "full";
  const answer = await indexCall(env, "/admit", { id });
  if (answer.status === 507) {
    fullUntil = now + FULL_TTL_MS;
    return "full";
  }
  if (answer.status !== 200) throw new Error("temp index answered " + answer.status);
  if (admitted.size >= ADMIT_CACHE_MAX) admitted.clear();
  admitted.set(id, now);
  return "ok";
}

/** A temporary address is gone from the list (its mailbox emptied): ask again next time. */
export function forgetTemp(id: string): void {
  admitted.delete(id);
  fullUntil = 0;
}

/** Whether temporary addresses are on at all: switched on, and the index is bound. */
export function tempAvailable(env: Env): boolean {
  return mailTempLimits(env).enabled && Boolean(env.MAIL_TEMP_INDEX);
}

/**
 * The daily pass over temporary boxes: each deletes what is past its retention, and an address that holds nothing and has had no mail
 * for the whole retention leaves the list, which frees its place under the cap.
 */
export async function sweepTemp(env: Env, retentionMs: number): Promise<{ boxes: number; deleted: number; removed: number; failed: number }> {
  const report = { boxes: 0, deleted: 0, removed: 0, failed: 0 };
  if (!env.MAIL_TEMP_INDEX || !env.MAILBOX) return report;
  const listed = await indexCall(env, "/list");
  const rows = Array.isArray(listed.body.addresses) ? (listed.body.addresses as { id?: unknown; last_at?: unknown }[]) : [];
  for (const row of rows) {
    if (typeof row.id !== "string" || !isTempBox("tmp:" + row.id)) continue;
    report.boxes++;
    const alias = "tmp:" + row.id;
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(alias));
    const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> => {
      const r = await stub.fetch("https://mailbox" + path, { ...init, headers: { "x-mail-alias": alias, ...(init?.headers as Record<string, string> | undefined) } });
      return { status: r.status, body: ((await r.json().catch(() => ({}))) as Record<string, unknown>) ?? {} };
    };
    try {
      const done = await call("/gc", { method: "POST" });
      if (done.status !== 200) {
        report.failed++;
        continue;
      }
      report.deleted += Number(done.body.deleted) || 0;
      const info = await call("/info");
      const idle = typeof row.last_at === "number" && Date.now() - row.last_at > retentionMs;
      if (info.status === 200 && info.body.count === 0 && idle) {
        // Empty and unused for the whole retention: closed, so the address stops counting. Its objects are listed away too.
        const purged = await call("/purge", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reuse: true }) });
        if (purged.status === 200) {
          await indexCall(env, "/remove", { id: row.id });
          forgetTemp(row.id);
          report.removed++;
        } else report.failed++;
      }
    } catch {
      report.failed++;
    }
  }
  return report;
}
