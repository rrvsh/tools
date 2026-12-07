{
  config,
  projectRoot,
  ...
}:
let
  cfg = config.flake;
in
{
  config.flake.modules.nixos.life-events =
    {
      config,
      pkgs,
      primaryUser,
      ...
    }:
    {
      networking.firewall.interfaces.tailscale0.allowedTCPPorts = [ 8787 ];
      sops = {
        secrets = {
          "life-events/token" = {
            owner = primaryUser.name;
            sopsFile = projectRoot + "/sops/life-events.yaml";
          };
          "life-events/keystore-password" = {
            owner = primaryUser.name;
            sopsFile = projectRoot + "/sops/life-events.yaml";
          };
          "life-events/signing-keystore" = {
            format = "binary";
            owner = primaryUser.name;
            sopsFile = projectRoot + "/sops/life-events-signing.p12";
          };
        };
        templates."life-events.env" = {
          owner = primaryUser.name;
          content = ''
            LIFE_EVENTS_TOKEN=${config.sops.placeholder."life-events/token"}
          '';
        };
      };
      home-manager.sharedModules = [
        {
          home.packages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-server ];
          systemd.user.services.life-events-android-publish = {
            Unit = {
              Description = "Sign and publish the Life Events Android application";
              Before = [ "life-events.service" ];
            };
            Service = {
              Type = "oneshot";
              RemainAfterExit = true;
              UMask = "0077";
              ExecStart = "${
                cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-android-publisher
              }/bin/life-events-android-publisher --unsigned-apk ${
                cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-android
              }/share/life-events/life-events-unsigned.apk --token ${
                config.sops.secrets."life-events/token".path
              } --keystore ${config.sops.secrets."life-events/signing-keystore".path} --keystore-password ${
                config.sops.secrets."life-events/keystore-password".path
              } --certificate e079ec8446e2c43076939e6df19147dcc9fe8615a3c489f37f30a4efbe3d5519 --output %h/.local/share/life-events/android";
            };
            Install.WantedBy = [ "default.target" ];
          };
          systemd.user.services.life-events = {
            Unit = {
              Description = "Append-only human life event store";
              After = [
                "life-events-android-publish.service"
                "network-online.target"
              ];
              Wants = [
                "life-events-android-publish.service"
                "network-online.target"
              ];
            };
            Service = {
              Environment = [
                "LIFE_EVENTS_BIND=100.98.114.23"
                "LIFE_EVENTS_DB=%h/.local/share/life-events/human-events.sqlite3"
                "LIFE_EVENTS_ANDROID_RELEASES=%h/.local/share/life-events/android"
              ];
              EnvironmentFile = config.sops.templates."life-events.env".path;
              ExecStart = "${
                cfg.packages.${pkgs.stdenv.hostPlatform.system}.life-events-server
              }/bin/life-events-server";
              Restart = "on-failure";
              RestartSec = 5;
            };
            Install.WantedBy = [ "default.target" ];
          };
        }
      ];
    };
}
