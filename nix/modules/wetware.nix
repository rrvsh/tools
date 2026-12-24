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
        # A user service has no login shell. Run the same configured Pi as the terminal.
        environment = {
          PATH = "${config.programs.pi-coding-agent.package}/bin:/etc/profiles/per-user/${config.home.username}/bin:/run/current-system/sw/bin:/usr/bin:/bin";
          WETWARE_PEERS = lib.concatStringsSep "," (lib.remove hostName hosts);
          WETWARE_TAILNET = "1";
        };
      in
      lib.mkIf (builtins.elem hostName hosts) {
        home.packages = [ wetware ];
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
