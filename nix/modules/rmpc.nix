{ config, inputs, ... }:
let
  cfg = config.flake;
  osModule = {
    home-manager.sharedModules = [ cfg.modules.homeManager.rmpc ];
  };
in
{
  config.flake.modules = {
    darwin.rmpc = osModule;
    nixos.rmpc = osModule;
    homeManager.rmpc =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        isDarwin = pkgs.stdenv.hostPlatform.isDarwin;
        rmpcPackage = inputs.rmpc.packages.${pkgs.stdenv.hostPlatform.system}.default;
        rmpcRemoteCommand = pkgs.writeText "rmpc-remote-command.fish" (
          builtins.readFile ../../fish/rmpc-remote-command.fish
        );
        rmpcCommand =
          if isDarwin then
            pkgs.writeShellApplication {
              name = "rmpc";
              runtimeInputs = with pkgs; [
                fish
                openssh
              ];
              text = ''
                ssh_options=(
                  -o BatchMode=yes
                  -o ConnectTimeout=5
                )
                if [[ -t 0 && -t 1 ]]; then
                  ssh_options+=(-t)
                fi
                # OpenSSH sends one remote command string. Escape each argument for Nemesis's Fish
                # login shell so boundaries and metacharacters survive without becoming commands.
                remote_command="$(${lib.getExe pkgs.fish} ${rmpcRemoteCommand} "$@")"
                # MPD remains loopback-only; the client runs beside it and renders in the local terminal.
                exec ssh "''${ssh_options[@]}" nemesis "$remote_command"
              '';
            }
          else
            rmpcPackage;
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text =
            if isDarwin then
              ''
                geometry=$(/usr/bin/osascript -l JavaScript <<'JXA'
                ObjC.import("AppKit");
                function run() {
                  const frame = $.NSScreen.mainScreen.visibleFrame;
                  return [frame.size.width, frame.size.height].join(" ");
                }
                JXA
                )
                read -r screen_width screen_height <<< "$geometry"

                # Ghostty sizes terminals in cells but positions them in pixels. These are the
                # CoreText cell metrics for the launcher-pinned CozetteVector 16 configuration.
                columns=$(/usr/bin/awk -v width="$screen_width" 'BEGIN { printf "%d", width * 0.68 / 7.3828125 + 0.5 }')
                rows=$(/usr/bin/awk -v height="$screen_height" 'BEGIN { printf "%d", height * 0.74 / 16 + 0.5 }')
                window_width=$(/usr/bin/awk -v columns="$columns" 'BEGIN { printf "%d", columns * 7.3828125 + 0.5 }')
                window_height=$(/usr/bin/awk -v rows="$rows" 'BEGIN { printf "%d", rows * 16 }')
                position_x=$(/usr/bin/awk -v screen="$screen_width" -v window="$window_width" 'BEGIN { printf "%d", (screen - window) / 2 + 0.5 }')
                position_y=$(/usr/bin/awk -v screen="$screen_height" -v window="$window_height" 'BEGIN { printf "%d", (screen - window) / 2 + 0.5 }')

                exec /usr/bin/open -na Ghostty --args \
                  --title=rmpc \
                  --font-family=CozetteVector \
                  --font-size=16 \
                  --window-width="$columns" \
                  --window-height="$rows" \
                  --window-position-x="$position_x" \
                  --window-position-y="$position_y" \
                  --window-save-state=never \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe rmpcCommand}
              ''
            else
              ''
                exec ${lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.ghostty-patched} \
                  --title=rmpc \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe rmpcCommand}
              '';
        };
      in
      lib.mkMerge [
        {
          home.packages = [ openMusicLibrary ] ++ lib.optional isDarwin rmpcCommand;
          programs.rmpc = lib.mkIf (!isDarwin) {
            enable = true;
            package = rmpcPackage;
            config = ''
              (
                address: "127.0.0.1:6600",
              )
            '';
          };
        }
        (lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          wayland.windowManager.hyprland.settings = {
            bind = lib.mkAfter [
              {
                _args = [
                  "ALT + CTRL + 3"
                  (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${lib.getExe openMusicLibrary}")'')
                ];
              }
            ];
            window_rule = lib.mkAfter [
              {
                name = "rmpc";
                match = {
                  initial_class = "^com[.]mitchellh[.]ghostty$";
                  initial_title = "^rmpc$";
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
        (lib.mkIf (isDarwin && config.programs.aerospace.enable) {
          programs.aerospace.settings = {
            mode.main.binding.alt-ctrl-3 = "exec-and-forget ${lib.getExe openMusicLibrary}";
            on-window-detected = lib.mkAfter [
              {
                "if" = {
                  app-id = "com.mitchellh.ghostty";
                  window-title-regex-substring = "^rmpc$";
                };
                run = [ "layout floating" ];
              }
            ];
          };
        })
      ];
  };
}
