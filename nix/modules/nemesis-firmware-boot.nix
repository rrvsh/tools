{
  config.flake.modules.nixos.nemesis-firmware-boot =
    { pkgs, ... }:
    let
      bootOrder = pkgs.writeShellApplication {
        name = "nemesis-boot-order";
        runtimeInputs = [
          pkgs.efibootmgr
          pkgs.python3
          pkgs.util-linux
        ];
        text = ''
          exec python3 ${pkgs.writeText "nemesis-boot-order.py" ''
            import os
            import re
            import subprocess
            import sys

            targets = {
                "linux": (
                    "40e609c8-6601-421d-939c-d7b640746a2c",
                    r"\EFI\systemd\systemd-bootx64.efi",
                    "NixOS",
                ),
                "windows": (
                    "7b5102ae-bcca-46e3-93c6-d9d905328de4",
                    r"\EFI\Microsoft\Boot\bootmgfw.efi",
                    "Windows Boot Manager",
                ),
            }

            def run(*args, check=True):
                return subprocess.run(args, check=check, text=True, capture_output=True)

            def snapshot():
                output = run("efibootmgr", "-v").stdout
                order_match = re.search(r"^BootOrder:\s*([0-9A-Fa-f,]+)$", output, re.MULTILINE)
                if not order_match:
                    raise RuntimeError("firmware BootOrder is unavailable")
                order = [item.upper() for item in order_match.group(1).split(",")]
                current_match = re.search(r"^BootCurrent:\s*([0-9A-Fa-f]{4})$", output, re.MULTILINE)
                next_match = re.search(r"^BootNext:\s*([0-9A-Fa-f]{4})$", output, re.MULTILINE)
                entries = {}
                for line in output.splitlines():
                    match = re.match(r"^Boot([0-9A-Fa-f]{4})(\*)?\s+([^\t]+)(?:\t(.*))?$", line)
                    if not match:
                        continue
                    identifier, active, label, detail = match.groups()
                    entries[identifier.upper()] = {
                        "active": bool(active),
                        "label": label.strip(),
                        "detail": detail or "",
                    }
                missing = [identifier for identifier in order if identifier not in entries]
                if missing:
                    raise RuntimeError(f"BootOrder references missing entries: {','.join(missing)}")
                return {
                    "order": order,
                    "current": current_match.group(1).upper() if current_match else None,
                    "next": next_match.group(1).upper() if next_match else None,
                    "entries": entries,
                }

            def target_ids(state, target):
                partuuid, loader, _ = targets[target]
                guid_pattern = re.compile(rf"GPT,{re.escape(partuuid)}(?:,|\))", re.IGNORECASE)
                path_pattern = re.compile(re.escape(loader), re.IGNORECASE)
                return [
                    identifier
                    for identifier in state["order"]
                    if guid_pattern.search(state["entries"][identifier]["detail"])
                    and path_pattern.search(state["entries"][identifier]["detail"])
                ]

            def create_target(target):
                partuuid, loader, label = targets[target]
                partition = os.path.realpath(f"/dev/disk/by-partuuid/{partuuid}")
                if not os.path.exists(partition):
                    raise RuntimeError(f"{target} ESP {partuuid} is unavailable")
                parent = run("lsblk", "--noheadings", "--output", "PKNAME", partition).stdout.strip()
                part_number = run("lsblk", "--noheadings", "--output", "PARTN", partition).stdout.strip()
                if not parent or not part_number:
                    raise RuntimeError(f"cannot resolve the disk and partition for {partition}")
                run(
                    "efibootmgr",
                    "--create",
                    "--disk", f"/dev/{parent}",
                    "--part", part_number,
                    "--label", label,
                    "--loader", loader,
                )

            def canonicalize(target):
                state = snapshot()
                matches = target_ids(state, target)
                if not matches:
                    create_target(target)
                    state = snapshot()
                    matches = target_ids(state, target)
                if not matches:
                    raise RuntimeError(f"failed to create the {target} firmware entry")

                protected = [identifier for identifier in (state["current"], state["next"]) if identifier in matches]
                if len(protected) > 1:
                    raise RuntimeError(f"cannot deduplicate protected {target} entries: {','.join(protected)}")
                canonical = protected[0] if protected else matches[0]
                for identifier in matches:
                    if identifier == canonical:
                        continue
                    run("efibootmgr", "--delete-bootnum", "--bootnum", identifier)
                    state = snapshot()
                    if identifier in state["entries"]:
                        raise RuntimeError(f"failed to delete duplicate Boot{identifier}")

                state = snapshot()
                matches = target_ids(state, target)
                if matches != [canonical]:
                    raise RuntimeError(f"{target} firmware entry is not canonical after repair")
                if not state["entries"][canonical]["active"]:
                    run("efibootmgr", "--active", "--bootnum", canonical)
                    state = snapshot()
                    if not state["entries"][canonical]["active"]:
                        raise RuntimeError(f"failed to activate Boot{canonical}")
                return canonical

            def desired(state, linux, windows):
                usb = [
                    identifier
                    for identifier in state["order"]
                    if "/USB(" in state["entries"][identifier]["detail"].upper()
                ]
                managed = usb + [linux, windows]
                remaining = [identifier for identifier in state["order"] if identifier not in managed]
                return managed + remaining

            if len(sys.argv) != 2 or sys.argv[1] not in {"check", "repair", "windows-id"}:
                raise SystemExit("usage: nemesis-boot-order {check|repair|windows-id}")
            if not os.path.isdir("/sys/firmware/efi"):
                raise SystemExit("UEFI variables are unavailable")

            mode = sys.argv[1]
            state = snapshot()
            if mode == "repair":
                linux = canonicalize("linux")
                windows = canonicalize("windows")
                state = snapshot()
            else:
                linux_matches = target_ids(state, "linux")
                windows_matches = target_ids(state, "windows")
                if len(linux_matches) != 1:
                    raise SystemExit(f"expected one Linux entry, found {len(linux_matches)}")
                if len(windows_matches) != 1:
                    raise SystemExit(f"expected one Windows entry, found {len(windows_matches)}")
                linux, windows = linux_matches[0], windows_matches[0]

            if mode == "windows-id":
                print(windows)
                raise SystemExit(0)

            expected = desired(state, linux, windows)
            if mode == "repair" and state["order"] != expected:
                run("efibootmgr", "--bootorder", ",".join(expected))
                state = snapshot()
            if state["order"] != expected:
                raise SystemExit(
                    f"BootOrder is {','.join(state['order'])}; expected {','.join(expected)}"
                )
            print(f"BootOrder is correct: {','.join(expected)}")
          ''} "$@"
        '';
      };
    in
    {
      environment.systemPackages = [ bootOrder ];
      systemd.services.nemesis-boot-order = {
        description = "Reconcile the Nemesis UEFI boot order";
        wantedBy = [ "multi-user.target" ];
        before = [ "windows-vm-start.service" ];
        after = [ "local-fs.target" ];
        unitConfig.ConditionPathExists = "/sys/firmware/efi/efivars";
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          ExecStart = "${bootOrder}/bin/nemesis-boot-order repair";
        };
      };
    };
}
