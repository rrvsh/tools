{ config, primaryUsers, ... }:
let
  cfg = config.flake;
in
{
  config.flake.hosts.nixos.kikir-utm = {
    hostPlatform = "aarch64-linux";
    primaryUser = primaryUsers.rafiq;
    modules = [
      cfg.modules.nixos.user-config
      cfg.modules.nixos.utm-guest
    ];
  };
}
