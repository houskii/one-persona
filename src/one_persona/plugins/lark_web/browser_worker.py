"""Persona side of the Playwright worker: process supervision, request routing and the push log."""
from contextlib import closing
import ctypes
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
from threading import Condition, Event, Lock, Thread
import time
from uuid import uuid4

from one_persona.storage.history_watch import open_private_db


HERE = Path(__file__).resolve().parent
WORKER = HERE / "playwright_worker.py"
DEFAULT_PROFILE = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser() / "browser" / "default"
STARTUP_WAIT = 30
PUSH_BATCH_LIMIT = 2048
PUSH_RETENTION_MS = 24 * 60 * 60 * 1000
PUSH_RETENTION_ROWS = 50_000
MEMORY_TTL = 5
# The messenger's memory follows the size of its IndexedDB. Above either limit the worker clears the
# store and reopens the page, at most once per interval.
PAGE_MEMORY_LIMIT_MB = 3072
STORAGE_LIMIT_MB = 2048
STORAGE_RESET_INTERVAL = 30 * 60
MEMORY_CHECK_INTERVAL = 60
# Restart the worker if consecutive transport-level failures indicate a wedged page/SDK despite a live passport.
FAILURE_RESTART_THRESHOLD = 5
FAILURE_RESTART_COOLDOWN = 120


def worker_python():
    configured = os.environ.get("PERSONA_WORKER_PYTHON")
    if configured:
        return configured
    local = HERE / ".venv" / "bin" / "python"
    return str(local) if local.exists() else sys.executable


def milliseconds():
    return time.time_ns() // 1_000_000


class RusageInfo(ctypes.Structure):
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in (
        "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins", "wired_size", "resident_size",
        "phys_footprint", "proc_start_abstime", "proc_exit_abstime")]


try:
    LIBPROC = ctypes.CDLL("/usr/lib/libproc.dylib")
except OSError:
    LIBPROC = None


def footprint_kb(pid):
    """Physical footprint as Activity Monitor shows it. Shared pages are not counted again for each process."""
    if LIBPROC is None:
        return None
    info = RusageInfo()
    if LIBPROC.proc_pid_rusage(pid, 0, ctypes.byref(info)) != 0:
        return None
    return info.phys_footprint // 1024


def process_memory(root):
    """Memory of the worker, the Playwright driver and the Chromium process tree, in MB."""
    try:
        listing = subprocess.run(["ps", "-axo", "pid=,ppid=,rss=,comm="], capture_output=True, text=True,
                                 timeout=2, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    children, rss, names = {}, {}, {}
    for line in listing.splitlines():
        fields = line.split(None, 3)
        if len(fields) < 3 or not fields[0].isdigit() or not fields[1].isdigit() or not fields[2].isdigit():
            continue
        pid, parent, size = map(int, fields[:3])
        children.setdefault(parent, []).append(pid)
        measured = footprint_kb(pid)
        rss[pid] = measured if measured is not None else size
        names[pid] = fields[3] if len(fields) > 3 else ""
    if root not in rss:
        return None

    def tree(pid):
        pending, total = [pid], 0
        while pending:
            current = pending.pop()
            total += rss.get(current, 0)
            pending.extend(children.get(current, ()))
        return total

    drivers = [pid for pid in children.get(root, ()) if "node" in names.get(pid, "").rsplit("/", 1)[-1]]
    driver = sum(rss.get(pid, 0) for pid in drivers)
    browsers = [child for pid in drivers for child in children.get(pid, ())]
    chromium = sum(tree(child) for child in browsers)
    pending, largest = list(browsers), 0
    while pending:
        current = pending.pop()
        largest = max(largest, rss.get(current, 0))
        pending.extend(children.get(current, ()))
    return {"worker": round(rss[root] / 1024), "driver": round(driver / 1024), "chromium": round(chromium / 1024),
            "largest": round(largest / 1024)}


class PushLog:
    """Push batches that the page handed over, kept until each watcher acknowledges its drain."""

    def __init__(self, path):
        self.path = path
        self.lock = Lock()
        self.subscriptions = {}
        with closing(open_private_db(path)) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS push_batch (
                    generation TEXT NOT NULL, batch_id TEXT NOT NULL, stored_at INTEGER NOT NULL,
                    PRIMARY KEY (generation, batch_id)
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS push_event (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    scope TEXT NOT NULL,
                    chat_id TEXT,
                    kind TEXT NOT NULL,
                    event TEXT,
                    dropped INTEGER NOT NULL DEFAULT 0,
                    stored_at INTEGER NOT NULL
                )
            """)

    def last_seq(self, db):
        return db.execute("SELECT coalesce(max(seq), 0) FROM push_event").fetchone()[0]

    def store(self, batch):
        """Commit a batch once. Returns True when the batch is durable and may be acknowledged."""
        scope, generation, batch_id = batch["account_scope"], batch["generation"], batch["batch_id"]
        stored_at = milliseconds()
        rows = []
        for event in batch["events"]:
            if isinstance(event, dict) and isinstance(event.get("type"), str) and isinstance(event.get("chat_id"), str):
                rows.append((scope, event["chat_id"], "event", json.dumps({**event, "stored_at": stored_at}), 0))
        if batch.get("dropped"):
            rows.append((scope, None, "dropped", None, batch["dropped"]))
        if batch.get("recovery"):
            rows.append((scope, None, "recovery", None, 0))
        with self.lock, closing(open_private_db(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            inserted = db.execute("INSERT OR IGNORE INTO push_batch VALUES (?, ?, ?)",
                                  (generation, batch_id, stored_at)).rowcount
            if inserted:
                db.executemany("""
                    INSERT INTO push_event (scope, chat_id, kind, event, dropped, stored_at) VALUES (?, ?, ?, ?, ?, ?)
                """, [(*row, stored_at) for row in rows])
                self.trim(db, stored_at)
        return True

    def mark_recovery(self, scope):
        with self.lock, closing(open_private_db(self.path)) as db, db:
            db.execute("INSERT INTO push_event (scope, kind, stored_at) VALUES (?, 'recovery', ?)", (scope, milliseconds()))

    @staticmethod
    def trim(db, now):
        db.execute("DELETE FROM push_event WHERE stored_at < ?", (now - PUSH_RETENTION_MS,))
        db.execute("DELETE FROM push_event WHERE seq <= (SELECT max(seq) FROM push_event) - ?", (PUSH_RETENTION_ROWS,))
        db.execute("DELETE FROM push_batch WHERE stored_at < ?", (now - PUSH_RETENTION_MS,))

    def stop(self, subscription):
        with self.lock:
            return {"stopped": self.subscriptions.pop(subscription, None) is not None}

    def drain(self, request, scope):
        """Return the events after the subscription's cursor, with the page contract of push_drain."""
        now = time.monotonic()
        subscription_id, chat = request["subscription"], request.get("chat")
        with self.lock, closing(open_private_db(self.path)) as db:
            for key in [key for key, value in self.subscriptions.items() if value["expires"] < now]:
                del self.subscriptions[key]
            subscription = self.subscriptions.get(subscription_id)
            if subscription is not None and subscription["scope"] != scope:
                del self.subscriptions[subscription_id]
                raise ValueError("messenger_account_changed")
            if subscription is not None and subscription["chat"] != chat:
                raise ValueError("push_subscription_scope_mismatch")
            started = subscription is None
            if started:
                subscription = {"chat": chat, "scope": scope, "cursor": self.last_seq(db), "batch": None, "end": None}
                self.subscriptions[subscription_id] = subscription
            subscription["expires"] = now + request["idle_ms"] / 1000
            retain = request.get("retain_batch") is True
            if retain:
                batch = subscription["batch"]
                if batch is not None and batch["batch_id"] == request.get("acknowledged_batch"):
                    subscription["cursor"], subscription["batch"] = subscription["end"], None
                if subscription["batch"] is not None:
                    return subscription["batch"]
            first = db.execute("SELECT min(seq) FROM push_event").fetchone()[0]
            rows = db.execute("""
                SELECT seq, chat_id, kind, event, dropped FROM push_event
                WHERE seq > ? AND scope = ? ORDER BY seq LIMIT ?
            """, (subscription["cursor"], scope, PUSH_BATCH_LIMIT)).fetchall()
            events, dropped, recovery, end = [], 0, False, subscription["cursor"]
            if not started and first is not None and subscription["cursor"] < first - 1:
                dropped += 1
            for seq, row_chat, kind, event, count in rows:
                end = seq
                if kind == "event" and (chat is None or row_chat == chat):
                    events.append(json.loads(event))
                elif kind == "dropped":
                    dropped += count
                elif kind == "recovery":
                    recovery = True
            result = {"started": started, "dropped": dropped, "events": events, "recovery": recovery}
            if not retain:
                subscription["cursor"] = end
                return result
            result["retained"] = True
            if events or dropped or recovery:
                result["batch_id"] = uuid4().hex
                subscription["batch"], subscription["end"] = result, end
            else:
                subscription["cursor"] = end
            return result


class WorkerMessenger:
    """Routes service requests to the Playwright worker and restarts it after failures."""

    def __init__(self, url, profile, push_log, *, timeout_for, scoped_methods, python=None):
        self.url = url
        self.profile = profile
        self.python = python or worker_python()
        self.push = push_log
        self.timeout_for = timeout_for
        self.scoped_methods = frozenset(scoped_methods)
        self.condition = Condition()
        self.write_lock = Lock()
        self.pending = {}
        self.connection = None
        self.process = None
        self.state = "stopped"
        self.scope = None
        self.generation = None
        self.error = None
        self.started_at = milliseconds()
        self.ready_at = None
        self.checked_at = None
        self.reconnected_at = None
        self.paused = False
        self.closed = False
        self.memory = (0, None)
        self.reset_at = None
        self.last_reset = None
        self.storage = None
        self.consecutive_failures = 0
        self.failure_restart_at = None
        self.last_failure_restart = None
        self.restarting = False
        self.supervisor = Thread(target=self.supervise, name="persona-worker", daemon=True)
        self.guard = Thread(target=self.guard_memory, name="persona-worker-memory", daemon=True)

    def start(self):
        self.supervisor.start()
        self.guard.start()

    def guard_memory(self):
        """Clear the messenger's IndexedDB and reopen the page when it or the renderer passes its limit."""
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.closed, timeout=MEMORY_CHECK_INTERVAL)
                if self.closed:
                    return
                process, ready = self.process, self.state == "ready"
            if process is None or not ready:
                continue
            memory = process_memory(process.pid)
            self.memory = (time.monotonic(), memory)
            storage = self.query({"method": "browser_storage"})
            size = (storage.get("result") or {}).get("indexeddb_mb") if storage.get("ok") is True else None
            if type(size) is int:
                self.storage = size
            reason = None
            if memory and memory["largest"] > PAGE_MEMORY_LIMIT_MB:
                reason = f"renderer {memory['largest']} MB"
            elif self.storage is not None and self.storage > STORAGE_LIMIT_MB:
                reason = f"indexeddb {self.storage} MB"
            recent = self.reset_at is not None and time.monotonic() - self.reset_at < STORAGE_RESET_INTERVAL
            if reason and not recent:
                self.reset_at = time.monotonic()
                print(f"Clearing the messenger storage: {reason}", file=sys.stderr, flush=True)
                try:
                    self.send({"type": "reset_storage", "reason": reason})
                except OSError:
                    pass

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
        self.shutdown_worker()

    def supervise(self):
        delay = 1
        while True:
            with self.condition:
                while self.paused and not self.closed:
                    self.condition.wait()
                if self.closed:
                    return
            parent, child = socket.socketpair()
            try:
                process = subprocess.Popen(
                    [self.python, str(WORKER), "serve", "--fd", str(child.fileno()),
                     "--profile", str(self.profile), "--url", self.url],
                    pass_fds=(child.fileno(),), stdin=subprocess.DEVNULL,
                )
            except OSError as error:
                parent.close()
                process = None
                self.error = f"worker_start_failed: {error}"
                print(f"Unable to start the Playwright worker: {error}", file=sys.stderr, flush=True)
            finally:
                child.close()
            started = time.monotonic()
            if process is not None:
                with self.condition:
                    self.connection, self.process, self.state = parent, process, "starting"
                    self.condition.notify_all()
                try:
                    self.read(parent)
                except (OSError, sqlite3.Error) as error:
                    # A worker that dies mid-message ends this connection only. The supervisor starts another.
                    print(f"Playwright worker connection closed: {error}", file=sys.stderr, flush=True)
                finally:
                    self.stop_process(process)
                    with self.condition:
                        self.connection = self.process = None
                        self.generation = None
                        if self.state != "login_required":
                            self.state = "stopped"
                        for entry in self.pending.values():
                            entry[1] = {"ok": False, "error": "browser_call_failed"}
                            entry[0].set()
                        self.pending.clear()
                        self.condition.notify_all()
                    parent.close()
            delay = 1 if time.monotonic() - started > 60 else min(delay * 2, 30)
            with self.condition:
                if not self.paused and not self.closed:
                    self.condition.wait(delay)

    @staticmethod
    def stop_process(process):
        # A worker that closed its connection is closing Chromium, which saves the profile's cookies.
        for stop in (None, process.terminate, process.kill):
            if stop is not None and process.poll() is None:
                stop()
            try:
                process.wait(timeout=10)
                return
            except subprocess.TimeoutExpired:
                continue

    def shutdown_worker(self):
        with self.condition:
            process = self.process
        if process is None:
            return
        try:
            self.send({"type": "shutdown"})
        except OSError:
            pass
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.terminate()
        with self.condition:
            self.condition.wait_for(lambda: self.process is not process, timeout=15)

    def restart_worker(self):
        try:
            self.shutdown_worker()
        finally:
            with self.condition:
                self.restarting = False

    @staticmethod
    def is_transport_failure(request, response):
        if not isinstance(response, dict) or response.get("ok") is True:
            return False
        error = response.get("error")
        # Business errors from the messenger carry an integer code (e.g. 100000 for expired history positions).
        if error == "messenger_request_failed" and response.get("code") is None:
            return True
        if error == "browser_error":
            return True
        if error == "browser_call_timed_out":
            method = request.get("method", "")
            pages = request.get("pages")
            if method.startswith("archive_") or (isinstance(pages, int) and pages > 1):
                return False
            return True
        return False

    def record_outcome(self, request, response, generation):
        restart_reason = None
        with self.condition:
            if generation is None or generation != self.generation:
                return
            if isinstance(response, dict) and response.get("ok") is True:
                self.consecutive_failures = 0
                return
            if not self.is_transport_failure(request, response):
                return
            self.consecutive_failures += 1
            now = time.monotonic()
            cooling = (self.failure_restart_at is not None
                       and now - self.failure_restart_at < FAILURE_RESTART_COOLDOWN)
            if (self.consecutive_failures >= FAILURE_RESTART_THRESHOLD
                    and not cooling and not self.restarting and not self.paused and not self.closed):
                self.restarting = True
                self.failure_restart_at = now
                self.consecutive_failures = 0
                error = response.get("error") or "unknown"
                restart_reason = f"{FAILURE_RESTART_THRESHOLD} consecutive {error} failures"
                self.last_failure_restart = {"at": milliseconds(), "reason": restart_reason}
        if restart_reason:
            print(f"Restarting Playwright worker: {restart_reason}", file=sys.stderr, flush=True)
            Thread(target=self.restart_worker, name="persona-worker-restart", daemon=True).start()

    def send(self, message):
        with self.condition:
            connection = self.connection
        if connection is None:
            raise OSError("worker_unavailable")
        data = json.dumps({"v": 1, **message}, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        with self.write_lock:
            connection.sendall(data)

    def read(self, connection):
        with connection.makefile("rb") as reader:
            for line in reader:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if isinstance(message, dict):
                    self.receive(message)

    def receive(self, message):
        kind = message.get("type")
        if kind == "result":
            with self.condition:
                entry = self.pending.pop(message.get("request_id"), None)
            if entry is not None:
                entry[1] = {key: message[key] for key in ("ok", "result", "error", "code") if key in message}
                entry[0].set()
        elif kind == "events":
            batch = message
            if (batch.get("generation") != self.generation or batch.get("account_scope") != self.scope
                    or not isinstance(batch.get("batch_id"), str) or not isinstance(batch.get("events"), list)):
                return
            try:
                self.push.store(batch)
            except (OSError, sqlite3.Error) as error:
                print(f"Push batch not saved: {error}", file=sys.stderr, flush=True)
                return
            try:
                self.send({"type": "ack", "generation": batch["generation"], "batch_id": batch["batch_id"]})
            except OSError:
                # The batch is already saved. The worker has exited, and its successor starts a new generation.
                pass
        elif kind == "ready":
            scope, generation = message.get("account_scope"), message.get("generation")
            if not isinstance(scope, str) or not isinstance(generation, str):
                return
            now = milliseconds()
            with self.condition:
                if self.ready_at is not None:
                    self.reconnected_at = now
                self.scope, self.generation, self.state, self.error = scope, generation, "ready", None
                self.consecutive_failures = 0
                self.ready_at = self.checked_at = now
                self.condition.notify_all()
            # Watchers started before this page reconcile from their saved positions.
            self.push.mark_recovery(scope)
        elif kind == "heartbeat":
            if message.get("generation") == self.generation and message.get("account_scope") == self.scope:
                self.checked_at = milliseconds()
        elif kind == "storage_reset":
            self.last_reset = {"at": milliseconds(), "reason": str(message.get("reason"))[:100],
                               "indexeddb_mb": message.get("indexeddb_mb")}
            print(f"Messenger storage cleared ({self.last_reset['reason']}, "
                  f"{self.last_reset['indexeddb_mb']} MB)", file=sys.stderr, flush=True)
        elif kind == "status":
            with self.condition:
                state = message.get("state")
                if state in ("starting", "login_required", "unavailable"):
                    self.state = state
                    self.generation = None
                    self.error = message.get("error")
                self.condition.notify_all()

    def status(self):
        with self.condition:
            process = self.process
            result = {
                "backend": "playwright", "state": self.state, "account_scope": self.scope,
                "generation": self.generation, "error": self.error, "started_at": self.started_at,
                "ready_at": self.ready_at, "checked_at": self.checked_at, "reconnected_at": self.reconnected_at,
                "paused": self.paused, "indexeddb_mb": self.storage, "last_storage_reset": self.last_reset,
                "last_failure_restart": self.last_failure_restart,
            }
        sampled, memory = self.memory
        if process is not None and time.monotonic() - sampled >= MEMORY_TTL:
            memory = process_memory(process.pid)
            self.memory = (time.monotonic(), memory)
        result["memory_mb"] = memory if process is not None else None
        result["memory_sampled_at"] = milliseconds() if result["memory_mb"] else None
        return result

    def pause(self):
        with self.condition:
            self.paused = True
            self.condition.notify_all()
        self.shutdown_worker()
        return {"paused": True}

    def resume(self):
        with self.condition:
            self.paused = False
            if self.state == "login_required":
                self.state = "stopped"
            self.condition.notify_all()
        return {"paused": False}

    def query(self, request):
        method = request["method"]
        try:
            if method == "service_status":
                return {"ok": True, "result": self.status()}
            if method == "worker_pause":
                return {"ok": True, "result": self.pause()}
            if method == "worker_resume":
                return {"ok": True, "result": self.resume()}
            if method == "storage_reset":
                self.reset_at = time.monotonic()
                self.send({"type": "reset_storage", "reason": "requested"})
                return {"ok": True, "result": {"requested": True}}
            if method in ("push_drain", "push_stop"):
                return self.query_push(request)
        except (ValueError, OSError) as error:
            return {"ok": False, "error": str(error)}
        timeout = self.timeout_for(request)
        with self.condition:
            self.condition.wait_for(lambda: self.state in ("ready", "login_required") or self.paused,
                                    timeout=min(timeout, STARTUP_WAIT))
            if self.state == "login_required":
                return {"ok": False, "error": "login_required"}
            if self.state != "ready" or self.connection is None:
                return {"ok": False, "error": "messenger_runtime_unavailable"}
            generation = self.generation
            request_id = uuid4().hex
            entry = [Event(), None]
            self.pending[request_id] = entry
        params = {key: value for key, value in request.items() if key != "method"}
        try:
            self.send({"type": "request", "request_id": request_id, "method": method, "params": params,
                       "account_scope": request.get("scope"), "timeout_ms": int(timeout * 1000),
                       "verify_scope": method in self.scoped_methods})
        except OSError:
            with self.condition:
                self.pending.pop(request_id, None)
            return {"ok": False, "error": "browser_call_failed"}
        if not entry[0].wait(timeout + 3):
            with self.condition:
                self.pending.pop(request_id, None)
            response = {"ok": False, "error": "browser_call_timed_out"}
            self.record_outcome(request, response, generation)
            return response
        response = entry[1]
        self.record_outcome(request, response, generation)
        return response

    def query_push(self, request):
        if request["method"] == "push_stop":
            return {"ok": True, "result": self.push.stop(request["subscription"])}
        with self.condition:
            current = self.scope
        scope = request.get("scope") or current
        if scope is None:
            return {"ok": False, "error": "messenger_runtime_unavailable"}
        if current is not None and scope != current:
            return {"ok": False, "error": "messenger_account_changed"}
        return {"ok": True, "result": self.push.drain(request, scope)}
