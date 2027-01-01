"""Run exclusively against disposable GPT images and a private OVMF variable store."""

import shutil
import subprocess
import sys
import time
from pathlib import Path

import pexpect
from virt.firmware.efi import devpath, efivar, ucs16
from virt.firmware.varstore.edk2 import Edk2VarStore

firmware, loader, helper, entry, machine, linux, windows = sys.argv[1:]
LINUX = 0xAB10
WINDOWS = 0xAB20
start, sectors = 2048, 131072


def disk(name, guid, files):
    with open(name, "xb") as f:
        f.truncate((start + sectors + 2048) * 512)
    subprocess.run(
        ["sgdisk", "-n", f"1:{start}:+{sectors}", "-t", "1:ef00", "-u", f"1:{guid}", name], check=True
    )
    subprocess.run(["mkfs.fat", "-F32", "--offset", str(start), name, str(sectors // 2)], check=True)
    subprocess.run(["mcopy", "-i", f"{name}@@{start * 512}", "-s", *files, "::/"], check=True)


def provision(variables, number, guid, path):
    nodes = devpath.DevicePath()
    hd = devpath.DevicePathElem()
    hd.set_gpt(1, start, sectors, guid)
    nodes.append(hd)
    file = devpath.DevicePathElem()
    file.set_filepath(path)
    nodes.append(file)
    variables.set_boot_entry(number, "Fixture", nodes)
    variables.append_boot_order(number)


Path("EFI/systemd").mkdir(parents=True)
Path("EFI/nemesis").mkdir()
Path("loader/entries").mkdir(parents=True)
Path("windows/EFI/Microsoft/Boot").mkdir(parents=True)
shutil.copyfile(loader, "EFI/systemd/systemd-bootx64.efi")
shutil.copyfile(helper, "EFI/nemesis/windows.efi")
shutil.copyfile("marker.efi", "windows/EFI/Microsoft/Boot/bootmgfw.efi")
shutil.copyfile(entry, "loader/entries/windows-11.conf")
Path("loader/entries/linux.conf").write_text("title Test Linux\nefi /marker.efi\nsort-key nixos\n")
Path("loader/loader.conf").write_text("default linux.conf\ntimeout 0\n")
disk("linux.img", linux, ["EFI", "loader", "marker.efi"])
disk("windows.img", windows, ["windows/EFI"])


def run(case, store, variables):
    print(f"OVMF: {case}", flush=True)
    if case != "normal":
        # Request a visible menu only for manual selection. The default case
        # must exercise the normal zero timeout without any injected keys.
        if case == "persistent default":
            name, value = "LoaderEntryDefault", "windows-11.conf"
        else:
            name, value = "LoaderConfigTimeoutOneShot", "menu-force"
        variables[name] = efivar.EfiVar(
            name,
            guid="4a67b082-0a4c-41cf-b6c7-440b29bb8c4f",
            attr=7,
            data=bytes(ucs16.from_string(value)),
        )
    if case == "missing target":
        variables.delete("BootAB20")
        order = variables["BootOrder"].data
        assert int.from_bytes(order[2:4], "little") == WINDOWS
        variables["BootOrder"].data = order[:2] + order[4:]
    order = variables["BootOrder"].data
    store.write_varstore("vars.fd", variables)
    args = [
        "-machine",
        "q35",
        "-accel",
        "tcg",
        "-m",
        "256",
        "-nic",
        "none",
        "-vga",
        "none",
        "-display",
        "none",
        "-serial",
        "stdio",
        "-monitor",
        "none",
        "-no-user-config",
        "-uuid",
        machine if case != "wrong UUID" else "00000000-0000-0000-0000-000000000001",
        "-drive",
        f"if=pflash,format=raw,readonly=on,file={firmware}/OVMF_CODE.fd",
        "-drive",
        "if=pflash,format=raw,file=vars.fd",
        "-drive",
        "if=virtio,format=raw,file=linux.img",
        "-drive",
        "if=virtio,format=raw,file=windows.img,readonly=on",
    ]
    if case != "confirm":
        args.append("-no-reboot")
    with pexpect.spawn("qemu-system-x86_64", args, encoding="utf-8", timeout=30) as vm:
        vm.delaybeforesend = 0.1
        if case != "normal":
            if case != "persistent default":
                vm.expect_exact("Windows 11")
                vm.send("2\r")
            if case in ("wrong UUID", "missing target"):
                vm.expect_exact(
                    "Not physical Nemesis" if case == "wrong UUID" else "No active Windows boot entry"
                )
                vm.expect_exact("Press any key")
                started = time.monotonic()
                if case == "wrong UUID":
                    vm.send("x")
            else:
                vm.expect_exact("Y confirms")
                started = time.monotonic()
                if case == "confirm":
                    vm.send("y")
                    vm.expect(r"WINDOWS-ONCE:([0-9a-f]+);")
                    assert vm.match.group(1) == order.hex(), "BootOrder changed at Windows dispatch"
                elif case == "cancel":
                    vm.send("\r")
            if case != "confirm":
                vm.expect_exact("Test Linux")
                if case in ("timeout", "persistent default", "missing target"):
                    elapsed = time.monotonic() - started
                    # Allow for serial output and TCG scheduling around the 15 s timer.
                    assert 13 <= elapsed <= 19, f"unexpected prompt duration: {elapsed:.2f}s"
                    print(f"Prompt returned after {elapsed:.2f}s", flush=True)
                vm.send("1\r")
        # A second dispatch or prompt would be a loop, not a one-shot boot.
        assert vm.expect_exact(["LINUX-DEFAULT", "WINDOWS-ONCE", "Y confirms"]) == 0
        vm.expect(pexpect.EOF)
    assert vm.exitstatus == 0
    updated = Edk2VarStore("vars.fd").get_varlist()
    assert "BootNext" not in updated
    if case != "normal":
        assert order == updated["BootOrder"].data, "BootOrder changed"
    if case == "persistent default":
        assert updated[name].data == variables[name].data
    print(f"PASS: {case} -> Linux; BootNext absent", flush=True)


base = Edk2VarStore(f"{firmware}/OVMF_VARS.fd")
variables = base.get_varlist()
provision(variables, LINUX, linux, r"\EFI\systemd\systemd-bootx64.efi")
provision(variables, WINDOWS, windows, r"\EFI\Microsoft\Boot\bootmgfw.efi")
# First power-on adds OVMF's own removable-media entries to the template.
run("normal", base, variables)
base = Edk2VarStore("vars.fd")
for case in ["confirm", "cancel", "timeout", "wrong UUID", "missing target", "persistent default"]:
    run(case, base, base.get_varlist())
