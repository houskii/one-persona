//! `im-shadow-lark-read` — stdio read driver for the lark source.
//!
//! Speaks the One Persona Plugin Wire Protocol v1 NDJSON JSON-RPC 2.0 subset on
//! stdin/stdout: `plugin.initialize`, `plugin.health`, `plugin.shutdown`,
//! `read.conversations.list`, `read.messages.list`, `read.messages.get`,
//! `read.actors.search`, plus outbound `event.emit` (`message.created`)
//! notifications from the background poller.

mod attachments;
mod driver;
mod emoji;
mod local_content;
mod media;
mod message_cards;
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

use driver::{health_json, media_error_to_driver, DriverConfig, DriverError, LarkDriver};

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
    pub driver: Mutex<Option<Arc<Mutex<LarkDriver>>>>,
    pub poll_interval_ms: AtomicU64,
    pub last_init_error: Mutex<Option<String>>,
    pub workspace: Mutex<Option<PathBuf>>,
}

impl SharedState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            driver: Mutex::new(None),
            poll_interval_ms: AtomicU64::new(1000),
            last_init_error: Mutex::new(Some("lark read driver not initialized".into())),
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
            let data_dir = params.get("data_dir").and_then(|v| v.as_str()).map(PathBuf::from);
            let workspace = data_dir
                .map(|d| d.join("lark-read-mirror"))
                .unwrap_or_else(|| {
                    std::env::temp_dir()
                        .join(format!("im-shadow-lark-read-{}", std::process::id()))
                });
            shared
                .poll_interval_ms
                .store(config.poll_interval().as_millis().max(50) as u64, Ordering::SeqCst);
            *shared.workspace.lock().await = Some(workspace.clone());
            match LarkDriver::open(config, workspace) {
                Ok(driver) => {
                    *shared.driver.lock().await = Some(Arc::new(Mutex::new(driver)));
                    *shared.last_init_error.lock().await = None;
                    (
                        Some(rpc_result(
                            id,
                            json!({"ok": true, "protocol_version": PROTOCOL_VERSION}),
                        )),
                        true,
                    )
                }
                Err(err) => {
                    // Auth-required is a normal degraded state: report it via
                    // plugin.health instead of failing the handshake.
                    *shared.last_init_error.lock().await = Some(err.to_string());
                    *shared.driver.lock().await = None;
                    (
                        Some(rpc_result(
                            id,
                            json!({"ok": true, "protocol_version": PROTOCOL_VERSION, "status": "auth_required"}),
                        )),
                        true,
                    )
                }
            }
        }
        "plugin.health" => {
            let driver = shared.driver.lock().await.clone();
            let result = if let Some(driver) = driver {
                let guard = driver.lock().await;
                let details = json!({
                    "account_dir": guard.account_dir.display().to_string(),
                    "mirrors": ["messages.db", "im.db", "contact.db"],
                });
                let mut h = health_json(
                    "ok",
                    Some("lark read driver mirror is ready".into()),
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
                    .unwrap_or_else(|| "lark read driver is not initialized".into());
                health_json(
                    "auth_required",
                    Some(msg),
                    Some(json!({
                        "hint": "provide config.keys_path pointing to keys.json (SQLCipher keys for messages.db/im.db/contact.db) and config.source_dir",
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
        "read.media.fetch" => {
            let resp = run_media_fetch(shared, id, &params).await;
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
    F: FnOnce(&LarkDriver) -> Result<Value, DriverError>,
{
    let Some(driver) = shared.driver.lock().await.clone() else {
        let msg = shared
            .last_init_error
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| "lark read driver is not ready".into());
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

/// A snapshot of everything `read.media.fetch` needs, extracted while holding
/// the driver lock so the (potentially slow: filesystem I/O, `sips` crop)
/// media resolution can run on a blocking thread with the lock released.
struct MediaFetchContext {
    account_dir: PathBuf,
    resources_dir: Option<PathBuf>,
    emoji_assets_dir: Option<PathBuf>,
}

impl MediaFetchContext {
    /// Run `Driver::fetch_media` against the snapshot without touching the
    /// driver lock. Uses a temporary driver-less path identical to
    /// `Driver::fetch_media`'s media portion.
    fn fetch_media(&self, params: &Value) -> Result<Value, DriverError> {
        let media_urn = params
            .get("media_urn")
            .or_else(|| params.get("media_ref"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| DriverError::InvalidParams("media_urn is required".into()))?;
        let max_bytes = params
            .get("max_bytes")
            .and_then(|v| v.as_u64())
            .map(|n| (n as usize).max(1).min(media::INLINE_IMAGE_LIMIT));
        let target = media::parse_media_urn(media_urn)
            .ok_or_else(|| DriverError::InvalidParams(format!("unsupported media_urn: {media_urn}")))?;
        let resolved = match target {
            media::MediaTarget::Images(key) => {
                let roots = self.roots();
                roots.resolve(&key, false, &[], false, max_bytes)
            }
            media::MediaTarget::Stickers(key) => {
                let roots = self.roots();
                roots.resolve(&key, true, &[], false, max_bytes)
            }
            media::MediaTarget::Emoji(key) => {
                let assets = self
                    .emoji_assets_dir
                    .clone()
                    .or_else(media::default_emoji_assets_dir);
                match assets.and_then(|dir| media::load_emoji_sprite(&dir)) {
                    Some(sprite) => media::crop_emoji_image(&sprite, &key),
                    None => Err(media::MediaError::EmojiImageUnavailable),
                }
            }
        };
        let resolved = match resolved {
            Ok(media) => media,
            Err(err) => return Err(media_error_to_driver(err)),
        };
        if let Some(limit) = max_bytes {
            if resolved.data.len() > limit {
                return Err(DriverError::InvalidParams("media exceeds max_bytes".into()));
            }
        }
        let response = protocol_wire::ReadMediaFetchResponse {
            mime_type: resolved.mime_type.clone(),
            data_base64: Some(resolved.data_base64()),
            local_path: None,
            size_bytes: Some(resolved.size_bytes() as u64),
        };
        serde_json::to_value(&response)
            .map_err(|e| DriverError::InvalidParams(format!("serialize media response: {e}")))
    }

    fn roots(&self) -> media::MediaRoots {
        match &self.resources_dir {
            Some(dir) => media::MediaRoots { resources_dir: PathBuf::from(dir) },
            None => media::MediaRoots::for_account(&self.account_dir),
        }
    }
}

/// `read.media.fetch` does not need the SQLite mirrors refreshed: it serves
/// local image/sticker files and emoji sprite crops from the account resources.
///
/// P0-3: the driver lock is held only long enough to copy the paths needed
/// (`account_dir`, `resources_dir`, `emoji_assets_dir`). The actual filesystem
/// reads and the `sips` emoji crop run on a blocking thread so a slow external
/// process can never stall the single-threaded Tokio RPC loop or other reads.
async fn run_media_fetch(shared: &Arc<SharedState>, id: Value, params: &Value) -> Value {
    let Some(driver) = shared.driver.lock().await.clone() else {
        let msg = shared
            .last_init_error
            .lock()
            .await
            .clone()
            .unwrap_or_else(|| "lark read driver is not ready".into());
        return rpc_error(
            id,
            json_rpc_error_codes::AUTH_REQUIRED,
            format!("read.media.fetch: {msg}"),
        );
    };
    let context = {
        let guard = driver.lock().await;
        MediaFetchContext {
            account_dir: guard.account_dir.clone(),
            resources_dir: guard.config.resources_dir.as_ref().map(PathBuf::from),
            emoji_assets_dir: guard.config.emoji_assets_dir.as_ref().map(PathBuf::from),
        }
    };
    let params = params.clone();
    let outcome = tokio::task::spawn_blocking(move || context.fetch_media(&params)).await;
    match outcome {
        Ok(Ok(value)) => rpc_result(id, value),
        Ok(Err(err)) => rpc_error(id, err.rpc_code(), format!("read.media.fetch: {err}")),
        Err(join_err) => rpc_error(
            id,
            json_rpc_error_codes::INTERNAL_ERROR,
            format!("read.media.fetch: blocking task failed: {join_err}"),
        ),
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
