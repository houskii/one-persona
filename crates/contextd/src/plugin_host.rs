//! NDJSON JSON-RPC 2.0 stdio plugin host.
//!
//! Spawns plugin processes declared by `one-persona-plugin.json` manifests,
//! performs the `plugin.initialize` handshake, multiplexes concurrent outbound
//! requests by JSON-RPC `id`, routes inbound `event.emit` notifications into
//! the gateway event store, polls `plugin.health`, and performs a graceful
//! `plugin.shutdown` (+ kill) on drop.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use protocol_wire::{
    json_rpc_error_codes, PluginHealth, PluginManifest, PluginRuntime,
};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, Mutex};

#[derive(Debug, Error)]
pub enum PluginHostError {
    #[error("invalid manifest: {0}")]
    InvalidManifest(String),
    #[error("failed to spawn plugin: {0}")]
    Spawn(String),
    #[error("plugin rpc error ({code}): {message}")]
    Rpc { code: i64, message: String },
    #[error("plugin transport closed")]
    Closed,
    #[error("plugin request timed out after {0:?}")]
    Timeout(Duration),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl PluginHostError {
    pub fn rpc_code(&self) -> i64 {
        match self {
            PluginHostError::Rpc { code, .. } => *code,
            _ => json_rpc_error_codes::INTERNAL_ERROR,
        }
    }
}

type Pending = HashMap<i64, oneshot::Sender<Result<Value, PluginHostError>>>;

/// Notification handler invoked for inbound `event.emit` notifications.
pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;

/// A running plugin process plus its JSON-RPC multiplexer.
pub struct PluginInstance {
    pub manifest: PluginManifest,
    next_id: AtomicI64,
    pending: Arc<Mutex<Pending>>,
    writer: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Option<Child>>>,
    closed: Arc<AtomicU64>,
    /// Per-request timeout in milliseconds (default 10_000).
    request_timeout_ms: AtomicU64,
    pub status: PluginStatus,
}

use std::sync::atomic::AtomicBool;

/// Live status snapshot surfaced by `gateway.plugins.list`.
#[derive(Debug, Clone)]
pub struct PluginStatus {
    pub health: PluginHealth,
    pub alive: Arc<AtomicBool>,
}

impl Drop for PluginInstance {
    fn drop(&mut self) {
        // Best-effort kill of the child process. Graceful `plugin.shutdown`
        // is done explicitly by the host before dropping.
        if let Ok(mut guard) = self.child.try_lock() {
            if let Some(child) = guard.as_mut() {
                let _ = child.start_kill();
            }
        }
    }
}

impl PluginInstance {
    pub fn id(&self) -> &str {
        &self.manifest.id
    }

    pub fn is_alive(&self) -> bool {
        self.status.alive.load(Ordering::SeqCst)
    }

    fn request_timeout(&self) -> Duration {
        Duration::from_millis(self.request_timeout_ms.load(Ordering::SeqCst))
    }

    /// Override the per-request timeout (milliseconds).
    pub fn set_request_timeout_ms(&self, ms: u64) {
        self.request_timeout_ms.store(ms, Ordering::SeqCst);
    }

    /// Send one outbound JSON-RPC request and await its response.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, PluginHostError> {
        if !self.is_alive() {
            return Err(PluginHostError::Closed);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            pending.insert(id, tx);
        }
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let write_result = {
            let mut writer = self.writer.lock().await;
            let mut line = serde_json::to_vec(&frame)
                .map_err(|e| PluginHostError::Rpc { code: json_rpc_error_codes::INTERNAL_ERROR, message: e.to_string() })?;
            line.push(b'\n');
            writer.write_all(&line).await
        };
        if let Err(err) = write_result {
            let mut pending = self.pending.lock().await;
            pending.remove(&id);
            return Err(PluginHostError::Io(err));
        }
        let timeout = self.request_timeout();
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => {
                let mut pending = self.pending.lock().await;
                pending.remove(&id);
                Err(PluginHostError::Closed)
            }
            Err(_) => {
                let mut pending = self.pending.lock().await;
                pending.remove(&id);
                Err(PluginHostError::Timeout(timeout))
            }
        }
    }

    /// Send a JSON-RPC notification (no id, no response expected).
    pub async fn notify(&self, method: &str, params: Value) -> Result<(), PluginHostError> {
        let frame = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        let mut writer = self.writer.lock().await;
        let mut line = serde_json::to_vec(&frame).map_err(|e| PluginHostError::Rpc {
            code: json_rpc_error_codes::INTERNAL_ERROR,
            message: e.to_string(),
        })?;
        line.push(b'\n');
        writer.write_all(&line).await.map_err(PluginHostError::Io)
    }

    /// Poll `plugin.health`.
    pub async fn health(&self) -> Result<PluginHealth, PluginHostError> {
        let result = self.call("plugin.health", json!({})).await?;
        let health: PluginHealth = serde_json::from_value(result).map_err(|e| {
            PluginHostError::Rpc {
                code: json_rpc_error_codes::INTERNAL_ERROR,
                message: format!("invalid health payload: {e}"),
            }
        })?;
        Ok(health)
    }

    /// Run `plugin.shutdown` then kill the process. Idempotent.
    pub async fn shutdown(&self, grace: Duration) -> Result<(), PluginHostError> {
        if self.is_alive() {
            let _ = tokio::time::timeout(grace, self.call("plugin.shutdown", json!({}))).await;
        }
        self.status.alive.store(false, Ordering::SeqCst);
        // Fail any still-pending requests.
        {
            let mut pending = self.pending.lock().await;
            pending.clear();
        }
        let mut child_guard = self.child.lock().await;
        if let Some(mut child) = child_guard.take() {
            match child.try_wait() {
                Ok(Some(_)) => { /* already exited */ }
                _ => {
                    let _ = child.start_kill();
                    let _ = tokio::time::timeout(grace, child.wait()).await;
                }
            }
        }
        self.closed.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

/// Owns all running plugins, indexed by plugin id.
pub struct PluginHost {
    instances: Vec<Arc<PluginInstance>>,
    by_id: HashMap<String, Arc<PluginInstance>>,
}

impl Default for PluginHost {
    fn default() -> Self {
        Self::new()
    }
}

impl PluginHost {
    pub fn new() -> Self {
        Self {
            instances: Vec::new(),
            by_id: HashMap::new(),
        }
    }

    pub fn get(&self, id: &str) -> Option<Arc<PluginInstance>> {
        self.by_id.get(id).cloned()
    }

    pub fn instances(&self) -> &[Arc<PluginInstance>] {
        &self.instances
    }

    /// Register an already-started instance.
    pub fn insert(&mut self, instance: Arc<PluginInstance>) {
        self.by_id
            .insert(instance.manifest.id.clone(), instance.clone());
        self.instances.push(instance);
    }

    /// Start a plugin from its manifest, running the `plugin.initialize`
    /// handshake. `event_sink` receives `event.emit` notification params.
    pub async fn start_plugin(
        manifest: PluginManifest,
        config: Value,
        data_dir: &Path,
        event_sink: EventSink,
    ) -> Result<Arc<PluginInstance>, PluginHostError> {
        manifest
            .validate()
            .map_err(PluginHostError::InvalidManifest)?;
        let mut command = match &manifest.runtime {
            PluginRuntime::Stdio { command, env } => {
                let mut cmd = Command::new(&command[0]);
                cmd.args(&command[1..]);
                if let Some(env) = env {
                    cmd.envs(env);
                }
                cmd
            }
            PluginRuntime::UnixSocket { .. } => {
                return Err(PluginHostError::InvalidManifest(
                    "unix_socket plugin runtime is not supported by the stdio host".into(),
                ));
            }
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|e| PluginHostError::Spawn(format!("spawn failed: {e}")))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| PluginHostError::Spawn("plugin has no stdin pipe".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| PluginHostError::Spawn("plugin has no stdout pipe".into()))?;

        let pending: Arc<Mutex<Pending>> = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let reader_alive = alive.clone();
        let reader_pending = pending.clone();
        let event_sink_clone = event_sink.clone();

        // Reader task: NDJSON frames from plugin stdout, bounded to
        // `MAX_PLUGIN_FRAME_BYTES` per frame (P0-4).
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            loop {
                let line = match read_bounded_frame(&mut reader).await {
                    Ok(Some(line)) => line,
                    Ok(None) | Err(_) => break,
                };
                {
                    {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let frame: Value = match serde_json::from_str(trimmed) {
                            Ok(v) => v,
                            Err(_) => continue,
                        };
                        // Response to an outbound request?
                        if let Some(id) = frame.get("id").and_then(|v| v.as_i64()) {
                            let tx = {
                                let mut pending = reader_pending.lock().await;
                                pending.remove(&id)
                            };
                            if let Some(tx) = tx {
                                let outcome = if let Some(error) = frame.get("error") {
                                    let code = error
                                        .get("code")
                                        .and_then(|c| c.as_i64())
                                        .unwrap_or(json_rpc_error_codes::INTERNAL_ERROR);
                                    let message = error
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("plugin error")
                                        .to_string();
                                    Err(PluginHostError::Rpc { code, message })
                                } else {
                                    Ok(frame.get("result").cloned().unwrap_or(Value::Null))
                                };
                                let _ = tx.send(outcome);
                            }
                            continue;
                        }
                        // Notification from the plugin (e.g. event.emit).
                        if let Some(method) = frame.get("method").and_then(|m| m.as_str()) {
                            if method == "event.emit" {
                                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                                (event_sink_clone)(params);
                            }
                        }
                    }
                }
            }
            reader_alive.store(false, Ordering::SeqCst);
            let mut pending = reader_pending.lock().await;
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err(PluginHostError::Closed));
            }
        });

        let instance = Arc::new(PluginInstance {
            manifest,
            next_id: AtomicI64::new(1),
            pending,
            writer: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(Some(child))),
            closed: Arc::new(AtomicU64::new(0)),
            request_timeout_ms: AtomicU64::new(plugin_init_timeout_ms()),
            status: PluginStatus {
                health: PluginHealth {
                    status: protocol_wire::HealthStatus::Starting,
                    message: None,
                    checked_at_ms: None,
                    details: None,
                },
                alive,
            },
        });

        // Handshake: plugin.initialize with protocol_version, config and data_dir.
        // Cold-decrypting large (>500 MB) IM SQLCipher databases under throttled
        // LaunchAgent I/O can take more than 10s, so `plugin.initialize` uses a
        // dedicated 60s default timeout before tightening to 10s for steady-state RPCs.
        let init_params = json!({
            "protocol_version": "1.0",
            "config": config,
            "data_dir": data_dir.to_string_lossy(),
            "capabilities": instance.manifest.capabilities,
        });
        match instance.call("plugin.initialize", init_params).await {
            Ok(_) => {
                instance.set_request_timeout_ms(DEFAULT_REQUEST_TIMEOUT_MS);
            }
            Err(err) => {
                let _ = instance.shutdown(Duration::from_millis(500)).await;
                return Err(err);
            }
        }
        Ok(instance)
    }
}

const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_INIT_TIMEOUT_MS: u64 = 60_000;

fn plugin_init_timeout_ms() -> u64 {
    std::env::var("ONE_PERSONA_PLUGIN_INIT_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|ms| *ms >= 1_000)
        .unwrap_or(DEFAULT_INIT_TIMEOUT_MS)
}

/// P0-4: max NDJSON frame size from plugin stdout (bytes, excluding newline).
pub const MAX_PLUGIN_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Read one newline-terminated frame from `reader`, bounded to
/// [`MAX_PLUGIN_FRAME_BYTES`]. Returns `Ok(None)` on EOF or when a frame
/// exceeds the limit (the oversized frame is discarded and the reader stops).
async fn read_bounded_frame<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<String>, std::io::Error> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        let newline_pos = available.iter().position(|b| *b == b'\n');
        let chunk = match newline_pos {
            Some(pos) => &available[..=pos],
            None => available,
        };
        if buf.len() + chunk.len() > MAX_PLUGIN_FRAME_BYTES + 1 {
            return Ok(None); // oversized frame -> drop and stop reading
        }
        buf.extend_from_slice(chunk);
        let consumed = chunk.len();
        reader.consume(consumed);
        if newline_pos.is_some() {
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
    }
}

/// Convenience wrapper used by the server: parse manifest JSON, gate it and
/// start the process.
pub async fn load_manifest(path: &Path) -> Result<PluginManifest, PluginHostError> {
    let raw = std::fs::read_to_string(path).map_err(PluginHostError::Io)?;
    let manifest: PluginManifest = serde_json::from_str(&raw).map_err(|e| {
        PluginHostError::InvalidManifest(format!("invalid plugin manifest json: {e}"))
    })?;
    manifest
        .validate()
        .map_err(PluginHostError::InvalidManifest)?;
    Ok(manifest)
}

/// Unused import guard for `mpsc` (kept for future channel-based sinks).
#[allow(dead_code)]
fn _unused(_tx: mpsc::UnboundedSender<Value>) {}
