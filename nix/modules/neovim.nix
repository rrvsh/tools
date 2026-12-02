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
    homeManager.neovim =
      { pkgs, ... }:
      {
        xdg.configFile."nvim/lua".source = projectRoot + /nvim;
        programs.neovim = {
          enable = true;
          defaultEditor = true;
          viAlias = true;
          vimAlias = true;
          initLua = ''require("rafiq")'';
          plugins = with pkgs.vimPlugins; [
            fff-nvim
            fidget-nvim
            gitsigns-nvim
            mini-nvim
            nvim-lspconfig
            nvim-ts-autotag
            (nvim-treesitter.withPlugins (p: [
              p.tree-sitter-html
              p.tree-sitter-css
              p.tree-sitter-javascript
              p.tree-sitter-typescript
              p.tree-sitter-json
            ]))
            plenary-nvim
            which-key-nvim
            yazi-nvim
          ];
          extraPackages = with pkgs; [
            cargo
            clippy
            lua-language-server
            nil
            oxfmt
            pyright
            ruff
            rust-analyzer
            rustc
            rustfmt
            stylua
            typescript-language-server
            unzip
            vscode-langservers-extracted
          ];
        };
      };
  };
}
