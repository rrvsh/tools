# Clio on Kikir

`darwinConfigurations.kikir` is the Mac. `nixosConfigurations.clio` is the Linux desktop in `nix/guests/utm.nix`. Renaming the guest does not change the registered UTM display name, disk, UUID or SSH keys.

## Existing VM hardware

Fully shut down the guest (do not suspend), quit UTM and locate the registered **Kikir NixOS** bundle in Finder. Use the registered bundle, not the original installation artifact. Keep a disk backup before migrating data. From the Tools checkout on the Mac:

```sh
bundle='/absolute/path/to/Kikir NixOS.utm'
nix run .#kikir-utm -- "$bundle"
# After reviewing the preview:
nix run .#kikir-utm -- "$bundle" --apply
```

The first command only previews. The second saves the previous plist inside the bundle, prints its path and atomically replaces `config.plist`. It does not create, resize, copy or replace the guest disk. To undo the hardware change, shut down and quit again and copy the printed backup over `config.plist`. A plist backup does not restore guest files.

The hardware settings are in `nix/packages/kikir-utm.nix`. For microphone input select a duplex-capable sound backend in UTM preferences, **not CoreAudio** (output only), and allow macOS microphone access. Attach individual USB devices from UTM's USB menu. Keep the keyboard and mouse on macOS initially. UTM uses Control+Option to toggle capture before Hyprland sees Ctrl+Alt+1. The Command+Option alternative in Settings → Input instead conflicts with workspace navigation. Ctrl+Alt+Esc returns AeroSpace to main mode when macOS receives it.

## Switching and checking

Run the first switch from the old `kikir-vm` hostname inside the guest's Tools checkout:

```sh
nix develop --accept-flake-config -c nh os switch --hostname clio --accept-flake-config .
```

Once `hostname -s` reports `clio`, use `nix develop --accept-flake-config -c just rb` for normal rebuilds. The Mac and guest switch independently. The Mac's old SSH alias remains usable until switching its configuration.

- Before accepting the new alias, verify the fingerprint in the guest with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. After switching the Mac, connect once with `ssh clio` before using the batch-only ZMX picker. Start a fresh Mac shell to see separate Kikir and Clio rows.
- Keep password login locked. On a new installation, generate a separate Ed25519 user key in the guest at `~/.ssh/id_ed25519` for the SSH agent and SOPS. Do not copy the Mac's private key. No fleet secrets are assigned by default.
- On Kikir, run `nix develop -c just enroll-clio` after verifying SSH. Until the Mac switches, use `nix develop -c just enroll-clio kikir-vm`. Rebuilds and reboots reuse Clio's Tailscale state. Rerun only for a fresh guest or if login is required.
- Kikir decrypts `sops/tailscale-oauth.yaml` with its own SSH identity. Use an OAuth client with Auth Keys write for `tag:nixos` only. Clio gets a single-use key over SSH stdin, not the OAuth secret. The key expires after ten minutes if unused. Enrollment grants the same tag as Nemesis; it does not authorize guest SSH keys on peers or enroll Syncthing.

Check fullscreen with `hyprctl monitors` (preferred mode, 1×), resize, clipboard in both directions, Ghostty from the menu, Wofi and Ctrl+Alt+1, then switch back to macOS to verify shortcuts return. Check `wpctl status`, playback and mic input. The guest's `~/Music` starts empty. Supply an audio file, open Yazi with Ctrl+Alt+3 and press Enter to play it. Confirm the palette offers music but no Windows or Philips controls. Reboot and repeat the SSH and persistence checks.
