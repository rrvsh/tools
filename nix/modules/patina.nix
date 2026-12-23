{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.patina = {
      home-manager.sharedModules = [ cfg.modules.homeManager.patina ];
    };
    nixos.patina = {
      networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 8444 ];
      home-manager.sharedModules = [ cfg.modules.homeManager.patina ];
    };
    homeManager.patina =
      {
        pkgs,
        lib,
        config,
        ...
      }:
      let
        picker = cfg.packages.${pkgs.stdenv.hostPlatform.system}.patina;
        daemon = "${picker}/bin/zmx-pickerd";
        # Only the defaults belong in the store. The daemon owns mutable overrides.
        webDefaults = {
          afterSend = "preserve";
          followAtBottom = true;
          promptOffset = 12;
          busyEnter = "steer";
        };
        schema = builtins.fromJSON (builtins.readFile ../../apps/patina-web/settings.json);
        valid =
          name: value:
          let
            field = schema.${name};
          in
          if field ? options then
            builtins.elem value field.options
          else if field ? min then
            builtins.isInt value && value >= field.min && value <= field.max
          else
            builtins.isBool value;
        defaults =
          assert lib.all (name: valid name webDefaults.${name}) (builtins.attrNames webDefaults);
          pkgs.writeText "pi-web-defaults.json" (builtins.toJSON webDefaults);
        # User services don't read the shell profile. Keep host-specific guest entries.
        hosts = config.home.sessionVariables.ZMX_PICKER_HOSTS;
      in
      {
        home = {
          packages = [ picker ];
          # Seed Patina once, leaving both the rollback copy and any existing Patina settings alone.
          activation.patinaSettings = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
            old="$HOME/.config/pi-web/settings.json"
            new="$HOME/.config/patina"
            if [[ -f "$old" && -O "$old" && ! -L "$old" && ! -L "$HOME/.config/pi-web" && ! -L "$HOME/.config" &&
                  ! -L "$new" && ! -e "$new/settings.json" && ! -L "$new/settings.json" ]] &&
               [[ "$(${pkgs.coreutils}/bin/stat -c %a:%h "$old")" == 600:1 ]]; then
              run mkdir -p -m 700 "$new"
              run ${pkgs.coreutils}/bin/cp -nPT --preserve=mode "$old" "$new/settings.json"
            fi
          '';
          sessionVariables.ZMX_PICKER_HOSTS = lib.mkDefault "alpha,kikir,nemesis";
        };
        launchd.agents.zmx-pickerd = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [
              daemon
              "--tailnet"
            ];
            EnvironmentVariables = {
              ZMX_PICKER_HOSTS = hosts;
              ZMX_WEB_DEFAULTS = toString defaults;
            };
            KeepAlive = true;
            ThrottleInterval = 10;
          };
        };
        systemd.user.services.zmx-pickerd = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit = {
            Description = "ZMX session picker and Pi web interface";
            After = [ "ssh-agent.service" ];
          };
          Service = {
            ExecStart = "${daemon} --tailnet";
            Environment = [
              "ZMX_PICKER_HOSTS=${hosts}"
              "ZMX_WEB_DEFAULTS=${defaults}"
              "SSH_AUTH_SOCK=%t/ssh-agent"
            ];
            Restart = "always";
            RestartSec = 10;
          };
          Install.WantedBy = [ "default.target" ];
        };
      };
  };
}
