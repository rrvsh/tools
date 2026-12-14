{
  config,
  inputs,
  projectRoot,
  ...
}:
let
  cfg = config.flake;
  osModule =
    { primaryUser, ... }:
    {
      sops.secrets."pi/venice-api-key" = {
        sopsFile = projectRoot + "/sops/pi.yaml";
        owner = primaryUser.name;
        mode = "0400";
      };
      home-manager.sharedModules = [
        cfg.modules.homeManager.pi-agent
        {
          home.file = {
            ".pi/agent/skills/pr-babysit/SKILL.md".source = projectRoot + "/agents/skills/pr-babysit/SKILL.md";
            ".pi/agent/skills/zmx/SKILL.md".source = projectRoot + "/agents/skills/zmx/SKILL.md";
            ".pi/agent/skills/zmx/scripts/kill-current.sh".source =
              projectRoot + "/agents/skills/zmx/scripts/kill-current.sh";
          };
        }
      ];
    };
in
{
  config.flake.modules = {
    darwin.pi-agent = osModule;
    nixos.pi-agent = osModule;
    homeManager.pi-agent =
      {
        config,
        lib,
        pkgs,
        ...
      }:
      let
        system = pkgs.stdenv.hostPlatform.system;
        extensionPackage =
          input: modulePath: name:
          input.packages.${system}.${name}
            or ((import "${input}/${modulePath}" { inherit lib; }).perSystem { inherit pkgs; })
            .packages.${name};
        marginalia = extensionPackage inputs.pi-marginalia "nix/pi-marginalia.nix" "pi-marginalia";
        slopchop = extensionPackage inputs.pi-slopchop "nix/pi-slopchop.nix" "pi-slopchop";
        sessionDrain =
          extensionPackage inputs.pi-session-drain "nix/pi-session-drain.nix"
            "pi-session-drain";
        piSessionIndex = cfg.packages.${system}.pi-session-index;
        piPackage = inputs.llm-agents.packages.${system}.pi.overrideAttrs (old: {
          # llm-agents packages Pi from its published npm tarball, so these narrow
          # local behavior patches target the shipped dist files rather than source TS.
          patches = (old.patches or [ ]) ++ [
            (projectRoot + /patches/pi-session-index.patch)
            (projectRoot + /patches/pi-status-alignment.patch)
          ];
          postPatch =
            (old.postPatch or "")
            + ''
              substituteInPlace dist/modes/interactive/components/session-selector.js \
                --replace-fail 'scope = "current";' 'scope = "all";' \
                --replace-fail '// Start loading current sessions immediately' \
                  '// Start loading the configured scope immediately' \
                --replace-fail 'void this.loadScope("current");' \
                  'void this.loadScope(this.scope);'
            ''
            + lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
              # Pi prefers its cached fd over PATH, even when NixOS cannot load it.
              substituteInPlace dist/utils/tools-manager.js \
                --replace-fail 'export function getToolPath(tool) {' \
                  'export function getToolPath(tool) {
                  if (tool === "fd") return "${lib.getExe pkgs.fd}";'
            '';
        });
        sessionDrainRun = pkgs.writeShellApplication {
          name = "pi-session-drain-run";
          runtimeInputs = [
            piPackage
            pkgs.curl
            pkgs.jq
          ];
          text = ''
            export PI_OFFLINE=1
            export PI_SKIP_VERSION_CHECK=1
            export PI_SESSION_DRAIN_MAX_SESSIONS=''${PI_SESSION_DRAIN_MAX_SESSIONS:-20}
            export PI_SESSION_DRAIN_MAX_CHUNKS_PER_SESSION=''${PI_SESSION_DRAIN_MAX_CHUNKS_PER_SESSION:-80}
            export PI_SESSION_DRAIN_SESSION_CONCURRENCY=''${PI_SESSION_DRAIN_SESSION_CONCURRENCY:-5}
            export PI_SESSION_DRAIN_CHUNK_CONCURRENCY=''${PI_SESSION_DRAIN_CHUNK_CONCURRENCY:-4}
            export PI_SESSION_DRAIN_TIMEOUT_MS=''${PI_SESSION_DRAIN_TIMEOUT_MS:-7200000}
            export PI_SESSION_DRAIN_MIN_CODEX_REMAINING_PERCENT=''${PI_SESSION_DRAIN_MIN_CODEX_REMAINING_PERCENT:-50}

            decision=skip
            decide() {
              decision="$1"
              echo "Codex usage gate: $2"
              echo "Decision: $decision"
            }

            threshold_raw="$PI_SESSION_DRAIN_MIN_CODEX_REMAINING_PERCENT"
            threshold="$(jq -nr --arg threshold "$threshold_raw" '$threshold | tonumber? // empty')"
            if [ -z "$threshold" ] || [ "$(jq -nr --argjson threshold "$threshold" '$threshold <= 0')" = true ]; then
              decide allow "disabled by threshold $threshold_raw"
            else
              auth_path="$HOME/.pi/agent/auth.json"
              auth="$(jq -cer '."openai-codex"' "$auth_path" 2>/dev/null || true)"
              if [ -z "$auth" ]; then
                decide skip "could not read Pi OpenAI Codex OAuth state"
              elif [ "$(jq -nr --argjson auth "$auth" '$auth.type == "oauth" and ($auth.access | type == "string")')" != true ]; then
                decide skip "Pi OpenAI Codex OAuth state is missing"
              elif [ "$(jq -nr --argjson auth "$auth" '$auth.expires | type == "number" and . <= (now * 1000)')" = true ]; then
                decide skip "Pi OpenAI Codex OAuth token is expired"
              else
                response_file="$(mktemp)"
                trap 'rm -f "$response_file"' EXIT
                access="$(jq -nr --argjson auth "$auth" '$auth.access')"
                status="$(curl --silent --show-error --max-time 20 --output "$response_file" --write-out '%{http_code}' \
                  --header 'accept: application/json' \
                  --header "authorization: Bearer $access" \
                  https://chatgpt.com/backend-api/wham/usage 2>/dev/null || true)"
                if [ -z "$status" ]; then
                  decide skip "usage request failed"
                elif [ "$status" != 200 ]; then
                  decide skip "usage request returned HTTP $status"
                else
                  used="$(jq -er '.rate_limit.primary_window.used_percent | numbers' "$response_file" 2>/dev/null || true)"
                  if [ -z "$used" ]; then
                    decide skip "usage response did not include primary used_percent"
                  else
                    remaining="$(jq -nr --argjson used "$used" '([0, 100 - $used] | max)')"
                    message="$used% used, $remaining% remaining, threshold $threshold%"
                    if [ "$(jq -nr --argjson remaining "$remaining" --argjson threshold "$threshold" '$remaining >= $threshold')" = true ]; then
                      decide allow "$message"
                    else
                      decide skip "$message"
                    fi
                  fi
                fi
              fi
            fi
            [ "$decision" = allow ] || exit 0

            exec pi --no-session -p '/session-drain:run'
          '';
        };
        homeDirectory = config.home.homeDirectory;
      in
      {
        home = {
          packages = [ sessionDrainRun ];
          file = {
            ".pi/agent/mcp.json".source = config.xdg.configFile."mcp/mcp.json".source;
            # Note: this does not show up in the loaded context files, but it is appended to the system prompt.
            ".pi/agent/APPEND_SYSTEM.md".source =
              config.lib.file.mkOutOfStoreSymlink "${homeDirectory}/Agents/MEMORY.md";
          };
        };
        systemd.user.services.pi-session-drain = {
          Unit.Description = "Drain Pi sessions into agent memory";
          Service = {
            Type = "oneshot";
            WorkingDirectory = homeDirectory;
            ExecStart = "${sessionDrainRun}/bin/pi-session-drain-run";
            TimeoutStartSec = "2h 15m";
          };
        };
        systemd.user.timers.pi-session-drain = {
          Unit.Description = "Run Pi session drain daily";
          Timer = {
            OnCalendar = "daily";
            OnBootSec = "30m";
            RandomizedDelaySec = "2h";
            AccuracySec = "15m";
            Persistent = false;
            Unit = "pi-session-drain.service";
          };
          Install.WantedBy = [ "timers.target" ];
        };
        programs.mcp = {
          enable = true;
          servers.linear = {
            url = "https://mcp.linear.app/mcp";
            exposure = "codemode";
          };
        };
        programs.pi-coding-agent = {
          enable = true;
          package = piPackage;
          extraPackages = [
            pkgs.nodejs_22
            piSessionIndex
          ];
          settings = {
            lastChangelogVersion = lib.getVersion config.programs.pi-coding-agent.package;
            defaultTools = [ "+codemode" ];
            tuiMode = "regular";
            # Warm eligible caches during active runs without paid refreshes while Pi is idle.
            cacheWarming = "streaming";
            packages = [
              "npm:pi-subagents@0.90.0"
              "npm:pi-web-access@0.48.0"
              "npm:pi-context-breadcrumbs@2.1.0"
              marginalia.passthru.packagePath
              slopchop.passthru.packagePath
              sessionDrain.passthru.packagePath
            ];
            extensions = [
              (projectRoot + "/pi/extensions/persisted-model.ts")
              (projectRoot + "/pi/extensions/observe-memory.ts")
              (projectRoot + "/pi/extensions/venice-provider.ts")
              (projectRoot + "/pi/extensions/hostname-context.ts")
              (projectRoot + "/pi/extensions/system-prompt-viewer.ts")
              (projectRoot + "/pi/extensions/codex-usage.ts")
              (projectRoot + "/pi/extensions/zmx-title.ts")
              (projectRoot + "/pi/extensions/zmx-status.ts")
              (projectRoot + "/pi/extensions/thread-title")
            ];
          };
          context = ''
            ## Writing rules

            Always use plain english. Never use mannered prose.
            Always make sure prose output is as simplified and readable as possible without losing meaning or resolution.

            ## Tool use

            By default, use `read`, `edit`, and `write` to read and change text files.
            Use a CLI tool only when a native tool cannot do the job.

            Use a CLI tool for cross-file search, regex edits, live output, binary content, and appending.
            Use `bash` to run commands, tests, and builds.

            Do not use `cat`, `sed`, `head`, or `tail` as a substitute for `read`.
            Do not use `sed -i` or heredoc appends as a substitute for `edit`.

            ### Web and browser tools

            Use this fallback order for a URL:

            1. Use an available service-specific MCP or CLI, such as `gh api` or the Datadog or Slack MCP.
            2. Use `web_search` or `fetch_content`.
            3. Use Browse.

            The bare `browse` server controls the browser paired with the local host. A server named
            `<hostname>-browse` controls that remote host's browser over SSH. Use the local browser by
            default. Browser downloads, recordings, uploads, cookies, and handoffs belong to the selected host.

            On macOS, always start Browse's paired Chrome without a visible window using
            `open -gj -a "Google Chrome" --args --no-startup-window`. Run it on the browser host,
            over SSH when remote. Never omit `--no-startup-window`.

            Never control graphical applications with OS-wide keyboard or pointer injection,
            including `CGEvent`, AppleScript `System Events`, `cliclick`, or `pyautogui`. It can
            target the user's active app; this has opened the macOS emoji picker. If Browse is
            unavailable or requires human authentication, stop and request a handoff. Subagents
            without Browse must report the blocker instead of bypassing Browse.

            ### Missing tools

            - If a command or binary is missing, try comma first: `, <command> [args...]`.
              - For example, use `, python3 ...` for Python.
              - If the command needs other packages on `PATH`, use `nix-shell -p <packages> --run '<command> ...'`.
            - If comma fails because multiple packages provide the command and it needs a TTY:
              - Inspect candidates with `, --print-packages <command>`.
              - Use the correct package with a full flake ref, for example: `nix shell github:NixOS/nixpkgs/nixos-unstable#<package> -c <command> ...`.
            - Do not use indirect refs such as `nixpkgs#<package>`.
            - Prefer a flake-backed project dev shell for less temporary work.

            ## Home directory map

            - `~/Agents` - agent-owned work.
              - `~/Agents/artifacts` - evidence, exports, audits, and browser artifacts.
              - `~/Agents/research` - agent-owned research.
            - `~/Archive` - inactive material and backups.
            - `~/Documents` - documents and records.
            - `~/Downloads` - downloads.
            - `~/Garden` - human-owned notes.
              - `~/Garden/logs` - daily and monthly notes.
            - `~/Git` - git repositories and code workspaces.
              - `~/Git/tools` - source of truth for all machine, Nix, and agent configuration.
            - `~/Music` - audio and music.
            - `~/Pictures` - images and screenshots.
            - `~/Videos` - videos and screen recordings.

            ## User interfaces

            When building user interfaces, adhere to the following rules:

            - Input fields must have placeholder text containing an example input.
              - Placeholder text must not contain instructions for that field.
            - Follow the web and browser fallback order above to open, inspect, and screenshot the UI.

            ## Writing code

            When writing code or editing files, adhere to the following rules:

            - Do not use single-use helpers. Only apply DRY when a value is reused.
              - DRY is used when a value should be deduplicated for ease of reference or change.
          '';
        };
      };
  };
}
