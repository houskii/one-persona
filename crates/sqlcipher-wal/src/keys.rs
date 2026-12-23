//! Loader for the SQLCipher key file (`keys.json`).
//!
//! Accepts both shapes observed in the wild:
//! - flat:   `{"messages.db": "<hex>", "im.db": "<hex>"}`
//! - nested: `{"keys": {"messages.db": "<hex>"}}`
//!
//! Keys are 32-byte AES-256 keys encoded as hex (optional `0x` prefix).
//! Lookups are by database file name (basename), so absolute paths in the
//! file are tolerated too.

use std::collections::HashMap;
use std::path::Path;

use crate::crypto::KEY_SIZE;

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

/// Loaded SQLCipher keys, indexed by database file name.
#[derive(Debug, Clone, Default)]
pub struct KeyStore {
    keys: HashMap<String, [u8; KEY_SIZE]>,
    raw_names: HashMap<String, String>,
}

impl KeyStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }

    pub fn len(&self) -> usize {
        self.keys.len()
    }

    /// Database file names that have a key, in sorted order.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.keys.keys().cloned().collect();
        names.sort();
        names
    }

    /// Look up the key for a database file name (or path; basename is used).
    pub fn get(&self, db_name: &str) -> Option<&[u8; KEY_SIZE]> {
        let base = Path::new(db_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(db_name);
        self.keys.get(base)
    }

    pub fn insert(&mut self, db_name: &str, key: [u8; KEY_SIZE]) {
        let base = Path::new(db_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(db_name)
            .to_string();
        self.keys.insert(base.clone(), key);
        self.raw_names.insert(base, db_name.to_string());
    }

    /// Load a `keys.json` file from disk.
    pub fn load(path: &Path) -> Result<Self, KeyError> {
        let raw = std::fs::read_to_string(path)?;
        Self::parse(&raw)
    }

    /// Parse a `keys.json` document (flat or `{"keys": {...}}` nested shape).
    pub fn parse(text: &str) -> Result<Self, KeyError> {
        let value: serde_json::Value = serde_json::from_str(text)?;
        let obj = value
            .as_object()
            .ok_or_else(|| KeyError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "keys.json must be a JSON object",
            )))?;
        // Nested shape: prefer `keys` when it is an object.
        let table = match obj.get("keys") {
            Some(serde_json::Value::Object(nested)) if !nested.is_empty() => nested,
            _ => obj,
        };
        let mut store = KeyStore::new();
        for (name, raw_key) in table {
            let Some(hex_str) = raw_key.as_str() else {
                continue; // ignore metadata entries such as version strings
            };
            let Some(bytes) = decode_key_hex(hex_str) else {
                continue;
            };
            if bytes.len() != KEY_SIZE {
                continue;
            }
            let mut key = [0u8; KEY_SIZE];
            key.copy_from_slice(&bytes);
            store.insert(name, key);
        }
        if store.keys.is_empty() {
            return Err(KeyError::Empty);
        }
        Ok(store)
    }
}

fn decode_key_hex(raw: &str) -> Option<Vec<u8>> {
    let trimmed = raw.trim().trim_start_matches("0x").trim_start_matches("0X");
    hex::decode(trimmed).ok()
}

/// Parse a single hex key.
pub fn parse_key_hex(raw: &str) -> Result<[u8; KEY_SIZE], KeyError> {
    let bytes = decode_key_hex(raw).ok_or_else(|| KeyError::InvalidHex("?".into()))?;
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

    #[test]
    fn parse_flat_shape() {
        let text = format!(r#"{{ "messages.db": "{HEX1}", "im.db": "0x{HEX2}" }}"#);
        let store = KeyStore::parse(&text).unwrap();
        assert_eq!(store.len(), 2);
        assert_eq!(store.get("messages.db").unwrap().to_vec(), hex::decode(HEX1).unwrap());
        assert_eq!(store.get("/some/abs/im.db").unwrap().to_vec(), hex::decode(HEX2).unwrap());
        assert!(store.get("other.db").is_none());
    }

    #[test]
    fn parse_nested_shape_and_skip_metadata() {
        let text = format!(r#"{{ "version": 1, "keys": {{ "messages.db": "{HEX1}" }} }}"#);
        let store = KeyStore::parse(&text).unwrap();
        assert_eq!(store.len(), 1);
        assert_eq!(store.names(), vec!["messages.db".to_string()]);
        assert!(store.get("messages.db").is_some());
    }

    #[test]
    fn empty_or_invalid_yields_error() {
        assert!(matches!(KeyStore::parse("{}"), Err(KeyError::Empty)));
        assert!(KeyStore::parse("not json").is_err());
        assert!(KeyStore::parse(r#"{"a": "zz"}"#).is_err());
    }
}
