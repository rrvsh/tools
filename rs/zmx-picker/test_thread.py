import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import thread


class ThreadTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        patches = patch.multiple(
            thread,
            ROOT=home / "state",
            CACHE=home / "cache",
            SESSIONS=home / "sessions",
        )
        patches.start()
        self.addCleanup(patches.stop)
        self.row = dict(
            pid="42", created="100", clients="0", thread_id="id", thread_shell="ready"
        )
        self.item = dict(
            name="demo",
            id="id",
            title="study",
            daemon="42-100",
            cwd=".",
            pi="",
            file="",
        )
        thread.save(self.item)
        self.path = thread.record("demo")

    def test_fork_allows_new_settings_but_not_changed_or_missing_messages(self):
        original = b'{"id":"a"}\n{"message":"test"}\n'
        fork = b'{"id":"b"}\n{"message":"test"}\n'
        thread.verify_fork(original, fork + b'{"setting":true}\n')
        for bad in [original, b'{"id":"b"}\n', fork.replace(b"test", b"lost")]:
            with self.assertRaises(ValueError):
                thread.verify_fork(original, bad)

    @patch("thread.rows")
    @patch("thread.zmx")
    def test_suspend_and_delete(self, zmx, rows):
        rows.return_value = {"demo": self.row}
        thread.main("suspend", "demo", "id:42-100")
        zmx.assert_called_once_with("kill", "demo")
        self.assertTrue(self.path.exists())
        rows.return_value = {}
        thread.main("delete", "demo", "id:saved")
        self.assertFalse(self.path.exists())
        self.assertFalse((thread.CACHE / thread.HOST / self.path.name).exists())

    @patch("thread.rows")
    @patch("thread.zmx")
    def test_recheck_before_kill(self, zmx, rows):
        for changed in [dict(pid="43"), dict(clients="1"), dict(thread_shell="busy")]:
            rows.side_effect = [
                {"demo": self.row},
                {"demo": self.row},
                {"demo": self.row | changed},
            ]
            with self.assertRaises(ValueError):
                thread.main("suspend", "demo", "id:42-100")
        zmx.assert_not_called()

    @patch("thread.rows")
    def test_pi_safety(self, rows):
        item = self.item | dict(pi="7")
        row = self.row | dict(
            pi_pid="7",
            pi_heartbeat=str(int(time.time())),
            pi_state="waiting",
            pi_prompt="0",
            pi_compacting="0",
            pi_bg_tasks="0",
            pi_subagents="0",
        )
        for key in (
            "pi_compacting",
            "pi_prompt",
            "pi_bg_tasks",
            "pi_subagents",
            "pi_heartbeat",
            "pi_pid",
        ):
            rows.return_value = {"demo": row | {key: "1"}}
            with self.assertRaises(ValueError):
                thread.idle(item)

    @patch("thread.rows")
    @patch("thread.zmx")
    @patch("thread.subprocess.run")
    def test_collision_and_lost_ack_never_close_source(self, run, zmx, rows):
        rows.return_value = {"demo": self.row}
        probe = subprocess.CompletedProcess([], 0, b"zmx-thread-v1 peer")
        run.side_effect = [probe, subprocess.CompletedProcess([], 0, b"collision")]
        with self.assertRaisesRegex(ValueError, "taken"):
            thread.main("move", "demo", "id:42-100", "peer")
        self.assertNotIn("pending", json.loads(self.path.read_bytes()))
        run.side_effect = [probe, subprocess.CompletedProcess([], 1, b"")]
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            thread.main("move", "demo", "id:42-100", "peer")
        with self.assertRaisesRegex(ValueError, "Unconfirmed"):
            thread.main("move", "demo", "id:42-100", "peer")
        self.assertEqual(run.call_count, 4)
        thread.main("keep-source", "demo", "peer", "--destination-checked")
        self.assertNotIn("pending", json.loads(self.path.read_bytes()))
        zmx.assert_not_called()
