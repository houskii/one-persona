//! `wechat-gui-write` — reserved WeChat pure-GUI write driver skeleton.
//!
//! Speaks the One Persona Plugin Wire Protocol v1 NDJSON JSON-RPC 2.0 subset on
//! stdin/stdout:
//! - `plugin.initialize` -> ok
//! - `plugin.health` -> `{ status: "unimplemented", ... }`
//! - `actions.list` -> one `send_message` ActionSpec with `transport: "gui"`,
//!   `risk_level: "high"`
//! - `actions.preview` -> human-readable preview with a GUI safety warning
//! - `actions.execute` -> JSON-RPC error `-32006 unimplemented`
//!
//! It is a placeholder so the gateway can mount a GUI write driver for the
//! `wechat` source and validate the GUI policy gates (allow_whitelist is
//! rejected at startup because the action declares `transport: "gui"`).

use protocol_wire::{json_rpc_error_codes, ActionPreview, ActionPreviewTarget, ActionSpec, RiskLevel, WriteTransport};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

const PLUGIN_ID: &str = "wechat-gui-write";
const UNIMPLEMENTED_MSG: &str = "WeChat GUI write driver is reserved and not yet implemented";
/// P0-4: maximum NDJSON frame size accepted from stdin (4 MiB, excluding the
/// trailing `\n`). Oversized frames are drained up to the next newline and
/// rejected without unbounded memory allocation.
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

fn actions() -> Vec<ActionSpec> {
    vec![ActionSpec {
        name: "send_message".into(),
        description: Some("Send a message through WeChat desktop UI automation (reserved, not yet implemented).".into()),
        transport: WriteTransport::Gui,
        risk_level: RiskLevel::High,
        args_schema: json!({
            "type": "object",
            "properties": {
                "conversation_urn": { "type": "string" },
                "text": { "type": "string" }
            },
            "required": ["conversation_urn", "text"]
        })
        .as_object()
        .cloned()
        .unwrap_or_default(),
    }]
}

fn preview(name: &str, args: &Value) -> ActionPreview {
    let target = args.get("conversation_urn").and_then(|v| v.as_str());
    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
    ActionPreview {
        action: name.to_string(),
        summary: format!(
            "Send message \u{201c}{}\u{201d} to {} via WeChat GUI automation (not yet implemented)",
            text,
            target.unwrap_or("(unknown target)")
        ),
        target: target.map(|urn| ActionPreviewTarget {
            conversation_urn: protocol_wire::Urn::new(urn).ok(),
            title: None,
        }),
        warnings: vec![
            "GUI automation driver is not yet implemented".into(),
            "GUI writes are high risk: they control the WeChat desktop window, clipboard and input".into(),
        ],
        expires_at_ms: None,
        ext: None,
    }
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message.into()}})
}

fn handle(method: &str, params: &Value) -> Result<Value, (i64, String)> {
    match method {
        "plugin.initialize" => Ok(json!({"ok": true, "protocol_version": "1.0"})),
        "plugin.shutdown" => Ok(json!({"ok": true})),
        "plugin.health" => Ok(json!({
            "status": "unimplemented",
            "message": UNIMPLEMENTED_MSG,
            "details": { "reserved": true, "plugin_id": PLUGIN_ID },
        })),
        "actions.list" => Ok(serde_json::to_value(actions()).unwrap_or_else(|_| json!([]))),
        "actions.preview" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("send_message");
            let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
            Ok(serde_json::to_value(preview(name, &args)).unwrap_or_else(|_| json!({})))
        }
        "actions.execute" => Err((json_rpc_error_codes::UNIMPLEMENTED, format!("{UNIMPLEMENTED_MSG} (-32006)"))),
        other => Err((
            json_rpc_error_codes::METHOD_NOT_FOUND,
            format!("method not found: {other}"),
        )),
    }
}

/// Bounded NDJSON frame reader. Reads at most [`MAX_FRAME_BYTES`] bytes per
/// frame; an oversized frame is drained up to the next newline and reported as
/// `Ok(Some(FrameRead::TooLarge))` without allocating more than the limit.
async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return Ok(Some(buf));
        }
        if let Some(pos) = available.iter().position(|b| *b == b'\n') {
            // Frame completes at `pos`. If it exceeds the limit, drop it.
            if buf.len() + pos > MAX_FRAME_BYTES {
                reader.consume(pos + 1);
                return Ok(Some(Vec::new()));
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            return Ok(Some(buf));
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
        if buf.len() > MAX_FRAME_BYTES {
            // Oversized frame: drain until the next newline or EOF, then drop.
            buf.clear();
            loop {
                let avail = reader.fill_buf().await?;
                if avail.is_empty() {
                    return Ok(Some(Vec::new()));
                }
                if let Some(pos) = avail.iter().position(|b| *b == b'\n') {
                    reader.consume(pos + 1);
                    return Ok(Some(Vec::new()));
                }
                let len = avail.len();
                reader.consume(len);
            }
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let stdin = tokio::io::stdin();
    let mut reader = tokio::io::BufReader::new(stdin);
    let mut out = tokio::io::stdout();
    loop {
        let line_bytes = match read_bounded_line(&mut reader).await {
            Ok(Some(bytes)) => bytes,
            Ok(None) | Err(_) => break,
        };
        if line_bytes.is_empty() {
            // Oversized frame drained: reject with an explicit parse error.
            let resp = rpc_error(
                Value::Null,
                json_rpc_error_codes::INVALID_REQUEST,
                format!("frame exceeds max size of {MAX_FRAME_BYTES} bytes"),
            );
            let _ = out.write_all(format!("{resp}\n").as_bytes()).await;
            let _ = out.flush().await;
            continue;
        }
        let line = String::from_utf8_lossy(&line_bytes).into_owned();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let frame: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                let resp = rpc_error(Value::Null, json_rpc_error_codes::PARSE_ERROR, format!("parse error: {err}"));
                let _ = out.write_all(format!("{resp}\n").as_bytes()).await;
                let _ = out.flush().await;
                continue;
            }
        };
        let Some(id) = frame.get("id").cloned() else {
            continue; // notification: ignored
        };
        let method = frame.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));
        let resp = match handle(method, &params) {
            Ok(result) => rpc_result(id, result),
            Err((code, message)) => rpc_error(id, code, message),
        };
        let _ = out.write_all(format!("{resp}\n").as_bytes()).await;
        let _ = out.flush().await;
        if method == "plugin.shutdown" {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_list_declares_gui_transport_and_high_risk() {
        let specs = actions();
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].name, "send_message");
        assert_eq!(specs[0].transport, WriteTransport::Gui);
        assert_eq!(specs[0].risk_level, RiskLevel::High);
        let value = serde_json::to_value(&specs[0]).unwrap();
        assert_eq!(value["transport"], "gui");
    }

    #[test]
    fn health_is_unimplemented() {
        let h = handle("plugin.health", &json!({})).unwrap();
        assert_eq!(h["status"], "unimplemented");
        assert!(h["message"].as_str().unwrap().contains("reserved"));
    }

    #[test]
    fn execute_returns_unimplemented_error() {
        let err = handle("actions.execute", &json!({"name": "send_message", "args": {}})).unwrap_err();
        assert_eq!(err.0, json_rpc_error_codes::UNIMPLEMENTED);
        assert_eq!(err.0, -32006);
    }

    #[test]
    fn preview_carries_gui_warning() {
        let p = handle(
            "actions.preview",
            &json!({"name": "send_message", "args": {"conversation_urn": "op://wechat/conversation/wxid_grp", "text": "hi"}}),
        )
        .unwrap();
        let warnings = p["warnings"].as_array().unwrap();
        assert!(warnings.iter().any(|w| w.as_str().unwrap().contains("not yet implemented")));
        assert_eq!(p["target"]["conversation_urn"], "op://wechat/conversation/wxid_grp");
    }

    #[tokio::test]
    async fn oversized_ndjson_frame_is_drained_and_skipped() {
        // An oversized frame (no newline until far past the limit) followed by
        // a normal frame: the oversized one must be drained and skipped without
        // unbounded growth, and the next valid frame must still parse.
        let mut input: Vec<u8> = Vec::new();
        input.extend_from_slice(&vec![b'a'; MAX_FRAME_BYTES + 4096]);
        input.extend_from_slice(b"\n");
        input.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"plugin.health\"}\n");
        let mut reader = tokio::io::BufReader::new(std::io::Cursor::new(input));
        // First read: oversized frame -> empty marker (drained up to newline).
        let first = read_bounded_line(&mut reader).await.unwrap().expect("first frame");
        assert!(first.is_empty(), "oversized frame is dropped");
        // Second read: the valid frame after it.
        let second = read_bounded_line(&mut reader).await.unwrap().expect("second frame");
        let frame: Value = serde_json::from_slice(&second).unwrap();
        assert_eq!(frame["method"], "plugin.health");
        assert_eq!(frame["id"], 7);
        // EOF after that.
        assert!(read_bounded_line(&mut reader).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn oversized_ndjson_frame_split_across_chunks_is_rejected() {
        // The reader buffers only up to the limit; the frame's bytes arrive in
        // two chunks and the frame exceeds MAX_FRAME_BYTES in total.
        let mut input: Vec<u8> = Vec::new();
        input.extend_from_slice(&vec![b'b'; MAX_FRAME_BYTES + 1]);
        input.extend_from_slice(b"\n");
        input.extend_from_slice(b"{\"jsonrpc\":\"2.0\",\"id\":8,\"method\":\"plugin.health\"}\n");
        let mut reader = tokio::io::BufReader::new(std::io::Cursor::new(input));
        let first = read_bounded_line(&mut reader).await.unwrap().expect("oversized marker");
        assert!(first.is_empty(), "frame over the limit rejected");
        let second = read_bounded_line(&mut reader).await.unwrap().expect("next frame");
        let frame: Value = serde_json::from_slice(&second).unwrap();
        assert_eq!(frame["id"], 8);
    }

    #[test]
    fn initialize_ok() {
        let r = handle("plugin.initialize", &json!({"protocol_version": "1.0"})).unwrap();
        assert_eq!(r["ok"], true);
    }
}
