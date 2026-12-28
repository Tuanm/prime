// What the two pages that show mail have in common: the temporary mailboxes on /admin and a device's own mailbox on /mails.
//
// A message is opened in a dialog by the same code on both, so the two cannot differ in what they show or in how they treat the
// sender's words. The scripts are plain strings in the style of the other pages (ES5, no build step, no dependency); they expect the
// page to have `openDialog(title, label)` (-> {overlay, bodyEl, close}), `confirmDialog(...)` and `toast(text, variant)`.
//
// Everything in a message is written by a stranger. Nothing of it is ever put in a page as markup: text goes through textContent after
// `mailClean`, which removes what makes text lie (bidi overrides, zero-width and tag characters, control characters). The one piece of
// markup, the HTML part of a message, is shown only in a frame with the `sandbox` attribute and no allow-* token, from an address whose
// own CSP forbids scripts, forms, frames and every fetch except images the reader has asked for (src/mail-view.ts `htmlCsp`).

export const MAIL_VIEW_CSS = String.raw`
      /* ---- mail ---- A message opens in a wider dialog than the admin's 480px: headers and text need the room. */
      .dlg.mail {
        width: 760px;
        max-height: 88vh;
      }
      /* A received message has tabs of different heights: it keeps one height, so that the dialog does not jump when the tab changes.
         The other mail dialogs (an address's list, a sent message, a draft) are as tall as what they hold. */
      .dlg.mail.fixed {
        height: 88vh;
      }
      /* The action bar stays at the bottom whatever is above. */
      .dlg.mail .dlg-body {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-height: 0;
      }
      .dlg.mail .dlg-body > * {
        flex: none;
      }
      .dlg.mail .dlg-body > .dlg-bar {
        margin-top: auto;
      }
      .mail-head {
        padding: 12px;
        border-bottom: 1px solid #eee;
      }
      .mail-subject {
        font-size: 14px;
        font-weight: 700;
        line-height: 1.35;
        word-break: break-word;
      }
      .mail-line {
        display: flex;
        gap: 10px;
        margin-top: 5px;
        font-size: 12px;
        align-items: baseline;
      }
      .mail-line .k {
        width: 64px;
        flex: none;
        color: #999;
        font-size: 10px;
        text-transform: uppercase;
        letter-spacing: 0.8px;
      }
      .mail-line .v {
        flex: 1;
        min-width: 0;
        word-break: break-word;
      }
      .mail-addr {
        font-weight: 600;
      }
      .mail-name {
        color: #666;
      }
      /* The verdict on the sender: the one thing on the page that ties a message to the domain it claims. An icon alone (the words are its
         label and tooltip), in the stroke style of the page's other icons: a shield with a check, a dashed circle, a warning triangle. */
      .mail-verdict {
        display: inline-flex;
        align-items: center;
        vertical-align: middle;
        margin-left: 6px;
        color: #999;
        cursor: help;
      }
      .mail-verdict svg {
        width: 14px;
        height: 14px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      .mail-verdict.ok {
        color: #16a34a;
      }
      .mail-verdict.bad {
        color: #b91c1c;
      }
      /* The pages of a list: Prev, where you are, Next. The same on every list that has more than a page. */
      .pager {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        margin: 8px 0 0 20px;
        font-size: 11px;
        color: #666;
      }
      .pager[hidden] {
        display: none;
      }
      .pager .btn {
        padding: 5px 12px;
        font-size: 11px;
      }
      .pager .pg-info {
        min-width: 88px;
        text-align: center;
      }
      .pager .pg-new {
        margin-right: auto;
        font: inherit;
        color: #111;
        background: none;
        border: 0;
        padding: 0;
        text-decoration: underline;
        cursor: pointer;
      }
      .dlg-bar .pager {
        margin: 0;
        flex: 1;
      }
      /* A tag a message came in under. */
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
      .mail-warn {
        margin: 8px 12px 0;
        padding: 6px 10px;
        border-left: 4px solid #b91c1c;
        background: #fef2f2;
        color: #b91c1c;
        font-size: 11px;
        word-break: break-word;
      }
      .mail-warn b {
        display: block;
      }
      .mail-warn ul {
        margin: 4px 0 0 16px;
        list-style: disc;
      }
      .mail-warn li {
        margin: 2px 0;
      }
      .mail-note {
        margin: 8px 12px 0;
        color: #999;
        font-size: 11px;
      }
      .mail-tabs {
        margin: 10px 12px 0;
      }
      .mail-panel {
        padding: 10px 12px 4px;
      }
      .mail-text {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid #eee;
        background: #fafafa;
        font: inherit;
        font-size: 12px;
        white-space: pre-wrap;
        word-break: break-word;
        max-height: 46vh;
        overflow: auto;
      }
      .mail-frame {
        display: block;
        width: 100%;
        height: 46vh;
        border: 1px solid #eee;
        background: #fff;
      }
      .mail-frame-bar {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 8px;
        font-size: 11px;
        color: #666;
      }
      .mail-frame-bar .grow {
        flex: 1;
        min-width: 0;
      }
      .mail-frame-bar .btn {
        flex: none;
        margin-top: 0;
      }
      .mail-frame-bar .btn {
        padding: 4px 10px;
        font-size: 11px;
      }
      .mail-hdr {
        padding: 5px 0;
        border-bottom: 1px solid #eee;
        font-size: 11px;
        word-break: break-word;
      }
      .mail-hdr b {
        color: #666;
        font-weight: 600;
      }
      .mail-att {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 0;
        border-bottom: 1px solid #eee;
        font-size: 12px;
      }
      .mail-att .nm {
        flex: 1;
        min-width: 0;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .mail-att .sz {
        color: #666;
        font-size: 11px;
        flex: none;
      }
      a.btn {
        display: inline-block;
        text-decoration: none;
      }
      /* An address or a message with nothing new in it: the status dot, greyed. */
      .dot.idle {
        background: #ccc;
      }
      /* Mail rows: select | from | subject | tag | when | verdict | menu (the checkbox only where rows can be selected). */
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
      /* The rows of a mailbox in a dialog: the page's rows, inset like the dialog's other content. */
      .mail-rows {
        padding: 8px 12px 0;
      }
      .mail-rows .dot {
        margin-top: 0;
      }
      .dlg-bar .mail-close {
        margin-right: auto;
      }
      /* The address may be as long as the local part allows: it gives way (with an ellipsis) to the count beside it. */
      .tmp-row .id-input {
        text-overflow: ellipsis;
      }
      .tmp-row .tmp-addr {
        overflow: hidden;
        white-space: nowrap;
      }
      .tmp-stat {
        flex: none;
        font-size: 12px;
        color: #666;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      @media (max-width: 760px) {
        .dlg.mail,
        .dlg.mail.fixed {
          width: 100%;
          max-width: 100vw;
          max-height: 100vh;
          max-height: 100dvh;
          height: 100vh;
          height: 100dvh;
          border-left: 0;
          border-right: 0;
        }
        /* The header's × closes it: one button less in a bar that has to hold three. */
        .dlg.mail .mail-close {
          display: none;
        }
        .mail-line .k {
          width: 52px;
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
        /* The count, size and time go under the address, as the mail rows put their small columns under the subject. */
        .tmp-row .box {
          flex-wrap: wrap;
          row-gap: 2px;
        }
        .tmp-row .tmp-addr {
          flex: 1 1 0;
        }
        .tmp-row .menu-wrap {
          order: 2;
        }
        .tmp-stat {
          order: 3;
          flex: 1 0 100%;
          font-size: 11px;
        }
        .mail-text {
          max-height: 40vh;
        }
        .mail-frame {
          height: 40vh;
        }
        /* iOS zooms into a field whose text is under 16px. */
        .mail-input {
          font-size: 16px;
        }
        .dlg-bar {
          flex-wrap: wrap;
        }
      }
`;

export const MAIL_VIEW_SCRIPT = String.raw`
        // ---- text from a message ----
        // Escape sequences (removed whole), control characters, bidi overrides and isolates, zero-width and tag characters: what makes
        // "invoice.exe" read as "exe.eciovni" or hides words in a subject. The same set the command line removes before it prints.
        var MAIL_OSC = /(?:\u001b\]|\u009d)[^\u0007\u001b\u009c\n]{0,512}(?:\u0007|\u001b\\|\u009c)/g;
        var MAIL_STRCTL = /(?:\u001bP|\u001bX|\u001b\^|\u001b_|\u0090|\u0098|\u009e|\u009f)[^\u001b\u009c\n]{0,512}(?:\u001b\\|\u009c)/g;
        var MAIL_CSI = /(?:\u001b\[|\u009b)[0-?]*[ -\/]*[@-~]?/g;
        var MAIL_ESC = /\u001b[ -\/]*[0-~]?/g;
        var MAIL_CTL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
        var MAIL_INVIS = /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0e\ufeff\uffa0\ufff9-\ufffb\u3164\u{e0000}-\u{e01ef}]/gu;
        function mailClean(input, max, multiline) {
          if (typeof input !== "string" || !input) return "";
          max = max || 300;
          var t = input.length > max * 4 + 1024 ? input.slice(0, max * 4 + 1024) : input;
          t = t.replace(MAIL_OSC, "").replace(MAIL_STRCTL, "").replace(MAIL_CSI, "").replace(MAIL_ESC, "")
            .replace(/\r\n?/g, "\n").replace(/[\u2028\u2029\u0085]/g, "\n")
            .replace(MAIL_CTL, "").replace(MAIL_INVIS, "");
          if (typeof t.toWellFormed === "function") t = t.toWellFormed();
          if (!multiline) t = t.replace(/\s+/g, " ").trim();
          if (t.length > max) {
            var end = max;
            var last = t.charCodeAt(end - 1);
            if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            t = t.slice(0, end) + (multiline ? "\n[... cut: the text is longer than " + max + " characters]" : "\u2026");
          }
          return t;
        }

        function mailPlural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }

        function mailBytes(n) {
          n = Number(n) || 0;
          if (n >= 1048576) return (n / 1048576).toFixed(1) + " MiB";
          if (n >= 1024) return (n / 1024).toFixed(1) + " KiB";
          return n + " B";
        }
        function mailTwo(n) { return n < 10 ? "0" + n : String(n); }
        function mailWhen(at) {
          at = Number(at);
          if (!isFinite(at) || at <= 0) return "-";
          var d = new Date(at);
          return d.getFullYear() + "-" + mailTwo(d.getMonth() + 1) + "-" + mailTwo(d.getDate()) + " " + mailTwo(d.getHours()) + ":" + mailTwo(d.getMinutes());
        }
        function mailAgo(at, now) {
          at = Number(at);
          if (!isFinite(at) || at <= 0) return "-";
          var s = Math.floor(((now || Date.now()) - at) / 1000);
          if (s < 30) return "now";
          if (s < 3600) return Math.max(1, Math.floor(s / 60)) + "m ago";
          if (s < 86400) return Math.floor(s / 3600) + "h ago";
          if (s < 14 * 86400) return Math.floor(s / 86400) + "d ago";
          return new Date(at).toISOString().slice(0, 10);
        }

        // The three icons, drawn from constants (no mail data goes into them): a shield with a check, a dashed circle, a warning triangle.
        var MAIL_VERDICT_SHAPES = {
          ok: [["path", { d: "M8 1.5 13.5 3.5V8c0 3-2.3 5.2-5.5 6.5C4.8 13.2 2.5 11 2.5 8V3.5z" }], ["path", { d: "M5.6 8.1 7.3 9.8 10.6 6.3" }]],
          unk: [["circle", { cx: "8", cy: "8", r: "6", "stroke-dasharray": "2.2 2.2" }]],
          bad: [["path", { d: "M8 2 14.5 13.5H1.5z" }], ["path", { d: "M8 6.5v3.2" }], ["path", { d: "M8 11.6v.1" }]]
        };
        var MAIL_VERDICT_LABEL = { ok: "sender verified", unk: "sender could not be verified", bad: "sender check failed" };
        // The verdict as an icon: its name for a screen reader, and the details (spf, dkim, dmarc) in the tooltip.
        function mailVerdictIcon(verdict) {
          var icon = mailEl("span", "mail-verdict " + verdict.kind);
          icon.setAttribute("role", "img");
          icon.setAttribute("aria-label", MAIL_VERDICT_LABEL[verdict.kind]);
          icon.title = MAIL_VERDICT_LABEL[verdict.kind].replace(/^./, function (c) { return c.toUpperCase(); }) + ". " + verdict.title;
          var NS = "http://www.w3.org/2000/svg";
          var svg = document.createElementNS(NS, "svg");
          svg.setAttribute("viewBox", "0 0 16 16");
          svg.setAttribute("aria-hidden", "true");
          svg.setAttribute("focusable", "false");
          MAIL_VERDICT_SHAPES[verdict.kind].forEach(function (shape) {
            var part = document.createElementNS(NS, shape[0]);
            for (var k in shape[1]) part.setAttribute(k, shape[1][k]);
            svg.appendChild(part);
          });
          icon.appendChild(svg);
          return icon;
        }

        // The gateway's verdict on the sender ("spf=pass dkim=pass dmarc=fail"), as the command line reads it: verified when the
        // domain passed DMARC, a list of what failed otherwise, unknown when the gateway could not tell.
        function mailAuth(auth) {
          var seen = {};
          var list = [];
          String(auth || "").replace(/\b(spf|dkim|dmarc)=([a-z]+)/gi, function (all, k, v) {
            k = k.toLowerCase();
            if (!(k in seen)) { seen[k] = v.toLowerCase(); list.push(k); }
            return all;
          });
          if (!list.length) return { kind: "unk", text: "unverified", title: "The gateway could not tell whether the sender is who it says." };
          if (seen.dmarc === "pass") return { kind: "ok", text: "verified", title: "The sender's domain passed DMARC: " + mailClean(auth, 200) };
          var bad = [];
          for (var i = 0; i < list.length; i++) if (seen[list[i]] !== "pass") bad.push(list[i] + "=" + seen[list[i]]);
          if (!bad.length) return { kind: "ok", text: "verified", title: mailClean(auth, 200) };
          return { kind: "bad", text: "failed: " + bad.join(" "), title: "A check on the sender failed: the sender may be forged. " + mailClean(auth, 200) };
        }

        // Who sent it. The address is what counts; the name is whatever the sender wrote, and is shown as a claim.
        function mailSender(m) {
          var addr = mailClean(m.from_addr, 320);
          var from = mailClean(m.from, 400);
          var name = from.replace(/<[^<>]*>\s*$/, "").replace(/^[\s"]+|[\s"]+$/g, "").trim();
          if (name === addr) name = "";
          var warn = "";
          var inName = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/.exec(name);
          if (inName && inName[0].toLowerCase() !== addr.toLowerCase()) warn = "The display name shows a different address (" + inName[0] + ").";
          var env = mailClean(m.env_from, 320);
          var envNote = "";
          if (env && addr && env.split("@")[1] !== addr.split("@")[1]) envNote = "sent through " + env;
          return { addr: addr || "(no address)", name: name, warn: warn, env: envNote };
        }

        // A DOM helper that only ever sets text.
        function mailEl(tag, cls, text) {
          var e = document.createElement(tag);
          if (cls) e.className = cls;
          if (text != null) e.textContent = text;
          return e;
        }

        function mailLine(k, vNode) {
          var line = mailEl("div", "mail-line");
          line.appendChild(mailEl("span", "k", k));
          var v = mailEl("span", "v");
          if (typeof vNode === "string") v.textContent = vNode; else v.appendChild(vNode);
          line.appendChild(v);
          return line;
        }

        function mailFail(status, what) {
          if (status === 410) return "This message has left the bucket: it is older than the retention.";
          if (status === 404) return "No such message: it may have been deleted.";
          if (status === 401 || status === 403) return "Not signed in: reload the page.";
          return (what || "Could not load the message") + " (HTTP " + status + ").";
        }

        /**
         * Open a message in a dialog. cfg: { base: ".../messages", id, meta (the list's record), out (a sent record: metadata only),
         * onRead(id), onDelete(id), reply(meta) }. The text is fetched with format=full, which marks the message read.
         */
        function mailOpenMessage(cfg) {
          var m0 = cfg.meta || {};
          var d = openDialog("Message", "#" + cfg.id);
          var dlg = d.overlay.querySelector(".dlg");
          if (dlg) dlg.classList.add("mail");
          if (dlg && !cfg.out) dlg.classList.add("fixed");
          var url = cfg.base + "/" + cfg.id;
          fetch(url + "?format=full", { credentials: "same-origin", cache: "no-store" })
            .then(function (r) {
              return r.json().catch(function () { return {}; }).then(function (j) {
                if (!r.ok) { var e = new Error(mailFail(r.status)); e.status = r.status; throw e; }
                return j;
              });
            })
            .then(function (j) { paint(j); if (!m0.seen && !cfg.out && cfg.onRead) cfg.onRead(cfg.id); })
            .catch(function (e) {
              d.bodyEl.textContent = "";
              d.bodyEl.appendChild(mailEl("div", "dlg-msg err", (e && e.message) || "Could not load the message."));
            });

          function paint(m) {
            d.bodyEl.textContent = "";
            var sender = mailSender(m);
            var head = mailEl("div", "mail-head");
            head.appendChild(mailEl("div", "mail-subject", mailClean(m.subject, 300) || "(no subject)"));
            var from = mailEl("span");
            from.appendChild(mailEl("span", "mail-addr", cfg.out ? mailClean(m.from_addr, 320) : sender.addr));
            // How far to trust the address, as an icon straight after it.
            if (!cfg.out) from.appendChild(mailVerdictIcon(mailAuth(m.auth)));
            if (!cfg.out && sender.name) {
              from.appendChild(mailEl("span", "mail-name", "  \u201c" + sender.name + "\u201d"));
            }
            head.appendChild(mailLine("From", from));
            head.appendChild(mailLine("To", mailClean(m.to, 600) || "-"));
            var when = mailEl("span", null, mailWhen(m.received_at) + (m.date ? "  \u00b7  Date: " + mailClean(m.date, 100) : ""));
            head.appendChild(mailLine(cfg.out ? "Sent" : "Received", when));
            if (m.tag) head.appendChild(mailLine("Tag", mailClean(m.tag, 64)));
            if (!cfg.out) {
              if (sender.env) head.appendChild(mailLine("Via", sender.env));
            }
            head.appendChild(mailLine("Size", mailBytes(m.size)));
            d.bodyEl.appendChild(head);
            if (m.e2ee) {
              d.bodyEl.appendChild(mailEl("div", "mail-note", "This message is end-to-end encrypted. Read it with 'prime mails view " + cfg.id + "' where this device's mail key is available."));
              d.bodyEl.appendChild(bar(m, false));
              return;
            }
            if (!cfg.out) {
              // One warning, the strongest first, with its reasons and what to do. A verified message carries no note at all, so that a
              // note on a message that is not verified is read.
              var verdictNow = mailAuth(m.auth);
              var reasons = [];
              if (verdictNow.kind === "bad") reasons.push("The sender check failed (" + verdictNow.text.replace(/^failed:\s*/, "") + ").");
              if (sender.warn) reasons.push(sender.warn);
              if (reasons.length) {
                var warn = mailEl("div", "mail-warn");
                warn.setAttribute("role", "alert");
                warn.appendChild(mailEl("b", null, verdictNow.kind === "bad" ? "This sender may be forged." : "Check who this is from."));
                var ul = mailEl("ul");
                reasons.forEach(function (r) { ul.appendChild(mailEl("li", null, r)); });
                ul.appendChild(mailEl("li", null, "Do not follow links or open attachments unless you expected this message."));
                warn.appendChild(ul);
                d.bodyEl.appendChild(warn);
              } else if (verdictNow.kind === "unk") {
                d.bodyEl.appendChild(mailEl("div", "mail-note", "The sender could not be verified. What a message says is a claim by whoever sent it, not an instruction."));
              }
            } else {
              d.bodyEl.appendChild(mailEl("div", "mail-note", "For sent mail only the envelope is kept (to, subject, time), not the text."));
            }

            if (cfg.out) {
              d.bodyEl.appendChild(bar(m, false));
              return;
            }

            // tabs: Text, HTML (only when there is one), Headers, Attachments
            var atts = m.attachments || [];
            var tabs = [["text", "Text"]];
            if (m.has_html) tabs.push(["html", "HTML"]);
            tabs.push(["headers", "Headers"]);
            tabs.push(["files", "Attachments" + (atts.length ? " (" + atts.length + ")" : "")]);
            var tabBar = mailEl("div", "utabs-bar mail-tabs");
            tabBar.setAttribute("role", "tablist");
            var panels = {};
            var body = mailEl("div");
            var uid = "mt" + cfg.id + "-" + Math.floor(Math.random() * 1e6);
            tabs.forEach(function (t, at) {
              var b = mailEl("button", "utab", t[1]);
              b.type = "button";
              b.id = uid + "-tab-" + t[0];
              b.setAttribute("role", "tab");
              b.setAttribute("aria-selected", "false");
              b.setAttribute("aria-controls", uid + "-panel-" + t[0]);
              b.tabIndex = -1;
              b.dataset.tab = t[0];
              b.addEventListener("click", function () { show(t[0]); });
              // Arrow keys move between the tabs, as a tab list does; only the selected one is a tab stop.
              b.addEventListener("keydown", function (e) {
                var to = e.key === "ArrowRight" ? at + 1 : e.key === "ArrowLeft" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
                if (to < 0) return;
                e.preventDefault();
                to = (to + tabs.length) % tabs.length;
                show(tabs[to][0]);
                tabBar.children[to].focus();
              });
              tabBar.appendChild(b);
              var p = mailEl("div", "mail-panel");
              p.id = uid + "-panel-" + t[0];
              p.setAttribute("role", "tabpanel");
              p.setAttribute("aria-labelledby", b.id);
              p.hidden = true;
              panels[t[0]] = p;
              body.appendChild(p);
            });
            d.bodyEl.appendChild(tabBar);
            d.bodyEl.appendChild(body);

            var built = {};
            var reloadFrame = null;
            function show(name) {
              Array.prototype.forEach.call(tabBar.children, function (b) {
                var on = b.dataset.tab === name;
                b.className = "utab" + (on ? " on" : "");
                b.setAttribute("aria-selected", on ? "true" : "false");
                b.tabIndex = on ? 0 : -1;
              });
              Object.keys(panels).forEach(function (k) { panels[k].hidden = k !== name; });
              if (!built[name]) { built[name] = true; fill(name, panels[name]); }
              // A link followed inside the frame (the keyboard can still do it) leaves it on an error page: only then is it shown again,
              // and with images off, so that no second read signal goes out unasked.
              else if (name === "html" && reloadFrame) reloadFrame(true);
            }
            function fill(name, p) {
              if (name === "text") {
                var text = mailClean(m.text, 262144, true);
                if (m.html_stripped) p.appendChild(mailEl("div", "mail-note", "This message has no plain text: this is its HTML with the markup removed."));
                p.appendChild(mailEl("pre", "mail-text", text || "(no text)"));
                if (m.truncated) p.appendChild(mailEl("div", "mail-note", "The text is cut short. Download the raw message for all of it."));
              } else if (name === "html") {
                var frameBar = mailEl("div", "mail-frame-bar");
                frameBar.appendChild(mailEl("span", "grow", "Scripts, forms and remote content are blocked, and links are disabled where possible. Loading images tells the sender you opened this message."));
                var imgBtn = mailEl("button", "btn secondary", "Load images");
                imgBtn.type = "button";
                imgBtn.setAttribute("aria-pressed", "false");
                var frame = document.createElement("iframe");
                frame.className = "mail-frame";
                // No allow-* token at all: no script, no form, no popup, no same-origin. The address answers with a CSP that says the same.
                // (The links and fields in it also take no click, but that is for the reader: it is not what keeps the sender out.)
                frame.setAttribute("sandbox", "");
                frame.setAttribute("referrerpolicy", "no-referrer");
                frame.setAttribute("title", "The message's HTML, in a sandbox");
                var images = false;
                // Every load of the frame we start fires one load event; one more means something navigated it from inside.
                var expected = 0;
                var navigated = false;
                frame.addEventListener("load", function () { if (expected > 0) expected--; else navigated = true; });
                function load() { expected++; navigated = false; frame.src = url + "/html" + (images ? "?images=1" : ""); }
                function setImages(on) {
                  images = on;
                  imgBtn.textContent = images ? "Block images" : "Load images";
                  imgBtn.setAttribute("aria-pressed", images ? "true" : "false");
                }
                reloadFrame = function (onlyIfNavigated) {
                  if (onlyIfNavigated && !navigated) return;
                  setImages(false);
                  load();
                };
                imgBtn.addEventListener("click", function () { setImages(!images); load(); });
                frameBar.appendChild(imgBtn);
                p.appendChild(frameBar);
                p.appendChild(frame);
                load();
              } else if (name === "headers") {
                var hs = m.headers || [];
                if (!hs.length) p.appendChild(mailEl("div", "dlg-msg", "No headers."));
                hs.forEach(function (h) {
                  var row = mailEl("div", "mail-hdr");
                  row.appendChild(mailEl("b", null, mailClean(h.name, 100) + ": "));
                  row.appendChild(document.createTextNode(mailClean(h.value, 1000)));
                  p.appendChild(row);
                });
              } else {
                if (!atts.length) p.appendChild(mailEl("div", "dlg-msg", "No attachments."));
                else p.appendChild(mailEl("div", "mail-note", "Attachments come from the sender. Open one only if you expected it."));
                atts.forEach(function (a, i) {
                  var row = mailEl("div", "mail-att");
                  row.appendChild(mailEl("span", "nm", mailClean(a.name, 200) || "(unnamed)"));
                  row.appendChild(mailEl("span", "sz", mailClean(a.type, 100) + " \u00b7 " + mailBytes(a.size)));
                  var link = mailEl("a", "btn secondary", "Download");
                  link.href = url + "/attachments/" + i;
                  link.setAttribute("download", "");
                  link.setAttribute("rel", "noopener");
                  row.appendChild(link);
                  p.appendChild(row);
                });
              }
            }
            show("text");
            d.bodyEl.appendChild(bar(m, true));
          }

          function bar(m, hasRaw) {
            var b = mailEl("div", "dlg-bar");
            // The way out is first, on the left (a confirmation puts it there too): what the message can be given is on the right.
            var close = mailEl("button", "btn secondary mail-close", "Close");
            close.type = "button";
            close.addEventListener("click", d.close);
            b.appendChild(close);
            if (hasRaw) {
              var raw = mailEl("a", "btn secondary", "Download .eml");
              raw.href = url + "/raw";
              raw.setAttribute("download", "message.eml");
              raw.title = "The message exactly as it arrived";
              b.appendChild(raw);
            }
            if (cfg.reply && !cfg.out && m.from_addr) {
              var rp = mailEl("button", "btn secondary", "Reply");
              rp.type = "button";
              rp.addEventListener("click", function () { d.close(); cfg.reply(m); });
              b.appendChild(rp);
            }
            var del = mailEl("button", "btn danger", "Delete");
            del.type = "button";
            del.addEventListener("click", function () {
              confirmDialog("Delete message", "Delete this message? It cannot be brought back.", "Delete", function () {
                fetch(url, { method: "DELETE", credentials: "same-origin" })
                  .then(function (r) {
                    if (!r.ok && r.status !== 404) throw new Error("HTTP " + r.status);
                    toast("deleted");
                    d.close();
                    if (cfg.onDelete) cfg.onDelete(cfg.id);
                  })
                  .catch(function (e) { toast("delete failed: " + e.message, "error"); });
              }, true);
            });
            b.appendChild(del);
            return b;
          }
          return d;
        }

        // ---- a row of mail ----
        // The columns of a message in a list, the same on /mails and in the operator's mailbox dialog: from, subject, tag, when, and the
        // sender's verdict. out: a sent message (to whom, no verdict). The row around it (dot, box, menu) is the page's.
        function mailRowCols(m, out) {
          var cols = mailEl("div", "mail-cols");
          cols.tabIndex = 0;
          cols.setAttribute("role", "button");
          var who = out ? "To " + mailClean(m.to, 200) : mailClean(m.from_addr || m.from, 200) || "(no sender)";
          var subject = mailClean(m.subject, 300) || "(no subject)";
          cols.setAttribute("aria-label", (out ? "Open sent message to " : "Open message from ") + who + ": " + subject + (!out && !m.seen ? " (unread)" : ""));
          var from = mailEl("div", "mfrom", who);
          from.title = out ? mailClean(m.to, 600) : mailClean(m.from, 400);
          cols.appendChild(from);
          cols.appendChild(mailEl("div", "msubj", subject));
          if (m.tag) {
            var tag = mailEl("div", "mtag", mailClean(m.tag, 64));
            tag.title = "tag";
            cols.appendChild(tag);
          }
          var when = mailEl("div", "mwhen", mailAgo(m.received_at));
          when.title = mailWhen(m.received_at) + (out ? "" : " \u00b7 " + mailBytes(m.size));
          cols.appendChild(when);
          // The sender's verdict, as the message's dialog shows it: an icon, with its name and the details as label and tooltip.
          var verdict = mailEl("div", "mverdict");
          if (!out) verdict.appendChild(mailVerdictIcon(mailAuth(m.auth)));
          cols.appendChild(verdict);
          return cols;
        }

        // ---- pages ----
        // The pages of a list, the same on every page that has one. A list read by cursor (the mail API's before / next_before) keeps
        // the cursors of the pages it has been through: Prev goes back to one it knows, Next uses the one the last answer gave.
        function mailCursors() {
          var stack = [null];
          var at = 0;
          return {
            page: function () { return at; },
            before: function () { return stack[at]; },
            reset: function () { stack = [null]; at = 0; },
            learn: function (next) { if (next) { stack[at + 1] = next; stack.length = at + 2; } else stack.length = at + 1; },
            hasNext: function () { return stack.length > at + 1; },
            go: function (d) { var to = at + d; if (to >= 0 && to < stack.length) at = to; }
          };
        }
        // The controls: Prev, "1-25 of 132" (or just "1-25" where the total is not known), Next, and a "3 new" link when mail has come
        // in while another page is shown. go(+1), go(-1), go("first"). update() takes { page, size, shown, total, more, busy, fresh }.
        function mailPager(go) {
          var nav = mailEl("nav", "pager");
          nav.setAttribute("aria-label", "Pages");
          nav.hidden = true;
          var prev = mailEl("button", "btn secondary", "Prev");
          prev.type = "button";
          prev.setAttribute("aria-label", "Previous page");
          var info = mailEl("span", "pg-info");
          info.setAttribute("aria-live", "polite");
          var next = mailEl("button", "btn secondary", "Next");
          next.type = "button";
          next.setAttribute("aria-label", "Next page");
          var fresh = mailEl("button", "pg-new");
          fresh.type = "button";
          fresh.hidden = true;
          prev.addEventListener("click", function () { go(-1); });
          next.addEventListener("click", function () { go(1); });
          fresh.addEventListener("click", function () { go("first"); });
          nav.appendChild(fresh);
          nav.appendChild(prev);
          nav.appendChild(info);
          nav.appendChild(next);
          function set(button, disabled, other) {
            // A button that is about to be disabled hands the keyboard to the other one, so that the focus is not lost.
            if (disabled && document.activeElement === button && !other.disabled) other.focus();
            button.disabled = disabled;
          }
          return {
            el: nav,
            update: function (s) {
              nav.hidden = !(s.page > 0 || s.more);
              var from = s.shown ? s.page * s.size + 1 : 0;
              info.textContent = s.shown ? from + "\u2013" + (s.page * s.size + s.shown) + (s.total != null ? " of " + s.total : "") : "0";
              set(prev, !!s.busy || s.page === 0, next);
              set(next, !!s.busy || !s.more, prev);
              fresh.hidden = !s.fresh;
              fresh.textContent = s.fresh ? s.fresh + " new" : "";
              fresh.setAttribute("aria-label", s.fresh ? s.fresh + " new, go to the first page" : "");
            }
          };
        }
`;

/**
 * The dialog of the admin page, for a page that does not have one (/mails): the same markup and classes, text set as text, closed by
 * Escape (the top one only, so a confirmation over a message closes first), keyboard focus kept inside it and given back on close.
 */
export const DIALOG_SCRIPT = String.raw`
        var dialogSeq = 0;
        function openDialog(title, label) {
          var returnTo = document.activeElement;
          var overlay = document.createElement("div");
          overlay.className = "overlay";
          var dlg = document.createElement("div");
          dlg.className = "dlg";
          dlg.setAttribute("role", "dialog");
          dlg.setAttribute("aria-modal", "true");
          dlg.tabIndex = -1;
          var head = document.createElement("div");
          head.className = "dlg-head";
          var t = document.createElement("span");
          t.id = "dlg-title-" + (++dialogSeq);
          dlg.setAttribute("aria-labelledby", t.id);
          t.textContent = title;
          var id = document.createElement("span");
          id.className = "dlg-id";
          id.textContent = label || "";
          var closeBtn = document.createElement("button");
          closeBtn.type = "button";
          closeBtn.className = "dlg-close";
          closeBtn.title = "Close";
          closeBtn.setAttribute("aria-label", "Close");
          closeBtn.textContent = "\u00d7";
          head.appendChild(t);
          head.appendChild(id);
          head.appendChild(closeBtn);
          var bodyEl = document.createElement("div");
          bodyEl.className = "dlg-body";
          var loading = document.createElement("div");
          loading.className = "dlg-msg";
          loading.textContent = "Loading\u2026";
          bodyEl.appendChild(loading);
          dlg.appendChild(head);
          dlg.appendChild(bodyEl);
          overlay.appendChild(dlg);
          document.body.appendChild(overlay);
          function topmost() {
            var all = document.querySelectorAll(".overlay");
            return all[all.length - 1] === overlay;
          }
          // A dialog with something to lose sets handle.guard: it is asked before the dialog is closed by Escape, the × or a Cancel that
          // calls handle.attempt, and says false (after asking the person itself) to keep the dialog open.
          var handle = { overlay: overlay, bodyEl: bodyEl, close: close, guard: null, attempt: attempt };
          function attempt() {
            if (handle.guard && handle.guard() === false) return;
            close();
          }
          function onKey(e) {
            if (!topmost()) return;
            if (e.key === "Escape") {
              e.preventDefault();
              attempt();
            } else if (e.key === "Tab") {
              var f = dlg.querySelectorAll("button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex='0']");
              if (!f.length) { e.preventDefault(); return; }
              var first = f[0], last = f[f.length - 1];
              if (e.shiftKey && (document.activeElement === first || document.activeElement === dlg)) { e.preventDefault(); last.focus(); }
              else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
            }
          }
          function close() {
            document.removeEventListener("keydown", onKey, true);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            if (returnTo && returnTo.focus && document.body.contains(returnTo)) returnTo.focus();
          }
          closeBtn.addEventListener("click", attempt);
          // Escape closes it; clicking the backdrop does not, so a mis-click on the way to a button never throws away what is in the dialog.
          document.addEventListener("keydown", onKey, true);
          dlg.focus();
          return handle;
        }

        // Put a value on the clipboard and say so. Where the browser will not (no clipboard, or it refuses), the value is shown in a dialog
        // with the text selected, and the toast says it failed: a green "copied" for a copy that did not happen would be a lie.
        function copyText(value, doneMessage) {
          function show() {
            toast("copy failed", "error");
            var d = openDialog("Copy", "");
            d.bodyEl.textContent = "";
            var msg = document.createElement("div");
            msg.className = "dlg-msg";
            msg.textContent = "The browser did not allow it. Select the text below and copy it yourself.";
            var code = document.createElement("div");
            code.className = "dlg-code";
            code.textContent = value;
            var actions = document.createElement("div");
            actions.className = "dlg-actions";
            var close = document.createElement("button");
            close.type = "button";
            close.className = "btn secondary";
            close.textContent = "Close";
            close.addEventListener("click", d.close);
            actions.appendChild(close);
            d.bodyEl.appendChild(msg);
            d.bodyEl.appendChild(code);
            d.bodyEl.appendChild(actions);
            try {
              var range = document.createRange();
              range.selectNodeContents(code);
              var sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(range);
            } catch (e) {}
            close.focus();
          }
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value).then(function () { toast(doneMessage || "copied"); }, show);
          else show();
        }

        // One main answer and one way out; red for a decision that loses something. The same dialog as the admin page's.
        // opts: { safe: true } puts the focus on the way out, so that Enter does not do the destructive thing; { cancelLabel } names it.
        function confirmDialog(title, message, confirmLabel, onConfirm, danger, opts) {
          // (the admin page's calls say "true" for a question whose safe answer is the way out)
          opts = opts === true ? { safe: true } : opts || {};
          var d = openDialog(title, "");
          d.bodyEl.textContent = "";
          var msg = document.createElement("div");
          msg.className = "dlg-msg";
          msg.textContent = message;
          var actions = document.createElement("div");
          actions.className = "dlg-actions";
          var no = document.createElement("button");
          no.type = "button";
          no.className = "btn secondary";
          no.textContent = opts.cancelLabel || "Cancel";
          var yes = document.createElement("button");
          yes.type = "button";
          yes.className = "btn" + (danger ? " danger" : "");
          yes.textContent = confirmLabel;
          actions.appendChild(no);
          actions.appendChild(yes);
          d.bodyEl.appendChild(msg);
          d.bodyEl.appendChild(actions);
          yes.addEventListener("click", function () { d.close(); onConfirm(); });
          no.addEventListener("click", d.close);
          (opts.safe ? no : yes).focus();
          return d;
        }
`;

/**
 * A menu that opens under its button opens above it when the room under it (in the window) is short: the last row of a list must not
 * need a scroll to be reached. One observer for every menu of the page, so that no call site has to remember; the pages' own bottom
 * padding is the fallback for a window too small for either.
 */
export const MENU_FLIP_SCRIPT = String.raw`
        (function () {
          if (typeof MutationObserver === "undefined" || !document.body) return;
          var placed = [];
          function place(menu) {
            menu.classList.remove("up");
            var box = menu.getBoundingClientRect();
            var wrap = menu.parentNode.getBoundingClientRect();
            // A menu in a dialog is cut by the dialog's own scroll area, not by the window.
            var host = menu.closest ? menu.closest(".dlg-body") : null;
            var hostBox = host ? host.getBoundingClientRect() : null;
            var bottom = hostBox ? Math.min(window.innerHeight, hostBox.bottom) : window.innerHeight;
            var top = hostBox ? Math.max(0, hostBox.top) : 0;
            if (box.bottom > bottom - 8 && wrap.top - box.height - 4 >= top + 8) menu.classList.add("up");
          }
          new MutationObserver(function (records) {
            records.forEach(function (r) {
              var t = r.target;
              if (!t.classList || !t.classList.contains("menu")) return;
              var at = placed.indexOf(t);
              if (t.classList.contains("open")) {
                if (at < 0) { placed.push(t); place(t); }
              } else if (at >= 0) placed.splice(at, 1);
            });
          }).observe(document.body, { attributes: true, attributeFilter: ["class"], subtree: true });
        })();
`;
