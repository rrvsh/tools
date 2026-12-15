{
  config,
  projectRoot,
  ...
}:
let
  cfg = config.flake;
  state = "/var/lib/mindroom";
  cli = { pkgs, ... }: {
    environment.systemPackages = [
      cfg.packages.${pkgs.stdenv.hostPlatform.system}.mindroom
      pkgs.codex
    ];
  };
in
{
  flake.modules.darwin.mindroom = cli;
  flake.modules.nixos.mindroom =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    {
      imports = [ cli ];
      options.services.mindroom = {
        enable = lib.mkEnableOption "MindRoom";
        environmentFile = lib.mkOption {
          type = lib.types.nullOr lib.types.externalPath;
          default = null;
          example = "/run/secrets/mindroom.env";
          description = "Runtime environment file for provider and Matrix credentials.";
        };
      };

      config = lib.mkIf config.services.mindroom.enable {
        users.groups.mindroom = { };
        users.users.mindroom = {
          isSystemUser = true;
          group = "mindroom";
          home = state;
        };
        # The service account needs a private directory for first-run pairing before startup.
        systemd.tmpfiles.rules = [
          "d ${state} 0700 mindroom mindroom -"
          # Pairing writes the owner's Matrix ID into the file. Never overwrite that copy.
          "C ${state}/config.yaml 0600 mindroom mindroom - ${projectRoot + /assets/mindroom/config.yaml}"
        ];
        systemd.services.mindroom = {
          description = "MindRoom agent runtime";
          wantedBy = [ "multi-user.target" ];
          wants = [ "network-online.target" ];
          after = [ "network-online.target" ];
          # Don't start midway through interactive setup or before owner approval.
          unitConfig.ConditionPathExists = [
            "${state}/config.yaml"
            "${state}/ready"
          ];
          environment.HOME = state;
          serviceConfig = {
            User = "mindroom";
            Group = "mindroom";
            StateDirectory = "mindroom";
            StateDirectoryMode = "0700";
            WorkingDirectory = state;
            EnvironmentFile = lib.optional (
              config.services.mindroom.environmentFile != null
            ) config.services.mindroom.environmentFile;
            # Let systemd supervise the foreground process without opening a dashboard.
            ExecStart = "${
              lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.mindroom
            } run --no-service --config ${state}/config.yaml --storage-path ${state} --no-api";
            Restart = "on-failure";
            RestartSec = "10s";
            UMask = "0077";
            NoNewPrivileges = true;
            PrivateTmp = true;
            ProtectHome = true;
            ProtectSystem = "strict";
          };
        };
      };
    };
}
