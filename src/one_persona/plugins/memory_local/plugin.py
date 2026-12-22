"""Local SQLite Memory Plugin: stores summaries, facts, topics, and contact profiles."""

from __future__ import annotations

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import threading
import time
from typing import List, Optional, Sequence
from uuid import uuid4

from one_persona.core.models import HealthStatus, MemoryHit, MemoryItem, PluginManifest
from one_persona.core.protocols import EventSink

PLUGIN_ID = "memory-local"


class MemoryLocalPlugin:
    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path).expanduser()
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS memories (
                    id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    title TEXT NOT NULL,
                    content TEXT NOT NULL,
                    sources_json TEXT NOT NULL DEFAULT '[]',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    meta_json TEXT NOT NULL DEFAULT '{}',
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_memories_kind_updated
                    ON memories(kind, updated_at_ms DESC);
                """
            )
            conn.commit()

    def manifest(self) -> PluginManifest:
        return PluginManifest(
            id=PLUGIN_ID,
            name="memory-local",
            version="0.2.0",
            kind="memory",
            description="本地用户记忆与知识沉淀插件（SQLite WAL 存储摘要、话题、事实与人物画像）。",
            capabilities=("memory",),
            readonly=False,
        )

    def health(self) -> HealthStatus:
        with self._lock, closing(self._connect()) as conn:
            count = int(conn.execute("SELECT count(*) FROM memories").fetchone()[0])
        return HealthStatus(state="ok", via="SQLite WAL", meta={"items": count})

    def start(self, emit: EventSink) -> None:
        pass

    def stop(self) -> None:
        pass

    def remember(self, item: MemoryItem) -> MemoryItem:
        now = int(time.time() * 1000)
        mid = item.id or f"mem_{uuid4().hex[:12]}"
        created = item.created_at_ms or now
        updated = now
        saved = MemoryItem(
            id=mid,
            kind=item.kind,
            title=item.title,
            content=item.content,
            sources=list(item.sources),
            tags=list(item.tags),
            created_at_ms=created,
            updated_at_ms=updated,
            meta=dict(item.meta),
        )
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                """INSERT INTO memories
                   (id, kind, title, content, sources_json, tags_json, meta_json, created_at_ms, updated_at_ms)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     kind=excluded.kind,
                     title=excluded.title,
                     content=excluded.content,
                     sources_json=excluded.sources_json,
                     tags_json=excluded.tags_json,
                     meta_json=excluded.meta_json,
                     updated_at_ms=excluded.updated_at_ms""",
                (
                    saved.id,
                    saved.kind,
                    saved.title,
                    saved.content,
                    json.dumps(saved.sources, ensure_ascii=False),
                    json.dumps(saved.tags, ensure_ascii=False),
                    json.dumps(saved.meta, ensure_ascii=False),
                    saved.created_at_ms,
                    saved.updated_at_ms,
                ),
            )
            conn.commit()
        return saved

    def recall(
        self,
        query: str,
        *,
        limit: int = 20,
        kinds: Optional[Sequence[str]] = None,
    ) -> List[MemoryHit]:
        q = query.strip()
        sql = "SELECT * FROM memories WHERE 1=1"
        params: List[object] = []
        if kinds:
            placeholders = ",".join("?" for _ in kinds)
            sql += f" AND kind IN ({placeholders})"
            params.extend(kinds)
        if q:
            like = f"%{q}%"
            sql += " AND (title LIKE ? OR content LIKE ? OR tags_json LIKE ?)"
            params.extend([like, like, like])
        sql += " ORDER BY updated_at_ms DESC LIMIT ?"
        params.append(max(1, min(100, int(limit))))
        with self._lock, closing(self._connect()) as conn:
            rows = conn.execute(sql, params).fetchall()
        hits: List[MemoryHit] = []
        for row in rows:
            item = MemoryItem(
                id=row["id"],
                kind=row["kind"],
                title=row["title"],
                content=row["content"],
                sources=json.loads(row["sources_json"] or "[]"),
                tags=json.loads(row["tags_json"] or "[]"),
                created_at_ms=int(row["created_at_ms"]),
                updated_at_ms=int(row["updated_at_ms"]),
                meta=json.loads(row["meta_json"] or "{}"),
            )
            score = 2.0 if q and q.lower() in item.title.lower() else 1.0
            hits.append(MemoryHit(item=item, score=score, snippet=item.content[:240]))
        return hits
