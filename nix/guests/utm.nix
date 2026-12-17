{
  config,
  primaryUsers,
  ...
}:
let
  cfg = config.flake;
  desktop = {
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
        # pi-marginalia builds on ARM Linux but its platform metadata excludes it.
        nixpkgs.config.allowUnsupportedSystem = true;
        home-manager.sharedModules = [
          ({ lib, pkgs, ... }: {
            # TTY autologin starts ActivityWatch before Hyprland imports WAYLAND_DISPLAY.
            systemd.user.services.activitywatch-watcher-aw-watcher-window-wayland = {
              Install.WantedBy = lib.mkForce [ "hyprland-session.target" ];
              Unit.PartOf = [ "hyprland-session.target" ];
            };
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
in
{
  config.flake.machines.guests.nixos = {
    clio = desktop;
    juno = desktop // {
      modules = desktop.modules ++ [
        (
          {
            config,
            lib,
            pkgs,
            ...
          }:
          {
            home-manager.sharedModules = [
              {
                # VirGL exposes GLES 3 but not the desktop GL 4.3 Ghostty needs.
                # Keep Ghostty available for its shortcuts without paying llvmpipe costs by default.
                home.sessionVariables.TERMINAL = "alacritty";
                programs.alacritty = {
                  enable = true;
                  settings = {
                    font = {
                      normal.family = "CozetteVector";
                      size = 16.0;
                    };
                    window.padding = {
                      x = 8;
                      y = 8;
                    };
                    colors = {
                      primary = {
                        background = "#000000";
                        foreground = "#bbbbbb";
                      };
                      cursor = {
                        cursor = "#ffa560";
                        text = "#ffffff";
                      };
                    };
                  };
                };
                # UTM updates the EDID, but Hyprland keeps the boot mode. Match the
                # MacBook panel below the camera housing at two pixels per point.
                wayland.windowManager.hyprland.settings.monitor = [
                  {
                    output = "Virtual-1";
                    mode = "3456x2170@120";
                    position = "auto";
                    scale = 2;
                  }
                ];
                # Hyprland doesn't run the XDG autostart entry needed for clipboard sharing.
                systemd.user.services.spice-desktop = {
                  Unit = {
                    Description = "SPICE desktop agent";
                    PartOf = [ "hyprland-session.target" ];
                    ConditionPathExists = "/dev/virtio-ports/com.redhat.spice.0";
                  };
                  Service = {
                    ExecStart = "${pkgs.spice-vdagent}/bin/spice-vdagent -x -o 0";
                    Restart = "on-failure";
                    RestartSec = 3;
                  };
                  Install.WantedBy = [ "hyprland-session.target" ];
                };
              }
            ];
            # UTM presents the root disk as a VirtIO block device before stage 2.
            boot.initrd.availableKernelModules = [
              "virtio_pci"
              "virtio_blk"
            ];
            # make-disk-image labels its EFI partition ESP, unlike Clio's manual install.
            fileSystems."/boot".device = lib.mkForce "/dev/disk/by-label/ESP";
            # Install the fallback EFI loader without depending on the builder's NVRAM.
            boot.loader.efi.canTouchEfiVariables = lib.mkForce false;
            system.build.utmImage =
              lib.overrideDerivation
                (import (pkgs.path + "/nixos/lib/make-disk-image.nix") {
                  inherit config lib pkgs;
                  baseName = "juno";
                  partitionTableType = "efi";
                  bootSize = "1G";
                  diskSize = 65536;
                  format = "qcow2-compressed";
                  copyChannel = false;
                })
                (old: {
                  # LKL's cptofs spins without writing on Alpha's ARM builder. Populate
                  # ext4 at format time instead, with root ownership inside the image.
                  preVM =
                    let
                      parts = lib.splitString "mkfs.ext4 -b 4096" old.preVM;
                    in
                    assert builtins.length parts == 2 && lib.hasInfix "cptofs -p -P 2" (builtins.elemAt parts 1);
                    builtins.head parts
                    + ''
                      ${pkgs.fakeroot}/bin/fakeroot mkfs.ext4 -d "$root" -b 4096 -F -L nixos "$diskImage" \
                        -E offset=$(sectorsToBytes "$START") "$(sectorsToKilobytes "$SECTORS")K"
                    '';
                });
          }
        )
      ];
    };
  };
}
