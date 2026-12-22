"""im-shadow-wechat Context Plugin: strictly read-only local WeChat WAL mirror."""

from __future__ import annotations

from pathlib import Path
import time
from typing import Any, Dict, List, Optional
from uuid import uuid4

from one_persona.core.models import (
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

PLUGIN_ID = "im-shadow-wechat"


class ImShadowWechatPlugin:
    """Strictly read-only WeChat plugin; intentionally does NOT implement WriteCapability."""

    def __init__(
        self,
        *,
        imshadow_root: Optional[Path] = None,
        imshadow_home: Optional[Path] = None,
    ) -> None:
        self._emit: Optional[EventSink] = None
        self.bridge = ImShadowBridge(
            "wechat",
            imshadow_root=imshadow_root,
            imshadow_home=imshadow_home,
            on_events=self._handle_events,
        )

    def manifest(self) -> PluginManifest:
        return PluginManifest(
            id=PLUGIN_ID,
            name="im-shadow-wechat",
            version="0.2.0",
            kind="im",
            description="通过 im-shadow 严格只读镜像 macOS 本地微信 WAL 数据库（绝不发消息、不改已读状态）。",
            capabilities=("read", "events"),
            readonly=True,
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
            cid = str(chat.get("username") or "")
            mid = str(msg.get("server_id") or msg.get("local_id") or "")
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
                        "chat_name": str(chat.get("display") or cid),
                        "sender_name": str(msg.get("sender_display") or msg.get("sender_username") or ""),
                        "text": str(msg.get("content") or ""),
                    },
                )
            )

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
            )
            for r in rows
        ]

    def list_contacts(self, *, query: str = "", limit: int = 50) -> List[Contact]:
        rows = self.bridge.list_contacts(query=query, limit=limit)
        out: List[Contact] = []
        for row in rows:
            uid = str(row.get("username") or "")
            if not uid:
                continue
            out.append(
                Contact(
                    urn=make_urn(PLUGIN_ID, "contact", uid),
                    source=PLUGIN_ID,
                    native_id=uid,
                    name=str(row.get("display") or row.get("remark") or row.get("nick_name") or uid),
                    alias=str(row.get("alias") or ""),
                    meta=dict(row),
                )
            )
        return out
