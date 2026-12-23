{ config, ... }:
let
  cfg = config.flake;
  osModule = {
    home-manager.sharedModules = [ cfg.modules.homeManager.yazi-music ];
  };
in
{
  config.flake.modules = {
    darwin.yazi-music = osModule;
    nixos.yazi-music = {
      imports = [ osModule ];
      home-manager.sharedModules = [
        ({ config, ... }: {
          programs.quickshell.palette.openMusicLibrary = "${config.home.profileDirectory}/bin/open-music-library";
        })
      ];
    };
    homeManager.yazi-music =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        inherit (cfg.packages.${pkgs.stdenv.hostPlatform.system}) music;
        inherit (pkgs.stdenv.hostPlatform) isLinux isDarwin;
        terminal =
          if isDarwin then "/usr/bin/open -na Ghostty --args" else lib.getExe config.programs.ghostty.package;
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text = ''
            exec ${terminal} --title=yazi-music --window-decoration=none --confirm-close-surface=false -e ${lib.getExe config.programs.yazi.finalPackage} "$HOME/Music"
          '';
        };
        bind = key: command: {
          _args = [
            key
            (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${command}")'')
          ];
        };
      in
      lib.mkMerge [
        {
          home.packages = [
            music
            openMusicLibrary
          ];
          programs.yazi = {
            # GUI launches may not inherit the interactive shell's PATH.
            extraPackages = [
              pkgs.file
              music
            ];
            plugins.music = ../../yazi/music/plugins/music.yazi;
            keymap = builtins.fromTOML (builtins.readFile ../../yazi/music/keymap.toml);
          };
        }
        (lib.mkIf isDarwin {
          launchd.agents.music = {
            enable = true;
            config = {
              ProgramArguments = [
                (lib.getExe music)
                "daemon"
              ];
              RunAtLoad = true;
              KeepAlive.SuccessfulExit = false;
              ThrottleInterval = 5;
            };
          };
          programs.aerospace.settings = lib.mkIf config.programs.aerospace.enable {
            mode.main.binding.alt-ctrl-3 = "exec-and-forget ${lib.getExe openMusicLibrary}";
            on-window-detected = lib.mkAfter [
              {
                "if" = {
                  app-id = "com.mitchellh.ghostty";
                  window-title-regex-substring = "^yazi-music$";
                };
                run = [ "layout floating" ];
              }
            ];
          };
        })
        (lib.mkIf isLinux {
          systemd.user.services.music = {
            Unit = {
              Description = "Single-track GStreamer music player";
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
              ExecStart = "${lib.getExe music} daemon";
              Restart = "on-failure";
              RestartSec = 2;
              UMask = "0077";
            };
            Install.WantedBy = [ "default.target" ];
          };
          wayland.windowManager.hyprland.settings = {
            bind = [
              (bind "XF86AudioPlay" "${lib.getExe music} toggle")
              (bind "XF86AudioPause" "${lib.getExe music} pause")
              (bind "XF86AudioStop" "${lib.getExe music} stop")
              (bind "ALT + CTRL + 3" (lib.getExe openMusicLibrary))
            ];
            window_rule = [
              {
                name = "yazi-music";
                match = {
                  initial_class = "^com[.]mitchellh[.]ghostty$";
                  initial_title = "^yazi-music$";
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
        })
      ];
  };
}
