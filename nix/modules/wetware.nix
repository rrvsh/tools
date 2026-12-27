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
        wetware = cfg.packages.${pkgs.stdenv.hostPlatform.system}.wetware;
        peer = cfg.packages.${pkgs.stdenv.hostPlatform.system}.wetware-peer;
        peerEnvironment = {
          inherit (environment) PATH;
          WETWARE_ORIGINS = lib.concatMapStringsSep "," (name: "https://${name}.tail26e972.ts.net:8452") (
            [ hostName ] ++ lib.remove hostName hosts ++ [ "perseus" ]
          );
        };
        # A user service has no login shell. Run the same configured Pi as the terminal.
        environment = {
          PATH = "${config.programs.pi-coding-agent.package}/bin:/etc/profiles/per-user/${config.home.username}/bin:/run/current-system/sw/bin:/usr/bin:/bin";
          WETWARE_PEERS = lib.concatStringsSep "," (lib.remove hostName hosts);
          WETWARE_TAILNET = "1";
        };
      in
      lib.mkIf (builtins.elem hostName hosts) {
        home.packages = [
          wetware
          peer
        ];
        # Pi discovers user extensions on startup and /reload, including
        # terminals opened outside either Wetware application.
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
        launchd.agents.wetware = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [ (lib.getExe wetware) ];
            EnvironmentVariables = environment;
            KeepAlive = true;
            ThrottleInterval = 10;
            # Don't take an already detached ZMX server down with the web process.
            AbandonProcessGroup = true;
          };
        };
        systemd.user.services.wetware = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit.Description = "Wetware machine agent";
          Service = {
            ExecStart = lib.getExe wetware;
            Environment = lib.mapAttrsToList (key: value: "${key}=${value}") environment;
            Restart = "always";
            RestartSec = 10;
            # A replacement daemon reconnects to the existing terminal.
            KillMode = "process";
          };
          Install.WantedBy = [ "default.target" ];
        };
      };
  };
}
