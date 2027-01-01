"""Run against an isolated Unix socket and fake Pi. Never open a personal history."""

import http.client
import json
import os
from pathlib import Path
import socket
import socketserver
import sqlite3
import subprocess
import tempfile
import sys
import threading
import time
import unittest


class Bridge(socketserver.StreamRequestHandler):
    def handle(self):
        request = json.loads(self.rfile.readline())
        reply = getattr(
            self.server, "status", {"runtime": "first", "id": "test", "name": "synthetic"}
        )
        if request["op"] == "send":
            self.server.sent.append(request)
            if request["request"] == "lost":
                return
            reply = {"state": "queued"}
        self.wfile.write(json.dumps(reply).encode() + b"\n")


class Peer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / ".local/state/wetware-v05"
        self.root.mkdir(parents=True)
        self.bridge = socketserver.UnixStreamServer(str(self.root / "a.pi"), Bridge)
        self.bridge.sent = []
        self.addCleanup(self.bridge.server_close)
        threading.Thread(target=self.bridge.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(self.bridge.shutdown)
        self.start()

    def start(self, **overrides):
        env = dict(
            os.environ,
            HOME=str(self.home),
            WETWARE_CLIENT=str(self.root / "client"),
            WETWARE_ORIGINS="https://one.invalid:8452,https://two.invalid:8452",
            WETWARE_VOICE="0",
            XDG_RUNTIME_DIR=str(self.home),
            XDG_STATE_HOME=str(self.home / ".local/state"),
        )
        env.update(overrides)
        binary = Path(os.environ["WETWARE_TEST_BINARY"])
        if "PATH" in overrides:
            # The Nix wrapper would put real zmx ahead of the isolated fixture.
            unwrapped = binary.with_name(".wetware-peer-wrapped")
            if unwrapped.exists():
                binary = unwrapped
        self.proc = subprocess.Popen([binary], env=env)
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and self.proc.poll() is None:
            try:
                if self.call("sessions")[0] == 200:
                    return
            except (FileNotFoundError, ConnectionRefusedError):
                time.sleep(0.02)
        self.fail("peer not ready")

    def stop(self):
        self.proc.terminate()
        self.proc.wait(timeout=3)

    def call(self, path, data=None, method=None, **headers):
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(4)
            sock.connect(str(self.root / "web.sock"))
            conn = http.client.HTTPConnection("localhost")
            conn.sock = sock
            conn.request(method or ("POST" if data else "GET"), "/v1/" + path, json.dumps(data) if data else None, {"X-Wetware": "5", **({"Content-Type": "application/json"} if data else {}), **headers})
            with conn.getresponse() as response:
                return response.status, response.read()

    def test_receipts(self):
        path = "sessions/test/commands"
        body = dict(op="send", runtime="first", request="a", text="identical", mode="steer")
        self.assertEqual(self.call(path, body)[0], 202)
        self.assertEqual(self.call(path, body)[0], 200)
        self.assertEqual(self.call(path, dict(body, text="different"))[0], 409)
        self.assertEqual(self.call(path, dict(body, request="b"))[0], 202)
        self.assertEqual(self.call(path, dict(body, request="c", runtime="replaced"))[0], 409)
        lost = dict(body, request="lost")
        self.assertEqual(self.call(path, lost)[0], 503)
        self.stop()
        self.start()
        self.assertEqual(json.loads(self.call(path, lost)[1]), {"state": "uncertain"})
        self.assertEqual([r["request"] for r in self.bridge.sent], ["a", "b", "lost"])

    def test_conflict(self):
        with socketserver.UnixStreamServer(str(self.root / "b.pi"), Bridge) as other:
            threading.Thread(target=other.serve_forever, args=(0.02,), daemon=True).start()
            try:
                self.assertTrue(all(s["conflict"] for s in json.loads(self.call("sessions")[1])["sessions"]))
                self.assertEqual(self.call("sessions/test/snapshot")[0], 409)
                self.assertEqual(self.call("sessions/test/commands", dict(op="send", request="a", runtime="first"))[0], 409)
                self.assertEqual(self.bridge.sent, [])
            finally:
                other.shutdown()

    def test_unregistered_writer_is_not_a_session(self):
        control = self.home / ".local/state/zmx-threads/control"
        control.mkdir(parents=True)
        # The peer verifies kernel credentials, a controlling TTY and an explicit Pi ID.
        master, slave = os.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        fixture = self.home / "writer.py"
        fixture.write_text("""
import fcntl, os, socket, sys, termios
fcntl.ioctl(0, termios.TIOCSCTTY, 0)
s = socket.socket(socket.AF_UNIX)
s.bind(f'{sys.argv[1]}/{os.getpid()}.sock')
s.listen()
print('ready', flush=True)
while True:
    s.accept()[0].close()
""")
        with sqlite3.connect(self.root / "state.sqlite") as db:
            db.execute("INSERT INTO sessions VALUES ('saved', 'draft', 'one')")
        for sid in ("test", "saved"):
            with subprocess.Popen(
                ["pi", str(fixture), str(control), "--session-id", sid],
                executable=sys.executable, stdin=slave, stdout=subprocess.PIPE,
                start_new_session=True, text=True,
            ) as proc:
                try:
                    self.assertEqual(proc.stdout.readline().strip(), "ready")
                    rows = json.loads(self.call("sessions")[1])["sessions"]
                    if sid == "test":
                        self.assertEqual([r["id"] for r in rows], ["test", "saved"])
                        self.assertTrue(rows[0]["conflict"])
                        self.assertEqual(self.call("sessions/test/commands", dict(op="send", request="blocked", runtime="first"))[0], 409)
                        self.assertEqual(self.bridge.sent, [])
                    else:
                        self.assertEqual([r["id"] for r in rows], ["test"])
                        self.assertEqual(self.call("sessions", dict(name="draft", resume="saved", request="two"))[0], 409)
                finally:
                    proc.terminate()

    @unittest.skipUnless(sys.platform == "linux", "Linux voice peer")
    def test_use_for_calls(self):
        sid = "0123456789abcdef" * 2
        self.bridge.status = dict(runtime="first", id=sid, terminal="ww-" + sid)
        path = f"sessions/{sid}/commands"
        body = dict(op="useForCalls", runtime="first", request="select")
        self.assertEqual(self.call(path, body)[0], 403)
        self.stop()
        self.start(WETWARE_VOICE="1", WETWARE_ORIGINS="https://nemesis.invalid:8452")
        target = self.home / ".local/state/pi-voice/target"
        target.parent.mkdir(mode=0o755)
        target.write_bytes(b"a" * 32)
        old = target.stat().st_ino
        self.assertEqual(self.call(path, dict(body, runtime="stale"))[0], 409)
        for invalid in (sid.upper(), sid[:-1], sid + "0"):
            self.bridge.status.update(id=invalid, terminal="ww-" + invalid)
            self.assertEqual(self.call(f"sessions/{invalid}/commands", body)[0], 409)
        self.bridge.status.update(id=sid, terminal="ww-" + "b" * 32)
        self.assertEqual(self.call(path, body)[0], 409)
        self.bridge.status["terminal"] = "ww-" + sid
        self.assertEqual(self.call(path, body)[0], 503)
        self.assertEqual(target.read_bytes(), b"a" * 32)
        agent = self.home / "pi-voice" / sid / "agent.sock"
        agent.parent.mkdir(parents=True)
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(agent))
            self.assertEqual(self.call(path, body)[0], 503)
            self.assertEqual(target.read_bytes(), b"a" * 32)
            listener.listen()
            listener.settimeout(1)
            with sqlite3.connect(self.root / "state.sqlite") as db:
                db.execute("INSERT INTO sessions VALUES (?, 'fresh', 'first')", (sid,))
            self.assertEqual(self.call(path, body)[0], 409)
            listener.accept()[0].close()
            self.assertEqual(target.read_bytes(), b"a" * 32)
            history = self.root / "sessions" / f"saved_{sid}.jsonl"
            history.write_text(json.dumps(dict(type="session", id=sid)) + "\n")
            self.assertEqual(self.call(path, body)[0], 202)
            with listener.accept()[0] as probe:
                probe.settimeout(1)
                self.assertEqual(probe.recv(1), b"")
        self.assertEqual(self.call(path, body)[0], 200)
        self.assertNotEqual(target.stat().st_ino, old)
        self.assertEqual(target.read_bytes(), sid.encode())
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(target.parent.stat().st_mode & 0o777, 0o700)

    @unittest.skipUnless(sys.platform == "linux", "Linux boot identity")
    def test_voice_resume_once_per_boot(self):
        self.stop()
        env = dict(
            WETWARE_VOICE="1",
            WETWARE_ORIGINS="https://nemesis.invalid:8452",
            PATH=str(self.home),
        )
        zmx = self.home / "zmx"
        zmx.write_text('#!/bin/sh\necho "$@" >> "$HOME/launches"\n')
        zmx.chmod(0o700)
        launches = self.home / "launches"
        self.start(**env)
        self.stop()
        sid = "ab" * 16
        target = self.home / ".local/state/pi-voice/target"
        target.parent.mkdir()
        target.write_text(sid)
        with sqlite3.connect(self.root / "state.sqlite") as db:
            db.execute("INSERT INTO sessions VALUES (?, 'notes', 'one')", (sid,))
        history = self.root / "sessions" / f"saved_{sid}.jsonl"
        history.parent.mkdir()
        history.write_text(json.dumps(dict(type="session", id=sid)) + "\n")
        self.start(**env)
        self.stop()
        self.assertFalse(launches.exists())
        marker = self.root / "voice-boot"
        marker.write_text("previous boot")
        self.start(**env)
        self.stop()
        self.start(**env)
        self.stop()
        lines = launches.read_text().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].startswith(f"attach ww-{sid} "))
        self.assertIn(f" writer --session {history} ", lines[0])
        marker.write_text("previous boot")
        self.bridge.status = dict(runtime="first", id=sid, terminal="ww-" + sid)
        self.start(**env)
        self.assertEqual(launches.read_text().splitlines(), lines)

    @unittest.skipUnless(sys.platform == "linux", "Nemesis voice files")
    def test_private_voice_files(self):
        folder = self.home / ".local/state/pi-voice"
        folder.mkdir()
        key = folder / "openai"
        key.write_text("synthetic")
        alias = self.home / "alias"
        alias.symlink_to(key)
        source = self.home / "apps/pi-voice/README.md"
        source.parent.mkdir(parents=True)
        source.write_text("source")
        self.assertEqual(self.call(f"files?path={source}"), (200, b"source"))
        for path in (key, alias):
            self.assertEqual(self.call(f"files?path={path}")[0], 404)

    def test_access(self):
        self.assertEqual(self.call("sessions", Origin="https://bad.invalid")[0], 403)
        self.assertEqual(self.call("sessions", Origin="https://two.invalid:8452", method="OPTIONS")[0], 204)
        self.assertEqual(self.call("sessions", **{"X-Wetware": "0"})[0], 403)
        path = self.home / "file.txt"
        path.write_text("abcdef")
        self.assertEqual(self.call(f"files?path={path}", Range="bytes=2-3"), (206, b"cd"))
        self.assertEqual(self.call(f"files?path={path}", Range="bytes=6-")[0], 416)
        self.assertEqual(self.call("files?path=relative")[0], 400)

    def test_ui(self):
        binary = Path(os.environ['WETWARE_TEST_BINARY']).with_name('wetware-ui')
        cli = [binary] if binary.exists() else [sys.executable, Path(__file__).parents[1] / 'ui.py']
        env = dict(os.environ, HOME=str(self.home), WETWARE_SESSION_ID='test', WETWARE_RUNTIME='first')
        self.assertEqual(self.call('threads/test', {'revision': 0, 'source': 'keep'}, 'PUT')[0], 200)
        css = '#log { color: white }'
        for args, code in [(['read'], 0), (['apply', '1'], 0), (['apply', '1'], 1), (['rollback', '2'], 0)]:
            result = subprocess.run([*cli, *args], env=env, text=True, input=css, capture_output=True)
            self.assertEqual(result.returncode, code, result.stderr)
        doc = json.loads(self.call('threads/test')[1])
        self.assertEqual(doc, dict(revision=3, source='keep', css='', previousCss=css))
        env['WETWARE_RUNTIME'] = 'stale'
        self.assertNotEqual(subprocess.run([*cli, 'rollback', '3'], env=env, capture_output=True).returncode, 0)
        self.assertEqual(json.loads(self.call('threads/test')[1]), doc)

    def test_module(self):
        cli = [sys.executable, Path(__file__).parents[1] / 'ui.py', '--module']
        env = dict(os.environ, HOME=str(self.home), WETWARE_SESSION_ID='test', WETWARE_RUNTIME='first')
        for args, code in [(['apply', '0'], 0), (['apply', '0'], 1), (['rollback', '1'], 0)]:
            result = subprocess.run([*cli, *args], env=env, text=True, input='export default () => {}', capture_output=True)
            self.assertEqual(result.returncode, code, result.stderr)
        self.assertEqual(json.loads(self.call('threads/test?since=2')[1]), {'revision': 2})
        self.assertEqual(json.loads(self.call('threads/test?since=1')[1]), {'revision': 2, 'source': '', 'css': None})
        self.assertEqual(json.loads(self.call('threads/test')[1])['previous'], 'export default () => {}')

    def test_thread_revision(self):
        data = {"revision": 0, "source": "test"}
        self.assertEqual(self.call("threads/test?runtime=stale", data, "PUT")[0], 409)
        self.assertEqual(self.call("threads/test", data, "PUT")[0], 200)
        self.assertEqual(self.call("threads/test", data, "PUT")[0], 409)
        self.assertEqual(self.call("threads/test", dict(data, revision=1), "GET")[0], 400)
        self.assertEqual(json.loads(self.call("threads/test")[1])["revision"], 1)


if __name__ == "__main__":
    unittest.main()
