"""Exercise both packaged engines against an isolated PulseAudio server on Linux."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import wave


def call(*args):
    return json.loads(subprocess.check_output(["music", *args], timeout=9))


def wait_for(predicate):
    for _ in range(100):
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError(call("status"))


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    os.environ.update(
        HOME=tmp,
        XDG_CONFIG_HOME=tmp,
        DBUS_SESSION_BUS_ADDRESS=f"unix:path={tmp}/no-session",
        MUSIC_RUNTIME=tmp,
        PULSE_SERVER=f"unix:{tmp}/audio",
        PULSE_RUNTIME_PATH=tmp,
        PULSE_STATE_PATH=tmp,
        PULSE_COOKIE=f"{tmp}/cookie",
    )
    song = root / "01. café 'one'.wav"
    with wave.open(str(song), "wb") as audio:
        audio.setparams((2, 2, 48000, 0, "NONE", "NONE"))
        audio.writeframes(bytes(48000 * 4 * 15))
    link = root / "two.wav"
    link.symlink_to(song)
    bad = root / "bad.wav"
    bad.write_bytes(b"not audio")
    server = subprocess.Popen([
        "pulseaudio", "-n", "--exit-idle-time=-1", "--use-pid-file=no",
        "-L", f"module-native-protocol-unix socket={tmp}/audio auth-anonymous=true auth-cookie-enabled=false",
        "-L", "module-null-sink sink_name=test rate=48000 channels=2",
    ])
    try:
        wait_for(lambda: (root / "audio").is_socket())
        for engine in ("gst", "mpv"):
            daemon = subprocess.Popen(["music", "daemon", engine])
            try:
                wait_for(lambda: (root / "control").is_socket())
                assert call("status")["engine"] == engine
                assert call("play-now", song)["a"]["length"] == 1
                call("add", song)
                call("toggle")
                assert call("play-now", link)["a"]["state"] == "play"
                assert call("queue")["queue"] == [str(song), str(link), str(song)]
                assert call("toggle")["a"]["state"] == "pause"
                assert call("play-now", link)["a"]["length"] == 3
                assert call("prev")["a"]["index"] == 0
                assert call("next")["a"]["index"] == 1
                assert subprocess.run(["music", "play-now", bad], capture_output=True, timeout=9).returncode
                assert call("status")["a"]["index"] == 1
                assert call("queue")["queue"] == [str(song), str(link), str(song)]
                call("b", "play-now", song)
                assert call("b", "volume", "+35")["b"]["volume"] == 35
                wait_for(lambda: call("status")["b"]["position"] > 0.1)
                call("toggle")
                call("seek", "5")
                wait_for(lambda: abs(call("status")["a"]["position"] - 5) < 0.2)
                before = call("status")
                time.sleep(0.5)
                after = call("status")
                assert after["b"]["position"] > before["b"]["position"] + 0.2
                assert after["a"]["volume"] == 60
                assert after["a"]["state"] == "pause"
                call("seek", "14.5")
                call("toggle")
                wait_for(lambda: call("status")["a"]["index"] == 2)
                call("stop")
                assert call("status")["b"]["state"] == "play"
                assert call("b", "stop")["b"]["state"] == "stop"
                print(engine, "passed", flush=True)
            finally:
                daemon.terminate()
                daemon.wait(timeout=5)
                (root / "control").unlink(missing_ok=True)
    finally:
        server.terminate()
        server.wait(timeout=5)
