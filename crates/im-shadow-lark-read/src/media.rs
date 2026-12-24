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
/// Largest inline image payload (`ResolvedMedia.data`) returned by
/// `read.media.fetch`. Base64 expands `n` bytes to `4 * ceil(n / 3)`, so
/// 2,500,000 bytes → 3,333,336 base64 chars; with the JSON-RPC envelope the
/// whole NDJSON frame stays well under `op-contextd`'s 4 MiB
/// `MAX_PLUGIN_FRAME_BYTES` (4,194,304). Images larger than this must fall
/// back to a smaller variant or fail with `MediaError::TooLarge`.
pub const INLINE_IMAGE_LIMIT: usize = 2_500_000;
/// Largest cropped emoji PNG (bytes) — Python `read_image(path, 262144)`.
pub const EMOJI_LIMIT: usize = 262_144;
/// Wall-clock budget for a single `sips` emoji crop (milliseconds).
pub const SIPS_TIMEOUT_MS: u64 = 5_000;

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
///
/// P0-1: the leaf is opened with `O_NOFOLLOW` on Unix so the `open()` itself
/// cannot be raced into following a symlink; all size/type checks are done on
/// the opened file handle (`File::metadata`), then at most `limit + 1` bytes
/// are read and the magic bytes are verified.
pub fn read_image(path: &Path, limit: usize) -> Option<Vec<u8>> {
    // Reject symlinks at the leaf without following them (also catches the
    // pre-open `symlink_metadata` gate so a symlink never reaches `open`).
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    if meta.len() as usize > limit {
        return None;
    }
    let mut file = open_no_follow(path).ok()?;
    // Validate the opened handle, not the pre-open path: a racing swap between
    // `symlink_metadata` and `open` must not let a symlink or a huge file in.
    let handle_meta = file.metadata().ok()?;
    if !handle_meta.is_file() || handle_meta.len() > limit as u64 {
        return None;
    }
    let mut data = Vec::with_capacity(handle_meta.len() as usize);
    // Read at most `limit + 1` bytes so a racing grow cannot bypass the cap.
    file.by_ref().take(limit as u64 + 1).read_to_end(&mut data).ok()?;
    if data.len() > limit || image_mime(&data).is_none() {
        return None;
    }
    Some(data)
}

/// Open a file without following a symlink at the leaf. On Unix this uses
/// `O_NOFOLLOW` via `OpenOptionsExt::custom_flags`; platforms without it fall
/// back to the plain `fs::File::open` (the `symlink_metadata` gate above still
/// applies).
fn open_no_follow(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(o_nofollow());
    }
    options.open(path)
}

/// `O_NOFOLLOW` for the target platform. Kept as a small const rather than a
/// `libc` dependency so the read driver stays dependency-light.
#[cfg(target_os = "macos")]
const fn o_nofollow() -> i32 {
    0x0100
}
#[cfg(target_os = "linux")]
const fn o_nofollow() -> i32 {
    0x20000
}
#[cfg(target_os = "freebsd")]
const fn o_nofollow() -> i32 {
    0x0100
}
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux", target_os = "freebsd"))))]
const fn o_nofollow() -> i32 {
    0x0100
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

    /// Validate that `resources_dir` and its `images`/`stickers` subdirectory
    /// are real directories (not symlinks) and that the canonicalized
    /// subdirectory still lives inside the canonicalized `resources_dir`.
    /// Rejects symlinked roots / subdirectories and escape attempts.
    fn checked_directory(&self, sticker: bool) -> Result<PathBuf, MediaError> {
        // 1. `resources_dir` itself must be a real directory, not a symlink.
        let root_meta = fs::symlink_metadata(&self.resources_dir).map_err(|_| MediaError::PathRejected)?;
        if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
            return Err(MediaError::PathRejected);
        }
        let canonical_root = fs::canonicalize(&self.resources_dir).map_err(|_| MediaError::PathRejected)?;
        // 2. The `images` / `stickers` subdirectory must itself be a real
        //    directory, not a symlink.
        let directory = if sticker { self.stickers_dir() } else { self.images_dir() };
        let dir_meta = fs::symlink_metadata(&directory).map_err(|_| MediaError::PathRejected)?;
        if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
            return Err(MediaError::PathRejected);
        }
        // 3. The canonicalized subdirectory must stay inside the canonicalized
        //    non-symlink `resources_dir` (defends against parent-component
        //    tricks and bind-mount style escapes).
        let canonical_dir = fs::canonicalize(&directory).map_err(|_| MediaError::PathRejected)?;
        if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
            return Err(MediaError::PathRejected);
        }
        Ok(canonical_dir)
    }

    /// Resolve a cached image/sticker by `(key, sticker, thumbnail)`.
    ///
    /// The key must match the strict media key pattern; the resource root and
    /// the `images`/`stickers` subdirectory must not be symlinks; variants are
    /// probed in order and the inline thumbnail is the last-resort fallback.
    ///
    /// `max_bytes` bounds the inline payload returned (`<= INLINE_IMAGE_LIMIT`).
    /// Variants larger than the effective limit are skipped so the response
    /// frame can never exceed `op-contextd`'s 4 MiB NDJSON frame limit; if at
    /// least one valid image existed but all candidates exceed the limit,
    /// `MediaError::TooLarge` is returned.
    pub fn resolve(
        &self,
        key: &str,
        sticker: bool,
        thumbnail: &[u8],
        preview_only: bool,
        max_bytes: Option<usize>,
    ) -> Result<ResolvedMedia, MediaError> {
        if !is_media_key(key) {
            return Err(MediaError::InvalidKey);
        }
        let directory = self.checked_directory(sticker)?;
        let effective_limit = max_bytes
            .map(|n| n.max(1))
            .unwrap_or(INLINE_IMAGE_LIMIT)
            .min(INLINE_IMAGE_LIMIT);
        // Legacy: a sticker or a full (non-preview) fetch tries the bare key
        // first, then the size variants; a preview-only image skips the bare
        // key. Every candidate is read at `IMAGE_LIMIT` (the on-disk safety
        // cap) so an oversized full-resolution variant is detected and skipped
        // in favour of a smaller variant instead of failing the whole fetch.
        let mut variants: Vec<&str> = Vec::new();
        if sticker || !preview_only {
            variants.push(VARIANTS[0]);
        }
        variants.extend_from_slice(&VARIANTS[1..]);
        let mut saw_valid_image = false;
        for variant in variants {
            for ext in EXTENSIONS {
                if let Some(data) = read_image(&directory.join(format!("{key}{variant}{ext}")), IMAGE_LIMIT) {
                    saw_valid_image = true;
                    // Oversized for the inline frame: skip to the next
                    // (smaller) variant instead of emitting an illegal frame.
                    if data.len() > effective_limit {
                        continue;
                    }
                    let mime = image_mime(&data).expect("read_image guarantees a magic type");
                    return Ok(ResolvedMedia { mime_type: mime.to_string(), data });
                }
            }
        }
        if !thumbnail.is_empty() && thumbnail.len() <= effective_limit {
            if let Some(mime) = image_mime(thumbnail) {
                return Ok(ResolvedMedia { mime_type: mime.to_string(), data: thumbnail.to_vec() });
            }
        }
        if saw_valid_image {
            // At least one valid image existed on disk but every candidate
            // exceeds the effective inline limit: clean error, never a frame.
            return Err(MediaError::TooLarge);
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
    let mut command = Command::new(sips);
    command
        .arg("--cropOffset")
        .arg(y.to_string())
        .arg(x.to_string())
        .arg("-c")
        .arg(height.to_string())
        .arg(width.to_string())
        .arg(&sprite.sprite_png)
        .arg("--out")
        .arg(&out_path);
    // Bound the external `sips` process: a wedged crop must never pin a worker
    // thread (or the driver lock) forever.
    let status = match run_with_timeout(&mut command, SIPS_TIMEOUT_MS) {
        Ok(status) => status,
        Err(_) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err(MediaError::EmojiImageUnavailable);
        }
    };
    let data = if status.success() {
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

/// Spawn `command` (stdio to `null`) and wait up to `timeout_ms` for it to
/// exit. On timeout the child is killed and reaped; the caller gets
/// `Err(TimedOut)`. Used to bound `sips` so a hung crop cannot stall a worker.
pub fn run_with_timeout(command: &mut Command, timeout_ms: u64) -> Result<std::process::ExitStatus, std::io::Error> {
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1));
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "process timed out",
                    ));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
        }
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

    /// Build a synthetic valid PNG payload of exactly `len` bytes (magic bytes
    /// followed by filler).
    fn png_of_len(len: usize) -> Vec<u8> {
        let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
        data.resize(len, 0x41);
        data
    }

    fn unique_tmp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "lark-media-test-{name}-{}-{}",
            std::process::id(),
            unique_suffix()
        ))
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_resources_dir_is_rejected() {
        let base = unique_tmp_dir("symlink-root");
        let real = base.join("real");
        let real_images = real.join("images");
        std::fs::create_dir_all(&real_images).unwrap();
        std::fs::write(real_images.join("GoodKey123.png"), png_of_len(64)).unwrap();
        #[cfg(unix)]
        {
            // `resources -> real` (symlinked resources_dir root).
            let linked = base.join("resources-link");
            std::os::unix::fs::symlink(&real, &linked).unwrap();
            let roots = MediaRoots { resources_dir: linked };
            let err = roots.resolve("GoodKey123", false, &[], false, None).unwrap_err();
            assert!(
                matches!(err, MediaError::PathRejected),
                "symlinked resources_dir must be rejected, got {err:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_subdir_and_leaf_are_rejected() {
        let base = unique_tmp_dir("symlink-sub");
        let resources = base.join("resources");
        let outside = base.join("outside");
        std::fs::create_dir_all(&resources).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("real.png"), png_of_len(64)).unwrap();
        std::fs::write(outside.join("real.txt"), png_of_len(64)).unwrap();
        #[cfg(unix)]
        {
            // Symlinked `images` subdirectory -> outside.
            std::os::unix::fs::symlink(&outside, resources.join("images")).unwrap();
            let roots = MediaRoots { resources_dir: resources.clone() };
            let err = roots.resolve("GoodKey123", false, &[], false, None).unwrap_err();
            assert!(
                matches!(err, MediaError::PathRejected),
                "symlinked images/ must be rejected, got {err:?}"
            );
            // Symlinked leaf file inside a genuine images dir.
            std::fs::remove_file(resources.join("images")).unwrap();
            std::fs::create_dir_all(resources.join("images")).unwrap();
            std::os::unix::fs::symlink(
                outside.join("real.png"),
                resources.join("images/LeafKey123.png"),
            )
            .unwrap();
            let err = roots.resolve("LeafKey123", false, &[], false, None).unwrap_err();
            assert!(
                matches!(err, MediaError::NotCached),
                "symlinked leaf must be rejected, got {err:?}"
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn oversized_full_variant_falls_back_to_thumb() {
        let base = unique_tmp_dir("fallback");
        let resources = base.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        // 3.5 MiB full-resolution PNG (valid magic, filler) — too large to
        // inline; a small `_THUMB` variant exists and must be chosen.
        std::fs::write(images.join("BigKey123.png"), png_of_len(3_500_000)).unwrap();
        std::fs::write(images.join("BigKey123_THUMB.png"), png_of_len(128)).unwrap();
        let roots = MediaRoots { resources_dir: resources };
        let resolved = roots.resolve("BigKey123", false, &[], false, None).unwrap();
        assert_eq!(resolved.mime_type, "image/png");
        assert_eq!(resolved.data.len(), 128, "must fall back to the smaller _THUMB variant");
        // The serialized JSON-RPC response frame stays strictly under 4 MiB.
        let response = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "mime_type": resolved.mime_type,
                "data_base64": resolved.data_base64(),
                "size_bytes": resolved.data.len(),
            }
        });
        let frame = response.to_string();
        assert!(
            frame.len() < 4 * 1024 * 1024,
            "frame must stay under 4 MiB: {}",
            frame.len()
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn oversized_full_variant_without_smaller_returns_too_large() {
        let base = unique_tmp_dir("toolarge");
        let resources = base.join("resources");
        let images = resources.join("images");
        std::fs::create_dir_all(&images).unwrap();
        // 3.5 MiB full PNG and no smaller variants.
        std::fs::write(images.join("SoloKey123.png"), png_of_len(3_500_000)).unwrap();
        let roots = MediaRoots { resources_dir: resources };
        let err = roots.resolve("SoloKey123", false, &[], false, None).unwrap_err();
        assert!(
            matches!(err, MediaError::TooLarge),
            "all candidates oversized must return TooLarge, got {err:?}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn inline_limit_keeps_base64_frame_under_4_mib() {
        // Worst case: a payload exactly at INLINE_IMAGE_LIMIT; base64 + JSON
        // envelope must remain well under op-contextd's 4 MiB frame cap.
        let data = png_of_len(INLINE_IMAGE_LIMIT);
        let resolved = ResolvedMedia { mime_type: "image/png".into(), data };
        let frame = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "mime_type": resolved.mime_type,
                "data_base64": resolved.data_base64(),
                "size_bytes": resolved.data.len(),
            }
        })
        .to_string();
        assert!(
            frame.len() < 4 * 1024 * 1024,
            "frame at INLINE_IMAGE_LIMIT must stay under 4 MiB: {}",
            frame.len()
        );
    }

    #[test]
    fn run_with_timeout_kills_hanging_child_and_returns_error() {
        // A child that sleeps far longer than the timeout; the helper must kill
        // it within the timeout and return a TimedOut error.
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("sleep 30");
        let start = std::time::Instant::now();
        let err = run_with_timeout(&mut command, 200).unwrap_err();
        let elapsed = start.elapsed();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "hanging child must be killed promptly, took {elapsed:?}"
        );
    }

    #[test]
    fn run_with_timeout_returns_exit_status_for_quick_child() {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("exit 0");
        let status = run_with_timeout(&mut command, SIPS_TIMEOUT_MS).unwrap();
        assert!(status.success(), "quick child status: {status:?}");
    }
}
