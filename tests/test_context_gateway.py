"""Contract tests for L4 Context Gateway, L5 Plugins, L3 Orchestration, and L2 Interaction Gateway v1."""

from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory
import time
from typing import Any, Dict, List
import unittest

from one_persona.context_gateway.gateway import ContextGateway
from one_persona.context_gateway.policy import WritePolicy
from one_persona.context_gateway.rpc import dispatch_gateway
from one_persona.core.errors import ApprovalRequiredError, PolicyDeniedError
from one_persona.core.models import (
    ActionPreview,
    ActionResult,
    ActionSpec,
    Contact,
    ContextEvent,
    Conversation,
    HealthStatus,
    MemoryItem,
    Message,
    PluginManifest,
    make_urn,
)
from one_persona.interaction_gateway.routes_v1 import V1Router
from one_persona.orchestration.agents.runtimes import AgentRuntimeRegistry
from one_persona.orchestration.scenarios.scheduler import ScenarioScheduler
from one_persona.plugins.im_shadow_wechat.plugin import ImShadowWechatPlugin
from one_persona.plugins.memory_local.plugin import MemoryLocalPlugin


class FakeReadOnlyPlugin:
    def __init__(self, plugin_id: str, chats: List[Conversation], messages: Dict[str, List[Message]]):
        self._id = plugin_id
        self._chats = chats
        self._messages = messages
        self.started = False

    def manifest(self) -> PluginManifest:
        return PluginManifest(
            id=self._id,
            name=self._id,
            version="0.1.0",
            kind="im",
            capabilities=("read",),
            readonly=True,
        )

    def health(self) -> HealthStatus:
        return HealthStatus(state="ok", account="fake-ro")

    def start(self, emit) -> None:
        self.started = True

    def stop(self) -> None:
        self.started = False

    def list_conversations(self, *, query: str = "", limit: int = 50, offset: int = 0) -> List[Conversation]:
        q = query.lower()
        filtered = [c for c in self._chats if not q or q in c.title.lower()]
        return filtered[offset : offset + limit]

    def list_messages(self, conversation_id: str, *, limit: int = 50, offset: int = 0) -> List[Message]:
        return list(self._messages.get(conversation_id, []))[offset : offset + limit]

    def list_contacts(self, *, query: str = "", limit: int = 50) -> List[Contact]:
        return []


class FakeWritablePlugin(FakeReadOnlyPlugin):
    def __init__(self, plugin_id: str, chats: List[Conversation], messages: Dict[str, List[Message]]):
        super().__init__(plugin_id, chats, messages)
        self.executed: List[Dict[str, Any]] = []

    def manifest(self) -> PluginManifest:
        return PluginManifest(
            id=self._id,
            name=self._id,
            version="0.1.0",
            kind="im",
            capabilities=("read", "write"),
            readonly=False,
        )

    def list_actions(self) -> List[ActionSpec]:
        return [ActionSpec(name="send_message", description="Send a message", default_policy="confirm")]

    def describe_action(self, name: str, args: Dict[str, Any]) -> ActionPreview:
        return ActionPreview(
            source=self._id,
            action=name,
            target=str(args.get("chat_id") or ""),
            summary=f"Send to {args.get('chat_id')}: {args.get('text')}",
            args=dict(args),
        )

    def execute_action(self, name: str, args: Dict[str, Any], *, idempotency_key: str) -> ActionResult:
        self.executed.append({"name": name, "args": args, "key": idempotency_key})
        return ActionResult(ok=True, source=self._id, action=name, message_ref=f"msg_{len(self.executed)}", text="sent")


class ContextGatewayContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.gw = ContextGateway(
            ledger_path=self.root / "ledger.sqlite3",
            policy=WritePolicy(default_mode="confirm", whitelist_targets={"im-shadow-lark:whitelisted_chat"}),
        )
        self.lark = FakeWritablePlugin(
            "im-shadow-lark",
            [
                Conversation(
                    urn=make_urn("im-shadow-lark", "chat", "c1"),
                    source="im-shadow-lark",
                    native_id="c1",
                    title="项目协作群",
                    kind="group",
                    updated_at_ms=2000,
                )
            ],
            {
                "c1": [
                    Message(
                        urn=make_urn("im-shadow-lark", "msg", "m1"),
                        conversation_urn=make_urn("im-shadow-lark", "chat", "c1"),
                        source="im-shadow-lark",
                        native_id="m1",
                        sender_id="u1",
                        sender_name="Alice",
                        is_mine=False,
                        timestamp_ms=2000,
                        text="部署完成了吗？",
                    )
                ]
            },
        )
        self.wechat = FakeReadOnlyPlugin(
            "im-shadow-wechat",
            [
                Conversation(
                    urn=make_urn("im-shadow-wechat", "chat", "wx_1"),
                    source="im-shadow-wechat",
                    native_id="wx_1",
                    title="家庭群",
                    kind="group",
                    updated_at_ms=3000,
                )
            ],
            {
                "wx_1": [
                    Message(
                        urn=make_urn("im-shadow-wechat", "msg", "wm1"),
                        conversation_urn=make_urn("im-shadow-wechat", "chat", "wx_1"),
                        source="im-shadow-wechat",
                        native_id="wm1",
                        sender_id="w1",
                        sender_name="家人",
                        is_mine=False,
                        timestamp_ms=3000,
                        text="晚上回来吃饭吗",
                    )
                ]
            },
        )
        self.memory = MemoryLocalPlugin(self.root / "memory.sqlite3")
        self.gw.register_plugin(self.lark)
        self.gw.register_plugin(self.wechat)
        self.gw.register_plugin(self.memory)
        self.gw.start()

    def tearDown(self) -> None:
        self.gw.stop()
        self.tmp.cleanup()

    def test_cross_source_conversations_sorted_and_filtered(self) -> None:
        all_convs = self.gw.list_conversations(source="all")
        self.assertEqual([c.source for c in all_convs], ["im-shadow-wechat", "im-shadow-lark"])

        only_wechat = self.gw.list_conversations(source="im-shadow-wechat")
        self.assertEqual(len(only_wechat), 1)
        self.assertEqual(only_wechat[0].title, "家庭群")

        msgs = self.gw.list_messages(only_wechat[0].urn)
        self.assertEqual(len(msgs), 1)
        self.assertEqual(msgs[0].text, "晚上回来吃饭吗")

    def test_readonly_plugin_blocks_writes(self) -> None:
        with self.assertRaises(PolicyDeniedError):
            self.gw.request_action(
                source="im-shadow-wechat",
                action="send_message",
                args={"chat_id": "wx_1", "text": "hello"},
            )
        # Verify real ImShadowWechatPlugin also declares strictly readonly
        real_wechat = ImShadowWechatPlugin(imshadow_home=self.root / "empty-home")
        self.assertTrue(real_wechat.manifest().readonly)
        self.assertNotIn("write", real_wechat.manifest().capabilities)

    def test_approval_gate_and_idempotent_send_ledger(self) -> None:
        with self.assertRaises(ApprovalRequiredError) as ctx:
            self.gw.request_action(
                source="im-shadow-lark",
                action="send_message",
                args={"chat_id": "c1", "text": "已部署"},
                idempotency_key="key-1",
            )
        approval_id = ctx.exception.approval_id
        self.assertEqual(len(self.lark.executed), 0)

        approved = self.gw.approve_action(approval_id)
        self.assertEqual(approved.status, "executed")
        self.assertEqual(len(self.lark.executed), 1)

        # Replaying the exact same idempotency_key with bypass_confirm does not double-send
        replay = self.gw.request_action(
            source="im-shadow-lark",
            action="send_message",
            args={"chat_id": "c1", "text": "已部署"},
            idempotency_key="key-1",
            bypass_confirm=True,
        )
        self.assertTrue(replay.idempotent_replay)
        self.assertEqual(len(self.lark.executed), 1)

    def test_memory_plugin_and_event_bus(self) -> None:
        seen: List[ContextEvent] = []
        unsub = self.gw.subscribe(seen.append)
        saved = self.gw.remember(
            MemoryItem(id="", kind="summary", title="架构改造决议", content="采用双进程 + 上下文网关 + 原生 ESM 前端")
        )
        unsub()
        self.assertTrue(saved.id.startswith("mem_"))
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0].event_type, "memory.updated")

        hits = self.gw.recall("上下文网关")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].item.title, "架构改造决议")

    def test_v1_router_and_scheduler_and_runtimes(self) -> None:
        scheduler = ScenarioScheduler(self.root / "schedules.sqlite3")
        ran: List[Dict[str, Any]] = []
        scheduler.register_handler("curator.daily", ran.append)
        task = scheduler.create(name="每日早报", scenario="curator.daily", interval_seconds=3600, params={"scope": "all"})
        due = scheduler.run_due(now_ms=int(time.time() * 1000) + 4000_000)
        self.assertEqual(due, [task.id])
        self.assertEqual(len(ran), 1)

        router = V1Router(gateway=self.gw, runtimes=AgentRuntimeRegistry.with_defaults(), scheduler=scheduler)
        code, body = router.handle_get("/api/v1/plugins", {})
        self.assertEqual(code, 200)
        self.assertEqual(len(body["plugins"]), 3)

        code, body = router.handle_get("/api/v1/conversations", {"source": ["all"]})
        self.assertEqual(code, 200)
        self.assertEqual(len(body["conversations"]), 2)

        code, body = router.handle_post(
            "/api/v1/actions",
            {"source": "im-shadow-lark", "action": "send_message", "args": {"chat_id": "c1", "text": "hi"}},
        )
        self.assertEqual(code, 202)
        self.assertEqual(body["error"], "approval_required")

        code, body = router.handle_get("/api/v1/agents/runtimes", {})
        self.assertEqual(code, 200)
        runtime_ids = {r["id"] for r in body["runtimes"]}
        self.assertTrue({"codex", "claude", "orca", "agy", "dsh"}.issubset(runtime_ids))

        # RPC dispatcher sanity
        rpc_res = dispatch_gateway(self.gw, {"method": "gateway_plugins"})
        self.assertTrue(rpc_res["ok"])


if __name__ == "__main__":
    unittest.main()
