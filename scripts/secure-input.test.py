"""Exercise the secure-input recipe without sampling a live session or process."""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
from io import StringIO
from pathlib import Path
import plistlib
import subprocess
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("secure_input", Path(__file__).with_name("secure-input.py"))
secure_input = importlib.util.module_from_spec(spec)
spec.loader.exec_module(secure_input)

ON_CONSOLE = "kCGSSessionOnConsoleKey"
PID = "kCGSSessionSecureInputPID"
SESSION = {ON_CONSOLE: True, PID: 123, "private": "secret"}


class SecureInputTest(unittest.TestCase):
    def setUp(self):
        self.carbon = Mock()
        self.libproc = Mock()
        self.enabled = self.carbon.IsSecureEventInputEnabled
        self.pidpath = self.libproc.proc_pidpath
        self.pidpath.side_effect = self.resolve
        self.path = b"/secret/Example App"
        self.ioreg = Mock(return_value=subprocess.CompletedProcess(
            [], 0, plistlib.dumps({"IOConsoleUsers": [SESSION]}), b"secret stderr"
        ))
        libraries = {
            "/System/Library/Frameworks/Carbon.framework/Carbon": self.carbon,
            "/usr/lib/libproc.dylib": self.libproc,
        }
        for stub in [
            patch.object(secure_input.sys, "platform", "darwin"),
            patch.object(secure_input.ctypes, "CDLL", side_effect=libraries.__getitem__),
            patch.object(secure_input.subprocess, "run", self.ioreg),
        ]:
            stub.start()
            self.addCleanup(stub.stop)

    def resolve(self, pid, buffer, size):
        self.assertEqual((pid, size), (123, 4096))
        buffer.value = self.path
        return len(self.path)

    def check(self, states, status, code=0):
        self.enabled.side_effect = states
        stdout, stderr = StringIO(), StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            result = secure_input.main()
        self.assertEqual(result, code)
        self.assertEqual(stdout.getvalue(), f"Secure Input: {status}\n")
        self.assertEqual(stderr.getvalue(), "")

    def test_enabled_reports_only_escaped_basename_for_console_session(self):
        self.ioreg.return_value.stdout = plistlib.dumps({
            "IOConsoleUsers": [{ON_CONSOLE: False, PID: 456}, SESSION],
        })
        self.path = b"/secret/Example App\n\x1b[31m\x7f\xff"
        calls = Mock()
        calls.attach_mock(self.enabled, "state")
        calls.attach_mock(self.ioreg, "registry")
        calls.attach_mock(self.pidpath, "lookup")
        self.check(
            [1, 1, 1],
            r"enabled; reported PID 123 ('Example App\n\x1b[31m\x7f\udcff'), not confirmed as the cause",
        )
        self.assertEqual(
            [event[0] for event in calls.mock_calls],
            ["state", "registry", "state", "lookup", "state"],
        )
        self.ioreg.assert_called_once_with(
            ["/usr/sbin/ioreg", "-a", "-d", "1", "-k", "IOConsoleUsers"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=3,
        )

    def test_disabled_does_not_resolve_stale_pid(self):
        self.check([0, 0], "disabled; registry PID may be stale")
        self.ioreg.return_value.stdout = plistlib.dumps({"IOConsoleUsers": [{ON_CONSOLE: True}]})
        self.check([0, 0], "disabled")
        self.pidpath.assert_not_called()

    def test_changed_or_failed_before_lookup(self):
        self.check([OSError("secret")], "unknown", 1)
        self.ioreg.assert_not_called()
        self.check([1, 0], "state changed during sample", 1)
        self.check([0, 1], "state changed during sample", 1)
        self.check([1, OSError("secret")], "unknown", 1)
        self.pidpath.assert_not_called()

    def test_changed_or_failed_after_lookup_discards_attribution(self):
        self.check([1, 1, 0], "state changed during sample", 1)
        self.check([1, 1, OSError("secret")], "unknown", 1)
        self.assertEqual(self.pidpath.call_count, 2)

    def test_requires_unique_console_session_and_valid_pid(self):
        for sessions in [
            [], "secret", ["secret"], [{ON_CONSOLE: False, PID: 123}],
            [{ON_CONSOLE: 1, PID: 123}], [{ON_CONSOLE: True}],
            [SESSION, {ON_CONSOLE: True}], [SESSION, SESSION],
            *[[{ON_CONSOLE: True, PID: pid}] for pid in [True, "123", 1.5, 0, -1, 2**31, 2**32 + 123]],
        ]:
            with self.subTest(sessions=sessions):
                self.ioreg.return_value.stdout = plistlib.dumps({"IOConsoleUsers": sessions})
                self.check([1, 1], "enabled; attribution unknown")
        self.pidpath.assert_not_called()

    def test_registry_failure_preserves_state_and_redacts_errors(self):
        for data in [plistlib.dumps([SESSION]), b"<plist><integer>secret</integer></plist>"]:
            self.ioreg.return_value.stdout = data
            self.check([1, 1], "enabled; attribution unknown")
        for error in [
            subprocess.TimeoutExpired("ioreg", 3, output=b"secret", stderr=b"secret"),
            subprocess.CalledProcessError(1, "ioreg", output=b"secret", stderr=b"secret"),
            OSError("secret"),
        ]:
            self.ioreg.side_effect = error
            self.check([1, 1], "enabled; attribution unknown")
            self.check([0, 0], "disabled")
        self.pidpath.assert_not_called()

    def test_unresolved_process_preserves_state_without_pid(self):
        self.pidpath.side_effect = [0, -1, OSError("secret"), 0]
        for _ in range(3):
            self.check([1, 1, 1], "enabled; attribution unknown")
        self.check([1, 1, 0], "state changed during sample", 1)


if __name__ == "__main__":
    unittest.main()
