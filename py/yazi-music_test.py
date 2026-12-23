"""Linux integration test. Put the packaged music and yazi-music on PATH."""
import json
import os
from pathlib import Path
import subprocess as sp
import tempfile
import time


def run(*args):
    return sp.check_output(args, timeout=8, text=True)


def wait_for(predicate):
    for _ in range(120):
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("timed out waiting for " + str(predicate))


def streams():
    return {
        node["info"]["props"]["object.serial"]: node["info"]["state"]
        for node in json.loads(run("pw-dump"))
        if node["type"] == "PipeWire:Interface:Node"
        and node["info"]["props"].get("media.class") == "Stream/Output/Audio"
    }


def tmux(*args):
    return run("tmux", "-S", root / "tmux", *args)


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    os.environ.update(
        HOME=tmp, XDG_RUNTIME_DIR=tmp, XDG_CONFIG_HOME=tmp, XDG_CACHE_HOME=tmp,
        DBUS_SESSION_BUS_ADDRESS=f"unix:path={tmp}/no-session",
        PIPEWIRE_RUNTIME_DIR=tmp, XDG_STATE_HOME=tmp,
    )
    folder = root / "library" / "subdir"
    folder.mkdir(parents=True)
    song = folder / "01. café 'one'.flac"
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=20", song)
    link = root / "external.flac"
    link.symlink_to(song)
    bad = root / "bad.flac"
    bad.write_bytes(b"not audio")
    server = sp.Popen(["pipewire"])
    daemon = policy = None
    try:
        wait_for(lambda: (root / "pipewire-0").is_socket())
        # Policy links the streams without starting hardware discovery.
        policy = sp.Popen(["wireplumber", "-p", "policy"])
        run("pw-cli", "create-node", "adapter",
            "{ factory.name=support.null-audio-sink node.name=test "
            "media.class=Audio/Sink object.linger=true audio.position=[ FL FR ] }")
        daemon = sp.Popen(["music", "daemon"])
        wait_for(lambda: (root / "music/control").is_socket())
        assert sp.run(["music", "daemon"], capture_output=True, timeout=3).returncode
        run("music", "toggle")
        assert not streams()
        tmux("new-session", "-d", "-x", "110", "-y", "32", "yazi-music", folder.parent)
        wait_for(lambda: "subdir" in tmux("capture-pane", "-p"))
        tmux("send-keys", "Enter")
        wait_for(lambda: "café" in tmux("capture-pane", "-p"))
        time.sleep(0.2)
        tmux("send-keys", "Enter")
        wait_for(lambda: len(streams()) == 1)
        tmux("send-keys", "q")
        wait_for(lambda: not (root / "tmux").exists() or sp.run(
            ["tmux", "-S", root / "tmux", "has-session"], capture_output=True
        ).returncode)
        wait_for(lambda: "running" in streams().values())
        original = streams()
        assert len(original) == 1
        assert sp.run(["music", "play", bad], capture_output=True, timeout=6).returncode
        assert streams() == original
        run("music", "pause")
        wait_for(lambda: "idle" in streams().values())
        run("music", "toggle")
        wait_for(lambda: "running" in streams().values())
        for path in (song, link):
            run("music", "play", path)
            wait_for(lambda: "running" in streams().values() and streams().keys().isdisjoint(original))
            original = streams()
        run("music", "stop")
        wait_for(lambda: not streams())
        for ext in ("wav", "aiff", "mp3", "flac", "ogg", "opus", "m4a", "aac"):
            path = root / ("tone." + ext)
            run("ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.5", path)
            run("music", "play", path)
            wait_for(lambda: "running" in streams().values())
            wait_for(lambda: not streams())
            print(ext, "passed", flush=True)
    finally:
        sp.run(["tmux", "-S", root / "tmux", "kill-server"], capture_output=True)
        for process in (daemon, policy, server):
            if process is not None:
                process.terminate()
                process.wait(timeout=6)
