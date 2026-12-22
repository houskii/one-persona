#!/usr/bin/env python3
"""Loopback workbench for an existing Persona socket."""
import argparse
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date as calendar_date, datetime, time as clock_time, timedelta
from hashlib import sha256
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from secrets import compare_digest, token_hex, token_urlsafe
import signal
import sqlite3
import subprocess
import sys
from threading import Condition, Lock, Thread, Timer
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit
from urllib.request import Request, urlopen

from one_persona.interaction_gateway.routes_v1 import V1Router
from one_persona.orchestration.scenarios.scheduler import ScenarioScheduler
from one_persona.storage.account_watch import inspect_watch_state, lock_state
from one_persona.orchestration.scenarios.agent import (AnalysisError, addressed_incoming_messages, day_bounds_ms,
                   evaluate_reply_reminder, is_system_message, message_day,
                   message_identity, now_ms as agent_now_ms)
from one_persona.orchestration.agents.ama import describe_error as ama_error
import one_persona.orchestration.agents.ama_tools as ama_tools
import one_persona.plugins.im_shadow_lark.emoji as emoji
from one_persona.plugins.memory_local.graph import SCRIPT as GRAPH_SCRIPT, build_cluster_graph, cached_avatars, render_graph_html
from one_persona.storage.history_watch import open_private_db
from one_persona.orchestration.scenarios.hub import Hub, mentions
from one_persona.plugins.im_shadow_lark.message_cards import card_text, card_view, http_url, visible_text
from one_persona.plugins.memory_local.vision_ocr import extract_images_text
from one_persona.orchestration.scenarios.webhooks import Webhooks
from one_persona.context_gateway.daemon import DEFAULT_SOCKET, MAX_LIMIT, call_service, encode, forward_item_path, read_request, web_id


from one_persona.core.config import repo_root, web_root
HERE = repo_root()
WEB_DIR = web_root()
HTML = WEB_DIR / "index.html"
EVENT_TYPES = {"message.created", "message.updated", "message.pushed", "unread.changed", "watch.gap", "watch.chat_gap"}
PIN_LIMIT = 50
FEED_PAGE_SIZE = 35
FEED_SCAN_SIZE = 100
FEED_SCAN_PAGES = 3
FEED_SOURCES = ("inbox", "done", "expired")
# The default inbox view leaves out muted conversations.
FEED_FILTERS = ("focus", "p2p", "groups", "muted", "all")
HISTORY_PAGE_SIZE = 20
BACKFILL_PAGE_SIZE = 50
BACKFILL_MAX_PAGES = 40
BACKFILL_MAX_MESSAGES = 2000
HISTORY_CACHE_LIMIT = 200
HISTORY_CACHE_TTL = 7 * 24 * 60 * 60 * 1000
PREVIEW_CACHE_TTL = 30 * 24 * 60 * 60 * 1000
PROFILE_TTL = 24 * 60 * 60
HEALTH_INTERVAL = 10
PINNED_INTERVAL = 12
FEED_INTERVAL = 30
FOCUS_INTERVAL = 30
EVENT_BUFFER = 512
TOPIC_LIMIT = 5
TOPIC_REPLIES = 8
AVATAR_URL = "https://s1-imfile.feishucdn.com/static-resource/v1/{}~?image_size=72x72&cut_type=&quality=&format=webp&sticker_format=.webp"
AVATAR_LIMIT = 512 * 1024
EMOJI_LIMIT = 256 * 1024
EMOJI_INTERVAL = 6 * 3600
IMAGE_LIMIT = 10 * 1024 * 1024
MEDIA_CACHE_BYTES = 300 * 1024 * 1024
REPLY_LOOKUPS = 6
FEED_LIVE_INTERVAL = 15
READ_SETTLE_SECONDS = 2
READ_SYNC_GRACE = 30
# Placeholders for message types whose content the dashboard does not render.
TYPE_LABELS = {
    6: "系统消息", 7: "语音", 8: "邮件", 10: "表情", 12: "日程", 15: "视频", 16: "日程分享", 17: "红包",
    18: "日程", 19: "视频会议", 20: "位置", 24: "任务", 25: "文件夹", 27: "投票",
}
MERGE_FORWARD = 11
IMAGE, STICKER, POST = 5, 10, 2
PREVIEW_LABELS = {**TYPE_LABELS, 2: "富文本", 3: "文件", 5: "图片", 9: "群名片", 11: "合并转发", 13: "卡片", 23: "个人名片"}


def now_ms():
    return time.time_ns() // 1_000_000


def milliseconds(value):
    try:
        stamp = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if stamp <= 0:
        return None
    stamp = stamp * 1000 if stamp < 10**11 else stamp
    return stamp if stamp <= 8_640_000_000_000_000 else None


def chat_kind(preview):
    if preview.get("type") == "p2p":
        return "机器人" if preview.get("bot") is True else "私聊"
    if preview.get("history_mode") == "threads" or preview.get("type") == "topic_group":
        return "话题群"
    return "普通群" if preview.get("type") == "group" else "会话"


def muted_by_default(preview):
    # Bots post notifications, so they start in 免打扰 even when the messenger reminds for them.
    return preview.get("muted") is True or preview.get("bot") is True


def feed_category(preview, override=None):
    if (override if override is not None else muted_by_default(preview)):
        return "muted"
    if preview.get("bot") is True:
        return "bots"
    return "p2p" if preview.get("type") == "p2p" else "groups"


def matches_filter(kind, preview, override=None):
    category = feed_category(preview, override)
    return kind == "all" or category == kind or (kind == "focus" and category != "muted")


def list_preview(preview, text=None):
    """The list line under a chat name. The feed gives the last sender and message type, not the text."""
    if preview.get("digest"):
        return preview["digest"]
    if text:
        return text
    label = PREVIEW_LABELS.get(preview.get("last_message_type"))
    sender = preview.get("last_sender_name") if preview.get("type") != "p2p" else None
    if label:
        return f"{sender}：[{label}]" if sender else f"[{label}]"
    return f"{sender}：…" if sender else None


def code_block_text(node):
    if not isinstance(node, dict):
        return ""
    if isinstance(node.get("content"), str):
        return node["content"]
    lines = []
    for line in node.get("contents") or ():
        if isinstance(line, str):
            lines.append(line)
        elif isinstance(line, dict):
            if isinstance(line.get("contents"), list):
                lines.append("".join(
                    seg.get("content", "") for seg in line["contents"]
                    if isinstance(seg, dict) and isinstance(seg.get("content"), str)
                ))
            elif isinstance(line.get("content"), str):
                lines.append(line["content"])
    return "\n".join(lines)


def rich_content(rich):
    if not isinstance(rich, dict):
        return "", "", []
    roots, elements = rich.get("elementIds"), rich.get("elements")
    if not isinstance(roots, list) or not isinstance(elements, dict):
        return visible_text(rich.get("innerText")), "", []
    pending, seen, pieces = list(reversed(roots)), set(), []
    link = ""
    mentions = []
    seen_mentions = set()
    while pending:
        key = pending.pop()
        if not isinstance(key, str) or key in seen:
            continue
        seen.add(key)
        node = elements.get(key)
        if not isinstance(node, dict):
            continue
        properties = node.get("property")
        if isinstance(properties, dict):
            text, anchor, emotion = properties.get("text"), properties.get("anchor"), properties.get("emotion")
            at = properties.get("at")
            code_block = properties.get("codeBlockV2") or properties.get("codeBlock")
            markdown = properties.get("markdown")
            if isinstance(text, dict) and isinstance(text.get("content"), str):
                pieces.append(text["content"])
            if isinstance(at, dict):
                name = visible_text(at.get("content"), at.get("userName"), at.get("name"))
                user_id = str(at.get("userId") or at.get("user_id") or "")
                if name:
                    token = name if name.startswith("@") else f"@{name}"
                    pieces.append(token)
                    if web_id(user_id) and (user_id, token) not in seen_mentions:
                        seen_mentions.add((user_id, token))
                        mentions.append({"id": user_id, "label": token})
            if isinstance(emotion, dict) and isinstance(emotion.get("key"), str):
                pieces.append(f"[{emoji.label(emotion['key'][:64])}]")
            if isinstance(anchor, dict):
                url = http_url(anchor.get("href"))
                link = link or url
                pieces.append(visible_text(anchor.get("textContent"), anchor.get("content"), url))
            if isinstance(code_block, dict):
                code = code_block_text(code_block).strip("\n")
                if code:
                    raw_lang = code_block.get("language")
                    lang = raw_lang.strip() if isinstance(raw_lang, str) and raw_lang.strip() else ""
                    if pieces and not pieces[-1].endswith("\n"):
                        pieces.append("\n")
                    pieces.append(f"```{lang}\n{code}\n```\n")
            if isinstance(markdown, dict):
                md_text = visible_text(markdown.get("content"), markdown.get("text"))
                if md_text:
                    pieces.append(md_text)
            if pieces and any(kind in properties for kind in ("paragraph", "li")) and not pieces[-1].endswith("\n"):
                pieces.append("\n")
        children = node.get("childIds")
        if isinstance(children, list):
            pending.extend(reversed(children))
    return visible_text(rich.get("innerText"), "".join(pieces)), link, mentions


def file_size(value):
    if type(value) is int and value >= 0:
        return f"{value:,} B"
    if isinstance(value, str) and len(value) <= 18 and value.isascii() and value.isdecimal():
        return f"{int(value):,} B"
    return ""


def forward_summary(content):
    outer = content if isinstance(content, dict) else {}
    nested = outer.get("mergeForwardContent")
    forward = nested if isinstance(nested, dict) else {}
    title = visible_text(outer.get("title"), forward.get("title"), content)[:300]
    summary = visible_text(*(source.get(field) for source in (outer, forward)
                             for field in ("summary", "preview", "previewText")))[:300]
    if not summary:
        items = forward.get("messages")
        counts = (len(items) if isinstance(items, list) else 0,
                  *(source.get(field) for source in (outer, forward) for field in ("messageCount", "count")))
        for count in counts:
            if isinstance(count, str) and len(count) <= 10 and count.isascii() and count.isdecimal():
                count = int(count)
            if type(count) is int and count > 0:
                summary = f"{count} 条记录"
                break
    card = {"label": "合并转发", "title": title or "聊天记录", "forward": True}
    if summary:
        card["detail"] = summary
    return {"text": title or "合并转发的聊天记录", "card": card}


def query_forward_item(query):
    items = query.get("item", [None])
    if len(items) != 1:
        raise ValueError("invalid_forward_item_path")
    return items[0]


def message_body(message):
    if message.get("is_recalled"):
        return {"text": "消息已撤回"}
    if message.get("is_deleted"):
        return {"text": "消息已删除"}
    content = message.get("content")
    kind = message.get("type")
    if kind == 13 and isinstance(message.get("display_card"), dict):
        card = message["display_card"]
        return {"text": card_text(card, limit=8000), "card": card}
    if kind == MERGE_FORWARD:
        if content == "合并转发":
            return {"text": "合并转发（本地暂无详情）"}
        return forward_summary(content)
    if isinstance(content, str):
        return {"text": content[:8000]}
    if not isinstance(content, dict):
        return {"text": TYPE_LABELS.get(kind, "正文暂不可用")}

    card = card_view(content)
    if card is not None:
        return {"text": card_text(card, limit=8000), "card": card}
    shared = content.get("shareChatId")
    if web_id(shared):
        title = visible_text(content.get("title"), "群聊邀请")[:300]
        card = {"label": "群聊邀请", "title": title, "shared_chat": shared,
                "expires_at": milliseconds(content.get("expireTime"))}
        return {"text": title, "card": card}
    person = content.get("shareUserCardInfo")
    if isinstance(person, dict):
        name = visible_text(person.get("name"), person.get("enUsName"), "联系人")[:300]
        return {"text": f"个人名片：{name}", "card": {"label": "个人名片", "title": name}}
    image = content.get("image")
    if isinstance(image, dict) or (kind == STICKER and isinstance(content.get("key"), str)):
        origin = image.get("origin") if isinstance(image, dict) else content
        dimensions = [origin.get(key) for key in ("width", "height")] if isinstance(origin, dict) else []
        valid_size = len(dimensions) == 2 and all(type(n) is int and n > 0 for n in dimensions)
        label = "表情" if kind == STICKER else "图片"
        picture = {"index": 1, **({"width": dimensions[0], "height": dimensions[1]} if valid_size else {})}
        return {"text": label, "card": {"label": label, "images": [picture]}}
    name = visible_text(content.get("name"))[:300]
    if name and (content.get("mime") or "size" in content):
        return {"text": name, "card": {"label": "文件", "title": name,
                "detail": file_size(content.get("size"))}}

    text, anchor, mentioned = rich_content(content.get("richText"))
    if not mentioned and isinstance(content.get("mentions"), list):
        mentioned = [m for m in content["mentions"] if isinstance(m, dict)
                     and web_id(m.get("id")) and isinstance(m.get("label"), str)]
    rich = content.get("richText") if isinstance(content.get("richText"), dict) else {}
    pictures = [{"index": index + 1} for index in range(len(rich.get("imageIds") or []))][:9] if kind == POST else []
    title = visible_text(content.get("title"))
    if title and text and not text.startswith(title):
        text = f"{title}\n{text}"
    text = visible_text(text, content.get("text"))
    mention_field = {"mentions": mentioned} if mentioned else {}
    previews = content.get("previewUrls")
    candidates = previews if isinstance(previews, list) else []
    preview = next((entry for entry in candidates if isinstance(entry, dict) and http_url(entry.get("url"))), {})
    url = http_url(preview.get("url")) or anchor
    heading = visible_text(preview.get("title"))
    summary = visible_text(preview.get("summary"))
    if url and (not text or text == url or heading or summary or anchor):
        heading = (heading or (text if len(text) <= 150 else "") or url)[:1000]
        return {"text": (text or heading)[:8000], **mention_field, "card": {"label": "链接", "title": heading,
                "detail": summary[:2000], "url": url}}
    if pictures:
        return {"text": (text or title or "图片")[:8000], **mention_field, "card": {"label": "图片", "images": pictures}}
    return {"text": (text or title or TYPE_LABELS.get(kind) or "这类消息的正文暂未展示")[:8000], **mention_field}


def compare_heads(left, right):
    a, b = left.get("position"), right.get("position")
    if type(a) is int and type(b) is int:
        return a - b
    if left.get("id") and left["id"] == right.get("id"):
        return 0
    a, b = left.get("time"), right.get("time")
    return a - b if a is not None and b is not None else None


def preview_head(preview):
    return {"id": preview.get("last_message_id"), "position": preview.get("last_message_position"),
            "time": milliseconds(preview.get("updated_at"))}


def unread_state(preview, mark):
    count, red = preview.get("unread_count"), preview.get("red_badge")
    result = {"unread": count, "red_badge": red, "read_at": mark["saved_at"] if mark else 0,
              "seen_position": mark.get("position") if mark else None}
    if not mark:
        return result
    head = preview_head(preview)
    comparison = compare_heads(head, mark)
    remote, baseline, seen = preview.get("read_position"), mark["remote_position"], mark.get("position")
    if comparison is None:
        return result
    if comparison <= 0:
        if comparison == 0 and red is True and mark["remote_red"] is not True:
            if type(remote) is int and type(baseline) is int and remote < baseline:
                return result
            if head.get("time") and mark.get("time") and head["time"] > mark["time"]:
                return result
        return {**result, "unread": 0, "red_badge": False}
    if type(seen) is int and type(remote) is int and remote >= seen:
        return result
    base_count = mark["remote_count"]
    if remote == baseline and type(count) is int and type(base_count) is int and count > base_count:
        return {**result, "unread": count - base_count}
    return {**result, "unread": 0, "red_badge": red is True or (type(count) is int and count > 0), "dot": True}


class EventHub:
    """Numbered dashboard updates for Server-Sent Events. A restarted dashboard starts a new epoch."""

    def __init__(self, size=EVENT_BUFFER):
        self.epoch = token_hex(4)
        self.seq = 0
        self.events = deque(maxlen=size)
        self.condition = Condition()
        self.listeners = 0

    def cursor(self):
        with self.condition:
            return f"{self.epoch}:{self.seq}"

    def publish(self, kind, data):
        with self.condition:
            self.seq += 1
            self.events.append((self.seq, kind, encode(data).decode().rstrip()))
            self.condition.notify_all()

    def position(self, cursor):
        """Sequence number after which to replay, or None when the cursor can no longer be replayed."""
        epoch, _, number = (cursor or "").partition(":")
        if epoch != self.epoch or not number.isdecimal():
            return None
        seq = int(number)
        with self.condition:
            oldest = self.events[0][0] if self.events else self.seq + 1
            return seq if oldest - 1 <= seq <= self.seq else None

    def listen(self, change):
        with self.condition:
            self.listeners += change

    def wait(self, after, timeout):
        with self.condition:
            self.condition.wait_for(lambda: self.seq > after, timeout)
            return [event for event in self.events if event[0] > after]


def resolve_backfill_window(body):
    now = datetime.now()
    now_stamp = int(now.timestamp() * 1000)
    today_start = datetime.combine(now.date(), clock_time.min)
    preset = body.get("preset")
    if preset is not None:
        if preset == "today":
            return int(today_start.timestamp() * 1000), now_stamp
        if preset == "yesterday":
            start = today_start - timedelta(days=1)
            end = today_start - timedelta(milliseconds=1)
            return int(start.timestamp() * 1000), int(end.timestamp() * 1000)
        if preset in ("3d", "7d"):
            days = 2 if preset == "3d" else 6
            start = today_start - timedelta(days=days)
            return int(start.timestamp() * 1000), now_stamp
        raise ValueError("invalid_backfill_preset")
    start_date = body.get("start_date")
    end_date = body.get("end_date")
    if start_date is not None:
        try:
            start_day = calendar_date.fromisoformat(str(start_date))
            end_day = calendar_date.fromisoformat(str(end_date)) if end_date else now.date()
        except ValueError as error:
            raise ValueError("invalid_backfill_date") from error
        start = datetime.combine(start_day, clock_time.min)
        end = min(now, datetime.combine(end_day + timedelta(days=1), clock_time.min) - timedelta(milliseconds=1))
        start_ms, end_ms = int(start.timestamp() * 1000), int(end.timestamp() * 1000)
        if start_ms > end_ms:
            raise ValueError("invalid_backfill_range")
        return start_ms, end_ms
    start_at, end_at = body.get("start_at"), body.get("end_at", now_stamp)
    if type(start_at) not in (int, float) or type(end_at) not in (int, float) or start_at < 1 or start_at > end_at:
        raise ValueError("invalid_backfill_range")
    return int(start_at), int(end_at)


class Dashboard:
    def __init__(self, socket, state, chats, account, sync_read=True, access_secret=None, *, manual_read=False):
        self.socket = socket
        self.sync_read = sync_read
        self.access_secret = access_secret
        self.chat_ids = tuple(dict.fromkeys(chats))
        self.account = account
        self.local = False
        self.scope = self.current_scope(state)
        # Desktop inbox badges follow the feed. Only the whole-chat button may submit a read.
        self.read_mode = "local" if not sync_read else "manual" if manual_read or self.local else "auto"
        self.user = self.scope.rsplit("/", 1)[-1]
        key = sha256(self.scope.encode()).hexdigest()[:16]
        coverage = "account" if account else sha256(",".join(sorted(self.chat_ids)).encode()).hexdigest()[:16]
        self.state = state / key / coverage
        # Analyst and AMA keep their account history. The source owns the
        # read model, receipt log, media and watch checkpoints.
        self.runtime = self.state / "im-shadow" if self.local else self.state
        self.database = self.runtime / "dashboard.sqlite3"
        self.media = self.runtime / "media.sqlite3"
        self.lock = Lock()
        self.watch_lock = Lock()
        self.task_lock = Lock()
        self.events = EventHub()
        self.executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="dashboard-refresh")
        self.running, self.rerun = set(), set()
        self.session = {"online": False, "checked_at": None, "reconnected_at": None, "login_required": False,
                        "worker": None, "error": None}
        self.due = {}
        self.focus = None
        self.feed_key = ("inbox", None, "focus")
        self.chat_metadata = {}
        self.pending_reads = {}
        self.parents = {}
        self.live_pending = set()
        self.published_history = {}
        self.feed_live_at = 0
        self.watchers = {}
        self.watch_retry_at = {}
        self.rechecking = set()
        self.visible = set(self.chat_ids)
        self.browser_token = token_urlsafe(32)
        self.watch_token = token_urlsafe(32)
        self.scheduler = ScenarioScheduler(state / "schedules.sqlite3")
        self.v1 = V1Router(socket_path=socket, scheduler=self.scheduler)
        with closing(open_private_db(self.database)) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS receipts (
                    event_id TEXT PRIMARY KEY,
                    chat TEXT,
                    type TEXT NOT NULL,
                    received INTEGER NOT NULL,
                    message TEXT,
                    reason TEXT,
                    write_ms REAL
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS receipts_by_time ON receipts(received DESC)")
            db.execute("CREATE TABLE IF NOT EXISTS read_mark (chat TEXT PRIMARY KEY, state TEXT NOT NULL)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS sender_cache (
                    chat TEXT NOT NULL, sender TEXT NOT NULL, name TEXT, checked INTEGER NOT NULL,
                    PRIMARY KEY (chat, sender)
                )
            """)
            # The first screen of the dashboard comes from these tables while the browser refreshes them.
            db.execute("CREATE TABLE IF NOT EXISTS preview_cache (chat TEXT PRIMARY KEY, preview TEXT NOT NULL, observed_at INTEGER NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS feed_cache (key TEXT PRIMARY KEY, page TEXT NOT NULL, observed_at INTEGER NOT NULL)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS history_cache (
                    chat TEXT PRIMARY KEY, page TEXT NOT NULL, observed_at INTEGER NOT NULL, used_at INTEGER NOT NULL
                )
            """)
            # A local 免打扰 choice. It changes where the dashboard lists a chat, not the messenger setting.
            db.execute("CREATE TABLE IF NOT EXISTS chat_override (chat TEXT PRIMARY KEY, muted INTEGER NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS emoji_catalog (id INTEGER PRIMARY KEY CHECK (id = 1), catalog TEXT NOT NULL, observed_at INTEGER NOT NULL)")
            saved = db.execute("SELECT catalog FROM emoji_catalog").fetchone()
            if saved:
                emoji.CATALOG.load(json.loads(saved[0]))
            if "avatar" not in {column[1] for column in db.execute("PRAGMA table_info(sender_cache)")}:
                db.execute("ALTER TABLE sender_cache ADD COLUMN avatar TEXT")
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM sqlite_master WHERE name='pinned_chat' AND type='table'").fetchone() is None:
                db.execute("CREATE TABLE pinned_chat (chat TEXT PRIMARY KEY)")
                previous = self.state / "dashboard.sqlite3"
                if self.local and previous.is_file():
                    with closing(sqlite3.connect(previous.resolve().as_uri() + "?mode=ro", uri=True)) as old:
                        self.chat_ids = tuple(row[0] for row in old.execute("SELECT chat FROM pinned_chat ORDER BY rowid"))
                        db.executemany("INSERT OR IGNORE INTO chat_override VALUES (?, ?)",
                                       old.execute("SELECT chat, muted FROM chat_override"))
                db.executemany("INSERT INTO pinned_chat VALUES (?)", ((chat,) for chat in self.chat_ids))
            self.chat_ids = tuple(row[0] for row in db.execute("SELECT chat FROM pinned_chat ORDER BY rowid"))
            current = now_ms()
            db.execute("DELETE FROM preview_cache WHERE observed_at < ?", (current - PREVIEW_CACHE_TTL,))
            db.execute("DELETE FROM history_cache WHERE used_at < ?", (current - HISTORY_CACHE_TTL,))
            for chat, preview in db.execute("SELECT chat, preview FROM preview_cache"):
                self.chat_metadata[chat] = json.loads(preview)
            self.overrides = {chat: bool(muted) for chat, muted in db.execute("SELECT chat, muted FROM chat_override")}
        with closing(open_private_db(self.media)) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS media (
                    key TEXT PRIMARY KEY, type TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS media_ocr (
                    key TEXT PRIMARY KEY, text TEXT NOT NULL, updated INTEGER NOT NULL
                )
            """)
        self.visible.update(self.chat_metadata)
        self.visible.update(self.chat_ids)
        # Agent settings and webhooks belong to the installation, so they sit beside the per-account state.
        self.hub = Hub(self, Webhooks(state / "webhooks.sqlite3"), state / "agent.json")

    def current_scope(self, state):
        """The active login account, or the last one seen when the browser is still starting."""
        saved = state / "last-scope"
        try:
            account = self.call({"method": "account"})
            scope = account["scope"]
            self.local = account.get("backend") == "local-db"
        except (OSError, ValueError):
            if saved.exists():
                # A scope alone cannot tell us which source owns the caches.
                # Let main retry while the desktop mirror is initializing.
                if sys.platform == "darwin" and os.environ.get("PERSONA_BACKEND", "local") == "local":
                    raise
                return saved.read_text().strip()
            raise
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not saved.exists() or saved.read_text().strip() != scope:
            saved.touch(mode=0o600)
            saved.write_text(scope + "\n")
        return scope

    def call(self, request):
        for attempt in range(2):
            try:
                return call_service(self.socket, request)
            except ValueError as error:
                if attempt or str(error) not in ("browser_error", "browser_job_unavailable", "browser_call_failed"):
                    raise
        raise RuntimeError("Persona retry did not return")

    def read(self, request):
        return self.call({**request, "scope": self.scope})

    # Background refresh: each kind of read runs at most once at a time and repeats if requested meanwhile.

    def schedule(self, key, task):
        with self.task_lock:
            if key in self.running:
                self.rerun.add(key)
                return
            self.running.add(key)

        def run():
            while True:
                try:
                    task()
                except (OSError, ValueError, sqlite3.Error) as error:
                    print(f"Dashboard refresh {key[0]} failed: {error}", file=sys.stderr, flush=True)
                except Exception as error:  # A failed refresh must not stop later ones.
                    print(f"Dashboard refresh {key[0]} crashed: {error!r}", file=sys.stderr, flush=True)
                with self.task_lock:
                    if key not in self.rerun:
                        self.running.discard(key)
                        return
                    self.rerun.discard(key)

        try:
            self.executor.submit(run)
        except RuntimeError:
            with self.task_lock:
                self.running.discard(key)

    def tick(self):
        now = time.monotonic()
        if self.local:
            with self.lock:
                expired = [chat for chat, (_, _, until) in self.pending_reads.items() if until <= now][:50]
                for chat in expired:
                    del self.pending_reads[chat]
            if expired:
                self.schedule(("chat", *expired), lambda: self.publish_chats(expired))
        periodic = [("health", HEALTH_INTERVAL, self.refresh_health), ("pinned", PINNED_INTERVAL, self.refresh_pinned),
                    ("emoji", EMOJI_INTERVAL, self.refresh_emojis)]
        if self.events.listeners:
            periodic.append(("feed", FEED_INTERVAL, lambda: self.refresh_feed(*self.feed_key)))
            focus = self.focus
            if focus is not None:
                periodic.append(("focus", FOCUS_INTERVAL, lambda: self.refresh_history(focus)))
        for name, interval, task in periodic:
            if now >= self.due.get(name, 0):
                self.due[name] = now + interval
                self.schedule((name,), task)

    def refresh_emojis(self):
        """The messenger's emoji names, so messages show 「[坏笑]」 instead of a key. The page draws the images."""
        catalog = self.read({"method": "emojis"})
        if not emoji.CATALOG.load(catalog):
            return
        with closing(open_private_db(self.database)) as db, db:
            db.execute("INSERT OR REPLACE INTO emoji_catalog VALUES (1, ?, ?)", (json.dumps(catalog, ensure_ascii=False), now_ms()))
        self.events.publish("emojis", emoji.CATALOG.page_view())

    def emoji_image(self, key):
        """An emoji image, read once through the messenger and then kept with the other media."""
        image = emoji.CATALOG.image_key(key)
        if image is None:
            raise ValueError("unknown_emoji")
        name = "emoji:" + image
        with closing(open_private_db(self.media)) as db, db:
            row = db.execute("SELECT type, data FROM media WHERE key=?", (name,)).fetchone()
            if row is not None:
                db.execute("UPDATE media SET used=? WHERE key=?", (now_ms(), name))
                return row
        result = self.read({"method": "emoji_image", "image_key": image})
        kind, data = result.get("mime_type"), base64.b64decode(result.get("data") or "", validate=True)
        if not str(kind).startswith("image/") or not data or len(data) > EMOJI_LIMIT:
            raise ValueError("emoji_image_unavailable")
        self.store_media(name, kind, data)
        return kind, data

    def refresh_health(self):
        error, worker = None, None
        try:
            current = self.call({"method": "account"})["scope"] == self.scope
            if not current:
                error = "messenger_account_changed"
        except (OSError, ValueError) as failure:
            current, error = False, str(failure)
        try:
            worker = self.call({"method": "service_status"})
        except (OSError, ValueError):
            worker = None
        login_required = error == "login_required" or (worker or {}).get("state") == "login_required"
        with self.lock:
            previous = dict(self.session)
            stamp = now_ms()
            if current:
                if not previous["online"] and previous["checked_at"] is not None:
                    self.session["reconnected_at"] = stamp
                self.session["checked_at"] = stamp
            self.session.update(online=current, login_required=login_required, worker=worker, error=error)
            changed = {key: value for key, value in self.session.items() if key not in ("worker", "checked_at")} != {
                key: value for key, value in previous.items() if key not in ("worker", "checked_at")}
            changed = changed or (worker or {}).get("memory_mb") != (previous["worker"] or {}).get("memory_mb")
            current_session = dict(self.session)
        self.hub.session_changed(previous, current_session)
        if changed or not previous["online"]:
            self.publish_status()

    def refresh_pinned(self):
        ids = self.status_chats()
        if not ids:
            return
        previews = self.read({"method": "chat_previews", "ids": ids, "include_history_head": True})["chats"]
        self.remember_previews(previews)
        self.publish_status()

    def refresh_feed(self, source, box, kind):
        self.feed(source, box, None, kind)

    def refresh_history(self, chat, opened=False):
        if not self.allowed(chat):
            return
        result = self.history(chat, opened=opened)
        # Pushes refresh the open chat often; the page only hears about it when something changed.
        digest = hash(json.dumps({key: value for key, value in result.items() if key != "observed_at"},
                                 sort_keys=True, ensure_ascii=False, default=str))
        if not opened and self.published_history.get(chat) == digest:
            return
        self.published_history = {chat: digest}
        self.events.publish("history", {"chat": chat, **result})

    def publish_status(self):
        self.events.publish("status", self.snapshot())

    # Local cache.

    def remember_previews(self, previews):
        rows = [row for row in previews if web_id(row.get("id"))]
        if not rows:
            return
        stamp = now_ms()
        with self.lock:
            self.visible.update(row["id"] for row in rows)
            self.chat_metadata.update((row["id"], row) for row in rows)
        with closing(open_private_db(self.database)) as db, db:
            db.executemany("INSERT OR REPLACE INTO preview_cache VALUES (?, ?, ?)",
                           ((row["id"], json.dumps(row, ensure_ascii=False), stamp) for row in rows))

    def cached(self, table, key):
        column = "chat" if table == "history_cache" else "key"
        with closing(open_private_db(self.database)) as db:
            row = db.execute(f"SELECT page, observed_at FROM {table} WHERE {column}=?", (key,)).fetchone()
            if row is not None and table == "history_cache":
                with db:
                    db.execute("UPDATE history_cache SET used_at=? WHERE chat=?", (now_ms(), key))
        return {**json.loads(row[0]), "observed_at": row[1]} if row else None

    def cached_feed(self, source, box, kind):
        page = self.cached("feed_cache", json.dumps([source, box, kind]))
        if page is None:
            return None
        marks = self.read_marks([row["id"] for row in page["chats"]])
        with self.lock:
            metadata = {row["id"]: self.chat_metadata.get(row["id"], row) for row in page["chats"]}
        page["chats"] = [self.chat_view(chat, preview, marks.get(chat)) for chat, preview in metadata.items()
                         if matches_filter(kind, preview, self.overrides.get(chat))]
        return page

    def store_history(self, chat, result):
        stamp = now_ms()
        with closing(open_private_db(self.database)) as db, db:
            db.execute("INSERT OR REPLACE INTO history_cache VALUES (?, ?, ?, ?)",
                       (chat, json.dumps(result, ensure_ascii=False), stamp, stamp))
            db.execute("""
                DELETE FROM history_cache WHERE chat NOT IN (
                    SELECT chat FROM history_cache ORDER BY used_at DESC LIMIT ?
                )
            """, (HISTORY_CACHE_LIMIT,))
        return stamp

    def allowed(self, chat):
        if not web_id(chat):
            return False
        if chat in self.visible or chat in self.chat_ids:
            return True
        if not self.account:
            return False
        with closing(open_private_db(self.database)) as db:
            return db.execute("SELECT 1 FROM receipts WHERE chat=? LIMIT 1", (chat,)).fetchone() is not None

    def ama_chats(self):
        previews = self.chat_metadata.copy()
        pinned = set(self.chat_ids)
        ids = set(previews) | pinned | self.visible.copy()
        with closing(open_private_db(self.database)) as db:
            ids.update(row[0] for row in db.execute("SELECT DISTINCT chat FROM receipts WHERE chat IS NOT NULL"))
        chats = []
        for chat in ids:
            if web_id(chat):
                preview = previews.get(chat, {})
                chats.append({"id": chat, "name": preview.get("name") or f"会话 {chat[-4:]}",
                              "kind": chat_kind(preview), "pinned": chat in pinned,
                              **({"avatar": preview["avatar"]} if preview.get("avatar") else {}),
                              **({"peer_id": preview["peer_id"]} if preview.get("peer_id") else {})})
        return sorted(chats, key=lambda row: (not row["pinned"], row["name"].casefold(), row["id"]))

    def message(self, identifier, body, thread=None, position=None):
        if not web_id(identifier) or not isinstance(body, dict):
            return None
        sender = str(body.get("sender_id") or "")
        mine = sender == self.user
        name = visible_text(body.get("sender_name"))[:300]
        if sender == "1":
            name = "系统消息"
        author = "我" if mine else name or (f"用户 {sender[-4:]}" if sender else "未知发送人")
        parent = body.get("parent_id")
        root = body.get("root_id")
        reactions = [{"type": row["type"], "count": row["count"], "mine": self.user in row.get("users", [])}
                     for row in body.get("reactions") or [] if isinstance(row, dict) and isinstance(row.get("type"), str)]
        return {
            "id": identifier, "author": author, "sender_id": sender if web_id(sender) else None, **message_body(body),
            **({"extensions": body["extensions"]} if isinstance(body.get("extensions"), list)
               and not body.get("is_recalled") and not body.get("is_deleted") else {}),
            "time": milliseconds(body.get("created_at")), "direction": "sent" if mine else "received",
            "color": "ocean", "thread": thread or body.get("thread_id"),
            "parent_id": parent if web_id(parent) else None,
            "root_id": root if web_id(root) else None,
            "mentions_me": body.get("mentions_me") is True or mentions(body.get("content"), self.user),
            "mentions_direct": (body.get("mentions_direct", body.get("mentions_me")) is True
                                or mentions(body.get("content"), self.user, direct=True)),
            **({"unavailable": True} if any(body.get(flag) for flag in ("is_edited", "is_recalled", "is_deleted")) else {}),
            "position": position if type(position) is int else None, "read_by_me": body.get("read_by_me"),
            "is_badged": body.get("is_badged"), "reactions": reactions,
        }

    def record(self, event, received, measure_start):
        if not isinstance(event, dict) or event.get("type") not in EVENT_TYPES:
            return
        event_id = event.get("event_id")
        chat = event.get("chat_id")
        if not isinstance(event_id, str) or not 1 <= len(event_id) <= 320:
            return
        if chat is not None and (not web_id(chat) or (not self.account and chat not in self.chat_ids)):
            return
        if chat is None and event["type"] != "watch.gap":
            return
        message = self.message(event.get("message_id"), event.get("message"), event.get("thread_id"))
        if event["type"] in ("message.created", "message.updated") and message is None and web_id(event.get("message_id")):
            message = self.message(event["message_id"], {}, event.get("thread_id"))
        reason = event.get("reason")
        if event["type"] == "watch.gap":
            reason = "push_dropped"
        elif event["type"] == "watch.chat_gap" and not reason:
            reason = event.get("operation")
            if reason is None and isinstance(event.get("error"), str) and event["error"].startswith("history_"):
                reason = "messages"
        with closing(open_private_db(self.database)) as db:
            with db:
                inserted = db.execute("""
                    INSERT OR IGNORE INTO receipts(event_id, chat, type, received, message, reason)
                    VALUES (?, ?, ?, ?, ?, ?)
                """, (event_id, chat, event["type"], received,
                      json.dumps(message, ensure_ascii=False) if message else None,
                      reason if isinstance(reason, str) else None)).rowcount
            if inserted:
                with db:
                    db.execute("UPDATE receipts SET write_ms=? WHERE event_id=?",
                               (round((time.perf_counter() - measure_start) * 1000, 1), event_id))
                    db.execute("DELETE FROM receipts WHERE received < ?", (received - 24 * 60 * 60 * 1000,))
        if inserted:
            self.hub.notify()
            self.publish_status()
            if chat is not None and chat == self.focus and message is not None:
                self.schedule(("focus",), lambda: self.refresh_history(chat))

    def read_receipts(self, chat=None):
        where = "WHERE chat=?" if chat is not None else ""
        params = (chat,) if chat is not None else ()
        with closing(open_private_db(self.database)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(f"""
                SELECT event_id, chat, type, received, message, reason, write_ms
                FROM receipts {where} ORDER BY received DESC, rowid DESC LIMIT 300
            """, params).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["message"] = json.loads(item["message"]) if item["message"] else None
            result.append(item)
        return result

    def status_chats(self, rows=None):
        rows = self.read_receipts() if rows is None else rows
        return list(dict.fromkeys([*self.chat_ids, *(row["chat"] for row in rows if row["chat"])]))[:50]

    def read_marks(self, chats):
        if self.read_mode == "manual" or not chats:
            return {}
        placeholders = ",".join("?" for _ in chats)
        with closing(open_private_db(self.database)) as db:
            return {chat: json.loads(mark) for chat, mark in db.execute(
                f"SELECT chat, state FROM read_mark WHERE chat IN ({placeholders})", chats,
            )}

    def submitted_read(self, chat, result):
        """Bridge only the gap between gateway acceptance and the desktop feed update."""
        if not self.local:
            return
        position = result.get("read_position")
        if type(position) is not int:
            return
        now = time.monotonic()
        with self.lock:
            previous = self.pending_reads.get(chat)
            if not previous or previous[2] <= now or position > previous[0]:
                self.pending_reads[chat] = (position, result.get("badge_count"), now + READ_SYNC_GRACE)

    def read_preview(self, chat, preview):
        with self.lock:
            pending = self.pending_reads.get(chat)
            if not pending:
                return preview
            position, badge, expires = pending
            remote = preview.get("read_position")
            if time.monotonic() >= expires or (type(remote) is int and remote >= position):
                del self.pending_reads[chat]
                return preview
        head, total = preview.get("last_message_position"), preview.get("last_badge_count")
        count = preview.get("unread_count")
        if type(head) is int and head <= position:
            count = 0
        elif type(total) is int and type(badge) is int and total >= badge:
            # Position gaps include system rows. Only cumulative badges measure unread messages.
            remaining = total - badge
            count = min(count, remaining) if type(count) is int else remaining
        return {**preview, "read_position": position, "unread_count": count}

    def chat_view(self, chat, preview, mark=None, text=None):
        name = preview.get("name") or f"会话 {chat[-4:]}"
        override = self.overrides.get(chat)
        category = feed_category(preview, override)
        kind = chat_kind(preview)
        # Manual mode ignores earlier local marks, including topic groups.
        if self.read_mode == "manual" or (self.sync_read and kind != "话题群"):
            mark = None
            if self.local and kind != "话题群":
                preview = self.read_preview(chat, preview)
        pinned = chat in self.chat_ids
        worker = self.watchers.get(None if self.account else chat)
        running = self.hub.local_events.running() if self.local else worker is not None and worker.poll() is None
        status = "可查看"
        if pinned:
            status = "监听中" if running else "等待监听"
            if chat in self.rechecking and status == "监听中":
                status = "正在重新读取"
        elif self.account and running:
            status = "仅收件"
        return {
            "id": chat, "name": name, "kind": kind, "category": category, "bot": preview.get("bot") is True,
            "icon": name[0], "color": "ocean", "watched": pinned, "status": status,
            "avatar": preview.get("avatar_key"), **unread_state(preview, mark),
            "muted": category == "muted", "muted_local": override, "muted_lark": preview.get("muted") is True,
            "last_time": milliseconds(preview.get("display_time")) or milliseconds(preview.get("updated_at")),
            "last_id": preview.get("last_message_id"), "last_position": preview.get("last_message_position"),
            "preview": list_preview(preview, text), "attention": self.hub.attention.get(chat),
            "read_position": preview.get("read_position"),
        }

    def feed(self, feed, box, cursor, kind="focus"):
        if feed not in FEED_SOURCES or kind not in FEED_FILTERS:
            raise ValueError("invalid_feed_source")
        first = cursor is None
        if first:
            self.feed_key = (feed, box, kind)
        size = FEED_PAGE_SIZE if kind == "all" else FEED_SCAN_SIZE
        matched, scanned, box_ids = [], 0, None
        for _ in range(FEED_SCAN_PAGES):
            page = self.read({"method": "chats", "limit": size, "feed": feed, "box": box, "cursor": cursor})
            previews = [row for row in page["chats"] if web_id(row.get("id"))]
            self.remember_previews(previews)
            box_ids = page.get("box_ids", []) if box_ids is None else box_ids
            scanned += len(previews)
            matched += [row for row in previews if matches_filter(kind, row, self.overrides.get(row["id"]))]
            cursor = page.get("next_cursor")
            if len(matched) >= FEED_PAGE_SIZE or not cursor:
                break
        marks = self.read_marks([row["id"] for row in matched])
        stamp = now_ms()
        result = {"source": feed, "box": box, "filter": kind, "next_cursor": cursor, "box_ids": box_ids or [],
                  "scanned": scanned, "observed_at": stamp}
        if first:
            with closing(open_private_db(self.database)) as db, db:
                db.execute("INSERT OR REPLACE INTO feed_cache VALUES (?, ?, ?)", (
                    json.dumps([feed, box, kind]), json.dumps({**result, "chats": matched}, ensure_ascii=False), stamp))
        result["chats"] = [self.chat_view(row["id"], row, marks.get(row["id"])) for row in matched]
        if first:
            self.events.publish("feed", result)
        return result

    def refresh_checks(self):
        if self.account:
            return
        retrying = set()
        for chat in self.chat_ids:
            try:
                progress = inspect_watch_state(self.checkpoint(chat), selected_chat=chat)
            except (OSError, ValueError, sqlite3.Error):
                continue
            # Only missed messages count. The background search for older discussions does not delay new messages.
            pending = progress["pending"]
            if pending["history_positions"] or pending["history_streams"]:
                retrying.add(chat)
        self.rechecking = retrying

    def session_view(self):
        with self.lock:
            session = dict(self.session)
        worker = session.pop("worker") or {}
        if self.local:
            session["listener"] = {"mode": "hub", "connected": self.hub.local_events.running(),
                                   "pinned": len(self.chat_ids), "account": self.account}
        return {**session, "backend": worker.get("backend"), "worker_state": worker.get("state"),
                "memory_mb": worker.get("memory_mb"), "memory_sampled_at": worker.get("memory_sampled_at"),
                "browser_checked_at": worker.get("checked_at"), "browser_reconnected_at": worker.get("reconnected_at")}

    def snapshot(self):
        """Dashboard status from local state only. Browser reads refresh it in the background."""
        rows = self.read_receipts()
        ids = self.status_chats(rows)
        with self.lock:
            previews = {chat: self.chat_metadata.get(chat, {}) for chat in ids}
        self.refresh_checks()
        recent = []
        latest = {}
        for row in rows:
            chat = row["chat"]
            message = row["message"]
            if message and row["type"] == "message.created":
                latest.setdefault(chat, message)
                if message["direction"] == "received":
                    recent.append({**row, "name": previews.get(chat, {}).get("name") or f"会话 {chat[-4:]}"})
        marks = self.read_marks(ids)
        chats = [self.chat_view(chat, previews[chat], marks.get(chat), latest.get(chat, {}).get("text")) for chat in ids]
        with closing(open_private_db(self.database)) as db:
            since = now_ms() - 3600000
            gaps = {}
            for event, chat, kind, received, reason in db.execute("""
                SELECT event_id, chat, type, received, reason FROM receipts
                WHERE type IN ('watch.chat_gap','watch.gap') AND received >= ?
                ORDER BY received DESC, rowid DESC
            """, (since,)):
                item = gaps.setdefault(chat, {"event_id": event, "chat": chat, "type": kind,
                                              "received": received, "reason": reason, "count": 0})
                item["count"] += 1
            count, = db.execute("""
                SELECT count(*) FROM receipts
                WHERE type='message.created' AND received>=?
                AND json_extract(message, '$.direction')='received'
                AND (json_extract(message, '$.time') IS NULL OR json_extract(message, '$.time') >= received - 86400000)
            """, (now_ms() - 3600000,)).fetchone()
        return {
            "session": self.session_view(), "chats": chats, "received": count,
            "scope_label": "全账号" if self.account else "已 Pin 会话", "sync_read": self.sync_read,
            "read_mode": self.read_mode,
            "receipts": recent, "gaps": list(gaps.values()),
            "revision": [rows[0]["event_id"], rows[0]["received"]] if rows else [],
        }

    def bootstrap(self, chat, feed, box, kind):
        """Everything the dashboard can show without the browser, then refresh it in the background."""
        if feed not in FEED_SOURCES or kind not in FEED_FILTERS or (box is not None and not web_id(box)):
            raise ValueError("invalid_feed_source")
        cursor = self.events.cursor()
        page = self.cached_feed(feed, box, kind)
        selected = chat if chat and self.allowed(chat) else None
        if selected is None:
            selected = self.chat_ids[0] if self.chat_ids else (page["chats"][0]["id"] if page and page["chats"] else None)
        history = self.cached("history_cache", selected) if selected else None
        self.focus = selected
        self.feed_key = (feed, box, kind)
        self.schedule(("health",), self.refresh_health)
        self.schedule(("pinned",), self.refresh_pinned)
        self.schedule(("feed",), lambda: self.refresh_feed(feed, box, kind))
        if selected:
            self.schedule(("focus",), lambda: self.refresh_history(selected))
        self.due.update({name: time.monotonic() + interval for name, interval in (
            ("health", HEALTH_INTERVAL), ("pinned", PINNED_INTERVAL), ("feed", FEED_INTERVAL), ("focus", FOCUS_INTERVAL))})
        return {**self.snapshot(), "feed": page, "selected_chat_id": selected,
                "history": {"chat": selected, **history} if history else None,
                "event_cursor": cursor, "observed_at": now_ms()}

    def describe_senders(self, chat, messages, *, include_self=False):
        if include_self:
            for row in messages:
                if row.get("direction") == "sent" and not row.get("sender_id"):
                    row["sender_id"] = self.user
        # Legacy analysis snapshots lacked sender_id; recover unique sender IDs by name from local cache.
        names = list(dict.fromkeys(row["author"] for row in messages
                                   if row.get("direction") == "received" and not row.get("sender_id") and row.get("author")))
        if names:
            by_name = {}
            with closing(open_private_db(self.database)) as db:
                for start in range(0, len(names), MAX_LIMIT):
                    batch = names[start:start + MAX_LIMIT]
                    placeholders = ",".join("?" for _ in batch)
                    for sender, name in db.execute(f"SELECT sender, name FROM sender_cache WHERE chat=? AND name IN ({placeholders})",
                                                   (chat, *batch)):
                        by_name.setdefault(name, set()).add(sender)
            for row in messages:
                if row.get("direction") == "received" and not row.get("sender_id"):
                    matched = by_name.get(row.get("author"))
                    if matched and len(matched) == 1:
                        row["sender_id"] = next(iter(matched))
        sender_ids = [row["sender_id"] for row in messages if row.get("sender_id")
                      and (row.get("direction") == "received" or include_self)]
        mention_ids = [mention["id"] for row in messages for mention in (row.get("mentions") or ())
                       if isinstance(mention, dict) and web_id(mention.get("id"))]
        ids = list(dict.fromkeys([*sender_ids, *mention_ids]))
        if not ids:
            return
        cached = {}
        with closing(open_private_db(self.database)) as db:
            for start in range(0, len(ids), MAX_LIMIT):
                batch = ids[start:start + MAX_LIMIT]
                placeholders = ",".join("?" for _ in batch)
                rows = db.execute(f"SELECT sender, name, checked, avatar FROM sender_cache "
                                  f"WHERE chat=? AND sender IN ({placeholders})", (chat, *batch))
                cached.update((sender, (name, checked, avatar)) for sender, name, checked, avatar in rows)
        now = int(time.time())
        # Entries saved before avatars were collected, or without a name, are checked again after a minute.
        stale = [sender for sender in ids if sender not in cached
                 or now - cached[sender][1] >= (PROFILE_TTL if cached[sender][0] and cached[sender][2] else 60)]
        for start in range(0, len(stale), MAX_LIMIT):
            batch = stale[start:start + MAX_LIMIT]
            try:
                profiles = self.read({"method": "sender_profiles", "chat": chat, "ids": batch})["profiles"]
            except (OSError, ValueError):
                break
            found = {row["id"]: row for row in profiles}
            for sender in batch:
                profile = found.get(sender, {})
                cached[sender] = (visible_text(profile.get("name"))[:300] or None, now, profile.get("avatar_key"))
            with closing(open_private_db(self.database)) as db, db:
                db.executemany("INSERT OR REPLACE INTO sender_cache (chat, sender, name, checked, avatar) VALUES (?, ?, ?, ?, ?)",
                               ((chat, sender, *cached[sender]) for sender in batch))
        for row in messages:
            mentions = row.get("mentions")
            if isinstance(mentions, list) and isinstance(row.get("text"), str):
                replacements = {}
                for mention in mentions:
                    if not isinstance(mention, dict):
                        continue
                    real_name = cached.get(mention.get("id"), (None, 0, None))[0]
                    old_token = mention.get("label") or ""
                    if real_name and old_token:
                        new_token = real_name if real_name.startswith("@") else f"@{real_name}"
                        if new_token != old_token:
                            replacements[old_token] = new_token
                            mention["label"] = new_token
                        mention["name"] = real_name
                if replacements:
                    pattern = re.compile("|".join(re.escape(tok) for tok in sorted(replacements, key=len, reverse=True)))
                    row["text"] = pattern.sub(lambda match: replacements[match.group(0)], row["text"])
            if not include_self and row.get("direction") == "sent":
                continue
            name, _, avatar = cached.get(row.get("sender_id"), (None, 0, None))
            if name:
                row["author"] = name
            if avatar:
                row["avatar"] = avatar

    def remember_opened(self, chat, page, preview):
        if page.get("data_complete") is not True:
            return None
        source = preview_head(preview)
        head = dict(source)
        if page.get("history_mode") != "threads":
            if page.get("head_verified") is not True:
                return None
            latest = page.get("history_max_position")
            row = next((row for row in page["items"] if type(latest) is int and row.get("position") == latest
                        and web_id(row.get("id")) and isinstance(row.get("message"), dict)), None)
            if row is not None:
                head.update(id=row["id"], position=latest)
            elif page["items"] or (type(source["position"]) is int and source["position"] > 0):
                return None
        if head["position"] is None and not head["id"] and head["time"] is None:
            return None
        aligned = compare_heads(head, source) == 0
        mark = {**head, "remote_position": preview.get("read_position") if aligned else None,
                "remote_count": preview.get("unread_count") if aligned else None,
                "remote_red": preview.get("red_badge") if aligned else None, "saved_at": time.time_ns() // 1_000_000}
        with closing(open_private_db(self.database)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT state FROM read_mark WHERE chat=?", (chat,)).fetchone()
            if current is not None:
                saved = json.loads(current[0])
                comparison = compare_heads(mark, saved)
                if comparison is not None and comparison < 0:
                    return unread_state(self.chat_metadata.get(chat, preview), saved)
            db.execute("INSERT OR REPLACE INTO read_mark VALUES (?, ?)", (chat, json.dumps(mark)))
        return unread_state(self.chat_metadata.get(chat, preview), mark)

    def open(self, chat):
        """Show the saved first screen at once and verify the latest messages in the background."""
        if not self.allowed(chat):
            raise ValueError("unknown_conversation")
        self.focus = chat
        self.due["focus"] = time.monotonic() + FOCUS_INTERVAL
        cached = self.cached("history_cache", chat)
        if cached is None:
            return self.history(chat, opened=True)
        self.schedule(("focus",), lambda: self.refresh_history(chat, opened=True))
        return {**cached, "cached": True, "read_state": None}

    def chat_timeline_for_reply_check(self, chat, *, limit=80):
        """Best-effort chronological non-system message timeline for dynamic reply-suppression checks."""
        found = {}
        if self.local:
            try:
                for row in self.recent_messages(chat, count=limit).get("messages") or []:
                    if row.get("id") and not is_system_message(row):
                        found[message_identity(row["id"])] = row
            except (OSError, ValueError, sqlite3.Error, KeyError):
                pass
        try:
            cached = self.cached("history_cache", chat) or {}
            for row in cached.get("messages", []):
                if row.get("id") and not is_system_message(row):
                    found.setdefault(message_identity(row["id"]), row)
        except (OSError, ValueError, sqlite3.Error, KeyError):
            pass
        try:
            with closing(open_private_db(self.database)) as db:
                rows = db.execute("""
                    SELECT message FROM receipts WHERE chat=? AND type='message.created' AND json_valid(message)
                    ORDER BY json_extract(message, '$.time') DESC, received DESC, rowid DESC LIMIT ?
                """, (chat, limit)).fetchall()
            for (raw,) in rows:
                row = json.loads(raw)
                if row.get("id") and not is_system_message(row):
                    found.setdefault(message_identity(row["id"]), row)
        except (OSError, ValueError, sqlite3.Error, KeyError):
            pass
        return sorted(found.values(), key=lambda row: (row.get("time") or 0, int(message_identity(row["id"])) if message_identity(row["id"]).isdigit() else 0))

    def resolve_reply_reminders(self, records):
        """Evaluate `needs_reply` / `suggested_reply` dynamically against live replies and unanswered timeout."""
        if not records or not any(isinstance(rec.get("result"), dict) and rec["result"].get("needs_reply") for rec in records):
            return records
        config = self.hub.analyst.config() if hasattr(self, "hub") and self.hub else {}
        remind_after = float(config.get("reply_remind_after_hours", 2))
        now = agent_now_ms()
        me_name = getattr(self.hub, "me_name", None) or ""
        timelines = {}
        resolved = []
        for rec in records:
            result = rec.get("result")
            if not isinstance(result, dict) or not result.get("needs_reply"):
                resolved.append(rec)
                continue
            chat = rec.get("chat")
            if chat not in timelines:
                timelines[chat] = self.chat_timeline_for_reply_check(chat)
            timeline = timelines[chat]
            by_id = {message_identity(row.get("id")): row for row in timeline if row.get("id") is not None}
            kind = chat_kind(self.chat_metadata.get(chat, {}))
            stored_targets = result.get("reply_target_ids")
            if isinstance(stored_targets, list) and stored_targets:
                targets = [by_id.get(message_identity(tid), {"id": message_identity(tid), "time": result.get("reply_ask_at")})
                           for tid in stored_targets if tid is not None]
                merged_timeline = timeline
                has_batch_msgs = True
            else:
                msg_ids = rec.get("message_ids") or []
                context_map = dict(by_id)
                if any(message_identity(mid) not in context_map for mid in msg_ids):
                    try:
                        detail = self.hub.analyst.detail(rec["id"])
                        for row in ((detail or {}).get("detail") or {}).get("messages") or []:
                            if row.get("id") is not None:
                                context_map.setdefault(message_identity(row["id"]), row)
                    except (ValueError, KeyError, sqlite3.Error, OSError):
                        pass
                merged_timeline = list(context_map.values())
                has_batch_msgs = any(message_identity(mid) in context_map for mid in msg_ids)
                targets = addressed_incoming_messages(merged_timeline, msg_ids, kind=kind, me=me_name, me_id=self.user)
            fallback_ask_at = result.get("reply_ask_at") or rec.get("period_end") or rec.get("created_at")
            evaluated = evaluate_reply_reminder(
                result, targets=targets, timeline=merged_timeline, now_ms_val=now,
                remind_after_hours=remind_after, me=me_name, me_id=self.user,
                fallback_ask_at=fallback_ask_at, has_batch_messages=has_batch_msgs, kind=kind,
            )
            if evaluated is not result:
                updated = {**rec, "result": evaluated}
                resolved.append(updated)
                attn = self.hub.attention.get(chat) if hasattr(self, "hub") and self.hub else None
                if attn and attn.get("analysis_id") == rec.get("id"):
                    self.hub.attention[chat] = {**attn, "needs_reply": evaluated.get("needs_reply", False)}
            else:
                resolved.append(rec)
        return resolved

    def analyses(self, chat, limit, before, date=None):
        records = self.hub.analyst.recent(chat, limit + 1, before=before, date=date)
        analyses = self.resolve_reply_reminders(records[:limit])
        ids = list(dict.fromkeys(record["chat"] for record in analyses))
        marks = self.read_marks(ids)
        chats = [self.chat_view(identifier, self.chat_metadata.get(identifier, {}), marks.get(identifier))
                 for identifier in ids]
        last = analyses[-1] if len(records) > limit else None
        return {"analyses": analyses, "chats": chats, "next_cursor": [last["created_at"], last["id"]] if last else None}

    def chat_activity_timestamps(self, chat_ids):
        """Latest known message timestamp (ms) per chat from preview metadata and local receipts."""
        timestamps = {}
        ids = list(dict.fromkeys(chat_ids))
        for identifier in ids:
            preview = self.chat_metadata.get(identifier) or {}
            stamp = milliseconds(preview.get("display_time")) or milliseconds(preview.get("updated_at"))
            if stamp:
                timestamps[identifier] = stamp
        if ids:
            placeholders = ",".join("?" for _ in ids)
            try:
                with closing(open_private_db(self.database)) as db:
                    rows = db.execute(f"""
                        SELECT chat, max(coalesce(CAST(json_extract(message, '$.time') AS INTEGER), received))
                        FROM receipts WHERE chat IN ({placeholders}) AND type='message.created' GROUP BY chat
                    """, ids).fetchall()
                for chat_id, stamp in rows:
                    if stamp and stamp > (timestamps.get(chat_id) or 0):
                        timestamps[chat_id] = int(stamp)
            except sqlite3.Error:
                pass
        return timestamps

    def analysis_chats(self, search="", date=None, *, include_dates=False):
        search = search.strip()[:256].casefold()
        analyst = self.hub.analyst
        day_window = day_bounds_ms(date) if date is not None else None
        # Read the queue first so a batch finishing between reads still appears in the roster.
        queues = {chat: queue for chat, queue in analyst.queue_summary().items() if self.allowed(chat)}
        with self.watch_lock:
            pinned_ids = [chat for chat in self.chat_ids if self.allowed(chat)]
        pinned_set = set(pinned_ids)
        summaries, matches = analyst.chat_summaries(search, date=date)
        saved = {stats["chat"] for stats in summaries}
        activity = self.chat_activity_timestamps([*saved, *queues.keys(), *pinned_ids])

        def in_selected_day(stamp):
            if day_window is None:
                return True
            return stamp is not None and day_window[0] <= stamp < day_window[1]

        def empty_summary(chat_id):
            return {
                "chat": chat_id, "analysis_count": 0, "message_count": 0, "latest_at": None,
                "latest_activity_at": None, "failed_count": 0, "needs_reply_count": 0,
                "high_priority_count": 0, "topic_count": 0, "latest_overview": None,
            }

        extra_chats = []
        for chat_id, queue in queues.items():
            if chat_id in saved:
                continue
            if day_window is None or in_selected_day(queue.get("last_at")) or in_selected_day(activity.get(chat_id)):
                extra_chats.append(chat_id)
        for chat_id in pinned_ids:
            if chat_id in saved or chat_id in extra_chats:
                continue
            # Under a specific date filter (e.g. today), only include pinned chats that actually had activity
            # on that date unless the user is searching explicitly.
            if day_window is None or search or in_selected_day(activity.get(chat_id)):
                extra_chats.append(chat_id)
        summaries.extend(empty_summary(chat_id) for chat_id in extra_chats)

        chats = []
        for stats in summaries:
            identifier = stats.pop("chat")
            if stats.get("needs_reply_count"):
                flagged = analyst.needs_reply_records(identifier, date=date)
                effective = self.resolve_reply_reminders(flagged)
                stats["needs_reply_count"] = sum(
                    1 for row in effective if isinstance(row.get("result"), dict) and row["result"].get("needs_reply")
                )
            chat = self.chat_view(identifier, self.chat_metadata.get(identifier, {}))
            queue = queues.get(identifier)
            last_message_at = activity.get(identifier)
            if not search or identifier in matches or search in chat["name"].casefold():
                chats.append({
                    **stats,
                    "chat": chat,
                    "queue": queue if (day_window is None or not queue or in_selected_day(queue.get("last_at"))) else None,
                    "pinned": identifier in pinned_set,
                    "last_message_at": last_message_at,
                })
        chats.sort(
            key=lambda item: (
                max(
                    item.get("latest_activity_at") or 0,
                    item.get("latest_at") or 0,
                    (item.get("queue") or {}).get("last_at") or 0,
                    item.get("last_message_at") or 0,
                ),
                1 if item.get("pinned") else 0,
                item["chat"]["id"],
            ),
            reverse=True,
        )
        result = {"chats": chats}
        if include_dates:
            dates = set(analyst.available_dates())
            today = message_day(now_ms())
            if today:
                dates.add(today)
            for queue in queues.values():
                if day := message_day(queue.get("last_at")):
                    dates.add(day)
            for chat_id in pinned_ids:
                if day := message_day(activity.get(chat_id)):
                    dates.add(day)
            result["dates"] = sorted(dates, reverse=True)
            result["date"] = date
        return result

    def analysis_graph(self, chat, range_kind, date):
        graph = build_cluster_graph(self.hub.analyst.database, chat, range_kind=range_kind, date=date)
        graph["chat"] = self.chat_view(chat, self.chat_metadata.get(chat, {}))
        return graph

    def history(self, chat, before=None, *, opened=False, limit=HISTORY_PAGE_SIZE):
        if not self.allowed(chat):
            raise ValueError("unknown_conversation")
        preview = self.chat_metadata.get(chat, {})
        page = self.read({"method": "messages", "chat": chat, "limit": limit,
                          "before": before, "group_history": True})
        topics = None
        if page.get("history_mode") == "threads":
            page = self.recent_topics(chat, before)
            topics = page["topics"]
        message_rows = {
            row["id"]: record for row in page.get("items", [])
            if (record := self.message(row.get("id"), row.get("message"), row.get("thread_id"), row.get("position"))) is not None
        }
        page_oldest = min((row["time"] for row in message_rows.values() if row.get("time") is not None), default=None)
        rows = self.read_receipts(chat) if before is None else []
        for row in reversed(rows):
            message = row["message"]
            if not message:
                continue
            old = message_rows.get(message["id"])
            # Do not glue older unpositioned receipts above the fetched page boundary (next_before).
            if old is None and page_oldest is not None and (message.get("time") is None or message["time"] < page_oldest):
                continue
            if old and (self.local or message["time"] is None or row["type"] != "message.updated"):
                message = old
            message_rows[message["id"]] = {**message, "receipt": {
                "received": row["received"], "write_ms": row["write_ms"],
            }}
        has_gaps = page.get("data_complete") is False or bool(
            page.get("missing_positions") or page.get("missing_message_ids")
        )
        messages = sorted(message_rows.values(), key=lambda row: row["time"] or 0)
        if topics is None:
            messages = messages[-max(20, limit):]
        remember = self.read_mode == "local" or (self.read_mode == "auto" and topics is not None)
        read_state = self.remember_opened(chat, page, preview) if opened and remember else None
        self.describe_senders(chat, messages)
        if topics is None:
            self.describe_replies(chat, messages)
        self.describe_card_shares(messages)
        cursor = page.get("next_before")
        next_before = cursor if type(cursor) is int and cursor >= 1 and (before is None or cursor < before) else None
        result = {"messages": messages, "has_gaps": has_gaps, "next_before": next_before,
                  "history_mode": "threads" if topics is not None else "messages", "topics": topics}
        if before is None:
            result["observed_at"] = self.store_history(chat, result)
        return {**result, "read_state": read_state}

    def history_range(self, chat, start_at, end_at=None, *, max_messages=BACKFILL_MAX_MESSAGES,
                      max_pages=BACKFILL_MAX_PAGES, page_size=BACKFILL_PAGE_SIZE):
        """Paginate backward through a chat's history until start_at or the safety cap is reached."""
        if not self.allowed(chat):
            raise ValueError("unknown_conversation")
        end_ms = now_ms() if end_at is None else int(end_at)
        start_ms = int(start_at)
        if start_ms > end_ms:
            raise ValueError("invalid_backfill_range")
        collected = {}
        cursor = None
        pages = 0
        truncated = False
        has_gaps = False
        while pages < max_pages:
            page = self.history(chat, before=cursor, limit=page_size)
            pages += 1
            has_gaps = has_gaps or bool(page.get("has_gaps"))
            rows = page.get("messages") or []
            page_oldest = None
            for row in rows:
                stamp = row.get("time")
                if stamp is None:
                    continue
                if page_oldest is None or stamp < page_oldest:
                    page_oldest = stamp
                if start_ms <= stamp <= end_ms:
                    collected.setdefault(row["id"], row)
            if len(collected) >= max_messages:
                truncated = True
                break
            next_before = page.get("next_before")
            if next_before is None:
                break
            if page_oldest is not None and page_oldest < start_ms:
                break
            cursor = next_before
        else:
            truncated = True
        messages = sorted(collected.values(), key=lambda row: (row.get("time") or 0, row["id"]))
        if len(messages) > max_messages:
            messages = messages[-max_messages:]
            truncated = True
        return {"messages": messages, "pages": pages, "truncated": truncated, "has_gaps": has_gaps}

    def resolve_chat(self, query):
        """Resolve a numeric chat ID or fuzzy chat name to a visible chat view."""
        raw = (query or "").strip()
        if not raw:
            raise ValueError("chat_query_required")
        if web_id(raw):
            if not self.allowed(raw):
                raise ValueError("unknown_conversation")
            return {"match": self.chat_view(raw, self.chat_metadata.get(raw, {})), "candidates": []}

        needle = raw.casefold()
        with self.watch_lock:
            pinned_set = set(self.chat_ids)

        def collect_matches():
            scored = []
            for chat_id, preview in list(self.chat_metadata.items()):
                name = str(preview.get("name") or "")
                folded = name.casefold()
                if not folded or needle not in folded:
                    continue
                exact = 2 if folded == needle else (1 if folded.startswith(needle) else 0)
                stamp = milliseconds(preview.get("display_time")) or milliseconds(preview.get("updated_at")) or 0
                scored.append(((exact, 1 if chat_id in pinned_set else 0, stamp, -len(folded)), chat_id, preview))
            scored.sort(key=lambda item: item[0], reverse=True)
            return scored

        matches = collect_matches()
        if not matches and self.session.get("online"):
            try:
                page = self.read({"method": "chats", "feed": "inbox", "limit": FEED_SCAN_SIZE, "pages": FEED_SCAN_PAGES})
                self.remember_previews(page.get("chats") or [])
                matches = collect_matches()
            except (OSError, ValueError):
                pass
        if not matches:
            raise ValueError("chat_not_found")
        views = [self.chat_view(chat_id, preview) for _, chat_id, preview in matches[:10]]
        for item in views:
            self.visible.add(item["id"])
        return {"match": views[0], "candidates": views}

    def recent_messages(self, chat, count=20, *, max_pages=8):
        """Fetch the latest `count` non-system messages of a chat in chronological order."""
        if not web_id(chat):
            chat = self.resolve_chat(chat)["match"]["id"]
        if not self.allowed(chat):
            raise ValueError("unknown_conversation")
        target = max(1, min(int(count), 200))
        page_size = min(BACKFILL_PAGE_SIZE, max(HISTORY_PAGE_SIZE, target))
        collected = {}
        cursor = None
        pages = 0
        has_more = False
        while pages < max_pages and len(collected) < target:
            page = self.history(chat, before=cursor, limit=page_size)
            pages += 1
            for row in page.get("messages") or []:
                if not is_system_message(row):
                    collected.setdefault(row["id"], row)
            next_before = page.get("next_before")
            if next_before is None:
                has_more = False
                break
            has_more = True
            cursor = next_before
        messages = sorted(collected.values(), key=lambda row: (row.get("time") or 0, row["id"]))[-target:]
        view = self.chat_view(chat, self.chat_metadata.get(chat, {}))
        return {"chat": view, "messages": messages, "count": len(messages), "has_more": has_more}

    def recent_topics(self, chat, before):
        listing = self.read({"method": "threads", "chat": chat, "limit": TOPIC_LIMIT, "before": before})
        topics = [row for row in listing["items"] if row.get("chat_id") == chat and web_id(row.get("id"))]
        ids = list(dict.fromkeys(row["id"] for row in topics))
        pages = self.read({"method": "archive_discussion_histories", "chat": chat, "ids": ids,
                           "limit": TOPIC_REPLIES})["pages"] if ids else []
        matched = {page["thread_id"]: page for page in pages
                   if page.get("chat_id") == chat and page.get("thread_id") in ids}
        return {
            "items": [{**row, "thread_id": page["thread_id"]} for page in matched.values() for row in page["items"]],
            "topics": [{"id": row["id"], "title": visible_text(row.get("title"))[:300],
                        "reply_count": row.get("reply_count") if type(row.get("reply_count")) is int else None,
                        "position": row.get("position"), "unread": row.get("unread_count")} for row in topics],
            "data_complete": listing.get("data_complete") is not False and len(matched) == len(ids),
            "history_mode": "threads", "next_before": listing.get("next_before"),
        }

    def describe_replies(self, chat, messages):
        """Attach the quoted message to each reply: its sender and the start of its text."""
        loaded = {row["id"]: row for row in messages}
        missing = list(dict.fromkeys(row["parent_id"] for row in messages
                                     if row.get("parent_id") and row["parent_id"] not in loaded
                                     and (chat, row["parent_id"]) not in self.parents))[:REPLY_LOOKUPS]
        found = []
        for parent in missing:
            try:
                reply = self.read({"method": "message", "chat": chat, "id": parent})
            except (OSError, ValueError):
                continue
            record = self.message(parent, reply.get("message"))
            if record is not None:
                found.append(record)
        if found:
            self.describe_senders(chat, found)
            for record in found:
                self.parents[(chat, record["id"])] = record
            while len(self.parents) > 500:
                self.parents.pop(next(iter(self.parents)))
        for row in messages:
            parent = loaded.get(row.get("parent_id")) or self.parents.get((chat, row.get("parent_id")))
            if parent is not None:
                row["reply_to"] = {"id": parent["id"], "author": parent["author"], "text": parent["text"][:140]}

    def describe_card_shares(self, messages):
        shares = [row for row in messages if row.get("card", {}).get("shared_chat")]
        if not shares:
            return
        ids = list(dict.fromkeys(row["card"]["shared_chat"] for row in shares))
        try:
            metadata = self.read({"method": "chat_previews", "ids": ids})
        except (OSError, ValueError):
            return
        names = {row["id"]: visible_text(row.get("name"))[:300] for row in metadata["chats"]}
        for row in shares:
            if name := names.get(row["card"]["shared_chat"]):
                row["card"]["title"] = row["text"] = name

    def publish_chats(self, ids, expect=None, settle_only=False):
        """Re-read the previews of these chats and push their rows to the page.

        The messenger's feed shows a read change about a second later, so a caller that just changed it
        passes the expected unread state and a second read confirms it. With settle_only only the second
        read runs; the page has already applied the change.
        """
        if settle_only:
            timer = Timer(READ_SETTLE_SECONDS, lambda: self.schedule(("chat", *ids), lambda: self.publish_chats(ids)))
            timer.daemon = True
            timer.start()
            return []
        try:
            previews = self.read({"method": "chat_previews", "ids": list(ids), "include_history_head": True})["chats"]
        except (OSError, ValueError):
            previews = []
        self.remember_previews(previews)
        marks = self.read_marks(list(ids))
        with self.lock:
            rows = {chat: self.chat_metadata.get(chat) for chat in ids}
        views = [{**self.chat_view(chat, row, marks.get(chat)), **(expect or {})} for chat, row in rows.items() if row]
        if views:
            self.events.publish("chats", {"chats": views})
        if expect is not None:
            timer = Timer(READ_SETTLE_SECONDS, lambda: self.schedule(("chat", *ids), lambda: self.publish_chats(ids)))
            timer.daemon = True
            timer.start()
        return views

    def live_update(self, chats):
        """Chats the messenger pushed a message or a card change for. The page sees them within a second."""
        if self.focus in chats:
            focus = self.focus
            self.schedule(("focus",), lambda: self.refresh_history(focus))
        with self.lock:
            known = {chat for chat in chats if chat in self.visible}
            self.live_pending |= known
            # A chat that is not in the list yet may now belong at its top.
            kind = self.feed_key[2]
            fresh = any(chat not in self.chat_metadata or matches_filter(kind, self.chat_metadata[chat], self.overrides.get(chat))
                        for chat in chats - known)
        if known:
            self.schedule(("live",), self.publish_live)
        if fresh and self.events.listeners and time.monotonic() >= self.feed_live_at:
            self.feed_live_at = time.monotonic() + FEED_LIVE_INTERVAL
            self.schedule(("feed",), lambda: self.refresh_feed(*self.feed_key))

    def publish_live(self):
        with self.lock:
            ids, self.live_pending = list(self.live_pending)[:50], set(list(self.live_pending)[50:])
        if ids:
            self.publish_chats(ids)

    def react(self, body):
        if not isinstance(body, dict) or not self.allowed(body.get("chat")):
            raise ValueError("unknown_conversation")
        result = self.read({"method": "react", "chat": body["chat"], "message": body.get("message"),
                            "type": body.get("type"), "remove": body.get("remove") is True})
        if body["chat"] == self.focus:
            self.schedule(("focus",), lambda: self.refresh_history(body["chat"]))
        return result

    def read_up_to(self, chat, message, seen):
        """Messages the page showed while it was in front. The read position moves up to the last one."""
        if self.read_mode == "manual":
            raise ValueError("manual_read_required")
        if not self.sync_read:
            # A local read mark covers the whole chat, so it moves only when the latest message was seen.
            preview = self.chat_metadata.get(chat, {})
            if message == preview.get("last_message_id"):
                self.remember_opened(chat, {"data_complete": True, "history_mode": "threads", "items": []}, preview)
            return {"chat": chat, "read_up_to": message}
        result = self.read({"method": "mark_read", "chat": chat, "message": message, "messages": seen[-50:]})
        self.submitted_read(chat, result)
        self.publish_chats([chat], settle_only=True)
        if self.local:
            preview = self.read_preview(chat, self.chat_metadata.get(chat, {}))
            return {"chat": chat, "read_up_to": message, "read_position": preview.get("read_position"),
                    "unread": preview.get("unread_count"), "last_position": preview.get("last_message_position")}
        return {"chat": chat, "read_up_to": message}

    def set_read(self, body):
        if not isinstance(body, dict) or type(body.get("read")) is not bool or not self.allowed(body.get("chat")):
            raise ValueError("invalid_read_state")
        chat = body["chat"]
        # Old tabs send message IDs on scroll. Never upgrade them to whole-chat reads.
        if self.read_mode == "manual" and (not body["read"] or "message" in body or "messages" in body):
            raise ValueError("manual_read_required")
        if body["read"] and body.get("message") is not None:
            seen = body.get("messages") or []
            if not web_id(body["message"]) or not isinstance(seen, list) or not all(map(web_id, seen)):
                raise ValueError("invalid_read_messages")
            return self.read_up_to(chat, body["message"], seen)
        topic_group = chat_kind(self.chat_metadata.get(chat, {})) == "话题群"
        if body["read"]:
            if self.sync_read:
                # For a topic group this clears the unread mark; its topics keep their own read positions.
                result = self.read({"method": "mark_read", "chat": chat})
                if not topic_group:
                    self.submitted_read(chat, result)
            if self.read_mode == "local" or (self.read_mode == "auto" and topic_group):
                preview = self.chat_metadata.get(chat, {})
                self.remember_opened(chat, {"data_complete": True, "history_mode": "threads", "items": []}, preview)
        else:
            # A local read position would hide the messenger's unread mark.
            with closing(open_private_db(self.database)) as db, db:
                db.execute("DELETE FROM read_mark WHERE chat=?", (chat,))
            if self.sync_read:
                self.read({"method": "mark_unread", "chat": chat})
        expect = {"unread": 0, "dot": False} if body["read"] else None
        if not body["read"]:
            count = self.chat_metadata.get(chat, {}).get("unread_count")
            expect = {"unread": max(count if type(count) is int else 0, 1)}
        if self.local and self.sync_read and body["read"] and not topic_group:
            # A message may already have arrived above the submitted position.
            expect = None
            self.publish_chats([chat], settle_only=True)
        views = self.publish_chats([chat], expect)
        return views[0] if views else {"id": chat}

    def set_mute(self, body):
        if not isinstance(body, dict) or type(body.get("muted")) is not bool or not self.allowed(body.get("chat")):
            raise ValueError("invalid_mute_state")
        chat, muted = body["chat"], body["muted"]
        default = muted_by_default(self.chat_metadata.get(chat, {}))
        with closing(open_private_db(self.database)) as db, db:
            if muted == default:
                db.execute("DELETE FROM chat_override WHERE chat=?", (chat,))
                self.overrides.pop(chat, None)
            else:
                db.execute("INSERT OR REPLACE INTO chat_override VALUES (?, ?)", (chat, int(muted)))
                self.overrides[chat] = muted
        marks = self.read_marks([chat])
        view = self.chat_view(chat, self.chat_metadata.get(chat, {}), marks.get(chat))
        self.events.publish("chats", {"chats": [view]})
        self.schedule(("feed",), lambda: self.refresh_feed(*self.feed_key))
        return view

    def avatar(self, key):
        """Avatar images are public on the messenger CDN. The dashboard keeps a copy so the page stays same-origin."""
        if re.fullmatch(r"[\w-]{1,200}", key or "") is None:
            raise ValueError("invalid_avatar_key")
        with closing(open_private_db(self.media)) as db:
            row = db.execute("SELECT type, data FROM media WHERE key=?", ("avatar:" + key,)).fetchone()
        if row is None:
            with urlopen(Request(AVATAR_URL.format(quote(key)), headers={"User-Agent": "Persona"}), timeout=5) as reply:
                kind = reply.headers.get_content_type()
                data = reply.read(AVATAR_LIMIT + 1)
            if not kind.startswith("image/") or len(data) > AVATAR_LIMIT:
                raise ValueError("avatar_unavailable")
            self.store_media("avatar:" + key, kind, data)
            return kind, data
        return row

    def forward(self, chat, message_id, item=None):
        if not self.allowed(chat) or not web_id(message_id):
            raise ValueError("unknown_conversation")
        if item is not None and not forward_item_path(item):
            raise ValueError("invalid_forward_item_path")
        request = {"method": "forward", "chat": chat, "message": message_id}
        if item is not None:
            request["item"] = item
        reply = self.read(request)
        if (not isinstance(reply, dict) or reply.get("chat_id") != chat or reply.get("message_id") != message_id or reply.get("item") != item
                or not isinstance(reply.get("items"), list)):
            raise ValueError("invalid_forward_response")
        messages = []
        for entry in reply["items"]:
            if not isinstance(entry, dict):
                continue
            path = entry.get("item")
            if not forward_item_path(path) or path.rpartition(".")[0] != (item or ""):
                continue
            message = self.message(entry.get("id"), entry.get("message"))
            if message is None:
                continue
            message["item"] = path
            if "images" in (message.get("card") or {}):
                message.update(forward_message=message_id, forward_item=path)
            messages.append(message)
        self.describe_senders(chat, messages)
        return {"chat_id": chat, "message_id": message_id, "item": item, "items": messages}

    def image(self, chat, message, index, *, item=None, ocr=False):
        """Read a desktop preview or a cached attachment from the web backend."""
        if not self.allowed(chat) or not web_id(message) or not 1 <= index <= 9:
            raise ValueError("unknown_conversation")
        if item is not None and not forward_item_path(item):
            raise ValueError("invalid_forward_item_path")
        if self.local:
            result = self.read({"method": "image_preview", "chat": chat, "message": message,
                                "index": index, "item": item, "ocr": ocr})
            data = base64.b64decode(result["data"], validate=True)
            kind = result["mime_type"]
            if not data or len(data) > IMAGE_LIMIT or not kind.startswith("image/"):
                raise ValueError("image_unavailable")
            return kind, data
        key = f"image:{chat}:{message}:{item or ''}:{index}"
        legacy = f"image:{chat}:{message}:{index}" if item is None else key
        with closing(open_private_db(self.media)) as db, db:
            row = db.execute("SELECT key, type, data FROM media WHERE key IN (?, ?) ORDER BY key=? DESC LIMIT 1",
                             (key, legacy, key)).fetchone()
            if row is not None:
                db.execute("UPDATE media SET used=? WHERE key=?", (now_ms(), row[0]))
                return row[1:]
        request = {"method": "attachment_open", "chat": chat, "message": message, "index": index}
        if item is not None:
            request["item"] = item
        transfer = self.read(request)["transfer"]
        chunks, offset, kind = [], 0, None
        try:
            for _ in range(400):
                packet = self.read({"method": "attachment_read", "transfer": transfer, "offset": offset})
                if packet.get("state") == "preparing":
                    time.sleep(0.2)
                    continue
                size, kind = packet.get("size"), packet.get("mime_type")
                if packet.get("state") != "ready" or type(size) is not int or size > IMAGE_LIMIT or not str(kind).startswith("image/"):
                    raise ValueError("image_unavailable")
                chunk = base64.b64decode(packet.get("chunk", ""), validate=True)
                chunks.append(chunk)
                offset += len(chunk)
                if offset >= size or not chunk:
                    break
        finally:
            try:
                self.read({"method": "attachment_close", "transfer": transfer})
            except (OSError, ValueError):
                pass
        data = b"".join(chunks)
        if not data:
            raise ValueError("image_unavailable")
        self.store_media(key, kind, data)
        return kind, data

    def image_ocr_batch(self, chat, requests, *, max_uncached=25):
        """Return cached or freshly extracted local macOS Vision OCR text for chat images."""
        if not requests or not self.allowed(chat):
            return {}
        normalized = []
        seen = set()
        for message_id, index, item in requests:
            if not web_id(message_id) or not isinstance(index, int) or not 1 <= index <= 9:
                continue
            if item is not None and not forward_item_path(item):
                continue
            key = f"image:{chat}:{message_id}:{item or ''}:{index}"
            if key in seen:
                continue
            seen.add(key)
            normalized.append((key, message_id, index, item))
        if not normalized:
            return {}
        results = {}
        keys = [entry[0] for entry in normalized]
        with closing(open_private_db(self.media)) as db:
            placeholders = ",".join("?" for _ in keys)
            for key, text in db.execute(f"SELECT key, text FROM media_ocr WHERE key IN ({placeholders})", keys):
                results[key] = text
        pending = [entry for entry in normalized if entry[0] not in results][:max_uncached]
        if not pending:
            return results
        blobs = []
        for key, message_id, index, item in pending:
            try:
                _, data = self.image(chat, message_id, index, item=item, **({"ocr": True} if self.local else {}))
            except (OSError, ValueError):
                continue
            if data:
                blobs.append((key, data))
        if not blobs:
            return results
        extracted = extract_images_text(blobs)
        if extracted:
            stamp = now_ms()
            with closing(open_private_db(self.media)) as db, db:
                db.executemany("INSERT OR REPLACE INTO media_ocr VALUES (?, ?, ?)",
                               ((key, text, stamp) for key, text in extracted.items()))
            results.update(extracted)
        return results

    def store_media(self, key, kind, data):
        with closing(open_private_db(self.media)) as db, db:
            db.execute("INSERT OR REPLACE INTO media VALUES (?, ?, ?, ?, ?)", (key, kind, data, len(data), now_ms()))
            total = db.execute("SELECT coalesce(sum(size), 0) FROM media").fetchone()[0]
            if total > MEDIA_CACHE_BYTES:
                db.execute("""
                    DELETE FROM media WHERE key IN (
                        SELECT key FROM media ORDER BY used LIMIT (SELECT count(*) / 4 FROM media)
                    )
                """)

    def send(self, body):
        if not isinstance(body, dict) or not self.allowed(body.get("chat")):
            raise ValueError("unknown_conversation")
        request = {
            "method": "reply" if body.get("to") else "send", "chat": body.get("chat"), "text": body.get("text"),
            "to": body.get("to"), "thread": body.get("thread"),
            "request_id": body.get("request_id"), "expected_scope": self.scope,
        }
        if body.get("format") == "markdown":
            request["format"] = "markdown"
        if body.get("reply_in_thread") is True and body.get("to"):
            request["reply_in_thread"] = True
        payload = read_request(encode(request))
        self.refresh_health()
        if not self.session["online"]:
            raise ValueError("messenger_account_unavailable")
        # Submit once with an account-scoped request ID and a durable receipt.
        result = self.call(payload)
        if result.get("status") == "read_back_verified":
            self.schedule(("focus",), lambda: self.refresh_history(body["chat"]))
        return result

    def set_pin(self, body):
        if not isinstance(body, dict) or type(body.get("pinned")) is not bool or not self.allowed(body.get("chat")):
            raise ValueError("invalid_conversation_pin")
        self.refresh_health()
        if not self.session["online"]:
            raise ValueError("messenger_account_unavailable")
        chat, pinned = body["chat"], body["pinned"]
        with self.watch_lock, closing(open_private_db(self.database)) as db:
            if pinned and chat not in self.chat_ids and len(self.chat_ids) >= PIN_LIMIT:
                raise ValueError("pinned_conversation_limit")
            with db:
                if pinned:
                    db.execute("INSERT OR IGNORE INTO pinned_chat VALUES (?)", (chat,))
                else:
                    db.execute("DELETE FROM pinned_chat WHERE chat=?", (chat,))
            self.visible.add(chat)
            self.chat_ids = tuple(row[0] for row in db.execute("SELECT chat FROM pinned_chat ORDER BY rowid"))
            if not pinned:
                worker = self.watchers.pop(chat, None)
                self.watch_retry_at.pop(chat, None)
                if worker is not None:
                    self.stop_workers([worker])
        if self.local:
            self.hub.local_events.wake.set()
        self.publish_status()
        return {"chat": chat, "pinned": pinned}

    def checkpoint(self, chat):
        return self.runtime / (f"watch-{chat}.sqlite3" if chat is not None else "watch-account.sqlite3")

    def ensure_watchers(self, port):
        if self.local:
            return
        with self.watch_lock:
            now = time.monotonic()
            for chat in (None,) if self.account else self.chat_ids:
                worker = self.watchers.get(chat)
                if (worker is not None and worker.poll() is None) or now < self.watch_retry_at.get(chat, 0):
                    continue
                self.watch_retry_at[chat] = now + 5
                flags = ["--account"] if chat is None else ["--chat", chat]
                try:
                    # Push drains are served from Persona's local log, so a short interval costs no browser call.
                    self.watchers[chat] = subprocess.Popen(
                        [sys.executable, str(HERE / "persona.py"), "--socket", str(self.socket), "watch",
                         *flags, "--state", str(self.checkpoint(chat)), "--include-message", "--interval", "1",
                         "--expected-scope", self.scope,
                         "--callback", f"http://127.0.0.1:{port}/watch"],
                        env={**os.environ, "PERSONA_WATCH_TOKEN": self.watch_token},
                        stdout=subprocess.DEVNULL,
                    )
                except OSError as error:
                    print(f"Unable to start dashboard watcher: {error}", file=sys.stderr, flush=True)

    @staticmethod
    def stop_workers(workers):
        for worker in workers:
            if worker.poll() is None:
                worker.terminate()
        for worker in workers:
            try:
                worker.wait(timeout=5)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait()


class DashboardServer(ThreadingHTTPServer):
    request_queue_size = 64

    def service_actions(self):
        self.dashboard.ensure_watchers(self.server_port)
        self.dashboard.tick()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, pattern, *args):
        pass

    @property
    def dashboard(self):
        return self.server.dashboard

    def security_headers(self, cache="no-store"):
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                         "img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")

    def send_content(self, status, payload, content_type="application/json; charset=utf-8", cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.security_headers(cache)
        self.end_headers()
        self.wfile.write(payload)

    def send_json(self, status, value):
        self.send_content(status, encode(value))

    def valid_host(self):
        if self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}":
            return True
        self.send_json(403, {"error": "loopback_host_required"})
        return False

    def page_authorized(self):
        secret = getattr(self.dashboard, "access_secret", None)
        if not secret:
            return True
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except Exception:
            return False
        morsel = cookies.get("persona_auth")
        return morsel is not None and compare_digest(morsel.value.encode(), secret.encode())

    def send_auth_page(self, status=401, error=""):
        note = f'<p id="auth-err" style="color:#c62828;margin:0 0 12px">{error}</p>' if error else '<p id="auth-err" style="color:#c62828;margin:0 0 12px" hidden></p>'
        page = (
            "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'><title>Persona 解锁</title></head>"
            "<body style='font-family:system-ui,sans-serif;max-width:360px;margin:80px auto;padding:0 16px'>"
            "<h1 style='font-size:18px;margin-bottom:8px'>Persona 工作台已锁定</h1>"
            "<p style='color:#555;font-size:13px;margin-top:0'>此实例启用了单用户访问口令（存放在 ~/.one-persona/dashboard/access-secret）。</p>"
            f"{note}"
            "<form id='auth-form' method='POST' action='/auth/login'>"
            "<input id='auth-secret' type='password' name='secret' placeholder='粘贴访问口令' required autofocus "
            "style='width:100%;box-sizing:border-box;padding:8px 10px;font-size:14px;margin-bottom:10px'>"
            "<button type='submit' style='width:100%;padding:8px 12px;font-size:14px;cursor:pointer'>解锁工作台</button>"
            "</form>"
            "<script>"
            "document.getElementById('auth-form').addEventListener('submit', async (e) => {"
            "  e.preventDefault();"
            "  const err = document.getElementById('auth-err');"
            "  err.hidden = true;"
            "  const secret = document.getElementById('auth-secret').value.trim();"
            "  const resp = await fetch('/auth/login', {"
            "    method: 'POST', credentials: 'same-origin',"
            "    headers: {'Content-Type': 'application/json'},"
            "    body: JSON.stringify({secret})"
            "  });"
            "  if (resp.ok) { location.replace('/'); return; }"
            "  err.textContent = resp.status === 403 ? '访问口令不正确。' : '解锁失败（HTTP ' + resp.status + '）。';"
            "  err.hidden = false;"
            "});"
            "</script></body></html>"
        ).encode("utf-8")
        self.send_content(status, page, "text/html; charset=utf-8")

    def authenticate(self, token=None):
        token = self.headers.get("X-Persona-Dashboard") if token is None else token
        return isinstance(token, str) and compare_digest(token.encode(), self.dashboard.browser_token.encode())

    def stream_events(self, query):
        # EventSource cannot send headers, so this read-only stream takes the page token as a parameter.
        token, = query.get("token", [""])
        if not self.authenticate(token):
            self.send_json(403, {"error": "dashboard_session_required"})
            return
        hub = self.dashboard.events
        after = hub.position(self.headers.get("Last-Event-ID") or query.get("after", [""])[0])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.security_headers()
        self.end_headers()
        hub.listen(1)
        try:
            if after is None:
                self.wfile.write(f"id: {hub.cursor()}\nevent: reset\ndata: {{}}\n\n".encode())
                after = hub.position(hub.cursor())
            self.wfile.write(b"retry: 2000\n\n")
            self.wfile.flush()
            while not self.server.stopping:
                events = hub.wait(after, 15)
                if not events:
                    self.wfile.write(b": keepalive\n\n")
                for seq, kind, data in events:
                    self.wfile.write(f"id: {hub.epoch}:{seq}\nevent: {kind}\ndata: {data}\n\n".encode())
                    after = seq
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            hub.listen(-1)

    def do_GET(self):
        if not self.valid_host():
            return
        target = urlsplit(self.path)
        path = target.path
        query = parse_qs(target.query, keep_blank_values=path.startswith(("/api/forward/", "/api/image/", "/api/analyses/graph")))
        if path == "/":
            if not self.page_authorized():
                self.send_auth_page(401)
                return
            tag = f'<meta name="persona-dashboard-token" content="{self.dashboard.browser_token}">'
            html = HTML.read_text().replace("</head>", tag + "\n</head>", 1)
            self.send_content(200, html.encode(), "text/html; charset=utf-8")
            return
        if path == "/favicon.ico":
            self.send_content(204, b"")
            return
        if path == "/cluster-graph.js":
            self.send_content(200, GRAPH_SCRIPT.read_bytes(), "text/javascript; charset=utf-8")
            return
        if path.startswith(("/styles/", "/src/", "/assets/")):
            rel = path.lstrip("/")
            candidate = (WEB_DIR / rel).resolve()
            if not candidate.is_relative_to(WEB_DIR.resolve()) or not candidate.is_file():
                self.send_json(404, {"error": "asset_not_found"})
                return
            suffix = candidate.suffix.lower()
            ctype = (
                "text/css; charset=utf-8" if suffix == ".css"
                else "text/javascript; charset=utf-8" if suffix in (".js", ".mjs")
                else "application/json; charset=utf-8" if suffix == ".json"
                else "application/octet-stream"
            )
            self.send_content(200, candidate.read_bytes(), ctype, cache="no-store")
            return
        if path == "/api/events":
            self.stream_events(query)
            return
        if path.startswith(("/api/avatar/", "/api/image/", "/api/emoji/")):
            # Image tags cannot send headers, so these read-only requests carry the page token as a parameter.
            if not self.authenticate(query.get("token", [""])[0]):
                self.send_json(403, {"error": "dashboard_session_required"})
                return
            try:
                if path.startswith("/api/avatar/"):
                    kind, data = self.dashboard.avatar(path.removeprefix("/api/avatar/"))
                elif path.startswith("/api/emoji/"):
                    kind, data = self.dashboard.emoji_image(unquote(path.removeprefix("/api/emoji/")))
                else:
                    chat, message, index = path.removeprefix("/api/image/").split("/")
                    kind, data = self.dashboard.image(chat, message, int(index), item=query_forward_item(query))
                preview = self.dashboard.local and path.startswith("/api/image/")
                self.send_content(200, data, kind, cache="no-store" if preview else "private, max-age=86400")
            except (ValueError, OSError, sqlite3.Error) as error:
                self.send_json(404, {"error": str(error)})
            return
        if not self.authenticate():
            self.send_json(403, {"error": "dashboard_session_required"})
            return
        if path.startswith("/api/v1/"):
            res = self.dashboard.v1.handle_get(path, query)
            if res is not None:
                self.send_json(res[0], res[1])
                return
        try:
            feed, = query.get("feed", ["inbox"])
            box, = query.get("box", [None])
            kind, = query.get("filter", ["focus"])
            if path == "/api/bootstrap":
                chat, = query.get("chat", [None])
                self.send_json(200, self.dashboard.bootstrap(chat, feed, box, kind))
            elif path == "/api/status":
                self.send_json(200, self.dashboard.snapshot())
            elif path == "/api/emojis":
                self.send_json(200, emoji.CATALOG.page_view())
            elif path == "/api/chats":
                cursor, = query.get("cursor", ["null"])
                self.send_json(200, self.dashboard.feed(feed, box, json.loads(cursor), kind))
            elif path.startswith("/api/messages/"):
                cursor, = query.get("before", [None])
                before = int(cursor) if cursor is not None else None
                self.send_json(200, self.dashboard.history(path.removeprefix("/api/messages/"), before))
            elif path.startswith("/api/forward/"):
                chat, message = path.removeprefix("/api/forward/").split("/")
                self.send_json(200, self.dashboard.forward(chat, message, item=query_forward_item(query)))
            elif path == "/api/analyses":
                chat, = query.get("chat", [None])
                limit, = query.get("limit", ["20"])
                cursor, = query.get("cursor", ["null"])
                raw_date, = query.get("date", [None])
                date = None if raw_date in (None, "", "all") else raw_date
                before = json.loads(cursor)
                if before is not None and (not isinstance(before, list) or len(before) != 2
                                           or type(before[0]) is not int or not 0 <= before[0] < 2**63
                                           or not isinstance(before[1], str) or not before[1]):
                    raise ValueError("invalid_analysis_cursor")
                self.send_json(200, self.dashboard.analyses(chat, max(1, min(int(limit), 200)), before, date=date))
            elif path == "/api/analyses/chats":
                search, = query.get("q", [""])
                has_date = "date" in query
                raw_date, = query.get("date", [None])
                date = None if raw_date in (None, "", "all") else raw_date
                self.send_json(200, self.dashboard.analysis_chats(search, date=date, include_dates=has_date))
            elif path == "/api/chats/resolve":
                search, = query.get("q", [""])
                self.send_json(200, self.dashboard.resolve_chat(search))
            elif path == "/api/analyses/recent-messages":
                chat, = query.get("chat", [None])
                count, = query.get("count", ["30"])
                if not chat or not chat.strip():
                    self.send_json(400, {"error": "invalid_request"})
                    return
                self.send_json(200, self.dashboard.recent_messages(chat, max(1, min(int(count), 200))))
            elif path == "/api/agent-chat/sessions":
                chat, = query.get("chat", [None])
                limit, = query.get("limit", ["20"])
                if not web_id(chat):
                    self.send_json(400, {"error": "invalid_request"})
                    return
                self.send_json(200, self.dashboard.hub.agent_chat_sessions(chat, max(1, min(int(limit), 50))))
            elif path == "/api/agent-chat/session":
                session_id, = query.get("id", [None])
                session = self.dashboard.hub.agent_chat_session(session_id)
                if session is None:
                    self.send_json(404, {"error": "chat_session_not_found"})
                else:
                    self.send_json(200, {"session": session})
            elif path == "/api/analyses/custom":
                chat, = query.get("chat", [None])
                limit, = query.get("limit", ["20"])
                if not web_id(chat):
                    self.send_json(400, {"error": "invalid_request"})
                    return
                self.send_json(200, {"items": self.dashboard.hub.recent_custom_analyses(chat, max(1, min(int(limit), 50)))})
            elif path == "/api/analyses/graph":
                chat = query.get("chat", [None])
                range_kind = query.get("range", ["day"])
                date = query.get("date", [None])
                output = query.get("format", ["json"])
                if (any(len(values) != 1 for values in (chat, range_kind, date, output))
                        or not web_id(chat[0]) or output[0] not in ("json", "html")):
                    self.send_json(400, {"error": "invalid_analysis_graph_request"})
                    return
                try:
                    graph = self.dashboard.analysis_graph(chat[0], range_kind[0], date[0])
                except ValueError as error:
                    self.send_json(400, {"error": str(error)})
                    return
                if output[0] == "html":
                    html = render_graph_html(graph, cached_avatars(self.dashboard.media, graph))
                    self.send_content(200, html.encode(), "text/html; charset=utf-8")
                else:
                    self.send_json(200, graph)
            elif path == "/api/analyses/backfill":
                chat, = query.get("chat", [None])
                if chat is not None and not web_id(chat):
                    self.send_json(400, {"error": "invalid_backfill_request"})
                    return
                self.send_json(200, {"job": self.dashboard.hub.backfill_status(chat)}
                               if chat is not None else {"jobs": self.dashboard.hub.backfill_status()})
            elif path.startswith("/api/analyses/"):
                detail = self.dashboard.hub.analysis_detail(path.removeprefix("/api/analyses/"))
                if detail is None:
                    self.send_json(404, {"error": "analysis_not_found"})
                else:
                    self.send_json(200, detail)
            elif path == "/api/agent/models":
                provider, = query.get("provider", [None])
                refresh, = query.get("refresh", ["0"])
                self.send_json(200, self.dashboard.hub.analyst.model_options(provider, refresh=refresh == "1"))
            elif path == "/api/agent/config":
                self.send_json(200, self.dashboard.hub.analyst.public_config())
            elif path == "/api/ama/config":
                ama = self.dashboard.hub.ama
                self.send_json(200, {"config": ama.config(), "harnesses": ama.harnesses(),
                                     "chats": self.dashboard.ama_chats(),
                                     "persona_prompt_default": ama_tools.DEFAULT_PERSONA_PROMPT_TEMPLATE,
                                     "persona_context": ama_tools.context_overview(self.dashboard)})
            elif path == "/api/ama/contacts":
                if not self.dashboard.local:
                    self.send_json(200, {"contacts": [], "more": False})
                else:
                    args = {"ids": query["ids"][0].split(",")} if "ids" in query else {"q": query.get("q", [""])[0]}
                    self.send_json(200, self.dashboard.read({"method": "contact_search", **args}))
            elif path == "/api/ama/harnesses":
                refresh, = query.get("refresh", ["0"])
                self.send_json(200, {"harnesses": self.dashboard.hub.ama.harnesses(refresh=refresh == "1")})
            elif path == "/api/ama/history":
                self.send_json(200, self.dashboard.hub.ama.history(
                    chat=query.get("chat", [None])[0], status=query.get("status", [None])[0],
                    search=query.get("q", [""])[0], before=query.get("before", [None])[0],
                    limit=int(query.get("limit", ["30"])[0])))
            elif path == "/api/ama/runs":
                limit, = query.get("limit", ["30"])
                self.send_json(200, {"runs": self.dashboard.hub.ama.recent(int(limit))})
            elif path.startswith("/api/ama/run/"):
                run_id = unquote(path.removeprefix("/api/ama/run/"))
                self.send_json(200, self.dashboard.hub.ama.run_detail(run_id))
            elif path == "/api/agent":
                hub = self.dashboard.hub
                self.send_json(200, {"agent": hub.analyst.status(), "webhooks": hub.webhooks.hooks()})
            elif path == "/api/hub-events":
                after, = query.get("after", ["0"])
                limit, = query.get("limit", ["100"])
                kinds = [kind for kind in query.get("type", []) if kind]
                self.send_json(200, {"events": self.dashboard.hub.events(int(after), max(1, min(int(limit), 500)), kinds)})
            else:
                self.send_json(404, {"error": "not_found"})
        except (AnalysisError, ValueError, OSError, sqlite3.Error) as error:
            code = 503
            if path.startswith("/api/forward/"):
                if str(error) in ("forward_restricted", "attachment_download_denied"):
                    code = 403
                elif str(error) in ("forward_contents_unavailable", "forward_item_not_found"):
                    code = 404
            elif path.startswith("/api/ama/run/") and str(error) == "ama_run_not_found":
                code = 404
            self.send_json(code, {"error": str(error)})

    def do_POST(self):
        measure_start = time.perf_counter()
        received = int(time.time() * 1000)
        if not self.valid_host():
            return
        path = urlsplit(self.path).path
        watch_header = self.headers.get("X-Persona-Watch-Token") or ""
        watching = (
            (path == "/watch" and compare_digest(watch_header.encode(), self.dashboard.watch_token.encode()))
            or compare_digest(path.encode(), f"/watch/{self.dashboard.watch_token}".encode())
        )
        origin = f"http://127.0.0.1:{self.server.server_port}"
        if path == "/auth/login" and getattr(self.dashboard, "access_secret", None):
            if self.headers.get("Origin") != origin:
                self.send_json(403, {"error": "dashboard_session_required"})
                return
            is_json = self.headers.get_content_type() == "application/json"
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    raise ValueError("invalid_request")
                raw = self.rfile.read(length).decode("utf-8", errors="replace")
                if is_json:
                    submitted = (json.loads(raw) or {}).get("secret", "")
                else:
                    submitted = parse_qs(raw).get("secret", [""])[0]
            except (ValueError, UnicodeDecodeError):
                if is_json:
                    self.send_json(400, {"error": "invalid_request"})
                else:
                    self.send_auth_page(400, "请求格式无效。")
                return
            if not isinstance(submitted, str) or not compare_digest(submitted.strip().encode(), self.dashboard.access_secret.encode()):
                if is_json:
                    self.send_json(403, {"error": "invalid_access_secret"})
                else:
                    self.send_auth_page(403, "访问口令不正确。")
                return
            cookie = f"persona_auth={self.dashboard.access_secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000"
            if is_json:
                payload = encode({"ok": True})
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Set-Cookie", cookie)
                self.security_headers()
                self.end_headers()
                self.wfile.write(payload)
            else:
                self.send_response(303)
                self.send_header("Location", "/")
                self.send_header("Set-Cookie", cookie)
                self.security_headers()
                self.end_headers()
            return
        if not watching and (not path.startswith("/api/v1/") and path not in ("/api/send", "/api/pin", "/api/open", "/api/mute", "/api/read", "/api/analyze",
                                           "/api/react", "/api/agent/models", "/api/agent/config", "/api/agent/test",
                                           "/api/ama/config", "/api/ama/test",
                                           "/api/analyses/clear", "/api/analyses/flush", "/api/analyses/backfill",
                                           "/api/analyses/merge", "/api/analyses/delete",
                                           "/api/analyses/custom", "/api/analyses/custom/delete",
                                           "/api/agent-chat/send", "/api/agent-chat/delete")
                             or not self.authenticate() or self.headers.get("Origin") != origin):
            self.send_json(403, {"error": "dashboard_session_required"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < length <= 1024 * 1024:
                raise ValueError("invalid_request")
            self.connection.settimeout(5)
            body = json.loads(self.rfile.read(length))
            if not watching and path.startswith("/api/v1/"):
                res = self.dashboard.v1.handle_post(path, body)
                if res is not None:
                    self.send_json(res[0], res[1])
                    return
            if watching:
                self.dashboard.record(body, received, measure_start)
                self.send_json(200, {"ok": True})
            elif path == "/api/pin":
                self.send_json(200, self.dashboard.set_pin(body))
            elif path == "/api/mute":
                self.send_json(200, self.dashboard.set_mute(body))
            elif path == "/api/read":
                self.send_json(200, self.dashboard.set_read(body))
            elif path == "/api/react":
                self.send_json(200, self.dashboard.react(body))
            elif path == "/api/agent/models":
                if not isinstance(body, dict):
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.hub.analyst.set_model(body.get("model")))
            elif path == "/api/agent/config":
                self.send_json(200, self.dashboard.hub.analyst.update_config(body))
            elif path == "/api/agent/test":
                if not isinstance(body, dict):
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.hub.analyst.test_run(body.get("text")))
            elif path == "/api/ama/config":
                self.send_json(200, self.dashboard.hub.ama.update_config(body))
            elif path == "/api/ama/test":
                try:
                    result = self.dashboard.hub.ama.test_run(body)
                except AnalysisError as error:
                    self.send_json(503, {"error": ama_error(error)})
                else:
                    self.send_json(200, result)
            elif path == "/api/analyses/clear":
                if not isinstance(body, dict) or body.keys() - {"chat"} or ("chat" in body and not web_id(body["chat"])):
                    raise ValueError("invalid_analysis_clear_request")
                self.send_json(200, {"deleted": self.dashboard.hub.clear_analyses(body.get("chat"))})
            elif path == "/api/analyses/flush":
                if not isinstance(body, dict) or body.keys() != {"chat"}:
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.hub.flush_analysis(body["chat"]))
            elif path == "/api/analyses/backfill":
                if not isinstance(body, dict) or not self.dashboard.allowed(body.get("chat")):
                    raise ValueError("unknown_conversation")
                start_at, end_at = resolve_backfill_window(body)
                skip_analyzed = body.get("skip_analyzed", True)
                if type(skip_analyzed) is not bool:
                    raise ValueError("invalid_backfill_request")
                sync = body.get("sync", False)
                if type(sync) is not bool:
                    raise ValueError("invalid_backfill_request")
                job = self.dashboard.hub.start_backfill(
                    body["chat"], start_at=start_at, end_at=end_at, skip_analyzed=skip_analyzed, sync=sync,
                )
                self.send_json(200 if sync else 202, job)
            elif path == "/api/agent-chat/send":
                if not isinstance(body, dict):
                    raise ValueError("invalid_request")
                raw_chat = body.get("chat")
                chat_id = raw_chat if web_id(raw_chat) else self.dashboard.resolve_chat(str(raw_chat or ""))["match"]["id"]
                if not self.dashboard.allowed(chat_id):
                    raise ValueError("unknown_conversation")
                message = body.get("message")
                if not isinstance(message, str) or not message.strip():
                    raise ValueError("custom_instruction_required")
                session_id = body.get("session_id")
                if session_id is not None and (not isinstance(session_id, str) or not session_id or len(session_id) > 80):
                    raise ValueError("invalid_session_id")
                raw_ids = body.get("messages")
                if raw_ids is not None:
                    if not isinstance(raw_ids, list) or not all(web_id(item) for item in raw_ids) or len(raw_ids) > 200:
                        raise ValueError("invalid_message_ids")
                raw_count = body.get("count")
                if raw_count is not None and (type(raw_count) is not int or not 1 <= raw_count <= 200):
                    raise ValueError("invalid_message_count")
                want_reply = body.get("want_reply", True)
                refresh_context = body.get("refresh_context", False)
                if type(want_reply) is not bool or type(refresh_context) is not bool:
                    raise ValueError("invalid_request")
                result = self.dashboard.hub.agent_chat_send(
                    chat_id, message, session_id=session_id, count=raw_count,
                    message_ids=raw_ids if raw_ids else None,
                    refresh_context=refresh_context, want_reply=want_reply,
                )
                self.send_json(200, result)
            elif path == "/api/agent-chat/delete":
                if not isinstance(body, dict) or body.keys() != {"session_id"}:
                    raise ValueError("invalid_request")
                self.send_json(200, {"deleted": self.dashboard.hub.delete_agent_chat_session(body.get("session_id"))})
            elif path == "/api/analyses/custom":
                if not isinstance(body, dict) or not self.dashboard.allowed(body.get("chat")):
                    raise ValueError("unknown_conversation")
                instruction = body.get("instruction")
                if not isinstance(instruction, str) or not instruction.strip():
                    raise ValueError("custom_instruction_required")
                raw_ids = body.get("messages")
                if raw_ids is not None:
                    if not isinstance(raw_ids, list) or not all(web_id(item) for item in raw_ids) or len(raw_ids) > 200:
                        raise ValueError("invalid_message_ids")
                raw_count = body.get("count")
                if raw_count is not None and (type(raw_count) is not int or not 1 <= raw_count <= 200):
                    raise ValueError("invalid_message_count")
                want_reply = body.get("want_reply", True)
                if type(want_reply) is not bool:
                    raise ValueError("invalid_request")
                record = self.dashboard.hub.custom_analyze(
                    body["chat"], instruction=instruction, count=raw_count,
                    message_ids=raw_ids if raw_ids else None, want_reply=want_reply,
                )
                self.send_json(200, record)
            elif path == "/api/analyses/custom/delete":
                if not isinstance(body, dict) or body.keys() != {"id"}:
                    raise ValueError("invalid_request")
                self.send_json(200, {"deleted": self.dashboard.hub.delete_custom_analysis(body.get("id"))})
            elif path == "/api/analyses/merge":
                if not isinstance(body, dict) or not self.dashboard.allowed(body.get("chat")):
                    raise ValueError("unknown_conversation")
                raw_ids = body.get("analysis_ids")
                if raw_ids is not None:
                    if not isinstance(raw_ids, list) or not all(isinstance(item, str) and 0 < len(item) <= 80 for item in raw_ids):
                        raise ValueError("invalid_analysis_id")
                raw_date = body.get("date")
                date = None if raw_date in (None, "", "all") else raw_date
                self.send_json(200, self.dashboard.hub.merge_analyses(
                    body["chat"], analysis_ids=raw_ids if raw_ids else None, date=date,
                ))
            elif path == "/api/analyses/delete":
                if not isinstance(body, dict) or body.keys() != {"id"}:
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.hub.delete_analysis(body.get("id")))
            elif path == "/api/analyze":
                if not isinstance(body, dict) or not self.dashboard.allowed(body.get("chat")):
                    raise ValueError("unknown_conversation")
                ids = body.get("messages") or []
                if not isinstance(ids, list) or not all(web_id(item) for item in ids):
                    raise ValueError("invalid_message_ids")
                previous = body.get("analysis_id")
                if previous is not None and (not isinstance(previous, str) or not previous or len(previous) > 80):
                    raise ValueError("invalid_analysis_id")
                skip_analyzed = body.get("skip_analyzed", False)
                if type(skip_analyzed) is not bool:
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.hub.analyze(
                    body["chat"], ids[-20:], previous=previous, skip_analyzed=skip_analyzed,
                ))
            elif path == "/api/open":
                if not isinstance(body, dict):
                    raise ValueError("invalid_request")
                self.send_json(200, self.dashboard.open(body.get("chat")))
            else:
                self.send_json(200, self.dashboard.send(body))
        except (AnalysisError, ValueError, OSError, sqlite3.Error) as error:
            self.send_json(503, {"error": str(error)})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=Path, default=DEFAULT_SOCKET)
    parser.add_argument("--state-dir", type=Path, default=DEFAULT_SOCKET.parent / "dashboard")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--chat", action="append", default=[], help="monitored numeric web chat ID")
    parser.add_argument("--account", action="store_true", help="also receive other chats visible to this account")
    reading = parser.add_mutually_exclusive_group()
    reading.add_argument("--local-read", action="store_true",
                         help="keep the dashboard's read state local instead of marking chats read in the messenger")
    reading.add_argument("--manual-read", action="store_true",
                         help="only submit a read when explicitly marking a chat read (default for local-db)")
    parser.add_argument("--require-auth", action="store_true",
                        help="require a private access secret cookie before serving the dashboard page and token")
    args = parser.parse_args()
    if any(not web_id(chat) for chat in args.chat) or len(set(args.chat)) > PIN_LIMIT:
        parser.error(f"--chat accepts up to {PIN_LIMIT} numeric web chat IDs")
    state_dir = args.state_dir.expanduser()
    access_secret = None
    if args.require_auth:
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        secret_file = state_dir / "access-secret"
        if secret_file.is_file():
            access_secret = secret_file.read_text(encoding="utf-8").strip()
        if not access_secret:
            access_secret = token_urlsafe(32)
            fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(access_secret + "\n")
        os.chmod(secret_file, 0o600)
    for attempt in range(60):
        try:
            dashboard = Dashboard(args.socket.expanduser(), state_dir, args.chat, args.account,
                                  sync_read=not args.local_read, access_secret=access_secret, manual_read=args.manual_read)
            break
        except (OSError, ValueError):
            if attempt == 59:
                raise
            time.sleep(1)
    with lock_state(dashboard.database, "dashboard_state_in_use"), DashboardServer(("127.0.0.1", args.port), Handler) as server:
        server.dashboard = dashboard
        server.stopping = False

        def stop(signum, frame):
            server.stopping = True
            Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, stop)
        # The CLI finds the running hub through this file.
        api = args.state_dir.expanduser() / "api.json"
        api.touch(mode=0o600)
        api.write_text(json.dumps({"url": f"http://127.0.0.1:{server.server_port}", "token": dashboard.browser_token,
                                   "pid": os.getpid()}) + "\n")
        try:
            dashboard.hub.start()
            dashboard.hub.ama.warm_harnesses()
            dashboard.ensure_watchers(server.server_port)
            print(f"Persona dashboard at http://127.0.0.1:{server.server_port}/", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.stopping = True
            dashboard.hub.close()
            try:
                if json.loads(api.read_text()).get("pid") == os.getpid():
                    api.unlink()
            except (OSError, ValueError):
                pass
            with dashboard.events.condition:
                dashboard.events.condition.notify_all()
            dashboard.executor.shutdown(wait=False, cancel_futures=True)
            with dashboard.watch_lock:
                dashboard.stop_workers(dashboard.watchers.values())


if __name__ == "__main__":
    main()
