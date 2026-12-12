{
  perSystem =
    { pkgs, ... }:
    {
      packages.sergamon = pkgs.stdenvNoCC.mkDerivation {
        pname = "sergamon";
        version = "2.2.3";
        src = pkgs.fetchurl {
          url = "https://github.com/sgmonda/sergamon/releases/download/v2.2.3/Sergamon.ttf";
          hash = "sha256-Buj9BVUbrgFR552q3EDxuop/1/GyFjPf2KdVYQG2Mr8=";
        };
        dontUnpack = true;
        installPhase = ''
          runHook preInstall
          install -Dm644 "$src" "$out/share/fonts/truetype/Sergamon.ttf"
          runHook postInstall
        '';
        meta = {
          description = "Pixel-perfect monospaced font for code";
          homepage = "https://github.com/sgmonda/sergamon";
          license = pkgs.lib.licenses.ofl;
          platforms = pkgs.lib.platforms.all;
        };
      };
    };
}
