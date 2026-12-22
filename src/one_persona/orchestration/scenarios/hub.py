"""Persona's event hub: dispatches verified watcher events, analyses and quick commands."""
from contextlib import closing
import json
import math
from secrets import token_hex
import sqlite3
import sys
from threading import Condition, Lock, Thread
import time
from uuid import uuid4

from one_persona.orchestration.scenarios.agent import (CONFIG_PATH, FORWARD_EXCERPT_CHARS, AnalysisError, Analyst, analysis_message, message_day,
                   is_system_message, message_timestamp, transcript_line)
from one_persona.orchestration.agents.ama import Ama, match_auto
from one_persona.storage.history_watch import open_private_db
from one_persona.plugins.im_shadow_lark.local_events import LocalEvents
from one_persona.context_gateway.daemon import web_id
from one_persona.orchestration.scenarios.webhooks import Webhooks


CONTACT_POLL_INTERVAL = 60
HUB_EVENT_LIMIT = 2000
FORWARD_CONTEXT_LIMIT = 5
FORWARD_EXCERPT_ITEMS = 20
IMAGE_OCR_CONTEXT_LIMIT = 25
AUTO_ANALYSIS_MAX_AGE_MS = 24 * 3_600_000
BACKFILL_MAX_MESSAGES = 2000
BACKFILL_BATCH_SIZE = 100
ASSISTANT = {"id": "persona", "name": "Persona 助手"}


def split_backfill_batches(messages, batch_size=BACKFILL_BATCH_SIZE):
    """Group historical messages by local day and split large days into balanced chunks."""
    if not messages:
        return []
    limit = max(1, int(batch_size))
    days = []
    current_day = None
    current_rows = []
    for row in messages:
        day = message_day(message_timestamp(row.get("time")))
        if current_rows and day != current_day:
            days.append(current_rows)
            current_rows = []
        current_day = day
        current_rows.append(row)
    if current_rows:
        days.append(current_rows)
    batches = []
    for rows in days:
        if len(rows) <= limit:
            batches.append(rows)
            continue
        chunks = math.ceil(len(rows) / limit)
        base, extra = divmod(len(rows), chunks)
        offset = 0
        for index in range(chunks):
            size = base + (1 if index < extra else 0)
            batches.append(rows[offset:offset + size])
            offset += size
    return batches


def now_ms():
    return time.time_ns() // 1_000_000


def mentions(content, user, *, direct=False):
    """Whether a rich-text message @mentions this user or everyone."""
    if isinstance(content, dict) and isinstance(content.get("mentions"), list):
        if any(isinstance(row, dict) and str(row.get("id")) == user for row in content["mentions"]):
            return True
    rich = content.get("richText") if isinstance(content, dict) else None
    elements = rich.get("elements") if isinstance(rich, dict) else None
    if not isinstance(elements, dict):
        return False
    for node in elements.values():
        at = (node.get("property") or {}).get("at") if isinstance(node, dict) else None
        if isinstance(at, dict) and (str(at.get("userId")) == user or (not direct and at.get("userId") == "all")):
            return True
    return False


def message_payload(message):
    return {
        "id": message["id"], "sender": {"id": message.get("sender_id"), "name": message.get("author")},
        "text": message.get("text"), "kind": (message.get("card") or {}).get("label") or "text",
        "time": message.get("time"), "thread_id": message.get("thread"), "parent_id": message.get("parent_id"),
        "mentions_me": message.get("mentions_me") is True,
    }


class Hub:
    def __init__(self, dashboard, webhooks=None, config_path=CONFIG_PATH):
        self.dashboard = dashboard
        self.webhooks = webhooks or Webhooks()
        self.analyst = Analyst(dashboard.state / "agent.sqlite3", self.analysis_context, self.analysis_done, config_path,
                               pending_activity=self.pending_activity, on_queue_change=self.analysis_queue_changed)
        self.ama = Ama(dashboard, config_path.with_name("ama.json"))
        self.condition = Condition()
        self.closed = False
        self.me_name = None
        self.me_avatar = None
        self.contacts_due = 0
        self.attention = {}
        self.backfill_lock = Lock()
        self.backfill_jobs = {}
        self.local_events = LocalEvents(dashboard) if dashboard.local else None
        self.subscription = token_hex(16)
        self.pushed_state = {}
        with closing(open_private_db(dashboard.database)) as db, db:
            if "hub_state" not in {column[1] for column in db.execute("PRAGMA table_info(receipts)")}:
                db.execute("ALTER TABLE receipts ADD COLUMN hub_state TEXT")
                # Receipts from before the hub existed are not announced again.
                db.execute("UPDATE receipts SET hub_state='before_hub'")
            db.execute("""
                CREATE TABLE IF NOT EXISTS hub_event (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL,
                    created_at INTEGER NOT NULL, payload TEXT NOT NULL
                )
            """)
            db.execute("CREATE TABLE IF NOT EXISTS seen_application (id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)")
        for record in reversed(self.analyst.recent(limit=300)):
            if record.get("result"):
                self.attention[record["chat"]] = self.attention_of(record)
        self.thread = Thread(target=self.run, name="persona-hub", daemon=True)

    def start(self):
        self.ama.start()
        self.webhooks.start()
        self.analyst.start()
        if self.local_events:
            self.local_events.thread.start()
        self.thread.start()

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
        self.ama.close()
        if self.local_events:
            self.local_events.close()
        self.analyst.close()
        self.webhooks.close()

    def notify(self):
        with self.condition:
            self.condition.notify_all()

    def run(self):
        while True:
            with self.condition:
                if self.closed:
                    return
                self.condition.wait(1)
                if self.closed:
                    return
            try:
                self.process_receipts()
            except (OSError, ValueError, sqlite3.Error) as error:
                print(f"Hub could not process receipts: {error}", file=sys.stderr, flush=True)
            try:
                self.drain_pushes()
            except (OSError, ValueError, KeyError, sqlite3.Error) as error:
                print(f"Hub push pending: {error}", file=sys.stderr, flush=True)
            if time.monotonic() >= self.contacts_due:
                self.contacts_due = time.monotonic() + CONTACT_POLL_INTERVAL
                try:
                    self.poll_contacts()
                except (OSError, ValueError, KeyError, sqlite3.Error) as error:
                    print(f"Hub could not read contact requests: {error}", file=sys.stderr, flush=True)

    def drain_pushes(self):
        try:
            request = {"method": "push_drain", "subscription": self.subscription, "idle_ms": 120_000,
                       "scope": self.dashboard.scope}
            if self.local_events:
                request["retain_batch"] = True
                if self.local_events.ack:
                    request["acknowledged_batch"] = self.local_events.ack
            batch = self.dashboard.call(request)
        except (OSError, ValueError):
            return
        chats = set()
        received = now_ms()
        for event in batch.get("events") or []:
            chat, kind = event.get("chat_id"), event.get("type")
            if not isinstance(chat, str):
                continue
            if kind == "message.pushed":
                chats.add(chat)
                if self.local_events:
                    if self.local_events.accept(event, received):
                        continue
                    self.handle_pushed_ama(event, received)
                    continue
                try:
                    self.handle_pushed_ama(event, received)
                except (OSError, ValueError, KeyError, sqlite3.Error) as error:
                    print(f"Hub could not handle pushed AMA message: {error}", file=sys.stderr, flush=True)
            elif kind in ("chat.preview_pushed", "thread.preview_pushed"):
                # The messenger repeats previews about once a second. Only a changed unread count or read position counts.
                key = (chat, event.get("thread_id"))
                state = tuple(event.get(field) for field in ("unread_count", "read_position", "red_badge", "last_message_position"))
                if self.pushed_state.get(key, state) != state:
                    chats.add(chat)
                self.pushed_state[key] = state
        if self.local_events:
            self.local_events.finish(batch, received)
            if chats:
                self.process_receipts()
        if len(self.pushed_state) > 5000:
            self.pushed_state.clear()
        if chats:
            self.dashboard.live_update(chats)

    def handle_pushed_ama(self, event, received):
        """Trigger AMA from real-time account pushes on unpinned chats without enrolling them in analysis."""
        if event.get("is_edited") or event.get("is_deleted") or event.get("is_recalled"):
            return
        chat, identifier, body = event.get("chat_id"), event.get("message_id"), event.get("message")
        if (not web_id(chat) or not web_id(identifier) or not isinstance(body, dict)
                or self.dashboard.account or chat in self.dashboard.chat_ids):
            return
        message = self.dashboard.message(identifier, body, event.get("thread_id"))
        if message is None:
            return
        text = message.get("text")
        if not isinstance(text, str):
            return
        if (text.strip() == "/stop" and message.get("direction") != "received"
                and message.get("sender_id") in (None, self.dashboard.user)
                and any(web_id(message.get(field)) for field in ("parent_id", "root_id", "thread"))):
            self.ama.stop_run(chat, message)
            return
        parts = text.split(maxsplit=1)
        if not parts:
            return
        try:
            config = self.ama.config()
        except (OSError, ValueError):
            return
        incoming = message.get("direction") == "received"
        command = (config["enabled"] and any(
            rule["enabled"] and parts[0] == rule["trigger"] and (not rule["chats"] or chat in rule["chats"])
            for rule in config["rules"])
            and (config["chat_scope"] != "allowlist" or chat in config["allowed_chats"])
            and (config["chat_scope"] != "denylist" or chat not in config["excluded_chats"])
            and (config["sender_policy"] != "self_only" or (
                not incoming and message.get("sender_id") in (None, self.dashboard.user))))
        automatic = incoming and config["auto_enabled"] and any(
            r["enabled"] and (r["scene"] == "private" or message.get("mentions_direct"))
            for r in config["auto_rules"])
        if not command and not automatic:
            return
        info = self.chat_info(chat)
        if not command and not match_auto(config, chat, message, self.dashboard.user, info):
            return
        if incoming and (automatic or config["sender_policy"] == "allowlist"):
            try:
                self.dashboard.describe_senders(chat, [message])
            except (OSError, ValueError):
                pass
        with self.dashboard.lock:
            self.dashboard.visible.add(chat)
        self.ama.maybe_handle(chat, message, received, info)

    # Events.

    def emit(self, kind, event_id, data):
        event = {"id": event_id, "type": kind, "created_at": now_ms(), "account": self.dashboard.scope, "data": data}
        with closing(open_private_db(self.dashboard.database)) as db, db:
            inserted = db.execute("INSERT OR IGNORE INTO hub_event (id, type, created_at, payload) VALUES (?, ?, ?, ?)",
                                  (event_id, kind, event["created_at"], json.dumps(event, ensure_ascii=False))).rowcount
            db.execute("DELETE FROM hub_event WHERE seq <= (SELECT max(seq) FROM hub_event) - ?", (HUB_EVENT_LIMIT,))
        if inserted:
            self.webhooks.emit(event)
        return bool(inserted)

    def events(self, after=0, limit=100, kinds=None):
        where, params = "WHERE seq > ?", [after]
        if kinds:
            where += f" AND type IN ({','.join('?' for _ in kinds)})"
            params += list(kinds)
        with closing(open_private_db(self.dashboard.database)) as db:
            rows = db.execute(f"SELECT seq, payload FROM hub_event {where} ORDER BY seq DESC LIMIT ?",
                              (*params, limit)).fetchall()
        return [{"seq": seq, **json.loads(payload)} for seq, payload in reversed(rows)]

    def chat_info(self, chat):
        dashboard = self.dashboard
        preview = dashboard.chat_metadata.get(chat)
        if preview is None:
            try:
                dashboard.remember_previews(dashboard.read({"method": "chat_previews", "ids": [chat]})["chats"])
            except (OSError, ValueError):
                pass
            preview = dashboard.chat_metadata.get(chat, {})
        view = dashboard.chat_view(chat, preview, None)
        return {"id": chat, "name": view["name"], "kind": view["kind"], "muted": view["muted"], "bot": view["bot"],
                "pinned": view["watched"]}

    def process_receipts(self):
        with closing(open_private_db(self.dashboard.database)) as db:
            rows = db.execute("""
                SELECT event_id, chat, type, message, reason, received FROM receipts WHERE hub_state IS NULL
                ORDER BY received, rowid LIMIT 20
            """).fetchall()
        for event_id, chat, kind, message, reason, received in rows:
            try:
                self.handle(event_id, chat, kind, json.loads(message) if message else None, reason, received)
                state = "done"
            except (OSError, ValueError, KeyError) as error:
                state = f"error: {error}"[:200]
            with closing(open_private_db(self.dashboard.database)) as db, db:
                db.execute("UPDATE receipts SET hub_state=? WHERE event_id=?", (state, event_id))

    def handle(self, event_id, chat, kind, message, reason, received):
        if kind in ("watch.gap", "watch.chat_gap"):
            self.emit("watch.gap", f"watch.gap/{event_id}", {
                "chat": self.chat_info(chat) if chat else None, "reason": reason})
            return
        if message is None or kind not in ("message.created", "message.updated"):
            return
        info = self.chat_info(chat)
        if kind == "message.updated":
            self.emit("message.updated", f"message.updated/{event_id}", {"chat": info, "message": message_payload(message)})
            return
        sent_at = message_timestamp(message.get("time"))
        if sent_at is not None and received - sent_at > AUTO_ANALYSIS_MAX_AGE_MS:
            # Ignore historical thread backfills (>24h older than receipt time) for live analysis and webhooks.
            return
        incoming = message.get("direction") == "received"
        if incoming:
            self.dashboard.describe_senders(chat, [message])
        handled_by_ama = self.ama.maybe_handle(chat, message, received, info)
        parent = message.get("parent_id")
        replied_to_me = bool(incoming and parent and self.sent_by_me(chat, parent))
        direct = incoming and (info["kind"] == "私聊" or bool(message.get("mentions_me")) or replied_to_me)
        if not handled_by_ama:
            config = self.analyst.config()
            if (not is_system_message(message) and (config.get("include_bots") or not info["bot"])
                    and (config.get("include_muted") or not info["muted"])):
                self.analyst.enqueue(chat, message["id"], message, received=received, direct=direct)
        if not incoming:
            return
        data = {"chat": info, "message": message_payload(message)}
        self.emit("message.received", f"message.received/{chat}/{message['id']}", data)
        if message.get("mentions_me"):
            self.emit("message.mentioned", f"message.mentioned/{chat}/{message['id']}", data)
        if replied_to_me:
            self.emit("message.replied", f"message.replied/{chat}/{message['id']}", {**data, "parent_id": parent})

    def sent_by_me(self, chat, message):
        try:
            found = self.dashboard.read({"method": "message", "chat": chat, "id": message})
        except (OSError, ValueError):
            return False
        return found.get("chat_id") == chat and str((found.get("message") or {}).get("sender_id")) == self.dashboard.user

    def session_changed(self, previous, current):
        if current["login_required"] and not previous["login_required"]:
            self.emit("session.login_required", f"session.login_required/{now_ms()}", {"error": current.get("error")})
        elif current["online"] and not previous["online"] and previous["checked_at"] is not None:
            self.emit("session.restored", f"session.restored/{now_ms()}", {"checked_at": current.get("checked_at")})

    def poll_contacts(self):
        result = self.dashboard.read({"method": "contact_requests", "limit": 20})
        applications = [row for row in result["applications"] if row.get("id")]
        with closing(open_private_db(self.dashboard.database)) as db, db:
            seen = {row[0] for row in db.execute("SELECT id FROM seen_application")}
            baseline = not seen
            fresh = [row for row in applications if row["id"] not in seen]
            # The first poll records what is already there, so old requests are not announced.
            db.executemany("INSERT OR IGNORE INTO seen_application VALUES (?, ?)",
                           [(row["id"], now_ms()) for row in fresh] + ([("baseline", now_ms())] if baseline else []))
        if baseline:
            return
        for row in fresh:
            kind = "contact.requested" if row["kind"] == "contact" else "chat.join_requested"
            self.emit(kind, f"{kind}/{row['id']}", {"application": row})

    # Analysis.

    def pending_activity(self, chat, after, before):
        with closing(open_private_db(self.dashboard.database)) as db:
            return db.execute("""
                SELECT 1 FROM receipts WHERE chat=? AND hub_state IS NULL AND type='message.created'
                AND received>=? AND received<? LIMIT 1
            """, (chat, after, before)).fetchone() is not None

    def analysis_messages(self, chat, ids, *, before=None):
        """Recover known message IDs from the local receipts or the chat's normal message lookup."""
        if not ids:
            return []
        dashboard = self.dashboard
        placeholders = ",".join("?" for _ in ids)
        with closing(open_private_db(dashboard.database)) as db:
            rows = db.execute(f"""
                SELECT message FROM receipts WHERE chat=? AND received<=? AND message IS NOT NULL
                AND json_extract(message, '$.id') IN ({placeholders}) ORDER BY received DESC, rowid DESC
            """, (chat, before if before is not None else now_ms(), *ids)).fetchall()
        found = {}
        for (raw,) in rows:
            row = json.loads(raw)
            found.setdefault(row["id"], row)
        if len(found) < len(ids):
            cached = dashboard.cached("history_cache", chat) or {}
            for row in cached.get("messages", []):
                if row["id"] in ids:
                    found.setdefault(row["id"], row)
        if dashboard.session.get("online") and dashboard.allowed(chat):
            for identifier in ids:
                if identifier in found:
                    continue
                try:
                    reply = dashboard.read({"method": "message", "chat": chat, "id": identifier})
                except (ValueError, OSError):
                    break
                message = dashboard.message(identifier, reply.get("message"))
                if reply.get("chat_id") == chat and message is not None:
                    found[identifier] = message
        messages = [found[identifier] for identifier in ids if identifier in found]
        dashboard.describe_senders(chat, messages, include_self=True)
        return [analysis_message(row) for row in messages]

    def analysis_detail(self, identifier):
        record = self.analyst.detail(identifier)
        if record is None:
            return None
        detail = record["detail"]
        if detail is None:
            ids = record["message_ids"]
            detail = {"messages": self.analysis_messages(record["chat"], ids, before=record["created_at"]),
                      "original_count": len(ids), "recovered": True}
        return {**detail, "message_tags": record["message_tags"]}

    def expand_forwards(self, chat, messages):
        indices = []
        for index, message in enumerate(messages):
            card = message.get("card") or {}
            if (card.get("forward") or card.get("label") == "合并转发") and not message.get("forward_excerpt"):
                indices.append(index)
        expanded = list(messages)
        for index in reversed(indices[-FORWARD_CONTEXT_LIMIT:]):
            message = messages[index]
            try:
                items = self.dashboard.forward(chat, message["id"])["items"]
            except (OSError, ValueError):
                continue
            excerpt = "\n".join(transcript_line(row, (), " ".join((row["text"] or "").split()), me=self.me_name)
                                for row in items[:FORWARD_EXCERPT_ITEMS])
            if excerpt:
                if len(excerpt) > FORWARD_EXCERPT_CHARS:
                    excerpt = excerpt[:FORWARD_EXCERPT_CHARS - 1].rstrip() + "…"
                expanded[index] = {**message, "forward_excerpt": excerpt}
        return expanded

    def expand_images(self, chat, messages, *, target_ids=None):
        requests = []
        slots = []
        for index, message in enumerate(messages):
            if target_ids is not None and message.get("id") not in target_ids:
                continue
            if message.get("image_ocr"):
                continue
            card = message.get("card") or {}
            label = card.get("label")
            if label == "表情":
                continue
            images = card.get("images")
            if isinstance(images, list) and images:
                pic_indices = [item.get("index", pos) for pos, item in enumerate(images[:9], 1)
                               if isinstance(item, dict)]
            elif label == "图片":
                pic_indices = [1]
            else:
                continue
            valid = [pic_index for pic_index in pic_indices if isinstance(pic_index, int) and 1 <= pic_index <= 9]
            for pic_index in valid:
                requests.append((message["id"], pic_index, None))
            if valid:
                slots.append((index, message["id"], valid))
        if not requests or not hasattr(self.dashboard, "image_ocr_batch"):
            return messages
        ocr_map = self.dashboard.image_ocr_batch(chat, requests, max_uncached=IMAGE_OCR_CONTEXT_LIMIT)
        if not ocr_map:
            return messages
        expanded = list(messages)
        for index, message_id, pic_indices in slots:
            texts = [ocr_map.get(f"image:{chat}:{message_id}::{pic_index}", "").strip() for pic_index in pic_indices]
            texts = [text for text in texts if text]
            if texts:
                expanded[index] = {**expanded[index], "image_ocr": texts}
        return expanded

    def prior_analysis_messages(self, chat, batch, limit):
        stamps = [stamp for row in batch if (stamp := message_timestamp(row.get("time"))) is not None]
        if not stamps:
            return []
        earliest = min(stamps)
        batch_ids = {row["id"] for row in batch}
        found = {}
        try:
            with closing(open_private_db(self.dashboard.database)) as db:
                rows = db.execute("""
                    SELECT message FROM receipts WHERE chat=? AND type='message.created' AND json_valid(message)
                    AND json_extract(message, '$.time') < ?
                    ORDER BY json_extract(message, '$.time') DESC, received DESC, rowid DESC
                """, (chat, earliest))
                for (raw,) in rows:
                    row = json.loads(raw)
                    stamp = message_timestamp(row.get("time"))
                    if row["id"] not in batch_ids and stamp is not None and stamp < earliest and not is_system_message(row):
                        found.setdefault(row["id"], row)
                    if len(found) >= limit:
                        break
        except (OSError, sqlite3.Error, ValueError, KeyError):
            pass
        try:
            cached = self.dashboard.cached("history_cache", chat) or {}
            for row in cached.get("messages", []):
                stamp = message_timestamp(row.get("time"))
                if row["id"] not in batch_ids and stamp is not None and stamp < earliest and not is_system_message(row):
                    found.setdefault(row["id"], row)
        except (OSError, sqlite3.Error, ValueError, KeyError):
            pass
        return sorted(found.values(), key=lambda row: row["time"])[-limit:]

    def interleaved_chat_messages(self, chat, earliest, *, exclude_ids=(), limit=60):
        """Include own `sent` (and newer) messages interleaved in/after a queued batch so replies are never invisible."""
        found = {}
        try:
            with closing(open_private_db(self.dashboard.database)) as db:
                rows = db.execute("""
                    SELECT message FROM receipts WHERE chat=? AND type='message.created' AND json_valid(message)
                    AND json_extract(message, '$.time') >= ?
                    ORDER BY json_extract(message, '$.time') ASC, received ASC, rowid ASC
                """, (chat, earliest))
                for (raw,) in rows:
                    row = json.loads(raw)
                    stamp = message_timestamp(row.get("time"))
                    if row.get("id") not in exclude_ids and stamp is not None and stamp >= earliest and not is_system_message(row):
                        found.setdefault(row["id"], row)
        except (OSError, sqlite3.Error, ValueError, KeyError):
            pass
        try:
            cached = self.dashboard.cached("history_cache", chat) or {}
            for row in cached.get("messages", []):
                stamp = message_timestamp(row.get("time"))
                if row.get("id") not in exclude_ids and stamp is not None and stamp >= earliest and not is_system_message(row):
                    found.setdefault(row["id"], row)
        except (OSError, sqlite3.Error, ValueError, KeyError):
            pass
        if getattr(self.dashboard, "local", False) and hasattr(self.dashboard, "recent_messages"):
            try:
                recent = self.dashboard.recent_messages(chat, count=limit).get("messages") or []
                for row in recent:
                    stamp = message_timestamp(row.get("time"))
                    if row.get("id") not in exclude_ids and stamp is not None and stamp >= earliest and not is_system_message(row):
                        found.setdefault(row["id"], row)
            except (OSError, ValueError, sqlite3.Error, KeyError):
                pass
        return sorted(found.values(), key=lambda row: (row.get("time") or 0, row["id"]))[:limit]

    def analysis_context(self, chat, message_ids, limit, *, messages=None, include_prior=True):
        dashboard = self.dashboard
        if not dashboard.allowed(chat):
            return None
        if messages is None:
            try:
                messages = dashboard.history(chat, limit=limit)["messages"][-limit:]
            except (OSError, ValueError):
                return None
            loaded = {row["id"] for row in messages}
            received = [row["id"] for row in messages if row.get("direction") == "received"]
            new = [identifier for identifier in message_ids if identifier in loaded] or received[-3:]
        else:
            snapshots = {row["id"]: row for row in messages}
            missing = [identifier for identifier in message_ids if identifier not in snapshots]
            for row in self.analysis_messages(chat, missing):
                snapshots[row["id"]] = row
            new = [identifier for identifier in message_ids if identifier in snapshots]
            if not new:
                return None
            batch = sorted((snapshots[identifier] for identifier in new), key=lambda row: row.get("time") or 0)
            stamps = [stamp for row in batch if (stamp := message_timestamp(row.get("time"))) is not None]
            interleaved = self.interleaved_chat_messages(chat, min(stamps), exclude_ids={row["id"] for row in batch}) if stamps else []
            sent_interleaved = [row for row in interleaved if row.get("direction") == "sent"]
            prior = self.prior_analysis_messages(chat, batch, limit) if include_prior else []
            merged = {row["id"]: row for row in [*prior, *batch, *sent_interleaved]}
            messages = sorted(merged.values(), key=lambda row: (row.get("time") or 0, row["id"]))
        info = self.chat_info(chat)
        messages = [dict(row) for row in messages]
        me = {"sender_id": dashboard.user, "direction": "sent"}
        dashboard.describe_senders(chat, [*messages, me], include_self=True)
        self.me_name = me.get("author") or self.me_name
        self.me_avatar = me.get("avatar") or self.me_avatar
        for row in messages:
            if row.get("direction") != "sent":
                continue
            if self.me_name and row.get("author") in (None, "我"):
                row["author"] = self.me_name
            if self.me_avatar and not row.get("avatar"):
                row["avatar"] = self.me_avatar
        enriched = self.expand_images(chat, self.expand_forwards(chat, messages), target_ids=set(new))
        return {"chat_name": info["name"], "kind": info["kind"], "me": self.me_name or "我",
                "messages": enriched, "new_ids": new}

    def clear_analyses(self, chat=None):
        with self.analyst.history_lock:
            deleted = self.analyst.clear(chat)
            if chat is None:
                self.attention.clear()
            else:
                self.attention.pop(chat, None)
            self.dashboard.events.publish("analyses-cleared", {"chat": chat, "deleted": deleted})
        return deleted

    @staticmethod
    def attention_of(record):
        result = record["result"]
        return {"analysis_id": record["id"], "needs_reply": result["needs_reply"], "priority": result["priority"],
                "summary": result["summary"], "created_at": record["created_at"]}

    def analysis_done(self, record):
        dashboard = self.dashboard
        chat = record["chat"]
        effective = dashboard.resolve_reply_reminders([record])[0] if hasattr(dashboard, "resolve_reply_reminders") else record
        result = effective.get("result")
        if result:
            self.attention[chat] = self.attention_of(effective)
        marks = dashboard.read_marks([chat])
        conversation = dashboard.chat_view(chat, dashboard.chat_metadata.get(chat, {}), marks.get(chat))
        dashboard.events.publish("analysis", {**effective, "conversation": conversation})
        if not result:
            return
        dashboard.events.publish("chats", {"chats": [conversation]})
        text = result["summary"]
        if result["needs_reply"] and result["suggested_reply"]:
            text += "\n建议回复：" + result["suggested_reply"]
        self.emit("analysis.created", f"analysis.created/{effective['id']}", {
            "chat": self.chat_info(chat),
            # The analysis reads like a new message from the assistant, in reply to the analysed messages.
            "message": {"id": effective["id"], "sender": ASSISTANT, "text": text, "kind": "analysis",
                        "time": effective["created_at"], "in_reply_to": effective["message_ids"]},
            "analysis": {**result, "provider": effective["provider"], "model": effective["model"],
                         "duration_ms": effective["duration_ms"], "source": effective["source"]},
        })

    def analysis_queue_changed(self, chat):
        self.dashboard.events.publish("queue", {"chat": chat})

    def flush_analysis(self, chat):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        try:
            return self.analyst.flush_chat(chat)
        except AnalysisError as error:
            raise ValueError(str(error)) from error

    def backfill_status(self, chat=None):
        with self.backfill_lock:
            if chat is not None:
                job = self.backfill_jobs.get(chat)
                return dict(job) if job else None
            return {key: dict(job) for key, job in self.backfill_jobs.items()}

    def _update_backfill(self, chat, job_id, **changes):
        with self.backfill_lock:
            job = self.backfill_jobs.get(chat)
            if not job or job["id"] != job_id:
                return None
            job.update(changes, updated_at=now_ms())
            snapshot = dict(job)
        self.dashboard.events.publish("backfill", snapshot)
        return snapshot

    def start_backfill(self, chat, *, start_at, end_at=None, skip_analyzed=True,
                       batch_size=BACKFILL_BATCH_SIZE, max_messages=BACKFILL_MAX_MESSAGES, sync=False):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        start_ms = message_timestamp(start_at)
        end_ms = now_ms() if end_at is None else message_timestamp(end_at)
        if start_ms is None or end_ms is None or start_ms > end_ms:
            raise ValueError("invalid_backfill_range")
        stamp = now_ms()
        job_id = "bf_" + uuid4().hex[:16]
        job = {
            "id": job_id, "chat": chat, "state": "fetching",
            "start_at": start_ms, "end_at": end_ms, "skip_analyzed": bool(skip_analyzed),
            "fetched": 0, "skipped": 0, "total_messages": 0,
            "total_batches": 0, "completed_batches": 0, "created_ids": [],
            "truncated": False, "error": None,
            "started_at": stamp, "updated_at": stamp, "finished_at": None,
        }
        with self.backfill_lock:
            existing = self.backfill_jobs.get(chat)
            if existing and existing["state"] in ("fetching", "analyzing"):
                raise ValueError("backfill_already_running")
            self.backfill_jobs[chat] = job
            snapshot = dict(job)
        self.dashboard.events.publish("backfill", snapshot)
        if sync:
            return self._run_backfill(job_id, chat, start_ms, end_ms, bool(skip_analyzed), batch_size, max_messages)
        Thread(target=self._run_backfill,
               args=(job_id, chat, start_ms, end_ms, bool(skip_analyzed), batch_size, max_messages),
               name=f"persona-backfill-{chat[-6:]}", daemon=True).start()
        return snapshot

    def _run_backfill(self, job_id, chat, start_ms, end_ms, skip_analyzed, batch_size, max_messages):
        try:
            fetched = self.dashboard.history_range(chat, start_ms, end_ms, max_messages=max_messages)
            messages = [row for row in fetched["messages"] if not is_system_message(row)]
            skipped = 0
            if skip_analyzed and messages:
                already = self.analyst.analyzed_message_ids(chat, [row["id"] for row in messages])
                if already:
                    skipped = len(already)
                    messages = [row for row in messages if row["id"] not in already]
            batches = split_backfill_batches(messages, batch_size=batch_size)
            if not batches:
                return self._update_backfill(
                    chat, job_id, state="done", fetched=len(fetched["messages"]), skipped=skipped,
                    total_messages=0, total_batches=0, completed_batches=0,
                    truncated=bool(fetched.get("truncated")), finished_at=now_ms(),
                )
            self._update_backfill(
                chat, job_id, state="analyzing", fetched=len(fetched["messages"]), skipped=skipped,
                total_messages=len(messages), total_batches=len(batches), completed_batches=0,
                truncated=bool(fetched.get("truncated")),
            )
            created_ids = []
            context_limit = self.analyst.config()["context_messages"]
            for batch in batches:
                ids = [row["id"] for row in batch]
                context = self.analysis_context(chat, ids, context_limit, messages=batch, include_prior=True)
                if context is None:
                    continue
                record = self.analyst.analyze(chat, ids, source="backfill", context=context)
                created_ids.append(record["id"])
                self._update_backfill(chat, job_id, completed_batches=len(created_ids), created_ids=list(created_ids))
            return self._update_backfill(chat, job_id, state="done", finished_at=now_ms())
        except (AnalysisError, ValueError, OSError, sqlite3.Error) as error:
            detail = f"{error}: {error.detail}" if isinstance(error, AnalysisError) and error.detail else str(error)
            return self._update_backfill(chat, job_id, state="error", error=detail[:300], finished_at=now_ms())

    def analyze(self, chat, message_ids, *, previous=None, skip_analyzed=False):
        context = None
        reference_before = None
        reference_exclude = None
        supersede_id = previous
        if previous is not None:
            record = self.analyst.detail(previous)
            if record is None or record["chat"] != chat:
                raise ValueError("analysis_not_found")
            message_ids = record["message_ids"]
            snapshots = ((record["detail"] or {}).get("messages") or []) if message_ids else None
            context = self.analysis_context(chat, message_ids, self.analyst.config()["context_messages"],
                                            messages=snapshots, include_prior=False)
            if context is None:
                raise ValueError("analysis_context_unavailable")
            reference_before = record["created_at"]
            reference_exclude = previous
        elif not message_ids:
            limit = self.analyst.config()["context_messages"]
            try:
                recent_rows = self.dashboard.history(chat, limit=limit)["messages"][-limit:]
            except (OSError, ValueError):
                recent_rows = []
            non_system = [row for row in recent_rows if not is_system_message(row)]
            if not non_system:
                raise ValueError("analysis_context_unavailable")
            already = self.analyst.analyzed_message_ids(chat, [row["id"] for row in non_system])
            received = [row["id"] for row in non_system if row.get("direction") == "received"]
            unseen_received = [identifier for identifier in received if identifier not in already]
            unseen_all = [row["id"] for row in non_system if row["id"] not in already]
            if unseen_received:
                target_ids = unseen_received
            elif unseen_all:
                target_ids = unseen_all
            elif skip_analyzed:
                raise ValueError("no_new_messages_to_analyze")
            else:
                target_ids = received[-3:] or [non_system[-1]["id"]]
                latest = self.analyst.recent(chat, 1)
                if latest and latest[0].get("message_ids") == target_ids:
                    supersede_id = latest[0]["id"]
            context = self.analysis_context(chat, target_ids, limit, messages=non_system, include_prior=True)
            if context is None:
                raise ValueError("analysis_context_unavailable")
        try:
            return self.analyst.analyze(chat, message_ids, source="manual", context=context,
                                        reference_before=reference_before, reference_exclude=reference_exclude,
                                        supersede_id=supersede_id)
        except AnalysisError as error:
            raise ValueError(f"{error}{': ' + error.detail if error.detail else ''}") from error

    def merge_analyses(self, chat, *, analysis_ids=None, date=None):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        records = self.analyst.records_for_merge(chat, analysis_ids=analysis_ids, date=date)
        if len(records) < 2:
            raise ValueError("merge_needs_multiple_analyses")
        snapshots = {}
        ordered_ids = []
        seen_ids = set()
        for record in records:
            detail_msgs = (record.get("detail") or {}).get("messages") or []
            for row in detail_msgs:
                if row.get("id"):
                    snapshots.setdefault(row["id"], row)
            for identifier in record.get("message_ids") or []:
                if identifier not in seen_ids:
                    seen_ids.add(identifier)
                    ordered_ids.append(identifier)
        missing = [identifier for identifier in ordered_ids if identifier not in snapshots]
        if missing:
            for row in self.analysis_messages(chat, missing):
                snapshots.setdefault(row["id"], row)
        merged_messages = [snapshots[identifier] for identifier in ordered_ids
                           if identifier in snapshots and not is_system_message(snapshots[identifier])]
        if not merged_messages:
            raise ValueError("analysis_context_unavailable")
        merged_messages.sort(key=lambda row: (row.get("time") or 0, row["id"]))
        merged_message_ids = [row["id"] for row in merged_messages]
        context = self.analysis_context(chat, merged_message_ids, 0, messages=merged_messages, include_prior=False)
        if context is None:
            raise ValueError("analysis_context_unavailable")
        earliest_created = min(record["created_at"] for record in records)
        merged_ids = [record["id"] for record in records]
        try:
            return self.analyst.analyze(
                chat, merged_message_ids, source="merge", context=context,
                reference_before=earliest_created, supersede_ids=merged_ids,
            )
        except AnalysisError as error:
            raise ValueError(f"{error}{': ' + error.detail if error.detail else ''}") from error

    def delete_analysis(self, identifier):
        if not isinstance(identifier, str) or not identifier or len(identifier) > 80:
            raise ValueError("invalid_analysis_id")
        result = self.analyst.delete_one(identifier)
        chat = result.get("chat")
        if result["deleted"] and chat:
            latest = self.analyst.recent(chat, 1)
            if latest and latest[0].get("result"):
                self.attention[chat] = self.attention_of(latest[0])
            else:
                self.attention.pop(chat, None)
            self.dashboard.events.publish("analysis-deleted", {"id": identifier, "chat": chat})
        return result

    def custom_analyze(self, chat, *, instruction, count=None, message_ids=None, want_reply=True):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        if message_ids:
            picked = self.analysis_messages(chat, message_ids)
            if not picked:
                raise ValueError("analysis_context_unavailable")
            picked.sort(key=lambda row: (row.get("time") or 0, row["id"]))
            ids = [row["id"] for row in picked]
        else:
            target = max(1, min(int(count or 20), 200))
            fetched = self.dashboard.recent_messages(chat, target)
            picked = fetched["messages"]
            if not picked:
                raise ValueError("analysis_context_unavailable")
            ids = [row["id"] for row in picked]
        context = self.analysis_context(chat, ids, 0, messages=picked, include_prior=False)
        if context is None:
            raise ValueError("analysis_context_unavailable")
        try:
            return self.analyst.run_custom(chat, context, instruction, want_reply=want_reply)
        except AnalysisError as error:
            raise ValueError(f"{error}{': ' + error.detail if error.detail else ''}") from error

    def recent_custom_analyses(self, chat, limit=20):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        return self.analyst.recent_custom(chat, max(1, min(int(limit), 50)))

    def delete_custom_analysis(self, identifier):
        if not isinstance(identifier, str) or not identifier or len(identifier) > 80:
            raise ValueError("invalid_analysis_id")
        return self.analyst.delete_custom(identifier)

    def agent_chat_sessions(self, chat, limit=20):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        sessions = self.analyst.list_chat_sessions(chat, max(1, min(int(limit), 50)))
        active = self.analyst.get_chat_session(sessions[0]["id"]) if sessions else None
        return {"sessions": sessions, "active": active}

    def agent_chat_session(self, session_id):
        if not isinstance(session_id, str) or not session_id or len(session_id) > 80:
            raise ValueError("invalid_session_id")
        session = self.analyst.get_chat_session(session_id)
        if session is None or not self.dashboard.allowed(session["chat"]):
            return None
        return session

    def agent_chat_send(self, chat, message, *, session_id=None, count=None, message_ids=None,
                        refresh_context=False, want_reply=True):
        if not self.dashboard.allowed(chat):
            raise ValueError("unknown_conversation")
        context = None
        if session_id is None or refresh_context or message_ids:
            if message_ids:
                picked = self.analysis_messages(chat, message_ids)
                if not picked:
                    raise ValueError("analysis_context_unavailable")
                picked.sort(key=lambda row: (row.get("time") or 0, row["id"]))
                ids = [row["id"] for row in picked]
            else:
                target = max(1, min(int(count or 20), 200))
                fetched = self.dashboard.recent_messages(chat, target)
                picked = fetched["messages"]
                if not picked:
                    raise ValueError("analysis_context_unavailable")
                ids = [row["id"] for row in picked]
            context = self.analysis_context(chat, ids, 0, messages=picked, include_prior=False)
            if context is None:
                raise ValueError("analysis_context_unavailable")
        try:
            return self.analyst.chat_turn(
                chat, message, session_id=session_id, context=context, want_reply=want_reply,
            )
        except AnalysisError as error:
            raise ValueError(f"{error}{': ' + error.detail if error.detail else ''}") from error

    def delete_agent_chat_session(self, session_id):
        if not isinstance(session_id, str) or not session_id or len(session_id) > 80:
            raise ValueError("invalid_session_id")
        return self.analyst.delete_chat_session(session_id)
