{
  inputs,
  config,
  lib,
  ...
}:
let
  cfg = config.flake;
  browserMimeTypes = [
    "application/atom+xml"
    "application/json"
    "application/ld+json"
    "application/pdf"
    "application/rss+xml"
    "application/vnd.mozilla.xul+xml"
    "application/xhtml+xml"
    "application/xml"
    "audio/flac"
    "audio/mpeg"
    "audio/ogg"
    "audio/wav"
    "audio/webm"
    "image/avif"
    "image/gif"
    "image/jpeg"
    "image/png"
    "image/svg+xml"
    "image/webp"
    "text/html"
    "text/xml"
    "video/mp4"
    "video/ogg"
    "video/webm"
    "video/x-matroska"
    "x-scheme-handler/about"
    "x-scheme-handler/ftp"
    "x-scheme-handler/http"
    "x-scheme-handler/https"
    "x-scheme-handler/webcal"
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
  config.flake.allowedUnfreePackages = [ "firefox-bin" ];
  config.flake.modules = {
    darwin.firefox = {
      nixpkgs.overlays = [ inputs.nixpkgs-firefox-darwin.overlay ];
      home-manager.sharedModules = [ cfg.modules.homeManager.firefox ];
    };
    nixos.firefox = {
      home-manager.sharedModules = [ cfg.modules.homeManager.firefox ];
    };
    homeManager.firefox =
      { pkgs, hostName, ... }:
      {
        # Alpha uses the native cask instead of a second Spotlight trampoline.
        home.packages = lib.lists.optional (
          pkgs.stdenv.hostPlatform.isDarwin && hostName != "alpha"
        ) pkgs.firefox-bin;
        programs.firefox = {
          enable = true;
          package = if pkgs.stdenv.hostPlatform.isDarwin then null else pkgs.firefox;
          policies.Preferences = {
            # Let Gesturefy suppress the context menu after a right-drag gesture.
            "dom.event.contextmenu.enabled" = {
              Value = true;
              Status = "locked";
            };
            "ui.context_menus.after_mouseup" = {
              Value = true;
              Status = "locked";
            };
            # Apply PDF colors without managing or locking individual Firefox profiles.
            "pdfjs.forcePageColors" = {
              Value = true;
              Status = "default";
            };
            "pdfjs.pageColorsBackground" = {
              Value = "#1b1b1b";
              Status = "default";
            };
            "pdfjs.pageColorsForeground" = {
              Value = "#d8d8d8";
              Status = "default";
            };
          };
        };
        xdg = lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          mimeApps = {
            enable = true;
            defaultApplications = defaultsFor "firefox.desktop" browserMimeTypes;
          };
        };
      };
  };
}
