//! Exact message `content` decoding for the desktop client database.
//!
//! Ported from the legacy `im_shadow_lark/local_content.py` and the
//! `MESSAGE_LABELS` table in `local_lark_source.py`.
//!
//! `messages.content` holds a protobuf-wire message whose schema depends on
//! `messages.type_`:
//!
//! - `2`  POST (rich text) / `4` TEXT (plain)  -> ordered rich-text tree in
//!   field 800; field 2001 holds dictionary annotations (baike / calendar)
//!   that are NEVER authored text;
//! - `3`  FILE      -> field 5 name, field 6 size;
//! - `5`  IMAGE     -> field 3 image (field 1 key, field 9 thumbnail,
//!   field 2 size { field 3 width, field 4 height });
//! - `6`  SYSTEM    -> template payload (see [`decode_system`]);
//! - `10` STICKER   -> field 4 key, fields 400/401 width/height;
//! - `11` MERGE_FORWARD -> field 600 forward (field 3 title, field 1 entries);
//! - `13` CARD      -> field 1000 data (field 15 jsonBody card JSON,
//!   field 6 title);
//! - every other kind degrades to a clean `[label]` stand-in.
//!
//! A recursive dump of every field is deliberately NOT used: it leaked
//! internal dictionary tokens, CDN keys and raw card JSON into `Message.text`.

use std::collections::{HashMap, HashSet};

use protocol_wire::{AttachmentKind, AttachmentRef};
use serde_json::{json, Value};

use crate::driver::SOURCE_ID;
use crate::emoji;
use crate::message_cards::{card_text, card_view};

/// The type-integer `messages.type_` code of a message row.
pub type Kind = i64;

/// Clean human labels per message `type_` (ported from `MESSAGE_LABELS`).
pub fn message_label(kind: Kind) -> &'static str {
    match kind {
        2 => "富文本",
        3 => "文件",
        5 => "图片",
        6 => "系统消息",
        7 => "语音",
        8 => "邮件",
        9 => "群名片",
        10 => "表情",
        11 => "合并转发",
        12 => "日程",
        13 => "卡片",
        15 => "视频",
        16 => "日程分享",
        17 => "红包",
        18 => "日程",
        19 => "视频会议",
        20 => "位置",
        23 => "个人名片",
        24 => "任务",
        25 => "文件夹",
        27 => "投票",
        _ => "正文暂不可用",
    }
}

/// Canonical `Message.content_type` string for a `type_` integer.
pub fn content_type_from_kind(kind: Kind) -> &'static str {
    match kind {
        2 => "text",
        3 => "file",
        4 => "text",
        5 => "image",
        6 => "system",
        7 => "audio",
        10 => "sticker",
        11 => "other",
        13 => "card",
        15 => "video",
        _ => "other",
    }
}

// ---------------------------------------------------------------------------
// Protobuf wire reader
// ---------------------------------------------------------------------------

/// Hard cap on the size of a single protobuf payload we are willing to parse
/// (4 MiB). Real `messages.content` blobs are orders of magnitude smaller; a
/// larger blob is treated as opaque and skipped so a hostile/corrupt row can
/// never drive quadratic work or allocate unbounded memory.
const MAX_BLOB_BYTES: usize = 4 * 1024 * 1024;

/// Hard cap on the number of fields parsed out of one wire message (each
/// entry carries at best one varint/one slice; a repeated field with more
/// values than this is truncated).
const MAX_FIELDS: usize = 16_384;

/// A parsed wire field `(field_number, wire_type, value)`.
///
/// `value` is `Wire::Varint` for wire type 0 and `Wire::Bytes(&'a [u8])` for
/// wire type 2 (length-delimited). The bytes borrow directly from the source
/// blob so nested [`child`] calls never copy substring payloads. Other wire
/// types are skipped by the reader.
#[derive(Debug, Clone, Copy)]
enum Wire<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

/// A field map: field number -> values in wire order (only wire types 0 and 2).
type Fields<'a> = HashMap<u64, Vec<Wire<'a>>>;

fn read_varint(bytes: &[u8], start: usize) -> Option<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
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

/// Parse a protobuf-wire message into `field_number -> [values]`.
///
/// Mirrors `local_content.fields`: keep only wire types 0 (varint) and 2
/// (length-delimited), in order, tolerating unknown fields. A malformed tail
/// stops parsing but keeps the fields read so far.
///
/// Bounds: blobs larger than [`MAX_BLOB_BYTES`] are rejected outright (empty
/// map) and parsing stops after [`MAX_FIELDS`] captured values, so a corrupt
/// blob can never blow time or memory.
fn parse_fields<'a>(bytes: &'a [u8]) -> Fields<'a> {
    let mut result: Fields<'a> = HashMap::new();
    if bytes.len() > MAX_BLOB_BYTES {
        return result;
    }
    let mut captured = 0usize;
    let mut pos = 0usize;
    while pos < bytes.len() {
        if captured >= MAX_FIELDS {
            break;
        }
        let Some((key, next)) = read_varint(bytes, pos) else { break };
        pos = next;
        let field_no = key >> 3;
        if field_no == 0 || field_no > 536_870_911 {
            break;
        }
        let wire_type = (key & 0x7) as u8;
        match wire_type {
            0 => {
                let Some((value, next)) = read_varint(bytes, pos) else { break };
                pos = next;
                result.entry(field_no).or_default().push(Wire::Varint(value));
                captured += 1;
            }
            1 => {
                if pos + 8 > bytes.len() {
                    break;
                }
                pos += 8;
            }
            2 => {
                let Some((len, next)) = read_varint(bytes, pos) else { break };
                let Ok(len) = usize::try_from(len) else { break };
                let Some(end) = next.checked_add(len) else { break };
                if end > bytes.len() {
                    break;
                }
                // Zero-copy: borrow the slice straight out of the source blob.
                result.entry(field_no).or_default().push(Wire::Bytes(&bytes[next..end]));
                captured += 1;
                pos = end;
            }
            3 | 4 => break,
            5 => {
                if pos + 4 > bytes.len() {
                    break;
                }
                pos += 4;
            }
            _ => break,
        }
    }
    result
}

/// First value of `number` (any wire type), like Python `first(obj, number)`.
/// The returned wire borrows from the source blob (`'a`), independent of how
/// long the map borrow itself lasts.
fn first<'a>(obj: &Fields<'a>, number: u64) -> Option<Wire<'a>> {
    obj.get(&number).and_then(|v| v.first().copied())
}

/// First bytes payload of `number` (wire type 2 only).
fn first_bytes<'a>(obj: &Fields<'a>, number: u64) -> Option<&'a [u8]> {
    match first(obj, number) {
        Some(Wire::Bytes(b)) => Some(b),
        _ => None,
    }
}

/// First varint of `number` (wire type 0 only).
fn first_int(obj: &Fields<'_>, number: u64) -> Option<u64> {
    match first(obj, number) {
        Some(Wire::Varint(v)) => Some(v),
        _ => None,
    }
}

/// UTF-8 string of `number` (empty when absent / non-bytes), like Python
/// `string(obj, number)`.
fn string(obj: &Fields<'_>, number: u64) -> String {
    match first(obj, number) {
        Some(Wire::Bytes(b)) => String::from_utf8_lossy(b).into_owned(),
        _ => String::new(),
    }
}

/// Nested message at `number`, like Python `child(obj, number)`.
fn child<'a>(obj: &Fields<'a>, number: u64) -> Fields<'a> {
    match first_bytes(obj, number) {
        Some(payload) => parse_fields(payload),
        None => Fields::new(),
    }
}

/// Bytes values of `number` in order (`obj.get(number)` for length-delimited).
fn bytes_list<'a>(obj: &Fields<'a>, number: u64) -> Vec<&'a [u8]> {
    match obj.get(&number) {
        Some(values) => values
            .iter()
            .filter_map(|v| match v {
                Wire::Bytes(b) => Some(*b),
                Wire::Varint(_) => None,
            })
            .collect(),
        None => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Decoded body
// ---------------------------------------------------------------------------

/// One bounded display annotation (`field 2001`), e.g. `baike` / `calendar`.
#[derive(Debug, Clone, PartialEq)]
pub struct Annotation {
    pub kind: String,
    pub terms: Vec<String>,
}

/// A decoded message body (mirrors `local_content.Body`).
#[derive(Debug, Clone, Default)]
pub struct Body {
    /// Clean human-readable text (never raw JSON or dictionary/CDN tokens).
    pub text: String,
    /// Canonical attachments extracted from the payload.
    pub pictures: Vec<AttachmentRef>,
    /// Bounded display-only annotations (`field 2001`) — never in `text`.
    pub annotations: Vec<Annotation>,
    /// Interactive card view for type-13 cards.
    pub card: Option<Value>,
    pub mentions: Vec<(String, String)>,
    pub links: Vec<(String, String)>,
    pub forwarded: Vec<Value>,
}

impl Body {
    fn text(text: impl Into<String>) -> Self {
        Body { text: text.into(), ..Default::default() }
    }
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/// Decode a `type_` + raw `content` payload into a clean [`Body`].
///
/// `raw` is the protobuf-wire bytes stored in `messages.content` (a `BLOB`).
/// Returns clean text, attachments, card and annotations.
pub fn decode(kind: Kind, raw: &[u8]) -> Body {
    let mut budget = ForwardBudget { entries: 50, chars: 8192 };
    decode_entry(kind, raw, 0, &mut budget)
}

struct ForwardBudget {
    entries: usize,
    chars: usize,
}

fn decode_entry(kind: Kind, raw: &[u8], depth: usize, budget: &mut ForwardBudget) -> Body {
    let label = message_label(kind);
    let obj = parse_fields(raw);
    if kind == 2 || kind == 4 {
        let mut body = rich_body(&obj, kind, label);
        body.annotations = annotations(&obj);
        return body;
    }
    match kind {
        5 | 10 => {
            let (key, width, height, sticker) = if kind == 5 {
                let image = child(&obj, 3);
                let size = child(&image, 2);
                (string(&image, 1), first_int(&size, 3), first_int(&size, 4), false)
            } else {
                (string(&obj, 4), first_int(&obj, 400), first_int(&obj, 401), true)
            };
            if let Some(att) = picture_ref(&key, width, height, sticker) {
                let text = if sticker { "[表情]" } else { "[图片]" };
                return Body {
                    text: text.to_string(),
                    pictures: vec![att],
                    ..Default::default()
                };
            }
            return Body::text(label);
        }
        3 => {
            let name = string(&obj, 5);
            if !name.is_empty() {
                let name: String = name.chars().take(300).collect();
                let size = first_int(&obj, 6);
                let att = AttachmentRef {
                    id: name.clone(),
                    kind: AttachmentKind::File,
                    urn: None,
                    name: Some(name.clone()),
                    mime_type: mime_from_name(&name),
                    size_bytes: size,
                    width: None,
                    height: None,
                    fetchable: false,
                };
                return Body {
                    text: format!("[文件] {name}"),
                    pictures: vec![att],
                    ..Default::default()
                };
            }
            return Body::text(label);
        }
        11 => {
            let forward = child(&obj, 600);
            let count = forward.get(&1).map(|v| v.len()).unwrap_or(0);
            if count > 0 {
                let title = string(&forward, 3);
                let title = title.trim();
                let title: String = if title.is_empty() {
                    "聊天记录".to_string()
                } else {
                    title.chars().take(300).collect()
                };
                // All descendants share a single size budget for this message.
                let mut body = Body::text(format!("[合并转发] {title} ({count} 条消息)"));
                if depth >= 4 { return body; }
                for raw_item in bytes_list(&forward, 1).into_iter().take(50) {
                    if budget.entries == 0 || budget.chars == 0 { break; }
                    if raw_item.len() > 256 * 1024 { continue; }
                    let item = parse_fields(raw_item);
                    let (Some(code), Some(data), Some(time)) =
                        (first_int(&item, 2), first_bytes(&item, 8), first_int(&item, 5))
                    else { continue };
                    let id = string(&item, 1);
                    if id.is_empty() || id.len() > 24 || !id.bytes().all(|b| b.is_ascii_digit()) {
                        continue;
                    }
                    budget.entries -= 1;
                    let sender = string(&item, 20);
                    let nested = decode_entry(code as Kind, data, depth + 1, budget);
                    let text = if code == 11 && !nested.text.starts_with("[合并转发]") {
                        "[合并转发]".into()
                    } else {
                        cap_chars(nested.text, budget.chars.min(1200))
                    };
                    budget.chars = budget.chars.saturating_sub(text.chars().count());
                    let mut entry = json!({
                        "id": id, "sender_id": sender.chars().take(24).collect::<String>(),
                        "timestamp_ms": if time < 100000000000 { time * 1000 } else { time },
                        "text": text,
                    });
                    if !nested.forwarded.is_empty() {
                        entry["forwarded"] = Value::Array(nested.forwarded);
                    }
                    body.forwarded.push(entry);
                }
                return body;
            }
            return Body::text(label);
        }
        13 => {
            let data = child(&obj, 1000);
            let title = string(&child(&data, 6), 1);
            let title = title.trim().to_string();
            let raw_card = first_bytes(&data, 15).unwrap_or(b"");
            if !raw_card.is_empty() && raw_card.len() <= 1024 * 1024 {
                if let Ok(card_json) = std::str::from_utf8(raw_card) {
                    if let Some(card) = card_view(&json!({
                        "cardContent": {"jsonBody": card_json}
                    })) {
                        let text = card_text(&card, 8000);
                        let generic = text.trim().is_empty() || text.trim() == "卡片消息" || text.trim() == "卡片";
                        // Never emit the raw `{"body": ...}` JSON: a generic or
                        // empty summary falls back to the card title.
                        let text = if generic {
                            if !title.is_empty() {
                                title.chars().take(300).collect::<String>()
                            } else {
                                "[卡片]".to_string()
                            }
                        } else {
                            text
                        };
                        return Body {
                            text,
                            card: Some(card),
                            ..Default::default()
                        };
                    }
                }
            }
            if !title.is_empty() {
                return Body::text(title.chars().take(300).collect::<String>());
            }
            return Body::text("[卡片]");
        }
        6 => return decode_system(&obj, label),
        _ => {}
    }
    Body::text(label)
}

/// Decode a type-6 system message.
///
/// Two wire shapes are recognized:
///
/// 1. Named placeholders: a template string containing `{key}` slots plus a
///    key/value map somewhere in the payload: repeated entries
///    `{1: key, 2: value}` or `{1: key, 2: {1: value}}`. `{from_user}` in
///    `"{from_user} invited {to_chatters} to the group."` is replaced with the
///    mapped name.
/// 2. The flattened `"<key> <value> <template...>"` layout sent by the desktop
///    client: every string option is an item in wire order; leading items that
///    are a placeholder key followed by its value are stripped, and the
///    remaining template text is used as-is.
///
/// In both shapes template fragments such as `from_user` or `{to_chatters}`
/// never leak into the displayed text.
fn decode_system(obj: &Fields<'_>, label: &str) -> Body {
    let mut strings: Vec<String> = Vec::new();
    let mut vars: HashMap<String, String> = HashMap::new();
    walk_system(obj, &mut strings, &mut vars, 0);

    // Shape 1: a string with `{key}` placeholders is the template; the
    // placeholder values come from the named key/value map (when present) or
    // from the flattened `key, value` string pairs around the template.
    //
    // O(N): the flattened `key, value` map is precomputed ONCE (pairs in wire
    // order, first value wins, matching `fill_from_pairs`), then each
    // candidate's score is a simple lookup. The old code re-cloned the map and
    // re-scanned `strings` for every candidate, making the loop O(N^2).
    let mut template_idx: Option<usize> = None;
    let mut best_score: (usize, usize) = (0, 0);
    let mut pair_map: HashMap<String, String> = HashMap::new();
    {
        let mut k = 0usize;
        while k + 1 < strings.len() {
            if is_placeholder_key(&strings[k]) && !strings[k + 1].is_empty() {
                pair_map.entry(strings[k].clone()).or_insert_with(|| strings[k + 1].clone());
                k += 2;
                continue;
            }
            k += 1;
        }
    }
    let combined: HashMap<String, String> = {
        let mut m = pair_map;
        for (k, v) in &vars {
            m.entry(k.clone()).or_insert_with(|| v.clone());
        }
        m
    };
    for (i, s) in strings.iter().enumerate() {
        if !contains_placeholder(s) {
            continue;
        }
        let score = (count_resolved(s, &combined), count_placeholders(s));
        if template_idx.is_none() || score > best_score {
            template_idx = Some(i);
            best_score = score;
        }
    }
    if let Some(idx) = template_idx {
        let mut local = vars.clone();
        fill_from_pairs(&strings, idx, &mut local);
        let text = collapse_ws(&unescape_braces(&render_template(&strings[idx], &local)));
        let text = cap_chars(text, MAX_SYSTEM_TEXT_CHARS);
        if !text.is_empty() {
            return Body::text(text);
        }
    }

    // Shape 2: the flattened `"<key> <value> <template...>"` layout. The first
    // string is a placeholder key, the next is its value, and the rest form
    // the template: `{key1: value1, key2: value2, ...}` slots were filled by
    // interpolation in the template text. The leading `key`/`value` option
    // strings are removed, keeping the template text.
    let mut text_parts: Vec<&str> = Vec::new();
    let mut i = 0usize;
    while i < strings.len() && text_parts.len() < MAX_SYSTEM_STRINGS {
        let cur = strings[i].as_str();
        if is_placeholder_key(cur) && i + 1 < strings.len() {
            i += 2;
            continue;
        }
        text_parts.push(cur);
        i += 1;
    }
    let text = collapse_ws(&text_parts.join(" "));
    let text = cap_chars(unescape_braces(&text), MAX_SYSTEM_TEXT_CHARS);
    if !text.is_empty() {
        return Body::text(text);
    }
    Body::text(label)
}

/// Truncate `s` to at most `limit` Unicode scalar values.
fn cap_chars(s: String, limit: usize) -> String {
    if s.chars().count() <= limit {
        return s;
    }
    s.chars().take(limit).collect()
}

/// Fill placeholder values from the flattened `key, value` string pairs that
/// surround the template string (the desktop client's layout).
fn fill_from_pairs(strings: &[String], template_idx: usize, vars: &mut HashMap<String, String>) {
    let mut i = 0usize;
    while i + 1 < strings.len() {
        if i != template_idx
            && is_placeholder_key(&strings[i])
            && i + 1 != template_idx
            && !strings[i + 1].is_empty()
        {
            let key = strings[i].clone();
            let value = strings[i + 1].clone();
            vars.entry(key).or_insert(value);
            i += 2;
            continue;
        }
        i += 1;
    }
}

/// The template text may encode literal braces as `{(` / `)}`; decode them.
fn unescape_braces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '{' && i + 1 < chars.len() && chars[i + 1] == '(' {
            out.push('{');
            i += 2;
            continue;
        }
        if chars[i] == '}' && i + 1 < chars.len() && chars[i + 1] == ')' {
            out.push('}');
            i += 2;
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn walk_system(obj: &Fields<'_>, strings: &mut Vec<String>, vars: &mut HashMap<String, String>, depth: usize) {
    if depth > 4 || strings.len() >= MAX_SYSTEM_STRINGS {
        return;
    }
    let mut keys: Vec<&u64> = obj.keys().collect();
    keys.sort_unstable();
    for k in keys {
        if strings.len() >= MAX_SYSTEM_STRINGS {
            break;
        }
        let Some(values) = obj.get(k) else { continue };
        // A key/value map entry: `{1: key, 2: value(s)}`. A map value may be
        // plain text, a nested `{1: value}` message, OR a non-UTF-8 nested
        // message (common in the desktop payload) — all three are handled.
        if let (Some(Wire::Bytes(kb)), Some(vs)) = (first(obj, 1), obj.get(&2)) {
            if let Ok(key) = std::str::from_utf8(kb) {
                if is_placeholder_key(key.trim()) {
                    let mut parts: Vec<String> = Vec::new();
                    for v in vs {
                        if let Wire::Bytes(vb) = v {
                            if let Ok(s) = std::str::from_utf8(vb) {
                                let t = s.trim();
                                if !t.is_empty()
                                    && !t.chars().any(|c| c.is_control() && !c.is_whitespace())
                                {
                                    parts.push(t.to_string());
                                } else {
                                    // nested `{1: value}` form
                                    let nested = parse_fields(vb);
                                    let inner = string(&nested, 1);
                                    if !inner.trim().is_empty() {
                                        parts.push(inner.trim().to_string());
                                    }
                                }
                            } else {
                                // Non-UTF-8 map value: recurse via parse_fields
                                // to extract the nested `{1: value}` string.
                                let nested = parse_fields(vb);
                                let inner = string(&nested, 1);
                                if !inner.trim().is_empty() {
                                    parts.push(inner.trim().to_string());
                                }
                            }
                        }
                    }
                    if !parts.is_empty() {
                        vars.entry(key.trim().to_string()).or_insert_with(|| parts.join(" "));
                    }
                }
            }
        }
        for value in values {
            if strings.len() >= MAX_SYSTEM_STRINGS {
                break;
            }
            let Wire::Bytes(b) = value else { continue };
            // A payload is recursed into as a nested message when it is not
            // valid UTF-8 OR contains non-whitespace control characters.
            // Standard protobuf map entries (e.g. `0x0a <len> "from_user"
            // 0x12 <len> "Alice"`) ARE valid UTF-8-but-control-bearing byte
            // sequences; the old check dropped them.
            match std::str::from_utf8(b) {
                Ok(s) => {
                    if s.is_empty() {
                        continue;
                    }
                    if s.chars().any(|c| c.is_control() && !c.is_whitespace()) {
                        let nested = parse_fields(b);
                        if !nested.is_empty() {
                            walk_system(&nested, strings, vars, depth + 1);
                        }
                        continue;
                    }
                    strings.push(s.to_string());
                }
                Err(_) => {
                    let nested = parse_fields(b);
                    if !nested.is_empty() {
                        walk_system(&nested, strings, vars, depth + 1);
                    }
                }
            }
        }
    }
}

/// Is this string a template placeholder key (e.g. `from_user`, `to_chatters`)?
fn is_placeholder_key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && s.bytes().any(|b| b == b'_' || b.is_ascii_alphabetic())
        && !s.chars().any(|c| c == ' ' || c == '{' || c == '}')
}

fn contains_placeholder(s: &str) -> bool {
    s.contains('{') && s.contains('}')
}

fn count_placeholders(s: &str) -> usize {
    let mut count = 0usize;
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if let Some(rel) = s[i + 1..].find('}') {
                let inner = &s[i + 1..i + 1 + rel];
                if !inner.is_empty() && inner.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                    count += 1;
                    i = i + 1 + rel + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    count
}

fn count_resolved(s: &str, vars: &HashMap<String, String>) -> usize {
    let mut count = 0usize;
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'{' {
            if let Some(rel) = s[i + 1..].find('}') {
                let inner = &s[i + 1..i + 1 + rel];
                if vars.get(inner).is_some_and(|v| !v.is_empty()) {
                    count += 1;
                }
                i = i + 1 + rel + 1;
                continue;
            }
        }
        i += 1;
    }
    count
}

/// Render `{key}` placeholders in a system-message template. Missing
/// placeholders are removed; literal braces survive.
fn render_template(template: &str, vars: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(template.len());
    let chars: Vec<char> = template.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '{' {
            if let Some(rel) = chars[i + 1..].iter().position(|&x| x == '}') {
                let inner: String = chars[i + 1..i + 1 + rel].iter().collect();
                if !inner.is_empty() && inner.chars().all(|x| x.is_ascii_alphanumeric() || x == '_') {
                    if let Some(value) = vars.get(&inner) {
                        out.push_str(value);
                    }
                    i = i + 1 + rel + 1;
                    continue;
                }
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------------------------------------------------------------------------
// Rich text (`type in (2, 4)`)
// ---------------------------------------------------------------------------

/// Hard cap on rich-text node map entries (hostile/giant payload guard).
const MAX_RICH_NODES: usize = 4096;

/// Hard cap on emitted rich-text characters (keeps `conversation.list` and
/// `message.get` well under op-contextd's 4 MiB NDJSON frame limit).
const MAX_TEXT_CHARS: usize = 32_000;

/// Hard cap on the number of option strings collected from a type-6 system
/// message payload.
const MAX_SYSTEM_STRINGS: usize = 256;

/// Char cap on the rendered text of a type-6 system message.
const MAX_SYSTEM_TEXT_CHARS: usize = 2048;

/// Sum of char lengths of the collected text pieces (cheap recount; the
/// pieces vector is small and only grows while under budget).
fn total_text_chars(pieces: &[String]) -> usize {
    pieces.iter().map(|p| p.chars().count()).sum()
}

/// Decode the ordered rich-text tree in field 800 (mirrors `rich_body`).
///
/// Field 800: `field 1` root element IDs, `field 3` element map entries
/// (`field 1` id + `field 2` node). Node: `field 1` tag, `field 3` properties,
/// `field 4` child IDs. Field 2001 (dictionary annotations) is NEVER read.
fn rich_body(obj: &Fields<'_>, kind: Kind, label: &str) -> Body {
    let rich = child(obj, 800);
    // Node map: identifier -> raw node payload slice (borrowed from the
    // source blob, never copied). Capped at `MAX_RICH_NODES` entries so a
    // hostile payload can never grow the map without bound.
    let mut nodes: HashMap<Vec<u8>, &[u8]> = HashMap::new();
    for item in bytes_list(&rich, 3) {
        if nodes.len() >= MAX_RICH_NODES {
            break;
        }
        let entry = parse_fields(item);
        let identifier = first_bytes(&entry, 1).unwrap_or(b"").to_vec();
        if !identifier.is_empty() {
            let node_payload: &[u8] = first_bytes(&entry, 2).unwrap_or(b"");
            nodes.insert(identifier, node_payload);
        }
    }
    let mut pending: Vec<Vec<u8>> = bytes_list(&rich, 1).into_iter().rev().map(|b| b.to_vec()).collect();
    let mut seen: HashSet<Vec<u8>> = HashSet::new();
    let mut pieces: Vec<String> = Vec::new();
    let mut refs: Vec<AttachmentRef> = Vec::new();
    let mut mentions = Vec::new();
    let mut links = Vec::new();
    while let Some(identifier) = pending.pop() {
        if seen.contains(&identifier) {
            continue;
        }
        // Overall text budget: stop traversing once the emitted text reaches
        // `MAX_TEXT_CHARS` (a huge message can never blow the NDJSON frame).
        if total_text_chars(&pieces) >= MAX_TEXT_CHARS {
            break;
        }
        let Some(node_payload) = nodes.get(&identifier) else { continue };
        let node = parse_fields(node_payload);
        let node: &Fields<'_> = &node;
        seen.insert(identifier);
        let tag = first_int(node, 1).unwrap_or(0);
        let properties = child(node, 3);
        if tag == 1 {
            pieces.push(string(&child(&properties, 3), 1));
        } else if tag == 5 {
            let at = child(&properties, 8);
            let name = string(&at, 2);
            if !name.is_empty() {
                let token = if name.starts_with('@') { name } else { format!("@{name}") };
                let uid = string(&at, 1);
                if !uid.is_empty() && uid.len() <= 24 && uid.bytes().all(|b| b.is_ascii_digit()) && mentions.len() < 64 {
                    mentions.push((uid, cap_chars(token.clone(), 128)));
                }
                pieces.push(token);
            }
        } else if tag == 6 {
            let link = child(&properties, 7);
            let label_text = string(&link, 2);
            let url = string(&link, 1);
            if !label_text.is_empty() && label_text.len() <= 256 && url.len() <= 2048 && links.len() < 32
                && (url.starts_with("https://") || url.starts_with("http://")) {
                links.push((label_text.clone(), url.clone()));
            }
            pieces.push(if !label_text.is_empty() { label_text } else { url });
        } else if tag == 10 {
            let key = string(&child(&properties, 10), 1);
            if emoji::is_emoji_key(&key) {
                pieces.push(format!("[{}]", emoji::label(&key)));
            }
        } else if tag == 2 && kind == 2 && refs.len() < 9 {
            let image = child(&properties, 9);
            let key = {
                let a = string(&child(&image, 26), 1);
                if !a.is_empty() { a } else { string(&image, 2) }
            };
            if let Some(att) = picture_ref(&key, None, None, false) {
                refs.push(att);
            }
        } else if tag == 37 {
            let lines: Vec<String> = bytes_list(&child(&properties, 37), 2)
                .into_iter()
                .map(|line| string(&child(&parse_fields(line), 1), 1))
                .collect();
            pieces.push(format!("\n```\n{}\n```\n", lines.join("\n")));
        } else if (tag == 3 || tag == 4 || tag == 28 || tag == 30)
            && pieces.last().is_some_and(|last| !last.ends_with('\n'))
        {
            pieces.push("\n".to_string());
        }
        for id in bytes_list(node, 4).into_iter().rev() {
            pending.push(id.to_vec());
        }
    }
    let mut text = pieces.join("").trim().to_string();
    if text.is_empty() {
        text = string(&rich, 2).trim().to_string();
    }
    let title = if kind == 2 { string(obj, 1).trim().to_string() } else { String::new() };
    if !title.is_empty() && !text.starts_with(&title) {
        text = format!("{title}\n{text}").trim().to_string();
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        text = text.chars().take(MAX_TEXT_CHARS).collect();
    }
    if text.is_empty() {
        text = if !refs.is_empty() { "图片".to_string() } else { label.to_string() };
    }
    Body { text, pictures: refs, mentions, links, ..Default::default() }
}

/// Bounded display annotations from field 2001 (never authored text).
fn annotations(obj: &Fields<'_>) -> Vec<Annotation> {
    let mut result = Vec::new();
    for raw in bytes_list(obj, 2001).into_iter().take(16) {
        let entry = parse_fields(raw);
        let kind = string(&entry, 1);
        let valid_kind = !kind.is_empty()
            && kind.len() <= 48
            && kind.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-');
        let kind = if valid_kind { kind } else { "unknown".to_string() };
        if kind != "baike" && kind != "calendar" {
            result.push(Annotation { kind, terms: Vec::new() });
            continue;
        }
        let mut items: Vec<String> = Vec::new();
        for group in bytes_list(&child(&entry, 2), 1).into_iter().take(32) {
            for raw_item in bytes_list(&child(&parse_fields(group), 2), 1).into_iter().take(32) {
                let value = parse_fields(raw_item);
                let term = string(&value, 2).trim().chars().take(120).collect::<String>();
                if !term.is_empty() && !items.contains(&term) && items.len() < 16 {
                    items.push(term);
                }
            }
        }
        result.push(Annotation { kind, terms: items });
    }
    result
}

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/// Media key shape: `^[A-Za-z0-9_-]{5,180}$` (`local_content.picture`).
pub fn is_picture_key(key: &str) -> bool {
    (5..=180).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Build a canonical `AttachmentRef` for an image/sticker key when the key is
/// a valid media key (`op://<source>/media/<bucket>/<key>`).
pub fn picture_ref(key: &str, width: Option<u64>, height: Option<u64>, sticker: bool) -> Option<AttachmentRef> {
    if !is_picture_key(key) {
        return None;
    }
    let kind = if sticker { AttachmentKind::Sticker } else { AttachmentKind::Image };
    let bucket = if sticker { "stickers" } else { "images" };
    let dim = |v: Option<u64>| -> Option<u32> {
        v.filter(|n| *n > 0 && *n < 100_000).map(|n| n as u32)
    };
    Some(AttachmentRef {
        id: key.to_string(),
        kind,
        urn: Some(format!("op://{SOURCE_ID}/media/{bucket}/{key}")),
        name: None,
        mime_type: None,
        size_bytes: None,
        width: dim(width),
        height: dim(height),
        fetchable: true,
    })
}

fn mime_from_name(name: &str) -> Option<String> {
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
    }
    .to_string())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal protobuf wire builders for tests.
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
    fn fld(no: u64, payload: &[u8]) -> Vec<u8> {
        let mut out = varint((no << 3) | 2);
        out.extend_from_slice(&varint(payload.len() as u64));
        out.extend_from_slice(payload);
        out
    }
    fn fld_int(no: u64, value: u64) -> Vec<u8> {
        let mut out = varint((no << 3) | 0);
        out.extend_from_slice(&varint(value));
        out
    }

    /// Build a rich text payload: field 800 with an ordered tree.
    fn rich_payload(kind: Kind, title: &str, nodes: Vec<(u64, Vec<u8>)>, roots: Vec<u64>) -> Vec<u8> {
        let mut rich = Vec::new();
        for r in roots {
            rich.extend_from_slice(&fld(1, &r.to_le_bytes()));
        }
        rich.extend_from_slice(&fld(2, b""));
        // element map entries
        let mut map = Vec::new();
        for (id, node) in &nodes {
            let mut entry = Vec::new();
            entry.extend_from_slice(&fld(1, &id.to_le_bytes()));
            entry.extend_from_slice(&fld(2, node));
            map.extend_from_slice(&fld(3, &entry));
        }
        rich.extend_from_slice(&map);
        let mut obj = Vec::new();
        if !title.is_empty() {
            obj.extend_from_slice(&fld(1, title.as_bytes()));
        }
        obj.extend_from_slice(&fld(800, &rich));
        let _ = kind;
        obj
    }

    fn text_node(text: &str) -> Vec<u8> {
        let props = fld(3, &fld(1, text.as_bytes()));
        let mut node = Vec::new();
        node.extend_from_slice(&fld_int(1, 1));
        node.extend_from_slice(&fld(3, &props));
        node
    }

    fn mention_node(uid: &str, name: &str) -> Vec<u8> {
        let mut at = Vec::new();
        at.extend_from_slice(&fld(1, uid.as_bytes()));
        at.extend_from_slice(&fld(2, name.as_bytes()));
        let props = fld(8, &at);
        let mut node = Vec::new();
        node.extend_from_slice(&fld_int(1, 5));
        node.extend_from_slice(&fld(3, &props));
        node
    }

    fn link_node(label: &str, url: &str) -> Vec<u8> {
        let mut link = Vec::new();
        link.extend_from_slice(&fld(2, label.as_bytes()));
        link.extend_from_slice(&fld(1, url.as_bytes()));
        let props = fld(7, &link);
        let mut node = Vec::new();
        node.extend_from_slice(&fld_int(1, 6));
        node.extend_from_slice(&fld(3, &props));
        node
    }

    fn emoji_node(key: &str) -> Vec<u8> {
        let inner = fld(1, key.as_bytes());
        let props = fld(10, &inner);
        let mut node = Vec::new();
        node.extend_from_slice(&fld_int(1, 10));
        node.extend_from_slice(&fld(3, &props));
        node
    }

    fn image_node(key: &str) -> Vec<u8> {
        let mut img = Vec::new();
        img.extend_from_slice(&fld(26, &fld(1, key.as_bytes())));
        let props = fld(9, &img);
        let mut node = Vec::new();
        node.extend_from_slice(&fld_int(1, 2));
        node.extend_from_slice(&fld(3, &props));
        node
    }

    #[test]
    fn rich_text_decodes_ordered_tree_and_ignores_field_2001_annotations() {
        // root list: [1, 2, 3] -> text, mention, link; child order for node 1: [4] emoji
        let nodes = vec![
            (1u64, text_node("你好 ")),
            (2, mention_node("123", "张三")),
            (3, link_node("文档", "https://example.com/doc")),
            (4, emoji_node("SMILE")),
        ];
        let mut obj = rich_payload(4, "", nodes, vec![1, 2, 3]);
        // field 2001 dictionary annotation that must never leak into text.
        let baike = {
            let mut entry = Vec::new();
            entry.extend_from_slice(&fld(1, b"baike"));
            let item = fld(2, b"enterprise_12345");
            let group = fld(2, &fld(1, &item));
            entry.extend_from_slice(&fld(2, &fld(1, &group)));
            fld(2001, &entry)
        };
        obj.extend_from_slice(&baike);
        let body = decode(4, &obj);
        assert_eq!(body.mentions[0].0, "123");
        assert_eq!(body.mentions[0].1, "@张三");
        assert_eq!(body.links.len(), 1);
        assert!(body.text.starts_with("你好 @张三"), "text: {}", body.text);
        assert!(body.text.contains("文档"), "text: {}", body.text);
        assert!(!body.text.contains("enterprise_"), "annotation leaked: {}", body.text);
        assert!(!body.text.contains("baike"), "annotation leaked: {}", body.text);
        assert_eq!(body.annotations.len(), 1);
        assert_eq!(body.annotations[0].kind, "baike");
        assert_eq!(body.annotations[0].terms, vec!["enterprise_12345".to_string()]);
    }

    #[test]
    fn rich_text_post_type_2_prepends_title_and_collects_images() {
        let nodes = vec![
            (1u64, text_node("正文内容")),
            (2, image_node("ImgKey12345")),
        ];
        let obj = rich_payload(2, "帖子标题", nodes, vec![1, 2]);
        let body = decode(2, &obj);
        assert_eq!(body.text, "帖子标题\n正文内容");
        assert_eq!(body.pictures.len(), 1);
        assert_eq!(body.pictures[0].urn.as_deref(), Some("op://lark/media/images/ImgKey12345"));
        assert_eq!(body.pictures[0].kind, AttachmentKind::Image);
    }

    #[test]
    fn rich_text_falls_back_to_plain_summary_when_tree_empty() {
        let rich = fld(2, b"plain summary");
        let obj = fld(800, &rich);
        let body = decode(4, &obj);
        assert_eq!(body.text, "plain summary");
    }

    #[test]
    fn card_message_decodes_field_1000_card_json_to_clean_text() {
        let card_body = json!({
            "header": {"title": {"tag": "plain_text", "property": {"content": "需求评审"}}},
            "body": {"elements": [
                {"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "请点击确认"}}]}}
            ]}
        });
        let mut data = Vec::new();
        data.extend_from_slice(&fld(15, card_body.to_string().as_bytes()));
        let mut title = Vec::new();
        title.extend_from_slice(&fld(1, "需求评审".as_bytes()));
        data.extend_from_slice(&fld(6, &title));
        let obj = fld(1000, &data);
        let body = decode(13, &obj);
        let card = body.card.expect("card view");
        assert_eq!(card["title"], "需求评审");
        assert_eq!(body.text, "需求评审\n请点击确认");
        assert!(!body.text.contains("{\"body\""), "raw json leaked: {}", body.text);
    }

    #[test]
    fn card_message_with_broken_json_falls_back_to_title_never_raw_json() {
        let mut data = Vec::new();
        data.extend_from_slice(&fld(15, b"{not valid json"));
        data.extend_from_slice(&fld(6, &fld(1, "卡片标题".as_bytes())));
        let body = decode(13, &fld(1000, &data));
        assert_eq!(body.text, "卡片标题");
        assert!(!body.text.contains("{not valid json"));
        let empty = decode(13, &fld(1000, &fld(15, b"{broken")));
        assert_eq!(empty.text, "[卡片]");
        assert!(!empty.text.contains("{broken"));
    }

    #[test]
    fn system_message_maps_to_system_and_substitutes_placeholders() {
        assert_eq!(content_type_from_kind(6), "system");
        assert_eq!(content_type_from_kind(2), "text");
        assert_eq!(content_type_from_kind(4), "text");
        assert_eq!(content_type_from_kind(7), "audio");
        assert_eq!(content_type_from_kind(13), "card");
        assert_eq!(content_type_from_kind(11), "other");
        assert_eq!(content_type_from_kind(15), "video");
        assert_eq!(content_type_from_kind(10), "sticker");
        assert_eq!(content_type_from_kind(3), "file");
        assert_eq!(content_type_from_kind(5), "image");
        assert_eq!(content_type_from_kind(8), "other");
        assert_eq!(content_type_from_kind(99), "other");
        // `{from_user} invited {to_chatters} to the group.`
        let mut obj = Vec::new();
        obj.extend_from_slice(&fld(1, b"{from_user} invited {to_chatters} to the group."));
        obj.extend_from_slice(&fld(2, b"from_user"));
        obj.extend_from_slice(&fld(2, b"\xe5\xbc\xa0\xe4\xb8\x89")); // 张三
        obj.extend_from_slice(&fld(3, b"to_chatters"));
        obj.extend_from_slice(&fld(3, b"\xe6\x9d\x8e\xe5\x9b\x9b")); // 李四
        let body = decode(6, &obj);
        assert_eq!(body.text, "张三 invited 李四 to the group.");
        assert!(!body.text.contains("to_chatters"));
        assert!(!body.text.contains("{from_user}"));
    }

    #[test]
    fn image_sticker_file_and_merge_forward_decode_cleanly() {
        // image type 5
        let mut image = Vec::new();
        image.extend_from_slice(&fld(1, b"ImgKey12345"));
        let size = {
            let mut s = Vec::new();
            s.extend_from_slice(&fld_int(3, 640));
            s.extend_from_slice(&fld_int(4, 480));
            s
        };
        image.extend_from_slice(&fld(2, &size));
        let body = decode(5, &fld(3, &image));
        assert_eq!(body.text, "[图片]");
        assert_eq!(body.pictures[0].width, Some(640));
        assert_eq!(body.pictures[0].height, Some(480));
        // sticker type 10
        let mut sticker = Vec::new();
        sticker.extend_from_slice(&fld(4, b"StkKey12345"));
        sticker.extend_from_slice(&fld_int(400, 200));
        sticker.extend_from_slice(&fld_int(401, 100));
        let body = decode(10, &sticker);
        assert_eq!(body.text, "[表情]");
        assert_eq!(body.pictures[0].kind, AttachmentKind::Sticker);
        assert_eq!(body.pictures[0].urn.as_deref(), Some("op://lark/media/stickers/StkKey12345"));
        // file type 3
        let mut file = Vec::new();
        file.extend_from_slice(&fld(5, b"report.pdf"));
        file.extend_from_slice(&fld_int(6, 2048));
        let body = decode(3, &file);
        assert_eq!(body.text, "[文件] report.pdf");
        assert_eq!(body.pictures[0].kind, AttachmentKind::File);
        assert_eq!(body.pictures[0].size_bytes, Some(2048));
        // merge forward type 11
        let forward = {
            let mut f = Vec::new();
            f.extend_from_slice(&fld(1, b"a"));
            f.extend_from_slice(&fld(1, b"b"));
            f.extend_from_slice(&fld(3, "聊天记录".as_bytes()));
            f
        };
        let body = decode(11, &fld(600, &forward));
        assert_eq!(body.text, "[合并转发] 聊天记录 (2 条消息)");
    }

    #[test]
    fn unknown_types_degrade_to_clean_labels_never_wire_noise() {
        let body = decode(17, &fld(1, b"random wire payload"));
        assert_eq!(body.text, "红包");
        let body = decode(99, &fld(1, b"random wire payload"));
        assert_eq!(body.text, "正文暂不可用");
    }

    /// P0-4(a): protobuf-encoded nested map entries inside a type=6 system
    /// message must be recursed into and substituted (not dropped just because
    /// the wire bytes happen to be control-bearing UTF-8).
    #[test]
    fn system_message_nested_map_entries_are_recursed_and_substituted() {
        // Map entry `{1: "from_user", 2: "Alice"}` encoded as protobuf bytes:
        // 0x0a 0x09 "from_user" 0x12 0x05 "Alice" — valid UTF-8 with control
        // bytes < 0x20, so a naive UTF-8 check would skip it.
        let mut from_entry = Vec::new();
        from_entry.extend_from_slice(&fld(1, b"from_user"));
        from_entry.extend_from_slice(&fld(2, b"Alice"));
        let mut to_entry = Vec::new();
        to_entry.extend_from_slice(&fld(1, b"to_chatters"));
        to_entry.extend_from_slice(&fld(2, b"Bob"));
        // Template plus the two map entries nested in a field.
        let mut blob = Vec::new();
        blob.extend_from_slice(&fld(1, b"{from_user} invited {to_chatters} to the group."));
        blob.extend_from_slice(&fld(2, &from_entry));
        blob.extend_from_slice(&fld(2, &to_entry));
        let body = decode(6, &blob);
        assert_eq!(body.text, "Alice invited Bob to the group.", "text: {:?}", body.text);
        assert!(!body.text.contains("from_user"));
        assert!(!body.text.contains("to_chatters"));

        // Nested map entry wrapped as a repeated-message field (the shape the
        // desktop client emits for a map field with typed entries).
        let mut map_field = Vec::new();
        map_field.extend_from_slice(&fld(1, &from_entry));
        map_field.extend_from_slice(&fld(1, &to_entry));
        let mut blob2 = Vec::new();
        blob2.extend_from_slice(&fld(1, b"{from_user} invited {to_chatters} to the group."));
        blob2.extend_from_slice(&fld(3, &map_field));
        let body2 = decode(6, &blob2);
        assert_eq!(body2.text, "Alice invited Bob to the group.", "text: {:?}", body2.text);

        // Non-UTF-8 map value containing a nested `{1: value}` message.
        let mut non_utf8_value = Vec::new();
        non_utf8_value.extend_from_slice(&fld(1, "\u{5f20}\u{4e09}".as_bytes())); // 张三
        non_utf8_value.push(0xFF); // break UTF-8 validity
        let mut from_entry2 = Vec::new();
        from_entry2.extend_from_slice(&fld(1, b"from_user"));
        from_entry2.extend_from_slice(&fld(2, &non_utf8_value));
        let mut blob3 = Vec::new();
        blob3.extend_from_slice(&fld(1, b"{from_user} joined."));
        blob3.extend_from_slice(&fld(2, &from_entry2));
        let body3 = decode(6, &blob3);
        assert!(body3.text.contains("\u{5f20}\u{4e09}"), "text: {:?}", body3.text);
        assert!(body3.text.contains("joined."), "text: {:?}", body3.text);
    }

    /// P0-3: hard bounds — giant rich-text node maps, giant text and giant
    /// system string lists are capped instead of blowing memory or the frame.
    #[test]
    fn hard_bounds_cap_rich_text_nodes_text_and_system_strings() {
        // Rich text with many nodes: map entries capped at MAX_RICH_NODES.
        let mut nodes: Vec<(u64, Vec<u8>)> = Vec::new();
        for i in 0..(MAX_RICH_NODES as u64 + 500) {
            nodes.push((i + 1, text_node(&format!("x{}", i))));
        }
        let obj = rich_payload(4, "", nodes, (1..=(MAX_RICH_NODES as u64 + 500)).collect());
        let body = decode(4, &obj);
        assert!(body.text.chars().count() <= MAX_TEXT_CHARS, "chars: {}", body.text.chars().count());

        // One huge text node: emitted text capped at MAX_TEXT_CHARS.
        let huge = "y".repeat(MAX_TEXT_CHARS + 10_000);
        let obj2 = rich_payload(4, "", vec![(1, text_node(&huge))], vec![1]);
        let body2 = decode(4, &obj2);
        assert_eq!(body2.text.chars().count(), MAX_TEXT_CHARS);

        // System message with > MAX_SYSTEM_STRINGS option strings: capped, and
        // output text capped at MAX_SYSTEM_TEXT_CHARS.
        let mut sys = Vec::new();
        sys.extend_from_slice(&fld(1, b"{from_user} joined the group."));
        for i in 0..(MAX_SYSTEM_STRINGS + 50) {
            sys.extend_from_slice(&fld(2, format!("tail{i}").as_bytes()));
        }
        let body3 = decode(6, &sys);
        assert!(body3.text.chars().count() <= MAX_SYSTEM_TEXT_CHARS);

        // A 4 MiB+ blob is rejected/skipped rather than parsed.
        let mut oversized = vec![0u8; MAX_BLOB_BYTES + 1];
        oversized[0] = 0x08;
        let f = parse_fields(&oversized);
        assert!(f.is_empty(), "oversized blob must not parse");
    }

    /// P0-3: zero-copy — `Wire::Bytes` borrows directly from the source blob.
    #[test]
    fn wire_bytes_borrow_without_copying() {
        let blob = fld(1, b"hello world");
        let fields = parse_fields(&blob);
        match first(&fields, 1) {
            Some(Wire::Bytes(slice)) => {
                // The borrowed slice points INTO the source buffer, not a copy.
                let base = blob.as_ptr() as usize;
                let borrowed = slice.as_ptr() as usize;
                assert!(
                    borrowed >= base && borrowed < base + blob.len(),
                    "bytes field must borrow from the source blob"
                );
                assert_eq!(slice, b"hello world");
            }
            other => panic!("expected borrowed bytes field, got {other:?}"),
        }
    }
}


#[cfg(test)]
mod display_tests {
    use super::*;
    #[test]
    fn forward_preserves_parent_on_missing_nested_payload() {
        let mut item = vec![10, 1, b'7', 16, 11, 40, 1, 66, 0];
        let mut data = vec![194, 37, (item.len() + 2) as u8, 10, item.len() as u8];
        data.append(&mut item);
        let body = decode(11, &data);
        assert_eq!(body.forwarded.len(), 1);
        assert_eq!(body.forwarded[0]["text"], "[合并转发]");
        assert_eq!(body.forwarded[0]["timestamp_ms"], 1000);
    }
}

#[test]
fn nested_forwards_have_a_depth_limit() {
    let mut data: Vec<u8> = vec![];
    for _ in 0..6 {
        let mut item = vec![10, 1, b'7', 16, 11, 40, 1, 66, data.len() as u8];
        item.extend(data);
        data = vec![194, 37, (item.len() + 2) as u8, 10, item.len() as u8];
        data.extend(item);
    }
    let body = decode(11, &data);
    let mut entry = &body.forwarded[0];
    for _ in 1..4 {
        entry = &entry["forwarded"][0];
        assert_eq!(entry["id"], "7");
    }
    assert!(entry.get("forwarded").is_none());
}
