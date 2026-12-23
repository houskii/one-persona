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

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let stdin = tokio::io::stdin();
    let mut reader = tokio::io::BufReader::new(stdin);
    let mut out = tokio::io::stdout();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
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

    #[test]
    fn initialize_ok() {
        let r = handle("plugin.initialize", &json!({"protocol_version": "1.0"})).unwrap();
        assert_eq!(r["ok"], true);
    }
}
