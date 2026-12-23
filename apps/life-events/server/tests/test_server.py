import hashlib
import json
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import closing
from pathlib import Path

import server


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.android_releases = Path(self.temp.name) / "android"
        self.httpd = server.EventServer(
            ("127.0.0.1", 0),
            Path(self.temp.name) / "events.db",
            "secret",
            self.android_releases,
        )
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.httpd.server_port}"

    def tearDown(self):
        self.httpd.shutdown()
        self.thread.join()
        self.httpd.server_close()
        self.temp.cleanup()

    def request(self, method, path, body=None):
        request = urllib.request.Request(
            self.url + path,
            data=None if body is None else json.dumps(body).encode(),
            method=method,
            headers={"Authorization": "Bearer secret", "Content-Type": "application/json"},
        )
        return urllib.request.urlopen(request)

    def event(self, **changes):
        event = {
            "event_id": "019abcde-0000-7000-8000-000000000001",
            "event_type": "note.captured",
            "occurred_at": "2026-12-04T08:05:00Z",
            "recorded_at": "2026-12-04T08:05:00Z",
            "device_id": "perseus",
            "device_seq": 1,
            "payload": {"text": "hello"},
            "schema_version": 1,
        }
        event.update(changes)
        return event

    def test_append_read_and_idempotent_retry(self):
        with self.request("POST", "/v1/events", self.event()) as created:
            self.assertEqual(created.status, 201)
            self.assertEqual(json.load(created), {"status": "created"})
        with self.request("POST", "/v1/events", self.event()) as duplicate:
            self.assertEqual(duplicate.status, 200)
            self.assertEqual(json.load(duplicate), {"status": "duplicate"})
        body = json.load(self.request("GET", "/v1/events"))
        self.assertEqual(body["events"][0]["payload"], {"text": "hello"})

    def test_reads_and_retries_do_not_commit_writes(self):
        self.request("POST", "/v1/events", self.event())
        with closing(sqlite3.connect(self.httpd.database)) as observer:
            # data_version changes when another connection commits a write.
            version = observer.execute("PRAGMA data_version").fetchone()
            # A WAL reader must not need the writer lock held by an in-flight capture.
            observer.execute("BEGIN IMMEDIATE")
            self.assertEqual(self.request("GET", "/v1/events").status, 200)
            observer.rollback()
            self.assertEqual(self.request("POST", "/v1/events", self.event()).status, 200)
            self.assertEqual(observer.execute("PRAGMA data_version").fetchone(), version)

    def test_startup_backfills_only_missing_receipts_in_receive_order(self):
        first = self.event()
        self.request("POST", "/v1/events", first)
        with closing(sqlite3.connect(self.httpd.database)) as database:
            # Simulate legacy events without receipts alongside an already issued cursor.
            database.executemany(
                """
                INSERT INTO events (event_id, event_type, occurred_at, recorded_at, received_at,
                                    device_id, device_seq, payload_json, schema_version)
                SELECT ?, event_type, occurred_at, recorded_at, ?,
                       device_id, ?, payload_json, schema_version
                FROM events WHERE event_id = ?
                """,
                [
                    ("later", "2026-01-02T00:00:00Z", 2, first["event_id"]),
                    ("earlier", "2026-01-01T00:00:00Z", 3, first["event_id"]),
                ],
            )
            database.commit()
            server.initialize_database(database)
            receipts = database.execute(
                "SELECT received_seq, event_id FROM event_receipts ORDER BY received_seq"
            ).fetchall()
            self.assertEqual(receipts, [(1, first["event_id"]), (2, "earlier"), (3, "later")])
            sequence = database.execute(
                "SELECT seq FROM sqlite_sequence WHERE name = 'event_receipts'"
            ).fetchone()
            self.assertEqual(sequence, (3,))

    def test_rejects_mutated_duplicate(self):
        self.request("POST", "/v1/events", self.event())
        changed = self.event(payload={"text": "changed"})
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("POST", "/v1/events", changed)
        self.assertEqual(error.exception.code, 409)
        error.exception.close()

    def test_receive_cursor_includes_late_offline_events(self):
        first = self.event(
            event_id="019bcdef-0000-7000-8000-000000000002",
            device_seq=2,
        )
        late = self.event(
            event_id="018abcde-0000-7000-8000-000000000001",
            device_seq=1,
        )
        self.request("POST", "/v1/events", first)
        first_page = json.load(self.request("GET", "/v1/events?limit=1"))
        cursor = first_page["events"][0]["received_seq"]
        self.request("POST", "/v1/events", late)
        second_page = json.load(self.request("GET", f"/v1/events?after={cursor}"))
        self.assertEqual(second_page["events"][0]["event_id"], late["event_id"])

    def test_serves_only_the_current_android_release(self):
        apk = b"signed apk"
        sha256 = hashlib.sha256(apk).hexdigest()
        releases = self.android_releases / "releases"
        releases.mkdir(parents=True)
        (releases / f"{sha256}.apk").write_bytes(apk)
        metadata = {
            "package_name": "sh.rrvsh.lifeevents",
            "version_code": 1,
            "version_name": "test",
            "sha256": sha256,
            "size": len(apk),
            "download_path": f"/v1/android/releases/{sha256}.apk",
            "_publication_input_sha256": "internal",
        }
        (self.android_releases / "latest.json").write_text(json.dumps(metadata))

        public_metadata = {key: value for key, value in metadata.items() if not key.startswith("_")}
        self.assertEqual(json.load(self.request("GET", "/v1/android/latest")), public_metadata)
        response = self.request("GET", metadata["download_path"])
        self.assertEqual(response.headers["Content-Type"], "application/vnd.android.package-archive")
        self.assertEqual(response.read(), apk)
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("GET", f"/v1/android/releases/{'0' * 64}.apk")
        self.assertEqual(error.exception.code, 404)
        error.exception.close()

    def test_reports_when_no_android_release_is_published(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("GET", "/v1/android/latest")
        self.assertEqual(error.exception.code, 404)
        error.exception.close()

    def test_requires_authentication(self):
        for path in ("/v1/events", "/v1/android/latest"):
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(self.url + path)
            self.assertEqual(error.exception.code, 401)
            error.exception.close()


if __name__ == "__main__":
    unittest.main()
