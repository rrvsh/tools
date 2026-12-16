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
          # UTM forwards the guest's SSH port on the Mac's loopback interface only.
          programs.ssh.extraConfig = ''
            Host kikir-vm
              HostName 127.0.0.1
              Port 2223
              HostKeyAlias kikir-vm
            Host *
          '';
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
                sessionVariables.ZMX_PICKER_HOSTS = "alpha,kikir-vm,nemesis";
                file.".testcontainers.properties".text =
                  "docker.host=unix:///Users/rafiq/.colima/default/docker.sock\n";
                sessionVariables.TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE = "/var/run/docker.sock";
              };
            }
            {
              programs.mcp.servers = {
                atlassian = {
                  url = "https://mcp.atlassian.com/v2/mcp";
                  exposure = "codemode";
                };
                datadog = {
                  url = "https://mcp.us5.datadoghq.com/v1/mcp";
                  exposure = "codemode";
                };
                figma = {
                  url = "https://mcp.figma.com/mcp";
                  exposure = "codemode";
                  # Figma currently rejects clients outside its MCP catalog.
                  oauth.clientName = "Claude Code";
                };
                slack = {
                  url = "https://mcp.slack.com/mcp";
                  exposure = "codemode";
                  oauth = {
                    clientId = "556588767717.12269619509622";
                    callbackPort = 3118;
                  };
                };
              };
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
  config.flake.machines.guests.nixos.kikir-vm = {
    hostPlatform = "aarch64-linux";
    primaryUser = primaryUsers.rafiq;
    profiles = [
      "graphical"
      "development"
    ];
    modules = [
      cfg.modules.nixos.user-primary
      cfg.modules.nixos.desktop-guest
      cfg.modules.nixos.music-player
      {
        home-manager.sharedModules = [
          ({ lib, pkgs, ... }: {
            # A fresh VM has no synced music folders yet. MPD needs its root at startup.
            home.activation.createMusicDirectory = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
              run mkdir -p "$HOME/Music"
            '';
            # Don't force software rendering on graphical apps launched from the terminal.
            programs.fish.shellInit = ''
              if set -q GHOSTTY_RESOURCES_DIR
                set -e LIBGL_ALWAYS_SOFTWARE
              end
            '';
            # The virtual GPU rejects Ghostty's EGL context. Wrap the shared build rather than recompiling it.
            programs.ghostty.package = lib.mkForce (
              let
                ghostty = cfg.packages.aarch64-linux.ghostty-patched;
              in
              pkgs.symlinkJoin {
                name = "ghostty-software-gl-${ghostty.version}";
                paths = [ ghostty ];
                inherit (ghostty) meta version;
                nativeBuildInputs = [ pkgs.makeWrapper ];
                postBuild = ''
                  rm "$out/bin/ghostty"
                  makeWrapper ${ghostty}/bin/ghostty "$out/bin/ghostty" --set LIBGL_ALWAYS_SOFTWARE 1

                  # Desktop activation uses absolute paths, bypassing the wrapper on PATH.
                  for service in share/dbus-1/services/com.mitchellh.ghostty.service \
                                 share/systemd/user/app-com.mitchellh.ghostty.service; do
                    rm "$out/$service"
                    substitute "${ghostty}/$service" "$out/$service" \
                      --replace-fail '${ghostty}/bin/ghostty' "$out/bin/ghostty"
                  done
                '';
              }
            );
          })
        ];
      }
    ];
  };
}
