# Life Events

Personal append-only event log with low-friction Android capture and a canonical service on Nemesis.

## Scope

- Android is the only event writer.
- The Android app captures raw human notes into an offline SQLite outbox.
- A persistent notification provides an inline reply action.
- Nemesis stores accepted events in the canonical SQLite database.
- Other machines can read events through the authenticated API.
- Agent observations and agent actions remain separate future databases.

## Event API

The service listens on Nemesis's Tailscale address at port 8787.

- `POST /v1/events` appends an idempotent event. Android marks it sent only after `201 {"status":"created"}` or `200 {"status":"duplicate"}`. Missing or unexpected receipts leave it queued for retry with the same event ID.
- `GET /v1/events?after=<receive-sequence>&limit=500` reads events in server receive order.
- `GET /v1/android/latest` returns the current Android release metadata.
- `GET /v1/android/releases/<sha256>.apk` downloads the current signed APK.
- `GET /health` reports service health.

Authenticated routes require `Authorization: Bearer <token>`.

## Android updates

`nix build .#life-events-android` builds and lints an unsigned APK without placing secrets in the Nix store. On Nemesis, `just rb` activates a oneshot service that:

1. injects the SOPS-managed app token;
2. aligns and signs the APK with the permanent SOPS-managed signing key;
3. verifies the package and signing-certificate identities;
4. atomically publishes the APK and its SHA-256 metadata.

The APK SHA-256 is the deployment identity. Android's required `versionCode` is derived from the Tools source timestamp. Equal version codes allow dirty source builds to replace the commit beneath them; lower versions are rejected.

The app checks for updates when opened and through a persisted periodic job. Android may defer periodic work. Installing an update always requires Android's confirmation, and the first update requires enabling “install unknown apps” for Life Events.

The signing key must remain available for the lifetime of the package. Its encrypted SOPS file has both configured age recipients; losing every corresponding private key would prevent future in-place updates.

## Development

Run the Android event receipt tests on the JVM without a device or credentials:

```sh
nix develop .#life-events -c sh -e <<'SH'
cd apps/life-events/android
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac -d "$out" app/src/main/java/sh/rrvsh/lifeevents/EventReceipt.java tests/EventReceiptTest.java
java -cp "$out" sh.rrvsh.lifeevents.EventReceiptTest
SH
```

Run server tests:

```sh
nix develop .#life-events -c sh -c \
  'cd apps/life-events/server && python -m unittest discover -s tests -v'
```

Build the reproducible unsigned release APK:

```sh
nix build .#life-events-android
```

Build a locally authenticated debug APK:

```sh
LIFE_EVENTS_TOKEN="$(nix shell github:NixOS/nixpkgs/nixos-unstable#sops -c \
  sops --decrypt --extract '["life-events"]["token"]' sops/life-events.yaml)" \
  nix develop .#life-events -c sh -c \
  'cd apps/life-events/android && gradle lintDebug assembleDebug'
```
