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

/// Extension bag: `namespace -> { field: value }`. Unknown namespaces are
/// preserved verbatim (serde_json maps are value-equality lossless).
pub type ExtBag = serde_json::Map<String, serde_json::Value>;

/// Convenience alias for a JSON object payload.
pub type JsonObject = serde_json::Map<String, serde_json::Value>;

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
        if self.driver_id.is_empty() {
            return Err("context_event.driver_id must be non-empty".into());
        }
        Ok(())
    }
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
}

// ---------------------------------------------------------------------------
// read.* RPC requests / responses (§2.4)
// ---------------------------------------------------------------------------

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

pub type ReadMessagesListResponse = Page<Message>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMessagesGetRequest {
    pub conversation_id: String,
    pub message_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMessagesGetResponse {
    pub message: Message,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadActorsSearchRequest {
    pub query: String,
    #[serde(default = "default_actor_limit")]
    pub limit: u32,
}

fn default_actor_limit() -> u32 {
    20
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadActorsSearchResponse {
    pub items: Vec<ActorRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMediaFetchRequest {
    pub media_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadMediaFetchResponse {
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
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

pub type ReadItemsQueryResponse = Page<ContextItem>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReadEventsPullRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_cursor: Option<PageCursor>,
    #[serde(default = "default_events_limit")]
    pub limit: u32,
}

fn default_events_limit() -> u32 {
    100
}

pub type ReadEventsPullResponse = Vec<ContextEvent>;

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
