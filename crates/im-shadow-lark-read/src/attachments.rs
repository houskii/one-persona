//! Extract image/sticker/file attachments from raw message payloads into the
//! canonical `Message.attachments[]` (`AttachmentRef`) shape.
//!
//! The legacy `local_content.decode` walks the message content protobuf to
//! find image refs (kind 5 image → field 3, kind 10 sticker → field 4) and file
//! metadata (kind 3 → field 5 name, field 6 size; kind 13 card → jsonBody).
//! This module works over the row's decoded `content` JSON / protobuf-wire
//! bytes and produces canonical attachment refs with `op://<source>/media/...`
//! URNs so the web workbench can request them through `GET /api/v1/media`.

use std::collections::HashSet;

use protocol_wire::{AttachmentKind, AttachmentRef};
use serde_json::Value;

use crate::driver::SOURCE_ID;
use crate::media::is_media_key;

/// Maximum number of attachments extracted from a single message.
pub const MAX_ATTACHMENTS: usize = 16;

/// Canonical attachment kinds as they appear on the wire.
fn kind_from_str(raw: &str) -> AttachmentKind {
    match raw {
        "image" => AttachmentKind::Image,
        "sticker" => AttachmentKind::Sticker,
        "file" => AttachmentKind::File,
        "audio" => AttachmentKind::Audio,
        "video" => AttachmentKind::Video,
        _ => AttachmentKind::Other,
    }
}

fn kind_str(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Image => "image",
        AttachmentKind::Sticker => "sticker",
        AttachmentKind::File => "file",
        AttachmentKind::Audio => "audio",
        AttachmentKind::Video => "video",
        AttachmentKind::Other => "other",
    }
}

/// Build the canonical media URN for an attachment. Returns `None` when the
/// key is not a valid media key (so traversal-shaped keys never become URNs).
pub fn media_urn(kind: AttachmentKind, key: &str) -> Option<String> {
    if !is_media_key(key) {
        return None;
    }
    let bucket = match kind {
        AttachmentKind::Sticker => "stickers",
        AttachmentKind::Image => "images",
        _ => return None,
    };
    Some(format!("op://{SOURCE_ID}/media/{bucket}/{key}"))
}

/// Guess a MIME type from a filename extension (best-effort).
fn mime_from_name(name: &str) -> Option<&'static str> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "json" => "application/json",
        "zip" => "application/zip",
        "doc" | "docx" => "application/msword",
        "xls" | "xlsx" => "application/vnd.ms-excel",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        _ => return None,
    })
}

fn str_field(v: Option<&Value>, key: &str) -> Option<String> {
    v.and_then(|o| o.get(key)).and_then(|x| x.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn u64_field(v: Option<&Value>, key: &str) -> Option<u64> {
    v.and_then(|o| o.get(key)).and_then(|x| x.as_u64())
}

/// Collect attachment descriptors from a decoded `content` JSON value.
///
/// Recognizes the shapes the read driver produces for image / sticker / file
/// messages:
/// - `{"image": {...}}` with `key` / `file_key` / `origin`
/// - `{"sticker": {...}}` similar
/// - `{"file": {"key"/"name"/"size"}}`
/// - `{"name": ..., "size": ...}` (file messages decoded by the legacy mapper)
/// - `{"attachments": [...]}` (pre-normalized arrays of `{key, kind, name, ...}`)
pub fn extract_attachments_from_json(content: &Value, attachments: &mut Vec<AttachmentRef>, seen: &mut HashSet<String>) {
    push_from_array(content.get("attachments"), attachments, seen);
    if let Some(image) = content.get("image") {
        push_media(image, AttachmentKind::Image, attachments, seen);
    }
    if let Some(sticker) = content.get("sticker") {
        push_media(sticker, AttachmentKind::Sticker, attachments, seen);
    }
    if let Some(file) = content.get("file") {
        push_file(file, attachments, seen);
    }
    // A file message mapped to `{name, size}` (legacy kind 3 decode).
    let has_explicit_kind = content.get("image").is_some() || content.get("sticker").is_some() || content.get("file").is_some();
    if !has_explicit_kind && (content.get("name").is_some() || content.get("file_key").is_some() || content.get("key").is_some()) {
        if content.get("size").is_some() || content.get("file_name").is_some() {
            push_file(content, attachments, seen);
        }
    }
}

fn push_from_array(value: Option<&Value>, attachments: &mut Vec<AttachmentRef>, seen: &mut HashSet<String>) {
    let Some(Value::Array(items)) = value else { return };
    for entry in items {
        if attachments.len() >= MAX_ATTACHMENTS {
            return;
        }
        if !entry.is_object() {
            continue;
        }
        let kind_raw = str_field(Some(entry), "kind").unwrap_or_else(|| "image".to_string());
        let kind = kind_from_str(&kind_raw);
        let key = str_field(Some(entry), "key")
            .or_else(|| str_field(Some(entry), "file_key"))
            .or_else(|| str_field(Some(entry), "id"));
        let Some(key) = key else { continue };
        let urn = media_urn(kind, &key);
        push_attachment(attachments, seen, kind, key, urn.clone(), str_field(Some(entry), "name"), str_field(Some(entry), "mime_type"), u64_field(Some(entry), "size_bytes").or_else(|| u64_field(Some(entry), "size")), u64_field(Some(entry), "width").map(|w| w as u32), u64_field(Some(entry), "height").map(|h| h as u32));
    }
}

fn push_media(node: &Value, kind: AttachmentKind, attachments: &mut Vec<AttachmentRef>, seen: &mut HashSet<String>) {
    if attachments.len() >= MAX_ATTACHMENTS {
        return;
    }
    let key = str_field(Some(node), "key")
        .or_else(|| str_field(Some(node), "file_key"))
        .or_else(|| str_field(Some(node), "media_key"));
    let Some(key) = key else { return };
    if !is_media_key(&key) {
        return;
    }
    let origin = node.get("origin").filter(|v| v.is_object());
    let width = u64_field(origin, "width").map(|w| w as u32);
    let height = u64_field(origin, "height").map(|h| h as u32);
    let name = str_field(Some(node), "name");
    let mime_type = str_field(Some(node), "mime_type");
    let urn = media_urn(kind, &key);
    push_attachment(attachments, seen, kind, key, urn, name, mime_type, u64_field(Some(node), "size_bytes"), width, height);
}

fn push_file(node: &Value, attachments: &mut Vec<AttachmentRef>, seen: &mut HashSet<String>) {
    if attachments.len() >= MAX_ATTACHMENTS {
        return;
    }
    let name = str_field(Some(node), "name").or_else(|| str_field(Some(node), "file_name"));
    let key = str_field(Some(node), "key").or_else(|| str_field(Some(node), "file_key"));
    let Some(name_or_key) = name.clone().or_else(|| key.clone()) else { return };
    let size = u64_field(Some(node), "size_bytes").or_else(|| u64_field(Some(node), "size"));
    let mime_type = str_field(Some(node), "mime_type").or_else(|| mime_from_name(&name_or_key).map(str::to_string));
    let urn: Option<String> = None;
    let _ = &key;
    push_attachment(attachments, seen, AttachmentKind::File, name_or_key, urn, name, mime_type, size, None, None);
}

#[allow(clippy::too_many_arguments)]
fn push_attachment(
    attachments: &mut Vec<AttachmentRef>,
    seen: &mut HashSet<String>,
    kind: AttachmentKind,
    id: String,
    urn: Option<String>,
    name: Option<String>,
    mime_type: Option<String>,
    size_bytes: Option<u64>,
    width: Option<u32>,
    height: Option<u32>,
) {
    let dedupe_key = format!("{}:{}", kind_str(kind), id);
    if !seen.insert(dedupe_key) {
        return;
    }
    let fetchable = urn.is_some();
    attachments.push(AttachmentRef {
        id,
        kind,
        urn: urn.clone(),
        name,
        mime_type,
        size_bytes,
        width,
        height,
        fetchable,
    });
}

/// Extract attachments from a protobuf-wire `content` blob using the known
/// field numbers of image / sticker / file message kinds.
///
/// - `msg_kind == 5` (image): field 3 (`image`) → field 1 (`key`), field 2
///   (`size`) → fields 3/4 (width/height).
/// - `msg_kind == 10` (sticker): field 4 (`key`), fields 400/401 (width/height).
/// - `msg_kind == 3` (file): field 5 (`name`), field 6 (`size`).
pub fn extract_attachments_from_blob(
    msg_kind: &str,
    blob: &[u8],
    attachments: &mut Vec<AttachmentRef>,
    seen: &mut HashSet<String>,
) {
    let fields = parse_fields(blob);
    match msg_kind {
        "image" => {
            // Protobuf field number 3 is the image submessage.
            if message_field_number(blob, 3).is_some() {
                let sub = child_fields(blob, 3);
                let key = first_string(&sub, 1).unwrap_or_default();
                if is_media_key(&key) {
                    let size_sub = sub_child(&sub, 2);
                    let width = first_u64(&size_sub, 3).map(|w| w as u32);
                    let height = first_u64(&size_sub, 4).map(|h| h as u32);
                    let urn = media_urn(AttachmentKind::Image, &key);
                    push_attachment(attachments, seen, AttachmentKind::Image, key, urn, None, None, None, width, height);
                }
            }
            let _ = fields;
        }
        "sticker" => {
            let key = first_string(&fields, 4).unwrap_or_default();
            if is_media_key(&key) {
                let width = first_u64(&fields, 400).map(|w| w as u32);
                let height = first_u64(&fields, 401).map(|h| h as u32);
                let urn = media_urn(AttachmentKind::Sticker, &key);
                push_attachment(attachments, seen, AttachmentKind::Sticker, key, urn, None, None, None, width, height);
            }
        }
        "file" => {
            let name = first_string(&fields, 5).unwrap_or_default();
            let size = first_u64(&fields, 6);
            if !name.is_empty() {
                let mime_type = mime_from_name(&name).map(str::to_string);
                push_attachment(attachments, seen, AttachmentKind::File, name.clone(), None, Some(name), mime_type, size, None, None);
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire helpers (no 3rd-party crate)
// ---------------------------------------------------------------------------

fn read_varint(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
    let mut result = 0u64;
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

/// A parsed wire field: (field_number, wire_type, payload).
type WireField = (u64, u8, Vec<u8>);

fn parse_fields(bytes: &[u8]) -> Vec<WireField> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos < bytes.len() {
        let Some((key, next)) = read_varint(bytes, pos) else { break };
        pos = next;
        let field_no = key >> 3;
        let wire_type = (key & 0x7) as u8;
        match wire_type {
            0 => {
                let Some((value, next)) = read_varint(bytes, pos) else { break };
                pos = next;
                out.push((field_no, 0, value.to_le_bytes().to_vec()));
            }
            1 => {
                if pos + 8 > bytes.len() {
                    break;
                }
                out.push((field_no, 1, bytes[pos..pos + 8].to_vec()));
                pos += 8;
            }
            2 => {
                let Some((len, next)) = read_varint(bytes, pos) else { break };
                let len = len as usize;
                let Some(end) = next.checked_add(len) else { break };
                if end > bytes.len() {
                    break;
                }
                out.push((field_no, 2, bytes[next..end].to_vec()));
                pos = end;
            }
            5 => {
                if pos + 4 > bytes.len() {
                    break;
                }
                out.push((field_no, 5, bytes[pos..pos + 4].to_vec()));
                pos += 4;
            }
            _ => break,
        }
    }
    out
}

fn message_field_number(bytes: &[u8], field_no: u64) -> Option<Vec<u8>> {
    parse_fields(bytes)
        .into_iter()
        .find(|(n, wt, _)| *n == field_no && *wt == 2)
        .map(|(_, _, payload)| payload)
}

fn child_fields(bytes: &[u8], field_no: u64) -> Vec<WireField> {
    match message_field_number(bytes, field_no) {
        Some(payload) => parse_fields(&payload),
        None => Vec::new(),
    }
}

fn sub_child(fields: &[WireField], field_no: u64) -> Vec<WireField> {
    for (n, wt, payload) in fields {
        if *n == field_no && *wt == 2 {
            return parse_fields(payload);
        }
    }
    Vec::new()
}

fn first_string(fields: &[WireField], field_no: u64) -> Option<String> {
    for (n, wt, payload) in fields {
        if *n == field_no && *wt == 2 {
            if let Ok(s) = std::str::from_utf8(payload) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
    }
    None
}

fn first_u64(fields: &[WireField], field_no: u64) -> Option<u64> {
    for (n, wt, payload) in fields {
        if *n == field_no && *wt == 0 && payload.len() == 8 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(payload);
            return Some(u64::from_le_bytes(arr));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_image_attachment_with_canonical_urn() {
        let content = json!({"image": {"key": "AbCdEf123", "origin": {"width": 640, "height": 480}}});
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        extract_attachments_from_json(&content, &mut out, &mut seen);
        assert_eq!(out.len(), 1);
        let a = &out[0];
        assert_eq!(a.kind, AttachmentKind::Image);
        assert_eq!(a.id, "AbCdEf123");
        assert!(a.fetchable);
        assert_eq!(a.width, Some(640));
        assert_eq!(a.height, Some(480));
    }

    #[test]
    fn media_urn_builder_rejects_bad_keys() {
        assert_eq!(
            media_urn(AttachmentKind::Image, "AbCdEf123"),
            Some("op://lark/media/images/AbCdEf123".to_string())
        );
        assert_eq!(
            media_urn(AttachmentKind::Sticker, "AbCdEf123"),
            Some("op://lark/media/stickers/AbCdEf123".to_string())
        );
        assert_eq!(media_urn(AttachmentKind::Image, "../etc"), None);
        assert_eq!(media_urn(AttachmentKind::Image, "abc"), None);
        assert_eq!(media_urn(AttachmentKind::File, "AbCdEf123"), None);
    }

    #[test]
    fn extracts_file_attachment_with_size_and_mime() {
        let content = json!({"file": {"name": "report.pdf", "size": 2048}});
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        extract_attachments_from_json(&content, &mut out, &mut seen);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].kind, AttachmentKind::File);
        assert_eq!(out[0].name.as_deref(), Some("report.pdf"));
        assert_eq!(out[0].size_bytes, Some(2048));
        assert_eq!(out[0].mime_type.as_deref(), Some("application/pdf"));
        assert!(!out[0].fetchable);
    }

    #[test]
    fn extracts_pre_normalized_attachment_array_and_dedupes() {
        let content = json!({"attachments": [
            {"key": "AbCdEf123", "kind": "image"},
            {"key": "AbCdEf123", "kind": "image"},
            {"key": "StickerKey9", "kind": "sticker"}
        ]});
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        extract_attachments_from_json(&content, &mut out, &mut seen);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].kind, AttachmentKind::Image);
        assert_eq!(out[1].kind, AttachmentKind::Sticker);
    }

    #[test]
    fn ignores_traversal_keys() {
        let content = json!({"image": {"key": "../outside/path"}});
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        extract_attachments_from_json(&content, &mut out, &mut seen);
        assert!(out.is_empty());
    }

    #[test]
    fn extracts_file_from_protobuf_blob() {
        // field 5 = name, field 6 = size (varint)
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
        let mut blob = Vec::new();
        blob.push((5 << 3) | 2);
        blob.extend_from_slice(&varint(10));
        blob.extend_from_slice(b"report.pdf");
        blob.push((6 << 3) | 0);
        blob.extend_from_slice(&varint(4096));
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        extract_attachments_from_blob("file", &blob, &mut out, &mut seen);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name.as_deref(), Some("report.pdf"));
        assert_eq!(out[0].size_bytes, Some(4096));
    }
}
