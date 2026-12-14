{ config, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.quickshell =
      { pkgs, ... }:
      {
        home-manager.sharedModules = [ cfg.modules.homeManager.quickshell ];
        fonts.packages = [ cfg.packages.${pkgs.stdenv.hostPlatform.system}.cozette ];
      };
    homeManager.quickshell =
      {
        hostName,
        lib,
        pkgs,
        ...
      }:
      let
        inherit (pkgs) quickshell;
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
        typingMinutes = pkgs.writeShellApplication {
          name = "typing-minutes";
          runtimeInputs = with pkgs; [
            coreutils
            jq
          ];
          text = ''
            stats="''${XDG_DATA_HOME:-$HOME/.local/share}/keybr-tui/stats.json"
            if [[ ! -r "$stats" ]]; then
              echo 0
              exit 0
            fi
            jq --raw-output --arg today "$(date +%F)" \
              'if .today_date == $today then ((.today_seconds_practiced // 0) / 60 | floor) else 0 end' \
              "$stats"
          '';
        };
        shellConfig = pkgs.runCommand "nemesis-shell-config" { } ''
          cp -r ${../../quickshell/nemesis-shell} "$out"
          chmod -R u+w "$out"
          substituteInPlace "$out/BarHost.qml" \
            --replace-fail "@firefox@" "${lib.getExe pkgs.firefox}" \
            --replace-fail "@monitorPreset@" "${lib.getExe monitorPreset}" \
            --replace-fail "@mpc@" "${lib.getExe pkgs.mpc}" \
            --replace-fail "@rebootToWindows@" "/run/current-system/sw/bin/reboot-to-windows" \
            --replace-fail "@typingMinutes@" "${lib.getExe typingMinutes}"
        '';
      in
      {
        programs.quickshell = {
          enable = true;
          package = quickshell;
          configs.nemesis-shell = shellConfig;
          activeConfig = "nemesis-shell";
          systemd = {
            enable = true;
            target = "hyprland-session.target";
          };
        };
        xdg.desktopEntries."org.quickshell" = {
          name = "Nemesis Shell";
          exec = "${lib.getExe quickshell} --config nemesis-shell";
          noDisplay = true;
        };
        systemd.user.services.quickshell = {
          Unit = {
            PartOf = [ "hyprland-session.target" ];
            StartLimitIntervalSec = 300;
            StartLimitBurst = 5;
            X-Restart-Triggers = [ shellConfig ];
          };
          Service = {
            Environment = [
              # systemd user services do not reliably inherit the machine hostname.
              "HOSTNAME=${hostName}"
              "QS_DISABLE_CRASH_HANDLER=1"
              "QS_DISABLE_FILE_WATCHER=1"
              "QS_NO_RELOAD_POPUP=1"
            ];
            RestartSec = 5;
            TimeoutStopSec = 10;
          };
        };
      };
  };
}
