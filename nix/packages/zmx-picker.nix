{ projectRoot, ... }:
{
  perSystem =
    { pkgs, ... }:
    let
      pickerTools = [
        pkgs.fish
        pkgs.openssh
        pkgs.zmx
        pkgs.tailscale
      ];
      cliTools =
        pickerTools
        ++ [ pkgs.curl ]
        ++ (
          # Darwin's shell_cmds supplies both hostname and uptime.
          if pkgs.stdenv.isDarwin then
            [ pkgs.darwin.shell_cmds ]
          else
            [
              pkgs.hostname
              pkgs.procps
            ]
        );
      htmx = pkgs.fetchurl {
        url = "https://raw.githubusercontent.com/bigskysoftware/htmx/v2.0.8/dist/htmx.min.js";
        hash = "sha256-Iig+9oy3VFkU8KiKG97cclanA9HVgMHSVSF9ClDTExM=";
      };
    in
    {
      packages.zmx-picker = pkgs.rustPlatform.buildRustPackage {
        pname = "zmx-picker";
        version = "0.1.0";
        src = projectRoot + /rs;
        cargoLock.lockFile = projectRoot + /rs/Cargo.lock;
        cargoBuildFlags = [ "-p zmx-picker" ];
        cargoTestFlags = [ "-p zmx-picker" ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        nativeCheckInputs = [ pkgs.python3 ];
        postCheck = ''
          python3 -B -m unittest discover -s zmx-picker
        '';
        postInstall = ''
          makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/zmx-thread" \
            --add-flags "$out/share/zmx-picker/thread.py"
          install -Dm644 zmx-picker/thread.py "$out/share/zmx-picker/thread.py"
          wrapProgram "$out/bin/zmx-picker" \
            --prefix PATH : "$out/bin:${pkgs.lib.makeBinPath cliTools}"
          wrapProgram "$out/bin/zmx-pickerd" \
            --prefix PATH : "$out/bin:${pkgs.lib.makeBinPath pickerTools}" \
            ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "--set ZMX_PICKER_SYSTEMD_RUN ${pkgs.systemd}/bin/systemd-run"} \
            --set ZMX_HTMX "${htmx}" \
            --set ZMX_FONT "${pkgs.cozette}/share/fonts/truetype/CozetteVector.ttf"
        '';
      };
    };
}
