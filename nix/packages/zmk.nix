{ inputs, projectRoot, ... }:
{
  perSystem =
    { pkgs, system, ... }:
    let
      inherit (inputs.zmk-nix.legacyPackages.${system}) buildKeyboard buildSplitKeyboard;
      common = {
        src = pkgs.lib.fileset.toSource {
          root = projectRoot + /zmk;
          fileset = projectRoot + /zmk/config;
        };
        config = "config";
        board = "nice_nano_v2";
        zephyrDepsHash = "sha256-51qobaNJRJd2lI7XItHzR0KlNJfyAXSTPGJ4EYLI7v8=";
        # ZMK 0.3's nanopb generator still imports pkg_resources.
        nativeBuildInputs = [ pkgs.python3Packages.setuptools_80 ];
      };
      split = common // {
        enableZmkStudio = true;
      };
    in
    {
      packages = rec {
        zmk-urchin = buildSplitKeyboard (
          split
          // {
            name = "urchin-firmware";
            shield = "urchin_%PART% nice_view_adapter nice_view_gem";
            # Only the nice-view-gem display needs these ARM toolchain workarounds.
            extraCmakeFlags = [
              "-DCMAKE_C_FLAGS=-Wno-implicit-function-declaration"
              "-DCONFIG_NEWLIB_LIBC=y"
            ];
          }
        );
        zmk-dolphin34 = buildSplitKeyboard (
          split
          // {
            name = "dolphin34-firmware";
            shield = "cradio_%PART%";
          }
        );
        zmk-settings-reset = buildKeyboard (
          common
          // {
            name = "settings-reset";
            shield = "settings_reset";
          }
        );
        zmk-firmware = pkgs.runCommand "zmk-firmware" { } ''
          mkdir -p $out
          for half in left right; do
            cp ${zmk-urchin}/zmk_$half.uf2 $out/urchin_''${half}-nice_view_adapter-nice_view_gem-nice_nano_v2-zmk.uf2
            cp ${zmk-dolphin34}/zmk_$half.uf2 $out/dolphin34_''${half}-nice_nano_v2-zmk.uf2
          done
          cp ${zmk-settings-reset}/zmk.uf2 $out/settings_reset-nice_nano_v2-zmk.uf2
        '';
        # The site should not need the ARM toolchain or a checked-in HTML snapshot.
        zmk-keymap = pkgs.runCommand "zmk-keymap.html" { } ''
          mkdir -p py zmk/config
          cp ${projectRoot + /py/zmk_render_keymap.py} py/zmk_render_keymap.py
          cp ${projectRoot + /zmk/config/shared.keymap.dtsi} zmk/config/shared.keymap.dtsi
          cp ${projectRoot + /zmk/keysyms.json} zmk/keysyms.json
          ${pkgs.python3}/bin/python3 py/zmk_render_keymap.py
          mv zmk/keymap.html "$out"
        '';
      };
    };
}
