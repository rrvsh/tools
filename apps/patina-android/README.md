# Pi / Perseus — direct Android client

Perseus is the interface host. The APK packages the Pi Web mobile templates, CSS, reader, transcript renderer, settings and composer from [the shared web client](../patina-web). Building the desktop daemon is not required. An embedded Android WebView renders these assets under a synthetic HTTPS origin. It never loads a remote web UI. A local adapter converts peer JSON into Pi Web events. No Pi Web server, localhost listener, preferred computer or cross-host relay is required. Each enabled SSH host independently serves only its own sessions. The private signing identity remains in Android Keystore across in-place APK updates.

## Local sessions (0.4 test build)

Install over 0.3 to preserve pairing. Go to Settings → Local Pi → Sign in. Sign in with the phone's own OpenAI Codex account via the browser device flow, then return to the app. Keep the code private. Choose the plus beside perseus, name the session and send a message. The first start extracts the bundled JavaScript, which can take a few seconds. The APK is ARM64 only.

Pi 1.10.0 runs as an app-owned subprocess using digidem/nodejs-mobile 24.20.0-0. The executable and libraries live in the Android-managed native library directory. Pi uses its normal JSONL transcript format and RPC. There is no Termux, separate terminal, desktop relay or local model. Inference still needs Internet access. The initial provider is OpenAI Codex with GPT-6.3 Astra. Account availability and real device login require human verification.

One local process runs at a time. Each named chat gets a distinct transcript directory. Opening another idle chat replaces the process. Android may terminate background work; history recovery is not continuation of interrupted commands. Do not assume work survives screen-off or an app restart. Stop session terminates Pi, not necessarily every program launched by a tool.

This is a trusted-use test build. Local sessions share a private workspace and the Android app UID. Shell commands use /system/bin/sh, not a full GNU/Linux environment. No Git, Bash, package manager or shared storage permission is included. The tool process can access the app's own files, including the phone's Pi credentials. Do not run untrusted tasks. No desktop auth files are copied. Clearing app data removes local work, sign-in and the device pairing key.

## Pairing

Connect Tailscale. In Settings → SSH hosts, choose any subset of Alpha, Kikir and Nemesis. Copy the public key. The app generates a signing identity in Android Keystore. Only the public enrollment line leaves the device. The same identity is reused across in-place upgrades. Uninstalling or clearing app storage requires re-enrollment.

On each approved target, verify that the public key belongs to Perseus and allow it only under the non-root `rafiq` account with the `restrict,command="zmx-pickerd peer"` prefix intact. Never put it in the shared key list also used by root. The forced command prevents interactive SSH access but can still send prompts to powerful agents. Treat the phone as trusted and revoke the key on every host if lost. The app pins each server's Ed25519 public key. A changed host key requires verification, not automatic acceptance. Save settings to reconnect after pairing.

Discovery uses independent SSH connections and local snapshots. The selected host gets an additional watch connection. Prompts and starts use the existing send and create-named operations. Only the fixed zmx-pickerd peer command runs over SSH. Routes and drafts use a host plus runtime UUID, never the display name. Connections close in the background. Verify unconfirmed operations before manually retrying.

The mobile settings editor saves its 35 options on the phone, independently of each desktop. Markdown uses bundled markdown-it with raw HTML disabled. Remote documents cannot navigate the embedded view. External HTTPS links can open outside the app; artifact downloads, remote images, background notifications and offline transcripts are not implemented.

## Local test build

From the Tools root on Alpha:

```sh
out="$HOME/Agents/artifacts/pi-perseus"
# Requires npm on PATH and an Android NDK r28c for Darwin.
sdk=$(nix build --no-link --print-out-paths --impure --expr '
  let pkgs = import (builtins.getFlake (toString ./.)).inputs.nixpkgs {
    config = { allowUnfree = true; android_sdk.accept_license = true; };
  }; in (pkgs.androidenv.composeAndroidPackages {
    platformVersions = ["36"]; buildToolsVersions = ["36.0.0"];
    includeNDK = true; ndkVersions = ["28.2.13676358"];
  }).androidsdk')
nix develop .#life-events -c env ANDROID_NDK_HOME="$sdk/libexec/android-sdk/ndk/28.2.13676358" bash apps/patina-android/build.sh "$out"
```

The SDK shell is shared tooling, not a runtime dependency. The script checks the pinned Maven artifacts, compiles against SDK 36, signs with a dedicated local test key under `~/.android` and verifies the APK. This package is not release-signed or configured for automatic updates. `Pi-Perseus-test.apk` is the app; never distribute the instrumentation package.

The separate `tests/Smoke.java` harness runs only on a disposable emulator. It redirects all hosts in the instrumented process to emulator loopback aliases. `tests/fixture.py` speaks a synthetic peer protocol on 127.0.0.1:18873 with AsyncSSH and a disposable Ed25519 host key named `fixture_key`. When generating a new fixture key, update the corresponding public test pin in Smoke.java. Tests exercise an unavailable Alpha, rejected mismatched Nemesis pin, authenticated Kikir fixture, delivery, navigation and public key creation. No real sessions receive test prompts. The emulator tests also exercise the embedded Pi agent using a deterministic OpenAI-compatible fixture at 10.0.2.2:18874. The runner clears the disposable app session index and writes dummy credentials, so never use it on a real device or an emulator containing personal data.

The prototype uses ConnectBot's deprecated Trilead library. Replace it with a maintained SSH library before treating this as a production client. Apache 2.0 applies to Tink Android and SimpleSocks; the license is in assets alongside the other dependencies' notices.
