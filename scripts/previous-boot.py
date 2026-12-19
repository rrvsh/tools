"""Read-only, local Linux reboot evidence. Never print journal data or filenames."""

import io
import json
import os
import re
import selectors
import subprocess
import sys
import time


# Best effort: the OS may delay reaping a killed process in uninterruptible I/O.
SECONDS = 5
STDOUT_BYTES = 4 * 1024 * 1024
STDERR_BYTES = 8192
TAIL = 500
EARLY = 3000
FIELDS = "MESSAGE,_TRANSPORT,_PID,_COMM,_SYSTEMD_UNIT"


class Unavailable(Exception):
    """Only fixed, safe descriptions may reach the report."""


def read_output(process, deadline):
    # -n limits entries, not bytes. Drain both pipes under one deadline.
    output = bytearray()
    errors = 0
    with selectors.DefaultSelector() as pipes:
        pipes.register(process.stdout, selectors.EVENT_READ)
        pipes.register(process.stderr, selectors.EVENT_READ)
        while pipes.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Unavailable("journalctl timed out")
            for key, _ in pipes.select(remaining):
                chunk = os.read(key.fd, 8192)
                if not chunk:
                    pipes.unregister(key.fd)
                elif key.fileobj is process.stdout:
                    if len(output) + len(chunk) > STDOUT_BYTES:
                        raise Unavailable("stdout byte limit exceeded")
                    output.extend(chunk)
                else:
                    errors += len(chunk)
                    if errors > STDERR_BYTES:
                        raise Unavailable("stderr byte limit exceeded")
    if process.wait(timeout=deadline - time.monotonic()):
        raise Unavailable("journalctl failed or access unavailable")
    if errors:
        raise Unavailable("journalctl reported warnings")
    return output


def journal(*args):
    command = ["journalctl", "--system", "--no-pager", "--output=json", *args]
    deadline = time.monotonic() + SECONDS
    try:
        with subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        ) as process:
            try:
                return read_output(process, deadline)
            finally:
                if process.poll() is None:
                    process.kill()
    except subprocess.TimeoutExpired:
        raise Unavailable("journalctl timed out") from None
    except OSError:
        raise Unavailable("cannot run or read journalctl") from None


def retained_boots():
    try:
        with open("/proc/sys/kernel/random/boot_id", "rb") as source:
            current = source.read(64).strip().decode("ascii")
        if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", current):
            raise Unavailable("invalid running boot ID")
    except (OSError, UnicodeError):
        raise Unavailable("running boot ID unavailable") from None

    try:
        rows = json.loads(journal("--list-boots", "-n", "2"))
    except (ValueError, RecursionError):
        raise Unavailable("malformed boot list") from None
    if not isinstance(rows, list) or len(rows) > 2:
        raise Unavailable("unexpected boot list")
    if not rows:
        raise Unavailable("no visible system boots")
    ids = []
    for index, row in enumerate(rows, 1 - len(rows)):
        if not isinstance(row, dict) or type(row.get("index")) is not int or row["index"] != index:
            raise Unavailable("invalid boot list ordering")
        boot_id = row.get("boot_id")
        if (not isinstance(boot_id, str) or not re.fullmatch(r"[0-9a-f]{32}", boot_id)
                or boot_id == "0" * 32 or boot_id in ids):
            raise Unavailable("invalid boot list identity")
        ids.append(boot_id)
    # A relative -1 could select the wrong pair when the running boot is hidden.
    if ids[-1] != current.replace("-", ""):
        raise Unavailable("newest visible boot is not the running boot")
    previous = ids[0] if len(ids) == 2 else None
    return previous, ids[-1]


def signature(entry, early):
    message = entry["MESSAGE"]
    if early:
        if (entry.get("_SYSTEMD_UNIT") == "systemd-journald.service"
                and re.fullmatch(r"File /[^\n]+\.journal corrupted or uncleanly shut down, "
                                 r"renaming and replacing: .+", message)):
            return "journald corrupt/unclean file"
    elif entry["_TRANSPORT"] == "kernel":
        if re.match(r"oom-kill:constraint=CONSTRAINT_NONE,(?:[^,\n]*,)*global_oom,", message):
            return "kernel global OOM"
        if re.match(r"(?:Out of memory|Memory cgroup out of memory): Killed process [0-9]+ \(.+?\)(?: |$)", message):
            return "kernel OOM kill"
        if re.match(r".{1,15} invoked oom-killer: gfp_mask=", message):
            return "kernel OOM invocation"
        if re.fullmatch(r"clocksource: Watchdog remote CPU [0-9]+ read timed out", message):
            return "kernel clocksource watchdog timeout"
    elif entry.get("_PID") == "1" and entry.get("_COMM") == "systemd" and message in (
        "Reached target Shutdown.", "Reached target System Shutdown.",
        "Reached target shutdown.target - System Shutdown.", "Shutting down.",
    ):
        return "PID 1 shutdown marker"
    return None


def window(boot_id, early):
    limit = EARLY if early else TAIL
    label = f"Current boot (first {limit})" if early else f"Previous retained boot (last {limit})"
    if not boot_id:
        print(f"{label}: missing; no earlier system boot visible.")
        return False
    try:
        data = journal(f"--boot={boot_id}", "-n", f"+{limit}" if early else str(limit),
                       f"--output-fields={FIELDS}")
    except Unavailable as error:
        print(f"{label}: unknown ({error}); window discarded.")
        return False

    read = skipped = 0
    seen = set()
    for line in io.BytesIO(data):
        if read + skipped >= limit:
            print(f"{label}: unknown (entry limit exceeded); window discarded.")
            return False
        try:
            entry = json.loads(line)
        except (ValueError, RecursionError):
            entry = None
        # Oversized, binary and repeated fields can be null or arrays in JSON.
        if (not isinstance(entry, dict) or entry.get("_BOOT_ID") != boot_id
                or not isinstance(entry.get("MESSAGE"), str)
                or not isinstance(entry.get("_TRANSPORT"), str)):
            skipped += 1
            continue
        read += 1
        marker = signature(entry, early)
        if marker:
            seen.add(marker)
    if not read:
        reason = "no readable matching records" if skipped else "no records visible"
        print(f"{label}: unknown ({reason}).")
        return False
    coverage = f"partial, {skipped} unreadable or mismatched" if skipped else "bounded"
    markers = ", ".join(sorted(seen)) or "no selected signatures seen"
    print(f"{label}: {coverage}; in {read} readable entries: {markers}.")
    return True


def pstore():
    try:
        with os.scandir("/sys/fs/pstore") as entries:
            return "entries visible" if next(entries, None) else "directory empty"
    except FileNotFoundError:
        return "directory missing"
    except OSError:
        return "unknown (directory inaccessible)"


def main():
    if sys.platform != "linux":
        print("previous-boot requires Linux with journalctl.")
        return 1
    print("Visible system journal only; permissions and retention may hide entries or entire boots.")
    print("Checking prior kernel OOM, clocksource watchdog and PID 1 shutdown markers; "
          "current early journald corruption/unclean markers.")
    print("Presence or absence within these windows does not establish a crash or its cause.")
    print(f"pstore: {pstore()} (directory check only; capture not verified).")
    try:
        previous, current = retained_boots()
    except Unavailable as error:
        print(f"Boot comparison: unknown ({error}).")
        return 1
    prior_ok = window(previous, early=False)
    current_ok = window(current, early=True)
    return 0 if prior_ok and current_ok else 1


if __name__ == "__main__":
    sys.exit(main())
