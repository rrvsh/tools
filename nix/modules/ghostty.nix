{ config, lib, ... }:
let
  cfg = config.flake;
  ghosttyActions = {
    split-right = "new_split:right";
    focus-split-left = "goto_split:left";
    focus-split-down = "goto_split:down";
    focus-split-up = "goto_split:up";
    focus-split-right = "goto_split:right";
  };
  editorMimeTypes = [
    "application/toml"
    "application/x-shellscript"
    "application/x-yaml"
    "text/markdown"
    "text/plain"
    "text/x-c"
    "text/x-c++"
    "text/x-go"
    "text/x-java"
    "text/x-lua"
    "text/x-markdown"
    "text/x-nix"
    "text/x-python"
    "text/x-rust"
    "text/x-shellscript"
  ];
  defaultsFor =
    desktop: mimeTypes:
    builtins.listToAttrs (
      map (name: {
        inherit name;
        value = [ desktop ];
      }) mimeTypes
    );
in
{
  config.flake.modules = {
    darwin.ghostty = {
      home-manager.sharedModules = [ cfg.modules.homeManager.ghostty ];
      homebrew.casks = [ "ghostty" ];
    };
    nixos.ghostty =
      { pkgs, ... }:
      {
        home-manager.sharedModules = [ cfg.modules.homeManager.ghostty ];
        fonts.packages = with cfg.packages.${pkgs.stdenv.hostPlatform.system}; [
          cozette
          sergamon
        ];
      };
    homeManager.ghostty =
      { config, pkgs, ... }:
      let
        ghosttyPackage = pkgs.ghostty.overrideAttrs (old: {
          patches = (old.patches or [ ]) ++ [ ../packages/ghostty/scroll-keybindings.patch ];
        });
        runtimeFontConfig = "${config.home.homeDirectory}/.local/state/ghostty/font.conf";
        fontListCommand = ''fc-list : family | tr ',' '\n' | awk '{$1=$1; if (NF) print}' | sort -fu'';
        ghosttyFont = pkgs.writeShellApplication {
          name = "ghostty-font";
          runtimeInputs = with pkgs; [
            coreutils
            fontconfig
            gawk
            systemd
          ];
          text = ''
            available_fonts() {
              ${fontListCommand}
            }

            if [ "$#" -eq 0 ]; then
              if [ -f "${runtimeFontConfig}" ]; then
                awk -F ' = ' '/^font-family = / { print "Current override: " $2; exit }' "${runtimeFontConfig}"
              else
                echo "Current override: none (using declarative default)"
              fi
              echo
              echo "Available fonts:"
              available_fonts
              exit 0
            fi

            requested="$*"
            font="$(available_fonts | awk -v requested="$requested" 'tolower($0) == tolower(requested) { print; exit }')"
            if [ -z "$font" ]; then
              echo "ghostty-font: font is not installed: $requested" >&2
              echo "Run ghostty-font without arguments to list installed fonts." >&2
              exit 1
            fi

            install -d -m 700 "$(dirname "${runtimeFontConfig}")"
            temporary="$(mktemp "${runtimeFontConfig}.XXXXXX")"
            trap 'rm -f "$temporary"' EXIT
            # Ghostty accumulates repeated font-family entries as fallbacks.
            # Reset the list before setting the runtime-selected primary font.
            {
              printf 'font-family =\nfont-family = %s\nwindow-title-font-family = %s\n' "$font" "$font"
              if [ "$font" = Cozette3x ]; then
                # Keep scaled glyphs without scaling the underline into them.
                printf 'adjust-underline-position = 5\nadjust-underline-thickness = 0\n'
              else
                printf 'adjust-underline-position = 0\nadjust-underline-thickness = 0\n'
              fi
            } > "$temporary"
            chmod 600 "$temporary"
            mv "$temporary" "${runtimeFontConfig}"
            trap - EXIT

            if busctl --user call \
              com.mitchellh.ghostty \
              /com/mitchellh/ghostty \
              org.gtk.Actions \
              Activate \
              'sava{sv}' \
              reload-config \
              0 \
              0 >/dev/null 2>&1
            then
              echo "Ghostty font: $font"
            else
              echo "Ghostty font saved as $font; it will apply when Ghostty next starts."
            fi
          '';
        };
        ghosttyFontPicker = pkgs.writeShellApplication {
          name = "ghostty-font-picker";
          runtimeInputs = with pkgs; [
            coreutils
            fontconfig
            gawk
            ghosttyFont
            wofi
          ];
          text = ''
            selection="$(${fontListCommand} | wofi \
              --dmenu \
              --prompt "Ghostty font" \
              --insensitive \
              --no-custom-entry \
              --cache-file /dev/null \
              --lines 12 \
              --width 420)" || exit 0
            [ -n "$selection" ] || exit 0
            exec ghostty-font "$selection"
          '';
        };
        linuxStyle = pkgs.writeText "ghostty-linux.css" ''
          tabbar,
          tabbar .box,
          tabbar tabbox,
          tabbar tabbox > tabboxchild,
          tabbar tab,
          tabbar button {
            border-radius: 0;
            box-shadow: none;
          }

          tabbar .box {
            padding: 0;
            border-bottom: 1px solid #4f4f4f;
          }

          tabbar tabbox {
            min-height: 28px;
            padding: 0;
          }

          tabbar tab {
            min-height: 24px;
            padding: 2px 8px;
            background: transparent;
            border-right: 1px solid #4f4f4f;
          }

          tabbar tab:hover {
            background: #181818;
          }

          tabbar tab:selected {
            background: #181818;
            box-shadow: inset 0 -2px #ffa560;
          }

          tabbar tab indicator {
            border-radius: 0;
            background: #ffa560;
          }

          tabbar button.image-button {
            min-width: 24px;
            min-height: 24px;
            padding: 0;
          }

          tabbar .start-action,
          tabbar .end-action {
            padding: 0;
          }
        '';
      in
      {
        home.packages = lib.optionals pkgs.stdenv.hostPlatform.isLinux [
          ghosttyFont
          ghosttyFontPicker
        ];
        programs.ghostty = {
          enable = true;
          package = if pkgs.stdenv.hostPlatform.isDarwin then null else ghosttyPackage;
          settings = {
            font-size = lib.mkDefault 16;
            "shell-integration-features" = "ssh-env,ssh-terminfo";
            keybind =
              lib.optionals pkgs.stdenv.hostPlatform.isLinux [
                "ctrl+shift+j=scroll_page_lines_accelerated:1;0=1,2=2,4=3,6=5,10=8,16=12,24=16"
                "ctrl+shift+k=scroll_page_lines_accelerated:-1;0=1,2=2,4=3,6=5,10=8,16=12,24=16"
              ]
              ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [
                "ctrl+shift+j=scroll_page_lines:1"
                "ctrl+shift+k=scroll_page_lines:-1"
              ]
              ++ [
                "ctrl+shift+d=scroll_page_fractional:0.5"
                "ctrl+shift+u=scroll_page_fractional:-0.5"
              ]
              ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
                "super+c=copy_to_clipboard"
                "super+v=paste_from_clipboard"
                "super+t=new_tab"
                "super+w=close_tab:this"
                "super+left=csi:H"
                "super+right=csi:F"
              ]
              ++ lib.mapAttrsToList (
                action: binding:
                "${
                  lib.concatStringsSep "+" (binding.modifiers ++ [ (lib.toLower binding.key) ])
                }=${ghosttyActions.${action}}"
              ) cfg.graphicalKeybinds.applications.ghostty;
          }
          // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            config-file = "?${runtimeFontConfig}";
            theme = "Builtin Pastel Dark";
            font-family = "Cozette3x";
            font-synthetic-style = false;
            # Cozette3x needs a thin underline below its scaled pixel grid.
            adjust-underline-position = 5;
            adjust-underline-thickness = 0;
            window-padding-x = 8;
            window-padding-y = 8;
            window-theme = "ghostty";
            window-title-font-family = "Cozette3x";
            window-titlebar-background = "#000000";
            window-titlebar-foreground = "#bbbbbb";
            gtk-wide-tabs = false;
            gtk-toolbar-style = "raised-border";
            gtk-custom-css = toString linuxStyle;
          }
          // lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
            "macos-auto-secure-input" = false;
          };
        };
        xdg = lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          # Make text/code MIME handlers open files in Ghostty with the user's
          # runtime $EDITOR. A naive desktop Exec line that directly embeds
          # `ghostty -e sh -lc 'exec "$EDITOR" "$@"' ... %F` is fragile:
          # desktop-file validation requires `$` escaping inside quotes, while
          # over-escaping leaves the shell seeing literal `$@`/`$EDITOR` and the
          # Ghostty subcommand exits abnormally. Use a generated wrapper script
          # instead, and keep `%F` as normal desktop-file argument expansion.
          # `editor-shim` is the required argv[0] placeholder for `sh -c`; file
          # paths start after it so they are preserved in `$@`.
          desktopEntries = {
            editor = {
              name = "Editor";
              exec = "${pkgs.writeShellScript "open-in-editor" ''
                exec ${ghosttyPackage}/bin/ghostty -e ${pkgs.bash}/bin/sh -lc 'exec "''${EDITOR:-nvim}" "$@"' editor-shim "$@"
              ''} %F";
              noDisplay = true;
              mimeType = editorMimeTypes;
            };
            ghostty-font-picker = {
              name = "Ghostty Font Picker";
              comment = "Change the font in running Ghostty windows";
              exec = lib.getExe ghosttyFontPicker;
              icon = "preferences-desktop-font";
              categories = [ "Utility" ];
              terminal = false;
            };
          };
          mimeApps = {
            enable = true;
            defaultApplications = defaultsFor "editor.desktop" editorMimeTypes;
          };
        };
      };
  };
}
