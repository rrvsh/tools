{ config, projectRoot, ... }:
let
  cfg = config.flake;
in
{
  config.flake.modules = {
    nixos.pi-voice =
      {
        pkgs,
        primaryUser,
        config,
        ...
      }:
      {
        users.users.${primaryUser.name}.linger = true;
        home-manager.sharedModules = [ cfg.modules.homeManager.pi-voice ];
        # Foreground Serve owns only the phone's port, not the other private routes.
        systemd.services.pi-voice-tailnet = {
          description = "Private Pi voice endpoint for Perseus";
          wantedBy = [ "multi-user.target" ];
          after = [ "tailscaled.service" ];
          wants = [ "tailscaled.service" ];
          serviceConfig = {
            ExecStart = "${pkgs.tailscale}/bin/tailscale serve --yes --https=8455 unix:/run/user/${
              toString config.users.users.${primaryUser.name}.uid
            }/pi-voice-relay/http.sock";
            Restart = "always";
            RestartSec = 10;
          };
        };
      };
    homeManager.pi-voice =
      { pkgs, ... }:
      let
        src = projectRoot + "/pi/extensions/pi-voice";
        # Node's global WebSocket cannot set the Live sideband Authorization header.
        ws = pkgs.fetchurl {
          url = "https://registry.npmjs.org/ws/-/ws-8.23.4.tgz";
          hash = "sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==";
        };
        extension =
          pkgs.runCommand "pi-voice"
            {
              nativeBuildInputs = [
                pkgs.esbuild
                pkgs.nodejs_22
              ];
            }
            ''
              mkdir -p node_modules/ws "$out"
              tar -xzf ${ws} --strip-components=1 -C node_modules/ws
              cp ${src}/{index.ts,index.test.mjs,zmx-voice.ts,voice-tool.ts,control.cjs,control.test.cjs,mobile.cjs,live.js,live.test.cjs} .
              esbuild live.js --bundle --platform=node --format=cjs --outfile=live.cjs \
                --alias:ws=./node_modules/ws/lib/websocket.js \
                --define:process.env.WS_NO_BUFFER_UTIL=true --define:process.env.WS_NO_UTF_8_VALIDATE=true
              node --experimental-strip-types --test live.test.cjs index.test.mjs control.test.cjs
              cp index.ts zmx-voice.ts voice-tool.ts control.cjs mobile.cjs live.cjs "$out/"
              cp node_modules/ws/LICENSE "$out/ws-LICENSE"
            '';
      in
      {
        programs.pi-coding-agent.settings.extensions = [ "${extension}/index.ts" ];
        systemd.user.services.wetware-peer.Service.Environment = [ "WETWARE_VOICE=1" ];
        systemd.user.services.pi-voice = {
          Unit.Description = "Pi voice private relay";
          Service = {
            ExecStart = "${pkgs.nodejs_22}/bin/node ${projectRoot + "/apps/pi-voice/relay"}/relay.mjs";
            Environment = "PI_VOICE_SERVE=1";
            # Keep crash cleanup separate from Pi's live per-thread sockets.
            RuntimeDirectory = "pi-voice-relay";
            RuntimeDirectoryMode = "0700";
            Restart = "always";
            RestartSec = 5;
          };
          Install.WantedBy = [ "default.target" ];
        };
      };
  };
}
