{ projectRoot, ... }:
{
  config.flake.modules.darwin.tailscale-config = {
    services.tailscale.enable = true;
  };
  config.flake.modules.nixos.tailscale-config =
    { config, ... }:
    {
      services.tailscale = {
        enable = true;
        authKeyFile = config.sops.secrets."tailscale/authkey".path;
      };
      sops.secrets."tailscale/authkey".sopsFile = projectRoot + "/sops/tailscale.yaml";
    };
}
