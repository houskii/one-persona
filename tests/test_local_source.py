"""Offline regression fixtures for desktop rows, with no live login or writes."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import RLock
import time
import unittest
from unittest.mock import Mock, patch

from one_persona.storage.account_watch import initialize_account, scan_thread_catalog
import one_persona.interaction_gateway.server as dashboard
from one_persona.storage.history_watch import open_checkpoint
from one_persona.plugins.im_shadow_lark.local_receipts import ReceiptQueue
import one_persona.plugins.im_shadow_lark.local_content as local_content
import one_persona.plugins.im_shadow_lark.local_lark_source as local
from one_persona.plugins.im_shadow_lark.local_media import LocalMedia
from one_persona.context_gateway.daemon import read_request, encode


class MirrorWorkspaceTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(dir="/tmp")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.source = self.root / "account"
        self.source.mkdir()
        cache = patch.object(local, "MIRROR_ROOT", self.root / "cache")
        cache.start()
        self.addCleanup(cache.stop)

    def test_exclusive_per_account_and_rejects_unexpected_files(self):
        with local._mirror_workspace(self.source) as first:
            self.assertEqual(first.stat().st_mode & 0o777, 0o700)
            (first / "messages.db").write_bytes(b"active")
            with self.assertRaisesRegex(ValueError, "mirror_already_in_use"):
                with local._mirror_workspace(self.source):
                    self.fail("second owner admitted")
            self.assertEqual((first / "messages.db").read_bytes(), b"active")
            other = self.root / "other"
            other.mkdir()
            with local._mirror_workspace(other) as second:
                self.assertNotEqual(first, second)
        self.assertFalse(list(first.iterdir()))
        (first / "im.db").touch()
        (first / "messages.db").symlink_to(self.source / "messages.db")
        with self.assertRaisesRegex(ValueError, "unexpected_mirror_file"):
            with local._mirror_workspace(self.source):
                self.fail("symlink accepted")
        self.assertTrue((first / "im.db").exists())

    def test_termination_and_crash_reuse_same_directory(self):
        script = """
import sys
from pathlib import Path
import one_persona.plugins.im_shadow_lark.local_lark_source as local
from one_persona.context_gateway.daemon import serve
root = Path(sys.argv[1])
local.MIRROR_ROOT = root / "cache"
with local._mirror_workspace(root / "account") as mirror:
    assert not list(mirror.iterdir())
    (mirror / "messages.db").touch()
    (mirror / "messages.db-wal").touch()
    (mirror / "contact.db.123.tmp").touch()
    try:
        serve(root / "socket", object())
    except KeyboardInterrupt:
        pass
"""
        for sig in (signal.SIGKILL, signal.SIGTERM):
            with subprocess.Popen([sys.executable, "-c", script, str(self.root)], stderr=subprocess.PIPE,
                                  cwd=Path(__file__).resolve().parent.parent, text=True) as proc:
                try:
                    self.assertIn("Listening on", proc.stderr.readline())
                    proc.send_signal(sig)
                    self.assertEqual(proc.wait(timeout=8), -sig if sig == signal.SIGKILL else 0)
                finally:
                    if proc.poll() is None:
                        proc.kill()
            folders = [p for p in local.MIRROR_ROOT.iterdir() if p.is_dir()]
            if sig == signal.SIGKILL:
                first, = folders
                self.assertEqual(len(list(first.iterdir())), 3)
            else:
                self.assertEqual(folders, [first])
                self.assertFalse(list(first.iterdir()))
                self.assertFalse((self.root / "socket").exists())

    @unittest.skipIf(local.MessagePipeline is None, "im-shadow unavailable")
    def test_watcher_releases_workspace_on_failure_and_normal_close(self):
        import im_shadow.watch as watch
        (self.source / "messages.db").touch()
        with patch.object(watch.lark_crypto, "load_db_keys", return_value={"messages.db": b"fixture"}), \
             patch.object(watch, "_choose_lark_source", return_value=self.source), \
             patch.object(watch, "_refresh_with_retry") as refresh, \
             patch.object(watch.LarkMessageWatcher, "_max_message_id", return_value=0):
            refresh.side_effect = ValueError("initialization_failed")
            with self.assertRaisesRegex(ValueError, "initialization_failed"):
                local.LocalLarkSource(scope="https://example.test/42")
            refresh.side_effect = None
            with closing(local.LocalLarkSource(scope="https://example.test/42")) as opened:
                self.assertEqual(opened.temp_dir.parent, local.MIRROR_ROOT)
                (opened.temp_dir / "messages.db").touch()
            self.assertFalse(list(opened.temp_dir.iterdir()))
            self.assertTrue((self.source / "messages.db").exists())


class LocalTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.source = local.LocalLarkSource.__new__(local.LocalLarkSource)
        self.source.temp_dir = self.root
        self.source._query_lock = RLock()
        self.source.account_id = "42"
        self.source.receipts = ReceiptQueue(
            lambda: local._connect_ro(self.root / "messages.db"), self.source._query_lock, "42", timeout=0.08)
        self.addCleanup(self.source.receipts.close)

    def test_local_catalog_is_enumerated_even_at_an_unchanged_head(self):
        with closing(open_checkpoint(self.root / "watch.db")) as db:
            initialize_account(db, "account")
            with db:
                db.execute("INSERT INTO thread_scan(chat_id) VALUES ('12')")
            def call(request):
                if request["method"] == "thread_heads":
                    return {"heads": [{"chat_id": "12", "id": "13", "position": 2, "catalog_scope": "local"}]}
                self.assertEqual(request["method"], "threads")
                return {"items": [{"id": "13", "chat_id": "12", "position": 2}],
                        "data_complete": True, "next_before": None, "missing_positions": []}
            scan_thread_catalog(db, call)
            with db:
                db.execute("INSERT INTO catalogued_thread VALUES ('12/99')")
                db.execute("UPDATE thread_scan SET next_at=0")
            scan_thread_catalog(db, call)
            self.assertEqual(db.execute("SELECT ready,failed FROM thread_scan").fetchone(), (0, 0))
            self.assertEqual(db.execute("SELECT count(*) FROM account_outbox").fetchone()[0], 0)

    def test_contact_search_uses_directory_without_chat_history(self):
        with closing(sqlite3.connect(self.root / "contact.db")) as db, db:
            db.execute("""CREATE TABLE chatters (id INTEGER PRIMARY KEY, type_ INTEGER, name TEXT,
                          name_pinyin TEXT, alias TEXT, another_name TEXT, en_us_name TEXT)""")
            db.executemany("INSERT INTO chatters VALUES (?,?,?,?,?,?,?)", [
                (1,1,"测试",None,None,None,None), (42,1,"测试",None,None,None,None),
                (43,2,"测试",None,None,None,None),
                (7891234567891234567,1,"测试","ce shi","小名","昵称","Example Person"),
                *((i,1,"测试成员",None,None,None,None) for i in range(100,156))])
        expected = {"peer_id":"7891234567891234567","name":"小名（测试）"}
        for term in ("小名","昵称","exampleperson","ce shi","CESHI","7891234567891234567"):
            with self.subTest(term=term):
                self.assertEqual(self.source.contact_search({"q":term})["contacts"],[expected])
        self.assertEqual(self.source.contact_search({"ids":["1","42","43",expected["peer_id"]]})["contacts"],[expected])
        many = self.source.contact_search({"q":"测试"})
        self.assertTrue(many["more"])
        self.assertEqual(len(many["contacts"]),50)
        self.assertEqual(many["contacts"][0],expected)
        for term in ("%", "_", "'"):
            self.assertEqual(self.source.contact_search({"q":term})["contacts"],[])

    def test_contact_search_returns_and_matches_local_email(self):
        with closing(sqlite3.connect(self.root / "contact.db")) as db, db:
            db.execute("""CREATE TABLE chatters (id INTEGER PRIMARY KEY, type_ INTEGER, name TEXT,
                          name_pinyin TEXT, alias TEXT, another_name TEXT, en_us_name TEXT, email TEXT)""")
            db.execute("INSERT INTO chatters VALUES (?,?,?,?,?,?,?,?)",
                       (7, 1, "林溪", "lin xi", None, None, "Xi Lin", "linxi@example.com"))
        result = self.source.contact_search({"q": "linxi"})
        self.assertEqual(result["contacts"], [{"peer_id": "7", "name": "林溪", "email": "linxi@example.com"}])

    def test_contact_search_scope_and_limits(self):
        data = {"method":"contact_search","scope":"https://example.test/42"}
        for invalid in ({"q":""},{"q":"   "},{"q":"x"*101},{"ids":[]},{"ids":["1"]*51},
                        {"ids":["invalid"]},{"q":"test","ids":["12"]},{"q":"test","scope":None}):
            with self.assertRaises(ValueError):
                read_request(encode({**data,**invalid}))
        self.assertEqual(read_request(encode({**data,"q":" 张三 "}))["q"],"张三")
        self.assertEqual(read_request(encode({**data,"ids":["72","72"]}))["ids"],["72"])

    def test_peer_is_not_the_last_sender(self):
        peer = {"name": "Bits", "type_": 2, "alias": "", "avatar_key": "avatar"}
        row = dict(id=123041, type_=1, name="", chatter_id=7, chat_mode=1, read_position=0,
                   new_message_count=0, is_remind=1, is_mute=0, mark_as_unread=0, last_message_id=None,
                   last_message_position=0, last_message_position_badge_count=0, update_time_ms=1, update_time=1, avatar_key="")
        self.source._latest_messages = Mock(return_value={})
        self.source._chatters = Mock(return_value={7: peer})
        chat, = self.source._chat_views([row])
        self.assertEqual(chat["peer_id"], "7")
        self.assertEqual((chat["name"], chat["bot"], chat["avatar_key"]), ("Bits", True, "avatar"))
        row.update(update_time=1797565896, update_time_ms=1791617878330)
        self.assertEqual(self.source._chat_view(row)["display_time"], 1797565896000)
        last = dict(create_time=1797565894, from_id=7, is_deleted=True, is_recalled=False, type_=4)
        self.assertEqual(self.source._chat_view(row, last)["display_time"], 1797565894000)

    def test_read_badges_are_independent_of_message_unread_count(self):
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("""CREATE TABLE messages (id INTEGER, chat_id INTEGER, from_id INTEGER, root_id INTEGER,
                parent_id INTEGER, thread_id INTEGER, type_ INTEGER, content TEXT, position INTEGER,
                create_time INTEGER, update_time INTEGER, unread_count INTEGER, is_badged INTEGER,
                badge_count INTEGER, me_read INTEGER, is_recalled INTEGER, is_edited INTEGER,
                is_deleted INTEGER, is_at_me INTEGER, is_at_all INTEGER, is_visible INTEGER)""")
            db.executemany("INSERT INTO messages VALUES (?,11,7,0,0,0,4,'',?,1,1,?,?,?,?,0,0,0,0,0,1)",
                           [(20, 1, 0, 1, 8, 1), (21, 2, 0, 1, 9, 0), (22, 3, 5, 0, 9, 0)])
        self.source._chat_row = Mock(return_value=dict(chat_mode=1, read_position=1, last_message_position=3,
                                                        last_message_position_badge_count=9))
        self.source._chatters = Mock(return_value={})
        self.source._reactions = Mock(return_value={})
        self.source._body = Mock()
        self.source._body.return_value.message_fields.return_value = {}
        page = self.source.messages({"chat": "11"})
        self.assertEqual([(row["message"]["is_badged"], row["message"]["badge_count"])
                          for row in page["items"]], [(False, 9), (True, 9), (True, 8)])
        self.source._action = Mock(return_value={"http_status": 200})
        result = self.source.mark_read({"chat": "11", "message": "21"})
        self.source._action.assert_called_once_with("mark_read", chat="11", position=2)
        self.assertEqual((result["read_position"], result["badge_count"]), (2, 9))

    def test_direct_mention_is_distinct_from_everyone(self):
        row = dict(type_=4, from_id=7, create_time=100, thread_id=None, parent_id=None, root_id=None,
                   is_at_me=1, is_at_all=0, is_recalled=False, is_deleted=False)
        self.source._body = Mock()
        self.source._body.return_value.message_fields.return_value = {"content":"文本"}
        self.assertTrue(self.source._message_summary(row)["mentions_direct"])
        everyone = self.source._message_summary({**row,"is_at_all":1})
        self.assertTrue(everyone["mentions_me"])
        self.assertFalse(everyone["mentions_direct"])

    def test_dashboard_runtime_is_separate_and_keeps_preferences(self):
        scope = "https://example.test/42"
        def start(local):
            with patch.object(dashboard, "call_service", return_value={"scope": scope, "backend": local}):
                board = dashboard.Dashboard(self.root / "socket", self.root, ["11"], False)
                self.addCleanup(board.executor.shutdown)
                return board
        old = start("playwright")
        with closing(sqlite3.connect(old.database)) as db, db:
            db.execute("INSERT INTO pinned_chat VALUES ('22')")
            db.execute("INSERT INTO chat_override VALUES ('22',1)")
            db.execute("INSERT INTO receipts(event_id,chat,type,received) VALUES ('1','11','watch.chat_gap',?)",
                       (dashboard.now_ms(),))
        board = start("local-db")
        self.assertEqual(board.state, old.state)
        self.assertNotEqual(board.checkpoint("11"), old.checkpoint("11"))
        self.assertNotEqual(board.media, old.media)
        self.assertEqual(board.chat_ids, ("11", "22"))
        self.assertTrue(board.overrides["22"])
        self.assertEqual(board.read_receipts(), [])
        self.assertEqual(board.message("3", {"sender_id": "1", "type": 6})["author"], "系统消息")
        self.assertEqual(board.message("3", {"sender_id": "7", "sender_name": "林溪"})["author"], "林溪")
        with closing(sqlite3.connect(board.database)) as db, db:
            db.executemany("INSERT INTO receipts(event_id,chat,type,received) VALUES (?,'11','watch.chat_gap',?)",
                           [(str(i), dashboard.now_ms()) for i in range(305)])
        self.assertEqual(board.snapshot()["gaps"][0]["count"], 305)

    def test_preview_is_scoped_and_restricted_chat_only_uses_preview(self):
        request = {"method": "image_preview", "message": "17", "chat": "11", "index": 1}
        with self.assertRaisesRegex(ValueError, "invalid_account_scope"):
            read_request(encode(request))
        request = read_request(encode({**request, "scope": "scope"}))
        row = dict(chat_id=11, is_deleted=False, is_recalled=False, is_visible=True, is_restricted=0,
                   dlp_state=2, burn_life=0, burn_time=0, is_decrypto_fail=0, is_decrypt_fail=0,
                   is_file_deleted=0, static_resource_message_recalled=0, is_cleaned=0, expired_type=0)
        self.source._message_row = Mock(return_value=row)
        self.source._chat_row = Mock(return_value={"is_crypto": 0, "restricted_mode_status": 1})
        self.source.media = LocalMedia(self.root, self.root)
        self.source._body = Mock(return_value=local_content.Body({}, "图片", (local_content.Picture("img_key"),)))
        (self.root / "images").mkdir()
        (self.root / "images/img_key.jpg").write_bytes(b"\xff\xd8\xfforiginal")
        with self.assertRaisesRegex(ValueError, "image_not_cached"):
            self.source.image_preview(request)
        (self.root / "images/img_key_MIDDLE_WEBP.webp").write_bytes(b"RIFF1234WEBPpreview")
        self.assertEqual(self.source.image_preview(request)["mime_type"], "image/webp")
        for change in ({"ocr": True}, {"chat": "33"}, {"index": 2}, {"item": "1"}):
            with self.assertRaises(ValueError):
                self.source.image_preview({**request, **change})
        row["is_recalled"] = True
        with self.assertRaises(ValueError):
            self.source.image_preview(request)

    def test_gateway_reply_checks_the_account_chat_target_and_thread(self):
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("CREATE TABLE messages(id, chat_id, from_id, root_id, parent_id, cid, thread_id, create_time)")
            db.execute("INSERT INTO messages VALUES(18,11,42,14,17,'request',14,unixepoch())")
        self.source._action = Mock(return_value={"ok": True, "http_status": 200})
        request = dict(request_id="request", chat="11", to="17", thread="14", text="hello")
        self.assertEqual(self.source.reply(request)["status"], "read_back_verified")
        self.assertEqual(self.source.send_receipt({**request, "thread": "33"})["status"], "unconfirmed")
        self.assertEqual(self.source.send_receipt({**request, "to": "33"})["status"], "unconfirmed")
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("UPDATE messages SET root_id=17,thread_id=17,parent_id=14")
        self.assertEqual(self.source.send_receipt(request)["status"], "read_back_verified")
        self.assertEqual(self.source.send_receipt({**request, "thread": "33"})["status"], "unconfirmed")
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("UPDATE messages SET root_id=12")
        self.assertEqual(self.source.send_receipt(request)["status"], "unconfirmed")
        self.source.receipts.account = "55"
        self.assertEqual(self.source.send_receipt(request)["status"], "unconfirmed")
        self.source._action.assert_called_once()

    def test_one_delayed_write_does_not_block_others_or_resend(self):
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("CREATE TABLE messages(id, chat_id, from_id, root_id, parent_id, cid, thread_id, create_time)")
        self.source._action = Mock(return_value={"ok": True, "http_status": 200})
        self.source.receipts.timeout = 1.0
        request = dict(method="send", chat="11", text="hello")
        with ThreadPoolExecutor(2) as pool:
            missing = pool.submit(self.source.send, dict(request, request_id="missing"))
            fast = pool.submit(self.source.send, dict(request, request_id="fast"))
            time.sleep(0.1)
            with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
                db.execute("INSERT INTO messages VALUES(18,11,42,NULL,NULL,'fast',NULL,unixepoch())")
            self.assertEqual(fast.result(timeout=0.7)["message_id"], "18")
            self.assertFalse(missing.done())
            self.assertEqual(missing.result(timeout=1.5)["reason"], "receipt_timeout")
        self.assertEqual(self.source._action.call_count, 2)
        self.assertEqual(self.source.send_receipt(dict(request_id="fast", chat="11"))["message_id"], "18")
        self.assertEqual(self.source._action.call_count, 2)

    def test_react_requires_gateway_success_and_own_readback(self):
        self.source._message_row = Mock(return_value=dict(id=17, chat_id=11, is_visible=1, is_recalled=0, is_deleted=0))
        gateway = Mock()
        self.source.action_context = Mock(return_value=gateway)
        request = dict(chat="11", message="17", type="OK")
        gateway.react.return_value = {"ok": False, "http_status": 403}
        with self.assertRaisesRegex(ValueError, "gateway_rejected"):
            self.source.react(request)
        gateway.react.return_value = {"ok": True, "http_status": 200}
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("CREATE TABLE reactions(message_id INTEGER, chatter_id INTEGER, type_ TEXT)")
            db.execute("INSERT INTO reactions VALUES(17,100,'OK')")
        result = self.source.react(request)
        self.assertEqual((result["status"], result["reason"]), ("unconfirmed", "receipt_timeout"))
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("INSERT INTO reactions VALUES(17,42,'OK')")
        self.assertEqual(self.source.react(request)["status"], "read_back_verified")
        with closing(sqlite3.connect(self.root / "messages.db")) as db, db:
            db.execute("DELETE FROM reactions WHERE chatter_id=42")
        self.assertEqual(self.source.react({**request, "remove": True})["status"], "read_back_verified")

    @unittest.skipUnless(local.lark_store, "requires im-shadow wire reader")
    def test_nested_forward_card_is_display_only(self):
        from lark_shadow.actions import _field as field
        def bundle(mid, kind, content):
            entry = (field(1, mid) + field(2, kind, 0) + field(20, "42")
                     + field(5, 1795800000, 0) + field(8, content))
            return field(600, field(1, entry))
        card = {"newBody": {"tag": "body", "property": {"elements": [
            {"tag": "plain_text", "property": {"content": "每日播报"}}]}}, "callback": "not-exposed"}
        inner = bundle("22", 13, field(1000, field(15, json.dumps(card))))
        row = dict(type_=11, content=bundle("21", 11, inner))
        self.source._resource_message = Mock(return_value=(row, False))
        req = {"chat": "11", "message": "17"}
        child, = self.source.forward(req)["items"]
        self.assertEqual(child["message"]["content"]["messageCount"], 1)
        item, = self.source.forward(dict(req, item="1"))["items"]
        self.assertEqual((item["item"], item["id"], item["message"]["sender_id"]), ("1.1", "22", "42"))
        self.assertIn("每日播报", str(dashboard.message_body(item["message"])["card"]))
        self.assertNotIn("not-exposed", str(item))
        with self.assertRaises(ValueError):
            self.source.forward(dict(req, item="2"))
        self.source._resource_message.return_value = row, True
        with self.assertRaisesRegex(ValueError, "forward_restricted"):
            self.source.forward(req)

    @unittest.skipUnless(local.lark_store, "requires im-shadow wire reader")
    def test_authored_elements_in_order_without_dictionary_annotations(self):
        from lark_shadow.actions import _field as field
        def entry(key, tag, prop):
            return field(3, field(1, key) + field(2, field(1, tag, 0) + field(3, prop)))
        body = field(800, field(1, "a") + field(1, "b") + field(1, "c")
                     + entry("b", 10, field(10, field(1, "Lark_Emoji_Glance_0")))
                     + entry("a", 1, field(3, field(1, "全双工实时")))
                     + entry("c", 5, field(8, field(1, "42") + field(2, "@甲"))))
        item = field(2, "全双工") + field(4, field(1, "enterprise_1234"))
        group = field(2, field(1, item))
        body += field(2001, field(1, "baike") + field(2, field(1, group)))
        body += field(2001, field(1, "future") + field(2, "internal-data"))
        with patch("one_persona.plugins.im_shadow_lark.emoji.label", side_effect=lambda s: "GLANCE" if s == "Lark_Emoji_Glance_0" else s):
            result = local_content.decode(4, body, "")
        self.assertEqual(result.message_fields()["extensions"], [
            {"kind": "baike", "items": [{"term": "全双工", "ref": "enterprise_1234"}]}, {"kind": "future"}])
        view = dashboard.message_body({"type": 4, **result.message_fields()})
        self.assertEqual(view, {"text": "全双工实时[GLANCE]@甲", "mentions": [{"id": "42", "label": "@甲"}]})

    @unittest.skipUnless(local.lark_store, "requires im-shadow wire reader")
    def test_images_and_stickers_do_not_expose_resource_strings(self):
        from lark_shadow.actions import _field as field
        image = field(3, field(1, "img_v3_abc") + field(9, b"RIFF1234WEBP"))
        sticker = field(4, "v3_test") + field(1500, "https://example.invalid/") + field(1501, "cdn")
        for kind, raw, label in [(5, image, "图片"), (10, sticker, "表情")]:
            body = local_content.decode(kind, raw, label)
            self.assertEqual(len(body.pictures), 1)
            view = dashboard.message_body({"type": kind, "content": body.content})
            self.assertEqual(view, {"text": label, "card": {"label": label, "images": [{"index": 1}]}})
