//! SQLite WAL event store, FTS5 memory index, approval records and the
//! idempotent send ledger.
//!
//! Key guarantees:
//! - `events.seq` is strictly monotonic, `event_id` is unique (idempotent append).
//! - `memories` is mirrored into the FTS5 virtual table `memories_fts`.
//! - `claim_idempotency_key` / `claim_and_start_approval` /
//!   `claim_and_create_executing_approval` run inside `BEGIN IMMEDIATE` so N
//!   concurrent callers with the same key produce exactly one winner, and the
//!   ledger claim + approval state change commit or roll back together.
//! - `transition_approval` enforces `protocol_wire::write_permission::can_transition`
//!   and appends immutable history; terminal states have no outgoing edges.
//! - State directory is `0700`, SQLite files are `0600`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use protocol_wire::{
    can_transition, validate_event_sequence, ApprovalEvent, ApprovalRecord, ApprovalState,
    ContextEvent, ContextItem, ContextItemKind, Page, RiskLevel, Urn, WriteTransport,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use thiserror::Error;

/// Result of [`Store::claim_and_start_approval`] (single transaction).
#[derive(Debug, Clone, PartialEq)]
pub enum ClaimStartOutcome {
    /// Ledger key claimed AND the approval transitioned `pending_approval -> executing`.
    Started(ApprovalRecord),
    /// The idempotency key is already claimed; approval state was NOT mutated.
    DuplicateKey,
    /// The approval is not in `pending_approval` (illegal transition); ledger
    /// was NOT claimed and state was NOT mutated.
    NotPending(ApprovalState),
}

/// Result of [`Store::claim_and_create_executing_approval`] (single transaction).
#[derive(Debug, Clone, PartialEq)]
pub enum ClaimCreateOutcome {
    /// Ledger key claimed AND the approval record was created `proposed` then
    /// transitioned to `executing`.
    Created(ApprovalRecord),
    /// The idempotency key was already claimed; nothing was created.
    DuplicateKey,
}

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid input: {0}")]
    Invalid(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("illegal transition: {0}")]
    IllegalTransition(String),
    #[error("cursor invalid: {0}")]
    Cursor(String),
}

/// Schema version applied on open; bump when tables change.
const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS events (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id      TEXT UNIQUE NOT NULL,
    source_id     TEXT NOT NULL,
    driver_id     TEXT NOT NULL,
    event_type    TEXT NOT NULL,
    timestamp_ms  INTEGER NOT NULL,
    payload_json  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source_id, seq);

CREATE TABLE IF NOT EXISTS memories (
    urn          TEXT PRIMARY KEY,
    source_id    TEXT NOT NULL,
    kind         TEXT NOT NULL,
    title        TEXT NOT NULL DEFAULT '',
    text         TEXT NOT NULL,
    timestamp_ms INTEGER NOT NULL,
    actors_json  TEXT NOT NULL,
    parent_urn   TEXT,
    tags_json    TEXT NOT NULL DEFAULT '[]',
    ext_json     TEXT NOT NULL DEFAULT '{}',
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_ts ON memories(timestamp_ms, urn);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    urn UNINDEXED,
    title,
    text,
    tags_text,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS approvals (
    id              TEXT PRIMARY KEY,
    source_id       TEXT NOT NULL,
    action          TEXT NOT NULL,
    args_json       TEXT NOT NULL,
    risk_level      TEXT NOT NULL,
    transport       TEXT NOT NULL,
    state           TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    preview_json    TEXT,
    requested_by    TEXT NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    updated_at_ms   INTEGER NOT NULL,
    expires_at_ms   INTEGER,
    driver_ref      TEXT,
    history_json    TEXT NOT NULL,
    ext_json        TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state, updated_at_ms);

CREATE TABLE IF NOT EXISTS send_ledger (
    idempotency_key TEXT PRIMARY KEY,
    approval_id     TEXT NOT NULL,
    source_id       TEXT NOT NULL,
    action          TEXT NOT NULL,
    claimed_at_ms   INTEGER NOT NULL,
    executed        INTEGER NOT NULL DEFAULT 0,
    driver_ref      TEXT
);
"#;

/// Current wall clock in unix milliseconds.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Open a state directory: create it `0700`, open `state.sqlite3` (WAL), apply
/// the schema. Files are created `0600` (umask-independent via `OpenOptionsExt`
/// is handled by SQLite; we also chmod after creation).
pub fn open_state_dir(dir: &Path) -> Result<Store, StorageError> {
    create_private_dir(dir)?;
    let db_path = dir.join("state.sqlite3");
    let store = Store::open(&db_path)?;
    set_private_file(&db_path)?;
    // WAL sidecar files may appear after the first write; best-effort chmod.
    for suffix in ["-wal", "-shm"] {
        let sidecar = dir.join(format!("state.sqlite3{suffix}"));
        if sidecar.exists() {
            let _ = set_private_file(&sidecar);
        }
    }
    Ok(store)
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> Result<(), StorageError> {
    use std::os::unix::fs::DirBuilderExt;
    if !dir.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    // Tighten an existing directory too.
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> Result<(), StorageError> {
    std::fs::create_dir_all(dir)?;
    Ok(())
}

#[cfg(unix)]
fn set_private_file(path: &Path) -> Result<(), StorageError> {
    use std::os::unix::fs::PermissionsExt;
    if path.exists() {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn set_private_file(_path: &Path) -> Result<(), StorageError> {
    Ok(())
}

/// Thread-safe handle around the SQLite connection. `rusqlite::Connection` is
/// `Send` but not `Sync`, so all access goes through a `Mutex`; the critical
/// section is short (single statements / transactions).
pub struct Store {
    conn: Mutex<Connection>,
    db_path: PathBuf,
}

impl Store {
    pub fn open(db_path: &Path) -> Result<Self, StorageError> {
        let conn = Connection::open(db_path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;",
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        Ok(Self {
            conn: Mutex::new(conn),
            db_path: db_path.to_path_buf(),
        })
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, StorageError> {
        self.conn
            .lock()
            .map_err(|_| StorageError::Invalid("store mutex poisoned".into()))
    }

    // -----------------------------------------------------------------------
    // events
    // -----------------------------------------------------------------------

    /// Append an event idempotently. Returns `(seq, inserted)`.
    ///
    /// A duplicate `event_id` returns the existing `seq` without creating a
    /// new row (`inserted == false`). `seq` is assigned by SQLite AUTOINCREMENT
    /// inside a `BEGIN IMMEDIATE` transaction, so it is strictly monotonic.
    pub fn append_event(&self, event: &ContextEvent) -> Result<(u64, bool), StorageError> {
        event.validate().map_err(StorageError::Invalid)?;
        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<i64> = tx
            .query_row(
                "SELECT seq FROM events WHERE event_id = ?1",
                params![event.event_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(seq) = existing {
            tx.commit()?;
            return Ok((seq as u64, false));
        }
        let payload_json = serde_json::to_string(&Value::Object(event.payload.clone()))
            .map_err(|e| StorageError::Invalid(format!("payload json: {e}")))?;
        tx.execute(
            "INSERT INTO events (event_id, source_id, driver_id, event_type, timestamp_ms, payload_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                event.event_id,
                event.source_id,
                event.driver_id,
                serde_json::to_string(&event.event_type)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                event.timestamp_ms as i64,
                payload_json,
            ],
        )?;
        let seq = tx.last_insert_rowid() as u64;
        tx.commit()?;
        Ok((seq, true))
    }

    /// Fetch a batch of events with `seq > after_seq`, ordered by `seq`.
    pub fn pull_events(&self, after_seq: u64, limit: u32) -> Result<Vec<ContextEvent>, StorageError> {
        self.events_between(after_seq, limit, 0, i64::MAX as u64)
    }

    pub fn events_between(&self, after_seq: u64, limit: u32, start: u64, end: u64) -> Result<Vec<ContextEvent>, StorageError> {
        let limit = limit.clamp(1, 1000);
        let guard = self.lock()?;
        let mut stmt = guard.prepare(
            "SELECT seq, event_id, source_id, driver_id, event_type, timestamp_ms, payload_json
             FROM events WHERE seq > ?1 AND timestamp_ms >= ?3 AND timestamp_ms < ?4 ORDER BY seq ASC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after_seq as i64, limit as i64, start as i64, end as i64], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, String>(6)?,
            ))
        })?;
        let mut events = Vec::new();
        for row in rows {
            let (seq, event_id, source_id, driver_id, event_type, timestamp_ms, payload_json) = row?;
            let event_type = parse_event_type(&event_type)?;
            let payload: Value = serde_json::from_str(&payload_json)
                .map_err(|e| StorageError::Invalid(format!("payload json: {e}")))?;
            let payload = match payload {
                Value::Object(map) => map,
                _ => {
                    return Err(StorageError::Invalid(
                        "event payload must be a JSON object".into(),
                    ))
                }
            };
            events.push(ContextEvent {
                seq: seq as u64,
                event_id,
                source_id,
                driver_id,
                event_type,
                timestamp_ms: timestamp_ms as u64,
                payload,
            });
        }
        validate_event_sequence(&events).map_err(StorageError::Invalid)?;
        Ok(events)
    }

    /// Return the highest assigned `seq` (0 when the store is empty).
    pub fn last_seq(&self) -> Result<u64, StorageError> {
        let guard = self.lock()?;
        let seq: Option<i64> = guard.query_row("SELECT MAX(seq) FROM events", [], |r| r.get(0))?;
        Ok(seq.unwrap_or(0) as u64)
    }

    /// Count events (diagnostics / tests).
    pub fn event_count(&self) -> Result<u64, StorageError> {
        let guard = self.lock()?;
        let count: i64 = guard.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?;
        Ok(count as u64)
    }

    // -----------------------------------------------------------------------
    // memories (+ FTS5)
    // -----------------------------------------------------------------------

    /// Upsert a memory item (validates URN & ExtBag) and maintain its FTS row.
    pub fn upsert_memory(&self, item: &ContextItem) -> Result<(), StorageError> {
        item.validate().map_err(StorageError::Invalid)?;
        // ExtBag is typed `BTreeMap<String, JsonObject>`, so non-object
        // namespace values cannot exist here; serialise it verbatim.
        let ext_json = match &item.ext {
            Some(ext) => serde_json::to_string(ext)
                .map_err(|e| StorageError::Invalid(format!("ext json: {e}")))?,
            None => "{}".to_string(),
        };
        let tags: Vec<String> = item.tags.clone().unwrap_or_default();
        let tags_text = tags.join(" ");
        let actors_json = serde_json::to_string(&item.actors)
            .map_err(|e| StorageError::Invalid(format!("actors json: {e}")))?;
        let tags_json = serde_json::to_string(&tags)
            .map_err(|e| StorageError::Invalid(format!("tags json: {e}")))?;
        let title = item.title.clone().unwrap_or_default();
        let kind = item_kind_str(item.kind);

        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO memories
                (urn, source_id, kind, title, text, timestamp_ms, actors_json, parent_urn, tags_json, ext_json, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(urn) DO UPDATE SET
                source_id = excluded.source_id,
                kind = excluded.kind,
                title = excluded.title,
                text = excluded.text,
                timestamp_ms = excluded.timestamp_ms,
                actors_json = excluded.actors_json,
                parent_urn = excluded.parent_urn,
                tags_json = excluded.tags_json,
                ext_json = excluded.ext_json",
            params![
                item.urn.as_str(),
                item.source_id,
                kind,
                title,
                item.text,
                item.timestamp_ms as i64,
                actors_json,
                item.parent_urn.as_urn().map(|u| u.as_str()),
                tags_json,
                ext_json,
                now_ms() as i64,
            ],
        )?;
        tx.execute(
            "DELETE FROM memories_fts WHERE urn = ?1",
            params![item.urn.as_str()],
        )?;
        tx.execute(
            "INSERT INTO memories_fts (urn, title, text, tags_text) VALUES (?1, ?2, ?3, ?4)",
            params![item.urn.as_str(), title, item.text, tags_text],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Query memories.
    ///
    /// - Non-empty `query`: FTS5 MATCH (title/text/tags_text), ranked by bm25
    ///   then timestamp.
    /// - Empty `query`: chronological by `timestamp_ms` then `urn`.
    /// - `kinds` / `since_ms` filter either path.
    /// - `cursor` is an opaque offset token (`items:{offset}`).
    pub fn query_memories(
        &self,
        query: &str,
        kinds: Option<&[ContextItemKind]>,
        since_ms: Option<u64>,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContextItem>, StorageError> {
        let limit = limit.clamp(1, 500) as i64;
        let offset = decode_cursor(cursor)?;
        let kind_filter: Vec<String> = kinds
            .map(|ks| ks.iter().map(|k| item_kind_str(*k).to_string()).collect())
            .unwrap_or_default();
        let trimmed = query.trim();

        let guard = self.lock()?;
        let mut items = Vec::new();
        let mut has_more;

        if trimmed.is_empty() {
            let sql = build_sql(
                "SELECT m.urn, m.source_id, m.kind, m.title, m.text, m.timestamp_ms,
                        m.actors_json, m.parent_urn, m.tags_json, m.ext_json
                 FROM memories m",
                "ORDER BY m.timestamp_ms ASC, m.urn ASC",
                &kind_filter,
                since_ms.is_some(),
            );
            let mut stmt = guard.prepare(&sql)?;
            let rows = {
                let since_value = since_ms.map(|v| v as i64).unwrap_or(0);
                if since_ms.is_some() {
                    stmt.query_map(params![offset, limit + 1, since_value], map_memory_row)?
                } else {
                    stmt.query_map(params![offset, limit + 1], map_memory_row)?
                }
            };
            has_more = false;
            for row in rows {
                let item = row?;
                if (items.len() as i64) >= limit {
                    has_more = true;
                    break;
                }
                let item = item.map_err(StorageError::Invalid)?;
                if !matches_filters(&item, &kind_filter, since_ms) {
                    continue;
                }
                items.push(item);
            }
        } else {
            // FTS5 MATCH query; escape the user text as a quoted phrase to
            // avoid syntax errors on punctuation.
            let fts_query = format!("\"{}\"", trimmed.replace('"', " "));
            let sql = build_sql_fts(&kind_filter, since_ms.is_some());
            let mut stmt = guard.prepare(&sql)?;
            let rows = {
                let since_value = since_ms.map(|v| v as i64).unwrap_or(0);
                if since_ms.is_some() {
                    stmt.query_map(
                        params![fts_query, offset, limit + 1, since_value],
                        map_memory_row,
                    )?
                } else {
                    stmt.query_map(
                        params![fts_query, offset, limit + 1],
                        map_memory_row,
                    )?
                }
            };
            has_more = false;
            for row in rows {
                let item = row?;
                if (items.len() as i64) >= limit {
                    has_more = true;
                    break;
                }
                let item = item.map_err(StorageError::Invalid)?;
                if !matches_filters(&item, &kind_filter, since_ms) {
                    continue;
                }
                items.push(item);
            }
        }

        let next_cursor = if has_more {
            Some(encode_cursor(offset + limit))
        } else {
            None
        };
        Ok(Page::new(items, next_cursor, has_more))
    }

    /// Dashboard timeline. The original chronological replay API stays unchanged.
    pub fn recent_memories(&self, since: u64, until: u64, parent: Option<&str>,
        cursor: Option<&str>, limit: u32) -> Result<Page<ContextItem>, StorageError> {
        let limit = limit.clamp(1, 500) as i64;
        let offset = decode_cursor(cursor)?;
        let guard = self.lock()?;
        let mut stmt = guard.prepare(
            "SELECT urn, source_id, kind, title, text, timestamp_ms,
                    actors_json, parent_urn, tags_json, ext_json FROM memories
             WHERE timestamp_ms >= ?1 AND timestamp_ms < ?2 AND (?3 IS NULL OR parent_urn = ?3)
             ORDER BY timestamp_ms DESC, urn DESC LIMIT ?4 OFFSET ?5",
        )?;
        let rows = stmt.query_map(params![since as i64, until as i64, parent, limit + 1, offset], map_memory_row)?;
        let mut items = Vec::new();
        for row in rows {
            if items.len() == limit as usize {
                return Ok(Page::new(items, Some(encode_cursor(offset + limit)), true));
            }
            items.push(row?.map_err(StorageError::Invalid)?);
        }
        Ok(Page::new(items, None, false))
    }

    pub fn memory_count(&self) -> Result<u64, StorageError> {
        let guard = self.lock()?;
        let count: i64 = guard.query_row("SELECT COUNT(*) FROM memories", [], |r| r.get(0))?;
        Ok(count as u64)
    }

    // -----------------------------------------------------------------------
    // approvals + send ledger
    // -----------------------------------------------------------------------

    /// Atomically claim an idempotency key inside `BEGIN IMMEDIATE`.
    ///
    /// Returns `true` for the single winner, `false` for any duplicate/replay.
    /// Concurrent callers are serialised by SQLite's write lock, so N racing
    /// callers produce exactly one `true`.
    pub fn claim_idempotency_key(
        &self,
        key: &str,
        approval_id: &str,
        source_id: &str,
        action: &str,
    ) -> Result<bool, StorageError> {
        if key.is_empty() {
            return Err(StorageError::Invalid(
                "idempotency_key must be non-empty".into(),
            ));
        }
        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO send_ledger
                (idempotency_key, approval_id, source_id, action, claimed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![key, approval_id, source_id, action, now_ms() as i64],
        )?;
        tx.commit()?;
        Ok(inserted == 1)
    }

    /// Mark a claimed ledger row as executed with a driver reference.
    pub fn mark_ledger_executed(&self, key: &str, driver_ref: &str) -> Result<(), StorageError> {
        let guard = self.lock()?;
        guard.execute(
            "UPDATE send_ledger SET executed = 1, driver_ref = ?2 WHERE idempotency_key = ?1",
            params![key, driver_ref],
        )?;
        Ok(())
    }

    /// True when `key` is already claimed.
    pub fn ledger_has_key(&self, key: &str) -> Result<bool, StorageError> {
        let guard = self.lock()?;
        let exists: Option<i64> = guard
            .query_row(
                "SELECT 1 FROM send_ledger WHERE idempotency_key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(exists.is_some())
    }

    /// P0-3: release a ledger claim that was never acted upon (rollback path
    /// when approval record creation failed). Only removes an unexecuted row.
    pub fn release_idempotency_key(&self, key: &str) -> Result<bool, StorageError> {
        let guard = self.lock()?;
        let removed = guard.execute(
            "DELETE FROM send_ledger WHERE idempotency_key = ?1 AND executed = 0",
            params![key],
        )?;
        Ok(removed > 0)
    }

    /// Insert a new approval record in `proposed` state (history seeded).
    pub fn create_approval(&self, record: &ApprovalRecord) -> Result<(), StorageError> {
        record.validate().map_err(StorageError::Invalid)?;
        let guard = self.lock()?;
        guard.execute(
            "INSERT INTO approvals
                (id, source_id, action, args_json, risk_level, transport, state, idempotency_key,
                 preview_json, requested_by, created_at_ms, updated_at_ms, expires_at_ms,
                 driver_ref, history_json, ext_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                record.id,
                record.source_id,
                record.action,
                serde_json::to_string(&record.args)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                serde_json::to_string(&record.risk_level)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                serde_json::to_string(&record.transport)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                serde_json::to_string(&record.state)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                record.idempotency_key,
                record
                    .preview
                    .as_ref()
                    .map(|p| serde_json::to_string(p))
                    .transpose()
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                record.requested_by,
                record.created_at_ms as i64,
                record.updated_at_ms as i64,
                record.expires_at_ms.map(|v| v as i64),
                record.driver_ref,
                serde_json::to_string(&record.history)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                record
                    .ext
                    .as_ref()
                    .map(|e| serde_json::to_string(e))
                    .transpose()
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
            ],
        )?;
        Ok(())
    }

    pub fn get_approval(&self, id: &str) -> Result<Option<ApprovalRecord>, StorageError> {
        let guard = self.lock()?;
        let mut stmt = guard.prepare(
            "SELECT id, source_id, action, args_json, risk_level, transport, state,
                    idempotency_key, preview_json, requested_by, created_at_ms,
                    updated_at_ms, expires_at_ms, driver_ref, history_json, ext_json
             FROM approvals WHERE id = ?1",
        )?;
        let row = stmt
            .query_row(params![id], map_approval_row)
            .optional()?;
        row.transpose().map_err(StorageError::Invalid)
    }

    pub fn list_approvals(
        &self,
        state: Option<ApprovalState>,
    ) -> Result<Vec<ApprovalRecord>, StorageError> {
        let guard = self.lock()?;
        let sql = match state {
            Some(_) => {
                "SELECT id, source_id, action, args_json, risk_level, transport, state,
                        idempotency_key, preview_json, requested_by, created_at_ms,
                        updated_at_ms, expires_at_ms, driver_ref, history_json, ext_json
                 FROM approvals WHERE state = ?1 ORDER BY updated_at_ms DESC, id ASC"
            }
            None => {
                "SELECT id, source_id, action, args_json, risk_level, transport, state,
                        idempotency_key, preview_json, requested_by, created_at_ms,
                        updated_at_ms, expires_at_ms, driver_ref, history_json, ext_json
                 FROM approvals ORDER BY updated_at_ms DESC, id ASC"
            }
        };
        let mut stmt = guard.prepare(sql)?;
        let mut out = Vec::new();
        if let Some(state) = state {
            let state_str = serde_json::to_string(&state)
                .map_err(|e| StorageError::Invalid(e.to_string()))?
                .trim_matches('"')
                .to_string();
            let rows = stmt.query_map(params![state_str], map_approval_row)?;
            for row in rows {
                out.push(row?.map_err(StorageError::Invalid)?);
            }
        } else {
            let rows = stmt.query_map([], map_approval_row)?;
            for row in rows {
                out.push(row?.map_err(StorageError::Invalid)?);
            }
        }
        Ok(out)
    }

    /// Load one approval row inside an existing transaction.
    fn load_approval_in_tx(
        tx: &rusqlite::Transaction<'_>,
        id: &str,
    ) -> Result<Option<ApprovalRecord>, StorageError> {
        let mut stmt = tx.prepare(
            "SELECT id, source_id, action, args_json, risk_level, transport, state,
                    idempotency_key, preview_json, requested_by, created_at_ms,
                    updated_at_ms, expires_at_ms, driver_ref, history_json, ext_json
             FROM approvals WHERE id = ?1",
        )?;
        let row = stmt.query_row(params![id], map_approval_row).optional()?;
        match row {
            Some(row) => Ok(Some(row.map_err(StorageError::Invalid)?)),
            None => Ok(None),
        }
    }

    /// Apply a state transition to a loaded record and persist it inside `tx`.
    /// Enforces `can_transition`; caller must have checked the edge already or
    /// accept `IllegalTransition` propagation.
    fn apply_transition_in_tx(
        tx: &rusqlite::Transaction<'_>,
        mut record: ApprovalRecord,
        next_state: ApprovalState,
        actor: &str,
        reason: Option<&str>,
        driver_ref: Option<&str>,
    ) -> Result<ApprovalRecord, StorageError> {
        let current = record.state;
        if !can_transition(current, next_state) {
            return Err(StorageError::IllegalTransition(format!(
                "{} -> {}",
                state_str(current),
                state_str(next_state)
            )));
        }
        let now = now_ms();
        record.history.push(ApprovalEvent {
            at_ms: now,
            from: Some(current),
            to: next_state,
            actor: Some(actor.to_string()),
            reason: reason.map(str::to_string),
        });
        record.state = next_state;
        record.updated_at_ms = now;
        if let Some(driver_ref) = driver_ref {
            record.driver_ref = Some(driver_ref.to_string());
        }
        let new_state = state_str(next_state);
        let history_json = serde_json::to_string(&record.history)
            .map_err(|e| StorageError::Invalid(e.to_string()))?;
        tx.execute(
            "UPDATE approvals SET state = ?1, updated_at_ms = ?2, history_json = ?3, driver_ref = ?4
             WHERE id = ?5",
            params![
                new_state,
                now as i64,
                history_json,
                record.driver_ref,
                record.id,
            ],
        )?;
        Ok(record)
    }

    /// Strictly apply `can_transition(current, next)`; reject illegal edges and
    /// any transition out of a terminal state. Persists the new state, the
    /// history entry and an optional `driver_ref`.
    pub fn transition_approval(
        &self,
        id: &str,
        next_state: ApprovalState,
        actor: &str,
        reason: Option<&str>,
        driver_ref: Option<&str>,
    ) -> Result<ApprovalRecord, StorageError> {
        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let record = Self::load_approval_in_tx(&tx, id)?
            .ok_or_else(|| StorageError::NotFound(id.to_string()))?;
        let updated = Self::apply_transition_in_tx(&tx, record, next_state, actor, reason, driver_ref)?;
        tx.commit()?;
        Ok(updated)
    }

    /// P0-2: atomically claim the approval's idempotency key AND transition
    /// `pending_approval -> executing` in ONE `BEGIN IMMEDIATE` transaction.
    ///
    /// - Key already claimed -> `DuplicateKey`, approval state untouched.
    /// - Approval not in `pending_approval` -> `NotPending(current)`, ledger
    ///   untouched (the transaction is rolled back).
    /// - Otherwise -> `Started(record)` with both effects committed together.
    pub fn claim_and_start_approval(
        &self,
        approval_id: &str,
        actor: &str,
    ) -> Result<ClaimStartOutcome, StorageError> {
        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let record = Self::load_approval_in_tx(&tx, approval_id)?
            .ok_or_else(|| StorageError::NotFound(approval_id.to_string()))?;
        if record.state != ApprovalState::PendingApproval
            || !can_transition(record.state, ApprovalState::Executing)
        {
            // Rollback: dropping `tx` reverts any changes (none yet).
            return Ok(ClaimStartOutcome::NotPending(record.state));
        }
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO send_ledger
                (idempotency_key, approval_id, source_id, action, claimed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                record.idempotency_key,
                record.id,
                record.source_id,
                record.action,
                now_ms() as i64,
            ],
        )?;
        if inserted != 1 {
            // Duplicate key: do not mutate approval state; tx drops -> rollback.
            return Ok(ClaimStartOutcome::DuplicateKey);
        }
        let started = Self::apply_transition_in_tx(
            &tx,
            record,
            ApprovalState::Executing,
            actor,
            Some("approved"),
            None,
        )?;
        tx.commit()?;
        Ok(ClaimStartOutcome::Started(started))
    }

    /// P0-2: for the `allow_whitelist` auto-exec path — atomically claim the
    /// idempotency key AND create the approval record then transition it
    /// `proposed -> executing` in ONE `BEGIN IMMEDIATE` transaction. Any
    /// failure rolls back everything (no orphaned ledger key or approval).
    pub fn claim_and_create_executing_approval(
        &self,
        record: &ApprovalRecord,
        actor: &str,
        reason: Option<&str>,
    ) -> Result<ClaimCreateOutcome, StorageError> {
        record.validate().map_err(StorageError::Invalid)?;
        if record.idempotency_key.is_empty() {
            return Err(StorageError::Invalid(
                "idempotency_key must be non-empty".into(),
            ));
        }
        let mut guard = self.lock()?;
        let tx = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO send_ledger
                (idempotency_key, approval_id, source_id, action, claimed_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                record.idempotency_key,
                record.id,
                record.source_id,
                record.action,
                now_ms() as i64,
            ],
        )?;
        if inserted != 1 {
            return Ok(ClaimCreateOutcome::DuplicateKey);
        }
        // Insert the approval record itself inside the same transaction.
        tx.execute(
            "INSERT INTO approvals
                (id, source_id, action, args_json, risk_level, transport, state, idempotency_key,
                 preview_json, requested_by, created_at_ms, updated_at_ms, expires_at_ms,
                 driver_ref, history_json, ext_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                record.id,
                record.source_id,
                record.action,
                serde_json::to_string(&record.args)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                serde_json::to_string(&record.risk_level)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                serde_json::to_string(&record.transport)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                serde_json::to_string(&record.state)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?
                    .trim_matches('"'),
                record.idempotency_key,
                record
                    .preview
                    .as_ref()
                    .map(|p| serde_json::to_string(p))
                    .transpose()
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                record.requested_by,
                record.created_at_ms as i64,
                record.updated_at_ms as i64,
                record.expires_at_ms.map(|v| v as i64),
                record.driver_ref,
                serde_json::to_string(&record.history)
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
                record
                    .ext
                    .as_ref()
                    .map(|e| serde_json::to_string(e))
                    .transpose()
                    .map_err(|e| StorageError::Invalid(e.to_string()))?,
            ],
        )?;
        let executing = Self::apply_transition_in_tx(
            &tx,
            record.clone(),
            ApprovalState::Executing,
            actor,
            reason,
            None,
        )?;
        tx.commit()?;
        Ok(ClaimCreateOutcome::Created(executing))
    }
}

fn state_str(state: ApprovalState) -> String {
    serde_json::to_string(&state)
        .unwrap_or_else(|_| "\"unknown\"".into())
        .trim_matches('"')
        .to_string()
}

fn item_kind_str(kind: ContextItemKind) -> &'static str {
    match kind {
        ContextItemKind::Message => "message",
        ContextItemKind::Conversation => "conversation",
        ContextItemKind::Document => "document",
        ContextItemKind::Event => "event",
        ContextItemKind::Issue => "issue",
        ContextItemKind::Memory => "memory",
        ContextItemKind::Other => "other",
    }
}

fn parse_item_kind(kind: &str) -> Result<ContextItemKind, String> {
    Ok(match kind {
        "message" => ContextItemKind::Message,
        "conversation" => ContextItemKind::Conversation,
        "document" => ContextItemKind::Document,
        "event" => ContextItemKind::Event,
        "issue" => ContextItemKind::Issue,
        "memory" => ContextItemKind::Memory,
        "other" => ContextItemKind::Other,
        other => return Err(format!("unknown item kind: {other}")),
    })
}

fn parse_event_type(raw: &str) -> Result<protocol_wire::ContextEventType, StorageError> {
    serde_json::from_value(Value::String(raw.to_string()))
        .map_err(|e| StorageError::Invalid(format!("event_type {raw:?}: {e}")))
}

fn encode_cursor(offset: i64) -> String {
    format!("items:{offset}")
}

fn decode_cursor(cursor: Option<&str>) -> Result<i64, StorageError> {
    match cursor {
        None => Ok(0),
        Some("") => Err(StorageError::Cursor("empty cursor".into())),
        Some(raw) => {
            let value = raw
                .strip_prefix("items:")
                .ok_or_else(|| StorageError::Cursor(format!("malformed cursor: {raw}")))?;
            // P0-4: accept only unsigned decimal offsets (reject negative values
            // like "items:-1" and anything that overflows i64).
            let parsed = value
                .parse::<u64>()
                .map_err(|_| StorageError::Cursor(format!("malformed cursor: {raw}")))?;
            i64::try_from(parsed)
                .map_err(|_| StorageError::Cursor(format!("malformed cursor: {raw}")))
        }
    }
}

fn kind_clause(alias: &str, kind_filter: &[String]) -> String {
    if kind_filter.is_empty() {
        return String::new();
    }
    let list = kind_filter
        .iter()
        .map(|k| format!("'{}'", k.replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(",");
    format!(" AND {alias}.kind IN ({list})")
}

fn since_clause(alias: &str, has_since: bool) -> String {
    if has_since {
        format!(" AND {alias}.timestamp_ms >= ?3")
    } else {
        String::new()
    }
}

fn build_sql(select: &str, order: &str, kind_filter: &[String], has_since: bool) -> String {
    // Param order for the non-FTS path:
    //   ?1 = offset, ?2 = limit_plus_one, ?3 = since_ms
    // We use "LIMIT ?2 OFFSET ?1" and place kind filtering in SQL when present.
    format!(
        "{select} WHERE 1=1{kind}{since} {order} LIMIT ?2 OFFSET ?1",
        kind = kind_clause("m", kind_filter),
        since = since_clause("m", has_since),
    )
}

fn build_sql_fts(kind_filter: &[String], has_since: bool) -> String {
    // Param order for the FTS path:
    //   ?1 = fts query, ?2 = offset, ?3 = limit_plus_one, ?4 = since_ms
    format!(
        "SELECT m.urn, m.source_id, m.kind, m.title, m.text, m.timestamp_ms,
                m.actors_json, m.parent_urn, m.tags_json, m.ext_json
         FROM memories_fts f
         JOIN memories m ON m.urn = f.urn
         WHERE memories_fts MATCH ?1{kind}{since}
         ORDER BY bm25(memories_fts), m.timestamp_ms ASC, m.urn ASC
         LIMIT ?3 OFFSET ?2",
        kind = kind_clause("m", kind_filter),
        since = if has_since { " AND m.timestamp_ms >= ?4".to_string() } else { String::new() },
    )
}

fn matches_filters(
    item: &ContextItem,
    kind_filter: &[String],
    since_ms: Option<u64>,
) -> bool {
    if !kind_filter.is_empty()
        && !kind_filter.iter().any(|k| *k == item_kind_str(item.kind))
    {
        return false;
    }
    if let Some(since) = since_ms {
        if item.timestamp_ms < since {
            return false;
        }
    }
    true
}

fn map_memory_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ContextItem, String>> {
    let urn_raw: String = row.get(0)?;
    let source_id: String = row.get(1)?;
    let kind_raw: String = row.get(2)?;
    let title: String = row.get(3)?;
    let text: String = row.get(4)?;
    let timestamp_ms: i64 = row.get(5)?;
    let actors_json: String = row.get(6)?;
    let parent_raw: Option<String> = row.get(7)?;
    let tags_json: String = row.get(8)?;
    let ext_json: String = row.get(9)?;
    Ok((|| -> Result<ContextItem, String> {
        let urn = Urn::try_from(urn_raw.clone()).map_err(|e| format!("urn: {e}"))?;
        let kind = parse_item_kind(&kind_raw)?;
        let actors = serde_json::from_str(&actors_json).map_err(|e| e.to_string())?;
        let parent_urn = match parent_raw {
            Some(raw) => Some(Urn::try_from(raw).map_err(|e| format!("parent_urn: {e}"))?),
            None => None,
        };
        let tags: Vec<String> = serde_json::from_str(&tags_json).map_err(|e| e.to_string())?;
        let ext_map: serde_json::Map<String, Value> =
            serde_json::from_str(&ext_json).map_err(|e| e.to_string())?;
        let ext = if ext_map.is_empty() {
            None
        } else {
            let typed: HashMap<String, protocol_wire::JsonObject> = ext_map
                .into_iter()
                .map(|(k, v)| match v {
                    Value::Object(obj) => Ok((k, obj)),
                    _ => Err(format!("ext namespace {k} is not an object")),
                })
                .collect::<Result<_, String>>()?;
            Some(typed.into_iter().collect())
        };
        Ok(ContextItem {
            urn,
            source_id,
            kind,
            title: if title.is_empty() { None } else { Some(title) },
            text,
            timestamp_ms: timestamp_ms as u64,
            actors,
            parent_urn: protocol_wire::NullableUrn::from(parent_urn),
            tags: Some(tags),
            ext,
        })
    })())
}

fn map_approval_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<ApprovalRecord, String>> {
    let id: String = row.get(0)?;
    let source_id: String = row.get(1)?;
    let action: String = row.get(2)?;
    let args_json: String = row.get(3)?;
    let risk_raw: String = row.get(4)?;
    let transport_raw: String = row.get(5)?;
    let state_raw: String = row.get(6)?;
    let idempotency_key: String = row.get(7)?;
    let preview_json: Option<String> = row.get(8)?;
    let requested_by: String = row.get(9)?;
    let created_at_ms: i64 = row.get(10)?;
    let updated_at_ms: i64 = row.get(11)?;
    let expires_at_ms: Option<i64> = row.get(12)?;
    let driver_ref: Option<String> = row.get(13)?;
    let history_json: String = row.get(14)?;
    let ext_json: Option<String> = row.get(15)?;
    Ok((|| -> Result<ApprovalRecord, String> {
        let risk_level: RiskLevel =
            serde_json::from_value(Value::String(risk_raw)).map_err(|e| e.to_string())?;
        let transport: WriteTransport =
            serde_json::from_value(Value::String(transport_raw)).map_err(|e| e.to_string())?;
        let state: ApprovalState =
            serde_json::from_value(Value::String(state_raw)).map_err(|e| e.to_string())?;
        let args = serde_json::from_str(&args_json).map_err(|e| e.to_string())?;
        let preview = match preview_json {
            Some(raw) => Some(serde_json::from_str(&raw).map_err(|e| e.to_string())?),
            None => None,
        };
        let history = serde_json::from_str(&history_json).map_err(|e| e.to_string())?;
        let ext = match ext_json {
            Some(raw) => Some(serde_json::from_str(&raw).map_err(|e| e.to_string())?),
            None => None,
        };
        Ok(ApprovalRecord {
            id,
            source_id,
            action,
            args,
            risk_level,
            transport,
            state,
            idempotency_key,
            preview,
            requested_by,
            created_at_ms: created_at_ms as u64,
            updated_at_ms: updated_at_ms as u64,
            expires_at_ms: expires_at_ms.map(|v| v as u64),
            driver_ref,
            history,
            ext,
        })
    })())
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol_wire::{ContextEventType, JsonObject};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "contextd-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_event(event_id: &str, ts: u64) -> ContextEvent {
        let mut payload = JsonObject::new();
        payload.insert("k".into(), Value::String("v".into()));
        ContextEvent {
            seq: 0,
            event_id: event_id.into(),
            source_id: "demo-im".into(),
            driver_id: "driver".into(),
            event_type: ContextEventType::MessageCreated,
            timestamp_ms: ts,
            payload,
        }
    }

    fn cycle(store: &Store, id: &str) -> ApprovalRecord {
        let rec = ApprovalRecord {
            id: id.into(),
            source_id: "demo-im".into(),
            action: "send_message".into(),
            args: JsonObject::new(),
            risk_level: RiskLevel::Medium,
            transport: WriteTransport::Http,
            state: ApprovalState::Proposed,
            idempotency_key: format!("idem-{id}"),
            preview: None,
            requested_by: "tester".into(),
            created_at_ms: 1,
            updated_at_ms: 1,
            expires_at_ms: None,
            driver_ref: None,
            history: vec![ApprovalEvent {
                at_ms: 1,
                from: None,
                to: ApprovalState::Proposed,
                actor: None,
                reason: None,
            }],
            ext: None,
        };
        store.create_approval(&rec).unwrap();
        store
            .transition_approval(id, ApprovalState::PendingApproval, "policy", None, None)
            .unwrap()
    }

    #[test]
    fn events_are_monotonic_dedup_and_replayable() {
        let dir = temp_dir("events");
        let store = open_state_dir(&dir).unwrap();
        let (seq1, inserted1) = store.append_event(&make_event("e1", 10)).unwrap();
        let (seq2, inserted2) = store.append_event(&make_event("e2", 20)).unwrap();
        let (seq1_dup, inserted_dup) = store.append_event(&make_event("e1", 10)).unwrap();
        assert!(inserted1 && inserted2);
        assert_eq!(seq1, 1);
        assert_eq!(seq2, 2);
        assert!(!inserted_dup);
        assert_eq!(seq1_dup, seq1);
        assert_eq!(store.event_count().unwrap(), 2);
        assert_eq!(store.last_seq().unwrap(), 2);

        let pulled = store.pull_events(0, 100).unwrap();
        assert_eq!(pulled.len(), 2);
        assert!(pulled[0].seq < pulled[1].seq);
        let after = store.pull_events(1, 100).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].event_id, "e2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn memory_upsert_query_pagination_roundtrip() {
        let dir = temp_dir("memories");
        let store = open_state_dir(&dir).unwrap();
        let mut ext: protocol_wire::ExtBag = Default::default();
        ext.insert(
            "custom_future".into(),
            serde_json::json!({"nested": {"a": [1, 2]}, "flag": true})
                .as_object()
                .unwrap()
                .clone(),
        );
        for i in 0..5u64 {
            let item = ContextItem {
                urn: Urn::new(format!("op://memory-local/item/m{i}")).unwrap(),
                source_id: "memory-local".into(),
                kind: ContextItemKind::Memory,
                title: Some(format!("note {i}")),
                text: format!("hello project memory number {i}"),
                timestamp_ms: 1000 + i * 10,
                actors: vec![],
                parent_urn: protocol_wire::NullableUrn::Absent,
                tags: Some(vec!["topic".into()]),
                ext: Some(ext.clone()),
            };
            store.upsert_memory(&item).unwrap();
        }
        assert_eq!(store.memory_count().unwrap(), 5);

        let page1 = store.query_memories("hello", None, None, None, 2).unwrap();
        assert_eq!(page1.items.len(), 2);
        assert!(page1.has_more);
        assert!(page1.next_cursor.is_some());
        let page2 = store
            .query_memories("hello", None, None, page1.next_cursor.as_deref(), 2)
            .unwrap();
        assert_eq!(page2.items.len(), 2);
        let page3 = store
            .query_memories("hello", None, None, page2.next_cursor.as_deref(), 2)
            .unwrap();
        assert_eq!(page3.items.len(), 1);
        assert!(!page3.has_more);
        // Unknown ext namespace survives verbatim.
        let ext_rt = page1.items[0].ext.as_ref().unwrap();
        assert_eq!(
            ext_rt["custom_future"]["nested"]["a"],
            serde_json::json!([1, 2])
        );

        // Empty query -> chronological order.
        let all = store.query_memories("", None, None, None, 10).unwrap();
        assert_eq!(all.items.len(), 5);
        assert_eq!(all.items[0].urn.as_str(), "op://memory-local/item/m0");
        let since = store.query_memories("", None, Some(1020), None, 10).unwrap();
        assert_eq!(since.items.len(), 3);
        let page = store.recent_memories(1010, 1040, None, None, 2).unwrap();
        assert_eq!(page.items[0].timestamp_ms, 1030);
        let next = store.recent_memories(1010, 1040, None, page.next_cursor.as_deref(), 2).unwrap();
        assert_eq!(next.items.len(), 1);
        assert_eq!(next.items[0].timestamp_ms, 1010);
        assert!(!next.has_more);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn approval_state_machine_and_ledger() {
        let dir = temp_dir("approvals");
        let store = open_state_dir(&dir).unwrap();
        let pending = cycle(&store, "a1");
        assert_eq!(pending.state, ApprovalState::PendingApproval);

        // pending -> rejected works
        let rejected = store
            .transition_approval("a1", ApprovalState::Rejected, "u", Some("no"), None)
            .unwrap();
        assert_eq!(rejected.state, ApprovalState::Rejected);
        // rejected -> executing rejected
        let err = store
            .transition_approval("a1", ApprovalState::Executing, "u", None, None)
            .unwrap_err();
        assert!(matches!(err, StorageError::IllegalTransition(_)));

        // happy path to verified
        cycle(&store, "a2");
        store
            .transition_approval("a2", ApprovalState::Executing, "u", Some("ok"), None)
            .unwrap();
        store
            .transition_approval(
                "a2",
                ApprovalState::AwaitingReceipt,
                "driver",
                None,
                Some("drv-1"),
            )
            .unwrap();
        let verified = store
            .transition_approval("a2", ApprovalState::Verified, "read", None, None)
            .unwrap();
        assert_eq!(verified.state, ApprovalState::Verified);
        assert_eq!(verified.driver_ref.as_deref(), Some("drv-1"));
        assert_eq!(verified.history.len(), 5);
        // verified -> executing rejected
        assert!(store
            .transition_approval("a2", ApprovalState::Executing, "u", None, None)
            .is_err());

        // ledger claim is exclusive
        assert!(store.claim_idempotency_key("k1", "a1", "demo-im", "send").unwrap());
        assert!(!store.claim_idempotency_key("k1", "a1", "demo-im", "send").unwrap());
        assert!(store.ledger_has_key("k1").unwrap());
        store.mark_ledger_executed("k1", "drv").unwrap();

        let listed = store.list_approvals(Some(ApprovalState::Verified)).unwrap();
        assert_eq!(listed.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
