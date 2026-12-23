"""Kikir integration test. Pass the raw patched Browse Mach-O, NOT the Home Manager wrapper."""

import concurrent.futures
import fcntl
import http.server
import json
import select
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import ClassVar


class Page(http.server.BaseHTTPRequestHandler):
    restored = threading.Event()
    waiting = threading.Event()
    release = threading.Event()
    visits: ClassVar[list] = []

    def do_GET(self):
        if self.path == "/waiting":
            self.waiting.set()
            self.release.wait(10)
        if self.path == "/":
            self.visits.append(self.headers.get("Cookie"))
            if "synthetic=ok" in (self.visits[-1] or ""):
                self.restored.set()
        self.send_response(200)
        self.send_header("Set-Cookie", "synthetic=ok; Max-Age=600; SameSite=Lax")
        self.end_headers()
        self.wfile.write(b"<title>Dedicated Firefox test</title>")

    def log_message(self, *args):
        pass


def test(root, page, bait):
    binary = Path(sys.argv[1]).resolve()
    with binary.open("rb") as f:
        if f.read(4) != b"\xcf\xfa\xed\xfe":
            raise SystemExit(
                "Use the compiled Rust binary, not a wrapper that could override test isolation"
            )
    app = Path.home() / "Applications/Home Manager Apps/Firefox.app/Contents/MacOS/firefox"
    profile = root / "private/firefox"
    profile.mkdir(parents=True, mode=0o700)
    endpoint = f"ws://127.0.0.1:{bait.getsockname()[1]}/session"
    (profile / "WebDriverBiDiServer.json").write_text(
        json.dumps({"ws_host": "127.0.0.1", "ws_port": bait.getsockname()[1]})
    )
    shim = root / "fake-app"
    # A real Firefox may only ever run headless, with this exact throwaway profile.
    shim.write_text(f"""#!/bin/sh
set -eu
[ "$1" = --no-remote ] && [ "$2" = --profile ] && [ "$3" = {shlex.quote(str(profile))} ] || exit 1
if [ "$#" = 6 ] && [ "$4" = --headless ]; then
  exec {shlex.quote(str(app))} "$@"
fi
[ "$#" = 4 ] && [ "$4" = about:blank ] || exit 1
exec {shlex.quote(sys.executable)} - "$3" <<'END'
import fcntl, pathlib, sys, time
root = pathlib.Path.home()
with (pathlib.Path(sys.argv[1]) / ".parentlock").open("w") as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    (root / "paused").touch()
    while root.exists() and not (root / "quit").exists(): time.sleep(0.1)
END
""")
    shim.chmod(0o700)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": str(root),
        "TMPDIR": str(root),
        "OPENCODE_BROWSER_HOME": str(profile.parent),
        "OPENCODE_BROWSER_PORT": str(port),
        "OPENCODE_BROWSER_AGENT_FIREFOX": str(shim),
        "OPENCODE_BROWSER_BIDI_URL": endpoint,
        "OPENCODE_BROWSER_AUTO_UPDATE": "off",
        "OPENCODE_BROWSER_FIREFOX_DISCOVERY": "0",
        "OPENCODE_BROWSER_AUTOSTART": "0",
    }

    def cli(*args, error=None):
        result = subprocess.run(
            [binary, *args], check=False, env=env, text=True, capture_output=True, timeout=40
        )
        if error:
            assert result.returncode and error in result.stderr + result.stdout, result
        else:
            assert result.returncode == 0, result
            return json.loads(result.stdout) if result.stdout.strip() else None

    relay = subprocess.Popen([binary, "serve"], env=env)
    mcp = subprocess.Popen(
        [binary, "mcp"], env=env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )

    def rpc(method, **params):
        msg = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        print(json.dumps(msg), file=mcp.stdin, flush=True)
        assert select.select([mcp.stdout], [], [], 40)[0], method
        return json.loads(mcp.stdout.readline())["result"]

    try:
        state = profile.parent / f"relays/{port}/relay.json"
        for _ in range(100):
            if state.exists():
                break
            time.sleep(0.05)
        assert json.loads(state.read_text())["pid"] == relay.pid
        init = rpc(
            "initialize", protocolVersion="2025-06-18", clientInfo={"name": "pi"}, capabilities={}
        )
        assert init["serverInfo"]["version"] == "0.3.1"
        assert "browse human" in init["instructions"] and "`handoff" not in init["instructions"]
        assert {t["name"] for t in rpc("tools/list")["tools"]} == {"tabs", "status", "execute"}
        assert not (profile / "user.js").exists()
        cli("firefox", "--url", endpoint, error="Managed Firefox")
        with (profile / ".parentlock").open("w") as lock:
            fcntl.lockf(lock, fcntl.LOCK_EX)
            cli("tabs", "list", error="locked")
        url = f"http://127.0.0.1:{page.server_port}/"
        with concurrent.futures.ThreadPoolExecutor() as pool:
            new = pool.submit(cli, "tabs", "new", "--url", url)
            status = rpc("tools/call", name="status", arguments={})["structuredContent"]
            tab = str(new.result()["tab"])
        assert status["relay"]["pid"] == relay.pid and status["relay"]["version"] == "0.3.1"
        assert [b["driver"] for b in status["extension"]["browsers"]] == ["webdriver-bidi"]
        assert not select.select([bait], [], [], 0)[0], "dialed stale or injected endpoint"
        other = str(cli("tabs", "new")["tab"])
        cli("human", tab, error="Other tabs")
        cli("tabs", "close", "--tab", other)
        cli("human", other, error="numeric Firefox tab")
        with concurrent.futures.ThreadPoolExecutor() as pool:
            navigation = pool.submit(cli, "navigate", "--tab", tab, "--url", url + "waiting")
            assert Page.waiting.wait(5)
            try:
                cli("human", tab, error="active calls")
            finally:
                Page.release.set()
            navigation.result()
        cli("recording", "start", "--tab", tab, "--path", str(root / "test.mkv"))
        cli("human", tab, error="recordings")
        cli("recording", "cancel", "--tab", tab)
        assert Page.visits == [None], Page.visits
        assert "paused" in subprocess.check_output(
            [binary, "human", tab, url[:-1]], env=env, text=True, timeout=40
        )
        cli("tabs", "new", error="handoff in progress")
        assert rpc("tools/call", name="tabs", arguments={"action": "list"})["isError"]
        assert (root / "paused").exists()
        (root / "quit").touch()
        time.sleep(0.5)
        assert cli("tabs", "list")["tabs"] == []
        resumed = cli("tabs", "new", "--url", url)
        assert str(resumed["tab"]) != tab and Page.restored.wait(5), Page.visits
        cli("tabs", "close", "--tab", str(resumed["tab"]))
        cli("disconnect")
        print(
            "PASS: private Firefox, CLI + MCP, stale endpoint, locks, recording, simulated handoff, persistent cookie"
        )
    finally:
        (root / "quit").touch()
        mcp.stdin.close()
        relay.terminate()
        mcp.wait(timeout=5)
        relay.wait(timeout=20)


with (
    tempfile.TemporaryDirectory() as home,
    socket.socket() as bait,
    http.server.HTTPServer(("127.0.0.1", 0), Page) as page,
):
    bait.bind(("127.0.0.1", 0))
    bait.listen()
    threading.Thread(target=page.serve_forever, daemon=True).start()
    test(Path(home).resolve(), page, bait)
