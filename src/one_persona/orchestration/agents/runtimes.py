"""L3 Orchestration · Agent Cluster runtime registry (codex, claude, orca, agy, dsh, cli, llm)."""

from __future__ import annotations

from dataclasses import dataclass, field
import shutil
import subprocess
from typing import Any, Callable, Dict, List, Optional, Set


@dataclass
class CliAgentRuntime:
    """Generic CLI-backed agent runtime adapter (codex / claude / orca / agy / dsh / custom)."""

    id: str
    name: str
    command: List[str]
    capabilities: Set[str] = field(default_factory=lambda: {"chat", "code", "cli"})
    description: str = ""

    def available(self) -> bool:
        return bool(self.command and shutil.which(self.command[0]))

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "command": self.command[0] if self.command else "",
            "available": self.available(),
            "capabilities": sorted(self.capabilities),
            "description": self.description,
        }

    def run_turn(
        self,
        *,
        session_id: str,
        prompt: str,
        system_prompt: str = "",
        context: Optional[Dict[str, Any]] = None,
        on_delta: Optional[Callable[[str], None]] = None,
        timeout: int = 180,
    ) -> Dict[str, Any]:
        if not self.available():
            raise RuntimeError(f"agent runtime {self.id} ({self.command[0]}) is not installed")
        full_prompt = f"{system_prompt}\n\n{prompt}".strip() if system_prompt else prompt
        proc = subprocess.run(
            self.command,
            input=full_prompt,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        out = (proc.stdout or "").strip()
        if proc.returncode != 0:
            err = (proc.stderr or out or f"exit {proc.returncode}").strip()
            raise RuntimeError(f"{self.id} failed: {err[:400]}")
        if on_delta and out:
            on_delta(out)
        return {"ok": True, "runtime": self.id, "session_id": session_id, "text": out}


class AgentRuntimeRegistry:
    def __init__(self) -> None:
        self._runtimes: Dict[str, CliAgentRuntime] = {}

    def register(self, runtime: CliAgentRuntime) -> None:
        self._runtimes[runtime.id] = runtime

    def get(self, runtime_id: str) -> Optional[CliAgentRuntime]:
        return self._runtimes.get(runtime_id)

    def list_runtimes(self) -> List[Dict[str, Any]]:
        return [rt.to_dict() for rt in self._runtimes.values()]

    @classmethod
    def with_defaults(cls) -> "AgentRuntimeRegistry":
        reg = cls()
        defaults = [
            CliAgentRuntime("codex", "Codex CLI", ["codex", "exec"], {"chat", "code", "tools"}, "OpenAI Codex CLI"),
            CliAgentRuntime("claude", "Claude Code", ["claude", "-p"], {"chat", "code", "tools"}, "Anthropic Claude Code CLI"),
            CliAgentRuntime("orca", "Orca CLI", ["orca"], {"orchestration", "code", "worktree"}, "Orca workspace orchestrator"),
            CliAgentRuntime("agy", "Antigravity CLI", ["agy"], {"chat", "code", "tools"}, "Antigravity CLI"),
            CliAgentRuntime("dsh", "DSH", ["dsh"], {"ops", "cli"}, "Devbox shell runner"),
        ]
        for rt in defaults:
            reg.register(rt)
        return reg
