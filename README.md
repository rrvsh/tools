# tools
caa 10032026

these are the tools i currently use :3

[Wetware](apps/wetware/README.md) opens local and remote Pi sessions directly in the browser.

[Patina](docs/patina.md) is the terminal session picker. Build it with `nix build .#patina`.

[ZMK](zmk/README.md) builds the shared Urchin and Dolphin34 keymap and firmware. Run `nix build .#zmk-firmware` for all five images.

## notes

- `__curPos.file` will give the full evaluated path of the nix file it is called in. See [this issue](https://github.com/NixOS/nix/issues/5897#issuecomment-1012165198) for more information.
- to get home-manager logs on darwin, use `darwin-rebuild` instead of `nh`
- on `alpha`, run rebuilds via `nix develop -c just rb` from the repo root. if rosetta-builder flakes out with platform mismatch / remote builder issues, run `just rb` a second time — it often succeeds on retry.
- `kikir` uses UID `502` for `rafiq` and shares `~/Agents` through Syncthing at `100.109.192.110:22000`.
- Development hosts sync only Pi's `~/.pi/agent/sessions` state. Before moving a session to another machine, wait for the `pi-sessions` folder to finish syncing on both machines. Then start Pi in the equivalent local project before using `/resume`, and never continue the same session concurrently on multiple machines.

### Pi session friction

Run `nix develop .#ci-rust -c cargo run --quiet --locked --manifest-path rs/Cargo.toml --bin pi-session-friction` from this checkout. The command reads the default local Pi session folder directly, without the resume index or a cache. It prints JSON counts only. Unrecognized tools share the `other` bucket.

- `errors` counts top-level `toolResult` messages with `isError: true`. `sessions_with_errors` counts affected files per tool. `consecutive_errors` counts failures immediately following a failure of the same built-in tool in result order, reset by user messages and file boundaries. This is not proof of a retry. Pi does not record a standard top-level tool duration.
- Both file modification and entry time must be within the last seven days. Only matching home-directory workspaces and session headers qualify. Symlinks, Windows/guest paths, forks and sync-conflict copies are excluded. Synced sessions with an identical home path cannot be distinguished by host.
- The scan checks up to 16,384 directory entries and the 64 newest candidate files, skipping files over 16 MiB and lines over 512 KiB. Check `inventory_limited`, `skipped_files` and `skipped_lines` before interpreting counts.

### to kill Hyprland from an SSH session

pkill .Hyprland-wrapp

### Rebuild an approved revision on the local host

Keep `nix develop -c just rb` for interactive work. For a separately approved switch, run this from the target host's trusted checkout with the **approved** short hostname, branch and full commit SHA, not values discovered at runtime:

```bash
bash scripts/rb-exact.sh "$approved_host" "$approved_branch" "$approved_sha"
```

`just rb-exact` takes the same arguments if `just` is already available. The guard requires noninteractive sudo and a clean checkout, including untracked files. It pins both the dev shell and `nh` to that commit and forbids lock updates and writes. Format, lint and checks run once. If they edit files, the guard leaves them for review and refuses to switch.

Use a dedicated checkout: the guard detects drift but doesn't lock the tree. A failure after `nh` starts doesn't imply rollback; inspect `/run/current-system` and the reported checkout state before retrying. `just test-rb-exact` exercises the guard with mocked switches.

### verify Hyprland lua config (without switching)

```bash
# verify the active config file
Hyprland --verify-config -c ~/.config/hypr/hyprland.lua

# check runtime-reported config errors
hyprctl configerrors
```

## systemd-boot EFI persistent entry overrides

If `bootctl status` shows a stale `Default Entry` or `Preferred Entry` while `/boot/loader/loader.conf` has a newer `default`, an EFI variable is overriding `loader.conf`:

- `LoaderEntryDefault` is written by `bootctl set-default` or `D` in the boot menu.
- `LoaderEntryPreferred` is written by `bootctl set-preferred` or `d` in the boot menu.

Inspect current entry selection:

```bash
sudo bootctl status | rg "Current Entry|Preferred Entry|Default Entry"
sudo grep '^default ' /boot/loader/loader.conf
```

Set EFI default explicitly:

```bash
sudo bootctl set-default nixos-generation-<N>.conf
```

Unset EFI overrides (use `loader.conf` as source of truth):

```bash
just clear-systemd-boot-entry-overrides
```

Equivalent command:

```bash
sudo bash -lc 'for v in /sys/firmware/efi/efivars/LoaderEntryDefault-* /sys/firmware/efi/efivars/LoaderEntryPreferred-*; do [ -e "$v" ] || continue; chattr -i "$v" 2>/dev/null || true; rm -f "$v" || true; done'
```

Note: on this machine, unsetting from `boot.loader.systemd-boot.extraInstallCommands` did not persist (the variable reappeared by end of switch). The reliable approach here is to unset it after `nh os switch` completes (wired into `Justfile` `rb`).

### Local Syncthing conflict check

Run `nix develop -c just syncthing-conflicts` with the workspace Cargo dependencies cached. The recipe builds offline and counts regular files named like Syncthing conflict copies. It reports only fixed folder IDs and totals for the local development host (music only on Alpha and Nemesis). It neither reads file contents nor contacts Syncthing or other hosts.

The check requires a folder marker, skips symlinks, version archives, temporary copies and excluded Agents subtrees, and lists ignored Pi cleanup copies separately. Counts describe local files, not the daemon index or current peer health. Exit `0` means no other copies, `1` means conflicts, and `2` means incomplete (unavailable root or marker, or scan errors). Treat incomplete counts as lower bounds.

### Nemesis recovery console cursor

Nemesis hides the default Linux virtual-console cursor during boot. If a recovery console has no visible cursor, restore it with:

```bash
setterm --cursor on
```

## Nemesis Windows VM

Nemesis can boot its dedicated Windows 11 installation either natively or as the `zagreus` libvirt VM. Both paths use the same physical NVMe disk. Never mount the Windows partitions manually while the VM is running.

The VM starts on demand, not at boot. To start it, run:

```bash
virsh start zagreus
```

The start hook fails closed. It stops the host Samba service, disables the `/mnt/windows` automount, unmounts NTFS, and verifies that no process or kernel holder is using the disk before QEMU can open it. If preparation fails, Linux access is restored and the VM does not start.

Connect through RDP at `10.10.0.96` with:

```bash
zagreus-rdp
```

VNC on port `5900` remains available for firmware and recovery. The VM uses virtual VGA; GPU and Bluetooth passthrough are intentionally deferred.

Request a clean shutdown with:

```bash
virsh shutdown zagreus
```

After a clean shutdown, the hook restores `/mnt/windows` automounting and the `windows-profile` Samba share. A forced stop or guest crash keeps Linux disk access blocked to avoid mounting potentially dirty NTFS. The VM may be started again while that reservation remains. To explicitly return the disk to Linux after confirming Windows is stopped, run:

```bash
reboot-to-windows --restore-linux
```

Avoid `virsh destroy zagreus` except for recovery. Windows hibernation and Fast Startup must remain disabled.

The host normally connects through the declarative `br0` NetworkManager bridge so the VM has its own LAN address. The direct `wired` profile remains declared as a manual recovery path but does not autoconnect.

### Native Windows 11

Shut down `zagreus` cleanly before restarting the host. The boot menu cannot check the previous guest shutdown or disk state. From Linux, use the guarded command to check readiness or reboot directly into Windows:

```bash
reboot-to-windows --check
reboot-to-windows
```

The guarded helper resolves the Windows firmware entry by its ESP identity and loader path, sets UEFI `BootNext`, verifies it, and then reboots. It does not use an EDK2 shell device mapping. Nemesis also repairs the persistent physical order at boot: UEFI USB entries, systemd-boot, Windows Boot Manager, then remaining entries.

At power-on, hold **Space** to open the normally hidden systemd-boot menu. Select **Windows 11**, press **Enter**, then press **Y** to confirm. Any other key or a 15-second timeout returns to the menu. The EFI helper checks the physical machine and current Linux firmware entry, finds the first active matching Windows entry after Linux, and refuses to replace an existing `BootNext`. It verifies the one-shot request before restarting. Firmware starts Windows Boot Manager on its own EFI partition; the helper never opens the Windows disk or changes the persistent order.

If the helper refuses, select NixOS and run `sudo nemesis-boot-order check`. If it warns that `BootNext` may still be armed, inspect `sudo efibootmgr -v` before rebooting. If Windows was accidentally made preferred or default, highlight the entry and toggle **d** (preferred) or **D** (default) off, or [clear the overrides from NixOS](#systemd-boot-efi-persistent-entry-overrides).

The Windows-side native-boot guard is tracked in [`windows/nemesis-boot-order`](windows/nemesis-boot-order). It only reorders existing entries, does nothing inside `zagreus`, and never changes Windows Boot Manager's internal default. The Quickshell power menu uses the same guarded native-reboot command.

## acknowledgements

- [ornicar](https://github.com/ornicar/dotfiles), for being my inspiration to start using Nix, open source, and being a full fledged software engineer
- [NixOS & Flakes Book](https://nixos-and-flakes.thiscute.world/) for teaching me how to use NixOS, flakes, and home-manager: the best damn tutorial on the internet I've seen yet
- [NotAShelf](https://github.com/notashelf/nyx) for introducing me to the idea of monorepos and custom logic (read: over-engineering) for Nix flakes
- [drupol/infra](https://not-a-number.io/2025/refactoring-my-infrastructure-as-code-configurations/) for introducing the dendritic pattern to me, and [mightyiam](https://discourse.nixos.org/t/pattern-every-file-is-a-flake-parts-module/61271) for pioneering it.
- [Cross-compiling to ARM64 in GitHub Actions](https://thewagner.net/blog/2023/11/20/building-nix-packages-for-the-raspberry-pi-with-github-actions)
- [fishstiz](https://github.com/fishstiz) for [Cursors Extended](https://github.com/fishstiz/cursors_extended), adapted here as a desktop cursor theme.
- [Refri](https://modrinth.com/user/Refri) for [Pixel Cursors](https://modrinth.com/resourcepack/pixel-cursors), adapted here as a desktop cursor theme.
- [kylon](https://modrinth.com/user/kylon) for [Pixel Cursor ++](https://modrinth.com/resourcepack/pixel-cursor++), and [Astropulse](https://astropulse.itch.io/) for the [Familiar Pixel Cursors](https://astropulse.itch.io/familiar-pixel-cursors) inspiration.
- [NicSonic](https://modrinth.com/user/NicSonic) for [Windows 98 Cursors](https://modrinth.com/resourcepack/windows-98-cursors), adapted here as a desktop cursor theme.
