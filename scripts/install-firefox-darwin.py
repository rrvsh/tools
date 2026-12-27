"""Install an unwrapped Mozilla release at a stable path, without touching profiles."""

import configparser
import ctypes
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


def verify(app):
    if app.is_symlink() or not app.is_dir():
        raise SystemExit(f"Expected a real application directory: {app}")
    subprocess.run([
        "/usr/bin/codesign", "--verify", "--deep", "--strict",
        '-R=anchor apple generic and identifier "org.mozilla.firefox" '
        'and certificate leaf[subject.OU] = "43AQ936H96"', app,
    ], check=True)
    info = configparser.ConfigParser(interpolation=None)
    info.read(app / "Contents/Resources/application.ini")
    release = info["App"]
    version = tuple(map(int, release["Version"].split(".")))
    return version, int(release["BuildID"])


source = Path(sys.argv[1])
release = verify(source)
for argument in sys.argv[2:]:
    target = Path(argument)
    existing = target.exists() or target.is_symlink()
    if existing:
        current = verify(target)
        if current == release:
            continue
        if current > release:
            # A security patch can arrive before the next nixpkgs update.
            print(f"Preserving newer signed Firefox at {target}")
            continue

    # Stage on the destination volume. Never rsync over a running or partial app.
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".firefox-") as directory:
        staged = Path(directory) / "Firefox.app"
        subprocess.run(["/usr/bin/ditto", source, staged], check=True)
        # Nix store modes are read-only. Allow normal macOS browser security updates.
        subprocess.run(["/bin/chmod", "-R", "u+w", staged], check=True)
        if verify(staged) != release:
            raise SystemExit("Staged Firefox release mismatch")
        subprocess.run(["/usr/sbin/spctl", "--assess", "--type", "execute", staged], check=True)
        if existing:
            executable = target / "Contents/MacOS/firefox"
            result = subprocess.run(["/usr/bin/pgrep", "-f", f"^{re.escape(str(executable))}( |$)"], stdout=subprocess.DEVNULL)
            if result.returncode != 1:
                raise SystemExit(f"Cannot confirm {target} is idle. Quit it before upgrading.")
        # Darwin renamex_np: swap existing bundles atomically, or require an absent target.
        libc = ctypes.CDLL(None, use_errno=True)
        rename_swap, rename_excl = 0x2, 0x4
        if libc.renamex_np(os.fsencode(staged), os.fsencode(target), rename_swap if existing else rename_excl):
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(target))
