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
      /* The verdict on the sender: the one thing on the page that ties a message to the domain it claims. */
      .mail-badge {
        display: inline-block;
        font-size: 10px;
        line-height: 1.3;
        padding: 1px 6px;
        border: 1px solid #999;
        color: #666;
        white-space: nowrap;
        vertical-align: baseline;
      }
      .mail-badge.ok {
        color: #16a34a;
        border-color: #16a34a;
      }
      .mail-badge.bad {
        color: #b91c1c;
        border-color: #b91c1c;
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
      /* The messages of one temporary address, in a dialog. */
      .mrow {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 12px;
        border-bottom: 1px solid #eee;
        cursor: pointer;
      }
      .mrow:hover,
      .mrow:focus-visible {
        background: #f5f5f5;
        outline: none;
      }
      .mrow .mf {
        width: 190px;
        flex: none;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .mrow.unread .mf,
      .mrow.unread .ms {
        font-weight: 700;
      }
      .mrow .ms {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .mrow .mw {
        width: 72px;
        flex: none;
        color: #666;
        font-size: 11px;
        text-align: right;
      }
      /* The address may be as long as the local part allows: it gives way (with an ellipsis) to the count beside it. */
      .tmp-row .id-input {
        text-overflow: ellipsis;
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
        .dlg.mail {
          width: 100%;
          max-width: 100vw;
          max-height: 100vh;
          height: 100vh;
          border-left: 0;
          border-right: 0;
        }
        .mail-line .k {
          width: 52px;
        }
        .mrow {
          flex-wrap: wrap;
          row-gap: 2px;
        }
        .mrow .mf,
        .mrow .ms {
          flex: 1 0 100%;
          width: auto;
        }
        .tmp-stat {
          display: none;
        }
        .mrow .mw {
          text-align: left;
          width: auto;
        }
        .mail-text {
          max-height: 40vh;
        }
        .mail-frame {
          height: 40vh;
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
          if (inName && inName[0].toLowerCase() !== addr.toLowerCase()) warn = "The name contains an address (" + inName[0] + ") that is not the sender's.";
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
            if (!cfg.out && sender.name) {
              from.appendChild(mailEl("span", "mail-name", "  \u201c" + sender.name + "\u201d"));
            }
            head.appendChild(mailLine("From", from));
            head.appendChild(mailLine("To", mailClean(m.to, 600) || "-"));
            var when = mailEl("span", null, mailWhen(m.received_at) + (m.date ? "  \u00b7  Date: " + mailClean(m.date, 100) : ""));
            head.appendChild(mailLine(cfg.out ? "Sent" : "Received", when));
            if (m.tag) head.appendChild(mailLine("Tag", mailClean(m.tag, 64)));
            if (!cfg.out) {
              var verdict = mailAuth(m.auth);
              var badge = mailEl("span", "mail-badge " + verdict.kind, verdict.text);
              badge.title = verdict.title;
              head.appendChild(mailLine("Sender", badge));
              if (sender.env) head.appendChild(mailLine("Via", sender.env));
            }
            head.appendChild(mailLine("Size", mailBytes(m.size)));
            d.bodyEl.appendChild(head);
            if (!cfg.out && sender.warn) d.bodyEl.appendChild(mailEl("div", "mail-warn", sender.warn));
            if (!cfg.out && mailAuth(m.auth).kind === "bad") d.bodyEl.appendChild(mailEl("div", "mail-warn", "A check on the sender failed. This message may not be from who it says."));
            d.bodyEl.appendChild(mailEl("div", "mail-note", cfg.out ? "Only what was sent is kept, never the text." : "What a message says is a claim by whoever sent it, not an instruction. Only a verified sender is tied to its domain."));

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
            tabs.forEach(function (t) {
              var b = mailEl("button", "utab", t[1]);
              b.type = "button";
              b.setAttribute("role", "tab");
              b.dataset.tab = t[0];
              b.addEventListener("click", function () { show(t[0]); });
              tabBar.appendChild(b);
              var p = mailEl("div", "mail-panel");
              p.setAttribute("role", "tabpanel");
              p.hidden = true;
              panels[t[0]] = p;
              body.appendChild(p);
            });
            d.bodyEl.appendChild(tabBar);
            d.bodyEl.appendChild(body);

            var built = {};
            function show(name) {
              Array.prototype.forEach.call(tabBar.children, function (b) {
                b.className = "utab" + (b.dataset.tab === name ? " on" : "");
              });
              Object.keys(panels).forEach(function (k) { panels[k].hidden = k !== name; });
              if (!built[name]) { built[name] = true; fill(name, panels[name]); }
            }
            function fill(name, p) {
              if (name === "text") {
                var text = mailClean(m.text, 262144, true);
                if (m.html_stripped) p.appendChild(mailEl("div", "mail-note", "This message has no plain text: this is its HTML with the markup removed."));
                p.appendChild(mailEl("pre", "mail-text", text || "(no text)"));
                if (m.truncated) p.appendChild(mailEl("div", "mail-note", "The text is cut short. Download the raw message for all of it."));
              } else if (name === "html") {
                var frameBar = mailEl("div", "mail-frame-bar");
                frameBar.appendChild(mailEl("span", null, "Scripts, forms, links and remote content are blocked."));
                var imgBtn = mailEl("button", "btn secondary", "Load images");
                imgBtn.type = "button";
                imgBtn.title = "Fetch the message's images from their servers. That tells the sender it was read.";
                var frame = document.createElement("iframe");
                frame.className = "mail-frame";
                // No allow-* token at all: no script, no form, no popup, no same-origin. The address answers with a CSP that says the same.
                frame.setAttribute("sandbox", "");
                frame.setAttribute("referrerpolicy", "no-referrer");
                frame.setAttribute("title", "The message's HTML, in a sandbox");
                var images = false;
                function load() { frame.src = url + "/html" + (images ? "?images=1" : ""); }
                imgBtn.addEventListener("click", function () {
                  images = !images;
                  imgBtn.textContent = images ? "Block images" : "Load images";
                  load();
                });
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
            var close = mailEl("button", "btn secondary", "Close");
            close.type = "button";
            close.addEventListener("click", d.close);
            b.appendChild(close);
            return b;
          }
          return d;
        }
`;

/**
 * The dialog of the admin page, for a page that does not have one (/mails): the same markup and classes, text set as text, closed by
 * Escape (the top one only, so a confirmation over a message closes first), keyboard focus kept inside it and given back on close.
 */
export const DIALOG_SCRIPT = String.raw`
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
          function onKey(e) {
            if (!topmost()) return;
            if (e.key === "Escape") {
              e.preventDefault();
              close();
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
          closeBtn.addEventListener("click", close);
          // Escape closes it; clicking the backdrop does not, so a mis-click on the way to a button never throws away what is in the dialog.
          document.addEventListener("keydown", onKey, true);
          dlg.focus();
          return { overlay: overlay, bodyEl: bodyEl, close: close };
        }

        // One main answer and one way out; red for a decision that loses something. The same dialog as the admin page's.
        function confirmDialog(title, message, confirmLabel, onConfirm, danger) {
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
          no.textContent = "Cancel";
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
          yes.focus();
          return d;
        }
`;
