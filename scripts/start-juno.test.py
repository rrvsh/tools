"""Test the login agent without opening UTM or touching a registered guest."""

import os
from pathlib import Path
import subprocess
import tempfile

uuid = "12345678-1234-1234-1234-123456789012"
script = Path(__file__).with_name("start-juno.sh").read_text()
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    marker = home / ".config/utm/juno.uuid"
    marker.parent.mkdir(parents=True)
    calls = home / "calls"
    for path, body in {
        "/bin/df": 'printf "header\\ndisk 0 0 %s\\n" "$FREE"',
        "/usr/bin/open": 'echo open >> "$HOME/calls"',
        "/Applications/UTM.app/Contents/MacOS/utmctl": """
if [ "$1" = list ]; then
    echo "$ROW"
else
    echo "$*" >> "$HOME/calls"
fi""",
    }.items():
        stub = home / Path(path).name
        stub.write_text("#!/bin/sh\n" + body + "\n")
        stub.chmod(0o700)
        assert path in script
        script = script.replace(path, f'"{stub}"')

    for identity, free, row, code, expected in [
        (None, 30000000, "", 0, []),
        ("invalid", 30000000, "", 1, []),
        (uuid, 100, "", 1, []),
        (uuid, 30000000, f"{uuid} stopped Clio", 1, ["open"]),
        (uuid, 30000000, "other stopped Juno", 1, ["open"]),
        (uuid, 30000000, f"{uuid} started Juno", 0, ["open"]),
        (uuid, 30000000, f"{uuid} stopping Juno", 1, ["open"]),
        (uuid, 30000000, f"{uuid} stopped Juno", 0, ["open", f"start {uuid}"]),
        (uuid, 30000000, f"{uuid} paused Juno", 0, ["open", f"start {uuid}"]),
    ]:
        calls.write_text("")
        if identity:
            marker.write_text(identity + "\n")
        env = dict(os.environ, HOME=tmp, FREE=str(free), ROW=row)
        result = subprocess.run(["/bin/bash", "-c", script], env=env)
        assert result.returncode == code, row
        assert calls.read_text().splitlines() == expected, row
print("PASS: opt-in, storage, identity, already running, transition, start and resume")
