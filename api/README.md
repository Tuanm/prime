# Prime gateway

The gateway is the door between a tool call and the machine that runs it. A buddy connects out once, the gateway holds that one tunnel, and every call for that buddy goes down it and comes back with an answer.

## How a call travels

Nothing on your machine listens to the network. The buddy opens one connection out and keeps it. A client sends a tool call to the gateway over plain HTTP. The gateway proves the caller, finds the buddy's open tunnel, and passes the call down it. The buddy runs the tool and sends the result back. The client gets one HTTP answer and never learns where the machine sits.

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant B as Buddy
  C->>G: POST /device/{id} with a tool call
  G->>G: prove the token
  G->>B: forward over the open tunnel
  B->>B: run the tool
  B-->>G: the result
  G-->>C: the answer
```

A call may take its time. The tunnel waits, and the HTTP answer waits with it, up to five minutes by default. Only computation is billed, not waiting, so a build or a recording that takes minutes is an ordinary call.

## Who answers in a fleet

A fleet is a named group of spaces that hold the same work. One of them holds the lease and does the writing. The rest keep an identical copy and wait their turn.

A fleet is also a buddy. It has its own name and its own token, so a client calls the fleet and never one machine. The gateway asks the fleet which member holds the lease, then relays the call there. When that member goes quiet the lease runs out and another steps up, with the work already in step. A call made in the gap fails and says which member it could not reach.

```mermaid
flowchart TD
  call[Client calls the fleet by name] --> lease{Who holds the lease}
  lease -->|one member| primary[That member answers]
  lease -->|ran out| nextUp[The next member steps up]
  nextUp --> primary
  lease -->|nobody| none[The fleet says it has no primary]
```

The lease is renewed every five seconds and lasts fifteen, so a lost round or two is still a live primary. A space that is stopped, or switched off by the operator, gives the lease back at once. The member that takes it applies what it is missing before it writes, so a fleet never forks.

## Endpoints

Every endpoint is a URL the gateway answers. The paths below are the ones to use. Older aliases still answer, and the same way.

### Buddies

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `POST /api/devices/anonymous` | gateway token if set | Create a throwaway buddy. The answer carries its id, its code and a connect URL. |
| `POST /api/devices/anonymous/rotate` | gateway token if set, and the buddy's id (`X-Prime-Device`) and current code | Give an anonymous buddy a new 25-character code, which it proposes in the body (`{"proposed": ...}`); the same proposal repeated is answered as done. The code it replaced works for 24 hours, but cannot ask. `prime devices rotate-code` calls it. |
| `POST /api/devices/anonymous/{id}/rotate` | `FLEET_OPERATOR_TOKEN` | The operator's: no code of the buddy is needed and a lock does not stop it (the locks are cleared). `prime devices rotate-code --operator`. |
| `POST /admin/api/anonymous/{ref}/rotate` | Access | The same, from the admin side; the new code is answered once. |
| `WS /device/ws/{deviceId}` | the buddy's token, or a one-use ticket | Open the tunnel the gateway keeps. |
| `POST /device/{deviceId}` | gateway token and the buddy's token, **or** OAuth `Authorization: Bearer <access_token>` | Carry one JSON-RPC call and return the answer. With `content-type: application/vnd.prime.e2ee+json` the body is an opaque E2EE envelope relayed without parsing (gateway sees ciphertext only). |
| `GET /device/{deviceId}/identity` | public | The device's signed E2EE identity bundle (Ed25519 reply key + X25519 encryption key). |
| `GET /device/sse/{deviceId}` | gateway token and the buddy's token | Open an event stream. The first event names the URL for posting calls. |
| `POST /device/messages/{deviceId}?session=` | gateway token and the buddy's token | Send one call over that stream. The answer arrives on the stream. With `content-type: application/vnd.prime.e2ee+json` the body is an opaque E2EE envelope (same relay and cap as `POST /device/{id}`) and the answer pushed on the SSE stream is the device's sealed envelope (`responseText`) with `x-prime-reply-sig`. |
| `GET /device/{deviceId}/download/{ticket}` | gateway token and the buddy's token | Download a file the buddy hands out by ticket. |
| `POST /device/{fleetId}` | the fleet's token | Send a call to whichever member holds the lease. |

The older paths `/mcp/{deviceId}`, `/sse/{deviceId}`, `/messages/{deviceId}` and `/ws/{deviceId}` are the same endpoints. A second connect from the same buddy replaces a tunnel that has gone quiet. It is refused while the old tunnel is still live.

### OAuth 2.1 and E2EE

Hosted MCP clients (ChatGPT web, Claude remote connectors, Gemini Apps/Enterprise) cannot send a custom device token header or hold a client signing key. The gateway is an OAuth 2.1 authorization server and protected resource for each device endpoint:

| Endpoint | What it does |
| --- | --- |
| `GET /.well-known/oauth-protected-resource[/device/{id}]` | RFC 9728 metadata; scopes `mcp:device:{id}`, `offline_access`. A `401` from `/device/{id}` carries `WWW-Authenticate: Bearer resource_metadata="..."`. |
| `GET /.well-known/oauth-authorization-server` | Authorization server metadata (ES256, PKCE S256, DCR, refresh tokens). |
| `POST /oauth/register` | Dynamic Client Registration (public `none` or confidential `client_secret_basic`/`client_secret_post`). |
| `GET /oauth/authorize` | Authorization code + PKCE S256. Authenticated by Cloudflare Access when it fronts the path, or by HTTP Basic with that device's id + token (the browser prompts for them when Access is not configured on `/oauth/authorize`). `ADMIN_ACCESS=off` is only for local development. Known connector redirect hosts are approved after login; any other redirect origin shows a consent page whose form POST must be same-origin. The code is bound to one device and one resource URL. |
| `POST /oauth/token` | Authorization code and rotating refresh token grants; returns an ES256 access token and refresh token. |
| `GET /oauth/jwks.json` | Public signing key set used by devices to verify forwarded tokens. |
| `POST /oauth/revoke` | RFC 7009-style revocation of an access token (jti denylist until expiry) or refresh token (client-authenticated). |
| `POST /oauth/introspect` | RFC 7662-style access-token introspection (client-authenticated; only the token's own client sees it active). |
| `GET/DELETE /admin/api/oauth/clients[/{id}]` | Access-protected admin list/revocation of DCR clients; revocation removes the client, its refresh tokens, and blocks its outstanding access tokens until they expire. |
| `GET /oauth` internals | DCR is rate-limited per IP (`OAUTH_REGISTER_RATE_MAX`, default 30/min), and authorize/token/revoke/introspect share a per-address budget (`OAUTH_RATE_MAX`, default 120/min); expired codes/refresh/revoked-token rows are pruned, DCR clients are capped at 500. Disabling, deleting or rotating the credential of a device revokes its refresh tokens and cuts off access tokens issued before the change. |

Legacy callers (`?token=`, `X-Device-Token`, `GATEWAY_TOKEN`) are unchanged. OAuth access tokens are accepted only when the token verifies, is bound to that device and carries `mcp:device:{id}`. The raw token is forwarded in the tunnel frame (`auth.token`) and **not** as an HTTP header; the device verifies the ES256 JWT itself against `/oauth/jwks.json` (issuer, expiry, `device_id`, scope) before running a hosted call.

The full E2EE mechanisms and wire formats are in [docs/e2ee.md](../docs/e2ee.md).

For the local ZeroTrust tier, a client can send an HPKE-encrypted, Ed25519-signed envelope with `content-type: application/vnd.prime.e2ee+json`. The gateway relays the exact envelope bytes without parsing JSON-RPC; the device verifies the caller signature and replay/clock rules, opens the envelope with its X25519 key, executes the call, and returns a signed, sealed reply. `prime serve --e2ee` and `prime tools call --e2ee` are the client side; devices publish their signed identity at `/device/{id}/identity`. Fleet calls support E2EE too (signed for `fleet:<id>@<member>` and the reply verified against the primary's published identity), and the same relay works for the legacy SSE transport (`POST /device/messages/{id}` and `/messages/{id}` pushed answers). E2EE envelopes use their own body cap `E2EE_MAX_BODY_BYTES` (default 8 MiB) so legacy `MAX_BODY_BYTES` stays unchanged.

Files and mail have their own client-side E2EE layers:
- `POST /api/files` accepts `X-Prime-File-E2EE: 1` with an opaque client-encrypted stream and `X-Prime-File-E2EE-Meta: <base64url>` metadata envelope. The gateway stores the bytes and metadata opaquely; list and download return both (`e2ee`, `e2ee_meta`). Legacy files are unchanged.
- A device can register an X25519 mail key with `POST /api/mail/e2ee` (GET status, DELETE disable). New incoming messages are sealed to that key with HPKE before R2 storage, the mailbox keeps a per-message `e2ee` flag, `GET /api/mail/messages/{id}/raw` returns the encrypted envelope with `x-prime-e2ee: 1`, and `format=text` returns metadata plus `e2ee: true` for the CLI to open locally. The gateway necessarily sees a message in plaintext while Email Routing delivers it and while sending outbound mail; message metadata (sender, subject, tag, size, time, auth) stays listable to the gateway. `prime mails e2ee enable|rotate|disable|status` manages the keyring.

### Pages

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `GET /` | public | The front page. |
| `GET /connect` | public | Set up a buddy on this machine. |
| `GET /connect/{deviceId}` | the buddy's token | The sandbox page for that buddy. |
| `GET /sandbox` | the buddy's own credentials | Run a buddy in this browser tab. |
| `GET /join` | public | What a fleet is, told plainly. |
| `GET /security` | public | What the design does for you, and what it cannot. |
| `GET /files` | the buddy's own credentials | The file management page. |
| `GET /files/{id}` | public, or the file's key | The download page for one file. |
| `GET /mcp` | public | A redirect to the connect page. |

### Files

Files authenticate with the buddy's own id and token, over HTTP Basic. There is no separate secret to keep. Uploads are raw bytes and stream straight through, so a large file is never held in memory. A protected file travels with a key in the `X-File-Key` request header, never in a URL, so a key cannot reach an access log, a browser history or a referrer. A link never carries the key either; send it separately, through a channel you already trust.

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `POST /api/files?name=&expiry_days=` | the buddy's own credentials | Upload raw bytes and get the id and links back. |
| `GET /api/files` | the buddy's own credentials | What this buddy stores, and how much of its budget is spent. |
| `GET /api/files/{id}` | the buddy's own credentials, or the file's key | Download the file. Ranges are supported. |
| `PATCH /api/files/{id}` | the buddy's own credentials | Set or clear the file's key. |
| `DELETE /api/files/{id}` | the buddy's own credentials | Delete the file now. |

### Mail

Every registered buddy has a mailbox of its own, `<alias>[+tag]@<MAIL_DOMAIN>`. Mail comes in through Cloudflare Email Routing (a catch-all rule that sends to this Worker), is kept for 7 days, and is read and sent over the same HTTP Basic credential as files. Anonymous buddies have no mailbox. The same mailbox is in a browser at `/mails` (the `/files` sign-in and session). Mail to `tmp.<id>@`, `tmp_<id>@`, `temp.<id>@` and `temp_<id>@` is kept in temporary mailboxes only the admin reads (`/admin`, below). Everything is off until the `MAIL_DOMAIN` secret is set. The user guide and the setup steps are in [docs/mail.md](../docs/mail.md).

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `GET /api/mail` | the buddy's own credentials | The address, what the box holds, the limits, and what is left of the send allowance. The first call makes the address. |
| `GET /api/mail/messages` | the buddy's own credentials | A page of messages, newest first. Filters: `dir=in\|out`, `from`, `subject`, `tag`, `since` (epoch ms), `unseen=1`, `after`, `before`, `limit`. Never reads the bucket. |
| `GET /api/mail/messages/{id}` | the buddy's own credentials | One message's metadata, or with `?format=text` its readable text and attachment list (marks it read). |
| `GET /api/mail/messages/{id}/raw` | the buddy's own credentials | The message as received, `message/rfc822` (marks it read). |
| `GET /api/mail/messages/{id}?format=full` | the buddy's own credentials | `format=text` plus the decoded headers and `has_html` (marks it read). |
| `GET /api/mail/messages/{id}/html` | the buddy's own credentials | The HTML part as its own document under a sandbox CSP (no scripts, no remote content unless `?images=1`). |
| `GET /api/mail/messages/{id}/attachments/{i}` | the buddy's own credentials | One attachment, decoded, as a download. |
| `DELETE /api/mail/messages/{id}` | the buddy's own credentials | Delete one message. |
| `DELETE /api/mail/messages` | the buddy's own credentials | Delete many: `all=1`, `before=<id>`, `older_than=<ms of age>` or `ids=1,2,3`, optionally `dir=in\|out`. |
| `POST /api/mail/send` | the buddy's own credentials | Send plain text from the buddy's own address. JSON `{to, cc, subject, text, tag, reply_to_id}`, with `Content-Type: application/json` (anything else is 415). |

### Fleets

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `GET /fleets` | the fleet operator token | List the fleets. |
| `POST /fleets/{fleet}` | the fleet operator token (or the admin page) | Create a fleet. |
| `POST /fleets/{fleet}/join` | a buddy's token and the invite code | Ask to join. It waits until the operator admits it. |
| `POST /fleets/{fleet}/bootstrap` | a member's token | Take the lease or become a replica, in one step. |
| `POST /fleets/{fleet}/meta` | the fleet operator token, or the fleet's owner | Set the fleet's lease: `{"leaseMs": 90000}` (30 s to 3 min; `null` for the gateway's). Nothing else goes through here. |
| `GET /fleets/{fleet}/audit?after=N&limit=M` | the fleet operator token, Access, or the fleet's owner | The fleet's audit log from the entry after `N`: `{entries, head:{n,hash}, first}`. See docs/fleets.md. |
| `GET /fleets/{fleet}/roster?after=N` | a member's token, or the operator | The owner-signed roster: `{mode:"open"|"signed", incarnation, entries:[{entry,sig}], head:{n,hash}, fleetKey}` (entries after `N`). `mode` is `signed` from the moment its genesis is stored. A signed roster also says `invites: {chain, reason?, members?}` (whether an invite may be an entry of the chain: not while `FLEET_SIGNED_INVITES` is off, or while a member does not say `invite1`) and `chainBudget: {used, max}`. See docs/fleets.md, "The signed roster". |
| `GET /fleets/{fleet}/roster?invite=<invite key>` | any proven device, or the fleet's own token | The chain behind an invite code, for a device that holds one and is no member: the chain, `headSeq`, `now` (a claim is dated from the gateway's clock) and, for a held invite, `held: {form, sig}`. `404 no-such-invite`, `409 invite-used {by, n}`, `409 invite-withdrawn`. |
| `POST /fleets/{fleet}/roster` | the operator, the owner device, a member, or a device whose request waits (the genesis: the operator only; a member for its own `rotate-self`); at most 10 a minute from a device | Append `{entry, sig}`: the genesis, then `add`, `remove`, `rotate`, `rotate-self`, `role`, `caller`, `caller-remove`, `owner-rotate`, `invite`, `uninvite`. Checked against the chain and the fleet (409, with the reason, when the fleet's state does not agree); a refusal of a rule of the chain carries its `code`. An `invite` needs `FLEET_SIGNED_INVITES` and every member saying `invite1` (503 `invites-off`, 409 `members-lack-cap`), and at most 16 open (409 `too-many-invites`); an `uninvite` is never gated. An `add` never makes a new device the gateway's owner (409 `owner-by-operator` for `role:"owner"`). A claim is not posted here (400 `claim-route`). |
| `POST /fleets/{fleet}/claim` | a proven device naming itself in the claim (a caller key: any proven device, or the fleet's own token) | Chain mode `{entry, sig, label?, caps}`: the claim of an invite that is an entry of the chain; it is checked against the chain and appended, and the device is a member (role of the invite, never owner): `200 {status:"member", n, hash, role}`. Held mode `{held:{form,sig,pop}, label?, caps}`: it waits for the owner's `add` (or `caller`): `202 {status:"pending"}`. Refusals carry a `code`: `invite-used {by,n}`, `invite-expired {gatewayNow,exp}`, `claim-ahead {gatewayNow,at}` (a claim is dated from the gateway's clock), `head-moved {head}`, `ahead-of-head`, `chain-moved {head}`, `device-is-member`, `device-mismatch`, `needs-cap`, `invite-withdrawn`, `claim-bad-sig`, `claim-bad-pop`, ... Chain mode needs `FLEET_SIGNED_INVITES` (503 `invites-off`); held mode never does. A paused fleet answers 409. |
| `POST /fleets/{fleet}/invite` | the operator or the owner device (legacy `{ttlMs}`); `{held:{form,sig}}`: as the roster | An invite code, or an invite the owner signed in the held form (not an entry of the roster; at most an hour, signed by the owner key now; 409 `invite-in-chain`). `DELETE /fleets/{fleet}/invite?pub=<invite key>` takes a held invite back. |
| `GET /fleets/{fleet}/claims?invite=<invite key>` | any proven device (the held key is the capability) | The held claim of a held invite, for the owner's machine that waits for it: `{held:{form,sig,pop}, deviceId, label, claimedAt}`; 404 `no-claim`. |
| `POST /fleets/{fleet}/owner-device` | the operator only | `{deviceId}`: name the device that runs the fleet (it may delete it and post the owner's entries). The device must be one the gateway knows (404 `unknown-device`). Audited. The device the operator names when it makes the fleet or puts it under an owner key is the owner device from then on; no claim and no `add` makes one. A device the gateway does not know (or cannot say it knows, when the registry is down) is not recorded: name it with this route. A signed fleet with no owner device and no owner member is run by the operator alone. |
| `POST /fleets/{fleet}/remove-fence` | the operator or the owner device | `{deviceId}` → `{seqAt}`: the member takes no lease and publishes nothing from now on, and `seqAt` is the head after what it had in flight landed. `{deviceId, lift:true}` ends it. |
| `GET /fleets/{fleet}` | a member's token | The roster. Ids are cut short for everyone but the operator. |
| `GET /fleets/{fleet}/head` | a member's token | Where the work has got to. |
| `GET /fleets/{fleet}/events` | a member's token | A WebSocket the fleet speaks on: `hello`, `paused`, `resumed`, `head` (a small snapshot's manifest and pack ride in it as `inline`, to members whose `caps` include `inline`), `lease-free`, `roster` (`{n}`: the chain has a new entry), `bye`. The member sends `ping`; the runtime answers `pong` for free. |
| `POST /fleets/{fleet}/snapshot` | the primary's token | Publish a sealed pack and its manifest in one call. A snapshot in pieces is published as its manifest alone (`chunks` listing packs uploaded before it): see docs/fleets.md. |
| `POST /fleets/{fleet}/epoch-key` | a member's token | Publish the member's newest epoch key `{entry, sig}`, signed by its signing key; served in `GET /keys`. See docs/fleets.md, "A member's epoch key". |
| `GET /fleets/{fleet}/packs/{hash}` | a member's token | Fetch a pack that is missing. |

### Operator

These need Cloudflare Access, unless the row says otherwise. The gateway verifies the Access assertion itself, so a broken Access application closes the page instead of opening it.

| Endpoint | Needs | What it does |
| --- | --- | --- |
| `GET /devices` | admin token | Which buddies are online. Hidden when no admin token is set. |
| `GET /admin` | Access | The operator page. |
| `GET /admin/api/devices` | Access | The whole registry, with tokens, state and where each buddy connects from. |
| `POST /admin/api/devices` | Access | Register a buddy or change its token. A new token drops the old tunnel. |
| `DELETE /admin/api/devices/{id}` | Access | Remove a buddy. |
| `POST /admin/api/devices/{id}/state` | Access | Switch a buddy off or on. Off drops its tunnel and its leases. |
| `GET /admin/api/devices/{id}/clients` | Access | Who called that buddy lately. |
| `POST /admin/api/devices/{id}/tools` | Access | The tools it exposes, fetched for the page so the token stays in the gateway. |
| `GET /admin/api/mail/temp` | Access | The temporary mail addresses: count, bytes, last received, and the limits. |
| `GET /admin/api/mail/temp/{id}/messages[/{n}[/raw\|/html\|/attachments/{i}]]` | Access | List an address's messages and read one (text, headers, raw, sandboxed HTML, attachments). |
| `DELETE /admin/api/mail/temp/{id}[/messages[/{n}]]` | Access | Delete a message, several (`ids`, `all`, `before`, `older_than`), or the whole address. |
| `GET /admin/api/anonymous` | Access | Anonymous buddies by reference. Their ids and codes are never shown. |
| `POST /admin/api/anonymous/{ref}/state` | Access | Switch one off or on. |
| `GET /admin/api/anonymous/{ref}/clients` | Access | Who called it lately. |
| `POST /admin/api/anonymous/{ref}/tools` | Access | The tools it exposes. |
| `DELETE /admin/api/anonymous/{ref}` | Access | Delete it. |
| `GET /admin/api/fleets` | Access | Every fleet, its members, and who holds the lease. |
| `POST /admin/api/fleets/{fleet}` | Access | Create a fleet. |
| `POST /admin/api/fleets/{fleet}/invite` | Access | Mint a one-use invite code. |
| `POST /admin/api/fleets/{fleet}/approve` | Access | Admit a waiting buddy (`role: "viewer"` admits it to read only; see docs/fleets.md). |
| `POST /admin/api/fleets/{fleet}/remove` | Access | Take a member out. |
| `POST /admin/api/fleets/{fleet}/buddy` | Access | Set the fleet's own token. |
| `POST /admin/api/fleets/{fleet}/meta` | Access | Rename a fleet, pause it, or set its lease (`leaseMs`, 30 s to 3 min, or `null`). |
| `GET /admin/api/fleets/{fleet}/audit?tail=100` | Access | The newest entries of the fleet's audit log (or `after`/`limit`). |
| `GET /admin/api/audit-archive/{fleet}[?file=name]` | Access | The audit files a deleted (or trimmed) fleet's object copied to the bucket. |
| `DELETE /admin/api/fleets/{fleet}` | Access | Delete a fleet. Its spaces are left alone. |
| `GET /admin/api/usage` | Access | What the month has cost so far. |
| `POST /admin/api/fleet-sweep[?dry=1]` | Access | Run the daily bucket sweep now (see docs/fleets.md, "What is left in the bucket"); `dry=1` only counts. |
| `GET, POST, DELETE /admin/api/blocked` | Access | Block or unblock an address. |

## Security

**Every call is proved.** A buddy is an id and a token. The gateway checks both before it moves anything, on the tunnel and again on every call. A wrong pair gets a plain refusal, and an unknown id gets the same refusal, so nobody can tell a real buddy from a made-up one. A buddy that is switched off loses its tunnel at once, and a rotated token stops working at the next call. An address the operator blocks reaches nothing but the operator page.

**The gateway keeps a fingerprint, not the token.** For every buddy and every fleet it stores only a fingerprint of the token, keyed with `TOKEN_PEPPER`, a secret held apart from that storage. A copy of what the gateway stores gives nobody a token that works. The operator page shows a token once, when it is made, and after that only a short fingerprint to tell tokens apart; a lost token is replaced, not looked up. Tokens given as deploy secrets (`DEVICE_TOKENS`, `VIRTUAL_DEVICE_TOKENS`, `DEVICE_TOKEN`) stay in Cloudflare's secret store, where every secret of the gateway lives.

**One tunnel, one buddy.** Each buddy has a place of its own. A tunnel can answer only the calls made to its own id, so a call can never land on the wrong machine.

**The gateway carries what it cannot read.** File contents are bytes it never inspects, and `prime files upload --e2ee` seals both the stream and its metadata on the client so the gateway stores only ciphertext. A fleet's snapshots are sealed for the members' keys, so the gateway stores ciphertext it cannot open. Mail sealed to a device's mail key is ciphertext in the mailbox (the SMTP gateway still sees it at delivery and send). It keeps no request log.

**The operator page has two gates.** Cloudflare Access proves who the person is. The gateway then verifies that assertion itself, so removing or breaking the Access application closes the page instead of exposing it. Listing the online buddies uses a token instead, and when no admin token is set that endpoint does not exist at all.

**Anonymous buddies are kept small.** A stranger can ask for a buddy and get a short code. That buddy is rate-limited harder, cannot store files, and locks for ten minutes after twenty wrong codes. A fleet invite is single use, short lived and stored as a hash, and nothing joins a fleet unnoticed: the operator admits each buddy by hand.

**Mail is a mailbox, not a relay.** A message is stored or refused with a permanent error; the gateway never forwards it, answers it or bounces it, so it cannot be used for backscatter. The recipient is read from the envelope only. A mailbox is an object of its own, and the alias it answers to comes from the registry lookup of the authenticated buddy, so one buddy cannot reach another's mail. A sent message always comes from the sender's own address, with no display name, so a request cannot pose as anyone else and the buddy's id never leaves the gateway. A removed buddy's address is retired for good and never handed to a new buddy that takes the same id. What the sender's mail server says about a message (SPF, DKIM, DMARC) is stored and shown, and the text of a message is untrusted: it is data, not instructions.

**A fleet call is proved once, at the door.** The gateway checks the caller against the fleet's own token, or against its own membership, then relays the call to the member that holds the lease. Which member that is comes from the fleet's lease, never from a string the caller sends, and no token is handed on.

## Limits

| What | Limit |
| --- | --- |
| One call | 300 s, then the gateway stops waiting |
| Body of one call | 1 MiB |
| Calls in flight per buddy | 100 |
| Silence on a tunnel | 90 s, then it is dropped |
| Event streams per buddy | 32 |
| Buddies on the gateway | 100, anonymous included |
| Calls from one address | 100 per minute |
| Calls to an anonymous buddy | 90 per minute per address |
| New anonymous buddies | 5 per address per hour |
| One file | 200 MiB |
| One file's life | 7 days |
| Files per buddy | 5, and 500 MiB together |
| A ticket download | 100 MiB, 10 minutes, 4 at a time |
| One message in | 5 MiB |
| A mailbox | 1000 messages and 64 MiB, then new mail is refused (552) |
| Mail in per mailbox | 120 an hour |
| Mail kept | 7 days, sent mail as metadata only |
| One message out | plain text, 128 KiB, 5 recipients |
| Mail out per buddy | 10 an hour, 30 a day, per recipient |
| Mail out, all buddies | 100 a day |
| Members in a fleet | 32 |
| An invite | 10 minutes, one use |

The rate limit counts in memory, so two copies of the gateway can each let a burst through. A Cloudflare rule on the address is the hard ceiling. A month's fleet budget is another ceiling: when it is spent, fleet calls answer 402 until it is raised or the month turns over.

## Three ways to run it

### A teammate needs the tools, not the laptop

Register the buddy in the operator page and give it a token. Hand over the token, not a login. When the work is done, change the token in the same place; the old one stops at the next call and the tunnel that used it is dropped.

```bash
prime devices connect my-laptop --token t        # keep the id and token on their machine
prime tools call my-laptop.bash '{"command":"git status"}'
```

### A build that runs for minutes

Start a buddy on the build machine, then let CI make one call. The answer waits while the build runs. Nothing is polled and nothing is queued. A call may run for five minutes by default; raise `TIMEOUT_MS` when the build needs longer.

```bash
curl -sS -X POST "https://YOUR-GATEWAY/device/build-box" \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "X-Device-Token: $DEVICE_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bash","arguments":{"command":"make -j8"}}}'
```

### A file that lives for a week

Files are for the handoff that is not worth a bucket of its own: a report, a log, a screenshot. Upload it, share the link, let it expire.

```bash
prime files upload report.pdf                    # a link that lasts a week
prime files list                                 # what is left, and when it goes
```

## Configuration

Set the secrets once and change the rest only when a machine or a call needs more room. Every default below is chosen to be safe.

```bash
npx wrangler secret put TOKEN_PEPPER       # required, first: 32+ random characters
npx wrangler secret put GATEWAY_TOKEN      # who may call the gateway
npx wrangler secret put DEVICE_TOKENS      # JSON map of buddy id to token
npx wrangler secret put ADMIN_TOKEN        # who may list the online buddies
npx wrangler secret put FLEET_OPERATOR_TOKEN   # who may run fleets from the command line (optional)
npx wrangler deploy                        # publish the gateway
```

### Identity and access

| Variable | Default | What it does |
| --- | --- | --- |
| `TOKEN_PEPPER` | unset | Required. The secret the gateway keys every token fingerprint with: at least 32 random characters. Without it no buddy is let in. Changing it ends every buddy and fleet token. |
| `GATEWAY_TOKEN` | unset | The token a client presents. When unset, the gateway is open. |
| `DEVICE_TOKENS` | unset | JSON map of buddy id to token. Preferred over one shared token. |
| `DEVICE_TOKEN` | unset | One token for every buddy, used when there is no map. |
| `ADMIN_TOKEN` | `GATEWAY_TOKEN` | Who may list the online buddies. With neither token set, that endpoint does not exist. |
| `FLEET_OPERATOR_TOKEN` | unset | Who runs fleets as the operator from the command line: create, invite, approve, remove, delete, list. A secret of its own, and not the gateway token (every client holds that one; the same value is refused). Unset, no token runs fleets: the admin page (behind Access) and a fleet's owner device still do. |
| `FLEET_OPERATOR_EMAILS` | unset | Comma-separated Access emails that may operate: on the admin page and as an operator command (`cf-access-token`, the assertion `cloudflared access token` prints, which names who ran what). Unset, any identity Access admits may; a service token is named by its service in the record (`access:service:<name>`), and is refused whenever emails are listed. |
| `FLEET_OPERATOR_SSO_ONLY` | off | `1`: `FLEET_OPERATOR_TOKEN` is no longer accepted; an operator signs in with Access. |
| `ACCESS_TEAM_DOMAIN` | unset | The Access team whose assertion the gateway verifies. |
| `ACCESS_AUD` | unset | The Access application's tag. |
| `ADMIN_ACCESS` | `enforce` | `enforce`, `warn` or `off` for the Access check. |
| `VIRTUAL_DEVICE_IDS` | unset | Comma-separated ids the gateway answers itself, with no tunnel. |
| `VIRTUAL_DEVICE_TOKENS` | unset | JSON map of token for those ids. |

### The tunnel

| Variable | Default | What it does |
| --- | --- | --- |
| `TIMEOUT_MS` | `300000` | How long one call may run. |
| `MAX_BODY_BYTES` | `1048576` | The body cap for one call. A larger body is refused before it is read. |
| `MAX_PENDING_PER_DEVICE` | `100` | Calls in flight to one buddy. Over it, the gateway answers busy. |
| `KEEPALIVE_TIMEOUT_MS` | `90000` | Drop a tunnel after this much silence. |
| `PING_INTERVAL_MS`, `PING_MAX_MISSES` | `30000`, `2` | How often the gateway pings a buddy, and how many misses it allows. |
| `TUNNEL_REPLACE_GRACE_MS` | `5000` | An authenticated reconnect may take over a tunnel quiet for this long. |
| `IDLE_TIMEOUT_MS` | `120000` | How long a quiet tunnel may sit idle. |
| `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX` | `60000`, `100` | The in-memory limiter: calls per address per window. |
| `ALLOWED_ORIGINS` | unset | A comma-separated whitelist of browser origins for the tunnel. |
| `SSE_IDLE_TIMEOUT_MS` | `120000` | Close an event stream after this much quiet. |
| `MAX_SSE_SESSIONS` | `32` | Concurrent event streams per buddy. Over it, the gateway answers busy. |
| `ONLINE_TTL_MS`, `REGISTRY_REFRESH_MS` | `150000`, `30000` | How long a buddy counts as online, and how often it refreshes that. |

### Anonymous buddies

| Variable | Default | What it does |
| --- | --- | --- |
| `MAX_DEVICES` | `100` | Buddies the gateway holds, anonymous included. Ids the gateway answers itself do not count. |
| `ANON_DEVICES` | on | `off` turns anonymous registration off. |
| `ANON_RATE_LIMIT_MAX` | `30` | Calls per address per window for one anonymous buddy (this deployment runs 90, set in `wrangler.toml`). |
| `ANON_CREATE_MAX`, `ANON_CREATE_WINDOW_MS` | `5`, one hour | New anonymous buddies per address. |
| `ANON_UNUSED_TTL_MS` | one hour | Delete an anonymous buddy that never connects within this time. |
| `ANON_IDLE_TTL_MS` | 7 days | Delete an anonymous buddy that has been offline this long. |
| `ANON_AUTH_MAX_FAILURES`, `ANON_AUTH_LOCK_MS` | `20`, 10 minutes | Wrong codes from one address (its /64 for IPv6) before that address is locked out of an anonymous buddy, and for how long. |
| `ANON_LEGACY_MAX_FAILURES` | `200` | Wrong codes from all addresses together, in the lock window, before a buddy that still has a six-character code is locked for everyone. A 25-character code has none. |

### Mail

`MAIL_DOMAIN` is a secret and not a variable: a variable is reset by a deploy that does not name it, and deleting the secret is the off switch. The other settings are variables; `0` turns off a rate counter, and a size, count or retention of `0` means the default.

| Variable | Default | What it does |
| --- | --- | --- |
| `MAIL_DOMAIN` (secret) | unset | The zone apex mail arrives at. Unset: the mail API answers 503 and every inbound message is refused. |
| `MAIL_ALIAS_KEY` (secret, optional) | derived from `TOKEN_PEPPER` | Keys the derivation of addresses. Set it only to keep addresses stable across a change of pepper. |
| `MAIL_SEND` | `on` | Anything but `on` stops sending; reading and receiving go on. |
| `MAIL_SEND_PER_HOUR`, `MAIL_SEND_PER_DAY` | `10`, `30` | Recipients one buddy may send to. |
| `MAIL_SEND_GLOBAL_PER_DAY` | `100` | Recipients all buddies together may send to in a UTC day. |
| `MAIL_SEND_MAX_RECIPIENTS`, `MAIL_SEND_MAX_BODY_BYTES` | `5`, 131072 | Recipients (to and cc) and text bytes in one message. |
| `MAIL_MAX_MESSAGE_BYTES` | 5 MiB | The largest inbound message (Cloudflare's own cap is 25 MiB). |
| `MAIL_MAX_BOX_BYTES`, `MAIL_MAX_BOX_MESSAGES` | 64 MiB, `1000` | What one mailbox holds of received mail; beyond it new mail is refused with a permanent 552. |
| `MAIL_IN_PER_HOUR` | `120` | Messages one mailbox takes in an hour. |
| `MAIL_RETENTION_DAYS` | `7` | How long mail is kept: at most 7 (a larger value is read as 7, since the bucket's lifecycle expires objects after 8 days). May be fractional (a test shrinks it). |
| `MAIL_VIEW_MAX_TEXT` | 262144 | The most text a view returns; beyond it `truncated` is true. |
| `MAIL_TEMP` | `on` | Anything but `on` refuses `tmp.`/`temp.` mail as "no such mailbox". |
| `MAIL_TEMP_MAX_ADDRESSES` | `200` | Live temporary addresses; at the cap a new name pushes out the one longest without mail. |
| `MAIL_TEMP_EVICT_PER_HOUR` | `60` | How many may be pushed out an hour; past it a new name is refused (550 5.4.5). `0` = no limit. |
| `MAIL_TEMP_MAX_MESSAGE_BYTES` | 2 MiB | One temporary message (never above `MAIL_MAX_MESSAGE_BYTES`). |
| `MAIL_TEMP_MAX_BOX_BYTES`, `MAIL_TEMP_MAX_BOX_MESSAGES` | 16 MiB, `100` | What one temporary address holds. |
| `MAIL_TEMP_IN_PER_HOUR` | `30` | Messages one temporary address takes in an hour (`0` = no limit). |

### Files and fleets

| Variable | Default | What it does |
| --- | --- | --- |
| `FILES_MAX_UPLOAD_BYTES` | 200 MiB | The size cap for one file. |
| `FILES_MAX_EXPIRY_MS` | 7 days | The longest life a file may be given. |
| `FILES_MAX_PER_DEVICE` | `5` | Live files one buddy may hold. |
| `FILES_MAX_TOTAL_BYTES` | 500 MiB | Bytes one buddy may store, expired files included until they are reaped. |
| `R2_BUDGET_USD_MONTH` | `5` | The monthly ceiling on file storage spend. An upload that would pass it answers 507. |
| `R2_FREE_STORAGE_GB` | `10` | The free storage the budget assumes before it charges for any bytes. |
| `FLEET_MONTHLY_BUDGET_USD` | `20` | The monthly ceiling on running fleets, counted as the whole bill (plan, requests, busy time, storage rows, R2 operations and stored bytes). Past it, fleet calls answer 402. |
| `FLEET_LEASE_MS` | `45000` | The lease of a fleet whose operator has set none: how long a place in a fleet lasts without a renewal, held between 30 s and 3 min. A longer lease is cheaper and fails over more slowly (see docs/fleets.md). |
| `FLEET_AUDIT_RELAY` | on | `0` leaves relayed calls out of a fleet's audit log (a row each); everything else is still written. |
| `FLEET_AUDIT_KEEP`, `FLEET_AUDIT_BATCH`, `FLEET_AUDIT_ARCHIVE_DELAY_MS` | unset | Test seams of the audit log: smaller sizes (4 and 2 entries at the least; a larger value is not used) and a delay on the copy to the bucket, for the smoke that makes a decision during a trim. Leave unset. |
| `FLEET_LEASE_MIN_MS` | `30000` | Lowers the 30 s floor, to 1000 at the least, for a test that must see a lease run out in seconds. Leave it unset. |
| `FLEET_SIGNED_INVITES` | off | `on` lets the owner sign invites as entries of a signed roster and a joiner claim them in one step. Only these two are behind it: a held invite, its claim, and an `uninvite` always work. Turn it on once every device runs a build that reads them (a member that does not say `invite1` in its caps keeps an invite from being made). |
| `FLEET_INVITE_RATE_MAX`, `FLEET_UNKNOWN_RATE_MAX` | `30`, `60` | Code checks, and requests naming a device the gateway does not know, per client address per minute; beyond them, 429 with `Retry-After`. `0` turns one off. The `[[ratelimits]]` bindings in `wrangler.toml` keep the same two limits across a location. |
| `FLEET_BODY_MAX_BYTES` | `65536` | The largest body a fleet route forwards (4 KB for a code check); beyond it, 413. |
