// The operator's side of mail: reading and clearing the temporary mailboxes (src/mail-temp.ts). Routes under /admin/api/mail.
//
//   GET    /admin/api/mail/temp                                list the addresses: count, size, last received
//   GET    /admin/api/mail/temp/{id}/messages                  list one address's messages (same filters as a device's list)
//   GET    /admin/api/mail/temp/{id}/messages/{n}              a message; ?format=text|full to read it (marks it read), and
//   GET    /admin/api/mail/temp/{id}/messages/{n}/raw          the message as it arrived (download)
//   GET    /admin/api/mail/temp/{id}/messages/{n}/html         its HTML part, for a sandboxed frame
//   GET    /admin/api/mail/temp/{id}/messages/{n}/attachments/{i}
//   DELETE /admin/api/mail/temp/{id}/messages/{n}              one message
//   DELETE /admin/api/mail/temp/{id}/messages?...              many (ids, all, before, older_than)
//   DELETE /admin/api/mail/temp/{id}                           the whole address: its mail, its objects, its place in the list
//
// Who may call: only a request Cloudflare Access let through. This handler is reached from src/index.ts after that check (the same
// one that guards /admin and every /admin/api route, so deleting the Access application closes it), and it adds nothing of its own to
// trust: a device credential (Basic, X-Device-*, the page's session cookie) is never read here and opens nothing. The temporary boxes
// are not reachable from any other route: a device's routes name a box by the alias the registry holds for the authenticated device.

import type { Env } from "./config";
import { mailLimits, mailTempLimits } from "./config";
import { isTempBox, TEMP_BOX_RE } from "./mail-address";
import { boxCall, deleteQuery, listQuery, post, readView } from "./mail-routes";
import { forgetTemp, indexCall } from "./mail-temp";
import { jsonError, jsonOk, viewMessage } from "./mail-view";

const ID_RE = /^[1-9][0-9]{0,14}$/;

export interface MailAdminContext {
  request: Request;
  env: Env;
  url: URL;
}

/** The routes of /admin/api/mail, or null when the path is not ours. */
export async function handleMailAdmin(ctx: MailAdminContext): Promise<Response | null> {
  const { request, env, url } = ctx;
  if (url.pathname !== "/admin/api/mail" && !url.pathname.startsWith("/admin/api/mail/")) return null;
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  const domain = (env.MAIL_DOMAIN ?? "").trim().toLowerCase();
  if (!domain || !env.MAILBOX || !env.MAIL_BUCKET || !env.MAIL_TEMP_INDEX) {
    return jsonError(503, "mail-off", { hint: "MAIL_DOMAIN and the MAILBOX, MAIL_BUCKET and MAIL_TEMP_INDEX bindings are needed" });
  }
  const limits = mailLimits(env);
  const temp = mailTempLimits(env);

  if (path === "/admin/api/mail/temp") {
    if (method !== "GET") return jsonError(405, "method not allowed", { allow: "GET" });
    const listed = await indexCall(env, "/list");
    if (listed.status !== 200 || !Array.isArray(listed.body.addresses)) return jsonError(502, "mail-unavailable");
    const rows = listed.body.addresses as { id: string; created_at: number; last_at: number }[];
    // Each box says what it holds; a few at a time, so that 200 addresses are not 200 requests at once.
    const addresses: Record<string, unknown>[] = [];
    for (let i = 0; i < rows.length; i += 10) {
      const part = await Promise.all(
        rows.slice(i, i + 10).map(async (row) => {
          const info = await boxCall(env, "tmp:" + row.id)("/info").catch(() => ({ status: 0, body: {} as Record<string, unknown> }));
          return {
            id: row.id,
            address: "tmp." + row.id + "@" + domain,
            created_at: row.created_at,
            last_at: row.last_at,
            count: info.status === 200 ? info.body.count : null,
            bytes: info.status === 200 ? info.body.bytes : null,
            last_received: info.status === 200 ? info.body.last_received : null,
          };
        }),
      );
      addresses.push(...part);
    }
    return jsonOk({
      enabled: temp.enabled,
      domain,
      max_addresses: temp.maxAddresses,
      limits: { max_message_bytes: temp.maxMessageBytes, max_box_bytes: temp.maxBoxBytes, max_box_messages: temp.maxBoxMessages, in_per_hour: temp.inPerHour, retention_days: Math.round((limits.retentionMs / 86_400_000) * 1000) / 1000 },
      addresses,
    });
  }

  const match = /^\/admin\/api\/mail\/temp\/([^/]+)(?:\/(messages)(?:\/([^/]+)(?:\/(raw|html)|\/attachments\/([0-9]{1,3}))?)?)?$/.exec(path);
  if (!match) return jsonError(404, "not found");
  const id = match[1]!;
  // The name is checked against the shape of a box's name before it is used for anything: it cannot be an alias, a path or a prefix.
  if (!TEMP_BOX_RE.test("tmp:" + id)) return jsonError(400, "invalid address");
  const alias = "tmp:" + id;
  if (!isTempBox(alias)) return jsonError(400, "invalid address");

  // Only addresses on the list have a box to read: asking about any other name makes nothing.
  const known = await indexCall(env, "/has?id=" + encodeURIComponent(id));
  if (known.status === 404) return jsonError(404, "not-found");
  if (known.status !== 200) return jsonError(502, "mail-unavailable");
  const box = boxCall(env, alias);

  if (match[2] === undefined) {
    if (method !== "DELETE") return jsonError(405, "method not allowed", { allow: "DELETE" });
    // The whole address: the mail and its objects go, and the name leaves the list (which frees its place under the cap). The same name
    // can take mail again, and then starts a new box.
    const purged = await box("/purge", post({ reuse: true }));
    if (purged.status !== 200) return jsonError(502, "mail-unavailable");
    await indexCall(env, "/remove", { id });
    forgetTemp(id);
    return jsonOk({ ok: true, deleted: purged.body.deleted });
  }

  const messageId = match[3];
  if (messageId === undefined) {
    if (method === "GET") {
      const query = listQuery(url);
      if (query instanceof Response) return query;
      // Only received mail: a temporary box has nothing sent.
      query.set("dir", "in");
      const listed = await box("/list?" + query.toString());
      if (listed.status !== 200) return jsonError(502, "mail-unavailable");
      return jsonOk(listed.body);
    }
    if (method === "DELETE") {
      const wanted = deleteQuery(url);
      if (wanted instanceof Response) return wanted;
      const removed = await box("/delete-many", post({ ...wanted, dir: "in" }));
      if (removed.status !== 200) return jsonError(removed.status === 400 ? 400 : 502, String(removed.body.error ?? "mail-unavailable"));
      return jsonOk({ deleted: removed.body.deleted });
    }
    return jsonError(405, "method not allowed", { allow: "GET, DELETE" });
  }

  if (!ID_RE.test(messageId)) return jsonError(400, "invalid message id");
  const sub = match[4] ?? (match[5] !== undefined ? "attachment" : "");
  if (method === "DELETE" && sub === "") {
    const removed = await box("/delete", post({ id: Number(messageId) }));
    if (removed.status === 404) return jsonError(404, "not-found");
    if (removed.status !== 200) return jsonError(502, "mail-unavailable");
    return jsonOk({ ok: true });
  }
  if (method !== "GET") return jsonError(405, "method not allowed", { allow: sub ? "GET" : "GET, DELETE" });
  const view = readView(url, sub, match[5]);
  if (view instanceof Response) return view;
  return viewMessage({ env, alias, box, limits }, Number(messageId), view);
}
