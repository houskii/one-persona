from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

import one_persona.orchestration.scenarios.agent as agent
import one_persona.interaction_gateway.server as dashboard
from one_persona.interaction_gateway.server import Dashboard, EventHub, chat_kind, feed_category, list_preview, matches_filter, message_body
import one_persona.plugins.im_shadow_lark.emoji as emoji
from one_persona.plugins.im_shadow_lark.message_cards import card_view
from one_persona.context_gateway.daemon import encode, read_request


SCOPE = "https://example.test/42"
CURSOR = {"id": "1", "rankTime": "1"}


def card(elements, **header):
    return {"cardContent": {"jsonBody": json.dumps({
        "header": {"tag": "card_header", "property": {
            "title": {"tag": "plain_text", "property": {"content": "每日播报"}},
            "subtitle": {"tag": "plain_text", "property": {"content": "10:30"}},
            "template": "blue",
            "textTagList": [{"tag": "text_tag", "property": {"color": "green", "text": {
                "tag": "plain_text", "property": {"content": "每日"}}}}],
            **header,
        }},
        "config": {"summary": {"content": "覆盖 78%"}},
        "body": {"elements": [{"tag": "markdown", "property": {"content": "请升级至最新版本客户端"}}]},
        "newBody": {"tag": "body", "property": {"elements": elements}},
    })}}


def text(content, **extra):
    return {"tag": "plain_text", "property": {"content": content, **extra}}


def forwarded(item, message_id, kind, content, sender="7"):
    return {"item": item, "id": message_id, "message": {
        "type": kind, "content": content, "sender_id": sender, "created_at": "1795800000",
    }}


class MessageCardTest(unittest.TestCase):
    def test_a_card_keeps_its_header_figures_table_lists_and_web_links(self):
        view = card_view(card([
            {"tag": "markdown", "property": {"elements": [
                text("覆盖率"), {"tag": "heading", "property": {"elements": [text("78%")]}}, text("缺口 12"),
                {"tag": "list", "property": {"items": [
                    {"type": "ul", "level": 0, "elements": [
                        {"tag": "text_tag", "property": {"color": "red", "text": text("阻塞")}},
                        text(" 头图下载"), {"tag": "at", "property": {"userID": "ou_1"}}]},
                    {"type": "ol", "level": 1, "order": 2, "elements": [{"tag": "code_span", "property": {"content": "apply"}}]},
                ]}},
            ]}},
            {"tag": "table", "property": {
                "columns": [{"name": "biz", "displayName": "业务线"}, {"name": "cases", "displayName": "Case"}],
                "rows": [{"biz": {"data": [{"text": "AI 创作", "color": "purple"}]},
                          "cases": {"data": {"tag": "markdown", "property": {"elements": [text("4 条")]}}}}],
            }},
            {"tag": "column_set", "property": {"columns": [
                {"tag": "column", "property": {"elements": [{"tag": "button", "property": {
                    "text": text("总表"), "actions": [{"type": "open_url", "action": {"url": "https://example.test/base"}}]}}]}},
                {"tag": "column", "property": {"elements": [{"tag": "button", "property": {
                    "text": text("脚本"), "actions": [{"type": "open_url", "action": {"url": "javascript:alert(1)"}}]}}]}},
            ]}},
            {"tag": "collapsible_panel", "property": {
                "header": {"title": text("排障明细")}, "elements": [{"tag": "markdown", "property": {"elements": [text("Run ID")]}}]}},
            {"tag": "chart", "property": {}},
        ]))
        self.assertEqual((view["title"], view["subtitle"], view["template"], view["summary"]),
                         ("每日播报", "10:30", "blue", "覆盖 78%"))
        self.assertEqual(view["tags"], [{"text": "每日", "color": "green"}])
        markdown, table, columns, panel, chart = view["blocks"]
        rendered = "".join(run["text"] for run in markdown["runs"])
        self.assertEqual(rendered, "覆盖率\n78%\n缺口 12\n• 阻塞 头图下载@成员\n  2. apply")
        self.assertIn({"text": "78%", "style": "heading"}, markdown["runs"])
        self.assertEqual(table["header"], ["业务线", "Case"])
        self.assertEqual(table["rows"], [[[{"text": "AI 创作", "style": "tag", "color": "purple"}], [{"text": "4 条"}]]])
        self.assertEqual([column[0]["buttons"] for column in columns["columns"]],
                         [[{"text": "总表", "url": "https://example.test/base"}], [{"text": "脚本", "url": ""}]])
        self.assertEqual(panel["title"], [{"text": "排障明细"}])
        self.assertEqual(chart, {"type": "placeholder", "text": "图表"})

    def test_message_kinds_without_a_text_body_have_readable_labels(self):
        self.assertEqual(message_body({"type": 13, "content": card([])})["text"], "覆盖 78%")
        self.assertEqual(message_body({"type": 23, "content": {"shareUserCardInfo": {"name": "霍丙乾"}}}),
                         {"text": "个人名片：霍丙乾", "card": {"label": "个人名片", "title": "霍丙乾"}})
        self.assertEqual(message_body({"type": 11, "content": None})["card"]["label"], "合并转发")
        self.assertEqual(message_body({"type": 7, "content": None}), {"text": "语音"})

    def test_code_block_v2_at_mentions_and_card_full_text_conversion(self):
        # Feishu type=2 richText docs -> paragraph -> codeBlockV2
        code_msg = {
            "type": 2,
            "content": {
                "title": "",
                "richText": {
                    "elementIds": ["1"],
                    "innerText": "",
                    "elements": {
                        "1": {"tag": 22, "property": {"docs": {}}, "childIds": ["2"]},
                        "2": {"tag": 3, "property": {"paragraph": {}}, "childIds": ["3"]},
                        "3": {
                            "tag": 37,
                            "property": {
                                "codeBlockV2": {
                                    "language": 8,
                                    "contents": [
                                        {"contents": [{"content": "## 标题", "type": 0}]},
                                        {"contents": [{"content": "print(", "type": 0}, {"content": "'ok'", "type": 1}, {"content": ")", "type": 0}]},
                                    ],
                                }
                            },
                            "childIds": [],
                        },
                    },
                },
            },
        }
        parsed_code = message_body(code_msg)
        self.assertEqual(parsed_code["text"], "```\n## 标题\nprint('ok')\n```")

        # Feishu @mention element in richText
        at_msg = {
            "type": 4,
            "content": {
                "richText": {
                    "elementIds": ["3", "4"],
                    "innerText": "",
                    "elements": {
                        "3": {"tag": 5, "property": {"at": {"userId": "1000000000000000042", "content": "小明"}}},
                        "4": {"tag": 1, "property": {"text": {"content": " 晚上吃啥"}}},
                    },
                },
            },
        }
        self.assertEqual(message_body(at_msg)["text"], "@小明 晚上吃啥")

        # Type 13 card with column_set + code_block expands full readable text into message["text"]
        full_card = card([
            {"tag": "column_set", "property": {"columns": [
                {"tag": "column", "property": {"elements": [
                    {"tag": "markdown", "property": {"elements": [text("早安打工人，只剩 4 天发工资")]}},
                ]}},
            ]}},
            {"tag": "code_block", "property": {"language": "python", "code": "x = 1\nprint(x)"}},
        ])
        parsed_card = message_body({"type": 13, "content": full_card})
        self.assertIn("每日播报", parsed_card["text"])
        self.assertIn("早安打工人，只剩 4 天发工资", parsed_card["text"])
        self.assertIn("```python\nx = 1\nprint(x)\n```", parsed_card["text"])
        self.assertEqual(parsed_card["card"]["blocks"][1], {"type": "code", "text": "x = 1\nprint(x)", "language": "python"})
        post = {"type": 2, "content": {"title": "周报", "richText": {"innerText": "本周进展"}}}
        self.assertEqual(message_body(post), {"text": "周报\n本周进展"})


    def test_forward_cards_keep_the_title_and_use_an_available_summary_or_count(self):
        body = message_body({"type": 11, "content": {"mergeForwardContent": {"title": "两端联调", "messages": [{}, {}]}}})
        self.assertEqual(body, {"text": "两端联调", "card": {"label": "合并转发", "title": "两端联调",
                                                         "detail": "2 条记录", "forward": True}})
        self.assertEqual(message_body({"type": 11, "content": {"messageCount": "20"}})["card"]["detail"], "20 条记录")
        self.assertEqual(message_body({"type": 11, "content": {"preview": "今天通过验收"}})["card"]["detail"], "今天通过验收")
        self.assertTrue(message_body({"type": 11, "content": "标题"})["card"]["forward"])
        self.assertNotIn("card", message_body({"type": 11, "is_recalled": True, "content": None}))


def keep_emoji_catalog(test):
    saved = dict(vars(emoji.CATALOG))
    test.addCleanup(lambda: vars(emoji.CATALOG).update(saved))


class EmojiTest(unittest.TestCase):
    def setUp(self):
        keep_emoji_catalog(self)

    def rich(self, *keys):
        elements = {str(index): {"property": {"emotion": {"key": key}}} for index, key in enumerate(keys)}
        return {"type": 4, "content": {"richText": {"elementIds": list(elements), "innerText": "", "elements": elements}}}

    def test_emoji_read_as_the_messenger_names_them_and_old_keys_resolve(self):
        self.assertEqual(message_body(self.rich("Lark_Emoji_Smirk_0", "THUMBSUP"))["text"], "[SMIRK][THUMBSUP]")
        self.assertFalse(emoji.CATALOG.load({"emojis": [{"key": "a b", "image_key": "x.png"}]}))
        emoji.CATALOG.load({"version": 117, "emojis": [{"key": "SMIRK", "image_key": "emoji_smirk.png", "text": "坏笑"},
                                                        {"key": "+1", "image_key": "emoji_plusone.png", "text": "+1"}]})
        self.assertEqual(message_body(self.rich("Lark_Emoji_Smirk_0", "SMIRK", "Unknown"))["text"], "[坏笑][坏笑][Unknown]")
        # An old name typed as text resolves too, as in the messenger.
        self.assertEqual((emoji.CATALOG.key("奸笑"), emoji.CATALOG.key("坏笑"), emoji.CATALOG.image_key("+1")),
                         ("SMIRK", "SMIRK", "emoji_plusone.png"))
        view = emoji.CATALOG.page_view()
        self.assertEqual((view["emojis"]["SMIRK"], view["aliases"]["Lark_Emoji_Smirk_0"], view["aliases"]["奸笑"]),
                         ("坏笑", "SMIRK", "SMIRK"))
        self.assertNotIn("Lark_Emoji_Smile_0", view["aliases"])
        reader = card_view(card([{"tag": "markdown", "property": {"elements": [
            {"tag": "emotion", "property": {"key": "Lark_Emoji_Smirk_0"}}, text("收到")]}}]))
        self.assertIn("[坏笑]", json.dumps(reader, ensure_ascii=False))


class FeedFilterTest(unittest.TestCase):
    def test_the_default_view_keeps_private_chats_and_groups_that_notify(self):
        rows = [
            {"type": "p2p", "muted": False}, {"type": "p2p", "muted": True},
            {"type": "group", "muted": False, "history_mode": "threads"}, {"type": "group", "muted": True},
            {"type": "group", "muted": None},
        ]
        selected = {kind: [index for index, row in enumerate(rows) if matches_filter(kind, row)]
                    for kind in ("focus", "p2p", "groups", "muted", "all")}
        self.assertEqual(selected, {"focus": [0, 2, 4], "p2p": [0], "groups": [2, 4], "muted": [1, 3],
                                    "all": [0, 1, 2, 3, 4]})
        self.assertEqual([chat_kind(row) for row in rows[:3]], ["私聊", "私聊", "话题群"])


class ClassificationTest(unittest.TestCase):
    def test_bots_start_in_do_not_disturb_and_a_local_choice_moves_any_chat(self):
        bot = {"type": "p2p", "bot": True, "muted": False}
        person = {"type": "p2p", "muted": False}
        group = {"type": "group", "muted": True}
        self.assertEqual([feed_category(bot), feed_category(person), feed_category(group)], ["muted", "p2p", "muted"])
        self.assertEqual(chat_kind(bot), "机器人")
        self.assertEqual(feed_category(bot, override=False), "bots")
        self.assertFalse(matches_filter("p2p", bot, override=False))
        self.assertTrue(matches_filter("focus", bot, override=False))
        self.assertEqual(feed_category(person, override=True), "muted")
        self.assertEqual(feed_category(group, override=False), "groups")

    def test_the_list_line_names_the_sender_and_the_kind_of_message(self):
        self.assertEqual(list_preview({"type": "group", "last_sender_name": "张新帅", "last_message_type": 13}), "张新帅：[卡片]")
        self.assertEqual(list_preview({"type": "p2p", "last_sender_name": "林溪", "last_message_type": 5}), "[图片]")
        self.assertEqual(list_preview({"type": "group", "last_sender_name": "石胡", "last_message_type": 4}), "石胡：…")
        self.assertEqual(list_preview({"type": "group"}, "最新一条"), "最新一条")

    def test_pictures_and_inline_emoji_are_shown(self):
        image = {"type": 5, "content": {"image": {"origin": {"width": 502, "height": 340, "key": "img"}}}}
        self.assertEqual(message_body(image)["card"], {"label": "图片", "images": [{"index": 1, "width": 502, "height": 340}]})
        self.assertEqual(message_body({"type": 10, "content": {"key": "sticker"}})["card"]["label"], "表情")
        post = {"type": 2, "content": {"richText": {"innerText": "两张图", "imageIds": ["a", "b"]}}}
        self.assertEqual(message_body(post), {"text": "两张图", "card": {"label": "图片", "images": [{"index": 1}, {"index": 2}]}})
        emoji = {"type": 4, "content": {"richText": {"elementIds": ["3"], "innerText": "",
                                                     "elements": {"3": {"property": {"emotion": {"key": "ClownFace"}}}}}}}
        self.assertEqual(message_body(emoji), {"text": "[ClownFace]"})


class EventHubTest(unittest.TestCase):
    def test_a_cursor_replays_only_recent_events_of_the_same_dashboard(self):
        hub = EventHub(size=2)
        start = hub.cursor()
        hub.publish("status", {"n": 1})
        self.assertEqual([kind for _, kind, _ in hub.wait(hub.position(start), 0)], ["status"])
        hub.publish("feed", {"n": 2})
        hub.publish("history", {"n": 3})
        self.assertIsNone(hub.position(start))
        self.assertIsNone(hub.position("other:1"))
        self.assertEqual(hub.wait(hub.position(hub.cursor()), 0), [])


class FakeService:
    def __init__(self):
        self.requests = []
        self.unread = {}
        self.applications = [{"id": "500", "kind": "contact", "pending": False, "user": {"name": "旧申请"}}]
        self.history = None
        self.forwards = {}
        self.feed = [
            {"chats": [
                {"id": "11", "type": "p2p", "muted": False, "name": "林溪", "unread_count": 2, "display_time": 1795873029},
                {"id": "12", "type": "group", "muted": True, "name": "通知群"},
                {"id": "13", "type": "group", "muted": False, "history_mode": "threads", "name": "资讯播报"},
                {"id": "14", "type": "p2p", "muted": True, "name": "机器人"},
            ], "next_cursor": CURSOR, "box_ids": ["90"]},
            {"chats": [{"id": "15", "type": "group", "muted": False, "name": "联调群"}], "next_cursor": None},
        ]

    def __call__(self, path, request):
        self.requests.append(request)
        method = request["method"]
        if method == "account":
            return {"scope": SCOPE}
        if method == "service_status":
            return {"backend": "playwright", "state": "ready"}
        if method == "chats":
            return self.feed[0 if request["cursor"] is None else 1]
        if method == "chat_previews":
            rows = {row["id"]: row for page in self.feed for row in page["chats"]}
            return {"chats": [{**rows[chat], **self.unread.get(chat, {})} for chat in request["ids"] if chat in rows]}
        if method == "sender_profiles":
            return {"profiles": [{"id": "7", "name": "林溪", "avatar_key": "v3_avatar"},
                                 {"id": "42", "name": "林远", "avatar_key": "v3_own_avatar"}]}
        if method == "message":
            text = "更早的消息" if request["id"] == "30" else ""
            return {"chat_id": request["chat"], "id": request["id"],
                    "message": {"sender_id": "7" if request["id"] == "29" else "42", "content": text}}
        if method == "forward":
            message, item = request["message"], request.get("item")
            if (message, item) not in self.forwards:
                raise ValueError("forward_contents_unavailable")
            return {"chat_id": request["chat"], "message_id": message, "item": item, "items": self.forwards[message, item]}
        if method == "contact_requests":
            return {"badge": {"contact": len(self.applications)}, "applications": list(self.applications)}
        if method in ("mark_read", "mark_unread"):
            return {"chat_id": request["chat"]}
        if method == "attachment_open":
            return {"transfer": "t"}
        if method == "attachment_read":
            return {"state": "ready", "offset": request["offset"], "size": 4, "mime_type": "image/png", "chunk": "iVBORw=="}
        if method == "attachment_close":
            return {}
        if method == "messages" and request["chat"] == "13":
            return {"chat_id": "13", "history_mode": "threads"}
        if method == "messages":
            items = self.history or [{"id": "21", "position": 1, "message": {
                "sender_id": "7", "created_at": "1795800000", "type": 4, "content": {"text": "你好"}, "is_badged": True}}]
            return {"items": items, "data_complete": True, "head_verified": True, "history_max_position": items[-1]["position"]}
        if method == "react":
            return {"status": "read_back_verified"}
        if method == "emojis":
            return {"version": 117, "emojis": [{"key": "SMIRK", "image_key": "emoji_smirk.png", "text": "坏笑"},
                                               {"key": "THUMBSUP", "image_key": "emoji_thumbsup_v2.png", "text": "赞"},
                                               {"key": "bad key", "image_key": "x.png", "text": "无效"}]}
        if method == "emoji_image":
            return {"image_key": request["image_key"], "mime_type": "image/png", "data": "iVBORw=="}
        if method in ("send", "reply"):
            return {"status": "read_back_verified", "request_id": request["request_id"]}
        if method == "threads":
            return {"items": [{"id": "31", "chat_id": "13", "title": "话题一", "reply_count": 3, "position": 2},
                              {"id": "32", "chat_id": "13", "title": "话题二", "reply_count": 0, "position": 1}],
                    "next_before": 1, "data_complete": True}
        if method == "archive_discussion_histories":
            return {"pages": [{"chat_id": "13", "thread_id": thread, "items": [
                {"id": thread, "position": -1, "message": {"sender_id": "7", "created_at": "1795800000", "content": "根"}},
                *([{"id": "33", "position": 0, "message": {"sender_id": "8", "created_at": "1795800100",
                                                           "content": "回复"}}] if thread == "31" else []),
            ]} for thread in request["ids"]]}
        raise AssertionError(request)


class DashboardTestBase(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.service = FakeService()
        self.scheduled = []
        patches = [
            patch.object(dashboard, "call_service", self.service),
            patch.object(dashboard, "FEED_PAGE_SIZE", 3),
            patch.object(Dashboard, "schedule", lambda _, key, task: self.scheduled.append(key)),
        ]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)
        self.dashboard = Dashboard(Path("unused.sock"), Path(self.directory.name), ["11"], False)

    def methods(self):
        return [request["method"] for request in self.service.requests]

    def tearDown(self):
        self.dashboard.executor.shutdown()
        self.directory.cleanup()

    def browser_reads(self):
        return [request["method"] for request in self.service.requests if request["method"] != "account"]



class DashboardCacheTest(DashboardTestBase):
    def browser_reads(self):
        return [request["method"] for request in self.service.requests if request["method"] != "account"]

    def test_the_first_screen_comes_from_the_cache_and_the_browser_refreshes_it(self):
        empty = self.dashboard.bootstrap(None, "inbox", None, "focus")
        self.assertEqual((empty["feed"], empty["selected_chat_id"], empty["history"]), (None, "11", None))
        self.assertEqual(self.browser_reads(), [])
        self.assertEqual(set(self.scheduled), {("health",), ("pinned",), ("feed",), ("focus",)})

        page = self.dashboard.feed("inbox", None, None, "focus")
        self.assertEqual([row["id"] for row in page["chats"]], ["11", "13", "15"])
        self.assertEqual([row["kind"] for row in page["chats"]], ["私聊", "话题群", "普通群"])
        self.assertEqual((page["scanned"], page["next_cursor"], page["box_ids"]), (5, None, ["90"]))
        self.assertEqual(self.dashboard.events.events[-1][1], "feed")

        self.service.requests.clear()
        cached = self.dashboard.bootstrap("13", "inbox", None, "focus")
        self.assertEqual([row["id"] for row in cached["feed"]["chats"]], ["11", "13", "15"])
        self.assertEqual(cached["selected_chat_id"], "13")
        self.assertEqual(self.browser_reads(), [])

    def test_an_opened_chat_is_shown_from_its_saved_page_while_the_latest_is_checked(self):
        first = self.dashboard.open("11")
        self.assertNotIn("cached", first)
        self.assertEqual([row["text"] for row in first["messages"]], ["你好"])
        self.service.requests.clear()
        self.scheduled.clear()

        again = self.dashboard.open("11")
        self.assertTrue(again["cached"])
        self.assertEqual(again["messages"], first["messages"])
        self.assertEqual(self.browser_reads(), [])
        self.assertEqual(self.scheduled, [("focus",)])
        self.assertEqual(self.dashboard.bootstrap("11", "inbox", None, "focus")["history"]["messages"], first["messages"])

    def test_a_topic_group_returns_each_topic_with_its_root_and_replies(self):
        self.dashboard.feed("inbox", None, None, "focus")
        result = self.dashboard.open("13")
        self.assertEqual(result["history_mode"], "threads")
        self.assertEqual([(topic["id"], topic["reply_count"]) for topic in result["topics"]], [("31", 3), ("32", 0)])
        self.assertEqual([(row["id"], row["thread"]) for row in result["messages"]],
                         [("31", "31"), ("32", "32"), ("33", "31")])
        self.assertEqual(result["next_before"], 1)

    def test_history_does_not_prepend_older_unpositioned_receipts_before_fetched_page(self):
        self.dashboard.record({
            "event_id": "evt-old", "type": "message.created", "chat_id": "11", "message_id": "19",
            "message": {"sender_id": "2", "created_at": "1795700000", "content": "一小时前的旧消息"},
        }, 1795700001000, 0)
        self.dashboard.record({
            "event_id": "evt-new", "type": "message.created", "chat_id": "11", "message_id": "22",
            "message": {"sender_id": "2", "created_at": "1795800010", "content": "刚到的新消息"},
        }, 1795800011000, 0)
        result = self.dashboard.history("11")
        self.assertEqual([row["id"] for row in result["messages"]], ["21", "22"])

    def test_describe_senders_replaces_group_mention_aliases_with_real_names(self):
        received = self.dashboard.message("50", {
            "sender_id": "2",
            "created_at": "1795800020",
            "type": 4,
            "content": {
                "richText": {
                    "elementIds": ["1", "2", "3", "4", "5", "6"],
                    "innerText": "",
                    "elements": {
                        "1": {"tag": 5, "property": {"at": {"userId": "1000000000000000042", "content": "小明"}}},
                        "2": {"tag": 1, "property": {"text": {"content": " 和 "}}},
                        "3": {"tag": 5, "property": {"at": {"userId": "9001", "content": "大明星"}}},
                        "4": {"tag": 1, "property": {"text": {"content": " "}}},
                        "5": {"tag": 5, "property": {"at": {"userId": "9002", "content": "大明"}}},
                        "6": {"tag": 1, "property": {"text": {"content": " @所有人 晚上吃啥"}}},
                    },
                },
            },
        })
        sent = self.dashboard.message("51", {
            "sender_id": self.dashboard.user,
            "created_at": "1795800021",
            "type": 4,
            "content": {
                "richText": {
                    "elementIds": ["1", "2"],
                    "innerText": "",
                    "elements": {
                        "1": {"tag": 5, "property": {"at": {"userId": "1000000000000000042", "content": "小明"}}},
                        "2": {"tag": 1, "property": {"text": {"content": " 收到"}}},
                    },
                },
            },
        })
        original_read = self.dashboard.read

        def fake_read(request):
            if request.get("method") == "sender_profiles":
                profiles = [
                    {"id": "2", "name": "发言人", "avatar_key": "av-2"},
                    {"id": "1000000000000000042", "name": "林溪", "avatar_key": "av-sample-1"},
                    {"id": "9001", "name": "李四", "avatar_key": "av-9001"},
                    {"id": "9002", "name": "张三", "avatar_key": "av-9002"},
                ]
                return {"profiles": [p for p in profiles if p["id"] in request.get("ids", [])]}
            return original_read(request)

        with patch.object(self.dashboard, "read", side_effect=fake_read):
            self.dashboard.describe_senders("11", [received, sent])
            # Calling a second time must be idempotent.
            self.dashboard.describe_senders("11", [received, sent])

        self.assertEqual(received["author"], "发言人")
        self.assertEqual(received["text"], "@林溪 和 @李四 @张三 @所有人 晚上吃啥")
        self.assertEqual(sent["author"], "我")
        self.assertEqual(sent["text"], "@林溪 收到")


class DashboardActionTest(DashboardTestBase):
    def setUp(self):
        super().setUp()
        timer = patch("one_persona.interaction_gateway.server.Timer")
        timer.start()
        self.addCleanup(timer.stop)
        self.dashboard.feed("inbox", None, None, "focus")
        self.service.requests.clear()

    def desktop_board(self):
        with patch.object(dashboard, "call_service", return_value={"scope": SCOPE, "backend": "local-db"}):
            board = Dashboard(Path("unused.sock"), Path(self.directory.name), ["11"], False)
        self.addCleanup(board.executor.shutdown)
        for row in self.service.feed[0]["chats"]:
            row.update(unread_count=2, last_message_position=3, read_position=1, last_badge_count=10)
        board.feed("inbox", None, None, "focus")
        self.service.requests.clear()
        return board

    def test_manual_inbox_opening_scrolling_and_cached_refresh_leave_badges_untouched(self):
        board = self.desktop_board()
        self.assertEqual(board.snapshot()["read_mode"], "manual")
        with closing(sqlite3.connect(board.database)) as db, db:
            db.execute("INSERT INTO read_mark VALUES ('13', '{}')")
        for chat in ("11", "13"):
            self.assertIsNone(board.open(chat)["read_state"])
            self.assertTrue(board.open(chat)["cached"])
            board.refresh_history(chat, opened=True)
            for fields in ({"message": "21", "messages": ["21"]}, {"messages": []}, {"message": None}):
                with self.assertRaisesRegex(ValueError, "manual_read_required"):
                    board.set_read({"chat": chat, "read": True, **fields})
            with self.assertRaisesRegex(ValueError, "manual_read_required"):
                board.set_read({"chat": chat, "read": False})
            self.assertEqual(board.publish_chats([chat])[0]["unread"], 2)
        with closing(sqlite3.connect(board.database)) as db:
            self.assertEqual(db.execute("SELECT * FROM read_mark").fetchall(), [("13", "{}")])
        self.assertNotIn("mark_read", self.methods())
        self.assertNotIn("mark_unread", self.methods())

    def test_manual_button_submits_once_and_remote_read_still_updates_the_inbox(self):
        board = self.desktop_board()
        action = {"chat": "11", "read": True}
        with patch.object(board, "read", side_effect=ValueError("gateway_rejected")):
            with self.assertRaisesRegex(ValueError, "gateway_rejected"):
                board.set_read(action)
        self.assertEqual(board.publish_chats(["11"])[0]["unread"], 2)
        def submit(request):
            result = self.service(None, request)
            if request["method"] == "mark_read":
                return dict(result, read_position=3, badge_count=10)
            return result
        with patch.object(board, "read", side_effect=submit):
            self.assertEqual(board.set_read(action)["unread"], 0)
        self.service.unread["11"] = dict(last_message_position=4, last_badge_count=11, unread_count=3)
        self.assertEqual(board.publish_chats(["11"])[0]["unread"], 1)
        self.service.unread["11"].update(read_position=4, unread_count=0)
        self.assertEqual(board.publish_chats(["11"])[0]["unread"], 0)
        self.assertEqual([r for r in self.service.requests if r["method"] == "mark_read"],
                         [{"chat": "11", "method": "mark_read"}])

    def test_local_read_preserves_later_badges_until_feed_confirms(self):
        board = self.dashboard
        board.local = True
        preview = dict(read_position=10, last_message_position=19, last_badge_count=104, unread_count=4)
        board.chat_metadata["11"].update(preview)
        body = {"chat": "11", "read": True, "message": "21"}
        with patch.object(board, "read", side_effect=ValueError("gateway_rejected")):
            with self.assertRaises(ValueError):
                board.set_read(body)
        self.assertFalse(board.pending_reads)
        with patch.object(board, "read", return_value={"read_position": 14, "badge_count": 103}):
            result = board.set_read(body)
        self.assertEqual((result["read_position"], result["unread"]), (14, 1))
        board.submitted_read("11", {"read_position": 13, "badge_count": 102})
        self.assertEqual(board.read_preview("11", preview)["unread_count"], 1)
        board.submitted_read("11", {"read_position": 18, "badge_count": 104})
        self.assertEqual(board.read_preview("11", preview)["unread_count"], 0)
        newer = dict(preview, last_message_position=20, last_badge_count=105, unread_count=5)
        self.assertEqual(board.read_preview("11", newer)["unread_count"], 1)
        confirmed = dict(newer, read_position=20, unread_count=0)
        self.assertEqual(board.read_preview("11", confirmed), confirmed)
        self.assertFalse(board.pending_reads)
        self.assertEqual(board.chat_metadata["11"]["read_position"], 10)
        with patch.object(dashboard, "READ_SYNC_GRACE", 0):
            board.submitted_read("11", {"read_position": 19, "badge_count": 104})
        self.assertEqual(board.read_preview("11", preview), preview)

    def test_opening_a_chat_reads_nothing_until_the_page_reports_what_it_showed(self):
        opened = self.dashboard.open("11")
        self.assertNotIn("mark_read", self.methods())
        self.assertEqual((opened["messages"][0]["position"], opened["messages"][0]["is_badged"]), (1, True))
        self.assertEqual(self.dashboard.read_marks(["11"]), {})
        self.assertEqual(self.dashboard.set_read({"chat": "11", "read": True, "message": "21", "messages": ["21"]}),
                         {"chat": "11", "read_up_to": "21"})
        request = self.service.requests[-1]
        self.assertEqual((request["method"], request["message"], request["messages"]), ("mark_read", "21", ["21"]))
        with self.assertRaisesRegex(ValueError, "invalid_read_messages"):
            self.dashboard.set_read({"chat": "11", "read": True, "message": "21", "messages": "21"})

        local = Dashboard(Path("unused.sock"), Path(self.directory.name) / "local", ["11"], False, sync_read=False)
        self.addCleanup(local.executor.shutdown)
        local.feed("inbox", None, None, "focus")
        self.service.requests.clear()
        local.open("11")
        self.assertNotIn("mark_read", self.methods())
        self.assertIn("11", local.read_marks(["11"]))

    def test_replies_show_the_quoted_message_and_reactions_mark_my_own(self):
        self.service.history = [
            {"id": "40", "position": 1, "message": {"sender_id": "7", "created_at": "1795800000", "content": "要不要插件化"}},
            {"id": "41", "position": 2, "message": {"sender_id": "42", "created_at": "1795800100", "content": "不支持吧",
                                                    "parent_id": "40", "reactions": [
                                                        {"type": "OK", "count": 2, "users": ["7", "42"]},
                                                        {"type": "THUMBSUP", "count": 1, "users": ["7"]}]}},
            {"id": "43", "position": 3, "message": {"sender_id": "7", "created_at": "1795800200", "content": "回复旧消息",
                                                    "parent_id": "30"}},
        ]
        messages = {row["id"]: row for row in self.dashboard.open("11")["messages"]}
        self.assertEqual(messages["41"]["reply_to"], {"id": "40", "author": "林溪", "text": "要不要插件化"})
        self.assertEqual(messages["41"]["reactions"], [{"type": "OK", "count": 2, "mine": True},
                                                       {"type": "THUMBSUP", "count": 1, "mine": False}])
        self.assertEqual(messages["43"]["reply_to"]["text"], "更早的消息")
        self.assertIn({"method": "message", "chat": "11", "id": "30", "scope": SCOPE}, self.service.requests)

    def test_sending_with_a_target_quotes_it_and_reacting_goes_to_the_service(self):
        self.dashboard.react({"chat": "11", "message": "21", "type": "THUMBSUP"})
        self.assertEqual(self.service.requests[-1], {"method": "react", "chat": "11", "message": "21", "type": "THUMBSUP",
                                                     "remove": False, "scope": SCOPE})
        self.dashboard.send({"chat": "11", "text": "收到", "to": "21", "request_id": "r1"})
        sent = self.service.requests[-1]
        self.assertEqual((sent["method"], sent["to"], sent["text"]), ("reply", "21", "收到"))

    def test_pushed_chats_refresh_the_open_chat_and_their_rows(self):
        self.dashboard.focus = "11"
        self.dashboard.events.listen(1)
        self.dashboard.live_update({"11", "15", "99"})
        self.assertEqual(sorted(self.scheduled), [("feed",), ("focus",), ("live",)])
        self.assertEqual(self.dashboard.live_pending, {"11", "15"})

    def test_marking_unread_shows_at_once_while_the_messenger_catches_up(self):
        view = self.dashboard.set_read({"chat": "13", "read": False})
        self.assertEqual(self.methods()[0], "mark_unread")
        self.assertEqual(view["unread"], 1)
        self.assertEqual(self.dashboard.events.events[-1][1], "chats")

        view = self.dashboard.set_read({"chat": "11", "read": True})
        self.assertEqual((view["unread"], view.get("dot")), (0, False))

    def test_a_local_mute_moves_a_chat_out_of_the_default_list(self):
        view = self.dashboard.set_mute({"chat": "11", "muted": True})
        self.assertEqual((view["category"], view["muted"], view["muted_local"]), ("muted", True, True))
        cached = self.dashboard.cached_feed("inbox", None, "focus")
        self.assertNotIn("11", [row["id"] for row in cached["chats"]])
        self.assertEqual(self.dashboard.set_mute({"chat": "11", "muted": False})["muted_local"], None)
        # A chat the messenger mutes stays muted unless the dashboard choice says otherwise.
        self.assertEqual(self.dashboard.set_mute({"chat": "12", "muted": False})["category"], "groups")

    def test_the_emoji_set_is_saved_and_each_image_is_read_once(self):
        keep_emoji_catalog(self)
        self.dashboard.refresh_emojis()
        self.assertEqual(self.dashboard.events.events[-1][1], "emojis")
        self.assertEqual(self.dashboard.emoji_image("Lark_Emoji_Smirk_0"), ("image/png", b"\x89PNG"))
        self.assertEqual(self.dashboard.emoji_image("坏笑"), ("image/png", b"\x89PNG"))
        self.assertEqual(self.methods().count("emoji_image"), 1)
        with self.assertRaisesRegex(ValueError, "unknown_emoji"):
            self.dashboard.emoji_image("NOPE")
        # A restarted dashboard names emoji from its saved copy before the messenger answers.
        vars(emoji.CATALOG).update(emojis={}, names={})
        Dashboard(Path("unused.sock"), Path(self.directory.name), ["11"], False).executor.shutdown()
        self.assertEqual(emoji.label("SMIRK"), "坏笑")

    def test_images_come_through_the_authorized_download_once(self):
        self.assertEqual(self.dashboard.image("11", "21", 1), ("image/png", b"\x89PNG"))
        self.assertEqual(self.dashboard.image("11", "21", 1), ("image/png", b"\x89PNG"))
        self.assertEqual(self.methods().count("attachment_open"), 1)
        with self.assertRaisesRegex(ValueError, "invalid_avatar_key"):
            self.dashboard.avatar("../secret")


class HubTest(DashboardTestBase):
    def setUp(self):
        super().setUp()
        self.hub = self.dashboard.hub
        self.dashboard.feed("inbox", None, None, "focus")
        self.hook = self.hub.webhooks.add("https://example.test/hook")

    def watcher_event(self, message_id, sender="7", parent=None, at=None):
        content = {"richText": {"elementIds": ["1"], "innerText": "", "elements": {
            "1": {"property": {"text": {"content": "请看一下"}}}, **({"2": {"property": {"at": {"userId": at}}}} if at else {})}}}
        return {"type": "message.created", "event_id": f"message.created/11/{message_id}", "chat_id": "11",
                "message_id": message_id, "message": {"sender_id": sender, "created_at": "1795800000", "type": 4,
                                                      "content": content, "parent_id": parent}}

    def kinds(self):
        return [event["type"] for event in self.hub.events()]

    def test_repeated_previews_do_not_count_as_changes(self):
        preview = {"type": "chat.preview_pushed", "chat_id": "11", "unread_count": 1, "read_position": 3, "red_badge": True}
        batches = [[preview, preview], [preview], [{**preview, "read_position": 4}],
                   [{"type": "message.pushed", "chat_id": "12", "message_id": "40"}]]
        updates = []
        self.dashboard.call = lambda request: {"events": batches.pop(0)}
        self.dashboard.live_update = updates.append
        for _ in range(4):
            self.hub.drain_pushes()
        self.assertEqual(updates, [{"11"}, {"12"}])

    def test_a_received_message_becomes_hub_events_and_is_queued_for_analysis(self):
        self.dashboard.record(self.watcher_event("31", parent="30", at="42"), 1795800000000, 0)
        self.dashboard.record(self.watcher_event("32", sender="42"), 1795800001000, 0)
        self.hub.process_receipts()
        self.assertEqual(self.kinds(), ["message.received", "message.mentioned", "message.replied"])
        received = self.hub.events()[0]
        self.assertEqual(received["data"]["chat"]["name"], "林溪")
        self.assertEqual(received["data"]["message"]["sender"], {"id": "7", "name": "林溪"})
        self.assertTrue(received["data"]["message"]["mentions_me"])
        self.assertEqual(self.hub.analyst.status()["queued"], 1)
        self.assertEqual(self.hub.webhooks.hooks()[0]["deliveries"]["pending"], 3)
        # A receipt is announced once, also after a restart of the hub.
        self.hub.process_receipts()
        self.assertEqual(len(self.kinds()), 3)

    def test_pure_system_notices_do_not_enter_the_analysis_queue(self):
        received = 1_795_800_000_000
        notice = self.watcher_event("61", sender="1")
        notice["message"].update(type=6, content=None)
        self.dashboard.record(notice, received, 0)
        self.hub.process_receipts()
        self.assertEqual(self.hub.analyst.queue_summary(), {})
        self.assertEqual(self.kinds(), ["message.received"])

        base = {"time": received, "direction": "received", "text": " 系统消息 ", "sender_id": "1", "author": "用户 1"}
        for identifier, fields in (
                ("62", {"sender_id": "7", "author": "系统消息"}),
                ("63", {"sender_id": "7", "author": "林溪"}),
                ("64", {"card": {"label": "卡片"}}),
                ("65", {"forward_excerpt": "转发原文"}),
                ("66", {"image_ocr": ["截图文字"]}),
        ):
            message = {**base, **fields, "id": identifier}
            with patch.object(self.dashboard, "describe_senders"):
                self.hub.handle(identifier, "11", "message.created", message, None, received)
        with closing(sqlite3.connect(self.hub.analyst.database)) as db:
            ids = db.execute("SELECT message_id FROM analysis_queue_message ORDER BY rowid").fetchall()
        self.assertEqual(ids, [("63",), ("64",), ("65",), ("66",)])
        self.assertEqual(self.hub.analyst.status()["queued_messages"], 4)

    def test_private_mentions_and_replies_to_me_are_marked_direct_in_the_queue(self):
        self.hub.analyst.update_config({"min_messages": 5})
        self.dashboard.remember_previews([{"id": str(i), "type": "group", "muted": False} for i in range(51, 56)])
        cases = [
            ("11", "61", "7", None, False),
            ("51", "62", "7", None, True),
            ("52", "63", "7", "30", False),
            ("53", "64", "7", "29", False),
            ("54", "65", "42", None, True),
            ("55", "66", "7", None, False),
        ]
        for chat, identifier, sender, parent, mention in cases:
            event = self.watcher_event(identifier, sender=sender, parent=parent, at="42" if mention else None)
            message = self.dashboard.message(identifier, event["message"])
            self.hub.handle(event["event_id"], chat, "message.created", message, None, 1795800000000)
        with closing(sqlite3.connect(self.hub.analyst.database)) as db:
            self.assertEqual(db.execute("SELECT chat, has_incoming, has_direct FROM analysis_queue ORDER BY chat").fetchall(),
                             [("11", 1, 1), ("51", 1, 1), ("52", 1, 1), ("53", 1, 0), ("54", 0, 0), ("55", 1, 0)])
        self.assertEqual([row["id"] for row in self.service.requests if row["method"] == "message"], ["30", "29"])
        self.assertEqual(self.kinds().count("message.replied"), 1)
        status = self.hub.analyst.status()
        self.assertEqual((status["queued"], status["accumulating"], status["accumulating_messages"]), (5, 2, 2))

    def test_stale_historical_backfill_messages_are_skipped_by_auto_analysis_and_webhooks(self):
        old_sec = 1743079424  # 2025-03-27
        received_ms = 1796295600000  # 2026-12-03
        event = {"event_id": "message.created/11/991", "type": "message.created", "chat_id": "11", "message_id": "991",
                 "message": {"sender_id": "7", "created_at": str(old_sec), "type": 4, "content": {"text": "陈年回复串"}}}
        self.dashboard.record(event, received_ms, 0)
        self.hub.process_receipts()
        self.assertEqual(self.hub.analyst.queue_summary("11"), {})
        self.assertEqual(self.kinds(), [])

    def test_forward_expansion_limits_original_items_and_excerpt_length(self):
        source = {"id": "21", "card": {"label": "合并转发"}, "time": 1795800000000}
        self.service.forwards["21", None] = [forwarded(str(i), str(100 + i), 4, f"消息 {i}.") for i in range(1, 26)]
        first, = self.hub.expand_forwards("11", [source])
        self.assertIn("消息 20.", first["forward_excerpt"])
        self.assertNotIn("消息 21.", first["forward_excerpt"])
        self.assertNotIn("forward_excerpt", source)
        self.service.forwards["21", None] = [forwarded("1", "101", 4, "内容" * 3000)]
        bounded, = self.hub.expand_forwards("11", [source])
        self.assertLessEqual(len(bounded["forward_excerpt"]), agent.FORWARD_EXCERPT_CHARS)
        self.assertTrue(bounded["forward_excerpt"].endswith("…"))

    def test_an_analysis_reads_like_a_message_from_the_assistant(self):
        record = {"id": "an_1", "chat": "11", "message_ids": ["31"], "last_message_id": "31", "created_at": 5,
                  "source": "auto", "provider": "magpie", "model": "m", "duration_ms": 900,
                  "result": {"summary": "林溪请我看一下", "category": "request", "priority": "high", "needs_reply": True,
                             "reason": "点名", "action_items": [], "suggested_reply": "好的，我看看"}}
        self.hub.analysis_done(record)
        event, = self.hub.events()
        self.assertEqual(event["type"], "analysis.created")
        self.assertEqual(event["data"]["message"]["sender"]["name"], "Persona 助手")
        self.assertEqual(event["data"]["message"]["text"], "林溪请我看一下\n建议回复：好的，我看看")
        self.assertEqual(event["data"]["message"]["in_reply_to"], ["31"])
        view = self.dashboard.chat_view("11", self.dashboard.chat_metadata["11"])
        self.assertEqual((view["attention"]["needs_reply"], view["attention"]["priority"]), (True, "high"))

    def test_analysis_pages_use_the_saved_chats_and_keep_results_with_identical_timestamps(self):
        stamp = dashboard.now_ms()
        for identifier, chat in (("an_a", "11"), ("an_b", "11"), ("an_c", "15")):
            self.hub.analyst.store({"id": identifier, "chat": chat, "message_ids": ["31"], "last_message_id": "31",
                                    "created_at": stamp, "source": "auto", "provider": "magpie", "model": "m"})
        self.service.requests.clear()
        newest = self.dashboard.analyses(None, 2, None)
        self.assertEqual([row["id"] for row in newest["analyses"]], ["an_c", "an_b"])
        self.assertEqual([row["name"] for row in newest["chats"]], ["联调群", "林溪"])
        older = self.dashboard.analyses(None, 2, newest["next_cursor"])
        self.assertEqual([row["id"] for row in older["analyses"]], ["an_a"])
        self.assertIsNone(older["next_cursor"])
        self.assertEqual(self.methods(), [])

    def test_contact_requests_already_there_are_not_announced(self):
        self.hub.poll_contacts()
        self.assertEqual(self.kinds(), [])
        self.service.applications.append({"id": "501", "kind": "contact", "pending": True, "user": {"name": "新同事"}})
        self.service.applications.append({"id": "601", "kind": "chat", "pending": True, "user": {"name": "申请入群"}})
        self.hub.poll_contacts()
        self.hub.poll_contacts()
        self.assertEqual(self.kinds(), ["contact.requested", "chat.join_requested"])

    def test_login_changes_are_announced(self):
        offline = {"online": False, "login_required": False, "checked_at": 1}
        self.hub.session_changed({**offline, "online": True}, {**offline, "login_required": True})
        self.hub.session_changed(offline, {**offline, "online": True, "checked_at": 2})
        self.assertEqual(self.kinds(), ["session.login_required", "session.restored"])


class AgentAPITest(DashboardTestBase):
    def setUp(self):
        super().setUp()
        self.analyst = self.dashboard.hub.analyst
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), dashboard.Handler)
        self.server.dashboard = self.dashboard
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def request(self, path, body=None, *, authenticate=True, origin=None):
        fields = {"X-Persona-Dashboard": self.dashboard.browser_token} if authenticate else {}
        payload = None
        if body is not None:
            fields.update({"Content-Type": "application/json", "Origin": self.origin if origin is None else origin})
            payload = json.dumps(body).encode()
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            connection.request("GET" if payload is None else "POST", path, payload, fields)
            response = connection.getresponse()
            data = json.load(response) if response.getheader("Content-Type", "").startswith("application/json") else response.read()
            return response.status, data
        finally:
            connection.close()

    def test_config_and_tryout_require_the_dashboard_token_and_post_origin(self):
        denied = (403, {"error": "dashboard_session_required"})
        self.assertEqual(self.request("/api/agent/config", authenticate=False), denied)
        for path in ("/api/agent/config", "/api/agent/test"):
            with self.subTest(path=path):
                self.assertEqual(self.request(path, {}, authenticate=False), denied)
                self.assertEqual(self.request(path, {}, origin="https://elsewhere.test"), denied)
                self.assertEqual(self.request(path, {}, origin=""), denied)
        self.assertFalse(self.analyst.config_path.exists())

    def test_config_get_post_updates_only_editable_fields_and_persists_prompt(self):
        path = self.analyst.config_path
        agent.save_config({"providers": {"magpie": {"api_key": "secret-for-tests"}}}, path)
        status, initial = self.request("/api/agent/config")
        self.assertEqual(status, 200)
        self.assertEqual((initial["enabled"], initial["debounce_seconds"], initial["prompt"]),
                         (True, 10 * 60, agent.DEFAULT_PROMPT))
        self.assertEqual((initial["min_messages"], initial["bypass_min_for_direct"]), (1, True))
        self.assertEqual((initial["decay_step_messages"], initial["max_batch_messages"]), (0, 100))
        self.assertEqual((initial["max_wait_seconds"], initial["min_debounce_seconds"]), (1800, 180))
        self.assertTrue(initial["providers"]["magpie"]["has_api_key"])
        self.assertNotIn("secret-for-tests", json.dumps(initial))
        self.assertIsInstance(initial["providers"]["codex"]["command"], str)
        status, updated = self.request("/api/agent/config", {"provider": "codex", "debounce_seconds": 15.5,
                                                            "context_messages": 200, "prompt": "请帮助{me}",
                                                            "min_messages": 45, "bypass_min_for_direct": False,
                                                            "max_batch_messages": 0, "max_wait_seconds": 60.5,
                                                            "providers": {"codex": {"timeout": 88}}})
        self.assertEqual(status, 200)
        self.assertEqual((updated["provider"], updated["debounce_seconds"], updated["context_messages"]), ("codex", 15.5, 200))
        self.assertEqual(updated["providers"]["codex"]["timeout"], 88)
        self.assertEqual((updated["min_messages"], updated["bypass_min_for_direct"]), (45, False))
        self.assertEqual(updated["max_batch_messages"], 0)
        self.assertEqual(updated["max_wait_seconds"], 60.5)
        self.assertEqual((updated["prompt"], updated["is_custom_prompt"]), (agent.prompt_text(agent.load_config(path)), True))
        self.assertEqual(Path(updated["prompt_file"]).stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.request("/api/agent/config"), (200, updated))
        status, reset = self.request("/api/agent/config", {"prompt": agent.DEFAULT_PROMPT + "\n"})
        self.assertEqual((status, reset["prompt_file"], reset["prompt"], reset["is_custom_prompt"]),
                         (200, None, agent.DEFAULT_PROMPT, False))

    def test_config_api_reports_validation_and_blocks_command_replacement(self):
        endpoint = "/api/agent/config"
        for body, code in (([], "invalid_agent_config"), ({"enabled": "on"}, "invalid_agent_enabled"),
                           ({"min_messages": 0}, "invalid_agent_min_messages"),
                           ({"max_batch_messages": 9}, "invalid_agent_max_batch_messages"),
                           ({"max_wait_seconds": 86401}, "invalid_agent_max_wait_seconds"),
                           ({"bypass_min_for_direct": 1}, "invalid_agent_bypass_min_for_direct"),
                           ({"providers": {"codex": {"command": ["anything"]}}}, "agent_command_read_only")):
            with self.subTest(body=body):
                self.assertEqual(self.request(endpoint, body), (503, {"error": code}))
        self.assertEqual(self.analyst.config()["providers"]["codex"]["command"], agent.DEFAULT_CONFIG["providers"]["codex"]["command"])
        self.assertFalse(self.analyst.config_path.exists())

    def test_tryout_returns_inputs_and_result_but_does_not_store_or_publish_analysis(self):
        self.analyst.update_config({"provider": "codex", "prompt": "你好，{me}"})
        self.analyst.enqueue("11", "21")
        cursor = self.dashboard.events.cursor()
        usage = {"model": "chat-m", "input_tokens": 45, "output_tokens": 21}
        result = {"summary": "有人需要帮忙", "category": "request", "priority": "high", "needs_reply": True,
                  "reason": "直接发来请求", "action_items": [], "suggested_reply": "我来看看"}
        with patch.dict(agent.PROVIDERS, {"command": lambda *_: (json.dumps(result), usage)}):
            status, response = self.request("/api/agent/test", {"text": "方便帮忙看一下吗"})
        self.assertEqual(status, 200)
        self.assertEqual((response["provider"], response["model"], response["usage"], response["result"]),
                         ("codex", "chat-m", usage, {**result, "topics": []}))
        self.assertGreaterEqual(response["duration_ms"], 0)
        self.assertIn("方便帮忙看一下吗", response["prompt"])
        self.assertEqual(response["system_prompt"], "你好，我")
        self.assertEqual(self.analyst.recent(), [])
        self.assertEqual(self.analyst.status()["queued"], 1)
        self.assertEqual(self.dashboard.events.cursor(), cursor)

    def test_tryout_returns_a_service_error_code_without_provider_details(self):
        self.analyst.update_config({"provider": "codex"})
        endpoint = "/api/agent/test"
        self.assertEqual(self.request(endpoint, []), (503, {"error": "invalid_request"}))
        self.assertEqual(self.request(endpoint, {"text": 1}), (503, {"error": "invalid_agent_test_text"}))

        def fail(*_):
            raise agent.AnalysisError("agent_command_timed_out", detail="private provider detail")

        with patch.dict(agent.PROVIDERS, {"command": fail}):
            self.assertEqual(self.request(endpoint, {}), (503, {"error": "agent_command_timed_out"}))
        self.assertEqual(self.analyst.recent(), [])

    def test_model_catalog_allows_refresh_and_provider_selection_and_keeps_the_old_routes(self):
        agent.save_config({"provider": "codex", "providers": {"other": {"type": "anthropic",
                                                                       "base_url": "http://gateway.test"}}}, self.analyst.config_path)
        endpoint = "/api/agent/models"

        def fetch(settings):
            name = "gateway-model" if settings["base_url"] == "http://gateway.test" else "magpie-model"
            return {name: {"id": name, "name": name}}

        with patch.object(agent, "fetch_models", side_effect=fetch) as models:
            self.assertEqual(self.request(endpoint), (200, {"active_provider": "codex", "active_model": None,
                                                            "models": [{"id": "magpie-model", "name": "magpie-model"}]}))
            self.assertEqual(self.request(endpoint, {"model": "magpie-model"}),
                             (200, {"active_provider": "magpie", "active_model": "magpie-model"}))
            path = endpoint + "?provider=other"
            self.assertEqual(self.request(path)[1]["models"], [{"id": "gateway-model", "name": "gateway-model"}])
            self.request(path)
            self.request(path + "&refresh=1")
            self.assertEqual(models.call_count, 3)
        self.assertEqual(self.request(endpoint + "?provider=codex"), (503, {"error": "analysis_model_catalog_unavailable"}))

    def test_reanalysis_uses_the_saved_trigger_ids_and_recovers_legacy_messages(self):
        self.analyst.update_config({"provider": "codex", "prompt": "现在用的提示词"})
        stamp = dashboard.now_ms()
        ids = [str(100 + index) for index in range(21)]
        original = {"id": "an_previous", "chat": "11", "message_ids": ids, "last_message_id": ids[-1],
                    "created_at": stamp, "source": "auto", "provider": "magpie", "model": "m"}
        self.analyst.store(original, {"messages": [{"id": identifier, "text": f"原文 {identifier}", "time": stamp + index}
                                                    for index, identifier in enumerate(ids)]})
        self.analyst.store({**original, "id": "an_legacy", "message_ids": ["30"], "last_message_id": "30"})
        self.dashboard.session["online"] = True
        with patch.dict(agent.PROVIDERS, {"command": lambda *_: ('{"summary":"已重跑"}', {"model": "m2"})}):
            status, record = self.request("/api/analyze", {"chat": "11", "analysis_id": original["id"], "messages": ids})
            self.assertEqual((status, record["message_ids"], record["source"]), (200, ids, "manual"))
            detail = self.request("/api/analyses/" + record["id"])[1]
            self.assertEqual(detail["input_messages"], len(ids))
            self.assertEqual(detail["prompt"].count("【新】"), len(ids))
            self.assertEqual(detail["system_prompt"], "现在用的提示词")
            self.assertEqual(self.request("/api/analyze", {"chat": "11", "analysis_id": "missing"}),
                             (503, {"error": "analysis_not_found"}))
            status, legacy = self.request("/api/analyze", {"chat": "11", "analysis_id": "an_legacy", "messages": ["30"]})
            self.assertEqual((status, legacy["message_ids"]), (200, ["30"]))
            recovered = self.request("/api/analyses/" + legacy["id"])[1]
            self.assertIn("更早的消息", recovered["prompt"])

    def test_manual_analysis_uses_the_saved_history_read_limit(self):
        self.analyst.update_config({"provider": "codex", "context_messages": 38})
        self.service.requests.clear()
        with patch.dict(agent.PROVIDERS, {"command": lambda *_: ('{"summary":"结果"}', {})}):
            status, record = self.request("/api/analyze", {"chat": "11", "messages": []})
        self.assertEqual((status, record["message_ids"]), (200, ["21"]))
        self.assertEqual([request["limit"] for request in self.service.requests if request["method"] == "messages"], [38])

    def test_queued_only_chat_is_discoverable_and_flush_requires_the_token_and_origin(self):
        self.analyst.update_config({"provider": "codex", "min_messages": 20})
        endpoint = "/api/analyses/flush"
        body = {"chat": "11"}
        roster = "/api/analyses/chats"
        stamp = dashboard.now_ms()
        self.dashboard.remember_previews([{"id": "11", "type": "group", "name": "待分析会话"}])
        for chat, identifier in (("11", "51"), ("99999", "52")):
            self.analyst.enqueue(chat, identifier, {"id": identifier, "time": stamp, "direction": "received", "text": "新事项"})
        self.assertEqual(self.request(endpoint, body, authenticate=False), (403, {"error": "dashboard_session_required"}))
        self.assertEqual(self.request(endpoint, body, origin="https://elsewhere.test"), (403, {"error": "dashboard_session_required"}))
        self.assertEqual(self.request(endpoint, {"chat": "99999"}), (503, {"error": "unknown_conversation"}))
        code, data = self.request(roster)
        self.assertEqual(code, 200)
        item, = data["chats"]
        self.assertEqual((item["chat"]["id"], item["analysis_count"], item["queue"]["count"], item["queue"]["meets_threshold"]),
                         ("11", 0, 1, False))
        self.assertEqual(self.request(roster + "?" + urlencode({"q": "待分析"}))[1], data)
        self.assertEqual(self.request(roster + "?q=unmatched")[1], {"chats": []})
        with patch.dict(agent.PROVIDERS, {"command": lambda *_: ('{"summary":"队列已处理"}', {})}):
            status, record = self.request(endpoint, body)
        self.assertEqual((status, record["id"], record["source"], record["message_ids"]),
                         (200, item["queue"]["batch_id"], "manual", ["51"]))
        updated, = self.request(roster)[1]["chats"]
        self.assertEqual((updated["analysis_count"], updated["queue"]), (1, None))
        self.assertEqual(self.request(endpoint, body), (503, {"error": "analysis_queue_empty"}))
        queue_updates = [json.loads(payload) for _, kind, payload in self.dashboard.events.events if kind == "queue"]
        self.assertGreaterEqual(queue_updates.count(body), 3)  # Enqueued, claimed, and finished.

    def test_queue_context_prepends_labeled_prior_messages_but_rerun_uses_only_new_snapshots(self):
        self.analyst.update_config({"provider": "codex", "context_messages": 2})
        stamp = dashboard.now_ms() - 4000

        def row(identifier, when, text, sender="7"):
            return {"id": identifier, "time": when, "text": text, "sender_id": sender,
                    "direction": "sent" if sender == "42" else "received"}

        old = row("51", stamp, "先讨论发布时间")
        cached = row("52", stamp + 1000, "我去核对版本", sender="42")
        trigger = row("53", stamp + 2000, "版本已核对，可以发布")
        reply = {**row("56", stamp + 2500, "我回复的是上一批那条发布时间"), "parent_id": old["id"]}
        previous_topic = {"topic_key": "release", "title": "版本发布", "summary": "先确认版本。", "tags": ["发布"],
                          "msg_indices": [1]}
        outputs = iter(({"summary": "发布前先核对版本。", "topics": [previous_topic]},
                        {"summary": "版本确认完成。", "topics": [{**previous_topic, "topic_key": "ＲＥＬＥＡＳＥ",
                                                                     "summary": "可以发布。", "msg_indices": [1]}]},
                        {"summary": "复查版本确认。", "topics": [{**previous_topic, "msg_indices": [1, 2]}]}))
        with patch.dict(agent.PROVIDERS, {"command": lambda *_: (json.dumps(next(outputs)), {})}):
            self.analyst.enqueue("11", old["id"], old, received=stamp)
            with patch.object(agent, "now_ms", return_value=stamp + 500):
                previous = self.analyst.flush_chat("11")
            with closing(sqlite3.connect(self.dashboard.database)) as db, db:
                receipts = [old, row("53", stamp + 1000, "重复 ID"), row("54", stamp + 2000, "同一时刻"),
                            row("57", stamp + 1500, "系统消息", sender="1"),
                            row("58", stamp + 1600, "系统消息", sender="1"), row("50", stamp - 1000, "更早的消息")]
                db.executemany("""INSERT INTO receipts (event_id, chat, type, received, message, hub_state)
                                  VALUES (?, '11', 'message.created', ?, ?, 'done')""",
                               ((row["id"], stamp + 3000 + index, json.dumps(row)) for index, row in enumerate(receipts)))
            self.dashboard.store_history("11", {"messages": [cached, row("59", stamp + 1800, "系统消息", sender="1"),
                                                             row("55", stamp + 3000, "批次之后")]})
            for message in (trigger, reply):
                self.analyst.enqueue("11", message["id"], message, received=message["time"])
            status, result = self.request("/api/analyses/flush", {"chat": "11"})
            self.assertEqual((status, result["message_ids"]), (200, ["53", "56"]))
            detail = self.request("/api/analyses/" + result["id"])[1]
            self.assertEqual(detail["previous_analysis_id"], previous["id"])
            self.assertEqual([row["id"] for row in detail["messages"]], ["51", "52", "53", "56"])
            self.assertEqual(set(detail["message_tags"]), {"53", "56"})
            self.assertEqual(self.analyst.message_topic_keys("11", ["51", "52", "53", "56"]),
                             {"51": "release", "53": "ＲＥＬＥＡＳＥ", "56": "ＲＥＬＥＡＳＥ"})
            self.assertEqual(result["result"]["topics"][0]["message_ids"], ["53", "56"])
            lines = detail["prompt"].splitlines()
            prior_line = next(line for line in lines if line.endswith("林溪：先讨论发布时间"))
            self.assertTrue(prior_line.startswith("[前文·已归类: release] "))
            self.assertIn("我去核对版本", detail["prompt"])
            new_lines = [line for line in lines if line.startswith("【新】")]
            self.assertEqual(len(new_lines), 2)
            self.assertTrue(new_lines[0].endswith("林溪：版本已核对，可以发布"))
            self.assertLess(lines.index(prior_line), lines.index(new_lines[0]))
            self.assertNotIn("系统消息", detail["prompt"])
            self.assertIn('topic_key="release"｜版本发布：先确认版本。', detail["prompt"])
            self.assertIn("总览：发布前先核对版本。", detail["prompt"])
            with patch.object(self.dashboard.hub, "prior_analysis_messages", side_effect=AssertionError("rerun added context")):
                code, rerun = self.request("/api/analyze", {"chat": "11", "analysis_id": result["id"]})
            self.assertEqual(code, 200)
            rerun_detail = self.request("/api/analyses/" + rerun["id"])[1]
            self.assertEqual([row["id"] for row in rerun_detail["messages"]], ["53", "56"])
            self.assertNotIn("[前文·已归类:", rerun_detail["prompt"])
            self.assertEqual(rerun_detail["previous_analysis_id"], previous["id"])

    def test_analysis_enriches_images_with_cached_ocr_and_skips_stickers(self):
        self.analyst.update_config({"provider": "codex"})
        self.service.history = [
            {"id": "31", "position": 1, "message": {
                "sender_id": "7", "created_at": "1795800000", "type": 5,
                "content": {"image": {"origin": {"width": 600, "height": 400}}}}},
            {"id": "32", "position": 2, "message": {
                "sender_id": "42", "created_at": "1795800060", "type": 2,
                "content": {"richText": {"innerText": "每次 ssh 都这样", "imageIds": ["img1"]}}}},
            {"id": "33", "position": 3, "message": {
                "sender_id": "7", "created_at": "1795800120", "type": 10,
                "content": {"key": "sticker_1", "width": 120, "height": 120}}},
        ]
        ocr_calls = []

        def fake_ocr(items):
            ocr_calls.append([key for key, _ in items])
            return {key: ("终端 ssh 报 warning" if ":32:" in key else "纯图文字") for key, _ in items}

        prompts = []

        def provider(_, system, prompt):
            prompts.append(prompt)
            return json.dumps({"summary": "图片测试", "topics": [{
                "topic_key": "images", "title": "图片测试", "msg_indices": [1, 2, 3],
            }]}), {"model": "fixture"}

        with (patch.object(self.dashboard, "image", return_value=("image/png", b"\x89PNGfake")),
              patch.object(dashboard, "extract_images_text", side_effect=fake_ocr),
              patch.dict(agent.PROVIDERS, {"command": provider})):
            status1, first = self.request("/api/analyze", {"chat": "11", "messages": ["31", "32", "33"]})
            status2, second = self.request("/api/analyze", {"chat": "11", "messages": ["31", "32", "33"]})
        self.assertEqual((status1, status2), (200, 200))
        self.assertEqual(ocr_calls, [["image:11:31::1", "image:11:32::1"]])
        self.assertIn("林溪：[图片：纯图文字]", prompts[0])
        self.assertIn("林远：[图片：终端 ssh 报 warning] 每次 ssh 都这样", prompts[0])
        self.assertIn("林溪：表情", prompts[0])
        self.assertIn("林远：[图片：终端 ssh 报 warning] 每次 ssh 都这样", prompts[1])

    def test_authenticated_forward_reads_nested_records_and_images_by_the_outer_message_and_item(self):
        endpoint = "/api/forward/11/21"
        image = {"image": {"origin": {"width": 200, "height": 100}}}
        self.service.forwards["21", None] = [
            forwarded("1", "71", 4, "根消息"),
            forwarded("2", "72", 11, {"mergeForwardContent": {"title": "内层", "messageCount": 2}}),
            forwarded("3", "73", 5, image),
        ]
        self.service.forwards["21", "2"] = [forwarded("2.1", "81", 5, image, sender="42")]
        self.assertEqual(self.request(endpoint, authenticate=False), (403, {"error": "dashboard_session_required"}))
        status, result = self.request(endpoint)
        self.assertEqual((status, result["chat_id"], result["message_id"], result["item"]), (200, "11", "21", None))
        message, nested, picture = result["items"]
        self.assertEqual((message["item"], message["id"], message["author"], message["sender_id"], message["time"],
                          message["direction"], message["text"]), ("1", "71", "林溪", "7", 1795800000000, "received", "根消息"))
        self.assertEqual(nested["card"], {"label": "合并转发", "title": "内层", "detail": "2 条记录", "forward": True})
        self.assertEqual((picture["forward_message"], picture["forward_item"]), ("21", "3"))
        status, result = self.request(endpoint + "?item=2")
        self.assertEqual((status, result["item"]), (200, "2"))
        picture, = result["items"]
        self.assertEqual((picture["item"], picture["forward_message"], picture["forward_item"], picture["direction"]),
                         ("2.1", "21", "2.1", "sent"))
        token = self.dashboard.browser_token
        for item in ("3", "2.1", "3"):
            self.assertEqual(self.request(f"/api/image/11/21/1?item={item}&token={token}"), (200, b"\x89PNG"))
        opened = [row for row in self.service.requests if row["method"] == "attachment_open"]
        self.assertEqual([(row["chat"], row["message"], row["item"]) for row in opened], [("11", "21", "3"), ("11", "21", "2.1")])

    def test_forward_item_paths_are_validated_for_the_api_and_service(self):
        path = "/api/forward/11/21"
        for invalid in ("", "0", "2.01", "2.", "1." * 16 + "1", "9" * 129):
            with self.subTest(item=invalid):
                self.assertEqual(self.request(path + "?item=" + invalid), (503, {"error": "invalid_forward_item_path"}))
                with self.assertRaisesRegex(ValueError, "invalid_forward_item_path"):
                    read_request(encode({"method": "attachment_open", "chat": "11", "message": "21", "item": invalid}))
        self.assertEqual(self.request(path + "?item=1&item=2"), (503, {"error": "invalid_forward_item_path"}))
        self.assertEqual(self.request("/api/forward/999/21"), (503, {"error": "unknown_conversation"}))
        self.assertEqual(self.request("/api/forward/11/bad"), (503, {"error": "unknown_conversation"}))
        token = self.dashboard.browser_token
        self.assertEqual(self.request(f"/api/image/11/21/1?token={token}&item=0"), (404, {"error": "invalid_forward_item_path"}))
        self.assertNotIn("forward", self.methods())
        self.assertNotIn("attachment_open", self.methods())

    def test_existing_image_cache_keys_are_used_only_for_ordinary_images(self):
        self.dashboard.store_media("image:11:21:1", "image/png", b"old PNG bytes")
        self.assertEqual(self.dashboard.image("11", "21", 1), ("image/png", b"old PNG bytes"))
        self.assertEqual(self.dashboard.image("11", "21", 1, item="2.1"), ("image/png", b"\x89PNG"))
        self.assertEqual(self.methods().count("attachment_open"), 1)

    def test_forward_text_is_in_the_model_prompt_and_missing_contents_do_not_stop_analysis(self):
        self.analyst.update_config({"provider": "codex"})
        self.service.history = [{"id": "21", "position": 1, "message": {"type": 11, "sender_id": "7",
                                 "created_at": "1795800000", "content": {"title": "验收记录"}}}]
        self.service.forwards["21", None] = [forwarded("1", "71", 4, "周二复核 Android 冷启动记录"),
                                           forwarded("2", "72", 11, {"title": "嵌套标题"})]
        received = []

        def provider(_, system, prompt):
            received.append(prompt)
            return '{"summary":"验收记录摘要"}', {"model": "fixture"}

        with patch.dict(agent.PROVIDERS, {"command": provider}):
            status, record = self.request("/api/analyze", {"chat": "11"})
            self.assertEqual((status, record["period_start"], record["period_end"]), (200, 1795800000000, 1795800000000))
            self.assertIn("林溪：周二复核 Android 冷启动记录", received[-1])
            self.assertIn("嵌套标题", received[-1])
            details = self.request("/api/analyses/" + record["id"])[1]
            self.assertEqual(details["prompt"], received[-1])
            self.assertEqual(details["messages"][0]["card"], {"label": "合并转发", "title": "验收记录", "forward": True})
            self.assertIn("周二复核", details["messages"][0]["forward_excerpt"])
            self.service.forwards.clear()
            status, _ = self.request("/api/analyze", {"chat": "11"})
            self.assertEqual(status, 200)
            self.assertIn("验收记录", received[-1])
            self.assertNotIn("周二复核", received[-1])
        self.assertEqual([row.get("item") for row in self.service.requests if row["method"] == "forward"], [None, None])
        analysis_events = [json.loads(row) for _, kind, row in self.dashboard.events.events if kind == "analysis"]
        self.assertEqual((analysis_events[0]["period_start"], analysis_events[0]["period_end"]), (1795800000000, 1795800000000))

    def test_clear_requires_token_and_origin_and_clears_only_the_selected_analysis_history(self):
        path = "/api/analyses/clear"
        denied = (403, {"error": "dashboard_session_required"})
        self.assertEqual(self.request(path, {}, authenticate=False), denied)
        self.assertEqual(self.request(path, {}, origin="https://elsewhere.test"), denied)
        for invalid in ([], {"chat": None}, {"chat": ""}, {"chat": 11}, {"chat_id": "11"}):
            self.assertEqual(self.request(path, invalid), (503, {"error": "invalid_analysis_clear_request"}))
        hub = self.dashboard.hub
        for chat, identifier in (("11", "an_first"), ("12", "an_second")):
            record = {"id": identifier, "chat": chat, "message_ids": ["21"], "last_message_id": "21",
                      "created_at": dashboard.now_ms(), "source": "manual", "provider": "codex", "model": "fixture",
                      "result": {"summary": "示例", "priority": "high", "needs_reply": True}}
            self.analyst.store(record, {"prompt": "留存的提示词"})
            hub.attention[chat] = hub.attention_of(record)
        self.analyst.enqueue("11", "22")
        self.assertEqual(self.request(path, {"chat": "11"}), (200, {"deleted": 1}))
        self.assertEqual([record["id"] for record in self.analyst.recent()], ["an_second"])
        self.assertEqual(set(hub.attention), {"12"})
        self.assertEqual(self.request("/api/analyses/an_first"), (404, {"error": "analysis_not_found"}))
        self.assertEqual(self.request(path, {}), (200, {"deleted": 1}))
        self.assertEqual(self.analyst.recent(), [])
        self.assertEqual(hub.attention, {})
        self.assertEqual(self.analyst.status()["queued"], 1)
        events = [json.loads(row) for _, kind, row in self.dashboard.events.events if kind == "analyses-cleared"]
        self.assertEqual(events, [{"chat": "11", "deleted": 1}, {"chat": None, "deleted": 1}])

    def test_analyses_expose_real_speaker_metadata_in_topics_source_messages_and_sse(self):
        self.analyst.update_config({"provider": "codex"})
        self.dashboard.remember_previews([{"id": "11", "type": "group", "name": "联调 🌱 [坏笑]", "avatar_key": "chat_avatar"}])
        self.service.history = [
            {"id": "21", "position": 1, "message": {"sender_id": "7", "created_at": "1795800000", "type": 4, "content": {"text": "先核对启动参数"}}},
            {"id": "22", "position": 2, "message": {"sender_id": "42", "created_at": "1795800060", "type": 4, "content": {"text": "我已提交数据"}}},
        ]
        output = {"summary": "联调已提交数据。", "topics": [{"topic_key": "cold-start", "title": "启动参数", "summary": "两端比对。",
                                                           "tags": ["客户端"], "msg_indices": [1, 2],
                                                           "key_replies": [{"msg_index": 2, "point": "已提交数据 [坏笑]"}]}]}

        def provider(_, system, prompt):
            self.assertIn("@林远", system)
            self.assertRegex(prompt, r"【新】#1 \[[^\n]+\] 林溪：先核对启动参数")
            self.assertRegex(prompt, r"【新】#2 \[[^\n]+\] 林远：我已提交数据")
            return json.dumps(output), {"model": "fixture"}

        with patch.dict(agent.PROVIDERS, {"command": provider}):
            status, record = self.request("/api/analyze", {"chat": "11", "messages": ["21", "22"]})
        self.assertEqual(status, 200)
        topic, = record["result"]["topics"]
        self.assertEqual([(person["sender_id"], person["author"], person["avatar"]) for person in topic["speakers"]],
                         [("7", "林溪", "v3_avatar"), ("42", "林远", "v3_own_avatar")])
        self.assertEqual(topic["key_replies"][0]["message_id"], "22")
        detail = self.request("/api/analyses/" + record["id"])[1]
        self.assertEqual(detail["messages"][1]["avatar"], "v3_own_avatar")
        self.assertEqual(detail["message_tags"]["22"], [{"topic_id": topic["id"], "title": "启动参数", "topic_key": "cold-start"}])
        event, = [json.loads(payload) for _, kind, payload in self.dashboard.events.events if kind == "analysis"]
        self.assertEqual((event["result"]["topics"][0]["id"], event["conversation"]["avatar"]), (topic["id"], "chat_avatar"))

        self.service.requests.clear()
        graph_path = "/api/analyses/graph?chat=11"
        self.assertEqual(self.request(graph_path, authenticate=False), (403, {"error": "dashboard_session_required"}))
        for query, error in (("chat=../11", "invalid_analysis_graph_request"), ("chat=11&chat=12", "invalid_analysis_graph_request"),
                             ("chat=11&range=month", "invalid_graph_range"), ("chat=11&date=2026-02-30", "invalid_graph_date"),
                             ("chat=11&format=svg", "invalid_analysis_graph_request")):
            self.assertEqual(self.request("/api/analyses/graph?" + query), (400, {"error": error}))
        with patch.dict(agent.PROVIDERS, {name: lambda *_: self.fail("graph called a provider") for name in agent.PROVIDERS}):
            code, graph = self.request(graph_path + "&range=week&date=" + topic["day"])
            self.assertEqual((code, graph["stats"]["tagged_messages"], graph["stats"]["range"]), (200, 2, "week"))
            self.assertEqual((graph["chat"]["name"], graph["chat"]["kind"], graph["chat"]["avatar"], graph["chat"]["icon"]),
                             ("联调 🌱 [坏笑]", "普通群", "chat_avatar", "联"))
            self.dashboard.store_media("avatar:v3_own_avatar", "image/png", b"example-png")
            code, html = self.request(graph_path + "&format=html")
            self.assertEqual(code, 200)
            self.assertIn(b"PersonaClusterGraph.mountOffline", html)
            self.assertIn(b"data:image/png;base64,ZXhhbXBsZS1wbmc=", html)
            self.assertNotIn(self.dashboard.browser_token.encode(), html)
        self.assertEqual(self.methods(), [])

    def test_chat_aggregation_and_search_cover_batches_outside_the_current_page(self):
        path = "/api/analyses/chats"
        self.assertEqual(self.request(path, authenticate=False), (403, {"error": "dashboard_session_required"}))
        self.dashboard.remember_previews([{"id": "11", "type": "p2p", "name": "林溪 🌱", "avatar_key": "v3_avatar"},
                                          {"id": "12", "type": "group", "name": "发布 [坏笑]", "avatar_key": "group_avatar"}])
        stamp = dashboard.now_ms()
        message = {"id": "21", "time": stamp - 4000, "sender_id": "8", "author": "Zoë 许静", "avatar": "avatar_z"}
        topic = {"topic_key": "ios", "title": "iOS 冷启动", "tags": [], "summary": "应用启动耗时", "msg_indices": [1]}
        old = {"id": "an_old_topic", "chat": "11", "message_ids": ["21"], "last_message_id": "21",
               "created_at": stamp - 4000, "source": "auto", "provider": "codex", "model": "fixture"}
        result = agent.parse_result(json.dumps({"summary": "历史摘要", "topics": [topic]}), {1: message})
        self.analyst.store({**old, "result": result}, {"messages": [message]})
        self.analyst.update_config({"reply_remind_after_hours": 0})
        self.analyst.store({**old, "id": "an_reply", "chat": "12", "created_at": stamp - 2,
                            "result": {"summary": "等回复的发布讨论", "needs_reply": True, "priority": "high"}})
        self.analyst.store({**old, "id": "an_latest", "created_at": stamp - 1, "result": {"summary": "最近成功的摘要"}})
        self.analyst.store({**old, "id": "an_failure", "created_at": stamp, "error": "failed"})
        code, newest = self.request("/api/analyses?limit=1&chat=11")
        self.assertEqual((code, newest["analyses"][0]["id"], newest["chats"][0]["avatar"]), (200, "an_failure", "v3_avatar"))
        code, roster = self.request(path)
        self.assertEqual(code, 200)
        first, second = roster["chats"]
        self.assertEqual((first["chat"]["name"], first["analysis_count"], first["topic_count"], first["latest_at"],
                          first["message_count"], first["failed_count"], first["latest_overview"]),
                         ("林溪 🌱", 3, 1, stamp, 3, 1, "最近成功的摘要"))
        self.assertEqual((second["chat"]["avatar"], second["needs_reply_count"], second["high_priority_count"]), ("group_avatar", 1, 1))
        # Verify timeout gate and live reply suppression on /api/analyses and /api/analyses/chats
        self.analyst.update_config({"reply_remind_after_hours": 2})
        code, gated_roster = self.request(path)
        self.assertEqual(code, 200)
        gated_second = next(item for item in gated_roster["chats"] if item["chat"]["id"] == "12")
        self.assertEqual(gated_second["needs_reply_count"], 0)
        self.analyst.update_config({"reply_remind_after_hours": 0})
        for term, expected in (("🌱", ["11"]), ("ZOË", ["11"]), ("ios 冷启动", ["11"]),
                               ("历史摘要", ["11"]), ("[坏笑]", ["12"]), ("无法匹配", [])):
            query = urlencode({"q": term})
            self.assertEqual([item["chat"]["id"] for item in self.request(path + "?" + query)[1]["chats"]], expected)

    def test_backfill_paginates_history_chunks_by_day_skips_analyzed_and_chains_context(self):
        from one_persona.orchestration.scenarios.hub import split_backfill_batches
        day1 = 1795824000000  # 2026-11-28 08:00 UTC+8
        day2 = day1 + 86_400_000  # next day
        # Verify balanced chunking within a single day + day boundaries
        sample = [{"id": str(i), "time": day1 + i * 1000} for i in range(5)] + [{"id": "99", "time": day2}]
        chunks = split_backfill_batches(sample, batch_size=3)
        self.assertEqual([len(chunk) for chunk in chunks], [3, 2, 1])

        self.analyst.update_config({"provider": "codex"})
        # Three pages of history: page1 (newest, day2), page2 (day1), page3 (older than start_at -> stops)
        older = day1 - 86_400_000
        pages = {
            None: ([{"id": "103", "position": 103, "message": {"sender_id": "7", "created_at": str(day2 // 1000), "type": 4, "content": {"text": "第二天继续"}}},
                    {"id": "104", "position": 104, "message": {"sender_id": "42", "created_at": str((day2 + 60000) // 1000), "type": 4, "content": {"text": "第二天确认"}}}], 103),
            103: ([{"id": "101", "position": 101, "message": {"sender_id": "7", "created_at": str(day1 // 1000), "type": 4, "content": {"text": "第一天讨论"}}},
                   {"id": "102", "position": 102, "message": {"sender_id": "7", "created_at": str((day1 + 60000) // 1000), "type": 4, "content": {"text": "第一天结论"}}}], 101),
            101: ([{"id": "100", "position": 100, "message": {"sender_id": "7", "created_at": str(older // 1000), "type": 4, "content": {"text": "范围之外的旧消息"}}}], None),
        }

        def paged_history(chat, before=None, *, opened=False, limit=20):
            raw_items, next_before = pages[before]
            msgs = [self.dashboard.message(r["id"], r["message"], position=r["position"]) for r in raw_items]
            return {"messages": msgs, "has_gaps": False, "next_before": next_before, "history_mode": "messages", "topics": None}

        prompts = []
        outputs = iter([
            {"summary": "第一天摘要", "topics": [{"topic_key": "arch-plan", "title": "架构规划", "tags": ["技术"], "summary": "第一天讨论", "msg_indices": [1, 2], "key_replies": []}]},
            {"summary": "第二天摘要", "topics": [{"topic_key": "arch-plan", "title": "架构规划", "tags": ["技术"], "summary": "第二天继续", "msg_indices": [1, 2], "key_replies": []}]},
            {"summary": "强制重跑第一天", "topics": [{"topic_key": "arch-plan", "title": "架构规划", "msg_indices": [1, 2]}]},
            {"summary": "强制重跑第二天", "topics": [{"topic_key": "arch-plan", "title": "架构规划", "msg_indices": [1, 2]}]},
        ])

        def provider(_, system, prompt):
            prompts.append(prompt)
            return json.dumps(next(outputs)), {"model": "fixture"}

        with (patch.object(self.dashboard, "history", side_effect=paged_history),
              patch.dict(agent.PROVIDERS, {"command": provider})):
            status, job = self.request("/api/analyses/backfill", {
                "chat": "11", "start_at": day1, "end_at": day2 + 120_000, "skip_analyzed": True, "sync": True,
            })
            self.assertEqual((status, job["state"], job["fetched"], job["skipped"], job["total_batches"], job["completed_batches"]),
                             (200, "done", 4, 0, 2, 2))
            self.assertEqual(len(job["created_ids"]), 2)
            # Second batch automatically receives aggregated context from first batch!
            self.assertIn("第一天讨论", prompts[0])
            self.assertNotIn("范围之外的旧消息", prompts[0])
            self.assertIn("第一天摘要", prompts[1])
            self.assertIn('topic_key="arch-plan"', prompts[1])

            # Running again with skip_analyzed=True skips all 4 already-analyzed messages!
            status2, job2 = self.request("/api/analyses/backfill", {
                "chat": "11", "start_at": day1, "end_at": day2 + 120_000, "skip_analyzed": True, "sync": True,
            })
            self.assertEqual((status2, job2["state"], job2["fetched"], job2["skipped"], job2["total_batches"]),
                             (200, "done", 4, 4, 0))
            self.assertEqual(len(prompts), 2)

            # GET status endpoint returns latest job
            code, info = self.request("/api/analyses/backfill?chat=11")
            self.assertEqual((code, info["job"]["id"]), (200, job2["id"]))

            # skip_analyzed=False forces re-analysis
            status3, job3 = self.request("/api/analyses/backfill", {
                "chat": "11", "start_at": day1, "end_at": day2 + 120_000, "skip_analyzed": False, "sync": True,
            })
            self.assertEqual((status3, job3["state"], job3["skipped"], job3["completed_batches"]), (200, "done", 0, 2))

    def test_pinned_chats_appear_in_analysis_roster_and_date_filtering_hides_inactive_days(self):
        today_ms = dashboard.now_ms()
        old_ms = today_ms - 3 * 86_400_000
        today_day = agent.message_day(today_ms)
        old_day = agent.message_day(old_ms)
        # Pin chat 22 (today active, no analysis yet) alongside chat 11 (today analyzed) and chat 33 (old day only).
        self.dashboard.visible.update({"22", "33"})
        self.dashboard.chat_ids = ("11", "22")
        self.dashboard.remember_previews([
            {"id": "11", "type": "group", "name": "今日已分析群", "display_time": today_ms // 1000},
            {"id": "22", "type": "group", "name": "P0-AppFreeze-置顶未分析", "display_time": today_ms // 1000},
            {"id": "33", "type": "group", "name": "三天前老群", "display_time": old_ms // 1000},
        ])
        self.analyst.store({
            "id": "an_today", "chat": "11", "message_ids": ["101"], "last_message_id": "101",
            "period_start": today_ms - 1000, "period_end": today_ms, "created_at": today_ms,
            "source": "auto", "provider": "codex", "model": "fixture",
            "result": {"summary": "今日摘要", "topics": []},
        })
        self.analyst.store({
            "id": "an_old", "chat": "33", "message_ids": ["201"], "last_message_id": "201",
            "period_start": old_ms - 1000, "period_end": old_ms, "created_at": old_ms,
            "source": "auto", "provider": "codex", "model": "fixture",
            "result": {"summary": "三天前摘要", "topics": []},
        })

        # Today view includes pinned active chat 22 and analyzed chat 11, excludes inactive chat 33.
        code, today_roster = self.request(f"/api/analyses/chats?date={today_day}")
        self.assertEqual(code, 200)
        today_ids = [item["chat"]["id"] for item in today_roster["chats"]]
        self.assertEqual(set(today_ids), {"11", "22"})
        self.assertNotIn("33", today_ids)
        pinned_item = next(item for item in today_roster["chats"] if item["chat"]["id"] == "22")
        self.assertTrue(pinned_item["pinned"])
        self.assertEqual(pinned_item["analysis_count"], 0)
        self.assertIn(today_day, today_roster["dates"])
        self.assertIn(old_day, today_roster["dates"])

        # Old day view shows only chat 33 and its records.
        code, old_roster = self.request(f"/api/analyses/chats?date={old_day}")
        self.assertEqual((code, [item["chat"]["id"] for item in old_roster["chats"]]), (200, ["33"]))
        code, today_for_old = self.request(f"/api/analyses?chat=33&date={today_day}")
        self.assertEqual((code, today_for_old["analyses"]), (200, []))
        code, old_for_old = self.request(f"/api/analyses?chat=33&date={old_day}")
        self.assertEqual((code, [row["id"] for row in old_for_old["analyses"]]), (200, ["an_old"]))

        # "all" date view returns every chat including pinned and historical.
        code, all_roster = self.request("/api/analyses/chats?date=all")
        self.assertEqual((code, {item["chat"]["id"] for item in all_roster["chats"]}), (200, {"11", "22", "33"}))

    def test_custom_analysis_reads_recent_messages_persists_reply_and_enforces_auth(self):
        self.analyst.update_config({"provider": "codex"})
        now = dashboard.now_ms()
        sample = [
            {"id": "301", "time": now - 3000, "author": "甲", "sender_id": "7", "direction": "received", "text": "libdemo 卡顿怎么回事"},
            {"id": "302", "time": now - 2000, "author": "乙", "sender_id": "8", "direction": "received", "text": "主线程等锁超过 5s"},
            {"id": "303", "time": now - 1000, "author": "甲", "sender_id": "7", "direction": "received", "text": "@我 能不能今天给出修复排期？"},
        ]

        def fake_history(chat, before=None, *, opened=False, limit=20):
            return {"messages": list(sample), "has_gaps": False, "next_before": None, "history_mode": "messages", "topics": None}

        prompts = []
        outputs = iter([
            json.dumps({
                "answer": "群里定位到主线程等锁超 5s，甲询问今天能否给出排期。",
                "key_points": ["根因：主线程等锁", "待回复：确认修复排期"],
                "suggested_reply": "收到，我先核对一下锁竞争的改动范围，今天下班前同步排期。",
                "reply_note": "先承诺同步排期时间点",
            }, ensure_ascii=False),
            "这是纯文本兜底分析结论",
        ])

        def fake_provider(_, system, prompt):
            prompts.append((system, prompt))
            return next(outputs), {"model": "fixture-custom"}

        self.assertEqual(self.request("/api/analyses/custom", {"chat": "11", "instruction": "hi"}, authenticate=False),
                         (403, {"error": "dashboard_session_required"}))
        self.assertEqual(self.request("/api/analyses/custom", {"chat": "11", "instruction": "hi"}, origin="https://bad.test"),
                         (403, {"error": "dashboard_session_required"}))

        with (patch.object(self.dashboard, "history", side_effect=fake_history),
              patch.dict(agent.PROVIDERS, {"command": fake_provider})):
            code, recent = self.request("/api/analyses/recent-messages?chat=11&count=2")
            self.assertEqual((code, [row["id"] for row in recent["messages"]]), (200, ["302", "303"]))

            code, created = self.request("/api/analyses/custom", {
                "chat": "11", "count": 2, "instruction": "总结卡顿原因并草拟回复", "want_reply": True,
            })
            self.assertEqual(code, 200)
            self.assertEqual(created["message_ids"], ["302", "303"])
            self.assertIn("主线程等锁", created["result"]["answer"])
            self.assertIn("排期", created["result"]["suggested_reply"])
            self.assertIn("总结卡顿原因并草拟回复", prompts[0][1])

            # Second run with non-JSON fallback and explicit message selection
            self.dashboard.store_history("11", fake_history("11"))
            code2, created2 = self.request("/api/analyses/custom", {
                "chat": "11", "messages": ["301"], "instruction": "只看第一条", "want_reply": False,
            })
            self.assertEqual((code2, created2["message_ids"], created2["result"]["answer"]),
                             (200, ["301"], "这是纯文本兜底分析结论"))

            code, listed = self.request("/api/analyses/custom?chat=11")
            self.assertEqual((code, [row["id"] for row in listed["items"]]), (200, [created2["id"], created["id"]]))

            code, deleted = self.request("/api/analyses/custom/delete", {"id": created["id"]})
            self.assertEqual((code, deleted), (200, {"deleted": 1}))
            self.assertEqual([row["id"] for row in self.request("/api/analyses/custom?chat=11")[1]["items"]], [created2["id"]])

    def test_agent_chat_supports_fuzzy_chat_name_and_multi_turn_followups(self):
        self.analyst.update_config({"provider": "codex"})
        now = dashboard.now_ms()
        self.dashboard.remember_previews([
            {"id": "11", "type": "group", "name": "P0-AppFreeze-客户端卡顿排查-libdemo.so", "display_time": now // 1000},
        ])
        sample = [
            {"id": "401", "time": now - 3000, "author": "陈柚", "sender_id": "7", "direction": "received", "text": "子线程持 by lazy 锁同步切主线程导致死锁"},
            {"id": "402", "time": now - 2000, "author": "周远", "sender_id": "8", "direction": "received", "text": "FeatureFlagManager 初始化刚好在那个调用链里"},
        ]

        def fake_history(chat, before=None, *, opened=False, limit=20):
            return {"messages": list(sample), "has_gaps": False, "next_before": None, "history_mode": "messages", "topics": None}

        prompts = []
        outputs = iter([
            json.dumps({
                "answer": "根因是子线程持有 by lazy 锁时同步切主线程，主线程再竞争同一把锁。",
                "key_points": ["持锁期间禁止同步切主线程"],
                "suggested_reply": "收到，我排查下 FeatureFlagManager 的初始化锁路径。",
                "reply_note": "同步跟进结论",
            }, ensure_ascii=False),
            json.dumps({
                "answer": "可以把 FeatureFlagManager 的初始化前置到主线程或拆掉锁内 FFI 同步调用。",
                "key_points": ["方案一：主线程预热", "方案二：异步化 FFI 调用"],
                "suggested_reply": "",
                "reply_note": "",
            }, ensure_ascii=False),
        ])

        def fake_provider(_, system, prompt):
            prompts.append(prompt)
            return next(outputs), {"model": "fixture-chat"}

        with (patch.object(self.dashboard, "history", side_effect=fake_history),
              patch.dict(agent.PROVIDERS, {"command": fake_provider})):
            # Resolve by fuzzy name and fetch recent messages by name
            code, resolved = self.request("/api/chats/resolve?" + urlencode({"q": "libdemo.so"}))
            self.assertEqual((code, resolved["match"]["id"]), (200, "11"))
            code, recent = self.request("/api/analyses/recent-messages?" + urlencode({"chat": "AppFreeze", "count": "10"}))
            self.assertEqual((code, recent["chat"]["id"], len(recent["messages"])), (200, "11", 2))

            # Turn 1 (by fuzzy chat name)
            code1, turn1 = self.request("/api/agent-chat/send", {
                "chat": "libdemo.so", "count": 50,
                "message": "作为FeatureFlagManager维护人，看下根因是什么？", "want_reply": True,
            })
            self.assertEqual(code1, 200)
            sid = turn1["session"]["id"]
            self.assertEqual(len(turn1["session"]["turns"]), 1)
            self.assertIn("by lazy", turn1["turn"]["answer"])

            # Turn 2 (follow-up in the same session, preserves prior turn + message context)
            code2, turn2 = self.request("/api/agent-chat/send", {
                "chat": "11", "session_id": sid,
                "message": "维护者有什么好的解决手段？", "want_reply": False,
            })
            self.assertEqual(code2, 200)
            self.assertEqual(len(turn2["session"]["turns"]), 2)
            self.assertIn("主线程预热", turn2["turn"]["key_points"][0])
            self.assertIn("作为FeatureFlagManager维护人", prompts[1])
            self.assertIn("根因是子线程持有 by lazy 锁", prompts[1])

            # Session listing and deletion
            code, listed = self.request("/api/agent-chat/sessions?chat=11")
            self.assertEqual((code, listed["sessions"][0]["id"], listed["sessions"][0]["turn_count"]), (200, sid, 2))
            code, deleted = self.request("/api/agent-chat/delete", {"session_id": sid})
            self.assertEqual((code, deleted), (200, {"deleted": 1}))
            self.assertEqual(self.request("/api/agent-chat/sessions?chat=11")[1]["sessions"], [])

    def test_manual_analyze_dedupes_and_merge_combines_fragmented_analyses_and_single_delete_works(self):
        self.analyst.update_config({"provider": "codex"})
        now = dashboard.now_ms()
        m1 = {"id": "501", "time": now - 60_000, "author": "甲", "sender_id": "7", "direction": "received", "text": "先定位主线程卡顿"}
        m2 = {"id": "502", "time": now - 30_000, "author": "乙", "sender_id": "8", "direction": "received", "text": "确认是 by lazy 锁竞争"}
        m3 = {"id": "503", "time": now - 10_000, "author": "甲", "sender_id": "7", "direction": "received", "text": "准备今天给修复方案"}
        history_rows = [m1, m2]

        def fake_history(chat, before=None, *, opened=False, limit=20):
            return {"messages": list(history_rows), "has_gaps": False, "next_before": None, "history_mode": "messages", "topics": None}

        outputs = iter([
            json.dumps({"summary": "第一段分析", "topics": [{"topic_key": "lock", "title": "锁竞争", "tags": ["P0"], "summary": "定位中", "msg_indices": [1, 2], "key_replies": []}]}),
            json.dumps({"summary": "第二段分析", "topics": [{"topic_key": "fix", "title": "修复方案", "tags": ["P0"], "summary": "准备修复", "msg_indices": [1], "key_replies": []}]}),
            json.dumps({"summary": "合并后的完整分析", "topics": [{"topic_key": "lock", "title": "锁竞争与修复", "tags": ["P0"], "summary": "完整串联根因与修复", "msg_indices": [1, 2, 3], "key_replies": []}]}),
        ])

        with (patch.object(self.dashboard, "history", side_effect=fake_history),
              patch.dict(agent.PROVIDERS, {"command": lambda *_: (next(outputs), {"model": "fixture"})})):
            # First manual analyze covers m1, m2
            code, first = self.request("/api/analyze", {"chat": "11", "skip_analyzed": True})
            self.assertEqual((code, first["message_ids"]), (200, ["501", "502"]))

            # Calling again with no new messages is blocked instead of creating a duplicate card
            code_dup, err_dup = self.request("/api/analyze", {"chat": "11", "skip_analyzed": True})
            self.assertEqual((code_dup, err_dup), (503, {"error": "no_new_messages_to_analyze"}))

            # Enqueue skips already-analyzed message IDs
            self.assertFalse(self.analyst.enqueue("11", "501", m1, received=now))

            # New message m3 arrives -> manual analyze covers only unseen m3
            history_rows.append(m3)
            code2, second = self.request("/api/analyze", {"chat": "11", "skip_analyzed": True})
            self.assertEqual((code2, second["message_ids"]), (200, ["503"]))
            self.assertEqual(len(self.request("/api/analyses?chat=11")[1]["analyses"]), 2)

            # Merge combines both fragments into one clean record covering [501, 502, 503] and removes old records
            code_m, merged = self.request("/api/analyses/merge", {"chat": "11", "analysis_ids": [first["id"], second["id"]]})
            self.assertEqual(code_m, 200)
            self.assertEqual((merged["source"], merged["message_ids"]), ("merge", ["501", "502", "503"]))
            self.assertEqual(set(merged["replaced_ids"]), {first["id"], second["id"]})
            remaining = self.request("/api/analyses?chat=11")[1]["analyses"]
            self.assertEqual([row["id"] for row in remaining], [merged["id"]])

            # Merging fewer than 2 records fails cleanly
            self.assertEqual(self.request("/api/analyses/merge", {"chat": "11"}),
                             (503, {"error": "merge_needs_multiple_analyses"}))

            # Delete single analysis removes only that record
            code_d, deleted = self.request("/api/analyses/delete", {"id": merged["id"]})
            self.assertEqual((code_d, deleted), (200, {"deleted": 1, "chat": "11"}))
            self.assertEqual(self.request("/api/analyses?chat=11")[1]["analyses"], [])


if __name__ == "__main__":
    unittest.main()
