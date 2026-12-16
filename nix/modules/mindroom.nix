{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    darwin.mindroom.home-manager.sharedModules = [ cfg.modules.homeManager.mindroom ];
    nixos.mindroom.home-manager.sharedModules = [ cfg.modules.homeManager.mindroom ];
    homeManager.mindroom =
      {
        hostName,
        lib,
        pkgs,
        ...
      }:
      let
        inherit (cfg.packages.${pkgs.stdenv.hostPlatform.system}) mindroom;
        # Matrix agent keys accept underscores, not hyphens (kikir-vm).
        name = lib.replaceStrings [ "-" ] [ "_" ] hostName;
        owner = [ "__MINDROOM_OWNER_USER_ID_FROM_PAIRING__" ];
        start = pkgs.writeShellScript "mindroom-start" ''
          set -eu
          cd "$HOME/.mindroom"
          # Never initiate interactive setup or start an unpaired agent at login.
          [[ -f ready && -f config.yaml && -f .env ]] || exit 0
          export PATH="$HOME/.nix-profile/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"
          exec ${lib.getExe mindroom} run --no-service --no-api --config "$PWD/config.yaml"
        '';
      in
      {
        home.packages = [
          mindroom
          pkgs.codex
        ];
        # Pairing edits config.yaml in place, so only manage a starter through Nix.
        home.file.".mindroom/starter.yaml".source = (pkgs.formats.yaml { }).generate "mindroom.yaml" {
          models.default = {
            provider = "codex";
            id = "gpt-6.3-astra";
            context_window = 258000;
          };
          administrators = owner;
          rooms.${name} = {
            display_name = hostName;
            invite_users = owner;
            admins = owner;
            join_policy = "invite";
            listed = false;
          };
          agents.${name} = {
            display_name = hostName;
            role = "Coding assistant on ${hostName}";
            rooms = [ name ];
            # Otherwise MindRoom also grants access to members of the managed room.
            access = {
              users = owner;
              current_room_members = false;
              members_of_rooms = [ ];
            };
            accept_invites = false;
            thread_mode = "thread";
            delegate_to = [ name ];
            include_default_tools = false;
            tools = [
              "shell"
              "filesystem"
              "code_mode"
            ];
          };
          defaults = {
            worker_tools = [ ];
            allow_shell_without_worker = true;
          };
        };
        systemd.user.services.mindroom = lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          Unit.Description = "MindRoom";
          Service = {
            ExecStart = start;
            Restart = "on-failure";
            RestartSec = 10;
          };
          Install.WantedBy = [ "default.target" ];
        };
        launchd.agents.mindroom = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
          enable = true;
          config = {
            ProgramArguments = [ "${start}" ];
            RunAtLoad = true;
            KeepAlive.SuccessfulExit = false;
            ThrottleInterval = 10;
          };
        };
      };
  };
}
