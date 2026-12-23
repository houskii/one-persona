//! Loader for the SQLCipher key file (`keys.json`).
//!
//! Accepts all three shapes observed in the wild (and in `im-shadow`):
//! - flat:   `{"messages.db": "<hex>", "im.db": "<hex>"}`
//! - nested `keys`: `{"keys": {"messages.db": "<hex>", "im.db": {"key_hex": "<hex>", "salt_hex": "<hex>", ...}}}`
//! - nested `found` (real WeChat 4 format):
//!   `{"found": {"db_storage/session/session.db": {"key_hex": "<hex>", "salt_hex": "<hex>", "mode": "raw", "rounds": 64000}}}`
//!
//! Values are EITHER a 64-hex key string OR an object containing `"key_hex"`
//! (plus an optional 32-hex `"salt_hex"`). Keys are 32-byte AES-256 keys.
//! Lookups work by full relative path (e.g. `db_storage/session/session.db`)
//! and by basename (`session.db`), so absolute paths in the file are tolerated.
//! An optional per-database 16-byte salt (`salt_hex`) is exposed via
//! [`KeyStore::get_salt`] (used for page-1 account verification).

use std::collections::HashMap;
use std::path::Path;

use crate::crypto::{KEY_SIZE, SALT_SIZE};

#[derive(Debug, thiserror::Error)]
pub enum KeyError {
    #[error("key file I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("key file is not valid JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("key for {0:?} is not valid hex")]
    InvalidHex(String),
    #[error("key for {0:?} has wrong length (expected {KEY_SIZE} bytes)")]
    InvalidLength(String),
    #[error("key file has no valid entries")]
    Empty,
}

#[derive(Debug, Clone, Copy)]
struct KeyEntry {
    key: [u8; KEY_SIZE],
    salt: Option<[u8; SALT_SIZE]>,
}

/// Loaded SQLCipher keys, indexed by full relative path AND basename.
#[derive(Debug, Clone, Default)]
pub struct KeyStore {
    /// canonical (full, as written in the file, minus leading `./`) path → entry
    entries: HashMap<String, KeyEntry>,
    /// basename → entry (first insertion wins; a bare basename entry takes
    /// precedence over a derived one only when it appears first)
    by_base: HashMap<String, KeyEntry>,
}

fn normalize_name(name: &str) -> String {
    let mut s = name.trim().replace('\\', "/");
    while let Some(rest) = s.strip_prefix("./") {
        s = rest.to_string();
    }
    s
}

fn basename_of(name: &str) -> &str {
    name.rsplit('/').next().unwrap_or(name)
}

impl KeyStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Database names (as written in the key file) that have a key, sorted.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.entries.keys().cloned().collect();
        names.sort();
        names
    }

    fn lookup(&self, db_name: &str) -> Option<&KeyEntry> {
        let norm = normalize_name(db_name);
        if let Some(entry) = self.entries.get(&norm) {
            return Some(entry);
        }
        let base = basename_of(&norm);
        self.by_base.get(base)
    }

    /// Look up the key for a database full relative path or basename
    /// (`db_storage/session/session.db`, `/abs/path/session.db` or
    /// `session.db`).
    pub fn get(&self, db_name: &str) -> Option<&[u8; KEY_SIZE]> {
        self.lookup(db_name).map(|e| &e.key)
    }

    /// Optional 16-byte salt (`salt_hex`) recorded beside a key.
    pub fn get_salt(&self, db_name: &str) -> Option<&[u8; SALT_SIZE]> {
        self.lookup(db_name).and_then(|e| e.salt.as_ref())
    }

    /// Insert under a full or relative name.
    pub fn insert(&mut self, db_name: &str, key: [u8; KEY_SIZE]) {
        self.insert_entry(db_name, key, None);
    }

    /// Insert a key with an optional salt.
    pub fn insert_entry(&mut self, db_name: &str, key: [u8; KEY_SIZE], salt: Option<[u8; SALT_SIZE]>) {
        let norm = normalize_name(db_name);
        let entry = KeyEntry { key, salt };
        let base = basename_of(&norm).to_string();
        let is_bare = norm == base;
        self.entries.insert(norm, entry);
        // Basename precedence: a bare entry always wins over a derived one; a
        // derived entry never overrides an existing bare basename.
        match self.by_base.get(&base) {
            None => {
                self.by_base.insert(base, entry);
            }
            Some(_) if is_bare => {
                self.by_base.insert(base, entry);
            }
            Some(_) => {}
        }
    }

    /// Load a `keys.json` file from disk.
    pub fn load(path: &Path) -> Result<Self, KeyError> {
        let raw = std::fs::read_to_string(path)?;
        Self::parse(&raw)
    }

    /// Parse a `keys.json` document (flat, `{"keys": {...}}` or real WeChat-4
    /// `{"found": {...}}` shape; values are hex strings or objects with
    /// `key_hex` and optional `salt_hex`).
    pub fn parse(text: &str) -> Result<Self, KeyError> {
        let value: serde_json::Value = serde_json::from_str(text)?;
        let obj = value
            .as_object()
            .ok_or_else(|| KeyError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "keys.json must be a JSON object",
            )))?;
        // Nested shapes: prefer `found` (real WeChat 4) then `keys` when they
        // are non-empty objects; otherwise treat the top level as the table.
        let mut table = obj;
        for wrapper in ["found", "keys"] {
            if let Some(serde_json::Value::Object(nested)) = obj.get(wrapper) {
                if !nested.is_empty() {
                    table = nested;
                    break;
                }
            }
        }
        let mut store = KeyStore::new();
        for (name, raw_entry) in table {
            let (hex_str, salt_hex) = match raw_entry {
                serde_json::Value::String(s) => (Some(s.as_str()), None),
                serde_json::Value::Object(entry) => {
                    let key = entry.get("key_hex").and_then(|v| v.as_str());
                    let salt = entry.get("salt_hex").and_then(|v| v.as_str());
                    (key, salt)
                }
                _ => continue, // ignore metadata entries such as version strings
            };
            let Some(hex_str) = hex_str else { continue };
            let Some(bytes) = decode_hex(hex_str) else { continue };
            if bytes.len() != KEY_SIZE {
                continue;
            }
            let mut key = [0u8; KEY_SIZE];
            key.copy_from_slice(&bytes);
            let salt = salt_hex.and_then(|s| {
                let bytes = decode_hex(s)?;
                if bytes.len() != SALT_SIZE {
                    return None;
                }
                let mut salt = [0u8; SALT_SIZE];
                salt.copy_from_slice(&bytes);
                Some(salt)
            });
            store.insert_entry(name, key, salt);
        }
        if store.entries.is_empty() {
            return Err(KeyError::Empty);
        }
        Ok(store)
    }
}

fn decode_hex(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim().trim_start_matches("0x").trim_start_matches("0X");
    hex::decode(trimmed).ok()
}

/// Parse a single hex key.
pub fn parse_key_hex(raw: &str) -> Result<[u8; KEY_SIZE], KeyError> {
    let bytes = decode_hex(raw).ok_or_else(|| KeyError::InvalidHex("?".into()))?;
    if bytes.len() != KEY_SIZE {
        return Err(KeyError::InvalidLength("?".into()));
    }
    let mut key = [0u8; KEY_SIZE];
    key.copy_from_slice(&bytes);
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEX1: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const HEX2: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    const SALT1: &str = "000102030405060708090a0b0c0d0e0f";

    fn key_of(hex: &str) -> Vec<u8> {
        hex::decode(hex).unwrap()
    }

    #[test]
    fn parse_flat_shape() {
        let text = format!(r#"{{ "messages.db": "{HEX1}", "im.db": "0x{HEX2}" }}"#);
        let store = KeyStore::parse(&text).unwrap();
        assert_eq!(store.len(), 2);
        assert_eq!(store.get("messages.db").unwrap().to_vec(), key_of(HEX1));
        assert_eq!(store.get("/some/abs/im.db").unwrap().to_vec(), key_of(HEX2));
        assert!(store.get("other.db").is_none());
        assert!(store.get_salt("messages.db").is_none());
    }

    #[test]
    fn parse_nested_keys_shape_strings_and_objects() {
        let text = format!(
            r#"{{ "version": 1, "keys": {{
                "messages.db": "{HEX1}",
                "im.db": {{ "key_hex": "{HEX2}", "verified": ["a"], "pid": 123, "alg": 1 }},
                "contact.db": {{ "key_hex": "0x{HEX2}", "salt_hex": "{SALT1}" }}
            }} }}"#
        );
        let store = KeyStore::parse(&text).unwrap();
        assert_eq!(store.len(), 3);
        assert_eq!(store.get("messages.db").unwrap().to_vec(), key_of(HEX1));
        assert_eq!(store.get("im.db").unwrap().to_vec(), key_of(HEX2));
        assert_eq!(store.get("contact.db").unwrap().to_vec(), key_of(HEX2));
        assert_eq!(store.get_salt("contact.db").unwrap().to_vec(), hex::decode(SALT1).unwrap());
        assert!(store.get_salt("im.db").is_none());
    }

    #[test]
    fn parse_found_shape_lookup_by_path_and_basename_with_salt() {
        // Real WeChat 4 keys.json: nested `found` keyed by relative path with
        // key_hex/salt_hex/mode/rounds objects.
        let text = format!(
            r#"{{ "found": {{
                "db_storage/session/session.db": {{ "key_hex": "{HEX1}", "salt_hex": "{SALT1}", "mode": "raw", "rounds": 64000 }},
                "db_storage/message/message_0.db": {{ "key_hex": "{HEX2}" }},
                "db_storage/contact/contact.db": "{HEX1}"
            }} }}"#
        );
        let store = KeyStore::parse(&text).unwrap();
        assert_eq!(store.len(), 3);
        // By full relative path.
        assert_eq!(
            store.get("db_storage/session/session.db").unwrap().to_vec(),
            key_of(HEX1)
        );
        assert_eq!(
            store.get_salt("db_storage/session/session.db").unwrap().to_vec(),
            hex::decode(SALT1).unwrap()
        );
        // By basename.
        assert_eq!(store.get("session.db").unwrap().to_vec(), key_of(HEX1));
        assert_eq!(store.get_salt("session.db").unwrap().to_vec(), hex::decode(SALT1).unwrap());
        // String value inside `found`.
        assert_eq!(store.get("contact.db").unwrap().to_vec(), key_of(HEX1));
        // Missing entry.
        assert!(store.get("message_9.db").is_none());
        // Names keep the relative paths as written.
        assert!(store.names().contains(&"db_storage/message/message_0.db".to_string()));
    }

    #[test]
    fn empty_or_invalid_yields_error() {
        assert!(matches!(KeyStore::parse("{}"), Err(KeyError::Empty)));
        assert!(KeyStore::parse("not json").is_err());
        assert!(KeyStore::parse(r#"{"a": "zz"}"#).is_err());
    }
}
