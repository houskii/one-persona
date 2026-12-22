"""Shared thread-safe WAL mirror bridge for im-shadow plugins (Lark + WeChat)."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from one_persona.core.config import discover_imshadow_root
from one_persona.core.models import HealthStatus


def _ensure_imshadow_on_path(root: Path) -> None:
    for sub in (root / "lark", root / "wechat", root):
        text = str(sub)
        if text not in sys.path:
            sys.path.insert(0, text)


def _to_ms(ts: Any) -> int:
    try:
        val = float(ts or 0)
    except (TypeError, ValueError):
        return 0
    if val <= 0:
        return 0
    return int(val) if val > 10**11 else int(val * 1000)


class ImShadowBridge:
    """Manages one im-shadow product (lark or wechat) with serialized WAL refresh/read locking."""

    def __init__(
        self,
        product: str,
        *,
        imshadow_root: Optional[Path] = None,
        imshadow_home: Optional[Path] = None,
        on_events: Optional[Callable[[List[Dict[str, Any]]], None]] = None,
        poll_interval: float = 2.0,
    ) -> None:
        self.product = product
        self.root = imshadow_root or discover_imshadow_root()
        self.home = (imshadow_home or Path(os.environ.get("IMSHADOW_HOME", "~/.im-shadow"))).expanduser()
        self._on_events = on_events
        self._poll_interval = max(0.5, float(poll_interval))
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._watcher: Any = None
        self._watch_error: Optional[str] = None
        self._account: str = ""
        self._account_note: str = ""
        self._my_user_id: Optional[str] = None
        self._last_sync_ms: Optional[int] = None
        self._last_event_ms: Optional[int] = None
        self._modules_loaded = False
        self._lark_store: Any = None
        self._wechat_store: Any = None
        self._LarkWatcher: Any = None
        self._WeChatWatcher: Any = None
        self._ActionContext: Any = None

    def _load_modules(self) -> bool:
        if self._modules_loaded:
            return True
        if self.root is None or not (self.root / "im_shadow").is_dir():
            self._watch_error = "未检测到 im-shadow 仓库，请设置 IMSHADOW_ROOT 或安装可选依赖。"
            return False
        _ensure_imshadow_on_path(self.root)
        try:
            import lark_shadow.store as lark_store  # type: ignore
            import wechat_shadow.store as wechat_store  # type: ignore
            from lark_shadow.actions import ActionContext  # type: ignore
            from im_shadow.watch import LarkMessageWatcher, WeChatMessageWatcher  # type: ignore
        except Exception as exc:
            self._watch_error = f"导入 im-shadow 失败：{exc}"
            return False
        self._lark_store = lark_store
        self._wechat_store = wechat_store
        self._LarkWatcher = LarkMessageWatcher
        self._WeChatWatcher = WeChatMessageWatcher
        self._ActionContext = ActionContext
        self._modules_loaded = True
        return True

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run_loop,
            name=f"one-persona-imshadow-{self.product}",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            w = self._watcher
            self._watcher = None
        if w is not None:
            try:
                w.close()
            except Exception:
                pass

    def _open_watcher(self) -> Any:
        if not self._load_modules():
            raise RuntimeError(self._watch_error or "im_shadow_unavailable")
        keys = self.home / self.product / "keys.json"
        if not keys.is_file():
            raise FileNotFoundError(f"keys_missing: {keys}")
        if self.product == "lark":
            w = self._LarkWatcher(keys_path=str(keys))
            self._account = w.source.name
            self._account_note = ""
            self._detect_lark_owner()
            return w
        try:
            w = self._WeChatWatcher(keys_path=str(keys))
            self._account = w.source.name
            self._account_note = ""
            return w
        except ValueError as exc:
            from im_shadow.watch import WECHAT_SESSION_REL, _verify_file, _wechat_candidates  # type: ignore
            import wechat_shadow.crypto as wc  # type: ignore

            key_map = wc.load_db_keys(keys)
            session_key = key_map.get(WECHAT_SESSION_REL)
            candidates = _wechat_candidates(None)
            newest_name = candidates[0].name if candidates else ""
            if session_key:
                for cand in candidates[1:]:
                    if _verify_file(cand / WECHAT_SESSION_REL, session_key, wc.verify_page1):
                        w = self._WeChatWatcher(source=str(cand), keys_path=str(keys))
                        self._account = w.source.name
                        self._account_note = (
                            f"当前挂载已授权账号 {cand.name}；检测到更新账号 {newest_name} 尚未提取密钥，"
                            f"切换请执行：one-persona auth wechat --force"
                        )
                        return w
            raise exc

    def _detect_lark_owner(self) -> None:
        cookies_path = self.home / "lark" / "web-cookies.json"
        if cookies_path.is_file():
            try:
                raw = json.loads(cookies_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and raw.get("user_id"):
                    self._my_user_id = str(raw["user_id"])
                    return
            except Exception:
                pass

    def _cleanup_sidecars(self, watcher: Any) -> None:
        for mirror in getattr(watcher, "mirrors", ()):
            try:
                mirror._delete_sidecars()
            except Exception:
                pass

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            events: List[Dict[str, Any]] = []
            try:
                with self._lock:
                    if self._watcher is None:
                        self._watcher = self._open_watcher()
                        self._watch_error = None
                        self._last_sync_ms = int(time.time() * 1000)
                    events = self._watcher.poll() or []
                    self._cleanup_sidecars(self._watcher)
                    now_ms = int(time.time() * 1000)
                    self._last_sync_ms = now_ms
                    if events:
                        self._last_event_ms = now_ms
                if events and self._on_events is not None:
                    try:
                        self._on_events(events)
                    except Exception:
                        pass
            except Exception as exc:
                with self._lock:
                    self._watch_error = str(exc)
                    if self._watcher is not None:
                        try:
                            self._watcher.close()
                        except Exception:
                            pass
                        self._watcher = None
                self._stop.wait(10.0)
                continue
            self._stop.wait(self._poll_interval)

    def _ensure_ready_dir_locked(self) -> Optional[Path]:
        if self._watcher is not None:
            return Path(self._watcher.temp_dir)
        # Try synchronous lazy init once when queried before background thread opens.
        if self._watch_error is None:
            try:
                self._watcher = self._open_watcher()
                self._last_sync_ms = int(time.time() * 1000)
                return Path(self._watcher.temp_dir)
            except Exception as exc:
                self._watch_error = str(exc)
        fallback = self.home / self.product / "decrypted"
        return fallback if fallback.is_dir() else None

    def _run_read(self, fn: Callable[[Path], Any]) -> Any:
        if not self._load_modules():
            return []
        for attempt in range(2):
            with self._lock:
                directory = self._ensure_ready_dir_locked()
                if directory is None:
                    return []
                try:
                    return fn(directory)
                except sqlite3.DatabaseError:
                    if attempt == 0 and self._watcher is not None:
                        try:
                            self._watcher.close()
                        except Exception:
                            pass
                        self._watcher = None
                        try:
                            self._watcher = self._open_watcher()
                            self._watch_error = None
                        except Exception as exc:
                            self._watch_error = str(exc)
                            raise
                        continue
                    raise
        return []

    def health(self) -> HealthStatus:
        if self.root is None:
            return HealthStatus(
                state="unavailable",
                error="未安装或未找到 im-shadow",
                guide=["请安装 im-shadow 或设置环境变量 IMSHADOW_ROOT"],
            )
        keys = self.home / self.product / "keys.json"
        if not keys.is_file():
            return HealthStatus(
                state="not_configured",
                error=f"尚未提取 {self.product} 本地密钥",
                guide=[f"运行一键授权：one-persona auth {self.product}"],
            )
        with self._lock:
            has_watcher = self._watcher is not None
            err = self._watch_error
            account = self._account
            note = self._account_note
            last_sync = self._last_sync_ms
            last_event = self._last_event_ms
        if not has_watcher:
            fallback = self.home / self.product / "decrypted"
            if fallback.is_dir():
                return HealthStatus(
                    state="degraded",
                    account=account or self.product,
                    via="im-shadow 静态解密缓存",
                    error=err,
                    guide=[f"实时 WAL 镜像重连中：{err}"] if err else [],
                    last_sync_ms=last_sync,
                    last_event_ms=last_event,
                )
            return HealthStatus(
                state="error" if err else "starting",
                error=err,
                guide=[f"如密钥过期，请运行：one-persona auth {self.product} --force"],
            )
        return HealthStatus(
            state="ok",
            account=account or self.product,
            via="im-shadow 本地 WAL 镜像",
            guide=[note] if note else [],
            last_sync_ms=last_sync,
            last_event_ms=last_event,
        )

    # --- Unified read primitives ---

    def list_chats(self, *, query: str = "", limit: int = 50, offset: int = 0) -> List[Dict[str, Any]]:
        q = query.strip().lower()
        fetch_n = min(300, max((limit + offset) * 3, 100)) if q else min(300, max(limit + offset, 1))

        def _query(directory: Path) -> List[Dict[str, Any]]:
            if self.product == "lark":
                res = self._lark_store.list_chats(directory, limit=fetch_n, offset=0)
                out: List[Dict[str, Any]] = []
                for row in res.get("data") or []:
                    cid = str(row.get("id") or "")
                    if not cid:
                        continue
                    name = str(row.get("name") or row.get("name_raw") or cid)
                    if q and q not in name.lower() and q not in cid.lower():
                        continue
                    ctype = int(row.get("type") or 0)
                    out.append({
                        "id": cid,
                        "name": name,
                        "kind": "dm" if ctype == 1 else "group",
                        "updated_at_ms": _to_ms(row.get("update_time")),
                        "unread": 0,
                        "summary": "",
                    })
                return out[offset : offset + limit]

            res = self._wechat_store.load_sessions(directory, limit=fetch_n, offset=0)
            out = []
            for row in res.get("data") or []:
                cid = str(row.get("username") or "")
                if not cid:
                    continue
                name = str(row.get("display") or row.get("remark") or row.get("nick_name") or cid)
                if q and q not in name.lower() and q not in cid.lower():
                    continue
                out.append({
                    "id": cid,
                    "name": name,
                    "kind": "group" if cid.endswith("@chatroom") else "dm",
                    "updated_at_ms": _to_ms(row.get("last_timestamp") or row.get("sort_timestamp")),
                    "unread": int(row.get("unread_count") or 0),
                    "summary": str(row.get("summary") or ""),
                })
            return out[offset : offset + limit]

        return self._run_read(_query)

    def list_messages(self, chat_id: str, *, limit: int = 50, offset: int = 0) -> List[Dict[str, Any]]:
        def _query(directory: Path) -> List[Dict[str, Any]]:
            if self.product == "lark":
                res = self._lark_store.list_messages(directory, chat_id, limit=limit, offset=offset)
                rows: List[Dict[str, Any]] = []
                for row in res.get("data") or []:
                    mid = str(row.get("id") or "")
                    sender_id = str(row.get("from_id") or "")
                    sender_name = str(row.get("sender_name") or row.get("sender_en_name") or sender_id or "未知")
                    rows.append({
                        "id": mid,
                        "sender_id": sender_id,
                        "sender_name": sender_name,
                        "is_mine": bool(self._my_user_id and sender_id == self._my_user_id),
                        "timestamp_ms": _to_ms(row.get("create_time")),
                        "text": str(row.get("text") or "").strip() or "[非文本消息]",
                        "reply_to": str(row.get("parent_id") or "") or None,
                    })
                rows.sort(key=lambda m: (m["timestamp_ms"], m["id"]))
                return rows

            res = self._wechat_store.list_messages(directory, chat_id, limit=limit, offset=offset, order="desc")
            rows = []
            for row in res.get("data") or []:
                mid = str(row.get("server_id") or row.get("local_id") or "")
                sender_id = str(row.get("sender_username") or row.get("real_sender_id") or "")
                sender_name = str(row.get("sender_display") or sender_id or "未知")
                content = row.get("content")
                text = str(content or "").strip() if content is not None else ""
                rows.append({
                    "id": mid,
                    "sender_id": sender_id,
                    "sender_name": sender_name,
                    "is_mine": bool(self._account and sender_id and self._account.startswith(sender_id)),
                    "timestamp_ms": _to_ms(row.get("timestamp")),
                    "text": text or "[非文本消息]",
                    "reply_to": None,
                })
            rows.sort(key=lambda m: (m["timestamp_ms"], m["id"]))
            return rows

        return self._run_read(_query)

    def list_contacts(self, *, query: str = "", limit: int = 50) -> List[Dict[str, Any]]:
        q = query.strip().lower()
        fetch_n = 250 if q else min(250, max(limit, 1))

        def _query(directory: Path) -> List[Dict[str, Any]]:
            if self.product == "lark":
                res = self._lark_store.list_contacts(directory, limit=fetch_n, offset=0)
            else:
                res = self._wechat_store.list_contacts(directory, limit=fetch_n, offset=0)
            out: List[Dict[str, Any]] = []
            for row in res.get("data") or []:
                blob = " ".join(str(v or "") for v in row.values()).lower()
                if q and q not in blob:
                    continue
                out.append(row)
                if len(out) >= limit:
                    break
            return out

        return self._run_read(_query)

    # --- Lark optional write actions ---

    def lark_send(self, chat_id: str, text: str, *, reply_to: str = "", request_id: Optional[str] = None) -> Dict[str, Any]:
        if self.product != "lark":
            raise RuntimeError("wechat_readonly")
        if not self._load_modules():
            raise RuntimeError(self._watch_error or "im_shadow_unavailable")
        cookies = self.home / "lark" / "web-cookies.json"
        if not cookies.is_file():
            raise RuntimeError("未找到飞书 Web Cookie（~/.im-shadow/lark/web-cookies.json）")
        ctx = self._ActionContext.from_cookie_file(str(cookies))
        if reply_to:
            return ctx.reply(chat_id, reply_to, text, request_id=request_id)
        return ctx.send(chat_id, text, request_id=request_id)

    def lark_react(self, message_id: str, emoji_type: str, *, remove: bool = False) -> Dict[str, Any]:
        if self.product != "lark":
            raise RuntimeError("wechat_readonly")
        if not self._load_modules():
            raise RuntimeError(self._watch_error or "im_shadow_unavailable")
        cookies = self.home / "lark" / "web-cookies.json"
        if not cookies.is_file():
            raise RuntimeError("未找到飞书 Web Cookie（~/.im-shadow/lark/web-cookies.json）")
        ctx = self._ActionContext.from_cookie_file(str(cookies))
        return ctx.react(message_id, emoji_type, remove=remove)
