// The mail page: GET /mails. A registered device's own mailbox, in the look of /files (the same stylesheet, rows, dialogs and toasts).
//
// The page carries no mail: it is a shell and a script, and every message is fetched from /api/mail with the session cookie the sign-in
// form (src/gate-ui.ts) left. Nothing of a message is put in the page as markup (src/mail-ui-shared.ts says how it is shown), and the
// page's own CSP lets it talk to nothing but this gateway: images and fonts excepted, and one frame for the sandboxed HTML of a message.

import { FAVICON, UI_CSS } from "./ui-css";
import { TOASTS_HTML, TOAST_SCRIPT } from "./ui-toast";
import { esc } from "./files-ui";
import { DIALOG_SCRIPT, MAIL_VIEW_CSS, MAIL_VIEW_SCRIPT } from "./mail-ui-shared";

const MAILS_CSS = String.raw`
      /* The section's two icon buttons, side by side. The refresh one is the "+" button with an icon in it. */
      .head-actions {
        display: inline-flex;
        gap: 6px;
      }
      .plus svg {
        display: block;
        margin: auto;
      }
      .plus:focus-visible {
        outline: 2px solid #111;
        outline-offset: 2px;
      }
      .plus:disabled {
        opacity: 0.35;
        cursor: default;
      }
      .plus.spin svg {
        animation: plus-spin 0.8s linear infinite;
      }
      @keyframes plus-spin {
        to {
          transform: rotate(360deg);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .plus.spin svg {
          animation: none;
        }
      }
      /* Like /files: the admin page's stylesheet, a little wider, because a row carries more columns than one input. */
      body {
        width: 720px;
      }
      .sub a {
        color: #999;
        text-decoration: underline;
        cursor: pointer;
      }
      .sub a:hover,
      .sub a:focus-visible {
        color: #111;
      }
      .addr-card {
        display: flex;
        align-items: center;
        gap: 10px;
      }
      .addr-card .addr {
        flex: 1;
        min-width: 0;
        font-size: 14px;
        font-weight: 700;
        word-break: break-all;
      }
      .addr-card .btn {
        padding: 5px 12px;
      }
      /* The filters: inputs drawn like the file page's options row. */
      .mail-filters {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        margin-bottom: 10px;
        font-size: 11px;
        color: #666;
      }
      .mail-filters input[type="text"] {
        font-family: inherit;
        font-size: 12px;
        border: 1px solid #111;
        background: #fff;
        color: #111;
        padding: 5px 7px;
        min-width: 0;
        flex: 1 1 130px;
      }
      .mail-filters input[type="text"]:focus {
        outline: none;
        background: #fafafa;
      }
      .mail-filters label {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
        cursor: pointer;
      }
      .mail-filters .btn {
        padding: 5px 12px;
      }
      /* Select all, how many are selected, and what can be done with them. */
      .mail-bulk {
        display: flex;
        align-items: center;
        gap: 10px;
        margin: 0 0 8px 20px;
        font-size: 11px;
        color: #666;
        min-height: 28px;
      }
      .mail-bulk .grow {
        flex: 1;
      }
      .mail-bulk .btn {
        padding: 5px 12px;
        font-size: 11px;
      }
      input[type="checkbox"] {
        accent-color: #111;
        width: 14px;
        height: 14px;
        flex: none;
        margin: 0;
        cursor: pointer;
      }
      /* Mail rows: select | from | subject | tag | when | size | verdict | menu. */
      .mail-cols {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 10px;
        cursor: pointer;
      }
      .mail-cols:focus-visible {
        outline: 1px dotted #111;
        outline-offset: 3px;
      }
      .mfrom {
        width: 160px;
        flex: none;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .msubj {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .row.unread .mfrom,
      .row.unread .msubj {
        font-weight: 700;
      }
      .mtag {
        flex: none;
        max-width: 70px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 10px;
        color: #666;
        border: 1px solid #ccc;
        padding: 0 5px;
      }
      .mwhen {
        width: 66px;
        flex: none;
        font-size: 12px;
        color: #666;
        text-align: right;
      }
      .msize {
        width: 64px;
        flex: none;
        font-size: 12px;
        color: #666;
        text-align: right;
      }
      .mverdict {
        width: 78px;
        flex: none;
        text-align: right;
      }
      .mverdict .mail-badge {
        max-width: 78px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .empty.err {
        color: #b91c1c;
        border-color: #b91c1c;
      }
      .more-wrap {
        display: flex;
        justify-content: center;
        margin: 6px 0 0 20px;
      }
      .mail-field {
        display: block;
        font-size: 10px;
        color: #999;
        text-transform: uppercase;
        letter-spacing: 0.8px;
        margin: 10px 12px 4px;
      }
      .mail-input {
        display: block;
        font: inherit;
        font-size: 13px;
        width: calc(100% - 24px);
        margin: 0 12px;
        box-sizing: border-box;
        padding: 8px 10px;
        border: 1px solid #ddd;
        background: #fff;
        color: #111;
      }
      .mail-input:focus {
        outline: none;
        border-color: #111;
      }
      textarea.mail-input {
        min-height: 160px;
        resize: vertical;
      }
      /* Last in the sheet on purpose: a media query wins over a rule of equal specificity only by source order. */
      @media (max-width: 760px) {
        body {
          width: auto;
          margin: 24px 14px;
        }
        .mail-cols {
          flex-wrap: wrap;
          row-gap: 2px;
        }
        .mfrom,
        .msubj {
          flex: 1 0 100%;
          width: auto;
        }
        /* On a phone the small columns sit under the subject, from the left. */
        .mwhen,
        .msize,
        .mverdict {
          width: auto;
          text-align: left;
        }
        .mail-bulk {
          flex-wrap: wrap;
        }
      }
`;

function head(title: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="referrer" content="no-referrer" />',
    "    <title>" + esc(title) + "</title>",
    '    <link rel="icon" href="' + FAVICON + '" />',
    '    <link rel="preconnect" href="https://fonts.googleapis.com" />',
    '    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />',
    '    <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&display=swap" rel="stylesheet" />',
    "    <style>",
    UI_CSS + MAIL_VIEW_CSS + MAILS_CSS,
    "    </style>",
    "  </head>",
  ].join("\n");
}

/** The refresh icon: the "+" next to it is a glyph in a filled square, this is two arrows in a circle in the same colour (currentColor). */
const REFRESH_ICON =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" aria-hidden="true" focusable="false"><path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1"/><path d="M13.5 2v3h-3"/></svg>';

/** JSON for embedding in a <script> tag, with the sequences that could close it escaped. */
function safeJson(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const PAGE_SCRIPT = String.raw`
      (function () {
        var DEVICE = (window.__MAIL__ || {}).device || "";
        var PAGE = 25;
        var listEl = document.getElementById("list");
        var addrEl = document.getElementById("address");
        var usageEl = document.getElementById("usage");
        var moreEl = document.getElementById("more");
        var bulkEl = document.getElementById("bulk");
        var selectAll = document.getElementById("selectAll");
        var selCount = document.getElementById("selCount");
        var delSel = document.getElementById("delSel");
        var delAll = document.getElementById("delAll");
        var composeBtn = document.getElementById("composeBtn");
        var refreshBtn = document.getElementById("refreshBtn");
        var filtersEl = document.getElementById("filters");
        var fFrom = document.getElementById("fFrom");
        var fSubject = document.getElementById("fSubject");
        var fTag = document.getElementById("fTag");
        var fUnseen = document.getElementById("fUnseen");
        var fUnseenLabel = document.getElementById("fUnseenLabel");
        var tabButtons = document.querySelectorAll("#mailTabs .utab");
        ${TOAST_SCRIPT}
        function setStatus(msg, isErr) { toast(msg, isErr ? "error" : "success"); }
        ${DIALOG_SCRIPT}
        ${MAIL_VIEW_SCRIPT}

        var state = { dir: "in", messages: [], next: null, selected: {}, filter: {}, info: null, loading: false, token: 0 };

        // ---- the gateway ----
        // A 401 is the session ending (an hour, or a rotated token): the page goes back to the sign-in form instead of showing errors.
        function api(path, opts) {
          opts = opts || {};
          var headers = {};
          if (opts.body !== undefined) headers["content-type"] = "application/json";
          return fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body, credentials: "same-origin", cache: "no-store" }).then(function (r) {
            if (r.status === 401) { setTimeout(function () { window.location.reload(); }, 600); }
            return r.json().catch(function () { return {}; }).then(function (j) {
              if (!r.ok) {
                var e = new Error(apiError(r.status, j));
                e.status = r.status;
                throw e;
              }
              return j;
            });
          });
        }
        function apiError(status, j) {
          var code = j && typeof j.error === "string" ? j.error : "";
          if (status === 401) return "Your session ended. Signing in again\u2026";
          if (status === 403 && code === "device disabled") return "This device is disabled.";
          if (status === 429) return "Too many requests" + (j && j.retry_after ? ": try again in " + j.retry_after + " s." : ": try again in a moment.");
          if (status === 503) return "Mail is not available on this gateway right now.";
          if (code === "send-limit-hour" || code === "send-limit-day" || code === "send-limit-global") return "The sending limit is used up" + (j.retry_after ? ": try again in " + Math.ceil(j.retry_after / 60) + " min." : ".");
          if (code === "recipient-suppressed") return "That recipient has asked not to be sent to, or bounced before.";
          return (code || "HTTP " + status) + (j && j.hint ? " (" + j.hint + ")" : "");
        }

        // ---- the address and what it holds ----
        function renderAddress() {
          addrEl.textContent = "";
          var info = state.info;
          if (!info) return;
          var wrap = document.createElement("div");
          wrap.className = "addr-card";
          var a = document.createElement("span");
          a.className = "addr";
          a.textContent = info.address;
          var copy = document.createElement("button");
          copy.type = "button";
          copy.className = "btn secondary";
          copy.textContent = "Copy";
          copy.addEventListener("click", function () {
            if (navigator.clipboard) navigator.clipboard.writeText(info.address).then(function () { setStatus("address copied"); }, function () { setStatus(info.address); });
            else setStatus(info.address);
          });
          wrap.appendChild(a);
          wrap.appendChild(copy);
          var tip = document.createElement("div");
          tip.className = "usage-counts";
          tip.textContent = "Add +anything before the @ to tag mail from one service, for example " + info.alias + "+shop@" + info.domain + ".";
          addrEl.appendChild(wrap);
          addrEl.appendChild(tip);
        }

        function renderUsage() {
          usageEl.textContent = "";
          var info = state.info;
          if (!info) return;
          var u = info.usage || { count: 0, bytes: 0 };
          var l = info.limits || {};
          var byCount = l.max_box_messages ? u.count / l.max_box_messages : 0;
          var byBytes = l.max_box_bytes ? u.bytes / l.max_box_bytes : 0;
          var pct = Math.min(100, Math.round(Math.max(byCount, byBytes) * 100));
          var top = document.createElement("div");
          top.className = "usage-top";
          var money = document.createElement("span");
          money.className = "usage-money";
          money.textContent = u.count + " of " + (l.max_box_messages || "?");
          var of = document.createElement("span");
          of.className = "usage-of";
          of.textContent = "messages";
          var right = document.createElement("span");
          right.className = "usage-month";
          right.textContent = l.retention_days ? "kept " + l.retention_days + " days" : "";
          top.appendChild(money); top.appendChild(of); top.appendChild(right);
          var bar = document.createElement("div");
          bar.className = "usage-bar";
          var fill = document.createElement("span");
          fill.style.width = pct + "%";
          if (pct >= 100) fill.className = "over";
          bar.appendChild(fill);
          var parts = document.createElement("div");
          parts.className = "usage-parts";
          parts.textContent = mailBytes(u.bytes) + " of " + mailBytes(l.max_box_bytes || 0) + " \u00b7 one message up to " + mailBytes(l.max_message_bytes || 0);
          var counts = document.createElement("div");
          counts.className = "usage-counts";
          var s = info.send || {};
          var bits = [];
          if (!s.enabled) bits.push("sending is off");
          else {
            if (s.left_hour != null) bits.push(s.left_hour + " of " + l.send_per_hour + " recipients left this hour");
            if (s.left_day != null) bits.push(s.left_day + " of " + l.send_per_day + " left today");
            if (!bits.length) bits.push("sending is not limited");
          }
          counts.textContent = bits.join(" \u00b7 ");
          usageEl.appendChild(top); usageEl.appendChild(bar); usageEl.appendChild(parts); usageEl.appendChild(counts);
          composeBtn.disabled = !s.enabled;
          composeBtn.title = s.enabled ? "Write a message" : "Sending is off on this gateway";
        }

        function loadInfo() {
          return api("/api/mail").then(function (j) { state.info = j; renderAddress(); renderUsage(); }).catch(function (e) { setStatus(e.message, true); });
        }

        // ---- the list ----
        function filterQuery() {
          var q = [];
          var f = state.filter;
          if (f.from) q.push("from=" + encodeURIComponent(f.from));
          if (f.subject) q.push("subject=" + encodeURIComponent(f.subject));
          if (f.tag) q.push("tag=" + encodeURIComponent(f.tag));
          if (f.unseen && state.dir === "in") q.push("unseen=1");
          return q;
        }
        function loadList(more) {
          var token = ++state.token;
          if (!more) { state.messages = []; state.next = null; state.selected = {}; }
          state.loading = true;
          render();
          var q = ["dir=" + state.dir, "limit=" + PAGE].concat(filterQuery());
          if (more && state.next) q.push("before=" + state.next);
          return api("/api/mail/messages?" + q.join("&"))
            .then(function (j) {
              if (token !== state.token) return;
              state.loading = false;
              state.error = "";
              state.messages = state.messages.concat(j.messages || []);
              state.next = j.next_before || null;
              render();
            })
            .catch(function (e) {
              if (token !== state.token) return;
              state.loading = false;
              state.error = e.message;
              render();
            });
        }

        function selectedIds() {
          return Object.keys(state.selected).filter(function (k) { return state.selected[k]; }).map(Number);
        }

        function updateBulk() {
          var n = selectedIds().length;
          selCount.textContent = n ? n + " selected" : state.messages.length + (state.next ? "+" : "") + (state.messages.length === 1 && !state.next ? " message" : " messages");
          delSel.disabled = n === 0;
          selectAll.checked = n > 0 && n === state.messages.length;
          selectAll.indeterminate = n > 0 && n < state.messages.length;
          bulkEl.style.display = state.messages.length || state.loading ? "" : "none";
          delAll.disabled = !state.messages.length;
        }

        function rowFor(m) {
          var out = state.dir === "out";
          var li = document.createElement("li");
          li.className = "row" + (!out && !m.seen ? " unread" : "");
          li.dataset.id = String(m.id);
          var dot = document.createElement("span");
          dot.className = "dot " + (!out && !m.seen ? "on" : "idle");
          dot.title = out ? "sent" : m.seen ? "read" : "unread";
          li.appendChild(dot);
          var box = document.createElement("div");
          box.className = "box";
          var cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !!state.selected[m.id];
          cb.setAttribute("aria-label", "Select message " + m.id);
          cb.addEventListener("change", function () { state.selected[m.id] = cb.checked; updateBulk(); });
          box.appendChild(cb);
          var cols = document.createElement("div");
          cols.className = "mail-cols";
          cols.tabIndex = 0;
          cols.setAttribute("role", "button");
          var who = out ? "To " + mailClean(m.to, 200) : mailClean(m.from_addr || m.from, 200) || "(no sender)";
          var subject = mailClean(m.subject, 300) || "(no subject)";
          cols.setAttribute("aria-label", (out ? "Open sent message to " : "Open message from ") + who + ": " + subject + (!out && !m.seen ? " (unread)" : ""));
          var from = document.createElement("div"); from.className = "mfrom"; from.textContent = who; from.title = out ? mailClean(m.to, 600) : mailClean(m.from, 400);
          var subj = document.createElement("div"); subj.className = "msubj"; subj.textContent = subject;
          cols.appendChild(from); cols.appendChild(subj);
          if (m.tag) { var tag = document.createElement("div"); tag.className = "mtag"; tag.textContent = mailClean(m.tag, 64); tag.title = "tag"; cols.appendChild(tag); }
          var when = document.createElement("div"); when.className = "mwhen"; when.textContent = mailAgo(m.received_at); when.title = mailWhen(m.received_at);
          var size = document.createElement("div"); size.className = "msize"; size.textContent = out ? "" : mailBytes(m.size);
          cols.appendChild(when); cols.appendChild(size);
          if (!out) {
            var v = mailAuth(m.auth);
            var verdict = document.createElement("div"); verdict.className = "mverdict";
            var badge = document.createElement("span"); badge.className = "mail-badge " + v.kind; badge.textContent = v.kind === "ok" ? "ok" : v.kind === "bad" ? "failed" : "-"; badge.title = v.title;
            verdict.appendChild(badge); cols.appendChild(verdict);
          }
          function open() {
            mailOpenMessage({
              base: "/api/mail/messages",
              id: m.id,
              meta: m,
              out: out,
              onRead: function () { m.seen = true; li.className = "row"; dot.className = "dot idle"; dot.title = "read"; },
              onDelete: function () { removeLocal([m.id]); loadInfo(); },
              reply: out ? null : function (msg) { compose({ to: msg.from_addr, subject: /^re:/i.test(msg.subject) ? msg.subject : "Re: " + msg.subject, reply: msg.id, tag: msg.tag }); },
            });
          }
          cols.addEventListener("click", open);
          cols.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
          box.appendChild(cols);
          var wrap = document.createElement("div"); wrap.className = "menu-wrap";
          var btn = document.createElement("button"); btn.className = "menu-btn"; btn.type = "button"; btn.textContent = "\u22ef"; btn.setAttribute("aria-label", "Actions"); btn.setAttribute("aria-haspopup", "menu");
          var menu = document.createElement("div"); menu.className = "menu"; menu.setAttribute("role", "menu");
          function item(label, danger, run) {
            var b = document.createElement("button"); b.type = "button"; b.textContent = label; b.setAttribute("role", "menuitem");
            if (danger) b.className = "danger";
            b.addEventListener("click", function (ev) { ev.stopPropagation(); closeMenus(); run(); });
            menu.appendChild(b);
          }
          item("Open", false, open);
          if (!out) item("Download .eml", false, function () { window.location = "/api/mail/messages/" + m.id + "/raw"; });
          item("Delete", true, function () { confirmDelete([m.id], "this message"); });
          btn.addEventListener("click", function (ev) { ev.stopPropagation(); var was = menu.classList.contains("open"); closeMenus(); if (!was) menu.classList.add("open"); });
          wrap.appendChild(btn); wrap.appendChild(menu);
          box.appendChild(wrap);
          li.appendChild(box);
          return li;
        }
        function closeMenus() {
          Array.prototype.forEach.call(document.querySelectorAll(".menu.open"), function (m) { m.classList.remove("open"); });
        }
        document.addEventListener("click", closeMenus);

        function emptyRow(text, cls) {
          var li = document.createElement("li");
          li.className = "empty" + (cls ? " " + cls : "");
          li.textContent = text;
          return li;
        }

        function render() {
          listEl.textContent = "";
          var out = state.dir === "out";
          if (state.loading && !state.messages.length) listEl.appendChild(emptyRow("Loading\u2026"));
          else if (state.error && !state.messages.length) {
            var err = emptyRow(state.error, "err");
            var retry = document.createElement("button");
            retry.type = "button"; retry.className = "btn secondary"; retry.textContent = "Try again"; retry.style.marginLeft = "10px";
            retry.addEventListener("click", function () { state.error = ""; loadList(false); });
            err.appendChild(retry);
            listEl.appendChild(err);
          } else if (!state.messages.length) {
            var filtered = filterQuery().length > 0;
            listEl.appendChild(emptyRow(filtered ? "No message matches." : out ? "Nothing sent yet. What this device sends is listed here for a few days, without its text." : "No mail yet. Mail sent to " + (state.info ? state.info.address : "this address") + " shows up here."));
          } else state.messages.forEach(function (m) { listEl.appendChild(rowFor(m)); });
          moreEl.style.display = state.next ? "" : "none";
          moreEl.disabled = state.loading;
          fUnseenLabel.style.display = out ? "none" : "";
          updateBulk();
        }

        function removeLocal(ids) {
          var gone = {};
          ids.forEach(function (i) { gone[i] = true; delete state.selected[i]; });
          state.messages = state.messages.filter(function (m) { return !gone[m.id]; });
          render();
        }

        // ---- deleting ----
        // A confirmation first, as the admin page asks before it removes anything: mail cannot be brought back.
        function confirmDelete(ids, what) {
          confirmDialog("Delete mail", "Delete " + what + "? It cannot be brought back.", "Delete", function () { deleteIds(ids); }, true);
        }
        function deleteIds(ids) {
          var chunks = [];
          for (var i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
          var done = 0;
          function next() {
            if (!chunks.length) { setStatus("deleted " + done + (done === 1 ? " message" : " messages")); loadInfo(); return Promise.resolve(); }
            var part = chunks.shift();
            return api("/api/mail/messages?ids=" + part.join(",") + "&dir=" + state.dir, { method: "DELETE" }).then(function (j) { done += j.deleted || 0; removeLocal(part); return next(); });
          }
          return next().catch(function (e) { setStatus("delete failed: " + e.message, true); loadList(false); loadInfo(); });
        }
        delSel.addEventListener("click", function () {
          var ids = selectedIds();
          if (ids.length) confirmDelete(ids, ids.length === 1 ? "the selected message" : "the " + ids.length + " selected messages");
        });
        delAll.addEventListener("click", function () {
          var what = state.dir === "out" ? "the record of everything this device sent" : "all received mail, not only the messages shown here";
          confirmDialog("Delete all", "Delete " + what + "? It cannot be brought back.", "Delete all", function () {
            api("/api/mail/messages?all=1&dir=" + state.dir, { method: "DELETE" })
              .then(function (j) { setStatus("deleted " + j.deleted + " messages"); loadList(false); loadInfo(); })
              .catch(function (e) { setStatus("delete failed: " + e.message, true); });
          }, true);
        });
        selectAll.addEventListener("change", function () {
          state.messages.forEach(function (m) { state.selected[m.id] = selectAll.checked; });
          render();
        });

        // ---- compose ----
        // Plain text from this device's own address, as "prime mails send" does: the sender is not the page's to choose.
        function compose(pre) {
          pre = pre || {};
          var info = state.info;
          if (!info || !info.send || !info.send.enabled) { setStatus("Sending is off on this gateway.", true); return; }
          var d = openDialog("New message", "from " + info.address);
          var dlg = d.overlay.querySelector(".dlg");
          if (dlg) dlg.classList.add("mail");
          d.bodyEl.textContent = "";
          var fields = {};
          function field(key, label, tag, value, attrs) {
            var l = document.createElement("label");
            l.className = "mail-field"; l.textContent = label; l.htmlFor = "c-" + key;
            var i = document.createElement(tag);
            i.className = "mail-input"; i.id = "c-" + key; i.value = value || "";
            if (tag === "input") i.type = "text";
            i.autocomplete = "off"; i.spellcheck = false;
            for (var k in (attrs || {})) i.setAttribute(k, attrs[k]);
            fields[key] = i;
            d.bodyEl.appendChild(l); d.bodyEl.appendChild(i);
          }
          field("to", "To (comma separated)", "input", pre.to, { inputmode: "email" });
          field("cc", "Cc", "input", "");
          field("subject", "Subject", "input", pre.subject, { maxlength: "200" });
          field("tag", "Send from the +tag address (optional)", "input", "", { maxlength: "53", placeholder: "for example loop" });
          field("text", "Text (plain text only)", "textarea", "");
          var note = document.createElement("div");
          note.className = "mail-note";
          note.textContent = "Sent from " + info.address + ". At most " + (info.limits ? info.limits.send_max_recipients : "a few") + " recipients, " + mailBytes(info.limits ? info.limits.send_max_body_bytes : 0) + " of text, no attachments.";
          var problem = document.createElement("div");
          problem.className = "mail-warn"; problem.style.display = "none";
          var bar = document.createElement("div");
          bar.className = "dlg-bar";
          var cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn secondary"; cancel.textContent = "Cancel"; cancel.addEventListener("click", d.close);
          var send = document.createElement("button"); send.type = "button"; send.className = "btn"; send.textContent = "Send";
          bar.appendChild(cancel); bar.appendChild(send);
          d.bodyEl.appendChild(note); d.bodyEl.appendChild(problem); d.bodyEl.appendChild(bar);
          function list(v) { return v.split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(Boolean); }
          function fail(text) { problem.textContent = text; problem.style.display = ""; send.disabled = false; }
          send.addEventListener("click", function () {
            var to = list(fields.to.value);
            if (!to.length) { fail("Say who it is for."); return; }
            var body = { to: to, subject: fields.subject.value, text: fields.text.value };
            var cc = list(fields.cc.value);
            if (cc.length) body.cc = cc;
            if (fields.tag.value.trim()) body.tag = fields.tag.value.trim();
            if (pre.reply) body.reply_to_id = pre.reply;
            problem.style.display = "none";
            send.disabled = true;
            api("/api/mail/send", { method: "POST", body: JSON.stringify(body) })
              .then(function () { setStatus("sent"); d.close(); loadInfo(); if (state.dir === "out") loadList(false); })
              .catch(function (e) { fail(e.message); });
          });
          (pre.to ? fields.text : fields.to).focus();
        }
        composeBtn.addEventListener("click", function () { compose({}); });

        // ---- filters, tabs, paging ----
        function applyFilters() {
          state.filter = { from: fFrom.value.trim(), subject: fSubject.value.trim(), tag: fTag.value.trim().replace(/^\+/, ""), unseen: fUnseen.checked };
          loadList(false);
        }
        filtersEl.addEventListener("submit", function (e) { e.preventDefault(); applyFilters(); });
        document.getElementById("fClear").addEventListener("click", function () {
          fFrom.value = ""; fSubject.value = ""; fTag.value = ""; fUnseen.checked = false;
          applyFilters();
        });
        fUnseen.addEventListener("change", applyFilters);
        Array.prototype.forEach.call(tabButtons, function (b) {
          b.addEventListener("click", function () {
            state.dir = b.getAttribute("data-tab");
            Array.prototype.forEach.call(tabButtons, function (x) { x.className = "utab" + (x === b ? " on" : ""); x.setAttribute("aria-selected", x === b ? "true" : "false"); });
            loadList(false);
          });
        });
        moreEl.addEventListener("click", function () { loadList(true); });
        refreshBtn.addEventListener("click", function () {
          if (refreshBtn.disabled) return;
          refreshBtn.disabled = true;
          refreshBtn.classList.add("spin");
          Promise.all([loadList(false), loadInfo()]).then(function () { refreshBtn.disabled = false; refreshBtn.classList.remove("spin"); });
        });
        document.getElementById("signout").addEventListener("click", function (e) {
          e.preventDefault();
          fetch("/api/session", { method: "DELETE", credentials: "same-origin" }).then(function () { window.location.reload(); }, function () { window.location.reload(); });
        });

        // New mail shows up without a click: the first page is read again now and then, while the page is in view and nothing is being done.
        setInterval(function () {
          if (document.hidden || state.loading || document.querySelector(".overlay") || selectedIds().length || state.messages.length > PAGE) return;
          var token = state.token;
          var q = ["dir=" + state.dir, "limit=" + PAGE].concat(filterQuery());
          api("/api/mail/messages?" + q.join("&")).then(function (j) {
            if (token !== state.token || document.querySelector(".overlay")) return;
            var fresh = j.messages || [];
            var before = state.messages.length ? state.messages[0].id : 0;
            state.messages = fresh; state.next = j.next_before || null;
            render();
            if (fresh.length && fresh[0].id > before && before) loadInfo();
          }).catch(function () {});
        }, 30000);

        loadInfo().then(function () { loadList(false); });
      })();
`;

/** GET /mails - the page. Signing in, and everything the page shows, is by the same cookie and API as the other pages. */
export function renderMailsPage(input: { deviceId: string }): string {
  const body = [
    "  <body>",
    "    <h1>Mail</h1>",
    '    <div class="sub">mailbox &middot; ' + esc(input.deviceId) + ' &middot; <a href="/files">files</a> &middot; <a href="#" id="signout">sign out</a></div>',
    '    <div class="row-head"><h2>Address</h2></div>',
    '    <div class="usage" id="address"></div>',
    '    <div class="row-head section">',
    "      <h2>Mail</h2>",
    '      <span class="head-actions"><button class="plus" id="refreshBtn" type="button" title="Refresh" aria-label="Refresh">' + REFRESH_ICON + "</button>",
    '      <button class="plus" id="composeBtn" type="button" title="Write a message" aria-label="Write a message">+</button></span>',
    "    </div>",
    '    <div class="utabs-bar" id="mailTabs" role="tablist">',
    '      <button class="utab on" type="button" role="tab" aria-selected="true" data-tab="in">Inbox</button>',
    '      <button class="utab" type="button" role="tab" aria-selected="false" data-tab="out">Sent</button>',
    "    </div>",
    '    <form class="mail-filters" id="filters" autocomplete="off">',
    '      <input type="text" id="fFrom" placeholder="from: address or @domain" aria-label="From" maxlength="200" />',
    '      <input type="text" id="fSubject" placeholder="subject contains" aria-label="Subject" maxlength="200" />',
    '      <input type="text" id="fTag" placeholder="+tag" aria-label="Tag" maxlength="53" style="flex:0 1 90px" />',
    '      <label id="fUnseenLabel"><input type="checkbox" id="fUnseen" /> unread</label>',
    '      <button class="btn" type="submit">Search</button>',
    '      <button class="btn secondary" type="button" id="fClear">Clear</button>',
    "    </form>",
    '    <div class="mail-bulk" id="bulk" style="display:none">',
    '      <input type="checkbox" id="selectAll" aria-label="Select all shown" />',
    '      <span id="selCount"></span><span class="grow"></span>',
    '      <button class="btn secondary" type="button" id="delSel" disabled>Delete selected</button>',
    '      <button class="btn danger" type="button" id="delAll">Delete all</button>',
    "    </div>",
    '    <ul id="list"></ul>',
    '    <div class="more-wrap"><button class="btn secondary" type="button" id="more" style="display:none">Load more</button></div>',
    "    " + TOASTS_HTML,
    '    <div class="row-head section"><h2>Usage</h2></div>',
    '    <div class="usage" id="usage"></div>',
    "    <script>",
    "      window.__MAIL__ = " + safeJson({ device: input.deviceId }) + ";",
    "    </script>",
    "    <script>",
    PAGE_SCRIPT,
    "    </script>",
    "  </body>",
    "</html>",
  ].join("\n");
  return head("Prime - Mail") + "\n" + body;
}

/** The page's CSP: the sign-in form's, and one frame of its own origin for the sandboxed HTML of a message. */
export const MAILS_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The page for a gateway where mail is not set up. */
export function renderMailsOffPage(): string {
  return (
    head("Prime - Mail") +
    "\n" +
    [
      "  <body>",
      "    <h1>Mail</h1>",
      '    <div class="sub">mailbox</div>',
      '    <div class="empty err">Mail is not set up on this gateway.</div>',
      "  </body>",
      "</html>",
    ].join("\n")
  );
}
