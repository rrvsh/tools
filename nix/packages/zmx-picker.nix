{ projectRoot, ... }:
{
  perSystem =
    { pkgs, ... }:
    {
      packages.zmx-picker = pkgs.rustPlatform.buildRustPackage {
        pname = "zmx-picker";
        version = "0.1.0";
        src = projectRoot + /rs;
        cargoLock.lockFile = projectRoot + /rs/Cargo.lock;
        cargoBuildFlags = [ "-p zmx-picker" ];
        cargoTestFlags = [ "-p zmx-picker" ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        nativeCheckInputs = [
          pkgs.python3
        ]
        ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.hostname;
        postCheck = ''
          python3 -B -m unittest discover -s zmx-picker
        '';
        postInstall = ''
          makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/zmx-thread" \
            --add-flags "$out/share/zmx-picker/thread.py"
          install -Dm644 zmx-picker/thread.py "$out/share/zmx-picker/thread.py"
          wrapProgram "$out/bin/zmx-picker" --prefix PATH : "$out/bin"
        '';
      };
    };
}
