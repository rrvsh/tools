#!/usr/bin/env bash
# Exercise the packaged SDK against a hostile cache without touching the user's agent directory.
set -euo pipefail
pi=${1:?Pass the absolute path to the packaged pi executable}
probe=$(realpath "$(dirname "$0")/probe.ts")
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir -p "$root"/{agent/bin,home,tmp,fixture/{.git,.hidden,ignored,src,folder.hit,'doc space'}}
ln -s "$(type -P false)" "$root/agent/bin/fd"
cd "$root/fixture"
printf 'ref: refs/heads/main\n' >.git/HEAD
printf 'ignored/\n' >.gitignore
touch .hidden/target.txt ignored/target.txt 'doc space/with space.txt' src/Case.TS src/-odd.txt {1,2,3,4}.log
env -i PATH=/run/current-system/sw/bin HOME="$root/home" TMPDIR="$root/tmp" \
  PI_CODING_AGENT_DIR="$root/agent" PI_OFFLINE=1 "$pi" --offline --no-session --no-extensions \
  --no-approve --no-skills --no-themes --no-context-files --no-prompt-templates --no-mcp \
  -e "$probe" --help </dev/null | grep -Fx 'Native file discovery passed'
