"""Unified CLI entrypoint for one-persona (contextd, server, plugins, auth, deploy, legacy commands)."""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
from typing import List, Optional

from one_persona.core.config import ConfigPaths, discover_imshadow_root


def _run_imshadow_auth(args: List[str]) -> int:
    root = discover_imshadow_root()
    if root is None:
        print("未找到 im-shadow 仓库，请设置环境变量 IMSHADOW_ROOT 或安装 im-shadow。", file=sys.stderr)
        return 1
    env = dict(os.environ)
    extra_paths = [str(root), str(root / "lark"), str(root / "wechat")]
    env["PYTHONPATH"] = os.pathsep.join(extra_paths + ([env["PYTHONPATH"]] if env.get("PYTHONPATH") else []))
    cmd = [sys.executable, "-m", "im_shadow.cli", "auth", *args]
    return subprocess.call(cmd, env=env)


def _cmd_plugins(args: List[str]) -> int:
    from one_persona.context_gateway.daemon import call_service

    paths = ConfigPaths.from_state_dir()
    if args and args[0] in ("enable", "disable") and len(args) >= 2:
        enabled = args[0] == "enable"
        res = call_service(paths.context_socket, {
            "method": "gateway_plugin_toggle",
            "plugin_id": args[1],
            "enabled": enabled,
        })
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    res = call_service(paths.context_socket, {"method": "gateway_plugins"})
    plugins = res.get("plugins") if isinstance(res, dict) else []
    for entry in plugins or []:
        m = entry["manifest"]
        h = entry["health"]
        mode = "read-only" if m.get("readonly") else "read+write"
        state = h.get("state", "unknown")
        account = h.get("account") or ""
        print(f"{m['id']:<20} {m['kind']:<8} {mode:<11} {state:<14} {account}")
        for hint in h.get("guide") or []:
            print(f"  ↳ {hint}")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args:
        cmd = args[0]
        if cmd in ("contextd",):
            from one_persona.context_gateway import daemon
            sys.argv = [sys.argv[0], "serve", *args[1:]]
            return daemon.main() or 0
        if cmd in ("server", "dashboard"):
            from one_persona.interaction_gateway import server
            sys.argv = [sys.argv[0], *args[1:]]
            return server.main() or 0
        if cmd == "plugins":
            return _cmd_plugins(args[1:])
        if cmd == "auth":
            return _run_imshadow_auth(args[1:])
        if cmd == "deploy":
            from one_persona.cli import devbox_deploy
            sys.argv = [sys.argv[0], *args[1:]]
            return devbox_deploy.main() or 0

    from one_persona.context_gateway import daemon
    sys.argv = [sys.argv[0], *args]
    return daemon.main() or 0


if __name__ == "__main__":
    raise SystemExit(main())
