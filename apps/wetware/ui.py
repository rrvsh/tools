"""Thread-local CSS editing over the existing Wetware peer socket."""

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
commands = parser.add_subparsers(dest="command", required=True)
commands.add_parser("read", help="show this thread’s CSS and revision")
for command in ("apply", "rollback"):
    sub = commands.add_parser(
        command,
        help="read CSS from stdin"
        if command == "apply"
        else "swap current and previous CSS",
    )
    sub.add_argument("revision", type=int, help="revision from read")
args = parser.parse_args()
session = os.getenv("WETWARE_SESSION_ID", "")
runtime = os.getenv("WETWARE_RUNTIME", "")
if not runtime or not re.fullmatch(r"[a-zA-Z0-9_-]+", session):
    sys.exit("Run inside a Wetware-enabled Pi session. Reload Pi if necessary.")
if args.command == "apply":
    css = sys.stdin.read(65537)
    if len(css.encode()) > 65536:
        sys.exit("CSS exceeds 64 KiB")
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
            if "previousCss" not in doc:
                sys.exit("No previous CSS")
            css = doc["previousCss"]
        doc.update(css=css, previousCss=doc.get("css", ""))
        doc = request(path, doc)
    print(
        json.dumps(
            {"session": session, "revision": doc["revision"], "css": doc.get("css", "")}
        )
    )
except (OSError, http.client.HTTPException) as error:
    sys.exit(f"Wetware peer: {error}. Check read before retrying.")
