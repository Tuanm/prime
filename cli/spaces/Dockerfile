# The codespace images for "prime spaces": a minimal Linux with the bundled device buddy, already running as a
# local (no gateway) MCP server on 7777. Two targets from one file:
#
#   full  the tool set a space has always had (git, ssh, python3, bun ...)       ghcr.io/tuanm/prime-space:<version>
#   slim  no git/perl, ssh, python3 or bun: about half the size to pull          ghcr.io/tuanm/prime-space:<version>-slim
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

# ---- bun, the version prime is built with -------------------------------------------------------------------------
# The prime binary has the Bun runtime inside it (the release builds it with bun 1.4.4: the bun-version of the
# workflows), and the bun a space uses must be the same one. It is the official release zip, checked against the sha256
# that the release lists in its SHASUMS256.txt (the values below), never an installer script. Moving to another bun is
# a change of these three lines together with the bun-version of the workflows (a test compares them), and the build of
# `full` stops when the bun here and the runtime inside the prime it copies in differ.
FROM slim-tools AS bun-download
ARG TARGETARCH
ARG BUN_VERSION=1.4.4
ARG BUN_SHA256_AMD64=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c
ARG BUN_SHA256_ARM64=baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e
RUN case "$TARGETARCH" in \
      amd64) asset=bun-linux-x64; sum=$BUN_SHA256_AMD64 ;; \
      arm64) asset=bun-linux-aarch64; sum=$BUN_SHA256_ARM64 ;; \
      *) echo "bun: no release for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL --retry 3 -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${asset}.zip" \
 && echo "$sum  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp \
 && install -D -m 0755 "/tmp/$asset/bun" /out/bun

# ---- what only `full` has --------------------------------------------------------------------------------------
FROM slim-tools AS full-tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client python3 \
 && rm -rf /var/lib/apt/lists/* \
 && dpkg-query -W -f '${Package} ${Version}\n' > /usr/share/prime-space/packages

# bun in its usual place (/root/.bun, where `bun add -g` puts what it installs), on the PATH of every shell, with bun and bunx
# also linked into /usr/local/bin. A login shell starts from Debian's own PATH (/etc/profile resets it), so /etc/profile.d puts
# bun's directory back.
ENV BUN_INSTALL=/root/.bun
ENV PATH=/root/.bun/bin:$PATH
COPY --from=bun-download /out/bun /root/.bun/bin/bun
RUN ln -s bun /root/.bun/bin/bunx \
 && ln -s /root/.bun/bin/bun /usr/local/bin/bun \
 && ln -s /root/.bun/bin/bunx /usr/local/bin/bunx \
 && printf '%s\n' \
      'export BUN_INSTALL=/root/.bun' \
      'case ":$PATH:" in *:/root/.bun/bin:*) ;; *) export PATH="/root/.bun/bin:$PATH" ;; esac' > /etc/profile.d/bun.sh

# ---- the targets -----------------------------------------------------------------------------------------------
# The binary and the labels come last, so the package layers above are cached from one release to the next.
FROM slim-tools AS slim
ARG BIN=prime-linux-arm64
ARG VERSION=0.0.0-dev
# What this image provides, as the commands on the PATH: the CLI reads it to know a space needs no probe or install.
ARG TOOLS="awk bash curl find grep jq ps rg sed tini unzip wget"
COPY --chmod=0755 ${BIN} /usr/local/bin/prime
RUN for tool in $TOOLS; do command -v "$tool" >/dev/null || { echo "slim: $tool is not in the image" >&2; exit 1; }; done \
 && /usr/local/bin/prime --version
LABEL org.opencontainers.image.source="https://github.com/Tuanm/prime" \
      org.opencontainers.image.description="prime codespace (slim): the tool server and a minimal toolbox" \
      org.opencontainers.image.version="${VERSION}" \
      dev.tuanm.prime.version="${VERSION}" \
      dev.tuanm.prime.space.variant="slim" \
      dev.tuanm.prime.space.tools="${TOOLS}"

FROM full-tools AS full
ARG BIN=prime-linux-arm64
ARG VERSION=0.0.0-dev
ARG TOOLS="awk bash bun bunx curl find git grep jq ps python3 rg sed ssh tini unzip wget"
COPY --chmod=0755 ${BIN} /usr/local/bin/prime
RUN for tool in $TOOLS; do command -v "$tool" >/dev/null || { echo "full: $tool is not in the image" >&2; exit 1; }; done; \
    [ "$(bun --version)" = "$(BUN_BE_BUN=1 /usr/local/bin/prime --version)" ] \
      || { echo "full: bun $(bun --version) is not the runtime inside prime" >&2; exit 1; }
LABEL org.opencontainers.image.source="https://github.com/Tuanm/prime" \
      org.opencontainers.image.description="prime codespace: the tool server and a full toolbox (git, ssh, python3, bun)" \
      org.opencontainers.image.version="${VERSION}" \
      dev.tuanm.prime.version="${VERSION}" \
      dev.tuanm.prime.space.variant="full" \
      dev.tuanm.prime.space.tools="${TOOLS}"
