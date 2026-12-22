"""Plugin registry managing ContextPlugin lifecycle and health."""

from __future__ import annotations

import threading
from typing import Dict, List, Optional

from one_persona.core.errors import PluginError
from one_persona.core.models import HealthStatus, PluginManifest
from one_persona.core.protocols import ContextPlugin, EventSink


class PluginRegistry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._plugins: Dict[str, ContextPlugin] = {}
        self._enabled: Dict[str, bool] = {}
        self._started: set[str] = set()

    def register(self, plugin: ContextPlugin, *, enabled: bool = True) -> PluginManifest:
        manifest = plugin.manifest()
        with self._lock:
            self._plugins[manifest.id] = plugin
            self._enabled[manifest.id] = enabled
        return manifest

    def unregister(self, plugin_id: str) -> None:
        with self._lock:
            plugin = self._plugins.pop(plugin_id, None)
            self._enabled.pop(plugin_id, None)
            was_started = plugin_id in self._started
            self._started.discard(plugin_id)
        if plugin is not None and was_started:
            try:
                plugin.stop()
            except Exception:
                pass

    def get(self, plugin_id: str) -> Optional[ContextPlugin]:
        with self._lock:
            return self._plugins.get(plugin_id)

    def require(self, plugin_id: str) -> ContextPlugin:
        plugin = self.get(plugin_id)
        if plugin is None:
            raise PluginError(f"unknown plugin: {plugin_id}", code="plugin_not_found")
        return plugin

    def is_enabled(self, plugin_id: str) -> bool:
        with self._lock:
            return bool(self._enabled.get(plugin_id, False))

    def set_enabled(self, plugin_id: str, enabled: bool, *, emit: Optional[EventSink] = None) -> None:
        with self._lock:
            plugin = self._plugins.get(plugin_id)
            if plugin is None:
                raise PluginError(f"unknown plugin: {plugin_id}", code="plugin_not_found")
            self._enabled[plugin_id] = enabled
            started = plugin_id in self._started
        if enabled and not started and emit is not None:
            plugin.start(emit)
            with self._lock:
                self._started.add(plugin_id)
        elif not enabled and started:
            try:
                plugin.stop()
            finally:
                with self._lock:
                    self._started.discard(plugin_id)

    def start_all(self, emit: EventSink) -> None:
        with self._lock:
            items = [(pid, p) for pid, p in self._plugins.items() if self._enabled.get(pid) and pid not in self._started]
        for pid, plugin in items:
            plugin.start(emit)
            with self._lock:
                self._started.add(pid)

    def stop_all(self) -> None:
        with self._lock:
            items = [(pid, self._plugins[pid]) for pid in list(self._started) if pid in self._plugins]
            self._started.clear()
        for _pid, plugin in items:
            try:
                plugin.stop()
            except Exception:
                pass

    def active_plugins(self) -> List[ContextPlugin]:
        with self._lock:
            return [p for pid, p in self._plugins.items() if self._enabled.get(pid)]

    def list_status(self) -> List[Dict[str, object]]:
        with self._lock:
            items = list(self._plugins.items())
            enabled_map = dict(self._enabled)
            started_set = set(self._started)
        out: List[Dict[str, object]] = []
        for pid, plugin in items:
            manifest = plugin.manifest()
            try:
                health = plugin.health()
            except Exception as exc:
                health = HealthStatus(state="error", error=str(exc))
            out.append({
                "manifest": manifest.to_dict(),
                "enabled": enabled_map.get(pid, False),
                "running": pid in started_set,
                "health": health.to_dict(),
            })
        return out
