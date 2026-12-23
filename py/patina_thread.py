"""Move live Fish and Pi sessions between hosts."""

import fcntl
import hashlib
import json
import os
import pty
import re
import select
import shlex
import socket
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

HOME = Path.home().resolve()
# Fish and SSH must agree even when their TMPDIR values differ.
ROOT = Path("/tmp") / f"zmx-moves-{os.getuid()}-{hashlib.sha256(os.fsencode(HOME)).hexdigest()[:16]}"
CONTROL = HOME / ".local/state/zmx-threads/control"
SESSIONS = HOME / ".pi/agent/sessions"
HOST = socket.gethostname().split(".", 1)[0]
os.environ["ZMX_SESSION_PREFIX"] = ""
ORIGINAL_UMASK = os.umask(0o077)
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


def save(item):
    write_record(record(item["name"]), item)


def write_record(path, item):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(json.dumps(item).encode())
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


def identity(row):
    return row["pid"] + "-" + row["created"]


def matches(item, row):
    return row and identity(row) == item["daemon"] and row.get("thread_id") == item["id"]


def label(title):
    # ZMX parses spaces as additional labels and accepts only a restricted alphabet.
    return re.sub(r"[^A-Za-z0-9_.-]", "_", title)


def title_of(item, row):
    title = row.get("title", row["name"])
    saved = item.get("title", title)
    return saved if title == label(saved) else title


def track(name, file="", pid=""):
    path = record(name)
    row = rows().get(name)
    if not row or row.get("picker") == "hidden":
        return
    item = json.loads(path.read_bytes()) if path.exists() else {}
    daemon = identity(row)
    if item and item["daemon"] != daemon:
        item = {}
    if item.get("pending") or (not file and (pid or row.get("pi_pid"))):
        return
    if file:
        require(row.get("pi_pid") == pid, "Pi changed during tracking")
        file = str(Path(file).resolve().relative_to(SESSIONS.resolve()))
        require(file.endswith(".jsonl"), "Invalid transcript")
    cwd = Path.cwd()
    thread_id = item.get("id") or row.get("thread_id") or uuid.uuid4().hex
    item.update(name=name, title=title_of(item, row), id=thread_id, daemon=daemon, file=file, pi=pid)
    item["cwd"] = str(cwd.relative_to(HOME) if cwd.is_relative_to(HOME) else cwd)
    save(item)
    zmx("set", name, "thread_id=" + thread_id, "thread_shell=" + ("" if pid else "ready"))


def listing():
    # Only the daemon list establishes existence. Old records never reserve a name.
    for name, row in rows().items():
        try:
            item = json.loads(record(name).read_bytes())
            if matches(item, row):
                row["title"] = title_of(item, row)
                # Preserve the wire keys so older pickers still use guarded actions.
                row["checkpoint"] = item["id"] + ":" + item["daemon"]
                if item.get("pending"):
                    row["saved"] = "pending"
        except (OSError, ValueError, TypeError, KeyError):
            pass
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
        client.connect(str(CONTROL / (item["pi"] + ".sock")))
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


def socket_path(name):
    # Match ZMX's socketDir/getSocketPath, including the NUL in sockaddr_un.
    if "ZMX_DIR" in os.environ:
        directory = os.environ["ZMX_DIR"]
    elif "XDG_RUNTIME_DIR" in os.environ:
        directory = os.environ["XDG_RUNTIME_DIR"] + "/zmx"
    else:
        directory = os.environ.get("TMPDIR", "/tmp").rstrip("/") + f"/zmx-{os.getuid()}"
    path = directory + "/" + name
    return Path(path) if len(os.fsencode(path)) < (104 if sys.platform == "darwin" else 108) else None


def pi_startup(startup):
    require(startup == ["fish", "-ilC", "pi"], "Unsupported startup command")
    return startup


def creation_receipt(key):
    require(re.fullmatch("[0-9a-f]{32}", key), "Invalid creation key")
    return ROOT / (key + ".create")


def create_pi(action, name, path, request):
    address = socket_path(name)
    if not address or len(name.encode()) > 64 or name != name.strip():
        return "invalid"
    if path.exists() and json.loads(path.read_bytes()).get("pending"):
        return "conflict"
    row = rows().get(name)
    if action == "create-named":
        key, *startup = request
        receipt = creation_receipt(key)
        pi_startup(startup)
        if receipt.exists():
            previous = json.loads(receipt.read_bytes())
            if previous["name"] != name or (row and row.get("pi_creation") != key):
                return "conflict"
            # The creation label survives Pi exits. Only a confirmed receipt identifies the original Pi.
            require(previous.get("daemon") and previous.get("pi") and row and row.get("pi_pid"), "Start unconfirmed")
            if (identity(row), row["pi_pid"]) != (previous["daemon"], previous["pi"]):
                return "conflict"
            return confirm_pi(receipt, name, row)
    if row:
        return "conflict"
    # Also catch case/normalization aliases, hidden sockets and dangling symlinks.
    try:
        address.lstat()
    except FileNotFoundError:
        pass
    else:
        return "conflict"
    if action == "check-pi":
        return "pi-ready-v1"
    if action == "attach-pi":
        # Standalone remote TUI: decode the name here, never in the SSH shell.
        os.umask(ORIGINAL_UMASK)
        return os.execvp("zmx", ["zmx", "attach", name, *pi_startup(request)])
    # Exclusive creation binds a key across names, which have separate move locks.
    with receipt.open("x") as file:
        json.dump(dict(name=name), file)
    row = launch(dict(name=name, id=key, cwd="."), None, startup=startup)
    return confirm_pi(receipt, name, row) if row else "conflict"


def confirm_pi(receipt, name, row):
    write_record(receipt, dict(name=name, daemon=identity(row), pi=row["pi_pid"]))
    return json.dumps({"pid": int(row["pi_pid"])})


def launch(item, data, *, startup=None):
    name = item["name"]
    if name in rows():
        if startup:
            return None
        raise ValueError("Destination session already exists")
    cwd = HOME / item["cwd"]
    require(cwd.is_dir(), "Working directory missing on destination")
    # Use an actual terminal: redirected stdin breaks interactive Pi on macOS.
    # attach only runs the command on creation, never in a colliding shell.
    with tempfile.TemporaryDirectory() as directory:
        if startup:
            # ZMX applies --labels even on an existing session. Only a newly created
            # session executes start-pi, so a racing shell cannot acquire our marker.
            args = ["zmx", "attach", name, "zmx-thread", "start-pi", item["id"], *startup]
        else:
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
                # Enter a sibling scope before ZMX forks. Never retry under the picker
                # service if scope creation fails, or its next restart could kill the session.
                runner = os.environ.pop("ZMX_PICKER_SYSTEMD_RUN", None)
                if runner:
                    args = [
                        runner, "--user", "--scope", "--quiet", "--collect",
                        "--expand-environment=no", "--", *args,
                    ]
                os.execvp(args[0], args)
            finally:
                os._exit(127)
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if select.select([terminal], [], [], 0.15)[0] and not os.read(terminal, 65536):
                    break
                row = rows().get(name, {})
                path = record(name)
                # A brand-new Pi can be ready before it persists its first JSONL.
                # The daemon independently verifies the private chat socket.
                if startup:
                    if row.get("pi_pid"):
                        require(row.get("pi_creation") == item["id"], "Unrelated Pi; inspect destination")
                        if row.get("pi_state") == "waiting":
                            return row
                    continue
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
    ROOT.mkdir(mode=0o700, exist_ok=True)
    info = ROOT.lstat()
    require(
        info.st_uid == os.getuid() and stat.S_ISDIR(info.st_mode) and not info.st_mode & 0o077,
        "Unsafe move directory",
    )
    if action == "start-pi":
        key, *startup = args
        pi_startup(startup)
        name = os.environ["ZMX_SESSION"]
        require(json.loads(creation_receipt(key).read_bytes())["name"] == name, "Wrong session")
        zmx("set", name, "pi_creation=" + key)
        # The bootstrap PTY drains output but cannot answer Fish's device queries.
        return os.execvp(startup[0], [startup[0], "--features=no-query-term", *startup[1:]])
    if action in ("check-pi", "attach-pi", "create-named"):
        encoded, *request = args
        require((action == "check-pi") == (not request), "Invalid request")
        name = bytes.fromhex(encoded).decode()
        try:
            path = record(name)
        except ValueError:
            return print("invalid")
        with path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = create_pi(action, name, path, request)
            require(action != "attach-pi", "Session no longer available")
            return print(result)
    if action == "list":
        # Legacy pickers ask for an unreachable host's cache. Never substitute local rows.
        return None if args else listing()
    if action == "track":
        return track(os.environ["ZMX_SESSION"], *args)
    if action in ("probe", "receive", "continue"):
        item = json.loads(sys.stdin.buffer.readline())
        require(item.pop("target") == HOST, "Wrong destination")
        name = item["name"]
    else:
        name, token, *targets = args
    path = record(name)
    # The host running the session serializes all requests, even from remote pickers.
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
            if name in rows():
                return print("collision")
            if action == "probe":
                return print("zmx-thread-v3", HOST)
            data = sys.stdin.buffer.read()
            require(hashlib.sha256(data).hexdigest() == item.pop("digest"), "Incomplete transfer")
            fresh = launch(item, data)
            if fresh["pi"]:
                control(fresh, "check")
            return print(json.dumps({k: fresh[k] for k in FORK}))
        require(path.exists(), "Move metadata missing; refresh")
        item = json.loads(path.read_bytes())
        row = rows().get(name)
        require(item["name"] == name and matches(item, row), "Session changed; refresh")
        if action == "keep-source":
            require(
                item.get("pending") == token and targets == ["--destination-checked"],
                "Check destination first and confirm its hostname",
            )
            item.pop("pending")
            return save(item)
        require(not item.get("pending"), "Unconfirmed move; inspect both hosts")
        require(token == item["id"] + ":" + item["daemon"], "Selection changed")
        if action == "title":
            (title,) = targets
            zmx("set", name, "title=" + label(title))
            item["title"] = title or name
            return save(item)
        if action == "delete":
            idle(item)
            zmx("kill", name)
            return path.unlink()
        require(action in ("move", "interrupt-move"), "Unknown operation")
        (target,) = targets
        require(host(target) != HOST, "Choose another host")
        interrupt = action == "interrupt-move"
        require(not interrupt or item["pi"], "Only Pi work can be interrupted")
        item["title"] = title_of(item, idle(item, moving=True, confirmed=interrupt))
        save(item)
        # An interrupted first turn may not have flushed its transcript until abort.
        data = b"" if interrupt else transcript(item)
        # The picker may reach both peers even when the source cannot reach the target.
        probe = remote(target, "probe", {"name": name, "cwd": item["cwd"]})
        require(probe == b"zmx-thread-v3 " + target.encode(), "Destination helper unreachable or incompatible; update both hosts")
        handoff = None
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
        path.unlink()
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
