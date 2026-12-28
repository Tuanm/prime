# Push files to a device

`prime devices push` copies a file or a directory from this machine into a device's push root. For an exposed space that root is `/root/work`. For a host device it is the directory you pass to `code-mcp --push-root`.

Only the files are sent, encrypted. The gateway sees sizes and timing, never paths or contents (it does see each answer's status and error code; see [What the gateway can see](#what-the-gateway-can-see)).

> **Note.** Check `prime devices push --help` in your build; the flags here match its help text.

## Contents

- [Quick start](#quick-start)
- [Setup on machine A (the space's host)](#setup-on-machine-a-the-spaces-host)
- [Setup on machine B (the caller)](#setup-on-machine-b-the-caller)
- [`prime devices push`: every flag](#prime-devices-push-every-flag)
- [`<device>__push` in `prime serve`](#device__push-in-prime-serve)
- [`--delete`](#--delete)
- [Unfinished pushes and anomaly](#unfinished-pushes-and-anomaly)
- [Recover backups by hand](#recover-backups-by-hand)
- [Where this machine keeps its files](#where-this-machine-keeps-its-files)
- [Speed and rate limits](#speed-and-rate-limits)
- [`prime spaces upgrade`](#prime-spaces-upgrade)
- [Host devices and `--push-root`](#host-devices-and---push-root)
- [What the gateway can see](#what-the-gateway-can-see)
- [Troubleshooting by error code](#troubleshooting-by-error-code)

## Quick start

```bash
# Machine A: a space the gateway can reach
prime spaces create --name dev --expose --persistent
prime devices callers --space dev                      # prints the reply key id (keyId)
prime devices allow-caller <B-public-key> --space dev --tools prime.push

# Machine B: pin the space's reply key, then push
prime devices connect <device-id> --token <token> --expect-key <keyId>
prime devices push <device-id> ./site site --dry-run
prime devices push <device-id> ./site site
```

## Setup on machine A (the space's host)

1. **Make the space exposed.** Push needs the space to be on the gateway (`--expose`) and to run a `prime` that offers push. A space created by this build does. An older space needs [`prime spaces upgrade`](#prime-spaces-upgrade).

   ```bash
   prime spaces create --name dev --expose --persistent
   ```

   `--persistent` keeps `/root/work` (a named volume) across stop and start. Without it the space is ephemeral and its work is lost when it stops.

2. **Get the reply key id.** The space signs its answers with its reply key. B pins that key so it can trust answers.

   ```bash
   prime devices callers --space dev
   ```

   Give B the id on the line `the reply key of the device that uses this file: <keyId> …` (with `--json`: `device_reply_key.key_id`). It is 22 characters, not one of the caller keys in the table.

3. **Allow B's caller key, for push only.** A device accepts a call only from a key it lists. Use the public key of B's caller key. A refused call prints that key on B, so you can also ask B to try once.

   ```bash
   prime devices allow-caller <B-public-key> --space dev --tools prime.push
   ```

   `--tools` limits the key to the tools named. Without it the key may run every tool.

> **Power of a push grant.** A push writes under `/root/work` and can delete files there. A key that may run all tools (including this host's own key) can push too, and can do no more than `bash` already can. Grant push only to keys you would trust with a shell.

## Setup on machine B (the caller)

1. **Connect the device, and pin its key before the first push.**

   ```bash
   prime devices connect <device-id> --token <token> --expect-key <keyId>
   ```

   - `<device-id>` and `<token>` come from the connect URL that `prime spaces create --expose` printed. The URL is a password: do not paste it into shared places.
   - `--expect-key` names the reply key id from step A2.
   - If another key is already pinned for this device, `connect` refuses (`key-mismatch`) and saves nothing.
   - Without `--expect-key`, the device's key is pinned at its first signed reply, and B prints `prime: pinned …`. Compare it with `prime devices callers --space dev` on A. A push to a device that is not pinned is refused (`unpinned-device`).
   - An answer that is unsigned or badly signed is refused, pinned or not.

2. **Push.** See [the flags](#prime-devices-push-every-flag) below.

## `prime devices push`: every flag

```text
prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--expect-key <keyId>] [--json]
prime devices push <device> --resume <pushId> | --abort <pushId>
```

| Argument or flag | What it does |
| --- | --- |
| `<device>` | The device id (for a space, the anonymous id). A fleet is refused: use `prime fleets push`. |
| `<src>` | A file or directory of this machine. |
| `<dest>` | Where it goes, relative to the device's push root. An absolute `<dest>` that starts with the root has the prefix removed. Any other absolute path is refused (`outside-root`). If `<dest>` ends in `/`, a file goes into it as a directory, as `cp` does. |
| `--delete` | Also remove files under `<dest>` that `<src>` does not have. **Cannot be undone.** See [`--delete`](#--delete). With `<dest>` `""` it mirrors the whole push root. |
| `--dry-run` | Show what would change and change nothing. Also prints the undo warning. |
| `--exclude <glob>` | Leave out matching paths. Repeatable. A glob with no `/` matches at any depth. |
| `--allow-secret <glob>` | Send a secret-looking file whose path matches. Repeatable. Secret-named files are otherwise left out, and are not deleted unless you pass `--force`. CLI only (not in `prime serve`). |
| `--force` | Overwrite files that changed since the plan; replace a directory with a file; allow a mass delete; delete a file too large to check; hash a file on the device that is too large to hash. With `--delete`, it also deletes secret-named files (for example `.env`) that exist only on the device. |
| `--resume <pushId>` | Carry on with a push that was cut short. The id is printed on stderr. It keeps the options the push was started with: `--delete`, `--force`, `--exclude` and `--allow-secret` given with `--resume` are ignored. |
| `--abort <pushId>` | Give up a cut-short push. The device rolls back what it had written. Works with or without the local resume file, but only for a push made with the same caller key (another key gets `not-a-caller`). For an `anomaly` or a `rolled-back-kept` push, it acknowledges the push, which clears the block on the root, and keeps the backups in `b/` for 7 days (see [Unfinished pushes](#unfinished-pushes-and-anomaly)). |
| `--expect-key <keyId>` | The reply key id (22 characters) of a device that has none pinned yet. The key is pinned before anything is sent. Without it, a device that is not pinned is refused (`unpinned-device`). A device pinned earlier (by `connect --expect-key` or a past call) needs nothing. |
| `--json` | Machine-readable result. |
| `--gateway`, `--gateway-token`, `--token`, `--timeout` | As for `connect`. `--timeout` is per request, in ms. |

Exit codes match `prime fleets push`.

Other rules:

- `--delete` cannot be used with a single-file `<src>` (`usage`).
- `--dry-run` cannot be combined with `--resume`.
- `PRIME_DEVICE_PUSH=off` turns the command off on this machine (`push-off-here`).
- With `--json`, `timing` has `puts` (calls that put a slice), `slowestPutMs`, `mibPerMin` (MiB sent per minute, 0 if nothing was sent), `slicesReduced` (how often the slice was made smaller because the link looked slow), `failedAttempts` (calls whose connection failed or timed out) and `slowestFailureMs` (how long the slowest of them took to fail: a connect that waits for lost SYNs shows here). The progress line shows the same while uploading: `sent 3 objects, 4.1 MiB/min, slowest put 31000 ms, 2 failed attempts (slowest 7000 ms)`.
- Files left out (secret names, special files, too big, outside links, ignored by `.gitignore`) are listed as `left out` with a reason, for example `secret: an environment file` or `too big`. Paths removed by `--exclude` are counted, not listed.

Example output:

```text
pushed to anon-…:site   (push q3F…9w)
  added 41, changed 3, deleted 2, unchanged 812, skipped 3
  2.1 MiB of changes, 1.4 MiB sent, 6 objects (1 resumed), 7.9 s, 10.7 MiB/min, slowest put 1830 ms
  left out:
    .env  secret: an environment file
  kept (not deleted: left out of this push, secret-named, or too large to check): 5
  deletes on anon-… cannot be undone: there is no snapshot. Check with --dry-run.
```

## `<device>__push` in `prime serve`

`prime serve` can offer one push tool per device, so an agent can push through it.

```bash
prime serve <device-id> --push-root ~/projects
```

- The tool is named `<device>__push` (for example `anon-…__push`).
- It is listed **only** when all of these hold:
  - the device is named on the command line;
  - `--push-root` is given explicitly;
  - the device is online, is on the gateway, and is not a fleet or a local URL;
  - `PRIME_DEVICE_PUSH` is not `off`.
- It is never derived from the current directory.
- Its arguments are `src`, `dest`, `delete`, `dry_run`, `exclude`, `force`, `resume` and `wait_s`. There is no `allow_secret`, `abort` or `expect_key`. Pin the device first with `prime devices connect <device-id> --expect-key <keyId>`, or the tool answers `unpinned-device`.
- Its description says that `delete` cannot be undone.

> **Two different `--push-root` flags.** On `prime serve` it limits what is **read** from this machine. On `code-mcp` (the device side, see [below](#host-devices-and---push-root)) it limits what is **written** to the device. Both help texts say which one they are.

## `--delete`

`--delete` makes `<dest>` match `<src>`. It removes files under `<dest>` that are not in `<src>`.

**Deletes on a device cannot be undone.** The device keeps no snapshot. Every `--delete` run prints this warning, including `--dry-run`.

### What is never deleted

| Kept | Why |
| --- | --- |
| Files the push leaves out (excluded, a rule, something this machine could not send) | They are not part of the push, so they are not mirrored. |
| Secret-named files that exist only on the device (for example `.env`) | Counted as `kept: secret`. `--force` deletes them, so check `--dry-run` before you force a `--delete`. |
| Files on the device too large to check | Kept as `kept: too large to check`. `--force` deletes them. |
| `.git` paths, nested repositories under `<dest>`, and `.prime-push` | Never listed as deletes. |

### The mass-delete rule

A delete is **mass** when it removes **more than 200 files and more than 50 %** of the files the push could touch. Such a push is refused (`limits`) before anything is uploaded, unless you pass `--force`.

- The count is over the files the push could touch: files under `<dest>` minus the ones it leaves out or that are secret-named.
- `--dry-run` says "needs --force" when the rule applies.

Example: 300 of 400 files → refused without `--force`; with `--force`, the 300 are deleted.

### Safe order

```bash
prime devices push <device-id> ./site site --delete --dry-run   # read what would go
prime devices push <device-id> ./site site --delete             # then the real run
```

### Repositories and `--delete`

Repository boundaries are judged relative to `<dest>`, not to the push root:

- A `<dest>` inside a git checkout (for example `/root/work/repo/src`) works, `--delete` included.
- Writing into or through any `.git` path is refused.
- A directory strictly below `<dest>` that holds its own `.git` is a nested repository. Entries under it are refused (`nested-repo`), and `--delete` skips it.

## Unfinished pushes and anomaly

A push that stops part way can leave its original files in `<root>/.prime-push/push/<pushId>/b/`. Two states keep those backups:

| Phase | Meaning | Blocks a new push? |
| --- | --- | --- |
| `anomaly` | The root changed under the apply, so the device could not finish or roll back cleanly. | **Yes** |
| `writing`, `written`, `rolling-back` | Recovery itself failed, and the push is unfinished. | **Yes** |
| `rolled-back-kept` | Rolled back, but some originals stay in `b/` because someone changed the path after the push wrote it. The tree is consistent. | No |

What you see:

- A new `hello` to a blocked root is answered `refused` with `unfinished-push` (no retry-after). The answer names the push id and the backups path. It is final: the CLI does not retry.
- `prime devices push` lists unfinished pushes and their backups path, so you can find them.

What to do:

1. Check the files in `b/` against the journal (see [Recover backups by hand](#recover-backups-by-hand)).
2. Clear the push with `prime devices push <device> --abort <pushId>`. For `anomaly` and `rolled-back-kept` this marks it `acknowledged` and **keeps `b/` and the journal**. Running it again is harmless and says `acknowledged` again. If the answer is `anomaly`, look at `b/`, then run `--abort` again to acknowledge it.
3. Push again. The root is free once the push is acknowledged or has no unfinished phase.

If the anomaly has no `state.json` (it is missing or cannot be read), `--abort` cannot clear it over the wire. Then, on the device, after copying anything you need out of `b/`, remove `<root>/.prime-push/push/<pushId>/` and `<root>/.prime-push/push/<pushId>.journal` by hand.

Acknowledged backups are kept for **7 days** and then removed by the device's prune. Copy anything you need out of `b/` before then.

## Recover backups by hand

Before an apply writes, the device moves each file it will overwrite or delete into `<root>/.prime-push/push/<pushId>/b/`. A normal apply finishes or rolls back by itself. You only need this when a push ends as `anomaly`, `host-write-anomaly`, or stays unfinished.

Use `prime devices push <device> --abort <pushId>` first. It reruns recovery for unfinished pushes and keeps `b/` for an anomaly. Do it by hand only when that fails.

1. **Stop the device's code-mcp first** (for a space, `prime spaces stop <name>`, which keeps a persistent space's volume). Nothing else should write to the root while you work.
2. **Read the journal**: `<root>/.prime-push/push/<pushId>.journal`. It is JSON. Its `phase` tells you what happened. Each entry in `items` has:
   - `rel`: the path relative to the push root;
   - `kind`: `f` (file), `l` (link) or `x` (deletion);
   - `backup`: the name under `b/` of what was there before, or `null`;
   - `mode`: the mode the push gave the new file (null for a link or a deletion). Originals in `b/` keep their own mode.
3. **Put the originals back.** For each item with a `backup`, move `b/<backup>` to `<rel>` (replacing what the push wrote). For a `kind` `f` or `l` with `backup: null`, the push created the file, so remove it only if its content still matches `newSha256`.
4. **Only when every file is back**, delete `<root>/.prime-push/push/<pushId>/` and `<root>/.prime-push/push/<pushId>.journal` yourself. Otherwise keep them.

Do not guess. If `rel` is outside the root, or a file has changed since the journal was written, stop and keep `b/` intact.

## Where this machine keeps its files

The pins of the devices' reply keys (`device-keys.json`) and the push store (`push/`: resume files, the caller's secret for chunk names, the upload and stat caches) are kept beside the config file: in `~/.prime` for the default config, and in the config's directory for another one (`--config`, `PRIME_CONFIG`), so a scratch config keeps its own. A config elsewhere that already exists (its file is there; a directory made up for a run does not count) gets `~/.prime/device-keys.json` and `~/.prime/push/` copied beside it once, owner only (0700, 0600), so pins and the secret are kept and no device is pinned afresh. A marker (`<name>.migrated`) is left, so deleting the copy does not bring the old pins back. A relative config path is made absolute first. If the copy fails, prime says so on stderr and the new place starts empty (each device is then pinned afresh on first use). `~/.prime` is read, never written, for such a config. `PRIME_DEVICE_KEYS` and `PRIME_PUSH_DIR` name the files directly. The caller key (`PRIME_CALLER_KEY`) and the fleet owners' pins are not moved.

## Speed and rate limits

| Item | Value |
| --- | --- |
| Anonymous device budget | 30 calls per minute per IP, per device (a fixed window). Other calls to the device share it, `tools/list` included. |
| Registered (non-anonymous) device | 100 calls per minute. |
| One upload slice | Up to 640 KiB (655,360 bytes, compressed); at least 128 KiB. It follows the link: what the last puts carried in 2 seconds, so about 128–256 KiB on a link of 70 KB/s. |
| Ceiling at 30 calls/min | 30 × 640 KiB ≈ **19 MiB/min** on a fast link; about **3.4 MiB/min** (27 × 128 KiB) on the slowest slices |
| After the first `429`, or once the link looks slow, or a call was lost | The CLI paces to 90 % of the window (27 calls/min). Retries count as calls. A fast link with no 429 is not paced: **about 17 MiB/min** |
| Objects in flight | Up to 4 on a fast link, slices of one object in order. Until a put has shown the link to be fast, after a lost call, and on a slow link: at most 2 puts and 512 KiB (one slice at least) |
| Put timeout | 300 s. A slice that is not answered is sent again (the device answers by offset) |
| Give-up after `429`s | 10 minutes with no progress (`rate-limited`) |
| Give-up after lost connections or timeouts | 10 minutes without any call answered (`network`, or `timeout`); 60 s until the first call has been answered (a gateway that cannot be reached is said so soon). Each retry says so on the progress line; back-off 2, 4, 6, then 8 s |

Plan on about **17 MiB/min** to an anonymous space. Unchanged files cost nothing, so a re-push of an unchanged tree sends no data. A push that is cut short resumes where it stopped (`--resume`).

**A lossy path.** If the path to the gateway loses packets, puts take minutes and connections are reset. A failed connection (reset, closed, a `502` from the gateway) never aborts the push: the device keeps what it was sent, the push ends as `network` with its resume file, and `--resume <pushId>` carries on under the same id. Every call the CLI makes is idempotent on the device, so a call whose answer was lost is made again. A fresh push to a device that an earlier, cut-short push of this machine still holds is told `busy` with `--resume <id>` and `--abort <id>` in the hint; the device frees the root of an idle push by itself after 10 minutes (the busy answer says `takeoverInMs`, shown as "in about N min").

Today, without push, you can copy with the space's `write` tool or with base64 slices run through `bash`. That is signed and pinned, but the gateway carries every byte at about 15 MiB/min, and it has no skip or resume. Push replaces it.

## `prime spaces upgrade`

```text
prime spaces upgrade <name> [--yes] [--discard-work] [--allow-rootful] [--allow-no-limits] [--gateway-token <token>] [--json]
```

A space created before push existed (or on an older image) answers `device-too-old`. Upgrade it on its host:

```bash
prime update                           # the new CLI first
prime spaces upgrade dev               # asks for y/N
prime spaces upgrade dev --yes         # no terminal: --yes is required (--json implies it)
```

### What it does

1. Checks everything first. Nothing is removed until every check passes.
2. Prints a warning and asks.
3. Removes the container and starts a new one on this build's image.

### What is kept

| Kept | Notes |
| --- | --- |
| `/root/work` on a persistent space | The volume is kept and re-attached (not on Apple's runtime: see `apple-persistent`). |
| Token, port, network, limits, and recorded consent (`allow_rootful`, `allow_no_limits`) | Consent flags on the command only add; they never remove. |
| The caller allowlist (`callers.json`), the device's reply key and the push key | The secret and state directories are never deleted on the upgrade path. |
| The gateway device id and remote token | Unless the gateway says the anonymous id was `rejected`. |

### What is lost

- Anything outside `/root/work`: installed packages, files in `/root`, running jobs. The warning says so.
- On an **ephemeral** space, `/root/work` too. Upgrading one that is running, or stopped with its container still present, needs `--discard-work`.

### Refusals (nothing changed)

| Code | Meaning |
| --- | --- |
| `fleet-space` | A fleet space: use `prime update`. |
| `running-ephemeral` | An ephemeral space still holds its work. Pass `--discard-work`. |
| `apple-persistent` | Upgrading a persistent space on Apple's runtime is refused in this release, because its volume is not yet known to survive. Delete the space and create it again, or use podman. |
| `image-unavailable` | The image could not be pulled. |
| `volume-missing` | The persistent volume does not exist. Starting would make an empty `/root/work`. |
| `exposure-disabled` / `exposure-locked` | The gateway disabled, or temporarily locked, the anonymous device. |
| `device-registration-failed` | The old anonymous id expired and a new one could not be registered (for example, the 5-per-hour cap). |
| `port-busy` | `127.0.0.1:<port>` is in use. |
| `needs-yes` | No terminal to ask, and no `--yes`. |
| `cancelled` | You answered no. |
| `remove-failed` | The old container could not be removed. Run the command again. |

### Consent and anonymous ids

- `--allow-rootful` and `--allow-no-limits` add consent and save it **before** the container is removed. The new container starts with the recorded consent.
- The new image runs the space's tools under an init (`tini`) that reaps leftover processes. A space on an older image says so when it starts, and points to `prime spaces upgrade`.
- If the gateway says the anonymous id was `rejected`, the upgrade registers a new one first and prints it. Machine B must connect to the new id and pin its key again. `--json` returns `device_changed: true`.

### Known window (be aware)

If the gateway cannot be reached, the probe answers `unknown` and the upgrade goes on with a warning. The space's own start may then register a new anonymous id after the container was removed, or fail on a disabled device. A persistent space can be left without a container. Run `prime spaces upgrade dev` again to finish: a space whose container is missing skips the "already on" check and is recreated. If the anonymous id changed, machine B must connect to it and pin its key again.

Do not run `prime spaces start` or `prime spaces stop` on the same space while an upgrade runs. Those commands are not locked against an upgrade.

## Host devices and `--push-root`

A host device (a `prime connect` on a laptop or server, not a space) accepts pushes only when you give it a root:

```bash
prime connect -- --push-root /srv/push-target
```

- Without `--push-root`, push is off.
- A device with `--push-root` also checks who calls it from the start (see [below](#who-may-call-a-device-that-has-a-push-root)): allow your caller key first.
- `--push-root` is the directory a push may **write** into. Choose a dedicated directory.
- The root is checked when code-mcp starts. A refused root turns push off; code-mcp still starts. The reason goes to the code-mcp log, never to the caller. Callers then see `push-off`: with reason `no-push-root` if no root was given, and with reason `root-refused` and a one-word class if one was (`empty`, `missing`, `not-a-directory`, `unreadable`, `too-broad`, `dot-directory`, `trust-directory`, `no-key`). The class never holds a path.

### Who may call a device that has a push root

A device started with `--push-root` **enforces caller-auth from the start**, even while no caller is allowed yet. Without it, a device with an empty or missing callers file would run every call, `bash` included, for anyone who holds its code. Now a call that is not signed by an allowed key is refused (`-32001`, the same refusal as always). Nobody can call the device until a key is allowed:

```bash
prime devices callers                 # on the caller's machine: prints "this machine's caller key"
prime devices allow-caller <public-key> --label <name>   # on the device's machine
prime devices allow-caller --self     # on the device's machine, for that machine's own key
```

`allow-caller` needs no restart: the device re-reads its callers file. Use `--callers <file>` if the device reads a callers file other than the default.

- `--caller-auth warn` or `--caller-auth off` (on the command line or in the config) wins over this. It is the opt-out: such a device runs calls that are not signed, as a device without `--push-root` does while its callers file is empty.
- The rule follows the flag, not the result: a root that is refused (see below) leaves push off but the device still enforces. You gave `--push-root`, so the device is meant to take pushes.
- Revoking the last key (`prime devices revoke-caller`) does **not** put such a device back to `warn`. It refuses every call until a key is allowed again.
- Without `--push-root` nothing changes: a device enforces once its callers file lists a key and warns until then.
- Calls that do not come through the gateway are not checked by caller-auth, with or without `--push-root`: the local MCP address of `prime connect` or `code-mcp` on `127.0.0.1`, and the addresses that `--bind 0.0.0.0`, `--public` and `--domain` open (all of which need `--token`). Only the tunnel through the gateway is signed and checked.
- Only a host device does this. A space outside a fleet is started with `--push-root /root/work` too, but it is marked as a space (`PRIME_SPACE=1`) and keeps the default rules: it starts with the creating machine's key allowed, and warns if the last key is revoked.
- `--push-root` here is code-mcp's (`prime connect -- --push-root <dir>`), not `prime serve --push-root`, which only limits what is read.

At start the device logs one line. With no key allowed it is:

```text
caller-auth: enforce (--push-root is given, so this device enforces even though no caller is allowed yet: every call that is not signed by an allowed key is refused). To allow a caller, run 'prime devices callers' on the caller's machine for its public key, then 'prime devices allow-caller <public-key>' here (...)
```

With a key already allowed it is `caller-auth: enforce (--push-root is given: a call that is not signed by an allowed key is refused, and this stays so if the last key is revoked; ...)`. With `--caller-auth` it is `caller-auth: <mode> (--caller-auth)`. A space (`PRIME_SPACE=1`) says so: the usual line, then `; this is a space (PRIME_SPACE=1), so --push-root does not make it enforce from the start`.

### Upgrading

A host device that already runs with `--push-root` and has no caller allowed refuses every call that is not signed after the update: the machine's own `prime serve`, clients that use the raw gateway URL as their MCP address (they cannot sign), and every other machine. Before you restart the device on the new build, allow the keys that call it: `prime devices allow-caller --self` on the device's machine, and `prime devices allow-caller <public-key>` for each other machine (its key is printed by `prime devices callers` there). Or start the device with `--caller-auth warn` to keep the old behaviour.

### Roots that are refused

- a filesystem root;
- `$HOME`, or any directory that contains `$HOME`;
- a dot-directory of `$HOME`, or anything under one (for example `~/.config/x`);
- anything under `~/Library`;
- `~/.prime`, `~/.ssh`, `~/.gnupg`, or anything under them;
- a path that does not exist or is not a directory;
- a directory that equals, contains or is inside the callers file's directory, the caller state directory, the config directory, the activity log, `--push-in`, `--push-out`, or the program's directory (the directory of the running `prime` binary).

Push is also off:

- on Windows (`windows`);
- when `prime.push` is in `--disallowed-tools` (`disallowed`);
- when `PRIME_DEVICE_PUSH=off` (`switched-off`).

A space passes `--push-root /root/work` itself. Its trust state and binary are outside that root, so it always passes these checks.

## What the gateway can see

| The gateway can see | The gateway cannot see |
| --- | --- |
| Device id, push id | File paths and names |
| Operation names (`hello`, `plan`, `put`, `apply`, `status`, `abort`) | File contents |
| Object names (keyed hashes, not content hashes) | The plan's verdicts, or what is deleted |
| Offsets, sizes, timing | Error detail, paths in refusals, backups paths |
| The status and code of every answer (for example `applied`, `refused`, `conflict`, `unfinished-push`), and JSON-RPC errors with their data (`not-a-caller`, `push-off` and its reason, `busy` and its wait) | The rest of each answer (counts, verdicts), which is sealed |

Documents are sealed to the device's push key. Answers are sealed to a per-push key and signed by the device's reply key. When the call is made through `prime serve --e2ee`, the outer relay call is also an HPKE E2EE envelope, hiding the operation names and sizes above from the gateway as well; older clients keep the sealed-payload protocol unchanged. Fleet pushes carry sealed envelopes too (`prime fleets push`). See [e2ee.md](e2ee.md) for the envelope and key formats.

## Troubleshooting by error code

| Code | What it means | What to do |
| --- | --- | --- |
| `not-a-caller` (-32001) | The device does not list your caller key, or the call is not signed. A host device with `--push-root` refuses every call until a key is allowed. | On the device's machine, `prime devices allow-caller <key> --space <name> --tools prime.push` (for a host device: `prime devices allow-caller <key> --tools prime.push`, no `--space`). Get the key with `prime devices callers` on your machine. |
| `tool-not-allowed` | The key is listed, but not for `prime.push`. | Add `prime.push` to `--tools`. |
| `use-fleet-push` | The target is a fleet. | `prime fleets push <fleet> <src> <dest>`. |
| `push-needs-gateway` | The device is reached by a local URL. | Connect the device through the gateway. |
| `push-off` | Push is off on the device. `reason` says why: `windows`, `no-push-root`, `root-refused` (with `rootRefusal`: why, in a word), `disallowed`, `switched-off`. | See [Host devices](#host-devices-and---push-root). |
| `push-off-here` | `PRIME_DEVICE_PUSH=off` on this machine. | Unset it. |
| `device-too-old` | The device does not offer push. | For a space: `prime spaces upgrade <name>` on its host. For a host device: update, and start it with `--push-root`. |
| `busy` | Another push holds the root (planning, applying, or open and idle), or recovery has not finished. The CLI waited up to 2 minutes for it. For an idle push the answer says `takeoverInMs`: the device frees the root once the push has been idle for 10 minutes and holds no journal. If the push is this machine's, the hint names it. | `prime devices push <device> --resume <pushId>` or `--abort <pushId>` (as the hint says), or run again later. |
| `no-such-push` | `--resume` has no local record of the push, or `--resume`/`--abort` names a push made for another device or gateway, or neither this machine nor the device knows it. | Start a new push. |
| `unknown-push` | The device no longer knows the push (done, aborted, or pruned). | Run the push again. |
| `device-rekeyed` | The device's push key changed. | The push restarts once under a new id. |
| `key-mismatch` | The pinned reply key differs from the one you expected. | Check `prime devices callers --space <name>` on the host. To re-pin: `prime devices callers --device <id> --forget`. Nothing was saved. |
| `unauthenticated` | An answer could not be verified. | Nothing was acted on, unless the message says it was applied. Check the device's root before you push again, or `--resume`. |
| `outside-root` | `<dest>` is an absolute path outside the root. | Use a relative `<dest>`. |
| `invalid-path` (NFD folder) | A folder name stored in NFD (common on macOS) makes the entries under it `invalid`. On Mac targets, names that collide once case is folded (for example `ß` and `ss`) are refused, for device and fleet push. | Rename the folder to NFC, or rename one of the colliding names. |
| `invalid-path` | The path is reserved (`.prime-push`), links out of the root, or two names differ only by case on a case-folding file system. | Rename the source path. |
| `type-conflict` | A file would replace a directory, or the reverse. | Remove the conflicting path, or use `--force`. |
| `limits` | A mass delete without `--force`; a file too large to hash; too many files for one plan; or an answer too large. | Use a narrower `<dest>`, or `--force` if the delete is intended. |
| `no-space` | Not enough free space on the device (it needs about twice the total). | Free space and run again. |
| `staging-cross-fs` | The device's staging area is on another file system. | Report it; this is a device-side setup problem. |
| `chunk-missing` / `chunk-corrupt` | An object was lost or damaged in transit. | Run again; the CLI resends those objects once. |
| `conflict` | A file changed on the device since the plan. | Push again, or use `--force`. |
| `expired` | The push outlived its manifest's expiry. | Run the push again. |
| `clock-skew` | The clocks differ by more than 10 minutes. | Fix the clock on one side. |
| `bad-doc` / `bad-signature` | A document or signature is wrong. | Check that both sides run the same `prime` version. |
| `rolled-back` (with `code`) | The apply was undone. `code` says why (for example `interrupted`, `timeout`, `no-space`). | Look at the code, then run again. |
| `host-write-anomaly` | The root changed under the apply. Backups are kept. | See [Unfinished pushes](#unfinished-pushes-and-anomaly), then [Recover backups by hand](#recover-backups-by-hand). |
| `unpinned-device` | The device's reply key is not pinned yet, so the push refuses before uploading anything. | On the device's host: `prime devices callers --space <name>` for the key id. Then run the push with `--expect-key <keyId>`. |
| `not-a-caller` (on `--abort` or `--resume`) | The push was made by another caller key. | Use the key that started the push. |
| `unfinished-push` | An earlier push on this root is `anomaly` or unfinished, so the root is blocked (answered `refused`, not `busy`). | Check its backups, run `prime devices push <device> --abort <pushId>`, then push again. |
| `interrupted` | The device restarted during an apply, and it was rolled back. | Run again. |
| `timeout` | The device did not answer in time, for 10 minutes (60 s before any call was answered). | Run again; it resumes where it stopped. |
| `gateway-refused` | The gateway refused the request itself (404 not found, 405, 413 body too large, any other 4xx but 408/425; a put the gateway says it could not read all of, `invalid body`, is a cut upload and is tried again): every attempt would be refused alike. Before the apply was sent, the push ends for good and the device keeps nothing of it after the abort. After it, a gateway's word is not the device's: the push stays known here, and `--resume <id>` asks the device whether the apply ran. | Check the gateway URL, or the size of what a call carries (`MAX_BODY_BYTES`); the hint says. |
| `network` | The connection to the gateway kept failing (reset, closed, a `502` or any other failure of the gateway, a 5xx included) for 10 minutes without a call answered. The push was **not** aborted: the device keeps what it was sent. | Check the network, then `prime devices push <device> --resume <pushId>`. |
| `rate-limited` | The gateway kept limiting for 10 minutes. | Run later, with `--resume`. |
| `offline` | The device is not reachable. | Start it, then run again with `--resume`. |
| `internal` | An unexpected error on the device. Detail is in the device's log. | Look at the device's log. |
| `changed` | A file changed while it was being pushed. | Run the push again. |
| `not-found` | `<src>` does not exist. | Check the path. |

Upgrade codes (`prime spaces upgrade`) are listed in [its refusals](#refusals-nothing-changed).
