# Juno on Alpha

Alpha stays macOS. Juno shares Clio's ARM Linux graphical and development profiles,
including the Ghostty software GL workaround and the MPD desktop. It gets a new
disk, machine identity and SSH host keys. Never clone Clio or share a writable home.

## First install (separate from reviewing this change)

1. Verify that macOS requires authentication immediately on lock and has a working
   idle lock. Test it. The guest logs straight into Hyprland on tty1, has no idle
   lock, and the development user has passwordless sudo. Protect the disk and
   backups accordingly. Do not enable automatic macOS login.
2. Check free space on the builder and the Mac. Prefer an ARM Linux builder with
   ample scratch space. From Tools, build only the initial disk:

   ```sh
   nix build --accept-flake-config --out-link result-juno .#nixosConfigurations.juno.config.system.build.utmImage
   ```

   This is a compressed sparse 64 GiB QCOW2, not a 64 GiB reservation.
   Allow space for the build, import and growth. With the builder elsewhere,
   budget at least 84 GiB free on the Mac before import (full disk plus 20 GiB
   host reserve), more for snapshots or other concurrent writers.
   Copy `result-juno/juno.qcow2` to a fresh, private staging directory on the Mac
   and make the copy writable (`chmod 600`). Never run from the Nix store.
3. Once Alpha's change is separately activated, create a UTM 5 **QEMU** VM named
   **Juno**, ARM64 virt, hardware virtualization, UEFI, no install ISO. Import the
   writable copy as the only VirtIO disk. Confirm the VM owns its disk before
   moving any staging files. Use 8 vCPUs and 12288 MiB to start; increase to
   16384 MiB only after checking host pressure during real builds.
   Use one virtio-gpu-gl-pci display, dynamic resolution on, Retina/native
   resolution off, SPICE clipboard if wanted, USB 3 and Intel HDA. No shared
   folders. Use emulated networking with a fresh MAC and one TCP forward:
   **127.0.0.1:2223 → guest port 22**. Never leave the host address blank.
4. Boot manually. Check `hostname -s`, `findmnt /boot` (ESP), `hyprctl monitors`,
   Ghostty, audio, resize, keyboard capture and both system and user failed units.
   Generate an independent Ed25519 user key with `ssh-keygen -t ed25519` for
   the login agent. Verify the guest's `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
   before accepting `ssh juno` on Alpha. Tailscale and Syncthing pairing are separate.
   Do not use Clio's enrollment script or copy host keys or secrets.
5. Enter native fullscreen once. Leave UTM's camera housing area option off.
   At the built-in display's current scaling, expect approximately 1728 × 1085 at
   1×, not the Retina pixel dimensions. Let SPICE resize before a clean shutdown.
   Verify another manual start restores fullscreen. [UTM saves fullscreen with
   dynamic resolution](https://github.com/utmapp/UTM/blob/v5.0.9-2/Platform/macOS/Display/VMDisplayQemuMetalWindowController.swift#L485-L507);
   if resize negotiation fails, troubleshoot it before enabling login startup.
   Verify lock/unlock, including with input captured. Control+Option toggles capture.

## Login startup

Run `/Applications/UTM.app/Contents/MacOS/utmctl list` and check the registered
name and UUID. After the checks above, in a Mac shell:

```sh
mkdir -p ~/.config/utm
printf '%s\n' 'REPLACE-WITH-REGISTERED-UUID' > ~/.config/utm/juno.uuid
```

On the next GUI login, the user LaunchAgent opens UTM and starts or resumes
only that UUID named Juno. Allow macOS Automation access if prompted. It runs
once per load, including agent reloads, not on unlock. There is no restart loop.
It skips startup with no marker and refuses it below 20 GiB free on the home
volume. This is not a quota: monitor free space during use. Check the last exit
with `launchctl print gui/$(id -u)/org.nix-community.home.juno` from Bash.
Remove the UUID file to disable subsequent starts; this does not stop the VM.
Keep the registered writable disk for updates. Switch Juno from inside the guest,
never by replacing its disk with a fresh image.

[UTM CLI documentation](https://docs.getutm.app/scripting/scripting/).
For review without launching UTM, run `python3 scripts/start-juno.test.py`.
