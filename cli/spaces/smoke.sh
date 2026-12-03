#!/bin/sh
# What a built space image must do, run against the image itself:
#
#   smoke.sh <full|slim> <image>        ENGINE=docker (default) or any CLI with docker's run/exec/rm
#
# It has no network use: the checks run the tools that are in the image, not what they could download.
set -eu

[ "$#" -eq 2 ] || { echo "usage: $0 <full|slim> <image>" >&2; exit 2; }
variant=$1
image=$2
engine=${ENGINE:-docker}
name="space-smoke-$$"
failed=0

check() { # <what> <command...>: the command's own exit status is the verdict
  what=$1
  shift
  if "$@" >/dev/null 2>&1; then echo "ok   $what"; else echo "FAIL $what"; failed=1; fi
}
# A shell in the image, started the way 'prime spaces' starts one: its own entrypoint, the script as the command.
inimage() { "$engine" run --rm --entrypoint /bin/sh "$image" -c "$1"; }
cleanup() { "$engine" rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

common="bash curl wget jq rg unzip tini awk find grep sed ps"
check "the shared tools are on the PATH" inimage "for t in $common; do command -v \$t >/dev/null || exit 1; done"
check "prime is there and runs" inimage "/usr/local/bin/prime --version | grep -q '^prime '"
check "PRIME_SPACE and the work directory" inimage '[ "$PRIME_SPACE" = 1 ] && [ "$(pwd)" = /root/work ]'
check "the package list is kept" inimage 'test -s /usr/share/prime-space/packages'

case "$variant" in
  slim)
    check "no git, ssh, python3 or bun" inimage '! command -v git && ! command -v ssh && ! command -v python3 && ! command -v bun && ! command -v bunx'
    ;;
  full)
    check "git, ssh and python3" inimage 'git --version && command -v ssh && python3 --version'
    # A real bun, the version inside prime, in the usual place and on the PATH of a shell that reads no profile.
    check "bun is the runtime inside prime, and bunx is bun" inimage 'v=$(bun --version) && [ -n "$v" ] && [ "$v" = "$(BUN_BE_BUN=1 /usr/local/bin/prime --version)" ] && [ "$(bunx --version)" = "$v" ] && [ "$(readlink -f "$(command -v bun)")" = /root/.bun/bin/bun ]'
    check "bun add -g lands on the PATH" inimage '[ "$BUN_INSTALL" = /root/.bun ] && printf "#!/bin/sh\necho global-ok\n" > /root/.bun/bin/acme-tool && chmod +x /root/.bun/bin/acme-tool && [ "$(sh -c acme-tool)" = global-ok ]'
    check "a login shell finds bun and a global install" inimage 'printf "#!/bin/sh\necho global-ok\n" > /root/.bun/bin/acme-login && chmod +x /root/.bun/bin/acme-login && bash -lc "command -v bun && [ \"\$(acme-login)\" = global-ok ]"'
    check "bun run" inimage 'cd /tmp && echo "console.log(1 + 1)" > a.ts && [ "$(bun run a.ts)" = 2 ]'
    check "bun test" inimage 'cd /tmp && echo "import {test,expect} from \"bun:test\"; test(\"x\",()=>{expect(1).toBe(1)})" > a.test.ts && bun test'
    # What leaked before: a bun-compiled program that bun starts runs as itself, not as bun.
    check "a compiled program run by bun is itself" inimage 'cd /tmp && echo "console.log(\"itself\")" > c.ts && bun build --compile c.ts --outfile c.out >/dev/null && [ "$(bun -e "console.log(Bun.spawnSync([\"/tmp/c.out\"]).stdout.toString().trim())")" = itself ]'
    ;;
  *) echo "unknown variant: $variant" >&2; exit 2 ;;
esac

# The image started with no command of its own must not serve without a token, and must say why.
nocmd() { out=$("$engine" run --rm "$image" 2>&1) && return 1; echo "$out" | grep -q PRIME_SPACE_TOKEN; }
check "no token: it stops and names the variable" nocmd

# With one it serves: the same ping the CLI waits for.
"$engine" run -d --name "$name" -e PRIME_SPACE_TOKEN=acme-token "$image" >/dev/null
served=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if "$engine" exec "$name" curl -fsS -o /dev/null -X POST -H 'authorization: Bearer acme-token' -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' http://127.0.0.1:7777/mcp 2>/dev/null; then served=1; break; fi
  sleep 1
done
if [ "$served" = 1 ]; then echo "ok   with a token it serves"; else echo "FAIL with a token it serves"; failed=1; fi
check "the tool server runs under tini" "$engine" exec "$name" sh -c "ps -o args= -p 1 | grep -q '^/usr/bin/tini'"

exit "$failed"
