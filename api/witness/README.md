# prime-witness

A small second Worker that holds the newest signed checkpoint of each fleet member, outside the gateway, so a
member can notice when the gateway shows it an older history than another member saw. It keeps no secret and has
no login. Deploy it apart from the gateway: `cd api && wrangler deploy -c witness/wrangler.toml`. Tests: `bun test witness/test`.

**Deploying:** pass `OWNER_KEYS` at the deploy (`wrangler deploy -c witness/wrangler.toml --var OWNER_KEYS:<owner key>`; the
key `prime fleets roster init` generates, which is public), and put the one secret, `WITNESS_ADMIN_TOKEN`
(`wrangler secret put WITNESS_ADMIN_TOKEN -c witness/wrangler.toml`; 32 random bytes, base64url, kept off the gateway).
A deploy without `--var` resets `OWNER_KEYS` to empty; it never touches the secret.

**Who may have a fleet here.** An owner (the genesis entry's `extra`) is allowed when it is in one of three places:
1. **`OWNER_KEYS`**, a static list. Empty means none, and `"*"` is not special: it opens nothing.
2. **The owners table**, which the admin fills at run time (below). A fleet of a registered owner needs no redeploy.
3. **The unlisted quota**, off by default: `UNLISTED_MAX_FLEETS` (0 = off; 50 is the documented setting) fleets for owners
   nobody listed, each address (one /64) creating `UNLISTED_CREATES_PER_HOUR` (2) an hour. It has its own counters, so
   it never crowds out a listed owner: `MAX_FLEETS` (1000) and `FLEET_CREATES_PER_HOUR` (10 per address) count the
   other two only.

Each fleet's object records how its owner was let in (`static`, `registry` or `unlisted`) and every check, the first
post, reads, later posts and the daily alarm, uses the same three places:
- reads and posts of a `registry` or `unlisted` fleet do not ask again; of a `static` fleet whose owner has left `OWNER_KEYS`
  they ask the owners table, and refuse (404 or 403) only on a plain "not registered";
- the daily alarm asks the owners table about `static` and `registry` fleets and deletes a fleet only on an explicit "not
  registered". **A registry that errors, times out or answers oddly never deletes anything**; the check repeats next day.
  A registry that does not answer a read or a post that needs it gives 503 (`retry-after: 30`), never 404 or 403;
- `unlisted` fleets follow only the yearly idle rule: turning the quota off does not remove the ones already held.
- The registry decides how a new fleet is let in and the Worker hands that to the fleet's object, so the two records agree.
- Invites and owner proofs are verified under the genesis owner key (form 1 is too), so a claim made after an owner-rotate
  cannot be witnessed.

**`POST /owners`** `{"owner": <base64url key>, "label": <text, at most 100>}` and **`DELETE /owners/<owner>?confirm=1`**
take `authorization: Bearer <WITNESS_ADMIN_TOKEN>` (compared in constant time; 401 for a missing or wrong token, and for
every token while no secret is set). `POST` is idempotent: `{ok, owner, created}`. `DELETE` **means that owner's `registry`
fleets are deleted at their next daily alarm** (as removing a key from `OWNER_KEYS` does). Without `?confirm=1` it changes
nothing and answers 400 with `fleets`, how many would go; with it, `{ok, removed, fleets}`. An owner that is also in
`OWNER_KEYS` keeps its fleets. At most 1000 owners.

## Exact forms (the contract for the roster and the client)

Everything below is hashed or signed over **`JSON.stringify` of the value as a parsed JavaScript array**, so every
party must re-serialise the array itself, never hash stored or pretty-printed text.

- A roster entry is a 13-element array `["prime-roster-v1", fleet, incarnation, n, prevHash, at, op, device, xpub, spub, role, seqAt, extra]`.
  Every element is a string of at most 256 characters, a safe integer, or `null`; nothing else (no objects, no floats).
  `fleet` and `incarnation` are `[A-Za-z0-9._~:+=/-]{1,128}`. Signatures are Ed25519 over `utf8(JSON.stringify(entry))`.
- **Public keys are base64url (no padding) of the raw 32 bytes**, not SPKI and not PEM: the genesis entry's `extra`, and
  every entry's `spub` (index 9). Signatures are base64url of the raw 64 bytes.
- **`fleetKey` = base64url(sha256(utf8(JSON.stringify(genesis entry))))**: the entry alone, without its signature (unlike
  `prevHash`, which covers entry and signature). 43 characters. Only someone who holds the genesis can name a fleet.
- The genesis entry has `n` = 0, `op` = `"genesis"`, and the owner's public key in `extra`.
- The witness reads only `fleet` (1), `incarnation` (2), `n` (3), `op` (6), `device` (7), `spub` (9), `extra` (12) of an entry.
  `device` is a token (`[A-Za-z0-9._~:+=/-]{1,128}`) on every `add`, `rotate`, `rotate-self` and `remove` entry that is used as proof.

## Wire

**`POST /w/<fleetKey>`**, at most 4 KiB:

```
{ "cp":    ["prime-cp-v1", fleetKey, fleet, incarnation, seq, manifestHash, rosterN|null, ts],
  "sig":   base64url Ed25519 signature by spub over utf8(JSON.stringify(cp)),
  "spub":  base64url raw 32-byte Ed25519 key of the member,
  "proof": optional, see below }
```

`manifestHash` is a token as above; `seq` and `rosterN` are non-negative integers; `ts` is milliseconds, at most 10 minutes
ahead of the witness. `fleetKey` inside `cp` must equal the one in the URL, so a checkpoint cannot be replayed into another
fleet; `fleet` and `incarnation` must equal the genesis entry's.

**Proof** of membership, one of three forms:
1. `{genesis, entry, sig}`: `entry` is a roster entry (`op` `add` or `rotate`) that names the signer as its `spub` and a
   `device`, signed by the genesis owner; `genesis` is the genesis entry (the witness checks its hash against the
   fleetKey, so the poster cannot choose the owner).
2. `{entry, sig, by}`: a `rotate-self` entry signed by `by`, the key that holds the device's slot here.
3. `{genesis, invite: {entry, sig}, entry, sig}`: a member admitted by a claim. `invite.entry` is a roster `invite` entry of
   this fleet signed by the genesis owner (`invite.sig`), with `role` `member` or `viewer` and the invite key as its `spub`.
   `entry` is a roster `claim` of this fleet with the same `role`, a later `n`, a `device` and a key exchange key, the
   signer's key as `spub` (which must differ from the invite key), and `extra` = `c1:<invite key>:<pop>`; `sig` is the invite
   key's signature over `entry`, and `pop` is the signer's own signature over
   `["prime-claim-pop-v1", fleet, incarnation, <invite key>, device, xpub, spub, role, null]`. Held forms
   (`prime-invite-held-v1`, `prime-claim-held-v1`) are not roster entries and are refused with 400. Expiry, single use in the
   chain and the monotonic rule are not judged here (members judge them).

A proven member sends its proof once (and again when its key changes) and omits it after. The first checkpoint of a fleet must
carry an owner proof (form 1), and the genesis owner must be let in as above; a claim cannot make a fleet.

**`POST /w/<fleetKey>/remove`**, `{genesis, entry, sig}` with a `remove` entry the owner signed (it is public in the
roster chain, so anyone may post it): frees the device's slot and retires its key.

**`POST /owners`, `DELETE /owners/<owner>?confirm=1`**: see "Who may have a fleet here".

**`GET /w/<fleetKey>`** → `{v: 2, now, checkpoints: [{cp, sig, spub, tier, at}]}`, newest post first; 404 for a fleet the witness
does not hold. `tier` is `proven`, `unproven` or `retired`. **`GET /status`** → `{fleets, max, unlisted, unlistedMax, owners, refused, lastRefusedAt}` (`fleets` counts listed and registered
owners' fleets against `max`; `unlisted` the quota's);
`refused` > 0 means the witness is turning fleets away (alert on it).

Answers: 400 malformed or not for this fleet (with `"reason": "proof-required"` when the fleet is not held and the post carried no
owner proof: **resend the checkpoint with the proof**, which happens when the fleet was deleted after a year idle, and is what
a client must do on that 400), 401 a signature does not verify, 403 owner not allowed (not in `OWNER_KEYS`, not registered, no unlisted quota; also for a held fleet whose owner no longer is), 401 also for `/owners` without the token, 409 the key was
replaced or removed, or a later roster entry for its device was seen, or a rotation vouched for by a key without the slot,
413 body too big, 429 rate limit or creation quota (`retry-after`), 503 the limiter is down and a new fleet cannot be made now
or the owner registry did not answer (`retry-after`), 507 a tier or the witness is full (or the device limit, for a claim).

## What it keeps

- **A claim only creates a slot.** A form-3 proof for a device that has a live record is 409
  `this device has a slot; a claim only makes one`: it never displaces, retires or supersedes a key, whatever `n` it claims.
  A device the owner **removed** may be invited back: the claim creates a slot over the removed record only when the
  **invite's** `n` (the owner's, signed) is greater than the `n` of the remove (kept in the record); an invite from before the
  remove is 409. The claim's own `n` is never used, because whoever holds the invite key chooses it. The remove's `n` stays
  the floor for owner entries.
  Each invite key makes one slot here, ever (a second use is 409), and a key the owner replaced or removed makes none.
  The device record remembers `kind` (`owner`, `claim` or `rotate`) and `ownerN`, the highest `n` of an **owner-signed**
  entry (add, rotate, remove) seen for it, which is null for a record only a claim made. An owner-signed proof takes a claim
  record's slot (retiring the claimer's key) when `n > ownerN` or `ownerN` is null, so it beats a squatter whatever `n`
  the claim chose; a claim's own `n` orders nothing, and a member's rotate-self leaves a claim record a claim. An old public
  `add` cannot take a slot back from a newer owner entry. The same holds for `/remove`.
- A claim record has no owner-signed n, so any owner-signed add/rotate for that device id beats it, including an old public
  one with the old tenure's key. That needs the same device id to have been in the fleet before with its `remove` never posted
  here: post every `remove` to `/remove` when it is signed.
- **A squatted slot** (someone with this joiner's code posts its claim first, so the joiner gets the 409) is repaired by the
  owner signing a `rotate` with unchanged keys, which is a form-1 proof.
- **Slots are per device.** The roster's owner-signed entries name a `device` and a key. Up to 64 live devices per fleet
  hold a **proven** slot for their current key; a later `add`/`rotate`/`rotate-self` for the same device takes that device's slot
  (the older key keeps its newest checkpoint as `retired` history for 30 days, and never posts again, not even as unproven, unless the owner adds it back with a later entry; up to 1024 such keys are remembered), so key changes never use up
  slots; an owner-signed `remove` frees one. The `n` of the entry orders them: an entry for a device with a lower `n` than one
  already seen is refused, so replaying an old entry from the public chain undoes nothing.
- **Unproven** signers (no proof): up to 8, a separate quota, dropped after 30 days without anything new. Proven signers are
  never displaced by them, and a full tier answers 507; nobody is evicted to make room. Treat a 507 as an alert.
- Rows are (signer, manifest hash): the highest seq seen for each. A signer keeps its latest 32 rows (8 unproven) and a tier
  512 (32), so one busy signer cannot push another's history out; every signer's newest checkpoint always stays. Two signed
  checkpoints for one seq with different hashes stay visible as a fork for as long as that history lasts: 32 posts of the
  signers involved. At one post per 10 s, that is about 5 minutes for a busy signer, so a client that reads once a minute sees it.
- A checkpoint older than its signer's newest (lower seq) is acknowledged with `stored:false` and ignored; an identical repost
  changes nothing.
- A fleet with nothing new for a year is deleted and forgotten (daily alarm). At most `MAX_FLEETS` fleets.

## What a client must do

- Judge staleness by the **signed `ts`** of a checkpoint, never by `at` and never by list order: neither is signed.
- Post on every new head seq that the member publishes or takes in, at most one post per 10 seconds per member (the latest
  supersedes the skipped ones); a sample every 5 minutes can miss two members' equal-seq pair, an every-seq post cannot.
- Read at most once a minute and on each head change. The per-address limit is 60 a minute, shared by everyone behind one
  address, and counted per /64 for IPv6.
- Verify every returned `sig`, and judge the `spub` against its own roster chain: the witness checks signatures and the owner's
  proof, not the chain's whole history. **Ignore a checkpoint signed by a key that the verified chain has removed, when its
  `seq` is above the `seqAt` of the `remove` entry**; the witness cannot tell that a removed key's later checkpoints are not
  genuine unless someone posts the `remove` to `/remove`. Posting it there is the operator CLI's job when it signs the remove.
- Unreachable witness means "unwitnessed" and never blocks. A 507 or 429 on creation is not "unwitnessed": report it.

## Limits and known limitations

- 60 requests a minute per address (the `LIMITER` binding, plus a bounded per-isolate counter). If the binding itself fails,
  reads and posts to fleets the witness already holds continue; creating a fleet is refused with 503 until it recovers.
- A fleet the witness holds is remembered by each isolate for 5 minutes, so a request for it skips the registry.
- **Owner key rotation is not followed.** Proofs are checked against the genesis owner only. After an `owner-rotate`, members
  the new owner adds can post only as unproven (8 slots), which a party that can name the fleet may fill; re-init (a new
  genesis, a new fleetKey) is the route. Accepting an owner-rotate chain inside `proof` can be added later without breaking the
  wire.
- A `remove` the witness has not been sent is invisible to it: the removed key keeps its device's slot until a later entry for
  the device or a posted `remove` replaces it.
