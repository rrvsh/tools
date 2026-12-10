# Nemesis Windows boot-order guard

This package preserves the physical Nemesis firmware order after native Windows boots:

1. UEFI USB device-path entries
2. Linux systemd-boot
3. Windows Boot Manager
4. Remaining firmware entries

It only rewrites the existing `BootOrder` variable. It never creates or deletes firmware entries and never changes the Windows Boot Manager default.

## Safety model

The repair script reads UEFI variables directly instead of parsing localized `bcdedit` output. It identifies:

- Linux by ESP GPT UUID `40e609c8-6601-421d-939c-d7b640746a2c` and `\EFI\systemd\systemd-bootx64.efi`.
- Windows by ESP GPT UUID `7b5102ae-bcca-46e3-93c6-d9d905328de4` and `\EFI\Microsoft\Boot\bootmgfw.efi`.
- UEFI USB entries by USB device-path nodes. Legacy BBS entries are not promoted.

The script fails without writing unless it finds exactly one Linux entry, that entry is active, and at least one Windows entry is active. Some firmware keeps a duplicate Windows entry with the same partition and loader path; that is tolerated, the active match currently highest in `BootOrder` is promoted, and duplicates stay in the untouched tail. It preserves all remaining entries in their existing relative order and verifies `BootOrder` after a write.

Firmware writes are allowed only when SMBIOS reports Nemesis's exact physical system UUID, `03560274-043c-0535-ab06-e50700080009`. The `zagreus` libvirt guest and all other hardware exit successfully without firmware changes. The NixOS companion helper enforces the same UUID, entry-identity, duplicate-tolerance, and reorder-only contract; it never creates, deletes, or activates firmware entries.

The installer restricts `C:\ProgramData\NemesisBootOrder` to SYSTEM and the built-in Administrators group. It removes the obsolete `BootOrderGuard` task, installs `NemesisBootOrder` as SYSTEM with a 30-second startup delay, and performs one verified run.

## Install

Open an elevated PowerShell in the staged directory:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\repair-boot-order.ps1 -Check
.\install.ps1
```

The initial check is expected to report an error if Windows has changed the order. The installer performs the repair and verification.

## Inspect

```powershell
bcdedit /enum '{bootmgr}'
bcdedit /enum firmware /v
Get-ScheduledTask -TaskName NemesisBootOrder
Get-Content C:\ProgramData\NemesisBootOrder\boot-order.log
```

Windows Boot Manager must default directly to the Windows 11 loader. No Windows BCD application should point to `\EFI\systemd\systemd-bootx64.efi`.

## Remove

```powershell
.\uninstall.ps1
```

The uninstaller validates the task action before removal and retains logs. It does not restore the obsolete task or alter BCD.

## Recovery

Microsoft's supported boot-file repair tool is `bcdboot`. Use its `/p` option when repairing the native Windows entry so the existing firmware position is preserved:

```powershell
bcdboot C:\Windows /p
```

Do not use `bcdedit /copy` to recreate Linux firmware entries. Boot numbers and BCD GUIDs are mutable and must not be copied from old logs or another machine.
