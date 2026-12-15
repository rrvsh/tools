{
  config.flake.modules = {
    darwin.virtualization-host = {
      homebrew.casks = [ "utm" ];
    };
    nixos.desktop-guest =
      {
        config,
        lib,
        pkgs,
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
        home-manager = {
          sharedModules = [
            {
              programs.fish.loginShellInit = lib.mkBefore ''
                if test (tty) = /dev/tty1; and not set -q WAYLAND_DISPLAY
                  exec ${config.programs.hyprland.package}/bin/start-hyprland
                end
              '';
              # ActivityWatch starts before the tty-launched compositor and is outside the minimal guest pilot.
              services.activitywatch.enable = lib.mkForce false;
              # macOS owns idle locking for the full-screen guest workflow.
              services.hypridle.enable = lib.mkForce false;
              # The pilot does not copy the host's private SSH identity into the guest.
              systemd.user.services.ssh-add = lib.mkForce { };
            }
          ];
          users.${primaryUser.name} = {
            home = {
              username = primaryUser.name;
              homeDirectory = config.users.users.${primaryUser.name}.home;
            };
            programs.git.settings = {
              user.name = primaryUser.fullName;
              user.email = primaryUser.email;
            };
          };
        };
        nix.settings.trusted-users = [ primaryUser.name ];
        # The Pi extension flakes build natively on ARM but have not added aarch64-linux to their metadata yet.
        nixpkgs.config.allowUnsupportedSystem = true;
        programs.fish.enable = true;
        services = {
          getty.autologinUser = primaryUser.name;
          greetd.enable = lib.mkForce false;
          openssh.enable = true;
          qemuGuest.enable = true;
          spice-vdagentd.enable = true;
          # The pilot does not copy the host's private decryption identity into the guest.
          tailscale.enable = lib.mkForce false;
          tuigreet.enable = lib.mkForce false;
        };
        # Keep shared profile behavior while excluding secrets that the minimal guest cannot decrypt.
        sops.secrets = lib.mkForce { };
        users.users.${primaryUser.name} = {
          isNormalUser = true;
          description = primaryUser.fullName;
          extraGroups = [ "wheel" ];
          shell = pkgs.fish;
          # macOS is the guest's lock boundary; keep password login disabled.
          hashedPassword = "!";
          openssh.authorizedKeys.keys = primaryUser.sshAuthorizedKeys;
        };
      };
  };
}
