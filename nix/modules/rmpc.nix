{ config, inputs, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.rmpc = {
      home-manager.sharedModules = [ cfg.modules.homeManager.rmpc ];
    };
    nixos.rmpc = {
      home-manager.sharedModules = [ cfg.modules.homeManager.rmpc ];
    };
    homeManager.rmpc =
      { pkgs, ... }:
      {
        programs.rmpc = {
          enable = true;
          package = inputs.rmpc.packages.${pkgs.stdenv.hostPlatform.system}.default;
          config = ''
            (
              address: "127.0.0.1:6600",
            )
          '';
        };
      };
  };
}
