//! Unix Domain Socket JSON-RPC 2.0 server (`op-contextd`).
//!
//! Each connection speaks NDJSON JSON-RPC 2.0: one JSON object per line for
//! requests, responses and notifications. Every inbound request is validated
//! against `protocol-wire` types; every response is a validated JSON-RPC
//! envelope.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use protocol_wire::{
    json_rpc_error_codes, ActionRequest, ActionResult, ApprovalRecord, ApprovalState, ContextItem,
    ContextEvent, JsonRpcRequest, JsonRpcResponse, Page, PluginManifest, ReadActorsSearchRequest,
    ReadConversationsListRequest, ReadEventsPullRequest, ReadItemsQueryRequest, ReadMediaFetchRequest,
    ReadMessagesGetRequest, ReadMessagesListRequest, SourceBinding, Urn,
};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::watch;

use crate::plugin_host::{PluginHost, PluginInstance};
use crate::policy::{map_storage, ContextdState, RequestError};
use crate::storage::now_ms;

/// Run the Unix socket server until `shutdown` fires (or SIGINT/SIGTERM).
pub async fn run_server(
    socket_path: PathBuf,
    state: Arc<ContextdState>,
    shutdown: watch::Receiver<bool>,
) -> Result<(), std::io::Error> {
    prepare_socket(&socket_path)?;
    let listener = UnixListener::bind(&socket_path)?;
    set_socket_permissions(&socket_path)?;

    let mut shutdown_rx = shutdown.clone();
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _addr)) => {
                        let state = state.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, state).await;
                        });
                    }
                    Err(err) => {
                        eprintln!("op-contextd: accept error: {err}");
                    }
                }
            }
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }
    }
    // Graceful cleanup: shutdown plugins, remove socket.
    state.mark_stopped();
    shutdown_plugins(&state).await;
    let _ = std::fs::remove_file(&socket_path);
    let _ = std::fs::remove_file(socket_lock_path(&socket_path));
    Ok(())
}

fn socket_lock_path(socket_path: &Path) -> PathBuf {
    socket_path.with_extension("lock")
}

/// Safely clean a stale socket file; refuse if a live server is already bound.
///
/// P0-4: the parent directory is tightened to 0700 before binding, and the
/// existing path is ONLY unlinked when it is actually a socket (never a regular
/// file or symlink) AND connecting to it fails with `ConnectionRefused` /
/// `NotFound` (i.e. it is stale, not a live server).
fn prepare_socket(socket_path: &Path) -> Result<(), std::io::Error> {
    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
            set_private_dir(parent)?;
        }
    }
    match std::fs::symlink_metadata(socket_path) {
        Ok(meta) => {
            use std::os::unix::fs::FileTypeExt;
            if !meta.file_type().is_socket() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!(
                        "refusing to bind: {} exists and is not a socket",
                        socket_path.display()
                    ),
                ));
            }
            match std::os::unix::net::UnixStream::connect(socket_path) {
                Ok(_) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::AddrInUse,
                        format!("op-contextd already listening at {}", socket_path.display()),
                    ));
                }
                Err(err) => match err.kind() {
                    std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound => {
                        // Stale socket — remove it (only after confirming it is a socket).
                        std::fs::remove_file(socket_path)?;
                    }
                    other => {
                        return Err(std::io::Error::new(
                            other,
                            format!(
                                "cannot determine whether {} is a stale socket: {err}",
                                socket_path.display()
                            ),
                        ));
                    }
                },
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => { /* nothing to clean */ }
        Err(err) => return Err(err),
    }
    Ok(())
}

#[cfg(unix)]
fn set_private_dir(dir: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn set_private_dir(_dir: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

#[cfg(unix)]
fn set_socket_permissions(socket_path: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_socket_permissions(_socket_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

async fn shutdown_plugins(state: &Arc<ContextdState>) {
    let host = state.host.read().await;
    for instance in host.instances() {
        let _ = instance.shutdown(Duration::from_millis(800)).await;
    }
}

/// P0-4: maximum NDJSON frame size (bytes, excluding the trailing newline).
/// A frame without a newline that exceeds this is rejected with `-32600`
/// `invalid_request` instead of growing memory without bound.
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Read one NDJSON frame from `reader`, bounded to [`MAX_FRAME_BYTES`].
/// Returns `Ok(Some(line))` for a line, `Ok(None)` on EOF, and
/// `Err(Oversized)` when a frame exceeds the limit.
enum FrameLine {
    Line(String),
    Oversized,
    Eof,
}

async fn read_frame_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<FrameLine, std::io::Error> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok(if buf.is_empty() {
                FrameLine::Eof
            } else {
                FrameLine::Line(String::from_utf8_lossy(&buf).into_owned())
            });
        }
        let newline_pos = available.iter().position(|b| *b == b'\n');
        let chunk = match newline_pos {
            Some(pos) => &available[..=pos],
            None => available,
        };
        if buf.len() + chunk.len() > MAX_FRAME_BYTES + 1 {
            return Ok(FrameLine::Oversized);
        }
        buf.extend_from_slice(chunk);
        let consumed = chunk.len();
        reader.consume(consumed);
        if newline_pos.is_some() {
            let line = String::from_utf8_lossy(&buf).into_owned();
            return Ok(FrameLine::Line(line));
        }
    }
}

async fn handle_connection(
    stream: UnixStream,
    state: Arc<ContextdState>,
) -> Result<(), std::io::Error> {
    let (read_half, write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);
    let writer = Arc::new(tokio::sync::Mutex::new(write_half));

    loop {
        let frame = read_frame_line(&mut reader).await?;
        let line = match frame {
            FrameLine::Eof => break,
            FrameLine::Oversized => {
                let err = error_response(
                    None,
                    json_rpc_error_codes::INVALID_REQUEST,
                    format!("frame exceeds max size of {MAX_FRAME_BYTES} bytes"),
                );
                let mut payload = serde_json::to_vec(&err).unwrap_or_else(|_| b"{}".to_vec());
                payload.push(b'\n');
                let mut guard = writer.lock().await;
                let _ = guard.write_all(&payload).await;
                let _ = guard.flush().await;
                break;
            }
            FrameLine::Line(line) => line,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let writer = writer.clone();
        let state = state.clone();
        let line_owned = trimmed.to_string();
        // Process frames concurrently on the same connection so a long-running
        // request does not block others (JSON-RPC id correlation handles order).
        tokio::spawn(async move {
            let response = process_frame(&state, &line_owned).await;
            if let Some(resp) = response {
                let mut payload = serde_json::to_vec(&resp).unwrap_or_else(|_| b"{}".to_vec());
                payload.push(b'\n');
                let mut guard = writer.lock().await;
                let _ = guard.write_all(&payload).await;
                let _ = guard.flush().await;
            }
        });
    }
    Ok(())
}

/// Process one NDJSON frame. Returns `Some(response)` for requests, `None` for
/// notifications (no `id`).
async fn process_frame(state: &Arc<ContextdState>, line: &str) -> Option<Value> {
    let frame: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(err) => {
            return Some(error_response(
                None,
                json_rpc_error_codes::PARSE_ERROR,
                format!("parse error: {err}"),
            ));
        }
    };
    let id_present = frame.get("id").is_some();
    if !id_present {
        // Notification: currently ignored (no server-side notification methods).
        return None;
    }
    // Validate JSON-RPC envelope against protocol-wire.
    let request: JsonRpcRequest = match serde_json::from_value(frame.clone()) {
        Ok(req) => req,
        Err(err) => {
            return Some(error_response(
                id_from_value(&frame),
                json_rpc_error_codes::INVALID_REQUEST,
                format!("invalid request: {err}"),
            ));
        }
    };
    if let Err(err) = request.validate() {
        return Some(error_response(
            Some(request.id),
            json_rpc_error_codes::INVALID_PARAMS,
            err,
        ));
    }
    let params = request.params.clone().unwrap_or(Value::Null);
    let outcome = dispatch(state, &request.method, params).await;
    Some(match outcome {
        Ok(result) => success_response(request.id, result),
        Err(err) => error_response_with_data(Some(request.id), err),
    })
}

fn id_from_value(frame: &Value) -> Option<protocol_wire::JsonRpcId> {
    frame
        .get("id")
        .cloned()
        .and_then(|id| serde_json::from_value::<protocol_wire::JsonRpcId>(id).ok())
}

fn success_response(id: protocol_wire::JsonRpcId, result: Value) -> Value {
    let resp = JsonRpcResponse::Success(protocol_wire::JsonRpcSuccessResponse {
        jsonrpc: protocol_wire::JsonRpcVersion,
        id,
        result,
    });
    serde_json::to_value(resp).unwrap_or_else(|_| json!({"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"serialize error"}}))
}

fn error_response(id: Option<protocol_wire::JsonRpcId>, code: i64, message: String) -> Value {
    let resp = JsonRpcResponse::Error(protocol_wire::JsonRpcErrorResponse {
        jsonrpc: protocol_wire::JsonRpcVersion,
        id,
        error: protocol_wire::JsonRpcError {
            code,
            message,
            data: None,
        },
    });
    serde_json::to_value(resp).unwrap_or_else(|_| json!({"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"serialize error"}}))
}

fn error_response_with_data(id: Option<protocol_wire::JsonRpcId>, err: RequestError) -> Value {
    let resp = JsonRpcResponse::Error(protocol_wire::JsonRpcErrorResponse {
        jsonrpc: protocol_wire::JsonRpcVersion,
        id,
        error: protocol_wire::JsonRpcError {
            code: err.code,
            message: err.message,
            data: err.data,
        },
    });
    serde_json::to_value(resp).unwrap_or_else(|_| json!({"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"serialize error"}}))
}

/// Route an RPC method to its handler.
async fn dispatch(
    state: &Arc<ContextdState>,
    method: &str,
    params: Value,
) -> Result<Value, RequestError> {
    match method {
        "gateway.health" => gateway_health(state).await,
        "gateway.sources.list" => gateway_sources_list(state).await,
        "gateway.plugins.list" => gateway_plugins_list(state).await,
        "read.conversations.list" => read_conversations_list(state, params).await,
        "read.messages.list" => read_messages_list(state, params).await,
        "read.messages.get" => read_messages_get(state, params).await,
        "read.actors.search" => read_actors_search(state, params).await,
        "read.media.fetch" => read_media_fetch(state, params).await,
        "read.items.query" => read_items_query(state, params).await,
        "read.events.pull" => read_events_pull(state, params).await,
        "memory.upsert" => memory_upsert(state, params).await,
        "memory.query" => memory_query(state, params).await,
        "actions.list" => actions_list(state, params).await,
        "actions.request" => actions_request(state, params).await,
        "actions.approve" => actions_approve(state, params).await,
        "actions.reject" => actions_reject(state, params).await,
        "actions.approvals.list" => actions_approvals_list(state, params).await,
        "actions.receipt.verify" => actions_receipt_verify(state, params).await,
        other => Err(RequestError {
            code: json_rpc_error_codes::METHOD_NOT_FOUND,
            message: format!("unknown method: {other}"),
            data: None,
        }),
    }
}

async fn gateway_health(state: &Arc<ContextdState>) -> Result<Value, RequestError> {
    let last_seq = state
        .store
        .last_seq()
        .map_err(|e| RequestError::internal(e.to_string()))?;
    let sources = state.sources().await.len();
    let plugins = state.plugins().await.len();
    Ok(json!({
        "status": "ok",
        "server_ts_ms": now_ms(),
        "last_seq": last_seq,
        "sources": sources,
        "plugins": plugins,
    }))
}

async fn gateway_sources_list(state: &Arc<ContextdState>) -> Result<Value, RequestError> {
    let sources: Vec<SourceBinding> = state.sources().await;
    Ok(json!({ "items": sources }))
}

async fn gateway_plugins_list(state: &Arc<ContextdState>) -> Result<Value, RequestError> {
    let manifests: Vec<PluginManifest> = state.plugins().await;
    let host = state.host.read().await;
    let mut items = Vec::new();
    for manifest in manifests {
        let running = host.get(&manifest.id);
        let is_running = running.is_some();
        let health = if let Some(instance) = running {
            match instance.health().await {
                Ok(health) => json!(health),
                Err(err) => json!({ "status": "error", "message": err.to_string() }),
            }
        } else {
            json!({ "status": "starting" })
        };
        items.push(json!({
            "manifest": manifest,
            "running": is_running,
            "health": health,
        }));
    }
    Ok(json!({ "items": items }))
}

// ---------------------------------------------------------------------------
// read.* — routed to read drivers (plugins) over stdio JSON-RPC
// ---------------------------------------------------------------------------

/// Determine which read drivers to query. When `source_id` is provided, only
/// that source's read driver is used. Otherwise all read-role plugins are
/// queried and their results merged.
async fn target_read_plugins(
    state: &Arc<ContextdState>,
    source_id: Option<&str>,
) -> Result<Vec<String>, RequestError> {
    if let Some(source_id) = source_id {
        let (read_driver, _) = state.plugin_manifests_for_source(source_id).await;
        if let Some(driver) = read_driver {
            if state.host.read().await.get(&driver).is_some() {
                return Ok(vec![driver]);
            }
        }
        return Err(RequestError::not_found("requested source has no read driver"));
    }
    let mut ids: Vec<String> = state.read_plugin_ids().await;
    let host = state.host.read().await;
    ids.retain(|id| host.get(id).is_some());
    Ok(ids)
}

async fn read_conversations_list(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    let request_value = {
        let mut obj = params.clone();
        if let Some(map) = obj.as_object_mut() {
            map.remove("source_id");
        }
        obj
    };
    let request: ReadConversationsListRequest =
        serde_json::from_value(request_value.clone())
            .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request
        .validate()
        .map_err(RequestError::invalid_params)?;
    let plugin_ids = target_read_plugins(state, source_id.as_deref()).await?;
    let host = state.host.read().await;
    let mut all_items: Vec<Value> = Vec::new();
    // A native cursor belongs to one driver only. For an aggregate request
    // continue each unfinished driver at its own position, skipping exhausted ones.
    type Positions = std::collections::BTreeMap<String, String>;
    let positions = match (source_id.as_ref(), request.cursor.as_deref()) {
        (None, Some(raw)) => Some(serde_json::from_str::<Positions>(raw)
            .map_err(|_| RequestError::invalid_params("invalid aggregate conversation cursor"))?),
        _ => None,
    };
    let mut next = Positions::new();
    let mut succeeded = 0usize;
    let mut first_err: Option<RequestError> = None;
    for id in plugin_ids {
        let Some(instance) = host.get(&id) else { continue };
        let mut driver_request = request_value.clone();
        if let Some(positions) = &positions {
            let Some(cursor) = positions.get(&id) else { continue };
            driver_request["cursor"] = json!(cursor);
        }
        match instance
            .call("read.conversations.list", driver_request)
            .await
        {
            Ok(result) => {
                succeeded += 1;
                if let Some(items) = result.get("items").and_then(|i| i.as_array()) {
                    all_items.extend(items.iter().cloned());
                }
                if result.get("has_more").and_then(|h| h.as_bool()) == Some(true) {
                    if let Some(cursor) = result["next_cursor"].as_str().filter(|s| !s.is_empty()) {
                        next.insert(id, cursor.to_owned());
                    }
                }
            }
            Err(err) => {
                let mapped = map_plugin_err(err);
                if source_id.is_some() {
                    return Err(mapped);
                }
                if first_err.is_none() {
                    first_err = Some(mapped);
                }
            }
        }
    }
    if succeeded == 0 {
        if let Some(err) = first_err {
            return Err(err);
        }
    }
    // Sort merged items by updated_at_ms desc, pinned first.
    all_items.sort_by(|a, b| {
        let pinned = |v: &Value| v.get("pinned").and_then(|p| p.as_bool()).unwrap_or(false);
        pinned(b)
            .cmp(&pinned(a))
            .then_with(|| {
                let ua = a.get("updated_at_ms").and_then(|x| x.as_u64()).unwrap_or(0);
                let ub = b.get("updated_at_ms").and_then(|x| x.as_u64()).unwrap_or(0);
                ub.cmp(&ua)
            })
    });
    let cursor = if source_id.is_some() {
        next.into_values().next()
    } else if next.is_empty() {
        None
    } else {
        Some(json!(next).to_string())
    };
    let page = Page::new(all_items, cursor.clone(), cursor.is_some());
    Ok(serde_json::to_value(page).map_err(|e| RequestError::internal(e.to_string()))?)
}

fn map_plugin_err(err: crate::plugin_host::PluginHostError) -> RequestError {
    RequestError {
        code: err.rpc_code(),
        message: err.to_string(),
        data: None,
    }
}

async fn call_read(
    state: &Arc<ContextdState>,
    method: &str,
    params: Value,
    source_id: Option<&str>,
    conversation_id: Option<&str>,
) -> Result<Value, RequestError> {
    let plugin_ids = target_read_plugins(state, source_id).await?;
    let host = state.host.read().await;
    for id in plugin_ids {
        let Some(instance) = host.get(&id) else { continue };
        match instance.call(method, params.clone()).await {
            Ok(value) => return Ok(value),
            Err(crate::plugin_host::PluginHostError::Rpc { code: -32601, .. }) => continue,
            Err(err) => {
                // If a conversation id is given, check the source binding to
                // route; otherwise bubble the driver error.
                if conversation_id.is_some() {
                    continue;
                }
                return Err(map_plugin_err(err));
            }
        }
    }
    Err(RequestError::not_found(format!(
        "no read driver available for {method}"
    )))
}

async fn read_messages_list(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let request: ReadMessagesListRequest = serde_json::from_value(params.clone())
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request
        .validate()
        .map_err(RequestError::invalid_params)?;
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    let mut page = call_read(
        state,
        "read.messages.list",
        params,
        source_id.as_deref(),
        Some(&request.conversation_id),
    )
    .await?;
    if let (Some(items), Ok(recent)) = (page.get_mut("items").and_then(Value::as_array_mut), state.write_times.lock()) {
        let lookup: std::collections::HashMap<_, _> = recent.iter().map(|(urn, us)| (urn.as_str(), *us)).collect();
        for item in items {
            let Some(us) = item["urn"].as_str().and_then(|urn| lookup.get(urn)) else { continue };
            if item["ext"].is_null() || item["ext"].is_object() {
                item["ext"]["contextd"] = json!({ "write_ms": *us as f64 / 1000.0 });
            }
        }
    }
    Ok(page)
}

async fn read_messages_get(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let request: ReadMessagesGetRequest = serde_json::from_value(params.clone())
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request.validate().map_err(RequestError::invalid_params)?;
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    call_read(
        state,
        "read.messages.get",
        params,
        source_id.as_deref(),
        Some(&request.conversation_id),
    )
    .await
}

async fn read_actors_search(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let request: ReadActorsSearchRequest = serde_json::from_value(params.clone())
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request.validate().map_err(RequestError::invalid_params)?;
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    // Merge across all read drivers.
    let plugin_ids = target_read_plugins(state, source_id.as_deref()).await?;
    let host = state.host.read().await;
    let mut items: Vec<Value> = Vec::new();
    for id in plugin_ids {
        let Some(instance) = host.get(&id) else { continue };
        if let Ok(result) = instance.call("read.actors.search", params.clone()).await {
            if let Some(arr) = result.get("items").and_then(|i| i.as_array()) {
                items.extend(arr.iter().cloned());
            }
        }
    }
    items.truncate(request.limit as usize);
    Ok(json!({ "items": items }))
}

async fn read_media_fetch(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    // P0-4: `source_id` is a contextd routing hint, not a wire field of
    // `ReadMediaFetchRequest`; strip it before deserializing/validating and
    // forward only the validated request (same pattern as
    // `read_conversations_list`).
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    let request_value = {
        let mut obj = params.clone();
        if let Some(map) = obj.as_object_mut() {
            map.remove("source_id");
        }
        obj
    };
    let request: ReadMediaFetchRequest = serde_json::from_value(request_value.clone())
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request.validate().map_err(RequestError::invalid_params)?;
    let plugin_ids = target_read_plugins(state, source_id.as_deref()).await?;
    let host = state.host.read().await;
    for id in plugin_ids {
        let Some(instance) = host.get(&id) else { continue };
        if let Ok(result) = instance.call("read.media.fetch", request_value.clone()).await {
            return Ok(result);
        }
    }
    Err(RequestError::not_found("no read driver served read.media.fetch"))
}

async fn read_items_query(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let request: ReadItemsQueryRequest = serde_json::from_value(params.clone())
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request.validate().map_err(RequestError::invalid_params)?;
    let source_id = params.get("source_id").and_then(|v| v.as_str()).map(String::from);
    let plugin_ids = target_read_plugins(state, source_id.as_deref()).await?;
    let host = state.host.read().await;
    let mut all_items: Vec<Value> = Vec::new();
    let mut has_more = false;
    for id in plugin_ids {
        let Some(instance) = host.get(&id) else { continue };
        if let Ok(result) = instance.call("read.items.query", params.clone()).await {
            if let Some(arr) = result.get("items").and_then(|i| i.as_array()) {
                all_items.extend(arr.iter().cloned());
            }
            if result.get("has_more").and_then(|h| h.as_bool()) == Some(true) {
                has_more = true;
            }
        }
    }
    all_items.truncate(request.limit as usize);
    let page = Page::new(all_items, None, has_more);
    Ok(serde_json::to_value(page).map_err(|e| RequestError::internal(e.to_string()))?)
}

/// `read.events.pull` reads from the gateway's own event store (`after_seq`).
async fn read_events_pull(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let start = params.get("since_ms").and_then(Value::as_u64).unwrap_or(0);
    let end = params.get("until_ms").and_then(Value::as_u64).unwrap_or(i64::MAX as u64);
    let mut params = params;
    if let Some(fields) = params.as_object_mut() {
        fields.remove("since_ms");
        fields.remove("until_ms");
    }
    let request: ReadEventsPullRequest = serde_json::from_value(params)
        .map_err(|e| RequestError::invalid_params(e.to_string()))?;
    request.validate().map_err(RequestError::invalid_params)?;
    // P0-4: a present `after_cursor` must parse as an unsigned integer; never
    // silently fall back to 0 (which would replay the entire event log).
    let after_seq: u64 = match request.after_cursor.as_deref() {
        None => 0,
        Some(raw) => raw.parse::<u64>().map_err(|_| {
            RequestError::invalid_params(format!(
                "read.events.pull.after_cursor must be a non-negative integer, got {raw:?}"
            ))
        })?,
    };
    let events: Vec<ContextEvent> = state
        .store
        .events_between(after_seq, request.limit, start, end)
        .map_err(map_storage)?;
    Ok(serde_json::to_value(events).map_err(|e| RequestError::internal(e.to_string()))?)
}

// ---------------------------------------------------------------------------
// memory.*
// ---------------------------------------------------------------------------

async fn memory_upsert(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    // Accept either `{ item: ContextItem }` or the item directly.
    let item_value = params.get("item").cloned().unwrap_or(params);
    let item: ContextItem =
        serde_json::from_value(item_value).map_err(|e| RequestError::invalid_params(e.to_string()))?;
    item.validate().map_err(RequestError::invalid_params)?;
    state.store.upsert_memory(&item).map_err(map_storage)?;
    Ok(json!({ "urn": item.urn.as_str(), "stored": true }))
}

async fn memory_query(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
    let kinds: Option<Vec<protocol_wire::ContextItemKind>> = match params.get("kinds") {
        Some(Value::Array(_)) => serde_json::from_value(params.get("kinds").cloned().unwrap())
            .map_err(|e| RequestError::invalid_params(e.to_string()))?,
        _ => None,
    };
    let since_ms = params.get("since_ms").and_then(|v| v.as_u64());
    let cursor = params.get("cursor").and_then(|v| v.as_str());
    let limit = params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as u32;
    if params.get("newest").and_then(Value::as_bool) == Some(true) && query.is_empty() && kinds.is_none() {
        let until = params.get("until_ms").and_then(Value::as_u64).unwrap_or(i64::MAX as u64);
        let parent = params.get("parent_urn").and_then(Value::as_str);
        let page = state.store.recent_memories(since_ms.unwrap_or(0), until, parent, cursor, limit)
            .map_err(map_storage)?;
        return serde_json::to_value(page).map_err(|e| RequestError::internal(e.to_string()));
    }
    let page = state
        .store
        .query_memories(query, kinds.as_deref(), since_ms, cursor, limit)
        .map_err(map_storage)?;
    Ok(serde_json::to_value(page).map_err(|e| RequestError::internal(e.to_string()))?)
}

// ---------------------------------------------------------------------------
// actions.*
// ---------------------------------------------------------------------------

async fn actions_list(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let source_id = params.get("source_id").and_then(|v| v.as_str());
    let sources: Vec<SourceBinding> = state.sources().await;
    let host = state.host.read().await;
    let mut items = Vec::new();
    for binding in sources {
        if let Some(filter) = source_id {
            if binding.source_id != filter {
                continue;
            }
        }
        let (_, write_driver) = state.plugin_manifests_for_source(&binding.source_id).await;
        let Some(driver) = write_driver else { continue };
        // P0-1: check the driver's CURRENT registered manifest role; a read-role
        // plugin can never expose actions.* (skip it).
        if state.current_plugin_role(&driver).await == Some(protocol_wire::DriverRole::Read) {
            continue;
        }
        let Some(instance) = host.get(&driver) else { continue };
        if let Ok(result) = instance.call("actions.list", json!({})).await {
            items.push(json!({ "source_id": binding.source_id, "actions": result }));
        }
    }
    Ok(json!({ "items": items }))
}

async fn actions_request(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let request: ActionRequest =
        serde_json::from_value(params).map_err(|e| RequestError::invalid_params(e.to_string()))?;
    let result: ActionResult = state.request_action(request).await?;
    Ok(serde_json::to_value(result).map_err(|e| RequestError::internal(e.to_string()))?)
}

async fn actions_approve(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let approval_id = required_str(&params, "approval_id")?;
    let actor = params
        .get("actor")
        .and_then(|v| v.as_str())
        .unwrap_or("user");
    let result = state.approve_action(&approval_id, actor).await?;
    Ok(serde_json::to_value(result).map_err(|e| RequestError::internal(e.to_string()))?)
}

async fn actions_reject(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let approval_id = required_str(&params, "approval_id")?;
    let actor = params
        .get("actor")
        .and_then(|v| v.as_str())
        .unwrap_or("user");
    let result = state.reject_action(&approval_id, actor).await?;
    Ok(serde_json::to_value(result).map_err(|e| RequestError::internal(e.to_string()))?)
}

async fn actions_approvals_list(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let state_filter: Option<ApprovalState> = match params.get("state").and_then(|v| v.as_str()) {
        Some(raw) => Some(
            serde_json::from_value(Value::String(raw.to_string()))
                .map_err(|e| RequestError::invalid_params(e.to_string()))?,
        ),
        None => None,
    };
    let records: Vec<ApprovalRecord> = state.list_approvals(state_filter)?;
    Ok(json!({ "items": records }))
}

async fn actions_receipt_verify(
    state: &Arc<ContextdState>,
    params: Value,
) -> Result<Value, RequestError> {
    let approval_id = required_str(&params, "approval_id")?;
    let verified = params
        .get("verified")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| RequestError::invalid_params("verified (bool) is required"))?;
    let actor = params
        .get("actor")
        .and_then(|v| v.as_str())
        .unwrap_or("read_channel");
    let result = state.verify_receipt(&approval_id, verified, actor).await?;
    Ok(serde_json::to_value(result).map_err(|e| RequestError::internal(e.to_string()))?)
}

fn required_str(params: &Value, key: &str) -> Result<String, RequestError> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| RequestError::invalid_params(format!("{key} is required")))
}

/// Convenience for tests: register a started plugin instance in the host.
pub async fn attach_plugin(
    state: &Arc<ContextdState>,
    manifest: PluginManifest,
    config: Value,
) -> Result<Arc<PluginInstance>, RequestError> {
    state.start_plugin_manifest(manifest, config).await
}

/// Build a default state from a state directory and optional config file path.
pub async fn build_state(
    state_dir: &Path,
    config: Option<&Path>,
) -> Result<(Arc<ContextdState>, Option<crate::policy::GatewayConfig>), RequestError> {
    let store = crate::storage::open_state_dir(state_dir)
        .map_err(|e| RequestError::internal(format!("open state dir: {e}")))?;
    let state = ContextdState::new(Arc::new(store), state_dir.to_path_buf(), PluginHost::new());
    let cfg = match config {
        Some(path) => {
            let raw = std::fs::read_to_string(path)
                .map_err(|e| RequestError::internal(format!("read config: {e}")))?;
            let cfg: crate::policy::GatewayConfig = serde_json::from_str(&raw)
                .map_err(|e| RequestError::internal(format!("parse config: {e}")))?;
            Some(cfg)
        }
        None => None,
    };
    Ok((state, cfg))
}

/// Register sources + plugins + start plugin processes from a parsed config.
pub async fn apply_config(
    state: &Arc<ContextdState>,
    cfg: &crate::policy::GatewayConfig,
) -> Result<(), RequestError> {
    // 1. Load + validate every manifest first.
    async fn load(path: &str) -> Result<PluginManifest, RequestError> {
        crate::plugin_host::load_manifest(Path::new(path))
            .await
            .map_err(|e| RequestError::permission_denied(format!("plugin manifest: {e}")))
    }

    // 2. Register top-level plugins (gates role=read + actions.*).
    let mut to_start: Vec<(PluginManifest, Value)> = Vec::new();
    for entry in &cfg.plugins {
        let manifest = load(&entry.manifest).await?;
        state.register_plugin(manifest.clone()).await?;
        to_start.push((manifest, entry.config.clone().unwrap_or(json!({}))));
    }

    // 3. P0-1: a write_plugin manifest may never have role=read.
    //    Also pre-register the source-bound read/write launch plugins.
    let mut write_plugin_ids: Vec<(String, String)> = Vec::new();
    for (source_id, sc) in &cfg.sources {
        if let Some(launch) = &sc.write_plugin {
            let manifest = load(&launch.manifest).await?;
            crate::policy::ensure_writable_driver(&manifest)?;
            state.register_plugin(manifest.clone()).await?;
            write_plugin_ids.push((source_id.clone(), manifest.id.clone()));
            to_start.push((manifest, launch.config.clone().unwrap_or(json!({}))));
        }
        if let Some(launch) = &sc.read_plugin {
            let manifest = load(&launch.manifest).await?;
            state.register_plugin(manifest.clone()).await?;
            to_start.push((manifest, launch.config.clone().unwrap_or(json!({}))));
        }
    }

    // 4. Register source bindings (GUI write-policy gate + read-role gate).
    for (source_id, sc) in &cfg.sources {
        let binding = SourceBinding {
            source_id: source_id.clone(),
            read_driver: sc.read_driver.clone(),
            write_driver: sc.write_driver.clone(),
            write_enabled: sc.write_enabled,
            write_policy: sc.write_policy.clone(),
            ext: None,
        };
        state.register_source(binding, sc.write_transport).await?;
    }

    // 5. Start plugin processes.
    let mut started: Vec<String> = Vec::new();
    for (manifest, config) in to_start {
        let id = manifest.id.clone();
        state.start_plugin_manifest(manifest, config).await?;
        started.push(id);
    }

    // 6. P0-2: inspect each source's bound write driver `actions.list` and
    //    reject startup if a GUI action violates the source write_policy.
    for (source_id, sc) in &cfg.sources {
        let write_driver_id = sc
            .write_driver
            .clone()
            .or_else(|| {
                write_plugin_ids
                    .iter()
                    .find(|(sid, _)| sid == source_id)
                    .map(|(_, id)| id.clone())
            });
        let Some(driver_id) = write_driver_id else { continue };
        if started.iter().any(|id| id == &driver_id) {
            state
                .enforce_write_driver_gui_policy(source_id, &driver_id)
                .await?;
        }
    }
    Ok(())
}

/// Ensure a URN is valid (used by server tests).
pub fn check_urn(raw: &str) -> Result<Urn, RequestError> {
    Urn::new(raw).map_err(|e| RequestError::invalid_params(format!("invalid URN: {e}")))
}
