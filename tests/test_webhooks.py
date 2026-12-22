from contextlib import contextmanager
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

import one_persona.orchestration.scenarios.webhooks as webhooks
from one_persona.orchestration.scenarios.webhooks import Webhooks


@contextmanager
def receiver(statuses):
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            received.append((self.path, dict(self.headers), body))
            status = statuses.pop(0) if statuses else 200
            self.send_response(status)
            if status == 302:
                self.send_header("Location", "http://example.test/")
            self.send_header("Content-Length", "0")
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def event(kind="message.received", identifier="message.received/7/8"):
    return {"id": identifier, "type": kind, "created_at": 1, "account": "https://example.test/42",
            "data": {"message": {"id": "8", "text": "你好"}}}


class WebhookTest(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.hooks = Webhooks(Path(self.directory.name) / "webhooks.sqlite3")

    def tearDown(self):
        self.directory.cleanup()

    def test_subscriptions_choose_events_and_an_event_is_queued_once(self):
        with self.assertRaisesRegex(ValueError, "expected_http_webhook_url"):
            self.hooks.add("ftp://example.test/")
        with self.assertRaisesRegex(ValueError, "unknown_webhook_event"):
            self.hooks.add("https://example.test/", ["message.lost"])
        everything = self.hooks.add("https://example.test/all")
        analyses = self.hooks.add("https://example.test/analysis", ["analysis.created"])
        self.assertTrue(everything["secret"].startswith("whsec_"))
        self.assertEqual(self.hooks.emit(event()), 1)
        self.assertEqual(self.hooks.emit(event()), 0)
        self.assertEqual(self.hooks.emit(event("analysis.created", "analysis.created/an_1")), 2)
        self.hooks.set_enabled(analyses["id"], False)
        self.assertEqual(self.hooks.emit(event("analysis.created", "analysis.created/an_2")), 1)
        listed = {hook["id"]: hook for hook in self.hooks.hooks()}
        self.assertTrue(listed[everything["id"]]["secret"].endswith("…"))
        self.assertEqual(listed[everything["id"]]["deliveries"]["pending"], 3)
        self.hooks.remove(analyses["id"])
        self.assertEqual(len(self.hooks.hooks()), 1)

    def test_a_delivery_is_signed_and_retried_until_it_succeeds(self):
        with receiver([500, 200]) as (url, received):
            hook = self.hooks.add(url + "/hook")
            self.hooks.emit(event())
            self.hooks.deliver_due()
            first, = self.hooks.deliveries()
            self.assertEqual((first["status"], first["attempts"], first["last_status"]), ("pending", 1, 500))
            with patch.object(webhooks, "now_ms", return_value=webhooks.now_ms() + 11_000):
                self.hooks.deliver_due()
        self.assertEqual(self.hooks.deliveries()[0]["status"], "delivered")
        path, headers, body = received[-1]
        self.assertEqual((path, headers["X-Persona-Event"], json.loads(body)["id"]), ("/hook", "message.received", "message.received/7/8"))
        stamp, digest = (part.split("=", 1)[1] for part in headers["X-Persona-Signature"].split(","))
        expected = hmac.new(hook["secret"].encode(), f"{stamp}.".encode() + body, hashlib.sha256).hexdigest()
        self.assertEqual(digest, expected)

    def test_client_errors_and_redirects_are_not_retried(self):
        with receiver([404, 302]) as (url, received):
            self.hooks.add(url)
            self.hooks.emit(event(identifier="a"))
            self.hooks.emit(event(identifier="b"))
            self.hooks.deliver_due()
        self.assertEqual(sorted((row["event_id"], row["status"], row["last_status"]) for row in self.hooks.deliveries()),
                         [("a", "failed", 404), ("b", "failed", 302)])
        self.assertEqual(len(received), 2)

    def test_an_unreachable_endpoint_is_retried(self):
        self.hooks.add("http://127.0.0.1:9/")
        self.hooks.emit(event())
        self.hooks.deliver_due()
        delivery, = self.hooks.deliveries()
        self.assertEqual((delivery["status"], delivery["last_status"]), ("pending", None))
        self.assertTrue(delivery["last_error"])


if __name__ == "__main__":
    unittest.main()
