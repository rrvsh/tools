# Local audio in Yazi

The graphical profile installs Yazi, its Enter binding and a per-user music
daemon. Each machine plays its own local files. The Kikir host and guest have
separate players.

Open Yazi normally or run `open-music-library` for `~/Music`. Hyprland and
AeroSpace also bind Ctrl+Alt+3. On Linux, the command palette has a music entry.

- Enter a directory or open a non-audio file as usual.
- Enter on an audio file plays it from the beginning. Selecting another file
  replaces the track once the new one is ready. Closing Yazi does not stop playback.
- Playback stops at the end of the file. Logging in never resumes a track.
- The player uses track ReplayGain when present, with no index, queue or TCP listener.

On Linux, `music.service` plays through PipeWire. Hyprland binds play/pause
and stop directly. Next and previous are unbound. Check the service with
`systemctl --user status music` and `journalctl --user -u music -b`.
Existing MPD data under `~/.local/share/mpd` is left alone.

On macOS, a launchd user agent plays through CoreAudio. Native media keys are
not connected. Use `music toggle`, `music pause` or `music stop` in a terminal.
Volume and mute remain system controls on both platforms.

See [standalone playback and testing](../../rs/music/README.md).
