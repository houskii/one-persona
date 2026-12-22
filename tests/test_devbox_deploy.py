from argparse import Namespace
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import plistlib
import sqlite3
import stat
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

import one_persona.orchestration.agents.ama as ama
from one_persona.interaction_gateway.server import Handler
import one_persona.cli.devbox_deploy as devbox_deploy
import one_persona.plugins.lark_web.playwright_worker as playwright_worker
from tests.test_dashboard import DashboardTestBase


class DevboxDeployTest(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def make_db(self, path, table="items", value="hello"):
        path.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(path))
        con.execute("PRAGMA journal_mode=WAL")
        con.execute(f"CREATE TABLE {table} (v TEXT)")
        con.execute(f"INSERT INTO {table} VALUES (?)", (value,))
        con.commit()
        con.close()

    def test_snapshot_backs_up_all_persistent_sqlite_rewrites_ama_and_rejects_overlap(self):
        src = self.root / "source"
        stage = self.root / "staging"
        self.make_db(src / "sends.sqlite3", "sends", "req-1")
        self.make_db(src / "watch-account.sqlite3", "watched_account", "acct-1")
        self.make_db(src / "account-history" / "archive.sqlite3", "messages", "arch-1")
        self.make_db(src / "push-events.sqlite3", "pushes", "drop-me")
        self.make_db(src / "dashboard" / "webhooks.sqlite3", "hook", "h-1")
        cov = src / "dashboard" / "6d5522c0b78b3b2a" / "a8b60a6746fd344d"
        self.make_db(cov / "dashboard.sqlite3", "pinned_chat", "1000000000000000001")
        self.make_db(cov / "agent.sqlite3", "ama_run", "run-1")
        self.make_db(cov / "watch-1000000000000000001.sqlite3", "message_watch", "w-1")

        (src / "browser" / "default").mkdir(parents=True)
        (src / "browser" / "default" / "Cookies").write_text("macos-encrypted")
        (src / "dashboard" / "last-scope").write_text("https://feishu.example.com/2000000000000000001\n")
        (src / "dashboard" / "agent.json").write_text(json.dumps({"provider": "magpie"}))
        (src / "dashboard" / "api.json").write_text(json.dumps({"url": "http://127.0.0.1:8765"}))
        (src / "dashboard" / "ama.json").write_text(json.dumps({
            "enabled": True,
            "rules": [
                {**ama.RULE_DEFAULTS, "sandbox": "auto", "workdir": "/Users/user/code"},
                {**ama.RULE_DEFAULTS, "id": "codex", "trigger": "/codex", "harness": "codex", "workdir": ""},
            ],
        }))

        # Reject overlapping staging directories.
        with self.assertRaisesRegex(ValueError, "staging_dir_overlaps_source_dir"):
            devbox_deploy.snapshot_local_state(src, src)
        with self.assertRaisesRegex(ValueError, "staging_dir_overlaps_source_dir"):
            devbox_deploy.snapshot_local_state(src, src / "nested-stage")

        manifest = devbox_deploy.snapshot_local_state(src, stage, remote_workdir="/home/user/code")
        db_paths = {row["path"] for row in manifest["databases"]}
        self.assertEqual(db_paths, {
            "sends.sqlite3",
            "watch-account.sqlite3",
            "account-history/archive.sqlite3",
            "dashboard/webhooks.sqlite3",
            "dashboard/6d5522c0b78b3b2a/a8b60a6746fd344d/dashboard.sqlite3",
            "dashboard/6d5522c0b78b3b2a/a8b60a6746fd344d/agent.sqlite3",
            "dashboard/6d5522c0b78b3b2a/a8b60a6746fd344d/watch-1000000000000000001.sqlite3",
        })
        self.assertFalse((stage / "browser").exists())
        self.assertFalse((stage / "push-events.sqlite3").exists())
        self.assertFalse((stage / "dashboard" / "api.json").exists())

        migrated_ama = json.loads((stage / "dashboard" / "ama.json").read_text())
        self.assertEqual(migrated_ama["rules"][0]["workdir"], "/home/user/code")
        self.assertEqual(migrated_ama["rules"][1]["workdir"], "")
        self.assertEqual(len(manifest["rewritten_rules"]), 1)
        self.assertEqual(stat.S_IMODE((stage / "dashboard" / "ama.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((stage / "sends.sqlite3").stat().st_mode), 0o600)

        con = sqlite3.connect(str(stage / "dashboard" / "6d5522c0b78b3b2a" / "a8b60a6746fd344d" / "agent.sqlite3"))
        self.assertEqual(con.execute("SELECT v FROM ama_run").fetchall(), [("run-1",)])
        con.close()

    def test_render_systemd_units_and_tunnel_plist_enforce_security_controls(self):
        units = devbox_deploy.render_systemd_units(
            remote_repo="/home/user/code/personal/one-persona",
            remote_home="/home/user",
            port=18865,
            initial_chats=("1000000000000000001",),
        )
        self.assertIn("persona.py serve", units["persona-messenger.service"])
        self.assertIn("Environment=PATH=/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin",
                      units["persona-dashboard.service"])
        self.assertIn("dashboard.py --port 18865 --require-auth --chat 1000000000000000001",
                      units["persona-dashboard.service"])
        self.assertIn("After=persona-messenger.service", units["persona-dashboard.service"])

        plist = plistlib.loads(devbox_deploy.render_tunnel_plist(ssh_host="devbox1", port=18865))
        self.assertEqual(plist["Label"], "local.persona.devbox-tunnel")
        argv = plist["ProgramArguments"]
        self.assertIn("ForwardAgent=no", argv)
        self.assertNotIn("ClearAllForwardings=yes", argv)
        self.assertIn("127.0.0.1:18865:127.0.0.1:18865", argv)
        self.assertEqual(argv[-1], "devbox1")

        with self.assertRaises(ValueError):
            devbox_deploy.render_systemd_units(port=80, initial_chats=("1000000000000000001",))
        with self.assertRaises(ValueError):
            devbox_deploy.render_systemd_units(port=18865, initial_chats=())

    def test_detect_local_initial_chats_parses_plist(self):
        plist = self.root / "dash.plist"
        plist.write_bytes(plistlib.dumps({
            "ProgramArguments": ["/bin/python", "dashboard.py", "--port", "8765", "--chat", "1000000000000000001"],
        }))
        self.assertEqual(devbox_deploy.detect_local_initial_chats(plist), ("1000000000000000001",))

    def test_playwright_worker_headless_detection_private_write_and_url_sanitization(self):
        with patch.object(playwright_worker.sys, "platform", "linux"), \
                patch.dict(os.environ, {}, clear=True):
            self.assertTrue(playwright_worker.should_use_headless_login(False))
        with patch.object(playwright_worker.sys, "platform", "darwin"), \
                patch.dict(os.environ, {}, clear=True):
            self.assertFalse(playwright_worker.should_use_headless_login(False))
            self.assertTrue(playwright_worker.should_use_headless_login(True))
        target = self.root / "sub" / "qr.png"
        playwright_worker.write_private_bytes(target, b"\x89PNG\r\n")
        self.assertEqual(target.read_bytes(), b"\x89PNG\r\n")
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
        self.assertEqual(
            playwright_worker.sanitize_url("https://sso.example.test/login?ticket=secret123#frag"),
            "https://sso.example.test/login",
        )

    def _deploy_args(self, local_state, *, allow_qr_login=False):
        return Namespace(
            host="devbox1",
            port=18865,
            local_state=local_state,
            remote_repo="/home/user/code/personal/one-persona",
            remote_home="/home/user",
            remote_workdir="/home/user/code",
            chat=["1000000000000000001"],
            no_sandbox=False,
            no_auth=False,
            allow_qr_login=allow_qr_login,
            dry_run=False,
        )

    def test_verify_session_result_and_stop_script_semantics(self):
        script = devbox_deploy.remote_stop_and_verify_script("/home/user", disable=True)
        self.assertIn("systemctl --user show-environment >/dev/null", script)
        self.assertIn('systemctl --user show -p ActiveState --value "$unit"', script)
        self.assertIn("inactive|failed)", script)
        self.assertIn('systemctl --user show -p UnitFileState --value "$unit"', script)
        self.assertIn("remote_unit_still_enabled", script)
        self.assertNotIn("is-active --quiet", script)

        ok_out = json.dumps({"scope": "https://feishu.cn/1", "verified": True}).encode()
        self.assertEqual(
            devbox_deploy.verify_session_result(ok_out, "https://feishu.cn/1", require_verified_flag=True)["scope"],
            "https://feishu.cn/1",
        )
        with self.assertRaisesRegex(RuntimeError, "session_scope_mismatch"):
            devbox_deploy.verify_session_result(ok_out, "https://feishu.cn/2", require_verified_flag=True)
        unverified = json.dumps({"scope": "https://feishu.cn/1", "verified": False}).encode()
        with self.assertRaisesRegex(RuntimeError, "session_not_verified"):
            devbox_deploy.verify_session_result(unverified, "https://feishu.cn/1", require_verified_flag=True)

    def test_preflight_failure_never_touches_live_repo_or_venv(self):
        local_state = self.root / "local-state"
        local_state.mkdir()
        commands = []

        def fake_run_step(cmd, *, check=True, input_bytes=None, capture=False):
            commands.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with patch.object(devbox_deploy, "run_step", side_effect=fake_run_step), \
                patch.object(devbox_deploy, "remote_preflight", side_effect=RuntimeError("chromium_failed")):
            with self.assertRaisesRegex(RuntimeError, "chromium_failed"):
                devbox_deploy.deploy(self._deploy_args(local_state))

        ssh_scripts = [c[-1] for c in commands if c and c[0] == "ssh"]
        setup = next(s for s in ssh_scripts if "requirements-devbox.txt" in s)
        self.assertIn(".staging-", setup)
        self.assertNotIn("/one-persona/.venv", setup)
        self.assertTrue(any(s.startswith("rm -rf ") and ".staging-" in s for s in ssh_scripts))

    def test_local_snapshot_failure_rollback_preserves_remote_persona_and_restarts_mac(self):
        local_state = self.root / "local-state"
        (local_state / "dashboard").mkdir(parents=True)
        (local_state / "dashboard" / "last-scope").write_text("https://feishu.example.com/main\n")
        dash_plist = self.root / "dash.plist"
        msg_plist = self.root / "msg.plist"
        dash_plist.write_text("plist")
        msg_plist.write_text("plist")
        commands = []

        def fake_run_step(cmd, *, check=True, input_bytes=None, capture=False):
            commands.append(cmd)
            if "export-session" in cmd:
                payload = json.dumps({"scope": "https://feishu.example.com/main", "storage_state": {}}).encode()
                return subprocess.CompletedProcess(cmd, 0, payload, b"")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with patch.object(devbox_deploy, "DEFAULT_DASHBOARD_PLIST", dash_plist), \
                patch.object(devbox_deploy, "DEFAULT_MESSENGER_PLIST", msg_plist), \
                patch.object(devbox_deploy, "run_step", side_effect=fake_run_step), \
                patch.object(devbox_deploy, "remote_preflight", return_value={"ok": True, "no_sandbox": False}), \
                patch.object(devbox_deploy, "wait_local_processes_stopped"), \
                patch.object(devbox_deploy, "snapshot_local_state", side_effect=RuntimeError("snapshot_boom")):
            with self.assertRaisesRegex(RuntimeError, "snapshot_boom"):
                devbox_deploy.deploy(self._deploy_args(local_state))

        ssh_scripts = [c[-1] for c in commands if c and c[0] == "ssh"]
        promote = next(s for s in ssh_scripts if "rsync -a --delete" in s)
        self.assertIn("--exclude .git", promote)
        self.assertIn("--exclude .venv", promote)
        self.assertFalse(any("/.persona" in s for s in ssh_scripts))
        bootstraps = [c for c in commands if c[:2] == ["launchctl", "bootstrap"]]
        self.assertEqual(len(bootstraps), 2)

    def test_mismatched_import_scope_blocks_unit_start_and_systemd_failure_blocks_mac_restart(self):
        local_state = self.root / "local-state"
        (local_state / "dashboard").mkdir(parents=True)
        (local_state / "dashboard" / "last-scope").write_text("https://feishu.example.com/main\n")
        dash_plist = self.root / "dash.plist"
        dash_plist.write_text("plist")
        msg_plist = self.root / "msg.plist"
        msg_plist.write_text("plist")
        commands = []

        def fake_run_step(cmd, *, check=True, input_bytes=None, capture=False):
            commands.append(cmd)
            if "export-session" in cmd:
                payload = json.dumps({"scope": "https://feishu.example.com/main", "storage_state": {}}).encode()
                return subprocess.CompletedProcess(cmd, 0, payload, b"")
            if cmd and cmd[0] == "ssh" and "import-session" in cmd[-1]:
                # Simulate import-session exiting 0 but landing on a different account scope.
                bad = json.dumps({"scope": "https://feishu.example.com/wrong", "verified": True}).encode()
                return subprocess.CompletedProcess(cmd, 0, bad, b"")
            if cmd and cmd[0] == "ssh" and "systemctl --user disable" in cmd[-1]:
                # Simulate unresponsive systemd --user during rollback.
                return subprocess.CompletedProcess(cmd, 1, b"", b"Failed to connect to bus")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with patch.object(devbox_deploy, "DEFAULT_DASHBOARD_PLIST", dash_plist), \
                patch.object(devbox_deploy, "DEFAULT_MESSENGER_PLIST", msg_plist), \
                patch.object(devbox_deploy, "run_step", side_effect=fake_run_step), \
                patch.object(devbox_deploy, "remote_preflight", return_value={"ok": True, "no_sandbox": False}), \
                patch.object(devbox_deploy, "wait_local_processes_stopped"), \
                patch.object(devbox_deploy, "snapshot_local_state", return_value={"databases": [], "files": [], "total_bytes": 0, "rewritten_rules": []}):
            with self.assertRaisesRegex(RuntimeError, "session_scope_mismatch"):
                devbox_deploy.deploy(self._deploy_args(local_state))

        ssh_scripts = [c[-1] for c in commands if c and c[0] == "ssh"]
        # Units must NEVER be enabled/restarted when imported account mismatches last-scope.
        self.assertFalse(any("enable --now" in s for s in ssh_scripts))
        # Rollback script must guard ~/.persona deletion with deploy marker and verify systemd.
        rb = next(s for s in ssh_scripts if "systemctl --user disable" in s)
        self.assertIn(".deploy-marker-", rb)
        self.assertIn("systemctl --user show-environment >/dev/null", rb)
        # Because remote rollback could not verify systemd stopped, Mac must NOT be restarted.
        bootstraps = [c for c in commands if c[:2] == ["launchctl", "bootstrap"]]
        self.assertEqual(bootstraps, [])

    def test_live_venv_chromium_verified_and_marker_preserved_until_plist_archive_commits(self):
        local_state = self.root / "local-state"
        (local_state / "dashboard").mkdir(parents=True)
        (local_state / "dashboard" / "last-scope").write_text("https://feishu.example.com/main\n")
        dash_plist = self.root / "dash.plist"
        msg_plist = self.root / "msg.plist"
        dash_plist.write_text("plist")
        msg_plist.write_text("plist")
        tunnel_plist = self.root / "tunnel.plist"
        commands = []
        preflight_pythons = []

        def fake_preflight(host, *, python_bin, remote_home, remote_workdir):
            preflight_pythons.append(python_bin)
            return {"ok": True, "no_sandbox": False}

        def fake_run_step(cmd, *, check=True, input_bytes=None, capture=False):
            commands.append(cmd)
            if "export-session" in cmd:
                payload = json.dumps({"scope": "https://feishu.example.com/main", "storage_state": {}}).encode()
                return subprocess.CompletedProcess(cmd, 0, payload, b"")
            if cmd and cmd[0] == "ssh" and "import-session" in cmd[-1]:
                ok = json.dumps({"scope": "https://feishu.example.com/main", "verified": True}).encode()
                return subprocess.CompletedProcess(cmd, 0, ok, b"")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")

        with patch.object(devbox_deploy, "DEFAULT_DASHBOARD_PLIST", dash_plist), \
                patch.object(devbox_deploy, "DEFAULT_MESSENGER_PLIST", msg_plist), \
                patch.object(devbox_deploy, "DEFAULT_TUNNEL_PLIST", tunnel_plist), \
                patch.object(devbox_deploy, "run_step", side_effect=fake_run_step), \
                patch.object(devbox_deploy, "remote_preflight", side_effect=fake_preflight), \
                patch.object(devbox_deploy, "wait_local_processes_stopped"), \
                patch.object(devbox_deploy, "snapshot_local_state", return_value={"databases": [], "files": [], "total_bytes": 0, "rewritten_rules": []}), \
                patch.object(devbox_deploy, "verify_live_cutover", return_value={"remote": {}, "tunnel_http": 401}), \
                patch.object(devbox_deploy.shutil, "copy2", side_effect=OSError("archive_failed")):
            with self.assertRaisesRegex(OSError, "archive_failed"):
                devbox_deploy.deploy(self._deploy_args(local_state))

        # Both staging venv and promoted live venv must be preflighted with real Chromium before stopping Mac.
        self.assertEqual(len(preflight_pythons), 2)
        self.assertIn(".staging-", preflight_pythons[0])
        self.assertEqual(preflight_pythons[1], "/home/user/code/personal/one-persona/.venv/bin/python")
        ssh_scripts = [c[-1] for c in commands if c and c[0] == "ssh"]
        # Marker must NOT have been deleted before plist archive succeeded.
        self.assertFalse(any(s.startswith("rm -f ") and ".deploy-marker-" in s for s in ssh_scripts))
        # Rollback ran with disable+UnitFileState verification and marker-guarded cleanup.
        self.assertTrue(any("remote_unit_still_enabled" in s and ".deploy-marker-" in s for s in ssh_scripts))


class DashboardAccessGateTest(DashboardTestBase):
    def setUp(self):
        super().setUp()
        self.dashboard.access_secret = "super-secret-devbox-key"
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.dashboard = self.dashboard
        self.server.stopping = False
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.http_thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.http_thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.http_thread.join()
        super().tearDown()

    def test_root_page_requires_access_secret_cookie_before_revealing_browser_token(self):
        with closing(HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)) as conn:
            conn.request("GET", "/")
            resp = conn.getresponse()
            body = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 401)
            self.assertNotIn(self.dashboard.browser_token, body)

            # Wrong secret -> 403
            bad = urlencode({"secret": "wrong"}).encode()
            conn.request("POST", "/auth/login", bad, {
                "Content-Type": "application/x-www-form-urlencoded",
                "Origin": self.origin,
            })
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)

            # Correct secret -> 303 + HttpOnly SameSite=Strict cookie -> GET / returns 200 with token
            good = urlencode({"secret": "super-secret-devbox-key"}).encode()
            conn.request("POST", "/auth/login", good, {
                "Content-Type": "application/x-www-form-urlencoded",
                "Origin": self.origin,
            })
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 303)
            cookie = resp.getheader("Set-Cookie") or ""
            self.assertIn("HttpOnly", cookie)
            self.assertIn("SameSite=Strict", cookie)

            conn.request("GET", "/", headers={"Cookie": "persona_auth=super-secret-devbox-key"})
            resp = conn.getresponse()
            html = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
            self.assertIn(self.dashboard.browser_token, html)

            # Watcher header auth works on /watch and rejects missing/wrong token
            event_body = json.dumps({"type": "watch.gap", "event_id": "gap-1"}).encode()
            conn.request("POST", "/watch", event_body, {"Content-Type": "application/json"})
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)
            conn.request("POST", "/watch", event_body, {
                "Content-Type": "application/json",
                "X-Persona-Watch-Token": self.dashboard.watch_token,
            })
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            self.assertEqual(json.loads(resp.read()), {"ok": True})


if __name__ == "__main__":
    unittest.main()
