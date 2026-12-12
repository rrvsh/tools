{
  config.flake.modules = {
    darwin.utm = {
      homebrew.casks = [ "utm" ];
    };
    nixos.utm-guest =
      {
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
        # The pilot installer creates stable labels so the configuration is independent of VirtIO device names.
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
        networking.networkmanager.enable = true;
        programs.dconf = {
          enable = true;
          profiles.user.databases = [
            {
              settings = {
                "org/gnome/desktop/screensaver".lock-enabled = false;
                "org/gnome/desktop/session".idle-delay = lib.gvariant.mkUint32 0;
                # Start unattended pilot boots at the desktop instead of stopping at GNOME's welcome dialog.
                "org/gnome/shell".welcome-dialog-last-shown-version = pkgs.gnome-shell.version;
              };
            }
          ];
        };
        services = {
          desktopManager.gnome.enable = true;
          displayManager = {
            gdm.enable = true;
            autoLogin = {
              enable = true;
              user = primaryUser.name;
            };
            defaultSession = "gnome";
          };
          gnome.gnome-initial-setup.enable = false;
          openssh.enable = true;
          qemuGuest.enable = true;
          spice-vdagentd.enable = true;
        };
        security.sudo.wheelNeedsPassword = false;
        users.users.${primaryUser.name} = {
          isNormalUser = true;
          description = primaryUser.fullName;
          extraGroups = [ "wheel" ];
          # macOS is the pilot's lock boundary; keep password login disabled inside the guest.
          hashedPassword = "!";
          openssh.authorizedKeys.keys = primaryUser.sshAuthorizedKeys;
        };
        environment.systemPackages = with pkgs; [
          fastfetch
          git
          mesa-demos
        ];
        time.timeZone = "Asia/Singapore";
      };
  };
}
