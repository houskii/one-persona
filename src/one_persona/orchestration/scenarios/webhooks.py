"""Outgoing webhooks for Persona hub events, with signing, retries and a delivery log."""
from contextlib import closing
import hashlib
import hmac
import json
import os
from pathlib import Path
from secrets import token_hex
import sqlite3
import sys
from threading import Condition, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from one_persona.storage.history_watch import open_private_db


WEBHOOKS_PATH = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser() / "dashboard" / "webhooks.sqlite3"
EVENT_TYPES = {
    "message.received": "别人发来的新消息",
    "message.mentioned": "@我或@所有人的消息",
    "message.replied": "回复我的消息",
    "message.updated": "消息被编辑、撤回或删除",
    "analysis.created": "LLM 对新消息的分析结果",
    "contact.requested": "新的联系人申请",
    "chat.join_requested": "申请加入我管理的群",
    "session.login_required": "网页登录失效",
    "session.restored": "网页登录恢复",
    "watch.gap": "推送中断，可能漏收消息",
    "webhook.test": "测试事件",
}
# Seconds to wait before each retry. A delivery that still fails after the last one is marked failed.
RETRY_DELAYS = (10, 30, 120, 600, 1800, 3600, 3 * 3600)
TIMEOUT = 5
BATCH = 20


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, url):
        return None


def now_ms():
    return time.time_ns() // 1_000_000


def valid_url(url):
    try:
        target = urlsplit(url)
    except ValueError:
        return False
    return target.scheme in ("http", "https") and bool(target.hostname) and target.username is None and len(url) <= 2048


def signature(secret, timestamp, body):
    digest = hmac.new(secret.encode(), f"{timestamp}.".encode() + body, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


class Webhooks:
    def __init__(self, path=WEBHOOKS_PATH):
        self.path = path
        self.condition = Condition()
        self.closed = False
        self.post = build_opener(NoRedirect()).open
        with closing(open_private_db(path)) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS webhook (
                    id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1, description TEXT, created_at INTEGER NOT NULL
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS delivery (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, webhook TEXT NOT NULL, event_id TEXT NOT NULL,
                    type TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                    next_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', last_status INTEGER,
                    last_error TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER,
                    UNIQUE (webhook, event_id)
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS delivery_due ON delivery(status, next_at)")

    # Configuration, also used by the CLI while the hub is not running.

    def add(self, url, events=("*",), description=None):
        if not valid_url(url):
            raise ValueError("expected_http_webhook_url")
        events = list(dict.fromkeys(events)) or ["*"]
        unknown = [event for event in events if event != "*" and event not in EVENT_TYPES]
        if unknown:
            raise ValueError("unknown_webhook_event: " + ",".join(unknown))
        hook = {"id": "wh_" + token_hex(6), "url": url, "events": events, "secret": "whsec_" + token_hex(24),
                "enabled": True, "description": description, "created_at": now_ms()}
        with closing(open_private_db(self.path)) as db, db:
            db.execute("INSERT INTO webhook VALUES (?, ?, ?, ?, 1, ?, ?)", (
                hook["id"], url, json.dumps(events), hook["secret"], description, hook["created_at"]))
        return hook

    def remove(self, hook):
        with closing(open_private_db(self.path)) as db, db:
            removed = db.execute("DELETE FROM webhook WHERE id=?", (hook,)).rowcount
            db.execute("DELETE FROM delivery WHERE webhook=? AND status='pending'", (hook,))
        if not removed:
            raise ValueError("unknown_webhook")

    def set_enabled(self, hook, enabled):
        with closing(open_private_db(self.path)) as db, db:
            if not db.execute("UPDATE webhook SET enabled=? WHERE id=?", (int(enabled), hook)).rowcount:
                raise ValueError("unknown_webhook")

    def hooks(self, include_secret=False):
        with closing(open_private_db(self.path)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute("SELECT * FROM webhook ORDER BY created_at").fetchall()
            stats = {row[0]: row[1:] for row in db.execute("""
                SELECT webhook, sum(status='delivered'), sum(status='pending'), sum(status='failed'), max(delivered_at)
                FROM delivery GROUP BY webhook
            """)}
        result = []
        for row in rows:
            item = dict(row)
            item["events"] = json.loads(item["events"])
            item["enabled"] = bool(item["enabled"])
            delivered, pending, failed, last = stats.get(item["id"], (0, 0, 0, None))
            item["deliveries"] = {"delivered": delivered or 0, "pending": pending or 0, "failed": failed or 0,
                                  "last_delivered_at": last}
            if not include_secret:
                item["secret"] = item["secret"][:10] + "…"
            result.append(item)
        return result

    def deliveries(self, limit=20, hook=None):
        where, params = ("WHERE webhook=?", [hook]) if hook else ("", [])
        with closing(open_private_db(self.path)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(f"""
                SELECT id, webhook, event_id, type, attempts, next_at, status, last_status, last_error, created_at,
                delivered_at FROM delivery {where} ORDER BY id DESC LIMIT ?
            """, (*params, limit)).fetchall()
        return [dict(row) for row in rows]

    # Delivery, run by the hub.

    def emit(self, event, only=None):
        """Queue an event for every enabled webhook that subscribes to its type. Repeats of an event id are ignored."""
        body = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
        queued = 0
        with closing(open_private_db(self.path)) as db, db:
            for hook, events in db.execute("SELECT id, events FROM webhook WHERE enabled=1").fetchall():
                wanted = json.loads(events)
                if only is not None and hook != only:
                    continue
                if only is None and "*" not in wanted and event["type"] not in wanted:
                    continue
                queued += db.execute("""
                    INSERT OR IGNORE INTO delivery (webhook, event_id, type, payload, next_at, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                """, (hook, event["id"], event["type"], body, now_ms(), now_ms())).rowcount
        if queued:
            with self.condition:
                self.condition.notify_all()
        return queued

    def start(self):
        Thread(target=self.run, name="persona-webhooks", daemon=True).start()

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()

    def run(self):
        while True:
            with self.condition:
                if self.closed:
                    return
                self.condition.wait(2)
                if self.closed:
                    return
            try:
                self.deliver_due()
            except (OSError, sqlite3.Error) as error:
                print(f"Webhook delivery failed: {error}", file=sys.stderr, flush=True)

    def deliver_due(self):
        with closing(open_private_db(self.path)) as db:
            due = db.execute("""
                SELECT delivery.id, delivery.type, delivery.payload, delivery.attempts, webhook.url, webhook.secret
                FROM delivery JOIN webhook ON webhook.id = delivery.webhook
                WHERE delivery.status='pending' AND delivery.next_at <= ? AND webhook.enabled=1
                ORDER BY delivery.id LIMIT ?
            """, (now_ms(), BATCH)).fetchall()
        for delivery, kind, payload, attempts, url, secret in due:
            status, error = self.send(delivery, kind, payload.encode(), url, secret)
            attempts += 1
            with closing(open_private_db(self.path)) as db, db:
                if status is not None and 200 <= status < 300:
                    db.execute("""
                        UPDATE delivery SET status='delivered', attempts=?, last_status=?, last_error=NULL,
                        delivered_at=? WHERE id=?
                    """, (attempts, status, now_ms(), delivery))
                else:
                    # Redirects are not followed, and other client errors will not succeed on retry.
                    failed = attempts > len(RETRY_DELAYS) or (status is not None and 300 <= status < 500
                                                               and status not in (408, 409, 425, 429))
                    delay = RETRY_DELAYS[min(attempts - 1, len(RETRY_DELAYS) - 1)]
                    db.execute("""
                        UPDATE delivery SET status=?, attempts=?, last_status=?, last_error=?, next_at=? WHERE id=?
                    """, ("failed" if failed else "pending", attempts, status, error, now_ms() + delay * 1000, delivery))
        if due:
            with closing(open_private_db(self.path)) as db, db:
                db.execute("DELETE FROM delivery WHERE status='delivered' AND delivered_at < ?", (now_ms() - 7 * 86_400_000,))
                db.execute("DELETE FROM delivery WHERE status='failed' AND created_at < ?", (now_ms() - 30 * 86_400_000,))

    def send(self, delivery, kind, body, url, secret):
        timestamp = int(time.time())
        request = Request(url, data=body, method="POST", headers={
            "Content-Type": "application/json; charset=utf-8", "User-Agent": "Persona-Webhooks/1",
            "X-Persona-Event": kind, "X-Persona-Delivery": str(delivery),
            "X-Persona-Signature": signature(secret, timestamp, body),
        })
        try:
            with self.post(request, timeout=TIMEOUT) as reply:
                return reply.status, None
        except HTTPError as error:
            error.close()
            return error.code, f"http_{error.code}"
        except (URLError, OSError) as error:
            return None, str(getattr(error, "reason", error))[:200]
