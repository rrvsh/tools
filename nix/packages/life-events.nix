{
  inputs,
  projectRoot,
  self,
  ...
}:
{
  perSystem =
    {
      pkgs,
      system,
      ...
    }:
    let
      # Keep Android's unfree licence acceptance local to the SDK used by this application.
      androidPkgs = import inputs.nixpkgs {
        inherit system;
        config = {
          allowUnfree = true;
          android_sdk.accept_license = true;
        };
      };
      androidSdk =
        (androidPkgs.androidenv.composeAndroidPackages {
          buildToolsVersions = [ "36.0.0" ];
          includeEmulator = false;
          includeNDK = false;
          includeSystemImages = false;
          platformVersions = [ "36" ];
        }).androidsdk;
      sourceRevision = self.dirtyRev or (self.rev or "unknown");
      sourceVersionCode = self.lastModified - 1577836800;
      lifeEventsAndroid = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
        pname = "life-events-android";
        version = "0.1.0";
        src = projectRoot + /apps/life-events/android;
        nativeBuildInputs = [
          androidSdk
          pkgs.gradle_9
          pkgs.jdk17
        ];
        ANDROID_HOME = "${androidSdk}/libexec/android-sdk";
        JAVA_HOME = pkgs.jdk17.home;
        LIFE_EVENTS_VERSION_CODE = toString sourceVersionCode;
        LIFE_EVENTS_VERSION_NAME = "${finalAttrs.version}+${sourceRevision}";
        # Gradle's downloaded AAPT2 is a generic dynamically linked binary that cannot run on NixOS.
        GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${androidSdk}/libexec/android-sdk/build-tools/36.0.0/aapt2";
        preConfigure = ''
          export ANDROID_USER_HOME="$TMPDIR/.android"
          mkdir -p "$ANDROID_USER_HOME"
        '';
        gradleBuildTask = "lintRelease assembleRelease";
        gradleUpdateTask = finalAttrs.gradleBuildTask;
        mitmCache = pkgs.gradle.fetchDeps {
          pkg = finalAttrs.finalPackage;
          inherit (finalAttrs) pname;
          attrPath = null;
          data = ./life-events-gradle-deps.json;
        };
        installPhase = ''
          runHook preInstall
          install -Dm444 app/build/outputs/apk/release/app-release-unsigned.apk \
            $out/share/life-events/life-events-unsigned.apk
          runHook postInstall
        '';
        passthru.updateScript = finalAttrs.mitmCache.updateScript;
      });
    in
    {
      packages = {
        life-events-android = lifeEventsAndroid;
        life-events-android-publisher = pkgs.writeShellApplication {
          name = "life-events-android-publisher";
          runtimeInputs = [
            pkgs.jdk17
            pkgs.python3
          ];
          text = ''
            exec python ${projectRoot}/apps/life-events/publisher.py \
              --aapt2 ${androidSdk}/libexec/android-sdk/build-tools/36.0.0/aapt2 \
              --zipalign ${androidSdk}/libexec/android-sdk/build-tools/36.0.0/zipalign \
              --apksigner ${androidSdk}/libexec/android-sdk/build-tools/36.0.0/apksigner \
              "$@"
          '';
        };
        life-events-server = pkgs.writeShellApplication {
          name = "life-events-server";
          runtimeInputs = [ pkgs.python3 ];
          text = ''
            exec python ${projectRoot}/apps/life-events/server/server.py
          '';
        };
      };

      devShells.life-events = pkgs.mkShell {
        packages = [
          androidSdk
          pkgs.android-tools
          pkgs.gradle_9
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
