# MPD and rmpc player

The rmpc 0.12 interface is available on every graphical host. Nemesis runs both rmpc and MPD locally; Alpha and Kikir render an rmpc process running on Nemesis over SSH. MPD remains a per-user Nemesis service that indexes `~/Music` recursively, outputs through PipeWire and exposes local control to rmpc, mpc, MPRIS media keys and Quickshell.

## Data flow

```text
Audio and embedded tags under ~/Music
                 │
           MPD library scan
                 │
       ~/.local/share/mpd/tag_cache
          ┌──────┼────────┐
          ▼      ▼        ▼
        rmpc    mpc    mpd-mpris
                           │
                    media keys and
                    Quickshell pill
```

MPD reads supported audio files directly. rmpc does not parse the FLAC or MP3 itself; it asks MPD for the library, queue, playback state and metadata.

A scan can expose tags such as artist, album artist, album, title, track, disc, date, genre, label, sort names and MusicBrainz identifiers. MPD also records technical properties such as duration and decoded sample format. Unsupported or application-private tags may remain in the file without appearing in MPD.

The database paths are:

```text
Library cache:     ~/.local/share/mpd/tag_cache
Playback state:    ~/.local/share/mpd/state
Saved playlists:   ~/.local/share/mpd/playlists
Ratings/stickers:  ~/.local/share/mpd/sticker.sql
```

Run `mpc update` after moving, adding or retagging files. MPD also watches for ordinary changes. Run `mpc rescan` only when files whose timestamps appear unchanged need to be parsed again.

## Opening rmpc

Run `open-music-library` on any graphical host to launch rmpc in a dedicated, centered Ghostty window sized to about 68% by 74% of the primary monitor. The fixed `rmpc` title lets each configured window manager identify that surface without changing normal Ghostty windows.

- On Nemesis, `Alt+Ctrl+3` and the Quickshell **Open library** action launch the window; Hyprland applies the floating, centering and sizing policy.
- On Kikir, `Alt+Ctrl+3` launches the window. Ghostty uses its supported initial size and position settings to center it, while AeroSpace's title rule keeps it floating.
- Alpha uses the same Ghostty size and position settings without installing a window manager. It has no global `Alt+Ctrl+3` binding, so run `open-music-library` from a terminal or launcher.

On Alpha and Kikir, the `rmpc` command and dedicated launcher use the existing `nemesis` SSH host. The TUI runs on Nemesis next to its loopback-only MPD service, while the terminal is displayed locally. Queue and playback changes therefore affect Nemesis, and audio continues to play through Nemesis; the client requires Nemesis to be reachable over SSH.

To use rmpc in the current terminal instead, run:

```bash
rmpc
```

The default views are:

| Key | View |
|---|---|
| `1` | Current queue |
| `2` | Files and directories |
| `3` | Artists |
| `4` | Album artists |
| `5` | Albums |
| `6` | Saved MPD playlists |
| `7` | Search |

`Tab` and `Shift+Tab` also move between views.

## Navigation

| Key | Action |
|---|---|
| `j`, `Down` | Move down |
| `k`, `Up` | Move up |
| `h`, `Left` | Move left or back |
| `l`, `Right` | Open or move right |
| `Enter` | Confirm; in the queue, play the selected track |
| `gg` | Move to the first item |
| `G` | Move to the last item |
| `Ctrl+d`, `Ctrl+u` | Move half a page down or up |
| `/` | Search the current list |
| `n`, `N` | Next or previous search result |
| `Space` | Select an item |
| `?` | Show rmpc's complete contextual help |
| `q` | Quit rmpc without stopping MPD |
| `Esc` | Close the current popup or return |

## Queue controls

| Key | Action |
|---|---|
| `a` | Add the selected track, album or directory to the queue |
| `A` | Add everything in the current context |
| `d` | Remove one queue entry |
| `D` | Clear the queue |
| `J`, `K` | Move a queue entry down or up |
| `Enter` | Play the selected queue entry |
| `C` | Jump to the currently playing entry |
| `X` | Shuffle the visible queue order |

To make one queue containing the entire indexed library:

```bash
rmpc clear
rmpc add /
```

Press `1` in rmpc to browse that flat queue. To print every indexed file without changing the queue, run:

```bash
rmpc listall
```

## Playback controls

| Key | Action |
|---|---|
| `p` | Toggle play and pause |
| `s` | Stop |
| `>` | Next track |
| `<` | Previous track |
| `f` | Seek forward |
| `b` | Seek backward |
| `.` | Raise MPD volume |
| `,` | Lower MPD volume |

Hardware play, pause, previous, next and stop keys control MPD through mpd-mpris. Existing volume keys continue to control the PipeWire system volume.

## Playback modes

| Key | Mode | Behaviour |
|---|---|---|
| `z` | Repeat | Return to the queue after its end |
| `x` | Random | Choose subsequent entries randomly without rearranging the visible queue |
| `c` | Consume | Remove an entry from the queue after it plays; the audio file is untouched |
| `v` | Single | Stop after the current entry, or repeat it when Repeat is also enabled |
| `R` | Add random | Add a random selection from the library to the queue |

Continuous random library playback normally uses Repeat on, Random on, Consume off and Single off. `x` changes selection behaviour; uppercase `X` instead rewrites the queue into a shuffled visible order.

## Queues and playlists

The **queue** is MPD's immediate playback sequence. MPD restores it across restarts, but it remains mutable operational state rather than a canonical playlist.

The Playlists view displays MPD's saved `.m3u` playlists from `~/.local/share/mpd/playlists`. They contain paths relative to the `~/Music` library root. Command-line operations are:

```bash
mpc save NAME       # save the current queue
mpc load NAME       # append a saved playlist to the queue
mpc lsplaylists     # list saved playlists
mpc rm NAME         # remove a saved playlist
```

Saved MPD playlists are currently local to Nemesis and are not Syncthing folders. Spotify playlists, MusicGrabber watched playlists and MPD playlists are separate objects. No portable cross-application playlist system is currently configured.

## Lyrics sidecars

MusicGrabber may place a same-named `.lrc` file beside an acquired track:

```text
Artist - Title.flac
Artist - Title.lrc
```

The `.lrc` file is plain text from LRCLIB. It may contain timestamps for synchronized line-by-line lyrics or untimed text. MPD does not add `.lrc` contents to its audio metadata database. Automatic adjacent-sidecar display in rmpc has not yet been configured or validated.

## ReplayGain

MPD is configured with track ReplayGain and limiting enabled. If a file contains supported ReplayGain tags, MPD adjusts playback volume without rewriting the audio. Files without tags play without that adjustment.

## Quickshell

The music pill appears at the top-left, beside the current-task pill, whenever the MPD MPRIS service exists, including while playback is stopped. It displays `Artist — Title` when metadata is available and falls back to `Music` otherwise.

- Left-click opens or closes a native music card beneath the pill.
- Middle-click toggles play and pause immediately.
- The card shows album art with a fallback, title, artist, album, playback state, elapsed and total time, seek and volume sliders, previous/play-pause/next controls, random and repeat modes, and the rmpc **Open library** action. Unsupported MPRIS controls are disabled.
- Click outside the card or press `Escape` to dismiss it.

The top bar remains visible while the card is open. When the bar is otherwise hidden by an occupied workspace, move the pointer against the top two-pixel screen edge to reveal it.

## Network and service boundary

MPD listens only on `127.0.0.1:6600`. It is not exposed through the firewall. Remote graphical hosts start rmpc through SSH rather than connecting to the MPD port. MPD, mpd-mpris and Quickshell run in the Nemesis user session. Stopping rmpc does not stop playback; stop MPD playback with `s`, `mpc stop` or a media key.
