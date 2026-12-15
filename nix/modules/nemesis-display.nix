{
  config.flake.modules.nixos.nemesis-display =
    { lib, pkgs, ... }:
    let
      # These values were verified against Nemesis's Philips display; avoid
      # assigning meanings to its other undocumented vendor presets.
      monitorPreset = pkgs.writeShellApplication {
        name = "monitor-preset";
        runtimeInputs = with pkgs; [
          coreutils
          ddcutil
          gawk
        ];
        text = ''
          serial=AU02529009174
          bus_cache="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/monitor-preset-bus"

          discover_bus() {
            local bus
            rm -f "$bus_cache"
            bus=$(ddcutil detect --brief | awk -v serial="$serial" '
              /I2C bus:/ {
                candidate = $NF
                sub(".*/i2c-", "", candidate)
              }
              /Monitor:/ {
                if ($0 ~ ("(^|[[:space:]:])" serial "([[:space:]:]|$)")) print candidate
                candidate = ""
              }
            ') || return 1
            if [[ ! "$bus" =~ ^[0-9]+$ ]]; then
              echo "unable to find monitor $serial" >&2
              return 1
            fi
            printf '%s %s\n' "$bus" "$(date +%s)" > "$bus_cache"
            printf '%s\n' "$bus"
          }

          resolve_bus() {
            local bus="" cached_at="" now
            now=$(date +%s)
            # A different display can respond on a reused bus. Rediscover by serial before writing.
            if [[ "$1" == getvcp && -r "$bus_cache" ]] \
              && read -r bus cached_at < "$bus_cache" \
              && [[ "$bus" =~ ^[0-9]+$ && "$cached_at" =~ ^[0-9]+$ ]] \
              && [[ -e "/dev/i2c-$bus" ]] \
              && ((cached_at <= now && now - cached_at <= 30)); then
              printf '%s\n' "$bus"
              return
            fi
            discover_bus
          }

          run_ddc() {
            local bus
            bus=$(resolve_bus "$1") || return 1
            if ddcutil --bus "$bus" --maxtries 4,10,8 "$@"; then
              return
            fi

            # A hotplug can invalidate the short-lived bus cache.
            bus=$(discover_bus) || return 1
            ddcutil --bus "$bus" --maxtries 4,10,8 "$@"
          }

          preset="''${1:-get}"
          case "$preset" in
            get) value="" ;;
            standard) value=00 ;;
            game1) value=04 ;;
            game2) value=05 ;;
            *) echo "unknown monitor preset: $preset" >&2; exit 2 ;;
          esac

          if [[ -n "$value" ]]; then
            run_ddc setvcp dc "$value"
          fi

          output=$(run_ddc getvcp dc --terse)
          case "$output" in
            *"x00") current=standard ;;
            *"x04") current=game1 ;;
            *"x05") current=game2 ;;
            *) current=unknown ;;
          esac

          if [[ "$preset" != get && "$current" != "$preset" ]]; then
            echo "monitor preset verification failed: expected $preset, got $current" >&2
            exit 1
          fi
          echo "$current"
        '';
      };
    in
    {
      hardware.i2c.enable = true;
      home-manager.sharedModules = [
        {
          wayland.windowManager.hyprland.settings.monitor = [
            {
              output = "HDMI-A-1";
              mode = "3840x2160@160";
              position = "auto";
              scale = 2;
            }
            {
              output = "";
              mode = "preferred";
              position = "auto";
              scale = 2;
            }
          ];
          programs.quickshell.palette.display = {
            command = lib.getExe monitorPreset;
            presets = [
              {
                label = "standard";
                preset = "standard";
              }
              {
                label = "game 1";
                preset = "game1";
              }
              {
                label = "game 2";
                preset = "game2";
              }
            ];
          };
        }
      ];
    };
}
