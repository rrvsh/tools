{ config, ... }:
let
  cfg = config.flake;
  osModule = {
    home-manager.sharedModules = [ cfg.modules.homeManager.music-pilot ];
  };
in
{
  config.flake.modules = {
    nixos.music-pilot = osModule;
    darwin.music-pilot = osModule;
    homeManager.music-pilot =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        inherit (cfg.packages.${pkgs.stdenv.hostPlatform.system}) music-pilot music-room;
        command = [
          (lib.getExe music-pilot)
          "daemon"
          config.services.music-pilot.engine
        ];
      in
      {
        options.services.music-pilot.engine = lib.mkOption {
          type = lib.types.enum [
            "gst"
            "mpv"
          ];
          default = "gst";
          description = "Playback engine for the local Yazi music pilot.";
        };
        config = {
          home.packages = [
            music-pilot
            music-room
          ];
          systemd.user.services.music-pilot = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
            Unit.Description = "Local music pilot";
            Service = {
              ExecStart = lib.escapeShellArgs command;
              Restart = "on-failure";
              RestartSec = 5;
            };
            Install.WantedBy = [ "default.target" ];
          };
          launchd.agents.music-pilot = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
            enable = true;
            config = {
              ProgramArguments = command;
              RunAtLoad = true;
              KeepAlive.SuccessfulExit = false;
            };
          };
        };
      };
  };
}
