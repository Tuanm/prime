# Security review checklist

The recurring findings in this repository fall into repeatable classes. Run
`bun scripts/check-security.ts` before pushing; CI runs it for API and CLI
changes, and `api/test/security-guard.test.ts` tests the scanner itself.

## Request handling

- [ ] Every public request body is read with `readBounded` / `readBoundedText`
      (or streams with an explicit byte cap and cancellation on refusal).
      Do not call `request.json()`, `.text()`, `.arrayBuffer()`, `.blob()` or
      `.formData()` in Worker route code. Durable Objects may rely only on the
      Worker having bounded the body first.
- [ ] Authentication/authorization runs before buffering or expensive work when
      possible; a large body cannot bypass the order and is cancelled on early
      refusal.
- [ ] JSON bodies are checked to be a plain object (not `null` or an array) and
      array/string lengths/counts are capped explicitly. Durable Objects use
      `readJsonObject` (`api/src/do-body.ts`) or an explicit plain-object check;
      never `request.json().catch(() => ({}))` (a literal `null` parses fine and
      later crashes the handler). JSON parsed from a stored file (snapshots,
      manifests) is also checked before dereferencing fields.
- [ ] Arrays and maps whose size a caller controls are bounded before any
      quadratic work (`includes`/`filter` in a loop); reject over-limit inputs or
      use a `Set` while capping.
- [ ] Any request-derived value used in SQL, headers, HTML, a URL, a file
      name or a Durable Object/R2 key is validated/encoded at that boundary.
      Header values built from names strip lone surrogates and fall back if
      `encodeURIComponent` still throws.

## Network and resource limits

- [ ] Every outbound `fetch` has `AbortSignal.timeout(...)` (API) or a
      request-scoped `signal` (CLI), and the timeout covers reading the response
      body (not only headers). Response bodies that may be large are read
      through a byte cap, not unbounded `.text()` / `.json()` / `.arrayBuffer()`.
      Self-update/download paths cap metadata and asset sizes.
- [ ] Public routes have a rate limit using `clientKey(request)` (which
      aggregates IPv6 to `/64`), not raw `clientIp(request)`. OAuth broker
      routes share `OAUTH_RATE_MAX`; DCR has its own limit; a rate limit is
      applied before expensive bearer/JWT/DO work.
- [ ] Dynamic client registration refuses at its cap instead of evicting
      existing clients. OAuth revocation lookups use a bounded short cache that
      is invalidated on revoke/rotate/disable/rename/delete.
- [ ] Maps/caches bounded by caller input have a size cap or expiry sweep.
      `RateLimiter` uses one overflow bucket when full instead of evicting live
      keys; stored per-device session rows are capped with their index.
- [ ] Disabled-device state fails closed on registry errors (a bounded stale
      answer may be reused, then requests are refused until a fresh answer).
- [ ] Long loops over Durable Objects/R2 or unbounded arrays are batched/capped,
      or run off the request path; network calls do not run inside
      `blockConcurrencyWhile` when they can be moved before/after the lock.
- [ ] CLI outbound network paths cap response sizes and bound line buffers for
      child-process protocols.

## Browser and CSRF

- [ ] Cookie-authenticated mutations check `Origin` / `Sec-Fetch-Site` and use
  `Content-Type: application/json` where JSON is expected (blocks form
  CSRF/login CSRF).
- [ ] HTML pages set `x-content-type-options: nosniff`, `referrer-policy` and
      frame protection (`x-frame-options: DENY` /
      `content-security-policy: frame-ancestors 'none'`); message HTML is
      served sandboxed with a CSP.
- [ ] All dynamic HTML/attribute output is escaped; JSON embedded in `<script>`
      escapes `<`, `>`, U+2028 and U+2029. Untrusted names never reach
      `innerHTML` without escaping.
- [ ] OAuth redirect URIs are exact-registered; only exact known connector
      hosts skip consent; no wildcard trusted suffixes. Redirect URIs reject
      fragments and userinfo.

## Credentials, tokens and revocation

- [ ] Tokens are stored as peppered verifiers, never plaintext; comparisons are
      constant-time. New/rotated credentials invalidate old tunnels, sessions
      and OAuth refresh/access tokens bound to that device.
- [ ] Disabling, deleting, renaming or rotating a device also revokes OAuth
      grants and clears cached device/disabled maps as applicable.
- [ ] New OAuth clients/tokens preserve PKCE S256, single-use codes/refresh
      tokens with client/redirect ownership checks, and caches are bounded.

## Local filesystem and local-network tools

- [ ] Host-side staging directories (`.prime-push`, `push/`, per-push dirs and
      `o/`/`s/`/`b/`) are re-validated with `lstat`/`realpath` and stay inside
      their root; new files use `O_EXCL`/`O_NOFOLLOW` where supported, and a
      symlink planted by a sandboxed space is refused rather than followed.
- [ ] Tools that make outbound requests to a user-supplied URL (vault broker,
      preview) reject private/link-local/metadata addresses (including
      IPv4-mapped IPv6 and DNS aliases), pin the validated resolved address for
      the actual connection, and stream-cap the response.
- [ ] `preview` (process spawn + public tunnel) is not in the hosted read-only
      allowlist; hosted OAuth clients need an explicit `hostedTools` opt-in.

## E2EE boundaries

- [ ] Keep `docs/e2ee.md` trust boundaries current. E2EE code must not log or
  persist plaintext/ciphertext keys, must cap envelopes, and must verify
  device identity/signatures before use.
- [ ] Key files are mode `0600` (checked, not silently fixed), written
  atomically and refused if unreadable.
