import json
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import patina_thread as thread


class ThreadTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        env = patch.dict(thread.os.environ, ZMX_DIR=str(home))
        env.start()
        self.addCleanup(env.stop)
        paths = patch.multiple(thread, HOME=home, ROOT=home / "state", SESSIONS=home / "sessions")
        paths.start()
        self.addCleanup(paths.stop)
        for name in ("rows", "zmx", "control"):
            mock = patch.object(thread, name)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        self.row = {"name": "demo", "pid": "42", "created": "100", "clients": "0", "thread_id": "id"}
        self.row.update(thread_shell="ready", title="study")
        self.rows.return_value = {"demo": self.row}
        thread.track("demo")
        self.zmx.reset_mock()
        self.path = thread.record("demo")
        self.item = json.loads(self.path.read_bytes())

    key = "ab" * 16
    startup = ["fish", "-ilC", "pi"]

    def create(self, name, key=None):
        with patch("builtins.print") as output:
            if key is None:
                thread.main("check-pi", name.encode().hex())
            else:
                thread.main("create-named", name.encode().hex(), key, *self.startup)
            return output.call_args.args[0]

    @patch("patina_thread.launch")
    def test_named_create_is_bound_to_one_name_and_live_process(self, launch):
        name = "Pi '$(x); ="
        row = dict(name=name, pid="8", created="10", pi_creation=self.key, pi_pid="123")
        launch.return_value = row
        self.assertEqual(self.create(name), "pi-ready-v1")
        self.assertEqual(json.loads(self.create(name, self.key)), {"pid": 123})
        launch.assert_called_once_with(dict(name=name, id=self.key, cwd="."), None, startup=self.startup)
        self.rows.return_value[name] = row
        self.assertEqual(json.loads(self.create(name, self.key)), {"pid": 123})
        for other, key in [("other", self.key), (name, "ff" * 16), (name, None)]:
            self.assertEqual(self.create(other, key), "conflict")
        for replacement in [dict(pi_creation="other"), dict(pid="2"), dict(pi_pid="99")]:
            self.rows.return_value[name] = row | replacement
            self.assertEqual(self.create(name, self.key), "conflict")
        del self.rows.return_value[name]
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            self.create(name, self.key)
        launch.assert_called_once()
        self.zmx.assert_not_called()

    @patch("patina_thread.launch", side_effect=ValueError("startup timeout"))
    def test_interrupted_create_cannot_launch_twice(self, launch):
        with self.assertRaisesRegex(ValueError, "timeout"):
            self.create("abc", self.key)
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            self.create("abc", self.key)
        self.rows.return_value["abc"] = dict(pi_creation=self.key, pi_pid="120", pid="42", created="66")
        with self.assertRaisesRegex(ValueError, "unconfirmed"):
            self.create("abc", self.key)
        self.assertEqual(json.loads(thread.creation_receipt(self.key).read_bytes()), {"name": "abc"})
        launch.assert_called_once()

    @patch("patina_thread.launch")
    def test_destination_preflight_rejects_hidden_alias_pending_and_invalid(self, launch):
        self.row.update(picker="hidden", thread_id=self.key, pi_pid="45")
        thread.socket_path("alias").symlink_to("missing")
        for key in (None, self.key):
            for invalid in ("", ".", "..", "-x", "a/b", "a\n", "x\u200b", "é" * 33):
                self.assertEqual(self.create(invalid, key), "invalid")
            for name in ("demo", "alias"):
                self.assertEqual(self.create(name, key), "conflict")
        self.rows.return_value.clear()
        thread.save(dict(self.item, pending="peer"))
        for key in (None, self.key):
            self.assertEqual(self.create("demo", key), "conflict")
        launch.assert_not_called()
        self.zmx.assert_not_called()

    def test_platform_socket_limit_includes_terminator(self):
        for os_name, size in [("darwin", 104), ("linux", 108)]:
            with patch.object(thread.sys, "platform", os_name):
                with patch.dict(thread.os.environ, ZMX_DIR="/" + "d" * (size - 5)):
                    self.assertIsNotNone(thread.socket_path("é"))
                    self.assertIsNone(thread.socket_path("éx"))
                    self.assertEqual(self.create("éx"), "invalid")

    @patch("patina_thread.os.umask")
    @patch("patina_thread.os.execvp", side_effect=SystemExit)
    def test_standalone_terminal_attach_uses_literal_name_and_fixed_startup(self, execute, _):
        name = "$(x); ' \\"
        with self.assertRaises(SystemExit):
            thread.main("attach-pi", name.encode().hex(), *self.startup)
        with self.assertRaisesRegex(ValueError, "no longer available"):
            thread.main("attach-pi", "demo".encode().hex(), *self.startup)
        execute.assert_called_once_with("zmx", ["zmx", "attach", name, *self.startup])

    @patch("patina_thread.os.execvp")
    def test_start_pi_only_accepts_fixed_login_command_and_matching_session(self, execute):
        (thread.ROOT / (self.key + ".create")).write_text(json.dumps({"name": "demo"}))
        with patch.dict(thread.os.environ, ZMX_SESSION="demo"):
            for args in [(self.key, "fish", "-ilC", "bad"), ("bad", *self.startup)]:
                with self.assertRaises(ValueError):
                    thread.main("start-pi", *args)
            self.zmx.assert_not_called()
            thread.main("start-pi", self.key, *self.startup)
            self.zmx.assert_called_once_with("set", "demo", "pi_creation=" + self.key)
            execute.assert_called_once_with("fish", ["fish", "--features=no-query-term", "-ilC", "pi"])
        with patch.dict(thread.os.environ, ZMX_SESSION="wrong"):
            with self.assertRaisesRegex(ValueError, "Wrong session"):
                thread.main("start-pi", self.key, *self.startup)
        execute.assert_called_once()

    @patch("patina_thread.pty.fork", return_value=(0, 1))
    @patch("patina_thread.os.chdir")
    @patch("patina_thread.os._exit", side_effect=SystemExit)
    @patch("patina_thread.os.execvp")
    def test_web_bootstrap_never_labels_or_sends_to_a_racing_shell(self, execute, *_):
        name = "demo '$(x); ="
        with patch.dict(thread.os.environ), self.assertRaises(SystemExit):
            self.create(name, self.key)
        execute.assert_called_once_with(
            "zmx", ["zmx", "attach", name, "zmx-thread", "start-pi", self.key, *self.startup]
        )
        self.zmx.assert_not_called()

    @patch("patina_thread.pty.fork")
    def test_collision_at_final_recheck_does_not_attach(self, fork):
        self.rows.side_effect = [{}, {"new": self.row}]
        self.assertEqual(self.create("new", self.key), "conflict")
        fork.assert_not_called()
        self.zmx.assert_not_called()

    @patch("patina_thread.pty.fork", return_value=(42, 101))
    @patch("patina_thread.select.select", return_value=([], [], []))
    @patch("patina_thread.os.close")
    @patch("patina_thread.os.waitpid")
    def test_racing_pi_cannot_supply_a_route(self, wait, close, *_):
        self.rows.side_effect = [{}, {}, {"new": dict(pi_pid="22", pi_state="waiting", thread_id=self.key)}]
        with self.assertRaisesRegex(ValueError, "Unrelated Pi"):
            self.create("new", self.key)
        close.assert_any_call(101)
        wait.assert_called_once_with(42, 0)
        self.zmx.assert_not_called()

    def pi_session(self):
        self.row.update(pi_pid="7", pi_heartbeat=str(int(time.time())), pi_state="waiting")
        self.row.update(pi_prompt="0", pi_compacting="0", pi_bg_tasks="0", pi_subagents="0")
        thread.SESSIONS.mkdir(exist_ok=True)
        file = thread.SESSIONS / "fixture.jsonl"
        file.write_bytes(b"fixture\n")
        thread.track("demo", str(file), "7")
        self.zmx.reset_mock()
        self.item = json.loads(self.path.read_bytes())

    def test_fork_allows_new_settings_but_not_changed_or_missing_messages(self):
        original = b'{"id":"a"}\n{"message":"test"}\n'
        fork = b'{"id":"b"}\n{"message":"test"}\n'
        thread.verify_fork(original, fork + b'{"setting":true}\n')
        for bad in [original, b'{"id":"b"}\n', fork.replace(b"test", b"lost")]:
            with self.assertRaises(ValueError):
                thread.verify_fork(original, bad)

    def test_title_preserves_spaces_without_setting_other_labels(self):
        title = "study thread_shell=ready"
        thread.main("title", "demo", "id:42-100", title)
        self.zmx.assert_called_once_with("set", "demo", "title=study_thread_shell_ready")
        item = json.loads(self.path.read_bytes())
        self.assertEqual(thread.title_of(item, self.row | {"title": "study_thread_shell_ready"}), title)
        self.assertEqual(thread.title_of(item, self.row | {"title": "external"}), "external")

    def test_dead_session_never_lists_or_moves_and_name_is_reusable(self):
        self.rows.return_value = {}
        with patch("builtins.print") as output:
            thread.listing()
            output.assert_not_called()
        with self.assertRaisesRegex(ValueError, "Session changed"):
            thread.main("move", "demo", "id:42-100", "peer")
        self.rows.return_value = {"demo": {"name": "demo", "pid": "99", "created": "101"}}
        thread.track("demo")
        fresh = json.loads(self.path.read_bytes())
        self.assertNotEqual(fresh["id"], "id")
        self.assertEqual(fresh["daemon"], "99-101")
        self.assertEqual(fresh["title"], "demo")

    def test_legacy_offline_query_never_lists_local_sessions(self):
        with patch("builtins.print") as output:
            thread.main("list", "missing-peer")
            output.assert_not_called()

    def test_same_host_is_not_a_move_destination(self):
        with self.assertRaisesRegex(ValueError, "another host"):
            thread.main("move", "demo", "id:42-100", thread.HOST)

    @patch("patina_thread.pty.fork", return_value=(0, 1))
    @patch("patina_thread.os.chdir")
    @patch("patina_thread.os._exit", side_effect=SystemExit)
    @patch("patina_thread.os.execvp")
    def test_bootstrap_disables_unanswered_fish_queries(self, execute, *_):
        self.rows.return_value = {}
        with patch.dict(thread.os.environ):
            for data in (b"", b"transcript"):
                with self.assertRaises(SystemExit):
                    thread.launch(self.item, data)
                args = execute.call_args.args[1]
                shell = args.index("fish")
                self.assertEqual(args[shell + 1 : shell + 3], ["-il", "--features=no-query-term"])
                self.assertEqual("-C" in args, bool(data))

    @patch("patina_thread.pty.fork", return_value=(0, 1))
    @patch("patina_thread.os.chdir")
    @patch("patina_thread.os._exit", side_effect=SystemExit)
    @patch("patina_thread.os.execvp", side_effect=OSError)
    def test_picker_scope_failure_never_retries_unprotected(self, execute, *_):
        self.rows.return_value = {}
        name = "demo $HOME"
        attach = ["zmx", "attach", "--labels", "thread_id=" + self.item["id"], name,
                  "fish", "-il", "--features=no-query-term"]
        runner = "/bin/systemd-run"
        scope = [runner, "--user", "--scope", "--quiet", "--collect", "--expand-environment=no", "--"]
        for prefix in (scope, []):
            with self.subTest(prefix=prefix), patch.dict(thread.os.environ, clear=True):
                if prefix:
                    thread.os.environ["ZMX_PICKER_SYSTEMD_RUN"] = runner
                execute.reset_mock()
                with self.assertRaises(SystemExit):
                    thread.launch(dict(self.item, name=name), None)
                args = prefix + attach
                execute.assert_called_once_with(args[0], args)
                self.assertNotIn("ZMX_PICKER_SYSTEMD_RUN", thread.os.environ)

    def test_recheck_before_kill(self):
        for changed in [{"pid": "43"}, {"clients": "1"}, {"thread_shell": "busy"}]:
            self.rows.side_effect = [{"demo": self.row}, {"demo": self.row | changed}]
            with self.assertRaises(ValueError):
                thread.main("delete", "demo", "id:42-100")
        self.zmx.assert_not_called()

    def test_pi_safety(self):
        self.pi_session()
        for key in ("pi_compacting", "pi_prompt", "pi_bg_tasks", "pi_subagents", "pi_heartbeat", "pi_pid"):
            self.rows.return_value = {"demo": self.row | {key: "1"}}
            with self.assertRaises(ValueError):
                thread.idle(self.item)

    @patch("patina_thread.os.kill")
    def test_attached_prompt_allowed_for_move_only(self, signal):
        self.pi_session()
        self.row.update(clients="2", pi_prompt="1")
        thread.idle(self.item, moving=True)
        signal.assert_called_once_with(7, 0)
        with self.assertRaisesRegex(ValueError, "Detach"):
            thread.idle(self.item)
        busy = {"pi_state": "working", "pi_bg_tasks": "1", "pi_compacting": "1", "pi_subagents": "2"}
        for field, value in busy.items():
            self.rows.return_value = {"demo": self.row | {field: value}}
            with self.assertRaisesRegex(ValueError, "confirm"):
                thread.idle(self.item, moving=True)
            thread.idle(self.item, moving=True, confirmed=True)
        for field in ("pi_pid", "pi_heartbeat", "thread_id", "created"):
            self.rows.return_value = {"demo": self.row | {field: "0"}}
            with self.assertRaises(ValueError):
                thread.idle(self.item, moving=True, confirmed=True)

    @patch("patina_thread.subprocess.run")
    @patch("patina_thread.os.kill")
    def test_preflight_fails_before_interruption(self, signal, run):
        self.pi_session()
        for reply in (b"collision", b"missing-directory", b"zmx-thread-v2 peer", b"zmx-thread-v3 other"):
            run.return_value = subprocess.CompletedProcess([], 0, reply)
            with self.assertRaisesRegex(ValueError, "Destination"):
                thread.main("interrupt-move", "demo", "id:42-100", "peer")
        self.control.assert_not_called()
        self.zmx.assert_not_called()

    @patch("patina_thread.subprocess.run")
    @patch("patina_thread.os.kill")
    def test_continue_only_after_source_exit(self, signal, run):
        self.control.return_value = {"compacting": True}
        for exited in [False, True]:
            self.pi_session()

            def kill(*args, exited=exited):
                if exited:
                    self.rows.return_value = {}

            self.zmx.side_effect = kill
            run.reset_mock()
            replies = (b"zmx-thread-v3 peer", json.dumps(self.item).encode(), b"accepted")
            run.side_effect = [subprocess.CompletedProcess([], 0, reply) for reply in replies]
            if exited:
                thread.main("interrupt-move", "demo", "id:42-100", "peer")
                self.assertEqual(run.call_count, 3)
                self.assertEqual(run.call_args.args[0][-1], "zmx-thread continue")
                self.assertTrue(json.loads(run.call_args.kwargs["input"])["handoff"]["compacting"])
            else:
                with self.assertRaisesRegex(ValueError, "still running"):
                    thread.main("interrupt-move", "demo", "id:42-100", "peer")
                self.assertEqual(run.call_count, 2)
                thread.main("keep-source", "demo", "peer", "--destination-checked")
            self.zmx.assert_called_with("kill", "demo", "--force")

    @patch("patina_thread.subprocess.run")
    def test_collision_and_lost_ack_never_close_source(self, run):
        probe = subprocess.CompletedProcess([], 0, b"zmx-thread-v3 peer")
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
        self.zmx.assert_not_called()
