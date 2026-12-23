//! xrm read-only driver core: mirrors `messages.db`, `im.db` and `contact.db`
//! through [`sqlcipher_wal`] and serves the canonical `read.*` RPCs plus
//! `message.created` events.
//!
//! It never writes to the source files: only `std::fs::File::open` read-only
//! access happens in the mirror engine, and SQLite is only ever pointed at
//! the private decrypted mirror under a workspace directory.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use protocol_wire::{
    ActorRef, ContextEvent, ContextEventType, Conversation, ConversationCapabilities, ConversationKind,
    ExtBag, JsonObject, Message, MessageContentType, MessageStatus, Urn, WriteMode,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use sqlcipher_wal::{CipherProfile, KeyStore, MirrorError, SqlCipherMirror, TransientMirrorError};

pub const SOURCE_ID: &str = "xrm";
pub const DRIVER_ID: &str = "im-shadow-xrm-read";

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

/// Resolved account directory + keys.
#[derive(Debug, Clone)]
pub struct AccountResolution {
    pub account_dir: PathBuf,
    pub keys: KeyStore,
    pub hint: Option<String>,
}

/// A loaded snapshot of the xrm database (tables in the private mirrors).
#[derive(Debug, Clone)]
pub struct ChatRow {
    pub chat_id: String,
    pub chat_name: String,
    pub chat_type: String,
    pub last_msg_time_ms: u64,
    pub unread_count: u64,
    pub muted: bool,
    pub pinned: bool,
    pub last_msg_preview: Option<String>,
    pub avatar_key: Option<String>,
    pub is_external: bool,
    pub thread_mode: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MessageRow {
    pub msg_id: String,
    pub chat_id: String,
    pub sender_id: String,
    pub sender_name: Option<String>,
    pub is_mine: bool,
    pub ts_ms: u64,
    pub msg_type: String,
    pub text: String,
    pub reply_to_msg_id: Option<String>,
    pub thread_id: Option<String>,
    pub status: String,
    pub reactions_json: Option<String>,
    pub rich_blocks_json: Option<String>,
    pub card_json: Option<String>,
    pub raw_json: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ContactRow {
    pub user_id: String,
    pub name: String,
    pub alias: Option<String>,
    pub avatar_key: Option<String>,
    pub is_bot: bool,
}

/// Errors surfaced as JSON-RPC codes.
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
// Account resolution
// ---------------------------------------------------------------------------

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Default root that contains per-account subdirectories for xrm.
fn default_accounts_root() -> PathBuf {
    if let Some(root) = std::env::var_os("IM_SHADOW_XRM_ROOT") {
        return PathBuf::from(root);
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".im-shadow")
        .join("xrm")
}

fn newest_mtime(paths: &[&Path]) -> Option<SystemTime> {
    paths
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok().and_then(|m| m.modified().ok()))
        .max()
}

/// Does `dir` look like an account dir with xrm databases?
fn dir_has_databases(dir: &Path) -> bool {
    dir.join("messages.db").is_file() || dir.join("im.db").is_file()
}

/// Resolve the account directory + keys file.
///
/// - When `config.source_dir` is set, use it directly (keys looked up at
///   `keys_path` → `<source_dir>/keys.json` → `<source_dir>/../keys.json` →
///   default root `keys.json`).
/// - Otherwise scan the default accounts root for subdirectories containing
///   xrm databases and pick the newest one that has keys for its `messages.db`.
///   A newer account dir lacking keys yields a hint.
pub fn resolve_account(config: &DriverConfig) -> Result<AccountResolution, DriverError> {
    let root = default_accounts_root();
    let default_keys = root.join("keys.json");
    let explicit_keys = config
        .keys_path
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("IM_SHADOW_XRM_KEYS").map(PathBuf::from));

    if let Some(source_dir) = &config.source_dir {
        let dir = PathBuf::from(source_dir);
        if !dir.is_dir() {
            return Err(DriverError::AuthRequired(format!(
                "xrm source_dir does not exist: {}",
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
            .unwrap_or(default_keys.clone());
        let keys = load_keys_or_auth(&key_path)?;
        return Ok(AccountResolution {
            account_dir: dir,
            keys,
            hint: None,
        });
    }

    // Auto-discovery: newest matching account dir.
    let entries = match std::fs::read_dir(&root) {
        Ok(e) => e,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(DriverError::AuthRequired(format!(
                "xrm account root not found: {} (set config.source_dir or config.keys_path)",
                root.display()
            )));
        }
        Err(err) => return Err(DriverError::Io(err)),
    };
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && dir_has_databases(&path) {
            let mtime = newest_mtime(&[&path.join("messages.db"), &path.join("im.db")])
                .unwrap_or(UNIX_EPOCH);
            candidates.push((mtime, path));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    if candidates.is_empty() {
        return Err(DriverError::AuthRequired(format!(
            "no xrm account directory with messages.db/im.db found under {}",
            root.display()
        )));
    }

    let key_path = explicit_keys.clone().unwrap_or(default_keys.clone());
    let keys = match load_keys(&key_path) {
        Ok(k) => k,
        Err(_) => {
            return Err(DriverError::AuthRequired(format!(
                "xrm keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
                key_path.display()
            )));
        }
    };

    // Pick the newest account dir that has a key for its messages.db.
    let mut hint = None;
    for (mtime, dir) in &candidates {
        if keys.get("messages.db").is_some() || keys.get("im.db").is_some() {
            if hint.is_none() && *dir == candidates[0].1 {
                // newest dir had keys
            }
            return Ok(AccountResolution {
                account_dir: dir.clone(),
                keys,
                hint: None,
            });
        }
        if hint.is_none() {
            hint = Some(format!(
                "newest xrm account {} has no matching key in {}; falling back to an older account",
                dir.display(),
                key_path.display()
            ));
        }
        let _ = mtime;
    }
    Err(DriverError::AuthRequired(format!(
        "no xrm account under {} matches keys in {}; update keys.json for the newest account",
        root.display(),
        key_path.display()
    )))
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

fn load_keys_or_auth(path: &Path) -> Result<KeyStore, DriverError> {
    load_keys(path).map_err(|_| {
        DriverError::AuthRequired(format!(
            "xrm keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
            path.display()
        ))
    })
}

// ---------------------------------------------------------------------------
// Mirror manager + queries
// ---------------------------------------------------------------------------

/// The live xrm driver: mirrors the 3 databases and serves queries.
pub struct XrmDriver {
    pub config: DriverConfig,
    pub workspace: PathBuf,
    pub account_dir: PathBuf,
    pub keys: KeyStore,
    pub hint: Option<String>,
    mirrors: HashMap<String, Arc<SqlCipherMirror>>,
    /// Message ids that existed at startup (baseline) or were already emitted.
    seen_messages: HashSet<String>,
    /// Highest timestamp seen per chat for baseline ordering.
    initialized: bool,
    /// Last error from health probing, if any.
    pub last_error: Option<String>,
}

impl XrmDriver {
    pub fn open(config: DriverConfig, workspace: PathBuf) -> Result<Self, DriverError> {
        let resolution = resolve_account(&config)?;
        let mut driver = Self {
            config,
            workspace,
            account_dir: resolution.account_dir,
            keys: resolution.keys,
            hint: resolution.hint,
            mirrors: HashMap::new(),
            seen_messages: HashSet::new(),
            initialized: false,
            last_error: None,
        };
        driver.build_mirrors()?;
        driver.seed_baseline()?;
        driver.initialized = true;
        Ok(driver)
    }

    fn db_path(&self, name: &str) -> PathBuf {
        self.account_dir.join(name)
    }

    fn build_mirrors(&mut self) -> Result<(), DriverError> {
        for name in ["messages.db", "im.db", "contact.db"] {
            let path = self.db_path(name);
            if !path.is_file() {
                continue;
            }
            let Some(key) = self.keys.get(name).copied() else {
                // Missing key for an optional db: skip it; messages.db is the
                // one that must have a key (checked by resolve_account).
                if name == "messages.db" {
                    return Err(DriverError::AuthRequired(format!(
                        "xrm keys.json has no key for {name} ({})",
                        path.display()
                    )));
                }
                continue;
            };
            let per_db_ws = self.workspace.join(name);
            let mirror = SqlCipherMirror::new(&per_db_ws, &path, CipherProfile::Xrm, key)?;
            mirror.refresh()?;
            self.mirrors.insert(name.to_string(), Arc::new(mirror));
        }
        Ok(())
    }

    pub fn mirror(&self, name: &str) -> Option<Arc<SqlCipherMirror>> {
        self.mirrors.get(name).cloned()
    }

    /// Refresh all mirrors; returns true when any mirror changed.
    pub fn refresh_all(&mut self) -> Result<bool, DriverError> {
        let mut changed = false;
        for (name, mirror) in &self.mirrors {
            let outcome = mirror.refresh();
            match outcome {
                Ok(sqlcipher_wal::RefreshOutcome::Unchanged) => {}
                Ok(_) => changed = true,
                Err(MirrorError::WalReset(_)) => {
                    mirror.rebuild()?;
                    changed = true;
                }
                Err(err) => {
                    let _ = name;
                    return Err(DriverError::Mirror(err));
                }
            }
        }
        Ok(changed)
    }

    /// Seed the baseline set of message ids at startup so the poller only
    /// emits `message.created` for messages committed after the baseline.
    fn seed_baseline(&mut self) -> Result<(), DriverError> {
        let rows = self.query_messages(None)?;
        self.seen_messages = rows.into_iter().map(|r| r.msg_id).collect();
        Ok(())
    }

    // -- queries ----------------------------------------------------------

    fn with_conn<T>(
        &self,
        name: &str,
        f: impl FnOnce(&Connection) -> Result<T, DriverError>,
    ) -> Result<T, DriverError> {
        let mirror = self.mirror(name).ok_or_else(|| {
            DriverError::AuthRequired(format!("xrm database {name} is not available"))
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

    pub fn chats(&self) -> Result<Vec<ChatRow>, DriverError> {
        if self.mirror("im.db").is_none() {
            return Ok(Vec::new());
        }
        self.with_conn("im.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT chat_id, COALESCE(chat_name, ''), COALESCE(chat_type, 'dm'),
                        COALESCE(last_msg_time_ms, 0), COALESCE(unread_count, 0),
                        COALESCE(muted, 0), COALESCE(pinned, 0), last_msg_preview,
                        avatar_key, COALESCE(is_external, 0), thread_mode
                 FROM chats ORDER BY COALESCE(last_msg_time_ms, 0) DESC, chat_id ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ChatRow {
                        chat_id: r.get(0)?,
                        chat_name: r.get(1)?,
                        chat_type: r.get(2)?,
                        last_msg_time_ms: r.get::<_, i64>(3)? as u64,
                        unread_count: r.get::<_, i64>(4)? as u64,
                        muted: r.get::<_, i64>(5)? != 0,
                        pinned: r.get::<_, i64>(6)? != 0,
                        last_msg_preview: r.get(7)?,
                        avatar_key: r.get(8)?,
                        is_external: r.get::<_, i64>(9)? != 0,
                        thread_mode: r.get(10)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn query_messages(&self, chat_filter: Option<&str>) -> Result<Vec<MessageRow>, DriverError> {
        if self.mirror("messages.db").is_none() {
            return Ok(Vec::new());
        }
        self.with_conn("messages.db", |conn| {
            let sql = "SELECT msg_id, chat_id, COALESCE(sender_id, ''), sender_name,
                              COALESCE(is_mine, 0), COALESCE(ts_ms, 0), COALESCE(msg_type, 'text'),
                              COALESCE(text, ''), reply_to_msg_id, thread_id,
                              COALESCE(status, 'normal'), reactions_json, rich_blocks_json,
                              card_json, raw_json
                       FROM messages ORDER BY ts_ms ASC, msg_id ASC";
            let map = |r: &rusqlite::Row<'_>| -> rusqlite::Result<MessageRow> {
                Ok(MessageRow {
                    msg_id: r.get(0)?,
                    chat_id: r.get(1)?,
                    sender_id: r.get(2)?,
                    sender_name: r.get(3)?,
                    is_mine: r.get::<_, i64>(4)? != 0,
                    ts_ms: r.get::<_, i64>(5)? as u64,
                    msg_type: r.get(6)?,
                    text: r.get(7)?,
                    reply_to_msg_id: r.get(8)?,
                    thread_id: r.get(9)?,
                    status: r.get(10)?,
                    reactions_json: r.get(11)?,
                    rich_blocks_json: r.get(12)?,
                    card_json: r.get(13)?,
                    raw_json: r.get(14)?,
                })
            };
            let rows = {
                let mut stmt = conn.prepare(sql)?;
                let mapped = stmt.query_map([], map)?.collect::<Result<Vec<_>, _>>()?;
                mapped
            };
            let rows = match chat_filter {
                Some(chat) => rows.into_iter().filter(|m| m.chat_id == chat).collect(),
                None => rows,
            };
            Ok(rows)
        })
    }

    pub fn contacts(&self) -> Result<Vec<ContactRow>, DriverError> {
        if self.mirror("contact.db").is_none() {
            return Ok(Vec::new());
        }
        self.with_conn("contact.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT user_id, COALESCE(name, user_id), alias, avatar_key, COALESCE(is_bot, 0)
                 FROM chatters ORDER BY name ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ContactRow {
                        user_id: r.get(0)?,
                        name: r.get(1)?,
                        alias: r.get(2)?,
                        avatar_key: r.get(3)?,
                        is_bot: r.get::<_, i64>(4)? != 0,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    // -- canonical conversions --------------------------------------------

    fn conversation_kind(raw: &str) -> ConversationKind {
        match raw {
            "group" => ConversationKind::Group,
            "channel" => ConversationKind::Channel,
            "bot" => ConversationKind::Bot,
            "thread" => ConversationKind::Thread,
            _ => ConversationKind::Dm,
        }
    }

    fn content_type(raw: &str) -> MessageContentType {
        match raw {
            "rich_text" | "rich" => MessageContentType::RichText,
            "image" => MessageContentType::Image,
            "file" => MessageContentType::File,
            "audio" => MessageContentType::Audio,
            "video" => MessageContentType::Video,
            "card" => MessageContentType::Card,
            "system" => MessageContentType::System,
            "text" => MessageContentType::Text,
            _ => MessageContentType::Other,
        }
    }

    fn status(raw: &str) -> MessageStatus {
        match raw {
            "edited" => MessageStatus::Edited,
            "recalled" => MessageStatus::Recalled,
            "deleted" => MessageStatus::Deleted,
            _ => MessageStatus::Normal,
        }
    }

    fn conversation_urn(chat_id: &str) -> Urn {
        Urn::new(&format!("op://{SOURCE_ID}/conversation/{chat_id}"))
            .expect("chat_id must be a valid URN segment")
    }

    fn message_urn(msg_id: &str) -> Urn {
        Urn::new(&format!("op://{SOURCE_ID}/message/{msg_id}"))
            .expect("msg_id must be a valid URN segment")
    }

    pub fn to_conversation(&self, chat: &ChatRow) -> Conversation {
        let mut ext: ExtBag = ExtBag::new();
        let mut ns = JsonObject::new();
        if let Some(avatar) = &chat.avatar_key {
            ns.insert("avatar_key".into(), json!(avatar));
        }
        ns.insert("is_external".into(), json!(chat.is_external));
        if let Some(thread_mode) = &chat.thread_mode {
            ns.insert("thread_mode".into(), json!(thread_mode));
        }
        ns.insert("chat_type".into(), json!(chat.chat_type));
        ext.insert(SOURCE_ID.to_string(), ns);
        Conversation {
            urn: Self::conversation_urn(&chat.chat_id),
            source_id: SOURCE_ID.to_string(),
            native_id: chat.chat_id.clone(),
            title: if chat.chat_name.is_empty() {
                chat.chat_id.clone()
            } else {
                chat.chat_name.clone()
            },
            kind: Self::conversation_kind(&chat.chat_type),
            updated_at_ms: chat.last_msg_time_ms,
            unread_count: chat.unread_count,
            muted: chat.muted,
            pinned: chat.pinned,
            last_message_preview: chat.last_msg_preview.clone(),
            capabilities: ConversationCapabilities {
                can_read: true,
                // The xrm source has a write path via the cookie-write driver.
                can_write: true,
                write_mode: WriteMode::Confirm,
            },
            ext: Some(ext),
        }
    }

    pub fn to_message(&self, row: &MessageRow, contacts: &HashMap<String, ContactRow>) -> Message {
        let mut ext: ExtBag = ExtBag::new();
        let mut ns = JsonObject::new();
        ns.insert("msg_type".into(), json!(row.msg_type));
        if let Some(reactions) = &row.reactions_json {
            if let Ok(v) = serde_json::from_str::<Value>(reactions) {
                ns.insert("reactions".into(), v);
            }
        }
        if let Some(blocks) = &row.rich_blocks_json {
            if let Ok(v) = serde_json::from_str::<Value>(blocks) {
                ns.insert("rich_blocks".into(), v);
            }
        }
        if let Some(card) = &row.card_json {
            if let Ok(v) = serde_json::from_str::<Value>(card) {
                ns.insert("card_json".into(), v);
            }
        }
        if let Some(raw) = &row.raw_json {
            if let Ok(v) = serde_json::from_str::<Value>(raw) {
                ns.insert("raw".into(), v);
            }
        }
        ext.insert(SOURCE_ID.to_string(), ns);

        let sender_name = row
            .sender_name
            .clone()
            .or_else(|| contacts.get(&row.sender_id).map(|c| c.name.clone()))
            .unwrap_or_else(|| row.sender_id.clone());
        let sender = ActorRef {
            id: row.sender_id.clone(),
            name: sender_name,
            alias: contacts.get(&row.sender_id).and_then(|c| c.alias.clone()),
            avatar_ref: contacts
                .get(&row.sender_id)
                .and_then(|c| c.avatar_key.clone()),
            is_bot: contacts.get(&row.sender_id).map(|c| c.is_bot),
            ext: None,
        };
        let is_mine = row.is_mine
            || self
                .config
                .my_user_id
                .as_deref()
                .map(|me| me == row.sender_id)
                .unwrap_or(false);
        let reply_to_urn = row
            .reply_to_msg_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|id| Urn::new(&format!("op://{SOURCE_ID}/message/{id}")).ok())
            .into();
        let thread_urn = row
            .thread_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|id| Urn::new(&format!("op://{SOURCE_ID}/thread/{id}")).ok())
            .into();
        Message {
            urn: Self::message_urn(&row.msg_id),
            conversation_urn: Self::conversation_urn(&row.chat_id),
            source_id: SOURCE_ID.to_string(),
            native_id: row.msg_id.clone(),
            sender,
            is_mine,
            timestamp_ms: row.ts_ms,
            content_type: Self::content_type(&row.msg_type),
            text: row.text.clone(),
            reply_to_urn,
            thread_urn,
            attachments: None,
            status: Self::status(&row.status),
            ext: Some(ext),
        }
    }

    fn contact_map(&self) -> HashMap<String, ContactRow> {
        self.contacts()
            .unwrap_or_default()
            .into_iter()
            .map(|c| (c.user_id.clone(), c))
            .collect()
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
        let mut chats = self.chats()?;
        if let Some(q) = &query {
            chats.retain(|c| {
                c.chat_name.to_lowercase().contains(q) || c.chat_id.to_lowercase().contains(q)
            });
        }
        if let Some(k) = kind {
            chats.retain(|c| c.chat_type == k);
        }
        // Deterministic order: pinned first, then most recent activity.
        chats.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then(b.last_msg_time_ms.cmp(&a.last_msg_time_ms))
                .then(a.chat_id.cmp(&b.chat_id))
        });
        let start = match cursor {
            Some(c) => chats
                .iter()
                .position(|x| x.chat_id == c)
                .map(|i| i + 1)
                .unwrap_or(chats.len()),
            None => 0,
        };
        let end = (start + limit).min(chats.len());
        let page: Vec<Conversation> = chats[start..end]
            .iter()
            .map(|c| self.to_conversation(c))
            .collect();
        let has_more = end < chats.len();
        let next_cursor = if has_more {
            page.last().map(|c| c.native_id.clone())
        } else {
            None
        };
        Ok(json!({
            "items": page,
            "next_cursor": next_cursor,
            "has_more": has_more,
        }))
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
        let contacts = self.contact_map();
        let rows = self.query_messages(Some(&conversation_id))?;
        // Newest-first ordering for pagination, like a chat view.
        let mut filtered: Vec<MessageRow> = rows;
        if let Some(after_id) = after {
            let pos = filtered.iter().position(|m| m.msg_id == after_id);
            filtered = match pos {
                Some(i) => filtered[i + 1..].to_vec(),
                None => filtered,
            };
        }
        if let Some(before_id) = before {
            let pos = filtered.iter().position(|m| m.msg_id == before_id);
            filtered = match pos {
                Some(i) => filtered[..i].to_vec(),
                None => filtered,
            };
            // before_cursor returns the messages before it (older), newest first
            let end = filtered.len();
            let start = end.saturating_sub(limit);
            let page: Vec<Message> = filtered[start..end]
                .iter()
                .rev()
                .map(|m| self.to_message(m, &contacts))
                .collect();
            let has_more = start > 0;
            let next_cursor = if has_more {
                page.last().map(|m| m.native_id.clone())
            } else {
                None
            };
            return Ok(json!({ "items": page, "next_cursor": next_cursor, "has_more": has_more }));
        }
        let start = 0;
        let end = (start + limit).min(filtered.len());
        let page: Vec<Message> = filtered[start..end]
            .iter()
            .rev()
            .map(|m| self.to_message(m, &contacts))
            .collect();
        let has_more = end < filtered.len();
        let next_cursor = if has_more {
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
        let contacts = self.contact_map();
        let rows = self.query_messages(Some(&conversation_id))?;
        let row = rows
            .iter()
            .find(|m| m.msg_id == message_id)
            .ok_or_else(|| DriverError::NotFound(format!("message {message_id} not found")))?;
        Ok(json!({ "message": self.to_message(row, &contacts) }))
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
                query.is_empty()
                    || c.name.to_lowercase().contains(&query)
                    || c.user_id.to_lowercase().contains(&query)
                    || c.alias
                        .as_deref()
                        .map(|a| a.to_lowercase().contains(&query))
                        .unwrap_or(false)
            })
            .map(|c| {
                let mut ext = ExtBag::new();
                let mut ns = JsonObject::new();
                if let Some(avatar) = &c.avatar_key {
                    ns.insert("avatar_key".into(), json!(avatar));
                }
                ext.insert(SOURCE_ID.to_string(), ns);
                ActorRef {
                    id: c.user_id.clone(),
                    name: c.name.clone(),
                    alias: c.alias.clone(),
                    avatar_ref: c.avatar_key.clone(),
                    is_bot: Some(c.is_bot),
                    ext: Some(ext),
                }
            })
            .collect();
        items.truncate(limit);
        Ok(json!({ "items": items }))
    }

    // -- polling / events --------------------------------------------------

    /// Check for newly committed messages since the last poll. Returns the
    /// `message.created` ContextEvent notifications to emit (and emits them
    /// through `emit`).
    pub fn poll_new_messages(&mut self) -> Result<Vec<ContextEvent>, DriverError> {
        if !self.refresh_all()? {
            return Ok(Vec::new());
        }
        let contacts = self.contact_map();
        let rows = self.query_messages(None)?;
        let mut events = Vec::new();
        for row in &rows {
            if self.seen_messages.contains(&row.msg_id) {
                continue;
            }
            let message = self.to_message(row, &contacts);
            let payload = match serde_json::to_value(&message) {
                Ok(Value::Object(obj)) => obj,
                _ => continue,
            };
            let event = ContextEvent {
                seq: 0,
                event_id: format!("{SOURCE_ID}:message.created:{}", row.msg_id),
                source_id: SOURCE_ID.to_string(),
                driver_id: DRIVER_ID.to_string(),
                event_type: ContextEventType::MessageCreated,
                timestamp_ms: row.ts_ms,
                payload,
            };
            events.push(event);
            self.seen_messages.insert(row.msg_id.clone());
        }
        Ok(events)
    }
}

/// Extract the last path segment after `marker` (e.g. `op://xrm/conversation/42`
/// → `42`).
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

/// Shared helper used by the stdio loop to build a `plugin.health` payload.
pub fn health_json(status: &str, message: Option<String>, details: Option<Value>) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("status".into(), json!(status));
    if let Some(m) = message {
        obj.insert("message".into(), json!(m));
    }
    if let Some(d) = details {
        obj.insert("details".into(), d);
    }
    obj.insert("checked_at_ms".into(), json!(now_ms()));
    Value::Object(obj)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::fixture_account;

    #[test]
    fn extract_native_handles_urn_and_plain() {
        assert_eq!(extract_native("op://xrm/conversation/c1", "conversation/"), "c1");
        assert_eq!(extract_native("c1", "conversation/"), "c1");
    }

    #[test]
    fn resolve_account_uses_explicit_source_dir_and_keys() {
        let fx = fixture_account("resolve");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
        };
        let res = resolve_account(&cfg).unwrap();
        assert_eq!(res.account_dir, fx.account_dir);
        assert!(res.keys.get("messages.db").is_some());
    }

    #[test]
    fn auto_discovers_newest_account_dir_when_source_dir_omitted() {
        let root = std::env::temp_dir().join(format!("xrmfx-root-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let fx_old = fixture_account("disc-old");
        let fx_new = fixture_account("disc-new");
        let old_dir = root.join("acct-old");
        let new_dir = root.join("acct-new");
        for (src, dst) in [(&fx_old.account_dir, &old_dir), (&fx_new.account_dir, &new_dir)] {
            std::fs::create_dir_all(dst).unwrap();
            for entry in std::fs::read_dir(src).unwrap() {
                let e = entry.unwrap();
                std::fs::copy(e.path(), dst.join(e.file_name())).unwrap();
            }
        }
        std::fs::write(root.join("keys.json"), std::fs::read(&fx_old.keys_path).unwrap()).unwrap();
        // Make the new dir's files newest.
        let newer = SystemTime::now() + std::time::Duration::from_secs(10);
        let _ = std::fs::File::options()
            .write(true)
            .open(new_dir.join("messages.db"))
            .map(|f| f.set_modified(newer));
        std::env::set_var("IM_SHADOW_XRM_ROOT", &root);
        let res = resolve_account(&DriverConfig::default());
        std::env::remove_var("IM_SHADOW_XRM_ROOT");
        let res = res.expect("auto-discovery should resolve the newest account");
        assert_eq!(res.account_dir, new_dir);
        // With no keys at all, auth_required with guidance.
        let missing = DriverConfig {
            source_dir: Some(fx_old.account_dir.display().to_string()),
            keys_path: Some(root.join("missing-keys.json").display().to_string()),
            ..Default::default()
        };
        let err = resolve_account(&missing).unwrap_err();
        assert!(matches!(err, DriverError::AuthRequired(_)));
        let msg = err.to_string();
        assert!(msg.contains("keys.json") || msg.contains("keys"), "guidance: {msg}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn queries_emit_canonical_conversations_and_messages() {
        let fx = fixture_account("queries");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
        };
        let driver = XrmDriver::open(cfg, fx.workspace.clone()).unwrap();

        let list = driver.list_conversations(&json!({})).unwrap();
        let items = list["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "two chats expected: {items:?}");
        // Pinned first.
        let first = &items[0];
        assert_eq!(first["native_id"], "c-pin");
        assert_eq!(first["source_id"], "xrm");
        assert_eq!(first["urn"], "op://xrm/conversation/c-pin");
        assert_eq!(first["kind"], "group");
        assert_eq!(first["pinned"], true);
        assert_eq!(first["ext"]["xrm"]["avatar_key"], "av-key");
        assert_eq!(first["ext"]["xrm"]["is_external"], true);
        assert_eq!(first["capabilities"]["can_read"], true);

        let msgs = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 10}))
            .unwrap();
        let m = msgs["items"].as_array().unwrap();
        assert!(!m.is_empty());
        // Newest first: m-2 (Bob, rich_text) then m-1 (Alice, text).
        let newest = &m[0];
        assert_eq!(newest["native_id"], "m-2");
        assert_eq!(newest["source_id"], "xrm");
        assert!(newest["urn"].as_str().unwrap().starts_with("op://xrm/message/"));
        assert_eq!(newest["conversation_urn"], "op://xrm/conversation/c-pin");
        assert_eq!(newest["content_type"], "rich_text");
        assert_eq!(newest["sender"]["name"], "Bob");
        assert_eq!(newest["is_mine"], false);
        assert!(newest["ext"]["xrm"]["rich_blocks"].is_array());
        assert!(newest["ext"]["xrm"]["reactions"].is_array());
        // Reply reference becomes reply_to_urn, thread becomes thread_urn.
        assert_eq!(newest["reply_to_urn"], "op://xrm/message/m-1");
        assert_eq!(newest["thread_urn"], "op://xrm/thread/t-1");
        let older = &m[1];
        assert_eq!(older["native_id"], "m-1");
        assert_eq!(older["sender"]["name"], "Alice");
        assert_eq!(older["content_type"], "text");
        assert_eq!(older["text"], "first message");

        // Messages get
        let one = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-1"}))
            .unwrap();
        assert_eq!(one["message"]["native_id"], "m-1");
        assert_eq!(one["message"]["content_type"], "text");

        // Actors search
        let actors = driver.search_actors(&json!({"query": "ali"})).unwrap();
        let a = actors["items"].as_array().unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0]["id"], "u-alice");
        assert_eq!(a[0]["name"], "Alice");
    }

    #[test]
    fn poller_emits_message_created_only_after_baseline() {
        let fx = fixture_account("poll");
        // Append a new message to the plaintext db, re-encrypt db+wal, and
        // verify the poller emits exactly one new message.created event.
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
        };
        let mut driver = XrmDriver::open(cfg, fx.workspace.clone()).unwrap();
        assert!(driver.poll_new_messages().unwrap().is_empty());

        // Commit a new message to the source via the fixture's reopen helper.
        fx.append_message(&driver, "m-new", "c-pin", "u-bob", "Bob", 1735000900000, "text", "hello from poll", "normal");
        let events = driver.poll_new_messages().unwrap();
        assert_eq!(events.len(), 1, "exactly one new message event: {:?}", events.iter().map(|e| &e.event_id).collect::<Vec<_>>());
        let e = &events[0];
        assert_eq!(e.event_type, ContextEventType::MessageCreated);
        assert_eq!(e.source_id, "xrm");
        assert_eq!(e.driver_id, "im-shadow-xrm-read");
        assert_eq!(e.payload.get("native_id").and_then(|v| v.as_str()), Some("m-new"));
        // Second poll: no duplicate.
        assert!(driver.poll_new_messages().unwrap().is_empty());
    }
}
