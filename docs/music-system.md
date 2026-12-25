# Music system

The current music system has one narrow job: MusicGrabber acquires playable local files into a visible inbox, and MPD makes everything under `~/Music` available for playback.

The system does not yet organise the inbox, generate portable playlists, create stems or synchronize DJ-application analysis.

## Current components

| Component | Role |
|---|---|
| Spotify | Discovery and curation input; it identifies wanted recordings but is not an audio source or library authority |
| MusicGrabber | Finds recordings, downloads them, writes portable metadata and places them in its inbox |
| slskd | Soulseek transport used by MusicGrabber |
| MPD | Background player and metadata index over all of `~/Music` |
| rmpc and mpc | Interactive TUI and command-line clients for MPD |
| mpd-mpris and Quickshell | Media keys and the desktop music card |
| Syncthing | Replicates `~/Music` between Alpha and Nemesis |

Mixxx and Spotify are installed on graphical hosts, and Rekordbox may consume the library separately, but they are not part of the current automated acquisition-to-playback flow.

## Storage layout on Nemesis

```text
~/Music/
├── _inbox/
│   ├── manual/          (optional, user-managed)
│   └── musicgrabber/
│       ├── Artist - Title.flac
│       └── Artist - Title.lrc
├── DJ/
├── Mine/
│   └── ... historical music
└── Mixxx/
    └── Recordings/
```

`_inbox` is deliberately visible. It is a human-facing staging area, not hidden internal state. New acquisitions are immediately visible in file browsers and playable through MPD.

MusicGrabber downloads singles, albums and playlists into:

```text
~/Music/_inbox/musicgrabber
```

MusicGrabber uses `~/Music` for duplicate checks and Retag, including `DJ` and `Mine`. Alpha still uses `~/Music/Mine` as its MusicGrabber root.

Changing the root does not move or retag existing files. Older downloads under `DJ/_inbox/musicgrabber` are still inside the library. After a root change, use **Watched → Upgrades → Scan Library** to refresh the file index.

## Retag an existing file on Nemesis

1. Put a copy in `~/Music/_inbox/manual/` or use its existing folder under `~/Music`.
2. Open **Watched → Retag**. Enter the folder relative to `~/Music`, for example `_inbox/manual`, and choose **Open Folder**. This reads the folder directly without waiting for an index scan.
3. Select the individual file, choose the MusicBrainz release, and preview the tag and artwork changes before applying them.

`manual` is an optional folder, not a watched import. Retag edits the selected files in place without moving or renaming them.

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
~/Music/_inbox/musicgrabber
                │
                ▼
              MPD
```

Singles are written as flat `Artist - Title` files. Album downloads may create artist and album directories beneath the same inbox.

## Acquisition policy

MusicGrabber currently:

- preserves acquired audio instead of transcoding it;
- applies no minimum audio bitrate (the browser's **Minimum quality** search filter is separate);
- writes ReplayGain against its fixed `-18 LUFS` reference without changing audio samples;
- preserves existing ReplayGain measurements;
- writes watched-playlist names into `COMMENT` tags when applicable;
- leaves redownload and automatic track-upgrade features disabled;
- keeps source toggles editable in the UI, except Soulseek, which is declaratively enabled.

There is no organiser yet. A complete acquisition remains in `_inbox/musicgrabber` unless it is moved manually.

## Soulseek and slskd

On Nemesis, slskd shares `~/Music` with Soulseek peers as `Music`. This includes the manual inbox, DJ and Mine libraries, and future recordings. Keep private files outside this tree. The read-only mount prevents edits, not uploads.

The service sees the library at `/run/slskd-library/Music` inside its sandbox. The rest of the home directory stays hidden. Named ACLs let `slskd` list and traverse the private `DJ` and `Mine` directories. Files and subdirectories still need to be readable by `slskd`. The service rescans on startup.

Incomplete and completed transfers remain writable outside `~/Music` and are not shared. MusicGrabber copies selected files into its inbox, where slskd can share them after indexing.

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

MPD indexes supported audio recursively under:

```text
~/Music
```

This intentionally includes the MusicGrabber inbox and historical `Mine` library. MPD reads embedded tags during its library scan and caches them in its own database. rmpc, mpc, MPRIS and Quickshell query MPD rather than parsing each audio file independently.

MPD:

- outputs through PipeWire;
- listens only on `127.0.0.1:6600`;
- applies track ReplayGain when tags are present;
- watches the music tree for ordinary changes.

Run `mpc update` after moving or retagging files. Use `mpc rescan` only when unchanged files need to be parsed again.

See [music/player.md](music/player.md) for the interface and controls.

## Synchronisation

Alpha and Nemesis share all of `~/Music` as one send-and-receive folder (`music`). This replaces `music-dj` and `music-mine`. Kikir and Perseus are excluded.

Downloads, manual imports, tag edits, playlists, recordings and application data sync both ways. Avoid editing the same application database on both hosts at once. Deletions also propagate, and versioning is disabled. Keep backups outside the shared folder.

## Ownership

- MusicGrabber owns `_inbox/musicgrabber` and its own database.
- slskd owns its transfer directories.
- MPD owns its cache, playback state, queue and saved MPD playlists.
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
- `nix/modules/music-player.nix`
- `nix/profiles/development.nix`
- `quickshell/nemesis-shell/BarHost.qml`
- `quickshell/nemesis-shell/MusicPopup.qml`
