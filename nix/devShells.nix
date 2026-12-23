{
  perSystem =
    { pkgs, self', ... }:
    let
      rustShellHook = ''
        export CARGO_HOME="$HOME/.cache/tools/cargo"
        export RUSTUP_HOME="$HOME/.cache/tools/rustup"
        mkdir -p "$CARGO_HOME" "$RUSTUP_HOME"
      '';
      qmlShellHook = ''
        export QML_IMPORT_PATH="${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.quickshell}/lib/qt-6/qml:"}${pkgs.qt6.qtdeclarative}/lib/qt-6/qml''${QML_IMPORT_PATH:+:$QML_IMPORT_PATH}"
      '';
      common = with pkgs; [ just ];
      nixTools = with pkgs; [
        deadnix
        nixfmt-tree
        statix
      ];
      rustTools = with pkgs; [
        cargo
        clippy
        rustc
        rustfmt
      ];
      luaTools = with pkgs; [
        stylua
        luajitPackages.luacheck
      ];
      ghaTools = with pkgs; [
        gh
        zizmor
      ];
      fishTools = [ pkgs.fish ];
      tsTools = [
        pkgs.git
        pkgs.nodejs_24
        pkgs.python3
      ];
      qmlTools = [
        pkgs.qt6.qtdeclarative
      ]
      ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.quickshell ];
    in
    {
      devShells = rec {
        default = ci-all;

        ci-nix = pkgs.mkShell {
          buildInputs = common ++ nixTools;
        };

        ci-rust = pkgs.mkShell {
          buildInputs = common ++ rustTools;
          shellHook = rustShellHook;
        };

        ci-lua = pkgs.mkShell {
          buildInputs = common ++ luaTools;
        };

        ci-gha = pkgs.mkShell {
          buildInputs = common ++ ghaTools;
        };

        ci-fish = pkgs.mkShell {
          buildInputs = common ++ fishTools;
        };

        ci-ts = pkgs.mkShell {
          buildInputs = common ++ tsTools;
        };

        ci-qml = pkgs.mkShell {
          buildInputs = common ++ qmlTools;
          shellHook = qmlShellHook;
        };

        ci-all = pkgs.mkShell {
          ZMX_HTMX = self'.packages.patina.htmx;
          ZMX_FONT = self'.packages.patina.font;
          buildInputs =
            common
            ++ nixTools
            ++ luaTools
            ++ ghaTools
            ++ rustTools
            ++ fishTools
            ++ tsTools
            ++ qmlTools
            ++ (with pkgs; [
              age
              jq
              bacon
              nh
              sops
              ssh-to-age
            ]);
          shellHook = rustShellHook + qmlShellHook;
        };
      };
    };
}
