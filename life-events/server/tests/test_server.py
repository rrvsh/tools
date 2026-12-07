import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import server


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.httpd = server.EventServer(("127.0.0.1", 0), Path(self.temp.name) / "events.db", "secret")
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
        self.assertEqual(self.request("POST", "/v1/events", self.event()).status, 201)
        self.assertEqual(self.request("POST", "/v1/events", self.event()).status, 200)
        body = json.load(self.request("GET", "/v1/events"))
        self.assertEqual(body["events"][0]["payload"], {"text": "hello"})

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

    def test_requires_authentication(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(self.url + "/v1/events")
        self.assertEqual(error.exception.code, 401)
        error.exception.close()


if __name__ == "__main__":
    unittest.main()
