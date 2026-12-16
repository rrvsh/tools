{
  config.flake.modules = {
    darwin.virtualization-host = {
      homebrew.casks = [ "utm" ];
    };
    nixos.desktop-guest =
      {
        config,
        lib,
        primaryUser,
        ...
      }:
      {
        boot.loader = {
          systemd-boot.enable = true;
          efi.canTouchEfiVariables = true;
        };
        # The installer creates stable labels so the configuration is independent of VirtIO device names.
        fileSystems = {
          "/" = {
            device = "/dev/disk/by-label/nixos";
            fsType = "ext4";
          };
          "/boot" = {
            device = "/dev/disk/by-label/boot";
            fsType = "vfat";
            options = [
              "fmask=0077"
              "dmask=0077"
            ];
          };
        };
        home-manager.sharedModules = [
          {
            programs.fish.loginShellInit = lib.mkBefore ''
              if test (tty) = /dev/tty1; and not set -q WAYLAND_DISPLAY
                exec ${config.programs.hyprland.package}/bin/start-hyprland
              end
            '';
            # macOS owns idle locking for the full-screen guest workflow.
            services.hypridle.enable = lib.mkForce false;
          }
        ];
        # The Pi extension flakes build natively on ARM but have not added aarch64-linux to their metadata yet.
        nixpkgs.config.allowUnsupportedSystem = true;
        services = {
          getty.autologinUser = primaryUser.name;
          greetd.enable = lib.mkForce false;
          openssh.enable = true;
          qemuGuest.enable = true;
          spice-vdagentd.enable = true;
          tuigreet.enable = lib.mkForce false;
        };
        # Keep password login disabled; macOS owns the lock boundary.
        users.users.${primaryUser.name}.hashedPassword = "!";
      };
  };
}
