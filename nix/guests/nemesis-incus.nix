{ config, primaryUsers, ... }:
let
  cfg = config.flake;
in
{
  config.flake.machines.guests.nixos.nemesis-incus = {
    hostPlatform = "x86_64-linux";
    primaryUser = primaryUsers.rafiq;
    profiles = [
      "graphical"
      "development"
    ];
    modules = [ cfg.modules.nixos.user-primary ];
    extraConfig =
      {
        config,
        lib,
        modulesPath,
        pkgs,
        ...
      }:
      {
        # The Incus repart image copies store files but does not register them.
        image.repart.partitions.root.contents."/nix-path-registration".source = "${
          pkgs.closureInfo { rootPaths = [ config.system.build.toplevel ]; }
        }/registration";
        systemd.services.register-pilot-store = {
          requiredBy = [ "home-manager-rafiq.service" ];
          before = [
            "home-manager-rafiq.service"
            "nix-daemon.service"
          ];
          unitConfig.ConditionPathExists = "/nix-path-registration";
          serviceConfig.Type = "oneshot";
          script = ''
            ${config.nix.package}/bin/nix-store --load-db < /nix-path-registration
            rm /nix-path-registration
          '';
        };
        systemd.services."getty@tty1".after = [ "home-manager-rafiq.service" ];
        imports = [ (modulesPath + "/virtualisation/incus-virtual-machine.nix") ];
        system.installer.channel.enable = false;
        users.users.root.initialHashedPassword = lib.mkForce "!";
        services.getty.helpLine = lib.mkForce "";
        users.users.rafiq = {
          hashedPassword = "!";
          openssh.authorizedKeys.keys = lib.mkForce [ ];
        };
        # Manage this disposable guest via incus exec, not a baked-in SSH key.
        services.openssh.enable = lib.mkForce false;
        # No peer enrollment, synced state or real credentials in the test image.
        services.tailscale.enable = lib.mkForce false;
        home-manager.sharedModules = [
          ({ lib, ... }: {
            services.syncthing.enable = lib.mkForce false;
            systemd.user.services.ssh-add.Unit.ConditionPathExists = "%h/.ssh/id_ed25519";
            programs.fish.loginShellInit = lib.mkBefore ''
              if test (tty) = /dev/tty1; and not set -q WAYLAND_DISPLAY
                exec start-hyprland
              end
            '';
          })
        ];
        services.greetd.enable = lib.mkForce false;
        services.tuigreet.enable = lib.mkForce false;
        services.getty.autologinUser = "rafiq";
      };
  };
}
