{
  perSystem =
    { pkgs, ... }:
    let
      inherit (pkgs) lib;
      markdown = pkgs.fetchurl {
        url = "https://registry.npmjs.org/markdown-it/-/markdown-it-15.2.1.tgz";
        hash = "sha256-DuHniuj9lC6tc9qMF/R/Vq3HOA3th53r4ixnI6JGhZg=";
      };
      remend = pkgs.fetchurl {
        url = "https://registry.npmjs.org/remend/-/remend-1.5.3.tgz";
        hash = "sha256-ugp8e5fX5LP5Y3rvfn9Zrd2gLgur5Kv6QYWxQUP2mTc=";
      };
      tools = [
        pkgs.zmx
        pkgs.curl
        pkgs.tailscale
      ]
      ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.hostname ];
    in
    {
      packages.wetware-peer = pkgs.rustPlatform.buildRustPackage {
        pname = "wetware-peer";
        version = (builtins.fromTOML (builtins.readFile ../../rs/wetware-peer/Cargo.toml)).package.version;
        src = ../../rs;
        cargoLock.lockFile = ../../rs/Cargo.lock;
        cargoBuildFlags = [
          "-p"
          "wetware-peer"
        ];
        cargoTestFlags = [
          "-p"
          "wetware-peer"
        ];
        nativeBuildInputs = [
          pkgs.makeWrapper
          pkgs.pkg-config
          pkgs.typescript
        ];
        buildInputs = [ pkgs.sqlite ];
        postInstall = ''
          install -Dm644 ${../../apps/wetware/ui.py} "$out/share/wetware/ui.py"
          makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/wetware-ui" \
            --add-flags "-I $out/share/wetware/ui.py"
          client=$out/share/wetware/client
          mkdir -p "$client"
          cp ${../../apps/wetware/pi/bridge.ts} "$out/share/wetware/bridge.ts"
          cd ${../../apps/wetware/client}
          tsc --target es2023 --module esnext --moduleResolution bundler --strict \
            --noUnusedLocals --noUnusedParameters --outDir "$client" *.ts
          cp index.html screen.css worker.js manifest.webmanifest "$client"
          cp ${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf "$client/font.ttf"
          tar -xOzf ${markdown} package/dist/browser/markdown-it.esm.min.mjs > "$client/markdown.js"
          tar -xOzf ${remend} package/dist/index.js > "$client/remend.js"
          tar -xOzf ${markdown} package/LICENSE > "$client/LICENSE.markdown-it"
          tar -xOzf ${remend} package/LICENSE > "$client/LICENSE.remend"
          wrapProgram "$out/bin/wetware-peer" --set WETWARE_CLIENT "$client" \
            --prefix PATH : "${lib.makeBinPath [ pkgs.zmx ]}"
        '';
        meta.mainProgram = "wetware-peer";
      };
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
          tar -xOzf ${markdown} package/dist/browser/markdown-it.esm.min.mjs > "$out/share/wetware/markdown.js"
          tar -xOzf ${remend} package/dist/index.js > "$out/share/wetware/remend.js"
          tar -xOzf ${markdown} package/LICENSE > "$out/share/wetware/LICENSE.markdown-it"
          tar -xOzf ${remend} package/LICENSE > "$out/share/wetware/LICENSE.remend"
          wrapProgram "$out/bin/wetware" \
            --set WETWARE_JS "$out/share/wetware" \
            --prefix PATH : "${lib.makeBinPath tools}" \
            --set WETWARE_FONT "${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf"
        '';
        meta.mainProgram = "wetware";
      };
    };
}
