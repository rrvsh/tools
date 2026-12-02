{ config, projectRoot, ... }:
let
  cfg = config.flake;
  osModule = {
    home-manager.sharedModules = [ cfg.modules.homeManager.neovim ];
  };
in
{
  config.flake.modules = {
    darwin.neovim = osModule;
    nixos.neovim = osModule;
    homeManager.neovim = {
      programs.neovim = {
        enable = true;
        defaultEditor = true;
        viAlias = true;
        vimAlias = true;
        initLua = builtins.readFile (projectRoot + /nvim/init.lua);
      };
    };
  };
}
