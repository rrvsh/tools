# Pi / Perseus — direct Android client

Perseus is the interface host. The APK packages the Pi Web mobile templates, CSS, reader, transcript renderer, settings and composer from this checkout. An embedded Android WebView renders these assets under a synthetic HTTPS origin. It never loads a remote web UI. A local adapter converts peer JSON into Pi Web events. No Pi Web server, localhost listener, preferred computer or cross-host relay is required. Each enabled SSH host independently serves only its own sessions. The private signing identity remains in Android Keystore across in-place APK updates.

## Pairing

Connect Tailscale. In Settings → SSH hosts, choose any subset of Alpha, Kikir and Nemesis. Copy the public key. The app generates a signing identity in Android Keystore. Only the public enrollment line leaves the device. The same identity is reused across in-place upgrades. Uninstalling or clearing app storage requires re-enrollment.

On each approved target, verify that the public key belongs to Perseus and allow it only under the non-root `rafiq` account with the `restrict,command="zmx-pickerd peer"` prefix intact. Never put it in the shared key list also used by root. The forced command prevents interactive SSH access but can still send prompts to powerful agents. Treat the phone as trusted and revoke the key on every host if lost. The app pins each server's Ed25519 public key. A changed host key requires verification, not automatic acceptance. Save settings to reconnect after pairing.

Discovery uses independent SSH connections and local snapshots. The selected host gets an additional watch connection. Prompts and starts use the existing send and create-named operations. Only the fixed zmx-pickerd peer command runs over SSH. Routes and drafts use a host plus runtime UUID, never the display name. Connections close in the background. Verify unconfirmed operations before manually retrying.

The mobile settings editor saves its 35 options on the phone, independently of each desktop. Markdown uses bundled markdown-it with raw HTML disabled. Remote documents cannot navigate the embedded view. External HTTPS links can open outside the app; artifact downloads, remote images, background notifications and offline transcripts are not implemented.

## Local test build

From the Tools root on Alpha:

```sh
out="$HOME/Agents/artifacts/pi-perseus"
nix develop .#life-events -c bash apps/pi-android/build.sh "$out"
```

The SDK shell is shared tooling, not a runtime dependency. The script checks the pinned Maven artifacts, compiles against SDK 36, signs with a dedicated local test key under `~/.android` and verifies the APK. This package is not release-signed or configured for automatic updates. `Pi-Perseus-test.apk` is the app; never distribute the instrumentation package.

The separate `tests/Smoke.java` harness runs only on a disposable emulator. It redirects all hosts in the instrumented process to emulator loopback aliases. `tests/fixture.py` speaks a synthetic peer protocol on 127.0.0.1:18873 with AsyncSSH and a disposable Ed25519 host key named `fixture_key`. When generating a new fixture key, update the corresponding public test pin in Smoke.java. Tests exercise an unavailable Alpha, rejected mismatched Nemesis pin, authenticated Kikir fixture, delivery, navigation and public key creation. No real sessions receive test prompts.

The prototype uses ConnectBot's deprecated Trilead library. Replace it with a maintained SSH library before treating this as a production client. Apache 2.0 applies to Tink Android and SimpleSocks; the license is in assets alongside the other dependencies' notices.
