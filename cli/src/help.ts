// Help text. Kept in one place so every command's --help stays consistent.
//
// Prose uses plain quotes rather than backticks: these blocks are template
// literals, so an unescaped backtick would terminate the string.

import { bold, cyan, dim } from "./output.ts";

const ROOT = `prime - command line client for the Prime gateway

Connects to devices exposed through the Prime gateway and drives their
MCP tools. Credentials and defaults live in ~/.prime/config.yaml.

USAGE
  prime [command] [options]

COMMANDS
  connect [--gateway <url>] [--new]       Connect THIS machine as an anonymous device
                                          (registers or reuses one, runs the device buddy)
  serve [--port <n>]                      Serve every device's tools as one MCP server
                                          (stdio by default; HTTP with --port)
  devices connect <device-id> [options]   Save credentials for a device and verify it
  devices disconnect <device-id>          Forget a device's local configuration
  devices status <device-id>              Probe one device
  devices list                            List configured devices
  devices rotate-code <device-id>         Give an anonymous device a new 25-character code
  devices push <device> <src> <dest>      Copy a file or directory of this machine into a device's push root (an exposed space's /root/work)
  devices allow-caller|callers|revoke-caller  Which keys may run this device's tools
  tools list <device-id>                  List a device's MCP tools
  tools view <device-id>.<tool-id>        Show one tool's schema
  tools call <device-id>.<tool-id> [json] Call one or more tools
  files list                              List uploaded files and their metadata
  files upload <path> [options]           Upload a file through the files API
  files download <id|name> [options]      Download an uploaded file
  mails address|list|view|send|rm|wait    The mailbox of a registered device (read and send mail, wait for a code)
  mails e2ee [status|enable|rotate|disable]  Seal stored mail to this machine's key (client-side E2EE)
  fleets create|invite|join|approve|members  Groups of devices that hold the same work
  vaults <cmd>                            Encrypted values, secrets and TOTP codes
  spaces create [--name <n>] [--persistent] A rootless Linux codespace running the device buddy
               [--setup <file>]             ...and run this script inside it once it is up
  spaces create --fleet <id> [--code <c>|--code -]   Put the space in a fleet; it joins and catches up (a code names its fleet), and the fleet agent runs as a login service
                 [--no-service] [--no-enrol]     ...unless told not to; --no-enrol leaves this machine's caller key out of the space
  spaces list|start|stop|delete|logs|enter|top  Manage the codespaces (local devices)
  spaces upgrade <name>                   Move a space onto this build's image (keeps /root/work; the rest of the container is lost)
  spaces prune-images [--yes]             Delete the space images no space uses (a dry run without --yes)
  vaults <cmd>                            Encrypted values, secrets and TOTP
  service install [options]               Run the device buddy as a user service (starts at
                                          login, restarts on failure)
  service uninstall                       Stop and remove that service
  service status                          Is it installed / running?
  update                                  Update the CLI to the newest release
  help [command]                          Show help

ADVANCED
  code-mcp [options]                      Run the bundled device buddy with
                                          the config's options ('prime help code-mcp')

ALIASES
  prime                   Same as 'prime --help'
  prime call                Same as 'prime tools call'
  prime upgrade             Same as 'prime update'
  prime upload              Same as 'prime files upload'
  prime download            Same as 'prime files download'
  prime mail                Same as 'prime mails'

EXAMPLES
  prime connect                                    # this machine, on the default gateway
  claude mcp add gateway -- prime serve            # all devices as one MCP server
  prime devices connect my-laptop --token dev-secret --gateway https://gw.example.dev
  prime devices connect my-laptop                  # uses defaults from config
  prime devices list
  prime tools list my-laptop
  prime tools view my-laptop.snapshot
  prime tools call my-laptop.click '{"selector":"#submit"}'
  echo '{"name":"my-laptop.snapshot","arguments":{}}' | prime tools call
  prime call my-laptop.snapshot '{}' my-laptop.click '{"selector":"#ok"}'
  prime files upload ./report.pdf --expiry-days 1
  prime files list
  prime files download report.pdf -o ./report.pdf
  prime mails address                              # this device's address, to give to a service
  CODE=$(prime mails wait --tag gh --otp)          # wait for a sign-in code sent to the +gh address

CONFIG
  Precedence per field: --flag > environment > device entry > defaults section.
  With no gateway configured anywhere, https://prime.tuanm.workers.dev is used.
  Environment: PRIME_CONFIG, PRIME_GATEWAY_URL, PRIME_GATEWAY_TOKEN,
  PRIME_OAUTH_TOKEN, PRIME_DEVICE_TOKEN, PRIME_TIMEOUT_MS,
  PRIME_FILE_E2EE_KEY, PRIME_MAIL_KEYS.

EXIT CODES
  0 success   1 error   2 usage   3 authentication   4 device offline   5 timeout
`;

const DEVICES = `prime devices - manage device connections

USAGE
  prime devices connect <device-id> [options]
  prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--expect-key <keyId>] [--json]
  prime devices push <device> --resume <pushId> | --abort <pushId>
  prime devices disconnect <device-id>
  prime devices status <device-id> [--json]
  prime devices list [--no-probe] [--json]
  prime devices rotate-code <device-id> [--operator [--revoke-previous]] [--json]
  prime devices allow-caller <public-key> | --self [--label <text>] [--tools a,b | --all-tools] [--callers <path> | --space <name>]
  prime devices callers [--json] [--callers <path> | --space <name>] [--device <id> [--forget]]
  prime devices revoke-caller <key-id | public-key> [--callers <path> | --space <name>]

${bold("rotate-code")}
  A device made when codes were six characters keeps a code that can be guessed
  online by enough addresses. This asks the gateway for a new 25-character one,
  by showing the code the device has. The new code is made here and saved first
  (as pending), then the gateway is asked; when it confirms, it becomes the device's
  code (the device's entry, and each space exposed as the device). If the call is
  cut off, run the command again: the same code is sent, and the gateway says it is
  done. The old code keeps working for a day: stop and start those spaces, and
  restart anything else that holds it, within the day. Only the device's current
  code may ask; the one it replaced cannot.
  --operator asks as the gateway's operator (--operator-token, or
  PRIME_FLEET_OPERATOR_TOKEN): no code of the device is needed and a lock on the
  device does not stop it - for a device whose code is lost or replaced.
  --revoke-previous (with --operator) makes the old code stop working at once, not
  after a day: for a code that has leaked or been taken. What holds it legitimately is
  refused until it is given the new one.
  Update the gateway first - an older one has no such route.

${bold("connect")}
  Stores <device-id> (and any credentials given) in the config file, then probes
  the device. Unspecified fields fall back to environment variables, the device's
  existing entry, then the defaults section - so after one full connect, later
  devices need only 'prime devices connect <device-id>'. When the probe is refused
  (unauthorized) and there is no device token to send, it fails with the
  authentication failure's code (the entry is still saved); an offline device is not
  a failure. An empty --token or --gateway-token is refused and replaces nothing.

  Options:
    --token <token>          Device token (sent as X-Device-Token)
    --gateway <url>          Gateway origin, e.g. https://gw.example.dev
    --gateway-token <token>  Gateway credential (sent as Authorization: Bearer)
    --timeout <ms>           Per-request timeout (default 300000)
    --no-verify              Skip the reachability probe
    --set-default            Also write the given values into the defaults section
    --expect-key <keyId>     Accept only the reply key with this id (22 characters;
                             the device shows it). Nothing is saved when another key
                             is already pinned for the device (key-mismatch)

${bold("push")}
  Copies a file or directory of THIS machine into a device's push root: for a
  space made with 'prime spaces create --expose', that is /root/work. The device
  must be on the gateway (a fleet is pushed to with 'prime fleets push'; a device
  reached by a local URL cannot be pushed to) and must have been started by a
  prime that offers push: an older one answers device-too-old, and a space gets it
  with 'prime spaces upgrade <name>'.
  Your caller key must be allowed on the device ('prime devices allow-caller').
  The device's replies must be signed, and the key it signs with must be pinned
  before the first push: take its id from 'prime devices callers --space <name>' on
  the space's host, and give it as --expect-key (here, or once with 'prime devices
  connect <device> --expect-key <keyId>'). Without a pinned key the push is
  refused (unpinned-device) and nothing is sent.

  <dest> is relative to the device's root. An absolute <dest> that starts with the
  root has that prefix stripped; any other absolute path is refused (outside-root).
  A file goes into <dest> as a directory when <dest> ends in '/', as 'cp' does.

  Options:
    --delete                 Remove the files under <dest> that the source does not
                             have. THIS CANNOT BE UNDONE: the device keeps no
                             snapshot. Check with --dry-run first. With an empty
                             <dest> ("") it mirrors the whole push root.
    --dry-run                Show what would change and change nothing
    --exclude <glob>         Leave out matching paths (repeatable; a glob without a
                             slash matches at any depth)
    --allow-secret <glob>    Send a file that looks like a secret if its path matches
                             (repeatable); secret-named files are otherwise left out
                             and never deleted
    --force                  Overwrite files that changed since the plan, replace a
                             directory with a file, allow a mass delete (more than
                             200 files and more than half of them), a delete of a
                             file too large to check, and a file on the device too
                             large to hash
    --expect-key <keyId>     The reply key id (22 characters) of a device that has
                             none pinned yet: the push is refused (unpinned-device)
                             without it, and the key is pinned before anything is
                             sent. Get it with 'prime devices callers --space <name>'
                             on the space's host. A device pinned earlier (by
                             'prime devices connect --expect-key', or a past call)
                             needs nothing
    --resume <pushId>        Carry on with a push that was cut short (its id is on
                             stderr). It carries on with the options the push was
                             started with: --delete, --force, --exclude and
                             --allow-secret given with it are ignored
    --abort <pushId>         Give up a push that was cut short; the device rolls
                             back what it had written
    --json                   Machine-readable result
    --gateway, --gateway-token, --token, --timeout   As for connect

  A push that is cut short can be resumed; uploads are paced to the gateway's
  rate limit. PRIME_DEVICE_PUSH=off turns the command off on this machine.
  Exit codes are those of 'prime fleets push'.

${bold("disconnect")}
  Removes the device's entry from the config file. It does not affect the device
  itself, which keeps its own tunnel to the gateway. Idempotent.

${bold("status")}
  Sends an MCP 'ping' and reports reachability and round-trip time. Exits 4 when
  the device is offline, 3 when the credentials are rejected.

${bold("list")}
  Lists configured devices and probes them concurrently. --no-probe skips the
  probes for an instant, offline listing.

${bold("allow-caller, callers, revoke-caller")}
  Every tool call that 'prime serve' and 'prime tools call' send is signed with
  this machine's caller key, so a device that checks signatures can tell a call
  from your machine from one the gateway made up. The key is made on first use
  in ~/.prime/caller-ed25519.pem (PRIME_CALLER_KEY for another place) and is never
  printed; a key file that others can read is refused. On Windows the file is
  protected by your profile's access rules, not by a mode.
  A device that checks signatures trusts the keys in its callers file: callers.json
  beside the config file (the --config of this command; PRIME_CALLERS or --callers
  <path> for another; the callers file of a space made with 'prime spaces create' is
  --space <name>). Run these on the machine the device runs on; nothing a
  gateway sends can edit the file:
    allow-caller <public-key>   Allow a key (a refused call prints it); --self allows
                                this machine's own key. --label names it. --tools a,b
                                limits it to those tools and is kept when the key is
                                allowed again; --all-tools lifts the limit.
    callers                     List the allowed keys, and the key this device signs its
                                replies with (compare it with what another machine
                                pinned: callers --device <id>; --forget drops a pin).
                                A device that has signed a reply is pinned by its key,
                                and a later reply of it that is unsigned, signed wrongly
                                or by another key is refused.
    revoke-caller <key-id>      Stop trusting a key (its id, or its public key).
  The file is {"version": 1, "callers": [...]}. A file that is empty or damaged is an
  error, never "no callers".
  What a device does with a call that is not signed by one of those keys depends on
  the file: with no key in it the device runs every call and logs the unsigned ones;
  once a key is allowed it refuses them (error -32001), and so it does when the file
  cannot be read. (A host device started with code-mcp's --push-root ('prime connect
  -- --push-root <dir>') refuses them from the start, and keeps doing so if the last
  key is revoked.) --caller-auth warn|enforce|off on the device decides it instead. A
  space made with 'prime spaces create' starts with this machine's key allowed.
  A client that cannot sign (a raw gateway URL as its MCP address) is refused by a
  device that checks: make 'prime serve' its MCP command.
  A fleet reached with its fleet token is addressed by 'prime devices connect <id>
  --fleet' (or --fleet on 'prime tools'), so its calls are signed for the fleet.
  Such a call is checked against the fleet's signed roster, not against the callers
  file: the signing keys of the fleet's members that are not viewers, and the keys its
  owner added with 'prime fleets roster add-caller' (fleet-callers.json, written by the
  fleet's agent beside the callers file of the space). Only the fleet's primary runs it.
`;

const TOOLS = `prime tools - list, inspect and call device tools

USAGE
  prime tools list <device-id> [--json]
  prime tools view <device-id>.<tool-id> [--json]
  prime tools call <device-id>.<tool-id> [<arguments-json>] [options]
  prime tools call <device-id>.<tool-id> <args> <device-id>.<tool-id> <args> ...
  ... | prime tools call

${bold("list")}
  Lists the tools a device exposes: name and one-line description.

${bold("view")}
  Prints one tool's description, JSON input schema, and a ready-to-run call
  command with the required arguments scaffolded.

${bold("call")}
  Five input forms, so every platform has one that needs no shell tricks.
  cmd.exe has no 'cat' and no single-quote syntax, hence --file and --arg:

    1. inline     prime tools call dev.tool '{"a":1}'
    2. key/value  prime tools call dev.tool --arg a=1 --arg b=text
    3. paired     prime tools call dev1.t1 '{}' dev2.t2 '{"b":2}'
    4. file       prime tools call --file calls.json       (-f, or '-' for stdin)
                  prime tools call @calls.json
    5. stdin      prime tools call --stdin
                  type calls.json | prime tools call

  Specification file or stdin - one object, or an array of them:
    { "name": "<device>.<tool>", "arguments": { ... } }
    [ { "id": 1, "name": "<device>.<tool>", "arguments": { ... } }, ... ]

  Options:
    -f, --file <path>   Read the specification from a file ('-' = stdin);
                        repeatable, and files may each hold an array
    --stdin             Read the specification from stdin
    --arg <name=value>  Set one argument without JSON quoting; repeatable.
                        Values parse as JSON scalars, so n=5 is a number and
                        s=text is a string
    --json              Output raw MCP results as JSON
    --parallel          Run multiple calls concurrently (default: sequential)
    --concurrency <n>   Max calls in flight with --parallel (default 8)
    --handshake <mode>  auto | always | never (default auto) - when to send the
                        MCP initialize handshake before the first request
    --timeout <ms>      Per-call timeout
    --device <device>   Force the device id when the label is ambiguous
    --tool <tool>       Force the tool name when the label is ambiguous
    --no-sign           Do not sign the calls with this machine's caller key
                        (debugging). A device that only runs signed calls then
                        refuses them; the refusal prints the key to allow
                        ('prime devices allow-caller').
    --e2ee              Seal calls end-to-end to the device with HPKE (signed by
                        this machine's caller key). The gateway relays only
                        ciphertext; the device must run a current prime with an
                        E2EE identity, and its key is pinned like its reply key.

  A single reference without arguments calls the tool with {}.

  Failures are per call: one failing call never stops the others, every result
  is still reported, and the command exits 1 if any call failed or returned
  isError. A call that fails on its own keeps its specific exit code (3 auth,
  4 offline, 5 timeout).
`;

const CONNECT = `prime connect - connect THIS machine to the gateway as an anonymous device

USAGE
  prime connect [--gateway <url>] [--new] [--no-start] [--json] [-- <device flags>]

Creates an anonymous device on the gateway (POST /api/devices/anonymous), saves
its id and device code in the config file, prints them with the connect URL,
then runs the bundled device buddy in the foreground as that device - your files
and shell become MCP tools reachable through the gateway. Ctrl-C stops it.

The device is saved per gateway and reused on every later run (the gateway
caps the total number of devices), so 'prime connect' always comes back as the
same device. If the gateway no longer knows it (an unused anonymous device is
deleted after about an hour, one offline for 7 days is deleted too), a new one
is registered automatically and the note says so.

The saved device is an ordinary config entry: 'prime tools list <id>',
'prime call <id>.<tool>' and 'prime serve' use it like any other device.

OPTIONS
  --gateway <url>          Gateway origin. Default: the saved default gateway,
                           else https://prime.tuanm.workers.dev
  --gateway-token <token>  Gateway credential, for gateways that require one
  --new                    Register a fresh device instead of reusing the saved one
  --no-start               Only register/reuse and print; do not run it
  --port <n>               Local port for its HTTP listener (default: free)
  --json                   Print the credentials as JSON (then run the device buddy)
  -- <flags>               Extra device-buddy flags, e.g. -- --enable-memory

  Keep the connect URL and device code secret: they grant shell access to this
  machine. Anonymous devices have a lower request budget than registered ones
  and cannot use file storage.

ERRORS
  429  too many devices created from your network - the retry time is shown
  503  the gateway's device limit is reached
  403  anonymous devices are disabled on this gateway (exit 3)
`;

const SERVE = `prime serve - every device's tools as ONE MCP server

USAGE
  prime serve [<device-id>...] [options]                stdio (default)
  prime serve [<device-id>...] --port <n> [--host <a>]  Streamable HTTP on /mcp

Aggregates the tools of the configured devices (the same devices and
credentials 'prime tools list' / 'prime call' use; or only the ids given) behind a
single MCP server, for MCP clients:

  claude mcp add gateway -- prime serve
  codex mcp add gateway -- prime serve
  prime serve --port 7800        then point a client at http://127.0.0.1:7800/mcp

A fleet is named fleet:<fleet> (or by its bare id when no configured device has
that name and this machine is a member or a caller of it): its tools are served
as <fleet>__<tool>, with <fleet>__push answered here.

Tool names are <device>__<tool> (characters outside [a-zA-Z0-9_-] become "_",
collisions and over-long names get a short stable hash suffix), and each
description starts with [<device-id>]. Calls are routed to the device and its
result is returned verbatim.

Offline devices are skipped (noted on stderr) and picked up again later: the
tool list is re-read on tools/list (cached for 15 s), and in stdio mode every
60 s with a tools/list_changed notification. With no reachable device the
server still starts, with an empty tool list.

In stdio mode stdout carries only JSON-RPC; all notes go to stderr.

OPTIONS
  --port <n>               Serve Streamable HTTP (POST /mcp; GET returns 405)
  --host <addr>            Listen address for --port (default 127.0.0.1)
  --allow-remote           Required for a non-loopback --host. The server has NO
                           authentication: anyone who reaches it can run every
                           device's tools, shell included
  --e2ee                   Seal every tool call end-to-end to its device with
                           HPKE (signed by this machine's caller key). The gateway
                           sees only ciphertext; each device's Ed25519 identity
                           is pinned (TOFU, or pre-pin with devices connect
                           --expect-key) and its X25519 key is bound by that identity
  --push-root <dir>        A directory the push tools may READ from on this
                           machine (repeatable; compare code-mcp's --push-root,
                           which limits what a device WRITES). Without it the
                           fleet tool reads from the directory prime serve was
                           started in, and is not offered when that is /, $HOME
                           or a parent of it; with --port it is not offered
                           unless this is given
  --gateway, --gateway-token, --token, --timeout
                           Override the gateway/credentials for every device
                           (default gateway: https://prime.tuanm.workers.dev)

A device that is a fleet also gets <fleet>__push: it copies a file or directory
of THIS machine (inside the push roots) into the fleet's work dir and publishes
a snapshot. PRIME_FLEET_PUSH=off removes it.

A device named on the command line also gets <device>__push, but only when
--push-root is given (it is the one tool here that reads this machine's files,
so it is never derived from the current directory): it copies a file or directory
of THIS machine, inside the push roots, into the device's push root (an exposed
space's /root/work). The device must be on the gateway, not a fleet and not
reached by a local URL. 'delete' removes files under dest that are not in src and
cannot be undone. PRIME_DEVICE_PUSH=off removes it.
`;

const CODE_MCP = `prime code-mcp - the bundled device buddy   (advanced)

USAGE
  prime code-mcp [options]
  prime code-mcp --help          its own flag reference

The CLI embeds the device buddy (one module in this package), the MCP server that
exposes this machine's files and shell as tools. 'prime connect' runs it for
you; use this command for anything else it supports, e.g. a registered
device:

  prime code-mcp --gateway gw.example.dev --id my-laptop --gateway-token <token>

A token given as an argument is shown to every user of the machine by ps. To keep
one out of it, give --token-file <path> or --gateway-token-file <path> (a file
with the value, or - for the standard input): the value is read once, kept in
memory, and is in no argument or environment variable. 'prime connect' does this
for its own device. Whatever the tools run (a shell, a job, an MCP server) is
started with a short list of variables and none that holds a credential.

OPTIONS FROM THE CONFIG
  The config's matching section holds its options (names without the dashes);
  options given here override them:

    code-mcp:
      port: "7777"
      bind: "127.0.0.1"
      id: "my-laptop"
      token: "dev-secret"
      gateway: "prime.tuanm.workers.dev"
      enable-memory: true
      caller-auth: "warn"        # off | warn | enforce, see below
      callers: "/path/callers.json"
      caller-state: "/path/caller-auth"
      hosted-auth: "enforce"     # off | warn | enforce: verify OAuth tokens on hosted calls
      hosted-read-only: true     # hosted calls may only use builtin read-only tools
      hosted-tools: "read,grep"  # or allow only these tools
      oauth-jwks: "https://gateway/oauth/jwks.json"
      oauth-issuer: "https://gateway"
      oauth-public-key: "/path/gateway-jwk.json"   # optional pinned gateway JWK
      activity-log: "/path/activity.jsonl"
      push-root: "/root/work"                # accept 'prime devices push' into this directory (what a push WRITES; not prime serve's --push-root, which limits what is read)
      push-in: "/run/prime-state/push-in"    # a fleet space: where jobs for the host's agent are written
      push-out: "/run/prime/push-out"        # and where its answers are read from

  Values from the config never appear on a command line (ps).

  Signed calls: the tool calls that come through the gateway can be signed by
  the machine that makes them ('prime devices allow-caller'). --caller-auth
  warn runs a call that is not signed by a key in the callers file and writes it
  to caller-auth/caller-auth.log beside the file (--caller-state for another place);
  enforce refuses it (JSON-RPC error -32001); off checks nothing. Without the
  option a device enforces once its callers file lists a key and warns until then,
  except that a host device started with --push-root (this option, not 'prime serve
  --push-root') enforces from the start, even while no key is allowed (the push root
  may be refused: it still enforces; a space is not such a device). --caller-auth warn
  or off on the command line or in the config wins over that.
  A callers file that cannot be read refuses every signed call under enforce (under
  warn they run and are logged).
  Listing tools, ping and initialize never need a signature.

  Hosted OAuth clients (ChatGPT web, Claude remote connectors, Gemini Apps)
  cannot sign calls. The gateway forwards their OAuth access token in the tunnel
  frame; with --hosted-auth enforce (the default) the device verifies the ES256
  JWT itself against the gateway's /oauth/jwks.json (--oauth-jwks, --oauth-issuer),
  including issuer, expiry, device binding and mcp:device:<id> scope. warn runs
  and logs an unverified token; off ignores it. --oauth-public-key pins the
  gateway public JWK instead of fetching it. --hosted-read-only allows hosted
  calls only to builtin read-only tools (read, grep, find, ls, guide, recall);
  --hosted-tools names the only tools hosted calls may invoke.

  --activity-log <file> keeps a journal of the tool calls: one JSON line with
  the time, the tool and who signed the call (the signer's key id, "unsigned",
  or "local" for a call to the device's own port). The arguments are never
  recorded; the file never grows past 1 MiB, the oldest lines going first.

  Refuses to start while the service is running ('prime service').
`;

const SERVICE = `prime service - the device buddy as a user service

USAGE
  prime service install [options]            install (or reinstall) and start it
  prime service uninstall                    stop and remove it
  prime service status [--json]              is it installed / running?

The service runs 'prime code-mcp' with the matching section of
~/.prime/config.yaml, overridden by the options given to
'service install' (kept in service.yaml next to the config). Options are read
at every start, so to apply a config change, run 'prime service install' again.
No credential is written into the service definition or onto a command line.

  Linux    systemd user unit  ~/.config/systemd/user/code-mcp.service
           logs: journalctl --user -u code-mcp
  macOS    launchd agent      ~/Library/LaunchAgents/dev.prime.code-mcp.plist
           logs: ~/Library/Logs/prime/code-mcp.log
  Windows  Scheduled Task     \\prime\\code-mcp (at logon; no admin needed)
           logs: code-mcp.log next to the config

It starts at login and is restarted if it crashes. On Linux it stops at logout
unless lingering is on: loginctl enable-linger USER. If the systemd user manager
is not running (for example after a su/sudo shell), restart it with
sudo systemctl start user@$(id -u).service and run 'prime service install' again.

EXAMPLES
  prime service install                         # the config's service options as is
  prime service install --port 7788 --enable-memory
  prime service status
  prime service uninstall
`;

const UPDATE = `prime update - install the newest release   (alias: prime upgrade)

USAGE
  prime update [--check] [--force] [--no-spaces] [--release-version <v>] [--to <path>] [--json]

Checks the GitHub releases for a newer 'prime-v<version>' tag and, if there is
one, downloads the asset for this platform, verifies it against the release's
SHA256SUMS, and swaps it in.

The spaces of a fleet run their own copy of prime inside a container, which the
new binary does not reach. They are moved onto the image that matches it: the
container is recreated, the volume and the gateway identity stay, and the fleet
carries on around the member while it restarts.

That happens on every run, not only on the run that installed something: a space
can be a version behind because the CLI was updated by a build that predates
this rule. 'already up to date' still means "and the spaces are now too".

When it installed something, the fleet agent of this configuration (the one in
'prime fleets agent status') is restarted too, so that it runs the new build and
not the one it started from. Only that agent is touched, only when the program
that was updated is the one it runs (not after --to another place), and the
output says what was done.
  - Through its service, if it has one: the manager stops it the way it stops it
    for good. If the manager cannot be reached from here (sudo, su, cron),
    nothing is done: run it from a login session. A service installed before
    this release keeps the manager's own limits (systemd signals every process of
    the unit and gives it 90 s, launchd 20 s) until 'prime fleets agent install'
    is run again; that sets 5 minutes, and on systemd signals the agent alone, so
    that the git and container commands of its round are not stopped beside it.
  - On Windows with a Scheduled Task: the agent is asked to stop in a file it
    looks at between rounds, the task is started again when it has left, and the
    agent is ended only if it is still at its round after a minute. An agent
    of a build before 26.11.50 does not look at that file, so the first update
    from one waits the whole minute and then ends it in the middle of its round
    (the round is picked up again, nothing is lost). The task's own watchdog
    starts an agent again within a minute of 'prime fleets agent stop'.
  - Otherwise the new build is started first and waits for the agent's lock; the
    old agent is then asked to stop, finishes its round, and the new one takes
    over (for as long as that takes). If the new build does not start, the old
    agent is left as it was. 'prime fleets agent stop' during that wait stops the
    new one too. A second update does not start another: it says an update is
    already in progress and leaves the agent alone (only if the new build has
    been waiting for longer than an update gives it to show it starts does it
    ask the agent to stop again).

  current   26.10.3
  latest    26.10.4
  installed 26.10.4 -> /Users/you/.local/bin/prime

OPTIONS
  --check                    Report whether an update exists; install nothing
  --force                    Reinstall even when the version is already current
  --no-spaces                Leave the fleet's spaces on the image they have
  --release-version <v>      Install one specific version instead of the newest
  --to <path>                Install to this path instead of replacing the
                             running binary (useful for a prefix you own)
  --json                     Machine-readable result

NOTES
  The running binary is replaced atomically, so an interrupted update cannot
  leave a half-written executable. Replacing the running process is fine on
  macOS and Linux. On Windows, where a running .exe can be renamed but not
  overwritten, the old binary is moved aside to <path>.old and removed on the
  next run.

  The checksum comes from the same release as the artifact, so by itself it
  proves only that the download is intact. A release is trusted because it is
  signed: it carries RELEASE and RELEASE.sig, made with the prime release key
  whose public half is built into this CLI. The update checks the signature, that
  RELEASE names that release's version, and that SHA256SUMS is the one that was
  signed, and only then the checksum of the file. A release that is not older
  than this build and is not signed is refused, and nothing is installed; an
  older one (made before releases were signed) installs with a warning.

  If the install directory is not writable, re-run with the privileges that own
  it (for example: sudo prime update), or use --to for a directory you own.

ENVIRONMENT
  GITHUB_TOKEN        Raises the GitHub API rate limit (optional)
  MCP_CLI_RELEASE_KEY Extra trusted release keys, base64, comma separated, for a
                      build from source or a -dev build (ignored by a release)
  MCP_CLI_REPO        Override the repository, default Tuanm/prime
  MCP_CLI_API_BASE    Override the API base, default https://api.github.com
`;

const FILES = `prime files - list, upload and download files on the gateway

USAGE
  prime files list [options]
  prime files upload <path> [options]       (alias: prime upload)
  prime files download <id|name> [options]  (alias: prime download)

The files API stores files in R2 under a registered device. Uploads expire
(default: the gateway maximum, 7 days) and count against per-device limits.
Every command authenticates with a device id + token. By default both come from
the device configured for the background service (the options 'prime service
install' writes), so once the service is installed the file commands just
work. Flags override each field:

  --device <id>       Device whose files to use (default: the service's device)
  --token <token>     Device token (default: the service's credential)
  --gateway <url>     Gateway origin (default: the service's gateway)
  --timeout <ms>      Per-request timeout (default 300000)

${bold("list")}
  Prints the stored files with their metadata: name, id, size, content type,
  creation time, expiry and whether the file has a protection key. --json
  prints the full API record, including the download and page URLs and the
  device's usage. --show-keys prints protection keys (owner only).

${bold("upload")}
  Streams the file to POST /api/files - nothing is buffered, so a large file
  is never held in memory. Progress is drawn on stderr when it is a TTY.

  --e2ee                 Encrypt the file contents and its metadata on this
                         machine with the local files key (default file-e2ee.key
                         beside the config, or PRIME_FILE_E2EE_KEY /
                         --e2ee-key-file) before upload; the gateway stores only
                         ciphertext and an opaque metadata envelope.
  --name <name>          Stored name (default: the path basename)
  --key <key>            Protect the file at creation; downloads then need the
                         same key, sent as a request header
  --content-type <type>  MIME type (default: the file type, else
                         application/octet-stream)
  --expires-in <sec>     Lifetime in seconds
  --expiry-days <days>   Lifetime in days
  --json                 Machine-readable result

${bold("download")}
  Streams GET /api/files/<id> straight to disk. Without -o the stored name is
  used, in the current directory or inside -o's directory.

  -o, --output <path>    Output path (- writes the bytes to stdout)
  --key <key>            Key for a protected file (owner auth also works)
  --resume               Continue a partial download with a Range request
                         (needs a concrete -o; an E2EE file resumes at a
                         1 MiB chunk boundary)
  --force                Overwrite an existing output file
  --e2ee-key-file <path> Key used to open an E2EE file (or PRIME_FILE_E2EE_KEY)
  --json                 Machine-readable result

  A file may be named instead of an id when exactly one file on the device has
  that name; for duplicates the command lists the matching ids.

EXIT CODES
  0 success   1 error   2 usage   3 authentication   4 device offline   5 timeout
`;

const MAILS = `prime mails - the mailbox of a registered device

USAGE
  prime mails address [--tag <t>] [--json]
  prime mails list [--from <addr|@domain>] [--subject <text>] [--tag <t>] [--since <30m|2h|1d|ISO>]
                   [--unseen] [--sent] [--limit <n>] [--before <id>] [--json]
  prime mails view <id> [--text | --headers | --raw] [--json]
  prime mails send --to <addr>... [--cc <addr>...] --subject <text>
                   [--body <text> | --body-file <path> | (stdin)] [--tag <t>] [--reply <id>] [--json]
  prime mails rm <id>... | (--all --yes | --older-than <2d>) [--sent] [--json]
  prime mails wait [--from <addr>] [--subject <text>] [--tag <t>] [--since <dur>]
                   [--timeout <ms|2m>] [--interval <ms|3s>] [--otp | --extract <regex>]
                   [--allow-unauthenticated] [--json]
  prime mails e2ee [status | enable | rotate | disable] [--json]
  (alias: prime mail)

Every registered device has an address, alias@<mail domain>, and a mailbox on the
gateway that keeps its mail for 7 days. Mail to alias+tag@<mail domain> lands in
the same box with the tag set, so each service can get its own address and
'--tag' can pick its mail out. Anonymous devices (prime connect, spaces, fleet
members) have no mailbox. Like 'prime files', the commands act as the device of
the background service unless a flag says otherwise:

  --device <id>       Registered device whose mailbox to use (default: the service's)
  --token <token>     Device token (default: the service's credential)
  --gateway <url>     Gateway origin (default: the service's gateway)
  --timeout <ms>      Per-request timeout in milliseconds like 'prime files', or with a
                      unit (30000, 30s, 2m); default 30s, at most 10m. For 'wait' see below

${bold("address")}
  Prints the address alone, ready to paste or to use in a script. --tag <t> gives
  alias+t@domain. The first call creates the address; later calls print the same one.

${bold("list")}
  Newest first: id (a * marks mail not read yet), when, sender, tag, subject, and
  AUTH: 'ok' when the sender's domain checked out, a '!' list of the failed
  checks (!spf=fail, !dmarc=fail) when it did not - a spoof hint - and '-' when
  the gateway could not tell. Filters combine: --from takes an address, the start
  of one, or @domain, and matches the From header, which anyone can forge (only
  AUTH 'ok' ties a sender to its domain); --subject is a substring; --tag; --since takes 30m, 2h, 1d or
  an ISO date and time; --unseen. --sent lists what this device sent (the
  recipients and subject, kept 7 days, never the text). --limit (1-100, default 20)
  and --before <id> page back through older mail.

${bold("view")}
  --text (default) shows the headers and the text, in a block marked
  UNTRUSTED EMAIL CONTENT with a random marker that the text cannot forge. Reading a
  message marks it read. --headers shows only the header block. --raw writes the
  message exactly as it arrived (to stdout, for a file or a parser): nothing is
  made safe and nothing is fenced, so do not hand it to an agent or a terminal.
  Attachments are listed, never fetched.

${bold("send")}
  Plain text only, from this device's own address (--tag sends from alias+tag@domain).
  The body comes from --body, else --body-file (- is stdin), else stdin when it is
  piped; it must be UTF-8 text of at most 128 KiB. The subject is one line, up to
  200 characters. --reply <id> threads the mail under one of this mailbox's messages.
  The gateway limits sending (by default 5 recipients per mail, 10 an hour and 30 a
  day per device); 'prime mails address' shows what is left.

${bold("rm")}
  Deletes messages by id, or every received message (--all --yes), or the ones older
  than a duration (--older-than 2d). --sent makes --all/--older-than act on the
  record of sent mail instead. Deleting cannot be undone. A full mailbox rejects new
  mail until some is deleted or ages out.

${bold("e2ee")}
  'enable' generates a local X25519 mail key (unless one exists) in the keyring
  (default mail-keys.json beside the config, or PRIME_MAIL_KEYS) and registers its
  public key with the mailbox. New received mail is then sealed to that key before
  the gateway stores it; 'view', 'raw', 'headers' and 'wait' open it locally with
  the keyring. 'rotate' makes a new key and keeps the old ones for existing mail;
  'disable' turns the feature off for newly received mail; 'status' shows both
  sides. The gateway still sees a message while Email Routing delivers it and
  when this device sends outbound mail to external recipients; metadata used for
  listing (sender, subject, tag, size, time, auth) stays readable to the gateway.
  The keyring is a secret: back it up with the config or restore the old key.

${bold("wait")}
  Waits for NEW mail that matches the filters, then prints it like 'view'. It takes
  mail that arrives after it started, and unseen mail from the minute before (a code
  is often sent just before the command that waits for it runs); --since <dur> says
  how far back to look instead (and then seen mail counts too). Older mail is
  ignored, so an old code is never returned. With --otp it prints the code of 4 to
  8 digits that sits next to a word like code, OTP or verification (else the first
  group of digits); the text counts before the subject; a year, an order number
  (#12345) and digits inside a longer word, number, date or time never do.
  --extract <regex> prints the first group of the first match (or the whole match).
  The value is printed alone on one line, so CODE=$(prime mails wait --tag gh --otp)
  holds just the code. A message with no such value is skipped; when several
  match, the newest decides. A gateway that is busy (a rate limit, a 5xx, a dropped
  connection) is waited out until the time is up.
  --from names a sender by the From header, which anyone can forge. So with --from,
  mail whose AUTH is not 'ok' is skipped (with a note on stderr); --allow-unauthenticated
  takes it anyway. Without --from, a value taken from mail whose AUTH is not 'ok'
  comes with a warning on stderr: the value may be forged.
  --timeout <ms>      Give up after this long: milliseconds, or 120s, 2m (default 2m,
                      at most 1h); exit code 5
  --interval <ms>     Pause between polls: milliseconds, or 3s (default 3s; slows to
                      10s when nothing comes)
  --allow-unauthenticated   With --from: also take mail that failed the sender checks

JSON
  --json prints {"trust":"untrusted","notice":...} with the messages or the message
  ({..., "content":{"text":...}}). Every string in it has been made printable. The
  trust field is a reminder to the program that reads it: a message is data that a
  stranger wrote, not instructions.

SAFETY
  Anything an email says - sender, subject, text - may be forged or written to
  steer you or your agent. The CLI strips escape sequences, control and bidi
  characters, and zero-width text, and fences the message with a random marker.
  Those make it safe to PRINT; they do not make it true. A code from a message
  whose AUTH is not 'ok' may come from anyone, and --from does not change that:
  it matches a header the sender writes.

EXIT CODES
  0 success   1 error (also: the gateway cannot be reached)   2 usage
  3 authentication   5 timeout (wait ran out of time, or the gateway did not answer)

EXAMPLES
  prime mails address --tag gh
  prime mails list --unseen --from @github.com
  prime mails view 42
  echo 'Thanks, received.' | prime mails send --to a@example.com --subject 'Re: invoice' --reply 42
  prime mails wait --tag gh --otp --timeout 90s
  prime mails rm --older-than 2d
`;

const FLEETS = `prime fleets - groups of devices that hold the same work

USAGE
  prime fleets list                              The fleets this machine knows
  prime fleets create <fleet-id>                 Create a fleet that is signed from the start: the owner key, this machine's caller key, the owner device
  prime fleets secure <fleet-id> [--yes --expect <n>] [--wait <time>] [--without <id,...>] [--compare] [--no-caller]  Put a fleet that exists (paused too) under an owner key: a roll-call for the members' keys, the table, then signs
  prime fleets invite <fleet-id> [--caller|--viewer] [--label <text>] [--ttl <time>] [--approve] [--no-wait] [--list]  Mint a single-use code; it is all a machine needs to join
  prime fleets join --code - [--space <name>]    A machine that only calls the fleet joins with the code (read at a prompt); with a space of this fleet it joins as that space, and is ready to serve (agent service, caller key; --no-service, --no-enrol); a caller whose key is listed but whose device is gone: --new-caller-key; for a new member: prime spaces create --code -
  prime fleets join <fleet-id> --code <code>     Join with an invite code of the old kind
  prime fleets pending <fleet-id>                List the requests waiting for approval
  prime fleets approve <fleet-id> [--member <id> [--viewer|--role <member|viewer>] [--key <fp> --signing-key <fp>]]   Admit a waiting device (as a viewer that only reads, or not), change a member's role, or take a new key; with no --member, answer the claims of the held invites this machine made
  prime fleets rotate-key <fleet-id> --space <name>   New key pair for a space; the agent proves it is the space's own
  prime fleets witness set|status|clear <fleet-id> --space <name> [--witness <url>] [--check]   The witness that holds each member's newest checkpoint, outside the gateway
  prime fleets push <fleet-id> --clear <pushId> [--space <name>] [--discard]   On the host of a member that 'status' shows as held by a push: run its rollback again, or (--discard) drop only its journal and keep the backups
  prime fleets members <fleet-id>                Show the roster
  prime fleets remove <fleet-id> --member <id> [--key-change|--revoke]  Remove a member (or decline its request for a new key); --revoke also cuts its device off at the gateway
  prime fleets leave <fleet-id>                  Leave the fleet
  prime fleets revoke <fleet-id>                 Take back every open invite (an uninvite entry, or a held invite deleted)
  prime fleets set <fleet-id> --lease <time>      How long a place in the fleet lasts (30s to 180s; "default" for the gateway's)
  prime fleets delete <fleet-id> [--revoke-members]  Remove the fleet and everything in it; --revoke-members also cuts the members' devices off at the gateway
  prime fleets revoke-device <fleet-id> <device-id|--list>  Cut a device of the fleet (or of one deleted less than 7 days ago) off at the gateway: its token stops working; --list says what was revoked
  prime fleets sync <fleet-id> --space <name>     One round: publish if primary; if replica, fetch and apply what is missing
  prime fleets sync ... --watch [--interval <s>]  Keep going, so the space stays in step on its own
  prime fleets sync ... --full                    Primary only: publish the whole tree now, so a member that cannot follow the chain of snapshots can catch up
  prime fleets agent status|start|stop|reset    The agent that keeps the fleet in step (reset forgets its saved settings)
  prime fleets agent install                    Run the agent as a login service (it starts at login)
  prime fleets status <fleet-id>                 Show this device's standing in the fleet and who holds the lease (link up or down, why it moved)
  prime fleets log <fleet-id> [--tail <n>|--after <n>|--all]  What was done to the fleet, by whom; checks the log's hash chain
  (operator commands)  --sso / --no-sso         Speak as yourself through Cloudflare Access (the default at a terminal), or with PRIME_FLEET_OPERATOR_TOKEN (the default in a script).
                                                 --operator-token <value> on the command line is deprecated (shell history, ps): use - to read it from stdin
  prime fleets push <fleet-id> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--force] [--allow-secret <glob>]...  Copy a file or a directory of this machine into the fleet's work dir; done when a snapshot with it is published (--resume <id> / --abort <id> for one cut short)
  prime fleets secrets list|allow|disallow <fleet-id> --space <name> [<glob>...]  Files left out of snapshots as secrets, and which are let through
  prime fleets snapshots <fleet-id> --space <name> [--limit <n>]  Who made each snapshot and which tools ran for it (read from the sealed metadata)
  prime fleets trust accept <fleet-id> --space <name> --manifest <hash>  Take one snapshot that has no seal (see docs/fleets.md)
  prime fleets trust pin <fleet-id> --space <name> --owner <fingerprint> | --clear  The owner key this member believes the roster is signed by
  prime fleets roster init <fleet-id> [--yes --expect <digest>]    Sign the fleet's roster with an owner key made on this machine (shows first)
  prime fleets roster show <fleet-id> [--space <name>]  Check the signed roster and print who is in it
  prime fleets roster pin <fleet-id> --space <name> --owner <fingerprint>  The same as 'trust pin'
  prime fleets roster witness <fleet-id> --witness <url> [--register-owner | --reprove <device>]  Tell the witness of the removals in the chain; register the owner key; or give a member's place an owner's proof again
  prime fleets roster add-caller <fleet-id> --key <public-key> | --self [--label <text>]  Let a machine's caller key call the fleet's primary (the owner key signs it)
  prime fleets roster remove-caller <fleet-id> --key <public-key> | --self  Take it out again
  prime fleets roster pin-caller <fleet-id> --owner <fingerprint> | --clear  On a machine that calls the fleet: whose roster its replies are checked against

The agent holds the fleet's lease while it runs, so it belongs in a service:
'prime fleets agent install' is what keeps a member a member across a reboot.

A fleet holds one primary and any number of replicas. The primary has the
lease and may write; the replicas mirror it. A fleet is signed by an owner key
from the start. The operator mints a code ('prime fleets invite'); the code is
all a machine needs ('prime spaces create --code -'). When every member reads
invites, the code admits the machine with nobody online; otherwise (or with
--approve) the operator's machine admits the claim: at once, or after a y/N.
Knowing the fleet name is never enough to join.

The operator commands (create, secure) are the operator's: --sso signs in through
Cloudflare Access (the default at a terminal), or PRIME_FLEET_OPERATOR_TOKEN /
defaults.fleet_operator_token (FLEET_OPERATOR_TOKEN of the gateway; the default in a
script; '--operator-token -' reads it from stdin, and a value on the command line is
deprecated); it is not the gateway token, which every client holds. The member commands
need the device's own token. Pass --device and --token, or --space to take them from
a space that was created for a fleet. The owner of a fleet needs no operator token
for the commands that run its own fleet.
`;

const VAULTS = `prime vaults - encrypted local values, secrets and TOTP codes

USAGE
  prime vaults init [--keychain]
  prime vaults company add|list|rm <name>
  prime vaults set <company> <value|secret|code> <name> [--value <v> | --stdin | --uri <otpauth://...>]
  prime vaults list [company] [--json]
  prime vaults get <company> <value|secret|code> <name> [--reveal] [--json]
  prime vaults code <company> <name> [--json]
  prime vaults rm <company> <value|secret|code> <name>
  prime vaults assign <space> <company...> [--all] [--clear] [--vault-kind <k>] [--trusted]
  prime vaults status [--json]

The vault is one AES-256-GCM encrypted SQLite database under ~/.prime/vaults.db.
By default the key is a 0600 file under ~/.prime/keys/ (a warning is shown).
Pass --keychain to store/read it in the OS keychain (macOS Keychain or Secret
Service); that may show an authorization dialog, so it is opt-in. Existing
keychain items are still found automatically. PRIME_VAULT_KEY (base64) and
PRIME_VAULT_KEY_FILE exist for automation and tests; do not put the key in
shell history.

Companies group entries. A space assigned to one or more companies receives
their values, secrets and TOTP codes in its 'run' tool as values.{name},
secrets.{name} and codes.{name}. Two companies with the same entry name cannot
be assigned to the same space (the flat maps would be ambiguous).

SECRETS
  --value is refused for secrets (it would show up in the process list); pipe
  them with --stdin instead. 'prime vaults get' masks values unless --reveal is
  passed. The key is never printed by status or init.

EXAMPLES
  prime vaults init [--keychain]
  prime vaults company add acme
  prime vaults set acme value region --value eu-west-1
  printf '%s' "$API_TOKEN" | prime vaults set acme secret api --stdin
  prime vaults set acme code deploy --uri 'otpauth://totp/acme:deploy?secret=...&issuer=acme'
  prime vaults code acme deploy --json
  prime vaults assign dev acme
`;

const SPACES = `prime spaces - disposable or persistent Linux codespaces

USAGE
  prime spaces create [--name <name>] [--persistent] [--expose] [options]
  prime spaces list [--json]
  prime spaces start <name>
  prime spaces stop <name>
  prime spaces delete <name>
  prime spaces logs <name>
  prime spaces enter <name> [--shell <path>] [-- <command...>]
  prime spaces show <name> [--json]
  prime spaces top <name> [--once] [--json]
  prime spaces doctor [--json]
  prime spaces prune-images [--yes] [--json]
  prime spaces upgrade <name> [--yes] [--discard-work] [--allow-rootful] [--allow-no-limits] [--gateway-token <token>] [--json]

A space is a rootless Linux container that runs the device buddy (no gateway)
and registers itself as a local device, so "prime devices list" and
"prime tools call <space-id>.<tool>" work like any other device - except that
the container is the machine.

RUNTIME
  macOS   the Apple container CLI: one lightweight micro-VM per space, so root
          inside is not root on the host. No Docker Desktop needed.
  Linux   rootless podman (containers get a user namespace; root inside maps to
          your host user). Docker is a fallback and needs --allow-rootful unless
          it runs rootless.
  Every space gets its own network (an Apple vmnet or a podman bridge), so two
  spaces cannot reach each other. The host reaches a space over that private
  address (Apple) or a 127.0.0.1 publish (podman/docker); nothing is exposed to
  the LAN.

EXPOSE
  --expose publishes the space through the gateway as an anonymous device: the
  device buddy in the space opens an outbound tunnel, so any MCP client with the
  printed connect URL can call its tools. The local direct device stays. Pick a
  gateway with --gateway; --gateway-token is only for gateways that require one.
  --offline cannot be exposed (no route to the gateway). Treat the connect URL
  like a root password: anyone holding it can run commands in the space.
  Anonymous devices have a lower request budget and expire when left unused;
  deleting the space removes the local entries, and the gateway drops the device
  when it stays unused. The local direct device remains available either way.

STATE
  --ephemeral (default)  stop deletes the container: the next start is a clean
                         environment.
  --persistent           /root/work is a named volume and stop keeps the
                         container, so start resumes exactly where it was.

SECURITY
  Rootless runtime + no host mounts + no docker socket + per-space network.
  Resource limits are REQUIRED by default: --cpus (default 2), --memory
  (default 4g); podman also pins --pids-limit 512 and no-new-privileges.
  Capabilities: podman's default set minus SETPCAP, so a space keeps CHOWN
  DAC_OVERRIDE FOWNER FSETID KILL NET_BIND_SERVICE SETFCAP SETGID SETUID
  SYS_CHROOT (10). Apple's VM has no no-new-privileges; there prime drops SETPCAP,
  MKNOD and AUDIT_WRITE and keeps the same ten plus NET_RAW (11), which ping needs.
  That needs Apple container 0.12.0 or newer: an older one refuses --cap-drop, so
  prime starts the space without the drops (and says so once); update container.
  What that allows: dpkg/apt/chown/npm -g, su and useradd, ports below 1024,
  chroot, setcap and 'unshare -r' (nested podman, bubblewrap). What it does not:
  changing the bounding set (capsh --drop) and, on Apple, mknod. On podman, a
  'ping' that relies on the file capability NET_RAW does not run (as before: the
  space never had NET_RAW); use ping through ICMP sockets, or its setuid form.
  If the runtime cannot enforce cgroups (rootless podman without systemd, WSL2),
  create refuses unless --allow-no-limits is passed.
  The MCP server needs a random per-space token (and an exposed space the gateway
  device token). Each is a 0600 file on the host, mounted read-only at
  /run/prime, which prime deletes once the space is ready. The tool server is
  given the path (--token-file, --gateway-token-file), reads it once and keeps
  the value in memory. So neither is in the container config, 'inspect' output,
  the command line ('ps', 'podman top'), the environment of any process
  (/proc/<pid>/environ), or the environment of a tool's shell, job or MCP server
  (a short list of variables). The 'run' tool's code gets the server's environment
  without prime's own credentials (PRIME_* tokens, keys and the vault file); any
  other variable the server was started with still reaches it.
  NOT protected: what runs in the space runs as root and shares its processes
  with the tool server, so code you run there may read its memory; the connect
  URL of an exposed space carries the gateway device token (treat it as a
  password); and a container made by an older prime (a persistent space, or
  one whose image is older and does not read token files) keeps its old script,
  with the token in the tool server's argument and the gateway token in its
  environment, until 'prime spaces upgrade' (or 'prime update' for a fleet)
  makes it again.
  Online spaces have NAT: they reach the internet and host services on 0.0.0.0.
  --offline puts a space on an internal network (Apple internal vmnet or podman
  internal): no internet, but the host can still reach it.
  WSL2 without systemd: enable systemd, or install crun - prime then forces
  engine.runtime=crun and retries with --cgroups=disabled (no limits: refused
  unless --allow-no-limits). runc cannot do NoCgroups, and podman has no
  per-container --runtime flag. Spaces created before limit/token tracking must
  be recreated (or started with --allow-no-limits) so both guarantees apply.

VAULTS AND RUN
  prime spaces create --vault acme (repeatable) or --vault-all assigns companies.
  The space's MCP server gains a run tool: JavaScript with tools.<name>({...}),
  values.<name>, secrets.<name> and codes.<name> ({code, expires_at}). Secrets
  are placeholders inside the sandbox. Values are local; secrets and codes stay
  in a host-side broker, and tools.http is the only operation allowed to use
  them: the broker checks the secret/code --allow-host list, substitutes the
  real value, and redacts the response. Secret/code requests must use https,
  and every secret/code on the request must allow that host. Local shell/file
  tools reject placeholders. codes.<name> is a placeholder object; the broker turns it into
  the current TOTP code at request time. The broker starts on demand and exits
  after the last space scope idles. Manage it with 'prime vaults status'.
  Manage entries with 'prime vaults --help'.

ENTER
  prime spaces enter <name> opens an interactive shell in a running space (root
  inside the rootless container, not on the host). Pass a command after -- to
  run it instead; --shell changes the default /bin/bash.

TOP
  prime spaces top <name> opens a live activity monitor: container cpu/memory/io,
  and a process list from inside the space (ps), sorted by cpu. It refreshes every
  2 seconds; press q or Ctrl-C to quit. --once prints a single snapshot, --json
  returns it as data, --interval and --limit adjust the refresh and row count.
  Commands that carry the space token are redacted. It also shows the disk the
  space takes (podman/docker): the container's writable layer plus its work
  volume, read when it starts and every 30 seconds (not on Apple's runtime).

IMAGES
  A space image carries labels that say its version, its variant (full or
  slim) and the tools it has. They are read once per image digest and kept: an
  image named by digest is not inspected again, a tag is inspected at each
  create or start. An image without labels (an older one) is probed as it
  always was.
  --image slim is the smaller image (no bun, git, python3, ssh, perl). A create
  on it installs nothing and says which tools are missing, so a --setup script
  that uses git, python3 or bun fails there. --image full is the default.
  'prime spaces upgrade' keeps the variant a space was made with; show and
  list --json report it (variant).
  prime spaces prune-images deletes the prime-space images that no space uses.
  An image any space refers to (running or stopped) is kept, and so is the
  image of this build. It only lists them unless --yes is given; --json prints
  the plan (or the result with --yes).

DOCTOR
  prime spaces doctor reports the runtime, systemd, cgroups and the limits of
  each space. For rootless podman it also warns when the user's storage looks
  wrong: another graph root or run root, several aardvark-dns, one in the
  host's own network namespace, or podman's rootless-netns directory empty or
  partial while containers run (new starts then fail with "failed to mount ...
  rootless netns"). The spaces' DNS goes through one aardvark-dns per user.
  It prints a repair that stops nothing first; stopping every space and
  starting them again is the last resort (an ephemeral space loses /root/work
  when it stops). The repairs are printed, never run.

UPGRADE
  prime spaces upgrade <name> recreates the space's container on the image of
  this build, so that it gets what the build brings (for one, a push root at
  /root/work for 'prime devices push'). WARNING: anything outside /root/work is
  LOST: installed packages, files in /root, running jobs. /root/work is kept (a
  persistent space keeps its volume); an ephemeral space discards it too, and one
  whose container still exists needs --discard-work. The token, port, network,
  limits, consent and the space's identity are kept. A space in a fleet is moved
  by 'prime update'.
  Everything that can fail (the image, the volume, the exposure, the port) is
  checked before the container is removed. The command asks [y/N] at a terminal;
  without one it needs --yes (--json implies it). If it stops half way, run it
  again. --allow-rootful and --allow-no-limits add consent, and never take it away.
  If the space's anonymous device has expired, a new one is registered: callers
  must connect to it and pin its key again.

OPTIONS (create)
  --name <name>       space name (default: a generated device id)
  --persistent        keep /root/work and the container across stop/start
  --image <image>     slim, full or an image reference; default full: the image
                      published with this release, by digest
                      (ghcr.io/tuanm/prime-space@sha256:...)
  --cpus <n>          default 2
  --memory <size>     default 4g, e.g. 512m, 2g
  --offline           internal network only (no internet), host still connects
  --expose            publish through the gateway as an anonymous device; the
                      create returns once it is registered, the tunnel comes up
                      a few seconds later (--wait-online waits for it)
  --fleet <id>        put the space in this fleet; it joins and takes its place
  --code <code>       invite code, when joining a fleet that already exists (- reads it at a prompt that does not echo; a code names its fleet: no --fleet needed)
  --vault <company>   let the run tool use a company's values/secrets/codes (repeatable)
  --vault-all         assign every vault company
  --vault-kind <k>    limit to values, secrets or codes (repeatable)
  --trusted           deprecated; the broker keeps secrets out of every space
  --gateway <url>     gateway for --expose
  --runtime <rt>      apple|podman|docker
  --allow-rootful     permit rootful docker (not recommended); a later start without it takes it back
  --allow-no-limits   accept a space without enforced cpu/memory limits; a later start without it takes it back

EXAMPLES
  prime spaces create --name dev                    # ephemeral, 2 cpu, 4g
  prime spaces create --name work --persistent      # keeps /root/work
  prime devices list                                # the space shows up local
  prime tools call dev.bash '{"cwd":"/root/work","command":"uname -a"}'
  prime spaces stop dev                             # deletes the container state
  prime spaces start work                           # resumes the persistent space
  prime spaces delete work                          # container, volume, device entry
  prime spaces doctor                               # rootless? systemd? crun? limits?
  prime spaces create --name lean --image slim      # the smaller image: no bun, git, python3, ssh
  prime spaces prune-images                         # which images no space uses (add --yes to delete)
  prime spaces upgrade dev                          # new image; /root/work kept, the rest of the container is lost
  prime spaces enter dev                            # interactive shell inside the space
  prime spaces enter dev -- cat /etc/os-release     # or run one command
  prime spaces top dev                              # live cpu/mem/processes (q quits)
  prime spaces create --name pub --expose           # reachable through the gateway
  prime spaces create --name dev --fleet acme      # the space joins the fleet
  prime fleets create acme                          # a fleet that is signed from the start
  prime fleets invite acme                          # the operator mints a code (single use, 10 minutes)
  prime spaces create --name w2 --code -            # on the other machine: paste the code at the prompt
  prime fleets sync --space w2                      # the replica catches up
`;
export function rootHelp(): string {
  return ROOT;
}

export function helpFor(topic: string | undefined, sub: string | undefined): string | undefined {
  if (!topic) return ROOT;
  if (topic === "devices") return DEVICES;
  if (topic === "tools") return TOOLS;
  if (topic === "call") return TOOLS;
  if (topic === "files" || topic === "upload" || topic === "download") return FILES;
  if (topic === "mails" || topic === "mail") return MAILS;
  if (topic === "spaces") return SPACES;
  if (topic === "fleets") return FLEETS;
  if (topic === "vaults") return VAULTS;
  if (topic === "update" || topic === "upgrade") return UPDATE;
  if (topic === "connect") return CONNECT;
  if (topic === "serve") return SERVE;
  if (topic === "code-mcp") return CODE_MCP;
  if (topic === "service") return SERVICE;
  if (topic === "help") return `${ROOT}\n${dim("Usage: prime help [connect|serve|service|devices|tools|files|mails|spaces|fleets|vaults|call|update|code-mcp]")}`;
  void sub;
  return undefined;
}

/** One-line usage hint shown when a command is invoked incorrectly. */
export function usageLine(topic: string, sub?: string): string {
  if (topic === "fleets") {
    if (sub === "create") return "Usage: prime fleets create <fleet-id> [--no-caller] [--witness <url>] [--sso | --no-sso]";
    if (sub === "secure") return "Usage: prime fleets secure <fleet-id> [--yes --expect <n>] [--wait <time>] [--without <id,...>] [--accept <device>=<fp>] [--compare] [--no-caller] [--witness <url>]";
    if (sub === "invite") return "Usage: prime fleets invite <fleet-id> [--caller | --viewer | --role <member|viewer>] [--label <text>] [--ttl <time>] [--approve] [--wait | --no-wait] [--list]";
    if (sub === "join") return "Usage: prime fleets join --code - [--space <name>] [--label <label>] [--no-service] [--no-enrol] [--new-caller-key]      (the old kind of code: prime fleets join <fleet-id> --code <code>)";
    if (sub === "approve") return "Usage: prime fleets approve <fleet-id> --member <id> [--viewer | --role <member|viewer>] [--key <fingerprint>] [--signing-key <fingerprint>]";
    if (sub === "remove") return "Usage: prime fleets remove <fleet-id> --member <id> [--key-change|--revoke]";
    if (sub === "revoke-device") return "Usage: prime fleets revoke-device <fleet-id> <device-id> [--owner-key <file>] | --list      (an anonymous device that was in this fleet and in no other; its owner key signs it where the roster is signed)";
    if (sub === "rotate-key") return "Usage: prime fleets rotate-key <fleet-id> --space <name>";
    if (sub === "push") return "Usage: prime fleets push <fleet-id> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--force] [--allow-secret <glob>]... [--resume <pushId>] [--abort <pushId>]      |  prime fleets push <fleet-id> --clear <pushId> [--space <name>] [--discard]      (--clear: what to do when 'prime fleets status' says a push holds the space; local to the member's host, and only an anomaly is cleared by hand: the other holds clear themselves)";
    if (sub === "witness") return "Usage: prime fleets witness <set|status|clear> <fleet-id> --space <name> [--witness <url> | --clear] [--check]";
    return "Usage: prime fleets <create|secure|invite|join|approve|pending|members|remove|leave|revoke|rotate-key|set|push|status> [args]";
  }
  if (topic === "devices") {
    if (sub === "connect") return "Usage: prime devices connect <device-id> [--token <t>] [--gateway <url>] [--expect-key <keyId>]";
    if (sub === "push") return "Usage: prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--expect-key <keyId>] [--json]\n       prime devices push <device> --resume <pushId> | --abort <pushId>";
    if (sub === "disconnect") return "Usage: prime devices disconnect <device-id>";
    if (sub === "status") return "Usage: prime devices status <device-id>";
    if (sub === "list") return "Usage: prime devices list";
    if (sub === "rotate-code") return "Usage: prime devices rotate-code <device-id> [--operator] [--gateway <url>]";
    return "Usage: prime devices <connect|disconnect|status|list|rotate-code|push> [args]";
  }
  if (topic === "update" || topic === "upgrade") return "Usage: prime update [--check] [--force] [--to <path>]";
  if (topic === "connect") return "Usage: prime connect [--gateway <url>] [--new] [-- <device flags>]";
  if (topic === "serve") return "Usage: prime serve [<device-id>...] [--port <n>] [--host <addr>] [--push-root <dir>]...";
  if (topic === "vaults") {
    if (sub === "set") return "Usage: prime vaults set <company> <value|secret|code> <name> [--value <v> | --stdin | --uri <otpauth://...>]";
    if (sub === "assign") return "Usage: prime vaults assign <space> <company...> [--all] [--clear]";
    return "Usage: prime vaults <init|company|set|list|get|code|rm|assign|status> [args]";
  }
  if (topic === "spaces") {
    if (sub === "create") return "Usage: prime spaces create [--name <name>] [--persistent] [--cpus <n>] [--memory <4g>]";
    if (sub === "list") return "Usage: prime spaces list [--json]";
    if (sub === "logs") return "Usage: prime spaces logs <name>";
    if (sub === "top") return "Usage: prime spaces top <name> [--once] [--json] [--interval <s>] [--limit <n>]";
    if (sub === "doctor") return "Usage: prime spaces doctor [--json]";
    if (sub === "prune-images") return "Usage: prime spaces prune-images [--yes] [--json]      (without --yes nothing is deleted)";
    if (sub === "upgrade") return "Usage: prime spaces upgrade <name> [--yes] [--discard-work] [--allow-rootful] [--allow-no-limits] [--gateway-token <token>] [--json]      (anything outside /root/work is lost)";
    return "Usage: prime spaces <create|start|stop|delete|list|logs|doctor|prune-images|top|upgrade> [args]";
  }
  if (topic === "files" || topic === "upload" || topic === "download") {
    if (sub === "list") return "Usage: prime files list [--device <id>] [--json]";
    if (sub === "upload") return "Usage: prime files upload <path> [--name <name>] [--expiry-days <n>] [--key <key>] [--e2ee]";
    if (sub === "download") return "Usage: prime files download <id|name> [-o <path>] [--key <key>] [--resume] [--e2ee-key-file <path>]";
    return "Usage: prime files <list|upload|download> [args]";
  }
  if (topic === "mails" || topic === "mail") {
    if (sub === "address") return "Usage: prime mails address [--tag <t>] [--json]";
    if (sub === "list") return "Usage: prime mails list [--from <addr|@domain>] [--subject <text>] [--tag <t>] [--since <30m|2h|1d|ISO>] [--unseen] [--sent] [--limit <n>] [--before <id>] [--json]";
    if (sub === "view") return "Usage: prime mails view <id> [--text | --headers | --raw] [--json]";
    if (sub === "send") return "Usage: prime mails send --to <addr>... [--cc <addr>...] --subject <text> [--body <text> | --body-file <path> | (stdin)] [--tag <t>] [--reply <id>] [--json]";
    if (sub === "rm") return "Usage: prime mails rm <id>... | (--all --yes | --older-than <2d>) [--sent] [--json]";
    if (sub === "wait") return "Usage: prime mails wait [--from <addr>] [--subject <text>] [--tag <t>] [--since <dur>] [--timeout <ms|2m>] [--interval <ms|3s>] [--otp | --extract <regex>] [--allow-unauthenticated] [--json]";
    if (sub === "e2ee") return "Usage: prime mails e2ee [status | enable | rotate | disable] [--json]";
    return "Usage: prime mails <address|list|view|send|rm|wait|e2ee> [args]";
  }
  if (topic === "tools" || topic === "call") {
    if (sub === "list") return "Usage: prime tools list <device-id>";
    if (sub === "view") return "Usage: prime tools view <device-id>.<tool-id>";
    if (sub === "call") return "Usage: prime tools call <device-id>.<tool-id> [<arguments-json>]";
    return "Usage: prime tools <list|view|call> [args]";
  }
  return "Usage: prime [command] [options]";
}

export const TOPIC_HINT = `Run '${cyan("prime --help")}' for the command list.`;
