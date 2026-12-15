{ config, inputs, ... }:
let
  cfg = config.flake;
  state = "/var/lib/mindroom";
in
{
  flake.modules.nixos.mindroom =
    {
      config,
      lib,
      pkgs,
      ...
    }:
    let
      service = config.services.mindroom;
    in
    {
      options.services.mindroom = {
        enable = lib.mkEnableOption "MindRoom";
        environmentFile = lib.mkOption {
          type = lib.types.nullOr lib.types.externalPath;
          default = null;
          example = "/run/secrets/mindroom.env";
          description = "Runtime environment file for provider and Matrix credentials.";
        };
      };

      config = lib.mkIf service.enable {
        users.groups.mindroom = { };
        users.users.mindroom = {
          isSystemUser = true;
          group = "mindroom";
          home = state;
        };
        systemd.services.mindroom = {
          description = "MindRoom agent runtime";
          wantedBy = [ "multi-user.target" ];
          wants = [ "network-online.target" ];
          after = [ "network-online.target" ];
          # Without a provisioned configuration the CLI starts interactive setup.
          unitConfig.ConditionPathExists = "${state}/config.yaml";
          environment.HOME = state;
          serviceConfig = {
            User = "mindroom";
            Group = "mindroom";
            StateDirectory = "mindroom";
            StateDirectoryMode = "0700";
            WorkingDirectory = state;
            EnvironmentFile = lib.optional (service.environmentFile != null) service.environmentFile;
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

  perSystem =
    {
      pkgs,
      system,
      lib,
      ...
    }:
    lib.optionalAttrs (system == "x86_64-linux") {
      checks.mindroom-service =
        let
          evaluated = inputs.nixpkgs.lib.nixosSystem {
            inherit system;
            modules = [
              cfg.modules.nixos.mindroom
              {
                system.stateVersion = "26.05";
                services.mindroom = {
                  enable = true;
                  environmentFile = "/run/secrets/mindroom.env";
                };
              }
            ];
          };
        in
        pkgs.runCommand "mindroom-service-check" { } ''
          unit=${evaluated.config.systemd.units."mindroom.service".unit}/mindroom.service
          grep -F 'EnvironmentFile=/run/secrets/mindroom.env' "$unit"
          grep -F 'User=mindroom' "$unit"
          grep -F 'run --no-service --config ${state}/config.yaml --storage-path ${state} --no-api' "$unit"
          cp "$unit" "$out"
        '';
    };
}
