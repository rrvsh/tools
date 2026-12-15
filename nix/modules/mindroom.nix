{
  config,
  inputs,
  projectRoot,
  ...
}:
let
  cfg = config.flake;
  state = "/var/lib/mindroom";
  cli =
    { pkgs, lib, ... }:
    let
      packages = cfg.packages.${pkgs.stdenv.hostPlatform.system};
    in
    {
      # Don't shadow another tool's apply_patch or require MindRoom on the ARM Linux guest.
      environment.systemPackages = lib.optionals (packages ? mindroom) [
        (pkgs.runCommand "mindroom-cli" { } ''
          mkdir -p "$out/bin"
          for program in mindroom mindroom-agent; do
            ln -s "${packages.mindroom}/bin/$program" "$out/bin/$program"
          done
        '')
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
    let
      service = config.services.mindroom;
    in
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

      config = lib.mkIf service.enable {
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
          grep -F 'ConditionPathExists=${state}/ready' "$unit"
          grep -F 'ConditionPathExists=${state}/config.yaml' "$unit"
          grep -F 'run --no-service --config ${state}/config.yaml --storage-path ${state} --no-api' "$unit"
          cp "$unit" "$out"
        '';
    };
}
