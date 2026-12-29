# End-to-end encryption (E2EE)

This page describes the mechanisms behind Prime's E2EE tiers: what is encrypted,
which key each side holds, the wire formats, and the boundaries the gateway can
still see. The short version is:

- **Hosted OAuth connectors:** the gateway handles the OAuth token and plaintext
  MCP calls; the device verifies the forwarded ES256 access token itself.
- **Local ZeroTrust tier:** clients seal MCP requests with HPKE and sign them
  with their Ed25519 caller key; the gateway relays opaque envelopes and the
  device seals and signs the reply.
- **Client-held storage:** files are encrypted on the client, mailbox content
  can be sealed to a key held by the device, and push already carries sealed
  documents and answers.

Legacy unsigned/signed plaintext MCP calls, device tokens, `?token=`,
`X-Device-Token`, gateway tokens and `GATEWAY_TOKEN` continue to work. None of
these mechanisms protects a machine that is already compromised; they protect
data in transit and at rest from the gateway.

## Device identity and trust

Every device publishes a signed identity bundle from its register frame, served
at `GET /device/{deviceId}/identity`:

```json
{"v":1,"deviceId":"laptop","ed25519":"<32-byte b64url>","x25519":"<32-byte b64url>","sig":"<64-byte b64url>"}
```

- `ed25519` is the device reply key (the same key that signs normal signed
  replies). It is what a client pins, using the existing device-pins file or
  `--expect-key` on connect.
- `x25519` is the device encryption key. It is stored locally as
  `device-x25519.pem` under the caller state directory and is signed together
  with `ed25519`.
- The signature covers
  `prime-device-identity-v1\n<deviceId>\n<ed25519>\n<x25519>`.
- A client fetches and verifies the bundle before encrypting. The pinned
  Ed25519 key prevents a gateway from substituting its own X25519 key.
- Caller keys are the existing machine caller Ed25519 keys. Devices allow them
  through the callers file (`prime devices allow-caller`), fleet rosters, or the
  hosted tool policy. Replay nonces and the clock-skew window are checked by
  the device with the same rules as plaintext signed calls.

## Local MCP E2EE envelope

Clients (for example `prime serve --e2ee` and `prime tools call --e2ee`) send
`content-type: application/vnd.prime.e2ee+json`. The request body is one opaque
JSON envelope:

```json
{"v":1,"kind":"req","deviceId":"laptop","clientKeyId":"<caller key id>","epk":"<32-byte b64url>","enc":"<HPKE enc>","ct":"<ciphertext+tag>","nonce":"<b64url>","ts":1767000000000}
```

- HPKE is RFC 9180 base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and
  AES-256-GCM (`0x0020` / `0x0001` / `0x0002`).
- The plaintext is the original JSON-RPC request bytes.
- `info = utf8("prime-e2ee-v1\nreq\n<deviceId>\n<clientKeyId>\n<nonce>\n<ts>")`.
- Request AAD uses the same fields with an empty trailing text
  (`sha256("")`), because the envelope text does not exist until after
  sealing; the response AAD binds `sha256(request envelope text)`.
- The outer envelope bytes are signed with the caller Ed25519 key in
  `x-prime-call-sig`; the signature target is `device:<id>` for a device call,
  or `fleet:<fleet>@<member>` for a fleet call. The gateway relays the exact
  bytes and the header seen, and never sees the inner JSON-RPC.

On acceptance the device executes the decrypted request and returns a sealed
reply envelope:

```json
{"v":1,"kind":"res","enc":"<32-byte b64url>","ct":"<ciphertext+tag>"}
```

- The response HPKE `info` uses the same fields with `res`; the response AAD
  binds the request envelope text itself (`sha256(request envelope text)`).
- The reply text is the exact sealed envelope JSON returned as `responseText`.
  The device signs it with its pinned Ed25519 reply key and returns
  `x-prime-reply-sig` (SSE carries the same signature as the
  `x-prime-reply-sig:` field of the message event). The client verifies the
  signature before opening the envelope.
- A device refusal that happens before the envelope is accepted (unknown caller,
  replay, invalid body) is a signed or unsigned JSON-RPC refusal with the
  existing `-32001` caller-refused shape; a gateway cannot forge an accepted
  sealed answer.
- Fleet calls: the client signs for `fleet:<fleet>@<member>`, seals to the
  primary member's X25519 identity from `/device/<member>/identity`, and checks
  the reply against that member's Ed25519 identity. The gateway relays the same
  opaque envelope through the fleet route.

Transports and limits:

- `POST /device/{deviceId}` and the old `/mcp/{deviceId}` accept the envelope
  directly.
- Legacy SSE transport: `GET /sse/{deviceId}` (or `/device/sse/...`) opens the
  stream; the `POST /messages/{deviceId}?session=...` leg accepts
  `application/vnd.prime.e2ee+json`. The device's sealed `responseText` is
  pushed as the `message` event data, with `x-prime-reply-sig` in the event's
  field line. The early `endpoint` event is unchanged.
- E2EE bodies use `E2EE_MAX_BODY_BYTES` (default 8 MiB), separate from legacy
  `MAX_BODY_BYTES` (default 1 MiB). The gateway never parses an E2EE body.
- Invalid or unsigned envelopes fail closed at the device; plaintext legacy
  bodies still use the existing JSON parser and body cap.

## Device push E2EE

Device push already has its own sealed protocol (`prime devices push`, see
[docs/devices-push.md](devices-push.md)):

- Push documents (plan/manifest) are sealed to the device's push X25519 key; file
  chunks are encrypted per chunk and named by keyed hashes.
- Push answers are sealed to a per-push `epk` and signed by the device reply
  key.
- Fleet push uses sealed packs for the roster's member keys.
- When called through `prime serve --e2ee`, the outer `prime.push` call itself
  is also wrapped in the MCP E2EE envelope, hiding operation names and sizes
  from the gateway as well. `prime devices push` keeps the sealed-payload
  protocol for compatibility with older devices.

## Files E2EE

`prime files upload --e2ee` is client-side encryption; the gateway stores only
ciphertext and an opaque metadata envelope.

- Local key: a 32-byte key stored in `file-e2ee.key` beside the config (0600).
  `--e2ee-key-file <path>` or `PRIME_FILE_E2EE_KEY=<path>` selects another
  key file. Backup/copy it to decrypt on another machine.
- Content key and metadata key are domain-separated with HMAC-SHA256:
  `HMAC(key, "prime-file-content-v1")` and `HMAC(key, "prime-file-meta-v1")`.
- Stream format:
  - header: `utf8("prime-file-e2ee-v1\n")` followed by an 8-byte big-endian
    plaintext length;
  - chunks: 1 MiB plaintext chunks (last chunk may be shorter), each frame is
    12-byte random nonce followed by AES-256-GCM ciphertext+tag;
  - per-chunk AAD:
    `utf8("prime-file-e2ee-v1\n<chunk index>\n<total plaintext length>")`
    (the last field is the whole file's length, not that chunk's).
- Metadata envelope (base64url JSON, sent in
  `X-Prime-File-E2EE-Meta`): AES-256-GCM over
  `{"name", "content_type", "size"}` with AAD
  `utf8("prime-file-meta-v1\n<deviceId>")`.
- Upload headers: `X-Prime-File-E2EE: 1` plus the metadata envelope; the stored
  name is synthetic (`encrypted-<random>`), stored content type is
  `application/vnd.prime.e2ee`. The API record and list return `e2ee: true` and
  the opaque `e2ee_meta`; downloads return both headers.
- CLI listing and downloading decrypt metadata locally; missing/wrong key fails
  closed. `--resume` works at 1 MiB chunk boundaries (ciphertext offset is
  computed from the plaintext offset).
- Legacy files without `--e2ee` keep plaintext bytes and the old response shape.

## Mail E2EE

Mailboxes can register a client-held X25519 key; new incoming message bodies are
sealed to it before the gateway writes R2.

- Keyring: `mail-keys.json` beside the config (0600); `PRIME_MAIL_KEYS=<path>`
  selects another keyring file. Shape:
  `{"v":1,"current":"<b64url public key>","keys":{"<b64url public key>":"<b64url raw secret>"}}`.
  `prime mails e2ee enable` creates the first key and registers it; `rotate`
  adds a new current key and keeps old keys for existing messages; `disable`
  clears the gateway registration; `status` shows both sides.
- API: `GET/POST/DELETE /api/mail/e2ee` (registered device Basic/header auth)
  registers or clears the current public key. `/api/mail` includes `e2ee:
  {enabled, key_id}` when enabled.
- Envelope stored in R2 (JSON):
  `{"v":1,"kind":"mail-e2ee","keyId":"<b64url public key>","epk":"<32-byte b64url>","ct":"<ciphertext+tag>"}`.
  HPKE suite is the same RFC 9180 base mode (X25519/HKDF-SHA256/AES-256-GCM),
  with `info = aad = utf8("prime-mail-e2ee-v1\n<keyId>")`. The mailbox database
  marks the row with `e2ee = 1`; existing databases migrate with the `e2ee`
  column defaulting to 0.
- Listing metadata (sender, subject, tag, size, time, auth) stays readable to
  the gateway and works as before. For an encrypted message:
  - `GET /api/mail/messages/{id}/raw` returns the envelope with
    `content-type: application/vnd.prime.e2ee+json` and `x-prime-e2ee: 1`;
  - `?format=text` returns metadata with `e2ee: true` and empty text; the CLI
    fetches and decrypts the raw envelope, parses MIME locally, and renders
    `--text`, `--json`, `--raw`, `--headers` and `wait` as usual;
  - `?format=html` and attachments return `409 e2ee-message`; the `/mails` page
    shows an encrypted-message notice instead of content.
- Boundary: Email Routing delivers external mail to the gateway as plaintext, so
  the gateway sees the message at ingest and outbound mail is sent to external
  recipients in plaintext as before. Once stored with a mail key, the gateway
  has only the HPKE envelope and cannot open it again. Message metadata used for
  listing stays visible; `/mails` cannot decrypt encrypted messages. Legacy
  mailboxes with no registered key keep plaintext storage and identical API
  responses.

## Limits and non-goals

- Hosted OAuth connectors: the gateway necessarily sees plaintext MCP calls and
  the OAuth access token is forwarded inside the tunnel for the device to verify
  against the gateway JWKS (or a pinned public key); this is not the local
  ZeroTrust tier.
- Gateway metadata remains visible: device id, request size/timing, operation
  names for unencrypted push, file sizes/expiry and mail listing metadata.
- Files and mail protect content/name from disclosure, not availability or
  association: a malicious gateway can withhold objects, swap whole encrypted
  objects or their visible list metadata, and because the file format derives its
  content key from the local key (not from a server-assigned id), chunks from
  two files of the same size encrypted with the same local key can be spliced.
  Mail is sealed by the gateway after SMTP delivery, so a compromised ingest can
  retain plaintext. Ciphertext tampering and truncation within an object are
  rejected by the chunk AADs and AES-GCM/HPKE authentication.
- E2EE MCP currently covers unary device/fleet calls and the legacy SSE
  transport; it does not add a streaming protocol beyond SSE and does not wrap
  the sandbox download relay.
- Key material is local: keep the caller key, `file-e2ee.key` and
  `mail-keys.json` backed up and private. Losing a file or mail key makes the
  associated ciphertext unrecoverable; rotating mail keys keeps old keys in the
  keyring locally.
- True end-to-end encryption is impossible for ordinary email to/from external
  senders because SMTP endpoints must read the message; the mail layer protects
  stored mailbox content from the gateway after receipt.
