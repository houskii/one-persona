"""Write-action policy gate (confirm / allow_whitelist / deny)."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, Literal, Set

PolicyMode = Literal["confirm", "allow_whitelist", "deny"]


@dataclass
class WritePolicy:
    default_mode: PolicyMode = "confirm"
    action_modes: Dict[str, PolicyMode] = field(default_factory=dict)
    whitelist_targets: Set[str] = field(default_factory=set)

    def evaluate(self, source: str, action: str, target: str = "") -> PolicyMode:
        key = f"{source}.{action}"
        mode = self.action_modes.get(key) or self.action_modes.get(action) or self.default_mode
        if mode == "allow_whitelist":
            if target and (target in self.whitelist_targets or f"{source}:{target}" in self.whitelist_targets):
                return "allow_whitelist"
            return "confirm"
        return mode

    def to_dict(self) -> Dict[str, Any]:
        return {
            "default_mode": self.default_mode,
            "action_modes": dict(self.action_modes),
            "whitelist_targets": sorted(self.whitelist_targets),
        }
