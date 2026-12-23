#!/usr/bin/env bash
set -euo pipefail

script="$(dirname "$0")/../agents/skills/zmx/scripts/kill-current.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Reject the old process-walking and signalling paths before running the helper.
if grep -Eq '(^|[;&|[:space:]])(ps|pkill|killall|kill)([[:space:]]|$)' <(grep -v '^exec zmx kill ' "$script"); then
    echo 'Unexpected process lookup or signal in session helper' >&2
    exit 1
fi
# Expose only Bash and a recording ZMX stub.
ln -s "$BASH" "$tmp/bash"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\\n" "$ZMX_SESSION_PREFIX" "$#" "$@" >>"$calls"' 'exit "${result:-0}"' >"$tmp/zmx"
chmod +x "$tmp/zmx"
export calls="$tmp/calls" ZMX_SESSION_PREFIX=other-
(
export PATH="$tmp"

for name in '' '--force' '*' '.' '../other' $'one\ntwo'; do
    if ZMX_SESSION="$name" "$script" 2>/dev/null; then exit 1; fi
done
if ZMX_SESSION=one "$script" two 2>/dev/null; then exit 1; fi
[[ ! -e $calls ]]

ZMX_SESSION='24 dec 26 03:42' "$script"
status=0
ZMX_SESSION=zmx result=42 "$script" || status=$?
[[ $status == 42 ]]
)
diff -u <(printf '\n2\nkill\n24 dec 26 03:42\n\n2\nkill\nzmx\n') "$calls"
