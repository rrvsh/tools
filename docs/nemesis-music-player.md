# Nemesis music player

Nemesis runs MPD in Rafiq's user session and indexes `~/Music/DJ` recursively. This includes staged tracks under `~/Music/DJ/_inbox`; move files outside that root if they should not appear in the player.

- Open the primary TUI with `Alt+Ctrl+3` or run `rmpc` in a terminal.
- In rmpc, browse to a track and press `Enter` to start playback. The usual rmpc queue and playback keys are available through `?`.
- Hardware play/pause, previous, next, and stop keys control only MPD through its MPRIS bridge. Existing volume keys continue to control PipeWire through `wpctl`.
- After moving or retagging files, run `mpc update`. Use `mpc rescan` only when a full database rebuild is needed.

MPD listens only on `127.0.0.1:6600`, outputs directly to PipeWire, and applies track ReplayGain tags when present.
