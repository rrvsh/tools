{ inputs, ... }:
{
  config.flake.modules = {
    darwin.musicgrabber =
      {
        config,
        pkgs,
        primaryUser,
        ...
      }:
      {
        launchd.user.agents.musicgrabber.serviceConfig = {
          ProgramArguments = [
            "${pkgs.writeShellScript "musicgrabber" ''
              set -euo pipefail
              export SLSKD_URL=http://127.0.0.1:5030
              export SLSKD_USER="$(<${config.sops.secrets."slskd/web-username".path})"
              export SLSKD_PASS="$(<${config.sops.secrets."slskd/web-password".path})"
              export SLSKD_DOWNLOADS_PATH=${pkgs.lib.escapeShellArg "${config.users.users.${primaryUser.name}.home}/Library/Application Support/slskd/downloads"}
              export MUSIC_DIR=${pkgs.lib.escapeShellArg "${config.users.users.${primaryUser.name}.home}/Music/Mine"}
              export LISTEN_ADDR=0.0.0.0
              export SINGLES_SUBDIR=.
              export ALBUMS_SUBDIR=.
              export SOURCE_SOULSEEK_ENABLED=true
              exec ${
                inputs.musicgrabber.packages.${pkgs.stdenv.hostPlatform.system}.musicgrabber
              }/bin/musicgrabber
            ''}"
          ];
          RunAtLoad = true;
          KeepAlive.SuccessfulExit = false;
          EnvironmentVariables = {
            HOME = config.users.users.${primaryUser.name}.home;
            # Dummy value that changes the plist with the shared sops file, forcing launchd to restart MusicGrabber.
            SLSKD_SECRETS_HASH = config.sops.secrets."slskd/web-username".sopsFileHash;
          };
        };
      };

    nixos.musicgrabber =
      {
        config,
        pkgs,
        primaryUser,
        ...
      }:
      {
        # Keep slskd credentials outside the Nix store. Environment settings take
        # precedence over MusicGrabber's database, so this also locks the working
        # localhost integration instead of letting the UI drift from the service.
        sops.templates."musicgrabber.env" = {
          owner = primaryUser.name;
          restartUnits = [ "musicgrabber.service" ];
          content = ''
            SLSKD_URL=http://127.0.0.1:5030
            SLSKD_USER=${config.sops.placeholder."slskd/web-username"}
            SLSKD_PASS=${config.sops.placeholder."slskd/web-password"}
            SLSKD_DOWNLOADS_PATH=/var/lib/slskd/downloads
            # Soulseek defaults off upstream. It is part of this host's acquisition
            # service, so keep it enabled and locked while other sources remain
            # individually switchable through the UI.
            SOURCE_SOULSEEK_ENABLED=true
          '';
        };

        systemd.services.musicgrabber = {
          description = "MusicGrabber music acquisition service";
          after = [
            "network-online.target"
            "slskd.service"
          ];
          wants = [
            "network-online.target"
            "slskd.service"
          ];
          wantedBy = [ "multi-user.target" ];
          environment = {
            # The native wrapper derives its writable database, cache and cookie
            # locations from HOME. Run as the primary user so every artifact remains
            # user-owned and available to the later organiser.
            HOME = config.users.users.${primaryUser.name}.home;

            # MusicGrabber owns acquisition and staging, not the final library.
            # A later tagging workflow can progressively enhance and move these files
            # without requiring MusicGrabber to understand the final organisation.
            MUSIC_DIR = "${config.users.users.${primaryUser.name}.home}/Music/DJ/_inbox";

            # Keep singles and albums in the same staging root. Flat-mode filenames
            # include the artist, while album downloads still create Artist/Album
            # directories. This lets a later importer select root files as singletons
            # and nested directories as albums without separate fixed roots.
            SINGLES_SUBDIR = ".";
            ALBUMS_SUBDIR = ".";
            ORGANISE_BY_ARTIST = "false";

            # Watched playlists are provenance, not filesystem ownership. Leave this
            # blank so their tracks follow the same flat-single staging policy rather
            # than creating another directory hierarchy.
            PLAYLISTS_SUBDIR = "";

            # Preserve acquired audio bytes. Conversion and baked-in loudness
            # normalisation would irreversibly re-encode samples; ReplayGain below
            # provides non-destructive playback levelling instead.
            DEFAULT_CONVERT_AUDIO = "false";
            NORMALISE_LOSSY_AUDIO = "false";

            # 240 kbps accepts high-quality variable-rate MP3 and efficient AAC/Opus
            # while rejecting most low-bitrate lossy files. It is only a coarse floor:
            # lossless provenance and exact recording identity need separate checks.
            MIN_AUDIO_BITRATE = "240";

            # ReplayGain writes playback instructions against MusicGrabber's -18 LUFS
            # reference without modifying audio. Preserve existing measurements so a
            # purchased file or later analyser remains authoritative when already set.
            ENABLE_REPLAYGAIN = "true";
            REPLAYGAIN_REPLACE_EXISTING = "false";

            # Store watched-playlist names in COMMENT tags. This keeps useful curation
            # provenance such as Spotify "Liked Songs" attached when files are moved.
            PLAYLIST_COMMENT_TAGGING = "true";

            # The organiser will move successful files out of _inbox. Do not interpret
            # that expected move as deletion and redownload or upgrade a stale path;
            # replacement belongs to the later system once it has taken ownership.
            REDOWNLOAD_MISSING_FILES = "false";
            ENABLE_TRACK_UPGRADES = "false";
            AUTO_UPGRADE_ALBUM_TRACKS = "false";

            # Avoid a second copy/import path. The shared _inbox is the single handoff
            # boundary for MusicGrabber and arbitrary manual downloads.
            AUTO_IMPORT_DIR = "";

            # Copy completed Soulseek downloads into _inbox rather than moving them,
            # so slskd can continue sharing the source file back to the network.
            SLSKD_MOVE_COMPLETED = "false";
          };
          serviceConfig = {
            User = primaryUser.name;
            Group = "users";
            EnvironmentFile = config.sops.templates."musicgrabber.env".path;
            ExecStart = "${
              inputs.musicgrabber.packages.${pkgs.stdenv.hostPlatform.system}.musicgrabber
            }/bin/musicgrabber";
            Restart = "on-failure";
            UMask = "0077";
          };
        };
      };
  };
}
