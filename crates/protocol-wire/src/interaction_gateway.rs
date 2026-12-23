//! Interaction Gateway Protocol v1 (§4.2).
//!
//! Mirrors `packages/protocol/src/interaction-gateway.ts`: response envelope,
//! token scopes, and `/api/v1/stream` subscription + frame schemas.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TokenScope {
    #[serde(rename = "context:read")]
    ContextRead,
    #[serde(rename = "memory:read")]
    MemoryRead,
    #[serde(rename = "memory:write")]
    MemoryWrite,
    #[serde(rename = "action:propose")]
    ActionPropose,
    #[serde(rename = "action:approve")]
    ActionApprove,
    #[serde(rename = "action:policy")]
    ActionPolicy,
}

/// All grantable token scopes.
pub const TOKEN_SCOPES: &[TokenScope] = &[
    TokenScope::ContextRead,
    TokenScope::MemoryRead,
    TokenScope::MemoryWrite,
    TokenScope::ActionPropose,
    TokenScope::ActionApprove,
    TokenScope::ActionPolicy,
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvelopeError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EnvelopeMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub server_ts_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<serde_json::Map<String, Value>>,
}

/// Success envelope `{ ok: true, data, meta }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SuccessEnvelope<T> {
    pub ok: bool,
    pub data: T,
    pub meta: EnvelopeMeta,
}

impl<T> SuccessEnvelope<T> {
    pub fn new(data: T, meta: EnvelopeMeta) -> Self {
        Self {
            ok: true,
            data,
            meta,
        }
    }
}

/// Error envelope `{ ok: false, error }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorEnvelope {
    pub ok: bool,
    pub error: EnvelopeError,
}

impl ErrorEnvelope {
    pub fn new(error: EnvelopeError) -> Self {
        Self { ok: false, error }
    }
}

/// Multiplexed event stream channels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamTopic {
    Context,
    Analysis,
    Agent,
    Approval,
    Health,
}

pub const STREAM_TOPICS: &[StreamTopic] = &[
    StreamTopic::Context,
    StreamTopic::Analysis,
    StreamTopic::Agent,
    StreamTopic::Approval,
    StreamTopic::Health,
];

/// `GET /api/v1/stream?topics=...&after_seq=<n>` query contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamSubscription {
    pub topics: Vec<StreamTopic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_seq: Option<u64>,
}

impl StreamSubscription {
    pub fn validate(&self) -> Result<(), String> {
        if self.topics.is_empty() {
            return Err("stream subscription needs at least one topic".into());
        }
        let mut seen = std::collections::HashSet::new();
        for topic in &self.topics {
            if !seen.insert(*topic) {
                return Err(format!("duplicate stream topic: {topic:?}"));
            }
        }
        Ok(())
    }

    /// Parse `"topics=context,agent&after_seq=42"`. Missing `topics` means all
    /// topics (mirrors the TS `parseStreamSubscription`).
    pub fn parse_query(query: &str) -> Result<Self, String> {
        let mut topics: Option<Vec<StreamTopic>> = None;
        let mut after_seq: Option<u64> = None;
        for pair in query.split('&').filter(|p| !p.is_empty()) {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            match key {
                "topics" => {
                    let mut parsed = Vec::new();
                    for raw in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                        parsed.push(parse_topic(raw)?);
                    }
                    topics = Some(parsed);
                }
                "after_seq" if !value.trim().is_empty() => {
                    let parsed: u64 = value
                        .trim()
                        .parse()
                        .map_err(|_| format!("after_seq must be an integer, got {value:?}"))?;
                    after_seq = Some(parsed);
                }
                _ => {}
            }
        }
        let subscription = Self {
            topics: topics.unwrap_or_else(|| STREAM_TOPICS.to_vec()),
            after_seq,
        };
        subscription.validate()?;
        Ok(subscription)
    }
}

fn parse_topic(raw: &str) -> Result<StreamTopic, String> {
    match raw {
        "context" => Ok(StreamTopic::Context),
        "analysis" => Ok(StreamTopic::Analysis),
        "agent" => Ok(StreamTopic::Agent),
        "approval" => Ok(StreamTopic::Approval),
        "health" => Ok(StreamTopic::Health),
        other => Err(format!("unknown stream topic: {other:?}")),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamFrameType {
    Event,
    Heartbeat,
    Error,
    ResyncRequired,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamFrame {
    #[serde(rename = "type")]
    pub frame_type: StreamFrameType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<StreamTopic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub frame_id: String,
    pub timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<EnvelopeError>,
}

/// Standard gateway error codes (envelope `error.code`).
pub const GATEWAY_ERROR_CODES: &[&str] = &[
    "unauthorized",
    "forbidden",
    "not_found",
    "invalid_request",
    "rate_limited",
    "conflict",
    "internal_error",
];
