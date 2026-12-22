"""Protocol contracts for Context Plugins, Memory Plugins, and Agent Runtimes."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Protocol, Sequence, Set, runtime_checkable

from .models import (
    ActionPreview,
    ActionResult,
    ActionSpec,
    Contact,
    ContextEvent,
    Conversation,
    HealthStatus,
    MemoryHit,
    MemoryItem,
    Message,
    PluginManifest,
)

EventSink = Callable[[ContextEvent], None]


@runtime_checkable
class ContextPlugin(Protocol):
    def manifest(self) -> PluginManifest: ...
    def health(self) -> HealthStatus: ...
    def start(self, emit: EventSink) -> None: ...
    def stop(self) -> None: ...


@runtime_checkable
class ReadCapability(Protocol):
    def list_conversations(
        self,
        *,
        query: str = "",
        limit: int = 50,
        offset: int = 0,
    ) -> List[Conversation]: ...

    def list_messages(
        self,
        conversation_id: str,
        *,
        limit: int = 50,
        offset: int = 0,
    ) -> List[Message]: ...

    def list_contacts(
        self,
        *,
        query: str = "",
        limit: int = 50,
    ) -> List[Contact]: ...


@runtime_checkable
class EventStreamCapability(Protocol):
    def watch_enabled(self) -> bool: ...


@runtime_checkable
class WriteCapability(Protocol):
    def list_actions(self) -> List[ActionSpec]: ...
    def describe_action(self, name: str, args: Dict[str, Any]) -> ActionPreview: ...
    def execute_action(
        self,
        name: str,
        args: Dict[str, Any],
        *,
        idempotency_key: str,
    ) -> ActionResult: ...


@runtime_checkable
class MemoryCapability(Protocol):
    def remember(self, item: MemoryItem) -> MemoryItem: ...
    def recall(self, query: str, *, limit: int = 20, kinds: Optional[Sequence[str]] = None) -> List[MemoryHit]: ...


@runtime_checkable
class AgentRuntime(Protocol):
    id: str
    name: str
    capabilities: Set[str]

    def available(self) -> bool: ...
    def run_turn(
        self,
        *,
        session_id: str,
        prompt: str,
        system_prompt: str = "",
        context: Optional[Dict[str, Any]] = None,
        on_delta: Optional[Callable[[str], None]] = None,
    ) -> Dict[str, Any]: ...
