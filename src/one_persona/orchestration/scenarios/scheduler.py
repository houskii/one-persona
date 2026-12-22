"""L3 Orchestration · Context Scenarios: lightweight SQLite-backed interval/daily scheduler."""

from __future__ import annotations

from contextlib import closing
from dataclasses import asdict, dataclass
import json
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any, Callable, Dict, List, Optional
from uuid import uuid4


@dataclass
class ScheduleTask:
    id: str
    name: str
    scenario: str                 # e.g. "curator.daily" | "curator.flush" | "agent.prompt"
    interval_seconds: int
    enabled: bool = True
    params: Dict[str, Any] = None  # type: ignore[assignment]
    last_run_ms: Optional[int] = None
    next_run_ms: int = 0
    last_status: str = "idle"
    last_error: Optional[str] = None

    def __post_init__(self) -> None:
        if self.params is None:
            self.params = {}

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class ScenarioScheduler:
    """Durable background scheduler for periodic context curation and agent jobs."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path).expanduser()
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._handlers: Dict[str, Callable[[Dict[str, Any]], Any]] = {}
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                """CREATE TABLE IF NOT EXISTS scenario_schedules (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    scenario TEXT NOT NULL,
                    interval_seconds INTEGER NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    params_json TEXT NOT NULL DEFAULT '{}',
                    last_run_ms INTEGER,
                    next_run_ms INTEGER NOT NULL,
                    last_status TEXT NOT NULL DEFAULT 'idle',
                    last_error TEXT
                )"""
            )
            conn.commit()

    def register_handler(self, scenario: str, fn: Callable[[Dict[str, Any]], Any]) -> None:
        self._handlers[scenario] = fn

    def create(
        self,
        *,
        name: str,
        scenario: str,
        interval_seconds: int,
        params: Optional[Dict[str, Any]] = None,
        enabled: bool = True,
    ) -> ScheduleTask:
        now = int(time.time() * 1000)
        interval = max(60, int(interval_seconds))
        task = ScheduleTask(
            id=f"sch_{uuid4().hex[:10]}",
            name=name.strip() or scenario,
            scenario=scenario,
            interval_seconds=interval,
            enabled=enabled,
            params=dict(params or {}),
            next_run_ms=now + interval * 1000,
        )
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                """INSERT INTO scenario_schedules
                   (id, name, scenario, interval_seconds, enabled, params_json, last_run_ms, next_run_ms, last_status, last_error)
                   VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'idle', NULL)""",
                (
                    task.id,
                    task.name,
                    task.scenario,
                    task.interval_seconds,
                    1 if task.enabled else 0,
                    json.dumps(task.params, ensure_ascii=False),
                    task.next_run_ms,
                ),
            )
            conn.commit()
        return task

    def list_tasks(self) -> List[ScheduleTask]:
        with self._lock, closing(self._connect()) as conn:
            rows = conn.execute("SELECT * FROM scenario_schedules ORDER BY next_run_ms ASC").fetchall()
        return [self._row_to_task(r) for r in rows]

    def delete(self, task_id: str) -> bool:
        with self._lock, closing(self._connect()) as conn:
            cur = conn.execute("DELETE FROM scenario_schedules WHERE id = ?", (task_id,))
            conn.commit()
            return cur.rowcount > 0

    def run_due(self, *, now_ms: Optional[int] = None) -> List[str]:
        now = now_ms if now_ms is not None else int(time.time() * 1000)
        with self._lock, closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM scenario_schedules WHERE enabled = 1 AND next_run_ms <= ?",
                (now,),
            ).fetchall()
        executed: List[str] = []
        for row in rows:
            task = self._row_to_task(row)
            handler = self._handlers.get(task.scenario)
            status = "ok"
            err: Optional[str] = None
            if handler is None:
                status = "skipped"
                err = f"no handler registered for {task.scenario}"
            else:
                try:
                    handler(task.params)
                except Exception as exc:
                    status = "error"
                    err = str(exc)
            next_ms = now + task.interval_seconds * 1000
            with self._lock, closing(self._connect()) as conn:
                conn.execute(
                    """UPDATE scenario_schedules
                       SET last_run_ms = ?, next_run_ms = ?, last_status = ?, last_error = ?
                       WHERE id = ?""",
                    (now, next_ms, status, err, task.id),
                )
                conn.commit()
            executed.append(task.id)
        return executed

    def start(self, *, tick_seconds: float = 15.0) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()

        def _loop() -> None:
            while not self._stop.is_set():
                try:
                    self.run_due()
                except Exception:
                    pass
                self._stop.wait(tick_seconds)

        self._thread = threading.Thread(target=_loop, name="one-persona-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    @staticmethod
    def _row_to_task(row: sqlite3.Row) -> ScheduleTask:
        return ScheduleTask(
            id=row["id"],
            name=row["name"],
            scenario=row["scenario"],
            interval_seconds=int(row["interval_seconds"]),
            enabled=bool(row["enabled"]),
            params=json.loads(row["params_json"] or "{}"),
            last_run_ms=int(row["last_run_ms"]) if row["last_run_ms"] is not None else None,
            next_run_ms=int(row["next_run_ms"]),
            last_status=row["last_status"],
            last_error=row["last_error"],
        )
