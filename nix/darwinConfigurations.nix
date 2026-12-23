{
  inputs,
  config,
  toolsLib,
  ...
}:
let
  cfg = config.flake;
in
{
  options.flake.machines.hosts.darwin = toolsLib.machines.systemOptions;
  config.flake.darwinConfigurations = builtins.mapAttrs (toolsLib.machines.mkSystem {
    systemBuilder = inputs.nix-darwin.lib.darwinSystem;
    platformModules = cfg.modules.darwin;
  }) cfg.machines.hosts.darwin;
}
