"""Make a new writable UTM 5 bundle from Juno's standalone Nix image."""

import argparse
import json
from pathlib import Path
import plistlib
import secrets
import shutil
import subprocess
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("variables", type=Path, help=argparse.SUPPRESS)
parser.add_argument("image", type=Path)
parser.add_argument("bundle", type=Path)
args = parser.parse_args()
if args.bundle.suffix != ".utm" or not args.bundle.parent.is_dir():
    parser.error("choose a new .utm bundle in an existing directory")
if args.bundle.exists() or args.bundle.is_symlink():
    parser.error("refusing to replace an existing bundle")
if not args.image.is_file() or not args.variables.is_file():
    parser.error("missing disk or firmware template")

info = json.loads(subprocess.check_output([
    "qemu-img", "info", "-f", "qcow2", "--output=json", str(args.image.resolve())
]))
if "backing-filename" in info or "data-file" in info["format-specific"]["data"]:
    parser.error("expected a self-contained QCOW2")
# Budget the disk's full future allocation, not just the compressed copy.
if shutil.disk_usage(args.bundle.parent).free < info["virtual-size"] + 20 * 1024**3:
    parser.error("not enough free space for the disk and host reserve")

identity = str(uuid.uuid4()).upper()
config = {
    "Backend": "QEMU", "ConfigurationVersion": 4,
    "Information": {"Name": "Juno", "UUID": identity, "IconCustom": False},
    "System": {
        "Architecture": "aarch64", "Target": "virt", "CPU": "default",
        "CPUCount": 8, "MemorySize": 12288, "JITCacheSize": 0,
        "ForceMulticore": False, "CPUFlagsAdd": [], "CPUFlagsRemove": [],
    },
    "QEMU": {
        "Hypervisor": True, "UEFIBoot": True, "RNGDevice": True,
        "BalloonDevice": True, "DebugLog": False, "TPMDevice": False,
        "RTCLocalTime": False, "PS2Controller": False, "AdditionalArguments": [],
    },
    "Drive": [{
        "Identifier": str(uuid.uuid4()).upper(), "ImageName": "juno.qcow2",
        "ImageType": "Disk", "Interface": "VirtIO", "InterfaceVersion": 1,
        "ReadOnly": False,
    }],
    "Network": [{
        "Mode": "Emulated", "Hardware": "virtio-net-pci",
        "MacAddress": "02:" + secrets.token_bytes(5).hex(":").upper(),
        "IsolateFromHost": False,
        "PortForward": [{
            "Protocol": "TCP", "HostAddress": "127.0.0.1", "HostPort": 2223, "GuestPort": 22,
        }],
    }],
    "Display": [{
        "Hardware": "virtio-gpu-gl-pci", "DynamicResolution": True,
        "NativeResolution": False, "UpscalingFilter": "Nearest", "DownscalingFilter": "Linear",
    }],
    "Input": {"UsbBusSupport": "3.0", "UsbSharing": True, "MaximumUsbShare": 3},
    "Sharing": {"DirectoryShareMode": "None", "DirectoryShareReadOnly": True, "ClipboardSharing": True},
    "Sound": [{"Hardware": "intel-hda"}],
    "Serial": [],
}

# Exclusive creation is the final ownership check. Never clean up a pre-existing VM.
args.bundle.mkdir(mode=0o700)
try:
    data = args.bundle / "Data"
    data.mkdir()
    disk = data / "juno.qcow2"
    shutil.copyfile(args.image, disk)
    # UTM 5 ships writable pflash as QCOW2, not the raw nixpkgs template.
    subprocess.run([
        "qemu-img", "convert", "-f", "raw", "-O", "qcow2", args.variables, data / "efi_vars.fd"
    ], check=True)
    subprocess.run(["qemu-img", "check", "-f", "qcow2", str(disk.resolve())], check=True)
    # Publish the config last, once UTM has a valid writable disk and private EFI state.
    with (args.bundle / "config.plist").open("xb") as stream:
        plistlib.dump(config, stream)
except BaseException:
    shutil.rmtree(args.bundle)
    raise
print(f"Created {args.bundle} ({identity}). Register and verify manually before enabling login.")
