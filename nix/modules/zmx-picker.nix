{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.zmx-picker = {
      home-manager.sharedModules = [ cfg.modules.homeManager.zmx-picker ];
    };
    nixos.zmx-picker = {
      home-manager.sharedModules = [ cfg.modules.homeManager.zmx-picker ];
    };
    homeManager.zmx-picker =
      { pkgs, ... }:
      {
        home.packages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.zmx-picker ];
      };
  };
}
