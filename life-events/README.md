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
- `GET /v1/events?after=<uuid>&limit=500` reads events in UUIDv7 order.
- `GET /health` reports service health.

Authenticated routes require `Authorization: Bearer <token>`.

## Development

Run server tests:

```sh
nix develop .#life-events -c sh -c 'cd life-events/server && python -m unittest discover -s tests -v'
```

Build the Android APK:

```sh
LIFE_EVENTS_TOKEN="$(<life-events/android-token.txt)" \
  nix develop .#life-events -c sh -c 'cd life-events/android && gradle assembleDebug'
```

The token and runtime environment files are intentionally ignored.
