{
  config.flake.modules.darwin.alpha-firefox = {
    # A changing install path makes Firefox choose a new profile after upgrades.
    tools.firefox.darwinPackage = null;
    home-manager.sharedModules = [
      (
        { lib, pkgs, ... }:
        let
          # Keep the signed security release until the regular flake update catches up.
          firefox =
            if lib.versionAtLeast pkgs.firefox-bin-unwrapped.version "162.0.2" then
              pkgs.firefox-bin-unwrapped
            else
              pkgs.firefox-bin-unwrapped.override {
                generated = {
                  version = "162.0.2";
                  sources = [
                    {
                      arch = "mac";
                      locale = "en-US";
                      url = "https://archive.mozilla.org/pub/firefox/releases/162.0.2/mac/en-US/Firefox%20162.0.2.dmg";
                      sha256 = "ee89a010cdb8febbc9883fa48b690f5c301971a0ea40050920242a50bacb62e6";
                    }
                  ];
                };
              };
        in
        {
          home.activation.alphaFirefox = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
            # A headless instance at the desktop path intercepts ordinary Dock launches.
            targets=(/Applications/Firefox.app)
            runtime="$HOME/.local/share/browse/runtime.noindex/Firefox.app"
            if [[ -d "$runtime" ]]; then
              targets+=("$runtime")
            fi
            run ${lib.getExe pkgs.python3} ${../../scripts/install-firefox-darwin.py} \
              ${firefox}/Applications/Firefox.app "''${targets[@]}"

            # Replace a version-specific pin without resetting the rest of the Dock.
            dockutil=${lib.getExe pkgs.dockutil}
            pin=$("$dockutil" --list | /usr/bin/awk -F '\t' '$1 == "Firefox" && $3 == "persistentApps" {print $2}')
            if [[ "$pin" != file:///Applications/Firefox.app/ ]]; then
              if [[ -n "$pin" ]]; then
                run "$dockutil" --add /Applications/Firefox.app --replacing Firefox
              else
                run "$dockutil" --add /Applications/Firefox.app
              fi
            fi
          '';
        }
      )
    ];
  };
}
