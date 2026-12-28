{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.wetware.home-manager.sharedModules = [
      cfg.modules.homeManager.wetware
    ];
    nixos.wetware.home-manager.sharedModules = [ cfg.modules.homeManager.wetware ];
    homeManager.wetware =
      {
        pkgs,
        config,
        lib,
        hostName,
        ...
      }:
      let
        hosts = [
          "alpha"
          "kikir"
          "nemesis"
        ];
        peer = cfg.packages.${pkgs.stdenv.hostPlatform.system}.wetware-peer;
        peerEnvironment = {
          # User services have no login shell. Use the terminal's configured Pi.
          PATH = "${config.programs.pi-coding-agent.package}/bin:/etc/profiles/per-user/${config.home.username}/bin:/run/current-system/sw/bin:/usr/bin:/bin";
          WETWARE_ORIGINS = lib.concatMapStringsSep "," (name: "https://${name}.tail26e972.ts.net:8452") (
            [ hostName ] ++ lib.remove hostName hosts ++ [ "perseus" ]
          );
        };
      in
      lib.mkIf (builtins.elem hostName hosts) {
        home.packages = [ peer ];
        home.file.".pi/agent/extensions/wetware-v05.ts".source = "${peer}/share/wetware/bridge.ts";
        launchd.agents.wetware-peer = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [ (lib.getExe peer) ];
            EnvironmentVariables = peerEnvironment;
            KeepAlive = true;
            ThrottleInterval = 10;
            AbandonProcessGroup = true;
          };
        };
        systemd.user.services.wetware-peer = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit.Description = "Wetware direct Pi sessions";
          Service = {
            ExecStart = lib.getExe peer;
            Environment = lib.mapAttrsToList (key: value: "${key}=${value}") peerEnvironment;
            Restart = "always";
            RestartSec = 5;
            # Restart the peer without terminating any user-owned terminal.
            KillMode = "process";
          };
          Install.WantedBy = [ "default.target" ];
        };

      };
  };
}
