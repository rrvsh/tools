{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules.nixos.life-events =
    { pkgs, ... }:
    {
      networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 8787 ];
      home-manager.sharedModules = [
        {
          home.packages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-server ];
          systemd.user.services.life-events = {
            Unit = {
              Description = "Append-only human life event store";
              After = [ "network-online.target" ];
              Wants = [ "network-online.target" ];
            };
            Service = {
              Environment = [
                "LIFE_EVENTS_BIND=100.98.114.23"
                "LIFE_EVENTS_DB=%h/.local/share/life-events/human-events.sqlite3"
              ];
              EnvironmentFile = "-%h/.config/life-events/server.env";
              ExecStart = "${
                cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-server
              }/bin/life-events-server";
              Restart = "on-failure";
              RestartSec = 5;
            };
            Install.WantedBy = [ "default.target" ];
          };
        }
      ];
    };
}
