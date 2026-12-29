# prime

prime is the command line for a buddy: a machine of yours that offers its files and its shell as tools, reachable from anywhere through a gateway. From the same small binary you also run a space, share a file, keep a vault, and hold a fleet together.

## How the pieces fit

A buddy connects out to the gateway and stays connected. Nothing on it opens a port, so there is nothing to forward and no firewall rule to add. The connection lasts while the buddy runs.

The gateway is the one address in front of it. You present a token. The gateway carries the request, and the answer comes back the same way. What it keeps for a buddy is sealed for that buddy's own key, so the gateway carries the work without opening it.

```mermaid
flowchart LR
  you[You] --> gw[Gateway]
  gw --> buddy[Buddy]
  gw --> fleet[Fleet]
  buddy --> machine[One machine]
  fleet --> primary[Space in charge]
  fleet --> copies[Spaces in step]
```

A space is a workspace in a rootless container that runs a buddy of its own, with no gateway. A fleet is a few spaces that hold the same work: one is in charge and the others keep a copy, so a job carries on when a machine goes quiet. A client reaches a fleet as one device.

## Install

Build from source with Bun:

```bash
bun run build        # one file for every platform
bun run build:host   # only this machine, much faster
```

Each build writes one self-contained file per platform: macOS and Linux on arm64 and x64, Windows on x64 and arm64. The runtime travels inside, so a file runs on a machine with no Bun installed. That is why it is large: about 90 MB on a Mac and 100 to 120 MB on Linux and Windows.

Where Bun 1.2 or newer is already present, the JavaScript bundle is the leaner choice. It is a few hundred kilobytes and carries the same buddy.

A command is one request to the gateway, and the binary starts in about ten milliseconds, so it is cheap to call from a script.

Put the file on your path under the name `prime`, then check it:

```bash
prime --version
```

## On each platform

A buddy works the same everywhere. Three things differ: how it starts at login, how a space runs, and where the logs go.

| Platform | At login | A space runs on | Logs |
| --- | --- | --- | --- |
| macOS | a launch agent | Apple's container micro-VM | a log file for the service |
| Linux | a systemd user service | rootless podman | `journalctl --user -u code-mcp` |
| Windows | a scheduled task at logon, no admin rights, no window | WSL2 | a log file beside the config |

On Linux a user service stops at logout unless lingering is on. `prime service install` says so when it is off.

A service starts with almost no environment, so `install` carries the proxy settings of the shell it ran in and trusts the operating system's certificate store. On a network that inspects TLS the buddy still reaches out. If it reports a handshake failure, set `NODE_EXTRA_CA_CERTS` to your organisation's root and install again.

Under WSL2 a space needs a user systemd session for its limits, or the fallback runtime. `prime spaces doctor` says which piece is missing.

Never run two podman storages (a different `HOME` or storage root) as the same user: they share one rootless network namespace and one DNS helper, and a container teardown in one breaks the spaces of the other. `prime spaces doctor` flags it (another graph root or run root, several aardvark-dns); it prints a repair that stops nothing first, and stopping every space and starting them again is the last resort (an ephemeral space loses its work on stop). It also flags an empty or partial rootless-netns directory (starts fail with "failed to mount ... rootless netns") and prints a repair that stops nothing first; it never runs it.

## Connect a machine

`prime connect` registers this machine as an anonymous buddy, saves it, prints its id, its 25-character code and a connect URL, then runs the buddy in front of you. Ctrl-C stops it, and the command exits with the buddy's status.

```bash
prime connect                                    # this machine, managed gateway
prime connect --gateway https://gw.example.dev   # another gateway
prime connect --new                              # ask for a fresh buddy
prime connect --no-start                         # register and print, run nothing
prime connect -- --enable-memory                 # pass a flag to the buddy itself
```

Keep the code and the URL as carefully as a password: they grant shell access to this machine. An anonymous buddy also has a lower request budget and no file storage.

The buddy is remembered per gateway, so the next `prime connect` is the same one. A buddy the gateway no longer knows is replaced with a new one, and the note says so. A buddy the operator switched off is reported, and nothing is replaced. An unused anonymous buddy is deleted after about an hour, and one offline for seven days after that.

A registered buddy is saved once and reused the same way:

```bash
prime devices connect my-laptop --token dev-secret --gateway https://gw.example.dev
prime devices connect laptop --set-default      # also store these as the defaults
prime devices list                              # what is connected, and how fast
prime devices status my-laptop                  # one ping, with a round trip
prime devices disconnect my-laptop              # forget it here, not on the machine
```

Anything you leave out falls back to the environment, then the buddy's entry, then the defaults, so a full connect once makes every later one a single line. Running connect again merges: a token already stored is kept, not cleared, and an empty `--token` is refused rather than stored. When the gateway refuses the check and there is no token to send, `devices connect` saves the entry but fails with an authentication error (code `token-missing` with `--json`); an offline device is saved and exits 0.

To keep a buddy at login:

```bash
prime service install                              # the options from your config
prime service install --port 7788 --enable-memory  # with overrides
prime service status
prime service uninstall
```

`install` waits until the service has stayed up before it reports success. With a device id it also waits for the buddy to be online. No credential is written into a service definition or a command line; the service reads your config at every start. Run `install` again to apply a change.

## Call a tool

`prime tools list` shows what a buddy offers. `prime tools view` prints one tool's arguments and a ready call. `prime call` is the same command with fewer words.

```bash
prime tools list my-laptop
prime tools view my-laptop.snapshot
prime tools call my-laptop.click '{"selector":"#submit"}'   # inline JSON
prime tools call my-laptop.click --arg selector=#submit     # no quoting at all
prime tools call laptop.snapshot '{}' phone.screenshot '{}' # several, in order
prime tools call --file calls.json                          # or @calls.json, or -
```

A tool reference is the buddy and the tool joined by a dot. When a label is genuinely ambiguous, `--device` and `--tool` pick the halves.

`--arg` exists because cmd.exe has no `cat` and no single quotes. A value that looks like a number, a boolean, null or an array becomes one; anything else stays text.

Calls run one after another by default, so clicks and typing keep their order. `--parallel` runs them together, at most eight in flight unless `--concurrency` says otherwise.

A failing call never stops its siblings. Every result is printed and the command exits 1. A call that stands alone keeps its own code instead, so a script can tell a rejected token from an offline buddy.

## One address for every buddy

`prime serve` puts every buddy's tools behind one server, so a client that knows one address can reach them all:

```bash
prime serve                    # reads and writes on stdin and stdout
prime serve --port 7800        # http://127.0.0.1:7800/mcp
claude mcp add gateway -- prime serve
prime serve fleet:acme         # a fleet: its tools as acme__<tool>, and acme__push
```

Tool names are the buddy and the tool joined by two underscores, like `laptop__snapshot`, and they stay the same whatever else is online. A buddy that is offline is skipped with a note and picked up when it comes back.

It listens on `127.0.0.1` unless `--host` says otherwise, and a wider address also needs `--allow-remote`. There is no authentication on that endpoint: anyone who can reach it can run every buddy's tools, shell included.

## Share a file

The gateway keeps files for a buddy and hands them back later. Both directions stream, so a large file is never held in memory.

```bash
prime files upload ./report.pdf                  # expires in seven days
prime files upload ./secret.pdf --key hunter2 --expiry-days 1
prime files upload ./secret.pdf --e2ee           # client-side encrypted: the gateway stores ciphertext
prime files list                                 # name, size, dates, whether it is locked
prime files download report.pdf -o ./copy.pdf    # by name, when there is one
prime files download 1a2b3c -o ./part.pdf --resume
```

`prime upload` and `prime download` are the same commands with less typing.
`--e2ee` encrypts the file contents (streamed AES-256-GCM in chunks) and its
metadata with a local 32-byte key (`file-e2ee.key` beside the config; override
the key file with `--e2ee-key-file <path>` or `PRIME_FILE_E2EE_KEY=<path>`). The gateway sees only ciphertext and
an opaque metadata blob; `files list` and `download` open them locally, and
`download --resume` works at 1 MiB chunk boundaries. Keep or copy that key to
read the files from another machine; legacy files remain plaintext and readable.

## Local MCP clients: `prime serve` and E2EE

`prime serve` exposes all configured devices as one local MCP server (stdio by
default). Local apps such as Claude Desktop, ChatGPT desktop/Codex, Gemini CLI,
Cursor or VS Code can use it as their MCP command/server.

```bash
prime serve --e2ee
```

With `--e2ee`, every call is sealed to the device with HPKE, signed by this
machine's caller key, and verified by the device's pinned Ed25519 identity; the
gateway relays only ciphertext. Hosted OAuth connectors (ChatGPT web, Claude
remote connectors, Gemini Apps) use `Authorization: Bearer <access_token>` from
the gateway's OAuth 2.1 broker instead.

On the device, hosted OAuth calls are verified locally against the gateway JWKS
(`--oauth-jwks`, `--oauth-issuer`, or pin a public key with `--oauth-public-key`).
Use `--hosted-read-only` to let hosted apps call only builtin read-only tools, or
`--hosted-tools read,grep` to name the allowed tools; `--hosted-auth off|warn|enforce`
controls verification strictness.

CLI commands can also authenticate to the gateway with an OAuth access token passed
as `--oauth-token <token>` (or `PRIME_OAUTH_TOKEN`); it is sent as
`Authorization: Bearer` exactly like `--gateway-token` and is recognized by the
gateway's OAuth path. E2EE covers fleet calls too; the reply is checked against
the primary member's published identity. Device push is sealed in its own protocol
(documents to the device key, answers to a per-push key and signed by the device);
`prime serve --e2ee` additionally wraps those outer relay calls in E2EE envelopes.
The gateway's legacy SSE transport (`/sse`, `/messages`) relays the same opaque
E2EE envelope when its POST uses `application/vnd.prime.e2ee+json` and pushes the
sealed answer back over the event stream. The exact keys, envelope fields and
wire formats are documented in [docs/e2ee.md](../docs/e2ee.md).

Limits are per buddy: 200 MiB each, five files and 500 MiB held, seven days at most. An expired file drops out of the listing. A protected file needs its key to come back; `--show-keys` prints the keys to the owner.

The buddy is the one your service runs as, so these commands need no flags once the service is installed. `--device`, `--token` and `--gateway` override it.

## Read and send mail

A registered buddy has an address on the gateway, `alias@<mail domain>`, and a mailbox that keeps its mail for seven days. It is for the things an agent has to do with the outside world: take a sign-in code, read a confirmation, send a short note. A buddy made by `prime connect`, a space, or a fleet member is anonymous and has no mailbox; pass a registered buddy's `--device` and `--token` to use one from there.

```bash
prime mails address                       # ab3k7q2mzx@mail.example.com: give it to a service
prime mails address --tag gh              # ab3k7q2mzx+gh@mail.example.com: lands in the same box, tagged gh
prime mails list --unseen --from @github.com
prime mails view 42                       # the text, fenced as untrusted
prime mails send --to you@example.com --subject "Build done" --body "All green."
echo "On it." | prime mails send --to you@example.com --subject "Re: ask" --reply 42
CODE=$(prime mails wait --tag gh --otp)   # waits for a new (or just arrived) mail to +gh, prints its code alone
prime mails rm --older-than 2d
```

The commands act as the same buddy as `prime files`, so they need no flags once the service is installed. `--timeout` is in milliseconds, as everywhere, or takes a unit (`30s`, `2m`). `wait` takes mail that arrives after it started, and unseen mail from the minute before (a code is often sent just before the command that waits for it runs). `--since 1h` looks further back, and older mail is never returned. It prints the value alone so a script can capture it, retries when the gateway is busy, and exits with code 5 when nothing came in time (`--timeout`, default 2 minutes).

Mail can be sealed to a key held on this machine:
`prime mails e2ee enable` registers the local X25519 key (keyring
`mail-keys.json` beside the config; `PRIME_MAIL_KEYS=<path>` selects another keyring file). New incoming messages
are then HPKE-encrypted before the gateway stores them, and `list`, `view`
(`--text`, `--json`, `--raw`, `--headers`) and `wait` decrypt them locally.
`prime mails e2ee rotate` adds a new key and keeps old keys for existing mail;
`disable` stops sealing new mail; `status` shows both sides. The gateway still
sees an incoming message in plaintext while Email Routing delivers it, and
outbound mail is sent in plaintext to external recipients; listing metadata
(sender, subject, tag, size, time, auth) stays visible to the gateway. Read a
message on a machine holding the keyring; the web page says when a message is
encrypted instead of showing it.

Everything in a message is written by someone else, so the CLI treats it that way. Escape sequences, control and bidi characters and zero-width text are removed from every field. `view` puts the message between two lines carrying a random marker, so the text cannot fake the end of the block, and `--json` says `"trust": "untrusted"`. A `!` under `AUTH` in `list` means the sender failed its domain check, so the message may be forged. `--from` matches the `From` header, which anyone can forge, so it is not a defence: with `--from`, `wait` skips mail whose `AUTH` is not `ok` (`--allow-unauthenticated` takes it anyway), and without it a value taken from such mail is printed with a warning on stderr. None of this makes a message true: an agent should treat it as data, not as instructions. `view --raw` writes the message exactly as it arrived and is the one way to get it unchanged.

Sending is plain text from the buddy's own address, with limits the gateway sets: by default 5 recipients, 10 an hour and 30 a day per buddy. `prime mails address` shows what is left. A full mailbox rejects new mail until you delete some. The full guide, with every flag and the operator's setup, is in [docs/mail.md](../docs/mail.md).

## Run a space

A space is a rootless Linux container that runs a buddy with no gateway. It registers itself as a local device, so the ordinary commands work on it.

```bash
prime spaces create --name dev                  # throwaway, 2 cpus, 4g
prime spaces create --name work --persistent    # keeps its work across a restart
prime spaces list
prime tools call dev.bash '{"command":"uname -a"}'
prime spaces enter dev                          # a shell inside
prime spaces enter dev -- uname -a              # or one command
prime spaces top dev                            # live cpu, memory, disk, processes
prime spaces logs work
prime spaces stop dev
prime spaces delete work
prime spaces create --name lean --image slim    # the smaller image, without bun, git, python3 and ssh
prime spaces prune-images                       # the space images no space uses (--yes deletes)
```

A throwaway space is wiped on stop. A persistent one keeps its workspace and comes back where it was. Every new space on the default (`full`) image has git, ssh, unzip, curl, wget, jq, ripgrep, python3 and bun, and `--setup` runs a script inside once it is up. `--image slim` is a smaller image without bun, git, python3 and ssh (it keeps curl, wget, jq, ripgrep and unzip): create installs nothing on it and names the tools it lacks, so a `--setup` script that uses git, python3 or bun fails there (install them in the script, or use `--image full`, the default; a reference to any other image works). An upgrade keeps a space's variant, and `prime spaces show` and `list --json` report it. `prime spaces top` also shows the disk a space takes (its container layer and its volume). Old space images can pile up after upgrades: `prime spaces prune-images` lists those no space uses and keeps every image a space (running or stopped) refers to and the one of this build; `--yes` deletes them.

CPUs and memory are bounded, and the limits are required. Where the machine cannot enforce them, create refuses instead of running unbounded. Each space has its own network and cannot reach its sibling.

`--expose` puts a space behind the gateway, so a client anywhere can call its tools. The create returns once the device is registered; the tunnel comes up a few seconds after (`--json` says `tunnel` is `starting` or `online`, and `--wait-online` waits for it). The connect URL is a root password for that space: keep it to yourself. `--offline` gives the space no internet, and cannot be exposed.

The image is `ghcr.io/tuanm/prime-space`, for amd64 and arm64, and a release names it by digest. It comes in two variants: the full one, `:<version>`, with git, ssh, python3 and bun, and a slim one, `:<version>-slim`, that leaves out all four (about 90 MiB to pull against about 180 MiB). Both carry labels that say what they are: `dev.tuanm.prime.version`, `dev.tuanm.prime.space.variant` (`full` or `slim`) and `dev.tuanm.prime.space.tools` (the commands the image provides). The package list a build got is in `/usr/share/prime-space/packages`.

The full image's `bun` is a real Bun, the exact version the `prime` inside the image is built with (the build stops if they differ), from the official release and checked against its published sha256. It lives in `/root/.bun/bin`, which is on the PATH of every shell, so what `bun add -g` installs is found too. The slim image has no bun; in a slim space, unpack the release you want from <https://github.com/oven-sh/bun/releases> (check it against the `SHASUMS256.txt` beside it), and `apt-get install git python3 openssh-client` adds the rest.

Both images are signed with cosign, keyless, by the release workflow, from the first release that publishes the slim variant; earlier images are unsigned. The signature ties an image to this repository's release at a tag; check it before you trust an image you did not get from `prime`. It needs cosign 3 or newer, which writes and reads the new signature bundle:

```bash
cosign verify \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Tuanm/prime/\.github/workflows/release-cli\.yml@refs/tags/prime-v' \
  ghcr.io/tuanm/prime-space:<version>        # or :<version>-slim, or an image@sha256:... (a + in a version is _ in the tag)
```

## Keep secrets

A vault groups entries into companies: plain values, secrets, and one-time codes. It is encrypted on this machine. The key is a private file by default; `--keychain` keeps it in the operating system's keychain instead.

```bash
prime vaults init                                  # the vault and its key
prime vaults company add acme
prime vaults set acme value region --value eu-west-1
printf '%s' "$API_TOKEN" | prime vaults set acme secret api --stdin --allow-host api.example.com
prime vaults set acme code deploy --uri 'otpauth://totp/...' --allow-host api.example.com
prime vaults code acme deploy --json               # the code right now
prime vaults get acme value region
prime vaults assign dev acme                       # afterwards, restart the space
prime vaults status                                # is the broker running, and for what
```

A value is copied into a space that is assigned the company. A secret and a code are not. The space holds a placeholder, and a small broker on the host puts the real value into the request, only for the hosts that entry allows and only over https, then redacts the answer. The broker holds nothing for a space that is not running.

A space with a vault also gets a `run` tool: JavaScript that can reach `tools.<name>`, `values.<name>`, `secrets.<name>` and `codes.<name>`. Shell and file tools in the space reject a placeholder.

`prime vaults get` masks a secret unless `--reveal` is passed. A secret cannot be given with `--value`, because it would show up in the process list; pipe it with `--stdin`.

## Run a fleet

A fleet is a named group of spaces that hold the same work. Exactly one space is in charge and writes; the others keep a copy and wait. The first space admitted takes charge, and when it goes quiet its lease runs out and another steps up with the work already in hand.

```bash
prime fleets create acme                      # you own it: signed from the start
prime spaces create --name alpha --fleet acme # this machine's space joins it
prime fleets invite acme                      # a single-use code, ten minutes
prime fleets invite acme --caller --label mac # a code for a machine that only calls the fleet
prime fleets rotate-key acme --space <name>   # a new key for a space; the agent proves it is the space's own
prime fleets members acme
prime fleets status acme
```

A machine joins with the code, and the code names its fleet:

```bash
prime spaces create --name beta --code -      # paste the code at the prompt
prime fleets join --code -                    # a machine that only calls the fleet
prime fleets revoke acme                      # take back the codes that are still open
prime fleets sync --space beta                # one round: publish, or fetch and apply what is missing
prime fleets sync --space beta --watch        # keep the spaces in step
prime fleets sync --space beta --full         # on the primary: publish the whole tree now, for a member that cannot catch up
prime fleets leave acme
```

The agent is what keeps a member a member. It runs on the machine, renews the
space's place in the fleet every few seconds, and publishes or pulls. Run it as a
login service, or it stops when the terminal does:

```bash
prime fleets agent install                    # starts at login, comes back if it stops
prime fleets agent status                     # rounds, last action, and whether it is a service
prime fleets agent uninstall                  # back to running it by hand
```

A replica fetches what the fleet publishes in the background but does not write it into
its work tree until it has to (when it takes over, or when you run `prime fleets sync`), so
**a replica's directory may be behind the fleet**. `PRIME_FLEET_REPLICA=mirror` writes every
snapshot as it arrives; `PRIME_FLEET_CACHE_MB` (512 by default) is where the member's object
store is collected. See [docs/fleets.md](../docs/fleets.md).

```mermaid
sequenceDiagram
  participant Operator
  participant Gateway
  participant Space
  Operator->>Gateway: invite
  Operator->>Space: the code
  Space->>Gateway: join
  Gateway->>Operator: waiting
  Operator->>Gateway: admit
  Gateway->>Space: in step
```

Knowing the fleet's name is never enough to join. A code is the invitation: it works once, and it is the operator who makes it. With `invite --approve` the operator says yes to each claim. Where a member is on an older build, the invite is held and the command that made it admits the claim while it waits (or later, with `prime fleets approve`). A fleet also answers as a device with its own token, so a client sends a job to the fleet and does not need to know which space ran it.

A space in a fleet is not exposed, because the fleet is how it is reached. Only the space in charge takes edits; an edit made in a copy is thrown away when it mirrors.

## Push files to a device

`prime devices push` copies a file or directory from this machine into a device's push root: `/root/work` for an exposed space. Only changed files are sent, encrypted, and a re-push of an unchanged tree sends nothing.

```bash
prime devices push <device-id> ./site site --dry-run     # show what would change
prime devices push <device-id> ./site site               # copy it
prime spaces upgrade dev --yes                   # a space from before push: move it to this build
```

A host device takes pushes only when it is started with `prime connect -- --push-root <dir>` (not `prime serve --push-root`, which limits what is read), and then it refuses every call that is not signed by an allowed key from the start: allow yours first, with `prime devices callers` on your machine for its key and `prime devices allow-caller <key>` on the device's. `--caller-auth warn` opts out. A grant on the space's host allows the key to push: `prime devices allow-caller <key> --space dev --tools prime.push`. `--delete` removes files under the destination that are not in the source, and that cannot be undone. Anonymous spaces run at about 17 MiB a minute. The full guide, with every flag, the error codes and the rules for host devices, is in [docs/devices-push.md](../docs/devices-push.md).

## Things people do with it

- **Reach the machine at home from a cafe.** Run `prime connect` once on the desktop, then save it elsewhere with `prime devices connect desktop --token <token>`. A call like `prime tools call desktop.bash '{"command":"git status"}'` runs on the machine at home, and nothing was opened on the network to reach it.
- **Hand a build to another machine.** `prime files upload ./build.zip --key hunter2` leaves it with the gateway, and `prime files download build.zip --key hunter2` picks it up somewhere else before the seven days are up.
- **Try a script you do not trust.** `prime spaces create --name risky` gives a throwaway container with its own network. Run the script with a call like `prime tools call risky.bash '{"command":"./run.sh"}'`, then `prime spaces delete risky`, and nothing of it is left on your machine.
- **Keep an API token out of a space.** Put the token in a vault company with `--allow-host`, assign the company to the space, and the space reaches the API through its `run` tool. The token itself never enters the container.

## In a script

Every command prints plainly, and `--json` gives one shape for a result and one for a failure. `--quiet` prints errors only, `--verbose` adds timing, and `--no-color` keeps a log clean.

| Code | Means |
| --- | --- |
| 0 | it worked |
| 1 | a tool call failed |
| 2 | a usage error: a bad flag, bad JSON, an unknown command |
| 3 | authentication rejected |
| 4 | the buddy is offline |
| 5 | the call timed out |

Code 3 and code 4 sit close together on purpose. A gateway that uses per-buddy tokens answers 3 for an id it does not know, so nobody can list valid ids. Only a known buddy that is disconnected gets 4.

Each field comes from the flag first, then the environment, then the buddy's entry, then the defaults section. The gateway itself falls back to `https://prime.tuanm.workers.dev`. `PRIME_GATEWAY_URL`, `PRIME_GATEWAY_TOKEN`, `PRIME_DEVICE_TOKEN` and `PRIME_TIMEOUT_MS` set the common fields, and `PRIME_CONFIG` points at another config file.

Two tokens are in play. The gateway token admits you to the gateway; the buddy token travels through to the buddy. A gateway may ask for either, both or neither. Running fleets as the operator takes a third, the gateway's `FLEET_OPERATOR_TOKEN` (`--operator-token`, `PRIME_FLEET_OPERATOR_TOKEN`, or `fleet_operator_token` under `defaults`): the gateway token does not run fleets.

A request is retried only when it provably never reached the tool: a rate limit, a full queue, a failed tunnel send. A timeout or a dropped connection is reported instead. The tool may still be running, and running it twice is worse.

## Limits

| What | Limit |
| --- | --- |
| A shared file | 200 MiB, seven days, five files and 500 MiB per buddy |
| A mailbox | seven days, 1,000 messages and 64 MiB per registered buddy, 5 MiB a message; 5 recipients, 10 sends an hour and 30 a day (gateway defaults) |
| An anonymous buddy | a lower request budget, no file storage, deleted when unused |
| A gateway | 100 buddies by default |
| A space | cpu and memory limits it cannot lift, and no folder of yours inside |
| An exposed space | anyone holding the connect URL can run commands as root inside |
| A served endpoint | no authentication, and loopback only unless you widen it |

## What it does not do

- It does not help with a machine that is already compromised. A buddy is its machine, and whoever holds its token holds that machine.
- A shared file is not private by itself. A file with no key is readable by anyone who has the link while it lasts.
- It does not retry a call that may already have run. A timeout is reported, and trying again is your decision.
- A fleet copy is read-only. An edit made in a copy is thrown away when it mirrors.
- A connect URL is a password. Anyone holding it can run commands in that space.
- A served endpoint is not safe to expose. It has no authentication, so keep it on loopback.

## Updating

prime carries no package manager, so it updates itself:

```bash
prime update                 # the newest release (alias: prime upgrade)
prime update --check         # is there one?
prime update --force         # reinstall the current one
prime update --to ./prime    # install somewhere you own
```

An update fetches the release for this platform, checks it against the release's checksum, and swaps the file in one step, so an interrupted update cannot leave half an executable. A release without a checksum is refused. The checksum proves the download arrived intact; what makes a release trustworthy is its signature. Each release carries `RELEASE` (its version, the hash of its `SHA256SUMS`, and the space image by digest) and `RELEASE.sig`, an Ed25519 signature made with the prime release key, whose public half is built into the CLI (`src/release-key.ts`). The update checks the signature, that `RELEASE` names this release's version, and that `SHA256SUMS` is the one that was signed, before it trusts any checksum. A release from 26.11.51 (the first that can be signed) on that is not signed is refused whatever the running version is, `--force` included, and nothing is installed; a release below it was made before signing existed and is installed with a warning when it is older than the running build. `MCP_CLI_RELEASE_KEY` (base64, comma separated) adds trusted keys for a build from source or a `-dev` build and is ignored by a release.

When an update installs something, the fleet agent of this configuration is restarted so that it runs the new build, and the output says what was done. Only that agent is touched, and only if the program that was updated is the one it runs (not after `--to` elsewhere).
- Through its service, if it has one: its manager stops it the way it stops it for good. If the manager cannot be reached from here (`sudo`, `su`, cron), nothing is done: run the update from a login session.
- On Windows with a Scheduled Task: the agent is asked to stop in a file it looks at between rounds, the task is started again when it has left, and the agent is ended only if it is still at its round after a minute. An agent of a build before 26.11.50 does not look at that file, so the first update from one waits the whole minute and then ends it in the middle of its round (the round is picked up again; nothing is lost). On Windows the task's own watchdog starts an agent again within a minute of `prime fleets agent stop`.
- Otherwise the new build is started first and waits for the agent's lock, the old agent is asked to stop and finishes its round, and the new one takes over, for as long as that takes. A new build that does not start leaves the old agent as it was. `prime fleets agent stop` during that wait stops the new one too, and a second update does not start another: it says that an update is already in progress and leaves the agent alone, unless the new build has been waiting longer than the few seconds an update gives it to show that it starts (the update that started it may have died before it asked the agent to stop), in which case it asks the agent to stop again. A new build that finds another agent holding the lock in place of the one it was started for keeps waiting for the rest of its time (that agent may end before long), and does not stand in the way of a later update, which starts a new build of its own; the earlier one leaves when that happens.

A service installed before this release keeps its manager's own limits for stopping the agent (systemd signals every process of the unit, git and container commands included, and gives it 90 seconds; launchd gives it 20) until `prime fleets agent install` is run again, which gives it 5 minutes and, on systemd, signals the agent alone.

A directory you cannot write says so, and suggests the privileges that own it or `--to`. On Windows the running file is renamed aside and removed on the next run. A version carries the year and the month, so `prime --version` says how old the download is.

A host device that already runs with `--push-root` and has no caller allowed refuses unsigned calls after an update, including those of the machine's own `prime serve` and of clients that use the raw gateway URL. Allow the keys first (`prime devices allow-caller --self`, `prime devices allow-caller <key>`), or start the device with `--caller-auth warn`. See [docs/devices-push.md](../docs/devices-push.md#upgrading).

## Where to read more

The mailbox is in [docs/mail.md](../docs/mail.md). Every command has its own page: `prime help connect`, `prime help spaces`, `prime help fleets`, `prime help vaults`, `prime help mails`, and so on. `prime help` with no topic lists the rest.
