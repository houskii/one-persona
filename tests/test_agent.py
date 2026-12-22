from contextlib import closing
import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
import unittest
from unittest.mock import Mock, patch

import one_persona.orchestration.scenarios.agent as agent
import one_persona.orchestration.agents.commands as commands
from one_persona.orchestration.scenarios.agent import AnalysisError, Analyst, load_config, parse_result, run_command, save_config, transcript
from one_persona.plugins.memory_local.graph import build_cluster_graph


RESULT = {"summary": "周远请我准备进展", "category": "request", "priority": "medium", "needs_reply": True,
          "reason": "点名了我", "action_items": ["整理进展"], "suggested_reply": "收到"}


class PromptTest(unittest.TestCase):
    def test_previous_analysis_reference_fits_inside_the_utf8_budget(self):
        stamp = 1_795_800_000_000
        message = {"id": "11", "time": stamp, "text": "续谈" * 500}
        context = {"chat_name": "群", "kind": "普通群", "me": "我", "messages": [message], "new_ids": ["11"]}
        previous = {"created_at": stamp, "period_start": stamp - 30_000, "period_end": stamp - 1000,
                    "summary": "上一轮的结论", "topics": [{"topic_key": "release", "title": "发布",
                                                      "summary": "等结果"}] * 40}
        with patch.object(agent, "DEFAULT_INPUT_BYTES", 1200):
            prompt, count, trimmed, indexed = agent.analysis_prompt(context, "系统", {}, previous_analysis=previous)
        self.assertLessEqual(len(prompt.encode()), 1200)
        self.assertEqual((count, trimmed, indexed), (1, True, {1: message}))
        self.assertIn('topic_key="release"｜发布：等结果', prompt)
        self.assertLess(prompt.index("总览：上一轮的结论"), prompt.index("【新】#1"))
        self.assertLess(prompt.count('topic_key="release"'), 40)

    def test_the_transcript_marks_new_messages_and_keeps_the_latest_when_long(self):
        messages = [{"id": str(n), "time": 1795800000000 + n * 60000, "direction": "received", "author": "林溪",
                     "text": f"第 {n} 条"} for n in range(5)]
        messages.append({"id": "9", "time": 1795800600000, "direction": "sent", "author": "林远", "text": "好的"})
        messages.append({"id": "10", "time": 1795800660000, "direction": "received", "author": "周远", "text": "覆盖率 78%",
                         "card": {"label": "卡片"}})
        text = transcript("客户端群", "普通群", "林远", messages, {"10"}, 4)
        lines = text.splitlines()
        self.assertEqual(lines[:2], ["会话：客户端群（普通群）", "我是：林远"])
        self.assertEqual(len(lines), 7)
        self.assertIn("] 林远：好的", lines[-2])
        self.assertTrue(lines[-1].startswith("【新】["))
        self.assertTrue(lines[-1].endswith("周远：[卡片] 覆盖率 78%"))
        with patch.object(agent, "TRANSCRIPT_CHARS", 60):
            short = transcript("客户端群", "普通群", "林远", messages, {"10"}, 7)
        self.assertTrue(short.startswith("会话：客户端群") and short.endswith("覆盖率 78%"))

    def test_transcript_formats_image_ocr_and_preserves_it_in_snapshots(self):
        import one_persona.plugins.memory_local.vision_ocr as vision_ocr
        self.assertEqual(vision_ocr.normalize_ocr_text("  ssh warning\n\nHost key   changed  "), "ssh warning Host key changed")
        self.assertEqual(vision_ocr.normalize_ocr_text("abcdef", limit=4), "abc…")
        pure = {"id": "1", "time": 1795800000000, "direction": "received", "author": "陈柚", "text": "图片",
                "card": {"label": "图片", "images": [{"index": 1}]}, "image_ocr": ["终端 ssh 报 warning"]}
        captioned = {"id": "2", "time": 1795800060000, "direction": "sent", "author": "林远", "text": "每次 ssh 都这样",
                     "card": {"label": "图片", "images": [{"index": 1}]}, "image_ocr": ["WARNING: REMOTE HOST"]}
        multi = {"id": "3", "time": 1795800120000, "direction": "received", "author": "林溪", "text": "两张截图",
                 "card": {"label": "图片", "images": [{"index": 1}, {"index": 2}]}, "image_ocr": ["图一文字", "图二文字"]}
        prompt, _, _, _ = agent.analysis_prompt(
            {"chat_name": "客户端群", "kind": "普通群", "me": "林远", "messages": [pure, captioned, multi],
             "new_ids": ["1", "2", "3"]}, "系统", {})
        self.assertIn("陈柚：[图片：终端 ssh 报 warning]", prompt)
        self.assertIn("林远：[图片：WARNING: REMOTE HOST] 每次 ssh 都这样", prompt)
        self.assertIn("林溪：[图片1：图一文字] [图片2：图二文字] 两张截图", prompt)
        snap = agent.analysis_message(pure)
        self.assertEqual(snap["image_ocr"], ["终端 ssh 报 warning"])
        self.assertEqual(snap["card"]["images"], [{"index": 1}])

    def test_fold_micro_topics_merges_small_side_topics_in_large_batches(self):
        indexed = {i: {"id": str(i), "sender_id": str(i % 4 + 1), "author": f"人{i % 4 + 1}", "time": 1795800000000 + i * 1000}
                   for i in range(1, 21)}
        raw = json.dumps({
            "summary": "大群讨论",
            "topics": [
                {"topic_key": "arch", "title": "新架构方案", "tags": ["技术"], "summary": "核心方案", "msg_indices": list(range(1, 13)), "key_replies": []},
                {"topic_key": "med", "title": "病毒载量测不到", "tags": ["医学"], "summary": "两句科普", "msg_indices": [13, 14], "key_replies": []},
                {"topic_key": "cli", "title": "cli 部署", "tags": ["工具"], "summary": "两句吐槽", "msg_indices": [15, 16], "key_replies": []},
            ],
        })
        parsed = parse_result(raw, indexed)
        self.assertEqual([t["topic_key"] for t in parsed["topics"]], ["arch", "日常闲聊"])
        self.assertEqual(parsed["topics"][0]["message_count"], 12)
        self.assertEqual(parsed["topics"][1]["message_count"], 4)
        self.assertIn("病毒载量测不到", parsed["topics"][1]["summary"])
        self.assertIn("cli 部署", parsed["topics"][1]["summary"])

    def test_small_batches_fold_side_topics_without_renaming_a_single_discussion(self):
        indexed = {i: {"id": str(i)} for i in range(1, 9)}
        major = {"topic_key": "launch", "title": "发布", "msg_indices": [1, 2, 3, 4, 5]}
        side = {"topic_key": "schedule", "title": "日程", "msg_indices": [6, 7, 8]}
        parsed = parse_result(json.dumps({**RESULT, "topics": [major, side]}), indexed)
        self.assertEqual([(t["topic_key"], t["message_ids"]) for t in parsed["topics"]],
                         [("launch", ["1", "2", "3", "4", "5"]), ("日常闲聊", ["6", "7", "8"])])
        for indices in ([1, 2, 3], [1, 2, 3, 4, 5]):
            with self.subTest(indices=indices):
                indexed_five = {i: indexed[i] for i in range(1, 6)}
                result = parse_result(json.dumps({**RESULT, "topics": [{**major, "msg_indices": indices}]}), indexed_five)
                topic, = result["topics"]
                self.assertEqual((topic["topic_key"], topic["message_count"]), ("launch", len(indices)))

    def test_single_micro_topic_folds_only_from_fifteen_messages(self):
        raw = json.dumps({**RESULT, "topics": [{"topic_key": "schedule", "title": "日程", "msg_indices": [1, 2, 3]}]})
        for count, key, title in ((5, "schedule", "日程"), (14, "schedule", "日程"),
                                  (15, "日常闲聊", "日常闲聊与零星插曲")):
            with self.subTest(batch_size=count):
                indexed = {i: {"id": str(i)} for i in range(1, count + 1)}
                topic, = parse_result(raw, indexed)["topics"]
                self.assertEqual((topic["topic_key"], topic["title"], topic["message_ids"]), (key, title, ["1", "2", "3"]))

    def test_daily_topic_cap_merges_overflow_beyond_ten_major_topics(self):
        # Single batch with 12 major topics (5 msgs each) -> capped at 10 major + 1 merged 日常闲聊
        indexed = {i: {"id": str(i), "sender_id": str(i % 5 + 1), "author": f"人{i % 5 + 1}", "time": 1795800000000 + i * 1000}
                   for i in range(1, 71)}
        topics_in = []
        cursor = 1
        for k in range(12):
            size = 6 if k < 10 else 5
            topics_in.append({"topic_key": f"topic-{k}", "title": f"议题 {k}", "tags": ["技术"],
                              "summary": f"讨论 {k}", "msg_indices": list(range(cursor, cursor + size)), "key_replies": []})
            cursor += size
        parsed = parse_result(json.dumps({"summary": "全天", "topics": topics_in}), indexed)
        self.assertEqual(len(parsed["topics"]), 11)
        self.assertEqual(parsed["topics"][-1]["topic_key"], "日常闲聊")
        self.assertEqual(parsed["topics"][-1]["message_count"], 10)
        self.assertIn("议题 10", parsed["topics"][-1]["summary"])
        self.assertIn("议题 11", parsed["topics"][-1]["summary"])

    def test_results_are_read_from_plain_or_wrapped_json_and_bounded(self):
        self.assertEqual(parse_result(json.dumps(RESULT)), {**RESULT, "topics": []})
        wrapped = "分析如下：\n" + json.dumps({**RESULT, "category": "unknown", "priority": None,
                                               "action_items": ["a"] * 20}) + "\n完毕"
        parsed = parse_result(wrapped)
        self.assertEqual((parsed["category"], parsed["priority"], len(parsed["action_items"])), ("other", "low", 8))
        with self.assertRaisesRegex(AnalysisError, "analysis_not_json"):
            parse_result("没有结论")

    def test_prompt_numbers_only_the_new_messages_that_reach_the_model(self):
        rows = [{"id": str(index), "author": f"第{index}人", "text": f"消息{index}", "time": 1795800000000}
                for index in range(1, 15)]
        rows[0]["text"] *= 400
        context = {"chat_name": "群", "kind": "普通群", "me": "我", "messages": rows,
                   "new_ids": [row["id"] for row in rows if row["id"] != "12"]}
        with patch.object(agent, "DEFAULT_INPUT_BYTES", 900):
            prompt, count, trimmed, indexed = agent.analysis_prompt(context, "系统", {})
        self.assertEqual((count, trimmed, len(indexed)), (13, True, 12))
        self.assertLessEqual(len(prompt.encode()), 900)
        self.assertIn("【新】#1 [", prompt)
        self.assertIn("【新】#12 [", prompt)
        self.assertEqual([row["id"] for row in indexed.values()], [row["id"] for row in rows[1:] if row["id"] != "12"])
        self.assertTrue(any(line.startswith("[") and "第12人" in line for line in prompt.splitlines()))
        context.update(messages=rows[:1], new_ids=["1"])
        with patch.object(agent, "DEFAULT_INPUT_BYTES", 100):
            prompt, count, trimmed, indexed = agent.analysis_prompt(context, "系统", {})
        self.assertEqual((count, trimmed, indexed), (1, True, {1: rows[0]}))
        self.assertTrue(prompt.splitlines()[-1].startswith("【新】#1 [") and prompt.endswith("…"))
        self.assertLessEqual(len(prompt.encode()), 100)

    def test_topics_resolve_only_known_messages_and_reply_attribution(self):
        indexed = {
            1: {"id": "901", "sender_id": "7", "author": "林溪", "avatar": "avatar_lin", "time": 1000},
            2: {"id": "902", "sender_id": "42", "author": "我本人", "avatar": "avatar_me", "time": 2000, "direction": "sent"},
            3: {"id": "903", "sender_id": "7", "author": "林溪", "time": 3000},
            4: {"id": "904", "author": "匿名", "time": 4000},
        }
        model = {"summary": "新产品有两个已确认的改动。", "topics": [
            {"topic_key": "pico-新品", "title": "新品讨论", "tags": ["硬件", "硬件", "PICO", "评测", "多余"],
             "msg_indices": [3, 1, 1, "#1", 0, -2, True, 99, [], "1.2"], "message_ids": [903, "999"],
             "key_replies": [{"msg_index": 1, "point": "第一手信息", "author": "编造的人", "message_id": "999"},
                             {"msg_index": 1, "point": "重复发言"}, {"msg_index": 99, "message_id": "902", "point": "已确认"},
                             {"msg_index": 99, "point": "越界"}, {"message_id": "904", "point": "补充说明"}]},
            {"title": "凭空编造的话题", "msg_indices": [600], "message_ids": ["999"]},
            {"title": 42},
        ]}
        topic, = parse_result(json.dumps(model), indexed)["topics"]
        self.assertEqual((topic["message_ids"], topic["message_count"], topic["tags"]),
                         (["901", "902", "903", "904"], 4, ["硬件", "PICO", "评测"]))
        self.assertEqual((topic["start_at"], topic["end_at"]), (1000, 4000))
        self.assertEqual(topic["speakers"], [
            {"sender_id": "7", "author": "林溪", "avatar": "avatar_lin", "count": 2},
            {"sender_id": "42", "author": "我本人", "avatar": "avatar_me", "count": 1},
            {"sender_id": None, "author": "匿名", "avatar": None, "count": 1},
        ])
        self.assertEqual(topic["key_replies"], [
            {"message_id": "901", "sender_id": "7", "author": "林溪", "avatar": "avatar_lin", "time": 1000, "point": "第一手信息"},
            {"message_id": "902", "sender_id": "42", "author": "我本人", "avatar": "avatar_me", "time": 2000, "point": "已确认"},
            {"message_id": "904", "sender_id": None, "author": "匿名", "avatar": None, "time": 4000, "point": "补充说明"},
        ])
        self.assertEqual(agent.analysis_message(indexed[2])["avatar"], "avatar_me")
        self.assertEqual(agent.analysis_message(indexed[2])["sender_id"], "42")
        self.assertEqual(parse_result(json.dumps(model), {})["topics"], [])
        self.assertNotIn("message_ids", parse_result(json.dumps(model))["topics"][0])

    def test_legacy_multi_section_summary_is_preserved_up_to_three_thousand_chars(self):
        long = "背景\n" + "细节" * 1300 + "\n结论已确认。"
        self.assertEqual(parse_result(json.dumps({"summary": long}))["summary"], long)
        parsed = parse_result(json.dumps({"summary": long * 2}), {1: {"id": "1"}})
        self.assertEqual((parsed["summary"], parsed["topics"]), ((long * 2)[:3000], []))

    def test_structured_results_only_carry_a_reason_or_reply_when_applicable(self):
        raw = {"summary": "普通讨论", "priority": "low", "needs_reply": False, "reason": "无需处理", "suggested_reply": "收到"}
        parsed = parse_result(json.dumps({**raw, "topics": []}))
        self.assertEqual((parsed["reason"], parsed["suggested_reply"]), ("", ""))
        parsed = parse_result(json.dumps({**raw, "priority": "high", "topics": []}))
        self.assertEqual((parsed["reason"], parsed["suggested_reply"]), (raw["reason"], ""))
        parsed = parse_result(json.dumps(raw))
        self.assertEqual((parsed["reason"], parsed["suggested_reply"]), (raw["reason"], raw["suggested_reply"]))

    def test_group_reply_guardrail_blocks_other_person_mentions_and_keeps_direct_mentions(self):
        model_out = json.dumps({
            "summary": "陈柚请沈言给猫拍照。",
            "category": "request",
            "priority": "low",
            "needs_reply": True,
            "reason": "陈柚@沈言请求给猫拍Bobo，尚待沈言回应。",
            "action_items": ["沈言考虑给陈柚拍一张猫Bobo的照片"],
            "suggested_reply": "健身完回家拍",
            "topics": [],
        })
        group_other_ctx = {
            "kind": "普通群", "me": "林远", "new_ids": ["m2"],
            "messages": [
                {"id": "m1", "direction": "received", "author": "沈言", "text": "去健身了"},
                {"id": "m2", "direction": "received", "author": "陈柚", "text": "@沈言 多拍猫 Bobo"},
            ],
        }
        guarded = parse_result(model_out, context=group_other_ctx)
        self.assertFalse(guarded["needs_reply"])
        self.assertEqual(guarded["action_items"], [])
        self.assertEqual(guarded["suggested_reply"], "")
        self.assertEqual(guarded["reason"], "")

        group_mention_me = {
            "kind": "普通群", "me": "林远", "new_ids": ["m2"],
            "messages": [
                {"id": "m2", "direction": "received", "author": "陈柚", "text": "@林远 帮忙看下", "mentions_me": True},
            ],
        }
        self.assertTrue(parse_result(model_out, context=group_mention_me)["needs_reply"])

        group_reply_me = {
            "kind": "普通群", "me": "林远", "new_ids": ["m2"],
            "messages": [
                {"id": "m1", "direction": "sent", "author": "林远", "text": "我发完版本了"},
                {"id": "m2", "direction": "received", "author": "陈柚", "text": "收到，监控正常吗？", "parent_id": "m1"},
            ],
        }
        self.assertTrue(parse_result(model_out, context=group_reply_me)["needs_reply"])

        dm_ctx = {
            "kind": "私聊", "me": "林远", "new_ids": ["m2"],
            "messages": [{"id": "m2", "direction": "received", "author": "陈柚", "text": "在吗"}],
        }
        self.assertTrue(parse_result(model_out, context=dm_ctx)["needs_reply"])

    def test_reply_reminder_ignores_replied_within_5_or_quoted_and_waits_for_hours_threshold(self):
        base = 1_700_000_000_000
        ask = {"id": "100", "direction": "received", "author": "万鑫", "mentions_me": True,
               "text": "@彭子沛 你搞了 persona 吗", "time": base}
        # 1. Replied within next 5 messages -> immediately suppressed
        timeline_within_5 = [
            ask,
            {"id": "101", "direction": "received", "author": "A", "text": "1", "time": base + 1000},
            {"id": "102", "direction": "received", "author": "B", "text": "2", "time": base + 2000},
            {"id": "103", "direction": "received", "author": "C", "text": "3", "time": base + 3000},
            {"id": "104", "direction": "received", "author": "D", "text": "4", "time": base + 4000},
            {"id": "105", "direction": "sent", "author": "彭子沛", "text": "搞了", "time": base + 5000},
        ]
        self.assertTrue(agent.message_replied_by_me(ask, timeline_within_5, me="彭子沛"))

        # 2. Replied as 6th message later without quoting -> NOT considered a direct reply
        timeline_beyond_5 = [
            ask,
            {"id": "101", "direction": "received", "author": "A", "text": "1", "time": base + 1000},
            {"id": "102", "direction": "received", "author": "B", "text": "2", "time": base + 2000},
            {"id": "103", "direction": "received", "author": "C", "text": "3", "time": base + 3000},
            {"id": "104", "direction": "received", "author": "D", "text": "4", "time": base + 4000},
            {"id": "105", "direction": "received", "author": "E", "text": "5", "time": base + 5000},
            {"id": "106", "direction": "sent", "author": "彭子沛", "text": "聊别的", "time": base + 6000},
        ]
        self.assertFalse(agent.message_replied_by_me(ask, timeline_beyond_5, me="彭子沛"))

        # 3. Direct quote even 8 messages later -> immediately suppressed
        timeline_quoted = [
            *timeline_beyond_5,
            {"id": "107", "direction": "sent", "author": "彭子沛", "parent_id": "100", "text": "自己搓的", "time": base + 7000},
        ]
        self.assertTrue(agent.message_replied_by_me(ask, timeline_quoted, me="彭子沛"))

        # 4. Unanswered within 2h -> suppressed; after 2h -> surfaced
        raw_res = {"summary": "s", "priority": "low", "needs_reply": True,
                   "reason": "万鑫问 persona", "suggested_reply": "还没搞", "action_items": []}
        too_soon = agent.evaluate_reply_reminder(
            raw_res, targets=[ask], timeline=timeline_beyond_5,
            now_ms_val=base + 30 * 60 * 1000, remind_after_hours=2, me="彭子沛", kind="普通群",
        )
        self.assertFalse(too_soon["needs_reply"])
        self.assertEqual(too_soon["suggested_reply"], "")

        overdue = agent.evaluate_reply_reminder(
            raw_res, targets=[ask], timeline=timeline_beyond_5,
            now_ms_val=base + 2 * 3600 * 1000 + 1000, remind_after_hours=2, me="彭子沛", kind="普通群",
        )
        self.assertTrue(overdue["needs_reply"])
        self.assertEqual(overdue["suggested_reply"], "还没搞")

        # 5. Guardrail at parse_result suppresses when own reply is already in context
        model_out = json.dumps(raw_res, ensure_ascii=False)
        replied_ctx = {"kind": "普通群", "me": "彭子沛", "new_ids": ["100"], "messages": timeline_within_5}
        parsed = parse_result(model_out, context=replied_ctx)
        self.assertFalse(parsed["needs_reply"])
        self.assertEqual(parsed["suggested_reply"], "")

    def test_saved_settings_override_the_defaults_per_provider(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "agent.json"
            self.assertEqual(load_config(path)["provider"], "magpie")
            config = save_config({"provider": "codex", "providers": {"magpie": {"model": "deepseek/deepseek-flash"}}}, path)
            self.assertEqual(config["provider"], "codex")
            self.assertEqual(config["providers"]["magpie"]["model"], "deepseek/deepseek-flash")
            self.assertEqual(config["providers"]["magpie"]["base_url"], agent.GATEWAY_URL)
            self.assertIn("{schema}", config["providers"]["codex"]["command"])
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)


class CommandProviderTest(unittest.TestCase):
    def test_a_command_gets_the_prompt_on_stdin_and_its_output_file_is_read(self):
        script = ("import sys, json, pathlib; prompt = sys.stdin.read(); "
                  "pathlib.Path(sys.argv[1]).write_text(json.dumps({'summary': prompt[-8:]})); "
                  "assert pathlib.Path(sys.argv[2]).exists()")
        text, usage = run_command({"command": [sys.executable, "-c", script, "{output}", "{schema}"]}, "系统", "最后八个字的内容")
        self.assertEqual(json.loads(text)["summary"], "最后八个字的内容")
        with self.assertRaisesRegex(AnalysisError, "agent_command_exit_3"):
            run_command({"command": [sys.executable, "-c", "raise SystemExit(3)"]}, "", "")
        with self.assertRaisesRegex(AnalysisError, "agent_command_missing"):
            run_command({"command": ["persona-no-such-command"]}, "", "")


class AgentConfigTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "agent.json"

    def update(self, changes):
        return agent.update_config(changes, self.path)

    def test_settings_patch_keeps_other_providers_and_hides_credentials(self):
        save_config({"providers": {"magpie": {"api_key": "stored-secret"}, "custom": {
            "type": "command", "command": ["/bin/example", "--token", "secret-argument"], "timeout": 12,
        }}}, self.path)
        updated = self.update({"enabled": False, "provider": "custom", "debounce_seconds": 12.5,
                               "context_messages": 200, "max_per_hour": 1000, "include_bots": True, "include_muted": True,
                               "providers": {"custom": {"model": "test label", "timeout": 600},
                                             "magpie": {"effort": "max", "base_url": "https://gateway.test:443/v1"}}})
        self.assertEqual((updated["provider"], updated["enabled"], updated["debounce_seconds"]), ("custom", False, 12.5))
        self.assertEqual((updated["context_messages"], updated["max_per_hour"], updated["include_bots"],
                          updated["include_muted"]), (200, 1000, True, True))
        providers = updated["providers"]
        self.assertEqual((providers["custom"]["command"], providers["custom"]["timeout"], providers["custom"]["model"]),
                         ("example …", 600, "test label"))
        self.assertEqual(providers["magpie"]["api_key_env"], "ANTHROPIC_AUTH_TOKEN")
        self.assertTrue(providers["magpie"]["has_api_key"])
        self.assertNotIn("stored-secret", json.dumps(updated))
        self.assertNotIn("secret-argument", json.dumps(updated))
        self.assertEqual(load_config(self.path)["providers"]["magpie"]["api_key"], "stored-secret")
        self.assertEqual(set(providers), {"magpie", "codex", "custom"})

    def test_invalid_settings_are_rejected_before_either_file_changes(self):
        current = self.update({"prompt": "原来的提示词"})
        cases = [
            ([], "invalid_agent_config"),
            ({"prompt_file": "another.txt"}, "invalid_agent_config_field"),
            *[({field: 1}, f"invalid_agent_{field}") for field in ("enabled", "include_bots", "include_muted")],
            *[({"debounce_seconds": value}, "invalid_agent_debounce_seconds")
              for value in (True, "5", -1, 86400.1, float("inf"), float("nan"))],
            *[({"max_wait_seconds": value}, "invalid_agent_max_wait_seconds")
              for value in (True, "10", -1, 86401, float("inf"), float("-inf"), float("nan"))],
            *[({"decay_step_messages": value}, "invalid_agent_decay_step_messages")
              for value in (True, "100", -1, 1001, 10.0)],
            *[({"max_batch_messages": value}, "invalid_agent_max_batch_messages")
              for value in (True, -1, 1, 9, 1001, "150", 150.0)],
            *[({"min_debounce_seconds": value}, "invalid_agent_min_debounce_seconds")
              for value in (True, "180", -1, 86400.1, float("inf"), float("nan"))],
            *[({"context_messages": value}, "invalid_agent_context_messages") for value in (False, 0, 201, 1.0)],
            *[({"max_per_hour": value}, "invalid_agent_max_per_hour") for value in (True, 0, 1001, 1.5)],
            *[({"min_messages": value}, "invalid_agent_min_messages") for value in (True, 0, 501, 1.0, "20")],
            ({"bypass_min_for_direct": "on"}, "invalid_agent_bypass_min_for_direct"),
            ({"prompt": None}, "invalid_agent_prompt"),
            ({"provider": []}, "unknown_agent_provider"),
            ({"provider": "missing"}, "unknown_agent_provider"),
            ({"providers": {"missing": {}}}, "unknown_agent_provider"),
            ({"providers": []}, "invalid_agent_providers"),
            ({"providers": {"magpie": []}}, "invalid_agent_provider_settings"),
            ({"providers": {"codex": {"command": ["another"]}}}, "agent_command_read_only"),
            ({"providers": {"codex": {"effort": "low"}}}, "invalid_agent_provider_field"),
            ({"providers": {"magpie": {"api_key": "another"}}}, "invalid_agent_provider_field"),
            ({"providers": {"magpie": {"type": "command"}}}, "invalid_agent_provider_field"),
            ({"providers": {"magpie": {"model": ""}}}, "invalid_agent_model"),
            ({"providers": {"magpie": {"effort": "fast"}}}, "invalid_agent_effort"),
            *[({"providers": {"magpie": {"timeout": value}}}, "invalid_agent_timeout")
              for value in (0, 601, True, float("nan"), "8")],
            *[({"providers": {"magpie": {"base_url": value}}}, "invalid_agent_base_url")
              for value in (None, "file:///tmp/a", "http://", "http://[::", "http://gateway:65536", "http://host name",
                            "https://user:secret@host", "https://gateway?token=secret")],
        ]
        before = self.path.read_bytes()
        for changes, code in cases:
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, f"^{code}$"):
                self.update(changes)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(Path(current["prompt_file"]).read_text(), "原来的提示词")

    def test_prompt_is_private_and_can_be_restored_or_updated_at_an_existing_path(self):
        default = agent.public_config(load_config(self.path))
        self.assertEqual(default["prompt"], default["default_prompt"])
        self.assertFalse(default["is_custom_prompt"])
        self.assertIsNone(default["prompt_file"])
        custom = "给 {me} 的自定义提示词\n"
        updated = self.update({"prompt": custom})
        path = self.path.with_name("prompt.txt")
        self.assertEqual((updated["prompt_file"], updated["prompt"], updated["is_custom_prompt"]), (str(path), custom, True))
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(updated["prompt"], agent.prompt_text(load_config(self.path)))
        old = self.path.with_name("existing.txt")
        old.write_text("原来的提示词")
        old.chmod(0o644)
        save_config({"prompt_file": str(old)}, self.path)
        self.assertEqual(self.update({"prompt": custom})["prompt_file"], str(old))
        self.assertEqual((old.read_text(), old.stat().st_mode & 0o777), (custom, 0o600))
        for prompt in (agent.DEFAULT_PROMPT + "\r\n", "", " \n"):
            with self.subTest(prompt=prompt):
                self.update({"prompt": custom})
                self.assertEqual(self.update({"prompt": prompt}), default)
                self.assertIsNone(json.loads(self.path.read_text())["prompt_file"])
        self.assertEqual(old.read_text(), custom)

    def test_failed_config_commit_restores_the_active_prompt(self):
        current = self.update({"prompt": "先前的提示词"})
        replace = Path.replace

        def fail_config(staged, target):
            if target == self.path:
                raise OSError("config replacement failed")
            return replace(staged, target)

        with patch.object(Path, "replace", fail_config), self.assertRaisesRegex(OSError, "config replacement failed"):
            self.update({"prompt": "新的提示词", "enabled": False})
        self.assertEqual(agent.public_config(load_config(self.path)), current)
        self.assertEqual(list(self.path.parent.glob(".agent-*")), [])

    def test_a_missing_prompt_leaves_an_unrelated_update_unwritten_and_can_be_reset(self):
        config = self.update({"prompt": "先前的提示词"})
        Path(config["prompt_file"]).unlink()
        with self.assertRaises(FileNotFoundError):
            self.update({"enabled": False})
        self.assertTrue(load_config(self.path)["enabled"])
        updated = self.update({"enabled": False, "prompt": ""})
        self.assertFalse(updated["enabled"])
        self.assertEqual(updated["prompt"], agent.DEFAULT_PROMPT)

    def test_cli_timing_flags_use_the_same_validation_and_settings(self):
        parser = argparse.ArgumentParser()
        commands.add_parsers(parser.add_subparsers())
        args = parser.parse_args(["agent", "set", "--debounce-seconds", "0.25", "--context-messages", "50",
                                  "--max-wait-seconds", "45.5",
                                  "--min-messages", "36", "--bypass-min-for-direct", "off",
                                  "--decay-step-messages", "1000", "--min-debounce-seconds", "0.125",
                                  "--max-batch-messages", "75"])
        with patch.object(commands, "show"):
            commands.run_agent(args, self.path.parent)
        settings = agent.public_config(load_config(self.path))
        self.assertEqual((settings["debounce_seconds"], settings["context_messages"]), (0.25, 50))
        self.assertEqual((settings["min_messages"], settings["bypass_min_for_direct"]), (36, False))
        self.assertEqual((settings["decay_step_messages"], settings["min_debounce_seconds"]), (1000, 0.125))
        self.assertEqual(settings["max_batch_messages"], 75)
        self.assertEqual(settings["max_wait_seconds"], 45.5)
        for flag, value, field in (("--debounce-seconds", "-1", "debounce_seconds"),
                                   ("--max-wait-seconds", "86401", "max_wait_seconds"),
                                   ("--decay-step-messages", "1001", "decay_step_messages"),
                                   ("--max-batch-messages", "9", "max_batch_messages"),
                                   ("--min-debounce-seconds", "86401", "min_debounce_seconds"),
                                   ("--context-messages", "0", "context_messages"),
                                   ("--min-messages", "501", "min_messages")):
            with self.subTest(flag=flag), self.assertRaisesRegex(ValueError, f"invalid_agent_{field}"):
                commands.run_agent(parser.parse_args(["agent", "set", flag, value]), self.path.parent)

    def test_batch_cap_accepts_zero_and_integers_in_range(self):
        for value in (0, 10, 150, 1000):
            with self.subTest(value=value):
                self.assertEqual(self.update({"max_batch_messages": value})["max_batch_messages"], value)

    def test_max_wait_accepts_zero_and_durations_in_range(self):
        for value in (0, 1800, 86400, 12.5):
            with self.subTest(value=value):
                self.assertEqual(self.update({"max_wait_seconds": value})["max_wait_seconds"], value)

    def test_cli_keeps_analysis_listing_and_clears_only_when_explicitly_requested(self):
        parser = argparse.ArgumentParser()
        root = parser.add_subparsers(dest="action", required=True)
        commands.add_parsers(root)
        with patch.object(commands, "hub_request") as request, patch.object(commands, "show"):
            commands.run(parser.parse_args(["analyses", "--chat", "7", "--limit", "4"]), None, None)
            request.assert_called_once_with("/api/analyses", query={"chat": "7", "limit": 4})
            request.reset_mock()
            commands.run(parser.parse_args(["analyses", "--chat", "7", "--clear"]), None, None)
            request.assert_called_once_with("/api/analyses/clear", {"chat": "7"})

    def test_cli_flushing_is_explicit(self):
        parser = argparse.ArgumentParser()
        commands.add_parsers(parser.add_subparsers(dest="action", required=True))
        with patch.object(commands, "hub_request") as request, patch.object(commands, "show"):
            commands.run(parser.parse_args(["analyze", "--chat", "7", "--queued"]), None, None)
            request.assert_called_once_with("/api/analyses/flush", {"chat": "7"})
            request.reset_mock()
            commands.run(parser.parse_args(["analyze", "--chat", "7", "--message", "12"]), None, None)
            request.assert_called_once_with("/api/analyze", {"chat": "7", "messages": ["12"]})


class AnalystTest(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        root = Path(self.directory.name)
        self.config = root / "agent.json"
        save_config({"debounce_seconds": 0, "max_wait_seconds": 0, "min_messages": 1}, self.config)
        self.contexts, self.results = [], []
        self.analyst = Analyst(root / "agent.sqlite3", self.context, self.results.append, self.config)
        catalog = patch.object(agent, "fetch_models", return_value={})
        catalog.start()
        self.addCleanup(catalog.stop)

    def tearDown(self):
        self.directory.cleanup()

    def context(self, chat, ids, limit, *, messages=None):
        self.contexts.append((chat, ids))
        return {"chat_name": "群", "kind": "普通群", "me": "林远", "new_ids": ids,
                "messages": messages or [
                    {"id": identifier, "time": 1, "direction": "received", "author": "周远", "text": "请看"}
                    for identifier in ids]}

    def test_tryout_uses_the_current_provider_and_prompt_without_touching_the_queue_or_history(self):
        self.analyst.enqueue("7", "11")
        self.analyst.update_config({"enabled": False, "provider": "codex", "context_messages": 1,
                                    "prompt": "帮 {me} 判断。", "providers": {"codex": {"model": "configured model"}}})
        with closing(sqlite3.connect(self.analyst.database)) as db:
            before = db.iterdump()
            dump = list(before)
            with patch.dict(agent.PROVIDERS, {"command": lambda *_: (json.dumps(RESULT), {})}):
                result = self.analyst.test_run("请回一条")
            self.assertEqual(list(db.iterdump()), dump)
        self.assertEqual((result["provider"], result["model"], result["system_prompt"], result["result"]),
                         ("codex", "configured model", "帮 我 判断。", {**RESULT, "topics": []}))
        self.assertIn("请回一条", result["prompt"])
        self.assertEqual(result["prompt"].count("【新】"), 1)
        self.assertNotIn("大家早", result["prompt"])
        self.assertEqual((self.contexts, self.results, self.analyst.last_error), ([], [], None))

    def test_tryout_defaults_to_the_sample_and_propagates_provider_errors(self):
        usage = {"model": "returned model", "input_tokens": 30, "output_tokens": 10}
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), usage)}):
            result = self.analyst.test_run()
        self.assertEqual((result["provider"], result["model"], result["usage"]), ("magpie", "returned model", usage))
        self.assertGreaterEqual(result["duration_ms"], 0)
        self.assertIn(agent.TEST_SAMPLE, result["prompt"])
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: ("invalid JSON", {})}):
            with self.assertRaisesRegex(AnalysisError, "analysis_not_json"):
                self.analyst.test_run()
        self.assertEqual(self.analyst.recent(), [])
        self.assertIsNone(self.analyst.last_error)

    def test_messages_of_a_chat_are_analysed_together_and_the_result_is_kept(self):
        prompts = []

        def provider(settings, system, prompt):
            prompts.append((system, prompt))
            return json.dumps(RESULT), {"model": "test-model"}

        self.analyst.enqueue("7", "11")
        self.analyst.enqueue("7", "12")
        with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
            self.analyst.process_due()
            self.analyst.process_due()
        self.assertEqual(self.contexts, [("7", ["11", "12"])])
        self.assertIn("会话内容分析师", prompts[0][0])
        self.assertIn("@林远", prompts[0][0])
        self.assertEqual(prompts[0][1].count("【新】"), 2)
        saved, = self.analyst.recent("7")
        self.assertEqual((saved["model"], saved["last_message_id"]), ("test-model", "12"))
        topic, = saved["result"]["topics"]
        self.assertEqual((topic["topic_key"], topic["message_ids"]), ("日常闲聊", ["11", "12"]))
        self.assertEqual(self.results[0]["id"], saved["id"])
        self.assertNotIn("detail", saved)
        detail = self.analyst.detail(saved["id"])["detail"]
        self.assertEqual((detail["system_prompt"], detail["prompt"]), prompts[0])
        self.assertEqual(detail["input_messages"], 2)

    def test_default_quiet_wait_restarts_on_incoming_and_outgoing_messages_up_to_max_wait(self):
        self.config.unlink()
        arrivals = (0, 8, 17, 25)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *args: (json.dumps(RESULT), {})}):
            for minutes in arrivals:
                identifier = str(minutes)
                message = {"id": identifier, "direction": "sent" if minutes == 25 else "received", "text": "一条发言"}
                with patch.object(agent, "now_ms", return_value=minutes * 60_000):
                    self.analyst.process_due()
                    self.analyst.enqueue("7", identifier, message, direct=True)
                expected_due = min(minutes + 10, 30) * 60_000
                self.assertEqual(self.analyst.queue_summary()["7"]["due_at"], expected_due)
            with patch.object(agent, "now_ms", return_value=30 * 60_000 - 1):
                self.assertFalse(self.analyst.enqueue("7", "25"))
                self.analyst.process_due()
                self.assertEqual(self.results, [])
            with patch.object(agent, "now_ms", return_value=30 * 60_000):
                self.analyst.process_due()
        result, = self.results
        self.assertEqual(result["message_ids"], ["0", "8", "17", "25"])
        self.assertIn("林远：一条发言", self.analyst.detail(result["id"])["detail"]["prompt"])

    def test_enqueue_splits_at_max_wait_and_pending_activity_does_not_delay_the_due_batch(self):
        self.analyst.update_config({"debounce_seconds": 10, "max_wait_seconds": 15})
        pending = self.analyst.pending_activity = Mock(return_value=True)
        for identifier, received in (("first", 1000), ("last", 10_000)):
            self.analyst.enqueue("7", identifier, received=received)
        first = self.analyst.queue_summary()["7"]
        self.assertEqual((first["count"], first["due_at"]), (2, 16_000))
        with patch.object(agent, "now_ms", return_value=16_000):
            self.analyst.enqueue("7", "new", received=16_000)
            with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
                self.analyst.process_due()
        self.assertEqual(self.results[0]["message_ids"], ["first", "last"])
        pending.assert_not_called()
        second = self.analyst.queue_summary()["7"]
        self.assertEqual((second["count"], second["due_at"]), (1, 26_000))
        self.assertNotEqual(first["batch_id"], second["batch_id"])

    def test_config_reschedules_open_batches_from_the_first_arrival(self):
        self.analyst.update_config({"debounce_seconds": 20, "max_wait_seconds": 15})
        self.analyst.enqueue("7", "first", received=1000)
        self.analyst.enqueue("7", "last", received=2000)
        self.analyst.enqueue("8", "sealed", received=1000)
        with closing(sqlite3.connect(self.analyst.database)) as db, db:
            db.execute("UPDATE analysis_queue SET sealed=1 WHERE chat='8'")
        for max_wait, expected in ((5.5, 6500), (19, 20_000), (0, 22_000)):
            self.analyst.update_config({"max_wait_seconds": max_wait})
            queue = self.analyst.queue_summary()
            self.assertEqual((queue["7"]["due_at"], queue["8"]["due_at"]), (expected, 16_000))
            self.assertEqual(self.analyst.status()["max_wait_seconds"], max_wait)

    def test_first_at_migration_backfills_existing_batches_once(self):
        path = self.analyst.database
        self.analyst.enqueue("7", "old", received=1000)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("ALTER TABLE analysis_queue DROP COLUMN first_at")
        first_upgrade = Analyst(path, self.context, self.results.append, self.config)
        first_upgrade.enqueue("7", "new", received=3000)
        Analyst(path, self.context, self.results.append, self.config)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("SELECT first_at, last_at FROM analysis_queue").fetchall(), [(1000, 3000)])

    def test_queued_reply_chains_inherit_topics_even_when_snapshots_arrive_out_of_order(self):
        topic = {"topic_key": "release", "title": "发布", "msg_indices": [1]}
        provider = Mock(return_value=(json.dumps({**RESULT, "topics": [topic]}), {}))
        now = agent.now_ms()
        for identifier, parent in (("10", None), ("12", 11), ("11", "10")):
            self.analyst.enqueue("7", identifier, {"id": identifier, "parent_id": parent, "time": now,
                                                   "direction": "received", "text": "确认发布"})
        with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
            result = self.analyst.flush_chat("7")
        provider.assert_called_once()
        saved, = result["result"]["topics"]
        self.assertEqual((saved["topic_key"], saved["message_ids"]), ("release", ["10", "12", "11"]))
        detail = self.analyst.detail(result["id"])["detail"]
        self.assertEqual([row.get("parent_id") for row in detail["messages"]], [None, "11", "10"])
        self.assertEqual(self.analyst.analyzed_message_ids("7", ["10", "11", "12"]), {"10", "11", "12"})

    def test_repair_pass_only_targets_missing_indices_and_merges_normalized_keys(self):
        stamp = agent.now_ms()
        messages = [{"id": str(i), "time": stamp + i, "author": "周远", "text": f"消息 {i}"}
                    for i in range(1, 13)]
        ids = [row["id"] for row in messages]
        primary = {"topic_key": "release", "title": "发布计划", "summary": "定好时间", "msg_indices": [1, 3, 4, 5, 6],
                   "key_replies": [{"msg_index": 3, "point": "定时间"}]}
        repaired = [
            {**primary, "topic_key": " ＲＥＬＥＡＳＥ ", "msg_indices": [2, 7],
             "key_replies": [{"msg_index": 2, "point": "提前核对"}]},
            {"topic_key": "testing", "title": "验收", "msg_indices": [1, 8, 9, 10, 11, 12, 999]},
        ]
        usage = {"input_tokens": 500, "output_tokens": 70}
        self.analyst.update_config({"provider": "codex"})
        provider = Mock(side_effect=[(json.dumps({**RESULT, "topics": [primary]}), {}),
                                     (json.dumps({"summary": "", "topics": repaired}), usage)])
        with patch.dict(agent.PROVIDERS, {"command": provider}):
            record = self.analyst.analyze("7", ids, messages=messages)
        self.assertEqual(provider.call_count, 2)
        _, system, prompt = provider.call_args.args
        self.assertIn("补齐", system)
        self.assertIn("release｜发布计划：定好时间", prompt)
        self.assertRegex(prompt, r"【漏标】#2 \[[^\n]+\] 周远：消息 2")
        self.assertIn("【邻近·已归类: release】#3", prompt)
        self.assertNotIn("消息 4", prompt)
        release, testing = record["result"]["topics"]
        self.assertEqual((release["topic_key"], release["title"], release["message_ids"]),
                         ("release", "发布计划", ids[:7]))
        self.assertEqual([reply["message_id"] for reply in release["key_replies"]], ["2", "3"])
        self.assertEqual((testing["topic_key"], testing["message_ids"]), ("testing", ids[7:]))
        detail = self.analyst.detail(record["id"])["detail"]
        self.assertEqual(detail["repair_pass"], {"missing_before": 7, "recovered": 7})
        self.assertEqual(detail["repair_usage"], usage)
        self.assertEqual(self.analyst.analyzed_message_ids("7", ids), set(ids))

    def test_failed_repair_keeps_primary_and_falls_back_for_every_missing_message(self):
        stamp = agent.now_ms() - 400_000
        rows = [(offset, "1", "实际讨论的内容", {}) for offset in range(5)]
        rows.extend([
            (180_004, "1", "", {"card": {"label": "表情"}}),
            (240_004, "2", " 收到 ", {}),
            (241_004, "2", "一段与当前主题无关的新发言", {}),
            (301_004, "3", "好的", {}),
            (241_004, "2", "图片", {"card": {"label": "图片"}}),
        ])
        messages = [{"id": str(i), "time": stamp + offset, "sender_id": sender,
                     "author": f"人{sender}", "text": text, **extra}
                    for i, (offset, sender, text, extra) in enumerate(rows, 1)]
        messages.sort(key=lambda row: row["time"])
        ids = [row["id"] for row in messages]
        topic = {"topic_key": "release", "title": "发布", "msg_indices": [1, 2, 3, 4, 5]}
        provider = Mock(side_effect=[(json.dumps({**RESULT, "topics": [topic]}), {}),
                                     AnalysisError("gateway_unreachable", retryable=True)])
        with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
            record = self.analyst.analyze("7", ids, messages=messages)
        self.assertEqual(provider.call_count, 2)
        release, casual = record["result"]["topics"]
        self.assertEqual((release["message_ids"], release["message_count"], release["start_at"], release["end_at"]),
                         (["1", "2", "3", "4", "5", "6", "7"], 7, stamp, stamp + 240_004))
        self.assertEqual([row["count"] for row in release["speakers"]], [6, 1])
        self.assertEqual((casual["topic_key"], casual["message_ids"]), ("日常闲聊", ["8", "10", "9"]))
        detail = self.analyst.detail(record["id"])["detail"]
        self.assertEqual(detail["repair_error"], "gateway_unreachable")
        self.assertEqual(detail["repair_pass"], {"missing_before": 5, "recovered": 0})
        self.assertIsNone(self.analyst.last_error)
        self.assertEqual(self.analyst.analyzed_message_ids("7", ids), set(ids))

    def test_repair_threshold_is_strict_and_fallback_reuses_the_casual_topic(self):
        stamp = agent.now_ms()
        for count, calls in ((19, 2), (20, 1)):
            with self.subTest(count=count):
                messages = [{"id": str(i), "time": stamp + i, "text": "一段独立的发言内容"} for i in range(1, count + 1)]
                ids = [row["id"] for row in messages]
                primary = [
                    {"topic_key": "release", "title": "发布", "msg_indices": list(range(2, count - 1))},
                    {"topic_key": "日常闲聊", "title": "已有闲聊", "msg_indices": [1]},
                ]
                provider = Mock(side_effect=[(json.dumps({**RESULT, "topics": primary}), {}),
                                             (json.dumps({"summary": "", "topics": []}), {})])
                with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
                    record = self.analyst.analyze(str(count), ids, messages=messages)
                self.assertEqual(provider.call_count, calls)
                casual, = [topic for topic in record["result"]["topics"] if topic["topic_key"] == "日常闲聊"]
                self.assertEqual((casual["title"], casual["message_ids"]), ("已有闲聊", [ids[0], *ids[-2:]]))
                self.assertEqual(self.analyst.analyzed_message_ids(str(count), ids), set(ids))

    def test_casual_fallback_keeps_the_only_discussion_in_a_small_batch(self):
        stamp = agent.now_ms()
        messages = [{"id": str(i), "time": stamp + i, "author": "周远", "text": text}
                    for i, text in enumerate(("定好发布时间", "我去核对发布版本", "今晚发布", "收到", "明天食堂有什么新品"), 1)]
        topic = {"topic_key": "release", "title": "发布", "msg_indices": [1, 2, 3]}
        provider = Mock(side_effect=[(json.dumps({**RESULT, "topics": [topic]}), {}),
                                     (json.dumps({"summary": "", "topics": []}), {})])
        ids = [row["id"] for row in messages]
        with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
            record = self.analyst.analyze("7", ids, messages=messages)
        self.assertEqual([(topic["topic_key"], topic["message_ids"]) for topic in record["result"]["topics"]],
                         [("release", ["1", "2", "3", "4"]), ("日常闲聊", ["5"])])
        self.assertEqual(self.analyst.analyzed_message_ids("7", ids), set(ids))

    def test_analyzed_message_ids_ignore_legacy_untagged_messages_in_saved_analyses(self):
        stamp = agent.now_ms()
        legacy = {"id": "legacy", "chat": "7", "message_ids": ["partial", "untagged"], "last_message_id": "untagged",
                  "created_at": stamp, "source": "auto", "provider": "codex", "model": "fixture"}
        message = {"id": "partial", "time": stamp, "text": "发布进展"}
        topic = {"topic_key": "release", "title": "发布", "msg_indices": [1]}
        legacy["result"] = parse_result(json.dumps({**RESULT, "topics": [topic]}), {1: message})
        self.analyst.store(legacy, {"messages": [message]})
        self.analyst.store({**legacy, "id": "legacy-empty", "message_ids": ["untagged"], "result": {**RESULT, "topics": []}})
        self.assertEqual(self.analyst.analyzed_message_ids("7", ["partial", "untagged", "absent"]), {"partial"})
        self.assertEqual(self.analyst.analyzed_message_ids("8", ["partial"]), set())

    def test_adaptive_debounce_formula_and_floor(self):
        config = {**agent.DEFAULT_CONFIG, "debounce_seconds": 1800, "decay_step_messages": 50}
        for count, expected in ((0, 1800), (49, 1800), (50, 1350), (100, 1012.5),
                                (150, 759.375), (449, 1800 * 0.75 ** 8), (450, 180), (1200, 180)):
            with self.subTest(count=count):
                self.assertEqual(agent.effective_debounce_seconds(config, count), expected)
        self.assertEqual(agent.effective_debounce_seconds(agent.DEFAULT_CONFIG, 900), 600)
        self.assertEqual(agent.effective_debounce_seconds({**config, "debounce_seconds": 90}, 900), 90)

    def test_batch_cap_seals_immediately_and_later_messages_open_a_new_batch(self):
        self.analyst.update_config({"debounce_seconds": 1800, "max_batch_messages": 10, "min_messages": 20})
        self.analyst.pending_activity = Mock(return_value=True)
        current = 1_802_000
        with patch.object(agent, "now_ms", return_value=current):
            self.analyst.enqueue("older", "1", direct=True, received=1000)
            for number in range(9):
                self.analyst.enqueue("7", str(number + 1), received=current - 1000)
            before = self.analyst.queue_summary()["7"]
            self.assertEqual((before["sealed"], before["count"], before["due_at"]), (False, 9, current + 1_799_000))
            self.analyst.enqueue("7", "10", received=current - 900)
            sealed = self.analyst.queue_summary()["7"]
            self.assertEqual((sealed["batch_id"], sealed["sealed"], sealed["count"], sealed["due_at"]),
                             (before["batch_id"], True, 10, current))
            self.analyst.enqueue("7", "11", received=current - 800)
            opened = self.analyst.queue_summary()["7"]
            self.assertEqual((opened["sealed"], opened["count"], opened["due_at"]), (False, 1, current + 1_799_200))
            self.assertNotEqual(opened["batch_id"], sealed["batch_id"])
            with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
                self.analyst.process_due()
        self.assertEqual(self.contexts, [("7", [str(n) for n in range(1, 11)])])
        self.assertEqual(self.analyst.queue_summary()["7"], opened)
        self.analyst.pending_activity.assert_called_once_with("older", 1000, 1_801_000)

    def test_lowered_batch_cap_seals_only_open_batches_at_or_above_cap(self):
        self.analyst.update_config({"debounce_seconds": 1800, "max_batch_messages": 0})
        with patch.object(agent, "now_ms", return_value=2000):
            for number in range(11):
                self.analyst.enqueue("7", str(number + 1), received=1000)
            self.analyst.enqueue("8", "1", received=1100)
            before = self.analyst.queue_summary()
            self.assertEqual((before["7"]["count"], before["7"]["sealed"]), (11, False))
            updated = self.analyst.update_config({"max_batch_messages": 10})
        self.assertEqual((updated["max_batch_messages"], self.analyst.status()["max_batch_messages"]), (10, 10))
        after = self.analyst.queue_summary()
        self.assertEqual(after["7"], {**before["7"], "sealed": True, "due_at": 2000})
        self.assertEqual(after["8"], before["8"])

    def test_decayed_deadline_checks_pending_activity_then_resets_after_completion(self):
        self.analyst.update_config({"debounce_seconds": 1800, "decay_step_messages": 2})
        self.analyst.enqueue("7", "11", received=1000)
        self.analyst.enqueue("7", "12", received=1100)
        batch = self.analyst.queue_summary("7")["7"]
        self.assertEqual((batch["count"], batch["due_at"], batch["effective_debounce_seconds"]), (2, 1_351_100, 1350))
        with (patch.object(agent, "now_ms", return_value=batch["due_at"]),
              patch.object(self.analyst, "pending_activity", side_effect=[True, False]) as pending,
              patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})})):
            self.analyst.process_due()
            pending.assert_called_once_with("7", 1100, 1_351_100)
            self.assertEqual(self.results, [])
            self.analyst.process_due()
        self.assertEqual(self.results[0]["id"], batch["batch_id"])
        self.analyst.enqueue("7", "13", received=1_352_000)
        batch = self.analyst.queue_summary("7")["7"]
        self.assertEqual((batch["count"], batch["due_at"], batch["effective_debounce_seconds"]), (1, 3_152_000, 1800))

    def test_new_arrival_after_the_decayed_deadline_starts_another_batch(self):
        self.analyst.update_config({"debounce_seconds": 100, "decay_step_messages": 2, "min_debounce_seconds": 0})
        for identifier, arrival in (("11", 1000), ("12", 2000), ("13", 77_000)):
            self.analyst.enqueue("7", identifier, received=arrival)
        self.assertEqual(self.analyst.queue_summary("7")["7"]["count"], 2)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            self.assertEqual(self.analyst.flush_chat("7")["message_ids"], ["11", "12"])
        self.assertEqual(self.analyst.queue_summary("7")["7"]["due_at"], 177_000)

    def test_config_reschedules_only_open_batches_and_observes_external_cli_changes(self):
        self.analyst.update_config({"debounce_seconds": 1800})
        for chat in ("7", "8"):
            for identifier in ("11", "12"):
                self.analyst.enqueue(chat, identifier, received=1000)
        with closing(sqlite3.connect(self.analyst.database)) as db, db:
            db.execute("UPDATE analysis_queue SET sealed=1, due_at=99999999999 WHERE chat='8'")
        config = self.analyst.update_config({"decay_step_messages": 2, "min_debounce_seconds": 1400.5})
        self.assertEqual((config["decay_step_messages"], config["min_debounce_seconds"]), (2, 1400.5))
        self.assertEqual(self.analyst.status()["decay_step_messages"], 2)
        queue = self.analyst.queue_summary()
        self.assertEqual((queue["7"]["due_at"], queue["8"]["due_at"]), (1_401_500, 99_999_999_999))
        with self.assertRaisesRegex(ValueError, "invalid_agent_decay_step_messages"):
            self.analyst.update_config({"debounce_seconds": 10, "decay_step_messages": -1})
        self.assertEqual(self.analyst.queue_summary(), queue)
        save_config({"min_debounce_seconds": 10}, self.config)
        with patch.object(agent, "now_ms", return_value=1000):
            self.analyst.process_due()
        self.assertEqual(self.analyst.queue_summary("7")["7"]["due_at"], 1_351_000)

    def test_flush_preserves_a_failed_batch_and_overrides_the_automatic_threshold(self):
        self.analyst.update_config({"debounce_seconds": 1800, "min_messages": 20})
        self.analyst.enqueue("7", "11", {"id": "11", "direction": "received", "time": 10}, received=1000)
        self.analyst.enqueue("7", "12", {"id": "12", "direction": "sent", "time": 20}, received=1100)
        self.analyst.enqueue("8", "21", {"id": "21", "direction": "sent", "time": 30}, received=1200)
        summary = self.analyst.queue_summary()
        self.assertEqual(set(summary), {"7"})
        batch = summary["7"]["batch_id"]
        self.assertEqual(summary["7"], {"batch_id": batch, "count": 2, "first_at": 10, "last_at": 1100,
                                        "due_at": 1_801_100, "effective_debounce_seconds": 1800,
                                        "has_direct": False, "sealed": False, "meets_threshold": False})
        with patch.dict(agent.PROVIDERS, {"anthropic": self.offline_provider}):
            with self.assertRaisesRegex(AnalysisError, "gateway_unreachable"):
                self.analyst.flush_chat("7")
        self.assertEqual(self.analyst.recent("7")[0]["error"], "gateway_unreachable")
        preserved = self.analyst.queue_summary("7")["7"]
        self.assertEqual((preserved["batch_id"], preserved["count"], preserved["sealed"]), (batch, 2, False))
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            result = self.analyst.flush_chat("7")
        self.assertEqual((result["id"], result["source"], result["message_ids"]), (batch, "manual", ["11", "12"]))
        self.assertEqual(self.analyst.queue_summary(), {})
        self.assertEqual(len(self.analyst.recent("7")), 1)
        for chat in ("7", "8"):
            with self.assertRaisesRegex(AnalysisError, "analysis_queue_empty"):
                self.analyst.flush_chat(chat)

    @staticmethod
    def offline_provider(*_):
        raise AnalysisError("gateway_unreachable", retryable=True)

    def test_running_flush_is_busy_for_manual_and_automatic_calls(self):
        self.analyst.enqueue("7", "11", received=1000)
        entered, release = Event(), Event()

        def provider(*_):
            entered.set()
            if not release.wait(5):
                raise AnalysisError("test_timed_out")
            return json.dumps(RESULT), {}

        thread = Thread(target=self.analyst.flush_chat, args=("7",))
        with patch.dict(agent.PROVIDERS, {"anthropic": provider}):
            thread.start()
            try:
                self.assertTrue(entered.wait(5))
                self.analyst.enqueue("7", "12", received=1100)
                self.assertTrue(self.analyst.queue_summary("7")["7"]["sealed"])
                with self.assertRaisesRegex(AnalysisError, "analysis_queue_busy"):
                    self.analyst.flush_chat("7")
                self.analyst.process_due()
                self.assertEqual(self.contexts, [("7", ["11"])])
            finally:
                release.set()
                thread.join(5)
        self.assertEqual(self.results[0]["message_ids"], ["11"])
        self.assertEqual(self.analyst.queue_summary("7")["7"]["count"], 1)

    def test_previous_reference_filters_failed_future_other_chat_and_stale_records(self):
        now = agent.now_ms()
        record = {"chat": "7", "message_ids": [], "last_message_id": None, "source": "auto", "provider": "codex",
                  "model": "fixture", "result": RESULT}
        self.analyst.store({**record, "id": "stale", "created_at": now - 86_400_001})
        self.assertIsNone(self.analyst.latest_context_reference("7", before_created_at=now))
        for identifier, stamp, extra in (("yesterday", now - 86_400_000, {}), ("recent", now - 300, {}),
                                         ("failed", now - 200, {"error": "timeout"}),
                                         ("other", now - 100, {"chat": "8"}), ("future", now, {})):
            self.analyst.store({**record, "id": identifier, "created_at": stamp, **extra})
        self.assertEqual(self.analyst.latest_context_reference("7", before_created_at=now)["id"], "recent")
        self.assertEqual(self.analyst.latest_context_reference("7", before_created_at=now, exclude_id="recent")["id"], "yesterday")

    def test_new_activity_after_a_quiet_period_does_not_merge_with_a_ready_batch(self):
        self.config.unlink()
        self.analyst.enqueue("7", "first", received=0, direct=True)
        self.analyst.enqueue("7", "second", received=600_000, direct=True)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *args: (json.dumps(RESULT), {})}):
            with patch.object(agent, "now_ms", return_value=600_000):
                self.analyst.process_due()
                self.assertEqual([row["message_ids"] for row in self.results], [["first"]])
            with patch.object(agent, "now_ms", return_value=1_200_000):
                self.analyst.process_due()
                self.assertEqual([row["message_ids"] for row in self.results], [["first"], ["second"]])

    def test_a_legacy_queued_batch_waits_for_the_new_quiet_period_after_upgrade(self):
        legacy_path = self.config.parent / "legacy.sqlite3"
        with closing(sqlite3.connect(legacy_path)) as db, db:
            db.execute("CREATE TABLE analysis_queue(chat TEXT PRIMARY KEY, message_ids TEXT, first_at INTEGER, "
                       "due_at INTEGER, attempts INTEGER, error TEXT)")
            db.execute("INSERT INTO analysis_queue VALUES ('7', '[\"11\"]', 0, 60000, 0, NULL)")
        self.config.unlink()
        save_config({"min_messages": 1}, self.config)
        with patch.object(agent, "now_ms", return_value=60000):
            upgraded = Analyst(legacy_path, self.context, self.results.append, self.config)
            self.assertEqual(upgraded.status()["queued"], 1)
            upgraded.process_due()
            self.assertEqual(self.results, [])
        with patch.object(agent, "now_ms", return_value=660_000), patch.dict(
                agent.PROVIDERS, {"anthropic": lambda *args: (json.dumps(RESULT), {})}):
            upgraded.process_due()
        self.assertEqual(self.results[0]["message_ids"], ["11"])

    def test_below_threshold_batches_accumulate_across_quiet_periods_without_blocking_other_chats(self):
        self.analyst.update_config({"debounce_seconds": 10, "min_messages": 3})
        self.analyst.enqueue("7", "11", received=0)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            with patch.object(agent, "now_ms", return_value=10_000):
                self.analyst.process_due()
                self.assertEqual(self.results, [])
            self.analyst.enqueue("7", "12", received=20_000)
            self.analyst.enqueue("8", "21", received=21_000, direct=True)
            with patch.object(agent, "now_ms", return_value=31_000):
                self.analyst.process_due()
                self.assertEqual([row["message_ids"] for row in self.results], [["21"]])
                status = self.analyst.status()
                self.assertEqual((status["queued"], status["accumulating"], status["accumulating_chats"],
                                  status["accumulating_messages"]), (1, 1, 1, 2))
            self.analyst.enqueue("7", "13", received=50_000)
            with patch.object(agent, "now_ms", return_value=59_999):
                self.analyst.process_due()
                self.assertEqual(len(self.results), 1)
                self.assertEqual(self.analyst.status()["accumulating"], 0)
            with patch.object(agent, "now_ms", return_value=60_000):
                self.analyst.process_due()
        self.assertEqual([row["message_ids"] for row in self.results], [["21"], ["11", "12", "13"]])

    def test_accumulated_direct_messages_wait_when_bypass_is_off_and_are_rechecked_when_enabled(self):
        self.analyst.update_config({"min_messages": 20, "bypass_min_for_direct": False})
        self.analyst.enqueue("7", "11", direct=True)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            self.analyst.process_due()
            self.assertEqual(self.results, [])
            self.assertEqual(self.analyst.status()["accumulating"], 1)
            with patch.object(self.analyst.condition, "notify_all", wraps=self.analyst.condition.notify_all) as wake:
                self.analyst.update_config({"bypass_min_for_direct": True})
                wake.assert_called_once()
            self.analyst.process_due()
        self.assertEqual([row["message_ids"] for row in self.results], [["11"]])

    def test_lowering_the_threshold_releases_waiting_messages_and_outgoing_only_batches_are_discarded(self):
        self.analyst.update_config({"min_messages": 20})
        self.analyst.enqueue("7", "11")
        self.analyst.enqueue("8", "12", {"id": "12", "direction": "sent", "text": "自己的消息"}, direct=True)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            self.analyst.process_due()
            self.assertEqual(self.results, [])
            with closing(sqlite3.connect(self.analyst.database)) as db:
                self.assertEqual(db.execute("SELECT chat FROM analysis_queue").fetchall(), [("7",)])
            self.analyst.update_config({"min_messages": 1})
            self.analyst.process_due()
        self.assertEqual([row["message_ids"] for row in self.results], [["11"]])

    def test_analysis_period_prefers_trigger_times_and_falls_back_to_context(self):
        context = [{"id": "10", "time": 1000}, {"id": "12", "time": 3000}, {"id": "11", "time": 2000},
                   {"id": "13", "time": 5000}, {"id": "14", "time": "missing"}, {"id": "15", "time": -1}]
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            for ids, expected in ((["11", "12", "14"], (2000, 3000)), (["12"], (3000, 3000)),
                                  (["14", "15"], (1000, 5000))):
                with self.subTest(ids=ids):
                    record = self.analyst.analyze("7", ids, messages=context)
                    saved = next(row for row in self.analyst.recent() if row["id"] == record["id"])
                    for row in (record, saved, self.results[-1]):
                        self.assertEqual((row["period_start"], row["period_end"]), expected)
            record = self.analyst.analyze("7", ["14"], messages=context[-2:])
        self.assertEqual((record["period_start"], record["period_end"]), (None, None))

    def test_schema_upgrade_preserves_existing_records_and_queued_message_snapshots(self):
        old_path = self.config.parent / "previous.sqlite3"
        with closing(sqlite3.connect(old_path)) as db:
            db.executescript('''
                CREATE TABLE analysis_queue (id TEXT PRIMARY KEY, chat TEXT, last_at INTEGER, due_at INTEGER,
                                             has_incoming INTEGER, attempts INTEGER, sealed INTEGER);
                CREATE TABLE analysis_queue_message (chat TEXT, message_id TEXT, batch TEXT, snapshot TEXT,
                                                     PRIMARY KEY (chat, message_id));
                INSERT INTO analysis_queue VALUES ('pending', '7', 1000, 2000, 1, 0, 0);
                INSERT INTO analysis_queue_message VALUES ('7', '11', 'pending', '{"id":"11","text":"留存"}');
                CREATE TABLE analysis (id TEXT PRIMARY KEY, chat TEXT, message_ids TEXT, last_message_id TEXT,
                                       created_at INTEGER, source TEXT, provider TEXT, model TEXT, duration_ms INTEGER,
                                       result TEXT, error TEXT, usage TEXT, detail TEXT);
                INSERT INTO analysis VALUES ('older', '7', '["11"]', '11', 1, 'manual', 'magpie', 'm',
                                             200, NULL, 'old_error', NULL, NULL);
            ''')
        self.analyst.update_config({"min_messages": 20})
        upgraded = Analyst(old_path, self.context, self.results.append, self.config)
        saved, = upgraded.recent()
        self.assertEqual((saved["id"], saved["period_start"], saved["period_end"]), ("older", None, None))
        status = upgraded.status()
        self.assertEqual((status["queued"], status["accumulating"], status["accumulating_messages"]), (1, 1, 1))
        with closing(sqlite3.connect(old_path)) as db:
            self.assertEqual(db.execute("SELECT has_direct, last_error, first_failed_at FROM analysis_queue").fetchone(),
                             (0, None, None))
            self.assertEqual(json.loads(db.execute("SELECT snapshot FROM analysis_queue_message").fetchone()[0])["text"], "留存")
        Analyst(old_path, self.context, self.results.append, self.config)

    def test_retryable_failures_wait_and_other_failures_are_recorded(self):
        def failing(settings, system, prompt):
            raise AnalysisError("gateway_unreachable", retryable=True)

        self.analyst.enqueue("7", "11")
        with patch.dict(agent.PROVIDERS, {"anthropic": failing}):
            self.analyst.process_due()
        status = self.analyst.status()
        self.assertEqual((status["queued"], status["last_error"]["error"]), (1, "gateway_unreachable"))
        self.assertEqual(self.analyst.recent("7")[0]["error"], "gateway_unreachable")

        def refusing(settings, system, prompt):
            raise AnalysisError("model_refused")

        self.analyst.update_config({"min_messages": 20, "bypass_min_for_direct": False})
        with patch.dict(agent.PROVIDERS, {"anthropic": refusing}), patch.object(agent, "now_ms", return_value=10**15):
            self.analyst.process_due()
        self.assertEqual(self.analyst.status()["queued"], 0)
        self.assertEqual(self.analyst.last_error["error"], "model_refused")

    def test_gateway_retries_keep_the_batch_through_capped_backoff_and_expire_once(self):
        first = 1_795_800_000_000
        with patch.object(agent, "now_ms", return_value=first) as clock, patch.dict(
                agent.PROVIDERS, {"anthropic": self.offline_provider}):
            self.analyst.enqueue("7", "11")
            batch = self.analyst.queue_summary()["7"]["batch_id"]
            current = first
            for attempts, delay in enumerate((30, 60, 120, 300, 600, 900, 900, 900), 1):
                with self.subTest(attempts=attempts):
                    self.analyst.process_due()
                    current += delay * 1000
                    with closing(sqlite3.connect(self.analyst.database)) as db:
                        queued = db.execute("SELECT id, sealed, due_at, attempts, last_error, first_failed_at FROM analysis_queue").fetchone()
                    self.assertEqual(queued, (batch, 1, current, attempts, "gateway_unreachable", first))
                    self.assertEqual(self.analyst.status()["gateway_retry_pending"], 1)
                    clock.return_value = current
            clock.return_value = first + agent.GATEWAY_MAX_HOLD_MS
            self.analyst.process_due()
            self.assertEqual(self.analyst.status()["queued"], 0)
            self.assertEqual(self.analyst.recent()[0]["error"], "gateway_unreachable")
            restarted = Analyst(self.analyst.database, self.context, self.results.append, self.config)
            self.assertEqual(restarted.requeue_failed_gateway_batches(), 0)

    def test_unreachable_gateway_pushes_back_only_imminent_unreachable_siblings(self):
        current = 1_795_800_000_000
        with patch.object(agent, "now_ms", return_value=current), patch.dict(
                agent.PROVIDERS, {"anthropic": self.offline_provider}):
            for chat in ("first", "imminent", "later", "rate-limited", "new"):
                self.analyst.enqueue(chat, "11")
            with closing(sqlite3.connect(self.analyst.database)) as db, db:
                db.executemany("UPDATE analysis_queue SET sealed=?, last_error=?, due_at=? WHERE chat=?", (
                    (1, "gateway_unreachable", current + 10_000, "imminent"),
                    (1, "gateway_unreachable", current + 10_001, "later"),
                    (1, "rate_limited", current, "rate-limited"),
                ))
            self.analyst.process_due()
        due = {chat: row["due_at"] for chat, row in self.analyst.queue_summary().items()}
        self.assertEqual(due, {"first": current + 30_000, "imminent": current + 30_000, "later": current + 10_001,
                               "rate-limited": current, "new": current})

    def test_upstream_errors_use_gateway_retries_and_other_retryable_errors_keep_short_backoff(self):
        first = 1_795_800_000_000
        for index, (reason, second_delay) in enumerate((("http_503", 60), ("rate_limited", 60), ("analysis_truncated", 120))):
            chat = str(index)
            with self.subTest(reason=reason), patch.object(agent, "now_ms", return_value=first) as clock:
                self.analyst.enqueue(chat, "11")
                failing = Mock(side_effect=AnalysisError(reason, retryable=True))
                with patch.dict(agent.PROVIDERS, {"anthropic": failing}):
                    self.analyst.process_due()
                    self.assertEqual(self.analyst.queue_summary()[chat]["due_at"], first + 30_000)
                    clock.return_value = first + 30_000
                    self.analyst.process_due()
                    with closing(sqlite3.connect(self.analyst.database)) as db:
                        queued = db.execute("SELECT due_at, attempts, last_error, first_failed_at FROM analysis_queue WHERE chat=?",
                                            (chat,)).fetchone()
                    self.assertEqual(queued, (first + (30 + second_delay) * 1000, 2, reason, first))
                    clock.return_value = queued[0]
                    if reason == "analysis_truncated":
                        self.analyst.process_due()
                        clock.return_value += 600_000
                        self.analyst.process_due()
                    else:
                        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
                            self.analyst.process_due()
                    self.assertNotIn(chat, self.analyst.queue_summary())

    def test_provider_probe_uses_the_catalog_only_for_anthropic(self):
        provider = {"type": "anthropic", "base_url": "https://example.test"}
        with patch.object(agent, "fetch_models", return_value={}) as fetch:
            self.assertFalse(agent.probe_provider({"type": "command"}))
            fetch.assert_not_called()
            self.assertTrue(agent.probe_provider(provider))
            fetch.assert_called_once_with(provider)
            for error in (OSError(), ValueError(), AnalysisError("gateway_unreachable")):
                fetch.side_effect = error
                self.assertFalse(agent.probe_provider(provider))

    def test_probe_throttles_failures_then_releases_and_reruns_gateway_batches_in_fifo_order(self):
        current = 1_795_800_000_000
        probe = Mock(side_effect=[False, True])
        notified = Mock()
        self.analyst = Analyst(self.analyst.database, self.context, self.results.append, self.config,
                               probe_gateway=probe, on_queue_change=notified)
        with patch.object(agent, "now_ms", return_value=current) as clock, patch.object(
                agent.time, "monotonic", return_value=100) as monotonic:
            for chat in ("newer", "older", "upstream"):
                self.analyst.enqueue(chat, "11")
            with closing(sqlite3.connect(self.analyst.database)) as db, db:
                db.executemany("UPDATE analysis_queue SET sealed=1, last_error=?, first_failed_at=?, due_at=? WHERE chat=?", (
                    ("gateway_unreachable", current - 10, current + 120_000, "newer"),
                    ("gateway_unreachable", current - 20, current + 120_000, "older"),
                    ("http_503", current - 30, current + 120_000, "upstream"),
                ))
            before = self.analyst.queue_summary()
            notified.reset_mock()
            self.assertEqual(self.analyst.recover_gateway_batches(), 0)
            self.assertEqual(self.analyst.queue_summary(), before)
            notified.assert_not_called()
            monotonic.return_value = 129
            self.assertEqual(self.analyst.recover_gateway_batches(), 0)
            probe.assert_called_once_with(self.analyst.config()["providers"]["magpie"])
            monotonic.return_value = 130
            clock.return_value = current + 30_000
            self.save_gateway_failure("history", ["12"], current - 40, chat="legacy")
            self.assertEqual(self.analyst.recover_gateway_batches(), 2)
            notified.assert_called_once_with(None)
            due = self.analyst.queue_summary()
            self.assertEqual([due[chat]["due_at"] for chat in ("newer", "older", "upstream")],
                             [current + 30_000, current + 30_000, current + 120_000])
            with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
                self.analyst.process_due()
                self.analyst.process_due()
                self.analyst.process_due()
        self.assertEqual([record["chat"] for record in self.results], ["legacy", "older", "newer"])
        self.assertEqual((self.analyst.status()["queued"], self.analyst.status()["gateway_retry_pending"]), (1, 0))

    def save_gateway_failure(self, batch, ids, stamp, *, details=None, **extra):
        record = {"id": batch, "chat": "7", "message_ids": ids, "last_message_id": ids[-1], "created_at": stamp,
                  "source": "auto", "provider": "magpie", "model": "fixture", "error": "gateway_unreachable"}
        self.analyst.store({**record, **extra}, details)

    def test_requeue_recent_gateway_history_preserves_snapshots_and_replaces_failed_row(self):
        current = 1_795_800_000_000
        first = {"id": "new-a", "text": "保留转发内容", "forward_excerpt": "原文", "time": current - 2500}
        second = {"id": "new-b", "text": "保留图片内容", "image_ocr": ["原图文字"], "time": current - 2000}
        with patch.object(agent, "now_ms", return_value=current):
            self.analyst.update_config({"debounce_seconds": 1800})
            self.analyst.enqueue("7", "already-queued")
            self.save_gateway_failure("overlap", ["already-queued"], current - 1400)
            message = {"id": "covered", "text": "已打标", "time": current - 1200}
            parsed = parse_result(json.dumps({**RESULT, "topics": [
                {"title": "发布", "topic_key": "release", "msg_indices": [1]},
            ]}), {1: message})
            self.save_gateway_failure("success", ["covered"], current - 1200, error=None, result=parsed,
                                      details={"messages": [message]})
            self.save_gateway_failure("covered", ["covered"], current - 1100)
            self.save_gateway_failure("old", ["old"], current - 5001)
            self.save_gateway_failure("other-error", ["other-error"], current - 700, error="rate_limited")
            self.save_gateway_failure("recover", ["covered", "new-a", "already-queued", "new-b"], current - 1000,
                                      details={"last_activity_at": current - 1800, "messages": [second, first]})
            with patch.object(agent, "open_private_db", wraps=agent.open_private_db) as connect:
                self.assertEqual(self.analyst.requeue_failed_gateway_batches(max_age_ms=5000), 1)
                connect.assert_called_once_with(self.analyst.database)
            self.assertEqual(self.analyst.requeue_failed_gateway_batches(max_age_ms=5000), 0)
            with closing(sqlite3.connect(self.analyst.database)) as db:
                queued = db.execute("""
                    SELECT id, sealed, has_incoming, last_at, due_at, attempts, last_error, first_failed_at
                    FROM analysis_queue WHERE sealed=1
                """).fetchall()
                rows = db.execute("SELECT message_id, snapshot FROM analysis_queue_message WHERE batch='recover' ORDER BY rowid").fetchall()
            self.assertEqual(queued, [("recover", 1, 1, current - 1800, current, 0, "gateway_unreachable", current - 1000)])
            self.assertEqual([(identifier, json.loads(snapshot)) for identifier, snapshot in rows],
                             [("new-a", first), ("new-b", second)])
            with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
                self.analyst.process_due()
            record, = self.results
            self.assertEqual((record["id"], record["message_ids"]), ("recover", ["new-a", "new-b"]))
            recovered, = [row for row in self.analyst.recent() if row["id"] == "recover"]
            self.assertIsNone(recovered["error"])
            self.assertEqual(self.analyst.analyzed_message_ids("7", ["new-a", "new-b"]), {"new-a", "new-b"})

    def test_gateway_history_requeue_does_nothing_when_disabled(self):
        self.save_gateway_failure("startup", ["11"], agent.now_ms() - 1000)
        self.analyst.update_config({"enabled": False})
        with patch.object(agent, "open_private_db", wraps=agent.open_private_db) as connect:
            self.assertEqual(self.analyst.requeue_failed_gateway_batches(), 0)
            connect.assert_not_called()
        self.assertEqual(self.analyst.status()["queued"], 0)

    def test_analyst_start_defers_gateway_history_until_enabled(self):
        self.save_gateway_failure("startup", ["11"], agent.now_ms() - 1000)
        self.analyst.update_config({"enabled": False})
        disabled_poll, completed = Event(), Event()
        process_due = self.analyst.process_due

        def observe_poll():
            process_due()
            if not self.analyst.config()["enabled"]:
                disabled_poll.set()

        def on_result(record):
            self.results.append(record)
            completed.set()

        self.analyst.on_result = on_result
        self.analyst.process_due = observe_poll
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *_: (json.dumps(RESULT), {})}):
            self.analyst.start()
            try:
                self.analyst.queue_changed(None)
                self.assertTrue(disabled_poll.wait(5))
                self.assertEqual(self.analyst.status()["queued"], 0)
                self.analyst.update_config({"enabled": True})
                self.assertTrue(completed.wait(5))
            finally:
                self.analyst.close()
                self.analyst.thread.join(5)
        record, = self.results
        self.assertEqual((record["id"], record["source"], record["message_ids"]), ("startup", "auto", ["11"]))

    def test_gateway_history_is_not_requeued_again_after_its_context_retries_end(self):
        current = 1_795_800_000_000
        self.analyst.build_context = Mock(return_value=None)
        with patch.object(agent, "now_ms", return_value=current) as clock:
            self.save_gateway_failure("missing-context", ["11"], current - 1000)
            self.assertEqual(self.analyst.requeue_failed_gateway_batches(), 1)
            for offset in (0, 30_000, 150_000, 750_000):
                clock.return_value = current + offset
                self.analyst.process_due()
            self.assertEqual(self.analyst.build_context.call_count, 4)
            self.assertEqual(self.analyst.status()["queued"], 0)
            self.assertEqual(self.analyst.requeue_failed_gateway_batches(), 0)

    def test_the_hourly_limit_postpones_analysis_and_disabled_analysis_queues_nothing(self):
        save_config({"max_per_hour": 1}, self.config)
        with patch.dict(agent.PROVIDERS, {"anthropic": lambda *args: (json.dumps(RESULT), {})}):
            self.analyst.enqueue("7", "11")
            self.analyst.process_due()
            self.analyst.enqueue("8", "21")
            self.analyst.process_due()
        self.assertEqual([row["chat"] for row in self.analyst.recent()], ["7"])
        self.assertEqual(self.analyst.status()["queued"], 1)
        save_config({"enabled": False}, self.config)
        self.assertFalse(self.analyst.enqueue("9", "31"))


class AnalysisTopicTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name)
        self.database = self.state / "account-key" / "account" / "agent.sqlite3"
        self.analyst = Analyst(self.database, None, None, self.state / "agent.json")
        self.saved_at = agent.now_ms()
        self.day = datetime(2026, 12, 7, 12)

    def message(self, identifier, sender="7", author="林溪", avatar="avatar_lin", *, stamp=None):
        stamp = stamp or self.day
        return {"id": identifier, "sender_id": sender, "author": author, "avatar": avatar,
                "time": int(stamp.timestamp() * 1000), "text": "原消息"}

    def topic(self, key, title, indices, *, summary="话题摘要"):
        return {"topic_key": key, "title": title, "msg_indices": indices, "summary": summary, "tags": ["联调"],
                "key_replies": [{"msg_index": indices[0], "point": "发言要点"}]}

    def save(self, identifier, messages, topics, *, chat="7", created_at=None):
        ids = [row["id"] for row in messages]
        record = {"id": identifier, "chat": chat, "created_at": self.saved_at if created_at is None else created_at,
                  "message_ids": ids, "last_message_id": ids[-1] if ids else None,
                  "provider": "fixture", "model": "demo", "source": "auto",
                  "result": parse_result(json.dumps({"summary": "时段摘要", "topics": topics}), dict(enumerate(messages, 1)))}
        self.analyst.store(record, {"messages": messages})
        return record

    def test_tables_and_detail_survive_replacement_and_a_failed_transaction(self):
        first, second = self.message("11"), self.message("12", "42", "本人", "avatar_me")
        record = self.save("an_batch", [first, second], [self.topic("cold-start", "冷启动", [1, 2])])
        topic = record["result"]["topics"][0]
        self.assertEqual((topic["id"], topic["day"]), ("an_batch:1", "2026-12-07"))
        self.assertEqual(self.analyst.detail("an_batch")["message_tags"], {
            identifier: [{"topic_id": "an_batch:1", "topic_key": "cold-start", "title": "冷启动"}] for identifier in ("11", "12")})
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT analysis_id, chat, title, message_count FROM analysis_topic").fetchall(),
                             [("an_batch", "7", "冷启动", 2)])
            self.assertEqual(db.execute("SELECT message_id, sender_id, avatar FROM message_topic_tag ORDER BY message_id").fetchall(),
                             [("11", "7", "avatar_lin"), ("12", "42", "avatar_me")])
            db.execute("""CREATE TRIGGER reject_tag BEFORE INSERT ON message_topic_tag WHEN new.message_id='13'
                          BEGIN SELECT raise(ABORT, 'test rollback'); END""")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "test rollback"):
            self.save("an_batch", [self.message("13")], [self.topic("new", "重跑失败", [1])])
        self.assertEqual(self.analyst.recent()[0]["result"], record["result"])
        self.assertEqual(set(self.analyst.detail("an_batch")["message_tags"]), {"11", "12"})
        self.save("an_batch", [second], [self.topic("new", "重新分析", [1])])
        tags = self.analyst.detail("an_batch")["message_tags"]
        self.assertEqual(tags, {"12": [{"topic_id": "an_batch:1", "topic_key": "new", "title": "重新分析"}]})
        self.analyst.store({**record, "result": None, "error": "test_failed"})
        self.assertEqual(self.analyst.detail("an_batch")["message_tags"], {})
        self.assertEqual(build_cluster_graph(self.database, "7")["topics"], [])

    def test_retention_and_scoped_clear_remove_corresponding_topics_and_tags(self):
        old = self.saved_at - 30 * 86_400_000 - 1
        what = [self.topic("cold-start", "冷启动", [1])]
        with patch.object(agent, "now_ms", return_value=old):
            self.save("an_old", [self.message("10")], what, created_at=old)
        self.analyst.enqueue("7", "20")
        with patch.object(agent, "now_ms", return_value=self.saved_at):
            self.save("an_recent", [self.message("11")], what)
            self.save("an_other", [self.message("12")], what, chat="8")
        self.assertIsNone(self.analyst.detail("an_old"))
        with closing(sqlite3.connect(self.database)) as db:
            for table in ("analysis_topic", "message_topic_tag"):
                self.assertEqual({row[0] for row in db.execute(f"SELECT analysis_id FROM {table}")}, {"an_recent", "an_other"})
        self.assertEqual(self.analyst.clear("7"), 1)
        self.assertEqual(build_cluster_graph(self.database, "7")["available_dates"], [])
        self.assertEqual(build_cluster_graph(self.database, "8")["stats"]["tagged_messages"], 1)
        self.assertEqual(self.analyst.clear(), 1)
        self.assertEqual(self.analyst.status()["queued"], 1)
        with closing(sqlite3.connect(self.database)) as db:
            for table in ("analysis", "analysis_topic", "message_topic_tag"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)

    def test_graph_merges_day_and_week_topics_and_counts_unique_messages_without_a_provider(self):
        first, own = self.message("11"), self.message("12", "42", "本人", "avatar_me")
        anonymous = self.message("13", None, "访客", None)
        self.save("an_first", [first, own, anonymous], [self.topic("ＰＩＣＯ－新品", "新品讨论", [1, 2]),
                                                        self.topic("", "延迟排查", [2, 3])])
        later = self.message("14", stamp=self.day + timedelta(hours=1))
        partial = {**own, "sender_id": None, "author": "我", "avatar": None}
        self.save("an_second", [partial, later], [self.topic(" pico-新品 ", "新品进展", [1, 2])])
        self.save("an_week", [self.message("15", "42", "本人", None, stamp=self.day - timedelta(days=6)),
                              self.message("16", None, "访客", None, stamp=self.day - timedelta(days=6))],
                  [self.topic("pico-新品", "新品预热", [1]), self.topic("", "延迟排查", [2])])
        self.save("an_before", [self.message("17", stamp=self.day - timedelta(days=7))], [self.topic("other", "上周之前", [1])])
        with patch.dict(agent.PROVIDERS, {kind: lambda *_: self.fail("a graph must not call a provider") for kind in agent.PROVIDERS}):
            day = build_cluster_graph(self.database, "7")
            week = build_cluster_graph(self.database, "7", range_kind="week", date="2026-12-07")
        self.assertEqual(day["available_dates"], ["2026-12-07", "2026-12-01", "2026-11-30"])
        self.assertEqual(day["stats"], {"topic_count": 2, "people_count": 3, "overlap_people_count": 1,
                                       "tagged_messages": 4, "range": "day", "start_date": "2026-12-07", "end_date": "2026-12-07"})
        pico, latency = day["topics"]
        self.assertEqual((pico["topic_key"], pico["title"], pico["message_count"], pico["participant_count"]), ("pico-新品", "新品进展", 3, 2))
        self.assertEqual(pico["source_topic_ids"], ["an_first:1", "an_second:1"])
        self.assertEqual(pico["time_spans"], [{"start_at": first["time"], "end_at": first["time"]},
                                             {"start_at": own["time"], "end_at": later["time"]}])
        self.assertEqual({reply["message_id"] for reply in pico["key_replies"]}, {"11", "12"})
        me = next(person for person in day["people"] if person["sender_id"] == "42")
        self.assertEqual((me["author"], me["avatar"], me["total_messages"], me["overlap"]), ("本人", "avatar_me", 1, True))
        self.assertEqual({(edge["target"], edge["weight"]) for edge in day["edges"] if edge["source"] == me["id"]},
                         {(pico["id"], 1), (latency["id"], 1)})
        self.assertEqual((week["stats"]["start_date"], week["stats"]["tagged_messages"]), ("2026-12-01", 6))
        self.assertEqual([(topic["id"], topic["message_count"]) for topic in week["topics"]], [(pico["id"], 4), (latency["id"], 3)])
        self.assertEqual(sum(person["sender_id"] is None for person in week["people"]), 1)

    def test_graph_keeps_heaviest_batch_title_when_merging_same_topic_key(self):
        major_msgs = [self.message(str(i), str(i % 3 + 1), f"人{i % 3 + 1}") for i in range(1, 11)]
        tail_msgs = [self.message(str(i), "1", "人1", stamp=self.day + timedelta(hours=2, minutes=i)) for i in range(11, 14)]
        self.save("an_major", major_msgs, [self.topic("ai-boundary", "AI 认知边界主讨论", list(range(1, 11)))])
        self.save("an_tail", tail_msgs, [self.topic("ai-boundary", "零星玩梗插曲", [1, 2, 3])])
        day = build_cluster_graph(self.database, "7")
        topic, = day["topics"]
        self.assertEqual((topic["topic_key"], topic["title"], topic["message_count"]),
                         ("ai-boundary", "AI 认知边界主讨论", 13))

    def test_graph_caps_each_day_to_ten_major_topics_and_merges_overflow_into_casual(self):
        msgs_a = [self.message(str(i), str(i % 4 + 1), f"人{i % 4 + 1}") for i in range(1, 31)]
        topics_a = [self.topic(f"k{k}", f"主题{k}", list(range(k * 5 + 1, k * 5 + 6))) for k in range(6)]
        self.save("an_day_a", msgs_a, topics_a)
        msgs_b = [self.message(str(i), str(i % 4 + 1), f"人{i % 4 + 1}", stamp=self.day + timedelta(hours=2)) for i in range(31, 66)]
        topics_b = [self.topic(f"k{k + 6}", f"主题{k + 6}", list(range(k * 5 + 1, k * 5 + 6))) for k in range(7)]
        self.save("an_day_b", msgs_b, topics_b)
        day = build_cluster_graph(self.database, "7")
        major = [t for t in day["topics"] if t["topic_key"] != "日常闲聊"]
        casual = [t for t in day["topics"] if t["topic_key"] == "日常闲聊"]
        self.assertEqual(len(major), 10)
        self.assertEqual(len(casual), 1)
        self.assertEqual(casual[0]["message_count"], 15)
        self.assertEqual(day["stats"]["tagged_messages"], 65)

    def test_a_topic_spanning_midnight_uses_each_messages_local_day(self):
        midnight = self.day.replace(hour=0)
        before = self.message("11", stamp=midnight - timedelta(minutes=1))
        after = self.message("12", stamp=midnight + timedelta(minutes=1))
        self.save("an_midnight", [before, after], [self.topic("overnight", "隔夜讨论", [1, 2])])
        graph = build_cluster_graph(self.database, "7")
        self.assertEqual(graph["available_dates"], ["2026-12-07", "2026-12-06"])
        topic, = graph["topics"]
        self.assertEqual((topic["message_count"], topic["start_at"], topic["end_at"], topic["key_replies"]),
                         (1, after["time"], after["time"], []))
        graph = build_cluster_graph(self.database, "7", range_kind="week")
        self.assertEqual((graph["topics"][0]["message_count"], graph["topics"][0]["start_at"]), (2, before["time"]))

    def test_cli_reads_a_scoped_database_without_a_socket_and_writes_an_offline_graph(self):
        self.save("an_export", [self.message("11")], [self.topic("test", "离线图谱", [1], summary="</script> 原文")])
        output = self.state / "cluster.html"
        command = [sys.executable, "-m", "one_persona.context_gateway.daemon", "--socket", str(self.state / "absent.sock"),
                   "graph", "--chat", "7", "--state-dir", str(self.state), "--range", "week", "--date", "2026-12-07",
                   "--output", str(output), "--json"]
        reply = subprocess.run(command, capture_output=True, text=True, check=True)
        data = json.loads(reply.stdout)
        self.assertEqual((data["stats"]["tagged_messages"], data["topics"][0]["title"]), (1, "离线图谱"))
        html = output.read_text()
        self.assertIn("PersonaClusterGraph.mountOffline", html)
        self.assertIn(r"\u003c/script> 原文", html)
        self.assertNotIn("<script src=", html)
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
