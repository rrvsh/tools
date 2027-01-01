# Pi voice pilot

Only the physical Nemesis host imports `nix/modules/pi-voice.nix`. Home Manager adds the Pi extension and the `pi-voice` user service. The user service starts at boot without a desktop login. Tailscale Serve proxies HTTPS port 8455 to the private user socket `$XDG_RUNTIME_DIR/pi-voice-relay/http.sock`. No public listener or Funnel is needed.

## Wetware on Perseus

Open https://nemesis.tail26e972.ts.net:8452 on Perseus, choose a live Nemesis thread and tap the phone. On first use, follow the link to https://nemesis.tail26e972.ts.net:8455/setup and enter the project key there, not in chat. Return to the thread, tap the phone and grant microphone access. Live audio is billed. Use the on-screen unmute button; remote commands cannot reopen a muted browser microphone. Keep the page in front; browser calls cannot guarantee background audio. A new call is bound to that thread and runtime, independent of the Android app's saved target.

Only the configured Tailscale addresses for Perseus and Nemesis may use the browser endpoints. Recheck the device addresses if either is re-enrolled. Code running on the Nemesis Wetware origin, including installed modules, is trusted to make calls. Key setup uses a separate origin with no read-back or replacement API. The key is saved locally, mode 0600, not encrypted. If it must be replaced, use the private terminal command below. Reload Pi in sessions that predate browser calling.

## Standalone Android app and terminal setup

Run `nix develop -c python3 apps/pi-voice/pair.py --remember` once in a private terminal. This saves the OpenAI project key as a local owner-only file (`~/.local/state/pi-voice/openai`, not encrypted). Remove it to forget the saved key. Without `--remember`, a temporary key overrides it until the user runtime directory is removed. The Android pairing code persists in `$XDG_STATE_HOME/pi-voice/pair` (default `~/.local/state/pi-voice/pair`). Provisioning reuses it. Use `--migrate` to preserve a pilot pairing without displaying it, or `--rotate` to invalidate a code deliberately. Enter the code only once under Android Settings. The phone saves it in private app storage until forgotten, replaced, or app data is cleared. Pi retains transcripts as session messages.

In Wetware, open a running Nemesis session with at least one saved message, then choose **Settings → Use for calls**. Call from the paired Android app. The selection applies to future calls. A voice change requested through Pi stays in the same thread. Android’s manual Apply starts a new call, so it uses the latest selection. The peer tries to resume the selected saved thread at boot. Stopping it makes calls unavailable until you resume it or select another. Only an absent selection uses the legacy `tools-voice` session.

Each eligible Pi owns its own `pi.sock` and `agent.sock` under `$XDG_RUNTIME_DIR/pi-voice/<session-id>`. Reload pre-upgrade sessions to load the extension. After a crash, check that no session owns either socket before removing stale sockets.

## Active call controls

Typed call-control requests require the Pi terminal, not the Wetware text box. The [Pi control tool](../../pi/extensions/pi-voice/README.md) can check status, mute, unmute, end a call or request a voice change. Switching voices reconnects and preserves mute. Bring the app to the foreground for voice changes and unmute. Pairing, initiating a call and installing updates still require the phone.

Before activating the managed service, stop any temporary pilot relay using the same port. The managed relay owns `control.sock` in `$XDG_RUNTIME_DIR/pi-voice-relay`; systemd cleans this directory separately on restart.

## Build and offline checks

Nix bundles `live.js` with pinned `ws` and runs the transport and socket-ownership tests. For a manual pilot, with Node 22.24+, esbuild on PATH and `ws@8.23.4` installed locally in `pi/extensions/pi-voice/node_modules`, run from the repository root:

```sh
(
  cd pi/extensions/pi-voice
  esbuild live.js --bundle --platform=node --format=cjs --outfile=live.cjs \
    --alias:ws=./node_modules/ws/lib/websocket.js \
    --define:process.env.WS_NO_BUFFER_UTIL=true --define:process.env.WS_NO_UTF_8_VALIDATE=true
  node --experimental-strip-types --test live.test.cjs index.test.mjs control.test.cjs
)
node --test apps/pi-voice/tests/*.test.mjs apps/pi-voice/relay/*.test.mjs apps/pi-voice/android/test/voice.test.cjs
apps/pi-voice/android/build.sh --compile-only
```

Android requires JDK 17, Android SDK 36 and build tools 36.0.0. For a signed pilot build, pass an existing keystore path outside the checkout instead of `--compile-only`; the signer prompts for its password. Do not commit generated bundles, dependencies, signing material or build output.
