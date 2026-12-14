#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 || -z $1 || -z $2 || ! $3 =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Usage: bash scripts/rb-exact.sh HOST BRANCH FULL_COMMIT_SHA' >&2
  exit 2
fi
cd "$(dirname "$0")/.."

check_checkout() {
  local host branch revision changes
  host=$(hostname -s)
  branch=$(git branch --show-current)
  revision=$(git rev-parse HEAD)
  # Keep the assignment separate: a failed git status can also print nothing.
  changes=$(git status --porcelain=v1 --untracked-files=normal)
  if [[ $host != "$1" || $branch != "$2" || $revision != "$3" ]]; then
    printf 'Expected %s %s %s, found %s %s %s\n' "$1" "$2" "$3" "$host" "$branch" "$revision" >&2
    exit 1
  fi
  if [[ -n $changes ]]; then
    printf 'Dirty checkout:\n%s\n' "$changes" >&2
    exit 1
  fi
}

switch_checked() {
  local host=$1 branch=$2 revision=$3 platform=$4
  shift 4
  check_checkout "$host" "$branch" "$revision"
  just format-nix
  just lint-nix
  just check-nix
  # rb would repeat the mutating steps after the final gate.
  check_checkout "$host" "$branch" "$revision"
  nh "$platform" switch --hostname "$host" "$@"
  if [[ $platform == os ]]; then
    just clear-systemd-boot-entry-overrides
  fi
}

check_checkout "$@"
system=$(uname -s)
case $system in
  Linux) platform=os ;;
  Darwin) platform=darwin ;;
  *) echo 'Unsupported rebuild platform' >&2; exit 1 ;;
esac
printf 'Rebuilding %s from %s at %s\n' "$@"
sudo -n true
readlink /run/current-system

# Pin both reads, even if the checkout moves between the gate and Nix opening it.
flake=(--accept-flake-config --no-update-lock-file --no-write-lock-file "git+file://$PWD?rev=$3")
# Pass arguments as data and leave a caller's script on stdin untouched.
nix develop "${flake[@]}" -c bash -euc "$(declare -f check_checkout switch_checked)"$'\nswitch_checked "$@"' \
  rb-exact "$@" "$platform" "${flake[@]}" </dev/null

readlink /run/current-system
check_checkout "$@"
