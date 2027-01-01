let
  systemUuid = "03560274-043c-0535-ab06-e50700080009";
  linuxUuid = "40e609c8-6601-421d-939c-d7b640746a2c";
  windowsUuid = "7b5102ae-bcca-46e3-93c6-d9d905328de4";
  linuxPath = ''\EFI\systemd\systemd-bootx64.efi'';
  windowsPath = ''\EFI\Microsoft\Boot\bootmgfw.efi'';
  entry = ''
    title Windows 11
    efi /EFI/nemesis/windows.efi
    sort-key o_windows
  '';
  # EFI GPT signatures and modern SMBIOS UUIDs use mixed-endian GUID bytes.
  buildTools = pkgs: ''
    ${pkgs.python3}/bin/python3 - <<'PY' > identity.h
    import uuid
    for name, value in [("system", "${systemUuid}"), ("linux", "${linuxUuid}"), ("windows", "${windowsUuid}")]:
        print("static const UINT8 %s_uuid[] = {%s};" % (name, ",".join(map(str, uuid.UUID(value).bytes_le))))
    print(r'static const CHAR16 linux_path[] = L${builtins.toJSON linuxPath};')
    print(r'static const CHAR16 windows_path[] = L${builtins.toJSON windowsPath};')
    PY
    include=${pkgs.edk2.src}/MdePkg/Include
    cc=${pkgs.llvmPackages.clang-unwrapped}/bin/clang
    flags=(-Wall -Wextra -Werror -I. -isystem "$include" -isystem "$include/X64" -fshort-wchar)
    build_efi() {
      "$cc" "''${flags[@]}" --target=x86_64-pc-windows-msvc -ffreestanding -mno-red-zone -Oz -c "$1" -o app.obj
      ${pkgs.lld}/bin/lld-link /subsystem:efi_application /entry:efi_main /nodefaultlib /timestamp:0 /out:"$2" app.obj
    }
  '';
  helper =
    pkgs:
    pkgs.runCommand "nemesis-windows.efi" { } ''
      ${buildTools pkgs}
      build_efi ${./nemesis-firmware-boot/windows.c} "$out"
      test "$(stat -c %s "$out")" -le 1048576
    '';
in
{
  config.flake.modules.nixos.nemesis-firmware-boot =
    { pkgs, ... }:
    let
      bootOrder = pkgs.writeShellApplication {
        name = "nemesis-boot-order";
        runtimeInputs = [
          pkgs.efibootmgr
          pkgs.python3
        ];
        text = ''
          exec python3 ${pkgs.writeText "nemesis-boot-order.py" ''
            import os
            import re
            import subprocess
            import sys

            physical_system_uuid = "${systemUuid}"
            targets = {
                "linux": ("${linuxUuid}", r"${linuxPath}"),
                "windows": ("${windowsUuid}", r"${windowsPath}"),
            }

            def run(*args, check=True):
                return subprocess.run(args, check=check, text=True, capture_output=True)

            def snapshot():
                output = run("efibootmgr", "-v").stdout
                order_match = re.search(r"^BootOrder:\s*([0-9A-Fa-f,]+)$", output, re.MULTILINE)
                if not order_match:
                    raise RuntimeError("firmware BootOrder is unavailable")
                order = [item.upper() for item in order_match.group(1).split(",")]
                entries = {}
                for line in output.splitlines():
                    match = re.match(r"^Boot([0-9A-Fa-f]{4})(\*)?\s+([^\t]+)(?:\t(.*))?$", line)
                    if not match:
                        continue
                    identifier, active, _label, detail = match.groups()
                    entries[identifier.upper()] = {
                        "active": bool(active),
                        "detail": detail or "",
                    }
                missing = [identifier for identifier in order if identifier not in entries]
                if missing:
                    raise RuntimeError(f"BootOrder references missing entries: {','.join(missing)}")
                return {"order": order, "entries": entries}

            def target_ids(state, target):
                partuuid, loader = targets[target]
                guid_pattern = re.compile(rf"GPT,{re.escape(partuuid)}(?:,|\))", re.IGNORECASE)
                path_pattern = re.compile(re.escape(loader), re.IGNORECASE)
                return [
                    identifier
                    for identifier in state["order"]
                    if guid_pattern.search(state["entries"][identifier]["detail"])
                    and path_pattern.search(state["entries"][identifier]["detail"])
                ]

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
            with open("/sys/class/dmi/id/product_uuid", encoding="ascii") as uuid_file:
                system_uuid = uuid_file.read().strip().lower()
            if system_uuid != physical_system_uuid:
                raise SystemExit(f"refusing firmware access on system UUID {system_uuid}")

            mode = sys.argv[1]
            state = snapshot()
            linux_matches = target_ids(state, "linux")
            windows_matches = target_ids(state, "windows")
            if len(linux_matches) != 1:
                raise SystemExit(f"expected one Linux entry, found {len(linux_matches)}")
            linux = linux_matches[0]
            if not state["entries"][linux]["active"]:
                raise SystemExit(f"Linux entry Boot{linux} is inactive")
            active_windows = [
                identifier
                for identifier in windows_matches
                if state["entries"][identifier]["active"]
            ]
            if not active_windows:
                raise SystemExit("expected at least one active Windows entry, found 0")
            windows = active_windows[0]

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
      boot.loader.systemd-boot = {
        extraFiles."EFI/nemesis/windows.efi" = helper pkgs;
        extraEntries."windows-11.conf" = entry;
      };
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

  config.perSystem = { lib, pkgs, ... }: {
    checks = lib.optionalAttrs (pkgs.stdenv.hostPlatform.system == "x86_64-linux") {
      nemesis-windows = pkgs.runCommandCC "nemesis-windows-test" { } ''
        ${buildTools pkgs}
        cp ${./nemesis-firmware-boot/windows.c} windows.c
        "$CC" "''${flags[@]}" ${./nemesis-firmware-boot/windows.test.c} -o test
        ./test
        touch "$out"
      '';
      nemesis-windows-ovmf =
        pkgs.runCommand "nemesis-windows-ovmf"
          {
            nativeBuildInputs = [
              pkgs.qemu
              pkgs.gptfdisk
              pkgs.dosfstools
              pkgs.mtools
              (pkgs.python3.withPackages (ps: [
                ps.virt-firmware
                ps.pexpect
              ]))
            ];
          }
          ''
            ${buildTools pkgs}
            build_efi ${./nemesis-firmware-boot/marker.c} marker.efi
            python3 ${./nemesis-firmware-boot/ovmf.py} ${pkgs.OVMF.fd}/FV \
              ${pkgs.systemd}/lib/systemd/boot/efi/systemd-bootx64.efi ${helper pkgs} \
              ${pkgs.writeText "windows-11.conf" entry} ${systemUuid} ${linuxUuid} ${windowsUuid}
            touch "$out"
          '';
    };
  };
}
