{
  perSystem =
    { pkgs, self', ... }:
    let
      inherit (pkgs) lib rustPlatform stdenv;
      htmx = pkgs.fetchurl {
        url = "https://raw.githubusercontent.com/bigskysoftware/htmx/v2.0.8/dist/htmx.min.js";
        hash = "sha256-Iig+9oy3VFkU8KiKG97cclanA9HVgMHSVSF9ClDTExM=";
      };
      font = "${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf";
      binaries =
        with pkgs;
        [
          fish
          openssh
          zmx
          tailscale
          curl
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
            ../../apps/patina-web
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
        passthru = { inherit htmx font; };
        nativeBuildInputs = [ pkgs.makeWrapper ];
        nativeCheckInputs = [
          pkgs.python3
          pkgs.nodejs_24
        ];
        postCheck = ''
          python3 -B -m unittest discover -s py -p patina_thread_test.py
          node --experimental-strip-types --test pi/extensions/zmx-{chat,move,status}.test.ts apps/patina-web/tests/*.test.cjs
        '';
        postInstall = ''
          install -Dm644 py/patina_thread.py "$out/share/patina/thread.py"
          mkdir -p "$out/share/patina/pi/extensions"
          cp pi/extensions/zmx-{chat,move,status}.ts "$out/share/patina/pi/extensions/"
          cp -R apps/patina-web "$out/share/patina/web"
          makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/zmx-thread" \
            --add-flags "$out/share/patina/thread.py" \
            --prefix PATH : "${lib.makeBinPath binaries}"
          wrapProgram "$out/bin/zmx-picker" --prefix PATH : "$out/bin:${lib.makeBinPath binaries}"
          wrapProgram "$out/bin/zmx-pickerd" \
            --prefix PATH : "$out/bin:${lib.makeBinPath binaries}" \
            ${lib.optionalString stdenv.hostPlatform.isLinux "--set ZMX_PICKER_SYSTEMD_RUN ${pkgs.systemd}/bin/systemd-run"} \
            --set ZMX_HTMX "${htmx}" \
            --set ZMX_FONT "${font}"
          ln -s zmx-pickerd "$out/bin/patina"
        '';
        meta.mainProgram = "patina";
      };
    };
}
