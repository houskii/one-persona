"""Watch the web account's feed and recover message and unread changes."""

from contextlib import closing, contextmanager
import fcntl
import json
import os
import sys
import time
from uuid import uuid4

from one_persona.storage.history_archive import fetch_timeline_page, reusable_page
from one_persona.storage.history_watch import (
    HISTORY_RETRY_SECONDS, deliver_pending, history_access_denied, legacy_checkpoint, open_checkpoint,
    open_checkpoint_reader, poll_history, store_history_gap, store_history_messages, stream_key,
)


UNREAD_FIELDS = ("unread_count", "read_position", "red_badge")
UNREAD_COUNT_DETAILS = ("unread_count_source", "unread_count_by_position")
MESSAGE_CHANGES = (("is_deleted", "deleted"), ("is_recalled", "recalled"), ("is_edited", "edited"))
STOP_ERRORS = {"messenger_account_changed", "messenger_build_unsupported", "unknown_method"}
FEED_PAGE_LIMIT = 200
FEED_FALLBACK_LIMIT = 50
FEED_LARGE_PAGE_ERRORS = {
    "limit_out_of_range", "messenger_request_failed (100000)", "browser_call_timed_out", "browser_call_failed",
    "browser_job_unavailable", "invalid_browser_response", "invalid_orca_response",
}
PUSH_REFRESH_SECONDS = 30
HISTORY_ACCESS_RETRY_SECONDS = 300
THREAD_HEAD_BATCH_SIZE = 250
THREAD_RECHECK_SECONDS = 300
THREAD_RETRY_SECONDS = 15
THREAD_RESCAN_SECONDS = 3600
# Discussions are found by reading the timeline only this far below its newest message. Replies to older
# discussions still arrive as pushes, and a full walk through a large group fills the page's message store.
CATALOG_TIMELINE_WINDOW = 2000
# The gateway answers this code for timeline positions older than the account may read.
HISTORY_START_ERROR = "messenger_request_failed (100000)"


@contextmanager
def lock_state(path, error_code="account_watch_state_in_use"):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError(error_code) from error
        yield


def feed_page_range(call, request):
    cursor = request.get("cursor")
    cursors = {(cursor["id"], cursor["rankTime"])} if cursor else set()
    feed, box = request.get("feed"), request.get("box")
    source = f"box={box}" if box is not None else f"feed={feed or 'inbox'}"
    pages = 0
    while True:
        current = {**request, "cursor": cursor}
        try:
            try:
                page = call(current)
            except ValueError as error:
                if current.get("pages", 1) == 1 or str(error) not in (
                    "browser_call_timed_out", "messenger_request_failed (100000)",
                ):
                    raise
                page = call({**current, "pages": 1})
        except (OSError, ValueError) as error:
            if str(error) in STOP_ERRORS:
                raise
            raise ValueError(f"{error} after {pages} pages; {source} resume_cursor={json.dumps(cursor)}") from error
        if ((feed in ("done", "expired") or box is not None)
                and (page.get("feed") != (feed or "inbox") or page.get("box") != box)):
            raise ValueError("service_feed_scope_unavailable")
        cursor = page["next_cursor"]
        batch = page.get("cursors", [cursor] if cursor else [])
        if cursor is not None and (not batch or batch[-1] != cursor):
            raise ValueError(f"feed_batch_cursor_mismatch after {pages} pages")
        for marker in batch:
            key = (marker["id"], marker["rankTime"])
            if key in cursors:
                raise ValueError("pagination_cursor_repeated")
            cursors.add(key)
        count = len(batch) + (cursor is None)
        pages += count
        yield page, count
        if cursor is None:
            return


def feed_catalogue_pages(call, request, *, include_folded=True):
    page_limit = request.get("limit")

    def read_page(query):
        nonlocal page_limit
        if page_limit != query.get("limit"):
            query = {**query, "limit": page_limit}
        try:
            return call(query)
        except ValueError as error:
            if type(page_limit) is not int or page_limit <= FEED_FALLBACK_LIMIT or str(error) not in FEED_LARGE_PAGE_ERRORS:
                raise
            page_limit = FEED_FALLBACK_LIMIT
            return call({**query, "limit": page_limit})

    if any(request.get(key) is not None for key in ("feed", "box", "cursor")):
        yield from feed_page_range(read_page, request)
        return
    boxes = {}
    expanded = False
    for page, count in feed_page_range(read_page, request):
        expanded |= "box_ids" in page
        if include_folded:
            boxes.update(dict.fromkeys(page.get("box_ids", ())))
        yield page, count
    if expanded:
        if include_folded:
            for box in boxes:
                yield from feed_page_range(read_page, {**request, "box": box})
        for feed in (("done", "expired") if include_folded else ("done",)):
            yield from feed_page_range(read_page, {**request, "feed": feed})


def feed_snapshot(call, *, include_folded=True):
    chats = {}
    threads = set()
    request = {"method": "chats", "limit": FEED_PAGE_LIMIT, "pages": 10, "include_threads": True}
    for page, _ in feed_catalogue_pages(call, request, include_folded=include_folded):
        for row in page["chats"]:
            chats.setdefault(row["id"], row)
        threads.update((ref["chat"], ref["thread"]) for ref in page["thread_refs"])
    return chats, threads


def initialize_account(db, scope, selected_chat=None, legacy_state=None):
    existing = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watched_account'").fetchone()
    if not existing and db.execute("SELECT 1 FROM message_watch LIMIT 1").fetchone():
        raise ValueError("account_checkpoint_requires_a_separate_state_file")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS watched_account (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            scope TEXT NOT NULL,
            initialized INTEGER NOT NULL DEFAULT 0,
            push_subscription TEXT,
            acknowledged_batch TEXT
        );
        CREATE TABLE IF NOT EXISTS unread_state (
            chat_id TEXT PRIMARY KEY,
            fields TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS account_outbox (
            sequence INTEGER PRIMARY KEY,
            payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_change_seen (
            event_id TEXT PRIMARY KEY NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_push_batch (
            batch_id TEXT PRIMARY KEY NOT NULL,
            events TEXT NOT NULL,
            during_baseline INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_history (
            chat_id TEXT PRIMARY KEY,
            target_position INTEGER NOT NULL,
            retry_at REAL NOT NULL DEFAULT 0,
            access_denied INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS thread_groups (
            chat_id TEXT PRIMARY KEY NOT NULL
        );
        CREATE TABLE IF NOT EXISTS thread_scan (
            chat_id TEXT PRIMARY KEY,
            before_position INTEGER,
            ready INTEGER NOT NULL DEFAULT 0,
            baselined INTEGER NOT NULL DEFAULT 0,
            by_position INTEGER NOT NULL DEFAULT 1,
            next_at REAL NOT NULL DEFAULT 0,
            failed INTEGER NOT NULL DEFAULT 0,
            catalog_head TEXT,
            catalog_verified_at REAL NOT NULL DEFAULT 0,
            refresh_after TEXT,
            fallback_used INTEGER NOT NULL DEFAULT 0,
            scan_top INTEGER
        );
        CREATE TABLE IF NOT EXISTS catalogued_thread (
            stream TEXT PRIMARY KEY NOT NULL
        );
    """)
    with db:
        row = db.execute("SELECT scope FROM watched_account WHERE singleton = 1").fetchone()
        if row and row[0] != scope:
            raise ValueError("account_checkpoint_belongs_to_another_account")
        account_columns = {column[1] for column in db.execute("PRAGMA table_info(watched_account)")}
        for name in ("push_subscription", "acknowledged_batch"):
            if name not in account_columns:
                db.execute(f"ALTER TABLE watched_account ADD COLUMN {name} TEXT")
        history_columns = {column[1] for column in db.execute("PRAGMA table_info(pending_history)")}
        if "access_denied" not in history_columns:
            db.execute("ALTER TABLE pending_history ADD COLUMN access_denied INTEGER NOT NULL DEFAULT 0")
        columns = {column[1] for column in db.execute("PRAGMA table_info(thread_scan)")}
        for name, definition in (
            ("catalog_head", "TEXT"),
            ("catalog_verified_at", "REAL NOT NULL DEFAULT 0"),
            ("refresh_after", "TEXT"),
            ("fallback_used", "INTEGER NOT NULL DEFAULT 0"),
            ("scan_top", "INTEGER"),
        ):
            if name not in columns:
                db.execute(f"ALTER TABLE thread_scan ADD COLUMN {name} {definition}")
        if row is None:
            db.execute("INSERT INTO watched_account (singleton, scope) VALUES (1, ?)", (scope,))
            with legacy_checkpoint(legacy_state) as previous:
                if previous is not None:
                    db.executemany("INSERT INTO message_watch VALUES (?, ?)", previous.execute(
                        "SELECT chat_id, last_position FROM message_watch WHERE chat_id = ?", (selected_chat,),
                    ))
                    db.executemany(
                        "INSERT INTO message_outbox (chat_id, message_id, position) VALUES (?, ?, ?)",
                        previous.execute(
                            "SELECT chat_id, message_id, position FROM message_outbox WHERE chat_id = ?",
                            (selected_chat,),
                        ),
                    )
        db.execute("UPDATE watched_account SET push_subscription = COALESCE(push_subscription, ?)", (uuid4().hex,))


def store_account_event(db, event):
    db.execute("INSERT INTO account_outbox (payload) VALUES (?)", (json.dumps(event),))


def queue_event(db, kind, chat, thread=None, **fields):
    event = {"event_id": uuid4().hex, "type": kind, "chat_id": chat, **fields}
    if thread is not None:
        event["thread_id"] = thread
    store_account_event(db, event)


def queue_message_update(db, event):
    change = next((kind for field, kind in MESSAGE_CHANGES if event.get(field) is True), None)
    message = event.get("message_id")
    if change is None or not isinstance(message, str) or not message:
        return
    updated = event.get("updated_at")
    if type(updated) is not int or updated < 0:
        updated = None
    revision = f"edited/{updated or 0}" if change == "edited" else change
    event_id = f"message.updated/{event['chat_id']}/{message}/{revision}"
    if not db.execute("INSERT OR IGNORE INTO message_change_seen VALUES (?)", (event_id,)).rowcount:
        return
    fields = {key: event[key] for key in ("chat_id", "message_id", "position", "thread_id", "thread_position") if key in event}
    flags = {field: event.get(field) for field, _ in MESSAGE_CHANGES}
    store_account_event(db, {"type": "message.updated", "event_id": event_id, "change": change,
                             "updated_at": updated, **fields, **flags})


def is_thread_group(db, chat):
    return db.execute("SELECT 1 FROM thread_groups WHERE chat_id = ?", (chat,)).fetchone() is not None


def record_history_mode(db, chat, mode):
    if mode == "threads":
        db.execute("INSERT OR IGNORE INTO thread_groups VALUES (?)", (chat,))
        db.execute("DELETE FROM pending_history WHERE chat_id = ?", (chat,))
    elif mode == "messages":
        db.execute("DELETE FROM thread_groups WHERE chat_id = ?", (chat,))


def queue_history(db, chat, target, thread=None):
    minimum = -1 if thread is not None else 0
    if type(target) is not int or target < minimum:
        return False
    if thread is None and is_thread_group(db, chat):
        return False
    key = stream_key(chat, thread)
    return db.execute("""
        INSERT INTO pending_history (chat_id, target_position)
        SELECT ?, ?
        WHERE ? > COALESCE((SELECT last_position FROM message_watch WHERE chat_id = ?), ?)
        ON CONFLICT(chat_id) DO UPDATE SET
            target_position = max(pending_history.target_position, excluded.target_position)
    """, (key, target, target, key, minimum - 1)).rowcount > 0


def record_previews(db, previews, baseline=False, thread_previews=False):
    for preview in previews:
        thread = preview["id"] if thread_previews else None
        chat = preview["chat_id"] if thread_previews else preview["id"]
        key = stream_key(chat, thread)
        row = db.execute("SELECT fields FROM unread_state WHERE chat_id = ?", (key,)).fetchone()
        before = json.loads(row[0]) if row else None
        after = {field: preview.get(field) for field in UNREAD_FIELDS}
        after.update((field, preview[field]) for field in UNREAD_COUNT_DETAILS if field in preview)
        if before is not None:
            for field in UNREAD_FIELDS:
                if after[field] is None:
                    after[field] = before.get(field)
            if thread_previews and "unread_count_source" in preview:
                after["unread_count"] = preview.get("unread_count")
            elif preview.get("unread_count") is None and "unread_count_source" in before:
                after["unread_count_source"] = before["unread_count_source"]
            old_position_count = before.get("unread_count_by_position")
            position_count = after.get("unread_count_by_position")
            unread_changed = any(before.get(field) != after[field] for field in UNREAD_FIELDS)
            if unread_changed or (old_position_count is not None and position_count is not None
                                  and old_position_count != position_count):
                queue_event(db, "unread.changed", chat, thread, before=before, after=after)
        if before != after:
            db.execute("""
                INSERT INTO unread_state VALUES (?, ?)
                ON CONFLICT(chat_id) DO UPDATE SET fields = excluded.fields
            """, (key, json.dumps(after)))
        if not thread_previews:
            record_history_mode(db, chat, preview.get("history_mode"))
        head = preview.get("last_message_position")
        if baseline and type(head) is int and head >= (-1 if thread_previews else 0):
            if thread_previews or not is_thread_group(db, chat):
                saved = db.execute("INSERT OR IGNORE INTO message_watch VALUES (?, ?)", (key, head))
                if saved.rowcount:
                    continue
        queue_history(db, chat, head, thread)


def read_chat_previews(call, ids, *, include_history_head=False):
    previews = {}
    for offset in range(0, len(ids), 50):
        batch = ids[offset:offset + 50]
        request = {"method": "chat_previews", "ids": batch}
        if include_history_head:
            request["include_history_head"] = True
        result = call(request)
        previews.update((row["id"], row) for row in result["chats"] if row.get("id") in batch)
    return previews


def read_scoped_chat(call, chat):
    preview = read_chat_previews(call, [chat], include_history_head=True).get(chat)
    if preview is None:
        raise ValueError("messenger_chat_unavailable")
    if preview.get("history_mode") not in ("messages", "threads"):
        raise ValueError("messenger_build_unsupported")
    return preview


def read_thread_previews(call, refs):
    pairs = [{"chat": chat, "thread": thread} for chat, thread in sorted(refs)]
    previews = {}
    for offset in range(0, len(pairs), 50):
        result = call({"method": "thread_previews", "threads": pairs[offset:offset + 50]})
        for row in result["threads"]:
            key = (row["chat_id"], row["id"])
            if key in refs:
                previews[key] = row
    return previews


def reconcile_feed(db, call, selected_chat=None, *, receive_during_scan=None):
    refresh_at = time.monotonic() + PUSH_REFRESH_SECONDS
    recovery_detected = False

    def capture():
        nonlocal refresh_at, recovery_detected
        pushes = receive_during_scan()
        recovery_detected = recovery_detected or subscription_needs_reconciliation(pushes)
        refresh_at = time.monotonic() + PUSH_REFRESH_SECONDS

    def snapshot_call(request):
        if receive_during_scan is not None and time.monotonic() >= refresh_at:
            capture()
        return call(request)

    if selected_chat is None:
        # Live account monitoring excludes folded chat boxes and expired folded feeds from stats and analysis.
        snapshot, listed_threads = feed_snapshot(snapshot_call, include_folded=False)
        catalog_chats = snapshot
    else:
        snapshot = {selected_chat: read_scoped_chat(snapshot_call, selected_chat)}
        listed_threads = set()
        catalog_chats = (selected_chat,)
    known = {
        tuple(key.split("/", 1))
        for key, in db.execute("""
            SELECT chat_id FROM (
                SELECT chat_id FROM message_watch UNION SELECT chat_id FROM pending_history
            ) WHERE instr(chat_id, '/') > 0 AND chat_id NOT IN (SELECT stream FROM catalogued_thread)
        """)
    }
    refs = known | listed_threads
    threads = read_thread_previews(snapshot_call, refs)
    baseline = not db.execute("SELECT initialized FROM watched_account WHERE singleton = 1").fetchone()[0]
    if baseline and receive_during_scan is not None:
        capture()
    with db:
        record_previews(db, snapshot.values(), baseline)
        record_previews(db, threads.values(), baseline=baseline, thread_previews=True)
        db.executemany("""
            INSERT INTO thread_scan (chat_id) VALUES (?)
            ON CONFLICT(chat_id) DO UPDATE SET next_at = 0 WHERE thread_scan.ready = 0
        """, [(chat,) for chat in catalog_chats])
        db.execute("UPDATE watched_account SET initialized = 1 WHERE singleton = 1")
    pending = db.execute("SELECT count(*) FROM pending_history").fetchone()[0]
    kind = "baseline" if baseline else "reconciled"
    print(
        f"account_watch {kind} chats={len(snapshot)} pending={pending} "
        f"feed_threads={len(listed_threads)} threads={len(threads)} missing_threads={len(refs) - len(threads)}",
        file=sys.stderr, flush=True,
    )
    return recovery_detected


def record_pushes(db, call, events, selected_chat=None, *, batch_id=None, during_baseline=False):
    if selected_chat is not None:
        events = [event for event in events if event["chat_id"] == selected_chat]
    if not events:
        if batch_id is not None:
            with db:
                db.execute("DELETE FROM pending_push_batch WHERE batch_id = ?", (batch_id,))
        return
    ids = list(dict.fromkeys(event["chat_id"] for event in events))
    # Read the current preview. A delayed push may contain an older unread count.
    previews = read_chat_previews(call, ids) if selected_chat is None else {}
    threads = read_thread_previews(call, {
        (event["chat_id"], event["thread_id"]) for event in events if event.get("thread_id")
    })
    with db:
        record_previews(db, previews.values())
        record_previews(db, threads.values(), thread_previews=True)
        db.executemany("INSERT OR IGNORE INTO thread_scan (chat_id) VALUES (?)", [(chat,) for chat in ids])
        for event in events:
            chat, thread = event["chat_id"], event.get("thread_id")
            if event["type"] == "message.pushed":
                queue_message_update(db, event)
                queued = queue_history(db, chat, event["position"])
                if thread:
                    queued = queue_history(db, chat, event.get("thread_position"), thread) or queued
                elif is_thread_group(db, chat):
                    # Look up the topic when the push does not identify it.
                    db.execute("""
                        UPDATE thread_scan SET next_at = 0
                        WHERE chat_id = ? AND ready = 0 AND failed = 0
                    """, (chat,))
                if during_baseline and not queued and event.get("event_id") and event.get("message_id"):
                    # An observed push can already be included in the first history checkpoint.
                    store_account_event(db, event)
            elif event["type"] == "thread.preview_pushed":
                queue_history(db, chat, event.get("last_message_position"), thread)
        if batch_id is not None:
            db.execute("DELETE FROM pending_push_batch WHERE batch_id = ?", (batch_id,))


def receive_pushes(db, call, drain):
    acknowledged, initialized = db.execute(
        "SELECT acknowledged_batch, initialized FROM watched_account WHERE singleton = 1"
    ).fetchone()
    request = drain if acknowledged is None else {**drain, "acknowledged_batch": acknowledged}
    pushes = call(request)
    batch = pushes.get("batch_id")
    if batch is not None and batch == acknowledged:
        return pushes
    with db:
        if pushes["events"]:
            db.execute("INSERT OR IGNORE INTO pending_push_batch VALUES (?, ?, ?)",
                       (batch or uuid4().hex, json.dumps(pushes["events"]), int(not initialized)))
        if pushes["dropped"]:
            event = {"type": "watch.gap", "event_id": f"watch.gap/{batch or uuid4().hex}", "dropped": pushes["dropped"]}
            if "chat" in drain:
                event["chat_id"] = drain["chat"]
            store_account_event(db, event)
        if batch is not None:
            db.execute("UPDATE watched_account SET acknowledged_batch = ? WHERE singleton = 1", (batch,))
    return pushes


def process_pending_pushes(db, call, selected_chat):
    batches = db.execute(
        "SELECT batch_id, events, during_baseline FROM pending_push_batch ORDER BY rowid LIMIT 4"
    ).fetchall()
    for batch, events, during_baseline in batches:
        record_pushes(db, call, json.loads(events), selected_chat,
                      batch_id=batch, during_baseline=bool(during_baseline))


def subscription_needs_reconciliation(pushes):
    return bool(pushes and (pushes["started"] or pushes["dropped"] or pushes.get("recovery")))


def defer_thread_scan(db, chat, failed, error, before=None):
    denied = history_access_denied(error)
    if not failed:
        fields = {"reason": "access_denied"} if denied else {}
        queue_event(db, "watch.chat_gap", chat, operation="threads", position=before, error=error, **fields)
    delay = HISTORY_ACCESS_RETRY_SECONDS if denied else THREAD_RETRY_SECONDS
    db.execute("UPDATE thread_scan SET next_at = ?, failed = 1 WHERE chat_id = ?",
               (time.time() + delay, chat))


def catalog_head_key(head):
    if not isinstance(head.get("id"), str) or not head["id"]:
        if head.get("history_mode") == "messages" and head["position"] is None:
            message = head.get("last_message_id")
            position = head.get("last_message_position")
            if isinstance(message, str) and message and type(position) is int and position >= 0:
                return json.dumps(["timeline", message, position])
        return None
    return json.dumps([head["id"], head["position"], head.get("history_mode"),
                       head.get("last_thread_id"), head.get("last_thread_position")])


def read_catalog_heads(call, ids):
    try:
        return call({"method": "thread_heads", "ids": ids})["heads"]
    except ValueError as error:
        if len(ids) <= 50 or str(error) != "invalid_preview_chat_ids":
            raise
    # Older versions of the running service accept only 50 IDs.
    heads = []
    for offset in range(0, len(ids), 50):
        batch = ids[offset:offset + 50]
        heads.extend(call({"method": "thread_heads", "ids": batch})["heads"])
    return heads


def schedule_thread_scans(db, call):
    candidates = db.execute("""
        SELECT chat_id, failed, baselined, catalog_head, catalog_verified_at FROM thread_scan
        WHERE ready = 0 AND next_at <= ? ORDER BY next_at, rowid LIMIT ?
    """, (time.time(), THREAD_HEAD_BATCH_SIZE)).fetchall()
    if not candidates:
        return
    try:
        heads = read_catalog_heads(call, [row[0] for row in candidates])
    except (OSError, ValueError) as error:
        if str(error) in STOP_ERRORS:
            raise
        with db:
            db.executemany("UPDATE thread_scan SET next_at = ? WHERE chat_id = ?",
                           [(time.time() + THREAD_RETRY_SECONDS, row[0]) for row in candidates])
        print(f"account_watch thread heads pending after {error}", file=sys.stderr, flush=True)
        return

    heads_by_chat = {head["chat_id"]: head for head in heads}
    now = time.time()
    with db:
        for chat, failed, baselined, saved_head, verified_at in candidates:
            head = heads_by_chat.get(chat)
            if head is None:
                defer_thread_scan(db, chat, failed, "messenger_thread_head_unavailable")
                continue
            record_history_mode(db, chat, head.get("history_mode"))
            position = head["position"]
            if position == -1:
                db.execute("""
                    UPDATE thread_scan SET baselined = 1, next_at = ?, failed = 0,
                        catalog_head = NULL, catalog_verified_at = 0, refresh_after = NULL
                    WHERE chat_id = ?
                """, (now + THREAD_RECHECK_SECONDS, chat))
                continue
            positional = type(position) is int and position >= 0
            current_head = catalog_head_key(head)
            # A desktop mirror can evict discussions without changing the head.
            # Enumerate its current rows instead of refreshing every historical ID.
            if head.get("catalog_scope") != "local" and baselined and current_head is not None and current_head == saved_head and (
                0 <= now - verified_at < THREAD_RESCAN_SECONDS
                and (not positional or db.execute("SELECT 1 FROM catalogued_thread WHERE stream = ?",
                                                  (stream_key(chat, head["id"]),)).fetchone())
            ):
                db.execute("UPDATE thread_scan SET ready = 1, refresh_after = '', failed = 0 WHERE chat_id = ?", (chat,))
                continue
            unverified_baseline = verified_at == 0 and head.get("id") is None and (
                (head.get("history_mode") == "threads" and position == 0)
                or (head.get("history_mode") == "messages" and position is None)
            )
            db.execute("""
                UPDATE thread_scan SET ready = 1, before_position = NULL, refresh_after = NULL, scan_top = NULL,
                    catalog_head = ?, fallback_used = 0, by_position = CASE WHEN ? THEN by_position ELSE 0 END,
                    baselined = CASE WHEN ? THEN 0 ELSE baselined END
                WHERE chat_id = ?
            """, (current_head, positional and not is_thread_group(db, chat), unverified_baseline, chat))


def try_alternate_thread_list(db, chat, by_position, fallback_used):
    if fallback_used or (not by_position and not is_thread_group(db, chat)):
        return False
    # Restart when changing listing methods because they can use different cursors.
    db.execute("""
        UPDATE thread_scan SET by_position = ?, fallback_used = 1, before_position = NULL, scan_top = NULL, next_at = ?
        WHERE chat_id = ?
    """, (int(not by_position), time.time(), chat))
    return True


def refresh_known_threads(db, call, chat, after, failed):
    # The slash and zero bound this chat's keys in the binary-sorted primary index.
    streams = [key for key, in db.execute("""
        SELECT stream FROM catalogued_thread
        WHERE stream > ? AND stream < ? ORDER BY stream LIMIT 51
    """, (after or f"{chat}/", f"{chat}0"))]
    refs = {tuple(key.split("/", 1)) for key in streams[:50]}
    try:
        previews = read_thread_previews(call, refs)
    except (OSError, ValueError) as error:
        if str(error) in STOP_ERRORS:
            raise
        with db:
            defer_thread_scan(db, chat, failed, str(error))
        return

    missing = len(refs) - len(previews)
    now = time.time()
    with db:
        record_previews(db, previews.values(), thread_previews=True)
        if missing and not failed:
            queue_event(db, "watch.chat_gap", chat, operation="threads",
                        error="thread_previews_incomplete", missing_threads=missing)
        failed = int(bool(failed or missing))
        if len(streams) > 50:
            db.execute("UPDATE thread_scan SET refresh_after = ?, next_at = ?, failed = ? WHERE chat_id = ?",
                       (streams[49], now, failed, chat))
        else:
            db.execute("""
                UPDATE thread_scan SET ready = 0, refresh_after = NULL, next_at = ?, failed = ?
                WHERE chat_id = ?
            """, (now + THREAD_RECHECK_SECONDS, failed, chat))


def finish_thread_scan(db, chat):
    now = time.time()
    db.execute("""
        UPDATE thread_scan SET before_position = NULL, scan_top = NULL, ready = 0, baselined = 1,
            next_at = ?, failed = 0, catalog_verified_at = ?
        WHERE chat_id = ?
    """, (now + THREAD_RECHECK_SECONDS, now, chat))


def scan_thread_catalog(db, call):
    schedule_thread_scans(db, call)
    row = db.execute("""
        SELECT chat_id, before_position, baselined, by_position, failed, refresh_after, fallback_used, scan_top
        FROM thread_scan WHERE ready = 1 AND next_at <= ? ORDER BY next_at, rowid LIMIT 1
    """, (time.time(),)).fetchone()
    if row is None:
        return
    chat, before, baselined, by_position, failed, refresh_after, fallback_used, top = row
    if refresh_after is not None:
        refresh_known_threads(db, call, chat, refresh_after, failed)
        return
    request = {"method": "threads", "chat": chat, "before": before, "limit": 50, "by_position": bool(by_position)}
    if not by_position:
        request["pages"] = 5
    try:
        page = call(request)
        incomplete = page.get("data_complete") is not True or bool(page["missing_positions"])
        if any(thread.get("chat_id") != chat for thread in page["items"]):
            raise ValueError("thread_list_scope_mismatch")
        cursor = page["next_before"]
        if cursor is not None and (type(cursor) is not int or cursor < 1 or (before is not None and cursor >= before)):
            raise ValueError("thread_list_cursor_did_not_advance")
    except (OSError, ValueError) as error:
        if str(error) in STOP_ERRORS:
            raise
        if not by_position and before is not None and str(error).startswith(HISTORY_START_ERROR):
            # The discussions found so far cover the part of the timeline this account can read.
            with db:
                finish_thread_scan(db, chat)
            return
        with db:
            if str(error) in {
                "thread_positions_unavailable", "thread_channel_list_unavailable", "messenger_thread_head_unavailable",
                "thread_not_in_chat_or_unavailable", "thread_list_incomplete",
            } and try_alternate_thread_list(db, chat, by_position, fallback_used):
                return
            defer_thread_scan(db, chat, failed, str(error), before)
        return

    if not by_position:
        if top is None:
            newest = page.get("history_max_position")
            top = newest if before is None and type(newest) is int else before
        if cursor is not None and top is not None and top - cursor >= CATALOG_TIMELINE_WINDOW:
            cursor = None

    with db:
        for thread in page["items"]:
            key = stream_key(chat, thread["id"])
            known = baselined or db.execute("""
                SELECT 1 FROM unread_state WHERE chat_id = ?
                UNION ALL SELECT 1 FROM message_watch WHERE chat_id = ?
                UNION ALL SELECT 1 FROM pending_history WHERE chat_id = ? LIMIT 1
            """, (key, key, key)).fetchone()
            record_previews(db, [thread], baseline=not known, thread_previews=True)
            db.execute("INSERT OR IGNORE INTO catalogued_thread VALUES (?)", (key,))
        if incomplete:
            if not try_alternate_thread_list(db, chat, by_position, fallback_used):
                defer_thread_scan(db, chat, failed, "thread_list_incomplete", before)
        elif cursor is None:
            finish_thread_scan(db, chat)
        else:
            db.execute("UPDATE thread_scan SET before_position = ?, scan_top = ?, next_at = ?, failed = 0 WHERE chat_id = ?",
                       (cursor, top, time.time(), chat))


def record_history_gap(db, chat, position, thread=None):
    if store_history_gap(db, stream_key(chat, thread), position):
        queue_event(db, "watch.chat_gap", chat, thread, operation="messages", position=position,
                    error="history_position_unverified")


def recover_history(db, call, limit, scans, *, include_message=False):
    # Rotate between conversations so a busy one cannot delay another's callback.
    pending = db.execute("""
        SELECT chat_id, target_position, retry_at, access_denied FROM pending_history
        WHERE retry_at <= ? ORDER BY retry_at, rowid
    """, (time.time(),)).fetchall()
    for key in scans.keys() - {row[0] for row in pending}:
        scans.pop(key)
    for key, target, retry_at, was_denied in pending:
        if key in scans:
            continue
        chat, _, topic = key.partition("/")
        thread = topic or None
        request = {"method": "messages", "chat": chat, "limit": limit}
        if thread is not None:
            request["thread"] = thread

        def fetch(before, request=request):
            return fetch_timeline_page({**request, "before": before}, call)

        def record_gap(position, chat=chat, thread=thread):
            record_history_gap(db, chat, position, thread)

        scan = poll_history(db, chat, fetch, initial=-2 if thread else -1, thread_id=thread,
                            include_message=include_message, record_gap=record_gap)
        scans[key] = (scan, target, retry_at, was_denied)

    for key in list(scans)[:4]:
        scan, target, retry_at, was_denied = scans.pop(key)
        chat, _, topic = key.partition("/")
        try:
            try:
                next(scan)
            except StopIteration as result:
                reached = result.value
                if reached < target:
                    raise ValueError("history_has_not_reached_observed_position") from None
                with db:
                    db.execute("DELETE FROM pending_history WHERE chat_id = ? AND target_position <= ?", (key, reached))
            else:
                scans[key] = (scan, target, retry_at, was_denied)
        except ValueError as error:
            if str(error) in STOP_ERRORS:
                raise
            denied = history_access_denied(error)
            delay = HISTORY_ACCESS_RETRY_SECONDS if denied else HISTORY_RETRY_SECONDS
            with db:
                if retry_at == 0 or (denied and not was_denied):
                    fields = {"operation": "messages", "reason": "access_denied"} if denied else {}
                    queue_event(db, "watch.chat_gap", chat, topic or None, position=target, error=str(error), **fields)
                db.execute("UPDATE pending_history SET retry_at = ?, access_denied = ? WHERE chat_id = ?",
                           (time.time() + delay, denied, key))


def recover_unverified_history(db, call, *, include_message=False, stream=None):
    pending = db.execute("""
        SELECT chat_id, position FROM unverified_history
        WHERE retry_at <= ? AND (? IS NULL OR chat_id = ?) ORDER BY retry_at, rowid LIMIT 1
    """, (time.time(), stream, stream)).fetchone()
    if pending is None:
        return
    key, position = pending
    chat, _, thread = key.partition("/")
    query = {"method": "messages", "chat": chat, "before": position + 1, "limit": 1}
    if thread:
        query["thread"] = thread
    try:
        page = call(query)
        rows = page["items"]
        if thread and (page.get("history_max_position") != position or not reusable_page(query, page)):
            raise ValueError("history_position_unverified")
        messages = [row for row in rows if type(row["position"]) is int and row["position"] == position
                    and isinstance(row["message"], dict)]
        unavailable = thread and str(position) in {str(pos) for pos in page.get("invalid_positions", [])}
        if (page.get("data_complete") is not True or page["missing_positions"]
                or (not thread and len(rows) != 1) or (len(messages) != 1 and not unavailable)):
            raise ValueError("history_position_unverified")
    except (OSError, ValueError) as error:
        if str(error) in STOP_ERRORS:
            raise
        delay = HISTORY_ACCESS_RETRY_SECONDS if history_access_denied(error) else HISTORY_RETRY_SECONDS
        with db:
            db.execute("UPDATE unverified_history SET retry_at = ? WHERE chat_id = ? AND position = ?",
                       (time.time() + delay, key, position))
        return

    with db:
        removed = db.execute("DELETE FROM unverified_history WHERE chat_id = ? AND position = ?", pending)
        if removed.rowcount and messages:
            message = messages[0]
            body = json.dumps(message["message"]) if include_message else None
            store_history_messages(db, key, [(message["id"], position, body)])


def read_edit_message(lookup, event):
    revision = event.get("updated_at")
    if type(revision) is not int or revision <= 0:
        return None
    try:
        row = lookup({"method": "message", "chat": event["chat_id"], "id": event["message_id"]})
    except (OSError, ValueError) as error:
        if str(error) in STOP_ERRORS:
            raise
        return None
    if not isinstance(row, dict):
        return None
    message = row.get("message")
    if (row.get("chat_id") != event["chat_id"] or row.get("id") != event["message_id"]
            or not isinstance(message, dict) or str(message.get("updated_at")) != str(revision)):
        return None
    if event.get("thread_id") and str(message.get("thread_id")) != event["thread_id"]:
        return None
    # The push supplies the change kind. The read supplies the snapshot for that timestamp.
    if message.get("is_recalled") or message.get("is_deleted"):
        return None
    return message


def deliver_account(db, deliver, *, message_lookup=None):
    deliver_pending(db, None, deliver, include_message=message_lookup is not None)
    rows = db.execute("SELECT sequence, payload FROM account_outbox ORDER BY sequence").fetchall()
    for sequence, payload in rows:
        event = json.loads(payload)
        if message_lookup is None:
            event.pop("message", None)
        elif event.get("type") == "message.updated" and event.get("change") == "edited" and "message" not in event:
            event["message"] = read_edit_message(message_lookup, event)
            with db:
                db.execute("UPDATE account_outbox SET payload = ? WHERE sequence = ?", (json.dumps(event), sequence))
        deliver(event)
        with db:
            db.execute("DELETE FROM account_outbox WHERE sequence = ?", (sequence,))


def inspect_watch_state(path, selected_chat=None, include_unread=False):
    with closing(open_checkpoint_reader(path)) as db:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watched_account'").fetchone():
            raise ValueError("watch_state_has_no_catalogue")
        account = db.execute("SELECT scope, initialized FROM watched_account WHERE singleton = 1").fetchone()
        if account is None:
            raise ValueError("watch_state_account_unavailable")
        watched_chat = account[0].partition("/chat/")[2] or None
        if selected_chat is not None and watched_chat != selected_chat:
            raise ValueError("watch_state_chat_mismatch")

        total, completed, active, failed = db.execute("""
            SELECT count(*), COALESCE(sum(baselined), 0), COALESCE(sum(ready), 0), COALESCE(sum(failed), 0)
            FROM thread_scan
        """).fetchone()
        columns = {column[1] for column in db.execute("PRAGMA table_info(thread_scan)")}
        refreshing = 0
        if "refresh_after" in columns:
            refreshing = db.execute("""
                SELECT count(*) FROM thread_scan WHERE ready = 1 AND refresh_after IS NOT NULL
            """).fetchone()[0]
        known = db.execute("SELECT count(*) FROM catalogued_thread").fetchone()[0]
        history = db.execute("SELECT count(*) FROM pending_history").fetchone()[0]
        gap_table = db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unverified_history'").fetchone()
        positions = db.execute("SELECT count(*) FROM unverified_history").fetchone()[0] if gap_table else 0
        callbacks = db.execute("""
            SELECT (SELECT count(*) FROM message_outbox) + (SELECT count(*) FROM account_outbox)
        """).fetchone()[0]

        unread = {"conversations": 0, "discussions": 0, "unknown_counts": 0}
        if include_unread:
            unread["items"] = []
        for stream, fields in db.execute("SELECT chat_id, fields FROM unread_state ORDER BY chat_id"):
            fields = json.loads(fields)
            count = fields.get("unread_count")
            if type(count) is not int or count < 0:
                unread["unknown_counts"] += 1
                continue
            if count == 0:
                continue
            chat, _, thread = stream.partition("/")
            unread["discussions" if thread else "conversations"] += 1
            if include_unread:
                item = {**fields, "chat_id": chat}
                if thread:
                    item["thread_id"] = thread
                unread["items"].append(item)

    return {
        "scope": "chat" if watched_chat else "account",
        **({"chat_id": watched_chat} if watched_chat else {}),
        "initialized": bool(account[1]),
        "catalogues": {
            "tracked": total, "initial_done": completed, "initial_pending": total - completed,
            "discovering": active - refreshing, "refreshing": refreshing, "retry": failed,
            "known_discussions": known,
        },
        "unread": unread,
        "pending": {"history_streams": history, "history_positions": positions, "callbacks": callbacks},
    }


def watch_account(path, query, deliver, limit, interval, selected_chat=None, legacy_state=None, *, include_message=False):
    scope = query({"method": "account"})["scope"]

    def call(request):
        return query({**request, "scope": scope})

    idle_ms = int(min(2_147_483_647, max(120_000, interval * 2_000 + 5_000)))
    drain = {"method": "push_drain", "idle_ms": idle_ms, "retain_batch": True}
    checkpoint_scope = scope
    if selected_chat is not None:
        drain["chat"] = selected_chat
        checkpoint_scope = f"{scope}/chat/{selected_chat}"
    with lock_state(path), closing(open_checkpoint(path)) as db:
        initialize_account(db, checkpoint_scope, selected_chat, legacy_state)
        subscription, = db.execute("SELECT push_subscription FROM watched_account WHERE singleton = 1").fetchone()
        drain["subscription"] = subscription
        reconcile = True
        subscribed = False
        retained = False
        next_delivery = 0
        scans = {}

        def receive():
            nonlocal subscribed, retained
            pushes = receive_pushes(db, call, drain)
            subscribed = True
            retained = retained or pushes.get("retained") is True
            return pushes

        try:
            while True:
                delay = interval
                try:
                    pushes = receive()
                    if reconcile or subscription_needs_reconciliation(pushes):
                        reconcile = reconcile_feed(db, call, selected_chat, receive_during_scan=receive)
                    elif selected_chat is not None:
                        preview = read_scoped_chat(call, selected_chat)
                        with db:
                            record_previews(db, [preview])
                    process_pending_pushes(db, call, selected_chat)
                    recover_history(db, call, limit, scans, include_message=include_message)
                except (OSError, ValueError) as error:
                    reason = str(error)
                    if reason in STOP_ERRORS or reason == "pagination_cursor_repeated" or (
                        selected_chat is not None and reason == "messenger_chat_unavailable"
                    ):
                        raise
                    reconcile = True
                    delay = max(interval, 5)
                    print(f"account_watch retrying after {error}", file=sys.stderr, flush=True)
                if time.monotonic() >= next_delivery:
                    try:
                        deliver_account(db, deliver, message_lookup=call if include_message else None)
                    except OSError as error:
                        next_delivery = time.monotonic() + 5
                        print(f"account_watch callback pending after {error}", file=sys.stderr, flush=True)
                if not reconcile:
                    recover_unverified_history(db, call, include_message=include_message)
                    scan_thread_catalog(db, call)
                time.sleep(delay)
        finally:
            if subscribed and not retained:
                try:
                    query({"method": "push_stop", "subscription": subscription})
                except (OSError, ValueError):
                    pass
