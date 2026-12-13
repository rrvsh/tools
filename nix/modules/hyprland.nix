{ inputs, config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules.nixos.hyprland =
    { config, pkgs, ... }:
    {
      home-manager.sharedModules = [ cfg.modules.homeManager.hyprland ];
      programs.hyprland = {
        enable = true;
        xwayland.enable = true;
        package = inputs.hyprland.packages.${pkgs.stdenv.hostPlatform.system}.hyprland;
        portalPackage =
          inputs.hyprland.packages.${pkgs.stdenv.hostPlatform.system}.xdg-desktop-portal-hyprland;
      };
      environment.sessionVariables.NIXOS_OZONE_WL = "1";
      xdg.portal = {
        enable = true;
        extraPortals = [ config.programs.hyprland.portalPackage ];
      };
    };
  config.flake.modules.homeManager.hyprland =
    { pkgs, ... }:
    let
      system = pkgs.stdenv.hostPlatform.system;
      hyprlandPackage = inputs.hyprland.packages.${system}.hyprland;
      dynamicCursors =
        inputs.hypr-dynamic-cursors.packages.${system}.hypr-dynamic-cursors or (pkgs.stdenvNoCC.mkDerivation
          {
            pname = "hypr-dynamic-cursors";
            version = "unstable-2026-12-09";
            src = inputs.hypr-dynamic-cursors;
            inherit (hyprlandPackage) buildInputs;
            nativeBuildInputs = hyprlandPackage.nativeBuildInputs ++ [
              hyprlandPackage
              pkgs.gcc14
            ];
            enableParallelBuilding = true;
            dontUseCmakeConfigure = true;
            dontUseMesonConfigure = true;
            dontUseNinjaBuild = true;
            dontUseNinjaInstall = true;
            installPhase = ''
              runHook preInstall
              install -Dm755 out/dynamic-cursors.so "$out/lib/libhypr-dynamic-cursors.so"
              runHook postInstall
            '';
          }
        );
    in
    {
      wayland.windowManager.hyprland = {
        enable = true;
        configType = "lua";
        package = null;
        portalPackage = null;
        plugins = [ dynamicCursors ];
        settings = {
          monitor = [
            {
              output = "HDMI-A-1";
              mode = "3840x2160@160";
              position = "auto";
              scale = 2;
            }
            {
              output = "";
              mode = "preferred";
              position = "auto";
              scale = 2;
            }
          ];
          config = {
            input.sensitivity = 1.0;
            general = {
              gaps_in = 0;
              gaps_out = 0;
              border_size = 0;
            };
            misc = {
              disable_hyprland_logo = true;
              disable_splash_rendering = true;
              background_color = "rgba(000000ff)";
            };
            plugin.dynamic_cursors = {
              mode = "tilt";
              tilt = {
                limit = 3000;
                activation = "linear";
                window = 80;
                full = 25;
              };
              shake = {
                enabled = true;
                threshold = 3.0;
                base = 3.0;
                speed = 0;
                timeout = 500;
                effects = true;
              };
            };
          };
        };
      };
    };
}
