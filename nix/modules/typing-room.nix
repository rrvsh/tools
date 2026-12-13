{ config, inputs, ... }:
let
  cfg = config.flake;
  osModule = {
    home-manager.sharedModules = [ cfg.modules.homeManager.typing-room ];
  };
in
{
  config.flake.modules = {
    darwin.typing-room = osModule;
    nixos.typing-room = osModule;
    homeManager.typing-room =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        keybrTui = inputs.keybr-tui.packages.${pkgs.stdenv.hostPlatform.system}.default;
        typingRoom = pkgs.writeShellApplication {
          name = "typing-room";
          runtimeInputs = with pkgs; [
            coreutils
            gnugrep
            inetutils
            openssh
            zmx
          ];
          text = ''
            session=typing-room
            local_host="$(hostname -s)"

            if env -u ZMX_SESSION ZMX_SESSION_PREFIX= zmx list --short | grep -Fxq "$session"; then
              exec env -u ZMX_SESSION ZMX_SESSION_PREFIX= zmx attach "$session"
            fi

            IFS=, read -ra hosts <<< "''${ZMX_PICKER_HOSTS:-alpha,kikir,nemesis}"
            ssh_options=(
              -o BatchMode=yes
              -o ConnectTimeout=2
              -o ControlMaster=auto
              -o ControlPersist=60
              -o ControlPath=/tmp/typing-room-%i-%C
            )
            for host in "''${hosts[@]}"; do
              host="''${host//[[:space:]]/}"
              if [[ -z "$host" || "$host" == "$local_host" ]]; then
                continue
              fi
              if ssh "''${ssh_options[@]}" "$host" \
                'env ZMX_SESSION_PREFIX= zmx list --short' 2>/dev/null | grep -Fxq "$session"; then
                exec ssh "''${ssh_options[@]}" -t "$host" \
                  'env ZMX_SESSION_PREFIX= zmx attach typing-room'
              fi
            done

            exec env -u ZMX_SESSION ZMX_SESSION_PREFIX= zmx attach \
              --labels "picker=hidden role=typing-room" \
              "$session" \
              ${lib.getExe keybrTui}
          '';
        };
        openTypingRoom = pkgs.writeShellApplication {
          name = "open-typing-room";
          # Keybr stays alive inside ZMX, so closing this dedicated surface should detach without Ghostty's process warning.
          text =
            if pkgs.stdenv.hostPlatform.isDarwin then
              ''
                exec /usr/bin/open -na Ghostty --args \
                  --title=typing-room \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe typingRoom}
              ''
            else
              ''
                exec ${lib.getExe cfg.packages.${pkgs.stdenv.hostPlatform.system}.ghostty-patched} \
                  --title=typing-room \
                  --window-decoration=none \
                  --confirm-close-surface=false \
                  -e ${lib.getExe typingRoom}
              '';
        };
      in
      lib.mkMerge [
        {
          home.packages = [
            keybrTui
            openTypingRoom
            typingRoom
          ];
        }
        (lib.mkIf pkgs.stdenv.hostPlatform.isLinux {
          wayland.windowManager.hyprland.settings = {
            bind = lib.mkAfter [
              {
                _args = [
                  "ALT + CTRL + 4"
                  (lib.generators.mkLuaInline ''hl.dsp.exec_cmd("${lib.getExe openTypingRoom}")'')
                ];
              }
            ];
            window_rule = lib.mkAfter [
              {
                name = "typing-room";
                match = {
                  initial_class = "^com[.]mitchellh[.]ghostty$";
                  initial_title = "^typing-room$";
                };
                float = true;
                center = true;
                size = [
                  "monitor_w * 0.68"
                  "monitor_h * 0.74"
                ];
              }
            ];
          };
        })
        (lib.mkIf (pkgs.stdenv.hostPlatform.isDarwin && config.programs.aerospace.enable) {
          programs.aerospace.settings = {
            mode.main.binding.alt-ctrl-4 = "exec-and-forget ${lib.getExe openTypingRoom}";
            on-window-detected = lib.mkAfter [
              {
                "if" = {
                  app-id = "com.mitchellh.ghostty";
                  window-title-regex-substring = "^typing-room$";
                };
                run = [ "layout floating" ];
              }
            ];
          };
        })
      ];
  };
}
