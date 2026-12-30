{ config, primaryUsers, ... }:
let
  cfg = config.flake;
in
{
  config.flake.machines.hosts.nixos.nemesis = {
    hostPlatform = "x86_64-linux";
    primaryUser = primaryUsers.rafiq;
    profiles = [
      "graphical"
      "development"
    ];
    vm = {
      enable = true;
      profiles = [ "graphical" ];
    };
    modules = [
      cfg.modules.nixos.user-primary
    ];
    extraConfig =
      { pkgs, ... }:
      {
        home-manager.sharedModules = [
          {
            programs.ghostty.settings.font-size = 13;
          }
        ];
        boot = {
          consoleLogLevel = 3;
          kernelParams = [
            "quiet"
            "udev.log_level=3"
            "systemd.show_status=auto"
            "rd.systemd.show_status=auto"
            "fbcon=nodefer"
            "vt.global_cursor_default=0"
          ];
          loader = {
            timeout = 0;
            systemd-boot = {
              enable = true;
              edk2-uefi-shell.enable = true;
            };
            efi.canTouchEfiVariables = true;
          };
          kernelPackages = pkgs.linuxPackages_latest;
          plymouth = {
            enable = true;
            theme = "black";
            themePackages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.plymouth-theme-black ];
          };
        };
      };
    machineModules = [
      cfg.modules.nixos.nvidia-graphics
      cfg.modules.nixos.nemesis-display
      cfg.modules.nixos.nemesis-firmware-boot
      cfg.modules.nixos.windows-vm
      cfg.modules.nixos.xremap
      cfg.modules.nixos.steam
      cfg.modules.nixos.prismlauncher
      cfg.modules.nixos.slskd
      cfg.modules.nixos.musicgrabber
      cfg.modules.nixos.music-player
      cfg.modules.nixos.gtnh-server
      cfg.modules.nixos.gtnh-backups
      cfg.modules.nixos.life-events
      cfg.modules.nixos.pi-voice
    ];
    extraMachineConfig =
      {
        config,
        lib,
        modulesPath,
        pkgs,
        ...
      }:
      {
        imports = [ (modulesPath + "/installer/scan/not-detected.nix") ];
        home-manager.sharedModules = [
          {
            # The drain service's jq isn't on the PATH inherited by Pi's shell tools.
            programs.pi-coding-agent.extraPackages = [ pkgs.jq ];
            programs.browse.remoteHosts = [ "kikir" ];
            # ActivityWatch starts at user login, before Hyprland imports WAYLAND_DISPLAY.
            systemd.user.services.activitywatch-watcher-aw-watcher-window-wayland = {
              Install.WantedBy = lib.mkForce [ "hyprland-session.target" ];
              Unit.PartOf = [ "hyprland-session.target" ];
            };
          }
        ];
        hardware.bluetooth.enable = true;
        # Request stereo playback for the Baseus without publishing its Bluetooth address.
        services.pipewire.wireplumber.extraConfig."51-baseus-headphones" = {
          "monitor.bluez.rules" = [
            {
              matches = [ { "device.alias" = "Baseus Encok D02 Pro"; } ];
              actions.update-props."bluez5.auto-connect" = [ "a2dp_sink" ];
            }
          ];
        };
        hardware.cpu.amd.updateMicrocode = lib.mkDefault config.hardware.enableRedistributableFirmware;
        # Keep parallel Nix builds from exhausting memory while the 8 GiB Windows VM is running.
        nix.settings = {
          cores = lib.mkForce 8;
          max-jobs = lib.mkForce 8;
        };
        systemd.services.nix-daemon.serviceConfig = {
          # Reclaim build memory before the kernel starts killing the graphical session.
          MemoryHigh = "14G";
          MemoryMax = "18G";
          OOMPolicy = "continue";
        };
        zramSwap = {
          enable = true;
          memoryPercent = 50;
          priority = 100;
        };
        boot = {
          initrd.availableKernelModules = [
            "nvme"
            "xhci_pci"
            "ahci"
            "usbhid"
            "usb_storage"
            "sd_mod"
          ];
          kernelModules = [ "kvm-amd" ];
        };
        fileSystems = {
          "/" = {
            device = "/dev/disk/by-uuid/13ad8c18-69ff-4288-8dec-bc50f0f5374c";
            fsType = "ext4";
          };
          "/boot" = {
            device = "/dev/disk/by-uuid/BC86-01BB";
            fsType = "vfat";
            options = [
              "fmask=0077"
              "dmask=0077"
            ];
          };
        };
        networking.networkmanager = {
          ensureProfiles.profiles = {
            # Keep the direct profile as an explicit recovery path. The bridge
            # is the normal host connection while zagreus is available.
            wired = {
              connection = {
                id = "wired";
                type = "ethernet";
                interface-name = "enp12s0";
                uuid = "221e9127-902c-483a-bbc4-7d2403b7dce9";
                autoconnect = false;
                autoconnect-priority = 50;
              };
              ethernet.mac-address = "74:56:3C:35:AB:E5";
              ipv4.method = "auto";
              ipv6 = {
                method = "auto";
                addr-gen-mode = "stable-privacy";
              };
            };
            lan-bridge = {
              connection = {
                id = "lan-bridge";
                uuid = "90f94c60-a8ea-49c4-8867-12b7ec620f77";
                type = "bridge";
                interface-name = "br0";
                autoconnect = true;
                autoconnect-priority = 100;
              };
              bridge = {
                stp = false;
                mac-address = "74:56:3C:35:AB:E5";
              };
              ipv4.method = "auto";
              ipv6 = {
                method = "auto";
                addr-gen-mode = "stable-privacy";
              };
            };
            lan-bridge-port = {
              connection = {
                id = "lan-bridge-port";
                uuid = "19af3f2e-63f4-47ff-a4a7-91eb30648b22";
                type = "ethernet";
                interface-name = "enp12s0";
                autoconnect = true;
                controller = "br0";
                port-type = "bridge";
              };
              ethernet.mac-address = "74:56:3C:35:AB:E5";
            };
          };
          settings.main.no-auto-default = "74:56:3C:35:AB:E5";
        };
        # Samba keeps its own password database. After rebuilding, check for an
        # existing login with `sudo pdbedit -L -u rafiq`; if absent, set one
        # with `sudo smbpasswd -a rafiq` (the same login password can be used).
        # The VM ownership hook stops this service before releasing the physical
        # Windows disk to QEMU and restores it after a clean guest shutdown.
        services.samba = {
          enable = true;
          openFirewall = true;
          settings = {
            global."security" = "user";
            windows-profile = {
              path = "/mnt/windows/Users/rafiq";
              "valid users" = "rafiq";
              "guest ok" = "no";
              "read only" = "no";
            };
          };
        };
      };
  };
}
