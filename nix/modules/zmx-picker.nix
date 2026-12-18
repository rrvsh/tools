{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.zmx-picker = {
      home-manager.sharedModules = [ cfg.modules.homeManager.zmx-picker ];
    };
    nixos.zmx-picker = {
      networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 8444 ];
      home-manager.sharedModules = [ cfg.modules.homeManager.zmx-picker ];
    };
    homeManager.zmx-picker =
      {
        pkgs,
        lib,
        config,
        ...
      }:
      let
        picker = cfg.packages.${pkgs.stdenv.hostPlatform.system}.zmx-picker;
        daemon = "${picker}/bin/zmx-pickerd";
        # User services don't read the shell profile. Keep host-specific guest entries.
        hosts = config.home.sessionVariables.ZMX_PICKER_HOSTS;
      in
      {
        home.packages = [ picker ];
        home.sessionVariables.ZMX_PICKER_HOSTS = lib.mkDefault "alpha,kikir,nemesis";
        launchd.agents.zmx-pickerd = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [ daemon ];
            EnvironmentVariables.ZMX_PICKER_HOSTS = hosts;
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
            ExecStart = daemon;
            Environment = [
              "ZMX_PICKER_HOSTS=${hosts}"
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
