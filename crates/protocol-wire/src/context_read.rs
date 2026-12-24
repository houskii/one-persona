//! Context Read Protocol v1 (§2 of docs/protocols/v2-protocol-and-plan.md).
//!
//! Field names match `packages/protocol/src/context-read.ts`. `ext` is kept as
//! an arbitrary JSON map so unknown extension namespaces round-trip losslessly.

use serde::{Deserialize, Serialize};

use crate::urn::Urn;

/// Tri-state for schema fields written `x?: T | null`: distinguishes an
/// absent key (TS `undefined`) from an explicit `null`. Zod/JSON round-trips
/// preserve both, so the Rust wire type does too.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum NullableUrn {
    #[default]
    Absent,
    Null,
    Present(Urn),
}

impl NullableUrn {
    pub fn is_absent(&self) -> bool {
        matches!(self, NullableUrn::Absent)
    }
    pub fn as_urn(&self) -> Option<&Urn> {
        match self {
            NullableUrn::Present(urn) => Some(urn),
            _ => None,
        }
    }
}

impl From<Option<Urn>> for NullableUrn {
    fn from(value: Option<Urn>) -> Self {
        match value {
            Some(urn) => NullableUrn::Present(urn),
            None => NullableUrn::Null,
        }
    }
}

// Manual serde so that Absent omits the key entirely, Null writes `null`, and
// Present writes the URN string.
impl Serialize for NullableUrn {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            NullableUrn::Absent | NullableUrn::Null => serializer.serialize_none(),
            NullableUrn::Present(urn) => urn.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for NullableUrn {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let opt = Option::<Urn>::deserialize(deserializer)?;
        Ok(match opt {
            Some(urn) => NullableUrn::Present(urn),
            None => NullableUrn::Null,
        })
    }
}

/// Convenience alias for a JSON object payload.
pub type JsonObject = serde_json::Map<String, serde_json::Value>;

/// Extension bag: `namespace -> { field: value }`.
///
/// Mirrors TS `ExtBagSchema` (`Record<string, Record<string, unknown>>`):
/// every namespace value MUST be a JSON object. Unknown namespace names are
/// preserved verbatim (value-equality lossless), but a non-object value such
/// as `{"demo": "not-an-object"}` fails deserialization exactly like TS.
pub type ExtBag = std::collections::BTreeMap<String, JsonObject>;

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ActorRef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_bot: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<ExtBag>,
}

impl ActorRef {
    /// Basic structural validation (mirrors Zod's `id: min(1)`).
    pub fn validate(&self) -> Result<(), String> {
        if self.id.is_empty() {
            return Err("actor.id must be non-empty".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    File,
    Audio,
    Video,
    Sticker,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AttachmentRef {
    pub id: String,
    pub kind: AttachmentKind,
    /// Canonical media URN (`op://<source>/media/<bucket>/<key>`) fetched via
    /// `read.media.fetch`; omitted when the attachment is not fetchable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urn: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub fetchable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextItemKind {
    Message,
    Conversation,
    Document,
    Event,
    Issue,
    Memory,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextItem {
    pub urn: Urn,
    pub source_id: String,
    pub kind: ContextItemKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub text: String,
    pub timestamp_ms: u64,
    pub actors: Vec<ActorRef>,
    #[serde(default, skip_serializing_if = "NullableUrn::is_absent")]
    pub parent_urn: NullableUrn,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<ExtBag>,
}

impl ContextItem {
    pub fn validate(&self) -> Result<(), String> {
        if self.source_id.is_empty() {
            return Err("context_item.source_id must be non-empty".into());
        }
        for actor in &self.actors {
            actor.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    Dm,
    Group,
    Channel,
    Bot,
    Thread,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteMode {
    None,
    Confirm,
    Whitelist,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversationCapabilities {
    pub can_read: bool,
    pub can_write: bool,
    pub write_mode: WriteMode,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Conversation {
    pub urn: Urn,
    pub source_id: String,
    pub native_id: String,
    pub title: String,
    pub kind: ConversationKind,
    pub updated_at_ms: u64,
    pub unread_count: u64,
    pub muted: bool,
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    pub capabilities: ConversationCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<ExtBag>,
}

impl Conversation {
    pub fn validate(&self) -> Result<(), String> {
        if self.source_id.is_empty() {
            return Err("conversation.source_id must be non-empty".into());
        }
        if self.native_id.is_empty() {
            return Err("conversation.native_id must be non-empty".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageContentType {
    Text,
    RichText,
    Image,
    File,
    Audio,
    Video,
    Card,
    System,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageStatus {
    Normal,
    Edited,
    Recalled,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub urn: Urn,
    pub conversation_urn: Urn,
    pub source_id: String,
    pub native_id: String,
    pub sender: ActorRef,
    pub is_mine: bool,
    pub timestamp_ms: u64,
    pub content_type: MessageContentType,
    pub text: String,
    #[serde(default, skip_serializing_if = "NullableUrn::is_absent")]
    pub reply_to_urn: NullableUrn,
    #[serde(default, skip_serializing_if = "NullableUrn::is_absent")]
    pub thread_urn: NullableUrn,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<AttachmentRef>>,
    pub status: MessageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<ExtBag>,
}

impl Message {
    pub fn validate(&self) -> Result<(), String> {
        if self.source_id.is_empty() {
            return Err("message.source_id must be non-empty".into());
        }
        if self.native_id.is_empty() {
            return Err("message.native_id must be non-empty".into());
        }
        self.sender.validate()?;
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextEventType {
    #[serde(rename = "message.created")]
    MessageCreated,
    #[serde(rename = "message.updated")]
    MessageUpdated,
    #[serde(rename = "conversation.updated")]
    ConversationUpdated,
    #[serde(rename = "item.upserted")]
    ItemUpserted,
    #[serde(rename = "driver.health")]
    DriverHealth,
    #[serde(rename = "action.state_changed")]
    ActionStateChanged,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextEvent {
    /// Gateway-assigned globally monotonic sequence number.
    pub seq: u64,
    pub event_id: String,
    pub source_id: String,
    pub driver_id: String,
    #[serde(rename = "type")]
    pub event_type: ContextEventType,
    pub timestamp_ms: u64,
    pub payload: JsonObject,
}

impl ContextEvent {
    pub fn validate(&self) -> Result<(), String> {
        if self.event_id.is_empty() {
            return Err("context_event.event_id must be non-empty".into());
        }
        if self.source_id.is_empty() {
            return Err("context_event.source_id must be non-empty".into());
        }
        if self.driver_id.is_empty() {
            return Err("context_event.driver_id must be non-empty".into());
        }
        Ok(())
    }
}

/// Validate that a batch of events carries strictly increasing `seq` values
/// (`events[i].seq > events[i - 1].seq`). Mirrors the TS
/// `validateEventSequence` helper; used by the gateway before persisting a
/// pulled batch so `after_seq` replay is lossless.
pub fn validate_event_sequence(events: &[ContextEvent]) -> Result<(), String> {
    for pair in events.windows(2) {
        let previous = &pair[0];
        let current = &pair[1];
        if current.seq <= previous.seq {
            return Err(format!(
                "context_event seq must be strictly increasing: {} followed by {}",
                previous.seq, current.seq
            ));
        }
    }
    Ok(())
}

/// Opaque pagination cursor (non-empty string).
pub type PageCursor = String;

/// Standard paged response envelope `{ items, next_cursor, has_more }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<PageCursor>,
    pub has_more: bool,
}

impl<T> Page<T> {
    pub fn new(items: Vec<T>, next_cursor: Option<PageCursor>, has_more: bool) -> Self {
        Self {
            items,
            next_cursor,
            has_more,
        }
    }

    /// TS `next_cursor: PageCursorSchema.nullable().optional()` where
    /// `PageCursorSchema = z.string().min(1)`: a present cursor must be
    /// non-empty (`Some("")` is rejected; `None` is fine).
    pub fn validate_cursor(&self) -> Result<(), String> {
        if let Some(next_cursor) = &self.next_cursor {
            if next_cursor.is_empty() {
                return Err("page.next_cursor must be non-empty when present".into());
            }
        }
        Ok(())
    }

    /// Validate the cursor and run `item_validator` over every item.
    pub fn validate_with(
        &self,
        item_validator: &dyn Fn(&T) -> Result<(), String>,
    ) -> Result<(), String> {
        self.validate_cursor()?;
        for (index, item) in self.items.iter().enumerate() {
            item_validator(item).map_err(|e| format!("page.items[{index}]: {e}"))?;
        }
        Ok(())
    }
}

/// Reject `Some("")` for an optional cursor field (TS `z.string().min(1)`).
fn check_optional_cursor(cursor: &Option<PageCursor>, what: &str) -> Result<(), String> {
    if let Some(value) = cursor {
        if value.is_empty() {
            return Err(format!("{what} must be non-empty when present"));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// read.* RPC requests / responses (§2.4)
// ---------------------------------------------------------------------------

fn check_limit(limit: u32, max: u32, what: &str) -> Result<(), String> {
    if !(1..=max).contains(&limit) {
        return Err(format!("{what}.limit must be in 1..={max}, got {limit}"));
    }
    Ok(())
}

fn check_non_empty(value: &str, what: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("{what} must be non-empty"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadConversationsListRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ConversationKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<PageCursor>,
    #[serde(default = "default_limit")]
    pub limit: u32,
}

impl ReadConversationsListRequest {
    /// TS `limit: int().min(1).max(500).default(50)` and `cursor: min(1)`.
    pub fn validate(&self) -> Result<(), String> {
        check_limit(self.limit, 500, "read.conversations.list")?;
        check_optional_cursor(&self.cursor, "read.conversations.list.cursor")
    }
}

fn default_limit() -> u32 {
    50
}

pub type ReadConversationsListResponse = Page<Conversation>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMessagesListRequest {
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_cursor: Option<PageCursor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_cursor: Option<PageCursor>,
    #[serde(default = "default_limit")]
    pub limit: u32,
}

impl ReadMessagesListRequest {
    /// TS: non-empty `conversation_id`, `limit` 1..=500, and `before_cursor`
    /// and `after_cursor` are mutually exclusive.
    pub fn validate(&self) -> Result<(), String> {
        check_non_empty(&self.conversation_id, "read.messages.list.conversation_id")?;
        check_limit(self.limit, 500, "read.messages.list")?;
        check_optional_cursor(&self.before_cursor, "read.messages.list.before_cursor")?;
        check_optional_cursor(&self.after_cursor, "read.messages.list.after_cursor")?;
        if self.before_cursor.is_some() && self.after_cursor.is_some() {
            return Err(
                "read.messages.list: before_cursor and after_cursor are mutually exclusive".into(),
            );
        }
        Ok(())
    }
}

pub type ReadMessagesListResponse = Page<Message>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMessagesGetRequest {
    pub conversation_id: String,
    pub message_id: String,
}

impl ReadMessagesGetRequest {
    pub fn validate(&self) -> Result<(), String> {
        check_non_empty(&self.conversation_id, "read.messages.get.conversation_id")?;
        check_non_empty(&self.message_id, "read.messages.get.message_id")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMessagesGetResponse {
    pub message: Message,
}

impl ReadMessagesGetResponse {
    pub fn validate(&self) -> Result<(), String> {
        self.message.validate()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadActorsSearchRequest {
    pub query: String,
    #[serde(default = "default_actor_limit")]
    pub limit: u32,
}

impl ReadActorsSearchRequest {
    /// TS `limit: int().min(1).max(100).default(20)`.
    pub fn validate(&self) -> Result<(), String> {
        check_limit(self.limit, 100, "read.actors.search")
    }
}

fn default_actor_limit() -> u32 {
    20
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadActorsSearchResponse {
    pub items: Vec<ActorRef>,
}

impl ReadActorsSearchResponse {
    pub fn validate(&self) -> Result<(), String> {
        for actor in &self.items {
            actor.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMediaFetchRequest {
    pub media_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
}

impl ReadMediaFetchRequest {
    /// TS: `media_ref: min(1)`; `max_bytes: int().min(1)` when present.
    pub fn validate(&self) -> Result<(), String> {
        check_non_empty(&self.media_ref, "read.media.fetch.media_ref")?;
        if let Some(max_bytes) = self.max_bytes {
            if max_bytes < 1 {
                return Err("read.media.fetch.max_bytes must be >= 1".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMediaFetchResponse {
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

impl ReadMediaFetchResponse {
    /// TS: non-empty `mime_type`; `data_base64` or `local_path` must be present.
    pub fn validate(&self) -> Result<(), String> {
        check_non_empty(&self.mime_type, "read.media.fetch.mime_type")?;
        if self.data_base64.is_none() && self.local_path.is_none() {
            return Err(
                "read.media.fetch response needs data_base64 or local_path".into(),
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadItemsQueryRequest {
    #[serde(default)]
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kinds: Option<Vec<ContextItemKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<PageCursor>,
    #[serde(default = "default_limit")]
    pub limit: u32,
}

impl ReadItemsQueryRequest {
    /// TS `limit: int().min(1).max(500).default(50)` and `cursor: min(1)`.
    pub fn validate(&self) -> Result<(), String> {
        check_limit(self.limit, 500, "read.items.query")?;
        check_optional_cursor(&self.cursor, "read.items.query.cursor")
    }
}

pub type ReadItemsQueryResponse = Page<ContextItem>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadEventsPullRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_cursor: Option<PageCursor>,
    #[serde(default = "default_events_limit")]
    pub limit: u32,
}

impl ReadEventsPullRequest {
    /// TS `limit: int().min(1).max(1000).default(100)` and
    /// `after_cursor: PageCursorSchema.nullable().optional()` (min(1)).
    pub fn validate(&self) -> Result<(), String> {
        check_limit(self.limit, 1000, "read.events.pull")?;
        check_optional_cursor(&self.after_cursor, "read.events.pull.after_cursor")
    }
}

fn default_events_limit() -> u32 {
    100
}

pub type ReadEventsPullResponse = Vec<ContextEvent>;

/// Validate a `read.events.pull` response: every event is well-formed and the
/// batch has strictly increasing `seq`.
pub fn validate_events_pull_response(events: &[ContextEvent]) -> Result<(), String> {
    for event in events {
        event.validate()?;
    }
    validate_event_sequence(events)
}

/// Method name registry for the Context Read Protocol v1.
pub const CONTEXT_READ_METHODS: &[&str] = &[
    "read.conversations.list",
    "read.messages.list",
    "read.messages.get",
    "read.actors.search",
    "read.media.fetch",
    "read.items.query",
    "read.events.pull",
];

#[cfg(test)]
mod tests {
    use super::*;

    fn event(seq: u64) -> ContextEvent {
        ContextEvent {
            seq,
            event_id: format!("evt_{seq}"),
            source_id: "demo-im".into(),
            driver_id: "driver".into(),
            event_type: ContextEventType::MessageCreated,
            timestamp_ms: seq * 1000,
            payload: JsonObject::new(),
        }
    }

    #[test]
    fn event_sequence_must_be_strictly_increasing() {
        assert!(validate_event_sequence(&[]).is_ok());
        assert!(validate_event_sequence(&[event(1)]).is_ok());
        assert!(validate_event_sequence(&[event(1), event(2), event(5)]).is_ok());

        assert!(validate_event_sequence(&[event(1), event(1)]).is_err());
        assert!(validate_event_sequence(&[event(2), event(1)]).is_err());
        assert!(validate_event_sequence(&[event(1), event(3), event(2)]).is_err());
    }

    #[test]
    fn context_event_rejects_empty_source_id() {
        let mut ev = event(1);
        assert!(ev.validate().is_ok());
        ev.source_id = String::new();
        assert!(ev.validate().is_err(), "empty source_id must be rejected");

        let mut empty_event_id = event(1);
        empty_event_id.event_id = String::new();
        assert!(empty_event_id.validate().is_err());

        let mut empty_driver_id = event(1);
        empty_driver_id.driver_id = String::new();
        assert!(empty_driver_id.validate().is_err());
    }

    #[test]
    fn requests_reject_empty_cursor_strings() {
        // read.conversations.list
        let mut conv = ReadConversationsListRequest {
            query: None,
            kind: None,
            cursor: None,
            limit: 50,
        };
        assert!(conv.validate().is_ok());
        conv.cursor = Some(String::new());
        assert!(conv.validate().is_err(), "Some(\"\") cursor must be rejected");
        conv.cursor = Some("c-1".into());
        assert!(conv.validate().is_ok());

        // read.messages.list
        let mut msg = ReadMessagesListRequest {
            conversation_id: "c1".into(),
            before_cursor: None,
            after_cursor: None,
            limit: 50,
        };
        assert!(msg.validate().is_ok());
        msg.before_cursor = Some(String::new());
        assert!(msg.validate().is_err(), "Some(\"\") before_cursor must be rejected");
        msg.before_cursor = None;
        msg.after_cursor = Some(String::new());
        assert!(msg.validate().is_err(), "Some(\"\") after_cursor must be rejected");
        msg.after_cursor = Some("a-1".into());
        assert!(msg.validate().is_ok());

        // read.items.query
        let mut items = ReadItemsQueryRequest {
            query: String::new(),
            kinds: None,
            since_ms: None,
            cursor: None,
            limit: 50,
        };
        assert!(items.validate().is_ok());
        items.cursor = Some(String::new());
        assert!(items.validate().is_err(), "Some(\"\") cursor must be rejected");

        // read.events.pull
        let mut events = ReadEventsPullRequest {
            after_cursor: None,
            limit: 100,
        };
        assert!(events.validate().is_ok());
        events.after_cursor = Some(String::new());
        assert!(events.validate().is_err(), "Some(\"\") after_cursor must be rejected");
        events.after_cursor = Some("c-9".into());
        assert!(events.validate().is_ok());
    }

    #[test]
    fn page_validate_cursor_and_validate_with() {
        let ok: Page<u32> = Page::new(vec![1, 2], Some("next".into()), true);
        assert!(ok.validate_cursor().is_ok());
        assert!(ok.validate_with(&|_| Ok(())).is_ok());

        let no_cursor: Page<u32> = Page::new(vec![], None, false);
        assert!(no_cursor.validate_cursor().is_ok());

        let empty_cursor: Page<u32> = Page::new(vec![], Some(String::new()), false);
        assert!(
            empty_cursor.validate_cursor().is_err(),
            "Some(\"\") next_cursor must be rejected"
        );

        // validate_with propagates item validation failures with an index.
        let bad_items: Page<u32> = Page::new(vec![1, 2, 3], None, false);
        let err = bad_items
            .validate_with(&|n| {
                if *n == 2 {
                    Err("bad item".into())
                } else {
                    Ok(())
                }
            })
            .unwrap_err();
        assert!(err.contains("items[1]"), "got: {err}");

        // validate_with also checks the cursor first.
        let bad_cursor: Page<u32> = Page::new(vec![1], Some(String::new()), true);
        assert!(bad_cursor.validate_with(&|_| Ok(())).is_err());
    }

    #[test]
    fn conversations_list_limit_bounds() {
        let mut req = ReadConversationsListRequest {
            query: None,
            kind: None,
            cursor: None,
            limit: 50,
        };
        assert!(req.validate().is_ok());
        req.limit = 0;
        assert!(req.validate().is_err());
        req.limit = 501;
        assert!(req.validate().is_err());
        req.limit = 500;
        assert!(req.validate().is_ok());
    }

    #[test]
    fn messages_list_validates_cursor_exclusivity_and_limit() {
        let mut req = ReadMessagesListRequest {
            conversation_id: "c1".into(),
            before_cursor: None,
            after_cursor: None,
            limit: 50,
        };
        assert!(req.validate().is_ok());

        req.conversation_id = String::new();
        assert!(req.validate().is_err());
        req.conversation_id = "c1".into();

        req.before_cursor = Some("b".into());
        req.after_cursor = Some("a".into());
        assert!(req.validate().is_err(), "both cursors must be rejected");
        req.after_cursor = None;
        assert!(req.validate().is_ok());

        req.limit = 0;
        assert!(req.validate().is_err());
        req.limit = 501;
        assert!(req.validate().is_err());
    }

    #[test]
    fn messages_get_and_media_fetch_validate_non_empty() {
        let mut get = ReadMessagesGetRequest {
            conversation_id: String::new(),
            message_id: "m1".into(),
        };
        assert!(get.validate().is_err());
        get.conversation_id = "c1".into();
        assert!(get.validate().is_ok());
        get.message_id = String::new();
        assert!(get.validate().is_err());

        let mut media = ReadMediaFetchRequest {
            media_ref: String::new(),
            max_bytes: None,
        };
        assert!(media.validate().is_err());
        media.media_ref = "m".into();
        assert!(media.validate().is_ok());
        media.max_bytes = Some(0);
        assert!(media.validate().is_err());
    }

    #[test]
    fn media_fetch_response_needs_data_or_local_path() {
        let mut resp = ReadMediaFetchResponse {
            mime_type: "image/png".into(),
            data_base64: None,
            local_path: None,
            size_bytes: Some(123),
        };
        assert!(resp.validate().is_err());
        resp.local_path = Some("/tmp/x".into());
        assert!(resp.validate().is_ok());
        resp.local_path = None;
        resp.data_base64 = Some("AAAA".into());
        assert!(resp.validate().is_ok());

        resp.mime_type = String::new();
        assert!(resp.validate().is_err());
    }

    #[test]
    fn remaining_rpc_limit_bounds() {
        let actors = |limit| ReadActorsSearchRequest {
            query: String::new(),
            limit,
        };
        assert!(actors(1).validate().is_ok());
        assert!(actors(100).validate().is_ok());
        assert!(actors(101).validate().is_err());
        assert!(actors(0).validate().is_err());

        let items = |limit| ReadItemsQueryRequest {
            query: String::new(),
            kinds: None,
            since_ms: None,
            cursor: None,
            limit,
        };
        assert!(items(1).validate().is_ok());
        assert!(items(500).validate().is_ok());
        assert!(items(501).validate().is_err());

        let events = |limit| ReadEventsPullRequest {
            after_cursor: None,
            limit,
        };
        assert!(events(1).validate().is_ok());
        assert!(events(1000).validate().is_ok());
        assert!(events(1001).validate().is_err());
    }
}
