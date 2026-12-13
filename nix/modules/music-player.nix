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
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text = ''
            exec ${
              lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.ghostty-patched
            } --title=nemesis-rmpc --window-decoration=none --confirm-close-surface=false -e ${lib.getExe pkgs.rmpc}
          '';
        };
        playerctlCommand = "${lib.getExe pkgs.playerctl} --player=mpd";
      in
      {
        home.packages = with pkgs; [
          mpc
          openMusicLibrary
          playerctl
        ];
        services.mpd = {
          enable = true;
          # Index the complete music root so the player sees the DJ library,
          # historical Mine library, recordings and future sibling collections.
          musicDirectory = "${config.home.homeDirectory}/Music";
          network.listenAddress = "127.0.0.1";
          extraConfig = ''
            auto_update "yes"
            replaygain "track"
            replaygain_limit "yes"
            audio_output {
              type "pipewire"
              name "PipeWire"
            }
          '';
        };
        programs.rmpc = {
          enable = true;
          config = ''
            (
              address: "127.0.0.1:6600",
            )
          '';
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
