//! Emoji key → readable label mapping, ported from the legacy
//! `im_shadow_lark/emoji.py` (`Catalog.label`).
//!
//! The messenger names an emoji by a key (e.g. `SMILE`) and the desktop client
//! also renders it as `[name]`. Old messages use legacy keys like
//! `Lark_Emoji_Smirk_0`, and typed text may use an old Chinese name.
//! The alias tables live in `web/assets/emoji_aliases.json`; they are
//! embedded at compile time so the read driver stays a single self-contained
//! binary and no runtime file path is needed.
//!
//! Without a live emoji catalog (the read driver does not call the messenger's
//! `emojis` RPC), the label for a known alias and key is the canonical key
//! itself; unknown keys pass through unchanged (up to 64 chars, matching
//! `EMOJI_KEY`).

use std::collections::HashMap;
use std::sync::OnceLock;

const ALIASES_JSON: &str = include_str!("../../../web/assets/emoji_aliases.json");

/// Max key length accepted when labelling an emoji (Python `key[:64]`).
pub const EMOJI_KEY_MAX: usize = 64;

#[derive(Debug, Default)]
struct Aliases {
    legacy_keys: HashMap<String, String>,
    legacy_names: HashMap<String, String>,
}

fn aliases() -> &'static Aliases {
    static ALIASES: OnceLock<Aliases> = OnceLock::new();
    ALIASES.get_or_init(|| {
        let mut out = Aliases::default();
        let Ok(value) = serde_json::from_str::<serde_json::Value>(ALIASES_JSON) else {
            return out;
        };
        if let Some(map) = value.get("legacy_keys").and_then(|v| v.as_object()) {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    out.legacy_keys.insert(k.clone(), s.to_string());
                }
            }
        }
        if let Some(map) = value.get("legacy_names").and_then(|v| v.as_object()) {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    out.legacy_names.insert(k.clone(), s.to_string());
                }
            }
        }
        out
    })
}

/// Is this a syntactically valid emoji key (Python `[\w.+-]{1,64}`)?
///
/// Mirrors Python's Unicode `\w` closely enough for the keys seen in the wire
/// payload: ASCII alphanumerics, underscore, dot, plus, minus and any
/// non-ASCII alphanumeric character.
#[allow(dead_code)]
pub fn is_emoji_key(value: &str) -> bool {
    if value.is_empty() || value.chars().count() > EMOJI_KEY_MAX {
        return false;
    }
    value
        .chars()
        .all(|c| c.is_alphanumeric() || c == '_' || c == '.' || c == '+' || c == '-')
}

/// Resolve a key, an old key, or an old name to the canonical key.
///
/// With no live catalog loaded this applies the alias tables: a legacy key or
/// legacy name resolves to the canonical key; anything else is returned as-is.
pub fn resolve_key(value: &str) -> String {
    let a = aliases();
    if let Some(canonical) = a.legacy_keys.get(value) {
        return canonical.clone();
    }
    if let Some(canonical) = a.legacy_names.get(value) {
        return canonical.clone();
    }
    value.to_string()
}

/// Human-readable label for an emoji key (`Catalog.label`).
///
/// Unknown keys are returned verbatim; empty input yields the empty string.
pub fn label(value: &str) -> String {
    resolve_key(value)
}

/// Label truncated to the historical 64-char key prefix (`key[:64]`).
pub fn label_prefix(value: &str) -> String {
    let truncated: String = value.chars().take(EMOJI_KEY_MAX).collect();
    label(&truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_key_resolves_to_canonical_key() {
        assert_eq!(label("Lark_Emoji_Smirk_0"), "SMIRK");
        assert_eq!(resolve_key("Lark_Emoji_Blush_0"), "XBLUSH");
        assert_eq!(resolve_key("Awesomen"), "AWESOMEN");
    }

    #[test]
    fn legacy_name_resolves_to_canonical_key() {
        // Old Chinese names come from the `legacy_names` table.
        assert_eq!(label("+1"), "JIAYI");
        assert_eq!(resolve_key("666"), "AWESOME");
    }

    #[test]
    fn unknown_keys_pass_through_unchanged() {
        assert_eq!(label("CustomEmoji"), "CustomEmoji");
        assert_eq!(label("smile"), "smile");
        assert_eq!(label(""), "");
    }

    #[test]
    fn emoji_key_validation_matches_python_regex() {
        assert!(is_emoji_key("SMILE"));
        assert!(is_emoji_key("a.b+c-d_e"));
        assert!(is_emoji_key("表情"));
        assert!(!is_emoji_key(""));
        assert!(!is_emoji_key("has space"));
        assert!(!is_emoji_key(&"a".repeat(65)));
    }

    #[test]
    fn label_prefix_truncates_to_64_chars() {
        let long = format!("{}X", "a".repeat(64));
        assert_eq!(label_prefix(&long), "a".repeat(64));
    }
}
