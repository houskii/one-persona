//! `op://<source_id>/<entity>/<native_id>` URN parsing and validation.
//!
//! Rules mirror `packages/protocol/src/urn.ts` exactly:
//! - `source_id`: `[a-z0-9][a-z0-9._-]{0,63}`
//! - `entity`: `[a-z][a-z0-9_]{0,31}`
//! - `native_id`: one or more chars excluding whitespace, `/`, `%`, `?`, `#`.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

pub const URN_SCHEME: &str = "op";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum UrnError {
    #[error("malformed URN: {0:?}")]
    Malformed(String),
    #[error("invalid source_id: {0:?}")]
    InvalidSourceId(String),
    #[error("invalid entity: {0:?}")]
    InvalidEntity(String),
    #[error("invalid native_id: {0:?}")]
    InvalidNativeId(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UrnParts {
    pub source_id: String,
    pub entity: String,
    pub native_id: String,
}

fn is_source_start(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit()
}

fn is_source_rest(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
}

fn is_entity_start(c: char) -> bool {
    c.is_ascii_lowercase()
}

fn is_entity_rest(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'
}

fn valid_source_id(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) if is_source_start(first) => {
            chars.clone().count() < 64 && chars.all(is_source_rest)
        }
        _ => false,
    }
}

fn valid_entity(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(first) if is_entity_start(first) => {
            chars.clone().count() < 32 && chars.all(is_entity_rest)
        }
        _ => false,
    }
}

fn valid_native_id(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| !c.is_whitespace() && !matches!(c, '/' | '%' | '?' | '#'))
}

/// Returns true when `value` is a well-formed `op://` URN.
pub fn is_valid_urn(value: &str) -> bool {
    parse_urn(value).is_ok()
}

/// Parse a URN into its three segments, rejecting malformed input.
pub fn parse_urn(urn: &str) -> Result<UrnParts, UrnError> {
    let rest = urn
        .strip_prefix("op://")
        .ok_or_else(|| UrnError::Malformed(urn.to_string()))?;
    let mut segments = rest.split('/');
    let source_id = segments.next().unwrap_or("");
    let entity = segments.next().unwrap_or("");
    let native_id = segments.next().unwrap_or("");
    if segments.next().is_some() {
        return Err(UrnError::Malformed(urn.to_string()));
    }
    if !valid_source_id(source_id) {
        return Err(UrnError::InvalidSourceId(source_id.to_string()));
    }
    if !valid_entity(entity) {
        return Err(UrnError::InvalidEntity(entity.to_string()));
    }
    if !valid_native_id(native_id) {
        return Err(UrnError::InvalidNativeId(native_id.to_string()));
    }
    Ok(UrnParts {
        source_id: source_id.to_string(),
        entity: entity.to_string(),
        native_id: native_id.to_string(),
    })
}

/// Build a URN from its parts, rejecting invalid segments.
pub fn make_urn(source_id: &str, entity: &str, native_id: &str) -> Result<String, UrnError> {
    if !valid_source_id(source_id) {
        return Err(UrnError::InvalidSourceId(source_id.to_string()));
    }
    if !valid_entity(entity) {
        return Err(UrnError::InvalidEntity(entity.to_string()));
    }
    if !valid_native_id(native_id) {
        return Err(UrnError::InvalidNativeId(native_id.to_string()));
    }
    Ok(format!("{URN_SCHEME}://{source_id}/{entity}/{native_id}"))
}

/// A validated URN newtype. Serializes as a plain string; deserializes by
/// validating, so malformed URNs can never exist in protocol types.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Urn(String);

impl Urn {
    pub fn new(value: impl Into<String>) -> Result<Self, UrnError> {
        let value = value.into();
        parse_urn(&value)?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn parts(&self) -> UrnParts {
        parse_urn(&self.0).expect("validated URN")
    }

    pub fn source_id(&self) -> String {
        self.parts().source_id
    }

    pub fn entity(&self) -> String {
        self.parts().entity
    }

    pub fn native_id(&self) -> String {
        self.parts().native_id
    }
}

impl fmt::Display for Urn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl Serialize for Urn {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Urn {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Urn::new(raw).map_err(serde::de::Error::custom)
    }
}

impl TryFrom<String> for Urn {
    type Error = UrnError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Urn::new(value)
    }
}

impl TryFrom<&str> for Urn {
    type Error = UrnError;
    fn try_from(value: &str) -> Result<Self, Self::Error> {
        Urn::new(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_well_formed_urns() {
        for urn in [
            "op://demo-im/conversation/7129415562094166017",
            "op://wechat/message/10293847",
            "op://memory-local/item/mem_8f2a1c",
        ] {
            let parts = parse_urn(urn).unwrap_or_else(|e| panic!("{urn}: {e}"));
            assert!(is_valid_urn(urn));
            assert_eq!(make_urn(&parts.source_id, &parts.entity, &parts.native_id).unwrap(), urn);
        }
    }

    #[test]
    fn rejects_malformed_urns() {
        for urn in [
            "http://demo-im/message/12345",
            "op://github/issue",
            "op://demo-im/message/1/extra",
            "op:///message/1",
            "op://demo-im/message/123 45",
        ] {
            assert!(parse_urn(urn).is_err(), "should reject {urn}");
            assert!(!is_valid_urn(urn));
        }
    }
}
