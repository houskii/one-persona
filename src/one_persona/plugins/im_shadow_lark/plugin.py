"""im-shadow-lark Context Plugin: read-only local Lark WAL mirror + controlled Web Cookie writes."""

from __future__ import annotations

from pathlib import Path
import time
from typing import Any, Dict, List, Optional
from uuid import uuid4

from one_persona.core.models import (
    ActionPreview,
    ActionResult,
    ActionSpec,
    Contact,
    ContextEvent,
    Conversation,
    HealthStatus,
    Message,
    PluginManifest,
    make_urn,
)
from one_persona.core.protocols import EventSink
from one_persona.plugins.im_shadow_common.bridge import ImShadowBridge

PLUGIN_ID = "im-shadow-lark"


class ImShadowLarkPlugin:
    def __init__(
        self,
        *,
        imshadow_root: Optional[Path] = None,
        imshadow_home: Optional[Path] = None,
        enable_write: bool = True,
    ) -> None:
        self.enable_write = enable_write
        self._emit: Optional[EventSink] = None
        self.bridge = ImShadowBridge(
            "lark",
            imshadow_root=imshadow_root,
            imshadow_home=imshadow_home,
            on_events=self._handle_events,
        )

    def manifest(self) -> PluginManifest:
        caps = ["read", "events"]
        if self.enable_write:
            caps.append("write")
        return PluginManifest(
            id=PLUGIN_ID,
            name="im-shadow-lark",
            version="0.2.0",
            kind="im",
            description="通过 im-shadow 只读镜像本地飞书 WAL 数据库，支持经确认门禁的受控发送/回复。",
            capabilities=tuple(caps),
            readonly=not self.enable_write,
        )

    def health(self) -> HealthStatus:
        return self.bridge.health()

    def start(self, emit: EventSink) -> None:
        self._emit = emit
        self.bridge.start()

    def stop(self) -> None:
        self.bridge.stop()

    def watch_enabled(self) -> bool:
        return True

    def _handle_events(self, events: List[Dict[str, Any]]) -> None:
        if self._emit is None:
            return
        now = int(time.time() * 1000)
        for item in events:
            chat = item.get("chat") or {}
            msg = item.get("message") or {}
            cid = str(chat.get("id") or msg.get("chat_id") or "")
            mid = str(msg.get("id") or "")
            self._emit(
                ContextEvent(
                    event_id=f"evt_{uuid4().hex[:12]}",
                    source=PLUGIN_ID,
                    event_type="message.created",
                    timestamp_ms=now,
                    payload={
                        "conversation_urn": make_urn(PLUGIN_ID, "chat", cid) if cid else "",
                        "message_urn": make_urn(PLUGIN_ID, "msg", mid) if mid else "",
                        "chat_id": cid,
                        "chat_name": str(chat.get("name") or ""),
                        "sender_name": str(msg.get("sender_name") or ""),
                        "text": str(msg.get("text") or ""),
                    },
                )
            )

    # --- ReadCapability ---

    def list_conversations(self, *, query: str = "", limit: int = 50, offset: int = 0) -> List[Conversation]:
        rows = self.bridge.list_chats(query=query, limit=limit, offset=offset)
        return [
            Conversation(
                urn=make_urn(PLUGIN_ID, "chat", r["id"]),
                source=PLUGIN_ID,
                native_id=r["id"],
                title=r["name"],
                kind=r["kind"],
                updated_at_ms=r["updated_at_ms"],
                unread_count=r["unread"],
                summary=r["summary"],
            )
            for r in rows
        ]

    def list_messages(self, conversation_id: str, *, limit: int = 50, offset: int = 0) -> List[Message]:
        rows = self.bridge.list_messages(conversation_id, limit=limit, offset=offset)
        conv_urn = make_urn(PLUGIN_ID, "chat", conversation_id)
        return [
            Message(
                urn=make_urn(PLUGIN_ID, "msg", r["id"]),
                conversation_urn=conv_urn,
                source=PLUGIN_ID,
                native_id=r["id"],
                sender_id=r["sender_id"],
                sender_name=r["sender_name"],
                is_mine=r["is_mine"],
                timestamp_ms=r["timestamp_ms"],
                text=r["text"],
                reply_to_urn=make_urn(PLUGIN_ID, "msg", r["reply_to"]) if r.get("reply_to") else None,
            )
            for r in rows
        ]

    def list_contacts(self, *, query: str = "", limit: int = 50) -> List[Contact]:
        rows = self.bridge.list_contacts(query=query, limit=limit)
        out: List[Contact] = []
        for row in rows:
            uid = str(row.get("id") or row.get("user_id") or "")
            if not uid:
                continue
            out.append(
                Contact(
                    urn=make_urn(PLUGIN_ID, "contact", uid),
                    source=PLUGIN_ID,
                    native_id=uid,
                    name=str(row.get("name") or row.get("en_us_name") or uid),
                    alias=str(row.get("en_us_name") or ""),
                    email=str(row.get("email") or ""),
                    meta=dict(row),
                )
            )
        return out

    # --- WriteCapability ---

    def list_actions(self) -> List[ActionSpec]:
        if not self.enable_write:
            return []
        return [
            ActionSpec(
                name="send_message",
                description="以本人身份向飞书会话发送消息（可选引用回复）。",
                input_schema={
                    "type": "object",
                    "properties": {
                        "chat_id": {"type": "string"},
                        "text": {"type": "string"},
                        "reply_to": {"type": "string"},
                    },
                    "required": ["chat_id", "text"],
                },
                default_policy="confirm",
            ),
            ActionSpec(
                name="react",
                description="对飞书消息添加或移除表情回应。",
                input_schema={
                    "type": "object",
                    "properties": {
                        "message_id": {"type": "string"},
                        "emoji": {"type": "string"},
                        "remove": {"type": "boolean"},
                    },
                    "required": ["message_id", "emoji"],
                },
                default_policy="confirm",
            ),
        ]

    def describe_action(self, name: str, args: Dict[str, Any]) -> ActionPreview:
        if name == "send_message":
            chat_id = str(args.get("chat_id") or "").strip()
            text = str(args.get("text") or "").strip()
            return ActionPreview(
                source=PLUGIN_ID,
                action=name,
                target=chat_id,
                summary=f"向飞书会话 {chat_id} 发送消息：{text[:200]}",
                args=dict(args),
            )
        if name == "react":
            mid = str(args.get("message_id") or "").strip()
            emoji = str(args.get("emoji") or "").strip()
            verb = "取消" if args.get("remove") else "添加"
            return ActionPreview(
                source=PLUGIN_ID,
                action=name,
                target=mid,
                summary=f"对飞书消息 {mid} {verb}表情回应 {emoji}",
                args=dict(args),
            )
        raise ValueError(f"unknown action: {name}")

    def execute_action(self, name: str, args: Dict[str, Any], *, idempotency_key: str) -> ActionResult:
        if not self.enable_write:
            return ActionResult(ok=False, source=PLUGIN_ID, action=name, error="write_disabled")
        if name == "send_message":
            res = self.bridge.lark_send(
                str(args.get("chat_id") or "").strip(),
                str(args.get("text") or "").strip(),
                reply_to=str(args.get("reply_to") or "").strip(),
                request_id=idempotency_key,
            )
            ok = bool(res.get("ok"))
            ref = str(res.get("message_id") or res.get("cid") or "")
            return ActionResult(
                ok=ok,
                source=PLUGIN_ID,
                action=name,
                message_ref=ref,
                text="已发送" if ok else "",
                error=None if ok else str(res.get("error") or res.get("http_status") or "send_failed"),
                meta=res,
            )
        if name == "react":
            res = self.bridge.lark_react(
                str(args.get("message_id") or "").strip(),
                str(args.get("emoji") or "").strip(),
                remove=bool(args.get("remove", False)),
            )
            ok = bool(res.get("ok"))
            return ActionResult(
                ok=ok,
                source=PLUGIN_ID,
                action=name,
                text="已完成表情回应" if ok else "",
                error=None if ok else str(res.get("error") or res.get("http_status") or "react_failed"),
                meta=res,
            )
        return ActionResult(ok=False, source=PLUGIN_ID, action=name, error=f"unknown_action:{name}")
