{ projectRoot, ... }:
{
  perSystem =
    { pkgs, ... }:
    {
      # Every Linux launcher must use this package because the shared config
      # contains actions that stock Ghostty rejects.
      packages = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
        ghostty-patched = pkgs.ghostty.overrideAttrs (old: {
          patches = (old.patches or [ ]) ++ [
            (projectRoot + /nix/packages/ghostty/compact-tab-bar.patch)
            (projectRoot + /nix/packages/ghostty/scroll-keybindings.patch)
          ];
        });
      };
    };
}
