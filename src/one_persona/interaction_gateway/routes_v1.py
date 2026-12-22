"""L2 Interaction Gateway /api/v1/* route handlers (Context Gateway + Agents + Scenarios)."""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional, Tuple
from urllib.parse import unquote

from one_persona.context_gateway.daemon import call_service
from one_persona.context_gateway.gateway import ContextGateway
from one_persona.context_gateway.rpc import dispatch_gateway
from one_persona.orchestration.agents.runtimes import AgentRuntimeRegistry
from one_persona.orchestration.scenarios.scheduler import ScenarioScheduler


class V1Router:
    """Handles /api/v1/* requests by forwarding context calls to contextd (Process 1)
    or an injected in-process ContextGateway (for testing/standalone mode)."""

    def __init__(
        self,
        *,
        socket_path: Any = None,
        gateway: Optional[ContextGateway] = None,
        runtimes: Optional[AgentRuntimeRegistry] = None,
        scheduler: Optional[ScenarioScheduler] = None,
    ) -> None:
        self.socket_path = socket_path
        self.gateway = gateway
        self.runtimes = runtimes or AgentRuntimeRegistry.with_defaults()
        self.scheduler = scheduler

    def _gw_call(self, payload: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        if self.gateway is not None:
            reply = dispatch_gateway(self.gateway, payload)
            if reply.get("ok"):
                return 200, {"ok": True, **(reply.get("result") or {})}
            err = str(reply.get("error") or "gateway_error")
            status = 202 if err == "approval_required" else (404 if err in ("plugin_not_found", "not_found") else 400)
            return status, reply

        try:
            result = call_service(self.socket_path, payload)
        except OSError as exc:
            return 503, {"ok": False, "error": f"contextd_unavailable: {exc}"}
        except ValueError as exc:
            err = str(exc)
            status = 202 if err == "approval_required" else (404 if err in ("plugin_not_found", "not_found") else 400)
            return status, {"ok": False, "error": err}
        if isinstance(result, dict):
            return 200, {"ok": True, **result}
        return 200, {"ok": True, "result": result}

    def handle_get(self, path: str, query: Dict[str, list[str]]) -> Optional[Tuple[int, Dict[str, Any]]]:
        if not path.startswith("/api/v1/"):
            return None

        if path == "/api/v1/health":
            code, plugins_res = self._gw_call({"method": "gateway_plugins"})
            return 200, {
                "ok": code == 200,
                "architecture": "dual-process",
                "layers": ["clients", "interaction-gateway", "orchestration", "context-gateway", "plugins"],
                "plugins": plugins_res.get("plugins", []) if code == 200 else [],
                "runtimes": self.runtimes.list_runtimes(),
            }

        if path == "/api/v1/plugins":
            return self._gw_call({"method": "gateway_plugins"})

        if path == "/api/v1/conversations":
            source = query.get("source", [None])[0]
            q = query.get("q", [""])[0]
            limit = int(query.get("limit", ["50"])[0])
            offset = int(query.get("offset", ["0"])[0])
            return self._gw_call({
                "method": "gateway_conversations",
                "source": source,
                "query": q,
                "limit": limit,
                "offset": offset,
            })

        if path == "/api/v1/messages":
            conv = query.get("conversation", [""])[0]
            source = query.get("source", [None])[0]
            limit = int(query.get("limit", ["50"])[0])
            offset = int(query.get("offset", ["0"])[0])
            if not conv:
                return 400, {"ok": False, "error": "missing_conversation"}
            return self._gw_call({
                "method": "gateway_messages",
                "conversation": conv,
                "source": source,
                "limit": limit,
                "offset": offset,
            })

        if path.startswith("/api/v1/conversations/") and path.endswith("/messages"):
            mid = path.removeprefix("/api/v1/conversations/").removesuffix("/messages")
            parts = mid.split("/", 1)
            limit = int(query.get("limit", ["50"])[0])
            offset = int(query.get("offset", ["0"])[0])
            if len(parts) == 2:
                source, conv_id = unquote(parts[0]), unquote(parts[1])
            else:
                source, conv_id = None, unquote(parts[0])
            return self._gw_call({
                "method": "gateway_messages",
                "conversation": conv_id,
                "source": source,
                "limit": limit,
                "offset": offset,
            })

        if path == "/api/v1/contacts":
            return self._gw_call({
                "method": "gateway_contacts",
                "source": query.get("source", [None])[0],
                "query": query.get("q", [""])[0],
                "limit": int(query.get("limit", ["50"])[0]),
            })

        if path == "/api/v1/memory":
            kinds = [k for k in query.get("kind", []) if k] or None
            return self._gw_call({
                "method": "gateway_memory_recall",
                "query": query.get("q", [""])[0],
                "limit": int(query.get("limit", ["20"])[0]),
                "kinds": kinds,
            })

        if path == "/api/v1/approvals":
            return self._gw_call({
                "method": "gateway_approvals",
                "status": query.get("status", [None])[0],
                "limit": int(query.get("limit", ["50"])[0]),
            })

        if path == "/api/v1/agents/runtimes":
            return 200, {"ok": True, "runtimes": self.runtimes.list_runtimes()}

        if path == "/api/v1/scenarios/schedules":
            tasks = [t.to_dict() for t in self.scheduler.list_tasks()] if self.scheduler else []
            return 200, {"ok": True, "schedules": tasks}

        return 404, {"ok": False, "error": "v1_not_found"}

    def handle_post(self, path: str, body: Dict[str, Any]) -> Optional[Tuple[int, Dict[str, Any]]]:
        if not path.startswith("/api/v1/"):
            return None
        if not isinstance(body, dict):
            return 400, {"ok": False, "error": "invalid_json_object"}

        if path.startswith("/api/v1/plugins/") and path.endswith("/toggle"):
            pid = unquote(path.removeprefix("/api/v1/plugins/").removesuffix("/toggle"))
            return self._gw_call({
                "method": "gateway_plugin_toggle",
                "plugin_id": pid,
                "enabled": bool(body.get("enabled", True)),
            })

        if path == "/api/v1/memory":
            return self._gw_call({"method": "gateway_memory_remember", "item": body})

        if path == "/api/v1/actions":
            return self._gw_call({
                "method": "gateway_action_request",
                "source": body.get("source"),
                "action": body.get("action"),
                "args": body.get("args") or {},
                "idempotency_key": body.get("idempotency_key"),
                "bypass_confirm": bool(body.get("bypass_confirm", False)),
            })

        if path.startswith("/api/v1/approvals/") and path.endswith("/approve"):
            aid = unquote(path.removeprefix("/api/v1/approvals/").removesuffix("/approve"))
            return self._gw_call({"method": "gateway_action_approve", "approval_id": aid})

        if path.startswith("/api/v1/approvals/") and path.endswith("/reject"):
            aid = unquote(path.removeprefix("/api/v1/approvals/").removesuffix("/reject"))
            return self._gw_call({"method": "gateway_action_reject", "approval_id": aid})

        if path == "/api/v1/scenarios/schedules":
            if self.scheduler is None:
                return 503, {"ok": False, "error": "scheduler_unavailable"}
            task = self.scheduler.create(
                name=str(body.get("name") or ""),
                scenario=str(body.get("scenario") or "curator.flush"),
                interval_seconds=int(body.get("interval_seconds") or 3600),
                params=dict(body.get("params") or {}),
                enabled=bool(body.get("enabled", True)),
            )
            return 200, {"ok": True, "schedule": task.to_dict()}

        if path == "/api/v1/scenarios/schedules/delete":
            if self.scheduler is None:
                return 503, {"ok": False, "error": "scheduler_unavailable"}
            deleted = self.scheduler.delete(str(body.get("id") or ""))
            return 200, {"ok": True, "deleted": deleted}

        return 404, {"ok": False, "error": "v1_not_found"}
