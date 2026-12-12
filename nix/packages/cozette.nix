{ projectRoot, ... }:
{
  perSystem =
    { pkgs, ... }:
    let
      version = "1.30.0";
      releaseAsset =
        name: hash:
        pkgs.fetchurl {
          url = "https://github.com/the-moonwitch/Cozette/releases/download/v.${version}/${name}";
          inherit hash;
        };
      bitmapSource = releaseAsset "cozette.bdf" "sha256-jXQBZq86FAU3c6x6iEa/KIyIGKRPc6so1HJdkbA6Vjk=";
      bitmapHiDpi = releaseAsset "cozette_hidpi.otb" "sha256-c6Dt9SyqyvcxsVJwbEmsDh1lH64UeM+dPxeAQr97baQ=";
      vector = releaseAsset "CozetteVector.ttf" "sha256-LVSlhvgk8y2dLdAew7mQwqTWRF76d+IBd+/jguvlFic=";
      vectorBold = releaseAsset "CozetteVectorBold.ttf" "sha256-nxE3kTYgAdU81MCcvpH5ElwFDKeqtJ1IOTYB55srHUE=";
    in
    {
      packages.cozette = pkgs.stdenvNoCC.mkDerivation {
        pname = "cozette";
        inherit version;
        nativeBuildInputs = [
          pkgs.fontforge
          pkgs.python3
        ];
        dontUnpack = true;
        installPhase = ''
          runHook preInstall
          python ${projectRoot}/nix/packages/cozette-scale.py \
            ${bitmapSource} cozette_1x.bdf \
            --factor 1 \
            --family Cozette1x
          fontforge -lang=ff -c 'Open($1); Generate($2)' cozette_1x.bdf cozette_1x.otb
          python ${projectRoot}/nix/packages/cozette-scale.py \
            ${bitmapSource} cozette_3x.bdf \
            --factor 3 \
            --family Cozette3x
          fontforge -lang=ff -c 'Open($1); Generate($2)' cozette_3x.bdf cozette_3x.otb
          install -Dm644 cozette_1x.otb "$out/share/fonts/opentype/cozette_1x.otb"
          install -Dm644 cozette_3x.otb "$out/share/fonts/opentype/cozette_3x.otb"
          install -Dm644 ${bitmapHiDpi} "$out/share/fonts/opentype/cozette_hidpi.otb"
          install -Dm644 ${vector} "$out/share/fonts/truetype/CozetteVector.ttf"
          install -Dm644 ${vectorBold} "$out/share/fonts/truetype/CozetteVectorBold.ttf"
          runHook postInstall
        '';
        meta = {
          description = "Bitmap programming font optimized for coziness";
          homepage = "https://github.com/the-moonwitch/Cozette";
          license = pkgs.lib.licenses.mit;
          platforms = pkgs.lib.platforms.all;
        };
      };
    };
}
