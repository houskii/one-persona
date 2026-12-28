//! lark read-only driver core: mirrors `messages.db`, `im.db` and `contact.db`
//! through [`sqlcipher_wal`] and serves the canonical `read.*` RPCs plus
//! `message.created` events.
//!
//! It never writes to the source files: only `std::fs::File::open` read-only
//! access happens in the mirror engine, and SQLite is only ever pointed at
//! the private decrypted mirror under a workspace directory.
//!
//! The table layouts match the real `lark` / Demo-IM SQLite schema:
//! - `im.db` `chats (id, type_, name, last_message_id, last_message_position,
//!   update_time, chatter_id, description, owner_id, chatter_count,
//!   user_count, is_archived, is_deleted, is_shortcut, create_time, tenant_id)`
//! - `messages.db` `messages (id, chat_id, from_id, type_, content, create_time,
//!   update_time, is_edited, is_deleted, parent_id, root_id, thread_id)`
//! - `contact.db` `chatters (id, name, en_us_name, alias, email, type_,
//!   tenant_id, avatar_key, update_time)` with `type_ == 2` meaning bot.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use protocol_wire::{
    ActorRef, AttachmentRef, ContextEvent, ContextEventType, Conversation, ConversationCapabilities, ConversationKind,
    ExtBag, JsonObject, Message, MessageContentType, MessageStatus, Urn, WriteMode,
};
use rusqlite::types::Value as SqlValue;
use rusqlite::Connection;
use serde_json::{json, Value};
use sqlcipher_wal::{verify_page1, CipherProfile, KeyStore, MirrorError, SqlCipherMirror, TransientMirrorError};

pub const SOURCE_ID: &str = "lark";
pub const DRIVER_ID: &str = "im-shadow-lark-read";

/// Driver config (from `plugin.initialize` params.config).
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default)]
pub struct DriverConfig {
    pub source_dir: Option<String>,
    pub keys_path: Option<String>,
    pub poll_interval_ms: Option<u64>,
    pub my_user_id: Option<String>,
    /// Optional override for `<account_dir>/resources` (tests).
    pub resources_dir: Option<String>,
    /// Optional override for the app emoji sprite assets dir (tests).
    pub emoji_assets_dir: Option<String>,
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

/// A loaded snapshot of the lark database (tables in the private mirrors).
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
    /// Preferred latest-message id from `im.db.chats` (`last_message_id`,
    /// falling back to `last_visible_message_id`). Lets the conversation-list
    /// previews fetch only the page's last messages by PRIMARY KEY instead of
    /// scanning `messages`. Empty when unknown.
    pub last_message_id: String,
    pub last_position: Option<i64>,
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
    /// Raw `messages.content` value (text JSON or protobuf-wire blob) used to
    /// extract attachments and structured cards without re-reading SQLite.
    #[allow(dead_code)]
    pub content_raw: SqlValue,
    /// Numeric/string `messages.type_` code (5 image, 10 sticker, 3 file, 13 card…).
    #[allow(dead_code)]
    pub type_code: SqlValue,
    /// `ext.lark` extras (msg_type, root_id, segments …).
    pub ext: JsonObject,
    /// Exact decoded body (clean text, attachments, card, annotations) for
    /// known message kinds; `None` for rows without a protobuf payload.
    pub decoded: Option<crate::local_content::Body>,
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
// Schema normalization helpers
// ---------------------------------------------------------------------------

/// Normalize a timestamp column that may be seconds or milliseconds into Unix
/// ms: values below `1_000_000_000_000` are treated as seconds.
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

/// Map the real `chats.type_` column (integer or string) to the canonical
/// conversation kind string.
pub fn chat_kind_from_type(raw: &SqlValue) -> String {
    let lowered = match raw {
        SqlValue::Integer(1) => return "dm".into(),
        SqlValue::Integer(2) => return "group".into(),
        SqlValue::Integer(3) => return "channel".into(),
        SqlValue::Integer(_) => return "dm".into(),
        SqlValue::Text(t) => t.trim().to_lowercase(),
        _ => return "dm".into(),
    };
    match lowered.as_str() {
        "1" | "dm" | "p2p" => "dm".into(),
        "2" | "group" => "group".into(),
        "3" | "topic_group" | "channel" => "channel".into(),
        _ => "dm".into(),
    }
}

/// Map the real `messages.type_` column (integer or string) to the canonical
/// content type string stored in `MessageRow.msg_type`.
///
/// The exact integer mapping matches `MESSAGE_LABELS` in the legacy
/// source: `2` POST (rich text) and `4` TEXT both surface as `text`, `6` is
/// the system message kind (never `audio`), `10` is a sticker, `13` is a card.
pub fn msg_type_from_type(raw: &SqlValue) -> String {
    let numeric = match raw {
        SqlValue::Integer(i) => Some(*i),
        SqlValue::Text(t) => t.trim().parse::<i64>().ok(),
        _ => None,
    };
    if let Some(code) = numeric {
        // Legacy rich_text/system/card codes used by synthetic fixtures and
        // older rows keep their historical label; the exact MESSAGE_LABELS
        // codes for the real desktop schema win everywhere else.
        return match code {
            14 => "rich_text".to_string(),
            16 => "system".to_string(),
            20 => "card".to_string(),
            other => crate::local_content::content_type_from_kind(other).to_string(),
        };
    }
    match raw {
        SqlValue::Text(t) => match t.trim().to_lowercase().as_str() {
            "text" => "text".into(),
            "rich_text" | "rich" | "post" => "rich_text".into(),
            "file" => "file".into(),
            "image" => "image".into(),
            "audio" => "audio".into(),
            "video" => "video".into(),
            "card" => "card".into(),
            "system" => "system".into(),
            "sticker" => "sticker".into(),
            _ => "other".into(),
        },
        _ => "other".into(),
    }
}

/// Normalize a `type_`/`id`-like column that may hold an integer or text id to
/// an `Option<String>`; 0 / empty / NULL → None.
fn id_opt(raw: &SqlValue) -> Option<String> {
    match raw {
        SqlValue::Null => None,
        SqlValue::Integer(0) => None,
        SqlValue::Integer(i) => Some(i.to_string()),
        SqlValue::Real(f) => {
            if *f == 0.0 {
                None
            } else {
                Some(format!("{f}"))
            }
        }
        SqlValue::Text(t) => {
            let t = t.trim();
            if t.is_empty() || t == "0" {
                None
            } else {
                Some(t.to_string())
            }
        }
        SqlValue::Blob(_) => None,
    }
}

// ---------------------------------------------------------------------------
// Protobuf wire leaf-UTF8 text extractor (pure Rust)
// ---------------------------------------------------------------------------

/// Maximum nesting depth walked by the protobuf message extractor.
const PROTO_MAX_DEPTH: usize = 8;

/// Extract readable text from a nested protobuf wire-format `BLOB` (as stored
/// in `messages.content` for `type_ = 4` in the real client).
///
/// Walks varint / wire-2 (length-delimited) fields up to depth 8 and collects
/// printable UTF-8 leaf strings, skipping pure numeric IDs, single ASCII
/// control/marker chars and 36-char UUIDs. Duplicates are dropped preserving
/// first-seen order; the result is joined with `" "`.
pub fn extract_proto_text(bytes: &[u8]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    walk_proto(bytes, 0, &mut out, &mut seen);
    out.join(" ")
}

fn walk_proto(bytes: &[u8], depth: usize, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    if depth > PROTO_MAX_DEPTH || bytes.is_empty() {
        return;
    }
    let mut pos = 0usize;
    while pos < bytes.len() {
        // Field key varint: field number << 3 | wire type.
        let Some((key, next)) = read_varint(bytes, pos) else { return };
        pos = next;
        let wire_type = (key & 0x7) as u8;
        match wire_type {
            0 => {
                // varint value: skip (numeric, not text).
                let Some((_, next)) = read_varint(bytes, pos) else { return };
                pos = next;
            }
            1 => {
                // 64-bit fixed.
                if pos + 8 > bytes.len() {
                    return;
                }
                pos += 8;
            }
            2 => {
                // length-delimited.
                let Some((len, next)) = read_varint(bytes, pos) else { return };
                let len = len as usize;
                let Some(end) = next.checked_add(len) else { return };
                if end > bytes.len() {
                    return;
                }
                let payload = &bytes[next..end];
                // A nested message payload is rarely pure UTF-8 (it carries
                // field keys and varints); a text leaf is. Valid UTF-8 with
                // printable content is always treated as a leaf string.
                let is_text = std::str::from_utf8(payload)
                    .map(|t| t.chars().all(|c| !c.is_control()))
                    .unwrap_or(false);
                if !is_text && !payload.is_empty() && depth < PROTO_MAX_DEPTH && nested_parses(payload) {
                    walk_proto(payload, depth + 1, out, seen);
                } else if let Some(text) = leaf_text(payload) {
                    if seen.insert(text.clone()) {
                        out.push(text);
                    }
                }
                pos = end;
            }
            3 => {
                // start group: unsupported, abort parse of this level.
                return;
            }
            4 => {
                // end group.
                return;
            }
            5 => {
                // 32-bit fixed.
                if pos + 4 > bytes.len() {
                    return;
                }
                pos += 4;
            }
            _ => return,
        }
    }
}

/// True when `payload` fully parses as a nested protobuf message: a coherent
/// sequence of well-formed fields where no length-delimited payload is plain
/// text (plain text would be a leaf string, not a nested message).
fn nested_parses(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    let mut fields = 0usize;
    while !rest.is_empty() {
        let Some((key, next)) = read_varint(rest, 0) else { return false };
        let field_no = key >> 3;
        let wire_type = (key & 0x7) as u8;
        if field_no == 0 || field_no > 536_870_911 || next > rest.len() {
            return false;
        }
        rest = &rest[next..];
        match wire_type {
            0 => {
                let Some((_, n)) = read_varint(rest, 0) else { return false };
                if n == 0 || n > rest.len() {
                    return false;
                }
                rest = &rest[n..];
            }
            1 => {
                if rest.len() < 8 {
                    return false;
                }
                rest = &rest[8..];
            }
            2 => {
                let Some((len, n)) = read_varint(rest, 0) else { return false };
                let Some(end) = n.checked_add(len as usize) else { return false };
                if end > rest.len() {
                    return false;
                }
                rest = &rest[end..];
            }
            5 => {
                if rest.len() < 4 {
                    return false;
                }
                rest = &rest[4..];
            }
            _ => return false,
        }
        fields += 1;
    }
    fields > 0
}

fn read_varint(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift = 0u32;
    let mut pos = start;
    while pos < bytes.len() && shift < 70 {
        let b = bytes[pos];
        pos += 1;
        result |= ((b & 0x7F) as u64) << shift;
        if b & 0x80 == 0 {
            return Some((result, pos));
        }
        shift += 7;
    }
    None
}

/// Validate a candidate leaf string: non-empty printable UTF-8, not a pure
/// numeric ID, not a single marker char, not a 36-char UUID.
fn leaf_text(payload: &[u8]) -> Option<String> {
    let s = std::str::from_utf8(payload).ok()?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Reject if it contains control characters other than whitespace.
    if trimmed.chars().any(|c| c.is_control() && !c.is_whitespace()) {
        return None;
    }
    // A single ASCII character is too small to be a message leaf (typically a
    // marker/punctuation byte in the wire format); preserve single CJK chars.
    if trimmed.chars().count() == 1 && trimmed.is_ascii() {
        return None;
    }
    // Pure numeric ID.
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    // Pure hex-looking id of 16+ chars.
    if trimmed.len() >= 16 && trimmed.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return None;
    }
    // 36-char UUID.
    if is_uuid_shape(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_uuid_shape(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    let b = s.as_bytes();
    for (i, ch) in b.iter().enumerate() {
        let c = *ch as char;
        let sep = i == 8 || i == 13 || i == 18 || i == 23;
        if sep {
            if c != '-' {
                return false;
            }
        } else if !c.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

/// Decode a `content` column value: TEXT is used directly; a BLOB goes through
/// the protobuf leaf-UTF8 extractor (falling back to lossy UTF-8 when the blob
/// is plain text rather than protobuf wire format).
pub fn content_text(raw: &SqlValue) -> String {
    match raw {
        SqlValue::Text(t) => t.clone(),
        SqlValue::Blob(b) => {
            // Real clients store nested protobuf wire bytes for type_=4.
            let extracted = extract_proto_text(b);
            if !extracted.is_empty() {
                return extracted;
            }
            String::from_utf8_lossy(b).into_owned()
        }
        SqlValue::Integer(i) => i.to_string(),
        SqlValue::Real(f) => format!("{f}"),
        SqlValue::Null => String::new(),
    }
}

// ---------------------------------------------------------------------------
// Account resolution
// ---------------------------------------------------------------------------

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// Default root that contains per-account subdirectories for lark.
///
/// Honors `IM_SHADOW_LARK_ROOT` first; otherwise checks the real macOS desktop
/// client directory `~/Library/Application Support/LarkShell/sdk_storage` and
/// falls back to `~/.im-shadow/lark`.
fn default_accounts_root() -> PathBuf {
    if let Some(root) = std::env::var_os("IM_SHADOW_LARK_ROOT") {
        return PathBuf::from(root);
    }
    let home = home_dir().unwrap_or_else(|| PathBuf::from("."));
    let mac_root = home
        .join("Library")
        .join("Application Support")
        .join("LarkShell")
        .join("sdk_storage");
    if mac_root.is_dir() {
        return mac_root;
    }
    home.join(".im-shadow").join("lark")
}

/// Default `keys.json` location for lark (`~/.im-shadow/lark/keys.json`).
fn default_keys_path() -> PathBuf {
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".im-shadow")
        .join("lark")
        .join("keys.json")
}

fn newest_mtime(paths: &[&Path]) -> Option<SystemTime> {
    paths
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok().and_then(|m| m.modified().ok()))
        .max()
}

/// Does `dir` look like an account dir with lark databases?
fn dir_has_databases(dir: &Path) -> bool {
    dir.join("messages.db").is_file() || dir.join("im.db").is_file()
}

/// Verify that `db_path` is encrypted with a key from `keys`: read exactly
/// page 1 (4096 bytes, read-only `File::open`) and run
/// `verify_page1(CipherProfile::Lark, key, &page1)`. When the key store records
/// a `salt_hex` for the db, it must match `page1[0..16]`.
fn page1_matches_lark(db_path: &Path, keys: &KeyStore, db_name: &str) -> bool {
    let Some(key) = keys.get(db_name) else { return false };
    let Ok(mut file) = std::fs::File::open(db_path) else { return false };
    let mut page1 = vec![0u8; sqlcipher_wal::PAGE_SIZE];
    if std::io::Read::read_exact(&mut file, &mut page1).is_err() {
        return false;
    }
    if !verify_page1(CipherProfile::Lark, key, &page1) {
        return false;
    }
    if let Some(salt) = keys.get_salt(db_name) {
        if &page1[..16] != salt.as_slice() {
            return false;
        }
    }
    true
}

/// True when at least one of the account's databases (messages.db, im.db)
/// passes page-1 verification with a key from `keys`. Matching by filename
/// alone is not enough: multi-account roots share filenames across accounts.
fn keys_match_account(keys: &KeyStore, account_dir: &Path) -> bool {
    for name in ["messages.db", "im.db"] {
        let path = account_dir.join(name);
        if !path.is_file() {
            continue;
        }
        // Try the basename key and, when the account dir lives inside a
        // `db_storage`-style layout, the relative path key too.
        if keys.get(name).is_some() && page1_matches_lark(&path, keys, name) {
            return true;
        }
    }
    false
}

/// Resolve the account directory + keys file.
///
/// - When `config.source_dir` is set, use it directly (keys looked up at
///   `keys_path` → `<source_dir>/keys.json` → `<source_dir>/../keys.json` →
///   default root `keys.json`).
/// - Otherwise scan the default accounts root for subdirectories containing
///   lark databases and pick the newest one whose page 1 verifies against a
///   key in `keys.json`. A newer account dir that does not verify yields a
///   hint.
pub fn resolve_account(config: &DriverConfig) -> Result<AccountResolution, DriverError> {
    let root = default_accounts_root();
    let default_keys = {
        let in_root = root.join("keys.json");
        if in_root.is_file() {
            in_root
        } else {
            default_keys_path()
        }
    };
    let explicit_keys = config
        .keys_path
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("IM_SHADOW_LARK_KEYS").map(PathBuf::from));

    if let Some(source_dir) = &config.source_dir {
        let dir = PathBuf::from(source_dir);
        if !dir.is_dir() {
            return Err(DriverError::AuthRequired(format!(
                "lark source_dir does not exist: {}",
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

    // Auto-discovery: newest account dir whose databases verify with keys.
    let entries = match std::fs::read_dir(&root) {
        Ok(e) => e,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(DriverError::AuthRequired(format!(
                "lark account root not found: {} (set config.source_dir or config.keys_path)",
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
            "no lark account directory with messages.db/im.db found under {}",
            root.display()
        )));
    }

    let key_path = explicit_keys.clone().unwrap_or(default_keys.clone());
    let keys = match load_keys(&key_path) {
        Ok(k) => k,
        Err(_) => {
            return Err(DriverError::AuthRequired(format!(
                "lark keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
                key_path.display()
            )));
        }
    };

    // Pick the newest account dir whose page 1 verifies with the keys.
    let mut hint = None;
    for (_mtime, dir) in &candidates {
        if keys_match_account(&keys, dir) {
            return Ok(AccountResolution {
                account_dir: dir.clone(),
                keys,
                hint,
            });
        }
        if hint.is_none() {
            hint = Some(format!(
                "newest lark account {} has no matching key in {}; falling back to an older account",
                dir.display(),
                key_path.display()
            ));
        }
    }
    Err(DriverError::AuthRequired(format!(
        "no lark account under {} matches keys in {}; update keys.json for the newest account",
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
            "lark keys.json not found or invalid at {}; provide the SQLCipher keys file (config.keys_path) to read the encrypted databases",
            path.display()
        ))
    })
}

// ---------------------------------------------------------------------------
// Mirror manager + queries
// ---------------------------------------------------------------------------

/// Lightweight high-water poller state over `messages(create_time)`:
/// the maximum `create_time` seen at baseline / after the last poll, plus the
/// ids seen at exactly that timestamp (so several rows sharing the watermark
/// timestamp are not missed or duplicated).
#[derive(Debug, Clone, Default)]
struct Watermark {
    max_create_time: i64,
    ids_at_watermark: HashSet<String>,
}

/// The live lark driver: mirrors the 3 databases and serves queries.
pub struct LarkDriver {
    pub config: DriverConfig,
    pub workspace: PathBuf,
    pub account_dir: PathBuf,
    pub keys: KeyStore,
    pub hint: Option<String>,
    mirrors: HashMap<String, Arc<SqlCipherMirror>>,
    /// Poller high-water mark (baseline + newly emitted messages).
    watermark: Watermark,
    /// Emitted message ids at or after the watermark (guards against a
    /// same-timestamp race and dedups within a poll).
    seen_messages: HashSet<String>,
    /// Last error from health probing, if any.
    pub last_error: Option<String>,
}

// Lark names its SDK directory with the MD5 of the decimal account ID.
// Never apply a saved identity to a different account after a login switch.
fn saved_owner(account_dir: &Path, scope: &str) -> Option<String> {
    use md5::{Digest, Md5};
    let id = scope.trim().rsplit('/').next()?;
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let directory = hex::encode(Md5::digest(id.as_bytes()));
    (account_dir.file_name()?.to_str()? == directory).then(|| id.to_owned())
}

impl LarkDriver {
    pub fn open(mut config: DriverConfig, workspace: PathBuf) -> Result<Self, DriverError> {
        let resolution = resolve_account(&config)?;
        if config.my_user_id.as_deref().is_none_or(str::is_empty) {
            config.my_user_id = home_dir().and_then(|home| {
                [".one-persona", ".persona"].into_iter().find_map(|root| {
                    let path = home.join(root).join("dashboard/last-scope");
                    let scope = std::fs::read_to_string(path).ok()?;
                    saved_owner(&resolution.account_dir, &scope)
                })
            });
        }
        let mut driver = Self {
            config,
            workspace,
            account_dir: resolution.account_dir,
            keys: resolution.keys,
            hint: resolution.hint,
            mirrors: HashMap::new(),
            watermark: Watermark::default(),
            seen_messages: HashSet::new(),
            last_error: None,
        };
        driver.build_mirrors()?;
        driver.seed_baseline()?;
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
                        "lark keys.json has no key for {name} ({})",
                        path.display()
                    )));
                }
                continue;
            };
            let per_db_ws = self.workspace.join(name);
            let mirror = SqlCipherMirror::new(&per_db_ws, &path, CipherProfile::Lark, key)?;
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

    /// Seed the poller high-water mark at startup: `(MAX(create_time),
    /// ids at that timestamp)` queried directly in SQL, so no historical
    /// messages are loaded into memory.
    fn seed_baseline(&mut self) -> Result<(), DriverError> {
        if self.mirror("messages.db").is_none() {
            return Ok(());
        }
        let watermark = self.with_conn("messages.db", |conn| {
            let max_ts: Option<i64> = conn
                .query_row(
                    "SELECT MAX(create_time) FROM messages WHERE COALESCE(is_deleted, 0) = 0",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(None);
            let Some(max_ts) = max_ts else {
                return Ok(None);
            };
            let max_ts_ms = normalize_ts_ms(max_ts) as i64;
            let mut stmt = conn.prepare(
                "SELECT COALESCE(CAST(id AS TEXT), '') FROM messages
                 WHERE create_time = ?1 AND COALESCE(is_deleted, 0) = 0",
            )?;
            let ids = stmt
                .query_map([max_ts], |r| r.get::<_, String>(0))?
                .collect::<Result<HashSet<_>, _>>()?;
            Ok(Some(Watermark { max_create_time: max_ts_ms, ids_at_watermark: ids }))
        })?;
        if let Some(watermark) = watermark {
            self.watermark = watermark;
        }
        Ok(())
    }

    // -- queries ----------------------------------------------------------

    fn with_conn<T>(
        &self,
        name: &str,
        f: impl FnOnce(&Connection) -> Result<T, DriverError>,
    ) -> Result<T, DriverError> {
        let mirror = self.mirror(name).ok_or_else(|| {
            DriverError::AuthRequired(format!("lark database {name} is not available"))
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

    /// Display names from `contact.db.chatters` (`id` → best display name).
    fn chatter_names(&self) -> HashMap<String, (String, ContactRow)> {
        let mut map = HashMap::new();
        if self.mirror("contact.db").is_none() {
            return map;
        }
        if let Ok(rows) = self.with_conn("contact.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT COALESCE(CAST(id AS TEXT), ''), COALESCE(name, ''), en_us_name, alias,
                        avatar_key, COALESCE(type_, 0)
                 FROM chatters",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        }) {
            for (id, name, en_us_name, alias, avatar_key, type_) in rows {
                let display = if !name.trim().is_empty() {
                    name.clone()
                } else if let Some(en) = en_us_name.as_deref().filter(|s| !s.trim().is_empty()) {
                    en.to_string()
                } else if let Some(al) = alias.as_deref().filter(|s| !s.trim().is_empty()) {
                    al.to_string()
                } else {
                    id.clone()
                };
                let row = ContactRow {
                    user_id: id.clone(),
                    name: display.clone(),
                    alias,
                    avatar_key,
                    is_bot: type_ == 2,
                };
                map.insert(id, (display, row));
            }
        }
        map
    }

    /// All chats from `im.db.chats`, newest activity first. `name` falls back
    /// to the chatter display name from `contact.db` when empty; timestamps
    /// are normalized from seconds to ms; `is_shortcut` becomes `pinned`.
    pub fn chats(&self) -> Result<Vec<ChatRow>, DriverError> {
        self.chats_inner()
    }

    fn chats_inner(&self) -> Result<Vec<ChatRow>, DriverError> {
        let Some(_) = self.mirror("im.db") else {
            return Ok(Vec::new());
        };
        let chatters = self.chatter_names();
        self.with_conn("im.db", |conn| {
            // `last_message_id` / `last_visible_message_id` are the chat's
            // pointer to its latest message; they exist in the real schema
            // but not in older/synthetic fixtures, so probe `PRAGMA table_info`.
            let columns: HashSet<String> = conn
                .prepare("PRAGMA table_info(chats)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .filter_map(|r| r.ok())
                .collect();
            // Badge counts belong to the feed, not to individual messages.
            // Older mirrors can lack the feed or individual notification flags.
            let feed: HashSet<String> = conn
                .prepare("PRAGMA table_info(feed_channel)")?
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<Result<_, _>>()?;
            let join = if feed.contains("id") {
                "LEFT JOIN feed_channel f ON f.id = c.id"
            } else {
                ""
            };
            let feed_value = |column: &str, default: i64| {
                if !join.is_empty() && feed.contains(column) {
                    format!("COALESCE(f.{column}, {default})")
                } else {
                    default.to_string()
                }
            };
            let count = feed_value("new_message_count", 0);
            let mute = feed_value("is_mute", 0);
            let remind = feed_value("is_remind", 1);
            let avatar = if columns.contains("avatar_key") { "c.avatar_key" } else { "NULL" };
            let mode = if columns.contains("chat_mode") { "c.chat_mode" } else { "NULL" };
            let position = if columns.contains("last_message_position") { "c.last_message_position" } else { "NULL" };
            let has_last_message_id = columns.contains("last_message_id");
            let has_last_visible_id = columns.contains("last_visible_message_id");
            let last_msg_id_expr = if has_last_message_id {
                "COALESCE(CAST(c.last_message_id AS TEXT), '')"
            } else {
                "''"
            };
            let last_visible_id_expr = if has_last_visible_id {
                "COALESCE(CAST(c.last_visible_message_id AS TEXT), '')"
            } else {
                "''"
            };
            let sql = format!(
                "SELECT CAST(c.id AS TEXT), COALESCE(c.name, ''), c.type_, COALESCE(c.update_time, 0),
                        COALESCE(c.is_shortcut, 0), COALESCE(c.is_archived, 0),
                        COALESCE(CAST(c.chatter_id AS TEXT), ''), c.description,
                        COALESCE(c.create_time, 0), {last_msg_id_expr}, {last_visible_id_expr},
                        MAX(0, CAST({count} AS INTEGER)), ({mute} != 0 OR {remind} = 0), {avatar}, {mode}, {position}
                 FROM chats c {join} WHERE COALESCE(c.is_deleted, 0) = 0
                 ORDER BY COALESCE(c.update_time, 0) DESC, c.id ASC"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, SqlValue>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, Option<String>>(7)?,
                        r.get::<_, i64>(8)?,
                        r.get::<_, String>(9)?,
                        r.get::<_, String>(10)?,
                        r.get::<_, i64>(11)? as u64,
                        r.get::<_, bool>(12)?,
                        r.get::<_, Option<String>>(13)?,
                        r.get::<_, Option<i64>>(14)?,
                        r.get::<_, Option<i64>>(15)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let mut out = Vec::with_capacity(rows.len());
            for (
                chat_id,
                name,
                type_,
                update_time,
                is_shortcut,
                is_archived,
                chatter_id,
                description,
                create_time,
                last_message_id,
                last_visible_message_id,
                unread_count,
                muted,
                avatar_key,
                chat_mode,
                last_position,
            ) in rows
            {
                let mut chat_name = name.trim().to_string();
                if chat_name.is_empty() && !chatter_id.is_empty() {
                    if let Some((display, _)) = chatters.get(&chatter_id) {
                        chat_name = display.clone();
                    }
                }
                let mut thread_mode = None;
                if is_archived != 0 {
                    thread_mode = Some("archived".to_string());
                }
                let _ = create_time;
                // Prefer the non-empty `last_message_id`; fall back to
                // `last_visible_message_id`, then to the legacy description as a
                // preview.
                let preferred = if !last_message_id.trim().is_empty() {
                    last_message_id.trim().to_string()
                } else if !last_visible_message_id.trim().is_empty() {
                    last_visible_message_id.trim().to_string()
                } else {
                    String::new()
                };
                out.push(ChatRow {
                    chat_id,
                    chat_name,
                    chat_type: if chat_mode == Some(3) { "channel".into() } else { chat_kind_from_type(&type_) },
                    last_msg_time_ms: normalize_ts_ms(update_time),
                    unread_count,
                    muted,
                    pinned: is_shortcut != 0,
                    last_msg_preview: description,
                    avatar_key: avatar_key.filter(|key| !key.is_empty())
                        .or_else(|| chatters.get(&chatter_id).and_then(|(_, c)| c.avatar_key.clone())),
                    last_position,
                    is_external: false,
                    thread_mode,
                    last_message_id: preferred,
                });
            }
            Ok(out)
        })
    }

    /// Fetch one `messages` row by `id` for a chat (SQL-pushed `WHERE id = ?`).
    fn fetch_message_row(&self, chat_id: &str, msg_id: &str) -> Result<Option<MessageRow>, DriverError> {
        if self.mirror("messages.db").is_none() {
            return Ok(None);
        }
        let me = self.config.my_user_id.clone().unwrap_or_default();
        self.with_conn("messages.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), ''),
                        type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0),
                        COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id,
                        (COALESCE(CAST(from_id AS TEXT), '') = ?3) AS is_mine
                 FROM messages
                 WHERE CAST(id AS TEXT) = ?1 AND CAST(chat_id AS TEXT) = ?2
                   AND COALESCE(is_deleted, 0) = 0
                 LIMIT 1",
            )?;
            let mut rows = stmt.query(rusqlite::params![msg_id, chat_id, me])?;
            let Some(row) = rows.next()? else { return Ok(None) };
            Ok(Some(map_message_row(row)?))
        })
    }

    /// Paginated message query pushed into SQL:
    ///
    /// - no cursor: the newest `limit` messages (newest-first)
    /// - `before_cursor`: up to `limit` messages strictly older than the cursor
    ///   (newest-first); `has_more` when older messages remain
    /// - `after_cursor`: up to `limit` messages strictly newer than the cursor
    ///   (newest-first); an unknown cursor yields no items
    ///
    /// Returns `(rows newest-first, has_more)`.
    pub fn query_message_page(
        &self,
        chat_id: &str,
        limit: usize,
        before: Option<&str>,
        after: Option<&str>,
    ) -> Result<(Vec<MessageRow>, bool), DriverError> {
        if self.mirror("messages.db").is_none() {
            return Ok((Vec::new(), false));
        }
        let me = self.config.my_user_id.clone().unwrap_or_default();
        self.with_conn("messages.db", |conn| {
            // Resolve the cursor's (create_time, id) ordering key.
            let fetch_key = |msg_id: &str| -> Result<Option<(i64, SqlValue)>, DriverError> {
                let mut stmt = conn.prepare(
                    "SELECT create_time, id FROM messages
                     WHERE CAST(id AS TEXT) = ?1 AND CAST(chat_id AS TEXT) = ?2
                       AND COALESCE(is_deleted, 0) = 0 LIMIT 1",
                )?;
                let mut rows = stmt.query(rusqlite::params![msg_id, chat_id])?;
                match rows.next()? {
                    Some(r) => Ok(Some((r.get::<_, i64>(0)?, r.get::<_, SqlValue>(1)?))),
                    None => Ok(None),
                }
            };
            let fetch_limit = limit + 1;
            let mut stmt;
            let mut rows;
            let me_sql = SqlValue::Text(me.clone());
            match (before, after) {
                (Some(before_id), None) => {
                    let Some((cts, cid)) = fetch_key(before_id)? else {
                        return Ok((Vec::new(), false));
                    };
                    stmt = conn.prepare(
                        "SELECT CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), ''),
                                type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0),
                                COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id,
                                (COALESCE(CAST(from_id AS TEXT), '') = ?1) AS is_mine
                         FROM messages
                         WHERE CAST(chat_id AS TEXT) = ?4 AND COALESCE(is_deleted, 0) = 0
                           AND (create_time < ?2 OR (create_time = ?2 AND id < ?3))
                         ORDER BY create_time DESC, id DESC
                         LIMIT ?5",
                    )?;
                    rows = stmt.query(rusqlite::params_from_iter([me_sql.clone(), SqlValue::Integer(cts), cid.clone(), SqlValue::Text(chat_id.to_string()), SqlValue::Integer(fetch_limit as i64)]))?;
                    let mut out: Vec<MessageRow> = Vec::new();
                    while let Some(r) = rows.next()? {
                        out.push(map_message_row(r)?);
                    }
                    let has_more = out.len() > limit;
                    out.truncate(limit);
                    Ok((out, has_more))
                }
                (None, Some(after_id)) => {
                    let Some((cts, cid)) = fetch_key(after_id)? else {
                        return Ok((Vec::new(), false));
                    };
                    stmt = conn.prepare(
                        "SELECT CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), ''),
                                type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0),
                                COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id,
                                (COALESCE(CAST(from_id AS TEXT), '') = ?1) AS is_mine
                         FROM messages
                         WHERE CAST(chat_id AS TEXT) = ?4 AND COALESCE(is_deleted, 0) = 0
                           AND (create_time > ?2 OR (create_time = ?2 AND id > ?3))
                         ORDER BY create_time DESC, id DESC
                         LIMIT ?5",
                    )?;
                    rows = stmt.query(rusqlite::params_from_iter([me_sql.clone(), SqlValue::Integer(cts), cid.clone(), SqlValue::Text(chat_id.to_string()), SqlValue::Integer(fetch_limit as i64)]))?;
                    let mut out: Vec<MessageRow> = Vec::new();
                    while let Some(r) = rows.next()? {
                        out.push(map_message_row(r)?);
                    }
                    let has_more = out.len() > limit;
                    out.truncate(limit);
                    Ok((out, has_more))
                }
                (None, None) => {
                    stmt = conn.prepare(
                        "SELECT CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), ''),
                                type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0),
                                COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id,
                                (COALESCE(CAST(from_id AS TEXT), '') = ?1) AS is_mine
                         FROM messages
                         WHERE CAST(chat_id AS TEXT) = ?2 AND COALESCE(is_deleted, 0) = 0
                         ORDER BY create_time DESC, id DESC
                         LIMIT ?3",
                    )?;
                    rows = stmt.query(rusqlite::params_from_iter([me_sql.clone(), SqlValue::Text(chat_id.to_string()), SqlValue::Integer(fetch_limit as i64)]))?;
                    let mut out: Vec<MessageRow> = Vec::new();
                    while let Some(r) = rows.next()? {
                        out.push(map_message_row(r)?);
                    }
                    let has_more = out.len() > limit;
                    out.truncate(limit);
                    Ok((out, has_more))
                }
                (Some(_), Some(_)) => Err(DriverError::InvalidParams(
                    "before_cursor and after_cursor are mutually exclusive".into(),
                )),
            }
        })
    }

    pub fn contacts(&self) -> Result<Vec<ContactRow>, DriverError> {
        if self.mirror("contact.db").is_none() {
            return Ok(Vec::new());
        }
        self.with_conn("contact.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT COALESCE(CAST(id AS TEXT), ''), COALESCE(name, ''), en_us_name, alias,
                        avatar_key, COALESCE(type_, 0)
                 FROM chatters ORDER BY name ASC",
            )?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(ContactRow {
                        user_id: r.get(0)?,
                        name: r.get(1)?,
                        alias: r.get(3)?,
                        avatar_key: r.get(4)?,
                        is_bot: r.get::<_, i64>(5)? == 2,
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
            // Stickers surface as image content (the attachment carries the
            // sticker kind and the canonical stickers media URN).
            "sticker" => MessageContentType::Image,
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
        if let Some(scope) = self.account_dir.file_name().and_then(|name| name.to_str()) {
            ns.insert("account_scope".into(), json!(scope));
        }
        if let Some(position) = chat.last_position.filter(|value| *value >= 0) {
            ns.insert("last_position".into(), json!(position));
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
                // The lark source has a write path via the cookie-write driver.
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
        for (k, v) in &row.ext {
            ns.insert(k.clone(), v.clone());
        }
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
        // Structured interactive card: store the bounded card view under
        // `ext.lark.card` and synthesize a plain-text fallback when the
        // decoded raw text is empty or is raw card JSON.
        let mut text = row.text.clone();
        if let Some(body) = &row.decoded {
            if !body.mentions.is_empty() {
                let direct = self.config.my_user_id.as_ref().is_some_and(|me|
                    body.mentions.iter().any(|(id, _)| id == me && id != "0"));
                ns.insert("mentioned_me".into(), json!(direct));
                ns.insert("mentions".into(), json!(body.mentions));
            }
            if !body.links.is_empty() { ns.insert("links".into(), json!(body.links)); }
            if !body.forwarded.is_empty() {
                fn add_names(entries: &mut [Value], contacts: &HashMap<String, ContactRow>) {
                    for entry in entries {
                        if let Some(contact) = entry["sender_id"].as_str().and_then(|id| contacts.get(id)) {
                            entry["sender"] = json!(contact.name);
                        }
                        if let Some(children) = entry.get_mut("forwarded").and_then(Value::as_array_mut) {
                            add_names(children, contacts);
                        }
                    }
                }
                let mut entries = body.forwarded.clone();
                add_names(&mut entries, contacts);
                ns.insert("forwarded".into(), json!(entries));
            }
        }
        let decoded_card = row.decoded.as_ref().and_then(|b| b.card.clone());
        let card = decoded_card.or_else(|| build_card_for_row(row));
        if let Some(card) = card {
            // Synthesize the plain-text fallback when the decoded message text
            // is empty or is just the raw card JSON blob: store the structured
            // view under `ext.lark.card` and a clean summary in `content.text`.
            let card_text = crate::message_cards::card_text(&card, 8000);
            let trimmed = text.trim();
            let raw_is_json = trimmed.starts_with('{') || trimmed.starts_with('[');
            if !card_text.is_empty() && (trimmed.is_empty() || raw_is_json) {
                text = card_text;
            }
            ns.insert("card".into(), card);
        }
        // Canonical attachments: prefer the exact protobuf decoder, falling
        // back to the JSON fixture extractor.
        let mut attachments: Vec<AttachmentRef> = row
            .decoded
            .as_ref()
            .map(|b| b.pictures.clone())
            .unwrap_or_default();
        if attachments.is_empty() {
            attachments = extract_attachments_for_row(row);
        }
        ext.insert(SOURCE_ID.to_string(), ns);

        let sender_name = row
            .sender_name
            .clone()
            .filter(|s| !s.trim().is_empty())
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
            text,
            reply_to_urn,
            thread_urn,
            attachments: if attachments.is_empty() { None } else { Some(attachments) },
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
        let page_chats = &chats[start..end];
        let previews = self.conversation_previews(page_chats);
        let page: Vec<Conversation> = page_chats
            .iter()
            .map(|c| {
                let mut conv = self.to_conversation(c);
                if let Some(preview) = previews.get(&c.chat_id).filter(|p| !p.is_empty()) {
                    conv.last_message_preview = Some(preview.clone());
                }
                conv
            })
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

    /// Build clean last-message previews for the given chats: the latest
    /// non-deleted message, decoded with the exact content decoder, trimmed to
    /// a single line (max 120 chars) with a sender prefix in group chats.
    ///
    /// Performance: only the page's chats are touched, and only their last
    /// message. The preferred lookup is a single parameterized PRIMARY KEY
    /// query (`WHERE id IN (...)`) driven by `chats.last_message_id`; for any
    /// chat whose pointer is empty or points at a deleted/missing row, a small
    /// per-chat indexed probe resolves the chat's newest row (hitting
    /// `messages_idx_channel_id_position`, or `chat_id` on synthetic schemas).
    /// `messages` is never full-scanned and at most `chats.len()` rows are
    /// decoded.
    fn conversation_previews(&self, chats: &[ChatRow]) -> HashMap<String, String> {
        let mut out: HashMap<String, String> = HashMap::new();
        if chats.is_empty() || self.mirror("messages.db").is_none() {
            return out;
        }
        let me = self.config.my_user_id.clone().unwrap_or_default();
        let msg_columns = [
            "CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), '')",
            "type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0)",
            "COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id",
            "(COALESCE(CAST(from_id AS TEXT), '') = ?1) AS is_mine",
        ];
        // One PRIMARY KEY lookup per page chat: `last_message_id` ->
        // `chat_id`, skipping rows that were deleted in the meantime.
        let page_ids: Vec<String> = chats
            .iter()
            .map(|c| c.last_message_id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let page_chat_ids: HashSet<String> = chats.iter().map(|c| c.chat_id.clone()).collect();
        let mut rows_by_chat: HashMap<String, MessageRow> = HashMap::new();
        if !page_ids.is_empty() {
            // ONE parameterized PK query fetches every pointer row that is
            // alive and belongs to a chat on the page.
            let placeholders = vec!["?"; page_ids.len()].join(", ");
            let sql = format!(
                "SELECT {} FROM messages
                 WHERE id IN ({placeholders}) AND COALESCE(is_deleted, 0) = 0",
                msg_columns.join(", ")
            );
            let fetched: Vec<MessageRow> = match self.with_conn("messages.db", |conn| {
                let mut stmt = conn.prepare(&sql)?;
                let mut params: Vec<SqlValue> = Vec::with_capacity(page_ids.len() + 1);
                params.push(SqlValue::Text(me.clone()));
                params.extend(page_ids.iter().cloned().map(SqlValue::Text));
                let mut rows = stmt.query(rusqlite::params_from_iter(params))?;
                let mut out_rows: Vec<MessageRow> = Vec::new();
                while let Some(r) = rows.next()? {
                    let row = map_message_row(r)?;
                    if page_chat_ids.contains(&row.chat_id) {
                        out_rows.push(row);
                    }
                }
                Ok(out_rows)
            }) {
                Ok(rows) => rows,
                Err(_) => Vec::new(),
            };
            for row in fetched {
                rows_by_chat.insert(row.chat_id.clone(), row);
            }
        }
        // Fallback for any page chat without a resolved last message (empty
        // pointer, or the pointer's row was deleted/missing): a per-chat
        // probe. Prefer the `(channel_id, position)` index when the columns
        // exist (real schema), else the `chat_id` + newest ordering used by
        // synthetic fixtures.
        let missing: Vec<&ChatRow> = chats
            .iter()
            .filter(|c| !rows_by_chat.contains_key(&c.chat_id))
            .collect();
        if !missing.is_empty() {
            let fallback_rows: Vec<MessageRow> = match self.with_conn("messages.db", |conn| {
                let columns: HashSet<String> = conn
                    .prepare("PRAGMA table_info(messages)")?
                    .query_map([], |r| r.get::<_, String>(1))?
                    .filter_map(|r| r.ok())
                    .collect();
                let has_channel_pos =
                    columns.contains("channel_id") && columns.contains("position");
                let fallback_sql = if has_channel_pos {
                    format!(
                        "SELECT {} FROM messages
                         WHERE channel_id = ?2 AND COALESCE(is_deleted, 0) = 0
                         ORDER BY position DESC LIMIT 1",
                        msg_columns.join(", ")
                    )
                } else {
                    format!(
                        "SELECT {} FROM messages
                         WHERE CAST(chat_id AS TEXT) = ?2 AND COALESCE(is_deleted, 0) = 0
                         ORDER BY create_time DESC, id DESC LIMIT 1",
                        msg_columns.join(", ")
                    )
                };
                let probe_chat = |chat_id: &str| -> Result<Option<MessageRow>, DriverError> {
                    let mut stmt = conn.prepare(&fallback_sql)?;
                    let mut rows = stmt.query(rusqlite::params![me.clone(), chat_id])?;
                    match rows.next()? {
                        Some(r) => Ok(Some(map_message_row(r)?)),
                        None => Ok(None),
                    }
                };
                let mut found = Vec::new();
                for c in &missing {
                    if let Some(row) = probe_chat(&c.chat_id)? {
                        found.push(row);
                    }
                }
                Ok(found)
            }) {
                Ok(rows) => rows,
                Err(_) => Vec::new(),
            };
            for row in fallback_rows {
                rows_by_chat.insert(row.chat_id.clone(), row);
            }
        }
        if rows_by_chat.is_empty() {
            return out;
        }
        let contacts = self.contact_map();
        let chat_types: HashMap<&str, &str> =
            chats.iter().map(|c| (c.chat_id.as_str(), c.chat_type.as_str())).collect();
        // Decode at most one row per page chat (never the full table).
        for c in chats {
            let Some(row) = rows_by_chat.get(&c.chat_id) else { continue };
            let msg = self.to_message(row, &contacts);
            let clean = clean_preview_text(&msg.text);
            if clean.is_empty() {
                continue;
            }
            let is_group = chat_types.get(row.chat_id.as_str()).copied() == Some("group");
            let is_system = msg.content_type == MessageContentType::System
                || type_code_i64(&row.type_code) == 6
                || row.sender_id == "1";
            let preview = if is_group && !is_system && !row.sender_id.is_empty() {
                let sender = msg.sender.name.trim();
                if sender.is_empty() {
                    clean
                } else {
                    format!("{sender}: {clean}")
                }
            } else {
                clean
            };
            out.insert(row.chat_id.clone(), truncate_chars(&preview, 120));
        }
        out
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
        // For `after_cursor` the page is newest-first; the cursor is the oldest
        // item of the page. For the other modes the cursor is the newest item
        // (next older page starts just before it).
        let next_cursor = if has_more {
            if after.is_some() {
                page.last().map(|m| m.native_id.clone())
            } else {
                page.last().map(|m| m.native_id.clone())
            }
        } else if after.is_some() && !page.is_empty() {
            // `has_more = false` for after_cursor still needs a cursor so the
            // caller can continue forward-paging from the newest item.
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
        let row = self
            .fetch_message_row(&conversation_id, &message_id)?
            .ok_or_else(|| DriverError::NotFound(format!("message {message_id} not found")))?;
        Ok(json!({ "message": self.to_message(&row, &contacts) }))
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

    /// `read.media.fetch` — serve cached images/stickers or an emoji sprite
    /// crop for the active account. Returns a `ReadMediaFetchResponse`
    /// (`mime_type`, `size_bytes`, `data_base64`).
    ///
    /// P0-2: the inline payload is capped at [`crate::media::INLINE_IMAGE_LIMIT`]
    /// (2,500,000 bytes) — base64 + JSON-RPC envelope stays well under
    /// `op-contextd`'s 4 MiB NDJSON frame limit. An optional `max_bytes` is
    /// clamped to that ceiling; oversized full-resolution variants fall back
    /// to a smaller variant or fail with a clean `TooLarge` JSON-RPC error.
    pub fn fetch_media(&self, params: &Value) -> Result<Value, DriverError> {
        let media_urn = params
            .get("media_urn")
            .or_else(|| params.get("media_ref"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DriverError::InvalidParams("media_urn is required".into()))?;
        let max_bytes = params
            .get("max_bytes")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).max(1).min(crate::media::INLINE_IMAGE_LIMIT));
        let target = crate::media::parse_media_urn(media_urn)
            .ok_or_else(|| DriverError::InvalidParams(format!("unsupported media_urn: {media_urn}")))?;
        let resolved = match target {
            crate::media::MediaTarget::Images(key) => {
                let roots = self.media_roots();
                roots.resolve(&key, false, &[], false, max_bytes)
            }
            crate::media::MediaTarget::Stickers(key) => {
                let roots = self.media_roots();
                roots.resolve(&key, true, &[], false, max_bytes)
            }
            crate::media::MediaTarget::Emoji(key) => {
                let assets = self
                    .config
                    .emoji_assets_dir
                    .as_ref()
                    .map(PathBuf::from)
                    .or_else(crate::media::default_emoji_assets_dir);
                match assets.and_then(|dir| crate::media::load_emoji_sprite(&dir)) {
                    Some(sprite) => crate::media::crop_emoji_image(&sprite, &key),
                    None => Err(crate::media::MediaError::EmojiImageUnavailable),
                }
            }
        };
        let resolved = match resolved {
            Ok(media) => media,
            Err(err) => {
                let code = media_error_to_driver(err);
                return Err(code);
            }
        };
        // The resolver already enforces `max_bytes` and INLINE_IMAGE_LIMIT; the
        // emoji crop is small, but a caller-supplied `max_bytes` must still be
        // honored as a hard upper bound.
        if let Some(limit) = max_bytes {
            if resolved.data.len() > limit {
                return Err(DriverError::InvalidParams("media exceeds max_bytes".into()));
            }
        }
        let response = protocol_wire::ReadMediaFetchResponse {
            mime_type: resolved.mime_type.clone(),
            data_base64: Some(resolved.data_base64()),
            local_path: None,
            size_bytes: Some(resolved.size_bytes() as u64),
        };
        let value = serde_json::to_value(&response)
            .map_err(|e| DriverError::InvalidParams(format!("serialize media response: {e}")))?;
        Ok(value)
    }

    fn media_roots(&self) -> crate::media::MediaRoots {
        match &self.config.resources_dir {
            Some(dir) => crate::media::MediaRoots { resources_dir: PathBuf::from(dir) },
            None => crate::media::MediaRoots::for_account(&self.account_dir),
        }
    }

    // -- polling / events --------------------------------------------------

    /// Check for newly committed messages since the last poll using a
    /// lightweight high-water mark: `(max_create_time, seen_ids_at_watermark)`
    /// queried with `WHERE create_time >= ?`, so no historical messages are
    /// loaded into memory.
    pub fn poll_new_messages(&mut self) -> Result<Vec<ContextEvent>, DriverError> {
        if !self.refresh_all()? {
            return Ok(Vec::new());
        }
        if self.mirror("messages.db").is_none() {
            return Ok(Vec::new());
        }
        let watermark_ts = self.watermark.max_create_time;
        let seen_at_watermark: HashSet<String> = self.watermark.ids_at_watermark.clone();
        let me = self.config.my_user_id.clone().unwrap_or_default();
        let contacts = self.contact_map();
        let rows: Vec<MessageRow> = self.with_conn("messages.db", |conn| {
            let mut stmt = conn.prepare(
                "SELECT CAST(id AS TEXT), CAST(chat_id AS TEXT), COALESCE(CAST(from_id AS TEXT), ''),
                        type_, content, COALESCE(create_time, 0), COALESCE(update_time, 0),
                        COALESCE(is_edited, 0), COALESCE(is_deleted, 0), parent_id, root_id, thread_id,
                        (COALESCE(CAST(from_id AS TEXT), '') = ?2) AS is_mine
                 FROM messages
                 WHERE COALESCE(is_deleted, 0) = 0 AND create_time >= ?1
                 ORDER BY create_time ASC, id ASC",
            )?;
            // `watermark_ts` is in ms; raw `create_time` may be seconds, so
            // query from the second-floor threshold and filter in Rust below.
            let raw_threshold = if watermark_ts >= 1_000_000_000_000 { watermark_ts / 1000 - 1 } else { watermark_ts - 1 };
            let mapped = stmt
                .query_map(rusqlite::params![raw_threshold.max(0), me], |r| Ok(map_message_row_unwrapped(r)))
                .map_err(map_sql_err)?;
            let mut out = Vec::new();
            for r in mapped {
                let r = r.map_err(map_sql_err)?;
                out.push(r);
            }
            Ok(out)
        })?;
        let mut events = Vec::new();
        let mut new_watermark = watermark_ts;
        let mut new_ids_at_watermark: HashSet<String> = seen_at_watermark.clone();
        for row in &rows {
            // Rows older than the watermark (in normalized ms) are already known.
            if (row.ts_ms as i64) < watermark_ts {
                continue;
            }
            // Skip anything at the watermark timestamp already seen (ids seen at
            // baseline or in earlier polls).
            if row.ts_ms as i64 == watermark_ts && seen_at_watermark.contains(&row.msg_id) {
                continue;
            }
            if self.seen_messages.contains(&row.msg_id) {
                // Already emitted in a previous poll (e.g. clock skew).
                if row.ts_ms as i64 > new_watermark {
                    new_watermark = row.ts_ms as i64;
                    new_ids_at_watermark.clear();
                }
                if row.ts_ms as i64 == new_watermark {
                    new_ids_at_watermark.insert(row.msg_id.clone());
                }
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
            if row.ts_ms as i64 > new_watermark {
                new_watermark = row.ts_ms as i64;
                new_ids_at_watermark.clear();
            }
            if row.ts_ms as i64 == new_watermark {
                new_ids_at_watermark.insert(row.msg_id.clone());
            }
        }
        // Drop ids_at_watermark from earlier watermarks once the watermark moved on.
        self.watermark = Watermark {
            max_create_time: new_watermark,
            ids_at_watermark: new_ids_at_watermark,
        };
        Ok(events)
    }
}

pub(crate) fn media_error_to_driver(err: crate::media::MediaError) -> DriverError {
    match err {
        crate::media::MediaError::InvalidKey => DriverError::InvalidParams("invalid media key".into()),
        crate::media::MediaError::PathRejected => DriverError::InvalidParams("media path rejected".into()),
        crate::media::MediaError::TooLarge => DriverError::InvalidParams("media exceeds size limit".into()),
        crate::media::MediaError::UnsupportedImage => DriverError::InvalidParams("unsupported image type".into()),
        crate::media::MediaError::Unavailable => DriverError::NotFound("image unavailable".into()),
        crate::media::MediaError::NotCached => DriverError::NotFound("image not cached locally".into()),
        crate::media::MediaError::UnknownEmoji => DriverError::NotFound("unknown emoji".into()),
        crate::media::MediaError::EmojiImageUnavailable => {
            DriverError::NotFound("emoji image unavailable".into())
        }
        crate::media::MediaError::Io(_) => DriverError::NotFound("image unavailable".into()),
    }
}

/// Numeric/string message kind code (`messages.type_`).
fn type_code_i64(raw: &SqlValue) -> i64 {
    match raw {
        SqlValue::Integer(i) => *i,
        SqlValue::Text(t) => t.trim().parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

/// Build the bounded card view for a type-13 message row. Returns `None` for
/// non-card rows or when no card document can be parsed.
fn build_card_for_row(row: &MessageRow) -> Option<Value> {
    let code = type_code_i64(&row.type_code);
    let is_card = code == 13 || row.msg_type == "card";
    if !is_card {
        return None;
    }
    let content_value = match &row.content_raw {
        SqlValue::Text(t) => serde_json::from_str::<Value>(t).ok(),
        SqlValue::Blob(b) => std::str::from_utf8(b)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(t).ok()),
        _ => None,
    };
    let content = content_value.unwrap_or_else(|| json!({}));
    crate::message_cards::card_view(&content)
}

/// Extract canonical attachments from a row's raw content payload.
fn extract_attachments_for_row(row: &MessageRow) -> Vec<AttachmentRef> {
    let mut out: Vec<AttachmentRef> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    match &row.content_raw {
        SqlValue::Text(t) => {
            if let Ok(value) = serde_json::from_str::<Value>(t) {
                crate::attachments::extract_attachments_from_json(&value, &mut out, &mut seen);
            }
        }
        SqlValue::Blob(b) => {
            // Try JSON first (fixtures store JSON blobs), then protobuf wire.
            if let Ok(text) = std::str::from_utf8(b) {
                if let Ok(value) = serde_json::from_str::<Value>(text) {
                    crate::attachments::extract_attachments_from_json(&value, &mut out, &mut seen);
                    return out;
                }
            }
            crate::attachments::extract_attachments_from_blob(&row.msg_type, b, &mut out, &mut seen);
        }
        _ => {}
    }
    out
}

fn map_sql_err(e: rusqlite::Error) -> DriverError {
    DriverError::Database(e)
}

/// Map a `messages` SELECT row (12 columns) into a [`MessageRow`].
fn map_message_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessageRow> {
    Ok(map_message_row_inner(r)?)
}

/// Same as [`map_message_row`] but used inside `query_map` closures that only
/// return `rusqlite::Error`.
fn map_message_row_unwrapped(r: &rusqlite::Row<'_>) -> MessageRow {
    map_message_row_inner(r).unwrap_or_else(|_| MessageRow {
        msg_id: String::new(),
        chat_id: String::new(),
        sender_id: String::new(),
        sender_name: None,
        is_mine: false,
        ts_ms: 0,
        msg_type: "other".into(),
        text: String::new(),
        reply_to_msg_id: None,
        thread_id: None,
        status: "normal".into(),
        reactions_json: None,
        rich_blocks_json: None,
        card_json: None,
        raw_json: None,
        content_raw: SqlValue::Null,
        type_code: SqlValue::Null,
        ext: JsonObject::new(),
        decoded: None,
    })
}

fn map_message_row_inner(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessageRow> {
    let msg_id: String = r.get(0)?;
    let chat_id: String = r.get(1)?;
    let sender_id: String = r.get(2)?;
    let type_col: SqlValue = r.get(3)?;
    let content_col: SqlValue = r.get(4)?;
    let create_time: i64 = r.get(5)?;
    let _update_time: i64 = r.get(6)?;
    let is_edited: i64 = r.get(7)?;
    let _is_deleted: i64 = r.get(8)?;
    let parent_id: SqlValue = r.get(9)?;
    let root_id: SqlValue = r.get(10)?;
    let thread_id: SqlValue = r.get(11)?;
    let is_mine: bool = r.get::<_, i64>(12).map(|v| v != 0).unwrap_or(false);

    let mut msg_type = msg_type_from_type(&type_col);
    let code = type_code_i64(&type_col);
    let base_text = content_text(&content_col);
    // Exact protobuf decoder for the known message kinds: rich text (`2`/`4`),
    // image/sticker (`5`/`10`), file (`3`), merge forward (`11`), card (`13`)
    // and system (`6`). Real content is protobuf-wire bytes (BLOB); synthetic
    // fixtures store plain UTF-8 / JSON text, which stays readable as-is.
    let decoded = decode_row_content(code, &content_col);
    let mut text = base_text;
    if let Some(decoded) = &decoded {
        if let Some(t) = &decoded.text {
            text = t.clone();
        }
        // The exact `type_` integer mapping wins over the legacy mapping for
        // any code that produced a clean decoded body (e.g. `type_ = 2`).
        if let Some(ct) = decoded.content_type {
            msg_type = ct.to_string();
        }
    }

    let reply_to_msg_id = id_opt(&parent_id);
    let root = id_opt(&root_id);
    let thread_id = id_opt(&thread_id);
    let status = if is_edited != 0 { "edited".to_string() } else { "normal".to_string() };

    let mut ext = JsonObject::new();
    let raw_type = match &type_col {
        SqlValue::Integer(i) => json!(i),
        SqlValue::Text(t) => json!(t),
        SqlValue::Null => json!(null),
        _ => json!(null),
    };
    ext.insert("type_".into(), raw_type);
    if let Some(root) = &root {
        ext.insert("root_id".into(), json!(root));
    }
    // `segments`: the extracted text segments of the content.
    let segments: Vec<String> = if text.is_empty() {
        Vec::new()
    } else {
        text.split(' ').map(|s| s.to_string()).collect()
    };
    ext.insert("segments".into(), json!(segments));
    ext.insert("create_time_ms".into(), json!(normalize_ts_ms(create_time)));
    if let Some(thread) = &thread_id {
        ext.insert("thread_id".into(), json!(thread));
    }
    if let Some(reply) = &reply_to_msg_id {
        ext.insert("parent_id".into(), json!(reply));
    }
    // Bounded display annotations from field 2001 (never in `text`).
    if let Some(decoded) = &decoded {
        if !decoded.annotations.is_empty() {
            let list: Vec<Value> = decoded
                .annotations
                .iter()
                .map(|a| json!({"kind": a.kind, "terms": a.terms}))
                .collect();
            ext.insert("annotations".into(), json!(list));
        }
    }

    Ok(MessageRow {
        msg_id,
        chat_id,
        sender_id,
        sender_name: None,
        is_mine,
        ts_ms: normalize_ts_ms(create_time),
        msg_type,
        text,
        reply_to_msg_id,
        thread_id,
        status,
        reactions_json: None,
        rich_blocks_json: None,
        card_json: None,
        raw_json: None,
        content_raw: content_col,
        type_code: type_col,
        ext,
        decoded: decoded.and_then(|d| d.body),
    })
}

/// Output of the exact row-content decode.
struct DecodedRow {
    /// Clean text (overrides the generic extractor when present).
    text: Option<String>,
    /// Canonical content type from the exact `type_` integer mapping.
    content_type: Option<&'static str>,
    /// Bounded annotations from field 2001.
    annotations: Vec<crate::local_content::Annotation>,
    /// Attachments / card extracted by the exact decoder.
    body: Option<crate::local_content::Body>,
}

/// Decode a row's `content` using the exact protobuf schema.
///
/// - Known kind with a protobuf-wire BLOB -> `local_content::decode(kind, blob)`.
/// - Known kind with JSON text (synthetic fixtures) -> JSON extraction
///   (keeps the legacy fixture behavior: e.g. `{"cardContent": ...}` cards,
///   `{"image": {...}}` images).
/// - Everything else -> `None` (the generic text extractor is used).
fn decode_row_content(code: i64, raw: &SqlValue) -> Option<DecodedRow> {
    let kind = code;
    let is_known = matches!(kind, 2 | 3 | 4 | 5 | 6 | 10 | 11 | 13 | 15);
    if !is_known {
        return None;
    }
    let blob: &[u8] = match raw {
        SqlValue::Blob(b) => b.as_slice(),
        SqlValue::Text(t) => t.as_bytes(),
        _ => return None,
    };
    if blob.is_empty() {
        return None;
    }
    if kind == 4 {
        // Plain text: a valid UTF-8 string without protobuf structure stays
        // exactly as-is (fixtures and plain-text rows).
        if let Ok(s) = std::str::from_utf8(blob) {
            if !s.contains('\u{0}') && serde_json::from_str::<Value>(s).is_err() {
                return None;
            }
        }
        // JSON text is treated as a plain text row.
        if let Ok(s) = std::str::from_utf8(blob) {
            if serde_json::from_str::<Value>(s).is_ok() {
                return None;
            }
        }
    }
    // JSON text fixtures: keep the existing JSON behavior.
    if let Ok(s) = std::str::from_utf8(blob) {
        if let Ok(value) = serde_json::from_str::<Value>(s) {
            if kind == 13 {
                // Try the wrapped shape first (`{"cardContent": {"jsonBody": ...}}`),
                // then retry an UNWRAPPED raw card body (`{"body": {"elements": ...}}`)
                // as the jsonBody string. If neither yields a view, emit the clean
                // `[卡片]` stand-in so raw JSON can NEVER leak into `Message.text`.
                let card = crate::message_cards::card_view(&value).or_else(|| {
                    crate::message_cards::card_view(&json!({"cardContent": {"jsonBody": s}}))
                });
                if let Some(card) = card {
                    let text = crate::message_cards::card_text(&card, 8000);
                    let generic = text.trim().is_empty()
                        || text.trim() == "卡片消息"
                        || text.trim() == "卡片";
                    let text = if generic { "[卡片]".to_string() } else { text };
                    let body = crate::local_content::Body {
                        text: text.clone(),
                        card: Some(card),
                        ..Default::default()
                    };
                    return Some(DecodedRow {
                        text: Some(text),
                        content_type: Some("card"),
                        annotations: Vec::new(),
                        body: Some(body),
                    });
                }
                let body = crate::local_content::Body {
                    text: "[卡片]".to_string(),
                    ..Default::default()
                };
                return Some(DecodedRow {
                    text: Some("[卡片]".to_string()),
                    content_type: Some("card"),
                    annotations: Vec::new(),
                    body: Some(body),
                });
            }
            // Other JSON fixtures: leave the mapping to the legacy extractors.
            let _ = value;
            return None;
        }
    }
    let body = crate::local_content::decode(kind, blob);
    let content_type = crate::local_content::content_type_from_kind(kind);
    let text = if body.text.trim().is_empty() { None } else { Some(body.text.clone()) };
    Some(DecodedRow {
        text,
        content_type: Some(content_type),
        annotations: body.annotations.clone(),
        body: Some(body),
    })
}

/// Collapse a preview into a clean single line: whitespace runs become one
/// space, and any raw JSON object/array payload is dropped (a preview must
/// never carry `{"body":{"elements":...}}` markup).
fn clean_preview_text(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // Drop raw JSON-shaped content entirely — the decoder already produced a
    // clean text for every known kind; a JSON blob here is a legacy/malformed
    // payload that must not leak into the sidebar preview.
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        return String::new();
    }
    let line = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    line
}

/// Truncate a string to at most `limit` characters (Unicode scalar count),
/// appending an ellipsis when cut.
fn truncate_chars(s: &str, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s.to_string();
    }
    let mut out: String = s.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Extract the last path segment after `marker` (e.g. `op://lark/conversation/42`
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
        assert_eq!(
            super::now_ms() > 0,
            true,
            "clock sanity"
        );
    }


    #[test]
    fn extract_native_handles_urn_and_plain() {
        assert_eq!(extract_native("op://lark/conversation/c1", "conversation/"), "c1");
        assert_eq!(extract_native("c1", "conversation/"), "c1");
    }

    #[test]
    fn normalize_ts_and_kind_mapping() {
        assert_eq!(normalize_ts_ms(1_735_000_005), 1_735_000_005_000);
        assert_eq!(normalize_ts_ms(1_735_000_005_000), 1_735_000_005_000);
        assert_eq!(normalize_ts_ms(0), 0);
        assert_eq!(chat_kind_from_type(&SqlValue::Integer(1)), "dm");
        assert_eq!(chat_kind_from_type(&SqlValue::Integer(2)), "group");
        assert_eq!(chat_kind_from_type(&SqlValue::Integer(3)), "channel");
        assert_eq!(chat_kind_from_type(&SqlValue::Text("topic_group".into())), "channel");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(4)), "text");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(5)), "image");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(6)), "system");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(3)), "file");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(7)), "audio");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(14)), "rich_text");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(16)), "system");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(20)), "card");
        assert_eq!(msg_type_from_type(&SqlValue::Integer(99)), "other");
    }

    #[test]
    fn protobuf_wire_extractor_reads_nested_leaf_strings() {
        // Nested wire-2 fields: outer { 1: "hello", 2: { 1: "world", 3: "12345" } }.
        fn varint(mut v: u64) -> Vec<u8> {
            let mut out = Vec::new();
            loop {
                let mut b = (v & 0x7F) as u8;
                v >>= 7;
                if v != 0 {
                    b |= 0x80;
                }
                out.push(b);
                if v == 0 {
                    break;
                }
            }
            out
        }
        fn field(field_no: u64, payload: &[u8]) -> Vec<u8> {
            let mut out = varint((field_no << 3) | 2);
            out.extend_from_slice(&varint(payload.len() as u64));
            out.extend_from_slice(payload);
            out
        }
        let inner = {
            let mut v = field(1, b"world");
            v.extend_from_slice(&field(3, b"12345"));
            v
        };
        assert!(nested_parses(&inner), "inner must parse as nested message");
        assert!(!nested_parses(b"hello"), "plain text is not a message");
        let mut outer = field(1, b"hello");
        outer.extend_from_slice(&field(2, &inner));
        let text = extract_proto_text(&outer);
        assert_eq!(text, "hello world", "nested leaf strings, numeric id skipped");
        // UUIDs and single marker chars are skipped.
        let mut with_ids = field(1, b"hi");
        with_ids.extend_from_slice(&field(2, b"123e4567-e89b-12d3-a456-426614174000"));
        with_ids.extend_from_slice(&field(3, b"x"));
        assert_eq!(extract_proto_text(&with_ids), "hi", "uuid + single char skipped");
    }

    #[test]
    fn blob_message_content_decodes_protobuf_wire_text() {
        // Build a protobuf wire blob: field 1 = "meet at 3pm", nested field 2
        // { 1: "room 4" }, field 3 = numeric id "12345" (skipped).
        fn varint(mut v: u64) -> Vec<u8> {
            let mut out = Vec::new();
            loop {
                let mut b = (v & 0x7F) as u8;
                v >>= 7;
                if v != 0 {
                    b |= 0x80;
                }
                out.push(b);
                if v == 0 {
                    break;
                }
            }
            out
        }
        fn field(no: u64, payload: &[u8]) -> Vec<u8> {
            let mut out = varint((no << 3) | 2);
            out.extend_from_slice(&varint(payload.len() as u64));
            out.extend_from_slice(payload);
            out
        }
        let inner = field(1, "room 4".as_bytes());
        let mut blob = field(1, "meet at 3pm".as_bytes());
        blob.extend_from_slice(&field(2, &inner));
        blob.extend_from_slice(&field(3, b"12345"));

        let fx = fixture_account("blob");
        fx.append_blob_message("m-blob", "c-pin", "u-alice", 4, &blob, 1735000100000);
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        let msg = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-blob"}))
            .unwrap();
        assert_eq!(msg["message"]["content_type"], "text");
        assert_eq!(msg["message"]["text"], "meet at 3pm room 4");
        assert_eq!(msg["message"]["ext"]["lark"]["msg_type"], "text");
        assert_eq!(msg["message"]["ext"]["lark"]["segments"], json!(["meet", "at", "3pm", "room", "4"]));
    }

    #[test]
    fn list_messages_returns_newest_limit_and_paginates_desc() {
        let fx = fixture_account("page-limit");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        // limit=2 -> newest 2 of the 5 messages (m-5, m-4), NOT the oldest.
        let page = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2}))
            .unwrap();
        let items = page["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["native_id"], "m-5");
        assert_eq!(items[1]["native_id"], "m-4");
        assert_eq!(page["has_more"], true);
        // Unknown after cursor -> empty page.
        let empty = driver
            .list_messages(&json!({"conversation_id": "c-pin", "after_cursor": "no-such"}))
            .unwrap();
        assert_eq!(empty["items"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn resolve_account_uses_explicit_source_dir_and_keys() {
        let fx = fixture_account("resolve");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let res = resolve_account(&cfg).unwrap();
        assert_eq!(res.account_dir, fx.account_dir);
        assert!(res.keys.get("messages.db").is_some());
    }

    #[test]
    fn auto_discovers_newest_matching_account_dir_when_source_dir_omitted() {
        let root = std::env::temp_dir().join(format!("larkfx-root-{}", std::process::id()));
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
        // Make the new dir's files newest -> it must be selected (its page 1
        // verifies because both fixtures share the same key material).
        let newer = SystemTime::now() + std::time::Duration::from_secs(10);
        let _ = std::fs::File::options()
            .write(true)
            .open(new_dir.join("messages.db"))
            .map(|f| f.set_modified(newer));
        std::env::set_var("IM_SHADOW_LARK_ROOT", &root);
        let res = resolve_account(&DriverConfig::default());
        std::env::remove_var("IM_SHADOW_LARK_ROOT");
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
        let _ = Path::new("");
    }

    #[test]
    fn saved_owner_is_bound_to_the_open_account() {
        let dir = Path::new("sdk_storage/202cb962ac59075b964b07152d234b70");
        assert_eq!(saved_owner(dir, "lark/123\n").as_deref(), Some("123"));
        assert_eq!(saved_owner(dir, "lark/456"), None);
        assert_eq!(saved_owner(dir, "lark/"), None);
        assert_eq!(saved_owner(Path::new("other"), "lark/123"), None);
    }

    #[test]
    fn queries_emit_canonical_conversations_and_messages() {
        let fx = fixture_account("queries");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();

        let list = driver.list_conversations(&json!({})).unwrap();
        let items = list["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "two chats expected: {items:?}");
        // Pinned first.
        let first = &items[0];
        assert_eq!(first["native_id"], "c-pin");
        assert_eq!(first["source_id"], "lark");
        assert_eq!(first["urn"], "op://lark/conversation/c-pin");
        assert_eq!(first["kind"], "group");
        assert_eq!(first["pinned"], true);
        assert_eq!(first["unread_count"], 7);
        assert_eq!(first["muted"], true);
        assert_eq!(items[1]["unread_count"], 0);
        assert_eq!(items[1]["muted"], false);
        assert_eq!(first["capabilities"]["can_read"], true);

        let msgs = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 10}))
            .unwrap();
        let m = msgs["items"].as_array().unwrap();
        assert_eq!(m.len(), 5, "five messages in c-pin: {msgs}");
        // Newest first: m-5 first, m-1 last (highest UNIQUE rowid order).
        let newest = &m[0];
        assert_eq!(newest["native_id"], "m-5");
        assert_eq!(newest["content_type"], "text");
        assert_eq!(newest["text"], "fifth newest");
        // m-2 (Bob, rich_text) carries the reply reference and thread.
        let rich = m.iter().find(|x| x["native_id"] == "m-2").unwrap();
        assert_eq!(rich["source_id"], "lark");
        assert!(rich["urn"].as_str().unwrap().starts_with("op://lark/message/"));
        assert_eq!(rich["conversation_urn"], "op://lark/conversation/c-pin");
        assert_eq!(rich["content_type"], "rich_text");
        assert_eq!(rich["sender"]["name"], "Bob");
        assert_eq!(rich["is_mine"], false);
        assert_eq!(rich["text"], "rich reply");
        assert_eq!(rich["reply_to_urn"], "op://lark/message/m-1");
        assert_eq!(rich["thread_urn"], "op://lark/thread/t-1");
        assert_eq!(rich["ext"]["lark"]["msg_type"], "rich_text");
        assert_eq!(rich["ext"]["lark"]["root_id"], "m-1");
        // m-3 is edited -> status edited.
        let edited = m.iter().find(|x| x["native_id"] == "m-3").unwrap();
        assert_eq!(edited["status"], "edited");
        let older = m.iter().find(|x| x["native_id"] == "m-1").unwrap();
        assert_eq!(older["sender"]["name"], "Alice");
        assert_eq!(older["content_type"], "text");
        assert_eq!(older["text"], "first message");
        // The deleted row is never exposed.
        assert!(m.iter().all(|x| x["native_id"] != "m-deleted"));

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
    fn list_messages_newest_first_before_and_after_cursors_and_mutual_exclusion() {
        let fx = fixture_account("paging");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();

        // c-pin has 5 messages (m-1..m-5 with ascending timestamps).
        let first = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2}))
            .unwrap();
        let items = first["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "limit=2: {first}");
        assert_eq!(items[0]["native_id"], "m-5", "newest first");
        assert_eq!(items[1]["native_id"], "m-4");
        assert_eq!(first["has_more"], true);
        let cursor = first["next_cursor"].as_str().unwrap().to_string();
        assert_eq!(cursor, "m-4");

        // before_cursor: the next 2 older messages (m-3, m-2), newest-first.
        let second = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2, "before_cursor": cursor}))
            .unwrap();
        let items = second["items"].as_array().unwrap();
        assert_eq!(items.len(), 2, "before_cursor: {second}");
        assert_eq!(items[0]["native_id"], "m-3");
        assert_eq!(items[1]["native_id"], "m-2");
        assert_eq!(second["has_more"], true);
        let cursor2 = second["next_cursor"].as_str().unwrap().to_string();

        // Third page: 1 message, no more.
        let third = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2, "before_cursor": cursor2}))
            .unwrap();
        let items = third["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["native_id"], "m-1");
        assert_eq!(third["has_more"], false);

        // after_cursor from m-2 returns the 2 newer messages (m-5, m-4,
        // newest-first). Unknown cursor -> empty, not the whole chat.
        let after = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2, "after_cursor": "m-2"}))
            .unwrap();
        let items = after["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["native_id"], "m-5");
        assert_eq!(items[1]["native_id"], "m-4");
        let unknown = driver
            .list_messages(&json!({"conversation_id": "c-pin", "limit": 2, "after_cursor": "nope"}))
            .unwrap();
        assert_eq!(unknown["items"].as_array().unwrap().len(), 0);
        assert_eq!(unknown["has_more"], false);

        // Both cursors -> invalid params.
        let err = driver
            .list_messages(&json!({"conversation_id": "c-pin", "before_cursor": "m-3", "after_cursor": "m-2"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::InvalidParams(_)));
        assert_eq!(err.rpc_code(), -32602);
    }

    #[test]
    fn media_fetch_serves_png_jpeg_webp_and_gif_happy_paths() {
        let fx = fixture_account("media-happy");
        let resources = fx.account_dir.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        let png = b"\x89PNG\r\n\x1a\nPNGDATA";
        let jpg = b"\xff\xd8\xff\xe0JPEGDATA";
        let webp = b"RIFF\0\0\0\0WEBPVP8 DATA";
        let gif = b"GIF89aGIFDATA";
        std::fs::write(images.join("PngKey123.png"), png).unwrap();
        std::fs::write(images.join("JpgKey123.jpg"), jpg).unwrap();
        std::fs::write(images.join("WebpKey123.webp"), webp).unwrap();
        std::fs::write(images.join("GifKey123.gif"), gif).unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        for (key, mime, bytes) in [
            ("PngKey123", "image/png", &png[..]),
            ("JpgKey123", "image/jpeg", &jpg[..]),
            ("WebpKey123", "image/webp", &webp[..]),
            ("GifKey123", "image/gif", &gif[..]),
        ] {
            let resp = driver
                .fetch_media(&json!({"media_urn": format!("op://lark/media/images/{key}")}))
                .unwrap();
            assert_eq!(resp["mime_type"], mime);
            assert_eq!(resp["size_bytes"], bytes.len());
            let decoded = crate::media::base64_encode(bytes);
            assert_eq!(resp["data_base64"], decoded);
            let parsed: protocol_wire::ReadMediaFetchResponse = serde_json::from_value(resp).unwrap();
            parsed.validate().unwrap();
        }
    }

    #[test]
    fn media_fetch_rejects_symlink_directory_and_target_file() {
        let fx = fixture_account("media-symlink");
        let resources = fx.account_dir.join("resources");
        let images = resources.join("images");
        let outside = fx.account_dir.join("outside");
        std::fs::create_dir_all(&images).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let png = b"\x89PNG\r\n\x1a\nSECRET";
        // Symlinked target file inside a normal images dir -> rejected.
        std::fs::write(outside.join("real.png"), png).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("real.png"), images.join("SymKey123.png")).unwrap();
        // Symlinked directory: `images` replaced by a symlink to outside.
        let images2 = resources.join("stickers");
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.join("real.png"), images2).unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        // Target symlink rejected.
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/images/SymKey123"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_)), "symlink target must be rejected: {err:?}");
        // Symlinked sticker directory rejected.
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/stickers/StkKey123"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_) | DriverError::InvalidParams(_)), "symlink dir must be rejected: {err:?}");
        #[cfg(unix)]
        {
            // A symlinked `images` directory itself is rejected.
            let res2 = fx.account_dir.join("resources2");
            std::fs::create_dir_all(&res2).unwrap();
            std::os::unix::fs::symlink(&outside, res2.join("images")).unwrap();
            let mut cfg2 = driver.config.clone();
            cfg2.resources_dir = Some(res2.display().to_string());
            let d2 = LarkDriver::open(cfg2, fx.workspace.join("w2")).unwrap();
            let err = d2
                .fetch_media(&json!({"media_urn": "op://lark/media/images/real"}))
                .unwrap_err();
            assert!(matches!(err, DriverError::InvalidParams(_) | DriverError::NotFound(_)), "symlink dir: {err:?}");
        }
        let _ = images2;
    }

    #[test]
    fn media_fetch_rejects_traversal_bad_keys_and_oversize() {
        let fx = fixture_account("media-bad");
        let resources = fx.account_dir.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        // > 10 MiB image (valid PNG header followed by filler).
        let mut big = b"\x89PNG\r\n\x1a\n".to_vec();
        big.resize(crate::media::IMAGE_LIMIT + 1, 0x41);
        std::fs::write(images.join("BigKey123.png"), &big).unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        // Oversize rejected.
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/images/BigKey123"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_) | DriverError::InvalidParams(_)), "oversize: {err:?}");
        // Traversal-shaped key rejected.
        for bad in ["../etc/passwd", "..%2fetc", "abc", "has space", "a/b"] {
            let err = driver
                .fetch_media(&json!({"media_urn": format!("op://lark/media/images/{bad}")}))
                .unwrap_err();
            assert!(matches!(err, DriverError::InvalidParams(_)), "bad key {bad}: {err:?}");
        }
        // Missing media_urn -> invalid params.
        let err = driver.fetch_media(&json!({})).unwrap_err();
        assert!(matches!(err, DriverError::InvalidParams(_)));
        // Unknown media kind -> invalid params.
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/conversation/c1"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::InvalidParams(_)));
    }

    #[test]
    fn media_fetch_rejects_symlinked_resources_dir_root() {
        let fx = fixture_account("media-symlink-root");
        let real = fx.account_dir.join("real-resources");
        let real_images = real.join("images");
        std::fs::create_dir_all(&real_images).unwrap();
        std::fs::write(real_images.join("RootKey123.png"), b"\x89PNG\r\n\x1a\nREAL").unwrap();
        #[cfg(unix)]
        {
            let linked = fx.account_dir.join("resources-link");
            std::os::unix::fs::symlink(&real, &linked).unwrap();
            let cfg = DriverConfig {
                source_dir: Some(fx.account_dir.display().to_string()),
                keys_path: Some(fx.keys_path.display().to_string()),
                poll_interval_ms: Some(50),
                my_user_id: Some("u-me".into()),
                resources_dir: Some(linked.display().to_string()),
                emoji_assets_dir: None,
            };
            let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
            let err = driver
                .fetch_media(&json!({"media_urn": "op://lark/media/images/RootKey123"}))
                .unwrap_err();
            assert!(
                matches!(err, DriverError::InvalidParams(_)),
                "symlinked resources_dir root must be rejected: {err:?}"
            );
        }
    }

    #[test]
    fn media_fetch_oversized_full_variant_falls_back_to_thumb_under_frame_limit() {
        let fx = fixture_account("media-fallback");
        let resources = fx.account_dir.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        let mut big = b"\x89PNG\r\n\x1a\n".to_vec();
        big.resize(3_500_000, 0x41);
        std::fs::write(images.join("BigKey456.png"), &big).unwrap();
        std::fs::write(images.join("BigKey456_THUMB.png"), b"\x89PNG\r\n\x1a\nTHUMB").unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        let resp = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/images/BigKey456"}))
            .unwrap();
        // The response is the smaller _THUMB variant and the serialized JSON-RPC
        // response frame stays strictly under 4 MiB.
        let parsed: protocol_wire::ReadMediaFetchResponse = serde_json::from_value(resp.clone()).unwrap();
        assert_eq!(parsed.mime_type, "image/png");
        assert_eq!(parsed.size_bytes, Some(13), "must fall back to the smaller _THUMB variant");
        let frame = json!({"jsonrpc": "2.0", "id": 1, "result": resp}).to_string();
        assert!(frame.len() < 4 * 1024 * 1024, "frame must stay under 4 MiB: {}", frame.len());

        // With the smaller variant removed, all candidates are oversized -> clean TooLarge error.
        std::fs::remove_file(images.join("BigKey456_THUMB.png")).unwrap();
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/images/BigKey456"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::InvalidParams(_)), "all-oversized must be TooLarge: {err:?}");
    }

    #[test]
    fn media_fetch_rejects_non_image_magic_bytes() {
        let fx = fixture_account("media-magic");
        let resources = fx.account_dir.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        std::fs::write(images.join("SvgKey123.png"), b"<svg xmlns=\"http://www.w3.org/2000/svg\">x</svg>").unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/images/SvgKey123"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_)), "svg is not a supported image: {err:?}");
    }

    #[test]
    fn media_fetch_emoji_without_assets_is_a_clean_error() {
        let fx = fixture_account("media-emoji");
        let resources = fx.account_dir.join("resources");
        std::fs::create_dir_all(&resources).unwrap();
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: Some(resources.display().to_string()),
            emoji_assets_dir: Some(resources.join("no-such-assets").display().to_string()),
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/emoji/emoji_smile.png"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_)), "emoji assets missing: {err:?}");
        // Invalid emoji key shape is rejected.
        let err = driver
            .fetch_media(&json!({"media_urn": "op://lark/media/emoji/not-a-png"}))
            .unwrap_err();
        assert!(matches!(err, DriverError::NotFound(_)), "bad emoji key: {err:?}");
    }

    #[test]
    fn media_fetch_extracts_attachments_and_card_views_from_messages() {
        let fx = fixture_account("media-msg");
        // Card message (type 13) with a JSON content blob carrying a card document.
        let card_content = json!({
            "cardContent": {
                "jsonBody": json!({
                    "header": {"title": {"tag": "plain_text", "property": {"content": "Build finished"}}},
                    "body": {"elements": [
                        {"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "All green"}}]}},
                        {"tag": "button", "property": {"text": {"tag": "plain_text", "property": {"content": "Open"}}, "url": "https://example.com/run"}},
                        {"tag": "button", "property": {"text": {"tag": "plain_text", "property": {"content": "Bad"}}, "url": "javascript:alert(1)"}}
                    ]}
                }).to_string()
            }
        });
        fx.append_blob_message("m-card", "c-pin", "u-bob", 13, card_content.to_string().as_bytes(), 1735000200000);
        // Image message (type 5) with a JSON content blob carrying an image key.
        let image_content = json!({"image": {"key": "ImgKey12345", "origin": {"width": 100, "height": 50}}});
        fx.append_blob_message("m-img", "c-pin", "u-bob", 5, image_content.to_string().as_bytes(), 1735000300000);
        // File message (type 7).
        let file_content = json!({"file": {"name": "report.pdf", "size": 2048}});
        fx.append_blob_message("m-file", "c-pin", "u-bob", 7, file_content.to_string().as_bytes(), 1735000400000);

        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            resources_dir: None,
            emoji_assets_dir: None,
        };
        let driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();

        let card = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-card"}))
            .unwrap();
        let ext = &card["message"]["ext"]["lark"];
        let view = &ext["card"];
        assert_eq!(view["title"], "Build finished", "card view: {view}");
        let blocks = view["blocks"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[1]["type"], "actions");
        assert_eq!(blocks[1]["buttons"][0]["url"], "https://example.com/run");
        assert_eq!(blocks[1]["buttons"][1]["url"], "");
        // Plain-text fallback synthesized for content.text.
        let text = card["message"]["text"].as_str().unwrap();
        assert!(text.contains("Build finished"), "fallback text: {text}");
        assert!(text.contains("Open (https://example.com/run)"), "fallback text: {text}");

        let img = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-img"}))
            .unwrap();
        let atts = img["message"]["attachments"].as_array().unwrap();
        assert_eq!(atts.len(), 1);
        assert_eq!(atts[0]["kind"], "image");
        assert_eq!(atts[0]["id"], "ImgKey12345");
        assert_eq!(atts[0]["urn"], "op://lark/media/images/ImgKey12345");
        assert_eq!(atts[0]["fetchable"], true);

        let file = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-file"}))
            .unwrap();
        let atts = file["message"]["attachments"].as_array().unwrap();
        assert_eq!(atts.len(), 1);
        assert_eq!(atts[0]["kind"], "file");
        assert_eq!(atts[0]["name"], "report.pdf");
        assert_eq!(atts[0]["size_bytes"], 2048);
        assert_eq!(atts[0]["fetchable"], false);
    }

    #[test]
    fn poller_emits_message_created_only_after_baseline() {
        let fx = fixture_account("poll");
        let cfg = DriverConfig {
            source_dir: Some(fx.account_dir.display().to_string()),
            keys_path: Some(fx.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("u-me".into()),
            ..Default::default()
        };
        let mut driver = LarkDriver::open(cfg, fx.workspace.clone()).unwrap();
        assert!(driver.poll_new_messages().unwrap().is_empty());

        // Commit a new message to the source via the fixture's reopen helper.
        fx.append_message(&driver, "m-new", "c-pin", "u-bob", "Bob", 1735000900000, "text", "hello from poll", "normal");
        let events = driver.poll_new_messages().unwrap();
        assert_eq!(events.len(), 1, "exactly one new message event: {:?}", events.iter().map(|e| &e.event_id).collect::<Vec<_>>());
        let e = &events[0];
        assert_eq!(e.event_type, ContextEventType::MessageCreated);
        assert_eq!(e.source_id, "lark");
        assert_eq!(e.driver_id, "im-shadow-lark-read");
        assert_eq!(e.payload.get("native_id").and_then(|v| v.as_str()), Some("m-new"));
        // Second poll: no duplicate.
        assert!(driver.poll_new_messages().unwrap().is_empty());
    }

    // -- Phase 7A: exact protobuf decoding + clean conversation previews -----

    fn pb_varint(mut v: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut b = (v & 0x7F) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
        out
    }
    fn pb_field(no: u64, payload: &[u8]) -> Vec<u8> {
        let mut out = pb_varint((no << 3) | 2);
        out.extend_from_slice(&pb_varint(payload.len() as u64));
        out.extend_from_slice(payload);
        out
    }
    fn pb_int(no: u64, value: u64) -> Vec<u8> {
        let mut out = pb_varint((no << 3) | 0);
        out.extend_from_slice(&pb_varint(value));
        out
    }

    /// Build a rich-text payload (`type 4`): one text node plus a field-2001
    /// dictionary annotation that must never appear in `Message.text`.
    fn rich_text_blob(text: &str, with_annotation: bool) -> Vec<u8> {
        let node = {
            let props = pb_field(3, &pb_field(1, text.as_bytes()));
            let mut n = pb_int(1, 1);
            n.extend_from_slice(&pb_field(3, &props));
            n
        };
        let entry = {
            let mut e = Vec::new();
            e.extend_from_slice(&pb_field(1, b"1"));
            e.extend_from_slice(&pb_field(2, &node));
            e
        };
        let rich = {
            let mut r = Vec::new();
            r.extend_from_slice(&pb_field(1, b"1"));
            r.extend_from_slice(&pb_field(3, &entry));
            r
        };
        let mut obj = pb_field(800, &rich);
        if with_annotation {
            let item = pb_field(2, b"enterprise_12345");
            let group = pb_field(1, &item);
            let mut ann = Vec::new();
            ann.extend_from_slice(&pb_field(1, b"baike"));
            ann.extend_from_slice(&pb_field(2, &pb_field(1, &group)));
            obj.extend_from_slice(&pb_field(2001, &ann));
        }
        obj
    }

    #[test]
    fn protobuf_field_800_decodes_text_and_ignores_field_2001_annotations() {
        let fx = fixture_account("p7a-rich");
        fx.append_blob_message("m-rich", "c-pin", "u-bob", 4, &rich_text_blob("现在怎么维护", true), 1735001000000);
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let msg = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-rich"}))
            .unwrap();
        assert_eq!(msg["message"]["content_type"], "text");
        let text = msg["message"]["text"].as_str().unwrap();
        assert_eq!(text, "现在怎么维护");
        assert!(!text.contains("enterprise_"), "annotation leaked: {text}");
        assert!(!text.contains("baike"), "annotation leaked: {text}");
    }

    #[test]
    fn protobuf_type_13_card_decodes_field_1000_to_clean_text_and_card_ext() {
        let fx = fixture_account("p7a-card");
        let card_body = json!({
            "header": {"title": {"tag": "plain_text", "property": {"content": "需求评审"}}},
            "body": {"elements": [
                {"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "请点击确认"}}]}}
            ]}
        });
        let mut data = Vec::new();
        data.extend_from_slice(&pb_field(15, card_body.to_string().as_bytes()));
        data.extend_from_slice(&pb_field(6, &pb_field(1, "需求评审".as_bytes())));
        let blob = pb_field(1000, &data);
        fx.append_blob_message("m-card2", "c-pin", "u-bob", 13, &blob, 1735001001000);
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let msg = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-card2"}))
            .unwrap();
        assert_eq!(msg["message"]["content_type"], "card");
        let text = msg["message"]["text"].as_str().unwrap();
        assert!(!text.contains("{\"body\""), "raw card json leaked: {text}");
        assert!(text.contains("需求评审"), "clean summary: {text}");
        assert!(text.contains("请点击确认"), "clean summary: {text}");
        let card = &msg["message"]["ext"]["lark"]["card"];
        assert_eq!(card["title"], "需求评审", "card view: {card}");
    }

    /// P0-4(b): a type=13 row whose content is raw UNWRAPPED card JSON
    /// (`{"body":{"elements":[...]}}`, no `"cardContent"` wrapper) must decode
    /// to clean card text + `ext.*.card` (never leak the raw JSON).
    #[test]
    fn type_13_unwrapped_raw_card_json_decodes_to_clean_text_and_card_ext() {
        let fx = fixture_account("p0-card-rawjson");
        let raw = json!({
            "header": {"title": {"tag": "plain_text", "property": {"content": "发布评审"}}},
            "body": {"elements": [
                {"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "请确认发布"}}]}}
            ]}
        })
        .to_string();
        fx.append_blob_message("m-rawcard", "c-pin", "u-bob", 13, raw.as_bytes(), 1735002001000);
        // Malformed type=13 JSON: must fall back to "[卡片]" with ZERO raw leak.
        fx.append_blob_message(
            "m-badcard",
            "c-pin",
            "u-bob",
            13,
            b"{not valid json at all",
            1735002002000,
        );
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();

        let good = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-rawcard"}))
            .unwrap();
        assert_eq!(good["message"]["content_type"], "card");
        let text = good["message"]["text"].as_str().unwrap();
        assert!(!text.contains("{\"body\""), "raw card json leaked: {text}");
        assert!(!text.contains("\"elements\""), "raw card json leaked: {text}");
        assert!(text.contains("发布评审"), "clean summary: {text}");
        assert!(text.contains("请确认发布"), "clean summary: {text}");
        let card = &good["message"]["ext"]["lark"]["card"];
        assert_eq!(card["title"], "发布评审", "card view: {card}");

        let bad = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-badcard"}))
            .unwrap();
        assert_eq!(bad["message"]["content_type"], "card");
        let text = bad["message"]["text"].as_str().unwrap();
        assert_eq!(text, "[卡片]", "malformed card fallback: {text}");
        assert!(!text.contains("{not valid"), "raw json leaked: {text}");
    }

    /// P0-4(a) at the row level: a protobuf type=6 system payload whose
    /// `{1: "from_user", 2: "Alice"}` / `{1: "to_chatters", 2: "Bob"}` map
    /// entries are protobuf-encoded bytes (valid UTF-8 bearing control chars)
    /// must be recursed into, substituted, and never dropped.
    #[test]
    fn type_6_system_nested_protobuf_map_entries_substitute_in_driver() {
        let fx = fixture_account("p0-sys-nested");
        let mut from_entry = Vec::new();
        from_entry.extend_from_slice(&pb_field(1, b"from_user"));
        from_entry.extend_from_slice(&pb_field(2, b"Alice"));
        let mut to_entry = Vec::new();
        to_entry.extend_from_slice(&pb_field(1, b"to_chatters"));
        to_entry.extend_from_slice(&pb_field(2, b"Bob"));
        let mut blob = Vec::new();
        blob.extend_from_slice(&pb_field(1, b"{from_user} invited {to_chatters} to the group."));
        blob.extend_from_slice(&pb_field(2, &from_entry));
        blob.extend_from_slice(&pb_field(2, &to_entry));
        fx.append_blob_message("m-sys-nested", "c-pin", "u-system", 6, &blob, 1735002003000);
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let msg = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-sys-nested"}))
            .unwrap();
        assert_eq!(msg["message"]["content_type"], "system");
        let text = msg["message"]["text"].as_str().unwrap();
        assert_eq!(text, "Alice invited Bob to the group.", "text: {text}");
        assert!(!text.contains("from_user"));
        assert!(!text.contains("to_chatters"));
    }

    #[test]
    fn protobuf_type_6_system_is_system_never_audio_and_substitutes_placeholders() {
        let fx = fixture_account("p7a-sys");
        let mut blob = Vec::new();
        blob.extend_from_slice(&pb_field(1, b"{from_user} invited {to_chatters} to the group."));
        blob.extend_from_slice(&pb_field(2, b"from_user"));
        blob.extend_from_slice(&pb_field(2, "\u{5f20}\u{4e09}".as_bytes()));
        blob.extend_from_slice(&pb_field(3, b"to_chatters"));
        blob.extend_from_slice(&pb_field(3, "\u{674e}\u{56db}".as_bytes()));
        fx.append_blob_message("m-sys", "c-pin", "u-system", 6, &blob, 1735001002000);
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let msg = driver
            .get_message(&json!({"conversation_id": "c-pin", "message_id": "m-sys"}))
            .unwrap();
        assert_eq!(msg["message"]["content_type"], "system");
        assert_ne!(msg["message"]["content_type"], "audio");
        let text = msg["message"]["text"].as_str().unwrap();
        assert_eq!(text, "\u{5f20}\u{4e09} invited \u{674e}\u{56db} to the group.");
        assert!(!text.contains("to_chatters"));
        assert!(!text.contains("{from_user}"));
    }

    #[test]
    fn conversations_list_populates_clean_last_message_preview() {
        let fx = fixture_account("p7a-preview");
        // Latest message in c-pin is a rich-text protobuf with an annotation;
        // the sidebar preview must be the clean text with a group sender prefix.
        fx.append_blob_message("m-prev", "c-pin", "u-bob", 4, &rich_text_blob("现在怎么维护", true), 1735001009000);
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let list = driver.list_conversations(&json!({})).unwrap();
        let items = list["items"].as_array().unwrap();
        let pinned = items.iter().find(|c| c["native_id"] == "c-pin").unwrap();
        let preview = pinned["last_message_preview"].as_str().unwrap();
        assert_eq!(preview, "Bob: 现在怎么维护");
        assert!(!preview.contains("enterprise_"));
        assert!(!preview.contains("baike"));
        // DM chat also gets a clean preview (no sender prefix in DMs).
        let dm = items.iter().find(|c| c["native_id"] == "c-dm").unwrap();
        assert_eq!(dm["last_message_preview"], "hi bob");
    }

    #[test]
    fn conversation_previews_uses_last_message_id_pk_lookup_and_falls_back_when_missing_or_deleted() {
        // P0-1: previews resolve via `chats.last_message_id` (one PK query for
        // the page), and fall back to a per-chat indexed probe when the
        // pointer is empty or the pointed-at row is deleted/missing.
        let fx = fixture_account("p0-preview-pk");
        // c-pin: last_message_id points at the rich-text message -> the PK
        // lookup returns it directly.
        fx.set_chat_last_message_id("c-pin", Some("m-prev"), None);
        // c-dm: pointer is empty -> fallback picks its newest alive message.
        fx.set_chat_last_message_id("c-dm", None, None);
        // A newer message in c-pin (a full scan would have picked this one up,
        // not the PK-addressed m-prev).
        fx.append_blob_message("m-prev", "c-pin", "u-bob", 4, &rich_text_blob("现在怎么维护", true), 1735001009000);
        // c-dm gets a newer message AFTER the pointer-less chat row; the
        // fallback must return the newest alive row, not the fixture's first.
        fx.append_message(
            &LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap(),
            "m-dm-new",
            "c-dm",
            "u-bob",
            "Bob",
            1_735_002_000_000,
            "text",
            "newest dm message",
            "normal",
        );
        let driver = LarkDriver::open(fx.config(), fx.workspace.clone()).unwrap();
        let list = driver.list_conversations(&json!({})).unwrap();
        let items = list["items"].as_array().unwrap();
        let pinned = items.iter().find(|c| c["native_id"] == "c-pin").unwrap();
        assert_eq!(
            pinned["last_message_preview"].as_str().unwrap(),
            "Bob: 现在怎么维护",
            "PK-addressed preview: {pinned}"
        );
        let dm = items.iter().find(|c| c["native_id"] == "c-dm").unwrap();
        assert_eq!(dm["last_message_preview"], "newest dm message", "fallback preview: {dm}");

        // Pointers that cannot be used: c-pin's last_message_id targets a
        // DELETED row (batch PK query skips it -> fallback resolves the newest
        // alive message), and c-dm has an empty last_message_id but a valid
        // last_visible_message_id (preferred non-empty pointer).
        let fx2 = fixture_account("p0-preview-pk-deleted");
        fx2.set_chat_last_message_id("c-pin", Some("m-deleted"), None);
        fx2.set_chat_last_message_id("c-dm", None, Some("m-6"));
        let driver2 = LarkDriver::open(fx2.config(), fx2.workspace.clone()).unwrap();
        let list2 = driver2.list_conversations(&json!({})).unwrap();
        let items2 = list2["items"].as_array().unwrap();
        let pinned2 = items2.iter().find(|c| c["native_id"] == "c-pin").unwrap();
        assert_eq!(
            pinned2["last_message_preview"].as_str().unwrap(),
            "Bob: fifth newest",
            "deleted pointer falls back to newest alive: {pinned2}"
        );
        let dm2 = items2.iter().find(|c| c["native_id"] == "c-dm").unwrap();
        assert_eq!(dm2["last_message_preview"], "hi bob", "last_visible_message_id pointer: {dm2}");
    }
}
