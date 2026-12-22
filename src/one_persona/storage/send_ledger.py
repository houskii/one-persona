"""Durable SQLite idempotent send ledger and write-approval store."""

from __future__ import annotations

from contextlib import closing
import json
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any, Dict, List, Optional
from uuid import uuid4

from one_persona.core.models import ApprovalRecord


def _now_ms() -> int:
    return int(time.time() * 1000)


class SendLedger:
    """Stores idempotent write claims and pending/decided write approvals."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path).expanduser()
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS send_claims (
                    idempotency_key TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    action TEXT NOT NULL,
                    status TEXT NOT NULL,
                    message_ref TEXT NOT NULL DEFAULT '',
                    result_json TEXT NOT NULL DEFAULT '{}',
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS write_approvals (
                    approval_id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    action TEXT NOT NULL,
                    target TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    args_json TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL UNIQUE,
                    status TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    decided_at_ms INTEGER,
                    result_json TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_approvals_status
                    ON write_approvals(status, created_at_ms DESC);
                """
            )
            conn.commit()

    # --- Idempotent claims ---

    def claim(self, idempotency_key: str, *, source: str, action: str) -> Optional[Dict[str, Any]]:
        now = _now_ms()
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT status, message_ref, result_json FROM send_claims WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            if row is not None:
                return {
                    "status": row["status"],
                    "message_ref": row["message_ref"],
                    "result": json.loads(row["result_json"] or "{}"),
                }
            conn.execute(
                """INSERT INTO send_claims
                   (idempotency_key, source, action, status, message_ref, result_json, created_at_ms, updated_at_ms)
                   VALUES (?, ?, ?, 'pending', '', '{}', ?, ?)""",
                (idempotency_key, source, action, now, now),
            )
            conn.commit()
            return None

    def finish(self, idempotency_key: str, *, message_ref: str = "", result: Optional[Dict[str, Any]] = None) -> None:
        now = _now_ms()
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                """UPDATE send_claims
                   SET status = 'sent', message_ref = ?, result_json = ?, updated_at_ms = ?
                   WHERE idempotency_key = ?""",
                (message_ref, json.dumps(result or {}, ensure_ascii=False), now, idempotency_key),
            )
            conn.commit()

    def release(self, idempotency_key: str) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                "DELETE FROM send_claims WHERE idempotency_key = ? AND status = 'pending'",
                (idempotency_key,),
            )
            conn.commit()

    # --- Approvals ---

    def create_approval(
        self,
        *,
        source: str,
        action: str,
        target: str,
        summary: str,
        args: Dict[str, Any],
        idempotency_key: str,
    ) -> ApprovalRecord:
        now = _now_ms()
        with self._lock, closing(self._connect()) as conn:
            existing = conn.execute(
                "SELECT * FROM write_approvals WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            if existing is not None:
                return self._row_to_approval(existing)
            approval_id = f"apr_{uuid4().hex[:12]}"
            conn.execute(
                """INSERT INTO write_approvals
                   (approval_id, source, action, target, summary, args_json, idempotency_key, status, created_at_ms)
                   VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)""",
                (
                    approval_id,
                    source,
                    action,
                    target,
                    summary,
                    json.dumps(args, ensure_ascii=False),
                    idempotency_key,
                    now,
                ),
            )
            conn.commit()
            return ApprovalRecord(
                approval_id=approval_id,
                source=source,
                action=action,
                target=target,
                summary=summary,
                args=dict(args),
                idempotency_key=idempotency_key,
                status="pending",
                created_at_ms=now,
            )

    def get_approval(self, approval_id: str) -> Optional[ApprovalRecord]:
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM write_approvals WHERE approval_id = ?",
                (approval_id,),
            ).fetchone()
            return self._row_to_approval(row) if row is not None else None

    def list_approvals(self, *, status: Optional[str] = None, limit: int = 50) -> List[ApprovalRecord]:
        with self._lock, closing(self._connect()) as conn:
            if status:
                rows = conn.execute(
                    "SELECT * FROM write_approvals WHERE status = ? ORDER BY created_at_ms DESC LIMIT ?",
                    (status, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM write_approvals ORDER BY created_at_ms DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [self._row_to_approval(r) for r in rows]

    def mark_approval(
        self,
        approval_id: str,
        *,
        status: str,
        result: Optional[Dict[str, Any]] = None,
    ) -> Optional[ApprovalRecord]:
        now = _now_ms()
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                """UPDATE write_approvals
                   SET status = ?, decided_at_ms = ?, result_json = ?
                   WHERE approval_id = ?""",
                (
                    status,
                    now,
                    json.dumps(result, ensure_ascii=False) if result is not None else None,
                    approval_id,
                ),
            )
            conn.commit()
            row = conn.execute(
                "SELECT * FROM write_approvals WHERE approval_id = ?",
                (approval_id,),
            ).fetchone()
            return self._row_to_approval(row) if row is not None else None

    @staticmethod
    def _row_to_approval(row: sqlite3.Row) -> ApprovalRecord:
        return ApprovalRecord(
            approval_id=row["approval_id"],
            source=row["source"],
            action=row["action"],
            target=row["target"],
            summary=row["summary"],
            args=json.loads(row["args_json"] or "{}"),
            idempotency_key=row["idempotency_key"],
            status=row["status"],
            created_at_ms=int(row["created_at_ms"]),
            decided_at_ms=int(row["decided_at_ms"]) if row["decided_at_ms"] is not None else None,
            result=json.loads(row["result_json"]) if row["result_json"] else None,
        )
