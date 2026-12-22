"""Durable polling for new messages in an explicitly selected conversation."""

from contextlib import closing, contextmanager, nullcontext
import json
import os
import sqlite3
from tempfile import SpooledTemporaryFile
import time


HISTORY_RETRY_SECONDS = 15


class UnverifiedHistoryPosition(ValueError):
    def __init__(self, position, *, at_head=False):
        self.position = position
        self.at_head = at_head
        super().__init__(f"history_position_unverified position={position}")


def history_access_denied(error):
    return str(error).partition(" ")[0] == "messenger_history_access_denied"


def history_pages(fetch, watermark, first_position, *, remember_message=None, remember_gap=None):
    """Yield between requests while walking from the head to the checkpoint."""
    before = None
    newest = watermark if watermark is not None else first_position
    messages = {}
    while True:
        try:
            page = fetch(before)
        except UnverifiedHistoryPosition as error:
            missing_head = before is None and error.at_head
            if remember_gap is None or watermark is None or (not missing_head and before != error.position + 1):
                raise
            if error.position <= watermark:
                break
            if missing_head:
                newest = max(newest, error.position)
            remember_gap(error.position)
            before = error.position
            yield
            continue
        positions_complete = page.get("data_complete") is True or page.get("positions_complete") is True
        if not positions_complete or page["missing_positions"]:
            raise ValueError("history_page_incomplete")
        items = page["items"]
        if any(type(item["position"]) is not int or item["position"] < first_position for item in items):
            raise ValueError("invalid_message_position")
        positions = [item["position"] for item in items]
        if before is not None and positions and min(positions) >= before:
            raise ValueError("history_cursor_did_not_advance")
        newest = max([newest, *positions])
        if watermark is None:
            return newest, []

        for item in items:
            if item["position"] <= watermark:
                continue
            if item["message"] is None:
                if remember_gap is None:
                    raise ValueError("history_message_entity_unavailable")
                remember_gap(item["position"])
                continue
            messages[item["id"]] = item["position"]
            if remember_message is not None:
                remember_message(item["id"], item["message"])

        next_before = page["next_before"]
        if next_before is None or (positions and min(positions) <= watermark):
            break
        if type(next_before) is not int or next_before <= first_position or (
            before is not None and next_before >= before
        ):
            raise ValueError("history_cursor_did_not_advance")
        before = next_before
        yield

    return newest, sorted(messages.items(), key=lambda item: (item[1], item[0]))


def finish_scan(scan):
    while True:
        try:
            next(scan)
        except StopIteration as result:
            return result.value


def collect_history(fetch, watermark, first_position=0):
    return finish_scan(history_pages(fetch, watermark, first_position))


def open_private_db(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    os.close(fd)
    return sqlite3.connect(path)


def open_checkpoint(path):
    db = open_private_db(path)
    try:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS message_watch (
                chat_id TEXT PRIMARY KEY,
                last_position INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS message_outbox (
                chat_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                message TEXT,
                PRIMARY KEY (chat_id, message_id)
            );
            CREATE TABLE IF NOT EXISTS unverified_history (
                chat_id TEXT NOT NULL,
                position INTEGER NOT NULL,
                retry_at REAL NOT NULL,
                PRIMARY KEY (chat_id, position)
            );
        """)
        with db:
            db.execute("BEGIN IMMEDIATE")
            columns = {column[1] for column in db.execute("PRAGMA table_info(message_outbox)")}
            if "message" not in columns:
                db.execute("ALTER TABLE message_outbox ADD COLUMN message TEXT")
    except sqlite3.Error:
        db.close()
        raise
    return db


def open_checkpoint_reader(path):
    if path.is_symlink():
        raise ValueError("watch_state_must_be_a_regular_file")
    if not path.is_file():
        raise ValueError("watch_state_file_unavailable")
    return sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)


@contextmanager
def legacy_checkpoint(path):
    if path is None or not path.is_file():
        yield None
        return
    with closing(open_checkpoint_reader(path)) as db:
        db.execute("BEGIN")
        tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        if {"message_watch", "message_outbox"} <= tables and "watched_account" not in tables:
            yield db
        else:
            yield None


def stream_key(chat_id, thread_id):
    return chat_id if thread_id is None else f"{chat_id}/{thread_id}"


def store_history_messages(db, key, messages):
    db.executemany(
        "INSERT OR IGNORE INTO message_outbox (chat_id, message_id, position, message) VALUES (?, ?, ?, ?)",
        ((key, message_id, position, body) for message_id, position, body in messages),
    )


def store_history_gap(db, key, position):
    inserted = db.execute("INSERT OR IGNORE INTO unverified_history VALUES (?, ?, ?)",
                          (key, position, time.time() + HISTORY_RETRY_SECONDS))
    return inserted.rowcount > 0


def poll_history(db, chat_id, fetch, initial=None, thread_id=None, *, include_message=False, record_gap=None):
    key = stream_key(chat_id, thread_id)
    row = db.execute(
        "SELECT last_position FROM message_watch WHERE chat_id = ?", (key,)
    ).fetchone()
    watermark = row[0] if row else initial
    first_position = -1 if thread_id is not None else 0
    spool = SpooledTemporaryFile(max_size=1024 * 1024, mode="w+b") if include_message else nullcontext(None)
    with spool as bodies:
        offsets = {}
        gaps = []

        def remember(message_id, body):
            offsets[message_id] = bodies.tell()
            bodies.write(json.dumps(body).encode() + b"\n")

        def body_for(message_id):
            if bodies is None:
                return None
            bodies.seek(offsets[message_id])
            return bodies.readline().decode()

        newest, messages = yield from history_pages(
            fetch, watermark, first_position,
            remember_message=remember if include_message else None,
            remember_gap=gaps.append if record_gap is not None else None,
        )
        with db:
            store_history_messages(db, key, (
                (message_id, position, body_for(message_id)) for message_id, position in messages
            ))
            for position in gaps:
                record_gap(position)
            db.execute("""
                INSERT INTO message_watch VALUES (?, ?)
                ON CONFLICT(chat_id) DO UPDATE SET
                    last_position = max(message_watch.last_position, excluded.last_position)
            """, (key, newest))
    return newest


def record_poll(db, chat_id, fetch, initial=None, thread_id=None, *, include_message=False, record_gap=None):
    return finish_scan(poll_history(db, chat_id, fetch, initial, thread_id, include_message=include_message,
                                    record_gap=record_gap))


def deliver_pending(db, chat_id, deliver, thread_id=None, *, include_message=False):
    stream = stream_key(chat_id, thread_id)
    events = db.execute("""
        SELECT chat_id, message_id, position FROM message_outbox
        WHERE (? IS NULL OR chat_id = ?) ORDER BY chat_id, position, message_id
    """, (stream, stream)).fetchall()
    for key, message_id, position in events:
        chat, _, thread = key.partition("/")
        event = {
            "event_id": f"message.created/{chat}/{message_id}",
            "type": "message.created",
            "chat_id": chat,
            "message_id": message_id,
            "position": position,
        }
        if thread:
            event["thread_id"] = thread
        if include_message:
            saved = db.execute("SELECT message FROM message_outbox WHERE chat_id = ? AND message_id = ?",
                               (key, message_id)).fetchone()
            if saved is None:
                continue
            if saved[0] is not None:
                event["message"] = json.loads(saved[0])
        deliver(event)
        with db:
            db.execute(
                "DELETE FROM message_outbox WHERE chat_id = ? AND message_id = ?",
                (key, message_id),
            )


def watch_history(path, chat_id, fetch, deliver, interval, thread_id=None, *, scope=None, include_message=False,
                  retry_gaps=None):
    if include_message and not scope:
        raise ValueError("messenger_account_unavailable")
    with closing(open_checkpoint(path)) as db:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watched_account'").fetchone():
            raise ValueError("conversation_watch_requires_a_separate_state_file")
        if scope is not None:
            with db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("""
                    CREATE TABLE IF NOT EXISTS history_watch_account (
                        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                        scope TEXT NOT NULL
                    )
                """)
                db.execute("INSERT OR IGNORE INTO history_watch_account VALUES (1, ?)", (scope,))
                owner, = db.execute("SELECT scope FROM history_watch_account WHERE singleton = 1").fetchone()
                if owner != scope:
                    raise ValueError("account_checkpoint_belongs_to_another_account")
        key = stream_key(chat_id, thread_id)

        def remember_gap(position):
            store_history_gap(db, key, position)

        while True:
            deliver_pending(db, chat_id, deliver, thread_id, include_message=include_message)
            if retry_gaps is not None:
                retry_gaps(db, key)
            record_poll(db, chat_id, fetch, thread_id=thread_id, include_message=include_message,
                        record_gap=remember_gap if retry_gaps is not None else None)
            deliver_pending(db, chat_id, deliver, thread_id, include_message=include_message)
            time.sleep(interval)
