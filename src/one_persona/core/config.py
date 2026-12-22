"""Centralized path & environment resolution for one-persona."""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
from typing import Optional


def repo_root() -> Path:
    """Return the repository root containing pyproject.toml and web/."""
    here = Path(__file__).resolve()
    for parent in (here.parent.parent.parent.parent, here.parent.parent.parent):
        if (parent / "pyproject.toml").is_file() or (parent / "web").is_dir():
            return parent
    return here.parent.parent.parent


def web_root() -> Path:
    root = repo_root()
    if (root / "web").is_dir():
        return root / "web"
    return root / "prototypes"


def default_state_dir() -> Path:
    raw = os.environ.get("ONE_PERSONA_HOME") or str(Path.home() / ".one-persona")
    return Path(raw).expanduser()


def discover_imshadow_root() -> Optional[Path]:
    """Locate an installed or sibling im-shadow repository."""
    candidates = [
        os.environ.get("IMSHADOW_ROOT"),
        str(repo_root().parent / "im-shadow"),
        str(Path.home() / "code" / "personal" / "im-shadow"),
    ]
    for raw in candidates:
        if not raw:
            continue
        p = Path(raw).expanduser()
        if (p / "im_shadow").is_dir() and (p / "lark").is_dir():
            return p
    return None


@dataclass(frozen=True)
class ConfigPaths:
    state_dir: Path
    context_socket: Path
    dashboard_dir: Path
    send_ledger_db: Path
    plugins_config: Path

    @classmethod
    def from_state_dir(cls, state_dir: Optional[Path] = None) -> "ConfigPaths":
        base = (state_dir or default_state_dir()).expanduser()
        return cls(
            state_dir=base,
            context_socket=base / "service.sock",
            dashboard_dir=base / "dashboard",
            send_ledger_db=base / "send_ledger.sqlite3",
            plugins_config=base / "plugins.json",
        )
