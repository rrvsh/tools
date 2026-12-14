#!/usr/bin/env bash
set -euo pipefail

sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
runner=$(command -v just)
export revision=0123456789abcdef0123456789abcdef01234567
export trace=$sandbox/trace

# Only the outer recipe uses real just. No Nix, activation or privilege tools
# from the host are reachable through the guard's PATH, even on a regression.
for tool in bash sh dirname; do
  ln -s "$(command -v "$tool")" "$sandbox/$tool"
done
cat >"$sandbox/mock" <<'MOCK'
#!/usr/bin/env bash
set -eu
case ${0##*/} in
  hostname) echo fixture ;;
  uname) echo "$platform" ;;
  git)
    case $* in
      'branch --show-current')
        if [[ $scenario == branch-drift && -f $trace.checked ]]; then echo other; else echo release/test; fi ;;
      'rev-parse HEAD')
        if [[ $scenario == head-drift && -f $trace.checked ]]; then echo other; else echo "$revision"; fi ;;
      'status --porcelain=v1 --untracked-files=normal')
        echo gate >>"$trace"
        case $scenario in
          status-error) exit 42 ;;
          gate-error) if [[ -f $trace.checked ]]; then exit 42; fi ;;
          dirty) echo '?? untracked' ;;
          format-drift) if [[ -f $trace.checked ]]; then echo ' M flake.nix'; fi ;;
          shell-drift) if [[ -f $trace.inside ]]; then echo ' M flake.lock'; fi ;;
          post-drift) if [[ -f $trace.switched ]]; then echo '?? new'; fi ;;
          post-error) if [[ -f $trace.switched ]]; then exit 42; fi ;;
        esac ;;
      *) exit 99 ;;
    esac ;;
  nix)
    if read -r _; then exit 98; fi
    echo "nix $1 $2 $3 $4 $5" >>"$trace"
    [[ $6 == -c ]]
    shift 6
    : >"$trace.inside"
    exec "$@" ;;
  *)
    echo "${0##*/} $*" >>"$trace"
    case ${0##*/} in
      just) if [[ $1 == check-nix ]]; then : >"$trace.checked"; fi ;;
      nh) : >"$trace.switched" ;;
    esac
    if [[ $scenario == "${0##*/} $1" ]]; then exit 27; fi ;;
esac
MOCK
chmod +x "$sandbox/mock"
for tool in hostname uname git sudo readlink nix just nh; do
  ln -s mock "$sandbox/$tool"
done

run() {
  local expected=$1 scenario=$2 platform=$3 rc=0
  shift 3
  rm -f "$trace".*
  : >"$trace"
  PATH=$sandbox scenario=$scenario platform=$platform "$runner" rb-exact "$@" \
    >"$trace.output" 2>&1 <<<'caller input' || rc=$?
  if [[ $rc != "$expected" ]]; then
    echo "$scenario ($platform): expected $expected, got $rc" >&2
    cat "$trace.output" "$trace" >&2
    exit 1
  fi
}

approved=(fixture release/test "$revision")
flags="--accept-flake-config --no-update-lock-file --no-write-lock-file git+file://$PWD?rev=$revision"
for platform in Linux Darwin; do
  run 0 clean "$platform" "${approved[@]}"
  switch="nh darwin switch --hostname fixture $flags"
  if [[ $platform == Linux ]]; then
    switch="nh os switch --hostname fixture $flags"$'\njust clear-systemd-boot-entry-overrides'
  fi
  diff -u - "$trace" <<EOF
gate
sudo -n true
readlink /run/current-system
nix develop $flags
gate
just format-nix
just lint-nix
just check-nix
gate
$switch
readlink /run/current-system
gate
EOF
done

reject() {
  run "$@"
  if [[ -f $trace.switched ]]; then
    echo "Unexpected switch: $2" >&2
    exit 1
  fi
}
reject 1 wrong-host Linux other release/test "$revision"
reject 1 wrong-branch Linux fixture other "$revision"
reject 1 wrong-head Linux fixture release/test "1${revision:1}"
reject 2 short-head Linux fixture release/test "${revision:0:8}"
reject 1 unsupported FreeBSD "${approved[@]}"
reject 42 status-error Linux "${approved[@]}"
reject 42 gate-error Darwin "${approved[@]}"
for scenario in dirty shell-drift format-drift branch-drift head-drift; do
  reject 1 "$scenario" Linux "${approved[@]}"
done
for scenario in 'sudo -n' 'just format-nix' 'just lint-nix' 'just check-nix'; do
  reject 27 "$scenario" Linux "${approved[@]}"
done
run 27 'nh os' Linux "${approved[@]}"
if grep -q clear-systemd "$trace"; then exit 1; fi
run 27 'just clear-systemd-boot-entry-overrides' Linux "${approved[@]}"
run 1 post-drift Darwin "${approved[@]}"
run 42 post-error Linux "${approved[@]}"
echo 'rb-exact mock tests passed'
