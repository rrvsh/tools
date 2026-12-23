"""Exercise the packaged command against a disposable copy of the guest plist only."""

import copy
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile

command, source = sys.argv[1:]
original = Path(source).read_bytes()
vm = plistlib.loads(original)
with tempfile.TemporaryDirectory() as tmp:
    bundle = Path(tmp) / "Test Kikir.utm"
    (bundle / "Data").mkdir(parents=True)
    path = bundle / "config.plist"
    path.write_bytes(original)
    argv = [command, str(bundle)]
    assert subprocess.run(argv + ["--apply"]).returncode == 2  # Missing disk.
    disk = bundle / "Data" / Path(vm["Drive"][0]["ImageName"]).name
    disk.write_bytes(b"disk sentinel")
    for key in ("UUID", "MacAddress", "HostAddress", "Sound"):
        bad = copy.deepcopy(vm)
        if key == "UUID":
            bad["Information"][key] = "wrong"
        elif key == "MacAddress":
            del bad["Network"][0][key]
        elif key == "HostAddress":
            bad["Network"][0]["PortForward"][0][key] = "0.0.0.0"
        else:
            bad[key] = [{"Hardware": "AC97"}]
        before = plistlib.dumps(bad)
        path.write_bytes(before)
        assert subprocess.run(argv + ["--apply"]).returncode == 2
        assert path.read_bytes() == before
    path.write_bytes(original)
    subprocess.run(argv, check=True)
    assert path.read_bytes() == original
    subprocess.run(argv + ["--apply"], check=True)
    updated = path.read_bytes()
    subprocess.run(["plutil", "-lint", str(path)], check=True)
    expected = copy.deepcopy(vm)
    expected["System"].update(CPUCount=8, MemorySize=16384)
    expected["Input"].update(UsbSharing=True, MaximumUsbShare=3, UsbBusSupport="3.0")
    expected["Sound"] = [{"Hardware": "intel-hda"}]
    expected["Sharing"]["ClipboardSharing"] = True
    expected["Display"][0].update(Hardware="virtio-gpu-gl-pci", DynamicResolution=True, NativeResolution=False)
    assert plistlib.loads(updated) == expected
    subprocess.run(argv + ["--apply"], check=True)
    assert path.read_bytes() == updated
    assert [p.read_bytes() for p in bundle.glob("config.plist.backup-*")] == [original]
    assert disk.read_bytes() == b"disk sentinel"
    print("PASS: refusal cases, preview, apply, exact settings, backup, disk preservation and idempotence")
