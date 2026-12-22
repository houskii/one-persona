"""Resume a history export from the pages already stored on this Mac."""

from contextlib import closing, contextmanager
import json
import stat

from one_persona.storage.history_watch import UnverifiedHistoryPosition, open_private_db


HISTORY_POSITION_ERROR = "messenger_request_failed (100000)"


def archive_json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def archive_request(request):
    # A completed page has an exact starting and ending cursor regardless of the requested size.
    return {key: value for key, value in request.items() if key not in ("limit", "pages")}


def initialize_archive(db, request):
    # Lock initialization so concurrent runs agree on the archive's account and starting request.
    with db:
        db.execute("BEGIN IMMEDIATE")
        tables = {name for name, in db.execute(
            "SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'"
        )}
        if tables and tables != {"history_archive", "history_page"}:
            raise ValueError("history_archive_file_in_use")
        db.execute("""
            CREATE TABLE IF NOT EXISTS history_archive (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                request TEXT NOT NULL
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS history_page (
                request TEXT PRIMARY KEY,
                response TEXT NOT NULL
            )
        """)
        identity = archive_json({"version": 2, "request": archive_request(request)})
        db.execute("INSERT OR IGNORE INTO history_archive VALUES (1, ?)", (identity,))
        saved, = db.execute("SELECT request FROM history_archive WHERE singleton = 1").fetchone()
        if saved == identity:
            return
        old = json.loads(saved)
        if old["version"] != 1 or archive_request(old["request"]) != archive_request(request):
            raise ValueError("history_archive_request_changed")

        for key, in db.execute("SELECT request FROM history_page").fetchall():
            normalized = archive_json(archive_request(json.loads(key)))
            db.execute("UPDATE history_page SET request = ? WHERE request = ?", (normalized, key))
        db.execute("UPDATE history_archive SET request = ? WHERE singleton = 1", (identity,))


def covers_position_range(positions, invalid_positions, lower, upper):
    unavailable = set()
    for value in invalid_positions:
        position = int(value) if isinstance(value, str) and value.isdecimal() else value
        if type(position) is int and lower <= position <= upper and position not in positions:
            unavailable.add(position)
    return upper - lower + 1 == len(positions) + len(unavailable)


def covers_history_positions(page, before):
    if not page["items"]:
        return page["next_before"] is None and (before is None or page.get("history_end_verified") is True)
    positions = {row["position"] for row in page["items"]
                 if type(row.get("position")) is int and row["position"] >= 0}
    if not positions:
        return False
    oldest, newest = min(positions), max(positions)
    if page["next_before"] != (oldest or None) and not (
        page["next_before"] is None and page.get("history_end_verified") is True
    ):
        return False
    upper = before - 1 if before is not None else newest
    maximum = page.get("history_max_position", upper)
    if type(maximum) is not int or newest > maximum or (before is not None and maximum > upper):
        return False
    return covers_position_range(positions, page["invalid_positions"], oldest, maximum)


def covers_thread_history_positions(request, page):
    if (page.get("chat_id"), page.get("thread_id")) != (request["chat"], request["thread"]):
        return False
    before = request.get("before")
    if before is None and page.get("head_verified") is not True:
        return False
    roots = [row for row in page["items"] if row.get("is_root") is True]
    positions = {row["position"] for row in page["items"]
                 if type(row.get("position")) is int and row["position"] >= 0}
    if len(positions) + len(roots) != len(page["items"]):
        return False
    cursor = page["next_before"]
    if cursor is None:
        if (len(roots) != 1 or roots[0].get("position") != -1 or
                not page.get("root_id") or roots[0].get("id") != page["root_id"]):
            return False
        lower = 0
    else:
        if roots or type(cursor) is not int or cursor < 0:
            return False
        lower = cursor
    newest = max(positions, default=-1)
    upper = before - 1 if before is not None else newest
    maximum = page.get("history_max_position", upper)
    if type(maximum) is not int or newest > maximum or (before is not None and maximum > upper):
        return False
    if (cursor is not None and cursor > maximum) or any(pos < lower for pos in positions):
        return False
    return covers_position_range(positions, page["invalid_positions"], lower, maximum)


def is_topic_catalogue(request, page):
    return (request["method"] == "threads" and not request.get("by_position")
            and page.get("cursor_kind") == "thread_position")


def covers_topic_catalogue(request, page):
    if page.get("chat_id") != request["chat"]:
        return False
    positions = {row.get("position") for row in page["items"]
                 if row.get("chat_id") == request["chat"] and type(row.get("position")) is int}
    if len(positions) != len(page["items"]):
        return False
    before = request.get("before")
    cursor = page["next_before"]
    if cursor is not None and (type(cursor) is not int or cursor < 1):
        return False
    lower = cursor or 0
    upper = page.get("history_max_position", before - 1 if before is not None else max(positions, default=-1))
    if type(upper) is not int or upper < -1 or (before is not None and upper >= before):
        return False
    if cursor is not None and cursor > upper:
        return False
    if before is None and page.get("head_verified") is not True:
        return False
    if upper == -1 and page.get("history_end_verified") is not True:
        return False
    if any(not lower <= pos <= upper for pos in positions):
        return False
    return covers_position_range(positions, page["invalid_positions"], lower, upper)


def reusable_page(request, page):
    method = request["method"]
    if method == "thread_previews":
        expected = {(row["chat"], row["thread"]) for row in request["threads"]}
        actual = {(row["chat_id"], row["id"]) for row in page["threads"]}
        return actual == expected
    if method not in ("messages", "threads"):
        return False
    if request.get("group_history") and page.get("history_mode") == "threads":
        return page.get("chat_id") == request["chat"]
    if page.get("data_complete") is not True or page.get("head_verified") is False:
        return False
    if (page.get("missing_positions") != [] or not isinstance(page.get("items"), list)
            or not isinstance(page.get("invalid_positions"), list)):
        return False
    if request.get("include_threads") and not isinstance(page.get("thread_ids"), list):
        return False
    if "next_before" not in page:
        return False
    cursor = page["next_before"]
    before = request.get("before")
    if method == "threads" and request.get("positions") is not None:
        wanted = set(request["positions"])
        visible = {row.get("position") for row in page["items"] if type(row.get("position")) is int}
        unavailable = {pos for pos in page["invalid_positions"] if type(pos) is int}
        return (page.get("chat_id") == request["chat"] and cursor is None
                and len(visible) == len(page["items"]) and not visible.intersection(unavailable)
                and visible.union(unavailable) == wanted)
    if is_topic_catalogue(request, page) and not covers_topic_catalogue(request, page):
        return False
    if method == "messages":
        if any(row.get("message", {}) is None for row in page["items"]):
            return False
        covered = covers_thread_history_positions(request, page) if request.get("thread") else covers_history_positions(page, before)
        if not covered:
            return False
    minimum = 0 if request.get("thread") else 1
    return cursor is None or (type(cursor) is int and cursor >= minimum and (before is None or cursor < before))


def history_max_position(page):
    maximum = page.get("history_max_position")
    if type(maximum) is int:
        return maximum
    return max((row["position"] for row in page.get("items", []) if type(row.get("position")) is int), default=None)


def verified_older_page(query, page):
    last_position = query["before"] - 1
    items = page.get("items", [])
    if query.get("thread"):
        covered = any(row.get("position") == last_position and isinstance(row.get("message"), dict) for row in items)
        covered = covered or str(last_position) in {str(pos) for pos in page.get("invalid_positions", [])}
    else:
        covered = bool(items) and page.get("chat_id", query["chat"]) == query["chat"] and not page.get("thread_id")
    return (covered and page.get("history_max_position", last_position) == last_position
            and reusable_page(query, page))


def fetch_timeline_page(query, fetch, *, lookup_older=None, fetch_older=None):
    before = query.get("before")
    thread = query.get("thread")
    older = None
    cached_older = False
    if type(before) is int and before > (0 if thread else 1) and not query.get("group_history"):
        older = {**query, "before": before - 1, "limit": 1, "pages": 1}
        saved = lookup_older(older) if lookup_older is not None else None
        cached_older = saved is not None and verified_older_page(older, saved)

    def verified_continuation():
        return cached_older or verified_older_page(older, (fetch_older or fetch)(older))

    original = (query.get("limit", 20), query.get("pages", 1))
    single = (1, 1)
    sizes = (original, (min(original[0], 10), 1), single)
    # When retrying a missing slot, keep the start of the saved older page reachable.
    attempts = tuple(dict.fromkeys((single, *sizes) if cached_older else sizes))
    for index, (limit, pages) in enumerate(attempts):
        attempt = query if (limit, pages) == original else {**query, "limit": limit, "pages": pages}
        if thread and before is None and (limit, pages) == single:
            attempt = {**attempt, "include_thread_head_on_error": True}
        try:
            page = fetch(attempt)
        except ValueError as error:
            reason = str(error)
            if older is not None and (limit, pages) == single and reason == HISTORY_POSITION_ERROR:
                if verified_continuation():
                    raise UnverifiedHistoryPosition(before - 1) from error
            if index == len(attempts) - 1 or reason not in (HISTORY_POSITION_ERROR, "browser_call_timed_out"):
                raise
        else:
            position = page.get("history_max_position")
            can_verify_older = older is not None and position == before - 1
            reply_gap = (thread and (page.get("chat_id"), page.get("thread_id")) == (query["chat"], thread)
                         and (before is None or can_verify_older))
            unexplained = page.get("unexplained_positions")
            timeline_gap = (not thread and type(unexplained) is int and unexplained > 0
                            and page.get("chat_id", query["chat"]) == query["chat"] and not page.get("thread_id")
                            and (can_verify_older or (before is None and page.get("head_verified") is True)))
            gap = (page.get("data_complete") is False and type(position) is int and position >= 0
                   and (reply_gap or timeline_gap))
            if gap and (limit, pages) == single:
                if before is None and page.get("head_verified") is False:
                    preceding = {**query, "before": position, "limit": 1, "pages": 1}
                    if verified_older_page(preceding, (fetch_older or fetch)(preceding)):
                        raise UnverifiedHistoryPosition(position, at_head=True)
                elif older is not None and verified_continuation():
                    raise UnverifiedHistoryPosition(position)
            if gap and index < len(attempts) - 1:
                continue
            if cached_older and index == 0 and len(attempts) > 1 and not reusable_page(attempt, page):
                continue
            return page


def slice_history_page(query, page):
    upper = query["before"] - 1
    maximum = history_max_position(page)
    cursor = page["next_before"]
    if maximum is None or upper > maximum or (cursor is not None and cursor > upper):
        return None
    rows = [row for row in page["items"] if type(row.get("position")) is int and row["position"] <= upper]
    if not rows:
        return None
    invalid_positions = []
    for value in page["invalid_positions"]:
        position = int(value) if isinstance(value, str) and value.isdecimal() else value
        if type(position) is int and position <= upper:
            invalid_positions.append(position)
    sliced = {**page, "items": rows, "invalid_positions": invalid_positions,
              "head_verified": None, "history_max_position": upper, "pages_scanned": 1}
    return sliced if reusable_page(query, sliced) else None


def open_archive_db(path):
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISREG(mode):
            raise ValueError("history_archive_must_be_a_regular_file")
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            raise ValueError("history_archive_requires_private_file")

    return open_private_db(path)


def initialize_account_history(db, scope):
    with db:
        db.execute("BEGIN IMMEDIATE")
        tables = {name for name, in db.execute("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'")}
        base = {"account_history", "account_history_chat"}
        optional = {"account_history_thread", "account_history_refresh"}
        if tables and not base <= tables <= base | optional:
            raise ValueError("history_archive_file_in_use")
        db.execute("""
            CREATE TABLE IF NOT EXISTS account_history (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                scope TEXT NOT NULL,
                catalogued INTEGER NOT NULL DEFAULT 0
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS account_history_chat (
                chat_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                records INTEGER,
                error TEXT
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS account_history_thread (
                chat_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                PRIMARY KEY (chat_id, thread_id)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS account_history_refresh (
                chat_id TEXT PRIMARY KEY
            )
        """)
        db.execute("INSERT OR IGNORE INTO account_history (singleton, scope) VALUES (1, ?)", (scope,))
        owner, catalogued = db.execute("SELECT scope, catalogued FROM account_history WHERE singleton = 1").fetchone()
        if scope != owner:
            raise ValueError("messenger_account_changed")
        version, = db.execute("PRAGMA user_version").fetchone()
        if version not in (0, 1, 2, 3, 4, 5):
            raise ValueError("account_history_version_unsupported")
        if version == 0:
            # Older account exports did not check coverage of the topic catalogue.
            db.execute("UPDATE account_history_chat SET records = NULL WHERE records IS NOT NULL")
        if version < 4:
            # The earlier catalogue did not include all feed sources.
            catalogued = 0
            db.execute("UPDATE account_history SET catalogued = 0 WHERE singleton = 1")
        if version < 5:
            # A previously complete empty topic catalogue could include records from feed discussions.
            db.execute("""
                UPDATE account_history_chat SET records = NULL
                WHERE records IS NOT NULL AND (records = 0 OR chat_id IN (SELECT chat_id FROM account_history_thread))
            """)
            db.execute("PRAGMA user_version = 5")
    return bool(catalogued)


class HistoryArchive:
    def __init__(self, db, request, fetch, refresh=False):
        self.db = db
        self.request = request
        self.fetch = fetch
        self.refresh = refresh
        self.refreshed = set()
        self.thread_heads = {}
        self.archived_thread_previews = None
        self.range_key = archive_json({"method": "archive_ranges", "scope": request["scope"], "chat": request["chat"]})
        self.has_ranges = self._saved_page(self.range_key) is not None

    def feed_thread_ids(self, discovered=(), *, complete=False, discover=None):
        key = archive_json({"method": "account_feed_threads", "chat": self.request["chat"],
                            "scope": self.request["scope"]})
        confirmed = archive_json({"method": "account_feed_threads_complete", "chat": self.request["chat"],
                                  "scope": self.request["scope"]})
        discovered = set(discovered)
        if discover is not None and self._saved_page(confirmed) is None:
            discovered.update(discover())
            complete = True
        with self.db:
            if discovered or complete:
                self.db.execute("BEGIN IMMEDIATE")
            saved = self.db.execute("SELECT response FROM history_page WHERE request = ?", (key,)).fetchone()
            known = set(json.loads(saved[0])) if saved else set()
            if not known.issuperset(discovered):
                known.update(discovered)
                self.db.execute("""
                    INSERT INTO history_page VALUES (?, ?)
                    ON CONFLICT(request) DO UPDATE SET response = excluded.response
                """, (key, archive_json(sorted(known))))
            if complete:
                self.db.execute("INSERT OR IGNORE INTO history_page VALUES (?, 'true')", (confirmed,))
        return known

    def __call__(self, query):
        if query.get("scope") != self.request["scope"]:
            raise ValueError("messenger_account_changed")
        timeline = query["method"] == "messages" and not query.get("unread")
        return self._read_page(query, recover_timeline=timeline)

    def _saved_page(self, key):
        return self.db.execute("SELECT response FROM history_page WHERE request = ?", (key,)).fetchone()

    def has_reusable_page(self, query):
        saved = self._saved_page(archive_json(archive_request(query)))
        return saved is not None and reusable_page(query, json.loads(saved[0]))

    def save_discussion_first_page(self, query, page):
        if query.get("scope") != self.request["scope"]:
            raise ValueError("messenger_account_changed")
        if query["chat"] != self.request["chat"]:
            raise ValueError("thread_not_in_chat_or_unavailable")
        self._read_page(query, prefetched=page)

    def _needs_refresh(self, query, key, previous):
        if not self.refresh or key in self.refreshed:
            return False
        if query["method"] in ("threads", "thread_previews"):
            return True
        if query["method"] != "messages" or query.get("before") is not None:
            return False
        head = self.thread_heads.get(query.get("thread"))
        return (previous is None or head is None or head["last_message_position"] != history_max_position(previous)
                or head.get("root_id") != previous.get("root_id"))

    def _covered_page(self, query):
        before = query.get("before")
        if not self.has_ranges or query["method"] != "messages" or type(before) is not int:
            return None
        stream = archive_json(archive_request({**query, "before": None}))
        row = self.db.execute("""
            SELECT request FROM history_page
            WHERE json_type(request, '$.before') = 'integer'
                AND json_extract(request, '$.before') > ?
                AND json_set(request, '$.before', NULL) = ?
            ORDER BY json_extract(request, '$.before')
            LIMIT 1
        """, (before, stream)).fetchone()
        if row is None:
            return None
        key, = row
        saved = self._saved_page(key)
        if saved is None:
            return None
        page = json.loads(saved[0])
        return slice_history_page(query, page) if reusable_page(json.loads(key), page) else None

    def _covered_thread_previews(self, query):
        chat = self.request["chat"]
        if any(ref["chat"] != chat for ref in query["threads"]):
            return None
        if self.archived_thread_previews is None:
            self.archived_thread_previews = {}
            for request, response in self.db.execute("""
                SELECT request, response FROM history_page
                WHERE json_extract(request, '$.method') = 'thread_previews'
                    AND json_extract(request, '$.scope') = ?
                """, (self.request["scope"],)):
                page = json.loads(response)
                if not reusable_page(json.loads(request), page):
                    continue
                for row in page["threads"]:
                    if row["chat_id"] == chat:
                        previous = self.archived_thread_previews.setdefault(row["id"], row)
                        if previous != row:
                            # A regrouped request has no single cached snapshot when rows disagree.
                            self.archived_thread_previews[row["id"]] = None
        rows = [self.archived_thread_previews.get(ref["thread"]) for ref in query["threads"]]
        return {"threads": rows} if all(row is not None for row in rows) else None

    def _keep_previous_head(self, query, page):
        if query["method"] != "messages":
            return
        upper = history_max_position(page)
        if upper is None:
            return
        older = {**query, "before": upper + 1}
        older.pop("group_history", None)
        alias = slice_history_page(older, page)
        if alias is None:
            return
        self.db.execute("INSERT OR IGNORE INTO history_page VALUES (?, ?)",
                        (archive_json(archive_request(older)), archive_json(alias)))
        self.db.execute("INSERT OR IGNORE INTO history_page VALUES (?, 'true')", (self.range_key,))
        self.has_ranges = True

    def _remember_thread_heads(self, query, page):
        if query["method"] not in ("threads", "thread_previews"):
            return
        for thread in page["threads" if query["method"] == "thread_previews" else "items"]:
            if thread.get("chat_id") == self.request["chat"] and type(thread.get("last_message_position")) is int:
                self.thread_heads[thread["id"]] = thread

    def _read_page(self, query, *, recover_timeline=False, validate=reusable_page, prefetched=None):
        key = archive_json(archive_request(query))
        saved = self._saved_page(key)
        previous = None
        if saved is not None:
            cached = json.loads(saved[0])
            if validate(query, cached):
                previous = cached

        refresh = self._needs_refresh(query, key, previous)
        if previous is not None and not refresh:
            return previous
        if query["method"] == "thread_previews" and not self.refresh:
            covered = self._covered_thread_previews(query)
            if covered is not None:
                return covered

        page = prefetched
        if page is None and not refresh:
            page = self._covered_page(query)
        if page is None:
            page = self._fetch_timeline(query) if recover_timeline else self.fetch(query)
        if not validate(query, page):
            if (query["method"] == "messages" or is_topic_catalogue(query, page)) and page.get("data_complete") is True:
                return {**page, "data_complete": False}
            return page

        # Commit the returned records and their next cursor together, before emitting any records.
        serialized = json.dumps(page, separators=(",", ":"))
        if refresh:
            with self.db:
                if previous is not None and previous != page:
                    self._keep_previous_head(query, previous)
                self.db.execute("""
                    INSERT INTO history_page VALUES (?, ?)
                    ON CONFLICT(request) DO UPDATE SET response = excluded.response
                """, (key, serialized))
            self.refreshed.add(key)
            self._remember_thread_heads(query, page)
            return page

        with self.db:
            if saved is not None:
                self.db.execute("DELETE FROM history_page WHERE request = ? AND response = ?", (key, saved[0]))
            cursor = self.db.execute("INSERT OR IGNORE INTO history_page VALUES (?, ?)", (key, serialized))
            if not cursor.rowcount:
                saved, = self.db.execute("SELECT response FROM history_page WHERE request = ?", (key,)).fetchone()
                return json.loads(saved)
        if query["method"] == "thread_previews" and self.archived_thread_previews is not None:
            self.archived_thread_previews.update(
                (row["id"], row) for row in page["threads"] if row["chat_id"] == self.request["chat"]
            )
        return page

    def _fetch_timeline(self, query):
        def lookup_older(older):
            cached = self._saved_page(archive_json(archive_request(older)))
            return json.loads(cached[0]) if cached is not None else None

        return fetch_timeline_page(
            query, self.fetch, lookup_older=lookup_older,
            fetch_older=lambda older: self._read_page(older, validate=verified_older_page),
        )


@contextmanager
def open_history_archive(path, request, fetch, *, refresh=False):
    with closing(open_archive_db(path)) as db:
        initialize_archive(db, request)
        yield HistoryArchive(db, request, fetch, refresh)
