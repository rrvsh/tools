"""Owner-side checkpoints and handoff for the ZMX picker."""

import fcntl
import hashlib
import json
import os
import pty
import re
import select
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

HOME = Path.home().resolve()
ROOT = HOME / ".local/state/zmx-threads"
SESSIONS = HOME / ".pi/agent/sessions"
HOST = socket.gethostname().split(".", 1)[0]
CACHE = HOME / "Agents/zmx-threads"
os.environ["ZMX_SESSION_PREFIX"] = ""
os.umask(0o077)
FORK = ("id", "name", "daemon", "pi", "file")
REJECTIONS = {b"collision": "Destination name taken", b"missing-directory": "Destination directory missing"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def zmx(*args):
    return subprocess.check_output(["zmx", *args], text=True, stderr=subprocess.PIPE, timeout=5)


def rows():
    result = {}
    for line in zmx("list").splitlines():
        fields = dict(field.split("=", 1) for field in line.lstrip(" →").split("\t") if "=" in field)
        if "name" in fields:
            result[fields["name"]] = fields
    return result


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(json.dumps(data).encode())
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


def host(name):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", name), "Invalid host")
    return name


def record(name):
    valid = name.isprintable() and not name.startswith("-") and "/" not in name
    require(valid and name not in ("", ".", ".."), "Unsupported session name")
    return ROOT / (hashlib.sha256(name.encode()).hexdigest() + ".json")


def save(item):
    path = record(item["name"])
    item["updated"] = int(time.time())
    atomic(path, item)
    # Syncthing is a read-only hint for peers, never a source of launch instructions.
    atomic(CACHE / HOST / path.name, {k: item[k] for k in ("name", "title", "updated", "id")})


def forget(path):
    (CACHE / HOST / path.name).unlink(missing_ok=True)
    path.unlink()


def identity(row):
    return row["pid"] + "-" + row["created"]


def selection(item, live):
    return item["id"] + ":" + (item["daemon"] if live else "saved")


def matches(item, row):
    return row and identity(row) == item["daemon"] and row.get("thread_id") == item["id"]


def label(title):
    # ZMX parses spaces as additional labels and accepts only a restricted alphabet.
    return re.sub(r"[^A-Za-z0-9_.-]", "_", title)


def title_of(item, row):
    title = row.get("title", row["name"])
    saved = item.get("title", title)
    return saved if title == label(saved) else title


def checkpoint(name, file="", pid=""):
    path = record(name)
    row = rows().get(name)
    if not row or row.get("picker") == "hidden":
        return
    item = json.loads(path.read_bytes()) if path.exists() else {}
    if item.get("pending") or (not file and (pid or row.get("pi_pid"))):
        return
    daemon = identity(row)
    # A reused shell name must not replace a recoverable thread.
    if item and item["daemon"] != daemon and row.get("thread_id") != item["id"]:
        return
    if file:
        require(row.get("pi_pid") == pid, "Pi changed during checkpoint")
        file = str(Path(file).resolve().relative_to(SESSIONS.resolve()))
        require(file.endswith(".jsonl"), "Invalid transcript")
    cwd = Path.cwd()
    thread_id = item.get("id") or row.get("thread_id") or uuid.uuid4().hex
    item.update(name=name, title=title_of(item, row), id=thread_id, daemon=daemon, file=file, pi=pid)
    item["cwd"] = str(cwd.relative_to(HOME) if cwd.is_relative_to(HOME) else cwd)
    save(item)
    zmx("set", name, "thread_id=" + thread_id, "thread_shell=" + ("" if pid else "ready"))


def listing(offline=None):
    live = {} if offline else rows()
    directory = CACHE / host(offline) if offline else ROOT
    for path in directory.glob("*.json"):
        try:
            item = json.loads(path.read_bytes())
            name = item["name"]
            if record(name).name != path.name:
                continue
        except (OSError, ValueError, TypeError, KeyError):
            continue
        row = live.get(name)
        token = selection(item, row is not None)
        if row is None:
            row = live[name] = {
                "name": name,
                "title": item["title"],
                "saved": "offline" if offline else "saved",
            }
        elif not matches(item, row):
            continue
        else:
            row["title"] = title_of(item, row)
        row["checkpoint"] = token
        if not offline and item.get("pending"):
            row["saved"] = "pending"
    for row in live.values():
        print("\t".join(f"{k}={v}" for k, v in row.items() if str(v).isprintable()))


def packet(**fields):
    return json.dumps(fields).encode() + b"\n"


def remote(target, action, fields, data=b""):
    ssh = ["ssh", "-oBatchMode=yes", "-oConnectTimeout=5", target, "zmx-thread " + action]
    timeout = {"probe": 8, "receive": 45, "continue": 15}[action]
    header = dict(fields, target=target)
    if action == "receive":
        # Mark only the source. Losing the reply must not allow an automatic second fork.
        header["digest"] = hashlib.sha256(data).hexdigest()
        save(dict(fields, pending=target))
    payload = packet(**header) + data
    result = subprocess.run(ssh, input=payload, capture_output=True, timeout=timeout, check=False)
    reply = result.stdout.strip() if result.returncode == 0 else b""
    if reply in REJECTIONS and action != "continue":
        # Only an explicit rejection proves that no fork started. A lost reply does not.
        if action == "receive":
            save(fields)
        raise ValueError(REJECTIONS[reply] + "; source retained")
    return reply


def control(item, action, handoff=None):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(18)
        client.connect(str(ROOT / "control" / (item["pi"] + ".sock")))
        client.sendall(packet(action=action, file=str(SESSIONS / item["file"]), handoff=handoff))
        with client.makefile("rb") as stream:
            reply = json.loads(stream.readline(1024 * 1024))
    require(reply.get("ok"), reply.get("error", "Pi did not confirm move"))
    return reply.get("handoff")


def idle(item, moving=False, confirmed=False):
    row = rows().get(item["name"])
    require(matches(item, row), "Session changed; refresh")
    if not moving:
        require(row.get("clients") == "0", "Detach all clients first")
    if not item["pi"]:
        require(row.get("thread_shell") == "ready" and not row.get("pi_pid"), "Shell busy; source retained")
        return row
    state = row.get("pi_state")
    same = row.get("pi_pid") == item["pi"] and state in ("working", "waiting")
    require(
        same and 0 <= time.time() - int(row["pi_heartbeat"]) <= 30, "Pi stale or replaced; source retained"
    )
    if not (moving and confirmed):
        flags = ["pi_subagents", "pi_bg_tasks", "pi_compacting"]
        if not moving:
            flags.append("pi_prompt")
        quiet = state == "waiting" and all(row.get(k) == "0" for k in flags)
        require(quiet, "Pi busy; confirm interruption before moving")
    os.kill(int(item["pi"]), 0)
    return row


def transcript(item):
    if not item["pi"]:
        return b""
    file = (SESSIONS / item["file"]).resolve()
    require(file.is_relative_to(SESSIONS.resolve()) and file.suffix == ".jsonl", "Invalid Pi file")
    data = file.read_bytes()
    require(data and data.endswith(b"\n"), "Incomplete Pi transcript")
    return data


def verify_fork(original, copied):
    # Pi rewrites the header and may append settings. Existing entries must be intact.
    source = original.splitlines()
    fork = copied.splitlines()
    require(
        len(source) > 1
        and len(fork) >= len(source)
        and json.loads(source[0])["id"] != json.loads(fork[0])["id"]
        and all(json.loads(a) == json.loads(b) for a, b in zip(source[1:], fork[1:])),
        "Fork contents differ; inspect destination",
    )


def launch(item, data):
    name = item["name"]
    require(name not in rows(), "Destination session already exists")
    cwd = HOME / item["cwd"]
    require(cwd.is_dir(), "Working directory missing on destination")
    # Use an actual terminal: redirected stdin breaks interactive Pi on macOS.
    # attach only runs the command on creation, never in a colliding shell.
    with tempfile.TemporaryDirectory() as directory:
        # This bootstrap PTY drains output but cannot answer Fish's device queries.
        args = ["zmx", "attach", "--labels", "thread_id=" + item["id"], name]
        args.extend(["fish", "-il", "--features=no-query-term"])
        if data:
            snapshot = Path(directory) / "session.jsonl"
            snapshot.write_bytes(data)
            args.extend(["-C", "pi --fork " + shlex.quote(str(snapshot))])
        pid, terminal = pty.fork()
        if pid == 0:
            try:
                os.chdir(cwd)
                os.environ.pop("ZMX_SESSION", None)
                os.execvp("zmx", args)
            finally:
                os._exit(127)
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if select.select([terminal], [], [], 0.15)[0] and not os.read(terminal, 65536):
                    break
                row = rows().get(name, {})
                path = record(name)
                if row.get("thread_id") != item["id"] or not path.exists():
                    continue
                fresh = json.loads(path.read_bytes())
                if not matches(fresh, row):
                    continue
                if data:
                    if not fresh["pi"] or row.get("pi_state") != "waiting":
                        continue
                    require(fresh["file"] != item["file"], "Fork reused the active file")
                    verify_fork(data, transcript(fresh))
                elif row.get("thread_shell") != "ready":
                    continue
                zmx("set", name, "title=" + label(item["title"]))
                fresh["title"] = item["title"]
                save(fresh)
                return fresh
            raise ValueError("Startup not verified; inspect destination")
        finally:
            os.close(terminal)
            os.waitpid(pid, 0)


def main(action, *args):
    ROOT.mkdir(parents=True, exist_ok=True)
    if action == "list":
        return listing(*args)
    if action == "track":
        return checkpoint(os.environ["ZMX_SESSION"], *args)
    if action == "close":
        (shell,) = args
        name = os.environ["ZMX_SESSION"]
    elif action in ("probe", "receive", "continue"):
        item = json.loads(sys.stdin.buffer.readline())
        require(item.pop("target") == HOST, "Wrong destination")
        name = item["name"]
    else:
        name, token, *targets = args
    path = record(name)
    # The host owning the checkpoint serializes all requests, even from remote pickers.
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "continue":
            fresh = json.loads(path.read_bytes())
            require(all(fresh[k] == item[k] for k in FORK), "Destination changed; continue manually")
            idle(fresh, moving=True)
            control(fresh, "continue", item["handoff"])
            return print("accepted")
        if action in ("probe", "receive"):
            if not (HOME / item["cwd"]).is_dir():
                return print("missing-directory")
            if path.exists() or name in rows():
                return print("collision")
            if action == "probe":
                return print("zmx-thread-v2", HOST)
            data = sys.stdin.buffer.read()
            require(hashlib.sha256(data).hexdigest() == item.pop("digest"), "Incomplete transfer")
            fresh = launch(item, data)
            if fresh["pi"]:
                control(fresh, "check")
            return print(json.dumps({k: fresh[k] for k in FORK}))
        require(path.exists(), "Checkpoint missing; refresh")
        item = json.loads(path.read_bytes())
        if action == "close":
            row = rows().get(name)
            # ZMX reports the root child PID. Nested shells inherit ZMX_SESSION too.
            if matches(item, row) and row["pid"] == shell and not item.get("pending") and not row.get("pi_pid"):
                forget(path)
            return
        if action == "keep-source":
            require(
                item.get("pending") == token and targets == ["--destination-checked"],
                "Check destination first and confirm its hostname",
            )
            item.pop("pending")
            return save(item)
        require(not item.get("pending"), "Unconfirmed move; inspect both hosts")
        require(item["name"] == name, "Checkpoint mismatch")
        live = name in rows()
        require(token == selection(item, live), "Selection changed")
        if action == "title":
            (title,) = targets
            row = rows()[name]
            require(matches(item, row), "Session changed")
            zmx("set", name, "title=" + label(title))
            item["title"] = title or name
            return save(item)
        if action == "delete":
            if live:
                idle(item)
                zmx("kill", name)
            return forget(path)
        require(action in ("move", "interrupt-move"), "Unknown operation")
        (target,) = targets
        host(target)
        interrupt = live and action == "interrupt-move"
        if live:
            require(not interrupt or item["pi"], "Only Pi work can be interrupted")
            item["title"] = title_of(item, idle(item, moving=True, confirmed=interrupt))
            save(item)
        # An interrupted first turn may not have flushed its transcript until abort.
        data = b"" if interrupt else transcript(item)
        if target == HOST:
            require(not live, "Already running here")
            return launch(item, data)
        # The picker may reach both peers even when the source cannot reach the target.
        probe = remote(target, "probe", {"name": name, "cwd": item["cwd"]})
        require(probe == b"zmx-thread-v2 " + target.encode(), "Destination helper unreachable from source")
        handoff = None
        if live:
            idle(item, moving=True, confirmed=interrupt)
            if item["pi"]:
                handoff = control(item, "prepare" if interrupt else "check")
            if interrupt:
                handoff["source"] = HOST
                data = transcript(item)
            else:
                require(transcript(item) == data, "Source changed; retry")
        reply = remote(target, "receive", item, data)
        destination = json.loads(reply or b"{}")
        matched = destination.get("id") == item["id"] and destination.get("name") == name
        require(matched, "Move unconfirmed; inspect both hosts")
        if live:
            require(transcript(item) == data, "Source changed; inspect both hosts")
            row = idle(item, moving=True, confirmed=interrupt)
            if interrupt:
                compacting = handoff.get("compacting") and row["pi_compacting"] == "1"
                settled = row["pi_state"] == "waiting" or compacting
                quiet = row["pi_subagents"] == row["pi_bg_tasks"] == "0"
                require(settled and quiet, "New work started; inspect both hosts")
            elif item["pi"]:
                control(item, "check")
            zmx("kill", name, "--force")
            require(name not in rows(), "Source still running; inspect both hosts")
        forget(path)
        if interrupt:
            # Never start another turn while the original session may still be active.
            reply = remote(target, "continue", dict(destination, handoff=handoff))
            require(
                reply == b"accepted",
                "Moved; continuation unconfirmed. Check the destination before retrying.",
            )


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except subprocess.CalledProcessError:
        sys.exit("ZMX command failed; refresh and check both hosts")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
