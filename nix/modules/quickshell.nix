{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.quickshell =
      { pkgs, ... }:
      {
        home-manager.sharedModules = [ cfg.modules.homeManager.quickshell ];
        fonts.packages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.cozette ];
      };
    homeManager.quickshell =
      {
        config,
        hostName,
        lib,
        pkgs,
        ...
      }:
      let
        inherit (pkgs) quickshell;
        inherit (config.programs.quickshell) palette;
        # The palette is a QML expression; parentheses distinguish an object from a binding block.
        paletteConfig = builtins.toJSON {
          inherit (palette) display openMusicLibrary rebootToWindows;
          mpc = if palette.openMusicLibrary == null then null else lib.getExe pkgs.mpc;
        };
        typingMinutes = pkgs.writeShellApplication {
          name = "typing-minutes";
          runtimeInputs = with pkgs; [
            coreutils
            jq
          ];
          text = ''
            stats="''${XDG_DATA_HOME:-$HOME/.local/share}/keybr-tui/stats.json"
            if [[ ! -r "$stats" ]]; then
              echo 0
              exit 0
            fi
            jq --raw-output --arg today "$(date +%F)" \
              'if .today_date == $today then ((.today_seconds_practiced // 0) / 60 | floor) else 0 end' \
              "$stats"
          '';
        };
        shellConfig = pkgs.runCommand "nemesis-shell-config" { } ''
          cp -r ${../../quickshell/nemesis-shell} "$out"
          chmod -R u+w "$out"
          substituteInPlace "$out/BarHost.qml" \
            --replace-fail "@firefox@" "${lib.getExe pkgs.firefox}" \
            --replace-fail '"@palette@"' ${lib.escapeShellArg "(${paletteConfig})"} \
            --replace-fail "@typingMinutes@" "${lib.getExe typingMinutes}"
        '';
      in
      {
        options.programs.quickshell.palette = {
          display = lib.mkOption {
            type = lib.types.nullOr (
              lib.types.submodule {
                options = {
                  command = lib.mkOption { type = lib.types.path; };
                  presets = lib.mkOption {
                    type = lib.types.nonEmptyListOf (
                      lib.types.submodule {
                        options = {
                          label = lib.mkOption { type = lib.types.str; };
                          preset = lib.mkOption { type = lib.types.str; };
                        };
                      }
                    );
                  };
                };
              }
            );
            default = null;
            description = "Display preset helper accepting get or a preset ID, and its ordered choices.";
          };
          openMusicLibrary = lib.mkOption {
            type = lib.types.nullOr lib.types.path;
            default = null;
            description = "Launcher for the local MPD library, if available.";
          };
          rebootToWindows = lib.mkOption {
            type = lib.types.nullOr lib.types.path;
            default = null;
            description = "Windows reboot helper, if available.";
          };
        };
        config = {
          programs.quickshell = {
            enable = true;
            package = quickshell;
            configs.nemesis-shell = shellConfig;
            activeConfig = "nemesis-shell";
            systemd = {
              enable = true;
              target = "hyprland-session.target";
            };
          };
          xdg.desktopEntries."org.quickshell" = {
            name = "Nemesis Shell";
            exec = "${lib.getExe quickshell} --config nemesis-shell";
            noDisplay = true;
          };
          systemd.user.services.quickshell = {
            Unit = {
              PartOf = [ "hyprland-session.target" ];
              StartLimitIntervalSec = 300;
              StartLimitBurst = 5;
              X-Restart-Triggers = [ shellConfig ];
            };
            Service = {
              Environment = [
                # systemd user services do not reliably inherit the machine hostname.
                "HOSTNAME=${hostName}"
                "QS_DISABLE_CRASH_HANDLER=1"
                "QS_DISABLE_FILE_WATCHER=1"
                "QS_NO_RELOAD_POPUP=1"
              ];
              RestartSec = 5;
              TimeoutStopSec = 10;
            };
          };
        };
      };
  };
}
