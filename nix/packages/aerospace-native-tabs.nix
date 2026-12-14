{
  perSystem =
    { pkgs, ... }:
    let
      version = "0.22.1-Beta";
    in
    {
      packages = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
        # Native tab support is upstream from AeroSpace 0.22, so keep the existing
        # package name while using the latest official signed release.
        aerospace-native-tabs = pkgs.aerospace.overrideAttrs {
          inherit version;
          src = pkgs.fetchzip {
            url = "https://github.com/nikitabobko/AeroSpace/releases/download/v${version}/AeroSpace-v${version}.zip";
            hash = "sha256-t41X97NUwa6KChmLSbnJz1TGHBY04s1eXlzJtFuod+U=";
          };
        };
      };
    };
}
