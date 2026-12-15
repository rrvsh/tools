# Yazi music pilot

Compare GStreamer and libmpv behind one local player. Nothing is enabled on any host.
This is a separate Yazi profile: it doesn't use or modify the MPD queue or replace
your regular Yazi configuration. Start from the Tools checkout in two terminals:

```sh
# Terminal 1: leave the daemon running. Stop with Ctrl+C before switching engines.
nix run .#music-pilot -- daemon gst
# or
nix run .#music-pilot -- daemon mpv

# Terminal 2: opens ~/Music, or pass another directory after --
nix run .#music-room
```

Start with low system volume. A starts at 60%, B at zero. The bars are gain
settings, not level meters. The system mixes the outputs; there is no shared
limiter, beat sync or automatic crossfade.

| Key | Action |
| --- | --- |
| Enter | Play on A, enter a directory or open a non-audio file |
| 1 / 2 | Play the hovered track on A / B |
| F5 / F6 | Play or pause A / B |
| [ / ] | Lower / raise A |
| - / = | Lower / raise B |
| m, then a or b, then a / q | Append hovered file / show queue |
| m, then a or b, then p / n | Previous / next |
| m, then a or b, then h / l | Seek back / forward ten seconds |
| m, then a or b, then s | Stop |
| q | Close Yazi without stopping playback |

Each deck has its own in-memory queue. Playing now inserts after the current track
or appends if stopped. Selecting the current path restarts it. At the end of the queue
playback stops. Restarting the daemon clears both queues. Use trusted local audio files.

The same controls work from the CLI. The deck defaults to A:

```sh
nix run .#music-pilot -- status
nix run .#music-pilot -- play-now "$HOME/Music/Example.flac"
nix run .#music-pilot -- b volume 20
nix run .#music-pilot -- b toggle
```

The daemon and CLI share a user-private Unix socket under
`~/.local/state/music-pilot`. Set `MUSIC_RUNTIME` to the same private directory
in both terminals to isolate a test. Only one daemon can hold the lock there.

For managed startup, the optional `music-pilot` platform module provides a
systemd user service or launchd agent. Its Home Manager setting
`services.music-pilot.engine` accepts `"gst"` (default) or `"mpv"`.
Don't run the manual daemon alongside the managed one.

## Checks

```sh
nix develop .#music-pilot -c cargo clippy --manifest-path pilots/music/Cargo.toml --locked -- -D warnings
nix develop .#music-pilot -c cargo fmt --manifest-path pilots/music/Cargo.toml --check
```

On Linux, with Python 3 and PulseAudio's `pulseaudio` binary on PATH:

```sh
nix shell .#music-pilot -c python3 pilots/test-music.py
```

The test creates a temporary PulseAudio server with only a null sink. It exercises
both engines with generated WAVs and no access to the desktop player's socket.
