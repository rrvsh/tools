{
  config.perSystem =
    {
      lib,
      pkgs,
      system,
      ...
    }:
    lib.optionalAttrs (system == "aarch64-darwin") {
      packages.juno-utm = pkgs.writeShellApplication {
        name = "juno-utm";
        runtimeInputs = [ pkgs.qemu ];
        text = ''
          exec ${pkgs.python3}/bin/python3 ${../../scripts/juno-utm.py} \
            ${pkgs.qemu}/share/qemu/edk2-arm-vars.fd "$@"
        '';
      };
    };
}
