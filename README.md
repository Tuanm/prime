# Prime

**A light toolkit for secure execution environments.**

[![CI](https://github.com/Tuanm/prime/actions/workflows/ci.yml/badge.svg)](https://github.com/Tuanm/prime/actions/workflows/ci.yml)

Any machine becomes a buddy in your team: its files and its shell, reachable from
anywhere, with nothing opened to the network. A few of them can be one team - a
fleet. A space is a workspace you can make in a moment, keep for as long as you
like, and put in a fleet.

```mermaid
flowchart LR
  you[You] --> gw[Gateway]
  gw --> buddy[Buddy on a machine]
  gw --> fleet[Fleet]
  fleet --> space[Space]
  fleet --> space2[Space]
  gw --> files[(Shared files)]
  gw --> vault[(Vault)]
```

The gateway never opens a port on your machine. The machine makes one connection
out, and it lasts only while the machine is running. Everything else - a client, a
browser page, another machine - comes in through the gateway.

## Start

Three commands and a page:

```bash
prime connect                        # this machine, as a buddy
prime connect --id my-laptop         # ...or a named one, on the gateway
prime files upload report.pdf        # hand a file to someone
```

Then open `/connect` for the download button and the platform list, `/files` to
manage what this machine holds, `/mails` for its mailbox, `/sandbox` for a tool that runs in the page, and
`/join` for what a fleet is.

## What you can do

### Reach a machine from anywhere

```bash
prime tools list my-laptop           # what it exposes
prime tools call my-laptop.bash '{"command":"git status"}'
prime serve                          # every buddy as one server, for a client that knows one
```

A buddy exposes its files, its shell, search, jobs and a preview window. A tool
call can run for minutes: the connection survives, and a call whose client went
away is cleaned up instead of leaking.

### Share a file

```bash
prime files upload report.pdf        # prints a link
prime files list                     # sizes, dates, protection
prime files download report.pdf -o copy.pdf
```

A link can carry a key, passed as a request header - never in the URL - so it
cannot leak through an access log. Two hundred mebibytes per file, seven days,
five files and five hundred mebibytes per buddy. Expired files are deleted, not
listed.

### Get mail

```bash
prime mails address                  # this buddy's address
CODE=$(prime mails wait --tag gh --otp)   # a sign-in code sent to the +gh address
prime mails send --to you@example.com --subject "Done" --body "All green."
```

A registered buddy has a mailbox that keeps its mail for seven days. What it
reads is treated as untrusted: stripped of terminal tricks and fenced, for the
agent that reads it. See [docs/mail.md](docs/mail.md).

### Run a space

```bash
prime spaces create --name dev                 # ephemeral: stop wipes it
prime spaces create --name work --persistent   # keeps /root/work across stop and start
prime spaces list
prime spaces top dev                           # live cpu, memory and disk
prime spaces create --name lean --image slim   # smaller image: no bun, git, python3, ssh
```

A space is a rootless Linux container with its own network and its own limits. On
macOS it runs in Apple's container micro-VM, on Linux in rootless podman, so root
inside a space is not root on the machine. Nothing of your filesystem is mounted
into it and no docker socket is shared with it.

The space image is `ghcr.io/tuanm/prime-space`, in a full variant (git, ssh,
python3 and bun, the same bun version as the `prime` inside) and a slim one
(`:<version>-slim`, without those four, about 90 MiB to pull). Both are signed
with cosign (keyless, by the release workflow, cosign 3 or newer; images from
before the slim variant are unsigned):

```bash
cosign verify \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/Tuanm/prime/\.github/workflows/release-cli\.yml@refs/tags/prime-v' \
  ghcr.io/tuanm/prime-space:<version>  # a "+" in a version is "_" in the tag
```

### Keep a secret

```bash
prime vaults init                          # once, per machine
prime vaults company add acme
prime vaults set acme secret api_token --stdin
prime vaults list acme
prime vaults code acme two_factor          # a TOTP code, current
```

A vault is encrypted at rest and belongs to a space: the run tool opens it for a
single call and the value never appears in the command line.

### Put them in a fleet

```bash
prime fleets create acme                       # the operator makes the fleet, signed from the start
prime spaces create --name work --fleet acme   # this machine's space joins it
prime fleets invite acme                       # on the operator's machine: a code that works once, for ten minutes
prime spaces create --name s --code -          # on another machine: paste the code at the prompt
prime fleets members acme
```

A fleet is one piece of work kept in step on several machines. One of them is in
charge at any moment, the others keep an identical copy, and if the one in charge
goes quiet another takes over with the work already there. A job sent to the fleet
reaches whichever one is answering.

## Use cases

- **A build machine you can only reach through the gateway.** Connect it once,
  call its shell from a laptop in a café, share the artifact with a link.
- **Three machines, one project.** A fleet keeps the same repository on each; a
  long job started on one carries on where it lands when that machine goes to
  sleep.
- **A tool that runs in a page.** `/sandbox` runs the JavaScript you write with no
  access to your cookies or storage - handy on a machine you do not trust.
- **A throwaway Linux box.** `prime spaces create --name dev` in a second, gone
  when you stop it.

## Security, in short

- Nothing listens on your machine; the only connections are ones it makes.
- Every request carries an id and a token, checked before anything moves; the
  gateway's storage holds only a fingerprint of each token, never the token.
- Hosted MCP clients can authorize with OAuth 2.1 (`/oauth/*`); local clients can
  add `prime serve --e2ee` so the gateway only relays HPKE-sealed calls and the
  device verifies the client's Ed25519 signature itself. That envelope also works
  over the legacy SSE transport and for device push calls.
- Files upload with `prime files upload --e2ee` are encrypted on the client,
  metadata included; a registered mail key seals incoming stored mail to the
  device (`prime mails e2ee enable`; SMTP receipt and external send still cross
  the gateway in plaintext, and listing metadata stays visible).
- What the gateway stores for a space is sealed for that space's key.
- A space is rootless, in its own network, with no host folder and no socket.

The [Security page](https://prime.tuanm.workers.dev/security) says it at length,
including what it does not do: nothing here helps with a machine that is already
compromised.

## Who it is for

An operator who keeps a few machines and wants them reachable without a VPN or an
open port, or who wants a disposable Linux box with an encrypted vault. The admin
page at `/admin` is the console: who is connected, who is in which fleet, what the
month has cost.

## Where to read more

- [Join](https://prime.tuanm.workers.dev/join) - what a fleet is, with a picture
- [Security](https://prime.tuanm.workers.dev/security) - what it does, and what it cannot
- [docs/e2ee.md](docs/e2ee.md) - the E2EE tiers, keys, wire formats, and their boundaries
- [docs/fleets.md](docs/fleets.md) - fleets in detail: the lease, joining, failure
- [docs/mail.md](docs/mail.md) - the mailbox: commands, limits, safety, and the operator's setup
- [cli/README.md](cli/README.md) - the `prime` CLI: install, commands, configuration
- [cli/SERVER.md](cli/SERVER.md) - the buddy on the machine: flags and behaviour
- [api/README.md](api/README.md) - the gateway: endpoints, security, configuration

## Building it

```bash
cd api && npm test                    # the gateway
cd cli && bun run test                # the CLI and the buddy
```

CI runs the suite of whichever part changed, on the platforms it supports.
