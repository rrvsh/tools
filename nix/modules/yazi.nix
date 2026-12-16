{ config, ... }:
let
  cfg = config.flake;
  osModule = {
    # Graphical and development profiles both need Yazi; import its settings once.
    key = "tools-yazi";
    home-manager.sharedModules = [ cfg.modules.homeManager.yazi ];
  };
in
{
  config.flake.modules = {
    darwin.yazi = osModule;
    nixos.yazi = osModule;
    homeManager.yazi =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        python = pkgs.python3.withPackages (pythonPackages: [ pythonPackages.dbus-next ]);
        shellWrapperName = "yy";
        yaziPackage = pkgs.yazi.override {
          extraPackages = [ pkgs.exiftool ];
        };
        yaziFileManager = pkgs.writeShellApplication {
          name = "yazi-file-manager";
          checkPhase = ''
            ${lib.getExe pkgs.bash} -n "$target"
            YAZI_FILE_MANAGER_MODULE=${./yazi-file-manager.py} \
              ${lib.getExe python} ${./yazi-file-manager_test.py}
          '';
          text = ''
            exec ${lib.getExe python} ${./yazi-file-manager.py} \
              --ghostty ${lib.getExe config.programs.ghostty.package} \
              --yazi ${lib.getExe config.programs.yazi.finalPackage} \
              "$@"
          '';
        };
      in
      lib.mkMerge [
        {
          home.shellAliases.t = shellWrapperName;
          programs.yazi = {
            enable = true;
            inherit shellWrapperName;
            package = yaziPackage;
          };
        }
        (lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          home.packages = [ yaziFileManager ];
          systemd.user.services.yazi-file-manager = {
            Unit.Description = "Yazi implementation of the FileManager1 interface";
            Service = {
              Type = "dbus";
              BusName = "org.freedesktop.FileManager1";
              ExecStart = "${lib.getExe yaziFileManager} service";
              Restart = "on-failure";
              RestartSec = 1;
            };
          };
          wayland.windowManager.hyprland.settings.window_rule = lib.mkAfter [
            {
              name = "nemesis-yazi-file-manager";
              match = {
                initial_class = "^com[.]mitchellh[.]ghostty$";
                initial_title = "^nemesis-yazi-file-manager$";
              };
              float = true;
              center = true;
              size = [
                "monitor_w * 0.72"
                "monitor_h * 0.78"
              ];
            }
          ];
          xdg = {
            dataFile."dbus-1/services/org.freedesktop.FileManager1.service".text = ''
              [D-BUS Service]
              Name=org.freedesktop.FileManager1
              Exec=${lib.getExe yaziFileManager} service
              SystemdService=yazi-file-manager.service
            '';
            desktopEntries.yazi-file-manager = {
              name = "Yazi File Manager";
              genericName = "File Manager";
              comment = "Browse files in Yazi inside Ghostty";
              icon = "yazi";
              exec = "${lib.getExe yaziFileManager} open %U";
              terminal = false;
              categories = [
                "System"
                "FileManager"
                "FileTools"
              ];
              mimeType = [ "inode/directory" ];
            };
            mimeApps = {
              enable = true;
              defaultApplications."inode/directory" = [ "yazi-file-manager.desktop" ];
            };
          };
        })
      ];
  };
}
