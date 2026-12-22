import unittest
from unittest.mock import Mock

from one_persona.orchestration.agents.ama_sessions import Worker
from one_persona.orchestration.agents.ama_tools import PersonaToolset, context_overview, system_prompt, tool_specs


class PersonaToolsTest(unittest.TestCase):
    def setUp(self):
        self.dashboard = Mock()
        self.dashboard.local = True
        self.dashboard.scope = "https://example.test/42"
        self.dashboard.user = "42"
        self.dashboard.read_mode = "manual"
        self.dashboard.chat_metadata = {"7": {"name": "测试群"}}

    def test_context_overview_exposes_human_readable_im_and_external_tools(self):
        overview = context_overview(self.dashboard)
        self.assertIn("本地飞书镜像数据库", overview["source_label"])
        self.assertIn("手动标记已读", overview["read_mode_label"])
        self.assertTrue(any(item["tool"] == "persona_im_read_messages" for item in overview["im_tools"]))
        self.assertEqual([item["name"] for item in overview["external_tools"]], ["gh", "lark-cli"])
        self.assertTrue(any(item["token"] == "{{persona_im_tools}}" for item in overview["placeholders"]))

    def test_system_prompt_is_bound_to_source_and_lists_local_tools(self):
        prompt = system_prompt(self.dashboard, "7", {"chat_name": "测试群"}, "只输出正文", "/tmp/agent", "codex",
                               rule={"name": "问答", "steps": [{"type": "agent"}]})
        self.assertIn("im-shadow 本地数据库", prompt)
        self.assertIn("chat_id=7", prompt)
        self.assertIn("persona_im_search_contacts", prompt)
        self.assertIn("在当前 IM 账号的本地联系人目录中", prompt)
        self.assertIn("gh", prompt)
        self.assertIn("lark-cli", prompt)
        self.assertIn("步骤类型：agent", prompt)
        self.assertIn("只输出正文", prompt)

    def test_contact_tool_uses_dashboard_scope(self):
        self.dashboard.read.return_value = {"contacts": [{"peer_id": "7", "name": "林溪", "email": "x@y"}]}
        result = PersonaToolset(self.dashboard).handle("persona_im_search_contacts", {"query": "wanxin"})
        self.dashboard.read.assert_called_once_with({"method": "contact_search", "q": "wanxin"})
        self.assertEqual(result["contacts"][0]["email"], "x@y")


class DynamicToolProtocolTest(unittest.TestCase):
    def test_codex_accepts_dynamic_tool_call_and_returns_structured_result(self):
        worker = Worker.__new__(Worker)
        worker.first, worker.sid = True, None
        worker.cwd = "/tmp"
        worker.system_prompt = "Persona context"
        worker.dynamic_tools = tool_specs()
        worker.tool_handler = Mock(return_value={"contacts": [{"name": "林溪"}]})
        worker.send = Mock()
        worker.rpc = Mock(side_effect=[
            ({}, []),
            ({"thread": {"id": "thread"}}, []),
            ({"turn": {"id": "turn"}}, [
                {"id": 9, "method": "item/tool/call", "params": {
                    "threadId": "thread", "turnId": "turn", "callId": "call",
                    "tool": "persona_im_search_contacts", "arguments": {"query": "wanxin"}}},
            ]),
        ])
        worker.read = Mock(side_effect=[
            {"method": "item/completed", "params": {"threadId": "thread", "turnId": "turn",
                                                          "item": {"type": "agentMessage", "phase": "final_answer", "text": "完成"}}},
            {"method": "turn/completed", "params": {"threadId": "thread", "turn": {"id": "turn", "status": "completed"}}},
        ])
        result = worker.codex({"harness": "codex", "model": "", "effort": "", "sandbox": "read-only"},
                              "任务", lambda sid: setattr(worker, "sid", sid), lambda *_: None)
        self.assertEqual(result, "完成")
        start_params = worker.rpc.call_args_list[1].args[1]
        self.assertEqual(start_params["developerInstructions"], "Persona context")
        self.assertEqual(start_params["dynamicTools"], tool_specs())
        response = next(call.args[0] for call in worker.send.call_args_list if call.args[0].get("id") == 9)
        self.assertEqual(response["result"]["structuredContent"]["contacts"][0]["name"], "林溪")
        worker.tool_handler.assert_called_once_with("persona_im_search_contacts", {"query": "wanxin"})
