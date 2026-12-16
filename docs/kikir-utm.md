# Kikir desktop pilot

`darwinConfigurations.kikir` is the Mac. `nixosConfigurations.kikir-vm` is the Linux desktop. The old NixOS `kikir` output is an alias for the first switch from the original guest hostname.

## Existing VM hardware

Fully shut down the guest (do not suspend), quit UTM and locate the registered **Kikir NixOS** bundle in Finder. Use the registered bundle, not the original installation artifact. Keep a disk backup before migrating data. From the Tools checkout on the Mac:

```sh
bundle='/absolute/path/to/Kikir NixOS.utm'
nix run .#kikir-utm -- "$bundle"
# After reviewing the preview:
nix run .#kikir-utm -- "$bundle" --apply
```

The first command only previews. The second saves the previous plist inside the bundle, prints its path and atomically replaces `config.plist`. It does not create, resize, copy or replace the guest disk. To undo the hardware change, shut down and quit again and copy the printed backup over `config.plist`. A plist backup does not restore guest files.

The hardware settings are in `nix/packages/kikir-utm.nix`. For microphone input select a duplex-capable sound backend in UTM preferences, **not CoreAudio** (output only), and allow macOS microphone access. Attach individual USB devices from UTM's USB menu. Keep the keyboard and mouse on macOS initially. If the capture/release chord is Control+Option, move it off the guest shortcut modifiers before testing. Ctrl+Alt+Esc restores AeroSpace main mode when the host receives it.

## Switching and checking

After approval, use `nix develop -c just rb` in the intended Tools checkout on each respective system. The Mac switch does not update the guest disk. An existing pilot may require the UTM guest agent for administrator access: its password is locked. Do not copy the Mac's SSH private key into the VM.

Verify the guest's SSH host key locally with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` in Linux. Compare it on the first interactive `ssh kikir-vm` from the Mac before accepting. The picker uses batch SSH and cannot prompt. Start a fresh Mac shell and check the independent `kikir` and `kikir-vm` rows. This does not enroll the VM in Tailscale or grant access from other machines.

Check fullscreen with `hyprctl monitors` (preferred mode, 1×), resize, clipboard in both directions, Ghostty from the menu, Wofi and Ctrl+Alt+1, then switch back to macOS to verify shortcuts return. Check `wpctl status`, playback and mic input. The guest's `~/Music` starts empty. Supply an audio file, open Yazi with Ctrl+Alt+3 and press Enter to play it. Confirm the palette offers music but no Windows or Philips controls. Reboot and repeat the SSH and persistence checks.
