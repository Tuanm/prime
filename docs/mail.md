# Mail: an inbox and an outbox for each device

Every registered device has an address of its own, `<alias>[+tag]@<MAIL_DOMAIN>`. Mail sent to it is kept for 7 days and read with the device's own credential. A device can also send plain text from its own address. It is made for agents: a code that arrives by mail (a sign-up, a password reset) can be waited for and read by a script.

> **Note.** `<MAIL_DOMAIN>` and `<gateway>` stand for your own values. This page never names a real domain, and neither should anything you commit.

## Contents

- [What you get](#what-you-get)
- [Using it](#using-it)
- [The API](#the-api)
- [Limits](#limits)
- [Security](#security)
- [Setup, for the person who runs the gateway](#setup-for-the-person-who-runs-the-gateway)
- [Turning it off](#turning-it-off)
- [Trying it on your own machine](#trying-it-on-your-own-machine)
- [What it costs](#what-it-costs)
- [Troubleshooting](#troubleshooting)

## What you get

- **An address per device.** `<alias>@<MAIL_DOMAIN>`, where the alias is ten letters and digits that say nothing about the device's id. Add `+anything` for a tag (`<alias>+github@<MAIL_DOMAIN>`): the tag is kept with each message, so mail from one service can be told apart and waited for.
- **Only registered devices.** An anonymous device (a space or a fleet member made with `prime connect`) has no mailbox. An agent in one that needs mail uses a registered device's credentials on purpose.
- **Seven days.** Mail, and the record of what a device sent, is deleted after 7 days. The raw message is kept in a bucket of its own, streamed in and never held in memory.
- **No forwarding, no replies of its own.** The gateway stores mail or refuses it. It never forwards, auto-answers or bounces anything, so it cannot be used to bounce spam at someone else.
- **The sender's checks are kept.** What Cloudflare found out about each message (SPF, DKIM, DMARC) is stored and shown next to it.

## Using it

The command line has a `mails` topic (alias `mail`); `prime mails --help` lists its commands and flags.

```bash
prime mails address                      # this device's address
prime mails address --tag github         # ...with a tag
prime mails list --unseen                # what has arrived
prime mails view 42                      # one message, as text
CODE=$(prime mails wait --tag github --otp)   # wait for a message and print its code
prime mails send --to someone@example.org --subject "Hi" --body "Hello"
prime mails rm --all --yes
```

Everything a message says is written by someone else. The command line fences it as untrusted content, and so should any program that passes it on to an agent.

## The API

All routes are under `/api/mail` and authenticate like `/api/files`: HTTP Basic with the device's id and token, or the `X-Device-Id` and `X-Device-Token` headers. Every answer is `no-store`. Errors are `{"error": "<code>", "hint"?: "...", "retry_after"?: seconds}`, and a 429 also carries `Retry-After`.

| Route | Answer |
| --- | --- |
| `GET /api/mail` | `{address, alias, domain, usage:{count,bytes}, limits:{...}, send:{enabled, left_hour, left_day}}`. The first call makes the address. `left_*` is null when that limit is off. |
| `GET /api/mail/messages` | `{messages:[{id, dir, received_at, size, tag, from, from_addr, env_from, to, subject, date, message_id, auth, seen}], next_before, max_id}`. Newest first. It never reads the bucket. |
| `GET /api/mail/messages/{id}` | The message's metadata. With `?format=text`: the same plus `text`, `html_stripped` (when the text was made from HTML), `attachments:[{name,type,size}]` and `truncated`; this marks it read. |
| `GET /api/mail/messages/{id}/raw` | The message as received (`message/rfc822`, as an attachment); marks it read. |
| `DELETE /api/mail/messages/{id}` | `{ok: true}`, or 404. |
| `DELETE /api/mail/messages` | `{deleted: n}`. One of `all=1`, `before=<id>` or `older_than=<age in ms>` is required; `dir=in\|out` narrows it. |
| `POST /api/mail/send` | `{id, message_id, from}`. See below. |

The list takes `dir=in|out` (default `in`; `out` is what the device sent), `after=<id>`, `before=<id>`, `limit` (1 to 100, default 20), `from`, `subject`, `tag`, `since=<epoch ms>` and `unseen=1`. `from` is an exact address when it has an `@` inside, a domain when it starts with `@`, and otherwise the start of the address; `subject` is a case-insensitive substring; `tag` is exact. `next_before` is the lowest id of a full page (pass it as `before` for the next page), else null. `max_id` is the highest id of that direction (0 when empty), which is the cursor to give `after` when waiting for new mail.

**Send.** The body is JSON: `{"to": ["a@example.org"], "cc": [], "subject": "...", "text": "...", "tag": "loop", "reply_to_id": 42}`. `to` is required; `cc`, `tag` and `reply_to_id` are optional. Only these are read: the sender is always the device's own address (`<alias>[+tag]@<MAIL_DOMAIN>`), with no display name. The request is refused (400, and nothing is counted) when a recipient is not a plain address, there are more than 5 recipients in all, the subject is empty, over 200 characters or has a line break, the text is empty, has a NUL or is over 128 KiB, or the tag is not 1 to 53 of `a-z 0-9 . _ -`. `reply_to_id` names a received message of the device's own: its Message-ID becomes `In-Reply-To` and `References`; an unknown one is 404.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid-*`, `no-recipient`, `too-many-recipients`, `body-too-large` | The request was refused before anything was counted. |
| 401, 403 | | No or wrong credential; the device is switched off. |
| 404 | `not-found`, `reply-not-found` | No such message in this device's box. |
| 410 | `gone` | The message's object has left the bucket (it was older than the lifecycle). |
| 413 | | The request body is too large. |
| 415 | `unsupported-media-type` | A send must have `Content-Type: application/json`. A request from a page of another site (`Sec-Fetch-Site: cross-site`) that changes anything is refused with 403 `cross-site`. |
| 422 | `recipient-suppressed` | The recipient has asked not to be sent to, or bounced before. |
| 429 | `send-limit-hour`, `send-limit-day`, `send-limit-global`, `rate-limited` | A send allowance is used up; `retry_after` says when to try again. |
| 502 | `mail-send-failed` | Cloudflare failed to take the message. |
| 503 | `mail-off`, `mail-send-off`, `mail-send-not-ready`, `mail-send-suspended` | No `MAIL_DOMAIN`; `MAIL_SEND` is not `on`; the sending domain is not set up; the account's sending is suspended. |

## Limits

| What | Limit |
| --- | --- |
| One inbound message | 5 MiB |
| A mailbox | 1000 messages and 64 MiB; then new mail is refused with a permanent 552 until something is deleted or ages out (`prime mails rm --all` clears it) |
| Inbound per mailbox | 120 an hour |
| Retention | 7 days (`MAIL_RETENTION_DAYS` may lower it, never raise it) |
| Recipients of one message | 5, to and cc together |
| One outbound text | 128 KiB, plain text only: no HTML, no attachments |
| Sending, per device | 10 recipients an hour and 30 a day |
| Sending, all devices | 100 recipients a day |

Every limit is a variable (see [api/README.md](../api/README.md#mail)); `0` turns off a rate counter. Anyone who knows an address can fill its box (a dozen large messages is enough), and a full box refuses every message, a code included, until something is deleted or ages out; that is why a message may be at most 5 MiB. A device recovers with `prime mails rm --all`, or `DELETE /api/mail/messages?all=1`.

A send that Cloudflare surely did not accept (a suppressed recipient, a domain not set up) gives its allowance back; one that may have gone out does not.

## Security

- **The token also opens the mail.** A device's token now reads that device's mail, which can hold codes and reset links. Treat it as you would the mailbox's password, and rotate it from the operator page if it leaks. A rotated token stops working at the next call.
- **The alias hides the device.** It is derived with a key the gateway keeps, so it cannot be guessed from the device's id or worked back to it. The operator can see which alias is whose (the registry holds the map). Replies and sent mail carry no device id and no display name.
- **Addresses are never reused.** When a device is removed its address is retired for good and its mailbox is emptied, so a new device with the same id cannot receive mail meant for the old one. A rename keeps the address and the mail.
- **Mail is untrusted.** Anyone can send a message to an address, and the text can try to give an agent instructions. The checks Cloudflare records (SPF, DKIM, DMARC) are shown with each message; a failed one is a sign of a forged sender. Only the topmost `Authentication-Results` field, and only when it names Cloudflare's server, is believed; if two fields claim to be Cloudflare's, or the topmost is not, `auth` is empty (unknown). That rests on Cloudflare putting its own field above whatever the sender wrote, which is checked on the live system. They are not a promise that a passing message is safe to obey.
- **Only the operator can turn it on.** Setting `MAIL_DOMAIN` is the on switch; no admin page reads mail.
- **No request log.** The gateway logs the alias, a count and Cloudflare's message id when it sends, and nothing of any address, subject or text.

## Setup, for the person who runs the gateway

Do these once, in order. They need a Cloudflare zone whose **apex** will receive mail (the catch-all rule of Email Routing exists only on a zone's apex, so `<MAIL_DOMAIN>` must be a zone's apex, not a subdomain). Every command below is yours to run; the repository never writes to your account.

0. **Check what the apex does today.** If it already has routing rules or a catch-all (a forward to your own inbox, say), note them: pointing the catch-all at this Worker changes where mail to every other address goes. Rules for named addresses keep priority over the catch-all and go on working. Write down the catch-all's current action, to put it back.
1. **Sign in with the scopes mail needs.** `wrangler login` again, so that the token can write Email Routing and Email Sending settings; or do steps 3 and 7 in the dashboard.
2. **Create the bucket and its lifecycle, before the deploy.**

   ```bash
   wrangler r2 bucket create prime-mail
   wrangler r2 bucket lifecycle add prime-mail expire-8d "" --expire-days 8
   wrangler r2 bucket lifecycle list prime-mail     # check that the rule is there
   ```

   The mailbox deletes mail itself after 7 days. The lifecycle rule is the backstop one day later: it removes what a failed purge, a dead alarm or an upload that died half-way leaves behind. The bucket must exist before the deploy: a deploy that finds none may create one with no rules, and nothing would then expire.
3. **Set up sending.** In the dashboard: Compute, Email Service, Email Sending, Onboard Domain, `<MAIL_DOMAIN>`; or `wrangler email sending enable <MAIL_DOMAIN>`. This adds MX and SPF records on `cf-bounce.<MAIL_DOMAIN>` and a DKIM record at `cf-bounce._domainkey.<MAIL_DOMAIN>`. It keeps a DMARC record you already have. Check them with `wrangler email sending settings <MAIL_DOMAIN>` or `dig`.
4. **Set the domain, as a secret.**

   ```bash
   wrangler secret put MAIL_DOMAIN      # type the value at the prompt
   ```

   Never use `--var`, and never write the domain into `wrangler.toml`: a variable is reset by a deploy that does not name it, and the file is committed. Do not use the top-level `addresses` field of `wrangler.toml` either, which would write routing rules and commit the domain.
5. **Deploy** the gateway (`cd api && wrangler deploy`). Note the previous version id, in case. The feature does nothing until the next step, and until `MAIL_DOMAIN` is set the API answers 503.
6. **Check as a registered device:** `prime mails address` prints an address.
7. **Route inbound mail.** Dashboard: Email Routing, Routing rules, Catch-all, Send to a Worker, `prime`, Active; or `wrangler email routing rules update <MAIL_DOMAIN> catch-all --action-type worker --action-value prime --enabled true`. This comes after the deploy, so the Worker has an `email` handler when mail first arrives.
8. **Give `postmaster` and `abuse` somewhere to go.** A catch-all that sends to the Worker refuses them (550), and mail systems expect `postmaster@` to work. Add literal routing rules for `postmaster` and `abuse` that forward to an inbox you read, before or together with step 7. Named rules keep priority over the catch-all.
9. **Try it end to end.** Send a message from a device to its own tagged address and wait for it: `prime mails send --to <address>+loop --subject test --body 123456` then `prime mails wait --tag loop --otp`.

Cloudflare Email Sending is a public beta: its error codes and daily quota for a new account may change.

## Turning it off

- **Everything:** `wrangler secret delete MAIL_DOMAIN`. The API answers 503 `mail-off` and every inbound message is refused. Mail already stored stays until it expires. This needs no rollback of the deploy, which is why it is the way to turn mail off: a gateway that has run the mailbox migration cannot be rolled back to a version from before it, so do not count on `wrangler rollback`. Note the previous version id before deploying anyway.
- **Sending only:** set `MAIL_SEND` to `off`.
- **Inbound only:** point the catch-all back at its previous action.

## Trying it on your own machine

`wrangler dev` (with `wrangler.dev.toml`) simulates the bucket, the mailbox objects and the send binding on disk. It uses the placeholder domain `mail.example.com`, logs what would be sent and sends nothing. Inbound mail is injected with `POST /cdn-cgi/local/email?from=<sender>&to=<address>` and the message as the body. `bun test/mail.ts` in `api/` does all of this against local instances with small limits; `bun test test/mail-*.test.ts` runs the unit tests.

## What it costs

On the Workers Paid plan the gateway already uses: Email Routing is free; Email Sending includes 3,000 messages a month, and the account-wide cap of 100 a day stays inside that; R2 holds at most 64 MiB per mailbox for 7 days, well within its free 10 GB for a gateway with its 100-device cap; the Durable Object and Worker requests are a small fraction of what is included. Under a hostile flood the per-mailbox and per-hour caps bound the bill to a few dollars.

## Troubleshooting

| You see | It means |
| --- | --- |
| 503 `mail-off` | `MAIL_DOMAIN` is not set on the gateway, or the `MAILBOX` / `MAIL_BUCKET` bindings are missing. |
| 401 on `/api/mail` | The credential is wrong, or the device is anonymous (no mailbox). |
| Mail to the address is bounced "no such mailbox" | The alias has not been made yet (call `GET /api/mail` or `prime mails address` once), the device was removed or switched off, or the address is misspelled. |
| A sender is told "mailbox full" | The box holds 1000 messages or 64 MiB. Delete some (`prime mails rm --all`), or wait for them to age out. |
| `mail-send-not-ready` | Email Sending is not set up for `<MAIL_DOMAIN>` (step 3), or not yet verified. |
| `recipient-suppressed` | Cloudflare will not send to that address (it bounced or complained before). |
| 410 `gone` on a message | Its object is no longer in the bucket. The list still shows it until its row expires. |
