{ config, primaryUsers, ... }:
let
  cfg = config.flake;
in
{
  config.flake.machines.hosts.darwin.alpha = {
    hostPlatform = "aarch64-darwin";
    primaryUser = primaryUsers.rafiq;
    profiles = [
      "graphical"
      "development"
    ];
    modules = [
      cfg.modules.darwin.user-primary
      cfg.modules.darwin.rosetta-builder
      cfg.modules.darwin.slskd
      cfg.modules.darwin.musicgrabber
      cfg.modules.darwin.alpha-firefox
      {
        nix.gc = {
          automatic = true;
          interval = {
            Hour = 4;
            Minute = 0;
          };
          options = "--delete-older-than 14d";
        };
        homebrew = {
          casks = [ "rekordbox" ];
          # Reject drift without uninstalling apps or touching the DJ library.
          onActivation.cleanup = "check";
        };
        system.defaults.screensaver = {
          askForPassword = true;
          askForPasswordDelay = 0;
        };
        home-manager.sharedModules = [
          ({ lib, ... }: {
            # Change only Spotlight's binding, not the other symbolic shortcuts.
            home.activation.alphaDesktop = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
              run /usr/bin/defaults -currentHost write com.apple.screensaver idleTime -int 600
              run /usr/bin/defaults write com.apple.symbolichotkeys AppleSymbolicHotKeys -dict-add 60 \
                '<dict><key>enabled</key><true/><key>value</key><dict>
                  <key>parameters</key><array><integer>32</integer><integer>49</integer><integer>1048576</integer></array>
                  <key>type</key><string>standard</string></dict></dict>'
            '';
          })
        ];
      }
      cfg.modules.darwin.virtualization-host
      {
        programs.ssh.extraConfig = ''
          Host juno
            HostName 127.0.0.1
            Port 2223
            HostKeyAlias juno
          Host *
        '';
        home-manager.sharedModules = [
          {
            home.sessionVariables.ZMX_PICKER_HOSTS = "juno,kikir,nemesis";
            # Run once in the primary user's GUI session, never as a system daemon.
            launchd.agents.juno = {
              enable = true;
              config = {
                LimitLoadToSessionType = "Aqua";
                RunAtLoad = true;
                ProgramArguments = [
                  "/bin/bash"
                  "${../../scripts/start-juno.sh}"
                ];
              };
            };
          }
        ];
      }
    ];
  };
}
