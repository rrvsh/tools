{ projectRoot, ... }:
{
  perSystem =
    { pkgs, ... }:
    {
      packages.life-events-server = pkgs.writeShellApplication {
        name = "life-events-server";
        runtimeInputs = [ pkgs.python3 ];
        text = ''
          exec python ${projectRoot}/life-events/server/server.py
        '';
      };

      devShells.life-events =
        let
          androidSdk =
            (pkgs.androidenv.composeAndroidPackages {
              buildToolsVersions = [ "36.0.0" ];
              includeEmulator = false;
              includeNDK = false;
              includeSystemImages = false;
              platformVersions = [ "36" ];
            }).androidsdk;
        in
        pkgs.mkShell {
          packages = [
            androidSdk
            pkgs.android-tools
            pkgs.gradle
            pkgs.jdk17
            pkgs.python3
            pkgs.sops
          ];
          ANDROID_HOME = "${androidSdk}/libexec/android-sdk";
          JAVA_HOME = pkgs.jdk17.home;
          # Gradle's downloaded AAPT2 is a generic dynamically linked binary that cannot run on NixOS.
          GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${androidSdk}/libexec/android-sdk/build-tools/36.0.0/aapt2";
        };
    };
}
