{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.yazi-music = {
      home-manager.sharedModules = [ cfg.modules.homeManager.yazi-music ];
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
        openMusicLibrary = pkgs.writeShellApplication {
          name = "open-music-library";
          text = ''
            exec ${lib.getExe config.programs.ghostty.package} --title=nemesis-music --window-decoration=none --confirm-close-surface=false -e ${lib.getExe config.programs.yazi.package} "$HOME/Music"
          '';
        };
        bind = key: command: {
          _args = [
            key
            (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${command}")'')
          ];
        };
      in
      {
        home.packages = [
          music
          pkgs.file
          openMusicLibrary
        ];
        programs = {
          quickshell.palette.openMusicLibrary = lib.getExe openMusicLibrary;
          yazi = {
            plugins.music = ../../yazi/music/plugins/music.yazi;
            keymap = builtins.fromTOML (builtins.readFile ../../yazi/music/keymap.toml);
          };
        };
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
              name = "nemesis-music";
              match = {
                initial_class = "^com[.]mitchellh[.]ghostty$";
                initial_title = "^nemesis-music$";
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
