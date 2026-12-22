#!/usr/bin/env python3
"""Safe state snapshot, unit generation, and devbox migration helper for Persona."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import urllib.error
import urllib.request

import one_persona.orchestration.agents.ama as ama
from one_persona.context_gateway.daemon import DEFAULT_URL, web_id


from one_persona.core.config import repo_root
HERE = repo_root()
DEFAULT_LOCAL_STATE = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser()
DEFAULT_DASHBOARD_PLIST = Path.home() / "Library" / "LaunchAgents" / "local.persona.dashboard.plist"
DEFAULT_MESSENGER_PLIST = Path.home() / "Library" / "LaunchAgents" / "local.persona.messenger.plist"
DEFAULT_TUNNEL_PLIST = Path.home() / "Library" / "LaunchAgents" / "local.persona.devbox-tunnel.plist"
DEFAULT_PORT = 18865
DEFAULT_REMOTE_HOST = os.environ.get("ONE_PERSONA_REMOTE_HOST", "devbox")
DEFAULT_REMOTE_HOME = os.environ.get("ONE_PERSONA_REMOTE_HOME", "/home/user")
DEFAULT_REMOTE_REPO = os.environ.get("ONE_PERSONA_REMOTE_REPO", "/home/user/code/one-persona")
DEFAULT_REMOTE_WORKDIR = os.environ.get("ONE_PERSONA_REMOTE_WORKDIR", "/home/user/code")
SKIP_TOP_LEVEL = {"browser", "cache", "push-events.sqlite3"}
SKIP_SUFFIXES = (".lock", "-wal", "-shm", ".log", ".sock")


def write_private_file(path, data):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    raw = data.encode("utf-8") if isinstance(data, str) else data
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
        os.replace(temp, path)
        os.chmod(path, 0o600)
    except Exception:
        if temp.exists():
            temp.unlink()
        raise


def sqlite_backup(source, destination):
    """Create a consistent standalone SQLite copy (checkpointing WAL) with 0o600 permissions."""
    source, destination = Path(source), Path(destination)
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(destination.parent, 0o700)
    temp = destination.with_name(f".{destination.name}.{os.getpid()}.tmp")
    if temp.exists():
        temp.unlink()
    try:
        with closing(sqlite3.connect(str(source), timeout=15)) as src, \
                closing(sqlite3.connect(str(temp), timeout=15)) as dst:
            src.backup(dst)
            check = dst.execute("PRAGMA quick_check").fetchone()
            if not check or check[0] != "ok":
                raise ValueError(f"sqlite_quick_check_failed:{source.name}:{check}")
        os.chmod(temp, 0o600)
        os.replace(temp, destination)
    except Exception:
        if temp.exists():
            temp.unlink()
        raise


def rewrite_ama_config(config, *, remote_workdir=DEFAULT_REMOTE_WORKDIR):
    """Rewrite macOS /Users/... workdirs in ama.json rules to the Linux devbox workspace."""
    updated = json.loads(json.dumps(config))
    rewritten = []
    for rule in updated.get("rules") or []:
        if not isinstance(rule, dict):
            continue
        workdir = (rule.get("workdir") or "").strip()
        if workdir.startswith("/Users/"):
            old = workdir
            rule["workdir"] = remote_workdir
            rewritten.append({"rule_id": rule.get("id"), "from": old, "to": remote_workdir})
    validated = ama.validate_config(updated)
    return validated, rewritten


def snapshot_local_state(source_dir, staging_dir, *, remote_workdir=DEFAULT_REMOTE_WORKDIR):
    """Copy persistent Persona state into staging_dir using consistent SQLite backups."""
    source_dir, staging_dir = Path(source_dir).expanduser(), Path(staging_dir).expanduser()
    if not source_dir.is_dir():
        raise ValueError(f"source_state_not_found:{source_dir}")
    src_resolved = source_dir.resolve()
    dst_resolved = staging_dir.resolve()
    if dst_resolved == src_resolved or dst_resolved.is_relative_to(src_resolved) or src_resolved.is_relative_to(dst_resolved):
        raise ValueError("staging_dir_overlaps_source_dir")
    staging_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(staging_dir, 0o700)

    databases = []
    files = []
    rewritten_rules = []
    skipped = []

    def record_db(src, rel):
        dst = staging_dir / rel
        sqlite_backup(src, dst)
        databases.append({"path": str(rel), "bytes": dst.stat().st_size})

    def record_file(src, rel, content=None):
        dst = staging_dir / rel
        raw = src.read_bytes() if content is None else content
        write_private_file(dst, raw)
        files.append({"path": str(rel), "bytes": dst.stat().st_size})

    # Recursively back up all persistent .sqlite3 files anywhere under source_dir (including top-level
    # sends.sqlite3, watch-*.sqlite3, account-history/*.sqlite3, and dashboard/<scope>/<coverage>/*.sqlite3),
    # while skipping browser/, cache/, disposable push-events.sqlite3, locks, WAL/SHM, logs, sockets, api.json.
    for root, dirs, filenames in os.walk(source_dir):
        root_path = Path(root)
        rel_root = root_path.relative_to(source_dir)
        if rel_root == Path("."):
            pruned = []
            for d in sorted(dirs):
                if d in SKIP_TOP_LEVEL:
                    skipped.append(d)
                else:
                    pruned.append(d)
            dirs[:] = pruned
        else:
            dirs.sort()
        for name in sorted(filenames):
            item = root_path / name
            rel = item.relative_to(source_dir)
            rel_str = str(rel)
            if rel_str in SKIP_TOP_LEVEL or rel_str == "dashboard/api.json" or name.endswith(SKIP_SUFFIXES) or ".plist" in name:
                skipped.append(rel_str)
                continue
            if rel_str in ("dashboard/last-scope", "dashboard/agent.json", "dashboard/access-secret"):
                record_file(item, rel)
            elif rel_str == "dashboard/ama.json":
                raw_ama = json.loads(item.read_text(encoding="utf-8"))
                validated, rewritten_rules = rewrite_ama_config(raw_ama, remote_workdir=remote_workdir)
                record_file(item, rel, (json.dumps(validated, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
            elif item.suffix == ".sqlite3":
                record_db(item, rel)
            else:
                skipped.append(rel_str)

    total_bytes = sum(row["bytes"] for row in databases) + sum(row["bytes"] for row in files)
    return {
        "source": str(source_dir),
        "staging": str(staging_dir),
        "databases": databases,
        "files": files,
        "rewritten_rules": rewritten_rules,
        "skipped": sorted(set(skipped)),
        "total_bytes": total_bytes,
    }


def detect_local_initial_chats(plist_path=DEFAULT_DASHBOARD_PLIST):
    """Extract --chat IDs from local macOS dashboard plist so remote coverage hash matches migrated DBs."""
    path = Path(plist_path).expanduser()
    if not path.is_file():
        return ()
    data = plistlib.loads(path.read_bytes())
    argv = data.get("ProgramArguments") or []
    chats = []
    index = 0
    while index < len(argv):
        if argv[index] == "--chat" and index + 1 < len(argv) and web_id(str(argv[index + 1])):
            chats.append(str(argv[index + 1]))
            index += 2
        else:
            index += 1
    return tuple(dict.fromkeys(chats))


def render_systemd_units(*, remote_repo=DEFAULT_REMOTE_REPO, remote_home=DEFAULT_REMOTE_HOME,
                         port=DEFAULT_PORT, initial_chats=(), account=False, no_sandbox=False,
                         require_auth=True):
    if not isinstance(port, int) or not 1024 <= port <= 65535:
        raise ValueError("invalid_port")
    for path_value in (remote_repo, remote_home):
        if not isinstance(path_value, str) or not path_value.startswith("/") or any(c in path_value for c in "\r\n"):
            raise ValueError("invalid_remote_path")
    chats = tuple(str(chat) for chat in initial_chats)
    if any(not web_id(chat) for chat in chats):
        raise ValueError("invalid_initial_chat")
    if not account and not chats:
        raise ValueError("initial_chats_or_account_required")

    python_bin = f"{remote_repo}/.venv/bin/python"
    env_path = f"{remote_home}/.local/bin:/usr/local/bin:/usr/bin:/bin"
    sandbox_line = "Environment=PERSONA_CHROMIUM_NO_SANDBOX=1\n" if no_sandbox else ""

    messenger = (
        "[Unit]\n"
        "Description=Persona Feishu Messenger Worker\n"
        "After=network-online.target\n"
        "\n"
        "[Service]\n"
        "Type=simple\n"
        f"WorkingDirectory={remote_repo}\n"
        "Environment=PYTHONUNBUFFERED=1\n"
        f"Environment=PATH={env_path}\n"
        f"{sandbox_line}"
        f"ExecStart={python_bin} {remote_repo}/persona.py serve\n"
        "Restart=always\n"
        "RestartSec=5\n"
        "\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )

    dash_args = [python_bin, f"{remote_repo}/dashboard.py", "--port", str(port)]
    if require_auth:
        dash_args.append("--require-auth")
    if account:
        dash_args.append("--account")
    for chat in chats:
        dash_args.extend(["--chat", chat])

    dashboard = (
        "[Unit]\n"
        "Description=Persona Loopback Dashboard (127.0.0.1 only, auth gated)\n"
        "After=persona-messenger.service\n"
        "Wants=persona-messenger.service\n"
        "\n"
        "[Service]\n"
        "Type=simple\n"
        f"WorkingDirectory={remote_repo}\n"
        "Environment=PYTHONUNBUFFERED=1\n"
        f"Environment=PATH={env_path}\n"
        f"ExecStart={' '.join(dash_args)}\n"
        "Restart=always\n"
        "RestartSec=5\n"
        "\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )
    return {
        "persona-messenger.service": messenger,
        "persona-dashboard.service": dashboard,
    }


def render_tunnel_plist(*, ssh_host=DEFAULT_REMOTE_HOST, port=DEFAULT_PORT,
                        log_path=str(DEFAULT_LOCAL_STATE / "devbox-tunnel.log")):
    if not isinstance(port, int) or not 1024 <= port <= 65535:
        raise ValueError("invalid_port")
    if not isinstance(ssh_host, str) or not ssh_host or any(c.isspace() for c in ssh_host):
        raise ValueError("invalid_ssh_host")
    payload = {
        "Label": "local.persona.devbox-tunnel",
        "ProgramArguments": [
            "/usr/bin/ssh", "-NT",
            "-o", "BatchMode=yes",
            "-o", "ForwardAgent=no",
            "-o", "IdentitiesOnly=yes",
            "-o", "ExitOnForwardFailure=yes",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-L", f"127.0.0.1:{port}:127.0.0.1:{port}",
            ssh_host,
        ],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ThrottleInterval": 10,
        "StandardOutPath": log_path,
        "StandardErrorPath": log_path,
    }
    return plistlib.dumps(payload)


def run_step(command, *, check=True, input_bytes=None, capture=False):
    return subprocess.run(
        command,
        check=check,
        input=input_bytes,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )


def ssh_cmd(host, remote_script):
    return ["ssh", "-o", "BatchMode=yes", "-o", "ForwardAgent=no", host, remote_script]


def wait_local_processes_stopped(timeout=15):
    """Confirm local dashboard.py / persona.py serve / playwright_worker.py have exited so DBs stop changing."""
    deadline = time.monotonic() + timeout
    repo = str(HERE)
    while time.monotonic() < deadline:
        proc = run_step(["ps", "-axo", "pid=,command="], capture=True)
        running = []
        for line in proc.stdout.decode("utf-8", errors="replace").splitlines():
            if repo in line and any(key in line for key in ("dashboard.py", "persona.py serve", "playwright_worker.py serve", "persona.py --socket")):
                running.append(line.strip())
        if not running:
            return
        time.sleep(0.5)
    raise RuntimeError("local_persona_processes_still_running")


def remote_stop_and_verify_script(remote_home, *, disable=False):
    """Shell snippet that proves systemd --user is responsive and Persona units are truly stopped (and disabled when requested)."""
    disable_line = (
        "systemctl --user disable persona-dashboard.service persona-messenger.service 2>/dev/null || true\n"
        if disable else ""
    )
    unit_file_check = (
        '  file_state="$(systemctl --user show -p UnitFileState --value "$unit")"\n'
        '  case "$file_state" in\n'
        '    ""|disabled|static|masked|masked-runtime|not-found) ;;\n'
        '    *) echo "remote_unit_still_enabled:$unit:$file_state" >&2; exit 1 ;;\n'
        "  esac\n"
        if disable else ""
    )
    return (
        f"export HOME={shlex.quote(remote_home)}\n"
        "systemctl --user show-environment >/dev/null\n"
        "systemctl --user stop persona-dashboard.service persona-messenger.service 2>/dev/null || true\n"
        f"{disable_line}"
        "for unit in persona-dashboard.service persona-messenger.service; do\n"
        '  state="$(systemctl --user show -p ActiveState --value "$unit")"\n'
        '  case "$state" in\n'
        "    inactive|failed) ;;\n"
        '    *) echo "remote_unit_not_stopped:$unit:$state" >&2; exit 1 ;;\n'
        "  esac\n"
        f"{unit_file_check}"
        "done\n"
    )


def verify_session_result(stdout_bytes, expected_scope, *, require_verified_flag=False):
    """Parse JSON result from import-session / login and confirm it matches expected_scope."""
    lines = [line.strip() for line in stdout_bytes.decode("utf-8", errors="replace").splitlines() if line.strip()]
    if not lines:
        raise RuntimeError("empty_session_verification_output")
    try:
        payload = json.loads(lines[-1])
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"invalid_session_verification_json:{exc}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError("invalid_session_verification_payload")
    if require_verified_flag and payload.get("verified") is not True:
        raise RuntimeError(f"session_not_verified:{payload.get('scope')}")
    scope = payload.get("scope")
    if not scope:
        raise RuntimeError("session_missing_scope")
    if expected_scope and scope != expected_scope:
        raise RuntimeError(f"session_scope_mismatch:{scope}!={expected_scope}")
    return payload


def remote_preflight(host, *, python_bin, remote_home, remote_workdir):
    """Verify systemd, Linger, Magpie, CLI tools, workdir, and real headless Chromium on devbox BEFORE touching live repo or local services."""
    env_path = f"{remote_home}/.local/bin:/usr/local/bin:/usr/bin:/bin"
    script = f"""
set -euo pipefail
export HOME={shlex.quote(remote_home)}
export PATH={shlex.quote(env_path)}
systemctl --user is-system-running >/dev/null
linger="$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)"
[ "$linger" = "yes" ] || {{ echo "linger_disabled:$linger" >&2; exit 1; }}
[ -d {shlex.quote(remote_workdir)} ] || {{ echo "missing_workdir:{remote_workdir}" >&2; exit 1; }}
command -v agy >/dev/null || {{ echo "missing_agy" >&2; exit 1; }}
command -v codex >/dev/null || {{ echo "missing_codex" >&2; exit 1; }}
{shlex.quote(python_bin)} - <<'PY'
import json, socket, sys
from playwright.sync_api import sync_playwright

# 1. Verify Magpie loopback gateway on devbox
with socket.create_connection(("127.0.0.1", 3425), timeout=3):
    pass

# 2. Verify real Chromium headless launch (detect if --no-sandbox is required)
no_sandbox = False
for candidate in (False, True):
    try:
        with sync_playwright() as p:
            opts = {{"headless": True, "channel": "chromium"}}
            if candidate:
                opts["args"] = ["--no-sandbox"]
            browser = p.chromium.launch(**opts)
            page = browser.new_page()
            ua = page.evaluate("navigator.userAgent")
            browser.close()
        no_sandbox = candidate
        print(json.dumps({{"ok": True, "no_sandbox": no_sandbox, "ua": ua[:80]}}))
        sys.exit(0)
    except Exception as exc:
        last_err = str(exc)
print("chromium_launch_failed:" + last_err, file=sys.stderr)
sys.exit(1)
PY
"""
    res = run_step(ssh_cmd(host, script), check=False, capture=True)
    if res.returncode != 0:
        detail = (res.stderr or res.stdout).decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"remote_preflight_failed: {detail}")
    return json.loads(res.stdout.decode("utf-8", errors="replace").strip().splitlines()[-1])


def verify_live_cutover(host, *, remote_repo, remote_home, port, expected_scope, require_auth):
    """Verify live remote SDK (same account + readable chats) and Mac SSH tunnel HTTP gate."""
    verify_remote = f"""
set -euo pipefail
cd {shlex.quote(remote_repo)}
.venv/bin/python - <<'PY'
import json, time
from pathlib import Path
from one_persona.context_gateway.daemon import DEFAULT_SOCKET, call_service

expected = {expected_scope!r}
for _ in range(40):
    try:
        acct = call_service(DEFAULT_SOCKET, {{"method": "account"}})
        if expected and acct.get("scope") != expected:
            raise RuntimeError(f"scope_mismatch:{{acct.get('scope')}}!={{expected}}")
        chats = call_service(DEFAULT_SOCKET, {{"method": "chats", "limit": 1}})
        api = json.loads(Path({remote_home + '/.persona/dashboard/api.json'!r}).read_text())
        print(json.dumps({{"scope": acct["scope"], "chats_checked": len(chats.get("chats", [])), "api_url": api["url"]}}))
        break
    except Exception:
        time.sleep(1.5)
else:
    raise SystemExit("remote_sdk_not_ready")
PY
"""
    rem_res = run_step(ssh_cmd(host, verify_remote), capture=True)
    remote_info = json.loads(rem_res.stdout.decode("utf-8", errors="replace").strip().splitlines()[-1])

    tunnel_status = None
    for _ in range(20):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=3) as resp:
                tunnel_status = resp.status
            break
        except urllib.error.HTTPError as err:
            tunnel_status = err.code
            break
        except OSError:
            time.sleep(0.5)
    expected_http = 401 if require_auth else 200
    if tunnel_status != expected_http:
        raise RuntimeError(f"tunnel_verification_unexpected_status:{tunnel_status}!=expected:{expected_http}")
    return {"remote": remote_info, "tunnel_http": tunnel_status}


def deploy(args):
    chats = tuple(args.chat) if args.chat else detect_local_initial_chats()
    require_auth = not args.no_auth
    units = render_systemd_units(
        remote_repo=args.remote_repo,
        remote_home=args.remote_home,
        port=args.port,
        initial_chats=chats,
        no_sandbox=args.no_sandbox,
        require_auth=require_auth,
    )
    tunnel_bytes = render_tunnel_plist(ssh_host=args.host, port=args.port)
    last_scope_file = args.local_state / "dashboard" / "last-scope"
    expected_scope = last_scope_file.read_text(encoding="utf-8").strip() if last_scope_file.is_file() else None

    if args.dry_run:
        with TemporaryDirectory(prefix="persona-devbox-dryrun-") as tmp:
            manifest = snapshot_local_state(args.local_state, Path(tmp) / "state",
                                            remote_workdir=args.remote_workdir)
        print(json.dumps({
            "dry_run": True,
            "host": args.host,
            "port": args.port,
            "remote_repo": args.remote_repo,
            "initial_chats": list(chats),
            "expected_scope": expected_scope,
            "require_auth": require_auth,
            "manifest": manifest,
            "units": list(units),
        }, ensure_ascii=False, indent=2))
        return

    uid = os.getuid()
    local_python = str(HERE / ".venv" / "bin" / "python")
    if not Path(local_python).exists():
        local_python = sys.executable

    remote_repo_stage = f"{args.remote_repo}.staging-{os.getpid()}"
    print("[1/9] Syncing code to private remote staging dir (live repo & venv untouched until preflight passes)...", flush=True)
    run_step(ssh_cmd(args.host, f"mkdir -p {shlex.quote(str(Path(args.remote_repo).parent))} && rm -rf {shlex.quote(remote_repo_stage)}"))
    run_step([
        "rsync", "-az", "--delete",
        "--exclude", ".git", "--exclude", ".venv", "--exclude", "__pycache__",
        "--exclude", ".orca", "--exclude", "*.pyc",
        "-e", "ssh -o BatchMode=yes -o ForwardAgent=no",
        f"{HERE}/", f"{args.host}:{remote_repo_stage}/",
    ])

    try:
        print("[2/9] Setting up isolated staging venv & Playwright Chromium on devbox...", flush=True)
        # Build venv inside remote_repo_stage first so live remote_repo and its .venv/.git stay completely untouched if setup/preflight fails.
        setup_script = f"""
set -euo pipefail
python3 -m venv {shlex.quote(remote_repo_stage)}/.venv
{shlex.quote(remote_repo_stage)}/.venv/bin/pip install --upgrade pip >/dev/null
{shlex.quote(remote_repo_stage)}/.venv/bin/pip install -r {shlex.quote(remote_repo_stage)}/requirements-devbox.txt
{shlex.quote(remote_repo_stage)}/.venv/bin/playwright install chromium
"""
        run_step(ssh_cmd(args.host, setup_script))

        print("[3/9] Running remote preflight (systemd, Linger, Magpie, CLIs, real Chromium launch)...", flush=True)
        preflight = remote_preflight(
            args.host,
            python_bin=f"{remote_repo_stage}/.venv/bin/python",
            remote_home=args.remote_home,
            remote_workdir=args.remote_workdir,
        )
        effective_no_sandbox = args.no_sandbox or bool(preflight.get("no_sandbox"))
        print(f"  Preflight OK: no_sandbox={effective_no_sandbox}", flush=True)

        # Preflight passed: promote staged code into remote_repo while preserving .git and .venv, then ensure live .venv & Chromium.
        promote_script = f"""
set -euo pipefail
mkdir -p {shlex.quote(args.remote_repo)}
rsync -a --delete --exclude .git --exclude .venv --exclude __pycache__ --exclude .orca {shlex.quote(remote_repo_stage)}/ {shlex.quote(args.remote_repo)}/
if [ ! -x {shlex.quote(args.remote_repo)}/.venv/bin/python ]; then
  python3 -m venv {shlex.quote(args.remote_repo)}/.venv
fi
{shlex.quote(args.remote_repo)}/.venv/bin/pip install -r {shlex.quote(args.remote_repo)}/requirements-devbox.txt >/dev/null
{shlex.quote(args.remote_repo)}/.venv/bin/playwright install chromium
rm -rf {shlex.quote(remote_repo_stage)}
mkdir -p {shlex.quote(args.remote_home)}/.local/bin
ln -sf {shlex.quote(args.remote_repo)}/bin/one-persona {shlex.quote(args.remote_home)}/.local/bin/one-persona
"""
        run_step(ssh_cmd(args.host, promote_script))

        # Verify the promoted live .venv launches its own Playwright Chromium cleanly BEFORE stopping local Mac.
        live_preflight = remote_preflight(
            args.host,
            python_bin=f"{args.remote_repo}/.venv/bin/python",
            remote_home=args.remote_home,
            remote_workdir=args.remote_workdir,
        )
        effective_no_sandbox = args.no_sandbox or bool(live_preflight.get("no_sandbox"))
        print(f"  Live venv Chromium preflight OK: no_sandbox={effective_no_sandbox}", flush=True)
    except BaseException:
        run_step(ssh_cmd(args.host, f"rm -rf {shlex.quote(remote_repo_stage)}"), check=False)
        raise

    units = render_systemd_units(
        remote_repo=args.remote_repo,
        remote_home=args.remote_home,
        port=args.port,
        initial_chats=chats,
        no_sandbox=effective_no_sandbox,
        require_auth=require_auth,
    )

    print("[4/9] Stopping local macOS Persona services & verifying writes stopped (full rollback armed)...", flush=True)
    local_stopped = []
    remote_stage = f"{args.remote_home}/.persona.staging-{os.getpid()}"
    remote_backup = f"{args.remote_home}/.persona.bak-{int(time.time())}-{os.getpid()}"
    deploy_marker = f".deploy-marker-{os.getpid()}"
    remote_stage_created = False
    remote_state_activated = False
    remote_services_touched = False
    disabled_plists = []

    def rollback_all():
        print("Rolling back failed cutover (inspecting actual remote state)...", file=sys.stderr, flush=True)
        run_step(["launchctl", "bootout", f"gui/{uid}/local.persona.devbox-tunnel"], check=False)
        remote_clean = True
        if remote_state_activated or remote_services_touched:
            # Verify systemd --user is reachable and Persona units are truly inactive/failed BEFORE touching ~/.persona or restarting Mac.
            rb_script = (
                "set -euo pipefail\n"
                + remote_stop_and_verify_script(args.remote_home, disable=True)
                + f"rm -rf {shlex.quote(remote_stage)}\n"
                + f"if [ -e {shlex.quote(remote_backup)} ]; then\n"
                + f"  rm -rf {shlex.quote(args.remote_home)}/.persona\n"
                + f"  mv {shlex.quote(remote_backup)} {shlex.quote(args.remote_home)}/.persona\n"
                + f"elif [ -e {shlex.quote(args.remote_home + '/.persona/' + deploy_marker)} ]; then\n"
                + f"  rm -rf {shlex.quote(args.remote_home)}/.persona\n"
                + "fi\n"
            )
            rb = run_step(ssh_cmd(args.host, rb_script), check=False, capture=True)
            remote_clean = rb.returncode == 0
            if not remote_clean:
                print("WARNING: could not confirm remote services stopped; NOT restarting local Mac to avoid split-brain.",
                      file=sys.stderr, flush=True)
                print((rb.stderr or rb.stdout).decode("utf-8", errors="replace").strip(), file=sys.stderr, flush=True)
        elif remote_stage_created:
            # Only our PID-scoped staging dir was touched; never alter pre-existing remote ~/.persona or services.
            run_step(ssh_cmd(args.host, f"rm -rf {shlex.quote(remote_stage)}"), check=False, capture=True)
        for orig, disabled in reversed(disabled_plists):
            if disabled.exists() and not orig.exists():
                shutil.copy2(disabled, orig)
        if remote_clean:
            for label, plist in reversed(local_stopped):
                if plist.exists():
                    run_step(["launchctl", "bootstrap", f"gui/{uid}", str(plist)], check=False)

    try:
        for label, plist in (("local.persona.dashboard", DEFAULT_DASHBOARD_PLIST),
                             ("local.persona.messenger", DEFAULT_MESSENGER_PLIST)):
            if plist.exists():
                run_step(["launchctl", "bootout", f"gui/{uid}/{label}"], check=False)
                local_stopped.append((label, plist))
        wait_local_processes_stopped(timeout=15)

        print("[5/9] Exporting portable Feishu session from local profile...", flush=True)
        export = run_step([
            local_python, str(HERE / "playwright_worker.py"), "export-session",
            "--profile", str(args.local_state / "browser" / "default"),
            "--url", DEFAULT_URL, "--output", "-",
        ], check=False, capture=True)
        session_bytes = export.stdout if (export.returncode == 0 and export.stdout.strip()) else None
        if session_bytes is not None:
            exported_bundle = json.loads(session_bytes.decode("utf-8"))
            exported_scope = exported_bundle.get("scope") if isinstance(exported_bundle, dict) else None
            if not exported_scope or (expected_scope and exported_scope != expected_scope):
                session_bytes = None
                if not args.allow_qr_login:
                    raise RuntimeError(f"exported_scope_mismatch:{exported_scope}!={expected_scope}")
            elif not expected_scope:
                expected_scope = exported_scope
        if session_bytes is None and not args.allow_qr_login:
            detail = (export.stderr or b"").decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"local_session_export_failed: {detail}")

        print("[6/9] Snapshotting local SQLite DBs & uploading to private remote staging...", flush=True)
        with TemporaryDirectory(prefix="persona-devbox-stage-") as tmp:
            stage = Path(tmp) / "state"
            manifest = snapshot_local_state(args.local_state, stage, remote_workdir=args.remote_workdir)
            print(f"  Local snapshot OK: {len(manifest['databases'])} DBs, {len(manifest['files'])} files "
                  f"({manifest['total_bytes'] / 1048576:.1f} MB).", flush=True)
            remote_stage_created = True
            run_step(ssh_cmd(args.host, f"rm -rf {shlex.quote(remote_stage)} && mkdir -m 700 -p {shlex.quote(remote_stage)}"))
            run_step([
                "rsync", "-az", "--chmod=Du=rwx,Dgo=,Fu=rw,Fgo=",
                "-e", "ssh -o BatchMode=yes -o ForwardAgent=no",
                f"{stage}/", f"{args.host}:{remote_stage}/",
            ])

        print("  Verifying remote SQLite integrity in staging...", flush=True)
        quick_check_script = (
            "set -euo pipefail\n"
            f"{shlex.quote(args.remote_repo)}/.venv/bin/python - <<'PY'\n"
            "import sqlite3\n"
            "from pathlib import Path\n"
            "\n"
            f"root = Path({remote_stage!r})\n"
            'dbs = sorted(root.rglob("*.sqlite3"))\n'
            'assert dbs, "no_sqlite_dbs_in_staging"\n'
            "for db in dbs:\n"
            "    con = sqlite3.connect(str(db))\n"
            '    res = con.execute("PRAGMA quick_check").fetchone()\n'
            "    con.close()\n"
            '    assert res and res[0] == "ok", f"corrupt_db:{db}:{res}"\n'
            'print(f"Remote quick_check OK: {len(dbs)} databases")\n'
            "PY\n"
        )
        run_step(ssh_cmd(args.host, quick_check_script))

        print("  Confirming remote services stopped & atomically activating ~/.persona...", flush=True)
        remote_state_activated = True
        activate_script = (
            "set -euo pipefail\n"
            + remote_stop_and_verify_script(args.remote_home, disable=False)
            + f"touch {shlex.quote(remote_stage + '/' + deploy_marker)}\n"
            + f"chmod 600 {shlex.quote(remote_stage + '/' + deploy_marker)}\n"
            + f"if [ -e {shlex.quote(args.remote_home)}/.persona ]; then\n"
            + f"  mv {shlex.quote(args.remote_home)}/.persona {shlex.quote(remote_backup)}\n"
            + "fi\n"
            + f"mv {shlex.quote(remote_stage)} {shlex.quote(args.remote_home)}/.persona\n"
            + f"chmod 700 {shlex.quote(args.remote_home)}/.persona\n"
        )
        run_step(ssh_cmd(args.host, activate_script))

        print("[7/9] Establishing verified Feishu session on devbox Chromium profile...", flush=True)
        env_prefix = "PERSONA_CHROMIUM_NO_SANDBOX=1 " if effective_no_sandbox else ""
        session_verified = False
        if session_bytes is not None:
            imp = run_step(
                ssh_cmd(
                    args.host,
                    f"{env_prefix}{shlex.quote(args.remote_repo)}/.venv/bin/python "
                    f"{shlex.quote(args.remote_repo)}/playwright_worker.py import-session "
                    f"--profile {shlex.quote(args.remote_home)}/.persona/browser/default "
                    f"--url {shlex.quote(DEFAULT_URL)} --input -",
                ),
                check=False, input_bytes=session_bytes, capture=True,
            )
            imp_out = (imp.stdout or imp.stderr).decode("utf-8", errors="replace").strip()
            print("  Remote import-session:", imp_out, flush=True)
            if imp.returncode == 0:
                try:
                    verify_session_result(imp.stdout, expected_scope, require_verified_flag=True)
                    session_verified = True
                except RuntimeError:
                    if not args.allow_qr_login:
                        raise
        if not session_verified:
            if not args.allow_qr_login:
                raise RuntimeError("remote_session_import_not_verified")
            print("  Falling back to headless QR login on devbox (check ~/.persona/login-qr.png)...", flush=True)
            run_step(ssh_cmd(args.host, f"rm -rf {shlex.quote(args.remote_home)}/.persona/browser/default"))
            qr = run_step(
                ssh_cmd(
                    args.host,
                    f"{env_prefix}{shlex.quote(args.remote_repo)}/.venv/bin/python "
                    f"{shlex.quote(args.remote_repo)}/playwright_worker.py login --headless "
                    f"--profile {shlex.quote(args.remote_home)}/.persona/browser/default "
                    f"--url {shlex.quote(DEFAULT_URL)}",
                ),
                check=False, capture=True,
            )
            if qr.returncode != 0:
                raise RuntimeError("remote_qr_login_failed")
            verify_session_result(qr.stdout, expected_scope, require_verified_flag=False)
            session_verified = True

        print("[8/9] Installing & starting systemd --user services + Mac SSH tunnel...", flush=True)
        remote_services_touched = True
        unit_dir = f"{args.remote_home}/.config/systemd/user"
        run_step(ssh_cmd(args.host, f"mkdir -p {shlex.quote(unit_dir)}"))
        for name, content in units.items():
            run_step(ssh_cmd(args.host, f"cat > {shlex.quote(unit_dir + '/' + name)}"),
                     input_bytes=content.encode("utf-8"))
        run_step(ssh_cmd(
            args.host,
            "systemctl --user daemon-reload && "
            "systemctl --user enable --now persona-messenger.service persona-dashboard.service && "
            "systemctl --user restart persona-messenger.service persona-dashboard.service",
        ))

        run_step(["launchctl", "bootout", f"gui/{uid}/local.persona.devbox-tunnel"], check=False)
        write_private_file(DEFAULT_TUNNEL_PLIST, tunnel_bytes)
        run_step(["launchctl", "bootstrap", f"gui/{uid}", str(DEFAULT_TUNNEL_PLIST)])

        print("[9/9] Verifying live remote SDK (matching last-scope) & Mac SSH tunnel...", flush=True)
        verified = verify_live_cutover(
            args.host,
            remote_repo=args.remote_repo,
            remote_home=args.remote_home,
            port=args.port,
            expected_scope=expected_scope,
            require_auth=require_auth,
        )
        print("  Live cutover verified:", json.dumps(verified, ensure_ascii=False), flush=True)

        # Cutover verified: archive local macOS plists (keeping local ~/.persona untouched as backup).
        # Keep deploy_marker intact until archival commits so any failure here still rolls back cleanly.
        for _, plist in local_stopped:
            if plist.exists():
                disabled = plist.with_suffix(".plist.disabled-migrated")
                shutil.copy2(plist, disabled)
                plist.unlink()
                disabled_plists.append((plist, disabled))
    except BaseException:
        rollback_all()
        raise

    # Cutover is committed; now remove the temporary deploy marker on devbox.
    run_step(ssh_cmd(args.host, f"rm -f {shlex.quote(args.remote_home + '/.persona/' + deploy_marker)}"), check=False)

    print(json.dumps({
        "deployed": True,
        "status": "online",
        "host": args.host,
        "url": f"http://127.0.0.1:{args.port}/",
        "require_auth": require_auth,
        "no_sandbox": effective_no_sandbox,
        "session_verified": session_verified,
        "verified": verified,
        "migrated_dbs": len(manifest["databases"]),
        "rewritten_rules": manifest["rewritten_rules"],
    }, ensure_ascii=False, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)

    snap = sub.add_parser("snapshot", help="create a verified SQLite snapshot of local ~/.persona state")
    snap.add_argument("--source", type=Path, default=DEFAULT_LOCAL_STATE)
    snap.add_argument("--staging", type=Path, required=True)
    snap.add_argument("--remote-workdir", default=DEFAULT_REMOTE_WORKDIR)

    units = sub.add_parser("render-units", help="preview systemd units and macOS SSH tunnel plist")
    units.add_argument("--host", default=DEFAULT_REMOTE_HOST)
    units.add_argument("--port", type=int, default=DEFAULT_PORT)
    units.add_argument("--remote-repo", default=DEFAULT_REMOTE_REPO)
    units.add_argument("--remote-home", default=DEFAULT_REMOTE_HOME)
    units.add_argument("--chat", action="append", default=[])
    units.add_argument("--no-sandbox", action="store_true")
    units.add_argument("--no-auth", action="store_true")

    dep = sub.add_parser("deploy", help="sync code, preflight, migrate local data, start devbox services & SSH tunnel")
    dep.add_argument("--host", default=DEFAULT_REMOTE_HOST)
    dep.add_argument("--port", type=int, default=DEFAULT_PORT)
    dep.add_argument("--local-state", type=Path, default=DEFAULT_LOCAL_STATE)
    dep.add_argument("--remote-repo", default=DEFAULT_REMOTE_REPO)
    dep.add_argument("--remote-home", default=DEFAULT_REMOTE_HOME)
    dep.add_argument("--remote-workdir", default=DEFAULT_REMOTE_WORKDIR)
    dep.add_argument("--chat", action="append", default=[])
    dep.add_argument("--no-sandbox", action="store_true")
    dep.add_argument("--no-auth", action="store_true")
    dep.add_argument("--allow-qr-login", action="store_true",
                     help="continue deployment even if cookie import requires a fresh headless QR login on devbox")
    dep.add_argument("--dry-run", action="store_true")

    args = parser.parse_args()
    if args.action == "snapshot":
        print(json.dumps(snapshot_local_state(args.source, args.staging, remote_workdir=args.remote_workdir),
                         ensure_ascii=False, indent=2))
    elif args.action == "render-units":
        chats = tuple(args.chat) if args.chat else detect_local_initial_chats()
        rendered = render_systemd_units(remote_repo=args.remote_repo, remote_home=args.remote_home,
                                        port=args.port, initial_chats=chats, no_sandbox=args.no_sandbox,
                                        require_auth=not args.no_auth)
        for name, text in rendered.items():
            print(f"=== {name} ===\n{text}")
        print("=== local.persona.devbox-tunnel.plist ===")
        print(render_tunnel_plist(ssh_host=args.host, port=args.port).decode("utf-8"))
    elif args.action == "deploy":
        deploy(args)


if __name__ == "__main__":
    main()
