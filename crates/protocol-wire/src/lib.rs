//! One Persona v2 protocol wire types.
//!
//! This crate is the Rust mirror of `@one-persona/protocol` (TypeScript / Zod).
//! Field names, optionality, URN format and error codes are kept identical so
//! the two sides can exchange JSON without a translation layer.
//!
//! Domains:
//! - [`context_read`] — Context Read Protocol v1 (§2)
//! - [`write_permission`] — Write & Permission Isolation Protocol v1 (§3)
//! - [`plugin_wire`] — Plugin Wire Protocol v1 (§4.1)
//! - [`interaction_gateway`] — Interaction Gateway Protocol v1 (§4.2)
//! - [`urn`] — `op://<source_id>/<entity>/<native_id>` addressing

pub mod context_read;
pub mod interaction_gateway;
pub mod plugin_wire;
pub mod urn;
pub mod write_permission;

pub use context_read::*;
pub use interaction_gateway::*;
pub use plugin_wire::*;
pub use urn::*;
pub use write_permission::*;
