"""Build Persona's topic–speaker graph from the saved tags, without a provider or hub."""
import base64
from collections import defaultdict
from contextlib import closing
from datetime import date as calendar_date, timedelta
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import unicodedata


from one_persona.core.config import web_root
SCRIPT = web_root() / "assets" / "cluster-graph.js"
EMBEDDABLE_IMAGES = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"}
MAX_DAILY_MAJOR_TOPICS = 10
CASUAL_TOPIC_KEYS = {"日常闲聊", "闲聊", "闲聊杂项", "杂项闲聊"}


def readonly_database(path):
    # SQLite must not create a database when the path is wrong, including in the standalone CLI.
    return sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)


def graph_rows(database, chat, range_kind, date):
    if range_kind not in ("day", "week"):
        raise ValueError("invalid_graph_range")
    end = None
    if date is not None:
        try:
            end = calendar_date.fromisoformat(date)
        except (TypeError, ValueError) as error:
            raise ValueError("invalid_graph_date") from error
        if date != end.isoformat():
            raise ValueError("invalid_graph_date")
    with closing(readonly_database(database)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        try:
            dates = [row[0] for row in db.execute("""
                SELECT day FROM analysis_topic WHERE chat=?
                UNION SELECT day FROM message_topic_tag WHERE chat=? ORDER BY day DESC
            """, (chat, chat))]
        except sqlite3.OperationalError as error:
            if not str(error).startswith("no such table:"):
                raise
            # A database that predates topic tagging can still be read without a migration.
            dates = []
        end = end or (calendar_date.fromisoformat(dates[0]) if dates else calendar_date.today())
        try:
            start = end - timedelta(days=6 if range_kind == "week" else 0)
        except OverflowError as error:
            raise ValueError("invalid_graph_date") from error
        if not dates:
            return [], [], dates, start.isoformat(), end.isoformat()
        window = (chat, start.isoformat(), end.isoformat())
        tags = db.execute("""
            SELECT topic_id, message_id, sender_id, author, avatar, sent_at FROM message_topic_tag
            WHERE chat=? AND day BETWEEN ? AND ? ORDER BY sent_at, rowid
        """, window).fetchall()
        topics = db.execute("""
            SELECT * FROM analysis_topic WHERE chat=? AND (day BETWEEN ? AND ? OR id IN (
                SELECT topic_id FROM message_topic_tag WHERE chat=? AND day BETWEEN ? AND ?
            )) ORDER BY start_at, end_at, rowid
        """, (*window, *window)).fetchall()
    return topics, tags, dates, start.isoformat(), end.isoformat()


def topic_group_key(row):
    normalized = unicodedata.normalize("NFKC", row["topic_key"]).casefold()
    key = " ".join(normalized.split())
    return ("key", key) if key else ("title", unicodedata.normalize("NFC", row["title"].strip()))


def build_cluster_graph(database, chat, *, range_kind="day", date=None):
    """Merge matching topic keys and count unique messages within the selected local dates."""
    rows, tags, available, start_date, end_date = graph_rows(database, chat, range_kind, date)
    tags_by_topic = defaultdict(list)
    by_message = {}
    for tag in tags:
        tags_by_topic[tag["topic_id"]].append(tag)
        identifier = tag["message_id"]
        previous = by_message.get(identifier, {})
        # The same message can appear in a different topic or re-analysis with less profile data.
        by_message[identifier] = {
            "sender_id": tag["sender_id"] or previous.get("sender_id"),
            "author": previous["author"] if previous.get("sender_id") and not tag["sender_id"] else tag["author"],
            "avatar": tag["avatar"] or previous.get("avatar"),
            "sent_at": tag["sent_at"] or previous.get("sent_at", 0),
        }
    def new_group():
        return {"ids": [], "tags": {}, "summaries": {}, "messages": set(), "spans": set(), "replies": {},
                "title": "", "title_weight": 0}

    def merge_group(target, source, *, prefix_title=False):
        target["ids"].extend(source["ids"])
        if not prefix_title:
            if source["title"] and source["title_weight"] >= target["title_weight"]:
                target["title"] = source["title"]
                target["title_weight"] = source["title_weight"]
            target["tags"].update(source["tags"])
        else:
            target["title"] = target["title"] or "日常闲聊与零星插曲"
            target["tags"]["闲聊"] = None
        for text in source["summaries"]:
            if prefix_title and source["title"] and source["title"] not in ("日常闲聊与零星插曲", "日常闲聊") and not text.startswith(source["title"]):
                target["summaries"][f"{source['title']}：{text}"] = None
            else:
                target["summaries"][text] = None
        target["messages"].update(source["messages"])
        target["spans"].update(source["spans"])
        target["replies"].update(source["replies"])

    # Aggregate per local day first, capping each day to MAX_DAILY_MAJOR_TOPICS major topics (+ merged casual bucket).
    by_day = defaultdict(dict)
    for row in rows:
        members = tags_by_topic[row["id"]]
        if not members:
            continue
        day = row["day"] or end_date
        key = topic_group_key(row)
        group = by_day[day].setdefault(key, new_group())
        group["ids"].append(row["id"])
        member_ids = {member["message_id"] for member in members}
        if row["title"] and len(member_ids) >= group["title_weight"]:
            group["title"] = row["title"]
            group["title_weight"] = len(member_ids)
        group["tags"].update(dict.fromkeys(json.loads(row["tags"])))
        if row["summary"]:
            group["summaries"][row["summary"]] = None
        group["messages"].update(member_ids)
        times = [member["sent_at"] for member in members if member["sent_at"]]
        if times:
            group["spans"].add((min(times), max(times)))
        group["replies"].update({reply["message_id"]: reply for reply in json.loads(row["key_replies"])
                                 if reply["message_id"] in member_ids})

    groups = {}
    casual_key = ("key", "日常闲聊")
    for day in sorted(by_day):
        day_groups = by_day[day]
        major_items = []
        casual_items = []
        for key, group in day_groups.items():
            if key[0] == "key" and key[1] in CASUAL_TOPIC_KEYS:
                casual_items.append(group)
            else:
                major_items.append((key, group))
        major_items.sort(key=lambda item: (-len(item[1]["messages"]),
                                           min((s for s, _ in item[1]["spans"]), default=0),
                                           item[0]))
        kept = major_items[:MAX_DAILY_MAJOR_TOPICS]
        overflow = major_items[MAX_DAILY_MAJOR_TOPICS:]
        for key, group in kept:
            merge_group(groups.setdefault(key, new_group()), group)
        for group in casual_items:
            target = groups.setdefault(casual_key, new_group())
            target["title"] = "日常闲聊与零星插曲"
            merge_group(target, group, prefix_title=True)
        for _, group in overflow:
            target = groups.setdefault(casual_key, new_group())
            target["title"] = "日常闲聊与零星插曲"
            merge_group(target, group, prefix_title=True)

    topics, people_by_identity, tagged_messages = [], {}, set()
    for (kind, key), group in groups.items():
        identifier = "t_" + sha256(f"{kind}:{key}".encode()).hexdigest()[:24]
        messages = group["messages"]
        tagged_messages.update(messages)
        counts = defaultdict(int)
        for message_id in sorted(messages):
            member = by_message[message_id]
            sender, author = member["sender_id"], member["author"]
            identity = ("id", sender) if sender else ("author", author)
            person = people_by_identity.setdefault(identity, {"sender_id": sender, "author": author, "avatar": None,
                                                             "last_at": -1, "avatar_at": -1, "messages": set(), "topics": []})
            person["messages"].add(message_id)
            if member["sent_at"] >= person["last_at"]:
                person.update(author=author, last_at=member["sent_at"])
            if member["avatar"] and member["sent_at"] >= person["avatar_at"]:
                person.update(avatar=member["avatar"], avatar_at=member["sent_at"])
            counts[identity] += 1
        for identity, count in counts.items():
            people_by_identity[identity]["topics"].append({"topic_id": identifier, "count": count})
        spans = sorted(group["spans"])
        replies = []
        for message_id, reply in group["replies"].items():
            person = by_message[message_id]
            replies.append({**reply, "sender_id": person["sender_id"], "author": person["author"], "avatar": person["avatar"]})
        topics.append({"id": identifier, "topic_key": key if kind == "key" else "", "title": group["title"],
                       "source_topic_ids": group["ids"], "tags": list(group["tags"]),
                       "summary": "\n\n".join(group["summaries"]), "message_count": len(messages),
                       "participant_count": len(counts),
                       "time_spans": [{"start_at": start, "end_at": end} for start, end in spans],
                       "start_at": spans[0][0] if spans else None, "end_at": max((end for _, end in spans), default=None),
                       "key_replies": sorted(replies, key=lambda reply: reply.get("time") or 0)})
    topics.sort(key=lambda topic: (-topic["message_count"], topic["start_at"] or 0, topic["id"]))
    people = []
    for (kind, key), person in people_by_identity.items():
        identifier = "p_" + sha256(f"{kind}:{key}".encode()).hexdigest()[:24]
        memberships = sorted(person["topics"], key=lambda topic: (-topic["count"], topic["topic_id"]))
        people.append({"id": identifier, "sender_id": person["sender_id"], "author": person["author"], "avatar": person["avatar"],
                       "total_messages": len(person["messages"]), "overlap": len(memberships) >= 2, "topics": memberships})
    people.sort(key=lambda person: (-person["total_messages"], person["author"], person["id"]))
    edges = [{"source": person["id"], "target": topic["topic_id"], "weight": topic["count"]}
             for person in people for topic in person["topics"]]
    stats = {"topic_count": len(topics), "people_count": len(people), "overlap_people_count": sum(p["overlap"] for p in people),
             "tagged_messages": len(tagged_messages), "range": range_kind, "start_date": start_date, "end_date": end_date}
    return {"topics": topics, "people": people, "edges": edges, "stats": stats, "available_dates": available}


def resolve_graph_database(state, chat):
    state = Path(state).expanduser()
    direct = state / "agent.sqlite3"
    if direct.is_file():
        return direct
    candidates = sorted(path for path in state.glob("*/*/agent.sqlite3") if path.is_file())
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise ValueError("analysis_database_not_found: pass --db or --state-dir")
    matching = [path for path in candidates if graph_rows(path, chat, "day", None)[2]]
    if len(matching) == 1:
        return matching[0]
    raise ValueError("multiple_analysis_databases: pass --db with the desired agent.sqlite3 path")


def cached_avatars(media, graph):
    """Include the displayed avatars already cached on this machine in the offline file."""
    keys = {person["avatar"] for person in graph["people"] if person.get("avatar")}
    if (graph.get("chat") or {}).get("avatar"):
        keys.add(graph["chat"]["avatar"])
    if not keys or not Path(media).is_file():
        return {}
    avatars = {}
    try:
        with closing(readonly_database(media)) as db:
            for key in sorted(keys):
                row = db.execute("SELECT type, data FROM media WHERE key=?", ("avatar:" + key,)).fetchone()
                if row and row[0] in EMBEDDABLE_IMAGES:
                    avatars[key] = f"data:{row[0]};base64,{base64.b64encode(row[1]).decode('ascii')}"
    except sqlite3.Error:
        # Avatars are optional when exporting a copied database or starting with an empty media cache.
        pass
    return avatars


def cached_graph_chat(database, chat):
    """Resolve the offline caption from the companion dashboard cache when present."""
    preview = {}
    cache = Path(database).parent / "dashboard.sqlite3"
    if cache.is_file():
        try:
            with closing(readonly_database(cache)) as db:
                row = db.execute("SELECT preview FROM preview_cache WHERE chat=?", (chat,)).fetchone()
                if row and isinstance(value := json.loads(row[0]), dict):
                    preview = value
        except (ValueError, sqlite3.Error):
            pass
    return {"id": chat, "name": preview.get("name") or f"会话 {chat}", "avatar": preview.get("avatar_key")}


def render_graph_html(graph, avatars=None):
    data = json.dumps({"graph": graph, "avatars": avatars or {}}, ensure_ascii=False).replace("<", "\\u003c")
    return f"""<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<title>Persona 聚类关系图</title>
<main id="offline-graph"></main>
<script id="graph-data" type="application/json">{data}</script>
<script>{SCRIPT.read_text(encoding="utf-8")}
PersonaClusterGraph.mountOffline(document.getElementById("offline-graph"),
  JSON.parse(document.getElementById("graph-data").textContent));</script>
</html>
"""
