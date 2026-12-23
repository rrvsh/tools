{
  perSystem =
    { pkgs, self', ... }:
    let
      inherit (pkgs) lib rustPlatform stdenv;
      binaries =
        with pkgs;
        [
          fish
          openssh
          zmx
        ]
        ++ (
          if stdenv.hostPlatform.isDarwin then
            [ darwin.shell_cmds ]
          else
            [
              hostname
              procps
            ]
        );
    in
    {
      packages.zmx-picker = self'.packages.patina;
      packages.patina = rustPlatform.buildRustPackage {
        pname = "patina";
        version = (builtins.fromTOML (builtins.readFile ../../rs/patina/Cargo.toml)).package.version;
        src = lib.fileset.toSource {
          root = ../../.;
          fileset = lib.fileset.unions [
            ../../rs
            ../../py/patina_thread.py
            ../../py/patina_thread_test.py
            ../../pi/extensions
          ];
        };
        cargoRoot = "rs";
        buildAndTestSubdir = "rs";
        cargoLock.lockFile = ../../rs/Cargo.lock;
        cargoBuildFlags = [
          "-p"
          "zmx-picker"
        ];
        cargoTestFlags = [
          "-p"
          "zmx-picker"
        ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        nativeCheckInputs = [
          pkgs.python3
          pkgs.nodejs_24
        ];
        postCheck = ''
          python3 -B -m unittest discover -s py -p patina_thread_test.py
          node --experimental-strip-types --test pi/extensions/zmx-{move,status}.test.ts
        '';
        postInstall = ''
          install -Dm644 py/patina_thread.py "$out/share/patina/thread.py"
          mkdir -p "$out/share/patina/pi/extensions"
          cp pi/extensions/zmx-{move,status}.ts "$out/share/patina/pi/extensions/"
          makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/zmx-thread" \
            --add-flags "$out/share/patina/thread.py" \
            --prefix PATH : "${lib.makeBinPath binaries}"
          wrapProgram "$out/bin/zmx-picker" --prefix PATH : "$out/bin:${lib.makeBinPath binaries}"
          wrapProgram "$out/bin/zmx-pickerd" --prefix PATH : "$out/bin:${lib.makeBinPath binaries}"
        '';
        meta.mainProgram = "zmx-picker";
      };
    };
}
