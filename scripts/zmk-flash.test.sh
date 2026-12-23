#!/usr/bin/env bash
# Run the real helper against a disposable bootloader. Never invoke sudo or access block devices.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export ZMK_FLASH_MOUNTPOINT="$root/drive" ZMK_FLASH_BACKUP_DIR="$root/backup"
export ZMK_FLASH_TIMEOUT_SECONDS=1 ZMK_FLASH_SKIP_RIGHT_BACKUP=0
export ZMK_BOOTLOADER_VENDOR_ID=239a ZMK_BOOTLOADER_PRODUCT_ID=00b3
mkdir "$root/images" "$root/backup"
echo left > "$root/images/zmk_left.uf2"
echo right > "$root/images/zmk_right.uf2"

nix() { echo "$*" >> "$root/builds"; echo "$root/images"; }
lsblk() {
  case "$1" in
    -Sdnpo) printf '%s\n' $mock_devices ;;
    -dnro) if [[ $2 == RM ]]; then echo 1; else echo usb; fi ;;
    *) exit 2 ;;
  esac
}
udevadm() { printf 'ID_VENDOR_ID=239a\nID_MODEL_ID=00b3\n'; }
mountpoint() { [[ -e $root/mounted ]]; }
sudo() {
  case "$1" in
    -v) ;;
    mkdir|cp) "$@" ;;
    rmdir) : ;;
    mount) touch "$root/mounted" ;;
    umount) rm "$root/mounted" ;;
    *) exit 2 ;;
  esac
}
sync() { :; }
sleep() { :; }
export -f nix lsblk udevadm mountpoint sudo sync sleep
export root mock_devices=first
helper=scripts/zmk-flash.sh
if "$helper" urchin || "$helper" other left || "$helper" urchin other; then exit 1; fi
[[ ! -e $root/builds ]]
touch "$root/mounted"
if "$helper" urchin left; then exit 1; fi
[[ -e $root/mounted ]]
rm "$root/mounted"
if mock_devices='first second' "$helper" urchin left; then exit 1; fi
if "$helper" urchin left; then exit 1; fi
mkdir -p "$root/drive"
echo stock > "$root/drive/CURRENT.UF2"
touch "$root/backup/left-stock.uf2"
if "$helper" urchin left; then exit 1; fi
[[ ! -e $root/drive/zmk_left.uf2 ]]
rm "$root/backup/left-stock.uf2"
"$helper" urchin left
cmp "$root/drive/CURRENT.UF2" "$root/backup/left-stock.uf2"
cmp "$root/images/zmk_left.uf2" "$root/drive/zmk_left.uf2"
"$helper" dolphin34 right
cmp "$root/images/zmk_right.uf2" "$root/drive/zmk_right.uf2"
grep -qF '.#zmk-urchin' "$root/builds"
grep -qF '.#zmk-dolphin34' "$root/builds"
[[ ! -e $root/mounted ]]
