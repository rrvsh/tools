#!/bin/bash
set -euo pipefail

# Don't launch UTM until the owner has checked fullscreen, host locking and VM identity.
marker="$HOME/.config/utm/juno.uuid"
[[ -f "$marker" ]] || exit 0
uuid=$(<"$marker")
[[ "$uuid" =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]] || exit 1

# A sparse guest can exhaust the same APFS container used by macOS and Nix.
free=$(/bin/df -kP "$HOME" | /usr/bin/awk 'NR == 2 {print $4}')
[[ "$free" =~ ^[0-9]+$ ]] && (( free >= 20 * 1024 * 1024 )) || exit 1

ctl=/Applications/UTM.app/Contents/MacOS/utmctl
[[ -x "$ctl" ]] || exit 1
# utmctl alone can launch the app hidden. Open it in the foreground first.
/usr/bin/open -a /Applications/UTM.app
state=$("$ctl" list | /usr/bin/awk -v id="$uuid" '$1 == id && NF == 3 && $3 == "Juno" {print $2}')
case "$state" in
  stopped|paused) exec "$ctl" start "$uuid" ;;
  started|starting|resuming) exit 0 ;;
  *) exit 1 ;;
esac
