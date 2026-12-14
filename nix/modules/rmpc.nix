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
        rmpcPackage = inputs.rmpc.packages.${pkgs.stdenv.hostPlatform.system}.default;
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text =
            if pkgs.stdenv.hostPlatform.isDarwin then
              ''
                exec /usr/bin/open -na Ghostty --args \
                  --title=rmpc \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe rmpcPackage}
              ''
            else
              ''
                exec ${lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.ghostty-patched} \
                  --title=rmpc \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe rmpcPackage}
              '';
        };
      in
      lib.mkMerge [
        {
          home.packages = [ openMusicLibrary ];
          programs.rmpc = {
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
        (lib.mkIf (pkgs.stdenv.hostPlatform.isDarwin && config.programs.aerospace.enable) {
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
