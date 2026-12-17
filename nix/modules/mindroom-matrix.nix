{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules.nixos.mindroom-matrix =
    { pkgs, ... }:
    {
      services.matrix-tuwunel = {
        enable = true;
        package = cfg.packages.${pkgs.stdenv.hostPlatform.system}.mindroom-tuwunel;
        settings.global = {
          # The account domain is permanent, even if the HTTPS endpoint moves.
          server_name = "rrv.sh";
          address = [ "127.0.0.1" ];
          port = [ 8008 ];
          allow_registration = false;
          grant_admin_to_first_user = false;
          allow_federation = false;
          trusted_servers = [ ];
        };
      };
    };
}
