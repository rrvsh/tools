"""Sample macOS Secure Input once. Exit 0 for stable state, 1 if changed or unavailable."""

import ctypes
import os
import plistlib
import subprocess
import sys
from typing import Optional


def console_pid() -> Optional[int]:
    try:
        result = subprocess.run(
            ["/usr/sbin/ioreg", "-a", "-d", "1", "-k", "IOConsoleUsers"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    try:
        root = plistlib.loads(result.stdout)
    except Exception:
        # Malformed XML and binary plists raise varied errors that may include private data.
        return None

    sessions = root.get("IOConsoleUsers") if isinstance(root, dict) else None
    if not isinstance(sessions, list):
        return None
    on_console = []
    for session in sessions:
        active = session.get("kCGSSessionOnConsoleKey") if isinstance(session, dict) else None
        if not isinstance(active, bool):
            return None
        if active:
            on_console.append(session)
    if len(on_console) != 1:
        return None
    pid = on_console[0].get("kCGSSessionSecureInputPID")
    # Reject booleans and values that would wrap when passed to libproc.
    return pid if type(pid) is int and 0 < pid <= 2**31 - 1 else None


def executable_name(pid: int) -> Optional[str]:
    try:
        pidpath = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidpath
        pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        pidpath.restype = ctypes.c_int
        path = ctypes.create_string_buffer(4096)  # PROC_PIDPATHINFO_MAXSIZE
        if not 0 < pidpath(pid, path, len(path)) < len(path):
            return None
    except (OSError, AttributeError, ctypes.ArgumentError):
        return None
    name = os.path.basename(path.value)
    # Quote even terminal escapes and invalid filesystem bytes, never the full path.
    return ascii(os.fsdecode(name)) if name else None


def sample() -> tuple[str, int]:
    carbon = ctypes.CDLL("/System/Library/Frameworks/Carbon.framework/Carbon")
    enabled = carbon.IsSecureEventInputEnabled
    enabled.argtypes = []
    enabled.restype = ctypes.c_ubyte

    # Carbon determines state. Registry and process lookups aren't atomic with it.
    initial = bool(enabled())
    pid = console_pid()
    if bool(enabled()) != initial:
        return "state changed during sample", 1
    if not initial:
        return ("disabled; registry PID may be stale" if pid else "disabled"), 0
    if pid is not None:
        name = executable_name(pid)
        if not enabled():
            return "state changed during sample", 1
        if name:
            return f"enabled; reported PID {pid} ({name}), not confirmed as the cause", 0
    return "enabled; attribution unknown", 0


def main() -> int:
    if sys.platform != "darwin":
        print("Secure Input: unknown (macOS only)")
        return 1
    try:
        status, code = sample()
    except (OSError, AttributeError, ctypes.ArgumentError):
        status, code = "unknown", 1
    print(f"Secure Input: {status}")
    return code


if __name__ == "__main__":
    sys.exit(main())
