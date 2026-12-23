{ config, projectRoot, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.profile-development = {
      imports = with cfg.modules.darwin; [
        browse
        google-drive
        passwordless-sudo
        sops-config
        syncthing
        tailscale-config
        neovim
        nix-index-comma
        pi-agent
        yazi
        patina
        wetware
      ];
      home-manager.sharedModules = [
        cfg.modules.homeManager.profile-development
        (
          { config, ... }:
          {
            launchd.agents.ssh-add = {
              enable = true;
              config = {
                ProgramArguments = [
                  "/bin/sh"
                  "-c"
                  "ssh-add ${config.home.homeDirectory}/.ssh/id_ed25519"
                ];
                RunAtLoad = true;
                KeepAlive = false;
              };
            };
          }
        )
      ];
    };
    nixos.profile-development = {
      imports = with cfg.modules.nixos; [
        browse
        google-drive
        passwordless-sudo
        sops-config
        syncthing
        tailscale-config
        neovim
        nix-index-comma
        pi-agent
        yazi
        patina
        wetware
      ];
      networking.networkmanager.enable = true;
      programs.ssh.startAgent = true;
      home-manager.sharedModules = [
        cfg.modules.homeManager.profile-development
        (
          { pkgs, config, ... }:
          {
            systemd.user.services.ssh-add = {
              Unit = {
                Description = "Add SSH key to agent on login";
                Wants = [ "ssh-agent.service" ];
                After = [ "ssh-agent.service" ];
              };
              Service = {
                Type = "oneshot";
                Environment = "SSH_AUTH_SOCK=%t/ssh-agent";
                ExecStart = "${pkgs.openssh}/bin/ssh-add ${config.home.homeDirectory}/.ssh/id_ed25519";
                RemainAfterExit = true;
              };
              Install.WantedBy = [ "default.target" ];
            };
          }
        )
      ];
    };
    homeManager.profile-development =
      {
        config,
        hostName,
        lib,
        pkgs,
        ...
      }:
      let
        syncthingDevices = {
          alpha = {
            id = "SWMTPZZ-NIU7DVO-W6D5TNN-5ET4XCC-D3CE2JF-KNABVQO-MTW37ZD-TUD4SQZ";
            addresses = [ "tcp://100.103.246.12:22000" ];
          };
          kikir = {
            id = "4ZT5BUS-XHEVH3L-C3Z4XPK-RHCAYGR-HH7GWYE-IH2BJ24-A7XX4YU-R6BYTQI";
            addresses = [ "tcp://100.109.192.110:22000" ];
          };
          nemesis = {
            id = "4WDU7B4-WFIUQXA-AQZ5ZXH-XAJ5F22-RZ6OQGO-NJVCMV3-I3BRRHW-XG4PXQM";
            addresses = [ "tcp://100.98.114.23:22000" ];
          };
          perseus = {
            id = "NCH4L5E-7QXMZ6K-DSRVSA6-62AT2LC-X4OCIPR-RWWE6ZH-XZNZF6Z-G3SI4AO";
            addresses = [ "tcp://100.73.47.28:22000" ];
          };
        };
        remoteSyncthingDevices = lib.filterAttrs (name: _: name != hostName) syncthingDevices;
        remoteComputerSyncthingDevices = lib.filterAttrs (
          name: _: name != "perseus"
        ) remoteSyncthingDevices;
        musicSyncthingDevices = lib.filter (name: name != hostName) [
          "alpha"
          "nemesis"
        ];
        # Syncthing uses decimal units; 5.4 GB keeps slightly more than 5 GiB free.
        syncthingMinDiskFree = {
          value = 5.4;
          unit = "GB";
        };
        artifactExtensions = [
          "csv"
          "html"
          "json"
          "log"
          "md"
          "svg"
          "toml"
          "txt"
          "xml"
          "yaml"
          "yml"
        ];
        memoryHosts = builtins.attrNames (removeAttrs syncthingDevices [ "perseus" ]);
        memoryWorker = pkgs.writeShellApplication {
          name = "pi-memory-sync";
          runtimeInputs = [
            pkgs.git
            pkgs.python3
            pkgs.nodejs_22
          ];
          text = ''
            exec node --experimental-strip-types ${projectRoot + "/pi/extensions"}/memory-worker.ts ${
              lib.escapeShellArgs ([ hostName ] ++ memoryHosts)
            }
          '';
        };
        agentsIgnorePatterns = [
          # Git checkouts are local. Only completed per-host bundles travel.
          "/pi-memory"
          "/pi-memory-sync/.pi-memory-*.tmp*"
          "/.session-drain/"
          "/.session-drain/**"
          "/worktrees"
          "**/.cargo-home/"
          "**/.cargo-home/**"
          "**/.venv/"
          "**/.venv/**"
          "**/node_modules/"
          "**/node_modules/**"
          "**/target/"
          "**/target/**"
          "/research/lumen/"
          "/research/lumen/**"
          "/artifacts/sessions/"
          "/artifacts/sessions/**"
          "/artifacts/tachyon-codex-static-spike*.html"
          "/artifacts/codex-device-helper*"
          "!/artifacts/"
          "!/artifacts/**/"
        ]
        ++ lib.concatMap (extension: [
          "!/artifacts/*.${extension}"
          "!/artifacts/**/*.${extension}"
        ]) artifactExtensions
        ++ [ "/artifacts/**" ];
      in
      {
        home = {
          activation.agentsStignore = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
            run rm -f ${config.home.homeDirectory}/Agents/.stignore
            run ${pkgs.coreutils}/bin/install -Dm0644 ${
              pkgs.writeText "agents-stignore" (lib.concatStringsSep "\n" agentsIgnorePatterns + "\n")
            } ${config.home.homeDirectory}/Agents/.stignore
          '';
          activation.piSessionsStignore = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
            run rm -f ${config.home.homeDirectory}/.pi/agent/sessions/.stignore
            run ${pkgs.coreutils}/bin/install -Dm0644 ${pkgs.writeText "pi-sessions-stignore" ''
              **/subagent-artifacts/.last-cleanup
              **/subagent-artifacts/.sync-conflict-*.last-cleanup
            ''} ${config.home.homeDirectory}/.pi/agent/sessions/.stignore
          '';
          packages = [
            pkgs.zmx
          ]
          ++ (with pkgs; [
            curl
            ddgr
            gh
            git-lfs
            ripgrep
          ]);
          shellAliases = {
            cd = "echo \"Please use z\"";
            gc = "git commit";
            gcam = "git commit -am";
            gcamend = "git commit -a --amend --no-edit";
            gcend = "git commit --amend --no-edit";
            gco = "git checkout";
            gd = "git diff";
            gdh = "git diff HEAD";
            gdm = "git diff $(git rev-parse --abbrev-ref origin/HEAD | cut -d'/' -f2-)";
            gds = "git diff --staged";
            grc = "git rebase --continue";
            gs = "git status";
            gu = "git push";
            gy = "git pull";
            v = "$EDITOR";
            e = "fish -c 'set -e var; set var (fzf); test -n \"$var\"; and $EDITOR $var'";
          };
        };
        services.google-drive.accounts.fileai = {
          email = "rafiq@file.ai";
          mountName = "file.ai";
        };
        systemd.user.services.pi-memory-sync =
          lib.mkIf (pkgs.stdenv.hostPlatform.isLinux && builtins.elem hostName memoryHosts)
            {
              Unit.Description = "Reconcile Pi memory bundles";
              Service = {
                ExecStart = lib.getExe memoryWorker;
                Restart = "on-failure";
                RestartSec = 10;
              };
              Install.WantedBy = [ "default.target" ];
            };
        launchd.agents.pi-memory-sync =
          lib.mkIf (pkgs.stdenv.hostPlatform.isDarwin && builtins.elem hostName memoryHosts)
            {
              enable = true;
              config = {
                ProgramArguments = [ (lib.getExe memoryWorker) ];
                RunAtLoad = true;
                KeepAlive = true;
                ThrottleInterval = 10;
              };
            };
        services.syncthing.settings = {
          devices = remoteSyncthingDevices;
          options.minHomeDiskFree = syncthingMinDiskFree;
          folders = {
            agents = {
              path = "${config.home.homeDirectory}/Agents";
              id = "agents";
              label = "Agents";
              type = "sendreceive";
              devices = builtins.attrNames remoteComputerSyncthingDevices;
              maxConflicts = 20;
              minDiskFree = syncthingMinDiskFree;
              versioning = {
                type = "staggered";
                params = {
                  cleanInterval = "3600";
                  maxAge = "2592000";
                };
              };
            };
            pi-sessions = {
              path = "${config.home.homeDirectory}/.pi/agent/sessions";
              id = "pi-sessions";
              label = "Pi sessions";
              type = "sendreceive";
              devices = builtins.attrNames remoteComputerSyncthingDevices;
              ignorePerms = true;
              maxConflicts = 20;
              minDiskFree = syncthingMinDiskFree;
              # Syncthing versioning stays disabled because each append could retain a full JSONL copy.
            };
            obsidian = {
              path = "${config.home.homeDirectory}/Garden/obsidian";
              id = "obsidian";
              label = "Obsidian";
              type = "sendreceive";
              devices = builtins.attrNames remoteSyncthingDevices;
              ignorePatterns = [
                "/.obsidian/workspace.json"
                "/.obsidian/workspace-mobile.json"
              ];
              maxConflicts = 20;
              minDiskFree = syncthingMinDiskFree;
              versioning = {
                type = "staggered";
                params = {
                  cleanInterval = "3600";
                  maxAge = "2592000";
                };
              };
            };
          }
          //
            lib.optionalAttrs
              (builtins.elem hostName [
                "alpha"
                "nemesis"
              ])
              {
                # Keep the historical and replacement DJ trees available on the two
                # machines that acquire and perform with them. Kikir is deliberately
                # excluded to avoid a third full multi-gigabyte library copy.
                music-mine = {
                  path = "${config.home.homeDirectory}/Music/Mine";
                  id = "music-mine";
                  label = "Music Mine";
                  type = "sendreceive";
                  devices = musicSyncthingDevices;
                  ignorePerms = true;
                  maxConflicts = 20;
                  minDiskFree = syncthingMinDiskFree;
                  # Media already has another complete peer copy. Syncthing versioning
                  # would retain large deleted tracks again and grow storage silently.
                };
                music-dj = {
                  path = "${config.home.homeDirectory}/Music/DJ";
                  id = "music-dj";
                  label = "Music DJ";
                  type = "sendreceive";
                  devices = musicSyncthingDevices;
                  ignorePerms = true;
                  maxConflicts = 20;
                  minDiskFree = syncthingMinDiskFree;
                  # DJ includes the shared _inbox by design, so staged acquisitions are
                  # available on Alpha before their later organiser moves them.
                };
              };
        };
        programs = {
          fish = {
            enable = true;
            interactiveShellInit = ''
              bind \cg 'commandline -r "git add ."; commandline -f execute'

              ${builtins.readFile (projectRoot + "/fish/zmx.fish")}
            '';
          };
          starship = {
            enable = true;
            settings = {
              add_newline = false;
              format = lib.strings.concatStrings [
                "$hostname$directory$git_branch$git_status$git_state"
                "$fill"
                "$nix_shell"
                "\${env_var.ZMX_SESSION}"
                "$time"
                "\n"
                "$battery$character"
              ];
              right_format = "$git_metrics";
              directory.truncation_symbol = "../";
              git_status.format = "[$all_status$ahead_behind]($style)";
              git_metrics.format = "([-$deleted]($deleted_style) )([+$added]($added_style))";
              git_branch.format = "[$symbol$branch(:$remote_branch)]($style) ";
              git_metrics.disabled = false;
              env_var.ZMX_SESSION = {
                format = "[$symbol]($style) ";
                style = "green";
                symbol = "z";
              };
              time = {
                disabled = false;
                format = "[$time]($style)";
                time_format = "%R";
              };
              shlvl.disabled = false;
              username.disabled = true;
              fill.symbol = " ";
            };
          };
          zoxide.enable = true;
          direnv.enable = true;
          direnv.nix-direnv.enable = true;
          mise.enable = true;
          fzf = {
            enable = true;
            defaultCommand = "${lib.getExe pkgs.ripgrep} --files --hidden --glob '!.git'";
            enableBashIntegration = false;
            enableFishIntegration = false;
            enableNushellIntegration = false;
            enableZshIntegration = false;
          };
          git = {
            enable = true;
            ignores = [ ".direnv/" ];
            includes = [ { path = "~/.gitconfig-override"; } ];
            signing = {
              signByDefault = true;
              key = "~/.ssh/id_ed25519.pub";
            };
            settings = {
              gpg.format = "ssh";
              push.autoSetupRemote = true;
            };
          };
        };
      };
  };
}
