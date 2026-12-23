{
  config,
  inputs,
  ...
}:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.voxtype = {
      home-manager.sharedModules = [ cfg.modules.homeManager.voxtype ];
    };
    homeManager.voxtype =
      {
        lib,
        pkgs,
        ...
      }:
      let
        voxtype = inputs.voxtype.packages.${pkgs.stdenv.hostPlatform.system}.vulkan;
      in
      {
        home.packages = [ voxtype ];
        xdg.configFile."voxtype/config.toml".text = ''
          state_file = "auto"

          [hotkey]
          enabled = false

          [audio]
          device = "default"
          sample_rate = 16000
          max_duration_secs = 60

          [whisper]
          mode = "local"
          model = "base.en"
          language = "en"
          translate = false
          on_demand_loading = false

          [output]
          mode = "type"
          fallback_to_clipboard = true
          type_delay_ms = 0
          pre_type_delay_ms = 0

          [tray]
          enabled = false
        '';
        systemd.user.services.voxtype = {
          Unit = {
            Description = "Voxtype push-to-talk voice-to-text daemon";
            Documentation = "https://github.com/peteonrails/voxtype";
            PartOf = [ "hyprland-session.target" ];
            After = [
              "hyprland-session.target"
              "pipewire.service"
              "wireplumber.service"
            ];
          };
          Service = {
            ExecStart = "${lib.getExe voxtype} daemon";
            Restart = "on-failure";
            RestartSec = 5;
          };
          Install.WantedBy = [ "hyprland-session.target" ];
        };
        wayland.windowManager.hyprland.settings.bind = [
          {
            _args = [
              "mouse:276"
              (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("voxtype record start")'')
            ];
          }
          {
            _args = [
              "mouse:276"
              (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("voxtype record stop")'')
            ];
            release = true;
          }
        ];
      };
  };
}
