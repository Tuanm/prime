# The codespace images for "prime spaces": a minimal Linux with the bundled device buddy, already running as a
# local (no gateway) MCP server on 7777. Two targets from one file:
#
#   full  the tool set a space has always had (git, ssh, python3, bun ...)       ghcr.io/tuanm/prime-space:<version>
#   slim  no git/perl, ssh or python3: about half the size to pull               ghcr.io/tuanm/prime-space:<version>-slim
#
#   docker buildx build --target full|slim --build-arg BIN=<prime binary in the context> --build-arg VERSION=<version> ...
#
# By digest (debian:bookworm-slim at the time of pinning): a tag that is moved changes nothing here. The apt packages
# on top come from the bookworm mirrors at build time and are NOT pinned to a snapshot (see /usr/share/prime-space/packages
# in the image for what a given build got); the reason is in the release workflow.
ARG BASE=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# ---- what both variants have: the packages, bun, and how the tool server starts (`full` builds on them, so its layers are shared) ----
FROM ${BASE} AS slim-tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl coreutils findutils grep sed gawk procps \
      unzip wget jq ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /usr/share/prime-space \
 && dpkg-query -W -f '${Package} ${Version}\n' > /usr/share/prime-space/packages

# Where the tool server runs and how it is started: the same in both variants (these lines are config, not layers).
WORKDIR /root/work
ENV HOME=/root
# Marks the tool server as a space's: --push-root /root/work does not make it enforce caller-auth from the start (as a host device's does).
ENV PRIME_SPACE=1
# tini is PID 1: the tools of a space leave orphans (a browser, a build service, background jobs), and the tool
# server does not reap them, so without an init they pile up as zombies until the process limit stops every tool.
# 'prime spaces' starts the container with its own entrypoint and command, which run under the same tini.
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
# Run by hand, the image starts the tool server with the token in PRIME_SPACE_TOKEN, and says so when there is none:
# a tool server on 0.0.0.0 never starts without a token. Nothing secret is baked in.
CMD ["/bin/sh", "-c", "[ -n \"$PRIME_SPACE_TOKEN\" ] || { echo 'prime-space: set PRIME_SPACE_TOKEN (the MCP token of the tool server) to start it' >&2; exit 64; }; exec /usr/local/bin/prime code-mcp --bind 0.0.0.0 --port 7777 --token \"$PRIME_SPACE_TOKEN\""]

# bun is not installed a second time: the prime binary is a bun executable, and acts as the bun command line when
# BUN_BE_BUN is set (run, install, test, x, build ... checked with the release binary). So `bun` is the same version
# the tool server runs on, and costs a few bytes, not a 100 MiB copy. 'bun upgrade' would overwrite prime with a
# different bun, so it is refused. Only the variable does it: a symlink named bun (argv0) runs prime as prime. Both
# variants have it, since it costs nothing.
RUN printf '%s\n' \
      '#!/bin/sh' \
      '# bun is the runtime built into /usr/local/bin/prime: prime acts as the bun command line when BUN_BE_BUN is set.' \
      'case "${1-}" in upgrade) echo "bun upgrade is not available here: bun is the runtime inside /usr/local/bin/prime and moves with prime" >&2; exit 1 ;; esac' \
      'export BUN_BE_BUN=1' \
      'exec /usr/local/bin/prime "$@"' > /usr/local/bin/bun \
 && printf '%s\n' \
      '#!/bin/sh' \
      '# bunx is "bun x": see /usr/local/bin/bun.' \
      'export BUN_BE_BUN=1' \
      'exec /usr/local/bin/prime x "$@"' > /usr/local/bin/bunx \
 && chmod 0755 /usr/local/bin/bun /usr/local/bin/bunx

# ---- what only `full` has --------------------------------------------------------------------------------------
FROM slim-tools AS full-tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client python3 \
 && rm -rf /var/lib/apt/lists/* \
 && dpkg-query -W -f '${Package} ${Version}\n' > /usr/share/prime-space/packages

# ---- the targets -----------------------------------------------------------------------------------------------
# The binary and the labels come last, so the package layers above are cached from one release to the next.
FROM slim-tools AS slim
ARG BIN=prime-linux-arm64
ARG VERSION=0.0.0-dev
# What this image provides, as the commands on the PATH: the CLI reads it to know a space needs no probe or install.
ARG TOOLS="awk bash bun bunx curl find grep jq ps rg sed tini unzip wget"
COPY --chmod=0755 ${BIN} /usr/local/bin/prime
RUN for tool in $TOOLS; do command -v "$tool" >/dev/null || { echo "slim: $tool is not in the image" >&2; exit 1; }; done \
 && /usr/local/bin/prime --version && bun --version && bunx --version
LABEL org.opencontainers.image.source="https://github.com/Tuanm/prime" \
      org.opencontainers.image.description="prime codespace (slim): the tool server, bun and a minimal toolbox" \
      org.opencontainers.image.version="${VERSION}" \
      dev.tuanm.prime.version="${VERSION}" \
      dev.tuanm.prime.space.variant="slim" \
      dev.tuanm.prime.space.tools="${TOOLS}"

FROM full-tools AS full
ARG BIN=prime-linux-arm64
ARG VERSION=0.0.0-dev
ARG TOOLS="awk bash bun bunx curl find git grep jq ps python3 rg sed ssh tini unzip wget"
COPY --chmod=0755 ${BIN} /usr/local/bin/prime
RUN for tool in $TOOLS; do command -v "$tool" >/dev/null || { echo "full: $tool is not in the image" >&2; exit 1; }; done \
 && bun --version && bunx --version
LABEL org.opencontainers.image.source="https://github.com/Tuanm/prime" \
      org.opencontainers.image.description="prime codespace: the tool server and a full toolbox (git, ssh, python3, bun)" \
      org.opencontainers.image.version="${VERSION}" \
      dev.tuanm.prime.version="${VERSION}" \
      dev.tuanm.prime.space.variant="full" \
      dev.tuanm.prime.space.tools="${TOOLS}"
