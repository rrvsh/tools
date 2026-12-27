#!/usr/bin/env bash
# Exercise real signatures and Darwin directory swaps without launching Firefox.
set -euo pipefail
current=${1:?pass a signed Firefox.app and an older signed Firefox.app}
older=${2:?missing older signed Firefox.app}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Firefox.app"
installer=(python3 "$(dirname "$0")/install-firefox-darwin.py")

"${installer[@]}" "$older" "$app"
old_inode=$(stat -f %i "$app")
"${installer[@]}" "$current" "$app"
new_inode=$(stat -f %i "$app")
[[ $old_inode != "$new_inode" ]]
"${installer[@]}" "$current" "$app"
"${installer[@]}" "$older" "$app"
[[ $(stat -f %i "$app") == "$new_inode" ]]

ln -s "$app" "$work/link.app"
if "${installer[@]}" "$current" "$work/link.app"; then exit 1; fi
printf 'invalid' >> "$app/Contents/Resources/application.ini"
if "${installer[@]}" "$current" "$app"; then exit 1; fi
[[ $(stat -f %i "$app") == "$new_inode" ]]
