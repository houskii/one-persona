//! One Persona v2 L4 context gateway core (`op-contextd`).
//!
//! Modules:
//! - [`storage`] — SQLite WAL event store, FTS5 memory index, approvals and
//!   the idempotent send ledger.
//! - [`policy`] — four-layer permission & policy engine (`source_id` binding
//!   registry, plugin manifest gate, write policy `deny`/`confirm`/`allow_whitelist`,
//!   approval workflow and the global `gui_mutex`).
//! - [`plugin_host`] — NDJSON JSON-RPC 2.0 stdio plugin host.
//! - [`server`] — Unix Domain Socket JSON-RPC 2.0 server exposing the gateway.

pub mod plugin_host;
pub mod policy;
pub mod server;
pub mod storage;

pub use plugin_host::{PluginHost, PluginInstance, PluginStatus};
pub use policy::{ContextdState, RequestError};
pub use server::run_server;
pub use storage::{open_state_dir, Store, StorageError};
