# Local playback on Nemesis

Open **music** in the command palette or press **Ctrl+Alt+3** to open Yazi
in `~/Music`. The same Enter binding works in an ordinary Yazi window.

- Enter a directory or open a non-audio file as usual.
- Enter on an audio file plays it from the beginning. Selecting another file
  replaces the track once the new one is ready. Closing Yazi does not stop playback.
- Use the media keys to toggle playback, pause or stop. Volume and mute still
  control the system output. There is no queue, so next and previous are unbound.
- Playback stops at the end of the file. Logging in never resumes a track.

The `music.service` user unit plays local files through GStreamer and PipeWire,
using track ReplayGain when present. No library scan or TCP listener is needed.
To check the daemon, use `systemctl --user status music` and
`journalctl --user -u music -b`.

The Nemesis configuration no longer starts MPD or mpd-mpris. Existing MPD data
under `~/.local/share/mpd` is left alone. The Kikir NixOS guest retains its
existing MPD module. macOS has standalone packages only.

See [standalone playback and testing](../../rs/music/README.md).
