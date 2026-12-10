# Music system

This is the high-level contract for acquiring, organising, synchronising, playing and performing music. The audio files under `~/Music` are the durable centre of the system. Applications may add metadata or maintain their own indexes, but no application's private database is the library authority.

## Goals

- Acquire exact recordings from lawful purchases, record pools and configured download sources.
- Keep new files playable while richer tagging, provenance, ReplayGain and stems are added progressively.
- Use the same files with MPD, rmpc, Mixxx, Rekordbox and future streaming services.
- Preserve embedded metadata when files move.
- Separate acquisition from final organisation so replacing one tool does not require rebuilding the library.

## Current and planned components

| Component | Role | State |
|---|---|---|
| Spotify | Discovery and curation source, including watched playlists and Liked Songs | In use; not an audio-file authority |
| MusicGrabber | Resolves wanted recordings, downloads them, tags them and writes them to its inbox | Running on Nemesis; also packaged for Alpha |
| slskd | Soulseek transport and sharing service used by MusicGrabber | Running on Nemesis and Alpha |
| Syncthing | Replicates the DJ and historical Mine trees between Alpha and Nemesis | Active on Nemesis; Alpha activation pending |
| MPD | Lightweight background player and metadata index over all of `~/Music` | Running on Nemesis |
| rmpc and mpc | Interactive TUI and command-line clients for MPD | Running on Nemesis |
| mpd-mpris and Quickshell | Media-key integration and desktop now-playing surface | Running on Nemesis through PR #345 |
| Mixxx | DJ analysis, preparation, cueing, performance and recording | Installed on graphical hosts; its database remains application-local |
| Rekordbox | Pioneer preparation and export consumer | External to this Nix configuration; not a library authority |
| Beets or a replacement organiser | Canonical naming, directory layout and richer metadata after acquisition | Planned, not yet automated |
| Navidrome | Remote browsing and playback of the organised library | Planned, not currently deployed as part of this flow |
| Stem worker | Creates durable stems without replacing original audio | Planned |

## Storage layout

```text
~/Music/
├── DJ/
│   ├── _inbox/
│   │   └── musicgrabber/   # MusicGrabber-owned staging
│   └── ...                 # future organised DJ library
├── Mine/                   # historical library retained during migration
├── Mixxx/
│   └── Recordings/         # Mixxx recordings
└── ...                     # future sibling collections
```

`~/Music/DJ` and `~/Music/Mine` are separate Syncthing folders shared between Alpha and Nemesis. Kikir and Perseus are excluded to avoid unnecessary full-library copies. Syncthing versioning is disabled for these media trees because retaining deleted tracks again would silently consume substantial storage.

## End-to-end flow

```text
Spotify playlists / purchases / manual requests
                     │
                     ▼
                 MusicGrabber
                     │
          source search and matching
                     │
          ┌──────────┴──────────┐
          │                     │
       slskd                other enabled
      Soulseek                 sources
          │                     │
          └──────────┬──────────┘
                     ▼
       ~/Music/DJ/_inbox/musicgrabber
                     │
       external review and organisation
                     │
                     ▼
        organised files under ~/Music
          ┌──────────┼─────────────┐
          ▼          ▼             ▼
       MPD/rmpc    Mixxx       Rekordbox
          │                        and future
          ▼                        Navidrome
     desktop playback
```

## Acquisition boundary

MusicGrabber's library root is `~/Music/DJ`, allowing duplicate and health checks across the DJ library. All MusicGrabber output is confined to:

```text
~/Music/DJ/_inbox/musicgrabber
```

Singles are flat files named with artist and title. Albums may create artist and album directories beneath the same inbox. Watched-playlist downloads use the same inbox.

MusicGrabber currently:

- preserves acquired audio instead of transcoding it;
- rejects known lossy candidates below the configured 240 kbps floor;
- writes ReplayGain against its fixed `-18 LUFS` reference without changing samples;
- preserves existing ReplayGain measurements;
- writes watched-playlist names into `COMMENT` tags as human-readable provenance;
- leaves redownload and automatic upgrade features disabled because an organiser will move files;
- leaves other source toggles editable in the UI while Soulseek remains declaratively enabled.

MusicGrabber does not own final paths. Moving a staged file is the expected handoff, not a missing-file condition.

## Soulseek and slskd

slskd stores incomplete and completed transfers outside `~/Music`. MusicGrabber copies a selected completed file into its inbox rather than moving it. The original remains available to slskd for sharing back to the network.

Credentials are supplied through SOPS-managed environment files. MusicGrabber reaches slskd over localhost. The slskd web/API service and Soulseek identity are transport concerns, not library metadata authorities.

## Metadata and provenance

Embedded tags travel with audio files and are therefore preferred for durable portable facts. These can include:

- artist, album artist, title and album;
- track and disc numbers;
- date, genre and label;
- MusicBrainz identifiers;
- ReplayGain adjustment and peak values;
- human-readable acquisition or playlist comments.

Application databases may cache this data and add application-specific state such as cue points, beat grids, ratings or play history. Those databases are derived or specialised state and must not silently replace the audio library as the source of truth.

A future organiser should preserve embedded provenance, move lyrics and other sidecars with their audio, and eventually record structured provenance and enhancement state against a stable asset identity or content hash.

## Playback

MPD indexes all supported audio recursively under `~/Music`. This includes the DJ and Mine libraries, the MusicGrabber inbox, Mixxx recordings and future sibling collections. It reads embedded tags during its library scan and caches them in its own database. rmpc, mpc, MPRIS and Quickshell query MPD; they do not independently parse every audio file. Quickshell provides the compact now-playing controls, while rmpc remains the advanced queue and library browser in a dedicated floating terminal window.

MPD outputs directly to PipeWire, listens only on `127.0.0.1:6600`, and applies track ReplayGain tags when present. Moving or retagging files normally requires `mpc update`; use `mpc rescan` only when unchanged files must be read again.

See [music/player.md](music/player.md) for the interface, controls, queues and playlist behaviour.

## Mixxx and Rekordbox

Mixxx and Rekordbox are performance consumers of the same underlying recordings.

- Mixxx may analyse waveforms, BPM, keys, beat grids and cue points in its own database.
- Rekordbox may maintain its own collection database and device-export data.
- Neither should rename, duplicate or become the sole owner of the canonical audio files.
- Portable playlists should ultimately refer to paths under `~/Music`; application-native playlists and performance metadata remain separate where their formats require it.
- Original audio must remain available when stems or performance-specific derivatives are generated.

Rekordbox integration and cross-application cue or beat-grid exchange are not yet automated by this repository.

## Playlists

There are several different objects called a playlist:

1. **Spotify curation playlists** describe wanted music. MusicGrabber may use their names as acquisition provenance.
2. **The MPD queue** is the immediate playback sequence. It is mutable and not a durable library artefact.
3. **MPD saved playlists** are currently local `.m3u` files under `~/.local/share/mpd/playlists`.
4. **Mixxx and Rekordbox playlists** live in application-specific databases or exports.
5. **Canonical portable playlists** are planned but not yet established.

The likely durable format is relative-path `.m3u8` beneath a synchronised `~/Music/Playlists` directory. That decision should be implemented only after path behaviour has been tested with MPD, Mixxx and Rekordbox. Until then, do not treat the MPD queue or a Spotify playlist as the canonical cross-application playlist.

## Ownership rules

- MusicGrabber owns only `_inbox/musicgrabber` and its own database.
- slskd owns its transfer directories.
- The future organiser owns final DJ paths and canonical portable metadata policy.
- MPD is read-only with respect to audio files; its queue, cache and saved playlists are separate state.
- Mixxx and Rekordbox own their specialised performance databases, not the source audio.
- Syncthing replicates files and deletions but does not decide organisation or metadata.
- Spotify supplies curation intent, not durable audio or canonical tags.

## Related configuration

- `nix/modules/musicgrabber.nix`
- `nix/modules/slskd.nix`
- `nix/modules/music-player.nix`
- `nix/profiles/development.nix` for Syncthing folders
- `nix/profiles/graphical.nix` for Mixxx and Spotify installation
- `quickshell/nemesis-shell/BarHost.qml` for now-playing presentation
