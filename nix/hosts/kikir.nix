{
  config,
  lib,
  primaryUsers,
  ...
}:
let
  cfg = config.flake;
in
{
  config.flake.machines.hosts.darwin.kikir = {
    hostPlatform = "aarch64-darwin";
    primaryUser = primaryUsers.rafiq;
    profiles = [
      "graphical"
      "development"
    ];
    modules = [
      cfg.modules.darwin.user-primary
      cfg.modules.darwin.aerospace
      cfg.modules.darwin.virtualization-host
      (
        { pkgs, ... }:
        {
          users.users.rafiq.uid = lib.mkForce 502;
          homebrew.casks = [ "cloudflare-warp" ];
          home-manager.sharedModules = [
            {
              # Release shared shortcuts while UTM has focus; restore them on return to macOS.
              programs.aerospace.settings = {
                on-focus-changed = [
                  "test %{app-bundle-id} = com.utmapp.UTM && mode guest || mode main"
                ];
                mode.guest.binding.alt-ctrl-esc = "mode main";
              };
              home = {
                file.".testcontainers.properties".text =
                  "docker.host=unix:///Users/rafiq/.colima/default/docker.sock\n";
                sessionVariables.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = "/var/run/docker.sock";
              };
            }
            {
              home.packages = with pkgs; [
                awscli2
                kubectl
                colima
                docker-client
                goose
                nodejs_24
                (writeShellApplication {
                  name = "awslocal";
                  runtimeInputs = [ awscli2 ];
                  text = ''
                    export AWS_ACCESS_KEY_ID="''${AWS_ACCESS_KEY_ID:-test}"
                    export AWS_SECRET_ACCESS_KEY="''${AWS_SECRET_ACCESS_KEY:-test}"
                    export AWS_DEFAULT_REGION="''${AWS_DEFAULT_REGION:-us-east-1}"
                    exec aws --endpoint-url="''${AWS_ENDPOINT_URL:-http://localhost:4566}" "$@"
                  '';
                })
                (writeShellApplication {
                  name = "pnpm";
                  runtimeInputs = [ nodejs_24 ];
                  text = ''
                    exec corepack pnpm "$@"
                  '';
                })
              ];
              programs.fish.plugins = [
                {
                  name = "nvm";
                  inherit (pkgs.fishPlugins.nvm) src;
                }
              ];
            }
          ];
        }
      )
    ];
  };
}
