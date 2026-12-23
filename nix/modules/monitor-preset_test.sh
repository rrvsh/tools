#!/usr/bin/env bash
# Run with: nix develop -c bash nix/modules/monitor-preset_test.sh
set -euo pipefail

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
module=${1:-$(dirname "$0")/nemesis-display.nix}
app=$(sed -n '/monitorPreset = pkgs.writeShellApplication {/,/^ *};$/p' "$module")
# Evaluate only the helper text. Never put ddcutil or real devices in the fixture.
mkdir "$tmp/bin"
for tool in awk rm; do ln -s "$(command -v "$tool")" "$tmp/bin/$tool"; done
touch "$tmp/i2c-1" "$tmp/i2c-2"
cat > "$tmp/helper" <<'EOF'
date() { echo 100; }
ddcutil() {
  echo "$*" >> "$XDG_RUNTIME_DIR/calls"
  if [[ $* == 'detect --brief' ]]; then
    echo 'I2C bus: /dev/i2c-1'
    echo 'Monitor: unrelated'
    echo 'Invalid display'
    echo 'I2C bus: /dev/i2c-2'
    echo "Monitor: PHL:Philips:$SERIAL"
    return "$DETECT_STATUS"
  elif [[ $2 == "$FAILED_BUS" ]]; then
    return 1
  elif [[ $5 == getvcp ]]; then
    echo "VCP DC SNC x$READBACK"
  fi
}
EOF
nix eval --offline --raw --expr "let pkgs.writeShellApplication = app: app.text; $app in monitorPreset" \
  | sed 's|/dev/i2c-|${XDG_RUNTIME_DIR}/i2c-|g' >> "$tmp/helper"

failures=0
check() {
  local name=$1 preset=$2 timestamp=$3 expected=$4 calls actual status=0
  shift 4
  calls=$(printf '%s\n' "$@")
  echo "1 $timestamp" > "$tmp/monitor-preset-bus"
  : > "$tmp/calls"
  actual=$(env -i PATH="$tmp/bin" XDG_RUNTIME_DIR="$tmp" SERIAL="${serial:-AU02529009174}" \
    DETECT_STATUS="${detect_status:-0}" FAILED_BUS="${failed_bus:-none}" READBACK="${readback:-04}" \
    "$BASH" -euo pipefail "$tmp/helper" "$preset" 2> "$tmp/error") || status=$?
  if [[ "$status:$actual" != "$expected" || $(<"$tmp/calls") != "$calls" ]]; then
    printf 'FAIL %s: expected %s\n%s\ngot %s:%s\n' "$name" "$expected" "$calls" "$status" "$actual" >&2
    cat "$tmp/calls" "$tmp/error" >&2
    failures=$((failures + 1))
  else
    echo "PASS $name"
  fi
}

detect='detect --brief'
get1='--bus 1 --maxtries 4,10,8 getvcp dc --terse'
get2='--bus 2 --maxtries 4,10,8 getvcp dc --terse'
set2='--bus 2 --maxtries 4,10,8 setvcp dc 04'
check 'warm read' get 70 0:game1 "$get1"
check 'reassigned bus before write' game1 99 0:game1 "$detect" "$set2" "$get2"
serial=absent check 'unplugged before write' game1 99 1: "$detect"
readback=05 check 'verification mismatch' game1 99 1: "$detect" "$set2" "$get2"
failed_bus=2 check 'write retry fails' game1 99 1: "$detect" "$set2" "$detect" "$set2"
failed_bus=1 check 'read retry' get 99 0:game1 "$get1" "$detect" "$get2"
check 'expired cache' get 69 0:game1 "$detect" "$get2"
check 'clock rollback' get 101 0:game1 "$detect" "$get2"
serial=absent check 'missing serial on discovery' get 69 1: "$detect"
serial=absent failed_bus=1 check 'missing serial on retry' get 99 1: "$get1" "$detect"
detect_status=1 check 'incomplete detection' game1 99 1: "$detect"
serial=AU025290091740 check 'serial prefix only' game1 99 1: "$detect"
check 'unknown preset' invalid 99 2:
exit "$failures"
