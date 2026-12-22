from contextlib import closing, redirect_stderr, redirect_stdout
from io import BytesIO, StringIO
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch

from one_persona.storage.account_watch import feed_snapshot
from one_persona.storage.history_archive import (
    archive_json, archive_request, initialize_account_history, open_archive_db, open_history_archive, reusable_page,
)
from one_persona.context_gateway.daemon import archive_account, archive_history_results, call_service, discover_chat_feed_threads, encode, stream_all


def unread_page(read_position, ids, next_before):
    return {
        "read_position": read_position,
        "items": [{"id": message_id} for message_id in ids],
        "next_before": next_before,
        "data_complete": True,
        "missing_positions": [],
        "invalid_positions": [],
    }


class FeedPaginationTest(unittest.TestCase):
    def test_account_feed_keeps_the_cursor_and_boxes_when_a_large_page_fails(self):
        cursor = {"id": "7", "rankTime": "100"}
        requests = []

        def fetch(request):
            feed, box = request.get("feed", "inbox"), request.get("box")
            before, limit = request["cursor"], request["limit"]
            requests.append((feed, box, before, limit))
            first = (feed, box, before) == ("inbox", None, None)
            if feed == "inbox" and before == cursor and limit == 200:
                raise ValueError("limit_out_of_range")
            chat = {("inbox", None, True): "7", ("inbox", None, False): "8", ("inbox", "30", True): "9"}.get(
                (feed, box, before is None))
            return {"feed": feed, "box": box, "box_ids": ["30"] if first else [],
                    "chats": [{"id": chat}] if chat else [], "next_cursor": cursor if first else None,
                    "thread_refs": [{"chat": "8", "thread": "80"}] if before == cursor else [],
                    "cursors": [cursor] if first else []}

        chats, threads = feed_snapshot(fetch)
        self.assertEqual(list(chats), ["7", "8", "9"])
        self.assertEqual(threads, {("8", "80")})
        self.assertEqual(requests, [("inbox", None, None, 200), ("inbox", None, cursor, 200),
                                    ("inbox", None, cursor, 50), ("inbox", "30", None, 50),
                                    ("done", None, None, 50), ("expired", None, None, 50)])

    def test_discussion_feed_reduces_the_page_size_at_the_same_cursor(self):
        scope = "https://example.test/42"
        cursor = {"id": "80", "rankTime": "100"}
        calls = []

        def fetch(request):
            self.assertEqual((request["thread_chat"], request["scope"]), ("7", scope))
            source = request.get("feed", "inbox")
            calls.append((source, request["limit"], request["cursor"]))
            if source == "inbox" and request["cursor"] is None:
                return {"feed": source, "box_ids": [], "cursors": [cursor], "next_cursor": cursor,
                        "thread_refs": [{"chat": "7", "thread": "80"}]}
            if request["limit"] == 200:
                raise ValueError("browser_call_timed_out")
            refs = [{"chat": "7", "thread": "81"}] if source == "inbox" else []
            return {"feed": source, "box_ids": [], "cursors": [], "next_cursor": None, "thread_refs": refs}

        self.assertEqual(list(discover_chat_feed_threads(fetch, scope, "7")), ["80", "81"])
        self.assertEqual(calls, [("inbox", 200, None), ("inbox", 200, cursor), ("inbox", 50, cursor),
                                 ("done", 50, None), ("expired", 50, None)])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_chats_and_thread_cards_are_deduplicated_within_their_own_records(self, call):
        scope = "https://example.test/42"
        chat = {"id": "19", "type": "group", "unread_count": 1}
        thread = {"id": "19", "type": "thread", "chat_id": "7", "unread_count": 2}
        cursor = {"id": "19", "rankTime": "100"}
        intermediate = {"id": "20", "rankTime": "110"}
        call.side_effect = [
            {"scope": scope},
            {"chats": [chat], "threads": [thread], "next_cursor": cursor, "cursors": [intermediate, cursor]},
            {"chats": [chat], "threads": [thread], "next_cursor": None, "cursors": []},
        ]
        request = {"method": "chats", "unread": True, "include_threads": True}
        output, diagnostics = StringIO(), StringIO()
        with redirect_stdout(output), redirect_stderr(diagnostics):
            stream_all(Path("unused"), request)

        self.assertEqual([json.loads(line) for line in output.getvalue().splitlines()], [chat, thread])
        self.assertEqual(json.loads(diagnostics.getvalue())["records"], 2)
        self.assertEqual(json.loads(diagnostics.getvalue())["pages"], 3)
        self.assertEqual(call.call_args_list[1].args[1]["scope"], scope)
        self.assertEqual(call.call_args_list[1].args[1]["pages"], 10)
        self.assertEqual(call.call_args_list[2].args[1]["scope"], scope)
        self.assertEqual(call.call_args_list[2].args[1]["cursor"], cursor)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_chat_feed_rejects_a_repeated_cursor_inside_a_batch(self, call):
        cursor = {"id": "19", "rankTime": "100"}
        call.return_value = {"chats": [], "next_cursor": cursor, "cursors": [cursor, cursor, cursor]}
        with self.assertRaisesRegex(ValueError, "pagination_cursor_repeated"):
            stream_all(Path("unused"), {"method": "chats", "scope": "https://example.test/42"})

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_catalogue_combines_box_done_and_expired_with_separate_cursors(self, call):
        scope = "https://example.test/42"
        cursor = {"id": "31", "rankTime": "100"}

        def feed_row(id_):
            return {"id": id_, "type": "group", "unread_count": 1, "read_position": 6}

        def lookup(_, request):
            self.assertEqual(request["scope"], scope)
            self.assertTrue(request["unread"])
            feed, box = request.get("feed", "inbox"), request.get("box")
            records = {("inbox", None): ["9"], ("inbox", "30"): ["9", "10"],
                       ("done", None): ["11"], ("expired", None): ["10", "12"]}
            rows = records[feed, box] if request["cursor"] is None else []
            return {"chats": list(map(feed_row, rows)), "feed": feed, "box": box,
                    "box_ids": ["30"] if feed == "inbox" and box is None else [],
                    "next_cursor": cursor if rows else None, "cursors": [cursor] if rows else []}

        call.side_effect = lookup
        out, reports = [], []
        stream_all(Path("unused"), {"method": "chats", "scope": scope, "unread": True},
                   emit=out.append, report=reports.append)

        self.assertEqual([row["id"] for row in out], ["9", "10", "11", "12"])
        self.assertEqual(reports[0]["pages"], 8)
        self.assertEqual([(entry.args[1].get("feed"), entry.args[1].get("box"))
                          for entry in call.call_args_list[::2]], [(None, None), (None, "30"), ("done", None), ("expired", None)])


class AccountHistoryArchiveTest(unittest.TestCase):
    @patch("one_persona.context_gateway.daemon.call_service")
    def test_discussion_batches_save_first_pages_and_resume_each_discussion(self, call):
        scope = "https://example.test/42"
        request = {"method": "messages", "chat": "7", "scope": scope, "before": None,
                   "thread": None, "unread": False}
        roots = {"80": "90", "81": "91", "82": "92"}
        interrupted = True
        batch_denied = False

        def rows(thread, messages, cursor=None, chat="7", head=True):
            return {**unread_page(0, [], cursor), "chat_id": chat, "thread_id": thread, "root_id": roots[thread],
                    "head_verified": head, "history_max_position": max(position for _, position in messages),
                    "items": [{"id": message, "position": position, "is_root": position == -1, "message": {}}
                              for message, position in messages]}

        def lookup(_path, query):
            method = query["method"]
            self.assertEqual((query["scope"], query["chat"]), (scope, "7"))
            if method == "threads":
                topics = [{"id": thread, "chat_id": "7", "root_id": root, "position": 2 - index,
                           "last_message_position": 1 if thread == "80" else -1, "read_position": -1}
                          for index, (thread, root) in enumerate(roots.items())]
                return {**unread_page(0, [], None), "chat_id": "7", "cursor_kind": "thread_position",
                        "head_verified": True, "items": topics}
            if method == "archive_discussion_histories":
                self.assertEqual(query["ids"], list(roots))
                if batch_denied:
                    raise ValueError("messenger_history_access_denied (4008)")
                return {"pages": [rows("80", [("95", 1)], 1), rows("81", [("91", -1)]),
                                  rows("82", [("92", -1)], chat="8")]}
            self.assertEqual(method, "messages")
            if query["thread"] is None:
                return {"chat_id": "7", "history_mode": "threads", "read_position": 2}
            if query["thread"] == "80":
                if batch_denied and query["before"] is None:
                    return rows("80", [("95", 1)], 1)
                if query["before"] == 0:
                    return rows("80", [("90", -1)], head=None)
                self.assertEqual(query["before"], 1)
                if interrupted:
                    raise ValueError("messenger_request_failed (100000)")
                return rows("80", [("94", 0), ("90", -1)], head=None)
            self.assertIn(query["thread"], ("81", "82") if batch_denied else ("82",))
            self.assertIsNone(query["before"])
            if query["thread"] == "81":
                return rows("81", [("91", -1)])
            return rows("82", [("92", -1)])

        call.side_effect = lookup
        output = []
        with TemporaryDirectory() as tmp, redirect_stderr(StringIO()):
            archive = Path(tmp) / "history.sqlite3"
            partial = []
            with self.assertRaisesRegex(ValueError, "thread_group_history_incomplete"):
                stream_all(Path("unused"), request, archive, emit=output.append, report=partial.append)
            self.assertEqual([row["id"] for row in output], ["95", "90", "91", "92"])
            self.assertEqual(partial[0]["unverified_reply_positions"], [{"thread_id": "80", "position": 0}])
            interrupted = False
            call.reset_mock()
            output.clear()
            result = stream_all(Path("unused"), request, archive, emit=output.append)
            self.assertEqual([row["id"] for row in output], ["95", "94", "90", "91", "92"])
            self.assertEqual((result["records"], result["threads"]), (5, 3))
            self.assertEqual([(entry.args[1]["thread"], entry.args[1]["before"])
                              for entry in call.call_args_list], [("80", 1)])
            batch_denied = True
            output.clear()
            recovered = stream_all(Path("unused"), request, Path(tmp) / "fallback.sqlite3", emit=output.append)
            self.assertEqual((recovered["records"], [row["id"] for row in output]), (5, ["95", "94", "90", "91", "92"]))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_replays_verified_first_pages_and_continues_incomplete_chats(self, call):
        scope = "https://example.test/42"
        chats = [str(chat) for chat in range(100, 126)]
        empty = {**unread_page(0, [], None), "chat_id": chats[0], "head_verified": True,
                 "history_max_position": 0, "thread_head_position": -1, "thread_head_id": None, "thread_ids": []}
        positive = {**empty, "chat_id": chats[2], "next_before": 1, "history_max_position": 1,
                    "thread_head_position": None, "items": [{"id": "92", "position": 1, "message": {}}]}
        read_individually = []

        def lookup(_path, request):
            if request["method"] == "account":
                return {"scope": scope}
            self.assertEqual(request["scope"], scope)
            if request["method"] == "chats":
                return {"chats": [{"id": chat, "type": "p2p"} for chat in chats], "next_cursor": None,
                        "thread_refs": [{"chat": chats[-1], "thread": "70"}]}
            if request["method"] == "archive_first_histories":
                self.assertEqual(request["ids"], chats[:-1])
                self.assertEqual(request["jobs"], 1)
                self.assertEqual(request["limit"], 20)
                return {"pages": [empty, {**empty, "chat_id": chats[1], "head_verified": False},
                                  positive, {**positive, "chat_id": chats[3], "thread_ids": ["70"]},
                                  {**empty, "chat_id": chats[4]}, {**empty, "chat_id": chats[4]},
                                  {**empty, "chat_id": "999"}]}
            if request["method"] == "thread_previews":
                return {"threads": [{"chat_id": chats[-1], "id": "70", "position": 0,
                                     "root_id": "90", "last_message_position": -1, "read_position": -1}]}
            self.assertEqual(request["method"], "messages")
            chat = request["chat"]
            read_individually.append((chat, request.get("before")))
            if request.get("thread"):
                return {**empty, "chat_id": chat, "thread_id": "70", "root_id": "90",
                        "history_max_position": -1, "items": [{"id": "90", "position": -1, "is_root": True}]}
            if chat == chats[-1]:
                return {**empty, "chat_id": chat, "thread_head_position": 0, "thread_head_id": "70",
                        "thread_ids": ["70"], "items": [{"id": "90", "position": 0, "message": {}}]}
            if chat == chats[2]:
                self.assertEqual(request["before"], 1)
                return {**empty, "chat_id": chat, "head_verified": None, "history_max_position": 0,
                        "items": [{"id": "91", "position": 0, "message": {}}]}
            return {**empty, "chat_id": chat}

        call.side_effect = lookup
        with TemporaryDirectory() as tmp, redirect_stderr(StringIO()):
            directory = Path(tmp) / "account"
            with redirect_stdout(StringIO()) as out:
                archive_account(Path("unused"), directory, 20, 1)
            summary = json.loads(out.getvalue().splitlines()[-1])
            self.assertEqual((summary["completed"], summary["archived_records"]), (26, 3))
            self.assertEqual(set(read_individually), {(chat, None) for chat in chats[1:] if chat != chats[2]} |
                             {(chats[2], 1)})
            self.assertFalse((directory / "chats" / "999.sqlite3").exists())
            call.reset_mock()
            archive = directory / "chats" / f"{chats[0]}.sqlite3"
            rows = []
            stats = stream_all(Path("unused"), {"method": "messages", "chat": chats[0], "thread": None,
                                               "unread": False, "before": None, "limit": 20, "pages": 1},
                               archive, emit=rows.append, discover_feed=True)
            self.assertEqual((stats["records"], rows), (0, []))
            call.assert_called_once_with(Path("unused"), {"method": "account"})
            call.reset_mock()
            archive = directory / "chats" / f"{chats[2]}.sqlite3"
            stats = stream_all(Path("unused"), {"method": "messages", "chat": chats[2], "thread": None,
                                               "unread": False, "before": None, "limit": 20, "pages": 1},
                               archive, emit=rows.append, discover_feed=True)
            self.assertEqual((stats["records"], [row["id"] for row in rows]), (2, ["92", "91"]))
            call.assert_called_once_with(Path("unused"), {"method": "account"})

    @patch("one_persona.context_gateway.daemon.print_record")
    @patch("one_persona.context_gateway.daemon.call_service")
    def test_parallel_archive_finishes_a_short_chat_while_another_chat_is_reading(self, call, print_record):
        scope = "https://example.test/42"
        short_finished = Event()
        completed = []

        def show(event):
            if event["type"] == "archive.chat.complete":
                completed.append(event["chat_id"])
                if event["chat_id"] == "8":
                    short_finished.set()

        def lookup(_path, request):
            if request["method"] == "account":
                return {"scope": scope}
            self.assertEqual(request["scope"], scope)
            if request["method"] == "chats":
                return {"chats": [{"id": "7", "type": "group"}, {"id": "8", "type": "p2p"}],
                        "next_cursor": None, "thread_refs": []}
            self.assertEqual(request["method"], "messages")
            chat = request["chat"]
            first = chat == "7" and request["before"] is None
            if chat == "7" and not first:
                self.assertTrue(short_finished.wait(3), "short chat did not finish independently")
            item = {"id": "90" if first else chat, "position": 1 if first else 0, "message": {}}
            return {**unread_page(0, [], 1 if first else None), "items": [item],
                    "thread_ids": [], "thread_head_position": -1, "head_verified": True}

        print_record.side_effect = show
        call.side_effect = lookup
        with TemporaryDirectory() as tmp, redirect_stderr(StringIO()):
            directory = Path(tmp) / "account"
            archive_account(Path("unused"), directory, 20, 1, jobs=2)
            self.assertEqual(completed, ["8", "7"])
            self.assertEqual(print_record.call_args.args[0]["archived_records"], 3)
            call.reset_mock()
            archive_account(Path("unused"), directory, 20, 1, jobs=2)
            call.assert_called_once_with(Path("unused"), {"method": "account"})
            self.assertEqual(print_record.call_args.args[0]["from_archive"], 2)

    def test_closing_parallel_archive_stops_running_work_before_scheduling_the_next_chat(self):
        second_started = Event()
        second_stopped = Event()
        started = []

        def save(chat, cancelled):
            started.append(chat)
            if chat == "7":
                self.assertTrue(second_started.wait(3))
                return "finished"
            second_started.set()
            if cancelled.wait(3):
                second_stopped.set()

        with closing(archive_history_results(["7", "8", "9"], 2, save)) as results:
            self.assertEqual(next(results), ("7", "finished"))
        self.assertTrue(second_stopped.is_set())
        self.assertEqual(sorted(started), ["7", "8"])

    def test_account_archive_upgrade_refreshes_the_feed_list_and_keeps_saved_history(self):
        scope = "https://example.test/42"
        with TemporaryDirectory() as folder, closing(open_archive_db(Path(folder) / "catalog.sqlite3")) as db:
            initialize_account_history(db, scope)
            with db:
                db.execute("UPDATE account_history SET catalogued=1")
                db.execute("INSERT INTO account_history_chat VALUES ('7', 'p2p', 123, NULL)")
                db.execute("PRAGMA user_version=3")
            self.assertFalse(initialize_account_history(db, scope))
            self.assertEqual(db.execute("SELECT records FROM account_history_chat").fetchone(), (123,))

    def test_account_archive_upgrade_rechecks_empty_histories_and_feed_discussions(self):
        scope = "https://example.test/42"
        with TemporaryDirectory() as folder, closing(open_archive_db(Path(folder) / "catalog.sqlite3")) as db:
            initialize_account_history(db, scope)
            with db:
                db.executemany("INSERT INTO account_history_chat VALUES (?, 'group', ?, NULL)",
                               [("7", 0), ("8", 2), ("9", 3)])
                db.execute("INSERT INTO account_history_thread VALUES ('8', '83')")
                db.execute("UPDATE account_history SET catalogued=1")
                db.execute("PRAGMA user_version=4")

            self.assertTrue(initialize_account_history(db, scope))
            rows = db.execute("SELECT chat_id, records FROM account_history_chat ORDER BY chat_id").fetchall()
            self.assertEqual(rows, [("7", None), ("8", None), ("9", 3)])
            self.assertEqual(db.execute("SELECT * FROM account_history_thread").fetchall(), [("8", "83")])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_account_archive_continues_after_browser_interruption_only_for_the_same_account(self, call):
        scope = "https://example.test/42"
        history = {**unread_page(0, [], None), "thread_ids": [], "thread_head_position": -1,
                   "items": [{"id": "80", "position": 0, "message": {}}]}

        for interruption, verified_scope, failure, expected_records in (
            ("browser_call_timed_out", scope, "account_history_incomplete", 1),
            ("browser_error", scope, "account_history_incomplete", 1),
            ("messenger_runtime_unavailable", scope, "account_history_incomplete", 1),
            ("browser_call_timed_out", "https://example.test/43", "messenger_account_changed", None),
            ("browser_error", "https://example.test/43", "messenger_account_changed", None),
        ):
            with self.subTest(interruption=interruption, verified_scope=verified_scope), TemporaryDirectory() as folder:
                directory = Path(folder)
                with closing(open_archive_db(directory / "catalog.sqlite3")) as db:
                    initialize_account_history(db, scope)
                    with db:
                        db.executemany("INSERT INTO account_history_chat(chat_id, kind) VALUES (?, 'group')",
                                       [("7",), ("8",)])
                        db.execute("UPDATE account_history SET catalogued=1")

                reloading = interruption == "messenger_runtime_unavailable"
                scope_errors = iter(("messenger_runtime_unavailable", "browser_error") if reloading else ())

                def lookup(_path, request):
                    if request["method"] == "account":
                        if "scope" not in request:
                            return {"scope": scope}
                        self.assertEqual(request, {"method": "account", "scope": scope})
                        if unavailable := next(scope_errors, None):
                            raise ValueError(unavailable)
                        return {"scope": verified_scope}
                    self.assertEqual(request["scope"], scope)
                    if request["chat"] == "7":
                        raise ValueError(interruption)
                    self.assertEqual(verified_scope, scope)
                    return history

                call.reset_mock()
                call.side_effect = lookup
                output = StringIO()
                with patch("one_persona.context_gateway.daemon.time.sleep") as wait, redirect_stdout(output):
                    with self.assertRaisesRegex(ValueError, failure):
                        archive_account(Path("unused"), directory, 20, 1)
                    self.assertEqual([args[0] for args, _ in wait.call_args_list], [0.5, 1.5] if reloading else [])
                events = [json.loads(line) for line in output.getvalue().splitlines()]
                if verified_scope == scope:
                    self.assertEqual((events[-1]["type"], events[-1]["completed"]), ("archive.summary", 1))
                with closing(open_archive_db(directory / "catalog.sqlite3")) as db:
                    rows = db.execute("SELECT records, error FROM account_history_chat ORDER BY chat_id").fetchall()
                self.assertEqual(rows, [(None, interruption), (expected_records, None)])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_refresh_resumes_and_keeps_previous_chat_and_topic_pages(self, call):
        account = {"scope": "https://example.test/42"}
        socket = Path("unused")
        newer = interrupted = False

        def timeline(rows, cursor=None, **fields):
            return {**unread_page(0, [], cursor), "thread_head_position": -1, "thread_ids": [],
                    "items": [{"id": message, "position": position} for message, position in rows],
                    **fields}

        def discussion(thread, rows, cursor=None):
            return {**unread_page(0, [], cursor), "chat_id": "8", "thread_id": thread,
                    "root_id": thread, "head_verified": True,
                    "items": [{"id": message, "position": position, "is_root": position == -1}
                              for message, position in rows]}

        def lookup(_path, request):
            method = request["method"]
            if method == "account":
                return account
            self.assertEqual(request["scope"], account["scope"])
            if method == "chats":
                chats = [{"id": "7", "type": "p2p"}, {"id": "8", "type": "topic_group"}]
                chats.append({"id": "9", "type": "group"} if newer else {"id": "10", "type": "p2p"})
                return {"chats": chats, "thread_refs": [], "next_cursor": None, "cursors": []}
            chat = request["chat"]
            if method == "threads":
                topics = [{"chat_id": "8", "id": "80", "position": 0, "root_id": "80",
                           "last_message_position": int(newer), "read_position": -1}]
                if newer:
                    topics.append({"chat_id": "8", "id": "81", "position": 1, "root_id": "81",
                                   "last_message_position": -1, "read_position": -1})
                return {**unread_page(0, [], None), "chat_id": "8", "cursor_kind": "thread_position",
                        "head_verified": True, "items": topics}
            self.assertEqual(method, "messages")
            before = request["before"]
            if chat == "7":
                if newer:
                    self.assertIsNone(before)
                    return timeline([("106", 6), ("105", 5), ("104", 4), ("103", 3)], 3)
                if before is None:
                    return timeline([("103", 3), ("101", 1)], 1, invalid_positions=[2])
                self.assertEqual(before, 1)
                return timeline([("100", 0)])
            self.assertIsNone(before)
            if chat in ("9", "10"):
                self.assertEqual(newer, chat == "9")
                return timeline([("200" if newer else "210", 0)])
            thread = request.get("thread")
            if thread is None:
                if interrupted:
                    raise KeyboardInterrupt
                return {"history_mode": "threads", "chat_id": "8", "read_position": 0}
            if thread == "81":
                return discussion("81", [("81", -1)])
            if newer:
                return discussion("80", [("91", 1)], 1)
            return discussion("80", [("90", 0), ("80", -1)])

        call.side_effect = lookup
        with TemporaryDirectory() as tmp, redirect_stderr(StringIO()):
            directory = Path(tmp) / "account"
            with redirect_stdout(StringIO()):
                archive_account(socket, directory, 20, 5)

            newer = interrupted = True
            with redirect_stdout(StringIO()), self.assertRaises(KeyboardInterrupt):
                archive_account(socket, directory, 50, 40, refresh=True)
            with closing(sqlite3.connect(directory / "catalog.sqlite3")) as db:
                pending = {chat for chat, in db.execute("SELECT chat_id FROM account_history_refresh")}
                self.assertEqual(pending, {"8", "9"})

            interrupted = False
            call.reset_mock()
            output = StringIO()
            with redirect_stdout(output):
                archive_account(socket, directory, 20, 5)
            self.assertNotIn("chats", [entry.args[1]["method"] for entry in call.call_args_list])
            summary = json.loads(output.getvalue().splitlines()[-1])
            self.assertEqual((summary["completed"], summary["from_archive"], summary["archived_records"]), (4, 2, 12))
            with closing(sqlite3.connect(directory / "catalog.sqlite3")) as db:
                self.assertIsNone(db.execute("SELECT chat_id FROM account_history_refresh").fetchone())

            call.reset_mock()
            call.side_effect = [account, account]
            for chat, expected in (("7", ["106", "105", "104", "103", "101", "100"]),
                                   ("8", ["91", "90", "80", "81"])):
                rows = []
                request = {"method": "messages", "chat": chat, "before": None, "thread": None, "unread": False}
                stats = stream_all(socket, request, directory / "chats" / f"{chat}.sqlite3", emit=rows.append)
                self.assertEqual([row["id"] for row in rows], expected)
                if chat == "7":
                    self.assertEqual(stats["invalid_positions"], 1)
            self.assertEqual([entry.args[1] for entry in call.call_args_list], [{"method": "account"}] * 2)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_account_catalogue_resumes_pending_history_and_skips_completed_chats(self, call):
        socket = Path("unused")
        scope = "https://example.test/42"
        available = False
        topic = {"chat_id": "9", "id": "93", "position": 0, "root_id": "93",
                 "last_message_position": -1, "read_position": -1}

        def page(items, next_before=None, **metadata):
            return {**unread_page(0, [], next_before), "items": items, "thread_ids": [],
                    "head_verified": True, **metadata}

        def lookup(path, request):
            self.assertEqual(path, socket)
            method = request["method"]
            if method == "account":
                return {"scope": scope}
            self.assertEqual(request["scope"], scope)
            if method == "chats":
                self.assertTrue(request["include_threads"])
                return {"chats": [{"id": "7", "type": "p2p"}, {"id": "8", "type": "group"}],
                        "thread_refs": [{"chat": "9", "thread": "93"}], "next_cursor": None, "cursors": []}
            if method == "thread_previews":
                return {"threads": [topic]}
            self.assertEqual(method, "messages")
            chat = request["chat"]
            if request.get("thread"):
                self.assertEqual(request["thread"], "93")
                return page([{"id": "93", "is_root": True, "position": -1}],
                            chat_id="9", thread_id="93", root_id="93")
            if chat == "7" and request["before"] is None:
                return page([{"id": "90", "position": 1}], 1, thread_head_position=-1)
            if chat == "7" and not available:
                return page([])
            if chat == "9":
                return page([{"id": "93", "position": 0}], thread_head_position=0,
                            thread_head_id="93", thread_ids=["93"])
            return page([{"id": "91" if chat == "7" else "92", "position": 0}], thread_head_position=-1)

        call.side_effect = lookup
        with TemporaryDirectory() as tmp, redirect_stderr(StringIO()):
            directory = Path(tmp) / "account"
            first = StringIO()
            with redirect_stdout(first), self.assertRaisesRegex(ValueError, "account_history_incomplete"):
                archive_account(socket, directory, 20, 1, ["7", "8"])
            events = [json.loads(line) for line in first.getvalue().splitlines()]
            self.assertEqual(events[1]["chat_types"], {"p2p": 1, "group": 1, "discussion_parent": 1})
            self.assertEqual(events[2]["chat_id"], "7")
            self.assertEqual(events[3]["chat_id"], "8")
            self.assertEqual(events[-1]["pending_in_catalogue"], 2)

            available = True
            call.reset_mock()
            second = StringIO()
            with redirect_stdout(second):
                archive_account(socket, directory, 50, 40, ["7", "8"])
            history_requests = [entry.args[1] for entry in call.call_args_list if entry.args[1]["method"] != "account"]
            self.assertEqual([(request["chat"], request["before"]) for request in history_requests], [("7", 1)])
            summary = json.loads(second.getvalue().splitlines()[-1])
            self.assertEqual((summary["completed"], summary["from_archive"], summary["pending_in_catalogue"]), (2, 1, 1))

            third = StringIO()
            with redirect_stdout(third):
                archive_account(socket, directory, 20, 1)
            summary = json.loads(third.getvalue().splitlines()[-1])
            self.assertEqual((summary["completed"], summary["from_archive"], summary["pending_in_catalogue"]), (3, 2, 0))
            self.assertEqual(summary["archived_records"], 4)
            self.assertEqual((directory / "catalog.sqlite3").stat().st_mode & 0o077, 0)

            call.reset_mock()
            call.side_effect = None
            call.return_value = {"scope": "https://example.test/43"}
            with self.assertRaisesRegex(ValueError, "messenger_account_changed"):
                archive_account(socket, directory, 20, 1)
            call.assert_called_once_with(socket, {"method": "account"})

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_account_archive_reports_chat_access_denial_and_continues(self, call):
        reason = "messenger_history_access_denied (4008)"
        seen = []

        def lookup(_path, request):
            if request["method"] == "account":
                return {"scope": "https://example.test/42"}
            if request["method"] == "chats":
                return {"chats": [{"id": "7", "type": "group"}, {"id": "8", "type": "p2p"}],
                        "thread_refs": [{"chat": "7", "thread": "83"}], "next_cursor": None, "cursors": []}
            self.assertEqual(request["method"], "messages")
            chat, thread = request["chat"], request.get("thread")
            seen.append((chat, thread))
            if thread == "83":
                return {**unread_page(0, [], None), "chat_id": "7", "thread_id": "83", "root_id": "83",
                        "head_verified": True, "items": [{"id": "83", "position": -1, "is_root": True}]}
            if chat == "7":
                raise ValueError(reason)
            return {**unread_page(0, [], None), "thread_head_position": -1, "thread_ids": [],
                    "items": [{"id": "92", "position": 0}]}

        call.side_effect = lookup
        output = StringIO()
        with TemporaryDirectory() as tmp, redirect_stdout(output):
            directory = Path(tmp) / "account"
            with self.assertRaisesRegex(ValueError, "account_history_incomplete"):
                archive_account(Path("unused"), directory, 20, 1)
            with closing(open_archive_db(directory / "catalog.sqlite3")) as db:
                self.assertEqual(db.execute("SELECT records, error FROM account_history_chat ORDER BY chat_id")
                                 .fetchall(), [(None, reason), (1, None)])

        self.assertEqual(seen, [("7", "83"), ("7", None), ("8", None)])
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(events[-3]["type"], "archive.chat.incomplete")
        self.assertEqual((events[-3]["reason"], events[-3]["error"]), ("access_denied", reason))
        self.assertEqual((events[-1]["completed"], events[-1]["access_denied"]), (1, 1))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_feed_discussion_is_saved_and_replayed_when_parent_is_unavailable(self, call):
        socket = Path("unused")
        account = {"scope": "https://example.test/42"}
        preview = {"chat_id": "7", "id": "83", "root_id": "80", "last_message_position": 0, "read_position": -1}
        discussion = {**unread_page(0, [], None), "chat_id": "7", "thread_id": "83", "root_id": "80",
                      "head_verified": True, "items": [{"id": "81", "position": 0, "is_root": False},
                                                         {"id": "80", "position": -1, "is_root": True}]}
        only_thread = {"chats": [], "thread_refs": [{"chat": "7", "thread": "83"}], "next_cursor": None, "cursors": []}
        failure = ValueError("messenger_chat_unavailable")
        call.side_effect = [account, only_thread, discussion, failure, {"threads": [preview]}]

        with TemporaryDirectory() as tmp:
            directory = Path(tmp) / "account"
            with closing(open_archive_db(directory / "catalog.sqlite3")) as db, db:
                initialize_account_history(db, account["scope"])
                db.execute("DROP TABLE account_history_thread")
                db.execute("INSERT INTO account_history_chat VALUES ('7', 'discussion_parent', 0, NULL)")
                db.execute("UPDATE account_history SET catalogued = 1")
                db.execute("PRAGMA user_version = 1")
            archive = directory / "chats" / "7.sqlite3"
            settings = {"method": "messages", "chat": "7", "before": None, **account}
            with open_history_archive(archive, settings, lambda _: None):
                pass
            out, diagnostics = StringIO(), StringIO()
            with redirect_stdout(out), redirect_stderr(diagnostics), self.assertRaisesRegex(
                ValueError, "account_history_incomplete",
            ):
                archive_account(socket, directory, 20, 5)
            self.assertEqual(call.call_args_list[2].args[1]["thread"], "83")
            self.assertTrue(call.call_args_list[3].args[1]["group_history"])
            self.assertEqual(json.loads(out.getvalue().splitlines()[-1])["pending_in_catalogue"], 1)

            call.reset_mock()
            call.side_effect = [account, failure]
            request = {"method": "messages", "chat": "7", "before": None, "thread": None, "unread": False}
            out, diagnostics = StringIO(), StringIO()
            with redirect_stdout(out), redirect_stderr(diagnostics), self.assertRaisesRegex(
                ValueError, "chat_history_incomplete",
            ):
                stream_all(socket, request, archive)
            self.assertEqual([json.loads(line)["id"] for line in out.getvalue().splitlines()], ["81", "80"])
            self.assertEqual(call.call_count, 2)


class UnreadPaginationTest(unittest.TestCase):
    request = {"method": "messages", "chat": "7", "unread": True}
    account = {"scope": "https://example.test/42"}

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_scan_continues_after_an_empty_page(self, call):
        call.side_effect = [self.account, unread_page(3, [], 8), unread_page(3, ["11"], None)]
        output = StringIO()
        with redirect_stdout(output), redirect_stderr(StringIO()):
            stream_all(Path("unused"), self.request)

        self.assertEqual(json.loads(output.getvalue()), {"id": "11"})
        self.assertEqual(call.call_args_list[0].args[1], {"method": "account"})
        self.assertEqual(call.call_args.args[1]["scope"], self.account["scope"])
        self.assertEqual(call.call_args.args[1]["before"], 8)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_scan_stops_before_using_a_changed_read_position(self, call):
        call.side_effect = [self.account, unread_page(3, ["11"], 8), unread_page(4, ["10"], None)]
        output = StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ValueError, "unread_position_changed"):
            stream_all(Path("unused"), self.request)

        self.assertEqual(json.loads(output.getvalue()), {"id": "11"})

    @patch("one_persona.context_gateway.daemon.socket.socket")
    def test_unread_query_rejects_a_service_without_filter_support(self, socket):
        connection = socket.return_value.__enter__.return_value
        page = {"ok": True, "result": {"items": [{"id": "11"}], "next_before": None}}
        connection.makefile.return_value = BytesIO(encode(page))

        with self.assertRaisesRegex(ValueError, "service_unread_filter_unavailable"):
            call_service(Path("unused"), self.request)


class BatchedHistoryTest(unittest.TestCase):
    @patch("one_persona.context_gateway.daemon.call_service")
    def test_history_keeps_completed_batch_rows_and_reports_the_failed_cursor(self, call):
        call.side_effect = [
            {"scope": "https://example.test/42"},
            {**unread_page(0, ["99", "98"], 7), "pages_scanned": 2},
            ValueError("messenger_request_failed"),
        ]
        request = {"method": "messages", "chat": "7", "before": 9, "limit": 1}
        output = StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ValueError, "after 2 pages; resume_before=7"):
            stream_all(Path("unused"), request)

        self.assertEqual([json.loads(line)["id"] for line in output.getvalue().splitlines()], ["99", "98"])
        self.assertEqual(call.call_args_list[1].args[1]["pages"], 10)
        self.assertEqual(call.call_args_list[2].args[1]["before"], 7)


class HistoryArchiveTest(unittest.TestCase):
    request = {"method": "messages", "chat": "7", "limit": 1}
    account = {"scope": "https://example.test/42"}

    def test_archive_reuses_discussion_previews_after_regrouping(self):
        def previews(*ids):
            return {"method": "thread_previews", **self.account,
                    "threads": [{"chat": "7", "thread": thread} for thread in ids]}

        first = {"chat_id": "7", "id": "91", "last_message_position": 3}
        second = {"chat_id": "7", "id": "92", "last_message_position": 4}
        third = {"chat_id": "7", "id": "93", "last_message_position": 5}
        request = {**self.request, **self.account}
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "archive.sqlite3"
            with open_history_archive(path, request, lambda _: {"threads": [first, second]}) as archive:
                archive(previews("91", "92"))
            with open_history_archive(path, request, lambda _: {"threads": [third]}) as archive:
                archive(previews("93"))
            with open_history_archive(path, request, self.fail) as archive:
                self.assertEqual(archive(previews("93", "91")), {"threads": [third, first]})

            refreshed = {**first, "last_message_position": 6}

            def fetch_latest(query):
                self.assertEqual(query, previews("93", "91"))
                return {"threads": [third, refreshed]}

            with open_history_archive(path, request, fetch_latest, refresh=True) as archive:
                self.assertEqual(archive(previews("93", "91")), {"threads": [third, refreshed]})

    def test_regrouped_previews_refetch_conflicting_or_other_chat_details(self):
        def previews(*pairs):
            return {"method": "thread_previews", **self.account,
                    "threads": [{"chat": chat, "thread": thread} for chat, thread in pairs]}

        first = {"chat_id": "7", "id": "91", "last_message_position": 3}
        latest = {**first, "last_message_position": 4}
        second = {"chat_id": "7", "id": "92", "last_message_position": 5}
        other_chat = {**first, "chat_id": "8"}
        request = {**self.request, **self.account}
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "archive.sqlite3"
            with open_history_archive(path, request, lambda _: {"threads": [first]}) as archive:
                archive(previews(("7", "91")))
            with open_history_archive(path, request, lambda _: {"threads": [latest, second]}) as archive:
                archive(previews(("7", "91"), ("7", "92")))

            replies = iter([{"threads": [second, latest]}, {"threads": [other_chat]}])
            with open_history_archive(path, request, lambda _: next(replies)) as archive:
                self.assertEqual(archive(previews(("7", "92"), ("7", "91"))), {"threads": [second, latest]})
                self.assertEqual(archive(previews(("8", "91"))), {"threads": [other_chat]})
                self.assertIsNone(next(replies, None))

    def test_archive_reuses_the_feed_index_after_its_scan_finishes(self):
        def interrupted():
            yield "92"
            raise ValueError("browser_call_timed_out")

        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "archive.sqlite3"
            request = {**self.request, **self.account}
            with open_history_archive(path, request, self.fail) as archive:
                archive.feed_thread_ids({"91"})
                with self.assertRaisesRegex(ValueError, "browser_call_timed_out"):
                    archive.feed_thread_ids(discover=interrupted)
            with open_history_archive(path, request, self.fail) as archive:
                self.assertEqual(archive.feed_thread_ids(discover=lambda: {"93"}), {"91", "93"})
            with open_history_archive(path, request, self.fail) as archive:
                self.assertEqual(archive.feed_thread_ids(discover=self.fail), {"91", "93"})

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_whole_chat_archive_replays_discovered_discussions_without_rescanning_the_feed(self, call):
        topic = {"id": "91", "chat_id": "7", "position": 0, "last_message_position": 0, "read_position": -1}
        feed = {"box_ids": [], "next_cursor": None}
        call.side_effect = [
            self.account,
            self.timeline_page([("90", 0)], thread_head_position=0, thread_head_id="91", thread_ids=[]),
            {**feed, "feed": "inbox", "thread_refs": [{"chat": "7", "thread": "91"}]},
            {**feed, "feed": "done", "thread_refs": []},
            {**feed, "feed": "expired", "thread_refs": []},
            {"threads": [topic]},
            self.discussion_page([("92", 0), ("91", -1)], head_verified=True),
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "archive.sqlite3"
            rows = []
            stream_all(Path("unused"), self.request, path, discover_feed=True, emit=rows.append, report=lambda _: None)
            self.assertEqual([row["id"] for row in rows], ["90", "92", "91"])

            call.reset_mock()
            call.side_effect = [self.account]
            replay = []
            stream_all(Path("unused"), self.request, path, discover_feed=True, emit=replay.append, report=lambda _: None)
            self.assertEqual(replay, rows)
            call.assert_called_once_with(Path("unused"), {"method": "account"})

    def timeline_page(self, rows, next_before=None, **extra):
        return {**unread_page(0, [], next_before),
                "items": [{"id": id_, "position": position} for id_, position in rows], **extra}

    def discussion_page(self, rows, next_before=None, *, head_verified=None, **extra):
        return {**unread_page(0, [], next_before), "chat_id": "7", "thread_id": "91", "root_id": "91",
                "items": [{"id": id_, "position": position, "is_root": position == -1} for id_, position in rows],
                "head_verified": head_verified, **extra}

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_replays_reply_ranges_that_are_explicitly_unavailable(self, call):
        request = {**self.request, "thread": "91"}
        newest = self.discussion_page([("96", 5)], 5, head_verified=True, history_max_position=5)
        unavailable = self.discussion_page([], 2, history_max_position=4, invalid_positions=[2, 3, 4])
        oldest = self.discussion_page([("93", 1), ("92", 0), ("91", -1)], history_max_position=1)
        query = {**request, "before": 5}
        self.assertTrue(reusable_page(query, unavailable))
        self.assertFalse(reusable_page(query, {**unavailable, "invalid_positions": [2, 3, 9]}))
        self.assertFalse(reusable_page(query, {**unavailable, "next_before": None}))

        call.side_effect = [self.account, newest, unavailable, oldest]
        with TemporaryDirectory() as tmp:
            archive = Path(tmp) / "discussion.sqlite3"
            for expected in ([None, None, 5, 2], [None]):
                records = []
                stats = stream_all(Path("unused"), request, archive, emit=records.append, report=lambda _: None)
                self.assertEqual((stats["records"], stats["invalid_positions"]), (4, 3))
                self.assertEqual([row["id"] for row in records], ["96", "93", "92", "91"])
                self.assertEqual([entry.args[1].get("before") for entry in call.call_args_list], expected)
                call.reset_mock()
                call.side_effect = [self.account]

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_resumes_discussion_and_replays_completed_timeline(self, call):
        first = self.timeline_page([("90", 1)], 1, thread_head_position=0, thread_ids=[])
        older = self.timeline_page([("91", 0)], thread_ids=["91"])
        catalogue = {"threads": [{"chat_id": "7", "id": "91", "position": 0,
                                  "last_message_position": 1, "read_position": 0}]}
        first_reply = self.discussion_page([("92", 1)], 1, head_verified=True)
        call.side_effect = [self.account, first, older, catalogue, first_reply, KeyboardInterrupt]

        with TemporaryDirectory() as temp, redirect_stderr(StringIO()):
            archive = Path(temp) / "history.sqlite3"
            with redirect_stdout(StringIO()), self.assertRaises(KeyboardInterrupt):
                stream_all(Path("unused"), self.request, archive)
            self.assertEqual(archive.stat().st_mode & 0o077, 0)

            call.reset_mock()
            call.side_effect = [self.account, self.discussion_page([("93", 0), ("91", -1)])]
            output = StringIO()
            with redirect_stdout(output):
                stream_all(Path("unused"), {**self.request, "limit": 400, "pages": 1}, archive)
            self.assertEqual([(args[1].get("thread"), args[1].get("before")) for args, _ in call.call_args_list],
                             [(None, None), ("91", 1)])
            self.assertEqual((call.call_args.args[1]["limit"], call.call_args.args[1]["pages"]), (50, 1))
            rows = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual([row["id"] for row in rows], ["90", "91", "92", "93"])

            call.reset_mock()
            call.side_effect = [self.account]
            replay = StringIO()
            with redirect_stdout(replay):
                stream_all(Path("unused"), self.request, archive)
            self.assertEqual(replay.getvalue(), output.getvalue())
            call.assert_called_once_with(Path("unused"), {"method": "account"})

            call.side_effect = [{"scope": "https://example.test/43"}]
            with self.assertRaisesRegex(ValueError, "history_archive_request_changed"):
                stream_all(Path("unused"), self.request, archive)

    def test_archive_revalidates_a_cached_topic_head_claiming_an_empty_catalogue(self):
        scope = "https://example.test/42"
        request = {"method": "messages", "chat": "7", "scope": scope}
        query = {**request, "method": "threads", "before": None}
        legacy = {**unread_page(0, [], None), "chat_id": "7", "cursor_kind": "thread_position",
                  "head_verified": True, "history_max_position": -1}
        verified = {**legacy, "history_max_position": 0, "invalid_positions": [0]}
        pulled = []

        def fetch(settings):
            pulled.append(settings)
            return verified

        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "archive.sqlite3"
            with open_history_archive(path, request, fetch), closing(open_archive_db(path)) as db, db:
                db.execute("INSERT INTO history_page VALUES (?, ?)",
                           (archive_json(archive_request(query)), archive_json(legacy)))

            with open_history_archive(path, request, fetch) as archive:
                self.assertEqual(archive(query), verified)
                self.assertEqual(archive(query), verified)
        self.assertEqual(pulled, [query])
        self.assertTrue(reusable_page(query, {**legacy, "history_end_verified": True}))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_retries_incomplete_page_at_its_original_cursor(self, call):
        request = {**self.request, "before": 2}
        incomplete = self.timeline_page([("92", 1)], 1, data_complete=False, missing_positions=[0])
        complete = self.timeline_page([("92", 1), ("91", 0)])
        legacy = {**complete, "items": [{**complete["items"][0], "message": None}, complete["items"][1]]}
        self.assertFalse(reusable_page(request, legacy))
        call.side_effect = [self.account, incomplete, self.account, complete]
        with TemporaryDirectory() as temp, redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            archive = Path(temp) / "history.sqlite3"
            with self.assertRaisesRegex(ValueError, "resume_before=2"):
                stream_all(Path("unused"), request, archive)
            stream_all(Path("unused"), request, archive)

        first_request, retry = call.call_args_list[1].args[1], call.call_args_list[3].args[1]
        self.assertEqual(first_request, retry)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_live_history_reads_older_pages_and_reports_an_isolated_error(self, call):
        first = self.timeline_page([("95", 5)], 5)
        older = self.timeline_page([("93", 3)], 3)
        last = self.timeline_page([("93", 3), ("92", 2), ("91", 1), ("90", 0)])
        failure = ValueError("messenger_request_failed (100000)")
        call.side_effect = [self.account, first, failure, failure, failure, older, last]
        request = {**self.request, "before": 6, "limit": 50, "pages": 40}
        rows, reports = [], []

        with self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
            stream_all(Path("unused"), request, emit=rows.append, report=reports.append)

        self.assertEqual([row["position"] for row in rows], [5, 3, 2, 1, 0])
        self.assertEqual(reports[0]["unverified_positions"], [4])
        self.assertEqual(reports[0]["invalid_positions"], 0)
        self.assertEqual([(query["before"], query["limit"], query["pages"])
                          for _, query in [entry.args for entry in call.call_args_list[2:]]],
                         [(5, 50, 40), (5, 10, 1), (5, 1, 1), (4, 1, 1), (4, 50, 40)])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_continues_after_an_isolated_error_and_repairs_it_on_replay(self, call):
        request = {**self.request, "limit": 50, "pages": 40}
        first = self.timeline_page([("95", 5)], 5, thread_head_position=-1, thread_ids=[])
        older = self.timeline_page([("93", 3)], 3, thread_ids=[])
        end = self.timeline_page([("92", 2), ("91", 1), ("90", 0)], thread_ids=[])
        failure = ValueError("messenger_request_failed (100000)")
        call.side_effect = [self.account, first, failure, failure, failure, older, end]

        def read_history(archive):
            rows, reports = [], []
            with self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
                stream_all(Path("unused"), request, archive, emit=rows.append, report=reports.append)
            self.assertEqual([row["id"] for row in rows], ["95", "93", "92", "91", "90"])
            self.assertEqual(reports[0]["unverified_positions"], [4])
            self.assertEqual(reports[0]["invalid_positions"], 0)
            self.assertFalse(reports[0]["timeline_complete"])

        with TemporaryDirectory() as temp, redirect_stderr(StringIO()):
            archive = Path(temp) / "history.sqlite3"
            read_history(archive)
            self.assertEqual([(query["before"], query["limit"], query["pages"])
                              for _, query in [entry.args for entry in call.call_args_list[2:]]],
                             [(5, 50, 40), (5, 10, 1), (5, 1, 1), (4, 1, 1), (3, 50, 40)])

            call.reset_mock()
            call.side_effect = [self.account, failure]
            read_history(archive)
            self.assertEqual(call.call_count, 2)
            self.assertEqual((call.call_args.args[1]["before"], call.call_args.args[1]["limit"]), (5, 1))

            call.reset_mock()
            call.side_effect = [self.account, self.timeline_page([("94", 4)], 4, thread_ids=[])]
            rows = []
            stats = stream_all(Path("unused"), request, archive, emit=rows.append)
            self.assertEqual([row["id"] for row in rows], ["95", "94", "93", "92", "91", "90"])
            self.assertTrue(stats["timeline_complete"])
            self.assertNotIn("unverified_positions", stats)
            self.assertEqual(call.call_count, 2)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_reuses_both_sides_of_a_silent_timeline_gap(self, call):
        request = {**self.request, "limit": 50, "pages": 10}
        head = self.timeline_page([("95", 5)], 5, thread_head_position=-1, thread_ids=[], head_verified=True)
        older = self.timeline_page([("93", 3)], 3, thread_ids=[], history_max_position=3)
        end = self.timeline_page([("92", 2), ("91", 1), ("90", 0)], thread_ids=[])
        incomplete = {**older, "data_complete": False, "history_max_position": 4, "unexplained_positions": 1}
        incomplete_head = {**head, "items": [*head["items"], *older["items"]], "next_before": 3,
                           "data_complete": False, "history_max_position": 5, "unexplained_positions": 1}
        call.side_effect = [self.account, incomplete_head, head, incomplete, incomplete, incomplete, older, end]

        with TemporaryDirectory() as temp, redirect_stderr(StringIO()):
            archive = Path(temp) / "history.sqlite3"
            for expected_queries in [[(None, 50), (None, 10), (5, 50), (5, 10), (5, 1), (4, 1), (3, 50)],
                                     [(5, 1)]]:
                rows, reports = [], []
                with self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
                    stream_all(Path("unused"), request, archive, emit=rows.append, report=reports.append)
                self.assertEqual([row["position"] for row in rows], [5, 3, 2, 1, 0])
                self.assertEqual(reports[0]["unverified_positions"], [4])
                self.assertEqual([(query.get("before"), query["limit"])
                                  for _, query in (entry.args for entry in call.call_args_list[1:])], expected_queries)
                call.reset_mock()
                call.side_effect = [self.account, incomplete]

            repaired = self.timeline_page([("94", 4)], 4, thread_ids=[])
            call.side_effect = [self.account, repaired]
            rows = []
            self.assertTrue(stream_all(Path("unused"), request, archive, emit=rows.append)["timeline_complete"])
            self.assertEqual([row["position"] for row in rows], [5, 4, 3, 2, 1, 0])
            self.assertEqual(call.call_count, 2)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_stops_if_the_page_after_the_error_has_an_unaccounted_position(self, call):
        request = {**self.request, "pages": 1}
        first = self.timeline_page([("95", 5)], 5, thread_head_position=-1, thread_ids=[])
        older = self.timeline_page([("92", 2)], 2, history_max_position=2, thread_ids=[])
        call.side_effect = [self.account, first, ValueError("messenger_request_failed (100000)"), older]

        with TemporaryDirectory() as temp, redirect_stderr(StringIO()):
            archive = Path(temp) / "history.sqlite3"
            rows, reports = [], []
            with self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
                stream_all(Path("unused"), request, archive, emit=rows.append, report=reports.append)
            with closing(sqlite3.connect(archive)) as db:
                cached = [json.loads(key) for key, in db.execute("SELECT request FROM history_page")]
            self.assertFalse(any(query.get("before") == 4 for query in cached))

        self.assertEqual([row["id"] for row in rows], ["95"])
        self.assertFalse(reports[0]["timeline_complete"])
        self.assertNotIn("unverified_positions", reports[0])
        self.assertEqual(call.call_count, 4)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_upgraded_archive_rechecks_old_empty_and_sparse_pages(self, call):
        old = {**self.request, **self.account, "before": 6, "pages": 10}
        query = {**old, "group_history": True, "include_threads": False}
        complete = self.timeline_page([("91", 0)], invalid_positions=[1, 2, 3, 4, 5])
        for saved in (self.timeline_page([]), self.timeline_page([("91", 5), ("92", 2)], 2)):
            with self.subTest(saved=saved), TemporaryDirectory() as temp, redirect_stderr(StringIO()):
                call.side_effect = [self.account, complete]
                archive = Path(temp) / "history.sqlite3"
                with open_history_archive(archive, old, call):
                    pass
                with closing(sqlite3.connect(archive)) as db, db:
                    db.execute("UPDATE history_archive SET request = ?", (json.dumps({"version": 1, "request": old}),))
                    db.execute("INSERT INTO history_page VALUES (?, ?)", (json.dumps(query), json.dumps(saved)))

                output = StringIO()
                with redirect_stdout(output):
                    stream_all(Path("unused"), {**self.request, "before": 6, "limit": 400, "pages": 1}, archive)
                self.assertEqual(json.loads(output.getvalue())["id"], "91")
                self.assertEqual((call.call_args.args[1]["before"], call.call_args.args[1]["limit"]), (6, 400))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_archive_recovers_a_legacy_reply_page_that_ended_above_unaccounted_replies(self, call):
        request = {**self.request, **self.account, "thread": "91", "before": 3, "limit": 4}
        complete = self.discussion_page([("94", 2), ("93", 1), ("92", 0), ("91", -1)])
        for cached in (self.discussion_page([("91", -1)]),
                       self.discussion_page([("94", 2), ("92", 0), ("91", -1)])):
            with self.subTest(cached=cached), TemporaryDirectory() as temp, redirect_stderr(StringIO()):
                archive = Path(temp) / "history.sqlite3"
                with open_history_archive(archive, request, call):
                    pass
                with closing(sqlite3.connect(archive)) as db, db:
                    db.execute("INSERT INTO history_page VALUES (?, ?)",
                               (archive_json(archive_request(request)), archive_json(cached)))
                output = StringIO()
                call.side_effect = [complete]
                with redirect_stdout(output):
                    stream_all(Path("unused"), request, archive)
                self.assertEqual([json.loads(line)["id"] for line in output.getvalue().splitlines()],
                                 ["94", "93", "92", "91"])

    @patch("one_persona.context_gateway.daemon.socket.socket")
    def test_service_client_flags_a_legacy_sparse_reply_page(self, socket):
        result = self.discussion_page([("94", 2), ("92", 0), ("91", -1)])
        connection = socket.return_value.__enter__.return_value
        connection.makefile.return_value = BytesIO(encode({"ok": True, "result": result}))
        request = {**self.request, "thread": "91", "before": 3}
        self.assertFalse(call_service(Path("unused"), request)["data_complete"])


class ThreadGroupHistoryTest(unittest.TestCase):
    request = {"method": "messages", "chat": "7", "limit": 20}
    account = {"scope": "https://example.test/42"}
    group = {"history_mode": "threads", "chat_id": "7", "read_position": 9}

    def page(self, items, **extra):
        return {**unread_page(0, [], None), "items": items, **extra}

    def topic(self, id_, position, head, read):
        return {"chat_id": "7", "id": id_, "position": position, "root_id": id_,
                "last_message_position": head, "read_position": read}

    def test_legacy_topic_pages_need_position_coverage_to_be_reused(self):
        request = {"method": "threads", "chat": "7"}
        page = self.page([self.topic("100", 8, 0, 0), self.topic("101", 5, 0, 0)],
                         chat_id="7", cursor_kind="thread_position", head_verified=True, invalid_positions=list(range(5)))
        self.assertFalse(reusable_page(request, page))
        self.assertTrue(reusable_page(request, {**page, "invalid_positions": [*range(5), 6, 7]}))

        request = {**request, "before": 5}
        empty = self.page([], chat_id="7", cursor_kind="thread_position")
        self.assertFalse(reusable_page(request, empty))
        self.assertTrue(reusable_page(request, {**empty, "invalid_positions": list(range(5))}))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_discussion_card_supplements_a_verified_topic_catalogue(self, call):
        def root(thread, replies=()):
            return self.page([*replies, {"id": thread, "position": -1, "is_root": True}],
                             chat_id="7", thread_id=thread, root_id=thread, head_verified=True)

        listed = self.topic("80", 1, -1, -1)
        card = self.topic("90", 0, 0, -1)
        call.side_effect = [self.account, root("90", [{"id": "91", "position": 0, "is_root": False}]), self.group,
                            self.page([listed], chat_id="7", cursor_kind="thread_position", head_verified=True,
                                      invalid_positions=[0]), root("80"), {"threads": [card]}]
        out = StringIO()
        with TemporaryDirectory() as tmp, redirect_stdout(out), redirect_stderr(StringIO()):
            stats = stream_all(Path("unused"), self.request, Path(tmp) / "history.sqlite3", feed_threads={"90"})

        self.assertEqual([json.loads(line)["id"] for line in out.getvalue().splitlines()], ["80", "91", "90"])
        self.assertEqual((stats["threads"], stats["records"], stats["topic_list_complete"]), (2, 3, True))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_positional_thread_list_emits_verified_rows_and_reports_incomplete_pages(self, call):
        call.side_effect = [
            self.account,
            self.page([self.topic("81", 4, 0, 0)], data_complete=False, missing_positions=[3], next_before=3),
            self.page([self.topic("80", 0, 0, 0)], invalid_positions=[1, 2]),
        ]
        out, diagnostics = StringIO(), StringIO()
        with redirect_stdout(out), redirect_stderr(diagnostics), self.assertRaisesRegex(
            ValueError, "thread_catalog_incomplete",
        ):
            stream_all(Path("unused"), {"method": "threads", "chat": "7", "by_position": True})

        self.assertEqual([json.loads(line)["id"] for line in out.getvalue().splitlines()], ["81", "80"])
        stats = json.loads(diagnostics.getvalue().splitlines()[-1])
        self.assertEqual((stats["pages"], stats["incomplete_pages"]), (2, 1))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_group_keeps_available_messages_and_reports_gaps(self, call):
        call.side_effect = [
            self.account, self.group,
            self.page([self.topic("81", 11, 0, 0), self.topic("80", 8, 0, 0)], invalid_positions=[10]),
            self.page([{"id": "81", "is_root": True}], data_complete=False, missing_positions=[0]),
            self.page([{"id": "80", "is_root": True}]),
        ]
        output, diagnostics = StringIO(), StringIO()
        with redirect_stdout(output), redirect_stderr(diagnostics), self.assertRaisesRegex(
            ValueError, "thread_group_history_incomplete",
        ):
            stream_all(Path("unused"), self.request)

        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([(row["id"], row["thread_id"]) for row in rows], [("81", "81"), ("80", "80")])
        summary = json.loads(diagnostics.getvalue().splitlines()[-1])
        self.assertEqual(summary["incomplete_threads"], 1)
        self.assertEqual(summary["thread_invalid_positions"], 1)

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_group_unread_uses_group_position_for_roots_and_thread_position_for_replies(self, call):
        call.side_effect = [
            self.account, self.group,
            self.page([self.topic("81", 11, 0, 0), self.topic("80", 8, 1, 0)]),
            self.page([{"id": "81", "is_root": True, "message": {"is_badged": True}}]),
            self.page([{"id": "90", "is_root": False}]), self.group,
        ]
        output = StringIO()
        with redirect_stdout(output), redirect_stderr(StringIO()):
            stream_all(Path("unused"), {**self.request, "unread": True})

        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([(row["thread_id"], row["is_root"]) for row in rows], [("81", True), ("80", False)])
        root_request = call.call_args_list[3].args[1]
        self.assertEqual(root_request["before"], 0)
        self.assertFalse(root_request["unread"])
        replies = call.call_args_list[4].args[1]
        self.assertTrue(replies["unread"])
        self.assertTrue(replies["unread_replies_only"])


class RegularChatHistoryTest(unittest.TestCase):
    account = {"scope": "https://example.test/42"}
    request = {"method": "messages", "chat": "7", "limit": 20}
    topic = {"id": "80", "chat_id": "7", "position": 0, "last_message_position": 1, "read_position": 0}

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_whole_unread_history_reads_feed_only_discussions_even_without_a_numbered_head(self, call):
        sources = []
        main = {**unread_page(30, [], None), "thread_head_position": -1, "thread_ids": []}

        def fetch(_path, request):
            if request["method"] == "account":
                return self.account
            self.assertEqual(request["scope"], self.account["scope"])
            if request["method"] == "chats":
                self.assertEqual(request["thread_chat"], "7")
                source = request.get("box") or request.get("feed", "inbox")
                sources.append(source)
                refs = [{"chat": "7", "thread": "80"}] if source in ("98", "done") else []
                refs.append({"chat": "9", "thread": "81"})
                return {"feed": request.get("feed", "inbox"), "box": request.get("box"),
                        "box_ids": ["98"] if source == "inbox" else [], "thread_refs": refs, "next_cursor": None}
            if request["method"] == "threads":
                self.assertEqual(request["limit"], 50)
                return unread_page(30, [], None)
            if request["method"] == "thread_previews":
                self.assertEqual(request["threads"], [{"chat": "7", "thread": "80"}])
                return {"threads": [self.topic]}
            self.assertEqual(request["chat"], "7")
            if not request.get("thread"):
                return main
            self.assertEqual((request["thread"], request["limit"]), ("80", 1))
            return unread_page(0, ["91"], None)

        call.side_effect = fetch
        rows = []
        summaries = []
        request = {**self.request, "unread": True, "limit": 1}
        with redirect_stderr(StringIO()) as diagnostics, self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
            stream_all(Path("unused"), request, discover_feed=True, emit=rows.append, report=summaries.append)
        self.assertEqual(sources, ["inbox", "98", "done", "expired"])
        self.assertEqual(rows, [{"id": "91", "chat_id": "7", "thread_id": "80"}])
        self.assertIn("thread_catalog_head_mismatch", diagnostics.getvalue())
        self.assertFalse(summaries[0]["topic_list_complete"])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_whole_history_reads_older_discussion_discovered_during_timeline_scan(self, call):
        call.side_effect = [
            self.account,
            {**unread_page(0, ["90"], 9), "thread_head_position": 0, "thread_head_id": "80", "thread_ids": []},
            {**unread_page(0, ["80"], None), "thread_ids": ["80"]},
            {"threads": [self.topic]},
            {**unread_page(0, [], None), "items": [
                {"id": "81", "position": 1, "is_root": False},
                {"id": "80", "position": -1, "is_root": True},
            ]},
        ]
        output, diagnostics = StringIO(), StringIO()
        with redirect_stdout(output), redirect_stderr(diagnostics):
            stream_all(Path("unused"), self.request)

        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([row["id"] for row in rows], ["90", "80", "81"])
        self.assertEqual(rows[-1]["thread_id"], "80")
        self.assertTrue(call.call_args_list[2].args[1]["include_threads"])
        self.assertEqual(call.call_args_list[3].args[1]["threads"], [{"chat": "7", "thread": "80"}])
        summary = json.loads(diagnostics.getvalue())
        self.assertEqual((summary["timeline_records"], summary["records"], summary["thread_catalog"]),
                         (2, 3, "timeline"))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_history_recovers_discussions_below_the_main_read_position(self, call):
        first = {**unread_page(9, ["90"], None), "thread_head_position": 0, "thread_head_id": "80", "thread_ids": []}
        call.side_effect = [
            self.account,
            first,
            ValueError("thread_positions_unavailable"),
            {**unread_page(0, [], None), "items": [self.topic]},
            unread_page(0, ["81"], None),
            first,
        ]
        output = StringIO()
        with redirect_stdout(output), redirect_stderr(StringIO()):
            stream_all(Path("unused"), {**self.request, "unread": True})

        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual([(row["id"], row.get("thread_id")) for row in rows], [("90", None), ("81", "80")])
        self.assertTrue(call.call_args_list[2].args[1]["by_position"])
        self.assertNotIn("by_position", call.call_args_list[3].args[1])
        self.assertTrue(call.call_args_list[4].args[1]["unread"])
        self.assertEqual(call.call_args_list[4].args[1]["thread"], "80")

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_history_checks_the_timeline_when_the_numbered_head_is_unknown(self, call):
        main = {**unread_page(30, [], None), "thread_head_position": None, "thread_ids": []}
        roster = {**unread_page(0, [], None), "items": [self.topic]}
        call.side_effect = [self.account, main, roster, unread_page(0, ["81"], None), main]

        rows = []
        summaries = []
        with redirect_stderr(StringIO()) as diagnostics, self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
            stream_all(Path("unused"), {**self.request, "unread": True}, emit=rows.append, report=summaries.append)
        self.assertEqual(rows, [{"id": "81", "chat_id": "7", "thread_id": "80"}])
        self.assertNotIn("by_position", call.call_args_list[2].args[1])
        self.assertIn("messenger_thread_head_unavailable", diagnostics.getvalue())
        self.assertFalse(summaries[0]["topic_list_complete"])

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_unread_history_uses_a_verified_empty_timeline_discussion_list(self, call):
        main = {**unread_page(30, [], None), "thread_head_position": None, "thread_ids": []}
        call.side_effect = [self.account, main, unread_page(0, [], None), main]

        summaries = []
        with redirect_stderr(StringIO()) as diagnostics:
            stream_all(Path("unused"), {**self.request, "unread": True}, report=summaries.append)
        self.assertEqual(diagnostics.getvalue(), "")
        self.assertEqual((summaries[0]["topic_list_complete"], summaries[0]["threads"]), (True, 0))

    @patch("one_persona.context_gateway.daemon.call_service")
    def test_combines_timeline_refs_with_exact_position_lookup(self, call):
        newest = {**self.topic, "id": "83", "position": 3}
        older = {**self.topic, "id": "81", "position": 1}
        first = {**unread_page(0, ["90"], None), "thread_head_position": 3,
                 "thread_head_id": "83", "thread_ids": ["80", "83"]}
        positions = {**unread_page(0, [], None), "chat_id": "7", "items": [older], "invalid_positions": [2]}

        for unresolved in (0, 1):
            with self.subTest(unresolved=unresolved):
                found = positions
                if unresolved:
                    found = {**positions, "items": [], "missing_positions": [1], "data_complete": False}
                call.reset_mock()
                call.side_effect = [self.account, first, {"threads": [self.topic, newest]}, found,
                                    unread_page(0, ["80"], None), unread_page(0, ["83"], None),
                                    unread_page(0, ["81"], None)]
                out, diagnostics = StringIO(), StringIO()
                with redirect_stdout(out), redirect_stderr(diagnostics):
                    if unresolved:
                        with self.assertRaisesRegex(ValueError, "chat_history_incomplete"):
                            stream_all(Path("unused"), self.request)
                    else:
                        stream_all(Path("unused"), self.request)
                query = call.call_args_list[3].args[1]
                self.assertTrue(query["by_position"])
                self.assertEqual(query["positions"], [2, 1])
                stats = json.loads(diagnostics.getvalue().splitlines()[-1])
                self.assertEqual((stats["topic_list_complete"], stats["thread_unverified_positions"],
                                  stats["thread_invalid_positions"]), (not unresolved, unresolved, 1))
                self.assertEqual([json.loads(line)["id"] for line in out.getvalue().splitlines()],
                                 ["90", "80", "83"] if unresolved else ["90", "80", "83", "81"])

        self.assertTrue(reusable_page(query, positions))
        self.assertFalse(reusable_page(query, {**positions, "items": [newest]}))
