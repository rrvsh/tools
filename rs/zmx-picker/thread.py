"""Owner-side checkpoints and handoff for the ZMX picker."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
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

HOME = Path.home().resolve()
ROOT = HOME / ".local/state/zmx-threads"
SESSIONS = HOME / ".pi/agent/sessions"
HOST = subprocess.check_output(["hostname", "-s"], text=True).strip()
CACHE = HOME / "Agents/zmx-threads"
os.environ["ZMX_SESSION_PREFIX"] = ""
os.umask(0o077)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def zmx(*args):
    return subprocess.check_output(
        ["zmx", *args], text=True, stderr=subprocess.PIPE, timeout=5
    )


def rows():
    result = {}
    for line in zmx("list").splitlines():
        fields = dict(
            field.split("=", 1)
            for field in line.lstrip(" →").split("\t")
            if "=" in field
        )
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


def record(name):
    require(
        name
        and not name.startswith("-")
        and name not in (".", "..")
        and "/" not in name
        and name.isprintable(),
        "Unsupported session name",
    )
    return ROOT / (hashlib.sha256(name.encode()).hexdigest() + ".json")


def save(item):
    path = record(item["name"])
    item["updated"] = int(time.time())
    atomic(path, item)
    # Syncthing is a read-only hint for peers, never a source of launch instructions.
    atomic(
        CACHE / HOST / path.name,
        {k: item[k] for k in ("name", "title", "updated", "id")},
    )


def forget(path):
    (CACHE / HOST / path.name).unlink(missing_ok=True)
    path.unlink()


def identity(row):
    return row["pid"] + "-" + row["created"]


def checkpoint(name, file="", pid=""):
    path = record(name)
    row = rows().get(name)
    if not row or row.get("picker") == "hidden":
        return
    item = json.loads(path.read_bytes()) if path.exists() else {}
    if item.get("pending"):
        return
    if item and item["daemon"] != identity(row) and row.get("thread_id") != item["id"]:
        # A new shell with a reused name must not overwrite a recoverable thread.
        return
    thread_id = item.get("id") or row.get("thread_id") or uuid.uuid4().hex
    if pid and not file:
        return
    if file:
        require(row.get("pi_pid") == pid, "Pi changed during checkpoint")
        file = str(Path(file).resolve().relative_to(SESSIONS.resolve()))
        require(file.endswith(".jsonl"), "Invalid transcript")
    elif row.get("pi_pid"):
        return
    cwd = Path.cwd()
    save(
        dict(
            name=name,
            title=row.get("title", name),
            id=thread_id,
            daemon=identity(row),
            cwd=str(cwd.relative_to(HOME)) if cwd.is_relative_to(HOME) else str(cwd),
            file=file,
            pi=pid,
        )
    )
    zmx(
        "set",
        name,
        "thread_id=" + thread_id,
        "thread_shell=" + ("" if pid else "ready"),
    )


def listing(offline=None):
    if offline:
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", offline), "Invalid host")
    live = {} if offline else rows()
    directory = CACHE / offline if offline else ROOT
    for path in directory.glob("*.json"):
        try:
            item = json.loads(path.read_bytes())
            name = item["name"]
            if record(name).name != path.name:
                continue
        except (OSError, ValueError, TypeError, KeyError):
            continue
        if name in live:
            row = live[name]
            if identity(row) == item["daemon"] and row.get("thread_id") == item["id"]:
                row["checkpoint"] = item["id"] + ":" + item["daemon"]
                if item.get("pending"):
                    row["saved"] = "pending"
            continue
        live[name] = dict(
            name=name,
            title=item["title"],
            checkpoint=item["id"] + ":saved",
            saved="offline"
            if offline
            else "pending"
            if item.get("pending")
            else "saved",
        )
    for row in live.values():
        print("\t".join(f"{k}={v}" for k, v in row.items() if str(v).isprintable()))


def control(item, action, handoff=None):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(18)
        client.connect(str(ROOT / "control" / (item["pi"] + ".sock")))
        client.sendall(
            json.dumps(
                dict(action=action, file=str(SESSIONS / item["file"]), handoff=handoff)
            ).encode()
            + b"\n"
        )
        with client.makefile("rb") as stream:
            reply = json.loads(stream.readline(1024 * 1024))
    require(reply.get("ok"), reply.get("error", "Pi did not confirm move"))
    return reply.get("handoff")


def idle(item, moving=False, confirmed=False):
    row = rows().get(item["name"])
    require(
        row and identity(row) == item["daemon"] and row.get("thread_id") == item["id"],
        "Session changed; refresh",
    )
    if not moving:
        require(row.get("clients") == "0", "Detach all clients first")
    if item["pi"]:
        require(
            row.get("pi_pid") == item["pi"]
            and row.get("pi_state") in ("working", "waiting")
            and 0 <= time.time() - int(row["pi_heartbeat"]) <= 30,
            "Pi stale or replaced; source retained",
        )
        require(
            (moving and confirmed)
            or (
                row["pi_state"] == "waiting"
                and all(
                    row.get(k) == "0"
                    for k in ("pi_subagents", "pi_bg_tasks", "pi_compacting")
                )
                and (moving or row.get("pi_prompt") == "0")
            ),
            "Pi busy; confirm interruption before moving",
        )
        os.kill(int(item["pi"]), 0)
    else:
        require(
            row.get("thread_shell") == "ready" and not row.get("pi_pid"),
            "Shell busy; source retained",
        )
    return row


def transcript(item):
    if not item["pi"]:
        return b""
    file = (SESSIONS / item["file"]).resolve()
    require(
        file.is_relative_to(SESSIONS.resolve()) and file.suffix == ".jsonl",
        "Invalid Pi file",
    )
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
        args = [
            "zmx",
            "attach",
            "--labels",
            "thread_id=" + item["id"],
            name,
            "fish",
            "-il",
        ]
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
                if select.select([terminal], [], [], 0.15)[0]:
                    if not os.read(terminal, 65536):
                        break
                row = rows().get(name, {})
                if row.get("thread_id") != item["id"]:
                    continue
                path = record(name)
                if not path.exists():
                    continue
                fresh = json.loads(path.read_bytes())
                if fresh["daemon"] != identity(row) or fresh["id"] != item["id"]:
                    continue
                if data:
                    if not fresh["pi"] or row.get("pi_state") != "waiting":
                        continue
                    require(
                        fresh["file"] != item["file"], "Fork reused the active file"
                    )
                    verify_fork(data, transcript(fresh))
                elif row.get("thread_shell") != "ready":
                    continue
                zmx("set", name, "title=" + item["title"])
                fresh["title"] = item["title"]
                save(fresh)
                return fresh
            raise ValueError("Startup not verified; inspect destination")
        finally:
            os.close(terminal)
            os.waitpid(pid, 0)


def main(action, *args):
    ROOT.mkdir(parents=True, exist_ok=True)
    if action == "probe":
        request = json.loads(sys.stdin.buffer.readline())
        record(request["name"])
        require(request["target"] == HOST, "Wrong destination")
        if record(request["name"]).exists() or request["name"] in rows():
            print("collision")
        elif not (HOME / request["cwd"]).is_dir():
            print("missing-directory")
        else:
            print("zmx-thread-v2", HOST)
        return
    if action == "list":
        return listing(*args)
    if action == "track":
        return checkpoint(os.environ["ZMX_SESSION"], *args)
    if action in ("receive", "continue"):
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
            require(
                fresh["id"] == item["id"]
                and fresh["daemon"] == item["daemon"]
                and fresh["pi"] == item["pi"]
                and fresh["file"] == item["file"],
                "Destination changed; continue manually",
            )
            idle(fresh, moving=True)
            control(fresh, "continue", item["handoff"])
            print("accepted")
            return
        if action == "receive":
            if not (HOME / item["cwd"]).is_dir():
                print("missing-directory")
                return
            if path.exists() or name in rows():
                print("collision")
                return
            data = sys.stdin.buffer.read()
            require(
                hashlib.sha256(data).hexdigest() == item.pop("digest"),
                "Incomplete transfer",
            )
            fresh = launch(item, data)
            if fresh["pi"]:
                control(fresh, "check")
            print(
                json.dumps(
                    {k: fresh[k] for k in ("id", "name", "daemon", "pi", "file")}
                )
            )
            return
        require(path.exists(), "Checkpoint missing; refresh")
        item = json.loads(path.read_bytes())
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
        require(
            token == item["id"] + ":" + (item["daemon"] if live else "saved"),
            "Selection changed",
        )
        if action == "title":
            (title,) = targets
            row = rows()[name]
            require(
                identity(row) == item["daemon"] and row.get("thread_id") == item["id"],
                "Session changed",
            )
            zmx("set", name, "title=" + title)
            item["title"] = title or name
            return save(item)
        if action == "delete":
            if live:
                idle(item)
                zmx("kill", name)
            forget(path)
            return
        require(action in ("move", "interrupt-move"), "Unknown operation")
        confirmed = action == "interrupt-move"
        handoff = None
        if live:
            require(not confirmed or item["pi"], "Only Pi work can be interrupted")
            item["title"] = idle(item, moving=True, confirmed=confirmed).get(
                "title", name
            )
            save(item)
        # A new Pi session may not have flushed its first reply yet. Abort the
        # confirmed turn before reading that file, but only after preflight.
        data = b"" if live and confirmed and item["pi"] else transcript(item)
        (target,) = targets
        require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", target), "Invalid host")
        if target == HOST:
            require(not live, "Already running here")
            return launch(item, data)
        # The picker may reach both peers even when the source cannot reach the target.
        ssh = ["ssh", "-oBatchMode=yes", "-oConnectTimeout=5", target]
        probe = subprocess.run(
            [*ssh, "zmx-thread probe"],
            capture_output=True,
            input=json.dumps(dict(target=target, name=name, cwd=item["cwd"])).encode()
            + b"\n",
            timeout=8,
        )
        if probe.stdout.strip() in (b"collision", b"missing-directory"):
            raise ValueError(
                "Destination name taken or directory missing; source retained"
            )
        require(
            probe.returncode == 0
            and probe.stdout.strip() == b"zmx-thread-v2 " + target.encode(),
            "Destination helper unreachable from source",
        )
        if live:
            idle(item, moving=True, confirmed=confirmed)
            if confirmed and item["pi"]:
                handoff = control(item, "prepare")
                handoff["source"] = HOST
                data = transcript(item)
            else:
                if item["pi"]:
                    control(item, "check")
                require(transcript(item) == data, "Source changed; retry")
        # An interrupted SSH reply is ambiguous. Never retry a possible fork automatically.
        payload = dict(item, target=target, digest=hashlib.sha256(data).hexdigest())
        item["pending"] = target
        save(item)
        result = subprocess.run(
            [*ssh, "zmx-thread receive"],
            input=json.dumps(payload).encode() + b"\n" + data,
            stdout=subprocess.PIPE,
            timeout=45,
        )
        if result.returncode == 0 and result.stdout.strip() in (
            b"collision",
            b"missing-directory",
        ):
            item.pop("pending")
            save(item)
            if result.stdout.strip() == b"missing-directory":
                raise ValueError("Working directory missing; source retained")
            raise ValueError("Destination name taken; source retained")
        require(result.returncode == 0, "Move unconfirmed; inspect both hosts")
        destination = json.loads(result.stdout)
        require(
            destination["id"] == item["id"] and destination["name"] == name,
            "Move unconfirmed; inspect both hosts",
        )
        if live:
            require(transcript(item) == data, "Source changed; inspect both hosts")
            row = idle(item, moving=True, confirmed=confirmed)
            if handoff:
                require(
                    (
                        row["pi_state"] == "waiting"
                        or (handoff.get("compacting") and row["pi_compacting"] == "1")
                    )
                    and row["pi_subagents"] == row["pi_bg_tasks"] == "0",
                    "New work started; inspect both hosts",
                )
            elif item["pi"]:
                control(item, "check")
            zmx("kill", name, "--force")
            require(name not in rows(), "Source still running; inspect both hosts")
        forget(path)
        if handoff:
            # Never start another turn while the original session may still be active.
            reply = subprocess.run(
                [*ssh, "zmx-thread continue"],
                input=json.dumps(
                    dict(destination, target=target, handoff=handoff)
                ).encode()
                + b"\n",
                capture_output=True,
                timeout=15,
            )
            require(
                reply.returncode == 0 and reply.stdout.strip() == b"accepted",
                "Moved; continuation unconfirmed. Check the destination before retrying.",
            )


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except subprocess.CalledProcessError:
        sys.exit("ZMX command failed; refresh and check both hosts")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
