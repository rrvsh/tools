{
  inputs,
  projectRoot,
  lib,
  ...
}:
let
  platforms = [
    "x86_64-linux"
    "aarch64-darwin"
  ];
in
{
  perSystem =
    { pkgs, system, ... }:
    lib.optionalAttrs (builtins.elem system platforms) (
      let
        inherit (inputs)
          mindroom
          pyproject-nix
          uv2nix
          pyproject-build-systems
          ;
        version = "2026.12.441";
        workspace = uv2nix.lib.workspace.loadWorkspace {
          workspaceRoot = mindroom;
        };

        bunDeps = pkgs.stdenv.mkDerivation {
          pname = "mindroom-frontend-bun-deps";
          inherit version;
          src = mindroom;

          impureEnvVars = lib.fetchers.proxyImpureEnvVars;
          nativeBuildInputs = [
            pkgs.bun
            pkgs.writableTmpDirAsHomeHook
            pkgs.zstd
          ];

          dontConfigure = true;
          buildPhase = ''
            runHook preBuild
            cd frontend
            export BUN_INSTALL_CACHE_DIR=$(mktemp -d)/bun-cache
            bun pm fetch --os='*' --cpu='*' --libc='*'
            find "$BUN_INSTALL_CACHE_DIR" -mindepth 2 -maxdepth 3 -type l -delete
            find "$BUN_INSTALL_CACHE_DIR" -mindepth 1 -maxdepth 2 -type d -empty -delete
            mkdir -p "$out"
            LC_ALL=C tar \
              --sort=name \
              --mtime="@$SOURCE_DATE_EPOCH" \
              --owner=0 --group=0 --numeric-owner \
              --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime \
              --zstd -cf "$out/bun-cache.tar.zst" \
              -C "$BUN_INSTALL_CACHE_DIR" .
            runHook postBuild
          '';

          outputHash = "sha256-0zrrQNkfdwzsZFKalhPqs09bn7y+FTqnVG/lAAVMTd0=";
          outputHashMode = "recursive";
        };

        # The GitHub source archive only contains a Git LFS pointer.
        frontendFavicon = pkgs.fetchurl {
          url = "https://media.githubusercontent.com/media/mindroom-ai/mindroom/${mindroom.rev}/frontend/public/favicon.png";
          hash = "sha256-nwuaSmFgstlkLSUwhqCPhesajjiTGmbMEpH+6a0pero=";
        };

        mindroomWheel = pkgs.stdenv.mkDerivation {
          pname = "mindroom-wheel";
          inherit version;
          src = mindroom;

          nativeBuildInputs = [
            pkgs.bun
            pkgs.nodejs
            pkgs.python314Packages.hatch-vcs
            pkgs.python314Packages.hatchling
            pkgs.writableTmpDirAsHomeHook
            pkgs.zstd
          ];

          # Call local entry points directly: Bun's script runner expects a host shell.
          patches = [ (projectRoot + /patches/mindroom-source-build.patch) ];
          postPatch = ''
            cp ${frontendFavicon} frontend/public/favicon.png
          '';
          SETUPTOOLS_SCM_PRETEND_VERSION = version;
          dontConfigure = true;
          buildPhase = ''
            runHook preBuild
            export BUN_INSTALL_CACHE_DIR=$(mktemp -d)/bun-cache
            mkdir -p "$BUN_INSTALL_CACHE_DIR"
            tar --zstd --no-same-owner \
              -xf "${bunDeps}/bun-cache.tar.zst" \
              -C "$BUN_INSTALL_CACHE_DIR"
            export BUN_INSTALL_OFFLINE=1
            export PATH="${pkgs.nodejs}/bin:$PATH"
            python -m hatchling build -t wheel -d "$out"
            runHook postBuild
          '';
          dontInstall = true;
        };

        python = pkgs.python314;
        pythonSet =
          (pkgs.callPackage pyproject-nix.build.packages {
            inherit python;
          }).overrideScope
            (
              lib.composeManyExtensions [
                pyproject-build-systems.overlays.wheel
                (workspace.mkPyprojectOverlay {
                  sourcePreference = "wheel";
                })
                (final: prev: {
                  mindroom = prev.mindroom.overrideAttrs (_old: {
                    src = "${mindroomWheel}/mindroom-${version}-py3-none-any.whl";
                    nativeBuildInputs = [ final.pyprojectWheelHook ];
                    dontStrip = true;
                  });
                })
              ]
            );

        mindroomEnv = pythonSet.mkVirtualEnv "mindroom-env" workspace.deps.default;

        mindroomPackage =
          pkgs.runCommand "mindroom-${version}"
            {
              nativeBuildInputs = [ pkgs.makeWrapper ];
              meta = {
                description = "MindRoom CLI/runtime from pinned upstream source";
                homepage = "https://github.com/mindroom-ai/mindroom";
                license = lib.licenses.asl20;
                mainProgram = "mindroom";
                inherit platforms;
              };
            }
            ''
              mkdir -p "$out/bin"
              for program in mindroom mindroom-agent apply_patch; do
                makeWrapper "${mindroomEnv}/bin/$program" "$out/bin/$program" \
                  --prefix PATH : ${
                    lib.makeBinPath (
                      [
                        pkgs.coreutils
                        pkgs.ffmpeg-headless
                      ]
                      ++ lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.bubblewrap
                    )
                  } \
                  --set MINDROOM_NO_AUTO_INSTALL_TOOLS 1 \
                  --set UV_NO_SYNC 1 \
                  --set UV_PYTHON_DOWNLOADS never
              done
            '';

      in
      {
        packages.mindroom = mindroomPackage;
        checks.mindroom =
          pkgs.runCommand "mindroom-smoke"
            {
              nativeBuildInputs = [ mindroomPackage ];
            }
            ''
              export HOME="$TMPDIR/home"
              export XDG_CACHE_HOME="$TMPDIR/cache"
              export XDG_CONFIG_HOME="$TMPDIR/config"
              export XDG_DATA_HOME="$TMPDIR/data"
              mkdir -p "$HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME"

              mindroom version > "$out"
              grep -F '${version}' "$out"
              mindroom run --help >/dev/null
              mindroom --help >/dev/null
              mindroom headless run --help >/dev/null
              mindroom connect --help >/dev/null
              mindroom config init --provider openai --path "$HOME/config.yaml"
              test -s "$HOME/config.yaml"
              # Simulate the owner substitution done by interactive Matrix pairing.
              substitute ${projectRoot + /assets/mindroom/config.yaml} "$HOME/paired.yaml" \
                --replace-fail __MINDROOM_OWNER_USER_ID_FROM_PAIRING__ '"@test:example.org"'
              mindroom config validate --path "$HOME/paired.yaml"
              mindroom config init --provider openai --print >/dev/null
            '';

      }
    );
}
