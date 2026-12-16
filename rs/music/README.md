# Music

Play one local file at a time on Linux and macOS. No library, queue, saved state or network listener.

From the Tools checkout, start the daemon in one terminal and leave it running:

```sh
nix run .#music -- daemon
```

In another terminal, start Yazi with the isolated Enter binding:

```sh
nix run .#yazi-music -- ~/Music
```

Enter opens directories and non-audio files normally. On an audio file it starts
playback from the beginning, replacing any current track after preroll succeeds.
Closing Yazi leaves playback running. End of track returns the daemon to idle.

The media key targets are `music toggle`, `music pause` and `music stop`.
For example, run `nix run .#music -- toggle` from the checkout.
The standalone commands do not change desktop bindings or install a service.
Stop the foreground daemon with Ctrl+C. Its socket lives in `$XDG_RUNTIME_DIR/music`
(or `$TMPDIR/music` on macOS when `XDG_RUNTIME_DIR` is unset). On Nemesis with
the [desktop integration](../../docs/music/player.md), use the running service instead.

Run the integration test on Linux with both packages, Python 3, tmux, FFmpeg,
PipeWire tools and WirePlumber on PATH:

```sh
python3 py/yazi-music_test.py
```

The test creates its own PipeWire instance with a null sink and no hardware monitors.
