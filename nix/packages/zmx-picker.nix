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
      };
    };
}
