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
    def test_delete_saved(self, zmx, rows):
        rows.return_value = {}
        thread.main("delete", "demo", "id:saved")
        zmx.assert_not_called()
        self.assertFalse(self.path.exists())
        self.assertFalse((thread.CACHE / thread.HOST / self.path.name).exists())

    @patch("thread.rows")
    @patch("thread.zmx")
    def test_recheck_before_kill(self, zmx, rows):
        for changed in [dict(pid="43"), dict(clients="1"), dict(thread_shell="busy")]:
            rows.side_effect = [
                {"demo": self.row},
                {"demo": self.row | changed},
            ]
            with self.assertRaises(ValueError):
                thread.main("delete", "demo", "id:42-100")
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

    @patch("thread.os.kill")
    @patch("thread.rows")
    def test_attached_prompt_allowed_for_move_only(self, rows, signal):
        self.item["pi"] = "7"
        row = self.row | dict(
            pi_pid="7",
            pi_heartbeat=str(int(time.time())),
            clients="2",
            pi_state="waiting",
            pi_prompt="1",
            pi_compacting="0",
            pi_subagents="0",
            pi_bg_tasks="0",
        )
        rows.return_value = {"demo": row}
        thread.idle(self.item, moving=True)
        signal.assert_called_once_with(7, 0)
        with self.assertRaisesRegex(ValueError, "Detach"):
            thread.idle(self.item)
        for field, value in [
            ("pi_state", "working"),
            ("pi_bg_tasks", "1"),
            ("pi_compacting", "1"),
            ("pi_subagents", "2"),
        ]:
            rows.return_value = {"demo": row | {field: value}}
            with self.assertRaisesRegex(ValueError, "confirm"):
                thread.idle(self.item, moving=True)
            thread.idle(self.item, moving=True, confirmed=True)
        for field in ("pi_pid", "pi_heartbeat", "thread_id", "created"):
            rows.return_value = {"demo": row | {field: "0"}}
            with self.assertRaises(ValueError):
                thread.idle(self.item, moving=True, confirmed=True)

    @patch("thread.control")
    @patch("thread.idle")
    @patch("thread.rows")
    @patch("thread.zmx")
    @patch("thread.subprocess.run")
    def test_preflight_fails_before_interruption(self, run, zmx, rows, idle, control):
        thread.save(self.item | {"pi": "7"})
        rows.return_value = {"demo": self.row}
        idle.return_value = self.row
        for reply in [
            b"collision",
            b"missing-directory",
            b"zmx-thread-v1 peer",
            b"zmx-thread-v2 other",
        ]:
            run.return_value = subprocess.CompletedProcess([], 0, reply)
            with self.assertRaises(ValueError):
                thread.main("interrupt-move", "demo", "id:42-100", "peer")
        control.assert_not_called()
        zmx.assert_not_called()

    @patch("thread.transcript", return_value=b"fixture")
    @patch("thread.control", return_value={"compacting": True})
    @patch("thread.idle")
    @patch("thread.rows")
    @patch("thread.zmx")
    @patch("thread.subprocess.run")
    def test_continue_only_after_source_exit(
        self, run, zmx, rows, idle, control, transcript
    ):
        idle.return_value = dict(pi_state="waiting", pi_bg_tasks="0", pi_subagents="0")
        for exited in [False, True]:
            thread.save(self.item | {"pi": "7"})
            rows.side_effect = [
                {"demo": self.row},
                {} if exited else {"demo": self.row},
            ]
            run.reset_mock()
            run.side_effect = [
                subprocess.CompletedProcess([], 0, reply)
                for reply in (
                    b"zmx-thread-v2 peer",
                    json.dumps(self.item).encode(),
                    b"accepted",
                )
            ]
            if exited:
                thread.main("interrupt-move", "demo", "id:42-100", "peer")
                self.assertEqual(run.call_count, 3)
                self.assertEqual(run.call_args.args[0][-1], "zmx-thread continue")
                self.assertTrue(
                    json.loads(run.call_args.kwargs["input"])["handoff"]["compacting"]
                )
            else:
                with self.assertRaisesRegex(ValueError, "still running"):
                    thread.main("interrupt-move", "demo", "id:42-100", "peer")
                self.assertEqual(run.call_count, 2)
            zmx.assert_called_with("kill", "demo", "--force")

    @patch("thread.rows")
    @patch("thread.zmx")
    @patch("thread.subprocess.run")
    def test_collision_and_lost_ack_never_close_source(self, run, zmx, rows):
        rows.return_value = {"demo": self.row}
        probe = subprocess.CompletedProcess([], 0, b"zmx-thread-v2 peer")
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
