import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import gzip
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from one_persona.context_gateway.daemon import BrowserMessenger, MessengerServer, call_service, encode, read_request


@contextmanager
def running_service(query):
    with TemporaryDirectory(dir="/tmp") as directory:
        path = Path(directory) / "s"
        with MessengerServer(path, SimpleNamespace(query=query)) as server:
            listener = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
            listener.start()
            try:
                yield path
            finally:
                server.shutdown()
                listener.join()


class BackgroundBrowserReadTest(unittest.TestCase):
    def test_pending_read_polls_the_same_job_without_submitting_it_again(self):
        bridge = BrowserMessenger("test-page", "https://example.test/messenger")
        job = "a" * 32
        pending = {"ok": True, "pending": job}
        page = {"ok": True, "result": {"items": [{"id": "8"}]}}
        with patch("one_persona.context_gateway.daemon.uuid4", return_value=SimpleNamespace(hex=job)), patch("one_persona.context_gateway.daemon.time.sleep"):
            with patch.object(bridge, "evaluate", side_effect=[pending, pending, page]) as evaluate:
                self.assertEqual(bridge.query({"method": "messages", "chat": "7"}), page)

        start, first_poll, second_poll = [call.args[0] for call in evaluate.call_args_list]
        self.assertIn('"method": "messages"', start)
        self.assertIn(job, first_poll)
        self.assertEqual(first_poll, second_poll)
        self.assertNotEqual(start, first_poll)

    def test_service_decodes_compressed_history_without_changing_the_result(self):
        bridge = BrowserMessenger("test-page", "https://example.test/messenger")
        result = {"ok": True, "result": {"items": [{"id": "8", "content": "历史消息" * 300}]}}
        raw = json.dumps(result, ensure_ascii=False).encode()
        compressed = base64.b64encode(gzip.compress(raw)).decode()
        reply = SimpleNamespace(returncode=0, stdout=json.dumps({
            "ok": True, "result": {"result": json.dumps({"ok": True, "gzip_json": compressed})},
        }))
        with patch("one_persona.context_gateway.daemon.subprocess.run", return_value=reply):
            self.assertEqual(bridge.evaluate("fixture", 20), result)
            with patch("one_persona.context_gateway.daemon.MAX_DECOMPRESSED_RESULT", 1024):
                self.assertEqual(bridge.evaluate("fixture", 20)["error"], "invalid_browser_response")

    def test_read_state_changes_name_the_account_they_apply_to(self):
        for method in ("mark_read", "mark_unread"):
            with self.assertRaisesRegex(ValueError, "invalid_account_scope"):
                read_request(encode({"method": method, "chat": "7"}))
            self.assertEqual(read_request(encode({"method": method, "chat": "7", "scope": "https://example.test/42"})),
                             {"method": method, "scope": "https://example.test/42", "chat": "7"})

    def test_emoji_requests_name_an_image_key(self):
        self.assertEqual(read_request(b'{"method": "emojis"}'), {"method": "emojis"})
        self.assertEqual(read_request(b'{"method": "emoji_image", "image_key": "emoji_smirk.png"}'),
                         {"method": "emoji_image", "image_key": "emoji_smirk.png"})
        for key in ("../secret", "", "a" * 121, "emoji smirk.png", "\u00e9.png"):
            with self.assertRaisesRegex(ValueError, "invalid_emoji_image_key"):
                read_request(json.dumps({"method": "emoji_image", "image_key": key}).encode())

    def test_reading_up_to_a_message_and_reacting_name_the_message(self):
        scope = "https://example.test/42"
        self.assertEqual(read_request(encode({"method": "mark_read", "chat": "7", "message": "9", "messages": ["8", "9", "8"],
                                              "scope": scope})),
                         {"method": "mark_read", "scope": scope, "chat": "7", "message": "9", "messages": ["8", "9"]})
        with self.assertRaisesRegex(ValueError, "invalid_read_messages"):
            read_request(encode({"method": "mark_read", "chat": "7", "message": "9", "messages": "8", "scope": scope}))
        self.assertEqual(read_request(encode({"method": "react", "chat": "7", "message": "9", "type": "THUMBSUP",
                                              "scope": scope})),
                         {"method": "react", "scope": scope, "chat": "7", "message": "9", "type": "THUMBSUP",
                          "remove": False, "dry_run": False})
        for kind in ("👍", "THUMBS UP", "", None):
            with self.assertRaisesRegex(ValueError, "invalid_reaction_type"):
                read_request(encode({"method": "react", "chat": "7", "message": "9", "type": kind, "scope": scope}))

    def test_messages_accept_extended_page_batches(self):
        request = {"method": "messages", "chat": "7", "pages": 40}
        self.assertEqual(read_request(encode(request))["pages"], 40)
        with self.assertRaisesRegex(ValueError, "message_page_batch_out_of_range"):
            read_request(encode({**request, "pages": 41}))

    def test_feed_requests_accept_up_to_200_cards(self):
        request = {"method": "chats", "limit": 200}
        self.assertEqual(read_request(encode(request))["limit"], 200)
        projected = read_request(encode({**request, "thread_chat": "7"}))
        self.assertEqual((projected["limit"], projected["thread_chat"], projected["include_threads"]), (200, "7", True))
        with self.assertRaisesRegex(ValueError, "limit_out_of_range"):
            read_request(encode({**request, "limit": 201}))
        with self.assertRaisesRegex(ValueError, "limit_out_of_range"):
            read_request(encode({**request, "thread_chat": "7", "limit": 201}))


class ServiceConcurrencyTest(unittest.TestCase):
    def test_push_can_be_drained_while_a_history_read_is_pending(self):
        entered, release = Event(), Event()
        pushed = {"started": False, "dropped": 0, "events": [{"message_id": "8"}]}

        def query(request):
            if request["method"] == "messages":
                entered.set()
                self.assertTrue(release.wait(5))
                return {"ok": True, "result": {"items": [{"id": "8"}]}}
            self.assertEqual(request["method"], "push_drain")
            return {"ok": True, "result": pushed}

        with running_service(query) as path, ThreadPoolExecutor(max_workers=2) as pool:
            history = pool.submit(call_service, path, {"method": "messages", "chat": "7"})
            try:
                self.assertTrue(entered.wait(3))
                drain = pool.submit(call_service, path, {"method": "push_drain", "subscription": "a" * 32})
                self.assertEqual(drain.result(timeout=3), pushed)
                self.assertFalse(history.done())
            finally:
                release.set()
            self.assertEqual(history.result(timeout=3), {"items": [{"id": "8"}]})

    def test_different_submissions_do_not_wait_for_each_others_receipts(self):
        entered, release = Event(), Event()
        def query(request):
            if request["method"] == "account":
                return {"ok": True, "result": {"scope": "https://example.test/42"}}
            if request["request_id"] == "slow":
                entered.set()
                self.assertTrue(release.wait(5))
            return {"ok": True, "result": {"status": "read_back_verified", "request_id": request["request_id"]}}

        with running_service(query) as path, ThreadPoolExecutor(max_workers=2) as pool:
            request = {"method": "send", "chat": "7", "text": "test"}
            slow = pool.submit(call_service, path, dict(request, request_id="slow"))
            try:
                self.assertTrue(entered.wait(3))
                fast = pool.submit(call_service, path, dict(request, request_id="fast"))
                self.assertEqual(fast.result(timeout=2)["request_id"], "fast")
                self.assertFalse(slow.done())
            finally:
                release.set()
            self.assertEqual(slow.result(timeout=3)["request_id"], "slow")

    def test_overlapping_replies_with_the_same_request_id_reuse_one_result(self):
        entered, release = Event(), Event()
        submitted = []
        account = {"scope": "https://example.test/42"}
        request = {"method": "reply", "chat": "7", "to": "8", "text": "test", "request_id": "ordered"}
        accepted = {"status": "read_back_verified", "message_id": "9"}

        def query(query_request):
            if query_request["method"] == "account":
                return {"ok": True, "result": account}
            submitted.append(query_request["request_id"])
            entered.set()
            self.assertTrue(release.wait(5))
            return {"ok": True, "result": accepted}

        with running_service(query) as path, ThreadPoolExecutor(max_workers=3) as pool:
            first = pool.submit(call_service, path, request)
            try:
                self.assertTrue(entered.wait(3))
                retry = pool.submit(call_service, path, request)
                status = pool.submit(call_service, path, {"method": "account"})
                self.assertEqual(status.result(timeout=3), account)
            finally:
                release.set()
            self.assertEqual(first.result(timeout=3), accepted)
            self.assertEqual(retry.result(timeout=3), accepted)
            self.assertEqual(submitted, ["ordered"])

    def test_interrupted_reply_is_confirmed_by_readback_without_resubmission(self):
        original_scope = "https://example.test/42"
        request = {"method": "reply", "chat": "7", "to": "8", "text": "test", "request_id": "receipt"}
        pending = {"status": "unconfirmed", "request_id": "receipt"}
        verified = {"status": "read_back_verified", "message_id": "9", "request_id": "receipt"}
        sent = []
        checked = []

        def query(current):
            if current["method"] == "account":
                return {"ok": True, "result": {"scope": scope}}
            self.assertEqual(current["scope"], original_scope)
            if current["method"] == "reply":
                sent.append(current)
                return {"ok": False, "error": interruption}
            self.assertEqual(current["method"], "send_receipt")
            self.assertEqual(current["request_id"], request["request_id"])
            self.assertNotIn("message_id", current)
            checked.append(current)
            return {"ok": True, "result": pending if len(checked) == 1 else verified}

        for interruption in ("browser_call_timed_out", "browser_error"):
            scope = original_scope
            sent.clear()
            checked.clear()
            with self.subTest(interruption=interruption), running_service(query) as path:
                self.assertEqual(call_service(path, request), pending)
                self.assertEqual(call_service(path, request), pending)
                self.assertEqual(call_service(path, request), verified)
                self.assertEqual(call_service(path, request), verified)
                with self.assertRaisesRegex(ValueError, "request_id_already_used"):
                    call_service(path, {**request, "text": "different"})
                scope = "https://example.test/43"
                with self.assertRaisesRegex(ValueError, "messenger_account_changed"):
                    call_service(path, request)
                self.assertEqual(len(sent), 1)
                self.assertEqual(len(checked), 2)

    def test_reply_retry_uses_the_discussion_saved_with_the_original_submission(self):
        account = {"scope": "https://example.test/42"}
        request = {"method": "reply", "chat": "7", "to": "8", "text": "test", "request_id": "discussion"}
        accepted = {"status": "accepted", "message_id": "9", "thread_id": "10", "root_id": "81"}
        calls = []

        def query(current):
            if current["method"] == "account":
                return {"ok": True, "result": account}
            calls.append(current)
            if current["method"] == "reply":
                self.assertNotIn("thread", current)
                return {"ok": True, "result": accepted}
            self.assertEqual(current["method"], "send_receipt")
            self.assertEqual((current["thread"], current["root_id"], current["message_id"]), ("10", "81", "9"))
            return {"ok": True, "result": {**accepted, "status": "read_back_verified"}}

        with running_service(query) as path:
            self.assertEqual(call_service(path, request), accepted)
            self.assertEqual(call_service(path, request)["status"], "read_back_verified")
            self.assertEqual(call_service(path, request)["status"], "read_back_verified")
        self.assertEqual([entry["method"] for entry in calls], ["reply", "send_receipt"])
