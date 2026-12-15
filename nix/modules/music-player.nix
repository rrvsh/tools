{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.music-player = {
      home-manager.sharedModules = [ cfg.modules.homeManager.music-player ];
    };
    homeManager.music-player =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        mpdSocket = "${config.home.homeDirectory}/.local/share/mpd/socket";
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text = ''
            exec ${
              lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.ghostty-patched
            } --title=nemesis-rmpc --window-decoration=none --confirm-close-surface=false -e ${lib.getExe pkgs.rmpc}
          '';
        };
        playNow = pkgs.writeShellApplication {
          name = "yazi-mpd-play-now";
          runtimeInputs = [ pkgs.file ];
          checkPhase = ''
            ${lib.getExe pkgs.python3} -m py_compile ${../../py/yazi-mpd-play-now.py}
            YAZI_MPD_PLAY_NOW_MODULE=${../../py/yazi-mpd-play-now.py} \
              ${lib.getExe pkgs.python3} ${../../py/yazi-mpd-play-now_test.py}
          '';
          text = ''
            if [ "$#" -ne 1 ]; then
              echo "usage: yazi-mpd-play-now PATH" >&2
              exit 1
            fi

            mime=$(file --brief --dereference --mime-type -- "$1")
            case "$mime" in
              audio/*|application/ogg) ;;
              *) exit 2 ;;
            esac

            exec ${lib.getExe pkgs.python3} ${../../py/yazi-mpd-play-now.py} \
              --socket ${lib.escapeShellArg mpdSocket} \
              --music-root ${lib.escapeShellArg config.services.mpd.musicDirectory} \
              "$1"
          '';
        };
        playerctlCommand = "${lib.getExe pkgs.playerctl} --player=mpd";
      in
      {
        home.packages = with pkgs; [
          mpc
          openMusicLibrary
          playNow
          playerctl
        ];
        services.mpd = {
          enable = true;
          # Index the complete music root so the player sees the DJ library,
          # historical Mine library, recordings and future sibling collections.
          musicDirectory = "${config.home.homeDirectory}/Music";
          network.listenAddress = "127.0.0.1";
          extraConfig = ''
            # Local clients use the socket to audition absolute paths outside the library.
            bind_to_address "${mpdSocket}"
            auto_update "yes"
            replaygain "track"
            replaygain_limit "yes"
            audio_output {
              type "pipewire"
              name "PipeWire"
            }
          '';
        };
        programs = {
          quickshell.palette.openMusicLibrary = lib.getExe openMusicLibrary;
          rmpc = {
            enable = true;
            config = ''
              (
                address: "127.0.0.1:6600",
              )
            '';
          };
          yazi = {
            plugins.mpd-play-now = ../../yazi/mpd-play-now.yazi;
            keymap.mgr.prepend_keymap = [
              {
                on = "<Enter>";
                run = "plugin mpd-play-now";
                desc = "Play audio now or open";
              }
            ];
          };
        };
        services.mpd-mpris = {
          enable = true;
          settings = {
            host = "127.0.0.1";
            port = 6600;
          };
        };
        systemd.user.services = {
          mpd = {
            Unit = {
              After = [
                "pipewire.service"
                "wireplumber.service"
              ];
              Wants = [
                "pipewire.service"
                "wireplumber.service"
              ];
            };
            Service = {
              Restart = "on-failure";
              RestartSec = 5;
              UMask = "0077";
            };
          };
          mpd-mpris = {
            Unit = {
              After = [ "mpd.service" ];
              Requires = [ "mpd.service" ];
              PartOf = [ "mpd.service" ];
            };
            Service.UMask = "0077";
          };
        };
        wayland.windowManager.hyprland.settings = {
          bind = [
            {
              _args = [
                "XF86AudioPlay"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${playerctlCommand} play-pause")'')
              ];
            }
            {
              _args = [
                "XF86AudioPause"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${playerctlCommand} play-pause")'')
              ];
            }
            {
              _args = [
                "XF86AudioNext"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${playerctlCommand} next")'')
              ];
            }
            {
              _args = [
                "XF86AudioPrev"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${playerctlCommand} previous")'')
              ];
            }
            {
              _args = [
                "XF86AudioStop"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${playerctlCommand} stop")'')
              ];
            }
            {
              _args = [
                "ALT + CTRL + 3"
                (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${lib.getExe openMusicLibrary}")'')
              ];
            }
          ];
          window_rule = [
            {
              name = "nemesis-rmpc";
              match = {
                initial_class = "^com[.]mitchellh[.]ghostty$";
                initial_title = "^nemesis-rmpc$";
              };
              float = true;
              center = true;
              size = [
                "monitor_w * 0.68"
                "monitor_h * 0.74"
              ];
            }
          ];
        };
      };
  };
}
