#!/usr/bin/env bash
set -euo pipefail

runner=$(command -v just)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export fixture_revision=0123456789abcdef0123456789abcdef01234567
export trace=$sandbox/trace

# No real Nix, host probes or switch commands on the recipe's PATH.
for tool in sh bash dirname; do
  ln -s "$(command -v "$tool")" "$sandbox/$tool"
done
cat >"$sandbox/mock" <<'MOCK'
#!/usr/bin/env bash
set -eu
case ${0##*/} in
  hostname) [[ $* == -s ]]; echo fixture ;;
  uname) [[ $* == -s ]]; echo "$fixture_platform" ;;
  realpath)
    [[ $* == /run/current-system/. ]]
    case $scenario in
      missing) exit 1 ;;
      malformed) echo /nix/store/not-a-system; exit ;;
      race) if [[ -s $trace ]]; then echo "$other"; exit; fi ;;
    esac
    echo "$fixture_active" ;;
  nix)
    echo "$*" >>"$trace"
    case $scenario in
      failed-eval) echo "$fixture_active"; exit 1 ;;
      empty-eval) exit 0 ;;
      malformed-eval) echo "$fixture_active.drv/extra" ;;
      wrong-path) echo "$other" ;;
      *) echo "$fixture_active" ;;
    esac ;;
  darwin-version)
    [[ $* == --configuration-revision ]]
    case $scenario in
      missing-revision) exit 1 ;;
      null-revision) echo null ;;
      dirty) echo "$fixture_revision-dirty" ;;
      wrong-revision) echo "1${fixture_revision:1}" ;;
      *) echo "$fixture_revision" ;;
    esac ;;
  *) exit 99 ;;
esac
MOCK
chmod +x "$sandbox/mock"
for tool in hostname uname realpath nix darwin-version; do
  ln -s mock "$sandbox/$tool"
done

run() {
  local status=$1 scenario=$2 platform=$3 rc=0 name=nixos-system-fixture
  shift 3
  if [[ $platform == Darwin ]]; then name=darwin-system; fi
  : >"$trace"
  PATH=$sandbox fixture_platform=$platform scenario=$scenario \
    fixture_active=/nix/store/0123456789abcdfghijklmnpqrsvwxyz-$name-27.05 \
    other=/nix/store/1123456789abcdfghijklmnpqrsvwxyz-$name-27.05 \
    "$runner" verify-system "$@" >"$trace.output" 2>&1 || rc=$?
  if [[ $rc != "$status" ]] || ! grep -q "^${labels[$status]}:" "$trace.output"; then
    echo "$scenario ($platform): expected $status, got $rc" >&2
    cat "$trace.output" "$trace" >&2
    exit 1
  fi
}

revision=$fixture_revision
labels=(match mismatch unknown)
for platform in Linux Darwin; do
  output=nixosConfigurations.fixture.config.system.build.toplevel.outPath
  if [[ $platform == Darwin ]]; then output=darwinConfigurations.fixture.system.outPath; fi
  run 0 clean "$platform" fixture "$revision"
  diff -u - "$trace" <<EOF
eval --raw --read-only --offline --option allow-import-from-derivation false --no-update-lock-file --no-write-lock-file git+file:.?rev=$revision#$output
EOF
  run 1 wrong-path "$platform" fixture "$revision"
  for scenario in failed-eval empty-eval malformed-eval missing malformed race; do
    run 2 "$scenario" "$platform" fixture "$revision"
  done
done
run 1 wrong-revision Darwin fixture "$revision"
run 2 dirty Darwin fixture "$revision"
run 2 missing-revision Darwin fixture "$revision"
run 2 null-revision Darwin fixture "$revision"
run 2 unsupported FreeBSD fixture "$revision"
run 1 wrong-host Linux other "$revision"
run 2 short Linux fixture "${revision:0:8}"
[[ ! -s $trace ]]
echo 'verify-system mock tests passed'
