{ projectRoot, ... }:
{
  perSystem =
    { pkgs, lib, ... }:
    let
      plugins =
        with pkgs.gst_all_1;
        [
          # The default output only contains CLI tools, not the core elements.
          gstreamer.out
          gst-plugins-base
          gst-plugins-good
          gst-libav
        ]
        ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.pipewire;
      pluginPath = lib.makeSearchPath "lib/gstreamer-1.0" plugins;
      music = pkgs.rustPlatform.buildRustPackage {
        pname = "music";
        version = "0.1.0";
        src = projectRoot + /pilots/music;
        cargoLock.lockFile = projectRoot + /pilots/music/Cargo.lock;
        nativeBuildInputs = [
          pkgs.pkg-config
          pkgs.makeWrapper
        ];
        buildInputs = [
          pkgs.mpv-unwrapped
          pkgs.gst_all_1.gstreamer
        ];
        postFixup = ''
          wrapProgram "$out/bin/music" --set GST_PLUGIN_SYSTEM_PATH_1_0 "${pluginPath}"
        '';
        meta.mainProgram = "music";
      };
    in
    {
      packages.music-pilot = music;
      packages.music-room = pkgs.writeShellApplication {
        name = "music-room";
        runtimeInputs = [
          music
          pkgs.file
          pkgs.yazi
        ];
        text = ''
          export YAZI_CONFIG_HOME=${projectRoot + /pilots/music-room}
          exec yazi "''${1:-$HOME/Music}"
        '';
      };
      devShells.music-pilot = pkgs.mkShell {
        inputsFrom = [ music ];
        packages = with pkgs; [
          cargo
          rustc
          rustfmt
          clippy
        ];
        GST_PLUGIN_SYSTEM_PATH_1_0 = pluginPath;
      };
    };
}
