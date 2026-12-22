from contextlib import closing
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from one_persona.storage.account_watch import (
    HISTORY_ACCESS_RETRY_SECONDS, HISTORY_RETRY_SECONDS, PUSH_REFRESH_SECONDS, THREAD_HEAD_BATCH_SIZE,
    THREAD_RESCAN_SECONDS, catalog_head_key, deliver_account, initialize_account, inspect_watch_state, queue_history,
    reconcile_feed, record_previews, record_pushes, recover_history, recover_unverified_history, scan_thread_catalog,
    schedule_thread_scans, watch_account,
)
from one_persona.storage.history_watch import open_checkpoint
from one_persona.context_gateway.daemon import scoped_watch_paths


def history_page(position, next_before):
    return {
        "items": [{"id": str(position + 100), "position": position, "message": {}}],
        "next_before": next_before,
        "data_complete": True,
        "missing_positions": [],
    }


class AccountRecoveryTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.db = open_checkpoint(Path(directory.name) / "watch.sqlite3")
        self.addCleanup(self.db.close)
        initialize_account(self.db, "https://example.invalid/123")
        self.scans = {}

    def test_watch_status_reads_catalogue_progress_and_unread_without_writing(self):
        path = Path(self.db.execute("PRAGMA database_list").fetchone()[2])
        with self.db:
            self.db.execute("UPDATE watched_account SET initialized = 1")
            self.db.executemany("""
                INSERT INTO thread_scan (chat_id, baselined, ready, failed, refresh_after)
                VALUES (?, ?, ?, ?, ?)
            """, [("10", 0, 1, 0, None), ("20", 1, 1, 0, "20/70"), ("30", 0, 0, 1, None)])
            self.db.executemany("INSERT INTO catalogued_thread VALUES (?)", [("10/80",), ("20/70",)])
            self.db.executemany("INSERT INTO unread_state VALUES (?, ?)", [
                ("10", '{"unread_count": 3}'),
                ("10/80", '{"unread_count": 1, "read_position": 4}'),
                ("20", '{"unread_count": 0, "red_badge": true}'),
                ("30", '{"unread_count": null}'),
            ])
            queue_history(self.db, "10", 12)
            self.db.execute("INSERT INTO account_outbox (payload) VALUES ('{}')")
        original = path.read_bytes()
        summary = inspect_watch_state(path, include_unread=True)

        self.assertEqual(summary["catalogues"], {
            "tracked": 3, "initial_done": 1, "initial_pending": 2,
            "discovering": 1, "refreshing": 1, "retry": 1, "known_discussions": 2,
        })
        self.assertTrue(summary["initialized"])
        self.assertEqual(summary["scope"], "account")
        self.assertEqual(summary["unread"], {
            "conversations": 1, "discussions": 1, "unknown_counts": 1,
            "items": [
                {"chat_id": "10", "unread_count": 3},
                {"chat_id": "10", "thread_id": "80", "unread_count": 1, "read_position": 4},
            ],
        })
        self.assertEqual(summary["pending"], {"history_streams": 1, "history_positions": 0, "callbacks": 1})
        self.assertEqual(path.read_bytes(), original)

    def test_watch_status_refuses_an_unavailable_path_or_wrong_chat_checkpoint(self):
        path = Path(self.db.execute("PRAGMA database_list").fetchone()[2])
        missing = path.with_name("missing.sqlite3")
        with self.assertRaisesRegex(ValueError, "watch_state_file_unavailable"):
            inspect_watch_state(missing)
        self.assertFalse(missing.exists())

        scoped = path.with_name("watch-40.sqlite3")
        with closing(open_checkpoint(scoped)) as db:
            initialize_account(db, "https://example.invalid/123/chat/40")
        summary = inspect_watch_state(scoped, selected_chat="40")
        self.assertEqual((summary["scope"], summary["chat_id"]), ("chat", "40"))
        self.assertFalse(summary["initialized"])
        with self.assertRaisesRegex(ValueError, "watch_state_chat_mismatch"):
            inspect_watch_state(scoped, selected_chat="41")

    def test_status_and_callback_expose_unread_replies_in_a_discussion_without_a_card(self):
        old = {"chat_id": "10", "id": "80", "last_message_position": 0, "read_position": -1, "unread_count": 0}
        current = {**old, "unread_count": 1, "unread_count_by_position": 1, "unread_count_source": "read_position"}
        with self.db:
            record_previews(self.db, [old], baseline=True, thread_previews=True)
            record_previews(self.db, [current], thread_previews=True)
            record_previews(self.db, [current], thread_previews=True)

        status = inspect_watch_state(Path(self.db.execute("PRAGMA database_list").fetchone()[2]),
                                     include_unread=True)
        self.assertEqual(status["unread"]["discussions"], 1)
        [row] = status["unread"]["items"]
        self.assertEqual((row["unread_count"], row["unread_count_by_position"], row["unread_count_source"]),
                         (1, 1, "read_position"))

        events = []
        deliver_account(self.db, events.append)
        [event] = events
        self.assertEqual((event["type"], event["thread_id"], event["before"]["unread_count"]), ("unread.changed", "80", 0))
        self.assertEqual(event["after"], {k: row[k] for k in event["after"]})

        unknown = {**current, "unread_count": None, "unread_count_by_position": None, "unread_count_source": None}
        with self.db:
            record_previews(self.db, [unknown], thread_previews=True)
        status = inspect_watch_state(Path(self.db.execute("PRAGMA database_list").fetchone()[2]),
                                     include_unread=True)
        self.assertEqual(status["unread"], {"conversations": 0, "discussions": 0, "unknown_counts": 1, "items": []})

    def test_first_head_sweep_batches_conversations_and_supports_an_older_service(self):
        ids = [str(chat) for chat in range(1000, 1000 + THREAD_HEAD_BATCH_SIZE + 1)]
        with self.db:
            self.db.executemany("INSERT INTO thread_scan (chat_id) VALUES (?)", [(chat,) for chat in ids])
        calls = []

        def older_service(request):
            self.assertEqual(request["method"], "thread_heads")
            batch = request["ids"]
            calls.append(len(batch))
            if len(batch) > 50:
                raise ValueError("invalid_preview_chat_ids")
            return {"heads": [{"chat_id": chat, "position": -1} for chat in batch]}

        schedule_thread_scans(self.db, older_service)
        self.assertEqual(calls, [250, 50, 50, 50, 50, 50])
        self.assertEqual(self.db.execute("SELECT sum(baselined) FROM thread_scan").fetchone(), (250,))
        schedule_thread_scans(self.db, older_service)
        self.assertEqual(calls[-1], 1)
        self.assertEqual(self.db.execute("SELECT sum(baselined) FROM thread_scan").fetchone(), (251,))

    def test_reconciliation_refreshes_the_subscription_during_a_long_first_snapshot(self):
        clock = 0
        queried = []
        received = []

        def query(request):
            nonlocal clock
            self.assertEqual(request["method"], "chats")
            index = len(queried) + 1
            queried.append(clock)
            cursor = {"id": str(index), "rankTime": "1"} if index < 3 else None
            result = {"chats": [{"id": str(index), "last_message_position": 1}], "next_cursor": cursor,
                      "cursors": [cursor] if cursor is not None else [], "thread_refs": []}
            clock += PUSH_REFRESH_SECONDS
            return result

        def receive():
            received.append((clock, self.db.execute("SELECT initialized FROM watched_account").fetchone()[0]))
            return {"started": False, "dropped": 0, "events": []}

        with patch("one_persona.storage.account_watch.time.monotonic", side_effect=lambda: clock):
            reconcile_feed(self.db, query, receive_during_scan=receive)
        self.assertEqual(queried, [0, PUSH_REFRESH_SECONDS, 2 * PUSH_REFRESH_SECONDS])
        self.assertEqual(received, [(i * PUSH_REFRESH_SECONDS, 0) for i in (1, 2, 3)])

    def test_long_history_does_not_hold_back_thread_callback(self):
        with self.db:
            self.db.executemany("INSERT INTO message_watch VALUES (?, ?)", [("10", 1), ("20/80", -1)])
            queue_history(self.db, "10", 5)
            queue_history(self.db, "20", 0, thread="80")

        def query(request):
            before = request["before"]
            if request["chat"] == "20":
                self.assertEqual(request["thread"], "80")
                position = 0 if before is None else -1
            else:
                position = 5 if before is None else before - 1
            return history_page(position, position if position >= 0 else None)

        recover_history(self.db, query, 1, self.scans)
        recover_history(self.db, query, 1, self.scans)
        delivered = []
        deliver_account(self.db, delivered.append)

        self.assertEqual(dict(self.db.execute("SELECT * FROM message_watch")), {"10": 1, "20/80": 0})
        self.assertEqual([(event["thread_id"], event["position"]) for event in delivered], [("80", 0)])

    def test_explicit_refusal_after_a_temporary_failure_stays_pending_without_blocking_other_callbacks(self):
        reason = "messenger_history_access_denied (4008)"
        attempts = []
        with self.db:
            self.db.executemany("INSERT INTO message_watch VALUES (?, 1)", [("10",), ("20",)])
            queue_history(self.db, "10", 2)
            queue_history(self.db, "20", 2)

        def query(request):
            chat = request["chat"]
            attempts.append(chat)
            if chat == "20":
                return history_page(2, None)
            raise ValueError(reason if attempts.count("10") > 1 else "history_page_incomplete")

        with patch("one_persona.storage.account_watch.time.time", return_value=1000) as now:
            recover_history(self.db, query, 1, self.scans)
            now.return_value += HISTORY_RETRY_SECONDS
            recover_history(self.db, query, 1, self.scans)
            due = now.return_value + HISTORY_ACCESS_RETRY_SECONDS
            self.assertEqual(self.db.execute("SELECT target_position, retry_at, access_denied FROM pending_history")
                             .fetchone(), (2, due, 1))
            now.return_value = due - 1
            recover_history(self.db, query, 1, self.scans)
            self.assertEqual(attempts, ["10", "20", "10"])
            now.return_value = due
            recover_history(self.db, query, 1, self.scans)
            self.assertEqual(attempts, ["10", "20", "10", "10"])

        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual(dict(self.db.execute("SELECT * FROM message_watch")), {"10": 1, "20": 2})
        self.assertEqual([(row["type"], row["chat_id"]) for row in delivered], [
            ("message.created", "20"), ("watch.chat_gap", "10"), ("watch.chat_gap", "10"),
        ])
        self.assertEqual((delivered[-1]["reason"], delivered[-1]["error"]), ("access_denied", reason))

    def test_isolated_history_gap_does_not_block_callbacks_and_is_retried_after_restart(self):
        path = Path(self.db.execute("PRAGMA database_list").fetchone()[2])
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES ('10', 2)")
            queue_history(self.db, "10", 5)

        def query(request):
            before = request["before"]
            position = 5 if before is None else before - 1
            if position == 4:
                raise ValueError("messenger_request_failed (100000)")
            return {**history_page(position, position), "invalid_positions": [], "history_max_position": position}

        for _ in range(4):
            recover_history(self.db, query, 1, self.scans, include_message=True)

        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual([(event["type"], event["position"]) for event in delivered],
                         [("message.created", 3), ("message.created", 5), ("watch.chat_gap", 4)])
        self.assertEqual(delivered[-1]["error"], "history_position_unverified")
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (5,))
        self.assertEqual(inspect_watch_state(path)["pending"],
                         {"history_streams": 0, "history_positions": 1, "callbacks": 0})

        body = {"content": {"text": "recovered"}}
        requests = []

        def exact_retry(request):
            requests.append(request)
            position = 3 if len(requests) == 1 else 4
            page = history_page(position, position)
            page["items"][0]["message"] = body
            return page

        with closing(open_checkpoint(path)) as reopened:
            due, = reopened.execute("SELECT retry_at FROM unverified_history").fetchone()
            with patch("one_persona.storage.account_watch.time.time", return_value=due):
                recover_unverified_history(reopened, exact_retry, include_message=True)
            self.assertEqual(inspect_watch_state(path)["pending"]["history_positions"], 1)
            with patch("one_persona.storage.account_watch.time.time", return_value=due + HISTORY_RETRY_SECONDS):
                recover_unverified_history(reopened, exact_retry, include_message=True)
                recover_unverified_history(reopened, exact_retry, include_message=True)
            deliver_account(reopened, delivered.append, message_lookup=lambda _: self.fail("already stored"))
            deliver_account(reopened, delivered.append)

        self.assertEqual(requests, [{"method": "messages", "chat": "10", "before": 5, "limit": 1}] * 2)
        self.assertEqual(len(delivered), 4)
        self.assertEqual((delivered[-1]["type"], delivered[-1]["position"], delivered[-1]["message"]),
                         ("message.created", 4, body))
        self.assertEqual(inspect_watch_state(path)["pending"]["history_positions"], 0)

    def test_missing_newest_reply_no_longer_blocks_the_verified_prefix(self):
        key = "10/91"
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES (?, ?)", (key, 1))
            queue_history(self.db, "10", 3, "91")

        def scoped_page(position, *, thread="91", invalid=False):
            page = {**history_page(position, position), "chat_id": "10", "thread_id": thread, "root_id": thread,
                    "history_max_position": position, "head_verified": None, "invalid_positions": []}
            if invalid:
                page.update(items=[], invalid_positions=[position])
            return page

        def query(request):
            before = request["before"]
            if before is not None:
                self.assertLessEqual(before, 3)
                return scoped_page(before - 1)
            if request["limit"] > 1:
                raise ValueError("messenger_request_failed (100000)")
            self.assertIs(request["include_thread_head_on_error"], True)
            return {**scoped_page(3), "items": [], "data_complete": False, "head_verified": False,
                    "missing_positions": [3], "next_before": None}

        for _ in range(5):
            recover_history(self.db, query, 2, self.scans, include_message=True)
        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual([(event["type"], event["thread_id"], event["position"]) for event in delivered],
                         [("message.created", "91", 2), ("watch.chat_gap", "91", 3)])
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (3,))
        self.assertIsNone(self.db.execute("SELECT 1 FROM pending_history").fetchone())
        due, = self.db.execute("SELECT retry_at FROM unverified_history WHERE chat_id=? AND position=3", (key,)).fetchone()

        def retry(request, *, thread, invalid):
            self.assertEqual(request, {"method": "messages", "chat": "10", "thread": "91", "before": 4, "limit": 1})
            return scoped_page(3, thread=thread, invalid=invalid)

        with patch("one_persona.storage.account_watch.time.time", return_value=due):
            recover_unverified_history(self.db, lambda request: retry(request, thread="92", invalid=False))
        self.assertEqual(self.db.execute("SELECT chat_id, position FROM unverified_history").fetchall(), [(key, 3)])

        with patch("one_persona.storage.account_watch.time.time", return_value=due + HISTORY_RETRY_SECONDS):
            recover_unverified_history(self.db, lambda request: retry(request, thread="91", invalid=True))
        self.assertIsNone(self.db.execute("SELECT 1 FROM unverified_history").fetchone())
        deliver_account(self.db, delivered.append)
        self.assertEqual(len(delivered), 2)

    def test_missing_entity_with_verified_position_is_reported_without_losing_other_messages(self):
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES ('10', 2)")
            queue_history(self.db, "10", 4)

        page = history_page(4, None)
        page["items"].append({"id": "103", "position": 3, "message": None})
        page.update(data_complete=False, positions_complete=True, missing_message_ids=["103"])
        recover_history(self.db, lambda _: page, 5, self.scans)
        delivered = []
        deliver_account(self.db, delivered.append)

        self.assertEqual([(event["type"], event["position"]) for event in delivered],
                         [("message.created", 4), ("watch.chat_gap", 3)])
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (4,))
        self.assertEqual(self.db.execute("SELECT position FROM unverified_history").fetchone(), (3,))

    def test_recovered_message_snapshot_is_committed_and_replayed_after_restart(self):
        body = {"sender_id": "21", "content": {"text": "saved message"}, "is_recalled": False}
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES ('10/80', 0)")
            queue_history(self.db, "10", 1, thread="80")

        def query(request):
            self.assertEqual((request["chat"], request["thread"]), ("10", "80"))
            page = history_page(1, None)
            page["items"][0]["message"] = body
            return page

        recover_history(self.db, query, 20, self.scans, include_message=True)
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (1,))
        saved, = self.db.execute("SELECT message FROM message_outbox").fetchone()
        self.assertEqual(json.loads(saved), body)

        rejected = []

        def fail(event):
            rejected.append(event)
            raise OSError("callback unavailable")

        def unused(_):
            self.fail("a stored creation must not query the current body")

        with self.assertRaisesRegex(OSError, "callback unavailable"):
            deliver_account(self.db, fail, message_lookup=unused)

        path = Path(self.db.execute("PRAGMA database_list").fetchone()[2])
        with closing(open_checkpoint(path)) as reopened:
            delivered = []
            deliver_account(reopened, delivered.append, message_lookup=unused)
            self.assertEqual(delivered, rejected)
            self.assertEqual((delivered[0]["thread_id"], delivered[0]["message"]), ("80", body))
            self.assertIsNone(reopened.execute("SELECT * FROM message_outbox").fetchone())

    def test_edit_retries_use_the_verified_revision_and_pin_missing_body(self):
        base = {"type": "message.pushed", "chat_id": "10", "message_id": "101", "position": 1,
                "is_edited": True}
        record_pushes(self.db, lambda _: {"chats": []}, [
            {**base, "updated_at": 101}, {**base, "updated_at": 102},
        ])
        revision = {"is_edited": None, "updated_at": "102", "content": {"text": "new revision"}}
        lookups = []

        def lookup(request):
            lookups.append(request)
            return {"chat_id": "10", "id": "101", "message": revision}

        first_delivery = []

        def deliver(event):
            first_delivery.append(event)
            if event["updated_at"] == 102:
                raise OSError("callback unavailable")

        with self.assertRaisesRegex(OSError, "callback unavailable"):
            deliver_account(self.db, deliver, message_lookup=lookup)
        self.assertIsNone(first_delivery[0]["message"])
        self.assertEqual(first_delivery[1]["message"], revision)
        self.assertEqual(lookups, [{"method": "message", "chat": "10", "id": "101"}] * 2)

        retried = []
        deliver_account(self.db, retried.append, message_lookup=lambda _: self.fail("revision already saved"))
        self.assertEqual(retried, first_delivery[1:])

    def test_new_hint_is_retained_when_an_older_scan_finishes(self):
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES ('10', 0)")
            queue_history(self.db, "10", 3)
        head = 3

        def query(request):
            before = request["before"]
            position = head if before is None else before - 1
            return history_page(position, position if position > 0 else None)

        recover_history(self.db, query, 1, self.scans)
        head = 4
        with self.db:
            queue_history(self.db, "10", head)
        for _ in range(3):
            recover_history(self.db, query, 1, self.scans)

        self.assertEqual(self.db.execute("SELECT target_position FROM pending_history").fetchone(), (4,))
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (3,))

        for _ in range(2):
            recover_history(self.db, query, 1, self.scans)

        self.assertIsNone(self.db.execute("SELECT target_position FROM pending_history").fetchone())
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchone(), (4,))

    def test_restart_recovers_thread_first_seen_in_later_feed_page(self):
        restarted = False
        cursor = {"id": "10", "rankTime": "1"}

        def query(request):
            if request["method"] == "chats":
                self.assertTrue(request["include_threads"])
                if request["cursor"] is None:
                    return {
                        "chats": [{"id": "10", "last_message_position": 1}],
                        "cursors": [cursor], "next_cursor": cursor,
                        "thread_refs": [{"chat": "10", "thread": "80"}],
                    }
                self.assertEqual(request["cursor"], cursor)
                return {
                    "chats": [], "cursors": [], "next_cursor": None,
                    "thread_refs": [{"chat": "10", "thread": "81"}] if restarted else [],
                }
            if request["method"] == "thread_previews":
                return {"threads": [{
                    "id": ref["thread"], "chat_id": ref["chat"],
                    "last_message_position": -1 if ref["thread"] == "80" else 1,
                    "unread_count": 0 if ref["thread"] == "80" else 2,
                } for ref in request["threads"]]}
            self.assertEqual(request["method"], "messages")
            self.assertEqual((request["chat"], request["thread"]), ("10", "81"))
            self.assertIsNone(request["before"])
            page = history_page(1, None)
            page["items"] += history_page(0, None)["items"] + history_page(-1, None)["items"]
            return page

        reconcile_feed(self.db, query)
        self.assertEqual(dict(self.db.execute("SELECT * FROM message_watch")), {"10": 1, "10/80": -1})
        self.assertIsNone(self.db.execute("SELECT * FROM pending_history").fetchone())
        restarted = True
        reconcile_feed(self.db, query)
        self.assertEqual(self.db.execute("SELECT chat_id, target_position FROM pending_history").fetchall(), [("10/81", 1)])

        recover_history(self.db, query, 20, self.scans)
        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual([(event["thread_id"], event["position"]) for event in delivered], [("81", -1), ("81", 0), ("81", 1)])

    def test_catalog_rechecks_old_thread_without_feed_card_after_restart(self):
        first_scan = True

        def query(request):
            if request["method"] == "chats":
                return {
                    "chats": [{"id": "10", "last_message_position": 100}], "thread_refs": [],
                    "cursors": [], "next_cursor": None,
                }
            if request["method"] == "thread_heads":
                return {"heads": [{"chat_id": "10", "id": "90", "position": 9}]}
            if request["method"] == "threads":
                self.assertTrue(first_scan, "unchanged catalogs must refresh known discussions by ID")
                self.assertTrue(request["by_position"])
                if request["before"] is None:
                    thread, head, next_before = "90", 0, 8
                else:
                    self.assertEqual(request["before"], 8)
                    thread, head, next_before = "70", 1, None
                return {
                    "items": [{"chat_id": "10", "id": thread, "last_message_position": head}],
                    "next_before": next_before, "data_complete": True, "missing_positions": [],
                }
            if request["method"] == "thread_previews":
                self.assertFalse(first_scan)
                self.assertEqual(request["threads"], [{"chat": "10", "thread": "70"}, {"chat": "10", "thread": "90"}])
                return {"threads": [
                    {"chat_id": "10", "id": "70", "last_message_position": 2},
                    {"chat_id": "10", "id": "90", "last_message_position": 0},
                ]}
            self.assertEqual((request["method"], request["thread"]), ("messages", "70"))
            self.assertIsNone(request["before"])
            return history_page(2, None)

        reconcile_feed(self.db, query)
        scan_thread_catalog(self.db, query)
        saved = self.db.execute("SELECT before_position FROM thread_scan").fetchone()
        self.assertEqual(saved, (8,))
        # A restart refreshes the feed and resumes the saved catalog cursor.
        reconcile_feed(self.db, query)
        scan_thread_catalog(self.db, query)
        self.assertIsNone(self.db.execute("SELECT * FROM pending_history").fetchone())

        first_scan = False
        reconcile_feed(self.db, query)
        scan_thread_catalog(self.db, query)
        recover_history(self.db, query, 20, self.scans)
        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual([(event["thread_id"], event["position"]) for event in delivered], [("70", 2)])

    def timeline_catalog(self, threads):
        head = {"chat_id": "10", "id": None, "position": None, "history_mode": "messages",
                "last_message_id": "m9999", "last_message_position": 9999}

        def query(request):
            if request["method"] == "chats":
                return {"chats": [{"id": "10", "last_message_position": 9999}], "thread_refs": [],
                        "cursors": [], "next_cursor": None}
            if request["method"] == "thread_heads":
                return {"heads": [head]}
            if request["method"] == "threads":
                self.assertFalse(request["by_position"])
                return threads(request["before"])
            raise AssertionError(request)

        reconcile_feed(self.db, query)
        for _ in range(30):
            scan_thread_catalog(self.db, query)
            if self.db.execute("SELECT ready FROM thread_scan").fetchone() == (0,):
                break
        return self.db.execute("SELECT ready, baselined, failed, before_position, scan_top FROM thread_scan").fetchone()

    def test_a_timeline_catalog_stops_below_the_newest_messages(self):
        asked = []

        def threads(before):
            asked.append(before)
            cursor = (before or 10000) - 250
            return {"items": [], "next_before": cursor, "history_max_position": (before or 10000) - 1,
                    "data_complete": True, "missing_positions": []}

        self.assertEqual(self.timeline_catalog(threads), (0, 1, 0, None, None))
        self.assertEqual(asked, [None, *range(9750, 7999, -250)])

    def test_a_timeline_catalog_ends_where_the_account_can_no_longer_read(self):
        def threads(before):
            if before is not None and before < 9500:
                raise ValueError("messenger_request_failed (100000)")
            return {"items": [{"chat_id": "10", "id": "70", "last_message_position": 1}],
                    "next_before": (before or 10000) - 250, "history_max_position": 9999,
                    "data_complete": True, "missing_positions": []}

        self.assertEqual(self.timeline_catalog(threads), (0, 1, 0, None, None))
        self.assertEqual(self.db.execute("SELECT stream FROM catalogued_thread").fetchall(), [("10/70",)])

    def test_catalog_rediscovers_when_hidden_head_moves_or_full_check_is_due(self):
        head = {"chat_id": "10", "id": "90", "position": 9, "last_thread_id": "90", "last_thread_position": 9}
        with self.db:
            self.db.execute("INSERT INTO catalogued_thread VALUES ('10/90')")
        for current, age in (
            ({**head, "last_thread_id": "91", "last_thread_position": 10}, 0),
            (head, THREAD_RESCAN_SECONDS + 1),
        ):
            with self.subTest(current=current, age=age):
                now = time.time()
                with self.db:
                    self.db.execute("""
                        INSERT OR REPLACE INTO thread_scan (chat_id, baselined, catalog_head, catalog_verified_at)
                        VALUES ('10', 1, ?, ?)
                    """, (catalog_head_key(head), now - age))

                def query(request):
                    if request["method"] == "thread_heads":
                        return {"heads": [current]}
                    self.assertEqual(request["method"], "threads")
                    self.assertIsNone(request["before"])
                    return {"items": [], "next_before": None, "data_complete": True, "missing_positions": []}

                scan_thread_catalog(self.db, query)
                saved = self.db.execute("SELECT catalog_head, catalog_verified_at FROM thread_scan").fetchone()
                self.assertEqual(saved[0], catalog_head_key(current))
                self.assertGreaterEqual(saved[1], now)

    def test_catalog_rechecks_a_topic_group_previously_marked_empty(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id, baselined) VALUES ('10', 1)")
        calls = []

        def query(request):
            calls.append(request["method"])
            if request["method"] == "thread_heads":
                return {"heads": [{"chat_id": "10", "id": None, "position": 0, "history_mode": "threads"}]}
            self.assertEqual(request["chat"], "10")
            self.assertFalse(request["by_position"])
            raise ValueError("messenger_history_access_denied (4040)")

        with patch("one_persona.storage.account_watch.time.time", return_value=1000):
            scan_thread_catalog(self.db, query)
            scan_thread_catalog(self.db, query)
        self.assertEqual(calls, ["thread_heads", "threads"])
        saved = self.db.execute("SELECT baselined, failed, next_at FROM thread_scan").fetchone()
        self.assertEqual(saved, (0, 1, 1000 + HISTORY_ACCESS_RETRY_SECONDS))
        events = []
        deliver_account(self.db, events.append)
        self.assertEqual(len(events), 1)
        self.assertEqual((events[0]["operation"], events[0]["reason"], events[0]["error"]),
                         ("threads", "access_denied", "messenger_history_access_denied (4040)"))

    def test_ordinary_chat_with_an_unknown_head_discovers_and_refreshes_discussions(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id, baselined) VALUES ('10', 1)")
        head = {"chat_id": "10", "id": None, "position": None, "history_mode": "messages",
                "last_message_id": "100", "last_message_position": 12}
        thread = {"chat_id": "10", "id": "80", "last_message_position": 0, "unread_count": 0}
        calls = []

        def query(request):
            method = request["method"]
            calls.append(method)
            if method == "thread_heads":
                return {"heads": [head]}
            if method == "threads":
                self.assertFalse(request["by_position"])
                return {"items": [thread], "next_before": None, "data_complete": True, "missing_positions": []}
            self.assertEqual(request["threads"], [{"chat": "10", "thread": "80"}])
            return {"threads": [{**thread, "last_message_position": 1, "unread_count": 1}]}

        scan_thread_catalog(self.db, query)
        self.assertEqual(self.db.execute("SELECT stream FROM catalogued_thread").fetchall(), [("10/80",)])
        self.assertEqual(self.db.execute("SELECT last_position FROM message_watch").fetchall(), [(0,)])
        self.assertIsNone(self.db.execute("SELECT * FROM pending_history").fetchone())
        with self.db:
            self.db.execute("UPDATE thread_scan SET next_at = 0")
        scan_thread_catalog(self.db, query)
        self.assertEqual(calls, ["thread_heads", "threads", "thread_heads", "thread_previews"])
        self.assertEqual(self.db.execute("SELECT chat_id, target_position FROM pending_history").fetchall(), [("10/80", 1)])

    def test_incomplete_preview_batch_preserves_progress_and_refreshes_remaining_threads(self):
        head = {"chat_id": "10", "id": "150", "position": 50}
        with self.db:
            self.db.executemany("INSERT INTO catalogued_thread VALUES (?)",
                                [(f"10/{thread}",) for thread in range(100, 151)] + [("100/999",)])
            self.db.execute("""
                INSERT INTO thread_scan (chat_id, baselined, catalog_head, catalog_verified_at)
                VALUES ('10', 1, ?, ?)
            """, (catalog_head_key(head), time.time()))

        batches = []

        def query(request):
            if request["method"] == "thread_heads":
                return {"heads": [head]}
            self.assertEqual(request["method"], "thread_previews")
            batches.append([pair["thread"] for pair in request["threads"]])
            self.assertTrue(all(pair["chat"] == "10" for pair in request["threads"]))
            return {"threads": [{"id": thread, "chat_id": "10", "last_message_position": 0}
                                for thread in batches[-1] if thread != "101"]}

        scan_thread_catalog(self.db, query)
        self.assertEqual(self.db.execute("SELECT refresh_after FROM thread_scan").fetchone(), ("10/149",))
        scan_thread_catalog(self.db, query)
        self.assertEqual([len(batch) for batch in batches], [50, 1])
        self.assertEqual(batches[-1], ["150"])
        self.assertEqual(self.db.execute("SELECT ready, refresh_after, failed FROM thread_scan").fetchone(), (0, None, 1))
        self.assertEqual(self.db.execute("SELECT count(*) FROM pending_history WHERE chat_id='10/150'").fetchone(), (1,))
        self.assertEqual(self.db.execute("SELECT count(*) FROM account_outbox").fetchone(), (1,))

    def test_catalog_resets_cursor_when_switching_from_positions_to_timeline(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id, before_position, ready) VALUES ('10', 8, 1)")

        def query(request):
            self.assertEqual(request["method"], "threads")
            if request["by_position"]:
                self.assertEqual(request["before"], 8)
                raise ValueError("thread_positions_unavailable")
            self.assertIsNone(request["before"])
            return {"items": [], "next_before": None, "data_complete": True, "missing_positions": []}

        scan_thread_catalog(self.db, query)
        row = self.db.execute("SELECT ready, before_position, by_position FROM thread_scan").fetchone()
        self.assertEqual(row, (1, None, 0))
        scan_thread_catalog(self.db, query)
        self.assertEqual(self.db.execute("SELECT baselined FROM thread_scan").fetchone(), (1,))
        self.assertEqual(self.db.execute("SELECT count(*) FROM account_outbox").fetchone(), (0,))

    def test_catalog_retains_verified_discussions_from_a_partial_positional_page(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id, before_position, ready) VALUES ('10', 8, 1)")

        def query(request):
            self.assertEqual(request["chat"], "10")
            if request["by_position"]:
                self.assertEqual(request["before"], 8)
                return {
                    "items": [{"id": "80", "chat_id": "10", "last_message_position": 3}],
                    "next_before": 6, "data_complete": False, "missing_positions": [7],
                }
            self.assertIsNone(request["before"])
            return {
                "items": [{"id": "90", "chat_id": "10", "last_message_position": 4}],
                "next_before": None, "data_complete": True, "missing_positions": [],
            }

        scan_thread_catalog(self.db, query)
        saved = self.db.execute("SELECT before_position, by_position, baselined FROM thread_scan").fetchone()
        self.assertEqual(saved, (None, 0, 0))
        self.assertEqual(self.db.execute("SELECT * FROM catalogued_thread").fetchall(), [("10/80",)])
        scan_thread_catalog(self.db, query)
        self.assertEqual(self.db.execute("SELECT baselined FROM thread_scan").fetchone(), (1,))
        self.assertEqual(dict(self.db.execute("SELECT * FROM message_watch")), {"10/80": 3, "10/90": 4})

    def test_topic_group_walks_native_catalogue_first(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id) VALUES ('10')")
        calls = []

        def query(request):
            if request["method"] == "thread_heads":
                return {"heads": [{"chat_id": "10", "id": "90", "position": 90, "history_mode": "threads"}]}
            cursor = request["before"]
            calls.append((request["by_position"], cursor))
            topic, next_before = ("90", 90) if cursor is None else ("70", None)
            return {
                "items": [{"id": topic, "chat_id": "10", "last_message_position": -1}],
                "next_before": next_before, "data_complete": True, "missing_positions": [],
            }

        scan_thread_catalog(self.db, query)
        scan_thread_catalog(self.db, query)
        self.assertEqual(calls, [(False, None), (False, 90)])
        self.assertEqual(self.db.execute("SELECT baselined, by_position FROM thread_scan").fetchone(), (1, 0))
        self.assertEqual(self.db.execute("SELECT count(*) FROM catalogued_thread").fetchone(), (2,))

    def test_topic_group_retains_partial_native_list_and_attempts_alternate_once(self):
        with self.db:
            self.db.execute("INSERT INTO thread_scan (chat_id) VALUES ('10')")

        def query(request):
            if request["method"] == "thread_heads":
                return {"heads": [{"chat_id": "10", "id": "90", "position": 90, "history_mode": "threads"}]}
            self.assertIsNone(request["before"])
            if request["by_position"]:
                raise ValueError("thread_positions_unavailable")
            return {
                "items": [{"id": "90", "chat_id": "10", "last_message_position": 2}],
                "next_before": 90, "data_complete": False, "missing_positions": [89],
            }

        scan_thread_catalog(self.db, query)
        saved = self.db.execute("SELECT before_position, by_position, fallback_used FROM thread_scan").fetchone()
        self.assertEqual(saved, (None, 1, 1))
        self.assertEqual(self.db.execute("SELECT * FROM catalogued_thread").fetchall(), [("10/90",)])
        scan_thread_catalog(self.db, query)
        self.assertEqual(self.db.execute("SELECT by_position, failed, baselined FROM thread_scan").fetchone(), (1, 1, 0))
        self.assertEqual(self.db.execute("SELECT count(*) FROM account_outbox").fetchone(), (1,))

    def test_topic_mode_drops_old_timeline_scan_and_preserves_thread_push(self):
        with self.db:
            self.db.executemany("INSERT INTO message_watch VALUES (?, ?)", [("10", 0), ("10/80", -1)])
            queue_history(self.db, "10", 3)
        recover_history(self.db, lambda request: history_page(3, 3), 1, self.scans)
        self.assertIn("10", self.scans)

        def query(request):
            if request["method"] == "chat_previews":
                return {"chats": [{"id": "10", "history_mode": "threads", "last_message_position": 4}]}
            if request["method"] == "thread_previews":
                return {"threads": []}
            self.assertEqual((request["chat"], request.get("thread")), ("10", "80"))
            return history_page(0, None)

        record_pushes(self.db, query, [
            {"type": "message.pushed", "chat_id": "10", "position": 4, "thread_id": "80", "thread_position": 0},
        ])
        self.assertEqual(self.db.execute("SELECT chat_id FROM pending_history").fetchall(), [("10/80",)])
        recover_history(self.db, query, 1, self.scans)

        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual(self.scans, {})
        self.assertEqual([(e["type"], e["thread_id"], e["position"]) for e in delivered], [("message.created", "80", 0)])
        self.assertEqual(dict(self.db.execute("SELECT * FROM message_watch")), {"10": 0, "10/80": 0})

    def test_updates_below_the_watermark_are_retried_and_deduplicated(self):
        with self.db:
            self.db.execute("INSERT INTO message_watch VALUES ('10', 20)")
            self.db.execute("INSERT INTO message_watch VALUES ('10/80', 8)")

        base = {"type": "message.pushed", "chat_id": "10", "message_id": "101", "position": 4,
                "thread_id": "80", "thread_position": 2}
        first = {**base, "is_edited": True, "updated_at": 101}
        second = {**first, "updated_at": 102}
        recalled = {**second, "is_recalled": True, "updated_at": 103}
        deleted = {**recalled, "is_deleted": True, "updated_at": 104}
        events = [first, first, second, recalled, {**recalled, "updated_at": 105}, deleted]

        def query(request):
            return {"chats": []} if request["method"] == "chat_previews" else {"threads": []}

        record_pushes(self.db, query, events)
        self.assertEqual(self.db.execute("SELECT count(*) FROM pending_history").fetchone(), (0,))
        rejected = []

        def fail(event):
            rejected.append(event)
            raise OSError("callback unavailable")

        with self.assertRaisesRegex(OSError, "callback unavailable"):
            deliver_account(self.db, fail)
        delivered = []
        deliver_account(self.db, delivered.append)
        self.assertEqual(rejected, delivered[:1])
        self.assertEqual([item["change"] for item in delivered], ["edited", "edited", "recalled", "deleted"])
        self.assertTrue(all(item["type"] == "message.updated" and item["thread_position"] == 2 for item in delivered))
        self.assertEqual(len({item["event_id"] for item in delivered}), 4)
        record_pushes(self.db, query, events)
        deliver_account(self.db, lambda item: self.fail(f"duplicate event {item['event_id']}"))

    def test_scoped_reconciliation_only_catalogues_selected_chat_without_feed_card(self):
        def query(request):
            self.assertEqual(request, {"method": "chat_previews", "ids": ["10"], "include_history_head": True})
            return {"chats": [
                {"id": "10", "history_mode": "threads"}, {"id": "20", "last_message_position": 100},
            ]}

        reconcile_feed(self.db, query, selected_chat="10")
        self.assertEqual(self.db.execute("SELECT chat_id FROM thread_scan").fetchall(), [("10",)])
        self.assertEqual(self.db.execute("SELECT chat_id FROM thread_groups").fetchall(), [("10",)])
        self.assertEqual(self.db.execute("SELECT chat_id FROM unread_state").fetchall(), [("10",)])
        record_pushes(self.db, query, [
            {"type": "message.pushed", "chat_id": "20", "position": 2},
            {"type": "message.pushed", "chat_id": "10", "position": 5},
        ], selected_chat="10")
        self.assertIsNone(self.db.execute("SELECT * FROM pending_history").fetchone())
        self.assertEqual(self.db.execute("SELECT chat_id FROM thread_scan").fetchall(), [("10",)])

    def test_scoped_upgrade_keeps_legacy_chat_progress_and_pending_event(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "service.sock"
            previous = path.with_name("older.sqlite3")
            with closing(sqlite3.connect(previous)) as old:
                old.executescript("""
                    CREATE TABLE message_watch (chat_id TEXT PRIMARY KEY, last_position INTEGER NOT NULL);
                    CREATE TABLE message_outbox (chat_id TEXT NOT NULL, message_id TEXT NOT NULL,
                        position INTEGER NOT NULL, PRIMARY KEY (chat_id, message_id));
                """)
                with old:
                    old.executemany("INSERT INTO message_watch VALUES (?, ?)", [("10", 1), ("10/80", 4), ("20", 2)])
                    old.executemany("INSERT INTO message_outbox VALUES (?, ?, ?)", [
                        ("10", "101", 1), ("10/80", "801", 4), ("20", "201", 2),
                    ])
                checkpoint, legacy = scoped_watch_paths(path, previous, "10")
                self.assertEqual((checkpoint.name, legacy), ("older-10.sqlite3", previous))
                with closing(open_checkpoint(checkpoint)) as target:
                    initialize_account(target, "https://example.invalid/123/chat/10", "10", previous)

                    def query(request):
                        if request["method"] == "chat_previews":
                            return {"chats": [{"id": "10", "history_mode": "messages", "last_message_position": 2}]}
                        self.assertEqual(request["method"], "messages")
                        self.assertEqual(request["chat"], "10")
                        return history_page(2, None)

                    reconcile_feed(target, query, selected_chat="10")
                    recover_history(target, query, 1, {})
                    delivered = []
                    deliver_account(target, delivered.append)
                    self.assertEqual([e["event_id"] for e in delivered],
                                     ["message.created/10/101", "message.created/10/102"])
                    initialize_account(target, "https://example.invalid/123/chat/10", "10", previous)
                    self.assertEqual(target.execute("SELECT * FROM message_watch").fetchall(), [("10", 2)])
                    self.assertIsNone(target.execute("SELECT * FROM message_outbox").fetchone())
                self.assertEqual(old.execute("SELECT count(*) FROM message_outbox").fetchone(), (3,))
            with closing(open_checkpoint(previous)) as migrated:
                self.assertEqual(migrated.execute("SELECT count(*), count(message) FROM message_outbox").fetchone(),
                                 (3, 0))

    def test_scoped_watch_rechecks_the_main_head_without_push_events(self):
        polls = 0
        previews = 0

        def query(request):
            nonlocal polls, previews
            method = request["method"]
            if method == "account":
                return {"scope": "https://example.invalid/123"}
            if method == "push_drain":
                self.assertEqual(request["chat"], "10")
                polls += 1
                return {"started": polls == 1, "dropped": 0, "events": []}
            if method == "chat_previews":
                self.assertEqual(request["ids"], ["10"])
                self.assertTrue(request["include_history_head"])
                previews += 1
                return {"chats": [{"id": "10", "history_mode": "messages", "last_message_position": previews}]}
            if method == "thread_heads":
                return {"heads": [{"chat_id": "10", "position": -1}]}
            if method == "push_stop":
                return {"stopped": True}
            self.assertEqual((method, request["chat"]), ("messages", "10"))
            return history_page(previews, None)

        delivered = []
        with TemporaryDirectory() as directory, patch("one_persona.storage.account_watch.time.sleep", side_effect=[None, StopIteration]):
            with self.assertRaises(StopIteration):
                watch_account(Path(directory) / "state.sqlite3", query, delivered.append, 20, 1, selected_chat="10")

        self.assertEqual(polls, 3)
        self.assertEqual([e["event_id"] for e in delivered], ["message.created/10/102"])

    def test_first_snapshot_preserves_an_observed_message_already_in_the_baseline(self):
        scope = "https://example.invalid/123"
        event = {"type": "message.pushed", "event_id": "observed", "chat_id": "10",
                 "message_id": "101", "position": 1}
        drains = 0

        def query(request):
            nonlocal drains
            method = request["method"]
            if method == "account":
                return {"scope": scope}
            if method == "push_drain":
                self.assertTrue(request["retain_batch"])
                drains += 1
                if drains == 1:
                    return {"started": True, "dropped": 0, "events": [], "retained": True}
                return {"started": False, "dropped": 0, "events": [event], "retained": True, "batch_id": "a" * 32}
            if method == "chat_previews":
                return {"chats": [{"id": "10", "history_mode": "messages", "last_message_position": 1}]}
            self.assertEqual(method, "thread_heads")
            return {"heads": [{"chat_id": "10", "position": -1}]}

        delivered = []
        with TemporaryDirectory() as directory, patch("one_persona.storage.account_watch.time.sleep", side_effect=StopIteration):
            state = Path(directory) / "watch.sqlite3"
            with self.assertRaises(StopIteration):
                watch_account(state, query, delivered.append, 20, 1, selected_chat="10")
        self.assertEqual(drains, 2)
        self.assertEqual(delivered, [event])

    def test_persisted_push_survives_failed_reconciliation_and_watcher_restart(self):
        scope = "https://example.invalid/123"
        event = {"type": "message.pushed", "event_id": "observed", "chat_id": "10",
                 "message_id": "100", "position": 1, "thread_id": "80", "thread_position": 0}
        batch = "a" * 32
        subscriptions = []
        restarted = False

        def query(request):
            method = request["method"]
            if method == "account":
                return {"scope": scope}
            if method == "push_drain":
                self.assertTrue(request["retain_batch"])
                subscriptions.append(request["subscription"])
                if not restarted:
                    self.assertNotIn("acknowledged_batch", request)
                    return {"started": True, "dropped": 0, "events": [event], "retained": True, "batch_id": batch}
                self.assertEqual(request["acknowledged_batch"], batch)
                return {"started": False, "dropped": 0, "events": [], "retained": True}
            if not restarted:
                self.assertEqual(method, "chat_previews")
                raise ValueError("browser_call_failed")
            if method == "chat_previews":
                return {"chats": [{"id": "10", "history_mode": "threads", "last_message_position": 1}]}
            if method == "thread_previews":
                return {"threads": [{"id": "80", "chat_id": "10", "last_message_position": 0}]}
            self.assertEqual((method, request["thread"]), ("messages", "80"))
            return history_page(0, None)

        delivered = []
        with TemporaryDirectory() as directory:
            state = Path(directory) / "watch.sqlite3"
            with closing(open_checkpoint(state)) as db:
                initialize_account(db, scope + "/chat/10")
                with db:
                    db.execute("UPDATE watched_account SET initialized = 1")
                    db.execute("INSERT INTO message_watch VALUES ('10/80', -1)")
                    db.execute("INSERT INTO catalogued_thread VALUES ('10/80')")
                    db.execute("INSERT INTO thread_scan (chat_id, ready, baselined, next_at) VALUES ('10', 1, 1, ?)",
                               (time.time() + 3600,))

            with patch("one_persona.storage.account_watch.time.sleep", side_effect=StopIteration), self.assertRaises(StopIteration):
                watch_account(state, query, delivered.append, 20, 1, selected_chat="10")
            self.assertEqual(delivered, [])
            with closing(open_checkpoint(state)) as db:
                self.assertEqual(db.execute("SELECT batch_id FROM pending_push_batch").fetchone(), (batch,))

            restarted = True
            with patch("one_persona.storage.account_watch.time.sleep", side_effect=StopIteration), self.assertRaises(StopIteration):
                watch_account(state, query, delivered.append, 20, 1, selected_chat="10")
            with closing(open_checkpoint(state)) as db:
                self.assertIsNone(db.execute("SELECT batch_id FROM pending_push_batch").fetchone())
        self.assertEqual(subscriptions, [subscriptions[0], subscriptions[0]])
        self.assertEqual([e["event_id"] for e in delivered], ["message.created/10/100"])
