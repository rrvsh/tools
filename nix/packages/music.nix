{ projectRoot, ... }:
{
  perSystem =
    { pkgs, lib, ... }:
    let
      plugins =
        with pkgs.gst_all_1;
        [
          # The CLI output lacks the core elements needed for playback.
          gstreamer.out
          gst-plugins-base
          gst-plugins-good
          gst-libav
        ]
        ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.pipewire;
      music = pkgs.rustPlatform.buildRustPackage {
        pname = "music";
        version = "0.1.0";
        src = projectRoot + /rs;
        cargoLock.lockFile = projectRoot + /rs/Cargo.lock;
        cargoBuildFlags = [ "-p music" ];
        cargoTestFlags = [ "-p music" ];
        nativeBuildInputs = [
          pkgs.pkg-config
          pkgs.makeWrapper
        ];
        buildInputs = [ pkgs.gst_all_1.gstreamer ];
        postFixup = ''
          wrapProgram "$out/bin/music" --set GST_PLUGIN_SYSTEM_PATH_1_0 "${lib.makeSearchPath "lib/gstreamer-1.0" plugins}"
        '';
        meta.mainProgram = "music";
      };
    in
    {
      packages = {
        inherit music;
        # Exercise Enter without replacing the installed Yazi keymap or starting a service.
        yazi-music = pkgs.writeShellApplication {
          name = "yazi-music";
          runtimeInputs = [
            music
            pkgs.file
            pkgs.yazi
          ];
          text = ''
            export YAZI_CONFIG_HOME=${projectRoot + /yazi/music}
            exec yazi "$@"
          '';
        };
      };
    };
}
