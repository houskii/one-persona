#!/usr/bin/env python3
"""Local service and CLI for the logged-in web messenger."""

import argparse
import base64
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, CancelledError, ThreadPoolExecutor, wait
from contextlib import ExitStack, closing
import gzip
from hashlib import sha256
from io import BytesIO
from itertools import chain, islice
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import socketserver
import sqlite3
import stat
import subprocess
import sys
from threading import Event, Lock, current_thread, main_thread
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4
from weakref import WeakValueDictionary
import zlib

from one_persona.context_gateway.rpc import (
    GATEWAY_METHODS,
    build_default_gateway,
    dispatch_gateway,
    validate_gateway_request,
)
from one_persona.storage.account_watch import (
    FEED_PAGE_LIMIT, THREAD_HEAD_BATCH_SIZE, feed_catalogue_pages, feed_snapshot, inspect_watch_state, lock_state, read_thread_previews,
    recover_unverified_history, watch_account,
)
from one_persona.plugins.im_shadow_lark.attachments import download_attachment
from one_persona.plugins.lark_web.browser_worker import DEFAULT_PROFILE, WORKER, PushLog, WorkerMessenger, worker_python
import one_persona.orchestration.agents.commands as commands
from one_persona.storage.history_archive import (
    fetch_timeline_page, initialize_account_history, is_topic_catalogue, open_archive_db, open_history_archive,
    reusable_page,
)
from one_persona.storage.history_watch import UnverifiedHistoryPosition, history_access_denied, legacy_checkpoint, open_private_db, watch_history


DEFAULT_URL = os.environ.get("ONE_PERSONA_LARK_URL") or os.environ.get("PERSONA_LARK_URL") or "https://www.feishu.cn/next/messenger/"
ONE_PERSONA_HOME = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser()
DEFAULT_SOCKET = ONE_PERSONA_HOME / "service.sock"
MAX_REQUEST_BYTES = 32768
MAX_LIMIT = 50
CHAT_MESSAGE_LIMIT = 400
MESSAGE_BATCH_PAGES = 10
MAX_MESSAGE_BATCH_PAGES = 40
MAX_ARCHIVE_JOBS = 4
ARCHIVE_HISTORY_BATCH_SIZE = 25
ARCHIVE_HISTORY_METHODS = ("archive_empty_histories", "archive_first_histories")
ARCHIVE_DISCUSSION_BATCH_SIZE = 12
ATTACHMENT_METHODS = {"attachments", "attachment_open", "attachment_read", "attachment_close"}
SERVICE_METHODS = ("service_status", "worker_pause", "worker_resume", "storage_reset")
# Diagnostics the Playwright worker answers itself, without the messenger bridge.
WORKER_METHODS = ("browser_metrics", "browser_trim", "browser_storage")
READ_STATE_METHODS = ("mark_read", "mark_unread", "react")
NOTICE_METHODS = ("contact_requests",)
EMOJI_METHODS = ("emojis", "emoji_image")
FEED_SOURCES = ("inbox", "done", "expired", "p2p", "groups", "muted")
BACKGROUND_READ_METHODS = {
    "chats", "chat_previews", "threads", "thread_heads", "thread_previews", "messages", "send_receipt",
    "sender_profiles", "contact_search", "archive_discussion_histories", "contact_requests", *ARCHIVE_HISTORY_METHODS,
}
BROWSER_TIMEOUT = 20
LARGE_HISTORY_TIMEOUT = 35
MAX_DECOMPRESSED_RESULT = 8 * 1024 * 1024
ARCHIVE_SCOPE_RETRY_ERRORS = ("browser_error", "messenger_runtime_unavailable")
BROWSER_READ_INTERRUPTION_ERRORS = (
    "browser_call_timed_out", "browser_call_failed", "browser_job_unavailable", *ARCHIVE_SCOPE_RETRY_ERRORS,
)
SEND_OUTCOME_UNKNOWN = {
    "browser_call_failed", "browser_call_timed_out", "invalid_browser_response", "messenger_account_changed",
    "messenger_request_failed", "browser_error",
}


def encode(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode() + b"\n"


def web_id(value):
    return isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,23}", value) is not None


def forward_item_path(value):
    return (isinstance(value, str) and len(value) <= 128 and value.count(".") < 16
            and re.fullmatch(r"[1-9][0-9]*(?:\.[1-9][0-9]*)*", value) is not None)


def read_request(raw):
    if len(raw) > MAX_REQUEST_BYTES:
        raise ValueError("request_too_large")
    request = json.loads(raw)
    if not isinstance(request, dict) or request.get("method") not in (
        "account", "chats", "chat_previews", "threads", "thread_heads", "thread_previews", "messages", "message", "forward", "send", "reply", "image_preview",
        "push_drain", "push_stop", "sender_profiles", "contact_search", "archive_discussion_histories", *ARCHIVE_HISTORY_METHODS, *ATTACHMENT_METHODS,
        *SERVICE_METHODS, *WORKER_METHODS, *READ_STATE_METHODS, *NOTICE_METHODS, *EMOJI_METHODS, *GATEWAY_METHODS,
    ):
        raise ValueError("unknown_method")
    method = request["method"]
    if method in GATEWAY_METHODS:
        return validate_gateway_request(request)
    scope = request.get("scope")
    if scope is not None and (
        method in ("send", "reply") or not isinstance(scope, str) or not 1 <= len(scope) <= 300
    ):
        raise ValueError("invalid_account_scope")
    payload = {"method": method}
    if scope is not None:
        payload["scope"] = scope
    thread = request.get("thread")
    if thread is not None:
        if method not in ("messages", "reply") or not web_id(thread):
            raise ValueError("expected_numeric_web_thread_id")
        payload["thread"] = thread
    if method == "account" or method in SERVICE_METHODS or method in WORKER_METHODS or method == "emojis":
        return payload
    if method == "emoji_image":
        image = request.get("image_key")
        if not isinstance(image, str) or re.fullmatch(r"[\w.-]{1,120}", image, re.ASCII) is None:
            raise ValueError("invalid_emoji_image_key")
        return {**payload, "image_key": image}
    if method in NOTICE_METHODS:
        limit = request.get("limit", 20)
        if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
            raise ValueError("limit_out_of_range")
        if scope is None:
            raise ValueError("invalid_account_scope")
        return {**payload, "limit": limit}
    if method in READ_STATE_METHODS:
        chat = request.get("chat")
        if not web_id(chat):
            raise ValueError("expected_numeric_web_chat_id")
        if scope is None:
            raise ValueError("invalid_account_scope")
        payload["chat"] = chat
        message, seen = request.get("message"), request.get("messages", [])
        if method == "react":
            kind = request.get("type")
            if not web_id(message):
                raise ValueError("expected_numeric_web_message_id")
            if not isinstance(kind, str) or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_]{0,63}", kind) is None:
                raise ValueError("invalid_reaction_type")
            return {**payload, "message": message, "type": kind, "remove": request.get("remove") is True,
                    "dry_run": request.get("dry_run") is True}
        if method == "mark_read" and message is not None:
            if not web_id(message) or not isinstance(seen, list) or len(seen) > MAX_LIMIT or not all(map(web_id, seen)):
                raise ValueError("invalid_read_messages")
            return {**payload, "message": message, "messages": list(dict.fromkeys(seen))}
        return payload
    if method == "contact_search":
        if scope is None:
            raise ValueError("invalid_account_scope")
        if "ids" in request:
            ids = request["ids"]
            if ("q" in request or not isinstance(ids, list) or not 1 <= len(ids) <= MAX_LIMIT
                    or not all(map(web_id, ids))):
                raise ValueError("invalid_contact_ids")
            return {**payload, "ids": list(dict.fromkeys(ids))}
        q = request.get("q")
        if not isinstance(q, str) or not q.strip() or len(q) > 100 or "\0" in q:
            raise ValueError("invalid_contact_search")
        return {**payload, "q": q.strip()}
    if method == "sender_profiles":
        chat, ids = request.get("chat"), request.get("ids")
        if not web_id(chat) or not isinstance(ids, list) or not 1 <= len(ids) <= MAX_LIMIT or not all(map(web_id, ids)):
            raise ValueError("invalid_sender_profile_request")
        if scope is None:
            raise ValueError("invalid_account_scope")
        return {**payload, "chat": chat, "ids": list(dict.fromkeys(ids))}
    if method in ("forward", "attachments", "attachment_open", "image_preview"):
        chat, message = request.get("chat"), request.get("message")
        if not web_id(chat):
            raise ValueError("expected_numeric_web_chat_id")
        if not web_id(message):
            raise ValueError("expected_numeric_web_message_id")
        payload.update(chat=chat, message=message)
        item = request.get("item")
        if item is not None:
            if not forward_item_path(item):
                raise ValueError("invalid_forward_item_path")
            payload["item"] = item
        if method == "image_preview":
            if scope is None:
                raise ValueError("invalid_account_scope")
            payload["ocr"] = request.get("ocr") is True
        if method in ("attachment_open", "image_preview"):
            index = request.get("index", 1)
            if type(index) is not int or not 1 <= index <= 2**53 - 1:
                raise ValueError("invalid_attachment_index")
            payload["index"] = index
        return payload
    if method in ("attachment_read", "attachment_close"):
        transfer = request.get("transfer")
        if not isinstance(transfer, str) or re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", transfer) is None:
            raise ValueError("invalid_attachment_transfer")
        payload["transfer"] = transfer
        if method == "attachment_read":
            offset = request.get("offset")
            if type(offset) is not int or not 0 <= offset <= 2**53 - 1:
                raise ValueError("invalid_attachment_offset")
            payload["offset"] = offset
        return payload
    if method in ("chat_previews", "thread_heads", "archive_discussion_histories", *ARCHIVE_HISTORY_METHODS):
        ids = request.get("ids")
        if method in ARCHIVE_HISTORY_METHODS:
            limit = ARCHIVE_HISTORY_BATCH_SIZE
        elif method == "archive_discussion_histories":
            limit = ARCHIVE_DISCUSSION_BATCH_SIZE
        else:
            limit = THREAD_HEAD_BATCH_SIZE if method == "thread_heads" else MAX_LIMIT
        if not isinstance(ids, list) or not 1 <= len(ids) <= limit or not all(map(web_id, ids)):
            raise ValueError("invalid_preview_chat_ids")
        if method in ARCHIVE_HISTORY_METHODS:
            jobs = request.get("jobs", 1)
            if type(jobs) is not int or not 1 <= jobs <= MAX_ARCHIVE_JOBS:
                raise ValueError("archive_jobs_out_of_range")
            payload["jobs"] = jobs
        if method in ("archive_first_histories", "archive_discussion_histories"):
            page_limit = request.get("limit", MAX_LIMIT)
            if type(page_limit) is not int or not 1 <= page_limit <= MAX_LIMIT:
                raise ValueError("limit_out_of_range")
            payload["limit"] = page_limit
        if method == "archive_discussion_histories":
            chat = request.get("chat")
            if not web_id(chat):
                raise ValueError("expected_numeric_web_chat_id")
            payload["chat"] = chat
        if method == "chat_previews" and request.get("include_history_head") is True:
            payload["include_history_head"] = True
        return {**payload, "ids": ids}
    if method == "thread_previews":
        threads = request.get("threads")
        if not isinstance(threads, list) or not 1 <= len(threads) <= MAX_LIMIT or not all(
            isinstance(pair, dict) and set(pair) == {"chat", "thread"} and all(map(web_id, pair.values()))
            for pair in threads
        ):
            raise ValueError("invalid_preview_thread_ids")
        return {**payload, "threads": threads}
    if method in ("push_drain", "push_stop"):
        subscription = request.get("subscription")
        idle_ms = request.get("idle_ms", 30_000)
        if not isinstance(subscription, str) or re.fullmatch(r"[0-9a-f]{32}", subscription) is None:
            raise ValueError("invalid_push_subscription")
        if type(idle_ms) is not int or not 30_000 <= idle_ms <= 2_147_483_647:
            raise ValueError("invalid_push_idle_time")
        chat = request.get("chat")
        if chat is not None:
            if method != "push_drain" or not web_id(chat):
                raise ValueError("expected_numeric_web_chat_id")
            payload["chat"] = chat
        if method == "push_drain" and request.get("retain_batch") is True:
            payload["retain_batch"] = True
            acknowledged = request.get("acknowledged_batch")
            if acknowledged is not None:
                if not isinstance(acknowledged, str) or re.fullmatch(r"[0-9a-f]{32}", acknowledged) is None:
                    raise ValueError("invalid_push_batch")
                payload["acknowledged_batch"] = acknowledged
        return {**payload, "subscription": subscription, "idle_ms": idle_ms}
    if method in ("send", "reply"):
        chat, target, text, cid = (request.get(key) for key in ("chat", "to", "text", "request_id"))
        if not web_id(chat):
            raise ValueError("expected_numeric_web_chat_id")
        if method == "reply" and not web_id(target):
            raise ValueError("expected_numeric_web_message_id")
        if not isinstance(text, str) or not text.strip() or len(text.encode()) > 4000:
            raise ValueError("expected_nonempty_text_under_4000_bytes")
        if not isinstance(cid, str) or re.fullmatch(r"[A-Za-z0-9_-]{1,60}", cid) is None:
            raise ValueError("invalid_request_id")
        expected_scope = request.get("expected_scope")
        if expected_scope is not None:
            if not isinstance(expected_scope, str) or not 1 <= len(expected_scope) <= 300:
                raise ValueError("invalid_account_scope")
            payload["expected_scope"] = expected_scope
        fmt = request.get("format")
        if fmt is not None:
            if fmt not in ("text", "markdown"):
                raise ValueError("invalid_message_format")
            if fmt != "text":
                payload["format"] = fmt
        reply_in_thread = request.get("reply_in_thread")
        if reply_in_thread is not None:
            if method != "reply" or type(reply_in_thread) is not bool:
                raise ValueError("invalid_reply_in_thread")
            if reply_in_thread:
                payload["reply_in_thread"] = True
        return {
            **payload, "chat": chat, "to": target if method == "reply" else None,
            "text": text, "request_id": cid, "dry_run": request.get("dry_run") is True,
        }
    if method == "message":
        chat, message_id = request.get("chat"), request.get("id")
        if not web_id(chat):
            raise ValueError("expected_numeric_web_chat_id")
        if not web_id(message_id):
            raise ValueError("expected_numeric_web_message_id")
        return {**payload, "chat": chat, "id": message_id}
    limit = request.get("limit", 20)
    max_limit = CHAT_MESSAGE_LIMIT if method == "messages" and thread is None else MAX_LIMIT
    if method == "chats":
        max_limit = FEED_PAGE_LIMIT
    if type(limit) is not int or not 1 <= limit <= max_limit:
        raise ValueError("limit_out_of_range")
    payload["limit"] = limit
    if method == "chats":
        feed, box = request.get("feed"), request.get("box")
        thread_chat = request.get("thread_chat")
        if feed is not None and feed not in FEED_SOURCES:
            raise ValueError("invalid_feed_source")
        if box is not None and (not web_id(box) or feed not in (None, "inbox")):
            raise ValueError("invalid_feed_box")
        if feed is not None:
            payload["feed"] = feed
        if box is not None:
            payload["box"] = box
        if thread_chat is not None:
            if not web_id(thread_chat):
                raise ValueError("expected_numeric_web_chat_id")
            payload["thread_chat"] = thread_chat
        cursor = request.get("cursor")
        if cursor is not None and (
            not isinstance(cursor, dict)
            or set(cursor) != {"id", "rankTime"}
            or not all(isinstance(value, str) and 0 < len(value) <= 100 for value in cursor.values())
        ):
            raise ValueError("invalid_feed_cursor")
        pages = request.get("pages", 1)
        if type(pages) is not int or not 1 <= pages <= 10:
            raise ValueError("feed_page_batch_out_of_range")
        return {
            **payload, "cursor": cursor, "unread": request.get("unread") is True, "pages": pages,
            "include_threads": thread_chat is not None or request.get("include_threads") is True,
        }

    chat = request.get("chat")
    before = request.get("before")
    if not web_id(chat):
        raise ValueError("expected_numeric_web_chat_id")
    minimum = 0 if thread is not None else 1
    if before is not None and (type(before) is not int or not minimum <= before <= 2**53 - 1):
        raise ValueError("invalid_history_position")
    if method == "threads":
        if request.get("by_position") is True:
            payload["by_position"] = True
        positions = request.get("positions")
        if positions is not None:
            if (not payload.get("by_position") or before is not None or not isinstance(positions, list)
                    or not 1 <= len(positions) <= MAX_LIMIT
                    or any(type(pos) is not int or not 0 <= pos < 2**53 - 1 for pos in positions)
                    or len(set(positions)) != len(positions)):
                raise ValueError("invalid_thread_positions")
            payload["positions"] = positions
        pages = request.get("pages", 1)
        if type(pages) is not int or not 1 <= pages <= 5:
            raise ValueError("thread_page_batch_out_of_range")
        if pages > 1:
            payload["pages"] = pages
    if method == "messages":
        pages = request.get("pages", 1)
        if type(pages) is not int or not 1 <= pages <= MAX_MESSAGE_BATCH_PAGES:
            raise ValueError("message_page_batch_out_of_range")
        if pages > 1:
            payload["pages"] = pages
        if request.get("unread") is True:
            payload["unread"] = True
            if thread is not None and request.get("unread_replies_only") is True:
                payload["unread_replies_only"] = True
        if (thread is not None and before is None and limit == 1 and pages == 1 and not payload.get("unread")
                and request.get("include_thread_head_on_error") is True):
            payload["include_thread_head_on_error"] = True
        if thread is None:
            for flag in ("group_history", "include_threads"):
                if request.get(flag) is True:
                    payload[flag] = True
    return {**payload, "chat": chat, "before": before}


def browser_timeout(request):
    if request.get("method") in ("send", "reply", "react"):
        return BROWSER_TIMEOUT + 5  # allow a full readback window after the gateway call
    pages = request.get("pages")
    if request.get("method") == "messages" and type(pages) is int and pages > MESSAGE_BATCH_PAGES:
        return LARGE_HISTORY_TIMEOUT
    return BROWSER_TIMEOUT


def decode_browser_result(raw):
    result = json.loads(raw)
    if not isinstance(result, dict) or "gzip_json" not in result:
        return result
    compressed = result["gzip_json"]
    if result.get("ok") is not True or not isinstance(compressed, str) or len(compressed) > 2 * MAX_DECOMPRESSED_RESULT:
        raise ValueError("invalid_browser_response")
    with gzip.GzipFile(fileobj=BytesIO(base64.b64decode(compressed, validate=True))) as stream:
        decoded = stream.read(MAX_DECOMPRESSED_RESULT + 1)
    if len(decoded) > MAX_DECOMPRESSED_RESULT:
        raise ValueError("invalid_browser_response")
    return json.loads(decoded)


class BrowserMessenger:
    def __init__(self, page, url):
        origin = urlsplit(url)
        if origin.scheme != "https" or not origin.hostname or origin.username or origin.password:
            raise ValueError("expected_https_page_url")
        self.page = page
        self.url = url
        self.script = (Path(__file__).resolve().parent.parent / "plugins" / "lark_web" / "js" / "web_bridge.js").read_text()
        self.attachment_script = (Path(__file__).resolve().parent.parent / "plugins" / "lark_web" / "js" / "attachment_bridge.js").read_text()
        self.jobs_script = (Path(__file__).resolve().parent.parent / "plugins" / "lark_web" / "js" / "browser_jobs.js").read_text()

    def query(self, request):
        if request["method"] == "service_status":
            return {"ok": True, "result": {"backend": "orca", "page": self.page}}
        if request["method"] in SERVICE_METHODS or request["method"] in WORKER_METHODS:
            return {"ok": False, "error": "worker_unavailable"}
        arguments = json.dumps(request, ensure_ascii=True)
        if request["method"] in BACKGROUND_READ_METHODS:
            return self.background_read(arguments, browser_timeout(request))
        if request["method"] in ATTACHMENT_METHODS:
            arguments += f", ({self.attachment_script.strip()})"
        return self.evaluate(f"({self.script.strip()})({arguments})", BROWSER_TIMEOUT)

    def background_read(self, arguments, timeout):
        job = uuid4().hex
        identifier = json.dumps(job)
        start = f"({self.jobs_script.strip()})(({self.script.strip()}), {arguments}, {identifier})"
        status = (
            'globalThis[Symbol.for("persona.web.read_jobs")]'
            f"?.get({identifier})?.take() ?? "
            'JSON.stringify({ok:false,error:"browser_job_unavailable"})'
        )
        deadline = time.monotonic() + timeout
        result = self.evaluate(start, timeout)
        while "pending" in result:
            if result["pending"] != job:
                return {"ok": False, "error": "invalid_browser_response"}
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return {"ok": False, "error": "browser_call_timed_out"}
            time.sleep(min(0.25, remaining))
            result = self.evaluate(status, deadline - time.monotonic())
        return result

    def evaluate(self, expression, timeout):
        if timeout <= 0:
            return {"ok": False, "error": "browser_call_timed_out"}
        try:
            reply = subprocess.run(
                ["orca", "eval", "--environment", "local", "--page", self.page,
                 "--expect-url", self.url, "--expression", expression, "--json"],
                capture_output=True, text=True, timeout=timeout,
            )
            envelope = json.loads(reply.stdout)
        except subprocess.TimeoutExpired:
            return {"ok": False, "error": "browser_call_timed_out"}
        except FileNotFoundError:
            return {"ok": False, "error": "orca_unavailable"}
        except ValueError:
            return {"ok": False, "error": "invalid_orca_response"}
        if not isinstance(envelope, dict):
            return {"ok": False, "error": "invalid_orca_response"}
        if reply.returncode or envelope.get("ok") is not True:
            return {"ok": False, "error": envelope.get("error", {}).get("code", "browser_call_failed")}
        try:
            result = decode_browser_result(envelope["result"]["result"])
        except (KeyError, TypeError, ValueError, OSError, EOFError, zlib.error):
            return {"ok": False, "error": "invalid_browser_response"}
        if not isinstance(result, dict) or "ok" not in result:
            return {"ok": False, "error": "invalid_browser_response"}
        return result


class RequestHandler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(5)
        try:
            request = read_request(self.rfile.readline(MAX_REQUEST_BYTES + 1))
        except (ValueError, TimeoutError) as error:
            reason = "invalid_request" if isinstance(error, json.JSONDecodeError) else str(error)
            self.wfile.write(encode({"ok": False, "error": reason}))
            return
        query = self.server.messenger.query
        if request["method"] in GATEWAY_METHODS:
            response = dispatch_gateway(self.server.get_context_gateway(), request)
        elif request["method"] in ("send", "reply") and not request["dry_run"]:
            path = Path(self.server.server_address).with_name("sends.sqlite3")
            try:
                with self.server.submission_lock(request["request_id"]):
                    response = submit_once(path, request, query)
            except (OSError, sqlite3.Error):
                response = {"ok": False, "error": "send_journal_unavailable"}
        else:
            expected_scope = request.get("expected_scope")
            response = query({**request, "scope": expected_scope} if expected_scope is not None else request)
        try:
            self.wfile.write(encode(response))
        except (BrokenPipeError, ConnectionResetError):
            return


class MessengerServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    # Pinned watchers wake together. Leave room for the dashboard and media
    # requests even when all 50 watchers connect in the same scheduling slice.
    request_queue_size = 128

    def __init__(self, path, messenger, context_gateway=None):
        self.messenger = messenger
        self.send_lock = Lock()
        self.submissions = WeakValueDictionary()
        self._gateway_lock = Lock()
        self._context_gateway = context_gateway
        self._socket_dir = Path(path).parent
        super().__init__(str(path), RequestHandler)

    def get_context_gateway(self):
        with self._gateway_lock:
            if self._context_gateway is None:
                self._context_gateway = build_default_gateway(self._socket_dir, start_plugins=True)
            return self._context_gateway

    def server_close(self):
        try:
            if self._context_gateway is not None:
                self._context_gateway.stop()
        finally:
            super().server_close()

    def submission_lock(self, cid):
        # Duplicate requests share a lock. An unrelated request must not
        # queue behind another message's five-second readback.
        with self.send_lock:
            return self.submissions.setdefault(cid, Lock())


def submit_once(path, request, query):
    cid = request["request_id"]
    fields = [request[key] for key in ("method", "chat", "to", "text")]
    if request.get("thread") is not None:
        fields.append(request["thread"])
    if request.get("format") is not None:
        fields.append(("format", request["format"]))
    if request.get("reply_in_thread") is True:
        fields.append(("reply_in_thread", True))
    digest = sha256(encode(fields)).hexdigest()
    account = query({"method": "account"})
    if account.get("ok") is not True:
        return account
    identity = account.get("result")
    scope = identity.get("scope") if isinstance(identity, dict) else None
    if not isinstance(scope, str) or not scope:
        return {"ok": False, "error": "messenger_account_unavailable"}
    if request.get("expected_scope") not in (None, scope):
        return {"ok": False, "error": "messenger_account_changed"}

    with closing(open_private_db(path)) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""
                CREATE TABLE IF NOT EXISTS submissions (
                    request_id TEXT PRIMARY KEY,
                    payload_hash TEXT NOT NULL,
                    outcome TEXT,
                    scope TEXT
                )
            """)
            if "scope" not in {column[1] for column in db.execute("PRAGMA table_info(submissions)")}:
                db.execute("ALTER TABLE submissions ADD COLUMN scope TEXT")
            reserved = db.execute(
                "INSERT OR IGNORE INTO submissions (request_id, payload_hash, scope) VALUES (?, ?, ?)",
                (cid, digest, scope),
            ).rowcount

        stored_digest, outcome, owner = db.execute(
            "SELECT payload_hash, outcome, scope FROM submissions WHERE request_id = ?", (cid,),
        ).fetchone()
        if owner is not None and owner != scope:
            return {"ok": False, "error": "messenger_account_changed"}
        if stored_digest != digest:
            return {"ok": False, "error": "request_id_already_used"}

        pending = {"ok": True, "result": {"status": "unconfirmed", "request_id": cid}}
        if reserved:
            response = query({**request, "scope": scope})
            if response.get("error") in SEND_OUTCOME_UNKNOWN:
                response = pending
        else:
            previous = json.loads(outcome) if outcome is not None else pending
            result = previous.get("result", {})
            if previous.get("error"):
                if previous["error"] not in SEND_OUTCOME_UNKNOWN:
                    return previous
                previous = pending
            elif owner is not None and result.get("status") == "read_back_verified":
                return previous

            receipt_request = {**request, "method": "send_receipt", "scope": scope, "limit": MAX_LIMIT}
            for field in ("message_id", "root_id"):
                if web_id(result.get(field)):
                    receipt_request[field] = result[field]
            if request.get("thread") is None and web_id(result.get("thread_id")):
                receipt_request["thread"] = result["thread_id"]
            receipt = query(receipt_request)
            if receipt.get("error") in {"messenger_account_changed", "messenger_account_unavailable"}:
                return receipt
            if receipt.get("ok") is not True or receipt.get("result", {}).get("status") != "read_back_verified":
                return previous if owner == scope else pending
            verified = {**result, **receipt["result"]}
            verified.pop("reason", None)
            response = {"ok": True, "result": verified}

        try:
            with db:
                updated = db.execute(
                    "UPDATE submissions SET outcome = ?, scope = ? WHERE request_id = ? AND outcome IS ? AND scope IS ?",
                    (json.dumps(response), scope, cid, outcome, owner),
                )
                if not updated.rowcount:
                    saved_outcome, saved_scope = db.execute(
                        "SELECT outcome, scope FROM submissions WHERE request_id = ?", (cid,),
                    ).fetchone()
                    if saved_scope != scope:
                        return {"ok": False, "error": "messenger_account_changed"}
                    if saved_outcome is not None:
                        return json.loads(saved_outcome)
        except sqlite3.Error:
            # The upstream result remains useful. The reservation still prevents a second send.
            pass
        return response


def remove_stale_socket(path):
    """Remove a socket file left by a service that stopped without cleanup."""
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(mode):
        raise ValueError("service_socket_path_occupied")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
        probe.settimeout(2)
        try:
            probe.connect(str(path))
        except (ConnectionRefusedError, FileNotFoundError):
            path.unlink(missing_ok=True)
            return
    raise ValueError("service_already_running")


def serve(path, messenger):
    # SIGTERM normally skips finally blocks. Unwind through the same cleanup as Ctrl+C.
    with ExitStack() as cleanup:
        if current_thread() is main_thread():
            previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
            cleanup.callback(signal.signal, signal.SIGTERM, previous)
        if hasattr(messenger, "close"):
            cleanup.callback(messenger.close)
        _serve_socket(path, messenger)


def _serve_socket(path, messenger):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    remove_stale_socket(path)
    previous_umask = os.umask(0o077)
    try:
        server = MessengerServer(path, messenger)
    finally:
        os.umask(previous_umask)
    with server:
        socket_stat = path.lstat()
        try:
            path.chmod(0o600)
            if hasattr(messenger, "start"):
                messenger.start()
            print(f"Listening on {path}", file=sys.stderr, flush=True)
            server.serve_forever(poll_interval=0.25)
        finally:
            if path.exists() and path.lstat().st_ino == socket_stat.st_ino:
                path.unlink()


def playwright_messenger(path, url, profile):
    return WorkerMessenger(url, profile, PushLog(path.with_name("push-events.sqlite3")),
                           timeout_for=browser_timeout, scoped_methods=BACKGROUND_READ_METHODS)


def login(path, url, profile, timeout, *, headless=False, qr_image=None):
    # The browser profile has one owner. The service worker releases it while login runs.
    try:
        call_service(path, {"method": "worker_pause"})
        paused = True
    except OSError:
        paused = False
    except ValueError as error:
        # An Orca-backed or older service does not use the profile.
        if str(error) not in ("worker_unavailable", "unknown_method"):
            raise
        paused = False
    command = [worker_python(), str(WORKER), "login", "--profile", str(profile), "--url", url,
               "--timeout", str(timeout)]
    if headless:
        command.append("--headless")
    if qr_image is not None:
        command.extend(["--qr-image", str(qr_image)])
    try:
        reply = subprocess.run(command, stdout=subprocess.PIPE, text=True)
    finally:
        if paused:
            call_service(path, {"method": "worker_resume"})
    if reply.returncode:
        raise ValueError("login_not_confirmed")
    print(reply.stdout.strip())


def call_service(path, request):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(browser_timeout(request) + 5)
        client.connect(str(path))
        client.sendall(encode(request))
        with client.makefile("rb") as reader:
            response = json.load(reader)
    if response.get("ok") is not True:
        code = response.get("code")
        details = f" ({code})" if code is not None else ""
        raise ValueError(response.get("error", "service_failed") + details)
    result = response["result"]
    if request["method"] == "messages" and request.get("unread") is True:
        if not isinstance(result, dict) or type(result.get("read_position")) is not int:
            raise ValueError("service_unread_filter_unavailable")
    elif (isinstance(result, dict) and result.get("data_complete") is True
          and ((request["method"] == "messages" and request.get("thread")) or is_topic_catalogue(request, result))
          and not reusable_page(request, result)):
        result = {**result, "data_complete": False}
    return result


def stream_pages(fetch, request, emit, first_page=None, report_gap=None, thread_ids=None, finish_page=None):
    unread_messages = request["method"] == "messages" and request.get("unread") is True
    seen_ids = set()
    seen_cursors = set()
    pages = 0
    read_position = None
    unread_count_by_position = None
    unavailable_positions = set()
    unverified_positions = []
    while True:
        cursor = request.get("before")
        marker = json.dumps(cursor, sort_keys=True)
        if marker in seen_cursors:
            raise ValueError(f"pagination_cursor_repeated after {pages} pages at before={marker}")
        seen_cursors.add(marker)

        try:
            page = first_page if pages == 0 and first_page is not None else fetch(request)
        except UnverifiedHistoryPosition as error:
            unverified_positions.append(error.position)
            if report_gap is not None:
                report_gap(error)
            request = {**request, "before": error.position}
            continue
        except (OSError, ValueError) as error:
            raise ValueError(f"{error} after {pages} pages; resume_before={marker}") from error
        page_count = page.get("pages_scanned", 1)
        if unread_messages:
            if pages and page["read_position"] != read_position:
                raise ValueError(f"unread_position_changed after {pages} pages; rerun from the latest page")
            if not pages:
                unread_count_by_position = page.get("unread_count_by_position")
            read_position = page["read_position"]
        gap = None
        if unread_messages and page.get("unknown_unread_ids"):
            gap = "unread_state_unavailable"
        elif page.get("data_complete") is not True or page["missing_positions"]:
            gap = "history_page_incomplete"
        if gap:
            error = ValueError(f"{gap} after {pages} pages; resume_before={marker}")
            if report_gap is None:
                raise error
            report_gap(error)
        unavailable_positions.update(json.dumps(position, sort_keys=True) for position in page["invalid_positions"])
        if thread_ids is not None:
            references = page.get("thread_ids")
            if not isinstance(references, list):
                raise ValueError("service_thread_discovery_unavailable")
            thread_ids.update(references)
        for row in page["items"]:
            if row["id"] not in seen_ids:
                seen_ids.add(row["id"])
                emit(row)
        if finish_page is not None:
            finish_page()
        pages += page_count
        cursor = page["next_before"]
        if cursor is None:
            return {
                "pages": pages,
                "records": len(seen_ids),
                "invalid_positions": len(unavailable_positions),
                **({"unread_count_by_position": unread_count_by_position} if unread_count_by_position is not None else {}),
                **({"unverified_positions": unverified_positions} if unverified_positions else {}),
            }
        minimum = 0 if request.get("thread") is not None else 1
        if type(cursor) is not int or cursor < minimum or (
            request.get("before") is not None and cursor >= request["before"]
        ):
            raise ValueError(f"history_cursor_did_not_advance after {pages} pages; resume_before={marker}")
        request = {**request, "before": cursor}


def print_record(row):
    print(encode(row).decode().rstrip(), flush=True)


def print_history_stats(stats):
    print(json.dumps(stats), file=sys.stderr)


def check_history_session(error):
    if isinstance(error, OSError) or isinstance(error.__cause__, OSError) or str(error).startswith((
        "messenger_account_changed", "messenger_build_unsupported",
        *BROWSER_READ_INTERRUPTION_ERRORS,
    )):
        raise error


def check_chat_history(error):
    if history_access_denied(error):
        raise error
    check_history_session(error)


def regular_thread_catalog(fetch, roster, head, head_id, thread_ids, *, unread, timeline_verified, report_gap):
    if head == -1 and not thread_ids:
        return {}, 0, "none", 0

    threads = {}
    invalid_positions = set()
    source = "timeline"
    has_position_head = type(head) is int and head >= 0

    def remember(thread):
        if thread["chat_id"] != roster["chat"]:
            raise ValueError("thread_not_in_chat_or_unavailable")
        threads[thread["id"]] = thread

    def fetch_positions(query):
        page = fetch(query)
        wanted = set(query.get("positions", ()))
        invalid_positions.update(pos for pos in page["invalid_positions"] if type(pos) is int
                                 and 0 <= pos < head and (not wanted or pos in wanted))
        return page

    def verified_positions():
        counts = Counter(row.get("position") for row in threads.values()
                         if type(row.get("position")) is int and 0 <= row["position"] <= head)
        visible = {pos for pos, count in counts.items() if count == 1}
        if head_id is not None and threads.get(head_id, {}).get("position") != head:
            visible.discard(head)
        unavailable = invalid_positions - counts.keys()
        return visible | unavailable, len(unavailable)

    positional = {**roster, "by_position": True}
    if unread and has_position_head:
        # Prefer positions for unread history, since earlier threads may have unread replies.
        failures = []
        try:
            stream_pages(fetch_positions, positional, remember, report_gap=failures.append)
        except (OSError, ValueError) as error:
            check_chat_history(error)
            failures.append(error)
        if not failures and len(verified_positions()[0]) == head + 1:
            source = "positions"

    if source == "timeline" and unread:
        # An older discussion can have new replies below the main unread boundary.
        timeline_verified = True

        def roster_gap(error):
            nonlocal timeline_verified
            check_chat_history(error)
            timeline_verified = False

        try:
            stream_pages(fetch, {**roster, "pages": 5}, remember, report_gap=roster_gap)
        except (OSError, ValueError) as error:
            roster_gap(error)

    candidates = {(roster["chat"], thread) for thread in thread_ids - threads.keys()}
    try:
        verified = read_thread_previews(
            lambda request: fetch({**request, "scope": roster["scope"]}), candidates,
        )
    except (OSError, ValueError) as error:
        check_chat_history(error)
    else:
        for thread in verified.values():
            remember(thread)

    if has_position_head and not unread:
        # A full timeline already identifies most threads. Use the positional endpoint only for gaps.
        checked, _ = verified_positions()
        pending = (pos for pos in range(head, -1, -1) if pos not in checked)
        if not thread_ids:
            source = "positions"
        while positions := list(islice(pending, MAX_LIMIT)):
            try:
                page = fetch_positions({**positional, "positions": positions})
            except (OSError, ValueError) as error:
                check_chat_history(error)
                continue
            wanted = set(positions)
            for thread in page["items"]:
                if thread.get("position") in wanted:
                    remember(thread)

    if missing := thread_ids - threads.keys():
        report_gap(ValueError(f"thread_metadata_unavailable count={len(missing)}"))
    if not has_position_head:
        if not thread_ids and not threads and timeline_verified:
            return {}, 0, source, None
        reason = "thread_catalog_head_mismatch" if head == -1 else "messenger_thread_head_unavailable"
        report_gap(ValueError(reason))
        return threads, 0, source, None

    checked, unavailable = verified_positions()
    unresolved = head + 1 - len(checked)
    if unresolved:
        report_gap(ValueError(f"thread_positions_unverified count={unresolved}"))
    return threads, unavailable, source, unresolved


def discover_chat_feed_threads(fetch, scope, chat):
    request = {"method": "chats", "scope": scope, "thread_chat": chat, "include_threads": True,
               "limit": FEED_PAGE_LIMIT, "pages": 10}

    for page, _ in feed_catalogue_pages(fetch, request):
        refs = page.get("thread_refs")
        if not isinstance(page.get("box_ids"), list) or not isinstance(refs, list):
            raise ValueError("service_thread_cards_unavailable")
        for ref in refs:
            if not isinstance(ref, dict) or not web_id(ref.get("chat")) or not web_id(ref.get("thread")):
                raise ValueError("service_thread_cards_unavailable")
            if ref["chat"] == chat:
                yield ref["thread"]


def stream_chat_history_with_threads(
    fetch, request, first_page, *, emit_message=print_record, report=print_history_stats,
    feed_threads=(), feed_lookup=None, timeline_error=None, prepare_discussions=None,
):
    topic_group = first_page.get("history_mode") == "threads"
    if topic_group and request.get("before") is not None:
        raise ValueError("thread_group_before_requires_thread")

    chat = request["chat"]
    unread = request.get("unread") is True
    group_position = first_page.get("read_position")
    thread_limit = min(request.get("limit", 20), MAX_LIMIT)
    seen = set()
    visited_threads = set()
    failed_threads = set()
    list_complete = True
    timeline_complete = True
    message_invalid_positions = 0
    unverified_replies = []

    def catalog_gap(error):
        nonlocal list_complete
        check_chat_history(error)
        list_complete = False
        print(json.dumps({"chat_id": chat, "error": str(error)}), file=sys.stderr)

    def timeline_gap(error):
        nonlocal timeline_complete
        check_chat_history(error)
        timeline_complete = False
        print(json.dumps({"chat_id": chat, "operation": "timeline", "error": str(error)}), file=sys.stderr)

    def emit(row, thread_id=None):
        if row["id"] not in seen:
            seen.add(row["id"])
            emit_message({**row, "chat_id": chat, "thread_id": thread_id} if thread_id is not None else row)

    def stream_thread(thread):
        nonlocal message_invalid_positions
        thread_id = thread["id"]
        if thread["chat_id"] != chat:
            raise ValueError("thread_not_in_chat_or_unavailable")
        if thread_id in visited_threads:
            return
        visited_threads.add(thread_id)
        child = {**request, "thread": thread_id, "limit": thread_limit}

        def thread_gap(error):
            check_chat_history(error)
            failed_threads.add(thread_id)
            if isinstance(error, UnverifiedHistoryPosition):
                unverified_replies.append({"thread_id": thread_id, "position": error.position})
            print(json.dumps({"thread_id": thread_id, "error": str(error)}), file=sys.stderr)

        head, read = thread["last_message_position"], thread["read_position"]
        if not unread or head is None or read is None or head > read:
            try:
                # In a topic group, the group's read position determines whether a root is unread.
                replies = {**child, "unread_replies_only": True} if topic_group and unread else child
                history = stream_pages(fetch, replies, lambda row: emit(row, thread_id), report_gap=thread_gap)
                message_invalid_positions += history["invalid_positions"]
            except (OSError, ValueError) as error:
                thread_gap(error)

        if topic_group and unread and thread["position"] > group_position:
            try:
                page = fetch({**child, "unread": False, "before": 0, "limit": 1, "pages": 1})
                roots = page["items"]
                if (page["data_complete"] is not True or len(roots) != 1 or
                        not roots[0]["is_root"] or roots[0]["id"] != thread["root_id"]):
                    raise ValueError("thread_root_unavailable")
                is_badged = roots[0]["message"]["is_badged"]
                if is_badged is None:
                    raise ValueError("thread_root_unread_state_unavailable")
                if is_badged:
                    emit(roots[0], thread_id)
            except (OSError, ValueError) as error:
                thread_gap(error)

    pending_discussions = []

    def flush_discussions():
        if pending_discussions:
            prepare_discussions(pending_discussions, thread_limit)
            for thread in pending_discussions:
                stream_thread(thread)
            pending_discussions.clear()

    def read_discussion(thread):
        if prepare_discussions is None:
            stream_thread(thread)
        else:
            pending_discussions.append(thread)
            if len(pending_discussions) == ARCHIVE_DISCUSSION_BATCH_SIZE:
                flush_discussions()

    def available_feed_threads():
        known = set(feed_threads)
        if feed_lookup is not None:
            try:
                known.update(feed_lookup())
            except (OSError, ValueError) as error:
                catalog_gap(error)
        return known

    def stream_feed_threads():
        refs = {(chat, thread) for thread in available_feed_threads() - visited_threads}
        try:
            previews = read_thread_previews(lambda query: fetch({**query, "scope": request["scope"]}), refs)
        except (OSError, ValueError) as error:
            catalog_gap(error)
            return
        missing = refs - previews.keys()
        if missing:
            catalog_gap(ValueError(f"feed_thread_metadata_unavailable count={len(missing)}"))
        for thread in previews.values():
            read_discussion(thread)
        flush_discussions()

    roster = {"method": "threads", "chat": chat, "limit": MAX_LIMIT, "scope": request["scope"]}
    timeline = {}
    thread_invalid_positions = 0
    unverified_positions = None
    if timeline_error is not None:
        timeline_gap(timeline_error)
        list_complete = False
        catalog = "feed"
        stream_feed_threads()
    elif topic_group:
        catalog = "channel"
        try:
            topics = stream_pages(fetch, {**roster, "pages": 5}, read_discussion, report_gap=catalog_gap,
                                  finish_page=flush_discussions)
            thread_invalid_positions = topics["invalid_positions"]
        except (OSError, ValueError) as error:
            if not feed_threads and feed_lookup is None:
                raise
            catalog_gap(error)
        stream_feed_threads()
    else:
        thread_ids = set(feed_threads)
        try:
            timeline = stream_pages(
                fetch, {**request, "include_threads": True}, emit,
                first_page=first_page, report_gap=timeline_gap, thread_ids=thread_ids,
            )
        except (OSError, ValueError) as error:
            timeline_gap(error)
        thread_ids.update(available_feed_threads())
        threads, thread_invalid_positions, catalog, unverified_positions = regular_thread_catalog(
            fetch, roster, first_page.get("thread_head_position"), first_page.get("thread_head_id"), thread_ids,
            unread=unread, timeline_verified=timeline_complete and not unread, report_gap=catalog_gap,
        )
        for thread in threads.values():
            read_discussion(thread)
        flush_discussions()

    if unread:
        current = fetch({**request, "group_history": True, "limit": 1, "pages": 1})
        current_topic_group = current.get("history_mode") == "threads"
        if current_topic_group != topic_group or current["read_position"] != group_position:
            catalog_gap(ValueError("unread_position_changed; rerun from the latest page"))
    stats = {
        **timeline, "threads": len(visited_threads), "records": len(seen), "topic_list_complete": list_complete,
        "thread_invalid_positions": thread_invalid_positions, "message_invalid_positions": message_invalid_positions,
        "incomplete_threads": len(failed_threads),
        **({"unverified_reply_positions": unverified_replies} if unverified_replies else {}),
    }
    if not topic_group:
        stats.update(timeline_complete=timeline_complete, timeline_records=timeline.get("records"),
                     thread_catalog=catalog, thread_unverified_positions=unverified_positions)
    report(stats)
    if not list_complete or not timeline_complete or failed_threads:
        raise ValueError("thread_group_history_incomplete" if topic_group else "chat_history_incomplete")
    return stats


def stream_all(path, request, archive=None, *, emit=print_record, report=print_history_stats, feed_threads=None,
               refresh=False, discover_feed=False, cancelled=None, initial_page=None):
    def check_cancelled():
        if cancelled is not None and cancelled.is_set():
            raise CancelledError()

    def fetch(query):
        check_cancelled()
        if (initial_page is not None and query["method"] == "messages" and query.get("group_history")
                and query.get("include_threads") and query.get("before") is None and not query.get("thread")
                and not query.get("unread") and query.get("chat") == initial_page["chat_id"]
                and query.get("scope") == request.get("scope")):
            return initial_page
        return call_service(path, query)

    if archive is not None and (request["method"] != "messages" or request.get("unread")):
        raise ValueError("history_archive_requires_messages_all_without_unread")
    if "scope" not in request:
        request = {**request, "scope": fetch({"method": "account"})["scope"]}
    whole_chat = (request["method"] == "messages" and request.get("thread") is None
                  and request.get("before") is None)

    def discover():
        return discover_chat_feed_threads(fetch, request["scope"], request["chat"])

    feed_lookup = discover if discover_feed and whole_chat and feed_threads is None else None
    if archive is None:
        def read(query):
            if query["method"] == "messages" and not query.get("unread"):
                return fetch_timeline_page(query, fetch)
            return fetch(query)

        return stream_results(read, request, emit=emit, report=report,
                              feed_threads=feed_threads or (), feed_lookup=feed_lookup)

    settings = read_request(encode({"pages": MESSAGE_BATCH_PAGES, **request}))
    with open_history_archive(archive, settings, fetch, refresh=refresh) as saved:
        supports_discussion_batch = True

        def read(query):
            check_cancelled()
            return saved(query)

        def prepare_discussions(threads, limit):
            nonlocal supports_discussion_batch
            check_cancelled()
            if supports_discussion_batch:
                supports_discussion_batch = prepare_discussion_archives(path, saved, request, threads, limit)

        known = ()
        if whole_chat:
            known = saved.feed_thread_ids(feed_threads or (), complete=feed_threads is not None)
        if known and feed_threads:
            # Preserve directly visible threads even when the parent has a long or unavailable history.
            for thread in sorted(known):
                child = {"pages": MESSAGE_BATCH_PAGES, **request, "thread": thread,
                         "limit": min(request.get("limit", 20), MAX_LIMIT)}
                try:
                    stream_pages(read, child, lambda _: None)
                except (OSError, ValueError) as error:
                    check_chat_history(error)
        def discover_archived():
            return saved.feed_thread_ids(discover=discover)

        return stream_results(read, request, emit=emit, report=report, feed_threads=known,
                              feed_lookup=discover_archived if feed_lookup is not None else None,
                              prepare_discussions=prepare_discussions if whole_chat and not refresh else None)


def stream_results(fetch, request, *, emit=print_record, report=print_history_stats, feed_threads=(), feed_lookup=None,
                   prepare_discussions=None):
    first_page = None
    if request["method"] == "chats":
        keys = ("chats", "threads") if request.get("include_threads") else ("chats",)
        seen = {key: set() for key in keys}
        pages = 0
        for batch, count in feed_catalogue_pages(fetch, {"pages": 10, **request}):
            for key in keys:
                if key == "threads" and not isinstance(batch.get(key), list):
                    raise ValueError("service_thread_cards_unavailable")
                for row in batch[key]:
                    if row["id"] not in seen[key]:
                        seen[key].add(row["id"])
                        emit(row)
            pages += count
        stats = {"pages": pages, "records": sum(map(len, seen.values())), "invalid_positions": 0}
        report(stats)
        return stats
    if request["method"] == "threads" and request.get("by_position") is not True:
        request = {"pages": 5, **request}
    if request["method"] == "messages":
        request = {"pages": MESSAGE_BATCH_PAGES, **request}
        if request.get("thread") is None:
            whole_chat = request.get("before") is None
            try:
                first_page = fetch({**request, "group_history": True, "include_threads": whole_chat})
            except (OSError, ValueError) as error:
                if not feed_threads and feed_lookup is None:
                    raise
                check_chat_history(error)
                return stream_chat_history_with_threads(
                    fetch, request, {}, emit_message=emit, report=report, feed_threads=feed_threads,
                    feed_lookup=feed_lookup, timeline_error=error, prepare_discussions=prepare_discussions,
                )
            has_threads = whole_chat and (
                "thread_head_position" in first_page or bool(feed_threads) or feed_lookup is not None
            )
            if first_page.get("history_mode") == "threads" or has_threads:
                return stream_chat_history_with_threads(
                    fetch, request, first_page, emit_message=emit, report=report, feed_threads=feed_threads,
                    feed_lookup=feed_lookup, prepare_discussions=prepare_discussions,
                )
    if request["method"] == "threads" and request.get("by_position") is True:
        gaps = []
        stats = stream_pages(fetch, request, emit, report_gap=gaps.append)
        for gap in gaps:
            print(str(gap), file=sys.stderr)
        stats = {**stats, "incomplete_pages": len(gaps)}
        report(stats)
        if gaps:
            raise ValueError("thread_catalog_incomplete")
        return stats
    stats = stream_pages(fetch, request, emit, first_page)
    report(stats)
    if stats.get("unverified_positions"):
        raise ValueError("chat_history_incomplete")
    return stats


def archive_history_results(chats, jobs, save_chat):
    if jobs == 1:
        for chat in chats:
            yield chat, save_chat(chat, None)
        return

    remaining = iter(chats)
    cancelled = Event()
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        active = {}
        try:
            active.update((pool.submit(save_chat, chat, cancelled), chat) for chat in islice(remaining, jobs))
            while active:
                finished, _ = wait(active, return_when=FIRST_COMPLETED)
                for future in finished:
                    chat = active.pop(future)
                    yield chat, future.result()
                    following = next(remaining, None)
                    if following is not None:
                        active[pool.submit(save_chat, following, cancelled)] = following
        finally:
            cancelled.set()
            for future in active:
                future.cancel()


def valid_archive_first_page(chat, page):
    upper = page.get("history_max_position")
    if (page.get("history_mode") is not None or page.get("head_verified") is not True
            or type(upper) is not int or upper < 0 or "thread_head_position" not in page):
        return False
    items = page.get("items")
    if not isinstance(items, list) or not all(
        isinstance(row, dict) and web_id(row.get("id")) and type(row.get("position")) is int
        and row["position"] >= 0 and isinstance(row.get("message"), dict) for row in items
    ):
        return False
    if len({row["position"] for row in items}) != len(items) or len({row["id"] for row in items}) != len(items):
        return False
    head = page.get("thread_head_position")
    head_id = page.get("thread_head_id")
    if not items and (upper != 0 or head != -1 or head_id is not None):
        return False
    if items and (head is not None or head_id is not None) and (
        type(head) is not int or head < 0 or not web_id(head_id)
    ):
        return False
    refs = page.get("thread_ids")
    thread_ids = {str(row["message"].get("thread_id")) for row in items}
    if not isinstance(refs, list) or not all(map(web_id, refs)) or set(refs) != {ref for ref in thread_ids if web_id(ref)}:
        return False
    request = {"method": "messages", "chat": chat, "group_history": True, "include_threads": True}
    return reusable_page(request, page)


def archive_batch_pages(path, request, id_field):
    try:
        result = call_service(path, request)
    except (OSError, json.JSONDecodeError):
        return {}
    except ValueError as error:
        if str(error) == "unknown_method":
            return None
        if history_access_denied(error) or str(error) in (
            "messenger_request_failed (100000)", "invalid_browser_response", "invalid_orca_response",
            *BROWSER_READ_INTERRUPTION_ERRORS,
        ):
            return {}
        raise

    pages = result.get("pages") if isinstance(result, dict) else None
    if not isinstance(pages, list):
        return {}
    requested = set(request["ids"])
    by_id = {}
    for page in pages:
        identifier = page.get(id_field) if isinstance(page, dict) else None
        if isinstance(identifier, str) and identifier in requested:
            by_id[identifier] = None if identifier in by_id else page
    return {identifier: page for identifier, page in by_id.items() if page is not None}


def read_archive_first_pages(path, scope, chats, jobs, limit):
    request = {"method": "archive_first_histories", "scope": scope, "ids": chats, "jobs": jobs, "limit": min(limit, MAX_LIMIT)}
    pages = archive_batch_pages(path, request, "chat_id")
    if pages is None:
        return None
    return {chat: page for chat, page in pages.items() if valid_archive_first_page(chat, page)}


def prepare_discussion_archives(path, saved, parent, discussions, limit):
    chat = parent["chat"]
    candidates = {}
    for discussion in discussions:
        thread = discussion.get("id")
        root = discussion.get("root_id")
        latest = discussion.get("last_message_position")
        if (discussion.get("chat_id") != chat or not web_id(thread) or not web_id(root)
                or type(latest) is not int or latest < -1):
            continue
        query = {**parent, "thread": thread, "limit": limit}
        if not saved.has_reusable_page(query):
            candidates[thread] = (query, root, latest)
    if len(candidates) < 2:
        return True

    request = {"method": "archive_discussion_histories", "scope": parent["scope"], "chat": chat,
               "ids": list(candidates), "limit": limit}
    pages = archive_batch_pages(path, request, "thread_id")
    if pages is None:
        return False
    for thread, page in pages.items():
        query, root, latest = candidates[thread]
        upper = page.get("history_max_position")
        if page.get("root_id") != root or type(upper) is not int or upper < latest:
            continue
        items = page.get("items")
        if not isinstance(items, list) or not all(
            isinstance(row, dict) and web_id(row.get("id")) and isinstance(row.get("message"), dict) for row in items
        ):
            continue
        if reusable_page(query, page):
            saved.save_discussion_first_page(query, page)
    return True


def read_archive_scope(path, expected_scope=None):
    request = {"method": "account"}
    if expected_scope is not None:
        request["scope"] = expected_scope
    for retry_delay in (0.5, 1.5, None):
        try:
            scope = call_service(path, request)["scope"]
        except ValueError as error:
            if retry_delay is None or str(error) not in ARCHIVE_SCOPE_RETRY_ERRORS:
                raise
            time.sleep(retry_delay)
        else:
            if expected_scope is not None and scope != expected_scope:
                raise ValueError("messenger_account_changed")
            return scope


def archive_account(path, directory, limit, pages, chats=(), *, refresh=False, jobs=1):
    if not 1 <= limit <= CHAT_MESSAGE_LIMIT:
        raise ValueError("limit_out_of_range")
    if not 1 <= pages <= MAX_MESSAGE_BATCH_PAGES:
        raise ValueError("message_page_batch_out_of_range")
    if not 1 <= jobs <= MAX_ARCHIVE_JOBS:
        raise ValueError("archive_jobs_out_of_range")
    if any(not web_id(chat) for chat in chats):
        raise ValueError("expected_numeric_web_chat_id")

    scope = read_archive_scope(path)
    index = directory / "catalog.sqlite3"
    with lock_state(index, "account_history_in_use"), closing(open_archive_db(index)) as db:
        catalogued = initialize_account_history(db, scope)
        visible = ()
        if refresh or not catalogued:
            print_record({"type": "archive.catalogue.started"})
            feed, threads = feed_snapshot(lambda request: call_service(path, {**request, "scope": scope}))
            candidates = {chat: row.get("type") or "unknown" for chat, row in feed.items()}
            for chat in sorted({chat for chat, _ in threads}):
                candidates.setdefault(chat, "discussion_parent")
            visible = candidates.keys()
            if any(not web_id(chat) for chat in candidates):
                raise ValueError("archive_catalogue_has_invalid_chat_id")
            if any(not web_id(thread) for _, thread in threads):
                raise ValueError("archive_catalogue_has_invalid_thread_id")
            with db:
                db.executemany("""
                    INSERT INTO account_history_chat (chat_id, kind) VALUES (?, ?)
                    ON CONFLICT(chat_id) DO UPDATE SET kind = excluded.kind
                    WHERE excluded.kind NOT IN ('unknown', 'discussion_parent')
                """, candidates.items())
                for chat, thread in sorted(threads):
                    added = db.execute("INSERT OR IGNORE INTO account_history_thread VALUES (?, ?)", (chat, thread))
                    if added.rowcount:
                        archive = directory / "chats" / f"{chat}.sqlite3"
                        if catalogued and archive.is_file():
                            db.execute("INSERT OR IGNORE INTO account_history_refresh VALUES (?)", (chat,))
                        db.execute("UPDATE account_history_chat SET records = NULL WHERE chat_id = ?", (chat,))
                db.execute("UPDATE account_history SET catalogued = 1 WHERE singleton = 1")

        roster = {chat: (kind, records) for chat, kind, records in db.execute(
            "SELECT chat_id, kind, records FROM account_history_chat ORDER BY rowid",
        )}
        feed_threads = {}
        for chat, thread in db.execute("SELECT chat_id, thread_id FROM account_history_thread"):
            feed_threads.setdefault(chat, set()).add(thread)
        if chats:
            selection = list(dict.fromkeys(chats))
        elif refresh:
            selection = [chat for chat in roster if chat in visible]
        else:
            selection = list(roster)
        if not all(chat in roster for chat in selection):
            raise ValueError("archive_chat_not_in_account_catalogue")
        if refresh:
            with db:
                db.executemany("INSERT OR IGNORE INTO account_history_refresh VALUES (?)",
                               ((chat,) for chat in selection))
                db.executemany("UPDATE account_history_chat SET records = NULL WHERE chat_id = ?",
                               ((chat,) for chat in selection))
        refreshing = {chat for chat, in db.execute("SELECT chat_id FROM account_history_refresh")}
        print_record({"type": "archive.catalogue", "chats": len(roster), "selected": len(selection),
                      "feed_discussions": sum(len(ids) for ids in feed_threads.values()),
                      "chat_types": dict(Counter(kind for kind, _ in roster.values()))})

        complete = 0
        from_archive = 0
        pending_chats = []
        without_archives = set()
        for chat in selection:
            if not web_id(chat):
                raise ValueError("archive_catalogue_has_invalid_chat_id")
            archive = directory / "chats" / f"{chat}.sqlite3"
            _, records = roster[chat]
            if records is not None and chat not in refreshing:
                if archive.is_file() and not archive.is_symlink():
                    complete += 1
                    from_archive += 1
                    continue
                with db:
                    db.execute("UPDATE account_history_chat SET records = NULL WHERE chat_id = ?", (chat,))
            pending_chats.append(chat)
            if not archive.exists() and not archive.is_symlink():
                without_archives.add(chat)

        def save_chat(chat, cancelled, initial_page=None):
            archive = directory / "chats" / f"{chat}.sqlite3"
            request = {"method": "messages", "chat": chat, "scope": scope, "before": None,
                       "thread": None, "unread": False, "limit": limit, "pages": pages}
            history_summary = {}
            try:
                stats = stream_all(path, request, archive, emit=lambda _: None, report=history_summary.update,
                                   feed_threads=feed_threads.get(chat, ()), refresh=chat in refreshing,
                                   cancelled=cancelled, initial_page=initial_page)
                if stats.get("topic_list_complete") is not True:
                    raise ValueError("service_thread_discovery_unavailable")
            except (OSError, ValueError) as error:
                return history_summary, error
            return stats, None

        def save_results():
            remaining = iter(pending_chats)
            if len(without_archives) >= ARCHIVE_HISTORY_BATCH_SIZE:
                while batch := list(islice(remaining, ARCHIVE_HISTORY_BATCH_SIZE)):
                    new_chats = [chat for chat in batch if chat in without_archives]
                    first_pages = read_archive_first_pages(path, scope, new_chats, jobs, limit) if len(new_chats) > 1 else {}
                    if first_pages is None:
                        remaining = chain(batch, remaining)
                        break

                    def save_in_batch(chat, cancelled):
                        return save_chat(chat, cancelled, first_pages.get(chat))

                    yield from archive_history_results(batch, jobs, save_in_batch)
            yield from archive_history_results(remaining, jobs, save_chat)

        access_denied = 0
        with closing(save_results()) as results:
            for chat, (stats, error) in results:
                if error is None:
                    records = stats["records"]
                    with db:
                        db.execute("UPDATE account_history_chat SET records = ?, error = NULL WHERE chat_id = ?",
                                   (records, chat))
                        db.execute("DELETE FROM account_history_refresh WHERE chat_id = ?", (chat,))
                    complete += 1
                    print_record({"type": "archive.chat.complete", "chat_id": chat, "chat_type": roster[chat][0],
                                  "records": records})
                    continue

                with db:
                    db.execute("UPDATE account_history_chat SET error = ? WHERE chat_id = ?", (str(error), chat))
                event = {"type": "archive.chat.incomplete", "chat_id": chat, "error": str(error)}
                if history_access_denied(error):
                    access_denied += 1
                    event["reason"] = "access_denied"
                for field in ("records", "unverified_positions", "thread_unverified_positions", "unverified_reply_positions",
                              "incomplete_threads"):
                    if field in stats:
                        event[field] = stats[field]
                print_record(event)
                if (isinstance(error, ValueError) and not isinstance(error.__cause__, OSError)
                        and str(error).partition(" ")[0] in BROWSER_READ_INTERRUPTION_ERRORS):
                    read_archive_scope(path, scope)
                else:
                    check_history_session(error)

        pending, archived_records = db.execute("""
            SELECT count(*) - count(records), COALESCE(sum(records), 0) FROM account_history_chat
        """).fetchone()
        print_record({"type": "archive.summary", "chat_count": len(roster), "selected": len(selection),
                      "completed": complete, "from_archive": from_archive, "access_denied": access_denied,
                      "pending_in_catalogue": pending,
                      "archived_records": archived_records})
        if complete != len(selection):
            raise ValueError("account_history_incomplete")


def chat_events(previous, current):
    for chat in current:
        old = previous.get(chat["id"])
        if old is None:
            continue
        unread = ("read_position", "unread_count", "red_badge")
        last_message = ("last_message_id", "last_message_position")
        for kind, fields in (("unread.changed", unread), ("chat.last_message_changed", last_message)):
            before = {key: old[key] for key in fields}
            after = {key: chat[key] for key in fields}
            if before != after:
                yield {
                    "event_id": uuid4().hex,
                    "type": kind,
                    "chat_id": chat["id"],
                    "before": before,
                    "after": after,
                }


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        return None


def event_delivery(callback):
    if callback and (urlsplit(callback).scheme not in ("http", "https") or not urlsplit(callback).hostname):
        raise ValueError("expected_http_callback_url")
    post = build_opener(NoRedirect())
    token = os.environ.get("PERSONA_WATCH_TOKEN")

    def deliver(event):
        payload = encode(event)
        print(payload.decode().rstrip(), flush=True)
        if callback:
            headers = {"Content-Type": "application/json"}
            if token:
                headers["X-Persona-Watch-Token"] = token
            request = Request(callback, data=payload, headers=headers)
            with post.open(request, timeout=5):
                pass

    return deliver


def watch_push(path, interval, deliver):
    subscription = uuid4().hex
    scope = call_service(path, {"method": "account"})["scope"]
    idle_ms = int(min(2_147_483_647, max(30_000, interval * 2_000 + 5_000)))
    initialized = False
    try:
        while True:
            result = call_service(path, {"method": "push_drain", "subscription": subscription,
                                         "idle_ms": idle_ms, "scope": scope})
            resubscribed = initialized and result["started"]
            initialized = True
            if resubscribed or result["dropped"] or result.get("recovery"):
                deliver({
                    "type": "watch.gap", "event_id": uuid4().hex,
                    "resubscribed": resubscribed, "dropped": result["dropped"],
                    **({"recovery": True} if result.get("recovery") else {}),
                })
            for event in result["events"]:
                deliver(event)
            time.sleep(interval)
    finally:
        if initialized:
            try:
                call_service(path, {"method": "push_stop", "subscription": subscription})
            except (OSError, ValueError):
                # The page drops inactive subscriptions after their idle timeout.
                pass


def scoped_watch_paths(path, state, chat):
    if state is None:
        return path.with_name(f"watch-{chat}.sqlite3"), path.with_name("watch.sqlite3")
    with legacy_checkpoint(state) as previous:
        if previous is None:
            return state, None
        filename = f"{state.stem}-{chat}{state.suffix or '.sqlite3'}"
        return state.with_name(filename), state


def watch(path, limit, interval, callback, chat, state, push=False, account=False, thread=None, *,
          include_message=False, expected_scope=None):
    if not math.isfinite(interval) or interval <= 0:
        raise ValueError("interval_must_be_positive")
    if thread is not None and chat is None:
        raise ValueError("thread_watch_requires_chat")
    if include_message and chat is None and not account:
        raise ValueError("message_body_requires_account_or_chat_watch")
    if expected_scope is not None and not (account or (chat is not None and thread is None)):
        raise ValueError("expected_scope_requires_account_or_chat_watch")

    def scoped_call(request):
        if expected_scope is not None:
            request = {**request, "scope": expected_scope}
        return call_service(path, request)

    deliver = event_delivery(callback)
    if account:
        if not 1 <= limit <= MAX_LIMIT:
            raise ValueError("limit_out_of_range")
        return watch_account(
            state or path.with_name("account.sqlite3"),
            scoped_call,
            deliver, limit, interval, include_message=include_message,
        )
    if push:
        if state is not None:
            raise ValueError("watch_state_requires_chat")
        return watch_push(path, interval, deliver)
    if chat is not None:
        request = read_request(encode({"method": "messages", "chat": chat, "thread": thread, "limit": limit}))
        if thread is None:
            checkpoint, previous = scoped_watch_paths(path, state, chat)
            return watch_account(
                checkpoint, scoped_call,
                deliver, limit, interval, selected_chat=chat, legacy_state=previous, include_message=include_message,
            )

        scope = call_service(path, {"method": "account"})["scope"]

        def call(query):
            return call_service(path, {**query, "scope": scope})

        def fetch(before):
            return fetch_timeline_page({**request, "before": before}, call)

        def retry_gaps(db, key):
            recover_unverified_history(db, call, include_message=include_message, stream=key)

        return watch_history(state or path.with_name("watch.sqlite3"), chat, fetch, deliver, interval, thread,
                             scope=scope, include_message=include_message, retry_gaps=retry_gaps)
    if state is not None:
        raise ValueError("watch_state_requires_chat")

    previous = {}
    while True:
        result = call_service(path, {"method": "chats", "limit": limit})
        chats = result["chats"]
        for event in chat_events(previous, chats):
            deliver(event)
        previous = {chat["id"]: chat for chat in chats}
        time.sleep(interval)


def imshadow_action_command(args):
    """Use the im-shadow action CLI for send/reply/react when it is available.

    This is only for standalone use with no running socket. With a service,
    writes must use its submission journal and receipt consumer.
    """
    action = args.action.replace("-", "_")
    if action not in ("send", "reply", "react") or getattr(args, "dry_run", False):
        return False
    binary = Path(os.environ.get(
        "IMSHADOW_BIN", str(Path(__file__).resolve().parents[3].parent / "im-shadow" / "bin" / "imshadow")
    )).expanduser()
    cookies = Path(os.environ.get(
        "IMSHADOW_WEB_COOKIES", str(Path.home() / ".im-shadow" / "lark" / "web-cookies.json")
    )).expanduser()
    if not binary.is_file() or not cookies.is_file():
        return False
    command = [str(binary), "lark", "message", action, "--chat", args.chat,
               "--cookies", str(cookies), "--json"]
    if action in ("send", "reply"):
        command += ["--text", args.text]
        if args.request_id:
            command += ["--request-id", args.request_id]
        else:
            command += ["--request-id", uuid4().hex]
    if action == "reply":
        command += ["--to", args.to]
        if getattr(args, "thread", None):
            command += ["--root-id", args.thread]
    if action == "react":
        command += ["--message", args.message, "--type", args.type]
        if args.remove:
            command.append("--remove")
    try:
        completed = subprocess.run(command, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return False
    if completed.returncode != 0:
        return False
    print(completed.stdout.strip())
    return True


def main():
    parser = argparse.ArgumentParser(prog="one-persona", description=__doc__)
    parser.add_argument("--socket", type=Path, default=DEFAULT_SOCKET)
    subcommands = parser.add_subparsers(dest="action", required=True)
    service = subcommands.add_parser("serve", help="listen on a local socket")
    service.add_argument("--page", help="legacy: read through this Orca browser page instead of Playwright")
    service.add_argument("--backend", choices=("auto", "local", "playwright"),
                         default=os.environ.get("PERSONA_BACKEND", "local" if sys.platform == "darwin" else "auto"),
                         help="auto: use local Lark DB when im-shadow is available, else Playwright")
    sign_in = subcommands.add_parser("login", help="log in once with a browser (or headless QR) for the background service")
    sign_in.add_argument("--timeout", type=float, default=900, help="seconds to wait for the messenger to load")
    sign_in.add_argument("--headless", action="store_true", help="run headless and capture login QR screenshot")
    sign_in.add_argument("--qr-image", type=Path, help="path for headless login QR screenshot")
    for command in (service, sign_in):
        command.add_argument("--url", default=DEFAULT_URL, help="exact URL for the logged-in page")
        command.add_argument("--profile", type=Path, default=DEFAULT_PROFILE, help="Playwright browser profile directory")
    chats = subcommands.add_parser("chats", help="list one page of chats and their unread state")
    chats.add_argument("--unread", action="store_true", help="keep only cards with a positive unread count")
    chats.add_argument("--include-threads", action="store_true", help="also list discussion cards in the account feed")
    chats.add_argument("--feed", choices=FEED_SOURCES,
                       help="select a single feed, or the private, group or muted chat filter of the inbox")
    chats.add_argument("--box", help="list the conversations inside this collapsed box")
    chats.add_argument("--cursor", type=json.loads)
    messages = subcommands.add_parser("messages", help="read one page of a chat")
    messages.add_argument("--chat", required=True, help="numeric ID from chats")
    messages.add_argument("--thread", help="read replies and root of this thread")
    messages.add_argument("--before", type=int, help="next_before from the preceding page")
    messages.add_argument("--unread", action="store_true", help="list unread messages or unread replies in a thread")
    messages.add_argument("--pages", type=int, default=argparse.SUPPRESS,
                          help="maximum history pages per request (1–40, defaults to 10 with --all)")
    messages.add_argument("--archive", type=Path, default=argparse.SUPPRESS,
                          help="save verified pages to this private SQLite file and resume with --all")
    messages.add_argument("--limit", type=int, default=20,
                          help="records per page (up to 400 for a chat timeline and 50 for a thread)")
    account_archive = subcommands.add_parser("archive-account", help="save and resume the account's visible chat histories")
    account_archive.add_argument("--directory", required=True, type=Path, help="directory for the catalogue and chat archives")
    account_archive.add_argument("--chat", action="append", default=[], help="limit this run to the selected numeric chat IDs")
    account_archive.add_argument("--refresh", action="store_true", help="refresh the catalogue and append newly visible history")
    account_archive.add_argument("--limit", type=int, default=50, help="maximum records per page")
    account_archive.add_argument("--pages", type=int, default=40, help="maximum history pages per request (1–40)")
    account_archive.add_argument("--jobs", type=int, default=1, help="number of conversations to archive at once (1–4)")
    threads = subcommands.add_parser("threads", help="list conversation threads and their unread state")
    threads.add_argument("--chat", required=True, help="numeric ID from chats")
    threads.add_argument("--before", type=int, help="next_before from the preceding page")
    threads.add_argument("--by-position", action="store_true", help="query the conversation's numbered topic positions")
    for command in (chats, messages, threads):
        command.add_argument("--all", dest="all_pages", action="store_true", help="stream all pages as JSON lines")
    item = subcommands.add_parser("message", help="read a message by the ID in a callback or history page")
    item.add_argument("--chat", required=True, help="numeric ID from chats")
    item.add_argument("--id", required=True, help="numeric message ID")
    forward = subcommands.add_parser("forward", help="read the items in a merged forward")
    attachments = subcommands.add_parser("attachments", help="list the resources attached to one message")
    attachment = subcommands.add_parser("attachment", help="download one authorized resource to a local file")
    for command in (forward, attachments, attachment):
        command.add_argument("--chat", required=True, help="numeric ID from chats")
        command.add_argument("--message", required=True, help="numeric ID of the outer message")
        command.add_argument("--item", help="dotted item path inside the forward, such as 2.1")
    attachment.add_argument("--index", type=int, default=1, help="1-based index from attachments")
    attachment.add_argument("--output", type=Path, required=True, help="path of a new local file")
    send = subcommands.add_parser("send", help="send plain text as the user logged into the page")
    reply = subcommands.add_parser("reply", help="reply to a specific message as that user")
    reply.add_argument("--to", required=True, help="numeric message ID from messages")
    reply.add_argument("--thread", help="reply inside this thread")
    for command in (send, reply):
        command.add_argument("--chat", required=True, help="numeric ID from chats")
        command.add_argument("--text", required=True)
        command.add_argument("--request-id", help="client request ID, generated automatically when omitted")
        command.add_argument("--dry-run", action="store_true", help="validate the target and preview the request")
    marks = [subcommands.add_parser("mark-read", help="mark a conversation as read for the logged-in account"),
             subcommands.add_parser("mark-unread", help="mark a conversation as unread, as the chat menu does")]
    for command in marks:
        command.add_argument("--chat", required=True, help="numeric ID from chats")
    marks[0].add_argument("--message", help="read only up to this message ID, as scrolling to it does")
    react = subcommands.add_parser("react", help="add or remove an emoji reaction as the logged-in user")
    react.add_argument("--chat", required=True, help="numeric ID from chats")
    react.add_argument("--message", required=True, help="numeric message ID from messages")
    react.add_argument("--type", required=True, help="reaction key, such as THUMBSUP, OK, DONE or JIAYI")
    react.add_argument("--remove", action="store_true", help="remove my reaction of this type")
    react.add_argument("--dry-run", action="store_true", help="validate the message and preview the request")
    commands.add_parsers(subcommands)
    watcher = subcommands.add_parser("watch", help="observe the feed or a conversation's new messages")
    mode = watcher.add_mutually_exclusive_group()
    mode.add_argument("--chat", help="watch this conversation and its discussions by numeric ID")
    mode.add_argument("--push", action="store_true", help="observe SDK push events for the account")
    mode.add_argument("--account", action="store_true", help="follow account messages and unread changes with recovery")
    watcher.add_argument("--thread", help="watch this thread in the selected chat")
    watcher.add_argument("--state", type=Path, help="checkpoint database for --chat or --account")
    watcher.add_argument("--interval", type=float, default=5)
    watcher.add_argument("--callback", help="POST changes to this URL")
    watcher.add_argument("--include-message", action="store_true", help="include verified message snapshots with --account or --chat")
    watcher.add_argument("--expected-scope", help="bind --chat or --account to the specified login account")
    status = subcommands.add_parser("watch-status", help="read the saved progress and unread state of a watcher")
    status.add_argument("--chat", help="read the checkpoint of this whole-conversation watcher")
    status.add_argument("--state", type=Path, help="read this checkpoint database")
    status.add_argument("--unread", action="store_true", help="include saved unread conversations and discussions")
    for command in (chats, threads, watcher):
        command.add_argument("--limit", type=int, default=20)

    args = parser.parse_args()
    path = args.socket.expanduser()
    try:
        if args.action == "serve":
            if args.page:
                serve(path, BrowserMessenger(args.page, args.url))
            else:
                messenger = None
                if args.backend in ("auto", "local"):
                    try:
                        from one_persona.plugins.im_shadow_lark.local_lark_source import LocalLarkMessenger
                        messenger = LocalLarkMessenger(path)
                    except Exception as error:
                        if args.backend == "local":
                            raise
                        print(f"Local Lark source unavailable ({error}); falling back to Playwright",
                              file=sys.stderr, flush=True)
                if messenger is None:
                    messenger = playwright_messenger(path, args.url, args.profile.expanduser())
                serve(path, messenger)
        elif args.action == "login":
            login(path, args.url, args.profile.expanduser(), args.timeout,
                  headless=args.headless, qr_image=args.qr_image.expanduser() if args.qr_image else None)
        elif not path.exists() and imshadow_action_command(args):
            pass
        elif commands.run(args, call_service, path):
            pass
        elif args.action in ("mark-read", "mark-unread", "react"):
            scope = call_service(path, {"method": "account"})["scope"]
            request = {"method": args.action.replace("-", "_"), "chat": args.chat, "scope": scope}
            if args.action == "react":
                request.update(message=args.message, type=args.type, remove=args.remove, dry_run=args.dry_run)
            elif getattr(args, "message", None):
                request.update(message=args.message, messages=[])
            print(json.dumps(call_service(path, request), ensure_ascii=False))
        elif args.action == "archive-account":
            archive_account(path, args.directory.expanduser(), args.limit, args.pages, args.chat,
                            refresh=args.refresh, jobs=args.jobs)
        elif args.action == "watch":
            watch(path, args.limit, args.interval, args.callback, args.chat,
                  args.state.expanduser() if args.state else None, args.push, args.account, args.thread,
                  include_message=args.include_message, expected_scope=args.expected_scope)
        elif args.action == "watch-status":
            state = args.state.expanduser() if args.state else None
            if args.chat is None:
                checkpoint = state or path.with_name("account.sqlite3")
            else:
                if not web_id(args.chat):
                    raise ValueError("expected_numeric_web_chat_id")
                checkpoint, _ = scoped_watch_paths(path, state, args.chat)
            print(json.dumps(inspect_watch_state(checkpoint, args.chat, args.unread), ensure_ascii=False))
        elif args.action == "attachment":
            result = download_attachment(
                lambda request: call_service(path, request),
                args.chat, args.message, args.index, args.output.expanduser(), item=args.item,
            )
            print(json.dumps(result, ensure_ascii=False))
        else:
            fields = vars(args).copy()
            fields.pop("socket")
            fields["method"] = fields.pop("action")
            all_pages = fields.pop("all_pages", False)
            archive = fields.pop("archive", None)
            if archive is not None and not all_pages:
                raise ValueError("history_archive_requires_messages_all_without_unread")
            if args.action in ("send", "reply"):
                fields["request_id"] = args.request_id or uuid4().hex
                print(f"Request ID: {fields['request_id']}", file=sys.stderr)
            if all_pages:
                stream_all(path, fields, archive.expanduser() if archive else None, discover_feed=True)
            else:
                print(json.dumps(call_service(path, fields), ensure_ascii=False))
    except KeyboardInterrupt:
        return 130 if args.action in ("attachment", "archive-account") or getattr(args, "all_pages", False) else 0
    except (OSError, ValueError, sqlite3.Error) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
