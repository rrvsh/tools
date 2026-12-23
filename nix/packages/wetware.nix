{
  perSystem =
    { pkgs, ... }:
    let
      inherit (pkgs) lib;
      tools = [
        pkgs.zmx
        pkgs.curl
        pkgs.tailscale
      ]
      ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.hostname ];
    in
    {
      packages.wetware = pkgs.rustPlatform.buildRustPackage {
        pname = "wetware";
        version = (builtins.fromTOML (builtins.readFile ../../rs/wetware/Cargo.toml)).package.version;
        src = ../../rs;
        cargoLock.lockFile = ../../rs/Cargo.lock;
        cargoBuildFlags = [
          "-p"
          "wetware"
        ];
        cargoTestFlags = [
          "-p"
          "wetware"
        ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        postInstall = ''
          install -Dm644 wetware/extension.ts "$out/share/wetware/extension.ts"
          wrapProgram "$out/bin/wetware" \
            --prefix PATH : "${lib.makeBinPath tools}" \
            --set WETWARE_FONT "${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf" \
            --set WETWARE_EXTENSION "$out/share/wetware/extension.ts"
        '';
        meta.mainProgram = "wetware";
      };
    };
}
