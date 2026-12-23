"""Fixture-only tests: no live journal, procfs or pstore access."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from unittest.mock import mock_open, patch


SCRIPT = Path(__file__).with_name("previous-boot.py")
spec = importlib.util.spec_from_file_location("previous_boot", SCRIPT)
boot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(boot)

PRIOR = "1" * 32
CURRENT = "2" * 32
PROC = b"22222222-2222-2222-2222-222222222222\n"
SECRET = "PRIVATE_SENTINEL"
BOOTS = [
    {"index": -1, "boot_id": PRIOR, "first_entry": 1, "last_entry": 10},
    {"index": 0, "boot_id": CURRENT, "first_entry": 11, "last_entry": 20},
]
KILL = f"Out of memory: Killed process 123 ({SECRET}) total-vm:100kB"
WATCHDOG = "clocksource: Watchdog remote CPU 12 read timed out"
UNCLEAN = (f"File /var/log/journal/{SECRET}/system.journal corrupted or uncleanly shut down, "
           f"renaming and replacing: {SECRET}")
JOURNALD = "systemd-journald.service"
POPEN = subprocess.Popen


def record(message, boot_id=PRIOR, transport="kernel", **fields):
    return json.dumps({"MESSAGE": message, "_BOOT_ID": boot_id, "_TRANSPORT": transport,
                       "__CURSOR": SECRET, "__REALTIME_TIMESTAMP": "1234567891234567",
                       "__MONOTONIC_TIMESTAMP": "123456789", **fields}).encode() + b"\n"


def child(code):
    def start(command, **kwargs):
        return POPEN([sys.executable, "-B", "-c", code], **kwargs)
    return start


class PreviousBoot(unittest.TestCase):
    def setUp(self):
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(contextlib.redirect_stdout(self.stdout))
        stack.enter_context(contextlib.redirect_stderr(self.stderr))
        stack.enter_context(patch.object(sys, "platform", "linux"))
        self.proc = stack.enter_context(patch("builtins.open", mock_open(read_data=PROC)))
        self.pstore = stack.enter_context(patch.object(
            os, "scandir", return_value=contextlib.nullcontext(iter([SECRET]))
        ))
        self.spawn = stack.enter_context(patch.object(
            subprocess, "Popen", side_effect=AssertionError("unexpected journal access")
        ))

    def tearDown(self):
        self.assertEqual(self.stderr.getvalue(), "")
        for private in (SECRET, PRIOR, CURRENT, "123456789", "Traceback"):
            self.assertNotIn(private, self.stdout.getvalue())

    def report(self, *responses, status=1):
        start = self.stdout.tell()
        with patch.object(boot, "journal", side_effect=responses):
            self.assertEqual(boot.main(), status)
        return self.stdout.getvalue()[start:]

    def test_cli_queries_and_markers(self):
        prior = b"".join([
            record("oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),global_oom,task=x"),
            record(KILL), record(KILL), record("worker invoked oom-killer: gfp_mask=0"),
            record(WATCHDOG), record("Reached target shutdown.target - System Shutdown.",
                                     transport="journal", _PID="1", _COMM="systemd"),
        ])
        current = record(UNCLEAN, CURRENT, "journal", _SYSTEMD_UNIT=JOURNALD)
        replies = iter([json.dumps(BOOTS).encode(), prior, current])

        def fake_journal(command, **kwargs):
            return child(f"import sys; sys.stdout.buffer.write({next(replies)!r})")(command, **kwargs)

        self.spawn.side_effect = fake_journal
        with self.assertRaises(SystemExit) as result:
            runpy.run_path(str(SCRIPT), run_name="__main__")
        self.assertEqual(result.exception.code, 0)
        self.proc.assert_called_once_with("/proc/sys/kernel/random/boot_id", "rb")
        self.pstore.assert_called_once_with("/sys/fs/pstore")
        base = ["journalctl", "--system", "--no-pager", "--output=json"]
        self.assertEqual([call.args[0] for call in self.spawn.call_args_list], [
            base + ["--list-boots", "-n", "2"],
            base + [f"--boot={PRIOR}", "-n", str(boot.TAIL), f"--output-fields={boot.FIELDS}"],
            base + [f"--boot={CURRENT}", "-n", f"+{boot.EARLY}", f"--output-fields={boot.FIELDS}"],
        ])
        text = self.stdout.getvalue()
        for marker in ("kernel global OOM", "kernel OOM invocation", "kernel OOM kill",
                       "kernel clocksource watchdog timeout", "PID 1 shutdown marker",
                       "journald corrupt/unclean file", "pstore: entries visible", "bounded",
                       "does not establish a crash or its cause"):
            self.assertIn(marker, text)
        self.assertEqual(text.count("kernel OOM kill"), 1)

    def test_near_misses_wrong_sources_and_windows(self):
        prior = b"".join(record(message) for message in (
            "worker invoked oom-killer: not an event",
            "NMI watchdog: Enabled", "MCE: In-kernel MCE decoding enabled",
            "[drm] Registered 1 planes with drm panic", "[1234] 1000 systemd-oomd",
            "watchdog: watchdog0: watchdog did not stop!", WATCHDOG + " (example)",
            "Tasks state (memory values in pages):", "quoted: " + KILL,
            "oom-kill:constraint=CONSTRAINT_MEMCG,global_oom,task=x",
        ))
        prior += record(KILL, transport="journal", SYSLOG_IDENTIFIER="kernel")
        prior += record(WATCHDOG, transport="stdout")
        prior += record("Reached target Shutdown.", transport="journal", _PID="55",
                        _COMM="systemd", SYSLOG_PID="1")
        prior += record("Reached target Shutdown.", transport="journal", _PID="1", _COMM="other")
        prior += record(UNCLEAN, transport="journal", _SYSTEMD_UNIT=JOURNALD)
        current = record(UNCLEAN, CURRENT, "journal", SYSLOG_IDENTIFIER="systemd-journald")
        current += record("uncleanly shut down", CURRENT, "journal", _SYSTEMD_UNIT=JOURNALD)
        current += record(KILL, CURRENT)
        text = self.report(json.dumps(BOOTS), prior, current, status=0)
        self.assertEqual(text.count("no selected signatures seen"), 2)

    def test_partial_and_malformed_trailing_record(self):
        prior = record(WATCHDOG) + record(KILL, CURRENT) + record(None) + record([65, 66])
        prior += record([KILL, KILL]) + b'{"MESSAGE":"PRIVATE_SENTINEL'
        text = self.report(json.dumps(BOOTS), prior, b"\xff", status=1)
        self.assertIn("partial, 5 unreadable or mismatched", text)
        self.assertIn("kernel clocksource watchdog timeout", text)
        self.assertNotIn("kernel OOM kill", text)
        self.assertIn("unknown (no readable matching records)", text)
        self.assertNotIn("no selected signatures seen", text)

    def test_no_previous_or_current_records(self):
        self.pstore.return_value = contextlib.nullcontext(iter([]))
        text = self.report(json.dumps(BOOTS[1:]), b"")
        self.assertIn("missing; no earlier system boot visible", text)
        self.assertIn("unknown (no records visible)", text)
        self.assertIn("pstore: directory empty", text)

    def test_invalid_or_hidden_current_boot_stops_before_windows(self):
        self.pstore.side_effect = PermissionError(SECRET)
        for rows in ([], {}, [None], BOOTS[::-1], [BOOTS[0], BOOTS[1], BOOTS[1]],
                     [dict(BOOTS[0], boot_id=CURRENT), BOOTS[1]],
                     [dict(BOOTS[0], boot_id=SECRET), BOOTS[1]],
                     [BOOTS[0], dict(BOOTS[1], boot_id="3" * 32)]):
            with self.subTest(rows=rows):
                self.assertIn("comparison: unknown", self.report(json.dumps(rows)))
        self.assertIn("malformed boot list", self.report(b"[" + SECRET.encode()))
        self.assertIn("pstore: unknown", self.stdout.getvalue())
        self.proc.side_effect = OSError(SECRET)
        self.assertIn("running boot ID unavailable", self.report())

    def test_failed_window_does_not_hide_independent_evidence(self):
        self.pstore.side_effect = FileNotFoundError(SECRET)
        text = self.report(json.dumps(BOOTS), boot.Unavailable("journalctl timed out"),
                           record(UNCLEAN, CURRENT, "journal", _SYSTEMD_UNIT=JOURNALD))
        self.assertIn("pstore: directory missing", text)
        self.assertIn("unknown (journalctl timed out); window discarded", text)
        self.assertIn("journald corrupt/unclean file", text)
        self.assertNotIn("no selected signatures seen", text)

    def test_too_many_entries_discarded(self):
        with patch.object(boot, "TAIL", 1):
            text = self.report(json.dumps(BOOTS), record(KILL) * 2, record("ok", CURRENT))
        self.assertIn("entry limit exceeded", text)
        self.assertNotIn("kernel OOM kill", text)

    def test_bounded_subprocess_and_private_failures(self):
        for code, expected in (
            ("import sys; sys.stdout.write('PRIVATE_SENTINEL' * 5000)", "stdout byte limit"),
            ("import sys; sys.stderr.write('PRIVATE_SENTINEL' * 5000)", "stderr byte limit"),
            ("import sys; sys.stderr.write('PRIVATE_SENTINEL')", "reported warnings"),
            ("raise RuntimeError('PRIVATE_SENTINEL')", "journalctl failed"),
            ("import time; time.sleep(10)", "timed out"),
            ("import os,time; os.close(1); os.close(2); time.sleep(10)", "timed out"),
        ):
            with self.subTest(code=code), patch.object(boot, "STDOUT_BYTES", 8192), \
                    patch.object(boot, "SECONDS", 0.5 if "sleep" in code else 5):
                self.stdout.seek(0)
                self.stdout.truncate()
                self.spawn.side_effect = child(code)
                self.assertEqual(boot.main(), 1)
                self.assertIn(expected, self.stdout.getvalue())
                self.assertNotIn(SECRET, self.stdout.getvalue())
        self.spawn.side_effect = FileNotFoundError(SECRET)
        self.assertEqual(boot.main(), 1)
        self.assertIn("cannot run or read journalctl", self.stdout.getvalue())

    def test_unsupported_platform(self):
        with patch.object(sys, "platform", "darwin"):
            self.assertIn("requires Linux", self.report())
        self.proc.assert_not_called()
        self.pstore.assert_not_called()


if __name__ == "__main__":
    unittest.main()
