{
  config.flake.modules.nixos.vultr-vps =
    { modulesPath, ... }:
    {
      imports = [ (modulesPath + "/profiles/qemu-guest.nix") ];
      # Reclaim unreferenced paths without pruning rollback generations.
      nix.gc = {
        automatic = true;
        dates = "daily";
        persistent = true;
      };
      services.journald.settings.Journal.SystemMaxUse = "512M";
      boot.loader = {
        efi.efiSysMountPoint = "/boot/efi";
        grub = {
          device = "nodev";
          efiSupport = true;
          efiInstallAsRemovable = true;
        };
      };
    };
}
