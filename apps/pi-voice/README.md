# Pi voice pilot

Only the physical Nemesis host imports `nix/modules/pi-voice.nix`. Home Manager adds the Pi extension and the `pi-voice` user service. The service listens on `127.0.0.1:18455`; the Android client expects a separately managed private HTTPS proxy on port 8455. This module does not expose the relay or start a Pi session.

Run `python3 apps/pi-voice/pair.py` in a private desktop terminal. The project key stays under `$XDG_RUNTIME_DIR/pi-voice` and needs provisioning after logout or reboot. The Android pairing code persists in `$XDG_STATE_HOME/pi-voice/pair` (default `~/.local/state/pi-voice/pair`). Provisioning reuses it. Use `--migrate` to preserve a pilot pairing without displaying it, or `--rotate` to invalidate a code deliberately. Enter the code only once under Android Settings. The phone saves it in private app storage until forgotten, replaced, or app data is cleared. Pi retains transcripts as session messages.

Only the interactive `tools-voice` ZMX session accepts calls. Its Pi extension owns `pi.sock` and `agent.sock`. Normal shutdown removes both. After a crash, check that no session owns either socket before removing stale sockets; the extension never unlinks an existing listener at startup.

## Active call controls

The [Pi control tool](../../pi/extensions/pi-voice/README.md) can check status, mute, unmute, end a call or request a voice change. Switching voices reconnects and preserves mute. Bring the app to the foreground for voice changes and unmute. Pairing, initiating a call and installing updates still require the phone.

Before activating the managed service, stop any temporary pilot relay using the same port. The relay owns `control.sock`; verify it has no listener before removing a stale socket.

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
