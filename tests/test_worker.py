import asyncio
from contextlib import closing
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import AsyncMock, patch

import one_persona.plugins.lark_web.browser_worker as browser_worker
from one_persona.plugins.lark_web.browser_worker import PushLog, WorkerMessenger
from one_persona.storage.history_watch import open_private_db
from one_persona.context_gateway.daemon import remove_stale_socket
try:
    import one_persona.plugins.lark_web.playwright_worker as playwright_worker
except ModuleNotFoundError:
    playwright_worker = None


SCOPE = "https://example.test/42"
FAKE_WORKER = r'''
import json, socket, sys
from pathlib import Path
arguments = sys.argv[1:]
connection = socket.socket(fileno=int(arguments[arguments.index("--fd") + 1]))
profile = Path(arguments[arguments.index("--profile") + 1])
stream = connection.makefile("rwb")
def send(message):
    stream.write(json.dumps({"v": 1, **message}).encode() + b"\n")
    stream.flush()
starts = profile / "starts"
starts.write_text(starts.read_text() + "x" if starts.exists() else "x")
send({"type": "ready", "generation": "g" + str(len(starts.read_text())), "account_scope": "https://example.test/42"})
send({"type": "events", "generation": "g" + str(len(starts.read_text())), "batch_id": "a" * 32,
      "account_scope": "https://example.test/42", "dropped": 0, "recovery": False,
      "events": [{"type": "message.pushed", "event_id": "e1", "chat_id": "7", "message_id": "8", "position": 3}]})
for line in stream:
    message = json.loads(line)
    if message["type"] == "ack":
        (profile / "acks").write_text(message["batch_id"])
    elif message["type"] == "reset_storage":
        (profile / "resets").write_text(message["reason"])
    elif message["type"] == "shutdown":
        break
    elif message["type"] == "request":
        if message["method"] == "messages" and message["params"].get("chat") == "0":
            break
        if message["method"] == "chats" and message["params"].get("fail_error"):
            reply = {"type": "result", "request_id": message["request_id"], "ok": False,
                     "error": message["params"]["fail_error"]}
            if "fail_code" in message["params"]:
                reply["code"] = message["params"]["fail_code"]
            send(reply)
            continue
        if message["method"] == "browser_storage":
            size = int((profile / "storage").read_text()) if (profile / "storage").exists() else 10
            send({"type": "result", "request_id": message["request_id"], "ok": True, "result": {"indexeddb_mb": size}})
            continue
        send({"type": "result", "request_id": message["request_id"], "ok": True,
              "result": {"params": message["params"], "verify_scope": message["verify_scope"]}})
'''


def batch(batch_id, events, generation="g1", **extra):
    return {"account_scope": SCOPE, "generation": generation, "batch_id": batch_id, "events": events, **extra}


def pushed(chat, message):
    return {"type": "message.pushed", "event_id": f"message.pushed/{chat}/{message}/0", "chat_id": chat,
            "message_id": message}


class PushLogTest(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.log = PushLog(Path(self.directory.name) / "push.sqlite3")

    def tearDown(self):
        self.directory.cleanup()

    def drain(self, **extra):
        return self.log.drain({"subscription": "s" * 32, "idle_ms": 60_000, "retain_batch": True, **extra}, SCOPE)

    def test_a_retained_batch_repeats_until_acknowledged_and_keeps_to_the_chat(self):
        self.log.store(batch("1" * 32, [pushed("7", "1")]))
        first = self.drain(chat="7")
        self.assertEqual((first["started"], first["events"], first.get("batch_id")), (True, [], None))

        self.log.store(batch("2" * 32, [pushed("7", "2"), pushed("9", "3")]))
        self.log.store(batch("2" * 32, [pushed("7", "2"), pushed("9", "3")]))
        second = self.drain(chat="7")
        self.assertFalse(second["started"])
        self.assertEqual([event["message_id"] for event in second["events"]], ["2"])
        self.assertIn("stored_at", second["events"][0])
        self.assertEqual(self.drain(chat="7"), second)

        after = self.drain(chat="7", acknowledged_batch=second["batch_id"])
        self.assertEqual((after["events"], after.get("batch_id")), ([], None))

    def test_page_reloads_and_dropped_events_ask_watchers_to_reconcile(self):
        self.drain()
        self.log.mark_recovery(SCOPE)
        self.log.store(batch("3" * 32, [], dropped=4, recovery=True))
        result = self.log.drain({"subscription": "s" * 32, "idle_ms": 60_000}, SCOPE)
        self.assertEqual((result["recovery"], result["dropped"]), (True, 4))
        self.assertEqual(self.log.drain({"subscription": "s" * 32, "idle_ms": 60_000}, SCOPE)["recovery"], False)

    def test_a_subscription_belongs_to_one_account(self):
        self.drain()
        with self.assertRaisesRegex(ValueError, "messenger_account_changed"):
            self.log.drain({"subscription": "s" * 32, "idle_ms": 60_000}, "https://example.test/43")


class WorkerMessengerTest(unittest.TestCase):
    def wait_for(self, check, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if check():
                return
            time.sleep(0.02)
        self.fail("condition not reached")

    def test_requests_events_restarts_and_pauses_go_through_one_worker_at_a_time(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "fake_worker.py"
            script.write_text(FAKE_WORKER)
            log = PushLog(root / "push.sqlite3")
            messenger = WorkerMessenger("https://example.test/messenger", root, log, timeout_for=lambda _: 3,
                                        scoped_methods={"messages"}, python=sys.executable)
            with patch.object(browser_worker, "WORKER", script):
                messenger.start()
                try:
                    reply = messenger.query({"method": "messages", "chat": "7", "scope": SCOPE})
                    self.assertEqual(reply["result"], {"params": {"chat": "7", "scope": SCOPE}, "verify_scope": True})
                    self.wait_for(lambda: (root / "acks").exists())
                    with closing(open_private_db(log.path)) as db:
                        kinds = [row[0] for row in db.execute("SELECT kind FROM push_event ORDER BY seq")]
                    self.assertEqual(sorted(kinds), ["event", "recovery"])

                    # The worker exits during a read. The service reports it and starts a new page.
                    self.assertEqual(messenger.query({"method": "messages", "chat": "0"})["error"], "browser_call_failed")
                    self.wait_for(lambda: messenger.status()["generation"] == "g2")
                    self.assertIsNotNone(messenger.status()["reconnected_at"])

                    messenger.pause()
                    self.assertIsNone(messenger.process)
                    self.assertEqual(messenger.query({"method": "messages", "chat": "7"})["error"],
                                     "messenger_runtime_unavailable")
                    messenger.resume()
                    self.wait_for(lambda: messenger.status()["generation"] == "g3")
                finally:
                    messenger.close()


    def test_a_large_renderer_or_message_store_clears_the_store_once_per_interval(self):
        cases = [("renderer 3500 MB", {"largest": 3500}, None), ("indexeddb 2500 MB", {"largest": 1500}, 2500)]
        for reason, memory, storage in cases:
            with self.subTest(reason=reason), TemporaryDirectory() as directory:
                root = Path(directory)
                script = root / "fake_worker.py"
                script.write_text(FAKE_WORKER)
                if storage is not None:
                    (root / "storage").write_text(str(storage))
                messenger = WorkerMessenger("https://example.test/messenger", root, PushLog(root / "push.sqlite3"),
                                            timeout_for=lambda _: 3, scoped_methods=set(), python=sys.executable)
                usage = {"worker": 40, "driver": 100, "chromium": 4000, **memory}
                with patch.object(browser_worker, "WORKER", script), \
                        patch.object(browser_worker, "MEMORY_CHECK_INTERVAL", 0.05), \
                        patch.object(browser_worker, "process_memory", return_value=usage):
                    messenger.start()
                    try:
                        self.wait_for(lambda: (root / "resets").exists())
                        self.assertEqual((root / "resets").read_text(), reason)
                        (root / "resets").unlink()
                        time.sleep(0.3)
                        # The next reset waits for the interval.
                        self.assertFalse((root / "resets").exists())
                    finally:
                        messenger.close()

    def test_consecutive_transport_failures_restart_worker_but_coded_errors_do_not(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "fake_worker.py"
            script.write_text(FAKE_WORKER)
            messenger = WorkerMessenger("https://example.test/messenger", root, PushLog(root / "push.sqlite3"),
                                        timeout_for=lambda _: 3, scoped_methods=set(), python=sys.executable)
            with patch.object(browser_worker, "WORKER", script), \
                    patch.object(browser_worker, "FAILURE_RESTART_THRESHOLD", 3), \
                    patch.object(browser_worker, "FAILURE_RESTART_COOLDOWN", 60):
                messenger.start()
                try:
                    self.wait_for(lambda: messenger.status()["generation"] == "g1")
                    # Coded messenger errors (e.g. 100000 expired history position) must not trigger restarts.
                    for _ in range(5):
                        reply = messenger.query({"method": "chats", "fail_error": "messenger_request_failed",
                                                 "fail_code": 100000})
                        self.assertEqual((reply["ok"], reply["code"]), (False, 100000))
                    self.assertEqual(messenger.status()["generation"], "g1")

                    # Two uncoded failures followed by a success reset the counter.
                    for _ in range(2):
                        messenger.query({"method": "chats", "fail_error": "messenger_request_failed"})
                    self.assertTrue(messenger.query({"method": "chats"})["ok"])
                    self.assertEqual(messenger.status()["generation"], "g1")

                    # Three consecutive uncoded messenger_request_failed responses restart the worker.
                    for _ in range(3):
                        reply = messenger.query({"method": "chats", "fail_error": "messenger_request_failed"})
                        self.assertEqual(reply["error"], "messenger_request_failed")
                    self.wait_for(lambda: messenger.status()["generation"] == "g2")
                    restart = messenger.status()["last_failure_restart"]
                    self.assertIsNotNone(restart)
                    self.assertIn("messenger_request_failed", restart["reason"])

                    # Cooldown prevents immediate thrashing on the fresh worker.
                    for _ in range(4):
                        messenger.query({"method": "chats", "fail_error": "messenger_request_failed"})
                    time.sleep(0.2)
                    self.assertEqual(messenger.status()["generation"], "g2")
                finally:
                    messenger.close()

    def test_heavy_timeouts_do_not_count_as_transport_failures(self):
        self.assertTrue(WorkerMessenger.is_transport_failure(
            {"method": "chats"}, {"ok": False, "error": "messenger_request_failed", "code": None}))
        self.assertFalse(WorkerMessenger.is_transport_failure(
            {"method": "messages"}, {"ok": False, "error": "messenger_request_failed", "code": 100000}))
        self.assertTrue(WorkerMessenger.is_transport_failure(
            {"method": "chats"}, {"ok": False, "error": "browser_call_timed_out"}))
        self.assertFalse(WorkerMessenger.is_transport_failure(
            {"method": "archive_first_histories"}, {"ok": False, "error": "browser_call_timed_out"}))
        self.assertFalse(WorkerMessenger.is_transport_failure(
            {"method": "messages", "pages": 10}, {"ok": False, "error": "browser_call_timed_out"}))


@unittest.skipIf(playwright_worker is None, "playwright is not installed in this Python environment")
class PlaywrightWorkerResilienceTest(unittest.TestCase):
    def make_worker(self, root):
        worker = playwright_worker.Worker("https://example.test/next/messenger/", root, writer=None)
        worker.send = AsyncMock()
        worker.page = unittest.mock.MagicMock()
        worker.page.url = "https://example.test/next/messenger/"
        worker.page.goto = AsyncMock()
        worker.generation = "boot-1"
        worker.scope = SCOPE
        worker.ready.set()
        return worker

    def test_monitor_stops_worker_after_repeated_sdk_probe_failures(self):
        async def run():
            with TemporaryDirectory() as directory:
                worker = self.make_worker(Path(directory))
                calls = []

                async def fake_eval(request, verify_scope=False, attachments=None):
                    calls.append(request["method"])
                    if request["method"] == "account":
                        return {"ok": True, "result": {"scope": SCOPE}}
                    # First probe fails, second succeeds (resets counter), next two fail -> stop.
                    probe_index = calls.count("chats")
                    if probe_index == 2:
                        return {"ok": True, "result": {"chats": []}}
                    return {"ok": False, "error": "messenger_request_failed", "code": None}

                worker.evaluate = fake_eval
                with patch.object(playwright_worker, "HEALTH_INTERVAL", 0.001), \
                        patch.object(playwright_worker, "SDK_PROBE_EVERY", 2), \
                        patch.object(playwright_worker, "SDK_PROBE_FAILURES", 2):
                    await asyncio.wait_for(worker.monitor(), timeout=2)
                self.assertTrue(worker.stop_requested.is_set())
                self.assertEqual(calls.count("chats"), 4)

        asyncio.run(run())

    def test_reset_storage_unloads_page_clears_indexeddb_and_requests_clean_restart(self):
        async def run():
            with TemporaryDirectory() as directory:
                worker = self.make_worker(Path(directory))
                order = []
                worker.storage_mb = AsyncMock(side_effect=lambda: (order.append("storage_mb"), 2100)[1])
                worker.page.goto = AsyncMock(side_effect=lambda url, **kw: order.append(("goto", url)))
                worker.clear_storage = AsyncMock(
                    side_effect=lambda reason, before=None: order.append(("clear_storage", reason, before)))

                await worker.reset_storage("indexeddb 2100 MB")
                self.assertEqual(order, [
                    "storage_mb",
                    ("goto", "about:blank"),
                    ("clear_storage", "indexeddb 2100 MB", 2100),
                ])
                self.assertTrue(worker.stop_requested.is_set())
                self.assertFalse(worker.ready.is_set())

        asyncio.run(run())

    def test_prepare_waits_for_sdk_probe_before_reporting_ready(self):
        async def run():
            with TemporaryDirectory() as directory:
                worker = self.make_worker(Path(directory))
                worker.ready.clear()
                worker.generation = None
                worker.storage_checked = True
                worker.bridge = object()
                chats_attempts = 0

                async def fake_eval(request, verify_scope=False, attachments=None):
                    nonlocal chats_attempts
                    if request["method"] == "account":
                        return {"ok": True, "result": {"scope": SCOPE}}
                    if request["method"] == "chats":
                        chats_attempts += 1
                        if chats_attempts < 3:
                            return {"ok": False, "error": "messenger_request_failed", "code": None}
                        return {"ok": True, "result": {"chats": []}}
                    if request["method"] == "push_attach":
                        return {"ok": True, "result": {"attached": True}}
                    return {"ok": True, "result": {}}

                worker.evaluate = fake_eval
                with patch("one_persona.plugins.lark_web.playwright_worker.asyncio.sleep", new=AsyncMock()):
                    await worker.prepare()
                self.assertEqual(chats_attempts, 3)
                self.assertTrue(worker.ready.is_set())
                self.assertEqual(worker.state, "ready")

        asyncio.run(run())


class StaleSocketTest(unittest.TestCase):
    def test_only_an_abandoned_socket_is_removed(self):
        with TemporaryDirectory(dir="/tmp") as directory:
            path = Path(directory) / "s"
            path.write_text("")
            with self.assertRaisesRegex(ValueError, "service_socket_path_occupied"):
                remove_stale_socket(path)
            path.unlink()

            with socket.socket(socket.AF_UNIX) as abandoned:
                abandoned.bind(str(path))
            remove_stale_socket(path)
            self.assertFalse(path.exists())

            with socket.socket(socket.AF_UNIX) as running:
                running.bind(str(path))
                running.listen()
                with self.assertRaisesRegex(ValueError, "service_already_running"):
                    remove_stale_socket(path)
            self.assertTrue(path.exists())


if __name__ == "__main__":
    unittest.main()
