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
        # The provisioning host supplies a one-use key over SSH; guests keep only node state.
        authKeyFile = lib.mkIf (systemKind != "guest") config.sops.secrets."tailscale/authkey".path;
      };
      sops.secrets."tailscale/authkey" = lib.mkIf (systemKind != "guest") {
        sopsFile = projectRoot + "/sops/tailscale.yaml";
      };
    };
}
