// The mail page: GET /mails. A registered device's own mailbox, in the look of /files (the same stylesheet, rows, dialogs and toasts).
//
// The page carries no mail: it is a shell and a script, and every message is fetched from /api/mail with the session cookie the sign-in
// form (src/gate-ui.ts) left. Nothing of a message is put in the page as markup (src/mail-ui-shared.ts says how it is shown), and the
// page's own CSP lets it talk to nothing but this gateway: images and fonts excepted, and one frame for the sandboxed HTML of a message.

import { FAVICON, UI_CSS } from "./ui-css";
import { TOASTS_HTML, TOAST_SCRIPT } from "./ui-toast";
import { esc } from "./files-ui";
import { DIALOG_SCRIPT, MAIL_VIEW_CSS, MAIL_VIEW_SCRIPT, MENU_FLIP_SCRIPT } from "./mail-ui-shared";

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
        /* Room under the last row for its menu, if the window had no room to open it upward (see MENU_FLIP_SCRIPT). */
        padding-bottom: 120px;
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
      /* The box is small; its label is what is tapped. */
      .mail-check {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        min-height: 24px;
        flex: none;
        cursor: pointer;
      }
      /* The overflow menu of the bulk bar: its one item opens to the left, under the button. */
      .mail-bulk .menu-wrap {
        margin-left: 0;
      }
      /* Mail rows: select | from | subject | tag | when | size | verdict | menu. */
      .mail-cols {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 10px;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      .mail-cols:focus-visible {
        outline: 1px dotted #111;
        outline-offset: 3px;
      }
      .mfrom {
        width: 150px;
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
      .mwhen {
        width: 66px;
        flex: none;
        font-size: 12px;
        color: #666;
        text-align: right;
      }
      /* The verdict is an icon, the same as in the message's dialog; its column keeps its width so that the others line up. */
      .mverdict {
        width: 20px;
        flex: none;
        text-align: center;
      }
      .mverdict .mail-verdict {
        margin-left: 0;
      }
      .empty.err {
        color: #b91c1c;
        border-color: #b91c1c;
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
        .mverdict {
          width: auto;
          text-align: left;
        }
        .mail-bulk {
          flex-wrap: wrap;
        }
        /* A finger needs more than 14px, and iOS zooms into a field whose text is under 16px. */
        .mail-check {
          min-width: 32px;
          min-height: 32px;
        }
        .mail-filters input[type="text"] {
          font-size: 16px;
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
        var pagerHost = document.getElementById("pagerHost");
        var bulkEl = document.getElementById("bulk");
        var selectAll = document.getElementById("selectAll");
        var selCount = document.getElementById("selCount");
        var delSel = document.getElementById("delSel");
        var delAll = document.getElementById("delAll");
        var bulkMenuWrap = document.getElementById("bulkMenuWrap");
        var bulkMenuBtn = document.getElementById("bulkMenuBtn");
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
        // Toasts are lowercase fragments, as on /files ("deleted", "delete failed: ..."): a sentence is made one.
        function toastText(msg) {
          msg = String(msg || "");
          if (/^[A-Z][a-z]/.test(msg)) msg = msg.charAt(0).toLowerCase() + msg.slice(1);
          return msg.replace(/\.$/, "");
        }
        function setStatus(msg, isErr) { toast(toastText(msg), isErr ? "error" : "success"); }
        ${DIALOG_SCRIPT}
        ${MAIL_VIEW_SCRIPT}
        ${MENU_FLIP_SCRIPT}

        var state = { dir: "in", messages: [], next: null, selected: {}, filter: {}, info: null, loading: false, token: 0, baseline: null };
        var cursors = mailCursors();
        var pager = mailPager(function (to) { loadList(to === "first" ? "first" : to > 0 ? "next" : "prev"); });
        pagerHost.appendChild(pager.el);

        // ---- the gateway ----
        // A 401 is the session ending (an hour, or a rotated token): the page goes back to the sign-in form instead of showing errors.
        function api(path, opts) {
          opts = opts || {};
          var headers = {};
          if (opts.body !== undefined) headers["content-type"] = "application/json";
          return fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body, credentials: "same-origin", cache: "no-store" }).then(function (r) {
            // The page goes back to the form on its own, unless a dialog is open: what is typed in one is not thrown away by a reload.
            if (r.status === 401 && !document.querySelector(".overlay")) { setTimeout(function () { window.location.reload(); }, 600); }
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
          if (status === 401) return document.querySelector(".overlay") ? "Your session ended. Copy what you wrote, then reload the page to sign in." : "Your session ended. Signing in again\u2026";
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
          return api("/api/mail").then(function (j) { state.info = j; renderAddress(); renderUsage(); updatePager(); }).catch(function (e) { setStatus(e.message, true); });
        }

        // ---- the list ----
        function filterQuery() {
          var q = [];
          var f = state.filter;
          // "from" is the sender of received mail; on Sent every message is from this device, so the filter is not offered there.
          if (f.from && state.dir === "in") q.push("from=" + encodeURIComponent(f.from));
          if (f.subject) q.push("subject=" + encodeURIComponent(f.subject));
          if (f.tag) q.push("tag=" + encodeURIComponent(f.tag));
          if (f.unseen && state.dir === "in") q.push("unseen=1");
          return q;
        }
        // One page of the list. how: "first" (the default: a new search, a tab, a refresh), "same" (after a delete), "next" or "prev".
        // The pages are read by cursor: Prev goes back to a cursor the list has been through.
        function loadList(how) {
          var token = ++state.token;
          if (how === "next") cursors.go(1);
          else if (how === "prev") cursors.go(-1);
          else if (how !== "same") cursors.reset();
          // Leaving the first page: what the inbox held then is the base for "N new".
          if (cursors.page() === 0) state.baseline = null;
          else if (state.baseline == null) state.baseline = state.info && state.info.usage ? state.info.usage.count : null;
          state.messages = []; state.next = null; state.selected = {};
          state.loading = true;
          render();
          var q = ["dir=" + state.dir, "limit=" + PAGE].concat(filterQuery());
          if (cursors.before()) q.push("before=" + cursors.before());
          return api("/api/mail/messages?" + q.join("&"))
            .then(function (j) {
              if (token !== state.token) return;
              state.loading = false;
              state.error = "";
              state.messages = j.messages || [];
              state.next = j.next_before || null;
              cursors.learn(state.next);
              // The page ran out (everything on it was deleted): the one before it.
              if (!state.messages.length && cursors.page() > 0) return loadList("prev");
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
          selCount.textContent = n ? n + " selected" : cursors.page() > 0 || state.next ? state.messages.length + " on this page" : mailPlural(state.messages.length, "message");
          delSel.disabled = n === 0;
          // Red when there is something selected to delete; the whole-mailbox action is not on the bar but in its menu, and only
          // when no filter narrows the list (it would still delete everything, not what the filter shows).
          delSel.className = n ? "btn danger" : "btn secondary";
          bulkMenuWrap.style.display = state.messages.length && !filterQuery().length ? "" : "none";
          selectAll.checked = n > 0 && n === state.messages.length;
          selectAll.indeterminate = n > 0 && n < state.messages.length;
          bulkEl.style.display = state.messages.length || state.loading ? "" : "none";
          delAll.disabled = !state.messages.length;
          if (state.messages.length === 0) closeMenus();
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
          var checkLabel = document.createElement("label");
          checkLabel.className = "mail-check";
          checkLabel.appendChild(cb);
          box.appendChild(checkLabel);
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
          var when = document.createElement("div"); when.className = "mwhen"; when.textContent = mailAgo(m.received_at); when.title = mailWhen(m.received_at) + (out ? "" : " \u00b7 " + mailBytes(m.size));
          cols.appendChild(when);
          // The sender's verdict, as the message's dialog shows it: an icon, with its name and the details as label and tooltip.
          var verdict = document.createElement("div"); verdict.className = "mverdict";
          if (!out) verdict.appendChild(mailVerdictIcon(mailAuth(m.auth)));
          cols.appendChild(verdict);
          function open() {
            mailOpenMessage({
              base: "/api/mail/messages",
              id: m.id,
              meta: m,
              out: out,
              onRead: function () { m.seen = true; li.className = "row"; dot.className = "dot idle"; dot.title = "read"; },
              onDelete: function () { loadList("same"); loadInfo(); },
              reply: out ? null : function (msg) { compose({ to: msg.from_addr, subject: /^re:/i.test(msg.subject) ? msg.subject : "Re: " + msg.subject, reply: msg.id, tag: msg.tag }); },
            });
          }
          cols.addEventListener("click", open);
          cols.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
          box.appendChild(cols);
          var wrap = document.createElement("div"); wrap.className = "menu-wrap";
          var btn = document.createElement("button"); btn.className = "menu-btn"; btn.type = "button"; btn.textContent = "\u22ef"; btn.setAttribute("aria-label", "Actions"); btn.setAttribute("aria-haspopup", "menu"); btn.setAttribute("aria-expanded", "false");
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
          btn.addEventListener("click", function (ev) { ev.stopPropagation(); var was = menu.classList.contains("open"); closeMenus(); if (!was) { menu.classList.add("open"); btn.setAttribute("aria-expanded", "true"); openMenuBtn = btn; } });
          wrap.appendChild(btn); wrap.appendChild(menu);
          box.appendChild(wrap);
          li.appendChild(box);
          return li;
        }
        var openMenuBtn = null;
        function closeMenus(giveFocusBack) {
          Array.prototype.forEach.call(document.querySelectorAll(".menu.open"), function (m) { m.classList.remove("open"); });
          Array.prototype.forEach.call(document.querySelectorAll('[aria-haspopup="menu"]'), function (b) { b.setAttribute("aria-expanded", "false"); });
          if (giveFocusBack === true && openMenuBtn && document.body.contains(openMenuBtn)) openMenuBtn.focus();
          openMenuBtn = null;
        }
        document.addEventListener("click", function () { closeMenus(); });
        // Escape closes an open menu and gives the focus back to the button that opened it (a dialog on top has the key first).
        document.addEventListener("keydown", function (e) {
          if (e.key === "Escape" && !document.querySelector(".overlay") && document.querySelector(".menu.open")) { e.preventDefault(); closeMenus(true); }
        });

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
          updatePager();
          fUnseenLabel.style.display = out ? "none" : "";
          fFrom.style.display = out ? "none" : "";
          updateBulk();
        }

        // Where you are: "26-50 of 132". The total is what the inbox holds, known only when no filter narrows it; Sent has no count.
        function total() {
          return state.dir === "in" && !filterQuery().length && state.info && state.info.usage ? state.info.usage.count : null;
        }
        function updatePager(fresh) {
          var t = total();
          var newMail = state.dir === "in" && cursors.page() > 0 && t != null && state.baseline != null && t > state.baseline ? t - state.baseline : 0;
          pager.update({ page: cursors.page(), size: PAGE, shown: state.messages.length, total: t, more: !!state.next, busy: state.loading, fresh: newMail });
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
          // Several at once: the focus starts on Cancel, so that Enter does not delete.
          confirmDialog("Delete mail", "Delete " + what + "? It cannot be brought back.", "Delete", function () { deleteIds(ids); }, true, { safe: ids.length > 1 });
        }
        function deleteIds(ids) {
          var chunks = [];
          for (var i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
          var done = 0;
          function next() {
            if (!chunks.length) { setStatus("deleted " + mailPlural(done, "message")); loadInfo(); return Promise.resolve(); }
            var part = chunks.shift();
            return api("/api/mail/messages?ids=" + part.join(",") + "&dir=" + state.dir, { method: "DELETE" }).then(function (j) { done += j.deleted || 0; removeLocal(part); return next(); });
          }
          return next().then(function () { loadList("same"); }, function (e) { setStatus("delete failed: " + e.message, true); loadList("same"); loadInfo(); });
        }
        delSel.addEventListener("click", function () {
          var ids = selectedIds();
          if (ids.length) confirmDelete(ids, ids.length === 1 ? "the selected message" : "the " + ids.length + " selected messages");
        });
        bulkMenuBtn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          var menu = bulkMenuWrap.querySelector(".menu");
          var was = menu.classList.contains("open");
          closeMenus();
          if (!was) { menu.classList.add("open"); bulkMenuBtn.setAttribute("aria-expanded", "true"); openMenuBtn = bulkMenuBtn; }
        });
        delAll.addEventListener("click", function (ev) {
          ev.stopPropagation();
          closeMenus();
          // The count is what the mailbox holds, not what is listed: it can be more than the page shows.
          var total = state.dir === "in" && state.info && state.info.usage ? state.info.usage.count : null;
          var what = state.dir === "out" ? "the record of everything this device sent" : "all " + (total !== null ? mailPlural(total, "received message") : "received mail") + ", not only the " + state.messages.length + " shown here";
          confirmDialog("Delete all", "Delete " + what + "? It cannot be brought back.", "Delete all", function () {
            api("/api/mail/messages?all=1&dir=" + state.dir, { method: "DELETE" })
              .then(function (j) { setStatus("deleted " + mailPlural(j.deleted || 0, "message")); loadList("first"); loadInfo(); })
              .catch(function (e) { setStatus("delete failed: " + e.message, true); });
          }, true, { safe: true });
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
          var cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn secondary"; cancel.textContent = "Cancel"; cancel.addEventListener("click", d.attempt);
          var send = document.createElement("button"); send.type = "button"; send.className = "btn"; send.textContent = "Send";
          bar.appendChild(cancel); bar.appendChild(send);
          d.bodyEl.appendChild(note); d.bodyEl.appendChild(problem); d.bodyEl.appendChild(bar);
          // What was typed is not thrown away by an Escape or a stray click: a draft with anything in it asks first.
          var sent = false;
          function typed() { return ["to", "cc", "subject", "tag", "text"].some(function (k) { return fields[k].value.trim() !== (k === "to" ? (pre.to || "") : k === "subject" ? (pre.subject || "") : ""); }); }
          d.guard = function () {
            if (sent || !typed()) return true;
            confirmDialog("Discard message", "Discard this message? What you wrote is lost.", "Discard", d.close, true, { safe: true, cancelLabel: "Keep editing" });
            return false;
          };
          function list(v) { return v.split(/[,;\s]+/).map(function (x) { return x.trim(); }).filter(Boolean); }
          function fail(text) { problem.textContent = text; problem.setAttribute("role", "alert"); problem.style.display = ""; send.disabled = false; }
          send.addEventListener("click", function () {
            var to = list(fields.to.value);
            if (!to.length) { fail("Say who it is for."); return; }
            var body = { to: to, subject: fields.subject.value, text: fields.text.value };
            var cc = list(fields.cc.value);
            if (cc.length) body.cc = cc;
            if (fields.tag.value.trim()) body.tag = fields.tag.value.trim();
            if (pre.reply) body.reply_to_id = pre.reply;
            problem.style.display = "none";
            problem.removeAttribute("role");
            send.disabled = true;
            api("/api/mail/send", { method: "POST", body: JSON.stringify(body) })
              .then(function () { sent = true; setStatus("sent"); d.close(); loadInfo(); if (state.dir === "out") loadList(false); })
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
        refreshBtn.addEventListener("click", function () {
          if (refreshBtn.disabled) return;
          refreshBtn.disabled = true;
          refreshBtn.classList.add("spin");
          Promise.all([loadList("same"), loadInfo()]).then(function () { refreshBtn.disabled = false; refreshBtn.classList.remove("spin"); });
        });
        document.getElementById("signout").addEventListener("click", function (e) {
          fetch("/api/session", { method: "DELETE", credentials: "same-origin" }).then(function () { window.location.reload(); }, function () { window.location.reload(); });
        });

        // New mail shows up without a click: the first page is read again now and then, while the page is in view and nothing is being done
        // (no dialog, no open menu, nothing selected). A list that has not changed is left alone, so that nothing under the cursor or
        // the keyboard focus is rebuilt for no reason; when it did change, the focus stays on the same message. Another page is never
        // replaced under the reader (the list does not jump): only the count is read, and "N new" offers the way back to the first page.
        function signature(list, next) { return list.map(function (m) { return m.id + (m.seen ? "r" : "u"); }).join(",") + "|" + (next || ""); }
        setInterval(function () {
          if (document.hidden || state.loading || document.querySelector(".overlay") || document.querySelector(".menu.open") || selectedIds().length) return;
          if (cursors.page() > 0) {
            if (state.dir === "in") api("/api/mail").then(function (j) { if (cursors.page() > 0) { state.info = j; renderUsage(); updatePager(); } }).catch(function () {});
            return;
          }
          var token = state.token;
          var q = ["dir=" + state.dir, "limit=" + PAGE].concat(filterQuery());
          api("/api/mail/messages?" + q.join("&")).then(function (j) {
            if (token !== state.token || document.querySelector(".overlay") || document.querySelector(".menu.open")) return;
            var fresh = j.messages || [];
            if (signature(fresh, j.next_before) === signature(state.messages, state.next)) return;
            var before = state.messages.length ? state.messages[0].id : 0;
            var held = document.activeElement && listEl.contains(document.activeElement) ? document.activeElement.closest("li.row") : null;
            var heldId = held ? held.getAttribute("data-id") : null;
            var wasOnCols = held && document.activeElement.classList.contains("mail-cols");
            state.messages = fresh; state.next = j.next_before || null;
            cursors.learn(state.next);
            render();
            if (heldId) {
              var again = listEl.querySelector('li.row[data-id="' + heldId + '"] ' + (wasOnCols ? ".mail-cols" : "input"));
              if (again) again.focus();
            }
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
    "    <h1>Mails</h1>",
    '    <div class="sub">mail management &middot; ' + esc(input.deviceId) + ' &middot; <a href="/files">files</a> &middot; <button type="button" class="linklike" id="signout" title="Signs out of /files too: both pages share the session">sign out</button></div>',
    '    <div class="row-head"><h2>Address</h2></div>',
    '    <div class="usage" id="address"></div>',
    '    <div class="row-head section">',
    "      <h2>Mails</h2>",
    '      <span class="head-actions"><button class="plus" id="refreshBtn" type="button" title="Refresh" aria-label="Refresh">' + REFRESH_ICON + "</button>",
    '      <button class="plus" id="composeBtn" type="button" title="Write a message" aria-label="Write a message">+</button></span>',
    "    </div>",
    '    <div class="utabs-bar" id="mailTabs" role="tablist">',
    '      <button class="utab on" type="button" role="tab" aria-selected="true" data-tab="in">Inbox</button>',
    '      <button class="utab" type="button" role="tab" aria-selected="false" data-tab="out">Sent</button>',
    "    </div>",
    '    <form class="mail-filters" id="filters" autocomplete="off">',
    '      <input type="text" id="fFrom" placeholder="from" title="from: an address, or @domain" aria-label="From (an address, or @domain)" maxlength="200" />',
    '      <input type="text" id="fSubject" placeholder="subject contains" aria-label="Subject" maxlength="200" />',
    '      <input type="text" id="fTag" placeholder="+tag" aria-label="Tag" maxlength="53" style="flex:0 1 90px" />',
    '      <label id="fUnseenLabel"><input type="checkbox" id="fUnseen" /> unread</label>',
    '      <button class="btn" type="submit">Search</button>',
    '      <button class="btn secondary" type="button" id="fClear">Clear</button>',
    "    </form>",
    '    <div class="mail-bulk" id="bulk" style="display:none">',
    '      <label class="mail-check"><input type="checkbox" id="selectAll" aria-label="Select all shown" /></label>',
    '      <span id="selCount" aria-live="polite"></span><span class="grow"></span>',
    '      <button class="btn secondary" type="button" id="delSel" disabled>Delete selected</button>',
    '      <span class="menu-wrap" id="bulkMenuWrap"><button class="menu-btn" type="button" id="bulkMenuBtn" aria-label="More actions" aria-haspopup="menu" aria-expanded="false">\u22ef</button>',
    '        <div class="menu" role="menu"><button type="button" role="menuitem" class="danger" id="delAll">Delete all\u2026</button></div></span>',
    "    </div>",
    '    <ul id="list"></ul>',
    '    <div id="pagerHost"></div>',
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
  return head("Prime - Mails") + "\n" + body;
}

/** The page's CSP: the sign-in form's, and one frame of its own origin for the sandboxed HTML of a message. */
export const MAILS_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The page for a gateway where mail is not set up. */
export function renderMailsOffPage(): string {
  return (
    head("Prime - Mails") +
    "\n" +
    [
      "  <body>",
      "    <h1>Mails</h1>",
      '    <div class="sub">mail management</div>',
      '    <div class="empty err">Mail is not set up on this gateway.</div>',
      "  </body>",
      "</html>",
    ].join("\n")
  );
}
