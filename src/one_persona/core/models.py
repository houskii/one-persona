"""Canonical domain models shared across Context Gateway, Orchestration, and Interaction Gateway."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Literal, Optional


def make_urn(source: str, entity: str, native_id: str) -> str:
    return f"urn:op:{source}:{entity}:{native_id}"


def parse_urn(urn: str) -> tuple[str, str, str]:
    parts = urn.split(":", 4)
    if len(parts) != 5 or parts[0] != "urn" or parts[1] != "op":
        raise ValueError(f"invalid one-persona URN: {urn}")
    return parts[2], parts[3], parts[4]


@dataclass(frozen=True)
class SourceRef:
    plugin_id: str
    kind: Literal["im", "memory", "mail", "calendar", "repo", "other"] = "im"
    display_name: str = ""


@dataclass(frozen=True)
class PluginManifest:
    id: str
    name: str
    version: str
    kind: Literal["im", "memory", "mail", "calendar", "repo", "other"]
    description: str = ""
    capabilities: tuple[str, ...] = ()
    readonly: bool = True

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "kind": self.kind,
            "description": self.description,
            "capabilities": list(self.capabilities),
            "readonly": self.readonly,
        }


@dataclass
class HealthStatus:
    state: Literal["ok", "starting", "degraded", "not_configured", "unavailable", "error"]
    account: str = ""
    via: str = ""
    error: Optional[str] = None
    guide: List[str] = field(default_factory=list)
    last_sync_ms: Optional[int] = None
    last_event_ms: Optional[int] = None
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class AttachmentRef:
    id: str
    kind: Literal["image", "file", "audio", "video", "other"] = "other"
    name: str = ""
    mime_type: str = ""
    size: int = 0
    url: str = ""


@dataclass
class Conversation:
    urn: str
    source: str
    native_id: str
    title: str
    kind: Literal["dm", "group", "channel", "bot", "thread"] = "group"
    updated_at_ms: int = 0
    unread_count: int = 0
    muted: bool = False
    pinned: bool = False
    summary: str = ""
    participants: List[str] = field(default_factory=list)
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class Message:
    urn: str
    conversation_urn: str
    source: str
    native_id: str
    sender_id: str
    sender_name: str
    is_mine: bool
    timestamp_ms: int
    text: str
    msg_type: Literal["text", "image", "file", "card", "audio", "system", "other"] = "text"
    reply_to_urn: Optional[str] = None
    attachments: List[AttachmentRef] = field(default_factory=list)
    raw_ref: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class Contact:
    urn: str
    source: str
    native_id: str
    name: str
    alias: str = ""
    email: str = ""
    avatar: str = ""
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ContextEvent:
    event_id: str
    source: str
    event_type: Literal[
        "message.created",
        "message.updated",
        "conversation.updated",
        "memory.updated",
        "source.health",
    ]
    timestamp_ms: int
    payload: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ActionSpec:
    name: str
    description: str
    input_schema: Dict[str, Any] = field(default_factory=dict)
    default_policy: Literal["confirm", "allow_whitelist", "deny"] = "confirm"

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ActionPreview:
    source: str
    action: str
    target: str
    summary: str
    args: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ActionResult:
    ok: bool
    source: str
    action: str
    message_ref: str = ""
    text: str = ""
    error: Optional[str] = None
    idempotent_replay: bool = False
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ApprovalRecord:
    approval_id: str
    source: str
    action: str
    target: str
    summary: str
    args: Dict[str, Any]
    idempotency_key: str
    status: Literal["pending", "approved", "rejected", "executed", "failed"] = "pending"
    created_at_ms: int = 0
    decided_at_ms: Optional[int] = None
    result: Optional[Dict[str, Any]] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class MemoryItem:
    id: str
    kind: Literal["summary", "fact", "topic", "profile", "archive"]
    title: str
    content: str
    sources: List[str] = field(default_factory=list)
    tags: List[str] = field(default_factory=list)
    created_at_ms: int = 0
    updated_at_ms: int = 0
    meta: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class MemoryHit:
    item: MemoryItem
    score: float = 1.0
    snippet: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {"item": self.item.to_dict(), "score": self.score, "snippet": self.snippet}
