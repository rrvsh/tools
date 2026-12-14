#!/usr/bin/env python3
"""Canonical append-only store for human-generated life events."""

from __future__ import annotations

import hmac
import json
import os
import re
import shutil
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

MAX_BODY_BYTES = 65_536
EVENT_TYPE = re.compile(r"^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$")
REQUIRED_FIELDS = {
    "event_id", "event_type", "occurred_at", "recorded_at", "device_id",
    "device_seq", "payload", "schema_version",
}


def connect(database: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(database, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def initialize_database(connection: sqlite3.Connection) -> None:
    connection.execute("PRAGMA journal_mode = WAL")
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS events (
            event_id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL,
            occurred_at TEXT NOT NULL,
            recorded_at TEXT NOT NULL,
            received_at TEXT NOT NULL,
            device_id TEXT NOT NULL,
            device_seq INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            UNIQUE(device_id, device_seq)
        ) STRICT
        """
    )
    # Server receive order is separate from client time. Otherwise a late offline event
    # can sort behind a reader's UUID cursor and never reach that reader.
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS event_receipts (
            received_seq INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE REFERENCES events(event_id)
        ) STRICT
        """
    )
    # Even ignored inserts consume AUTOINCREMENT values. Only backfill missing
    # receipts at startup so reads and retries never replay the event history.
    connection.execute(
        """
        INSERT INTO event_receipts (event_id)
        SELECT event_id FROM events
        WHERE NOT EXISTS (
            SELECT 1 FROM event_receipts WHERE event_receipts.event_id = events.event_id
        )
        ORDER BY received_at, event_id
        """
    )
    connection.commit()


class EventServer(ThreadingHTTPServer):
    def __init__(
        self,
        address: tuple[str, int],
        database: Path,
        token: str,
        android_releases: Path,
    ):
        self.database = database
        self.token = token
        self.android_releases = android_releases
        database.parent.mkdir(parents=True, exist_ok=True)
        with closing(connect(database)) as connection:
            initialize_database(connection)
        super().__init__(address, EventHandler)


class EventHandler(BaseHTTPRequestHandler):
    server: EventServer

    def send_json(self, status: HTTPStatus, value: object) -> None:
        body = json.dumps(value, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authorized(self) -> bool:
        supplied = self.headers.get("Authorization", "").removeprefix("Bearer ")
        return bool(supplied) and hmac.compare_digest(supplied, self.server.token)

    def android_metadata(self) -> dict[str, object] | None:
        path = self.server.android_releases / "latest.json"
        try:
            metadata = json.loads(path.read_text())
            sha256 = metadata["sha256"]
            if not isinstance(sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", sha256):
                return None
            return metadata
        except (OSError, KeyError, TypeError, json.JSONDecodeError):
            return None

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            self.send_json(HTTPStatus.OK, {"status": "ok"})
            return
        if parsed.path.startswith("/v1/") and not self.authorized():
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return
        if parsed.path == "/v1/android/latest":
            metadata = self.android_metadata()
            if metadata is None:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "no Android release"})
            else:
                public_metadata = {
                    key: value for key, value in metadata.items() if not key.startswith("_")
                }
                self.send_json(HTTPStatus.OK, public_metadata)
            return
        release_match = re.fullmatch(r"/v1/android/releases/([0-9a-f]{64})\.apk", parsed.path)
        if release_match is not None:
            metadata = self.android_metadata()
            sha256 = release_match.group(1)
            if metadata is None or metadata["sha256"] != sha256:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "release not found"})
                return
            release = self.server.android_releases / "releases" / f"{sha256}.apk"
            try:
                size = release.stat().st_size
                source = release.open("rb")
            except OSError:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "release not found"})
                return
            with source:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/vnd.android.package-archive")
                self.send_header("Content-Length", str(size))
                self.end_headers()
                shutil.copyfileobj(source, self.wfile)
            return
        if parsed.path != "/v1/events":
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
            return
        query = parse_qs(parsed.query)
        try:
            after = max(int(query.get("after", ["0"])[0]), 0)
            limit = min(max(int(query.get("limit", ["500"])[0]), 1), 1000)
        except ValueError:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "after and limit must be integers"})
            return
        with closing(connect(self.server.database)) as database:
            rows = database.execute(
                """
                SELECT receipts.received_seq, events.event_id, events.event_type,
                       events.occurred_at, events.recorded_at, events.received_at,
                       events.device_id, events.device_seq, events.payload_json,
                       events.schema_version
                FROM event_receipts AS receipts
                JOIN events ON events.event_id = receipts.event_id
                WHERE receipts.received_seq > ?
                ORDER BY receipts.received_seq
                LIMIT ?
                """,
                (after, limit),
            ).fetchall()
        events = []
        for row in rows:
            event = dict(row)
            event["payload"] = json.loads(event.pop("payload_json"))
            events.append(event)
        self.send_json(HTTPStatus.OK, {"events": events})

    def do_POST(self) -> None:
        if self.path != "/v1/events":
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
            return
        if not self.authorized():
            self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length < 1 or length > MAX_BODY_BYTES:
            self.send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "invalid body size"})
            return
        try:
            event = json.loads(self.rfile.read(length))
            if not isinstance(event, dict) or set(event) != REQUIRED_FIELDS:
                raise ValueError("event must contain exactly the required fields")
            for field in ("event_id", "occurred_at", "recorded_at", "device_id"):
                if not isinstance(event[field], str) or not event[field].strip():
                    raise ValueError(f"{field} must be a non-empty string")
            if not isinstance(event["event_type"], str) or not EVENT_TYPE.fullmatch(event["event_type"]):
                raise ValueError("event_type must be a dotted lower-case identifier")
            if not isinstance(event["device_seq"], int) or event["device_seq"] < 1:
                raise ValueError("device_seq must be a positive integer")
            if event["schema_version"] != 1:
                raise ValueError("unsupported schema_version")
            if not isinstance(event["payload"], dict):
                raise ValueError("payload must be an object")
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as error:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
            return

        payload_json = json.dumps(event["payload"], separators=(",", ":"), sort_keys=True)
        received_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        values = (
            event["event_id"], event["event_type"], event["occurred_at"],
            event["recorded_at"], received_at, event["device_id"],
            event["device_seq"], payload_json, event["schema_version"],
        )
        try:
            with closing(connect(self.server.database)) as database:
                database.execute(
                    """
                    INSERT INTO events (
                        event_id, event_type, occurred_at, recorded_at, received_at,
                        device_id, device_seq, payload_json, schema_version
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    values,
                )
                database.execute(
                    "INSERT INTO event_receipts (event_id) VALUES (?)",
                    (event["event_id"],),
                )
                database.commit()
        except sqlite3.IntegrityError:
            with closing(connect(self.server.database)) as database:
                existing = database.execute(
                    """
                    SELECT event_type, occurred_at, recorded_at, device_id,
                           device_seq, payload_json, schema_version
                    FROM events WHERE event_id = ?
                    """,
                    (event["event_id"],),
                ).fetchone()
            expected = values[1:4] + values[5:]
            if existing is None or tuple(existing) != expected:
                self.send_json(HTTPStatus.CONFLICT, {"error": "event identity conflict"})
                return
            self.send_json(HTTPStatus.OK, {"status": "duplicate"})
            return
        self.send_json(HTTPStatus.CREATED, {"status": "created"})

    def log_message(self, message: str, *args: object) -> None:
        print(f"{self.address_string()} - {message % args}", flush=True)


def main() -> None:
    token = os.environ.get("LIFE_EVENTS_TOKEN", "")
    if not token:
        raise SystemExit("LIFE_EVENTS_TOKEN is required")
    bind = os.environ.get("LIFE_EVENTS_BIND", "127.0.0.1")
    port = int(os.environ.get("LIFE_EVENTS_PORT", "8787"))
    database = Path(os.environ.get(
        "LIFE_EVENTS_DB",
        Path.home() / ".local/share/life-events/human-events.sqlite3",
    ))
    android_releases = Path(os.environ.get(
        "LIFE_EVENTS_ANDROID_RELEASES",
        Path.home() / ".local/share/life-events/android",
    ))
    server = EventServer((bind, port), database, token, android_releases)
    print(f"life-events listening on http://{bind}:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
