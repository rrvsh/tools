{ config, inputs, ... }:
let
  inherit (config.flake.paths) root;
in
{
  perSystem =
    { pkgs, ... }:
    let
      system = pkgs.stdenv.hostPlatform.system;
    in
    {
      packages.pi = inputs.llm-agents.packages.${system}.pi.overrideAttrs (old: {
        # llm-agents packages Pi from its published npm tarball, so these narrow
        # local behavior patches target the shipped dist files rather than source TS.
        patches = (old.patches or [ ]) ++ [
          (root + /nix/packages/patches/pi-session-index.patch)
          (root + /nix/packages/patches/pi-status-alignment.patch)
        ];
        postPatch = (old.postPatch or "") + ''
          substituteInPlace dist/modes/interactive/components/session-selector.js \
            --replace-fail 'scope = "current";' 'scope = "all";' \
            --replace-fail '// Start loading current sessions immediately' \
              '// Start loading the configured scope immediately' \
            --replace-fail 'void this.loadScope("current");' \
              'void this.loadScope(this.scope);'
        '';
      });
    };
}
