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
            --set WETWARE_FONT "${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf" \
            --set WETWARE_EXTENSION "$out/share/wetware/extension.ts"
        '';
        meta.mainProgram = "wetware";
      };
    };
}
