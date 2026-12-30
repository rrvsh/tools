"""Thread-local stylesheet and trusted module editing over the existing Wetware peer socket."""

import argparse
import http.client
import json
import os
from pathlib import Path
from urllib.parse import urlencode
import re
import socket
import sys


def request(path, body=None):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(10)
        sock.connect(str(Path.home() / ".local/state/wetware-v05/web.sock"))
        conn = http.client.HTTPConnection("localhost")
        conn.sock = sock
        conn.request(
            "GET" if body is None else "PUT",
            "/v1/" + path,
            None if body is None else json.dumps(body),
            {
                "X-Wetware": "5",
                **({"Content-Type": "application/json"} if body is not None else {}),
            },
        )
        with conn.getresponse() as response:
            if response.status == 409:
                sys.exit("Thread changed. Read it again before editing.")
            if response.status != 200:
                sys.exit(f"Wetware peer returned HTTP {response.status}")
            return json.load(response)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--module', action='store_true', help='edit trusted JavaScript instead of CSS')
commands = parser.add_subparsers(dest="command", required=True)
commands.add_parser("read", help="show this thread’s code and revision")
for command in ("apply", "rollback"):
    sub = commands.add_parser(
        command,
        help="read code from stdin"
        if command == "apply"
        else "swap current and previous code",
    )
    sub.add_argument("revision", type=int, help="revision from read")
args = parser.parse_args()
session = os.getenv("WETWARE_SESSION_ID", "")
runtime = os.getenv("WETWARE_RUNTIME", "")
if not runtime or not re.fullmatch(r"[a-zA-Z0-9_-]+", session):
    sys.exit("Run inside a Wetware-enabled Pi session. Reload Pi if necessary.")
field, previous, limit = (
    ("source", "previous", 896 * 1024) if args.module else ("css", "previousCss", 65536)
)
if args.command == "apply":
    code = sys.stdin.read(limit + 1)
    if len(code.encode()) > limit:
        sys.exit(f"{field} exceeds {limit // 1024} KiB")
try:
    path = "threads/" + session + "?" + urlencode({"runtime": runtime})
    doc = request(path)
    rows = [row for row in request("sessions")["sessions"] if row["id"] == session]
    if len(rows) != 1 or rows[0].get("conflict") or rows[0].get("runtime") != runtime:
        sys.exit("This Pi session is stale, disconnected or has competing writers.")
    if args.command != "read":
        if args.revision != doc["revision"]:
            sys.exit("Thread changed. Read it again before editing.")
        if args.command == "rollback":
            if previous not in doc:
                sys.exit(f"No previous {field}")
            code = doc[previous]
        doc[previous] = doc.get(field, "")
        doc[field] = code
        if len(json.dumps(doc)) > 2 * 1024 * 1024:
            sys.exit("Thread document exceeds 2 MiB including rollback data")
        doc = request(path, doc)
    print(
        json.dumps(
            {"session": session, "revision": doc["revision"], field: doc.get(field, "")}
        )
    )
except (OSError, http.client.HTTPException) as error:
    sys.exit(f"Wetware peer: {error}. Check read before retrying.")
