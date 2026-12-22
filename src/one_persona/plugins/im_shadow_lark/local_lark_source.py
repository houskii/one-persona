"""Local-DB read model for Persona.

The source owns one im-shadow WAL-aware watcher and keeps the persona/dashboard
request shapes on top of its decrypted mirror. Nothing in this module starts
Chromium; the browser is only used for a one-time login/cookie refresh.

The mapper deliberately returns the same broad shapes the existing dashboard
already consumes. Unsupported rich-message types degrade to their text/label
instead of forcing the caller back to the web client.
"""

from __future__ import annotations

from base64 import b64encode
from collections import OrderedDict
from contextlib import closing, contextmanager
from datetime import datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from uuid import uuid4

import one_persona.plugins.im_shadow_lark.local_content as local_content
from one_persona.storage.account_watch import lock_state
from one_persona.plugins.im_shadow_lark.local_receipts import ReceiptQueue
from one_persona.plugins.im_shadow_lark.local_media import LocalMedia, image_type

# im-shadow is a sibling checkout. Keep the import local so the Playwright
# backend still works when that checkout is not present.
IMSHADOW_ROOT = Path(
    os.environ.get("IMSHADOW_ROOT", str(Path(__file__).resolve().parents[4].parent / "im-shadow"))
).expanduser()

try:
    for _shared_dir in (IMSHADOW_ROOT / "lark", IMSHADOW_ROOT / "wechat", IMSHADOW_ROOT):
        _text = str(_shared_dir)
        if _text not in sys.path:
            sys.path.insert(0, _text)
    from im_shadow.watch import MessagePipeline  # type: ignore
    from im_shadow.wal_mirror import TransientMirrorError  # type: ignore
    from im_shadow.read_timeout import ReadTimeout, operation_timeout  # type: ignore
    import lark_shadow.store as lark_store  # type: ignore
    from lark_shadow.actions import ActionContext, ActionError  # type: ignore
except ImportError:  # pragma: no cover - exercised by the Playwright fallback
    MessagePipeline = None
    TransientMirrorError = Exception
    ReadTimeout = Exception
    operation_timeout = None
    lark_store = None
    ActionContext = None
    ActionError = Exception


DEFAULT_SCOPE = os.environ.get("ONE_PERSONA_LOCAL_SCOPE") or os.environ.get("PERSONA_LOCAL_SCOPE") or "https://feishu.local/local"
SCOPE_FILE = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser() / "dashboard" / "last-scope"
DEFAULT_COOKIES = Path.home() / ".im-shadow" / "lark" / "web-cookies.json"
MIRROR_ROOT = Path.home() / "Library" / "Caches" / "one-persona" / "im-shadow"
MIRROR_FILE = re.compile(r"(messages|im|contact)\.db(?:-wal|-shm|-journal|\.[0-9]+\.tmp)?")

MESSAGE_LABELS = {
    2: "富文本", 3: "文件", 5: "图片", 6: "系统消息", 7: "语音", 8: "邮件",
    9: "群名片", 10: "表情", 11: "合并转发", 12: "日程", 13: "卡片",
    15: "视频", 16: "日程分享", 17: "红包", 18: "日程", 19: "视频会议",
    20: "位置", 23: "个人名片", 24: "任务", 25: "文件夹", 27: "投票",
}


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _ms(value: Any) -> Optional[int]:
    try:
        stamp = int(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if stamp <= 0:
        return None
    if stamp < 10**11:
        stamp *= 1000
    return stamp if stamp <= 8_640_000_000_000_000 else None


def _web_id(value: Any) -> str:
    return str(value) if value is not None else ""


def _connect_ro(path: Path) -> sqlite3.Connection:
    if lark_store is not None:
        return lark_store._connect_ro(path)
    connection = sqlite3.connect("file:" + str(path.resolve()) + "?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    return connection


def _read_scope() -> str:
    explicit = os.environ.get("PERSONA_LOCAL_SCOPE")
    if explicit:
        return explicit
    try:
        value = SCOPE_FILE.read_text().strip()
        if value:
            return value
    except OSError:
        pass
    return DEFAULT_SCOPE


def _clear_mirror(directory: Path) -> None:
    # Validate the entire set before removing even one stale file.
    files = list(directory.iterdir())
    for path in files:
        info = path.lstat()
        if (not MIRROR_FILE.fullmatch(path.name) or not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid() or info.st_nlink != 1):
            raise ValueError("unexpected_mirror_file")
    for path in files:
        path.unlink()


@contextmanager
def _mirror_workspace(source: Path):
    """Reuse one private directory per actual desktop account, never a previous DB snapshot."""
    source = source.resolve()
    directory = MIRROR_ROOT / sha256(os.fsencode(source)).hexdigest()[:24]
    for folder in (MIRROR_ROOT, directory):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("unsafe_mirror_directory")
    if directory.samefile(source):
        raise ValueError("mirror_directory_is_source")
    # The lock is a sibling of the directory. Never unlink its inode during cleanup.
    with lock_state(directory, "mirror_already_in_use"):
        _clear_mirror(directory)
        try:
            yield directory
        finally:
            _clear_mirror(directory)


class _LRU:
    """Small bounded TTL cache; the mirror remains the single source of truth."""

    def __init__(self, limit: int = 256):
        self.limit = limit
        self.items: "OrderedDict[Any, Tuple[float, Any]]" = OrderedDict()
        self.lock = threading.Lock()

    def get(self, key: Any) -> Any:
        now = time.monotonic()
        with self.lock:
            entry = self.items.get(key)
            if entry is None:
                return None
            expires, value = entry
            if expires < now:
                self.items.pop(key, None)
                return None
            self.items.move_to_end(key)
            return value

    def put(self, key: Any, value: Any, ttl: float) -> Any:
        with self.lock:
            self.items[key] = (time.monotonic() + ttl, value)
            self.items.move_to_end(key)
            while len(self.items) > self.limit:
                self.items.popitem(last=False)
        return value

    def clear(self) -> None:
        with self.lock:
            self.items.clear()


class LocalLarkSource:
    """One-decryption mirror plus a small read cache and push-event sink."""

    def __init__(
        self,
        *,
        source: Optional[str] = None,
        keys_path: Optional[str] = None,
        scope: Optional[str] = None,
        interval: float = 1.0,
        read_timeout: float = 15.0,
        event_sink: Any = None,
    ):
        if MessagePipeline is None:
            raise RuntimeError("im_shadow_missing")
        self.interval = max(0.1, float(interval))
        self.read_timeout = max(0.0, float(read_timeout))
        self.scope = scope or _read_scope()
        self.account_id = self.scope.rsplit("/", 1)[-1]
        self.event_sink = event_sink
        self.pipeline = MessagePipeline("lark", source=source, keys_path=keys_path,
                                        mirror_workspace=_mirror_workspace)
        self.watcher = self.pipeline.watcher
        self.temp_dir = Path(self.watcher.temp_dir)
        self.media = LocalMedia(Path(self.watcher.source) / "resources")
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._started = False
        self._query_lock = threading.RLock()
        self._closed = False
        self.started_at = _now_ms()
        self.ready_at = self.started_at
        self.checked_at = None
        self.last_error: Optional[str] = None
        self.pipeline.add_listener(self._on_message)
        self.receipts = ReceiptQueue(lambda: _connect_ro(self.temp_dir / "messages.db"),
                                     self._query_lock, self.account_id)

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._thread = threading.Thread(target=self._run, name="persona-local-lark", daemon=True)
        self._thread.start()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._stop.set()
        self.receipts.close()
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(timeout=3)
        # A poll may still be rebuilding a database. Keep the lock until it finishes.
        with self._query_lock:
            self.pipeline.close()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                # SIGALRM is main-thread-only. The background service worker
                # therefore uses the watcher's own bounded local reads; the
                # CLI/account-watch path still applies operation_timeout in
                # the main thread.
                if (operation_timeout is not None
                        and threading.current_thread() is threading.main_thread()):
                    with self._query_lock, operation_timeout(self.read_timeout):
                        self.pipeline.poll()
                else:
                    with self._query_lock:
                        if self._stop.is_set():
                            break
                        self.pipeline.poll()
                self.last_error = None
                self.checked_at = _now_ms()
            except (ReadTimeout, TransientMirrorError) as error:
                self.last_error = str(error)
            except Exception as error:  # keep the resident service alive
                self.last_error = f"{type(error).__name__}: {error}"
            self._stop.wait(self.interval)

    def _on_message(self, item: Dict[str, Any]) -> None:
        message = item.get("message") or {}
        try:
            row = self._message_row(message.get("id"))
        except Exception:
            row = None
        if row is None or (not row["is_visible"] and not row["is_deleted"] and not row["is_recalled"]):
            return
        event = {
            "type": "message.pushed",
            "event_id": f"message.pushed/{row['chat_id']}/{row['id']}/{row['update_time'] or 0}",
            "chat_id": str(row["chat_id"]),
            "message_id": str(row["id"]),
            "position": row["position"],
            "updated_at": row["update_time"],
            **(
                {"thread_id": str(row["thread_id"]), "thread_position": row["thread_position"]}
                if row["thread_id"] not in (None, 0, "")
                else {}
            ),
            **(
                {"message": self._message_summary(row, message.get("sender_name"))}
                if not row["is_recalled"] and not row["is_deleted"]
                else {}
            ),
        }
        if row["is_recalled"]:
            event["is_recalled"] = True
        if row["is_deleted"]:
            event["is_deleted"] = True
        if row["is_edited"]:
            event["is_edited"] = True
        if self.event_sink is not None:
            try:
                self.event_sink(event)
            except Exception:
                pass

    # -- low-level reads ---------------------------------------------------

    def _message_row(self, message_id: Any) -> Optional[sqlite3.Row]:
        if message_id is None:
            return None
        with self._query_lock, closing(_connect_ro(self.temp_dir / "messages.db")) as conn:
            return conn.execute(
                "SELECT id, chat_id, from_id, root_id, parent_id, thread_id, thread_position, "
                "type_, content, position, create_time, update_time, is_badged, badge_count, me_read, "
                "is_recalled, is_edited, is_deleted, is_at_me, is_at_all, is_visible, cid, is_restricted, "
                "dlp_state, burn_life, burn_time, is_decrypto_fail, is_decrypt_fail, is_file_deleted, "
                "static_resource_message_recalled, is_cleaned, expired_type "
                "FROM messages WHERE id = ?",
                (int(message_id),),
            ).fetchone()

    def _chat_row(self, chat_id: Any) -> Optional[sqlite3.Row]:
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            return conn.execute(
                "SELECT c.id, c.type_, c.name, c.last_message_id, c.last_message_position, c.last_message_position_badge_count, "
                "c.update_time, c.update_time_ms, c.avatar_key, c.chatter_id, c.chat_mode, "
                "c.is_crypto, c.restricted_mode_status, "
                "f.new_message_count, f.read_position, f.is_remind, f.is_mute, f.mark_as_unread "
                "FROM chats c LEFT JOIN feed_channel f ON f.id = c.id WHERE c.id = ?",
                (int(chat_id),),
            ).fetchone()

    def _chatters(self, ids: Iterable[int]) -> Dict[int, sqlite3.Row]:
        wanted = list(dict.fromkeys(int(value) for value in ids))
        if not wanted:
            return {}
        placeholders = ",".join("?" for _ in wanted)
        with self._query_lock, closing(_connect_ro(self.temp_dir / "contact.db")) as conn:
            rows = conn.execute(
                f"SELECT id, name, alias, another_name, en_us_name, avatar_key, type_ "
                f"FROM chatters WHERE id IN ({placeholders})",
                wanted,
            ).fetchall()
        return {int(row["id"]): row for row in rows}

    def _latest_messages(self, ids: Iterable[int]) -> Dict[int, sqlite3.Row]:
        wanted = [int(value) for value in ids if value not in (None, 0)]
        if not wanted:
            return {}
        placeholders = ",".join("?" for _ in wanted)
        with self._query_lock, closing(_connect_ro(self.temp_dir / "messages.db")) as conn:
            rows = conn.execute(
                f"SELECT id, chat_id, from_id, type_, content, create_time, is_deleted, is_recalled FROM messages "
                f"WHERE id IN ({placeholders})",
                wanted,
            ).fetchall()
        return {int(row["id"]): row for row in rows}

    def _reactions(self, ids: Iterable[int]) -> Dict[int, List[Dict[str, Any]]]:
        wanted = [int(value) for value in ids]
        if not wanted:
            return {}
        placeholders = ",".join("?" for _ in wanted)
        result: Dict[int, Dict[str, Dict[str, Any]]] = {}
        with self._query_lock, closing(_connect_ro(self.temp_dir / "messages.db")) as conn:
            rows = conn.execute(
                f"SELECT message_id, chatter_id, type_ FROM reactions WHERE message_id IN ({placeholders})",
                wanted,
            ).fetchall()
        for row in rows:
            message = result.setdefault(int(row["message_id"]), {})
            kind = str(row["type_"])
            entry = message.setdefault(kind, {"type": kind, "count": 0, "users": []})
            entry["count"] += 1
            user = str(row["chatter_id"])
            if len(entry["users"]) < 50 or user == self.account_id:
                entry["users"].append(user)
        return {key: list(value.values()) for key, value in result.items()}

    # -- mapping -----------------------------------------------------------

    @staticmethod
    def _body(row):
        kind = int(row["type_"])
        return local_content.decode(kind, row["content"], MESSAGE_LABELS.get(kind, "正文暂不可用"))

    @staticmethod
    def _name(row):
        if row is None:
            return ""
        return str(row["alias"] or row["name"] or row["another_name"] or row["en_us_name"] or "").strip()

    def _chat_view(self, row, latest=None, sender=None, peer=None):
        chat_id = int(row["id"])
        chat_type = {1: "p2p", 2: "group"}.get(int(row["type_"]), "unknown")
        history_mode = "threads" if int(row["chat_mode"] or 1) == 3 else "messages"
        read_position = row["read_position"]
        unread = row["new_message_count"]
        muted = bool(row["is_remind"] in (0, None)) or bool(row["is_mute"])
        last_message = latest if latest is not None else None
        sender_name = self._name(sender)
        digest = None
        # update_time_ms can lag the actual message by months on the desktop mirror.
        display_time = _ms(row["update_time"]) or _ms(row["update_time_ms"])
        if last_message is not None:
            display_time = _ms(last_message["create_time"]) or display_time
            if last_message["is_deleted"] or last_message["is_recalled"]:
                digest = "消息已撤回" if last_message["is_recalled"] else "消息已删除"
            else:
                digest = self._body(last_message).text[:300]
            if last_message["from_id"] == 1:
                sender_name = "系统消息"
        return {
            "id": str(chat_id),
            "name": row["name"] or self._name(peer) or None,
            "type": chat_type,
            **({"peer_id": str(row["chatter_id"])} if chat_type == "p2p" and row["chatter_id"] else {}),
            "history_mode": history_mode,
            "unread_count": int(unread) if unread is not None else None,
            "last_badge_count": row["last_message_position_badge_count"],
            "unread_count_source": "feed" if unread is not None else None,
            "read_position": int(read_position) if read_position is not None else None,
            "red_badge": bool(row["mark_as_unread"]) if row["mark_as_unread"] is not None else None,
            "muted": muted,
            "last_message_id": str(row["last_message_id"]) if row["last_message_id"] else None,
            "last_message_position": int(row["last_message_position"]) if row["last_message_position"] is not None else None,
            "updated_at": _ms(row["update_time_ms"] if row["update_time_ms"] is not None else row["update_time"]),
            "bot": peer is not None and peer["type_"] == 2,
            "avatar_key": row["avatar_key"] or (peer["avatar_key"] if peer else None),
            "digest": digest,
            "last_sender_name": (sender_name[:100] or None),
            "last_message_type": int(last_message["type_"]) if last_message is not None else None,
            "display_time": display_time,
        }

    def _chat_views(self, rows):
        latest = self._latest_messages(row["last_message_id"] for row in rows)
        ids = [row["from_id"] for row in latest.values()]
        ids.extend(row["chatter_id"] for row in rows if row["type_"] == 1 and row["chatter_id"])
        people = self._chatters(ids)
        chats = []
        for row in rows:
            last = latest.get(row["last_message_id"])
            peer = people.get(row["chatter_id"]) if row["type_"] == 1 else None
            sender = people.get(last["from_id"]) if last else None
            chats.append(self._chat_view(row, last, sender, peer))
        return chats

    def _message_summary(self, row, sender_name=None):
        return {
            "type": int(row["type_"]),
            "sender_id": str(row["from_id"]),
            "created_at": row["create_time"],
            "thread_id": str(row["thread_id"]) if row["thread_id"] not in (None, 0) else None,
            "parent_id": str(row["parent_id"]) if row["parent_id"] not in (None, 0) else None,
            "root_id": str(row["root_id"]) if row["root_id"] not in (None, 0) else None,
            "sender_name": "系统消息" if row["from_id"] == 1 else sender_name,
            "mentions_me": bool(row["is_at_me"] or row["is_at_all"]),
            "mentions_direct": bool(row["is_at_me"] and not row["is_at_all"]),
            **({"content": None} if row["is_recalled"] or row["is_deleted"] else self._body(row).message_fields()),
        }

    def _message_view(self, row: sqlite3.Row, reactions: Sequence[Dict[str, Any]],
                      sender_name=None) -> Dict[str, Any]:
        return {
            **self._message_summary(row, sender_name),
            "updated_at": row["update_time"],
            "is_recalled": bool(row["is_recalled"]),
            "is_deleted": bool(row["is_deleted"]),
            "is_edited": bool(row["is_edited"]),
            "read_by_me": bool(row["me_read"]),
            # unread_count is unrelated to whether this row advances my feed badge.
            "is_badged": bool(row["is_badged"]) if row["is_badged"] is not None else None,
            "badge_count": row["badge_count"],
            "reactions": list(reactions),
        }

    # -- public read methods ----------------------------------------------

    def account(self) -> Dict[str, Any]:
        return {"scope": self.scope, "backend": "local-db"}

    def chats(self, request: Dict[str, Any]) -> Dict[str, Any]:
        limit = int(request.get("limit") or 20)
        cursor = request.get("cursor")
        offset = 0
        if isinstance(cursor, dict):
            try:
                offset = max(0, int(cursor.get("id") or 0))
            except (TypeError, ValueError):
                offset = 0
        feed = request.get("feed") or "inbox"
        box = request.get("box")
        unread_only = request.get("unread") is True
        include_threads = request.get("include_threads") is True
        conditions = ["c.is_deleted = 0"]
        params: List[Any] = []
        if box is not None:
            # Collapsed feed boxes are not exposed by this first local mapper.
            return {
                "chats": [], "feed": feed, **({"box": box} if box else {}), "box_ids": [],
                "previews_scanned": 0, "next_cursor": None,
                **({"threads": [], "thread_refs": []} if include_threads else {}),
            }
        if feed == "p2p":
            conditions.append("c.type_ = 1")
        elif feed == "groups":
            conditions.append("c.type_ != 1")
        elif feed == "muted":
            conditions.append("(COALESCE(f.is_mute, 0) = 1 OR COALESCE(f.is_remind, 1) = 0)")
        elif feed == "done":
            conditions.append("COALESCE(c.is_archived, 0) = 1")
        elif feed == "expired":
            conditions.append("0 = 1")
        elif feed != "inbox":
            conditions.append("0 = 1")
        if unread_only:
            conditions.append("COALESCE(f.new_message_count, 0) > 0")
        sql = (
            "SELECT c.id, c.type_, c.name, c.last_message_id, c.last_message_position, c.last_message_position_badge_count, "
            "c.update_time, c.update_time_ms, c.avatar_key, c.chatter_id, c.chat_mode, "
            "c.is_crypto, c.restricted_mode_status, "
            "f.new_message_count, f.read_position, f.is_remind, f.is_mute, f.mark_as_unread "
            "FROM chats c LEFT JOIN feed_channel f ON f.id = c.id "
            "WHERE " + " AND ".join(conditions) +
            " ORDER BY c.update_time DESC, c.id DESC LIMIT ? OFFSET ?"
        )
        params.extend([limit + 1, offset])
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            rows = conn.execute(sql, params).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        chats = self._chat_views(rows)
        next_cursor = {"id": str(offset + limit), "rankTime": "0"} if has_more else None
        result: Dict[str, Any] = {
            "chats": chats,
            "feed": feed,
            "box_ids": [],
            "previews_scanned": len(chats),
            "next_cursor": next_cursor,
        }
        if box is not None:
            result["box"] = box
        if include_threads:
            result["threads"] = []
            result["thread_refs"] = []
        return result

    def chat_previews(self, request: Dict[str, Any]) -> Dict[str, Any]:
        ids = [int(value) for value in request.get("ids") or []]
        rows: Dict[int, sqlite3.Row] = {}
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            for identifier in ids:
                row = conn.execute(
                    "SELECT c.id, c.type_, c.name, c.last_message_id, c.last_message_position, c.last_message_position_badge_count, "
                    "c.update_time, c.update_time_ms, c.avatar_key, c.chatter_id, c.chat_mode, "
                    "c.is_crypto, c.restricted_mode_status, "
                    "f.new_message_count, f.read_position, f.is_remind, f.is_mute, f.mark_as_unread "
                    "FROM chats c LEFT JOIN feed_channel f ON f.id = c.id WHERE c.id = ?",
                    (identifier,),
                ).fetchone()
                if row is not None:
                    rows[identifier] = row
        return {"chats": self._chat_views(list(rows.values()))}

    def contact_search(self, request: Dict[str, Any]) -> Dict[str, Any]:
        """Look up people in the current account without opening or loading any chat."""
        params = {"self": self.account_id}
        with self._query_lock, closing(_connect_ro(self.temp_dir / "contact.db")) as conn:
            columns = {row[1] for row in conn.execute("PRAGMA table_info(chatters)")}
        searchable_email = ("email",) if "email" in columns else ()
        if "ids" in request:
            params.update({f"id{i}": uid for i, uid in enumerate(request["ids"])})
            where = "id IN (" + ",".join(f":id{i}" for i in range(len(request["ids"]))) + ")"
            order = "id"
        else:
            params["q"] = "".join(request["q"].lower().split())
            fields = ("name", "alias", "another_name", "en_us_name", "name_pinyin", *searchable_email,
                      "CAST(id AS TEXT)")
            normalized = [f"lower(replace({field}, ' ', ''))" for field in fields]
            where = " OR ".join(f"instr({field}, :q)>0" for field in normalized)
            exact = " OR ".join(f"{field}=:q" for field in normalized)
            order = f"CASE WHEN {exact} THEN 0 WHEN instr(name,:q)=1 THEN 1 ELSE 2 END, length(name), id"
        with self._query_lock, closing(_connect_ro(self.temp_dir / "contact.db")) as conn:
            email = "email" if "email" in columns else "NULL"
            rows = conn.execute(
                f"SELECT id, name, alias, another_name, en_us_name, {email} AS email FROM chatters "
                "WHERE type_=1 AND id>1 AND id!=:self AND (" + where + ") ORDER BY " + order + " LIMIT 51",
                params,
            ).fetchall()
        contacts = []
        for row in rows[:50]:
            name = self._name(row)
            if row["name"] and row["name"] != name:
                name += f"（{row['name']}）"
            contact = {"peer_id": str(row["id"]), "name": name[:300] or str(row["id"])}
            if row["email"]:
                contact["email"] = str(row["email"])[:320]
            contacts.append(contact)
        return {"contacts": contacts, "more": len(rows) > 50}

    def sender_profiles(self, request: Dict[str, Any]) -> Dict[str, Any]:
        ids = [int(value) for value in request.get("ids") or []]
        profiles = []
        rows = self._chatters(ids)
        for identifier in ids:
            row = rows.get(identifier)
            if row is None or row["type_"] == 0:
                continue
            name = self._name(row)
            if not name:
                continue
            profiles.append({
                "id": str(identifier),
                "name": name[:300],
                "avatar_key": row["avatar_key"],
            })
        return {"profiles": profiles}

    def message(self, request: Dict[str, Any]) -> Dict[str, Any]:
        row = self._message_row(request.get("id"))
        if row is None or not row["is_visible"] or str(row["chat_id"]) != str(request.get("chat")):
            raise ValueError("message_not_in_chat_or_unavailable")
        sender = self._chatters([row["from_id"]]).get(row["from_id"])
        reactions = self._reactions([int(row["id"])]).get(int(row["id"]), [])
        return {
            "id": str(row["id"]),
            "chat_id": str(row["chat_id"]),
            "position": row["position"],
            "message": self._message_view(row, reactions, self._name(sender)),
        }

    def messages(self, request: Dict[str, Any]) -> Dict[str, Any]:
        chat_id = int(request["chat"])
        limit = int(request.get("limit") or 20)
        before = request.get("before")
        unread = request.get("unread") is True
        thread = request.get("thread")
        chat = self._chat_row(chat_id)
        if chat is None:
            raise ValueError("messenger_chat_unavailable")
        thread_row = None
        if thread is not None:
            with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
                thread_row = conn.execute(
                    "SELECT id, channel_id, root_message_id, last_message_id, last_message_position, "
                    "last_visible_message_id, last_visible_message_position, read_position, reply_count "
                    "FROM threads WHERE id = ? AND channel_id = ?",
                    (int(thread), chat_id),
                ).fetchone()
            if thread_row is None:
                raise ValueError("thread_not_in_chat_or_unavailable")
        position_column = "COALESCE(thread_position, position)" if thread is not None else "position"
        if thread is not None:
            read_position = (int(thread_row["read_position"])
                             if thread_row["read_position"] is not None else None)
            history_max_position = (
                thread_row["last_visible_message_position"]
                if thread_row["last_visible_message_position"] is not None
                else thread_row["last_message_position"]
            )
        else:
            read_position = int(chat["read_position"]) if chat["read_position"] is not None else None
            history_max_position = chat["last_message_position"]
        where = ["chat_id = ?", "COALESCE(is_visible, 1) = 1"]
        params: List[Any] = [chat_id]
        if thread is None:
            # Negative positions are replies that belong only to a discussion.
            where.append("position >= 0")
        if thread is not None:
            where.append("thread_id = ?")
            params.append(int(thread))
        if before is not None:
            where.append(f"{position_column} < ?")
            params.append(int(before))
        if unread and read_position is not None:
            where.append(f"{position_column} > ?")
            params.append(read_position)
        sql = (
            f"SELECT id, chat_id, from_id, root_id, parent_id, thread_id, type_, content, "
            f"{position_column} AS position, create_time, update_time, is_badged, badge_count, me_read, "
            "is_recalled, is_edited, is_deleted, is_at_me, is_at_all "
            "FROM messages WHERE " + " AND ".join(where) +
            f" ORDER BY {position_column} DESC, id DESC LIMIT ?"
        )
        params.append(limit + 1)
        with self._query_lock, closing(_connect_ro(self.temp_dir / "messages.db")) as conn:
            rows = conn.execute(sql, params).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        reactions = self._reactions([int(row["id"]) for row in rows])
        items = []
        senders = self._chatters(row["from_id"] for row in rows)
        thread_root = str(thread_row["root_message_id"]) if thread_row is not None else None
        for row in rows:
            message = self._message_view(row, reactions.get(int(row["id"]), []),
                                         self._name(senders.get(row["from_id"])))
            item = {
                "id": str(row["id"]),
                "position": row["position"],
                "item_type": int(row["type_"]),
                "message": message,
            }
            if row["thread_id"] not in (None, 0):
                item["thread_id"] = str(row["thread_id"])
            if thread is not None and (row["position"] == -1 or str(row["id"]) == thread_root):
                item["is_root"] = True
            items.append(item)
        oldest = min((row["position"] for row in rows if row["position"] is not None), default=None)
        result: Dict[str, Any] = {
            "items": items,
            "next_before": oldest if has_more and oldest is not None and oldest > 0 else None,
            "data_complete": True,
            "head_verified": before is None,
            "history_max_position": history_max_position,
            "missing_positions": [],
            "invalid_positions": [],
            "read_position": read_position,
            "history_mode": "threads" if int(chat["chat_mode"] or 1) == 3 else "messages",
        }
        if thread is not None:
            result["chat_id"] = str(chat_id)
            result["thread_id"] = str(thread)
            result["root_id"] = str(thread_row["root_message_id"])
            result["thread_head_position"] = history_max_position
            result["thread_head_id"] = str(thread_row["last_visible_message_id"] or thread_row["id"])
        if request.get("group_history"):
            result["chat_id"] = str(chat_id)
            result["history_mode"] = "threads" if int(chat["chat_mode"] or 1) == 3 else "messages"
        if unread:
            result["unread_count_by_position"] = int(
                max(0, (history_max_position or 0) - (read_position or 0))
            )
        return result

    def _thread_view(self, row: sqlite3.Row) -> Dict[str, Any]:
        last_position = row["last_visible_message_position"]
        if last_position is None:
            last_position = row["last_message_position"]
        read_position = row["read_position"]
        unread = None
        if last_position is not None and read_position is not None and int(last_position) >= 0:
            unread = max(0, int(last_position) - int(read_position))
        return {
            "id": str(row["id"]),
            "chat_id": str(row["channel_id"]),
            "root_id": str(row["root_message_id"]),
            "position": row["position"],
            "title": row["subtitle"] or None,
            "reply_count": row["reply_count"],
            "unread_count": unread,
            "unread_count_source": "read_position" if unread is not None else None,
            "unread_count_by_position": unread,
            "read_position": row["read_position"],
            "last_message_id": str(row["last_visible_message_id"] or row["last_message_id"] or "") or None,
            "last_message_position": last_position,
            "followed": bool(row["is_follow"]) if row["is_follow"] is not None else None,
        }

    def threads(self, request: Dict[str, Any]) -> Dict[str, Any]:
        chat = int(request["chat"])
        limit = int(request.get("limit") or 20)
        before = request.get("before")
        where = ["channel_id = ?", "COALESCE(is_visible, 1) = 1"]
        params: List[Any] = [chat]
        if before is not None:
            where.append("position < ?")
            params.append(int(before))
        sql = (
            "SELECT id, channel_id, root_message_id, subtitle, position, last_message_id, "
            "last_message_position, read_position, last_visible_message_id, "
            "last_visible_message_position, reply_count, is_follow, is_visible "
            "FROM threads WHERE " + " AND ".join(where) +
            " ORDER BY position DESC, id DESC LIMIT ?"
        )
        params.append(limit + 1)
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            rows = conn.execute(sql, params).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        items = [self._thread_view(row) for row in rows]
        oldest = min((item["position"] for item in items if item["position"] is not None), default=None)
        chat_row = self._chat_row(chat)
        return {
            "items": items,
            "chat_id": str(chat),
            "next_before": oldest if has_more and oldest is not None and oldest > 0 else None,
            "data_complete": True,
            "cursor_kind": "message_position",
            "missing_positions": [],
            "invalid_positions": [],
            "head_verified": False,
            "history_max_position": (
                int(chat_row["last_message_position"])
                if chat_row is not None and chat_row["last_message_position"] is not None else None
            ),
        }

    def thread_previews(self, request: Dict[str, Any]) -> Dict[str, Any]:
        pairs = request.get("threads") or []
        ids = list(dict.fromkeys(int(pair["thread"]) for pair in pairs if str(pair.get("thread", "")).isdigit()))
        if not ids:
            return {"threads": []}
        placeholders = ",".join("?" for _ in ids)
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            rows = conn.execute(
                "SELECT id, channel_id, root_message_id, subtitle, position, last_message_id, "
                "last_message_position, read_position, last_visible_message_id, "
                "last_visible_message_position, reply_count, is_follow, is_visible "
                f"FROM threads WHERE id IN ({placeholders})",
                ids,
            ).fetchall()
        allowed = {(str(pair.get("chat")), str(pair.get("thread"))) for pair in pairs}
        return {"threads": [self._thread_view(row) for row in rows
                            if (str(row["channel_id"]), str(row["id"])) in allowed]}

    def thread_heads(self, request: Dict[str, Any]) -> Dict[str, Any]:
        ids = [int(value) for value in request.get("ids") or []]
        with self._query_lock, closing(_connect_ro(self.temp_dir / "im.db")) as conn:
            rows = {
                int(row["id"]): row for row in conn.execute(
                    "SELECT id, chat_mode, last_thread_id, last_thread_position, "
                    "last_visible_thread_id, last_visible_thread_position, "
                    "last_message_id, last_message_position, last_visible_message_id, "
                    "last_visible_message_position FROM chats WHERE id IN ("
                    + ",".join("?" for _ in ids) + ")",
                    ids,
                ).fetchall()
            } if ids else {}
        heads = []
        for identifier in ids:
            row = rows.get(identifier)
            if row is None:
                continue
            visible_id = row["last_visible_thread_id"]
            thread_id = visible_id or row["last_thread_id"]
            position = row["last_visible_thread_position"] if visible_id else row["last_thread_position"]
            if thread_id is None and position in (None, -1, 0):
                if int(row["chat_mode"] or 1) != 3:
                    thread_id = None
                    if row["last_message_id"] is None and row["last_message_position"] in (None, -1, 0):
                        position = -1
                    else:
                        position = None
            visible_message = row["last_visible_message_id"]
            heads.append({
                "catalog_scope": "local",
                "chat_id": str(identifier),
                "id": str(thread_id) if thread_id else None,
                "position": position,
                "history_mode": "threads" if int(row["chat_mode"] or 1) == 3 else "messages",
                "last_thread_id": str(row["last_thread_id"]) if row["last_thread_id"] else None,
                "last_thread_position": row["last_thread_position"],
                "last_message_id": str(visible_message or row["last_message_id"] or "") or None,
                "last_message_position": (row["last_visible_message_position"] if visible_message
                                           else row["last_message_position"]),
            })
        return {"heads": heads}

    def contact_requests(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return {"badge": {"contact": 0, "chat": 0}, "applications": []}

    def emojis(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return {"version": "desktop", "emojis": self.media.catalog}

    def _resource_message(self, request):
        """Check the enclosing message before resolving any inline content."""
        row = self._message_row(request["message"])
        if (not row or str(row["chat_id"]) != request["chat"] or row["is_deleted"]
                or row["is_recalled"] or not row["is_visible"]):
            raise ValueError("message_not_in_chat_or_unavailable")
        chat = self._chat_row(row["chat_id"])
        if (not chat or chat["is_crypto"]
                or row["is_restricted"] or row["dlp_state"] not in (0, 2)
                or row["burn_life"] or row["burn_time"] or row["is_decrypto_fail"] or row["is_decrypt_fail"]
                or row["is_file_deleted"] or row["static_resource_message_recalled"]
                or row["is_cleaned"] or row["expired_type"]):
            raise ValueError("attachment_download_denied")
        return row, bool(chat["restricted_mode_status"])

    @staticmethod
    def _forward_target(row, path):
        kind, raw = row["type_"], row["content"]
        for part in path.split(".") if path else ():
            children = local_content.forwarded(raw) if kind == 11 else ()
            if not part.isdecimal() or not 1 <= int(part) <= len(children):
                raise ValueError("forward_item_not_found")
            entry = local_content.forward_child(children[int(part) - 1])
            kind, raw = entry["type"], entry["raw"]
        return kind, raw

    def forward(self, request):
        row, restricted = self._resource_message(request)
        if restricted:
            raise ValueError("forward_restricted")
        path = request.get("item")
        kind, raw = self._forward_target(row, path)
        children = local_content.forwarded(raw) if kind == 11 else ()
        if not children or len(children) > 500:
            raise ValueError("forward_contents_unavailable")
        items = []
        for index, value in enumerate(children, 1):
            entry = local_content.forward_child(value)
            kind = entry["type"]
            body = local_content.decode(kind, entry.pop("raw"), MESSAGE_LABELS.get(kind, "正文暂不可用"))
            item = f"{path}.{index}" if path else str(index)
            items.append({"item": item, "id": entry.pop("id"), "message": {**entry, **body.message_fields()}})
        return {"chat_id": request["chat"], "message_id": request["message"], "item": path, "items": items}

    def image_preview(self, request):
        row, restricted = self._resource_message(request)
        if request.get("item"):
            if restricted or request.get("ocr"):
                raise ValueError("forward_attachment_source_unavailable")
            kind, raw = self._forward_target(row, request["item"])
            refs = local_content.decode(kind, raw, "").pictures
            restricted = True  # Forwarded media only exposes previews.
        else:
            refs = self._body(row).pictures
        if not 1 <= request["index"] <= len(refs):
            raise ValueError("attachment_not_found")
        if restricted and request.get("ocr"):
            raise ValueError("attachment_download_denied")
        data = self.media.image(refs[request["index"] - 1], preview_only=restricted)
        return {"mime_type": image_type(data), "data": b64encode(data).decode("ascii")}

    # -- write methods (direct web gateway) --------------------------------

    def action_context(self) -> Any:
        if ActionContext is None:
            raise ValueError("im_shadow_actions_missing")
        cookies = os.environ.get("IMSHADOW_WEB_COOKIES", str(DEFAULT_COOKIES))
        return ActionContext(cookie_path=cookies)

    def _action(self, path: str, **kwargs: Any) -> Any:
        try:
            context = self.action_context()
            result = getattr(context, path)(**kwargs)
            if result.get("ok") is not True or result.get("http_status") != 200:
                raise ValueError(f"gateway_rejected: {result.get('http_status')}")
            return result
        except ActionError as error:
            raise ValueError(str(error)) from error
        except Exception as error:
            raise ValueError(f"local_action_failed: {error}") from error

    def send(self, request: Dict[str, Any]) -> Dict[str, Any]:
        if request.get("dry_run"):
            return {"status": "prepared", "chat_id": request["chat"], "request_id": request["request_id"]}
        self._action("send", chat=request["chat"], text=request["text"], request_id=request["request_id"])
        return self._sent(request)

    def reply(self, request: Dict[str, Any]) -> Dict[str, Any]:
        if request.get("dry_run"):
            return {"status": "prepared", "chat_id": request["chat"], "to": request.get("to"),
                    "request_id": request["request_id"]}
        root = request.get("thread") or request.get("to")
        self._action("reply", chat=request["chat"], message_id=request["to"],
                              text=request["text"], root_id=root, request_id=request["request_id"])
        return self._sent(request)

    def _sent(self, request):
        receipt = self.send_receipt(request)
        if receipt["status"] == "read_back_verified":
            return receipt
        return {**receipt, "chat_id": request["chat"], "gateway_accepted": True}

    def send_receipt(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return {"request_id": request["request_id"], **self.receipts.confirm(request)}

    def react(self, request: Dict[str, Any]) -> Dict[str, Any]:
        if request.get("dry_run"):
            return {"status": "prepared", "chat_id": request["chat"], "message_id": request["message"],
                    "type": request["type"], "remove": request.get("remove") is True}
        row = self._message_row(request["message"])
        if (not row or str(row["chat_id"]) != request["chat"] or row["is_deleted"]
                or row["is_recalled"] or not row["is_visible"]):
            raise ValueError("message_not_in_chat_or_unavailable")
        result = self._action("react", message_id=request["message"], reaction_type=request["type"],
                              remove=request.get("remove") is True)
        receipt = self.receipts.confirm(request)
        return {**receipt, "gateway_accepted": True, "chat_id": request["chat"], "message_id": request["message"],
                "type": request["type"], "remove": request.get("remove") is True,
                "http_status": result.get("http_status")}

    def mark_read(self, request: Dict[str, Any]) -> Dict[str, Any]:
        chat = int(request["chat"])
        chat_row = self._chat_row(chat)
        if chat_row is None:
            raise ValueError("messenger_chat_unavailable")
        position = int(chat_row["last_message_position"] or 0)
        badge_count = chat_row["last_message_position_badge_count"]
        if request.get("message"):
            with self._query_lock, closing(_connect_ro(self.temp_dir / "messages.db")) as conn:
                row = conn.execute(
                    "SELECT position, badge_count FROM messages WHERE id = ? AND chat_id = ?",
                    (int(request["message"]), chat),
                ).fetchone()
            if row is None or row["position"] is None:
                raise ValueError("message_read_position_unavailable")
            position = int(row["position"])
            badge_count = row["badge_count"]
            if position < 0 or int(chat_row["chat_mode"] or 1) == 3:
                raise ValueError("message_read_position_unavailable")
        result = self._action("mark_read", chat=str(chat), position=position)
        return {
            "chat_id": str(chat),
            "read_position": position,
            "badge_count": badge_count,
            "last_message_position": int(chat_row["last_message_position"] or 0),
            "http_status": result.get("http_status"),
        }


class LocalLarkMessenger:
    """Messenger-shaped adapter for the existing persona Unix-socket service."""

    def __init__(self, socket_path: Path, *, source: Optional[str] = None, keys_path: Optional[str] = None,
                 backend: str = "local-db"):
        from one_persona.plugins.lark_web.browser_worker import PushLog

        self.backend = backend
        self.socket_path = Path(socket_path)
        self.push = PushLog(self.socket_path.with_name("im-shadow-push.sqlite3"))
        self.source = LocalLarkSource(source=source, keys_path=keys_path, event_sink=self._sink)
        self.generation = uuid4().hex
        self.scope = self.source.scope
        self.started_at = _now_ms()
        self.ready_at = self.started_at
        self.error: Optional[str] = None
        self._closed = False
        self._read_cache = _LRU(256)

    def start(self) -> None:
        self.source.start()
        self.ready_at = _now_ms()

    def close(self) -> None:
        self._closed = True
        self.source.close()

    def _sink(self, event: Dict[str, Any]) -> None:
        self._read_cache.clear()
        try:
            self.push.store({
                "account_scope": self.scope,
                "generation": self.generation,
                "batch_id": uuid4().hex,
                "events": [event],
            })
            self.error = None
        except (OSError, sqlite3.Error) as error:
            self.error = f"push_store_failed: {type(error).__name__}"

    def status(self) -> Dict[str, Any]:
        memory = {"worker": 0, "driver": 0, "chromium": 0, "largest": 0}
        try:
            if self.source is not None:
                memory["worker"] = int(round(self._rss_mb()))
        except Exception:
            pass
        return {
            "backend": self.backend,
            "state": "ready",
            "account_scope": self.scope,
            "generation": self.generation,
            "error": self.error or (self.source.last_error if self.source is not None else None),
            "started_at": self.started_at,
            "ready_at": self.ready_at,
            "checked_at": self.source.checked_at,
            "reconnected_at": None,
            "paused": False,
            "indexeddb_mb": 0,
            "last_storage_reset": None,
            "last_failure_restart": None,
            "memory_mb": memory,
            "memory_sampled_at": _now_ms(),
        }

    @staticmethod
    def _rss_mb() -> float:
        try:
            pages = int(Path(f"/proc/{os.getpid()}/statm").read_text().split()[1]) if Path("/proc").is_dir() else 0
            if pages:
                return pages * os.sysconf("SC_PAGE_SIZE") / 1024 / 1024
            import resource
            value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            return value / 1024 / 1024 if value > 1024 * 1024 else value / 1024
        except Exception:
            return 0.0

    def query(self, request: Dict[str, Any]) -> Any:
        method = request["method"]
        try:
            if method == "service_status":
                return {"ok": True, "result": self.status()}
            if method in ("worker_pause", "worker_resume"):
                return {"ok": True, "result": {"paused": method == "worker_pause"}}
            if method == "storage_reset":
                return {"ok": True, "result": {"requested": False, "backend": self.backend}}
            if method in ("browser_metrics", "browser_storage", "browser_trim"):
                return {"ok": True, "result": {"backend": self.backend, "indexeddb_mb": 0,
                                               "memory_mb": self.status()["memory_mb"]}}
            if method == "push_stop":
                return {"ok": True, "result": self.push.stop(request["subscription"])}
            if method == "push_drain":
                scope = request.get("scope") or self.scope
                if scope != self.scope:
                    return {"ok": False, "error": "messenger_account_changed"}
                return {"ok": True, "result": self.push.drain(request, scope)}
            scope = request.get("scope")
            if scope is not None and scope != self.scope:
                return {"ok": False, "error": "messenger_account_changed"}
            cached_methods = {
                "chats", "chat_previews", "messages", "message", "sender_profiles",
                "threads", "thread_previews", "thread_heads", "contact_requests", "emojis",
            }
            cache_key = None
            if method in cached_methods:
                try:
                    cache_key = (method, json.dumps(request, sort_keys=True, ensure_ascii=False))
                except (TypeError, ValueError):
                    cache_key = None
                if cache_key is not None:
                    cached = self._read_cache.get(cache_key)
                    if cached is not None:
                        return {"ok": True, "result": cached}
            if method == "account":
                result = self.source.account()
            elif method in ("send", "reply", "react", "mark_read", "mark_unread"):
                if method == "send":
                    result = self.source.send(request)
                elif method == "reply":
                    result = self.source.reply(request)
                elif method == "react":
                    result = self.source.react(request)
                else:
                    if method == "mark_unread":
                        raise ValueError("local_mark_unread_unsupported")
                    result = self.source.mark_read(request)
                self._read_cache.clear()
            elif method == "send_receipt":
                result = self.source.send_receipt(request)
            elif method == "chats":
                result = self.source.chats(request)
            elif method == "chat_previews":
                result = self.source.chat_previews(request)
            elif method == "messages":
                result = self.source.messages(request)
            elif method == "message":
                result = self.source.message(request)
            elif method == "contact_search":
                result = self.source.contact_search(request)
            elif method == "sender_profiles":
                result = self.source.sender_profiles(request)
            elif method == "threads":
                result = self.source.threads(request)
            elif method == "archive_discussion_histories":
                result = {"pages": [self.source.messages({"chat": request["chat"], "thread": thread,
                                                         "limit": request["limit"]})
                                    for thread in request["ids"]]}
            elif method == "thread_previews":
                result = self.source.thread_previews(request)
            elif method == "thread_heads":
                result = self.source.thread_heads(request)
            elif method == "contact_requests":
                result = self.source.contact_requests(request)
            elif method == "emoji_image":
                result = self.source.media.emoji_image(request["image_key"])
            elif method == "forward":
                result = self.source.forward(request)
            elif method == "image_preview":
                result = self.source.image_preview(request)
            elif method == "emojis":
                result = self.source.emojis(request)
            else:
                raise ValueError("local_source_unsupported")
            if cache_key is not None:
                ttl = 30.0 if method == "sender_profiles" else 2.0
                self._read_cache.put(cache_key, result, ttl)
            return {"ok": True, "result": result}
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        except (OSError, sqlite3.Error) as error:
            return {"ok": False, "error": f"local_read_failed: {error}"}
        except Exception as error:  # noqa: BLE001 - service should not crash
            return {"ok": False, "error": f"local_source_failed: {type(error).__name__}: {error}"}
