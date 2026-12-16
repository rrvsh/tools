{ lib, projectRoot, ... }:
{
  config.flake.modules.darwin.tailscale-config = {
    services.tailscale.enable = true;
  };
  config.flake.modules.nixos.tailscale-config =
    { config, systemKind, ... }:
    {
      services.tailscale = {
        enable = true;
        # Enroll desktop guests interactively without sharing the fleet enrollment key.
        authKeyFile = lib.mkIf (systemKind != "guest") config.sops.secrets."tailscale/authkey".path;
      };
      sops.secrets."tailscale/authkey" = lib.mkIf (systemKind != "guest") {
        sopsFile = projectRoot + "/sops/tailscale.yaml";
      };
    };
}
