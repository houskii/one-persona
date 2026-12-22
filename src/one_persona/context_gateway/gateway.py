"""L4 Context Gateway: unified read/write/memory/event bus over registered plugins."""

from __future__ import annotations

from pathlib import Path
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Sequence
from uuid import uuid4

from one_persona.core.errors import ApprovalRequiredError, PluginError, PolicyDeniedError
from one_persona.core.models import (
    ActionResult,
    ApprovalRecord,
    Contact,
    ContextEvent,
    Conversation,
    MemoryHit,
    MemoryItem,
    Message,
    parse_urn,
)
from one_persona.core.protocols import (
    ContextPlugin,
    MemoryCapability,
    ReadCapability,
    WriteCapability,
)
from one_persona.storage.send_ledger import SendLedger

from .policy import WritePolicy
from .registry import PluginRegistry


class ContextGateway:
    """Single contract layer between Orchestration (L3) and Data Source Plugins (L5)."""

    def __init__(
        self,
        *,
        ledger_path: Path,
        policy: Optional[WritePolicy] = None,
    ) -> None:
        self.registry = PluginRegistry()
        self.ledger = SendLedger(ledger_path)
        self.policy = policy or WritePolicy()
        self._listeners_lock = threading.RLock()
        self._listeners: List[Callable[[ContextEvent], None]] = []

    # --- Lifecycle & Event Bus ---

    def register_plugin(self, plugin: ContextPlugin, *, enabled: bool = True) -> None:
        self.registry.register(plugin, enabled=enabled)

    def start(self) -> None:
        self.registry.start_all(self.emit)

    def stop(self) -> None:
        self.registry.stop_all()

    def subscribe(self, listener: Callable[[ContextEvent], None]) -> Callable[[], None]:
        with self._listeners_lock:
            self._listeners.append(listener)

        def _unsubscribe() -> None:
            with self._listeners_lock:
                if listener in self._listeners:
                    self._listeners.remove(listener)

        return _unsubscribe

    def emit(self, event: ContextEvent) -> None:
        with self._listeners_lock:
            listeners = list(self._listeners)
        for fn in listeners:
            try:
                fn(event)
            except Exception:
                pass

    # --- Plugin introspection ---

    def list_plugins(self) -> List[Dict[str, Any]]:
        return self.registry.list_status()

    def toggle_plugin(self, plugin_id: str, enabled: bool) -> Dict[str, Any]:
        self.registry.set_enabled(plugin_id, enabled, emit=self.emit)
        for entry in self.registry.list_status():
            if entry["manifest"]["id"] == plugin_id:  # type: ignore[index]
                return entry
        raise PluginError(f"unknown plugin: {plugin_id}", code="plugin_not_found")

    # --- Unified Read APIs ---

    def list_conversations(
        self,
        *,
        source: Optional[str] = None,
        query: str = "",
        limit: int = 50,
        offset: int = 0,
    ) -> List[Conversation]:
        plugins = self._select_read_plugins(source)
        if len(plugins) == 1:
            return plugins[0].list_conversations(query=query, limit=limit, offset=offset)
        merged: List[Conversation] = []
        per_source = max(limit + offset, 50)
        for plugin in plugins:
            try:
                merged.extend(plugin.list_conversations(query=query, limit=per_source, offset=0))
            except Exception:
                continue
        merged.sort(key=lambda c: (c.pinned, c.updated_at_ms), reverse=True)
        return merged[offset : offset + limit]

    def list_messages(
        self,
        conversation_ref: str,
        *,
        source: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
    ) -> List[Message]:
        if conversation_ref.startswith("urn:op:"):
            parsed_source, _entity, native_id = parse_urn(conversation_ref)
            source = source or parsed_source
            conv_id = native_id
        else:
            conv_id = conversation_ref
        if not source:
            raise PluginError("source is required when conversation_ref is not a URN", code="invalid_params")
        plugin = self.registry.require(source)
        if not isinstance(plugin, ReadCapability):
            raise PluginError(f"plugin {source} does not support read", code="unsupported_capability")
        return plugin.list_messages(conv_id, limit=limit, offset=offset)

    def list_contacts(
        self,
        *,
        source: Optional[str] = None,
        query: str = "",
        limit: int = 50,
    ) -> List[Contact]:
        plugins = self._select_read_plugins(source)
        out: List[Contact] = []
        for plugin in plugins:
            try:
                out.extend(plugin.list_contacts(query=query, limit=limit))
            except Exception:
                continue
        return out[:limit]

    def _select_read_plugins(self, source: Optional[str]) -> List[ReadCapability]:
        if source and source != "all":
            plugin = self.registry.require(source)
            if not self.registry.is_enabled(source):
                return []
            if not isinstance(plugin, ReadCapability):
                raise PluginError(f"plugin {source} does not support read", code="unsupported_capability")
            return [plugin]
        return [p for p in self.registry.active_plugins() if isinstance(p, ReadCapability)]

    # --- Unified Memory APIs ---

    def remember(self, item: MemoryItem, *, source: Optional[str] = None) -> MemoryItem:
        plugin = self._select_memory_plugin(source)
        saved = plugin.remember(item)
        self.emit(
            ContextEvent(
                event_id=f"evt_{uuid4().hex[:12]}",
                source=plugin.manifest().id,  # type: ignore[attr-defined]
                event_type="memory.updated",
                timestamp_ms=int(time.time() * 1000),
                payload={"memory_id": saved.id, "kind": saved.kind, "title": saved.title},
            )
        )
        return saved

    def recall(
        self,
        query: str,
        *,
        limit: int = 20,
        kinds: Optional[Sequence[str]] = None,
        source: Optional[str] = None,
    ) -> List[MemoryHit]:
        plugins: List[MemoryCapability]
        if source:
            p = self.registry.require(source)
            if not isinstance(p, MemoryCapability):
                raise PluginError(f"plugin {source} does not support memory", code="unsupported_capability")
            plugins = [p]
        else:
            plugins = [p for p in self.registry.active_plugins() if isinstance(p, MemoryCapability)]
        hits: List[MemoryHit] = []
        for plugin in plugins:
            hits.extend(plugin.recall(query, limit=limit, kinds=kinds))
        hits.sort(key=lambda h: h.score, reverse=True)
        return hits[:limit]

    def _select_memory_plugin(self, source: Optional[str]) -> MemoryCapability:
        if source:
            p = self.registry.require(source)
            if not isinstance(p, MemoryCapability):
                raise PluginError(f"plugin {source} does not support memory", code="unsupported_capability")
            return p
        for p in self.registry.active_plugins():
            if isinstance(p, MemoryCapability):
                return p
        raise PluginError("no active memory plugin registered", code="no_memory_plugin")

    # --- Controlled Write APIs + Approval Gate ---

    def request_action(
        self,
        *,
        source: str,
        action: str,
        args: Dict[str, Any],
        idempotency_key: Optional[str] = None,
        bypass_confirm: bool = False,
    ) -> ActionResult:
        plugin = self.registry.require(source)
        if not self.registry.is_enabled(source):
            raise PluginError(f"plugin {source} is disabled", code="plugin_disabled")
        if not isinstance(plugin, WriteCapability):
            raise PolicyDeniedError(f"plugin {source} is strictly read-only")

        key = idempotency_key or f"act_{uuid4().hex[:16]}"
        preview = plugin.describe_action(action, args)
        decision = "allow_whitelist" if bypass_confirm else self.policy.evaluate(source, action, preview.target)
        if decision == "deny":
            raise PolicyDeniedError(f"action {source}.{action} denied by policy")

        if decision == "confirm":
            record = self.ledger.create_approval(
                source=source,
                action=action,
                target=preview.target,
                summary=preview.summary,
                args=args,
                idempotency_key=key,
            )
            raise ApprovalRequiredError(
                f"需要人工确认后才可执行：{preview.summary}",
                approval_id=record.approval_id,
            )

        return self._execute_with_ledger(plugin, source=source, action=action, args=args, key=key)

    def list_approvals(self, *, status: Optional[str] = None, limit: int = 50) -> List[ApprovalRecord]:
        return self.ledger.list_approvals(status=status, limit=limit)

    def approve_action(self, approval_id: str) -> ApprovalRecord:
        record = self.ledger.get_approval(approval_id)
        if record is None:
            raise PluginError(f"unknown approval: {approval_id}", code="not_found")
        if record.status != "pending":
            return record
        plugin = self.registry.require(record.source)
        if not isinstance(plugin, WriteCapability):
            raise PolicyDeniedError(f"plugin {record.source} is strictly read-only")
        try:
            result = self._execute_with_ledger(
                plugin,
                source=record.source,
                action=record.action,
                args=record.args,
                key=record.idempotency_key,
            )
            status = "executed" if result.ok else "failed"
            updated = self.ledger.mark_approval(approval_id, status=status, result=result.to_dict())
            assert updated is not None
            return updated
        except Exception as exc:
            updated = self.ledger.mark_approval(approval_id, status="failed", result={"ok": False, "error": str(exc)})
            assert updated is not None
            return updated

    def reject_action(self, approval_id: str) -> ApprovalRecord:
        record = self.ledger.get_approval(approval_id)
        if record is None:
            raise PluginError(f"unknown approval: {approval_id}", code="not_found")
        if record.status != "pending":
            return record
        updated = self.ledger.mark_approval(approval_id, status="rejected", result={"ok": False, "rejected": True})
        assert updated is not None
        return updated

    def _execute_with_ledger(
        self,
        plugin: WriteCapability,
        *,
        source: str,
        action: str,
        args: Dict[str, Any],
        key: str,
    ) -> ActionResult:
        existing = self.ledger.claim(key, source=source, action=action)
        if existing is not None:
            if existing["status"] == "sent":
                return ActionResult(
                    ok=True,
                    source=source,
                    action=action,
                    message_ref=str(existing.get("message_ref") or ""),
                    text="已发出（幂等复用）",
                    idempotent_replay=True,
                    meta=existing.get("result") or {},
                )
            raise PluginError("写操作结果未确认，为防止重复发送已拒绝重试，请核对目标端状态。", code="ambiguous_send")
        try:
            result = plugin.execute_action(action, args, idempotency_key=key)
        except Exception:
            self.ledger.release(key)
            raise
        if result.ok:
            self.ledger.finish(key, message_ref=result.message_ref, result=result.to_dict())
        else:
            self.ledger.release(key)
        return result
