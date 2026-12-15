{
  config,
  inputs,
  lib,
  ...
}:
let
  cfg = config.flake;
  extensionId = "mfnicocicmmlkpjnaffgihfjhdgjkdjg";
in
{
  config.flake.modules = {
    darwin.browse = {
      home-manager.sharedModules = [ cfg.modules.homeManager.browse ];
      homebrew.casks = [ "google-chrome" ];
      environment.variables.OPENCODE_BROWSER_MACOS_HANDOFF_APP = "Google Chrome";
    };
    nixos.browse = {
      home-manager.sharedModules = [ cfg.modules.homeManager.browse ];
    };
    homeManager.browse =
      {
        config,
        hostName,
        pkgs,
        ...
      }:
      let
        agentFirefox = hostName == "kikir";
        upstream = inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.opencode-browse;
        patched = upstream.overrideAttrs (
          old:
          {
            patches =
              (old.patches or [ ])
              ++ [
                ../packages/patches/browse-macos-hide-after-handoff.patch
                ../packages/patches/browse-hyprland-handoff.patch
              ]
              ++ lib.optional agentFirefox ../packages/patches/browse-agent-firefox.patch;
          }
          // lib.optionalAttrs agentFirefox {
            postPatch = (old.postPatch or "") + ''
              cp ${../packages/browse-firefox.rs} rust/crates/browse-relay/src/managed_firefox.rs
            '';
          }
        );
        browse =
          if agentFirefox then
            pkgs.writeShellScriptBin "browse" ''
              if [[ ''${1-} == chrome ]]; then
                shift
                exec ${lib.getExe patched} "$@"
              fi
              # Browse prefers paired extensions even over a connected BiDi driver. Keep the
              # CLI, MCP and SSH on one private relay outside the extension's fallback ports.
              umask 077
              export OPENCODE_BROWSER_HOME=${lib.escapeShellArg config.home.homeDirectory}/.local/share/browse-agents
              if [[ -L $OPENCODE_BROWSER_HOME ]]; then
                echo "Refusing a symlinked Browse agent home" >&2
                exit 1
              fi
              export OPENCODE_BROWSER_PORT=20018
              export OPENCODE_BROWSER_AGENT_FIREFOX=${pkgs.firefox-bin}/Applications/Firefox.app/Contents/MacOS/firefox
              export OPENCODE_BROWSER_FIREFOX_DISCOVERY=0
              unset OPENCODE_BROWSER_BIDI_URL OPENCODE_BROWSER_MACOS_HANDOFF_APP
              exec ${lib.getExe patched} "$@"
            ''
          else
            patched;
        remoteBrowseServers = builtins.listToAttrs (
          map (remoteHost: {
            name = "${remoteHost}-browse";
            value = {
              command = lib.getExe pkgs.openssh;
              args = [
                "-T"
                "-o"
                "BatchMode=yes"
                "-o"
                "ConnectTimeout=5"
                "-o"
                "ServerAliveInterval=15"
                "-o"
                "ServerAliveCountMax=2"
                "-o"
                "ClearAllForwardings=yes"
                remoteHost
                "/etc/profiles/per-user/${config.home.username}/bin/browse"
                "mcp"
              ];
              description = "Use ${remoteHost}'s default Browse browser over SSH";
              exposure = "direct";
              timeout = 900;
            };
          }) config.programs.browse.remoteHosts
        );
      in
      {
        options.programs.browse.remoteHosts = lib.mkOption {
          type = lib.types.listOf lib.types.str;
          default = [ ];
          description = "Remote hosts whose local Browse MCP servers are available over SSH.";
        };
        config = {
          assertions = [
            {
              assertion = !builtins.elem hostName config.programs.browse.remoteHosts;
              message = "programs.browse.remoteHosts must not contain the local host ${hostName}";
            }
            {
              assertion =
                builtins.length config.programs.browse.remoteHosts
                == builtins.length (lib.unique config.programs.browse.remoteHosts);
              message = "programs.browse.remoteHosts must not contain duplicate hosts";
            }
          ];
          home.packages = [ browse ];
          wayland.windowManager.hyprland.extraConfig = ''
            hl.on("hyprland.start", function()
              hl.exec_cmd("${lib.getExe config.programs.chromium.package}", {
                workspace = "special:browse silent",
                no_initial_focus = true
              })
            end)
          '';
          programs = {
            chromium = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
              enable = true;
              extensions = [ extensionId ];
            };
            google-chrome = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
              enable = true;
              package = null;
              extensions = [ extensionId ];
            };
            mcp.servers = {
              browse = {
                command = lib.getExe browse;
                args = [ "mcp" ];
                env = lib.optionalAttrs (!agentFirefox) {
                  OPENCODE_BROWSER_HYPRLAND_HANDOFF_WORKSPACE = "browse";
                };
                description =
                  if agentFirefox then
                    "Use dedicated headless Firefox on Kikir. Only on request: browse human <numeric-tab-id>"
                  else
                    "Control the browser paired with the local host, including human handoffs";
                exposure = "direct";
                timeout = 900;
              };
            }
            // remoteBrowseServers;
          };
        };
      };
  };
}
