"""Preview or apply Kikir hardware settings to the powered-off UTM 5 guest."""

import argparse
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile

parser = argparse.ArgumentParser(prog="kikir-utm", description=__doc__)
parser.add_argument("settings", type=Path, help=argparse.SUPPRESS)
parser.add_argument("bundle", type=Path)
parser.add_argument("--apply", action="store_true", help="save a backup and replace config.plist")
args = parser.parse_args()
path = args.bundle / "config.plist"
if path.is_symlink() or not path.is_file():
    parser.error("expected a regular config.plist in the supplied .utm bundle")
original = path.read_bytes()
vm = plistlib.loads(original)
if (vm["ConfigurationVersion"], vm["Backend"], vm["System"]["Architecture"], vm["Information"]["UUID"]) != (
    4, "QEMU", "aarch64", "F82EFB92-79A1-4611-BBE0-6FFF72141CEB"
):
    parser.error("not the Kikir QEMU guest")
if len(vm["Drive"]) != 1 or len(vm["Display"]) != 1 or len(vm["Network"]) != 1:
    parser.error("unexpected device layout")
image = vm["Drive"][0]["ImageName"]
if Path(image).name != image or not (args.bundle / "Data" / image).is_file():
    parser.error("expected an existing local VM disk")
nic = vm["Network"][0]
if not nic.get("MacAddress") or nic["Mode"] != "Emulated" or not any(
    (rule.get("Protocol"), rule.get("HostAddress"), rule.get("HostPort"), rule.get("GuestPort"))
    == ("TCP", "127.0.0.1", 2223, 22) for rule in nic["PortForward"]
):
    parser.error("expected a MAC address and the Kikir loopback SSH forward")
settings = json.loads(args.settings.read_text())
if vm["Sound"] and vm["Sound"] != settings["Sound"]:
    parser.error("refusing to replace a custom audio device")
changed = False
for section, values in settings.items():
    if section == "Sound":
        target, values = vm, {"Sound": values}
    else:
        target = vm[section][0] if section == "Display" else vm[section]
    for key, value in values.items():
        if target.get(key) != value:
            print(f"{section}.{key}: {target.get(key)} -> {value}")
            target[key] = value
            changed = True
if not changed:
    print("Already configured.")
    raise SystemExit
if not args.apply:
    print("Preview only. Shut down the VM, quit UTM and repeat with --apply.")
    raise SystemExit

# UTM caches configuration in memory and can overwrite an external edit on exit.
if subprocess.run(["/usr/bin/pgrep", "-x", "UTM"], stdout=subprocess.DEVNULL).returncode != 1:
    parser.error("quit UTM before applying settings")
with tempfile.TemporaryDirectory(dir=path.parent) as staging:
    staged = Path(staging) / path.name
    staged.write_bytes(plistlib.dumps(vm, sort_keys=False))
    staged.chmod(0o600)
    if path.read_bytes() != original:
        parser.error("configuration changed during update")
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix="config.plist.backup-", delete=False) as backup:
        backup.write(original)
    print(f"Backup: {backup.name}")
    staged.replace(path)
