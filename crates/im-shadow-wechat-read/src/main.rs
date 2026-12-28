//! `im-shadow-wechat-read` — stdio read driver for the WeChat source.
//!
//! Speaks the One Persona Plugin Wire Protocol v1 NDJSON JSON-RPC 2.0 subset on
//! stdin/stdout: `plugin.initialize`, `plugin.health`, `plugin.shutdown`,
//! `read.conversations.list`, `read.messages.list`, `read.messages.get`,
//! `read.actors.search`, plus outbound `event.emit` (`message.created`)
//! notifications from the background poller.

mod driver;
#[cfg(test)]
mod test_support;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use protocol_wire::json_rpc_error_codes;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use driver::{health_json, DriverConfig, DriverError, WeChatDriver};

/// Max accepted NDJSON frame size (bytes, excluding newline).
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const PROTOCOL_VERSION: &str = "1.0";

struct OutputWriter {
    out: tokio::io::Stdout,
}

impl OutputWriter {
    async fn send(&mut self, frame: Value) {
        let mut line = frame.to_string();
        line.push('\n');
        if self.out.write_all(line.as_bytes()).await.is_ok() {
            let _ = self.out.flush().await;
        }
    }
}

/// Shared state between the RPC loop and the background poller.
pub struct SharedState {
    pub driver: Mutex<Option<Arc<Mutex<WeChatDriver>>>>,
    opening: Arc<Mutex<()>>,
    pub poll_interval_ms: AtomicU64,
    pub last_init_error: Mutex<Option<String>>,
    pub workspace: Mutex<Option<PathBuf>>,
}

impl SharedState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            driver: Mutex::new(None),
            opening: Arc::new(Mutex::new(())),
            poll_interval_ms: AtomicU64::new(1000),
            last_init_error: Mutex::new(Some("wechat read driver not initialized".into())),
            workspace: Mutex::new(None),
        })
    }
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn ensure_protocol_version(params: &Value) -> Result<(), String> {
    match params.get("protocol_version").and_then(|v| v.as_str()) {
        None | Some(PROTOCOL_VERSION) => Ok(()),
        Some(other) => Err(format!("unsupported protocol_version: {other}")),
    }
}

// A slow container permission prompt must not block other sources or discard
// the driver when macOS finally allows the original open to complete.
async fn await_open(
    shared: &Arc<SharedState>,
    rx: tokio::sync::oneshot::Receiver<Result<WeChatDriver, DriverError>>,
    guard: tokio::sync::OwnedMutexGuard<()>,
    deadline: Duration,
) -> bool {
    *shared.driver.lock().await = None;
    *shared.last_init_error.lock().await = Some(
        "Waiting for WeChat storage. Check macOS privacy prompts if this persists.".into(),
    );
    let state = shared.clone();
    let finish = tokio::spawn(async move {
        let _guard = guard;
        match rx.await {
            Ok(Ok(driver)) => {
                *state.driver.lock().await = Some(Arc::new(Mutex::new(driver)));
                *state.last_init_error.lock().await = None;
                true
            }
            result => {
                let message = match result {
                    Ok(Err(e)) => e.to_string(),
                    _ => "WeChat storage worker stopped".to_string(),
                };
                *state.last_init_error.lock().await = Some(message);
                false
            }
        }
    });
    // Dropping a JoinHandle detaches its task, keeping the receiver alive.
    matches!(tokio::time::timeout(deadline, finish).await, Ok(Ok(true)))
}

/// Process one JSON-RPC request; returns the response frame (if any) and
/// whether the loop should continue (`false` on `plugin.shutdown`).
async fn handle_frame(shared: &Arc<SharedState>, frame: &Value) -> (Option<Value>, bool) {
    let Some(id) = frame.get("id").cloned() else {
        return (None, true);
    };
    let method = frame.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));
    match method {
        "plugin.initialize" => {
            if let Err(msg) = ensure_protocol_version(&params) {
                return (Some(rpc_error(id, json_rpc_error_codes::INVALID_PARAMS, msg)), true);
            }
            let config: DriverConfig = match params.get("config") {
                Some(cfg) => match serde_json::from_value(cfg.clone()) {
                    Ok(c) => c,
                    Err(err) => {
                        return (
                            Some(rpc_error(
                                id,
                                json_rpc_error_codes::INVALID_PARAMS,
                                format!("invalid config: {err}"),
                            )),
                            true,
                        )
                    }
                },
                None => DriverConfig::default(),
            };
            let Ok(guard) = shared.opening.clone().try_lock_owned() else {
                return (Some(rpc_error(id, json_rpc_error_codes::TRANSIENT_MIRROR_ERROR,
                    "WeChat storage is still opening")), true);
            };
            let data_dir = params.get("data_dir").and_then(|v| v.as_str()).map(PathBuf::from);
            let workspace = data_dir
                .map(|d| d.join("wechat-read-mirror"))
                .unwrap_or_else(|| {
                    std::env::temp_dir()
                        .join(format!("im-shadow-wechat-read-{}", std::process::id()))
                });
            shared
                .poll_interval_ms
                .store(config.poll_interval().as_millis().max(50) as u64, Ordering::SeqCst);
            *shared.workspace.lock().await = Some(workspace.clone());
            let workspace_for_open = workspace.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            std::thread::spawn(move || {
                let res = WeChatDriver::open(config, workspace_for_open);
                let _ = tx.send(res);
            });
            let init_timeout = Duration::from_millis(
                std::env::var("ONE_PERSONA_WECHAT_OPEN_TIMEOUT_MS")
                    .ok()
                    .and_then(|v| v.parse::<u64>().ok())
                    .filter(|ms| *ms >= 500)
                    .unwrap_or(1_500),
            );
            let ready = await_open(shared, rx, guard, init_timeout).await;
            let mut response = json!({"ok": true, "protocol_version": PROTOCOL_VERSION});
            if !ready {
                response["status"] = json!("auth_required");
            }
            (Some(rpc_result(id, response)), true)
        }
        "plugin.health" => {
            let driver = shared.driver.lock().await.clone();
            let result = if let Some(driver) = driver {
                let guard = driver.lock().await;
                let details = json!({
                    "account_dir": guard.account_dir.display().to_string(),
                    "mirrors": ["session.db", "contact.db", "message_*.db"],
                });
                let mut h = health_json(
                    "ok",
                    Some("wechat read driver mirror is ready".into()),
                    Some(details),
                );
                if let Some(hint) = &guard.hint {
                    h["details"]["hint"] = json!(hint);
                }
                h
            } else {
                let msg = shared
                    .last_init_error
                    .lock()
                    .await
                    .clone()
                    .unwrap_or_else(|| "wechat read driver is not initialized".into());
                health_json(
                    "auth_required",
                    Some(msg),
                    Some(json!({
                        "hint": "provide config.keys_path pointing to keys.json (SQLCipher keys for session.db/contact.db/message_*.db) and config.source_dir",
                    })),
                )
            };
            (Some(rpc_result(id, result)), true)
        }
        "plugin.shutdown" => (Some(rpc_result(id, json!({"ok": true}))), false),
        "read.conversations.list" => {
            let resp = run_read(shared, id, "read.conversations.list", |d| d.list_conversations(&params)).await;
            (Some(resp), true)
        }
        "read.messages.list" => {
            let resp = run_read(shared, id, "read.messages.list", |d| d.list_messages(&params)).await;
            (Some(resp), true)
        }
        "read.messages.get" => {
            let resp = run_read(shared, id, "read.messages.get", |d| d.get_message(&params)).await;
            (Some(resp), true)
        }
        "read.actors.search" => {
            let resp = run_read(shared, id, "read.actors.search", |d| d.search_actors(&params)).await;
            (Some(resp), true)
        }
        other => (
            Some(rpc_error(
                id,
                json_rpc_error_codes::METHOD_NOT_FOUND,
                format!("method not found: {other}"),
            )),
            true,
        ),
    }
}

async fn run_read<F>(shared: &Arc<SharedState>, id: Value, method: &str, f: F) -> Value
where
    F: FnOnce(&WeChatDriver) -> Result<Value, DriverError>,
{
    let Some(driver) = shared.driver.lock().await.clone() else {
        let msg = shared
            .last_init_error
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| "wechat read driver is not ready".into());
        return rpc_error(
            id,
            json_rpc_error_codes::AUTH_REQUIRED,
            format!("{method}: {msg}"),
        );
    };
    // Refresh mirrors lazily before answering so reads see fresh WAL frames.
    {
        let mut guard = driver.lock().await;
        if let Err(err) = guard.refresh_all() {
            let code = match &err {
                DriverError::AuthRequired(_) => json_rpc_error_codes::AUTH_REQUIRED,
                DriverError::Mirror(_) => json_rpc_error_codes::TRANSIENT_MIRROR_ERROR,
                _ => json_rpc_error_codes::INTERNAL_ERROR,
            };
            return rpc_error(id, code, format!("{method}: {err}"));
        }
    }
    let guard = driver.lock().await;
    match f(&guard) {
        Ok(value) => rpc_result(id, value),
        Err(err) => rpc_error(id, err.rpc_code(), format!("{method}: {err}")),
    }
}

/// Bounded NDJSON frame reader (4 MiB max frame). Oversized frames are
/// drained up to the next newline and returned as `Some(String::new())`.
async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<String>> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        if let Some(pos) = available.iter().position(|b| *b == b'\n') {
            buf.extend_from_slice(&available[..pos]);
            let consumed = pos + 1;
            reader.consume(consumed);
            if buf.len() > MAX_FRAME_BYTES {
                return Ok(Some(String::new()));
            }
            return Ok(Some(String::from_utf8_lossy(&buf).into_owned()));
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
        if buf.len() > MAX_FRAME_BYTES {
            // Oversized frame: drain until newline and drop.
            loop {
                let avail = reader.fill_buf().await?;
                if avail.is_empty() {
                    return Ok(None);
                }
                if let Some(pos) = avail.iter().position(|b| *b == b'\n') {
                    reader.consume(pos + 1);
                    return Ok(Some(String::new()));
                }
                let len = avail.len();
                reader.consume(len);
            }
        }
    }
}

/// Spawn the background poller that refreshes the mirrors and emits
/// `message.created` events for messages committed after the startup baseline.
fn spawn_poller(
    shared: Arc<SharedState>,
    emit_tx: tokio::sync::mpsc::UnboundedSender<Value>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let interval = Duration::from_millis(shared.poll_interval_ms.load(Ordering::SeqCst).max(50));
            tokio::time::sleep(interval).await;
            let driver = shared.driver.lock().await.clone();
            let Some(driver) = driver else { continue };
            let events = {
                let mut guard = driver.lock().await;
                guard.poll_new_messages().unwrap_or_default()
            };
            for event in events {
                if let Ok(params) = serde_json::to_value(&event) {
                    let _ = emit_tx.send(json!({
                        "jsonrpc": "2.0",
                        "method": "event.emit",
                        "params": params,
                    }));
                }
            }
        }
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let shared = SharedState::new();
    let (emit_tx, mut emit_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let poller = spawn_poller(shared.clone(), emit_tx);

    let mut writer = OutputWriter { out: tokio::io::stdout() };
    let stdin = tokio::io::stdin();
    let mut reader = tokio::io::BufReader::new(stdin);

    loop {
        tokio::select! {
            line = read_bounded_line(&mut reader) => {
                match line {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let frame: Value = match serde_json::from_str(trimmed) {
                            Ok(v) => v,
                            Err(err) => {
                                writer
                                    .send(rpc_error(
                                        Value::Null,
                                        json_rpc_error_codes::PARSE_ERROR,
                                        format!("parse error: {err}"),
                                    ))
                                    .await;
                                continue;
                            }
                        };
                        if frame.get("id").is_none() {
                            continue; // inbound notification: ignored
                        }
                        if frame.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0")
                            || frame.get("method").and_then(|v| v.as_str()).is_none()
                        {
                            writer
                                .send(rpc_error(
                                    frame.get("id").cloned().unwrap_or(Value::Null),
                                    json_rpc_error_codes::INVALID_REQUEST,
                                    "invalid JSON-RPC request",
                                ))
                                .await;
                            continue;
                        }
                        let (response, keep_running) = handle_frame(&shared, &frame).await;
                        if let Some(resp) = response {
                            writer.send(resp).await;
                        }
                        if !keep_running {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
            Some(emit) = emit_rx.recv() => {
                writer.send(emit).await;
            }
        }
    }

    poller.abort();
    // Graceful shutdown: clean the private mirror workspace.
    if let Some(workspace) = shared.workspace.lock().await.take() {
        let _ = std::fs::remove_dir_all(&workspace);
    }
    *shared.driver.lock().await = None;
}

#[tokio::test]
async fn slow_open_recovers_without_restarting_or_reopening_the_mirror() {
    let fx = test_support::fixture_account("late-open");
    let state = SharedState::new();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let guard = state.opening.clone().try_lock_owned().unwrap();
    assert!(!await_open(&state, rx, guard, Duration::from_millis(1)).await);
    assert!(state.opening.clone().try_lock_owned().is_err());
    assert!(state.driver.lock().await.is_none());
    assert!(tx.send(WeChatDriver::open(fx.config(), fx.workspace.clone())).is_ok());
    let _done = tokio::time::timeout(Duration::from_secs(1), state.opening.lock()).await.unwrap();
    assert!(state.driver.lock().await.is_some());
    assert!(state.last_init_error.lock().await.is_none());
}
