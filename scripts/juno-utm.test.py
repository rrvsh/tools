"""Exercise the packaged provisioner with disposable QCOW2 images."""

from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile

command = sys.argv[1]
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    source = root / "test.qcow2"
    subprocess.run(["qemu-img", "create", "-f", "qcow2", source, "8M"], check=True)
    original = source.read_bytes()
    guests = []
    for name in ("First", "Second"):
        bundle = root / f"{name}.utm"
        subprocess.run([command, source, bundle], check=True)
        config = plistlib.loads((bundle / "config.plist").read_bytes())
        guests.append(config)
        assert config["Network"][0]["PortForward"] == [
            {"Protocol": "TCP", "HostAddress": "127.0.0.1", "HostPort": 2223, "GuestPort": 22}
        ]
        assert config["Display"][0]["DynamicResolution"]
        assert not config["Display"][0]["NativeResolution"]
        assert (bundle / "Data/efi_vars.fd").stat().st_size > 0
        disk = bundle / "Data" / config["Drive"][0]["ImageName"]
        assert disk.read_bytes() == original
        disk.write_bytes(b"guest state")
        assert subprocess.run([command, source, bundle]).returncode == 2
        assert disk.read_bytes() == b"guest state"
        assert source.read_bytes() == original
    assert guests[0]["Information"]["UUID"] != guests[1]["Information"]["UUID"]
    assert guests[0]["Network"][0]["MacAddress"] != guests[1]["Network"][0]["MacAddress"]
    overlay = root / "overlay.qcow2"
    subprocess.run(["qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", source, overlay], check=True)
    assert subprocess.run([command, overlay, root / "Invalid.utm"]).returncode == 2
    assert not (root / "Invalid.utm").exists()
print("PASS: independent writable guests, private SSH, display and refusal cases")
