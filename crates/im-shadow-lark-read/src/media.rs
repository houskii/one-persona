//! Local image / sticker resolution for `read.media.fetch`, ported from the
//! legacy `im_shadow_lark/local_media.py`.
//!
//! Only the active watcher's account (`<account_dir>/resources/{images,stickers}`,
//! or an explicit test override) is ever read, symlinks are rejected for both
//! the directory and the target file, keys are validated against
//! `^[A-Za-z0-9_-]{5,180}$`, every image is capped at 10 MiB and its real type
//! is detected from magic bytes (png/jpeg/gif/webp only).
//!
//! Emoji sprite cropping reuses macOS `/usr/bin/sips` exactly like the legacy
//! `LocalMedia.emoji_image`; when the app sprite assets are missing or `sips`
//! is unavailable it fails with a clean JSON-RPC error.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Largest image returned by `read.media.fetch` (bytes).
pub const IMAGE_LIMIT: usize = 10 * 1024 * 1024;
/// Largest cropped emoji PNG (bytes) — Python `read_image(path, 262144)`.
pub const EMOJI_LIMIT: usize = 262_144;

/// Variants tried in order after the bare key (legacy `LocalMedia.image`).
const VARIANTS: &[&str] = &["", "_MIDDLE_WEBP", "_MIDDLE", "_THUMB_WEBP", "_THUMB"];
/// Extensions tried for each variant.
const EXTENSIONS: &[&str] = &[".jpg", ".png", ".webp", ".gif", ".jpeg", ""];

/// Key-format for cached image/sticker filenames (`^[A-Za-z0-9_-]{5,180}$`).
pub fn is_media_key(key: &str) -> bool {
    let len = key.len();
    (5..=180).contains(&len)
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Detected image MIME type from magic bytes, matching the legacy `image_type`.
pub fn image_mime(data: &[u8]) -> Option<&'static str> {
    if data.len() >= 8 && data[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some("image/png");
    }
    if data.len() >= 6 && (data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if data.len() >= 3 && data[..3] == [0xFF, 0xD8, 0xFF] {
        return Some("image/jpeg");
    }
    None
}

/// A resolved media payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMedia {
    pub mime_type: String,
    pub data: Vec<u8>,
}

impl ResolvedMedia {
    pub fn size_bytes(&self) -> usize {
        self.data.len()
    }

    pub fn data_base64(&self) -> String {
        base64_encode(&self.data)
    }
}

/// Standard (RFC 4648) base64 encoding with padding, no extra dependency.
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    let mut i = 0usize;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | input[i + 2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push(TABLE[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
    out
}

/// Errors surfaced as JSON-RPC errors by the `read.media.fetch` handler.
#[derive(Debug, thiserror::Error)]
#[allow(dead_code)]
pub enum MediaError {
    #[error("invalid media key")]
    InvalidKey,
    #[error("media path rejected")]
    PathRejected,
    #[error("media exceeds size limit")]
    TooLarge,
    #[error("not a supported image type")]
    UnsupportedImage,
    #[error("image unavailable")]
    Unavailable,
    #[error("image not cached locally")]
    NotCached,
    #[error("unknown emoji")]
    UnknownEmoji,
    #[error("emoji image unavailable")]
    EmojiImageUnavailable,
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

/// Read a regular (non-symlink) file, rejecting anything over `limit` and
/// requiring valid image magic bytes. Mirrors `local_media.read_image`.
pub fn read_image(path: &Path, limit: usize) -> Option<Vec<u8>> {
    // Reject symlinks at the leaf without following them.
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    if meta.len() as usize > limit {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut data = Vec::with_capacity(meta.len() as usize);
    // Read at most `limit + 1` bytes so a racing grow cannot bypass the cap.
    file.by_ref().take(limit as u64 + 1).read_to_end(&mut data).ok()?;
    if data.len() > limit || image_mime(&data).is_none() {
        return None;
    }
    Some(data)
}

/// The resource roots for an account (or a test override).
#[derive(Debug, Clone)]
pub struct MediaRoots {
    pub resources_dir: PathBuf,
}

impl MediaRoots {
    pub fn for_account(account_dir: &Path) -> Self {
        Self { resources_dir: account_dir.join("resources") }
    }

    fn images_dir(&self) -> PathBuf {
        self.resources_dir.join("images")
    }

    fn stickers_dir(&self) -> PathBuf {
        self.resources_dir.join("stickers")
    }

    /// Resolve a cached image/sticker by `(key, sticker, thumbnail)`.
    ///
    /// The directory must not be a symlink; the key must match the strict media
    /// key pattern; variants are probed in legacy order and the inline
    /// thumbnail is used as the last-resort fallback.
    pub fn resolve(&self, key: &str, sticker: bool, thumbnail: &[u8], preview_only: bool) -> Result<ResolvedMedia, MediaError> {
        if !is_media_key(key) {
            return Err(MediaError::InvalidKey);
        }
        let directory = if sticker { self.stickers_dir() } else { self.images_dir() };
        // Reject a symlinked resource directory (e.g. `images -> /etc`).
        if let Ok(meta) = fs::symlink_metadata(&directory) {
            if meta.file_type().is_symlink() {
                return Err(MediaError::PathRejected);
            }
        }
        if directory.is_dir() {
            // Legacy: a sticker or a full (non-preview) fetch tries the bare
            // key first, then the size variants; a preview-only image skips the
            // bare key.
            let mut variants: Vec<&str> = Vec::new();
            if sticker || !preview_only {
                variants.push(VARIANTS[0]);
            }
            variants.extend_from_slice(&VARIANTS[1..]);
            for variant in variants {
                for ext in EXTENSIONS {
                    if let Some(data) = read_image(&directory.join(format!("{key}{variant}{ext}")), IMAGE_LIMIT) {
                        let mime = image_mime(&data).expect("read_image guarantees a magic type");
                        return Ok(ResolvedMedia { mime_type: mime.to_string(), data });
                    }
                }
            }
        }
        if thumbnail.len() <= IMAGE_LIMIT {
            if let Some(mime) = image_mime(thumbnail) {
                return Ok(ResolvedMedia { mime_type: mime.to_string(), data: thumbnail.to_vec() });
            }
        }
        Err(MediaError::NotCached)
    }
}

// ---------------------------------------------------------------------------
// Emoji sprite crop (best-effort, macOS `sips`)
// ---------------------------------------------------------------------------

/// Legacy `STEMS`: reaction identifiers that differ from the sprite filenames.
#[allow(dead_code)]
const EMOJI_STEMS: &[(&str, &str)] = &[
    ("2021", "twentytwentyone"),
    ("2022", "twentytwentytwo"),
    ("AINailedIt", "ainaileditzh"),
    ("UPPERLEFT", "click"),
    ("ERROR", "errr"),
    ("APPLAUSE", "applaud"),
    ("XBLUSH", "blush"),
    ("JIAYI", "plusone"),
    ("BLUSH", "grin"),
    ("18X", "eighteen"),
    ("GeneralVacation", "onleavestatus"),
    ("OBSESSED", "hearts"),
    ("HAUGHTY", "irritated"),
    ("MUSCLE", "fighton"),
    ("Responsible", "bereliableandtakeownership"),
    ("Ambitious", "bepatientandthinklongterm"),
];

/// Normalize an emoji key for sprite matching (Python `re.sub("[^a-z0-9]", "", value.lower())`).
#[allow(dead_code)]
fn normalize_sprite_name(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect()
}

/// Strip the `emoji_` prefix and a trailing `_v<N>.png` / `.png` suffix.
#[allow(dead_code)]
fn sprite_file_stem(name: &str) -> String {
    let trimmed = name.strip_prefix("emoji_").unwrap_or(name);
    // Remove trailing `.png` or `_v<digits>.png`.
    let mut stem = trimmed;
    if let Some(rest) = stem.strip_suffix(".png") {
        stem = rest;
        // Strip `_v123` version suffix if present.
        if let Some(pos) = stem.rfind("_v") {
            let suffix = &stem[pos + 2..];
            if !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()) {
                stem = &stem[..pos];
            }
        }
    }
    stem.to_string()
}

/// Emoji sprite metadata: coordinates keyed by sprite image name, plus the
/// sprite PNG source.
#[derive(Debug, Clone)]
pub struct EmojiSprite {
    /// Key → (y, x, height, width) crop rect.
    pub coords: serde_json::Value,
    #[allow(dead_code)]
    pub sprite_info: EmojiSpriteInfo,
    pub sprite_png: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct EmojiSpriteInfo {
    /// `emojiKeyToI18n.json` raw JSON.
    #[allow(dead_code)]
    pub i18n: Option<serde_json::Value>,
}

/// Default app sprite assets directory (`/Applications/<App>.app/.../emoji`).
pub fn default_emoji_assets_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    let app_assets = PathBuf::from(&home)
        .join("Library")
        .join("Application Support")
        .join("LarkShell")
        .join("sdk_storage");
    // The real desktop app installs sprite assets under the app bundle; we
    // only probe the two well-known bundle locations, never a user path.
    let candidates = [
        PathBuf::from("/Applications/Lark.app/Contents/Frameworks/Lark Framework.framework/Versions/Current/Resources/assets/emoji"),
        PathBuf::from("/Applications/Lark.app/Contents/Resources/assets/emoji"),
    ];
    let _ = app_assets;
    candidates.into_iter().find(|p| p.is_dir())
}

/// Load the sprite metadata from the app assets dir.
pub fn load_emoji_sprite(assets_dir: &Path) -> Option<EmojiSprite> {
    let sprite_png = assets_dir.join("sprite-min.png");
    if !sprite_png.is_file() {
        return None;
    }
    let meta_text = fs::read_to_string(assets_dir.join("sprite-meta.json")).ok()?;
    let meta: serde_json::Value = serde_json::from_str(&meta_text).ok()?;
    let coords = meta.get("coords")?.clone();
    if !coords.is_object() {
        return None;
    }
    let i18n = fs::read_to_string(assets_dir.join("emojiKeyToI18n.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok());
    Some(EmojiSprite { coords, sprite_info: EmojiSpriteInfo { i18n }, sprite_png })
}

/// Crop one emoji from the sprite using macOS `sips` and return the PNG bytes.
///
/// Mirrors `LocalMedia.emoji_image`: requires the key to be a known coord and
/// match `[\w.-]+\.png`, fails cleanly when `sips` is unavailable.
pub fn crop_emoji_image(sprite: &EmojiSprite, key: &str) -> Result<ResolvedMedia, MediaError> {
    if !key.ends_with(".png")
        || key.len() > 120
        || !key
            .chars()
            .all(|c| c.is_alphanumeric() || c == '.' || c == '-' || c == '_')
    {
        return Err(MediaError::UnknownEmoji);
    }
    let Some(rect) = sprite.coords.get(key) else {
        return Err(MediaError::UnknownEmoji);
    };
    let coord = |name: &str| -> Option<i64> { rect.get(name).and_then(|v| v.as_i64()) };
    let (y, x, height, width) = match (coord("y"), coord("x"), coord("height"), coord("width")) {
        (Some(y), Some(x), Some(height), Some(width)) => (y, x, height, width),
        _ => return Err(MediaError::EmojiImageUnavailable),
    };
    let sips = Path::new("/usr/bin/sips");
    if !sips.is_file() {
        return Err(MediaError::EmojiImageUnavailable);
    }
    let tmp_dir = std::env::temp_dir().join(format!(
        "lark-emoji-{}-{}",
        std::process::id(),
        unique_suffix()
    ));
    fs::create_dir_all(&tmp_dir).map_err(MediaError::Io)?;
    let out_path = tmp_dir.join("emoji.png");
    let status = Command::new(sips)
        .arg("--cropOffset")
        .arg(y.to_string())
        .arg(x.to_string())
        .arg("-c")
        .arg(height.to_string())
        .arg(width.to_string())
        .arg(&sprite.sprite_png)
        .arg("--out")
        .arg(&out_path)
        .output()
        .map_err(|_| MediaError::EmojiImageUnavailable)?;
    let data = if status.status.success() {
        read_image(&out_path, EMOJI_LIMIT)
    } else {
        None
    };
    let _ = fs::remove_dir_all(&tmp_dir);
    match data {
        Some(data) => {
            let mime = image_mime(&data).unwrap_or("image/png");
            Ok(ResolvedMedia { mime_type: mime.to_string(), data })
        }
        None => Err(MediaError::EmojiImageUnavailable),
    }
}

fn unique_suffix() -> u128 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// `media_urn` parsing
// ---------------------------------------------------------------------------

/// Parsed target of a `media_urn` passed to `read.media.fetch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaTarget {
    /// `op://lark/media/images/<key>` — cached image.
    Images(String),
    /// `op://lark/media/stickers/<key>` — cached sticker.
    Stickers(String),
    /// `op://lark/media/emoji/<key>` — emoji sprite crop.
    Emoji(String),
}

/// Parse `op://<source>/media/{images|stickers|emoji}/<key>` (or a bare
/// `images/<key>` / `stickers/<key>` / `emoji/<key>` form).
///
/// Returns `None` when the reference does not target a supported media kind
/// or contains any traversal / unexpected segment.
pub fn parse_media_urn(media_urn: &str) -> Option<MediaTarget> {
    let trimmed = media_urn.trim();
    if trimmed.is_empty() {
        return None;
    }
    let rest = if let Some(stripped) = trimmed.strip_prefix("op://") {
        // op://<source>/media/<kind>/<key>
        let mut parts = stripped.splitn(3, '/');
        let _source = parts.next()?;
        let entity = parts.next()?;
        if entity != "media" {
            return None;
        }
        parts.next()?
    } else {
        trimmed
    };
    let (kind, key) = rest.split_once('/')?;
    if key.is_empty() || key.contains('/') || key.contains('\\') || key.contains("..") {
        return None;
    }
    match kind {
        "images" => Some(MediaTarget::Images(key.to_string())),
        "stickers" => Some(MediaTarget::Stickers(key.to_string())),
        "emoji" => Some(MediaTarget::Emoji(key.to_string())),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_key_validation_rejects_traversal_and_short_keys() {
        assert!(is_media_key("abcde"));
        assert!(is_media_key("AbC_12-xyz"));
        assert!(!is_media_key("abcd"), "too short");
        assert!(!is_media_key("../etc/passwd"));
        assert!(!is_media_key("a/b"));
        assert!(!is_media_key("has space"));
        assert!(!is_media_key(&"a".repeat(181)));
        assert!(is_media_key(&"a".repeat(180)));
    }

    #[test]
    fn parse_media_urn_accepts_only_supported_kinds() {
        assert_eq!(
            parse_media_urn("op://lark/media/images/AbCdEf123"),
            Some(MediaTarget::Images("AbCdEf123".into()))
        );
        assert_eq!(
            parse_media_urn("op://lark/media/stickers/AbCdEf123"),
            Some(MediaTarget::Stickers("AbCdEf123".into()))
        );
        assert_eq!(
            parse_media_urn("op://lark/media/emoji/emoji_smile.png"),
            Some(MediaTarget::Emoji("emoji_smile.png".into()))
        );
        assert_eq!(parse_media_urn("../images/x"), None);
        assert_eq!(parse_media_urn("op://lark/conversation/x"), None);
        assert_eq!(parse_media_urn("op://lark/media/images/../x"), None);
        assert_eq!(parse_media_urn(""), None);
    }

    #[test]
    fn base64_encoder_matches_rfc4648() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"\x89PNG\r\n\x1a\n"), "iVBORw0KGgo=");
    }

    #[test]
    fn image_mime_detects_magic_bytes() {
        assert_eq!(image_mime(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(image_mime(b"GIF89a...."), Some("image/gif"));
        assert_eq!(image_mime(b"GIF87a...."), Some("image/gif"));
        assert_eq!(image_mime(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(image_mime(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(image_mime(b"<svg xmlns"), None);
        assert_eq!(image_mime(b""), None);
    }
}
