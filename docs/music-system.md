# Music system

The current music system has one narrow job: MusicGrabber acquires playable local files into a visible inbox, and Yazi opens local audio in the background player on graphical machines.

The system does not yet organise the inbox, generate portable playlists, create stems or synchronize DJ-application analysis.

## Current components

| Component | Role |
|---|---|
| Spotify | Discovery and curation input; it identifies wanted recordings but is not an audio source or library authority |
| MusicGrabber | Finds recordings, downloads them, writes portable metadata and places them in its inbox |
| slskd | Soulseek transport used by MusicGrabber |
| Yazi | Browse local files and press Enter to play |
| music | Single-track GStreamer playback through PipeWire or CoreAudio |
| Quickshell | Opens Yazi in the music directory |
| Syncthing | Replicates `DJ` and `Mine` between Alpha and Nemesis |

Mixxx and Spotify are installed on graphical hosts, and Rekordbox may consume the library separately, but they are not part of the current automated acquisition-to-playback flow.

## Storage layout

```text
~/Music/
├── DJ/
│   └── _inbox/
│       └── musicgrabber/
│           ├── Artist - Title.flac
│           └── Artist - Title.lrc
├── Mine/
│   └── ... historical music
└── Mixxx/
    └── Recordings/
```

`_inbox` is deliberately visible. It is a human-facing staging area, not hidden internal state. New acquisitions are immediately visible in file browsers and playable from Yazi.

MusicGrabber owns only:

```text
~/Music/DJ/_inbox/musicgrabber
```

Other acquisition tools may later receive sibling directories under `_inbox`, but none are configured now.

## Acquisition flow

```text
Spotify playlist or manual request
                │
                ▼
           MusicGrabber
                │
       search and matching
                │
       slskd or another
        enabled source
                │
                ▼
~/Music/DJ/_inbox/musicgrabber
                │
                ▼
        Yazi → music
```

MusicGrabber's library root is `~/Music/DJ`, allowing it to check the existing DJ tree. All of its output is confined to `_inbox/musicgrabber`.

Singles are written as flat `Artist - Title` files. Album downloads may create artist and album directories beneath the same inbox.

## Acquisition policy

MusicGrabber currently:

- preserves acquired audio instead of transcoding it;
- rejects known lossy candidates below the configured 240 kbps floor;
- writes ReplayGain against its fixed `-18 LUFS` reference without changing audio samples;
- preserves existing ReplayGain measurements;
- writes watched-playlist names into `COMMENT` tags when applicable;
- leaves redownload and automatic track-upgrade features disabled;
- keeps source toggles editable in the UI, except Soulseek, which is declaratively enabled.

There is no organiser yet. A complete acquisition remains in `_inbox/musicgrabber` unless it is moved manually.

## Soulseek and slskd

slskd stores incomplete and completed transfers outside `~/Music`. MusicGrabber copies a selected completed file into its inbox rather than moving it, allowing slskd to continue sharing the source file.

Credentials are supplied through SOPS-managed environment files. MusicGrabber reaches slskd over localhost.

## Metadata and lyrics

MusicGrabber writes portable embedded tags where available, including:

- artist, album artist, title and album;
- track and disc numbers;
- date, genre and label;
- MusicBrainz identifiers;
- ReplayGain adjustment and peak values;
- watched-playlist comments.

With lyrics enabled, MusicGrabber queries LRCLIB and writes a same-named `.lrc` sidecar beside the audio file. Timestamped lyrics can follow playback line by line; plain lyrics remain readable text without timing.

The audio and `.lrc` file are separate files. If an audio file is moved manually, its sidecar must be moved and renamed with it.

## Playback

On Hyprland and AeroSpace, Ctrl+Alt+3 opens Yazi in `~/Music`. Press Enter on an audio file
to play it. The player reads files directly, including files outside the music
directory. It does not index the library or advance to another file.

See [music/player.md](music/player.md) for the interface and controls.

## Synchronisation

`~/Music/DJ` and `~/Music/Mine` are separate Syncthing folders shared between Alpha and Nemesis. Kikir and Perseus are excluded. Syncthing versioning is disabled for these large media folders.

Alpha has not yet been rebuilt with the new declarative music folders. Nemesis currently has the active configuration.

## Ownership

- MusicGrabber owns `_inbox/musicgrabber` and its own database.
- slskd owns its transfer directories.
- The music daemon keeps only the current playback state in memory.
- Syncthing replicates files and deletions but does not decide organisation or metadata.
- Spotify provides curation intent, not local audio or canonical tags.

## Not implemented

The current system deliberately does not include:

- automatic inbox organisation;
- quarantine;
- stems;
- canonical portable playlists;
- a neutral cue or beat-grid database;
- Navidrome;
- Helios publication;
- cross-application Rekordbox, Mixxx or Serato synchronization.

Add these only when an immediate workflow requires them.

## Related configuration

- `nix/modules/musicgrabber.nix`
- `nix/modules/slskd.nix`
- `nix/modules/yazi-music.nix`
- `nix/profiles/development.nix`
- `quickshell/nemesis-shell/BarHost.qml`
