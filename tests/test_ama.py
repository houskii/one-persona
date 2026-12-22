from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Lock, Thread
import time
import unittest
from unittest.mock import Mock, patch

import one_persona.orchestration.agents.ama as ama
from one_persona.orchestration.agents.ama_sessions import Worker
from one_persona.interaction_gateway.server import Dashboard, Handler
from tests.test_dashboard import DashboardTestBase


def rule(**fields):
    return {**ama.RULE_DEFAULTS, **fields}


def harnesses(*available):
    return [
        {"id": name, "name": title, "available": name in available,
         "binary": f"/fixture/{name}", "version": "test",
         "capabilities": list(capabilities), "notes": notes}
        for name, (title, capabilities, notes) in ama.HARNESS_INFO.items()
    ]


class NativeProtocolTest(unittest.TestCase):
    def test_codex_public_commentary_is_distinct_from_final_and_other_turns(self):
        worker = Worker.__new__(Worker)
        worker.first, worker.sid = False, "thread"
        worker.rpc = Mock(return_value=({"turn": {"id": "T"}}, []))
        def item(kind, text, phase=None, turn="T"):
            return {"method": "item/completed", "params": {"threadId": "thread", "turnId": turn,
                    "item": {"type": kind, "phase": phase, "text": text}}}
        worker.read = Mock(side_effect=[
            item("agentMessage", "stale", "commentary", "prior"),
            item("reasoning", "private"), item("commandExecution", "command output"),
            item("agentMessage", "核对文件", "commentary"), item("agentMessage", "完成", "final_answer"),
            {"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "T", "status": "completed"}}}
        ])
        updates = []
        result = worker.turn(rule(harness="codex"), "test", Mock(), lambda *args: updates.append(args))
        self.assertEqual(result, "完成")
        self.assertEqual(updates, [("status", "已接收任务"), ("commentary", "核对文件")])

    def test_agy_splits_steps_and_rejects_wrong_conversation(self):
        worker = Worker.__new__(Worker)
        worker.first, worker.sid = True, None
        worker.send = Mock()
        def step(index, kind, text):
            return {"event": "step_update", "step_update": {"step_index": index, "step_type": kind, "text_delta": text}}
        worker.read = Mock(side_effect=[
            {"event": "init", "conversation_id": "agy-1"}, step(0, "thought", "private"),
            step(1, "agent_response", "检查"), step(1, "agent_response", "文件"),
            step(2, "tool_call", "internal"), step(3, "agent_response", "答复"),
            {"event": "result", "result": {"conversation_id": "agy-1", "status": "SUCCESS", "response": "答复"}}])
        updates = []
        self.assertEqual(worker.turn(rule(), "test", Mock(), lambda *args: updates.append(args)), "答复")
        self.assertEqual(updates, [("status", "已接收任务"), ("commentary", "检查文件"), ("tool", "正在调用工具")])
        worker.read = Mock(return_value={"event": "init", "conversation_id": "other"})
        with self.assertRaisesRegex(ama.AnalysisError, "ama_session_mismatch"):
            worker.turn(rule(), "next", Mock(), Mock())


class ConfigTest(unittest.TestCase):
    def test_defaults_and_string_chat_ids(self):
        config = ama.validate_config({"allowed_chats": [10, "10", "10000000000000000001"],
                                      "rules": [{"chats": [10]}, {"id": "quiet", "reply_suffix": ""}]})
        first, second = config["rules"]
        self.assertEqual((config["enabled"], config["sender_policy"], config["max_per_hour"]), (True, "self_only", 30))
        self.assertEqual((first["harness"], first["trigger"], first["reply_suffix"]), ("agy", "/ama", ama.REPLY_SUFFIX))
        self.assertEqual((config["allowed_chats"], first["chats"], second["reply_suffix"]),
                         (["10", "10000000000000000001"], ["10"], ""))
        config["rules"][0]["chats"].append("99")
        self.assertEqual(ama.validate_config({})["rules"][0]["chats"], [])
        self.assertEqual([(item["trigger"], item["enabled"]) for item in ama.validate_config({})["rules"]],
                         [("/ama", True), ("/codex", False)])

    def test_steps_migrate_legacy_config_and_reject_unordered_or_duplicate_actions(self):
        original = {"execution": "bits_mr_approve", "model": "demo", "system_prompt": "仅限小修",
                    "sandbox": "plan", "effort": "high", "reply_suffix": "!"}
        migrated = ama.validate_rule(original, 3000)
        self.assertEqual(migrated["steps"], [{"type":"mr_approve"}])
        self.assertFalse(migrated["send_progress"])
        self.assertNotIn("execution", migrated)
        for field in original.keys() - {"execution"}:
            self.assertEqual(migrated[field], original[field])
        self.assertEqual(ama.validate_rule({"execution": "agent"}, 3000)["steps"], [{"type":"agent"}])
        for steps in (None, [], ["mr_approve"], ["mr_status", "agent"], ["mr_status", "mr_approve", "mr_approve"],
                      ["mr_status", "mr_approve", "agent_check"], ["mr_status", "shell"], "agent"):
            with self.subTest(steps=steps), self.assertRaisesRegex(ValueError, "invalid_ama_steps"):
                ama.validate_rule({"steps": steps}, 3000)

    def test_rejects_invalid_config_and_keeps_user_editable_affixes(self):
        cases = [
            ({"enabled": "true"}, "enabled"),
            ({"sender_policy": []}, "sender_policy"),
            ({"chat_scope": "selected"}, "chat_scope"),
            ({"allowed_chats": ["x"]}, "allowed_chats"),
            ({"rules": [rule(), rule()]}, "duplicate_rule_id"),
            ({"rules": [{"trigger": "/ama local"}]}, "trigger"),
            ({"rules": [{"harness": [1]}]}, "harness"),
            ({"rules": [{"command": ["sh"]}]}, "rule"),
            ({"rules": [{"agent": "--resume"}]}, "agent"),
            ({"rules": [{"reply_mode": "popup"}]}, "reply_mode"),
            ({"rules": [{"workdir": "relative/dir"}]}, "workdir"),
            ({"rules": [{"context_messages": 101}]}, "context_messages"),
            ({"rules": [{"system_prompt": "\udfff"}]}, "system_prompt"),
            ({"rules": [{"timeout": 0}]}, "timeout"),
            ({"max_reply_chars": 5}, "reply_length"),
        ]
        for patch_data, field in cases:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, f"^invalid_ama_{field}$"):
                ama.validate_config(patch_data)
        formatted = ama.format_reply("你好👋" * 1600, rule(reply_prefix="答复\n"), 3000)
        self.assertTrue(formatted.startswith("答复\n你好👋"))
        self.assertTrue(formatted.endswith(ama.REPLY_SUFFIX))
        self.assertLessEqual(len(formatted.encode()), 4000)
        self.assertEqual(ama.format_reply("answer", rule(reply_prefix="→ ", reply_suffix=""), 6), "→ answ")
        self.assertEqual(ama.format_reply("answer", rule(reply_prefix="", reply_suffix=""), 6), "answer")

    def test_match_rules_by_token_and_keep_multiline_queries(self):
        base = {"direction": "sent", "sender_id": "42", "author": "我"}
        config = ama.validate_config({})
        def match(text, **fields):
            return ama.match_rule(config, "11", {**base, **fields, "text": text}, "42")
        self.assertEqual(match("  /ama\t-今天\n第二行  ")[1], "-今天\n第二行")
        self.assertEqual(match("/ama")[1], "")
        for text in ("聊天 /ama 你好", "/amazing 你好", "/ama，问题", "/codex 问题", "/AMA"):
            self.assertIsNone(match(text))
        self.assertIsNone(match("/ama", direction="received"))
        self.assertIsNone(match("/ama", sender_id="7"))
        self.assertIsNone(match("/ama", card={"label": "合并转发"}))
        self.assertIsNotNone(match("/ama https://example.test", card={"label": "链接"}))

    def test_global_chat_and_sender_filters_intersect_each_rules_scope(self):
        config = ama.validate_config({
            "chat_scope": "allowlist", "allowed_chats": ["11", "12"], "sender_policy": "allowlist",
            "allowed_senders": ["测试用户", "8"], "rules": [rule(chats=["11", "13"]), rule(id="all", chats=[])],
        })
        message = {"direction": "received", "sender_id": "7", "author": "测试用户", "text": "/ama OK"}
        self.assertEqual(ama.match_rule(config, "11", message, "42")[0]["id"], "ama")
        self.assertEqual(ama.match_rule(config, "12", message, "42")[0]["id"], "all")
        self.assertIsNone(ama.match_rule(config, "13", message, "42"))
        by_id = {**message, "sender_id": "8", "author": "其他用户"}
        self.assertIsNotNone(ama.match_rule(config, "11", by_id, "42"))
        self.assertIsNone(ama.match_rule(config, "11", {**message, "author": "测试用户2"}, "42"))
        self.assertIsNone(ama.match_rule(config, "11", {**message, "direction": "sent", "sender_id": "42", "author": "我"}, "42"))
        config.update(chat_scope="denylist", excluded_chats=["12"], sender_policy="anyone")
        self.assertIsNotNone(ama.match_rule(config, "13", message, "42"))
        self.assertIsNone(ama.match_rule(config, "12", message, "42"))
        config["enabled"] = False
        self.assertIsNone(ama.match_rule(config, "11", message, "42"))


class HarnessTest(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)

    def executable(self, relative, script):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(0o700)
        return path

    def test_detects_tools_in_minimal_path_and_supplemental_home_paths(self):
        agy = self.executable(".local/bin/agy", 'printf "agy test\\n"')
        claude = self.executable(".cargo/bin/claude", 'printf "claude test\\n" >&2')
        codex = self.executable("launchd-path/codex", 'printf "codex test\\n"')
        dsh = self.executable("launchd-path/dsh", "exit 1")
        with patch.dict(os.environ, {"PATH": str(codex.parent)}), patch("one_persona.orchestration.agents.ama.Path.home", return_value=self.root):
            detected = {item["id"]: item for item in ama.detect_harnesses()}
        for name, path in (("agy", agy), ("claude", claude), ("codex", codex), ("dsh", dsh)):
            self.assertEqual(detected[name]["binary"], str(path))
        self.assertEqual([detected[name]["available"] for name in ("agy", "codex", "claude", "dsh")],
                         [True, True, True, False])
        self.assertEqual(detected["claude"]["version"], "claude test")
        self.assertNotIn("magpie", detected)

    def test_detects_only_local_binaries(self):
        with patch("one_persona.orchestration.agents.ama.shutil.which", return_value=None):
            detected = ama.detect_harnesses()
        self.assertEqual([(row["id"], row["available"], row["binary"]) for row in detected],
                         [(name, False, None) for name in ("agy", "codex", "claude", "dsh")])

    def test_agy_handles_dash_and_newline_prompt_and_applies_readonly_settings(self):
        selected = rule(agent="my-agent", model="gemini demo", effort="high", timeout=17, system_prompt="")
        argv = ama.build_command(selected, "/direct/agy", self.root, "-first line\nsecond line")
        self.assertEqual(argv[0], "/direct/agy")
        self.assertNotIn("-p=-first line\nsecond line", argv)
        self.assertTrue(all("first line" not in arg for arg in argv))
        self.assertIn("--disable-slash-commands", argv)
        self.assertIn("--sandbox", argv)
        for flag, value in (("--model", "gemini demo"), ("--agent", "my-agent"), ("--effort", "high"),
                            ("--print-timeout", "0s"), ("--input-format", "stream-json"),
                            ("--output-format", "stream-json")):
            self.assertEqual(argv[argv.index(flag) + 1], value)
        self.assertNotIn("--mode", argv)
        self.assertIn("write_file(*)", json.loads(argv[argv.index("--settings") + 1])["permissions"]["deny"])
        auto = ama.build_command({**selected, "sandbox": "auto"}, "agy", self.root, "hello")
        self.assertNotIn("--mode", auto)
        self.assertNotIn("--sandbox", auto)
        self.assertIn("--dangerously-skip-permissions", auto)
        deny = json.loads(auto[auto.index("--settings") + 1])["permissions"]["deny"]
        self.assertIn("command(rm *)", deny)
        self.assertIn("command(mv *)", deny)
        self.assertNotIn("command(*)", deny)

    def test_codex_receives_stdin_and_only_returns_final_answer_file(self):
        binary = self.executable("codex", """
while [ "$1" != "-o" ]; do shift; done
shift
/bin/cat > "$1"
printf "progress, not the response"
""")
        selected = rule(harness="codex", model="codex-model", sandbox="auto", effort="medium")
        argv = ama.build_command(selected, str(binary), self.root, "ignored")
        self.assertEqual(argv[1:5], ["exec", "--skip-git-repo-check", "--ephemeral", "--sandbox"])
        self.assertEqual(argv[5:10], ["danger-full-access", "-m", "codex-model", "-c", 'model_reasoning_effort="medium"'])
        self.assertEqual(argv[-5:], ["-C", str(self.root), "-o", str(self.root / "reply.txt"), "-"])
        self.assertEqual(ama.run_cli(selected, str(binary), self.root, "-hello\nworld"),
                         (selected["system_prompt"] + "\n\n-hello\nworld", "codex-model"))

    def test_auto_mode_blocks_rm_and_mv_via_path_guard_and_supports_custom_workdir(self):
        work = self.root / "project"
        work.mkdir()
        (work / "keep.txt").write_text("safe")
        binary = self.executable("probe-cli", """
rm keep.txt 2>/dev/null && echo "RM_ALLOWED" || echo "RM_BLOCKED:$?"
mv keep.txt gone.txt 2>/dev/null && echo "MV_ALLOWED" || echo "MV_BLOCKED:$?"
pwd
""")
        selected = rule(harness="dsh", sandbox="auto", workdir=str(work), system_prompt="")
        scratch = self.root / "scratch"
        scratch.mkdir()
        out, _ = ama.run_cli(selected, str(binary), ama.resolve_workdir(selected, scratch), "test", scratch_dir=scratch)
        self.assertIn("RM_BLOCKED:126", out)
        self.assertIn("MV_BLOCKED:126", out)
        self.assertTrue((work / "keep.txt").exists())
        self.assertIn(work.resolve().name, out)
        with self.assertRaisesRegex(ama.AnalysisError, "ama_workdir_unavailable"):
            ama.resolve_workdir(rule(workdir=str(self.root / "missing-dir")), scratch)

    def test_claude_and_dsh_receive_stdin(self):
        binary = self.executable("echo-stdin", "exec /bin/cat")
        claude = rule(harness="claude", agent="analysis", model="sonnet", effort="low", system_prompt="-manual")
        args = ama.build_command(claude, str(binary), self.root, "test")
        self.assertEqual(args[args.index("--permission-mode") + 1], "plan")
        self.assertIn("--append-system-prompt=-manual", args)
        self.assertEqual(args[-7:-1], ["--model", "sonnet", "--agent", "analysis", "--effort", "low"])
        claude_auto = ama.build_command({**claude, "sandbox": "auto"}, str(binary), self.root, "test")
        self.assertIn("--dangerously-skip-permissions", claude_auto)
        self.assertIn("Bash(rm:*)", claude_auto)
        self.assertIn("Bash(mv:*)", claude_auto)
        self.assertEqual(ama.run_cli(claude, str(binary), self.root, "-one\ntwo"), ("-one\ntwo", "sonnet"))
        dsh = rule(harness="dsh", system_prompt="")
        self.assertEqual(ama.build_command(dsh, str(binary), self.root, "test"),
                         [str(binary), "--profile", "headless", "--json", "--permission-mode", "read-only", "-"])
        self.assertEqual(ama.run_cli(dsh, str(binary), self.root, "-one\ntwo"), ("-one\ntwo", None))

    def test_cli_idle_timeout_resets_on_progress_and_kills_silent_process(self):
        # 1. Verify no shell=True and prompt passed safely as argument, plus silent timeout kills process group.
        silent = self.executable("silent-agy", "/bin/sleep 5")
        real_popen = subprocess.Popen
        calls = []
        def spy_popen(*args, **kwargs):
            calls.append((args, kwargs))
            return real_popen(*args, **kwargs)
        with patch("one_persona.orchestration.agents.ama.subprocess.Popen", side_effect=spy_popen):
            with self.assertRaisesRegex(ama.AnalysisError, "ama_timeout"):
                ama.run_cli(rule(timeout=1), str(silent), self.root, "$(echo data)")
        self.assertTrue(calls[0][1]["start_new_session"])
        self.assertNotIn("shell", calls[0][1])
        self.assertTrue(all("$(echo data)" not in arg for arg in calls[0][0][0]))

        # 2. Verify agy receives NDJSON prompt on stdin (not argv) and streaming progress resets idle timeout.
        stdin_capture = self.root / "stdin.jsonl"
        chatty = self.executable("stream-agy", f"""
/bin/cat > {stdin_capture}
echo '{{"event":"init"}}'
/bin/sleep 0.8
echo '{{"event":"step_update","step_update":{{"step_type":"tool_call"}}}}'
/bin/sleep 0.8
echo '{{"event":"step_update","step_update":{{"step_type":"agent_response","text_delta":"部分"}}}}'
/bin/sleep 0.8
echo '{{"event":"result","result":{{"status":"SUCCESS","response":"最终答复"}}}}'
""")
        out, _ = ama.run_cli(rule(timeout=2, system_prompt="sys"), str(chatty), self.root, "测试进度续期")
        self.assertEqual(out, "最终答复")
        sent = json.loads(stdin_capture.read_text(encoding="utf-8"))
        self.assertEqual(sent, {"event": "user", "message": {"content": "sys\n\n测试进度续期"}})

    def test_parse_agy_stream_handles_deltas_errors_and_plain_fallback(self):
        deltas = '\n'.join([
            json.dumps({"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": "甲"}}),
            json.dumps({"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": "乙"}}),
        ])
        self.assertEqual(ama.parse_agy_stream(deltas), "甲乙")
        self.assertEqual(ama.parse_agy_stream("plain output"), "plain output")
        err = json.dumps({"event": "result", "result": {"status": "ERROR", "error": "quota exceeded"}})
        with self.assertRaisesRegex(ama.AnalysisError, "ama_agy_failed"):
            ama.parse_agy_stream(err)

class AmaFixture(DashboardTestBase):
    def setUp(self):
        super().setUp()
        self.ama = self.dashboard.hub.ama
        self.dashboard.remember_previews([{"id": "11", "name": "置顶测试群", "type": "group"}])
        self.react = self.use_patch(self.dashboard, "react")
        self.send = self.use_patch(self.dashboard, "send", return_value={"status": "read_back_verified", "message_id": "900"})
        self.cli = self.use_patch(ama, "run_cli", return_value=("模型答复", "实际模型"))
        self.detect = self.use_patch(self.ama, "harnesses", return_value=harnesses("agy", "codex"))

    def use_patch(self, owner, attr, **kwargs):
        editing = patch.object(owner, attr, **kwargs)
        result = editing.start()
        self.addCleanup(editing.stop)
        return result

    def tearDown(self):
        self.ama.executor.shutdown(wait=True)
        super().tearDown()

    def receipt(self, identifier, *, text="/ama 你好", sender="42", thread=None, parent=None, root=None,
                kind="message.created", stamp=None, received=None):
        stamp = ama.now_ms() if stamp is None else stamp
        self.dashboard.record({
            "type": kind, "chat_id": "11", "event_id": f"{kind}/11/{identifier}", "message_id": identifier,
            "thread_id": thread,
            "message": {"type": 4, "content": {"text": text}, "sender_id": sender, "created_at": stamp,
                        "parent_id": parent, "root_id": root},
        }, received if received is not None else ama.now_ms(), time.perf_counter())
        self.dashboard.hub.process_receipts()

    def finished(self, identifier):
        events = self.dashboard.events
        after = 0
        until = time.monotonic() + 4
        while time.monotonic() < until:
            for row in self.ama.recent(200):
                if row["trigger_message_id"] == identifier and row["status"] != "running":
                    return row
            for seq, _, _ in events.wait(after, 0.05):
                after = seq
        self.fail(f"AMA {identifier} did not finish")


class ScenarioReplyTest(AmaFixture):
    def configure(self, *rules, **extra):
        return self.ama.update_config({"auto_enabled":True, "auto_rules":[
            {"id":str(i), "scope":"all", "scene":"private", "mode":"fixed", "enabled":True,
             "fixed_text":"收到", "cooldown":0, "reply_delay":0, **r} for i,r in enumerate(rules)], **extra})

    def push(self, mid, chat, sender="7", **fields):
        self.dashboard.hub.handle_pushed_ama({
            "type":"message.pushed", "chat_id":chat, "message_id":mid,
            "message":{"sender_id":sender, "type":4, "created_at":ama.now_ms(), "content":"你好", **fields}
        }, ama.now_ms())

    def test_person_specific_overrides_all_and_excluded_people_do_not_trigger(self):
        self.dashboard.remember_previews([{"id":"12","name":"联系人","type":"p2p"}])
        fallback = {"scope":"exclude","senders":["8"], "fixed_text":"默认"}
        own = {"scope":"include","senders":["7"], "fixed_text":"单独回复"}
        self.configure(fallback, own, enabled=False)
        self.push("21","12")
        self.assertEqual(self.finished("21")["reply_text"],"单独回复")
        self.push("21","12")
        self.push("22","12","8")
        self.push("23","12","42")
        self.push("24","12","1")
        self.push("25","12","9",content="/mr 测试")
        self.push("26","12","9",is_recalled=True)
        self.push("27","12","9",is_edited=True)
        self.push("28","12","9",created_at=ama.now_ms()-500000)
        self.assertEqual(len(self.ama.recent()),1)
        self.push("29","12","9")
        self.assertEqual(self.finished("29")["reply_text"],"默认")
        self.configure({"scope":"all"}, own)
        self.push("30","12","8")
        self.assertEqual(self.finished("30")["reply_text"],"收到")
        self.cli.assert_not_called()
        self.react.assert_not_called()
        self.assertEqual(self.send.call_count,3)

    def test_explicit_mention_in_pinned_group_or_unpinned_topic_and_no_at_all(self):
        self.configure({"scene":"mention", "scope":"include", "chats":["11","13"], "reply_mode":"chat"})
        self.dashboard.remember_previews([{"id":"12","type":"group"},{"id":"13","type":"topic_group"},
                                          {"id":"14","type":"p2p","bot":True}])
        self.push("21","12",mentions_direct=True)
        self.push("22","13",mentions_me=True,mentions_direct=False)
        self.push("23","13",content={"richText":{"innerText":"@所有人 你好",
                  "elements":{"1":{"property":{"at":{"userId":"all"}}}}}})
        self.push("24","13",content="@我")
        self.push("25","14",mentions_direct=True)
        self.assertFalse(self.ama.recent())
        self.push("26","13",mentions_direct=True)
        self.assertEqual(self.finished("26")["reply_mode"],"reply")
        stamp = ama.now_ms()
        self.dashboard.record({"type":"message.created","event_id":"message.created/11/27","chat_id":"11",
            "message_id":"27","message":{"type":4,"sender_id":"7","created_at":stamp,
            "mentions_me":True,"mentions_direct":True,"content":"有空吗"}},stamp,time.perf_counter())
        self.dashboard.hub.process_receipts()
        self.assertEqual(self.finished("27")["reply_mode"],"chat")
        self.configure({"scene":"mention","scope":"all"})
        self.push("28","12",mentions_direct=True)
        self.assertEqual(self.finished("28")["status"],"done")
        self.assertEqual(self.send.call_count,3)

    def test_ai_handles_skip_reply_and_invalid_silently_in_separate_session(self):
        self.dashboard.remember_previews([{"id":"11","type":"p2p"}])
        self.configure({"mode":"smart","context_messages":0,"model":"demo","effort":"high"})
        self.cli.side_effect = [('{"reply":null}',"demo"),('{"reply":"可以"}',"demo"),
                                ('{"reply":"A","reply":"B"}',"demo"),("没有结构","demo")]
        for i in range(21,25):
            self.receipt(str(i),text="--continue=someone 你好",sender="7")
            row = self.finished(str(i))
            if i==21:
                self.assertEqual(row["reply_mode"],"none")
                self.send.assert_not_called()
            elif i==22:
                self.assertEqual(row["reply_text"],"可以"+ama.REPLY_SUFFIX)
            else:
                self.assertEqual(row["status"],"error")
        self.assertEqual(self.cli.call_count,4)
        active = self.cli.call_args.args[0]
        self.assertEqual((active["sandbox"],active["model"],active["effort"]),("read-only","demo","high"))
        self.assertNotEqual(self.cli.call_args.kwargs["session"][1],ama.session_key("11",active))
        self.react.assert_not_called()
        self.send.assert_called_once()

    def test_cooldown_and_hourly_limits_are_independent_from_commands(self):
        self.dashboard.remember_previews([{"id":"11","type":"p2p"}])
        self.configure({"cooldown":60},auto_max_per_hour=2,max_per_hour=1)
        for i,sender in enumerate(("7","7","8","9"),21):
            self.receipt(str(i),text="你好",sender=sender)
        self.finished("23")
        self.receipt("25")
        self.finished("25")
        self.assertEqual({r["trigger_message_id"] for r in self.ama.recent()},{"21","23","25"})

    def test_skipped_notification_does_not_silence_the_next_question(self):
        self.dashboard.remember_previews([{"id":"11","type":"p2p"}])
        self.configure({"mode":"smart","context_messages":0,"cooldown":60})
        self.cli.side_effect = [('{"reply":null}', None), ('{"reply":"三点"}', None)]
        self.receipt("21",sender="7",text="通知")
        self.assertEqual(self.finished("21")["reply_mode"], "none")
        self.receipt("22",sender="7",text="几点开会？")
        self.assertEqual(self.finished("22")["reply_mode"], "reply")
        self.send.assert_called_once()

    def test_smart_reply_does_not_send_after_disabling(self):
        self.dashboard.remember_previews([{"id":"11","type":"p2p"}])
        self.configure({"mode":"smart","context_messages":0})
        def run(*a, **kw):
            self.ama.update_config({"auto_enabled":False})
            return '{"reply":"过时"}', "demo"
        self.cli.side_effect = run
        self.receipt("21",sender="7",text="你好")
        self.assertEqual(self.finished("21")["error"],"ama_auto_cancelled")
        self.send.assert_not_called()

    def test_auto_reply_defaults_to_5min_delay_and_cancels_when_user_replies_manually(self):
        # Default reply_delay is 300 seconds (5 minutes)
        cfg = self.ama.update_config({"auto_enabled": True, "auto_rules": [
            {"id": "d1", "scope": "all", "scene": "private", "mode": "fixed", "enabled": True, "fixed_text": "收到"}
        ]})
        self.assertEqual(cfg["auto_rules"][0]["reply_delay"], 300)

        # 1. Human sends a message during the wait window -> cancels pending timer, never sends auto-reply
        self.dashboard.remember_previews([{"id": "11", "type": "p2p"}])
        self.configure({"mode": "fixed", "fixed_text": "自动回复", "reply_delay": 1})
        stamp = ama.now_ms()
        self.receipt("21", sender="7", text="在吗", stamp=stamp)
        self.assertEqual(self.ama.recent(), [])
        self.receipt("22", sender="42", text="在的，刚看到", stamp=stamp + 100)
        time.sleep(1.25)
        self.assertEqual(self.ama.recent(), [])
        self.send.assert_not_called()

        # 2. No human reply during wait window -> fires after reply_delay and sends
        self.receipt("23", sender="7", text="另一个问题", stamp=ama.now_ms())
        self.assertEqual(self.finished("23")["reply_text"], "自动回复")
        self.assertEqual(self.send.call_count, 1)

        # 3. Human replies while Codex is already generating -> aborts before sending
        self.configure({"mode": "smart", "context_messages": 0, "reply_delay": 0})
        t_start = ama.now_ms()
        def slow_codex(*a, **kw):
            self.receipt("25", sender="42", text="我自己回啦", stamp=t_start + 50)
            return '{"reply":"助理抢答"}', "demo"
        self.cli.side_effect = slow_codex
        self.receipt("24", sender="7", text="口径怎么说", stamp=t_start)
        row = self.finished("24")
        self.assertEqual(row["status"], "done")
        self.assertEqual(row["reply_mode"], "none")
        self.assertIn("已自主回复", row["reply_text"])
        self.assertEqual(self.send.call_count, 1)

    def test_run_detail_returns_prompt_context_thinking_tool_calls_and_raw_output(self):
        self.dashboard.remember_previews([{"id": "11", "name": "周全", "type": "p2p"}])
        self.configure({"mode": "smart", "context_messages": 0, "reply_delay": 0})
        def fake_cli(*args, **kwargs):
            trace = kwargs.get("trace")
            if isinstance(trace, dict):
                trace["thinking"].append("先判断对方是否提问")
                trace["tool_calls"].append({"type": "commandExecution", "name": "Shell 命令", "input": "echo hi", "output": "hi", "status": "completed"})
            return '{"reply":"好的"}', "demo"
        self.cli.side_effect = fake_cli
        self.receipt("29", sender="7", text="口径怎么说")
        self.finished("29")
        detail = self.ama.run_detail("29")
        self.assertEqual(detail["chat_name"], "周全")
        self.assertIsInstance(detail["trace"], dict)
        self.assertIn("口径怎么说", detail["trace"]["user_prompt"])
        self.assertIn("先判断是否需要回复", detail["trace"]["system_prompt"])
        self.assertEqual(detail["trace"]["thinking"], ["先判断对方是否提问"])
        self.assertEqual(len(detail["trace"]["tool_calls"]), 1)
        self.assertEqual(detail["trace"]["raw_output"], '{"reply":"好的"}')

    def test_fixed_reaction_and_command_precedence(self):
        self.dashboard.remember_previews([{"id":"11","type":"p2p"}])
        self.configure({"response":"react"},sender_policy="anyone",react_on_start=False)
        self.react.return_value={"status":"read_back_verified"}
        self.receipt("21",sender="7",text="你好")
        self.assertEqual(self.finished("21")["reply_mode"],"react")
        self.react.assert_called_once_with({"chat":"11","message":"21","type":"OK","remove":False})
        self.receipt("22",sender="7",text="/ama 问题")
        self.assertEqual(self.finished("22")["trigger"],"/ama")
        self.send.assert_called_once()

    def test_ambiguous_rules_invalid_and_old_magpie_rule_is_disabled(self):
        for rules in (({},{}),({"scope":"include"},),({"scope":"exclude"},),
                      ({"scope":"include","senders":["7"]},{"scope":"include","senders":["7"]}),
                      ({"sandbox":"auto"},),({"steps":[{"type":"cli","command":"date"}]},)):
            with self.subTest(rules=rules), self.assertRaises(ValueError):
                self.configure(*rules)
        saved = json.dumps({"rules":[rule(harness="magpie")]})
        self.ama.config_path.write_text(saved)
        selected = self.ama.config()["rules"][0]
        self.assertFalse(selected["enabled"])
        self.assertNotEqual(selected["harness"],"magpie")
        self.assertEqual(self.ama.config_path.read_text(),saved)

    def test_simulation_smart_does_not_send_or_persist(self):
        self.cli.return_value=('{"reply":null}',"demo")
        result = self.ama.test_run({"auto_rule":{"mode":"smart"},"query":"这是通知"})
        self.assertEqual(result["response"],"none")
        self.assertNotIn("session",self.cli.call_args.kwargs)
        self.send.assert_not_called()
        self.react.assert_not_called()
        self.assertFalse(self.ama.recent())


class WorkflowTest(AmaFixture):
    def configure(self, steps, **kwargs):
        self.ama.update_config({"rules": [rule(steps=steps, reply_suffix="", **kwargs)]})

    def test_two_real_programs_pass_json_and_raw_values_as_single_arguments(self):
        self.configure([{"type":"cli", "command":"printf '%s' {query}"},
                        {"type":"cli", "command":"printf '%s' {step1.data.0.title}"},
                        {"type":"text", "prompt":"{prev} · {step1.id}"}])
        payload = {"id": 12, "data": [{"title":"A B {query} '; $HOME"}]}
        self.receipt("21", text="/ama " + json.dumps(payload))
        self.assertEqual(self.finished("21")["reply_text"], "A B {query} '; $HOME · 12")
        self.cli.assert_not_called()
        self.react.assert_not_called()
        self.send.assert_called_once()
        self.receipt("21", text="/ama replay")
        self.send.assert_called_once()

    def test_stdin_chain_and_trigger_override_are_independent(self):
        self.configure([{"type":"cli", "command":"printf '%s' {query}"},
                        {"type":"cli", "command":"tr a-z A-Z", "stdin":"{prev}", "response":"none"}])
        self.receipt("21", text="/ama --reply=full hello world")
        self.assertEqual(self.finished("21")["reply_text"], "HELLO WORLD")
        self.receipt("22", text="/ama example")
        row = self.finished("22")
        self.assertEqual((row["reply_text"], row["reply_mode"]), ("EXAMPLE", "none"))
        self.send.assert_called_once()

    def test_model_routes_only_configured_steps_and_sets_delivery(self):
        self.configure([{"type":"cli", "command":"lookup {query}"},
                        {"type":"decide", "routes":"merge approve skip", "prompt":"按意图选操作"},
                        {"type":"cli", "command":"merge {step1.id}", "when":"merge", "response":"brief"},
                        {"type":"cli", "command":"approve {step1.id}", "when":"approve", "response":"react"},
                        {"type":"text", "prompt":"停止", "when":"skip", "response":"none"}])
        self.react.return_value = {"status":"read_back_verified"}
        self.cli.side_effect = [(json.dumps({"route":route,"reason":"已核对"}),None)
                                for route in ("merge","approve","skip","other")]
        with patch("one_persona.orchestration.agents.ama_flow.run_command", side_effect=['{"id":2}', "成功\n详情",
                   '{"id":3}', "完成", '{"id":4}', '{"id":5}']) as cli:
            for i in range(21,25):
                self.receipt(str(i), text="/ama run")
                result = self.finished(str(i))
                if i == 21:
                    self.assertEqual(result["reply_text"], "成功")
                    self.assertIn('{"id":2}', self.cli.call_args.args[3])
                if i == 22:
                    self.assertEqual(result["reply_mode"], "react")
                if i == 23:
                    self.assertEqual(result["reply_mode"], "none")
                    self.assertEqual(self.send.call_count, 1)
                if i == 24:
                    self.assertEqual(result["status"], "error")
            self.assertEqual([c.args[0] for c in cli.call_args_list],
                             [["lookup","run"],["merge","2"],["lookup","run"],["approve","3"],
                              ["lookup","run"],["lookup","run"]])
        self.react.assert_called_once_with({"chat":"11","message":"22","type":"OK","remove":False})

    def test_reply_overrides_are_temporary_and_silent_suppresses_progress(self):
        self.configure([{"type":"agent"}])
        self.cli.return_value = ("结果\n详情", "demo")
        self.react.return_value = {"status":"read_back_verified"}
        for i, style in enumerate(("none", "react:Like", "brief", "full"), 21):
            self.receipt(str(i), text="/ama --reply=" + style + " 问题")
            self.assertEqual(self.finished(str(i))["status"], "done")
            self.assertNotIn("--reply=", self.cli.call_args.args[3])
            if i == 21:
                self.send.assert_not_called()
                self.react.assert_not_called()
            if i == 22:
                self.send.assert_not_called()
                self.react.assert_called_once_with({"chat":"11","message":"22","type":"Like","remove":False})
        self.assertEqual([c.args[0]["text"] for c in self.send.call_args_list], ["结果", "结果\n详情"])
        self.assertEqual(self.ama.config()["rules"][0]["response"], "full")

    def test_preview_only_uses_examples_and_does_not_submit(self):
        example = rule(steps=[{"type":"cli","command":"first {number}", "sample":'{"id":123}'},
                              {"type":"cli","command":"second --id {prev.id}", "sample":"已模拟"}])
        with patch("one_persona.orchestration.agents.ama_flow.run_command") as cli:
            preview = self.ama.test_run({"rule":example, "query":"--reply=none 21"})
            self.assertEqual(preview["command_preview"], "first 21 → second --id 123")
            self.assertIsNone(preview["reply"])
            self.assertEqual(preview["raw_output"], "已模拟")
            cli.assert_not_called()
        self.send.assert_not_called()
        self.react.assert_not_called()
        self.assertFalse(self.ama.recent())

    def test_failure_stops_next_command_without_leaking_stderr_or_repeating(self):
        self.configure([{"type":"cli","command":"false"}, {"type":"cli","command":"next"}],
                       error_response="none")
        with patch("one_persona.orchestration.agents.ama_flow.run_command", wraps=ama.ama_flow.run_command) as cli:
            self.receipt("21")
            run = self.finished("21")
            self.assertEqual(run["status"], "error")
            self.assertIn("退出码", run["error"])
            cli.assert_called_once()
        self.send.assert_not_called()

    def test_local_programs_are_self_only_and_no_option_injection(self):
        self.configure([{"type":"cli", "command":"tool {query}"}])
        self.ama.update_config({"sender_policy":"anyone"})
        with patch("one_persona.orchestration.agents.ama_flow.run_command") as cli:
            self.receipt("21", sender="7")
            self.assertEqual(self.ama.recent(), [])
            self.receipt("22", text="/ama --yes")
            self.assertEqual(self.finished("22")["status"], "error")
            cli.assert_not_called()
        for steps in ([{"type":"cli","command":"{query} run"}], [{"type":"text","prompt":"{step1}"}],
                      [{"type":"cli","command":"tool","when":"unknown"}], [{"type":"decide","routes":"foo foo"}],
                      [{"type":"cli","command":"app 'open"}], [{"type":"cli","command":"app","shell":"true"}]):
            with self.subTest(steps=steps), self.assertRaises(ValueError):
                ama.validate_rule({"steps":steps}, 3000)

    def test_custom_cli_reads_direct_quote_in_one_argument_and_does_not_require_bits(self):
        original = self.dashboard.read
        def read(req):
            if req["method"] == "message" and req["id"] == "19":
                return {"id":"19","chat_id":"11","message":{"type":4,"content":"hello world","sender_id":"7"}}
            return original(req)
        self.configure([{"type":"cli","command":"printf '%s' {quote}"}])
        with patch.object(self.dashboard, "read", side_effect=read), patch("one_persona.orchestration.agents.ama_mr.invoke") as bits:
            self.receipt("21", text="/ama", parent="19", root="18")
            self.assertEqual(self.finished("21")["reply_text"], "hello world")
            bits.assert_not_called()

    def test_reaction_timeout_does_not_resubmit_cli(self):
        self.configure([{"type":"cli","command":"dummy"}], response="react", error_response="none")
        self.react.return_value = {"status":"timeout"}
        with patch("one_persona.orchestration.agents.ama_flow.run_command", return_value="已执行") as cli:
            self.receipt("21")
            self.assertEqual(self.finished("21")["status"], "error")
            cli.assert_called_once()
        self.react.assert_called_once()
        self.send.assert_not_called()


class AutoReplyTest(AmaFixture):
    def test_mr_action_uses_only_direct_quote_and_sends_one_verified_result(self):
        self.ama.update_config({"rules": [{"trigger": "/mr", "execution": "bits_mr_approve"}]})
        link = "https://devops.example.com/devops/10001/code/detail/20002?devops_space_type=client"
        original = self.dashboard.read
        def read(req):
            if req["method"] == "message" and req["id"] == "19":
                return {"id": "19", "chat_id": "11", "message": {"type": 4, "content": link, "sender_id": "7"}}
            return original(req)
        identity = {"data": {"username": "tester"}}
        pending = {"mr_id": 20002, "reviewers_info": []}
        done = {"mr_id": 20002, "reviewers_info": [{"username":"tester","approved":"approved","review_role":"RD"}]}
        with patch.object(self.dashboard, "read", side_effect=read), patch("one_persona.orchestration.agents.ama_mr.invoke",
                side_effect=[identity, pending, {}, done, identity, done]) as cli:
            self.receipt("21", text="/mr", parent="19", root="18")
            self.assertEqual(self.finished("21")["reply_text"], "MR 20002 已点赞。")
            self.assertEqual(self.send.call_count, 1)
            self.receipt("21", text="/mr", parent="19")
            self.receipt("22", text="/mr " + link)
            self.assertIn("无需重复操作", self.finished("22")["reply_text"])
            writes = [call.args[2:] for call in cli.call_args_list if "approve" in call.args]
            self.assertEqual(writes, [(ama.ama_mr.mr_subcmd(), "mr", "approve", "--mr-id", "20002")])
        self.cli.assert_not_called()
        self.react.assert_not_called()
        self.assertEqual(self.ama.history()["runs"][0]["harness"], "mr-cli")

    def test_mr_action_rejects_ambiguous_targets_other_senders_and_is_readonly_in_preview(self):
        self.ama.update_config({"sender_policy": "anyone", "rules": [{"trigger": "/mr", "execution": "bits_mr_approve"}]})
        link = "https://devops.example.com/devops/123/code/detail/456"
        self.assertEqual(ama.ama_mr.target("https://devops.example.com/bytebus/devops/code/detail/8736859"), "8736859")
        self.assertEqual(ama.ama_mr.target("https://devops.example.com/devops/code/detail/8736859"), "8736859")
        with patch("one_persona.orchestration.agents.ama_mr.invoke") as cli:
            for bad in ("", link+" "+link, link+" --yes", "不要点赞 "+link, link.replace("https://","https://fake.")):
                with self.assertRaises(ama.AnalysisError):
                    ama.ama_mr.target(bad)
            self.receipt("21", text="/mr " + link, sender="7")
            self.assertEqual(self.ama.recent(), [])
            self.receipt("22", text="/mr")
            self.assertEqual(self.finished("22")["status"], "error")
            cli.assert_not_called()
            cli.side_effect = [{"data":{"username":"tester"}}, {"mr_id":456, "reviewers_info":[]}]
            result = self.ama.test_run({"rule_id":"ama", "query":link})
            self.assertIn("试跑未提交", result["reply"])
            self.assertFalse(any("approve" in call.args for call in cli.call_args_list))
        self.cli.assert_not_called()

    def test_mr_never_retries_ambiguous_writes_or_reports_someone_elses_approval(self):
        status = {"mr_id":456, "reviewers_info":[{"username":"another", "review_role":"RD","approved":"approved"}]}
        with patch("one_persona.orchestration.agents.ama_mr.invoke", side_effect=[{"data":{"username":"tester"}},status,
                   ama.ama_mr.ReviewError("超时"),status,status,status]) as cli, patch("one_persona.orchestration.agents.ama_mr.time.sleep"):
            with self.assertRaisesRegex(ama.ama_mr.ReviewError, "超时"):
                review = ama.ama_mr.Review("456", "", 30)
                self.assertFalse(review.approved())
                review.approve_and_verify()
            self.assertEqual(sum("approve" in c.args for c in cli.call_args_list), 1)

    def test_mr_conditional_steps_keep_model_and_run_once_with_one_final_reply(self):
        selected = rule(trigger="/custom", harness="codex", model="demo", effort="high", sandbox="plan",
                        steps=list(ama.ama_mr.STEPS), send_progress=False, reply_prefix="[", reply_suffix="]",
                        system_prompt="只接受小修")
        self.ama.update_config({"rules": [selected]})
        identity = {"data": {"username": "tester"}}
        status = {"mr_id": 456, "reviewers_info": []}
        done = {"mr_id": 456, "reviewers_info": [{"username":"tester","approved":"approved","review_role":"RD"}]}
        sessions = []
        def run(*args, session, **kwargs):
            sessions.append(session[2])
            session[3]("native-mr")
            session[4]("commentary", "检查中")
            return ('{"allow":true,"reason":"小修"}' if len(sessions) == 1 else "仅修复一处。", "demo")
        self.cli.side_effect = run
        with patch("one_persona.orchestration.agents.ama_mr.invoke", side_effect=[identity, status, identity, status, {}, done]) as cli:
            self.receipt("21", text="/custom https://devops.example.com/devops/123/code/detail/456")
            row = self.finished("21")
            self.assertEqual(row["reply_text"], "[MR 456 已点赞。\n仅修复一处。]")
            self.assertEqual((row["model"],row["harness"]), ("demo","codex"))
            self.assertEqual(sum("approve" in c.args for c in cli.call_args_list), 1)
        self.assertEqual(sessions, [None, "native-mr"])
        self.assertEqual(self.cli.call_count, 2)
        for call in self.cli.call_args_list:
            active = call.args[0]
            self.assertIn("只接受小修", active["system_prompt"])
            for field in ("model", "harness", "effort", "sandbox"):
                self.assertEqual(active[field], selected[field])
            self.assertIn("session", call.kwargs)
        self.assertIn("已点赞", self.cli.call_args.args[3])
        self.assertEqual(self.ama.config()["rules"], [ama.validate_rule(selected, 3000)])
        self.send.assert_called_once()
        self.react.assert_not_called()

    def test_mr_guard_rejects_invalid_decisions_errors_identity_change_and_stale_status(self):
        self.ama.update_config({"rules":[rule(steps=["mr_status", "agent_check", "mr_approve"],
                                             reply_suffix="", send_progress=False)]})
        identity = {"data": {"username": "tester"}}
        status = {"mr_id": 456, "reviewers_info": []}
        done = {"mr_id": 456, "reviewers_info": [{"username":"tester","approved":"approved","review_role":"RD"}]}
        allowed = ('{"allow":true,"reason":"通过"}', None)
        for i, (answer, extra, expected) in enumerate([
            (('{"allow":false,"reason":"缺少依据"}',None), [], "缺少依据"),
            (('{"allow":"true","reason":"ok"}',None), [], "明确判断"),
            (('{"allow":false,"allow":true,"reason":"ok"}',None), [], "明确判断"),
            (('{"allow":true,"reason":"ok","id":123}',None), [], "明确判断"),
            (("yes",None), [], "明确判断"),
            (ama.AnalysisError("ama_timeout"), [], "判断失败"),
            (allowed, [{"data":{"username":"other"}}], "账号发生变化"),
            (allowed, [identity, done], "无需重复操作"),
        ], 21):
            self.cli.side_effect = [answer]
            with self.subTest(answer=answer), patch("one_persona.orchestration.agents.ama_mr.invoke", side_effect=[identity, status, *extra]) as cli:
                self.receipt(str(i), text="/ama https://devops.example.com/devops/123/code/detail/456")
                self.assertIn(expected, self.finished(str(i))["reply_text"])
                self.assertFalse(any("approve" in c.args for c in cli.call_args_list))

    def test_mr_preview_and_status_only_never_submit(self):
        link = "https://devops.example.com/devops/123/code/detail/456"
        status = [{"data":{"username":"tester"}}, {"mr_id":456, "reviewers_info":[]}]
        selected = rule(steps=["mr_status", "agent_check", "mr_approve"], sandbox="auto")
        self.cli.return_value = ('{"allow":true,"reason":"通过"}', None)
        with patch("one_persona.orchestration.agents.ama_mr.invoke", side_effect=status * 2) as cli:
            result = self.ama.test_run({"rule": selected, "query":link})
            self.assertIn("试跑未提交", result["reply"])
            self.assertEqual(self.cli.call_args.args[0]["sandbox"], "read-only")
            self.assertNotIn("session", self.cli.call_args.kwargs)
            self.send.assert_not_called()
            self.ama.update_config({"rules":[rule(steps=["mr_status"],reply_suffix="!")]})
            self.receipt("21", text="/ama " + link)
            self.assertEqual(self.finished("21")["reply_text"], "MR 456 暂未查到你的点赞。!")
            self.cli.assert_called_once()
            self.assertFalse(any("approve" in c.args for c in cli.call_args_list))

    def test_mr_note_failure_keeps_verified_result(self):
        done = {"mr_id":456, "reviewers_info":[{"username":"tester","approved":"approved","review_role":"RD"}]}
        self.ama.update_config({"rules":[rule(steps=["mr_status", "mr_approve", "agent_note"],
                                             reply_suffix="", send_progress=False)]})
        self.cli.side_effect = ama.AnalysisError("ama_timeout")
        with patch("one_persona.orchestration.agents.ama_mr.invoke", side_effect=[{"data":{"username":"tester"}}, {"mr_id":456,"reviewers_info":[]},
                                                {}, done]) as cli:
            self.receipt("21", text="/ama https://devops.example.com/devops/123/code/detail/456")
            self.assertEqual(self.finished("21")["reply_text"], "MR 456 已点赞。")
            self.assertEqual(sum("approve" in c.args for c in cli.call_args_list), 1)
            self.send.assert_called_once()

    def test_silent_agent_keeps_steps_in_history(self):
        self.ama.update_config({"rules":[rule(send_progress=False)]})
        def run(*args, session, **kwargs):
            session[-1]("commentary", "先核对任务")
            return "执行结论", None
        self.cli.side_effect = run
        self.receipt("21")
        self.assertEqual(self.finished("21")["status"], "done")
        self.send.assert_called_once()
        self.react.assert_not_called()
        self.assertEqual(self.ama.history()["runs"][0]["steps"][0]["text"], "先核对任务")

    def test_self_sent_create_reacts_replies_and_skips_analyst(self):
        self.receipt("21", thread="30")
        row = self.finished("21")
        self.assertEqual(self.react.call_args_list, [
            unittest.mock.call({"chat": "11", "message": "21", "type": "OnIt", "remove": False}),
            unittest.mock.call({"chat": "11", "message": "21", "type": "OnIt", "remove": True}),
        ])
        prompt = self.cli.call_args.args[3]
        self.assertIn("chat_id=11", prompt)
        self.assertIn("置顶测试群", prompt)
        self.assertIn("thread_id=30", prompt)
        self.send.assert_called_once_with({"chat": "11", "text": "模型答复" + ama.REPLY_SUFFIX,
                                           "to": "21", "thread": "30", "request_id": "ama-21",
                                           "format": "markdown"})
        self.assertEqual((row["sender_id"], row["direction"], row["model"], row["reply_message_id"], row["status"]),
                         ("42", "sent", "实际模型", "900", "done"))
        self.assertIn("--input-format stream-json", row["command_preview"])
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})
        stream = self.dashboard.events
        seq, statuses = 0, []
        end = time.monotonic() + 2
        while "done" not in statuses and time.monotonic() < end:
            for seq, kind, data in stream.wait(seq, 0.1):
                if kind == "ama":
                    statuses.append(json.loads(data)["status"])
        self.assertEqual(statuses, ["running", "done"])

    def test_progress_is_sent_in_the_trigger_topic_and_final_reply_stays_on_main_reply(self):
        self.ama.update_config({"rules": [rule(send_progress=True, reply_mode="chat")]})
        def run(*args, session, **kwargs):
            session[-1]("commentary", "先检查任务")
            return "最终结果", "实际模型"
        self.cli.side_effect = run
        self.send.side_effect = [
            {"status": "read_back_verified", "message_id": "701", "thread_id": "555"},
            {"status": "read_back_verified", "message_id": "702"},
        ]
        self.receipt("21")
        self.assertEqual(self.finished("21")["status"], "done")
        # Progress must always go into the trigger's topic (never as a plain group chat message),
        # while the final result uses the rule's normal reply placement.
        self.assertEqual(self.send.call_args_list, [
            unittest.mock.call({"chat": "11", "text": "先检查任务" + ama.REPLY_SUFFIX,
                                "to": "21", "thread": None, "reply_in_thread": True,
                                "request_id": "ama-step-21-1"}),
            unittest.mock.call({"chat": "11", "text": "最终结果" + ama.REPLY_SUFFIX,
                                "to": None, "thread": None, "request_id": "ama-21",
                                "format": "markdown"}),
        ])
        with closing(sqlite3.connect(self.ama.database)) as db:
            self.assertEqual(db.execute("SELECT trigger_thread FROM ama_run WHERE trigger_message_id='21'").fetchone()[0], "555")

    def test_stop_in_the_trigger_topic_terminates_the_native_session_and_suppresses_final_reply(self):
        self.ama.update_config({"rules": [rule(send_progress=True)]})
        entered, released = Event(), Event()
        terminated = []
        def fake_terminate(key):
            terminated.append(key)
            released.set()
            return True
        self.ama.pool.terminate = Mock(side_effect=fake_terminate)
        self.send.side_effect = [{"status": "read_back_verified", "message_id": "711", "thread_id": "555"}]
        def run(*args, session, **kwargs):
            session[-1]("commentary", "正在排查中")
            entered.set()
            released.wait(3)
            return "不应发出的最终结果", "实际模型"
        self.cli.side_effect = run
        self.receipt("21")
        self.assertTrue(entered.wait(2))
        # Replying /stop in the newly created topic (even pointing at the progress message) stops the run.
        handled = self.ama.maybe_handle("11", {"id": "22", "text": "/stop", "parent_id": "711", "thread": "555",
                                               "direction": "sent", "sender_id": "42"},
                                        ama.now_ms(), {"kind": "普通群"})
        self.assertTrue(handled)
        row = self.finished("21")
        self.assertEqual((row["status"], row["error"], row["reply_message_id"]), ("error", "ama_stopped", None))
        self.assertEqual(len(terminated), 1)
        # Only the progress message was sent; no final reply or error message after /stop.
        self.assertEqual(len(self.send.call_args_list), 1)
        self.assertEqual(self.send.call_args_list[0].args[0]["request_id"], "ama-step-21-1")

    def test_stop_without_a_running_task_is_not_consumed(self):
        self.assertFalse(self.ama.stop_run("11", {"text": "/stop", "parent_id": "21"}))
        # Completed run in the same topic must NOT consume a subsequent /stop.
        self.ama.pool.terminate = Mock(return_value=True)
        with closing(sqlite3.connect(self.ama.database)) as db, db:
            db.execute("""INSERT INTO ama_run
                (trigger_message_id,chat,trigger_thread,rule_id,trigger,harness,model,agent,query,
                 sender_id,sender_name,direction,status,reply_mode,created_at,finished_at,session_key,session_id)
                VALUES ('21','11','30','ama','/ama','codex','','','任务','42','我','sent','done','reply',?,?,
                        'session-key','session-id')""", (ama.now_ms(), ama.now_ms()))
        self.assertFalse(self.ama.maybe_handle("11", {"id": "23", "text": "/stop", "parent_id": "21", "thread": "30",
                                                      "direction": "sent", "sender_id": "42"},
                                               ama.now_ms(), {"kind": "普通群"}))
        self.ama.pool.terminate.assert_not_called()

    def test_unpinned_chat_push_stop_terminates_running_task_and_ignores_idle_stop(self):
        unpinned = "7479746451111821399"
        stamp = ama.now_ms()
        self.ama.pool.terminate = Mock(return_value=True)
        # Idle /stop in unpinned chat does nothing and does not enroll the chat.
        idle_event = {"type": "message.pushed", "chat_id": unpinned, "message_id": "601", "thread_id": "901",
                      "message": {"type": 4, "sender_id": "42", "created_at": stamp, "content": "/stop", "parent_id": "600"}}
        self.dashboard.hub.handle_pushed_ama(idle_event, stamp)
        self.ama.pool.terminate.assert_not_called()
        self.assertNotIn(unpinned, self.dashboard.visible)
        # Running task in unpinned chat is stopped by pushed /stop in its topic.
        with closing(sqlite3.connect(self.ama.database)) as db, db:
            db.execute("""INSERT INTO ama_run
                (trigger_message_id,chat,trigger_thread,rule_id,trigger,harness,model,agent,query,
                 sender_id,sender_name,direction,status,reply_mode,created_at,session_key,session_id)
                VALUES ('600',?,'901','ama','/ama','codex','','','任务','42','我','sent','running','reply',?,
                        'unpinned-key','sid')""", (unpinned, stamp))
        self.dashboard.hub.handle_pushed_ama(idle_event, stamp)
        self.ama.pool.terminate.assert_called_once_with("unpinned-key")
        self.assertTrue(self.ama.is_stopped("600"))

    def test_chat_mode_uses_main_timeline_and_routes_topic_groups_to_trigger(self):
        self.ama.update_config({"rules": [rule(reply_mode="chat", reply_prefix="答：", reply_suffix="")]})
        self.receipt("21", thread="30")
        row = self.finished("21")
        self.assertEqual((row["reply_mode"], row["reply_text"]), ("chat", "答：模型答复"))
        self.assertEqual(self.send.call_args.args[0], {"chat": "11", "text": "答：模型答复", "to": None,
                                                      "thread": None, "request_id": "ama-21",
                                                      "format": "markdown"})
        self.dashboard.remember_previews([{"id": "11", "name": "话题群", "type": "group", "history_mode": "threads"}])
        self.receipt("22", thread="31")
        self.assertEqual(self.finished("22")["reply_mode"], "reply")
        sending = self.send.call_args.args[0]
        self.assertEqual((sending["to"], sending["thread"], sending["request_id"]), ("22", "31", "ama-22"))

    def test_received_allowlisted_sender_uses_resolved_name_and_keeps_webhooks(self):
        self.ama.update_config({"sender_policy": "allowlist", "allowed_senders": ["林溪"], "react_on_start": False})
        self.receipt("21", sender="7")
        self.assertEqual(self.finished("21")["sender_name"], "林溪")
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})
        self.assertIn("message.received", [row["type"] for row in self.dashboard.hub.events()])
        self.react.assert_not_called()

    def test_own_profile_name_can_be_allowlisted(self):
        self.ama.update_config({"sender_policy": "allowlist", "allowed_senders": ["林远"]})
        self.receipt("21")
        self.assertEqual(self.finished("21")["sender_name"], "林远")
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})

    def test_thread_context_excludes_the_trigger_and_later_messages(self):
        self.ama.update_config({"rules": [rule(context_messages=2)]})
        stamp = ama.now_ms()
        def item(identifier, text):
            return {"id": identifier, "message": {"created_at": stamp, "type": 4,
                                                   "content": {"text": text}, "sender_id": "7"}}
        original_read = self.dashboard.read
        def read(request):
            if request["method"] == "messages":
                self.assertEqual((request["chat"], request["thread"]), ("11", "30"))
                return {"chat_id": "11", "thread_id": "30", "next_before": None, "items": [
                    item("22", "送出指令后到达"), item("21", "/ama 触发"), item("20", "送出指令前到达"),
                ]}
            return original_read(request)
        with patch.object(self.dashboard, "read", side_effect=read):
            self.receipt("21", thread="30", stamp=stamp)
            self.assertEqual(self.finished("21")["status"], "done")
        prompt = self.cli.call_args.args[3]
        self.assertIn("林溪：送出指令前到达", prompt)
        self.assertNotIn("送出指令后到达", prompt)
        self.assertNotIn("/ama 触发", prompt)

    def test_unavailable_thread_context_falls_back_to_recent_chat_messages(self):
        self.ama.update_config({"rules": [rule(context_messages=2)]})
        stamp = ama.now_ms()
        original_read = self.dashboard.read
        def read(request):
            if request["method"] == "messages" and request.get("thread") is not None:
                raise ValueError("thread_not_in_chat_or_unavailable")
            return original_read(request)
        recent_mock = {"messages": [
            {"id": "20", "author": "林溪", "text": "前一条普通消息", "time": stamp - 10_000, "direction": "received"},
        ]}
        with patch.object(self.dashboard, "read", side_effect=read), \
             patch.object(self.dashboard, "recent_messages", return_value=recent_mock):
            self.receipt("21", thread="21", stamp=stamp)
            self.assertEqual(self.finished("21")["status"], "done")
        prompt = self.cli.call_args.args[3]
        self.assertIn("林溪：前一条普通消息", prompt)

    def test_quoted_parent_and_root_are_fetched_even_when_context_messages_is_zero(self):
        self.ama.update_config({"rules": [rule(context_messages=0)]})
        stamp = ama.now_ms()
        original_read = self.dashboard.read
        stored = {
            "9": {"id": "9", "chat_id": "11", "message": {"created_at": stamp - 20_000, "type": 4,
                                                           "content": {"text": "原始需求：上线前核对版本号"}, "sender_id": "7"}},
            "10": {"id": "10", "chat_id": "11", "message": {"created_at": stamp - 10_000, "type": 4,
                                                            "content": {"text": "DeviceId: 10000000000001\nGitSHA: 0000000"},
                                                            "sender_id": "7"}},
        }
        def read(request):
            if request["method"] == "message" and request["id"] in stored:
                return stored[request["id"]]
            return original_read(request)
        with patch.object(self.dashboard, "read", side_effect=read):
            self.receipt("21", text="/ama 记录下", parent="10", root="9", stamp=stamp)
            self.assertEqual(self.finished("21")["status"], "done")
        prompt = self.cli.call_args.args[3]
        self.assertIn("引用链原消息", prompt)
        self.assertIn("原始需求：上线前核对版本号", prompt)
        self.assertIn("被引用回复的消息（当前指令直接针对此消息）", prompt)
        self.assertIn("林溪", prompt)
        self.assertIn("DeviceId: 10000000000001\nGitSHA: 0000000", prompt)
        self.assertLess(prompt.index("引用链原消息"), prompt.index("被引用回复的消息"))
        self.assertLess(prompt.index("被引用回复的消息"), prompt.index("当前问题\n记录下"))

    def test_quoted_message_deduplicated_and_degrades_gracefully_on_lookup_failure(self):
        self.ama.update_config({"rules": [rule(context_messages=5)]})
        stamp = ama.now_ms()
        quoted_body = {"created_at": stamp - 5_000, "type": 4, "content": {"text": "唯一引用内容XYZ"}, "sender_id": "7"}
        recent_mock = {"messages": [
            {"id": "10", "author": "林溪", "text": "唯一引用内容XYZ", "time": stamp - 5_000, "direction": "received"},
            {"id": "11", "author": "林溪", "text": "普通上下文消息", "time": stamp - 2_000, "direction": "received"},
        ]}
        original_read = self.dashboard.read
        def read_ok(request):
            if request["method"] == "message" and request["id"] == "10":
                return {"id": "10", "chat_id": "11", "message": quoted_body}
            return original_read(request)
        with patch.object(self.dashboard, "recent_messages", return_value=recent_mock), \
                patch.object(self.dashboard, "read", side_effect=read_ok):
            self.receipt("21", text="/ama 处理一下", parent="10", stamp=stamp)
            self.assertEqual(self.finished("21")["status"], "done")
        prompt = self.cli.call_args.args[3]
        self.assertEqual(prompt.count("唯一引用内容XYZ"), 1)
        self.assertIn("普通上下文消息", prompt)
        self.assertIn("被引用回复的消息", prompt)

        def read_fail(request):
            if request["method"] == "message":
                raise OSError("message_deleted")
            return original_read(request)
        with patch.object(self.dashboard, "recent_messages", return_value={"messages": []}), \
                patch.object(self.dashboard, "read", side_effect=read_fail):
            self.receipt("22", text="/ama 处理一下", parent="999", stamp=stamp + 1000)
            self.assertEqual(self.finished("22")["status"], "done")

    def test_topic_group_fallback_uses_the_dashboards_normal_reply_wire_format(self):
        self.ama.update_config({"rules": [rule(reply_mode="chat")]})
        self.dashboard.remember_previews([{"id": "11", "name": "话题测试群", "type": "topic_group"}])
        requests = []
        original_call = self.dashboard.call
        self.send.side_effect = lambda body: Dashboard.send(self.dashboard, body)
        def call(payload):
            if payload["method"] in ("send", "reply"):
                requests.append(payload)
                return {"status": "read_back_verified", "message_id": "900"}
            return original_call(payload)
        with patch.object(self.dashboard, "call", side_effect=call):
            self.receipt("21", thread="30")
            self.assertEqual(self.finished("21")["status"], "done")
        self.assertEqual(requests, [{
            "method": "reply", "chat": "11", "to": "21", "thread": "30", "text": "模型答复" + ama.REPLY_SUFFIX,
            "request_id": "ama-21", "expected_scope": self.dashboard.scope, "dry_run": False,
            "format": "markdown",
        }])

    def test_edits_stale_receipts_and_stale_sent_times_do_not_trigger(self):
        stamp = ama.now_ms()
        self.receipt("21", kind="message.updated")
        self.receipt("22", stamp=stamp - 125_000, received=stamp)
        self.receipt("23", stamp=stamp - 185_000, received=stamp - 180_000)
        self.receipt("24", stamp=0)
        self.assertEqual(self.ama.recent(), [])
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})
        self.cli.assert_not_called()
        self.send.assert_not_called()

    def test_command_and_reply_ids_are_idempotent_across_restart_and_the_send_race(self):
        self.ama.update_config({"rules": [rule(reply_suffix="")]})
        self.cli.return_value = ("/ama 这条自动答复不能再触发", "model")
        def send(body):
            self.receipt("900", text=body["text"], parent=body["to"], thread=body["thread"])
            return {"status": "accepted", "message_id": "900"}
        self.send.side_effect = send
        self.receipt("21", thread="30")
        self.assertEqual(self.finished("21")["reply_message_id"], "900")
        self.ama.executor.shutdown(wait=True)
        self.ama = self.dashboard.hub.ama = ama.Ama(self.dashboard, self.ama.config_path)
        self.use_patch(self.ama, "harnesses", return_value=self.detect.return_value)
        self.ama.start()
        direct = {"time": ama.now_ms(), "direction": "sent", "text": "/ama 重投", "sender_id": "42"}
        for identifier in ("900", "21"):
            self.dashboard.hub.handle(identifier, "11", "message.created", {**direct, "id": identifier},
                                      None, ama.now_ms())
        self.assertEqual(len(self.ama.recent()), 1)
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})
        self.cli.assert_called_once()
        self.send.assert_called_once()

    def test_restarts_mark_interrupted_rows_and_never_replay_them(self):
        self.receipt("21")
        self.finished("21")
        self.ama.executor.shutdown(wait=True)
        with closing(sqlite3.connect(self.ama.database)) as db, db:
            db.execute("UPDATE ama_run SET status='running', finished_at=NULL")
        self.ama = self.dashboard.hub.ama = ama.Ama(self.dashboard, self.ama.config_path)
        self.ama.start()
        row, = self.ama.recent()
        self.assertEqual((row["status"], row["error"]), ("error", "ama_interrupted"))
        self.assertIsInstance(row["finished_at"], int)
        self.assertTrue(self.ama.known_message("11", {"id": "21"}))
        self.cli.assert_called_once()

    def test_reaction_failure_is_best_effort_and_harness_error_uses_original_thread(self):
        self.ama.update_config({"rules": [rule(reply_mode="chat")]})
        self.react.side_effect = OSError("reaction unavailable")
        self.cli.side_effect = ama.AnalysisError("ama_timeout", detail="localized log")
        self.receipt("21", thread="30")
        failed = self.finished("21")
        self.assertEqual((failed["status"], failed["reply_mode"], failed["error"]),
                         ("error", "reply", "ama_timeout · localized log"))
        sending = self.send.call_args.args[0]
        self.assertEqual((sending["to"], sending["thread"]), ("21", "30"))
        self.assertTrue(sending["text"].endswith(ama.REPLY_SUFFIX))
        self.assertNotIn("localized log", sending["text"])
        self.ama.update_config({"reply_on_error": False})
        self.receipt("22")
        self.assertIsNone(self.finished("22")["reply_text"])
        self.send.assert_called_once()

    def test_unconfirmed_send_is_not_replaced_with_a_second_send(self):
        self.send.return_value = {"status": "unconfirmed"}
        self.receipt("21")
        row = self.finished("21")
        self.assertEqual((row["status"], row["error"], row["reply_message_id"]),
                         ("error", "ama_reply_unconfirmed", None))
        self.send.assert_called_once()

    def test_falls_back_only_when_default_harness_is_unavailable(self):
        self.ama.update_config({"rules": [rule(model="agy-specific", agent="custom")]})
        self.detect.return_value = harnesses("codex")
        self.receipt("21")
        row = self.finished("21")
        self.assertEqual((row["harness"], row["agent"]), ("codex", None))
        self.assertEqual(self.cli.call_args.args[0]["model"], "")
        self.assertEqual(self.ama.config()["rules"][0]["harness"], "agy")
        self.detect.return_value = harnesses()
        with self.assertRaisesRegex(ama.HarnessUnavailable, "ama_agy_unavailable"):
            self.ama.test_run({"rule_id": "ama", "query": "问题"})
        with self.assertRaisesRegex(ama.HarnessUnavailable, "ama_codex_unavailable"):
            self.ama.test_run({"rule": {"harness": "codex"}, "query": "指定工具"})

    def test_two_workers_run_without_blocking_receipts_or_exceeding_persistent_rate_limit(self):
        self.dashboard.visible.add("12")
        self.ama.update_config({"max_per_hour": 3})
        release, two_running = Event(), Event()
        counter_lock = Lock()
        running = 0
        max_running = 0
        self.send.side_effect = lambda body: {"message_id": "9" + body["to"]}
        def execute(*_, **__):
            nonlocal running, max_running
            with counter_lock:
                running += 1
                max_running = max(max_running, running)
                if running == 2:
                    two_running.set()
            try:
                if not release.wait(4):
                    raise RuntimeError("test did not release CLI")
                return "answer", None
            finally:
                with counter_lock:
                    running -= 1
        self.cli.side_effect = execute
        def claim(n):
            stamp = ama.now_ms()
            message = {"id": str(n), "time": stamp, "text": "/ama 问题", "direction": "sent", "sender_id": "42"}
            return self.ama.maybe_handle(str(11 + n % 2), message, stamp, {"kind": "普通群"})
        with ThreadPoolExecutor(max_workers=5) as callers:
            claims = [callers.submit(claim, number) for number in (21, 21, 22, 23, 24)]
            try:
                self.assertTrue(two_running.wait(3))
                self.assertTrue(all(claimed.result(timeout=2) for claimed in claims))
                self.assertEqual(len(self.ama.recent()), 3)
                self.assertEqual(self.cli.call_count, 2)
            finally:
                release.set()
        self.ama.executor.shutdown(wait=True)
        self.assertEqual((max_running, self.cli.call_count, self.send.call_count), (2, 3, 3))

    def test_one_chat_orders_turns_and_resumes_a_saved_session(self):
        entered, release = Event(), Event()
        seen = []
        def run(*args, session, **kwargs):
            _, _, sid, bind, progress = session
            seen.append(sid)
            if len(seen) == 1:
                entered.set()
                release.wait(3)
            bind(sid or "native-1")
            progress("status", "已接收任务")
            return "ok", None
        self.cli.side_effect = run
        self.receipt("21")
        self.assertTrue(entered.wait(2))
        self.receipt("22", thread="31")
        self.assertEqual(seen, [None])
        release.set()
        self.assertEqual(self.finished("22")["status"], "done")
        self.assertEqual(seen, [None, "native-1"])
        self.assertEqual(self.ama.history()["runs"][0]["session_mode"], "resume")
        with closing(sqlite3.connect(self.ama.database)) as db, db:
            db.execute("UPDATE ama_run SET finished_at=finished_at-?", (ama.SESSION_TTL + 1000,))
        self.assertIsNone(self.ama.session_for("11", rule(), None)[1])
        self.receipt("23", text="/ama --continue 接着做")
        self.assertEqual(self.finished("23")["status"], "done")
        self.assertEqual(seen[-1], "native-1")
        self.assertNotIn("--continue", self.cli.call_args.args[3])
        with self.assertRaisesRegex(ama.AnalysisError, "ama_session_not_found"):
            self.ama.session_for("12", rule(), "native-1")
        with self.assertRaisesRegex(ama.AnalysisError, "ama_session_not_found"):
            self.ama.session_for("11", rule(sandbox="auto"), "native-1")

    def test_public_steps_go_before_final_and_do_not_retrigger(self):
        def run(*args, session, **kwargs):
            _, _, _, bind, progress = session
            bind("native-3")
            progress("commentary", "/ama 先核对任务")
            progress("tool", "正在调用工具")
            return "完成", None
        self.cli.side_effect = run
        self.send.side_effect = [{"message_id": "71"}, {"message_id": "72"}]
        self.receipt("21")
        self.assertEqual(self.finished("21")["reply_message_id"], "72")
        self.receipt("71", text="/ama 先核对任务", parent="21")
        self.cli.assert_called_once()
        row = self.ama.history()["runs"][0]
        self.assertEqual(row["steps"][0]["delivery"], "verified")
        self.assertEqual(len(row["steps"]), 2)
        self.assertEqual(self.send.call_args_list[0].args[0]["to"], "21")
        self.assertEqual(self.send.call_args_list[1].args[0]["request_id"], "ama-21")

    def test_local_events_retain_batch_and_dedupe_history(self):
        from one_persona.plugins.im_shadow_lark.local_events import LocalEvents
        board = self.dashboard
        board.local = True
        hub = board.hub
        hub.local_events = LocalEvents(board)
        stamp = ama.now_ms()
        event = {"type": "message.pushed", "chat_id": "11", "message_id": "21",
                 "message": {"sender_id": "42", "created_at": stamp, "type": 4, "content": "/ama 你好"}}
        with patch.object(board, "call", return_value={"events": [event], "batch_id": "a"*32}) as call, \
                patch.object(board, "live_update"), patch("one_persona.interaction_gateway.server.subprocess.Popen") as spawn:
            board.ensure_watchers(12345)
            spawn.assert_not_called()
            hub.drain_pushes()
            hub.drain_pushes()
            self.assertEqual(call.call_args.args[0]["acknowledged_batch"], "a"*32)
        self.receipt("21")
        self.assertEqual(self.finished("21")["status"], "done")
        self.cli.assert_called_once()
        self.assertEqual(len(board.read_receipts("11")), 1)

    def test_unpinned_chat_push_triggers_ama_without_analysis_or_extra_lookups(self):
        stamp = ama.now_ms()
        unpinned = "7479746451111821315"
        self.assertNotIn(unpinned, self.dashboard.chat_ids)
        self.assertNotIn(unpinned, self.dashboard.visible)
        events = [
            # Ordinary message in an unpinned chat: must be ignored in memory with zero RPCs.
            {"type": "message.pushed", "chat_id": unpinned, "message_id": "501",
             "message": {"type": 4, "sender_id": "42", "created_at": stamp, "content": "普通聊天消息"}},
            # Edited AMA command in an unpinned chat: must be ignored.
            {"type": "message.pushed", "chat_id": unpinned, "message_id": "502", "is_edited": True,
             "message": {"type": 4, "sender_id": "42", "created_at": stamp, "content": "/ama 已编辑"}},
            # Another user's AMA command while sender_policy is self_only: ignored in memory.
            {"type": "message.pushed", "chat_id": unpinned, "message_id": "503",
             "message": {"type": 4, "sender_id": "7", "created_at": stamp, "content": "/ama 别人发的"}},
        ]
        with patch.object(self.dashboard, "call", return_value={"events": events}), \
                patch.object(self.dashboard.hub, "chat_info") as chat_info, \
                patch.object(self.dashboard, "live_update"):
            self.dashboard.hub.drain_pushes()
        chat_info.assert_not_called()
        self.assertNotIn(unpinned, self.dashboard.visible)
        self.assertEqual(self.ama.recent(), [])

        # Own /ama command in an unpinned chat: triggers AMA, skips analyst, stays out of pinned_chat.
        trigger_event = {
            "type": "message.pushed", "chat_id": unpinned, "message_id": "504",
            "message": {"type": 4, "sender_id": "42", "created_at": stamp, "content": "/ama 今天是几号"},
        }
        with patch.object(self.dashboard, "call", return_value={"events": [trigger_event]}), \
                patch.object(self.dashboard.hub, "chat_info",
                             return_value={"id": unpinned, "name": "子沛", "kind": "私聊", "muted": False,
                                           "bot": False, "pinned": False}), \
                patch.object(self.dashboard, "live_update"):
            self.dashboard.hub.drain_pushes()
        row = self.finished("504")
        self.assertEqual((row["chat"], row["status"], row["reply_message_id"]), (unpinned, "done", "900"))
        self.assertIn(unpinned, self.dashboard.visible)
        self.assertNotIn(unpinned, self.dashboard.chat_ids)
        self.assertEqual(self.dashboard.hub.analyst.queue_summary(), {})
        self.assertEqual(self.react.call_args_list, [
            unittest.mock.call({"chat": unpinned, "message": "504", "type": "OnIt", "remove": False}),
            unittest.mock.call({"chat": unpinned, "message": "504", "type": "OnIt", "remove": True}),
        ])
        self.send.assert_called_once_with({"chat": unpinned, "text": "模型答复" + ama.REPLY_SUFFIX,
                                           "to": "504", "thread": None, "request_id": "ama-504",
                                           "format": "markdown"})

    def test_thread_reply_mode_requests_new_thread_and_antiloops_rendered_markdown(self):
        self.ama.update_config({"rules": [rule(reply_mode="thread", reply_suffix="")]})
        self.cli.return_value = ("**/ama** 渲染后仍防循环", "model")
        def send(body):
            self.assertTrue(body.get("reply_in_thread"))
            self.assertEqual(body.get("format"), "markdown")
            # Feishu echoes the rendered plain text (without **) and a brand-new server thread ID.
            self.receipt("901", text="/ama 渲染后仍防循环", parent=body["to"], thread="777")
            return {"status": "read_back_verified", "message_id": "901", "thread_id": "777"}
        self.send.side_effect = send
        self.receipt("21")
        row = self.finished("21")
        self.assertEqual((row["reply_mode"], row["reply_message_id"], row["status"]), ("thread", "901", "done"))
        self.assertEqual(len(self.ama.recent()), 1)
        self.cli.assert_called_once()
        self.send.assert_called_once()


class AmaAPITest(AmaFixture):
    def setUp(self):
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.dashboard = self.dashboard
        self.server.stopping = False
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.http_thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.http_thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.http_thread.join()
        super().tearDown()

    def request(self, endpoint, body=None, *, token=True, origin=None, host=None):
        headers = {}
        if token:
            headers["X-Persona-Dashboard"] = self.dashboard.browser_token
        if host:
            headers["Host"] = host
        if body is not None:
            headers.update({"Content-Type": "application/json", "Origin": self.origin if origin is None else origin})
        with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)) as connection:
            connection.request("GET" if body is None else "POST", f"/api/ama/{endpoint}",
                               None if body is None else json.dumps(body).encode(), headers)
            response = connection.getresponse()
            return response.status, json.load(response)

    def test_apis_require_same_dashboard_token_host_and_post_origin(self):
        for endpoint in ("config", "harnesses", "runs"):
            self.assertEqual(self.request(endpoint, token=False), (403, {"error": "dashboard_session_required"}))
        for endpoint in ("config", "test"):
            self.assertEqual(self.request(endpoint, {}, token=False), (403, {"error": "dashboard_session_required"}))
            self.assertEqual(self.request(endpoint, {}, origin="https://elsewhere.test"), (403, {"error": "dashboard_session_required"}))
        self.assertEqual(self.request("config", host="external.example"), (403, {"error": "loopback_host_required"}))
        self.assertFalse(self.ama.config_path.exists())
        self.cli.assert_not_called()

    def test_directory_requires_dashboard_auth_and_does_not_register_chats(self):
        self.dashboard.local = True
        result = {"contacts":[{"name":"联系人","peer_id":"55"}],"more":False}
        visible = self.dashboard.visible.copy()
        with patch.object(self.dashboard,"read",return_value=result) as read:
            self.assertEqual(self.request("contacts?q=test",token=False)[0],403)
            read.assert_not_called()
            self.assertEqual(self.request("contacts?q=test"),(200,result))
            read.assert_called_with({"method":"contact_search","q":"test"})
            self.assertEqual(self.request("contacts?ids=55%2C56"),(200,result))
            read.assert_called_with({"method":"contact_search","ids":["55","56"]})
        self.assertEqual(self.dashboard.visible,visible)
        self.assertFalse(self.ama.config_path.exists())

    def test_get_post_config_and_refresh_harnesses(self):
        self.dashboard.remember_previews([{"id": "99", "name": "已知话题群", "type": "topic_group"}])
        status, body = self.request("config")
        self.assertEqual(status, 200)
        self.assertEqual(body["chats"], [{"id": "11", "name": "置顶测试群", "kind": "普通群", "pinned": True},
                                         {"id": "99", "name": "已知话题群", "kind": "话题群", "pinned": False}])
        self.assertEqual(len(body["harnesses"]), 4)
        updated_rule = rule(chats=[11], reply_mode="chat", reply_suffix="")
        status, updated = self.request("config", {"rules": [updated_rule], "sender_policy": "anyone"})
        self.assertEqual(status, 200)
        self.assertEqual(updated["rules"], [{**updated_rule, "chats": ["11"]}])
        self.assertEqual(updated, json.loads(self.ama.config_path.read_text()))
        self.assertEqual(stat.S_IMODE(self.ama.config_path.stat().st_mode), 0o600)
        self.assertEqual(self.request("config", {"rules": [{"harness": "sh"}]}), (503, {"error": "invalid_ama_harness"}))
        self.assertEqual(self.request("config")[1]["config"], updated)
        self.assertEqual(self.request("harnesses?refresh=1"), (200, {"harnesses": self.detect.return_value}))
        self.detect.assert_called_with(refresh=True)

    def test_dry_run_edited_rule_and_saved_rule_never_send_react_or_create_runs(self):
        messages = [{"id": "71", "time": ama.now_ms(), "author": "林溪", "text": "用于测试的上下文"}]
        with patch.object(self.dashboard, "recent_messages", return_value={"messages": messages}) as context:
            status, result = self.request("test", {"rule": rule(reply_prefix="前缀：", reply_suffix="后缀",
                                                               context_messages=3), "chat": 11, "query": "今天是几号"})
        self.assertEqual(status, 200)
        self.assertEqual((result["ok"], result["reply"], result["raw_output"], result["harness"], result["model"]),
                         (True, "前缀：模型答复后缀", "模型答复", "agy", "实际模型"))
        self.assertIsInstance(result["duration_ms"], int)
        self.assertNotIn("用于测试的上下文", result["command_preview"])
        self.assertIn("用于测试的上下文", self.cli.call_args.args[3])
        context.assert_called_once_with("11", 3)
        status, saved = self.request("test", {"rule_id": "ama", "query": "今天是几号"})
        self.assertEqual((status, saved["reply"]), (200, "模型答复" + ama.REPLY_SUFFIX))
        self.assertEqual(self.request("test", {"rule_id": "missing", "query": "测试"}), (503, {"error": "invalid_ama_rule_id"}))
        self.assertEqual(self.request("test", {"rule_id": "ama", "query": ""}), (503, {"error": "invalid_ama_query"}))
        self.send.assert_not_called()
        self.react.assert_not_called()
        self.assertEqual(self.request("runs"), (200, {"runs": []}))
        self.assertFalse(self.ama.config_path.exists())

    def test_runs_are_ordered_and_limited(self):
        self.receipt("21")
        self.finished("21")
        self.receipt("22")
        self.finished("22")
        status, body = self.request("runs?limit=1")
        self.assertEqual(status, 200)
        self.assertEqual([row["trigger_message_id"] for row in body["runs"]], ["22"])
        self.assertEqual([row["trigger_message_id"] for row in self.request("runs")[1]["runs"]], ["22", "21"])
        status, history = self.request("history?chat=11&status=done&limit=1")
        self.assertEqual((status, history["chats"][0]["total"]), (200, 2))
        self.assertEqual(history["runs"][0]["trigger_message_id"], "22")
        after = self.request("history?before=" + str(history["next_before"]))[1]
        self.assertEqual([r["trigger_message_id"] for r in after["runs"]], ["21"])
        self.assertEqual(self.request("history?q=absent")[1]["runs"], [])


if __name__ == "__main__":
    unittest.main()
