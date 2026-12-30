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
      array/string lengths/counts are capped explicitly.
- [ ] Any request-derived value used in SQL, headers, HTML, a URL, a file
      name or a Durable Object/R2 key is validated/encoded at that boundary.

## Network and resource limits

- [ ] Every outbound `fetch` has `AbortSignal.timeout(...)` (API) or a
      request-scoped `signal` (CLI); response bodies that may be large are read
      through a byte cap, not unbounded `.text()` / `.json()`.
- [ ] Public routes have a rate limit using `clientKey(request)` (which
      aggregates IPv6 to `/64`), not raw `clientIp(request)`. OAuth broker
      routes share `OAUTH_RATE_MAX`; DCR has its own limit.
- [ ] Maps/caches bounded by caller input have a size cap or expiry sweep.
- [ ] Long loops over Durable Objects/R2 or unbounded arrays are batched/capped,
      or run off the request path.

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

## E2EE boundaries

- [ ] Keep `docs/e2ee.md` trust boundaries current. E2EE code must not log or
  persist plaintext/ciphertext keys, must cap envelopes, and must verify
  device identity/signatures before use.
- [ ] Key files are mode `0600` (checked, not silently fixed), written
  atomically and refused if unreadable.
