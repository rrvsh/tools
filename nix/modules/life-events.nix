{
  config,
  projectRoot,
  ...
}:
let
  cfg = config.flake;
in
{
  config.flake.modules.nixos.life-events =
    {
      config,
      pkgs,
      primaryUser,
      ...
    }:
    {
      networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 8787 ];
      sops = {
        secrets."life-events/token".sopsFile = projectRoot + "/sops/life-events.yaml";
        templates."life-events.env" = {
          owner = primaryUser.name;
          content = ''
            LIFE_EVENTS_TOKEN=${config.sops.placeholder."life-events/token"}
          '';
        };
      };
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
              EnvironmentFile = config.sops.templates."life-events.env".path;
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
