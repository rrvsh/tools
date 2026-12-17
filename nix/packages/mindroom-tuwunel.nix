{
  perSystem =
    { pkgs, system, ... }:
    {
      # The fork's live event transport is not in stock Tuwunel.
      packages = pkgs.lib.optionalAttrs (system == "x86_64-linux") {
        mindroom-tuwunel = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
          pname = "mindroom-tuwunel";
          version = "2.1.0-mindroom.16";
          src = pkgs.fetchurl {
            url = "https://github.com/mindroom-ai/mindroom-tuwunel/releases/download/v${finalAttrs.version}/tuwunel-v${finalAttrs.version}-linux-x86_64.tar.gz";
            hash = "sha256-MhQz26kcew0Qb0odlUJ3GmsvBNVp7gXU+6btFy5/F+w=";
          };
          sourceRoot = ".";
          nativeBuildInputs = [ pkgs.autoPatchelfHook ];
          buildInputs = [
            pkgs.liburing
            pkgs.stdenv.cc.cc.lib
          ];
          installPhase = ''
            runHook preInstall
            install -Dm755 "$(find . -type f -name tuwunel)" "$out/bin/tuwunel"
            runHook postInstall
          '';
          meta.mainProgram = "tuwunel";
        });
      };
    };
}
