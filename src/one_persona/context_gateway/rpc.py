"""Unix-socket RPC bridge exposing L4 ContextGateway + L5 Plugins from contextd (Process 1)."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, Optional

from one_persona.core.config import ConfigPaths
from one_persona.core.errors import ApprovalRequiredError, OnePersonaError
from one_persona.core.models import MemoryItem
from one_persona.plugins.im_shadow_lark.plugin import ImShadowLarkPlugin
from one_persona.plugins.im_shadow_wechat.plugin import ImShadowWechatPlugin
from one_persona.plugins.memory_local.plugin import MemoryLocalPlugin

from .gateway import ContextGateway

GATEWAY_METHODS = (
    "gateway_plugins",
    "gateway_plugin_toggle",
    "gateway_conversations",
    "gateway_messages",
    "gateway_contacts",
    "gateway_memory_recall",
    "gateway_memory_remember",
    "gateway_approvals",
    "gateway_action_request",
    "gateway_action_approve",
    "gateway_action_reject",
)


def build_default_gateway(state_dir: Path, *, start_plugins: bool = True) -> ContextGateway:
    paths = ConfigPaths.from_state_dir(state_dir)
    gateway = ContextGateway(ledger_path=paths.send_ledger_db)
    gateway.register_plugin(ImShadowLarkPlugin(enable_write=True), enabled=True)
    gateway.register_plugin(ImShadowWechatPlugin(), enabled=True)
    gateway.register_plugin(MemoryLocalPlugin(paths.state_dir / "memory.sqlite3"), enabled=True)
    if start_plugins:
        gateway.start()
    return gateway


def validate_gateway_request(request: Dict[str, Any]) -> Dict[str, Any]:
    method = request["method"]
    out: Dict[str, Any] = {"method": method}
    for key in (
        "plugin_id",
        "enabled",
        "source",
        "query",
        "limit",
        "offset",
        "conversation",
        "kinds",
        "item",
        "status",
        "action",
        "args",
        "idempotency_key",
        "bypass_confirm",
        "approval_id",
    ):
        if key in request:
            out[key] = request[key]
    return out


def dispatch_gateway(gateway: ContextGateway, request: Dict[str, Any]) -> Dict[str, Any]:
    method = request["method"]
    try:
        if method == "gateway_plugins":
            return {"ok": True, "result": {"plugins": gateway.list_plugins()}}

        if method == "gateway_plugin_toggle":
            pid = str(request.get("plugin_id") or "").strip()
            enabled = bool(request.get("enabled", True))
            return {"ok": True, "result": {"plugin": gateway.toggle_plugin(pid, enabled)}}

        if method == "gateway_conversations":
            source = request.get("source")
            query = str(request.get("query") or "")
            limit = max(1, min(200, int(request.get("limit") or 50)))
            offset = max(0, int(request.get("offset") or 0))
            items = gateway.list_conversations(source=source, query=query, limit=limit, offset=offset)
            return {"ok": True, "result": {"conversations": [c.to_dict() for c in items]}}

        if method == "gateway_messages":
            conv = str(request.get("conversation") or "").strip()
            source = request.get("source")
            limit = max(1, min(200, int(request.get("limit") or 50)))
            offset = max(0, int(request.get("offset") or 0))
            msgs = gateway.list_messages(conv, source=source, limit=limit, offset=offset)
            return {"ok": True, "result": {"messages": [m.to_dict() for m in msgs]}}

        if method == "gateway_contacts":
            source = request.get("source")
            query = str(request.get("query") or "")
            limit = max(1, min(200, int(request.get("limit") or 50)))
            contacts = gateway.list_contacts(source=source, query=query, limit=limit)
            return {"ok": True, "result": {"contacts": [c.to_dict() for c in contacts]}}

        if method == "gateway_memory_recall":
            query = str(request.get("query") or "")
            limit = max(1, min(100, int(request.get("limit") or 20)))
            kinds = request.get("kinds")
            source = request.get("source")
            hits = gateway.recall(query, limit=limit, kinds=kinds, source=source)
            return {"ok": True, "result": {"hits": [h.to_dict() for h in hits]}}

        if method == "gateway_memory_remember":
            raw = request.get("item") or {}
            item = MemoryItem(
                id=str(raw.get("id") or ""),
                kind=str(raw.get("kind") or "fact"),  # type: ignore[arg-type]
                title=str(raw.get("title") or "").strip() or "未命名记忆",
                content=str(raw.get("content") or ""),
                sources=list(raw.get("sources") or []),
                tags=list(raw.get("tags") or []),
                meta=dict(raw.get("meta") or {}),
            )
            saved = gateway.remember(item, source=request.get("source"))
            return {"ok": True, "result": {"item": saved.to_dict()}}

        if method == "gateway_approvals":
            status = request.get("status")
            limit = max(1, min(100, int(request.get("limit") or 50)))
            items = gateway.list_approvals(status=status, limit=limit)
            return {"ok": True, "result": {"approvals": [a.to_dict() for a in items]}}

        if method == "gateway_action_request":
            res = gateway.request_action(
                source=str(request.get("source") or ""),
                action=str(request.get("action") or ""),
                args=dict(request.get("args") or {}),
                idempotency_key=request.get("idempotency_key"),
                bypass_confirm=bool(request.get("bypass_confirm", False)),
            )
            return {"ok": True, "result": res.to_dict()}

        if method == "gateway_action_approve":
            aid = str(request.get("approval_id") or "")
            rec = gateway.approve_action(aid)
            return {"ok": True, "result": {"approval": rec.to_dict()}}

        if method == "gateway_action_reject":
            aid = str(request.get("approval_id") or "")
            rec = gateway.reject_action(aid)
            return {"ok": True, "result": {"approval": rec.to_dict()}}

        return {"ok": False, "error": "unknown_gateway_method"}
    except ApprovalRequiredError as exc:
        return {
            "ok": False,
            "error": exc.code,
            "message": str(exc),
            "approval_id": exc.approval_id,
        }
    except OnePersonaError as exc:
        return {"ok": False, "error": exc.code, "message": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
