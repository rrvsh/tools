#!/usr/bin/env bash
set -euo pipefail

unknown() {
  printf 'unknown: %s\n' "$1" >&2
  exit 2
}

if [[ $# != 2 || ! $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ || ! $2 =~ ^[0-9a-f]{40}$ ]]; then
  unknown 'usage: bash scripts/verify-system.sh HOST FULL_COMMIT_SHA'
fi
host=$1
revision=$2
CDPATH='' cd "$(dirname "$0")/.." || unknown 'cannot locate checkout'
local_host=$(hostname -s) || unknown 'cannot read hostname'
[[ -n $local_host ]] || unknown 'empty hostname'
if [[ $host != "$local_host" ]]; then
  printf 'mismatch: expected host %s, local host %s\n' "$host" "$local_host"
  exit 1
fi

platform=$(uname -s) || unknown 'cannot read platform'
case $platform in
  Linux)
    output=nixosConfigurations.$host.config.system.build.toplevel.outPath
    name=nixos-system ;;
  Darwin)
    output=darwinConfigurations.$host.system.outPath
    name=darwin-system ;;
  *) unknown 'unsupported platform' ;;
esac

# Resolve an existing directory, not a dangling link or a profile generation.
active=$(realpath /run/current-system/.) || unknown 'cannot resolve /run/current-system'
store_path="^/nix/store/[0-9abcdfghijklmnpqrsvwxyz]{32}-$name-[a-zA-Z0-9+._?=-]+$"
[[ $active =~ $store_path ]] || unknown 'invalid active system path'

# Evaluate the commit, never HEAD or the working tree. No builds, including IFD.
expected=$(nix eval --raw --read-only --offline --option allow-import-from-derivation false \
  --no-update-lock-file --no-write-lock-file "git+file:.?rev=$revision#$output" </dev/null) \
  || unknown "cannot evaluate $output at $revision"
[[ $expected =~ $store_path ]] || unknown 'invalid evaluated system path'
printf 'host=%s revision=%s\nexpected=%s\nactive=%s\n' "$host" "$revision" "$expected" "$active"

config_revision=''
if [[ $platform == Darwin ]]; then
  # darwinRevision identifies nix-darwin itself, not this Tools commit.
  config_revision=$(darwin-version --configuration-revision) || unknown 'cannot read configurationRevision'
  [[ $config_revision =~ ^[0-9a-f]{40}$ ]] || unknown 'missing or unclean configurationRevision'
  printf 'configurationRevision=%s\n' "$config_revision"
fi
current=$(realpath /run/current-system/.) || unknown 'cannot recheck /run/current-system'
[[ $active == "$current" ]] || unknown 'active system changed during verification'
if [[ $active != "$expected" || ( $platform == Darwin && $config_revision != "$revision" ) ]]; then
  echo 'mismatch: active system differs from the requested revision'
  exit 1
fi
echo 'match: active system equals the requested system output'
