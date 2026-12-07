# Life Events

First slice of a personal append-only event log.

## Scope

- Android is the only event writer.
- The Android app captures raw human notes into an offline SQLite outbox.
- A persistent notification provides an inline reply action.
- The Nemesis service stores accepted events in the canonical SQLite database.
- Other machines can read events through the authenticated API.
- Agent observations and agent actions are separate future databases and are not part of this slice.

## Event API

The service listens on Nemesis's Tailscale address at port 8787.

- `POST /v1/events` appends an idempotent event.
- `GET /v1/events?after=<receive-sequence>&limit=500` reads events in server receive order.
- `GET /health` reports service health.

Authenticated routes require `Authorization: Bearer <token>`.

## Development

Run server tests:

```sh
nix develop .#life-events -c sh -c 'cd life-events/server && python -m unittest discover -s tests -v'
```

Build the Android APK:

```sh
LIFE_EVENTS_TOKEN="$(nix shell github:NixOS/nixpkgs/nixos-unstable#sops -c \
  sops --decrypt --extract '[\"life-events\"][\"token\"]' sops/life-events.yaml)" \
  NIXPKGS_ALLOW_UNFREE=1 NIXPKGS_ACCEPT_ANDROID_SDK_LICENSE=1 \
  nix develop --impure .#life-events -c sh -c 'cd life-events/android && gradle assembleDebug'
```

The encrypted token is stored with SOPS. Android embeds it at build time; Nemesis renders the same value into the service environment at activation time.
