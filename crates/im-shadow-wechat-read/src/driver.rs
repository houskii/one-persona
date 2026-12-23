//! WeChat 4 read-only driver core: mirrors `db_storage/session/session.db`,
//! `db_storage/contact/contact.db` and every `db_storage/message/message_*.db`
//! shard through [`sqlcipher_wal`] (`CipherProfile::WeChat4`) and serves the
//! canonical `read.*` RPCs plus `message.created` events.
//!
//! Table layouts match the real WeChat 4 schema:
//! - `session.db` `SessionTable (username, type, unread_count, summary,
//!   last_timestamp, sort_timestamp, last_msg_sender,
//!   last_sender_display_name)`
//! - `contact.db` `contact (username, alias, nick_name, remark, description)`
//! - `message_*.db` `Msg_<md5(username)> (local_id, server_id, local_type,
//!   sort_seq, create_time, real_sender_id, message_content)` with an optional
//!   `Name2Id` table (`rowid -> user_name`) used to resolve `real_sender_id`.
//!
//! Multi-account resolution scans the real macOS WeChat account root
//! (`~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files`,
//! falling back to `~/.im-shadow/wechat`), newest account first, and verifies
//! page 1 of `session.db` (or the first message shard) with
//! `verify_page1(CipherProfile::WeChat4, key, &page1)` before accepting an
//! account. Matching by filename alone is not enough: accounts share names.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use protocol_wire::{
    ActorRef, ContextEvent, ContextEventType, Conversation, ConversationCapabilities, ConversationKind,
    ExtBag, JsonObject, Message, MessageContentType, MessageStatus, Urn, WriteMode,
};
use rusqlite::types::Value as SqlValue;
use rusqlite::Connection;
use serde_json::{json, Value};
use sqlcipher_wal::{verify_page1, CipherProfile, KeyStore, MirrorError, SqlCipherMirror, TransientMirrorError};

pub const SOURCE_ID: &str = "wechat";
pub const DRIVER_ID: &str = "im-shadow-wechat-read";

/// Driver config (from `plugin.initialize` params.config).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct DriverConfig {
    pub source_dir: Option<String>,
    pub keys_path: Option<String>,
    pub poll_interval_ms: Option<u64>,
    pub my_user_id: Option<String>,
}

impl DriverConfig {
    pub fn poll_interval(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.poll_interval_ms.unwrap_or(1000).max(50))
    }
}

#[derive(Debug, Clone)]
pub struct AccountResolution {
    pub account_dir: PathBuf,
    pub keys: KeyStore,
    pub hint: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SessionRow {
    pub username: String,
    pub type_: i64,
    pub unread_cnt: u64,
    pub summary: String,
    pub last_timestamp_ms: u64,
    pub sort_timestamp_ms: u64,
    pub last_sender_display_name: Option<String>,
    /// Display title enriched from `contact.db` (remark → nick_name → alias →
    /// username), or the raw username when no contact exists.
    pub title: String,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct ContactRow {
    pub username: String,
    pub alias: Option<String>,
    pub nick_name: Option<String>,
    pub remark: Option<String>,
    pub description: Option<String>,
}

/// One message row read from a `Msg_<md5>` shard table.
#[derive(Debug, Clone)]
pub struct WeChatMessageRow {
    pub native_id: String,
    pub local_id: i64,
    pub server_id: Option<String>,
    pub talker_id: String,
    pub sender_id: String,
    pub create_time_ms: u64,
    pub local_type: i64,
    pub sort_seq: i64,
    pub content: String,
}

#[derive(Debug, thiserror::Error)]
pub enum DriverError {
    #[error("auth required: {0}")]
    AuthRequired(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid params: {0}")]
    InvalidParams(String),
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("mirror error: {0}")]
    Mirror(#[from] MirrorError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl DriverError {
    pub fn rpc_code(&self) -> i64 {
        match self {
            DriverError::AuthRequired(_) => -32001,
            DriverError::NotFound(_) | DriverError::InvalidParams(_) => -32602,
            DriverError::Mirror(_) => -32004,
            DriverError::Database(_) | DriverError::Io(_) => -32603,
        }
    }
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

/// Normalize a timestamp recorded in seconds or milliseconds to Unix ms.
pub fn normalize_ts_ms(raw: i64) -> u64 {
    if raw <= 0 {
        return 0;
    }
    let v = raw as u64;
    if v < 1_000_000_000_000 {
        v.saturating_mul(1000)
    } else {
        v
    }
}

/// Conversation kind for a WeChat session: `@chatroom` usernames or
/// `type == 2` are groups, `gh_` official accounts are channels, else DM.
pub fn session_kind(username: &str, type_: i64) -> String {
    if username.ends_with("@chatroom") || type_ == 2 {
        "group".into()
    } else if username.starts_with("gh_") {
        "channel".into()
    } else {
        "dm".into()
    }
}

/// Decode a `message_content` column that may be TEXT or BLOB (UTF-8 lossy).
fn content_string(raw: &SqlValue) -> String {
    match raw {
        SqlValue::Text(t) => t.clone(),
        SqlValue::Blob(b) => String::from_utf8_lossy(b).into_owned(),
        SqlValue::Integer(i) => i.to_string(),
        SqlValue::Real(f) => format!("{f}"),
        SqlValue::Null => String::new(),
    }
}

/// Decode a `server_id` column that may be INTEGER (real WeChat 4) or TEXT.
fn server_id_string(raw: &SqlValue) -> Option<String> {
    match raw {
        SqlValue::Null => None,
        SqlValue::Integer(0) => None,
        SqlValue::Integer(i) => Some(i.to_string()),
        SqlValue::Real(f) if *f == 0.0 => None,
        SqlValue::Real(f) => Some(format!("{f}")),
        SqlValue::Text(t) => {
            let trimmed = t.trim();
            if trimmed.is_empty() || trimmed == "0" {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        SqlValue::Blob(_) => None,
    }
}

// ---------------------------------------------------------------------------
// Account resolution
// ---------------------------------------------------------------------------

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// The real macOS WeChat 4 account container root.
fn macos_wechat_root() -> PathBuf {
    home_dir().unwrap_or_else(|| PathBuf::from("."))
        .join("Library")
        .join("Containers")
        .join("com.tencent.xinWeChat")
        .join("Data")
        .join("Documents")
        .join("xwechat_files")
}

/// Default accounts root: the real macOS WeChat container path when it
/// exists, else the legacy `~/.im-shadow/wechat`; `IM_SHADOW_WECHAT_ROOT`
/// always wins.
fn default_accounts_root() -> PathBuf {
    if let Some(root) = std::env::var_os("IM_SHADOW_WECHAT_ROOT") {
        return PathBuf::from(root);
    }
    let mac_root = macos_wechat_root();
    if mac_root.is_dir() {
        return mac_root;
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".im-shadow")
        .join("wechat")
}

/// Default `keys.json` lookup location (`~/.im-shadow/wechat/keys.json`),
/// independent of the account root.
fn default_keys_path() -> PathBuf {
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".im-shadow")
        .join("wechat")
        .join("keys.json")
}

/// `db_storage` directory for an account dir. Real macOS account dirs use
/// `db_storage` nested under the account folder.
fn db_storage_of(account_dir: &Path) -> PathBuf {
    account_dir.join("db_storage")
}

fn has_wechat_layout(account_dir: &Path) -> bool {
    db_storage_of(account_dir).join("session").join("session.db").is_file()
        || db_storage_of(account_dir).join("message").is_dir()
}

fn newest_mtime(account_dir: &Path) -> SystemTime {
    let session = db_storage_of(account_dir)
        .join("session")
        .join("session.db");
    let msg_dir = db_storage_of(account_dir).join("message");
    let mut newest: Option<SystemTime> = std::fs::metadata(&session)
        .ok()
        .and_then(|m| m.modified().ok());
    if let Ok(entries) = std::fs::read_dir(&msg_dir) {
        for e in entries.flatten() {
            if let Ok(m) = e.metadata() {
                if let Ok(t) = m.modified() {
                    newest = Some(match newest {
                        Some(prev) => prev.max(t),
                        None => t,
                    });
                }
            }
        }
    }
    newest.unwrap_or(UNIX_EPOCH)
}

fn load_keys(path: &Path) -> Result<KeyStore, DriverError> {
    if !path.is_file() {
        return Err(DriverError::AuthRequired(format!(
            "keys file not found: {}",
            path.display()
        )));
    }
    KeyStore::load(path).map_err(|e| DriverError::AuthRequired(format!("{}: {e}", path.display())))
}

/// Read the first 4096 bytes of `db_path` with a read-only `File::open`.
fn read_page1(db_path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut file = std::fs::File::open(db_path).ok()?;
    let mut page1 = vec![0u8; sqlcipher_wal::PAGE_SIZE];
    file.read_exact(&mut page1).ok()?;
    Some(page1)
}

/// Verify page 1 of `db_path` using the key for `db_name` (full relative path
/// or basename) with `verify_page1(CipherProfile::WeChat4, key, &page1)`. If
/// the key store records a `salt_hex`, `page1[0..16]` must equal it too.
fn page1_matches_wechat(path: &Path, keys: &KeyStore, names: &[&str]) -> bool {
    let Some(page1) = read_page1(path) else { return false };
    for name in names {
        let Some(key) = keys.get(name) else { continue };
        if !verify_page1(CipherProfile::WeChat4, key, &page1) {
            continue;
        }
        if let Some(salt) = keys.get_salt(name) {
            if page1.len() < 16 || &page1[..16] != salt.as_slice() {
                continue;
            }
        }
        return true;
    }
    false
}

/// Parse `message_<digits>.db` and return the numeric shard index, ignoring
/// auxiliary databases such as `message_fts.db` or `message_resource.db`.
fn numeric_message_shard_index(name: &str) -> Option<u64> {
    let stem = name
        .strip_prefix("message_")
        .and_then(|s| s.strip_suffix(".db"))?;
    if !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_digit()) {
        stem.parse::<u64>().ok()
    } else {
        None
    }
}

/// True when page 1 of the account's `session.db` (or the first numeric
/// `message_<digits>.db` shard) verifies against a key from `keys`. Matching
/// by filename alone is not enough: multiple accounts share database filenames.
fn keys_match_account(keys: &KeyStore, account_dir: &Path) -> bool {
    let db_storage = db_storage_of(account_dir);
    let session_candidates = [
        ("db_storage/session/session.db".to_string(), db_storage.join("session").join("session.db")),
        ("session.db".to_string(), db_storage.join("session").join("session.db")),
    ];
    for (rel, path) in &session_candidates {
        if path.is_file() && page1_matches_wechat(path, keys, &["db_storage/session/session.db", "session.db", rel.as_str()]) {
            return true;
        }
    }
    // Fall back to the first numeric message_<digits>.db shard (never fts/resource).
    let msg_dir = db_storage.join("message");
    if let Ok(mut entries) = std::fs::read_dir(&msg_dir) {
        let mut shards: Vec<(u64, String)> = entries
            .by_ref()
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_string();
                let idx = numeric_message_shard_index(&name)?;
                Some((idx, name))
            })
            .collect();
        shards.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        for (_, shard) in shards {
            let path = msg_dir.join(&shard);
            let rel = format!("db_storage/message/{shard}");
            if page1_matches_wechat(&path, keys, &[rel.as_str(), shard.as_str()]) {
                return true;
            }
        }
    }
    false
}

/// Resolve the account directory + keys.
///
/// - `config.source_dir` set: use it directly.
/// - otherwise scan the default accounts root, newest account first; pick the
///   first whose databases verify page 1 against `keys.json`. If the newest
///   account lacks a matching key, fall back to an older candidate and surface
///   a hint.
pub fn resolve_account(config: &DriverConfig) -> Result<AccountResolution, DriverError> {
    let root = default_accounts_root();
    let default_keys = default_keys_path();
    let explicit_keys = config
        .keys_path
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("IM_SHADOW_WECHAT_KEYS").map(PathBuf::from));

    if let Some(source_dir) = &config.source_dir {
        let dir = PathBuf::from(source_dir);
        if !dir.is_dir() {
            return Err(DriverError::AuthRequired(format!(
                "wechat source_dir does not exist: {}",
                dir.display()
            )));
        }
        let key_path = explicit_keys
            .clone()
            .or_else(|| {
                let in_dir = dir.join("keys.json");
                in_dir.is_file().then_some(in_dir)
            })
            .or_else(|| {
                let parent = dir.parent().map(|p| p.join("keys.json"));
                parent.filter(|p| p.is_file())
            })
            .or_else(|| {
                // The real keys file lives at ~/.im-shadow/wechat/keys.json
                // even when the account dir is the macOS container path.
                let defaults = default_keys.clone();
                defaults.is_file().then_some(defaults)
            })
            .unwrap_or(default_keys.clone());
        let keys = load_keys(&key_path).map_err(|_| {
            DriverError::AuthRequired(format!(
                "wechat keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
                key_path.display()
            ))
        })?;
        return Ok(AccountResolution {
            account_dir: dir,
            keys,
            hint: None,
        });
    }

    let entries = match std::fs::read_dir(&root) {
        Ok(e) => e,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(DriverError::AuthRequired(format!(
                "wechat account root not found: {} (set config.source_dir or config.keys_path)",
                root.display()
            )));
        }
        Err(err) => return Err(DriverError::Io(err)),
    };
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && has_wechat_layout(&path) {
            candidates.push((newest_mtime(&path), path));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    if candidates.is_empty() {
        return Err(DriverError::AuthRequired(format!(
            "no wechat account directory with db_storage/session/session.db found under {}",
            root.display()
        )));
    }

    // Key lookup: explicit path (config / env) first, then the default
    // `~/.im-shadow/wechat/keys.json`, then `<root>/keys.json` for test/dev
    // roots that keep keys beside the account dirs.
    let key_path = explicit_keys.clone().unwrap_or_else(|| {
        if default_keys.is_file() {
            default_keys.clone()
        } else {
            let root_keys = root.join("keys.json");
            if root_keys.is_file() {
                root_keys
            } else {
                default_keys.clone()
            }
        }
    });
    let keys = load_keys(&key_path).map_err(|_| {
        DriverError::AuthRequired(format!(
            "wechat keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
            key_path.display()
        ))
    })?;

    let mut hint: Option<String> = None;
    for (_, dir) in &candidates {
        if keys_match_account(&keys, dir) {
            return Ok(AccountResolution {
                account_dir: dir.clone(),
                keys,
                hint,
            });
        }
        if hint.is_none() {
            hint = Some(format!(
                "newest wechat account {} has no matching key in {}; falling back to an older account with keys",
                dir.display(),
                key_path.display()
            ));
        }
    }
    Err(DriverError::AuthRequired(format!(
        "no wechat account under {} matches keys in {}; update keys.json for the newest account",
        root.display(),
        key_path.display()
    )))
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/// Per-`(shard, table)` high-water mark: exact lexicographical max tuple
/// `(sort_seq, local_id)` observed in that `Msg_*` table. Polling queries
/// `sort_seq > ? OR (sort_seq = ? AND local_id > ?)` per table so independent
/// `local_id` spaces across tables or out-of-order `local_id` values can never
/// synthesize a nonexistent watermark pair and skip new rows.
#[derive(Debug, Clone, Copy, Default)]
struct TableWatermark {
    max_sort_seq: i64,
    max_local_id: i64,
    has_rows: bool,
}

pub struct WeChatDriver {
    pub config: DriverConfig,
    pub workspace: PathBuf,
    pub account_dir: PathBuf,
    pub keys: KeyStore,
    pub hint: Option<String>,
    /// logical name (e.g. "session.db") → mirror
    mirrors: HashMap<String, Arc<SqlCipherMirror>>,
    /// message shard db basenames (e.g. "message_0.db")
    shard_names: Vec<String>,
    /// per-`(shard, table)` exact `(sort_seq, local_id)` high-water state
    watermarks: HashMap<(String, String), TableWatermark>,
    /// recently emitted native ids for deduplication
    seen_messages: HashSet<String>,
    pub last_error: Option<String>,
}

/// WeChat local_type → canonical content type.
pub fn content_type_for_local_type(local_type: i64) -> MessageContentType {
    match local_type {
        1 => MessageContentType::Text,
        3 => MessageContentType::Image,
        34 => MessageContentType::Audio,
        43 => MessageContentType::Video,
        47 => MessageContentType::Other, // sticker
        49 => MessageContentType::Card,
        10000 => MessageContentType::System,
        _ => MessageContentType::Other,
    }
}

/// `md5(username)` lowercase hex, used for the `Msg_<md5>` table name.
pub fn msg_table_for(username: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(username.as_bytes());
    format!("Msg_{}", hex::encode(hasher.finalize()))
}

impl WeChatDriver {
    pub fn open(config: DriverConfig, workspace: PathBuf) -> Result<Self, DriverError> {
        let resolution = resolve_account(&config)?;
        let mut driver = Self {
            config,
            workspace,
            account_dir: resolution.account_dir,
            keys: resolution.keys,
            hint: resolution.hint,
            mirrors: HashMap::new(),
            shard_names: Vec::new(),
            watermarks: HashMap::new(),
            seen_messages: HashSet::new(),
            last_error: None,
        };
        driver.build_mirrors()?;
        driver.seed_baseline()?;
        Ok(driver)
    }

    fn db_storage(&self) -> PathBuf {
        db_storage_of(&self.account_dir)
    }

    fn build_mirrors(&mut self) -> Result<(), DriverError> {
        // session.db + contact.db
        for (logical, rel, path) in [
            (
                "session.db",
                "db_storage/session/session.db",
                self.db_storage().join("session").join("session.db"),
            ),
            (
                "contact.db",
                "db_storage/contact/contact.db",
                self.db_storage().join("contact").join("contact.db"),
            ),
        ] {
            if !path.is_file() {
                if logical == "session.db" {
                    return Err(DriverError::AuthRequired(format!(
                        "wechat database not found: {}",
                        path.display()
                    )));
                }
                continue;
            }
            let Some(key) = self.keys.get(rel).or_else(|| self.keys.get(logical)).copied() else {
                if logical == "session.db" {
                    return Err(DriverError::AuthRequired(format!(
                        "wechat keys.json has no key for {logical}"
                    )));
                }
                continue;
            };
            let per_db_ws = self.workspace.join(logical);
            let mirror = SqlCipherMirror::new(&per_db_ws, &path, CipherProfile::WeChat4, key)?;
            mirror.refresh()?;
            self.mirrors.insert(logical.to_string(), Arc::new(mirror));
        }
        // message_<digits>.db shards (ignore message_fts.db / message_resource.db)
        let msg_dir = self.db_storage().join("message");
        let mut shards: Vec<(u64, String)> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&msg_dir) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if let Some(idx) = numeric_message_shard_index(&name) {
                    shards.push((idx, name));
                }
            }
        }
        shards.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        for (_, name) in &shards {
            let path = msg_dir.join(name);
            let rel = format!("db_storage/message/{name}");
            let Some(key) = self.keys.get(&rel).or_else(|| self.keys.get(name)).copied() else {
                // A shard without a key is skipped (other shards still work).
                continue;
            };
            let per_db_ws = self.workspace.join(name);
            let mirror = SqlCipherMirror::new(&per_db_ws, &path, CipherProfile::WeChat4, key)?;
            mirror.refresh()?;
            self.mirrors.insert(name.clone(), Arc::new(mirror));
            self.shard_names.push(name.clone());
        }
        Ok(())
    }

    pub fn mirror(&self, name: &str) -> Option<Arc<SqlCipherMirror>> {
        self.mirrors.get(name).cloned()
    }

    pub fn refresh_all(&mut self) -> Result<bool, DriverError> {
        let mut changed = false;
        for mirror in self.mirrors.values() {
            match mirror.refresh() {
                Ok(sqlcipher_wal::RefreshOutcome::Unchanged) => {}
                Ok(_) => changed = true,
                Err(MirrorError::WalReset(_)) => {
                    mirror.rebuild()?;
                    changed = true;
                }
                Err(err) => return Err(DriverError::Mirror(err)),
            }
        }
        Ok(changed)
    }

    /// Seed per-`(shard, table)` high-water marks using the exact
    /// lexicographically greatest `(sort_seq, local_id)` row in each `Msg_*`
    /// table (`ORDER BY COALESCE(sort_seq, 0) DESC, local_id DESC LIMIT 1`).
    fn seed_baseline(&mut self) -> Result<(), DriverError> {
        let mut watermarks: HashMap<(String, String), TableWatermark> = HashMap::new();
        for shard in &self.shard_names {
            let table_wms: Vec<(String, TableWatermark)> = self.with_conn(shard, |conn| {
                let tables = msg_tables(conn)?;
                let mut out = Vec::with_capacity(tables.len());
                for table in tables {
                    let mut stmt = conn.prepare(&format!(
                        "SELECT COALESCE(sort_seq, 0), local_id FROM {table}
                         ORDER BY COALESCE(sort_seq, 0) DESC, local_id DESC LIMIT 1"
                    ))?;
                    let mut rows = stmt.query([])?;
                    let wm = if let Some(r) = rows.next()? {
                        TableWatermark {
                            max_sort_seq: r.get(0)?,
                            max_local_id: r.get(1)?,
                            has_rows: true,
                        }
                    } else {
                        TableWatermark::default()
                    };
                    out.push((table, wm));
                }
                Ok(out)
            })?;
            for (table, wm) in table_wms {
                watermarks.insert((shard.clone(), table), wm);
            }
        }
        self.watermarks = watermarks;
        Ok(())
    }

    fn with_conn<T>(
        &self,
        name: &str,
        f: impl FnOnce(&Connection) -> Result<T, DriverError>,
    ) -> Result<T, DriverError> {
        let mirror = self.mirror(name).ok_or_else(|| {
            DriverError::AuthRequired(format!("wechat database {name} is not available"))
        })?;
        mirror
            .with_read_conn(|conn| {
                f(conn).map_err(|e| match e {
                    DriverError::Database(d) => MirrorError::Database(d),
                    DriverError::Mirror(m) => m,
                    other => MirrorError::Transient(TransientMirrorError(other.to_string())),
                })
            })
            .map_err(|e| match e {
                MirrorError::Database(d) => DriverError::Database(d),
                other => DriverError::Mirror(other),
            })
    }

    /// Sessions from `session.db.SessionTable`, enriched with contact display
    /// names and ordered `sort_timestamp DESC, username ASC`.
    pub fn sessions(&self) -> Result<Vec<SessionRow>, DriverError> {
        if self.mirror("session.db").is_none() {
            return Ok(Vec::new());
        }
        let contacts = self.contact_map();
        self.with_conn("session.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT username, COALESCE(type, 0), COALESCE(unread_count, 0), summary,
                        COALESCE(last_timestamp, 0), COALESCE(sort_timestamp, 0),
                        last_msg_sender, last_sender_display_name
                 FROM SessionTable
                 ORDER BY COALESCE(sort_timestamp, 0) DESC, username ASC",
            )?;
            let raw = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, Option<String>>(7)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut out = Vec::with_capacity(raw.len());
            for (username, type_, unread_cnt, summary, last_ts, sort_ts, _last_sender, last_sender_display_name) in raw
            {
                let contact = contacts.get(&username);
                let title = contact
                    .and_then(|c| {
                        c.remark
                            .clone()
                            .filter(|s| !s.is_empty())
                            .or_else(|| c.nick_name.clone().filter(|s| !s.is_empty()))
                            .or_else(|| c.alias.clone().filter(|s| !s.is_empty()))
                    })
                    .unwrap_or_else(|| username.clone());
                let kind = session_kind(&username, type_);
                out.push(SessionRow {
                    username,
                    type_,
                    unread_cnt: unread_cnt as u64,
                    summary: summary.filter(|s| !s.is_empty()).unwrap_or_default(),
                    last_timestamp_ms: normalize_ts_ms(last_ts),
                    sort_timestamp_ms: normalize_ts_ms(sort_ts),
                    last_sender_display_name,
                    title,
                    kind,
                });
            }
            Ok(out)
        })
    }

    /// Contacts from `contact.db.contact` (real columns: `username, alias,
    /// nick_name, remark, description` — there is no `is_bot` column).
    pub fn contacts(&self) -> Result<Vec<ContactRow>, DriverError> {
        if self.mirror("contact.db").is_none() {
            return Ok(Vec::new());
        }
        self.with_conn("contact.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT username, alias, nick_name, remark, description FROM contact ORDER BY username ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ContactRow {
                        username: r.get(0)?,
                        alias: r.get(1)?,
                        nick_name: r.get(2)?,
                        remark: r.get(3)?,
                        description: r.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    fn contact_map(&self) -> HashMap<String, ContactRow> {
        self.contacts()
            .unwrap_or_default()
            .into_iter()
            .map(|c| (c.username.clone(), c))
            .collect()
    }

    /// Query one `Msg_<md5(conversation)>` table with SQL-pushed filtering and
    /// ordering, across every shard that contains the table:
    ///
    /// - no cursor: the newest `limit` messages (newest-first)
    /// - `before_cursor`: strictly older than the cursor (newest-first)
    /// - `after_cursor`: strictly newer than the cursor (newest-first); an
    ///   unknown cursor yields an empty page
    ///
    /// Returns `(rows newest-first, has_more)`.
    pub fn query_message_page(
        &self,
        conversation_id: &str,
        limit: usize,
        before: Option<&str>,
        after: Option<&str>,
    ) -> Result<(Vec<WeChatMessageRow>, bool), DriverError> {
        let table = msg_table_for(conversation_id);
        let mut merged: Vec<WeChatMessageRow> = Vec::new();
        let mut has_more = false;
        for shard in &self.shard_names {
            if self.mirror(shard).is_none() {
                continue;
            }
            let (rows, more) = self.with_conn(shard, |conn| {
                let tables = msg_tables(conn)?;
                if !tables.iter().any(|t| t == &table) {
                    return Ok((Vec::new(), false));
                }
                let has_name2id = table_exists(conn, "Name2Id")?;
                let sender_expr = if has_name2id {
                    "COALESCE(n.user_name, '')"
                } else {
                    "''"
                };
                let join = if has_name2id {
                    "LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id"
                } else {
                    ""
                };
                // Resolve the cursor row's (sort order key, local_id) in this
                // shard: cursor id is either a `server_id` or `{username}:{local_id}`.
                let resolve_cursor = |cursor: &str| -> Result<Option<(i64, i64)>, DriverError> {
                    let (local_id_opt, server_opt) = parse_cursor(cursor, conversation_id);
                    let mut stmt = if server_opt.is_some() {
                        conn.prepare(&format!(
                            "SELECT COALESCE(sort_seq, 0), COALESCE(local_id, 0) FROM {} m
                             WHERE CAST(m.server_id AS TEXT) = ?1 LIMIT 1",
                            table
                        ))?
                    } else {
                        conn.prepare(&format!(
                            "SELECT COALESCE(sort_seq, 0), COALESCE(local_id, 0) FROM {} m
                             WHERE m.local_id = ?1 LIMIT 1",
                            table
                        ))?
                    };
                    let mut rows = if let Some(server) = &server_opt {
                        stmt.query([server.clone()])?
                    } else {
                        stmt.query([local_id_opt.unwrap_or(0)])?
                    };
                    match rows.next()? {
                        Some(r) => Ok(Some((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))),
                        None => Ok(None),
                    }
                };
                let fetch_limit = limit as i64 + 1;
                let select_sql = |where_clause: &str| {
                    format!(
                        "SELECT m.local_id, m.server_id, m.local_type, COALESCE(m.sort_seq, 0),
                                COALESCE(m.create_time, 0), m.message_content,
                                {sender_expr}
                         FROM {table} m {join}
                         WHERE {where_clause}
                         ORDER BY m.sort_seq DESC, m.local_id DESC
                         LIMIT ?"
                    )
                };
                let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<WeChatMessageRow> {
                    let local_id: i64 = r.get(0)?;
                    let server_id = server_id_string(&r.get::<_, SqlValue>(1)?);
                    let local_type: i64 = r.get(2)?;
                    let sort_seq: i64 = r.get(3)?;
                    let create_time: i64 = r.get(4)?;
                    let content_col: SqlValue = r.get(5)?;
                    let sender_id: String = r.get(6)?;
                    let native_id = match &server_id {
                        Some(sid) if !sid.is_empty() => sid.clone(),
                        _ => format!("{conversation_id}:{local_id}"),
                    };
                    Ok(WeChatMessageRow {
                        native_id,
                        local_id,
                        server_id: server_id.filter(|s| !s.is_empty()),
                        talker_id: conversation_id.to_string(),
                        sender_id,
                        create_time_ms: normalize_ts_ms(create_time),
                        local_type,
                        sort_seq,
                        content: content_string(&content_col),
                    })
                };
                let mut out: Vec<WeChatMessageRow> = Vec::new();
                let more;
                match (before, after) {
                    (Some(before_id), None) => {
                        let Some((sort_seq, local_id)) = resolve_cursor(before_id)? else {
                            return Ok((Vec::new(), false));
                        };
                        let sql = select_sql(
                            "(m.sort_seq < ?1 OR (m.sort_seq = ?1 AND m.local_id < ?2))",
                        );
                        let mut stmt = conn.prepare(&sql)?;
                        let mapped = stmt
                            .query_map(rusqlite::params![sort_seq, local_id, fetch_limit], map_row)?
                            .collect::<Result<Vec<_>, _>>()?;
                        more = mapped.len() as i64 > limit as i64;
                        out.extend(mapped.into_iter().take(limit));
                    }
                    (None, Some(after_id)) => {
                        let Some((sort_seq, local_id)) = resolve_cursor(after_id)? else {
                            return Ok((Vec::new(), false));
                        };
                        let sql = select_sql(
                            "(m.sort_seq > ?1 OR (m.sort_seq = ?1 AND m.local_id > ?2))",
                        );
                        let mut stmt = conn.prepare(&sql)?;
                        let mapped = stmt
                            .query_map(rusqlite::params![sort_seq, local_id, fetch_limit], map_row)?
                            .collect::<Result<Vec<_>, _>>()?;
                        more = mapped.len() as i64 > limit as i64;
                        out.extend(mapped.into_iter().take(limit));
                    }
                    (None, None) => {
                        let sql = select_sql("1 = 1");
                        let mut stmt = conn.prepare(&sql)?;
                        let mapped = stmt
                            .query_map(rusqlite::params![fetch_limit], map_row)?
                            .collect::<Result<Vec<_>, _>>()?;
                        more = mapped.len() as i64 > limit as i64;
                        out.extend(mapped.into_iter().take(limit));
                    }
                    (Some(_), Some(_)) => {
                        return Err(DriverError::InvalidParams(
                            "before_cursor and after_cursor are mutually exclusive".into(),
                        ))
                    }
                }
                Ok((out, more))
            })?;
            has_more = has_more || more;
            merged.extend(rows);
        }
        merged.sort_by(|a, b| {
            b.sort_seq
                .cmp(&a.sort_seq)
                .then(b.local_id.cmp(&a.local_id))
        });
        if merged.len() > limit {
            merged.truncate(limit);
            has_more = true;
        }
        Ok((merged, has_more))
    }

    /// Convenience: query messages for one chat (newest-first, bounded).
    pub fn query_messages(&self, chat_filter: Option<&str>) -> Result<Vec<WeChatMessageRow>, DriverError> {
        match chat_filter {
            Some(chat) => Ok(self.query_message_page(chat, 500, None, None)?.0),
            None => {
                // All chats across shards: one page per known session table.
                let mut out = Vec::new();
                for shard in &self.shard_names {
                    let tables: Vec<String> = self.with_conn(shard, |conn| msg_tables(conn))?;
                    for table in tables {
                        let rows = self.with_conn(shard, |conn| {
                            let has_name2id = table_exists(conn, "Name2Id")?;
                            let sender_expr = if has_name2id {
                                "COALESCE(n.user_name, '')"
                            } else {
                                "''"
                            };
                            let join = if has_name2id {
                                "LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id"
                            } else {
                                ""
                            };
                            let sql = format!(
                                "SELECT m.local_id, m.server_id, m.local_type, COALESCE(m.sort_seq, 0),
                                        COALESCE(m.create_time, 0), m.message_content, {sender_expr}
                                 FROM {table} m {join} ORDER BY m.sort_seq ASC, m.local_id ASC LIMIT 500"
                            );
                            let mut stmt = conn.prepare(&sql)?;
                            let mapped = stmt
                                .query_map([], |r| {
                                    let local_id: i64 = r.get(0)?;
                                    let server_id = server_id_string(&r.get::<_, SqlValue>(1)?);
                                    let native_id = match &server_id {
                                        Some(sid) if !sid.is_empty() => sid.clone(),
                                        _ => format!("{table}:{local_id}"),
                                    };
                                    Ok(WeChatMessageRow {
                                        native_id,
                                        local_id,
                                        server_id: server_id.filter(|s| !s.is_empty()),
                                        talker_id: table.clone(),
                                        sender_id: r.get(6)?,
                                        create_time_ms: normalize_ts_ms(r.get::<_, i64>(4)?),
                                        local_type: r.get(2)?,
                                        sort_seq: r.get(3)?,
                                        content: content_string(&r.get::<_, SqlValue>(5)?),
                                    })
                                })?
                                .collect::<Result<Vec<_>, _>>()?;
                            Ok(mapped)
                        })?;
                        out.extend(rows);
                    }
                }
                Ok(out)
            }
        }
    }

    // -- canonical conversions --------------------------------------------

    fn conversation_kind(raw: &str) -> ConversationKind {
        match raw {
            "group" => ConversationKind::Group,
            "channel" | "brand" => ConversationKind::Channel,
            "bot" => ConversationKind::Bot,
            "thread" => ConversationKind::Thread,
            _ => ConversationKind::Dm,
        }
    }

    fn conversation_urn(username: &str) -> Urn {
        Urn::new(&format!("op://{SOURCE_ID}/conversation/{username}"))
            .expect("username must be a valid URN segment")
    }

    fn message_urn(native_id: &str) -> Urn {
        Urn::new(&format!("op://{SOURCE_ID}/message/{native_id}"))
            .expect("native id must be a valid URN segment")
    }

    pub fn to_conversation(&self, s: &SessionRow) -> Conversation {
        let mut ext: ExtBag = ExtBag::new();
        let mut ns = JsonObject::new();
        ns.insert("session_type".into(), json!(s.kind));
        ns.insert("type".into(), json!(s.type_));
        ns.insert("sort_timestamp".into(), json!(s.sort_timestamp_ms));
        if let Some(last_sender) = &s.last_sender_display_name {
            ns.insert("last_sender_display_name".into(), json!(last_sender));
        }
        ext.insert(SOURCE_ID.to_string(), ns);
        Conversation {
            urn: Self::conversation_urn(&s.username),
            source_id: SOURCE_ID.to_string(),
            native_id: s.username.clone(),
            title: s.title.clone(),
            kind: Self::conversation_kind(&s.kind),
            updated_at_ms: s.last_timestamp_ms.max(s.sort_timestamp_ms),
            unread_count: s.unread_cnt,
            muted: false,
            pinned: false,
            last_message_preview: Some(s.summary.clone()),
            capabilities: ConversationCapabilities {
                can_read: true,
                // WeChat is a read-only source: the GUI write driver is reserved.
                can_write: false,
                write_mode: WriteMode::None,
            },
            ext: Some(ext),
        }
    }

    pub fn to_message(&self, row: &WeChatMessageRow, contacts: &HashMap<String, ContactRow>) -> Message {
        let mut ext: ExtBag = ExtBag::new();
        let mut ns = JsonObject::new();
        ns.insert("local_type".into(), json!(row.local_type));
        ns.insert("local_id".into(), json!(row.local_id));
        ns.insert("sort_seq".into(), json!(row.sort_seq));
        if let Some(server_id) = &row.server_id {
            ns.insert("server_id".into(), json!(server_id));
        }
        ext.insert(SOURCE_ID.to_string(), ns);

        let contact = contacts.get(&row.sender_id);
        let sender_name = contact
            .and_then(|c| {
                c.remark
                    .clone()
                    .filter(|s| !s.is_empty())
                    .or_else(|| c.nick_name.clone().filter(|s| !s.is_empty()))
                    .or_else(|| c.alias.clone().filter(|s| !s.is_empty()))
            })
            .unwrap_or_else(|| {
                if row.sender_id.is_empty() {
                    row.talker_id.clone()
                } else {
                    row.sender_id.clone()
                }
            });
        let sender = ActorRef {
            id: row.sender_id.clone(),
            name: sender_name,
            alias: contact.and_then(|c| c.alias.clone()),
            avatar_ref: None,
            is_bot: None,
            ext: None,
        };
        let is_mine = self
            .config
            .my_user_id
            .as_deref()
            .map(|me| me == row.sender_id)
            .unwrap_or(false);
        Message {
            urn: Self::message_urn(&row.native_id),
            conversation_urn: Self::conversation_urn(&row.talker_id),
            source_id: SOURCE_ID.to_string(),
            native_id: row.native_id.clone(),
            sender,
            is_mine,
            timestamp_ms: row.create_time_ms,
            content_type: content_type_for_local_type(row.local_type),
            text: row.content.clone(),
            reply_to_urn: None.into(),
            thread_urn: None.into(),
            attachments: None,
            status: MessageStatus::Normal,
            ext: Some(ext),
        }
    }

    // -- RPC handlers ------------------------------------------------------

    pub fn list_conversations(&self, params: &Value) -> Result<Value, DriverError> {
        let query = params.get("query").and_then(|v| v.as_str()).map(str::to_lowercase);
        let kind = params.get("kind").and_then(|v| v.as_str());
        let limit = params
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(50)
            .clamp(1, 500) as usize;
        let cursor = params.get("cursor").and_then(|v| v.as_str());
        let mut sessions = self.sessions()?;
        if let Some(q) = &query {
            sessions.retain(|s| {
                s.title.to_lowercase().contains(q)
                    || s.username.to_lowercase().contains(q)
                    || s.summary.to_lowercase().contains(q)
            });
        }
        if let Some(k) = kind {
            sessions.retain(|s| s.kind == k);
        }
        sessions.sort_by(|a, b| {
            b.sort_timestamp_ms
                .cmp(&a.sort_timestamp_ms)
                .then(a.username.cmp(&b.username))
        });
        let start = match cursor {
            Some(c) => sessions
                .iter()
                .position(|x| x.username == c)
                .map(|i| i + 1)
                .unwrap_or(sessions.len()),
            None => 0,
        };
        let end = (start + limit).min(sessions.len());
        let page: Vec<Conversation> = sessions[start..end]
            .iter()
            .map(|s| self.to_conversation(s))
            .collect();
        let has_more = end < sessions.len();
        let next_cursor = if has_more {
            page.last().map(|c| c.native_id.clone())
        } else {
            None
        };
        Ok(json!({ "items": page, "next_cursor": next_cursor, "has_more": has_more }))
    }

    pub fn list_messages(&self, params: &Value) -> Result<Value, DriverError> {
        let conversation_id = params
            .get("conversation_id")
            .or_else(|| params.get("conversation_urn"))
            .and_then(|v| v.as_str())
            .map(|s| extract_native(s, "conversation/"))
            .ok_or_else(|| DriverError::InvalidParams("conversation_id is required".into()))?;
        let limit = params
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(50)
            .clamp(1, 500) as usize;
        let before = params.get("before_cursor").and_then(|v| v.as_str());
        let after = params.get("after_cursor").and_then(|v| v.as_str());
        if before.is_some() && after.is_some() {
            return Err(DriverError::InvalidParams(
                "read.messages.list: before_cursor and after_cursor are mutually exclusive".into(),
            ));
        }
        let contacts = self.contact_map();
        let (rows, has_more) = self.query_message_page(&conversation_id, limit, before, after)?;
        let page: Vec<Message> = rows.iter().map(|m| self.to_message(m, &contacts)).collect();
        let next_cursor = if has_more || (after.is_some() && !page.is_empty()) {
            page.last().map(|m| m.native_id.clone())
        } else {
            None
        };
        Ok(json!({ "items": page, "next_cursor": next_cursor, "has_more": has_more }))
    }

    pub fn get_message(&self, params: &Value) -> Result<Value, DriverError> {
        let conversation_id = params
            .get("conversation_id")
            .or_else(|| params.get("conversation_urn"))
            .and_then(|v| v.as_str())
            .map(|s| extract_native(s, "conversation/"))
            .ok_or_else(|| DriverError::InvalidParams("conversation_id is required".into()))?;
        let message_id = params
            .get("message_id")
            .and_then(|v| v.as_str())
            .map(|s| extract_native(s, "message/"))
            .ok_or_else(|| DriverError::InvalidParams("message_id is required".into()))?;
        let table = msg_table_for(&conversation_id);
        let contacts = self.contact_map();
        for shard in &self.shard_names {
            if self.mirror(shard).is_none() {
                continue;
            }
            let row = self.with_conn(shard, |conn| {
                let tables = msg_tables(conn)?;
                if !tables.iter().any(|t| t == &table) {
                    return Ok(None);
                }
                let has_name2id = table_exists(conn, "Name2Id")?;
                let sender_expr = if has_name2id { "COALESCE(n.user_name, '')" } else { "''" };
                let join = if has_name2id {
                    "LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id"
                } else {
                    ""
                };
                let sql = format!(
                    "SELECT m.local_id, m.server_id, m.local_type, COALESCE(m.sort_seq, 0),
                            COALESCE(m.create_time, 0), m.message_content, {sender_expr}
                     FROM {table} m {join}
                     WHERE CAST(m.server_id AS TEXT) = ?1 OR (?1 LIKE '%:' || CAST(m.local_id AS TEXT))
                     LIMIT 1"
                );
                let mut stmt = conn.prepare(&sql)?;
                let mut rows = stmt.query([message_id.clone()])?;
                let Some(r) = rows.next()? else { return Ok(None) };
                let local_id: i64 = r.get(0)?;
                let server_id = server_id_string(&r.get::<_, SqlValue>(1)?);
                let native_id = match &server_id {
                    Some(sid) if !sid.is_empty() => sid.clone(),
                    _ => format!("{conversation_id}:{local_id}"),
                };
                Ok(Some(WeChatMessageRow {
                    native_id,
                    local_id,
                    server_id: server_id.filter(|s| !s.is_empty()),
                    talker_id: conversation_id.clone(),
                    sender_id: r.get(6)?,
                    create_time_ms: normalize_ts_ms(r.get::<_, i64>(4)?),
                    local_type: r.get(2)?,
                    sort_seq: r.get(3)?,
                    content: content_string(&r.get::<_, SqlValue>(5)?),
                }))
            })?;
            if let Some(row) = row {
                return Ok(json!({ "message": self.to_message(&row, &contacts) }));
            }
        }
        Err(DriverError::NotFound(format!("message {message_id} not found")))
    }

    pub fn search_actors(&self, params: &Value) -> Result<Value, DriverError> {
        let query = params
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let limit = params
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(20)
            .clamp(1, 100) as usize;
        let mut items: Vec<ActorRef> = self
            .contacts()?
            .into_iter()
            .filter(|c| {
                let nick = c.nick_name.clone().unwrap_or_default().to_lowercase();
                let remark = c.remark.clone().unwrap_or_default().to_lowercase();
                let alias = c.alias.clone().unwrap_or_default().to_lowercase();
                query.is_empty()
                    || nick.contains(&query)
                    || remark.contains(&query)
                    || alias.contains(&query)
                    || c.username.to_lowercase().contains(&query)
            })
            .map(|c| {
                let name = c
                    .remark
                    .clone()
                    .filter(|x| !x.is_empty())
                    .or_else(|| c.nick_name.clone().filter(|x| !x.is_empty()))
                    .or_else(|| c.alias.clone().filter(|x| !x.is_empty()))
                    .unwrap_or_else(|| c.username.clone());
                let mut ext = ExtBag::new();
                let mut ns = JsonObject::new();
                ns.insert("username".into(), json!(c.username));
                if let Some(nick) = &c.nick_name {
                    ns.insert("nick_name".into(), json!(nick));
                }
                if let Some(remark) = &c.remark {
                    ns.insert("remark".into(), json!(remark));
                }
                ext.insert(SOURCE_ID.to_string(), ns);
                ActorRef {
                    id: c.username.clone(),
                    name,
                    alias: c.alias.clone(),
                    avatar_ref: None,
                    is_bot: None,
                    ext: Some(ext),
                }
            })
            .collect();
        items.truncate(limit);
        Ok(json!({ "items": items }))
    }

    // -- polling / events --------------------------------------------------

    /// Poll newly committed messages using each `(shard, table)`'s exact
    /// `(sort_seq, local_id)` high-water tuple: only rows strictly past that
    /// table's watermark are read from SQL.
    pub fn poll_new_messages(&mut self) -> Result<Vec<ContextEvent>, DriverError> {
        if !self.refresh_all()? {
            return Ok(Vec::new());
        }
        let contacts = self.contact_map();
        let mut events = Vec::new();
        let shard_names = self.shard_names.clone();
        for shard in shard_names {
            let wm_snapshot = self.watermarks.clone();
            let rows: Vec<(String, WeChatMessageRow)> = self.with_conn(&shard, |conn| {
                let tables = msg_tables(conn)?;
                let mut out = Vec::new();
                for table in tables {
                    let has_name2id = table_exists(conn, "Name2Id")?;
                    let sender_expr = if has_name2id {
                        "COALESCE(n.user_name, '')"
                    } else {
                        "''"
                    };
                    let join = if has_name2id {
                        "LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id"
                    } else {
                        ""
                    };
                    let wm = wm_snapshot
                        .get(&(shard.clone(), table.clone()))
                        .copied()
                        .unwrap_or_default();
                    let mapped: Vec<(String, WeChatMessageRow)> = if wm.has_rows {
                        let sql = format!(
                            "SELECT m.local_id, m.server_id, m.local_type, COALESCE(m.sort_seq, 0),
                                    COALESCE(m.create_time, 0), m.message_content, {sender_expr}
                             FROM {table} m {join}
                             WHERE COALESCE(m.sort_seq, 0) > ?1 OR (COALESCE(m.sort_seq, 0) = ?1 AND m.local_id > ?2)
                             ORDER BY COALESCE(m.sort_seq, 0) ASC, m.local_id ASC LIMIT 500"
                        );
                        let mut stmt = conn.prepare(&sql)?;
                        let res = stmt
                            .query_map(rusqlite::params![wm.max_sort_seq, wm.max_local_id], |r| {
                                let local_id: i64 = r.get(0)?;
                                let server_id = server_id_string(&r.get::<_, SqlValue>(1)?);
                                let native_id = match &server_id {
                                    Some(sid) if !sid.is_empty() => sid.clone(),
                                    _ => format!("{table}:{local_id}"),
                                };
                                Ok((
                                    table.clone(),
                                    WeChatMessageRow {
                                        native_id,
                                        local_id,
                                        server_id: server_id.filter(|s| !s.is_empty()),
                                        talker_id: table.clone(),
                                        sender_id: r.get(6)?,
                                        create_time_ms: normalize_ts_ms(r.get::<_, i64>(4)?),
                                        local_type: r.get(2)?,
                                        sort_seq: r.get(3)?,
                                        content: content_string(&r.get::<_, SqlValue>(5)?),
                                    },
                                ))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        res
                    } else {
                        let sql = format!(
                            "SELECT m.local_id, m.server_id, m.local_type, COALESCE(m.sort_seq, 0),
                                    COALESCE(m.create_time, 0), m.message_content, {sender_expr}
                             FROM {table} m {join}
                             ORDER BY COALESCE(m.sort_seq, 0) ASC, m.local_id ASC LIMIT 500"
                        );
                        let mut stmt = conn.prepare(&sql)?;
                        let res = stmt
                            .query_map([], |r| {
                                let local_id: i64 = r.get(0)?;
                                let server_id = server_id_string(&r.get::<_, SqlValue>(1)?);
                                let native_id = match &server_id {
                                    Some(sid) if !sid.is_empty() => sid.clone(),
                                    _ => format!("{table}:{local_id}"),
                                };
                                Ok((
                                    table.clone(),
                                    WeChatMessageRow {
                                        native_id,
                                        local_id,
                                        server_id: server_id.filter(|s| !s.is_empty()),
                                        talker_id: table.clone(),
                                        sender_id: r.get(6)?,
                                        create_time_ms: normalize_ts_ms(r.get::<_, i64>(4)?),
                                        local_type: r.get(2)?,
                                        sort_seq: r.get(3)?,
                                        content: content_string(&r.get::<_, SqlValue>(5)?),
                                    },
                                ))
                            })?
                            .collect::<Result<Vec<_>, _>>()?;
                        res
                    };
                    out.extend(mapped);
                }
                Ok(out)
            })?;
            for (table, row) in &rows {
                let entry = self
                    .watermarks
                    .entry((shard.clone(), table.clone()))
                    .or_default();
                if !entry.has_rows
                    || (row.sort_seq, row.local_id) > (entry.max_sort_seq, entry.max_local_id)
                {
                    entry.max_sort_seq = row.sort_seq;
                    entry.max_local_id = row.local_id;
                    entry.has_rows = true;
                }
            }
            if !rows.is_empty() {
                // Map md5 table name → username from the session table so the
                // emitted message has a proper conversation_urn.
                let table_to_username = self.table_to_username();
                for (table, row) in &rows {
                    let mut row = row.clone();
                    if let Some(username) = table_to_username.get(table) {
                        row.talker_id = username.clone();
                        if row.native_id.starts_with(&format!("{table}:")) {
                            row.native_id = format!("{username}:{}", row.local_id);
                        }
                    }
                    if self.seen_messages.contains(&row.native_id) {
                        continue;
                    }
                    let message = self.to_message(&row, &contacts);
                    let payload = match serde_json::to_value(&message) {
                        Ok(Value::Object(obj)) => obj,
                        _ => continue,
                    };
                    events.push(ContextEvent {
                        seq: 0,
                        event_id: format!("{SOURCE_ID}:message.created:{}", row.native_id),
                        source_id: SOURCE_ID.to_string(),
                        driver_id: DRIVER_ID.to_string(),
                        event_type: ContextEventType::MessageCreated,
                        timestamp_ms: row.create_time_ms,
                        payload,
                    });
                    self.seen_messages.insert(row.native_id.clone());
                }
            }
        }
        Ok(events)
    }

    fn table_to_username(&self) -> HashMap<String, String> {
        let mut map = HashMap::new();
        if let Ok(sessions) = self.sessions() {
            for s in sessions {
                map.insert(msg_table_for(&s.username), s.username);
            }
        }
        map
    }
}

/// `Msg_%` table names in a shard db.
fn msg_tables(conn: &Connection) -> Result<Vec<String>, DriverError> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(names)
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, DriverError> {
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name = ?1",
        [name],
        |r| r.get(0),
    )?;
    Ok(n > 0)
}

/// Parse a `native_id` cursor into `(local_id, server_id)`:
/// `{username}:{local_id}` or a plain server id.
fn parse_cursor(cursor: &str, username: &str) -> (Option<i64>, Option<String>) {
    if let Some(local) = cursor.strip_prefix(&format!("{username}:")) {
        if let Ok(id) = local.parse::<i64>() {
            return (Some(id), None);
        }
    }
    (None, Some(cursor.to_string()))
}

fn extract_native(raw: &str, marker: &str) -> String {
    match raw.split_once(marker) {
        Some((_, rest)) => rest.trim_matches('/').to_string(),
        None => raw.to_string(),
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Build a `plugin.health` payload.
pub fn health_json(status: &str, message: Option<String>, details: Option<Value>) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("status".into(), json!(status));
    if let Some(m) = message {
        obj.insert("message".into(), json!(m));
    }
    if let Some(d) = details {
        obj.insert("details".into(), json!(d));
    }
    obj.insert("checked_at_ms".into(), json!(now_ms()));
    Value::Object(obj)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::fixture_account;
    use std::path::Path;

    #[test]
    fn msg_table_name_is_md5_of_username() {
        assert_eq!(msg_table_for("wxid_alice"), format!("Msg_{}", hex::encode(md5::Md5::digest(b"wxid_alice"))));
    }

    #[test]
    fn content_type_mapping() {
        assert_eq!(content_type_for_local_type(1), MessageContentType::Text);
        assert_eq!(content_type_for_local_type(3), MessageContentType::Image);
        assert_eq!(content_type_for_local_type(34), MessageContentType::Audio);
        assert_eq!(content_type_for_local_type(49), MessageContentType::Card);
        assert_eq!(content_type_for_local_type(10000), MessageContentType::System);
        assert_eq!(content_type_for_local_type(999), MessageContentType::Other);
    }

    #[test]
    fn kind_and_timestamp_normalization() {
        assert_eq!(session_kind("123@chatroom", 0), "group");
        assert_eq!(session_kind("wxid_bob", 2), "group");
        assert_eq!(session_kind("gh_abc", 0), "channel");
        assert_eq!(session_kind("wxid_bob", 0), "dm");
        assert_eq!(normalize_ts_ms(1_735_000_005), 1_735_000_005_000);
        assert_eq!(normalize_ts_ms(1_735_000_005_000), 1_735_000_005_000);
        assert_eq!(normalize_ts_ms(0), 0);
    }

    #[test]
    fn queries_emit_canonical_wechat_conversations_and_messages() {
        let fx = fixture_account("queries");
        let driver = WeChatDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let convs = driver.list_conversations(&json!({})).unwrap();
        let items = convs["items"].as_array().unwrap();
        assert_eq!(items.len(), 3, "three sessions: {items:?}");
        // sort_timestamp DESC: wxid_grp (1735000005), 123@chatroom (..02), wxid_bob (..01).
        let first = &items[0];
        assert_eq!(first["native_id"], "wxid_grp");
        assert_eq!(first["source_id"], "wechat");
        assert_eq!(first["urn"], "op://wechat/conversation/wxid_grp");
        assert_eq!(first["kind"], "group");
        assert_eq!(first["capabilities"]["can_read"], true);
        assert_eq!(first["capabilities"]["can_write"], false);
        assert_eq!(first["capabilities"]["write_mode"], "none");
        // Title enriched from contact chain: group has no contact → username.
        assert_eq!(first["title"], "wxid_grp");
        assert_eq!(first["ext"]["wechat"]["session_type"], "group");
        let room = &items[1];
        assert_eq!(room["native_id"], "123@chatroom");
        assert_eq!(room["kind"], "group", "@chatroom username is a group");
        assert_eq!(room["title"], "Room Remark", "remark wins over nick_name");
        let bob = &items[2];
        assert_eq!(bob["native_id"], "wxid_bob");
        assert_eq!(bob["title"], "Bobby", "remark wins over nick_name");
        assert_eq!(bob["kind"], "dm");
        assert_eq!(bob["ext"]["wechat"]["session_type"], "dm");

        let msgs = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 10}))
            .unwrap();
        let m = msgs["items"].as_array().unwrap();
        assert_eq!(m.len(), 5, "five messages: {msgs}");
        // Newest first: srv-1005.
        let newest = &m[0];
        assert_eq!(newest["native_id"], "srv-1005");
        assert_eq!(newest["source_id"], "wechat");
        assert!(newest["urn"].as_str().unwrap().starts_with("op://wechat/message/"));
        assert_eq!(newest["conversation_urn"], "op://wechat/conversation/wxid_grp");
        assert_eq!(newest["content_type"], "text");
        assert_eq!(newest["text"], "fifth newest");
        assert_eq!(newest["ext"]["wechat"]["local_type"], 1);
        assert_eq!(newest["ext"]["wechat"]["local_id"], 5);
        assert_eq!(newest["ext"]["wechat"]["sort_seq"], 500);
        // srv-1001 is the oldest → last.
        let oldest = &m[4];
        assert_eq!(oldest["native_id"], "srv-1001");
        assert_eq!(oldest["text"], "hello");
        assert_eq!(oldest["sender"]["id"], "wxid_alice");
        // srv-1003 is mine (Name2Id 3 = wxid_me == my_user_id).
        let mine = m.iter().find(|x| x["native_id"] == "srv-1003").unwrap();
        assert_eq!(mine["is_mine"], true);
        assert_eq!(mine["sender"]["id"], "wxid_me");
        // srv-1002: sender resolved via Name2Id to wxid_bob.
        let voice = m.iter().find(|x| x["native_id"] == "srv-1002").unwrap();
        assert_eq!(voice["sender"]["id"], "wxid_bob");
        assert_eq!(voice["sender"]["name"], "Bobby");
        assert_eq!(voice["content_type"], "audio");
        assert_eq!(voice["ext"]["wechat"]["local_type"], 34);

        // get_message by server id.
        let one = driver
            .get_message(&json!({"conversation_id": "wxid_grp", "message_id": "srv-1002"}))
            .unwrap();
        assert_eq!(one["message"]["native_id"], "srv-1002");

        // Actors search: remark/nick matches.
        let actors = driver.search_actors(&json!({"query": "alice"})).unwrap();
        let a = actors["items"].as_array().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0]["id"], "wxid_alice");
        assert_eq!(a[0]["name"], "Alice");
    }

    #[test]
    fn list_messages_newest_first_before_and_after_cursors_and_mutual_exclusion() {
        let fx = fixture_account("paging");
        let driver = WeChatDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        // wxid_grp has 5 messages (srv-1001..srv-1005, ascending sort_seq).
        let first = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 2}))
            .unwrap();
        let items = first["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "limit=2: {first}");
        assert_eq!(items[0]["native_id"], "srv-1005", "newest first");
        assert_eq!(items[1]["native_id"], "srv-1004");
        assert_eq!(first["has_more"], true);
        let cursor = first["next_cursor"].as_str().unwrap().to_string();
        assert_eq!(cursor, "srv-1004");

        // before_cursor -> next 2 older (srv-1003, srv-1002), newest-first.
        let second = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 2, "before_cursor": cursor}))
            .unwrap();
        let items = second["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "before_cursor: {second}");
        assert_eq!(items[0]["native_id"], "srv-1003");
        assert_eq!(items[1]["native_id"], "srv-1002");
        assert_eq!(second["has_more"], true);
        let cursor2 = second["next_cursor"].as_str().unwrap().to_string();

        // Third page: 1 message, no more.
        let third = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 2, "before_cursor": cursor2}))
            .unwrap();
        let items = third["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["native_id"], "srv-1001");
        assert_eq!(third["has_more"], false);

        // after_cursor from srv-1002 returns the 2 newer (srv-1005, srv-1004).
        let after = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 2, "after_cursor": "srv-1002"}))
            .unwrap();
        let items = after["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["native_id"], "srv-1005");
        assert_eq!(items[1]["native_id"], "srv-1004");
        // Unknown after cursor -> empty (never the entire chat).
        let unknown = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 2, "after_cursor": "nope"}))
            .unwrap();
        assert_eq!(unknown["items"].as_array().unwrap().len(), 0);
        assert_eq!(unknown["has_more"], false);

        // Both cursors -> -32602 invalid params.
        let err = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "before_cursor": "srv-1003", "after_cursor": "srv-1002"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::InvalidParams(_)));
        assert_eq!(err.rpc_code(), -32602);
    }

    #[test]
    fn name2id_sender_resolution_and_fallback() {
        let fx = fixture_account("name2id");
        let driver = WeChatDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        // message_0.db has Name2Id: 1 -> wxid_alice, 2 -> wxid_bob, 3 -> wxid_me.
        let msgs = driver
            .list_messages(&json!({"conversation_id": "wxid_grp", "limit": 10}))
            .unwrap();
        let items = msgs["items"].as_array().unwrap();
        let by_id = |id: &str| items.iter().find(|m| m["native_id"] == id).unwrap();
        assert_eq!(by_id("srv-1001")["sender"]["id"], "wxid_alice");
        assert_eq!(by_id("srv-1001")["sender"]["name"], "Alice");
        assert_eq!(by_id("srv-1002")["sender"]["id"], "wxid_bob");
        assert_eq!(by_id("srv-1002")["sender"]["name"], "Bobby");
        assert_eq!(by_id("srv-1003")["sender"]["id"], "wxid_me");
        assert_eq!(by_id("srv-1003")["is_mine"], true);
    }

    #[test]
    fn multi_account_resolution_skips_newer_account_with_wrong_key() {
        // Two encrypted account dirs under a shared root, encrypted under
        // DIFFERENT keys. The newer account's key is unknown; keys.json only
        // has the older account's key. resolve_account must page-1 verify and
        // pick the older account with a hint.
        let root = std::env::temp_dir().join(format!("wxsfx-multi-{}-{}", std::process::id(), now_ms()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let fx_old = crate::test_support::fixture_account("multi-old");
        let fx_new = crate::test_support::fixture_account_with_key("multi-new", crate::test_support::test_key(99));
        let copy_dir = |src: &Path, dst: &Path| {
            std::fs::create_dir_all(dst).unwrap();
            for sub in ["db_storage/session", "db_storage/contact", "db_storage/message"] {
                std::fs::create_dir_all(dst.join(sub)).unwrap();
                for entry in std::fs::read_dir(src.join(sub)).unwrap() {
                    let e = entry.unwrap();
                    std::fs::copy(e.path(), dst.join(sub).join(e.file_name())).unwrap();
                }
            }
        };
        let old_dir = root.join("account-old");
        let new_dir = root.join("account-new");
        copy_dir(&fx_old.account_dir, &old_dir);
        copy_dir(&fx_new.account_dir, &new_dir);
        // keys.json only covers the OLD account's key.
        std::fs::write(root.join("keys.json"), std::fs::read(&fx_old.keys_path).unwrap()).unwrap();
        // Make the "new" dir newer than the "old" dir.
        let newer = SystemTime::now() + std::time::Duration::from_secs(5);
        let _ = std::fs::File::options()
            .write(true)
            .open(new_dir.join("db_storage/session/session.db"))
            .map(|f| f.set_modified(newer));
        std::env::set_var("IM_SHADOW_WECHAT_ROOT", &root);
        // The default keys lookup is ~/.im-shadow/wechat/keys.json (which may
        // exist on a dev machine); point explicitly at the fixture root keys.
        let cfg = DriverConfig {
            keys_path: Some(root.join("keys.json").display().to_string()),
            ..Default::default()
        };
        let res = resolve_account(&cfg);
        std::env::remove_var("IM_SHADOW_WECHAT_ROOT");
        let res = res.expect("resolve_account should fall back to the old account");
        assert_eq!(res.account_dir, old_dir, "newer account's key is unknown -> skip it");
        assert!(res.hint.is_some(), "hint must explain the fallback");
        assert!(res.hint.as_deref().unwrap().contains("no matching key"));
        // Missing keys -> AuthRequired with actionable message.
        let missing_keys = DriverConfig {
            source_dir: Some(fx_old.account_dir.display().to_string()),
            keys_path: Some(root.join("does-not-exist.json").display().to_string()),
            ..Default::default()
        };
        let err = resolve_account(&missing_keys).unwrap_err();
        assert!(matches!(err, DriverError::AuthRequired(_)));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn poller_emits_message_created_after_baseline() {
        let fx = fixture_account("poll");
        let mut driver = WeChatDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        assert!(driver.poll_new_messages().unwrap().is_empty());
        fx.append_message(&driver, "srv-new", "wxid_grp", "wxid_bob", 1735000900000, 1, "hello wechat poll");
        let events = driver.poll_new_messages().unwrap();
        assert_eq!(events.len(), 1, "one new message event: {:?}", events.iter().map(|e| &e.event_id).collect::<Vec<_>>());
        let e = &events[0];
        assert_eq!(e.event_type, ContextEventType::MessageCreated);
        assert_eq!(e.source_id, "wechat");
        assert_eq!(e.driver_id, "im-shadow-wechat-read");
        assert_eq!(e.payload.get("native_id").and_then(|v| v.as_str()), Some("srv-new"));
        assert_eq!(e.payload.get("conversation_urn").and_then(|v| v.as_str()), Some("op://wechat/conversation/wxid_grp"));
        // Second poll: no duplicate.
        assert!(driver.poll_new_messages().unwrap().is_empty());
    }

    #[test]
    fn keys_match_account_ignores_non_numeric_message_dbs() {
        let fx = fixture_account("non-numeric-shard");
        let root = std::env::temp_dir().join(format!("wx-nonnum-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let acct = root.join("acct-fts-only");
        std::fs::create_dir_all(acct.join("db_storage/message")).unwrap();
        // Copy a valid encrypted db under message_fts.db (NOT message_<digits>.db).
        std::fs::copy(
            fx.account_dir.join("db_storage/message/message_0.db"),
            acct.join("db_storage/message/message_fts.db"),
        )
        .unwrap();
        let mut keys = KeyStore::new();
        keys.insert("message_fts.db", fx.key);
        assert!(
            !keys_match_account(&keys, &acct),
            "message_fts.db must not satisfy numeric shard account matching"
        );
        // Renaming to a numeric shard (message_1.db) with matching key succeeds.
        std::fs::copy(
            fx.account_dir.join("db_storage/message/message_0.db"),
            acct.join("db_storage/message/message_1.db"),
        )
        .unwrap();
        keys.insert("message_1.db", fx.key);
        assert!(keys_match_account(&keys, &acct));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn poller_uses_exact_per_table_tuple_watermark_without_skipping_same_sort_seq() {
        let fx = fixture_account("tuple-wm");
        // Seed an extra row in wxid_bob's table with a HIGHER local_id (500)
        // but LOWER sort_seq (10), and a row in wxid_grp with HIGHER sort_seq
        // (5000) and LOWER local_id (20). Independent MAX(sort_seq)/MAX(local_id)
        // would synthesize (5000, 500) and skip (5000, 21)!
        fx.insert_raw_row("wxid_bob", 500, 990001, 10, 1735000001, 2, "old high local_id");
        fx.insert_raw_row("wxid_grp", 20, 990002, 5000, 1735000500, 1, "high sort_seq low local_id");

        let mut driver = WeChatDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        assert!(driver.poll_new_messages().unwrap().is_empty());

        // Now insert a new row in wxid_grp with SAME sort_seq (5000) and
        // local_id = 21 (< 500, > 20) plus integer server_id = 990003.
        fx.insert_raw_row("wxid_grp", 21, 990003, 5000, 1735000501, 2, "must not be skipped");

        let events = driver.poll_new_messages().unwrap();
        assert_eq!(events.len(), 1, "new row (5000, 21) must not be skipped: {events:?}");
        assert_eq!(
            events[0].payload.get("native_id").and_then(|v| v.as_str()),
            Some("990003")
        );
    }
}
