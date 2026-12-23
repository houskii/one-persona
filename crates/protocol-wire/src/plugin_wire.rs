//! Plugin Wire Protocol v1 (§4.1).
//!
//! Mirrors `packages/protocol/src/plugin-wire.ts`: manifest shape + read-only
//! isolation rule, health state machine, JSON-RPC 2.0 envelopes and the
//! standard plugin error codes (-32001..-32007).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::write_permission::{DriverRole, RiskLevel, WritePolicy};

pub const PLUGIN_MANIFEST_PROTOCOL_VERSION: &str = "1.0";
pub const PLUGIN_MANIFEST_FILENAME: &str = "one-persona-plugin.json";
pub const JSONRPC_VERSION: &str = "2.0";

/// Environment map for stdio plugins: `Record<string, string>` in TS.
pub type PluginEnv = BTreeMap<String, String>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PluginRuntime {
    Stdio {
        command: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        env: Option<PluginEnv>,
    },
    UnixSocket {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
}

impl PluginRuntime {
    /// TS `command` is `array(string().min(1)).min(1)`.
    pub fn validate(&self) -> Result<(), String> {
        match self {
            PluginRuntime::Stdio { command, .. } => validate_command(command),
            PluginRuntime::UnixSocket { command, path } => {
                if let Some(command) = command {
                    validate_command(command)?;
                }
                if let Some(path) = path {
                    if path.is_empty() {
                        return Err("runtime.path must be non-empty".into());
                    }
                }
                Ok(())
            }
        }
    }
}

fn validate_command(command: &[String]) -> Result<(), String> {
    if command.is_empty() {
        return Err("runtime.command must be a non-empty array".into());
    }
    if command.iter().any(|arg| arg.is_empty()) {
        return Err("runtime.command must not contain empty strings".into());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginManifest {
    pub protocol_version: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub role: DriverRole,
    pub runtime: PluginRuntime,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default = "default_config_schema")]
    pub config_schema: serde_json::Map<String, Value>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_command: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<RiskLevel>,
    /// Optional write gate policy advertised by a write/hybrid plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_policy: Option<WritePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_versions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<serde_json::Map<String, Value>>,
}

fn default_config_schema() -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    map.insert("type".into(), Value::String("object".into()));
    map.insert("properties".into(), serde_json::json!({}));
    map
}

/// Namespaces a capability may live in.
pub const CAPABILITY_NAMESPACES: &[&str] = &["read.", "tools.", "actions.", "events.", "memory."];

/// Allowed plugin permission names.
pub const PLUGIN_PERMISSIONS: &[&str] = &[
    "fs.read",
    "fs.read_media",
    "net.http",
    "gui.automation",
    "keychain.read",
    "clipboard.read",
    "clipboard.write",
    "screen.capture",
];

impl PluginManifest {
    /// Validate the manifest.
    ///
    /// - `protocol_version` must equal `"1.0"`.
    /// - `id` must match `^[a-z0-9][a-z0-9._-]{1,63}$`.
    /// - `version` must look like semver.
    /// - **isolation rule**: `role == Read` must not declare any `actions.*`
    ///   capability.
    /// - every capability must use a known namespace.
    pub fn validate(&self) -> Result<(), String> {
        if self.protocol_version != PLUGIN_MANIFEST_PROTOCOL_VERSION {
            return Err(format!(
                "protocol_version must be {:?}, got {:?}",
                PLUGIN_MANIFEST_PROTOCOL_VERSION, self.protocol_version
            ));
        }
        validate_plugin_id(&self.id)?;
        validate_semver(&self.version)?;
        self.runtime.validate()?;
        if let Some(name) = &self.name {
            if name.is_empty() {
                return Err("name must be non-empty when present".into());
            }
        }
        if let Some(auth_command) = &self.auth_command {
            validate_command(auth_command).map_err(|e| format!("auth_command: {e}"))?;
        }
        if let Some(write_policy) = &self.write_policy {
            write_policy.validate()?;
        }

        if self.role == DriverRole::Read {
            let illegal: Vec<&String> = self
                .capabilities
                .iter()
                .filter(|cap| cap.starts_with("actions."))
                .collect();
            if !illegal.is_empty() {
                return Err(format!(
                    "role=\"read\" plugins must not declare actions.* capabilities (found: {})",
                    illegal
                        .iter()
                        .map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
        }
        for cap in &self.capabilities {
            if !CAPABILITY_NAMESPACES
                .iter()
                .any(|ns| cap.starts_with(ns))
            {
                return Err(format!("unknown capability namespace: {cap}"));
            }
        }
        for perm in &self.permissions {
            if !PLUGIN_PERMISSIONS.contains(&perm.as_str()) {
                return Err(format!("unknown plugin permission: {perm}"));
            }
        }
        Ok(())
    }
}

fn validate_plugin_id(id: &str) -> Result<(), String> {
    let bytes = id.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return Err(format!("invalid plugin id: {id:?}"));
    }
    let first = bytes[0] as char;
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(format!("invalid plugin id: {id:?}"));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
    {
        return Err(format!("invalid plugin id: {id:?}"));
    }
    Ok(())
}

fn validate_semver(version: &str) -> Result<(), String> {
    // ^\d+\.\d+\.\d+([-+].+)?$
    let core = version
        .split(['-', '+'])
        .next()
        .unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    let numeric = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    if parts.len() != 3 || !parts.iter().all(|p| numeric(p)) {
        return Err(format!("semver required: {version:?}"));
    }
    Ok(())
}

/// Standard plugin health state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthStatus {
    Ok,
    Starting,
    Degraded,
    AuthRequired,
    Unimplemented,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginHealth {
    pub status: HealthStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Map<String, Value>>,
}

/// Lifecycle methods of Plugin Wire Protocol v1.
pub const PLUGIN_LIFECYCLE_METHODS: &[&str] = &[
    "plugin.initialize",
    "plugin.health",
    "plugin.shutdown",
    "event.emit",
    "actions.list",
    "actions.preview",
    "actions.execute",
];

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 envelopes
// ---------------------------------------------------------------------------

/// A JSON-RPC version tag. Deserializes only the literal `"2.0"` and always
/// serializes as `"2.0"`, matching TS `z.literal("2.0")`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct JsonRpcVersion;

impl Serialize for JsonRpcVersion {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(JSONRPC_VERSION)
    }
}

impl<'de> Deserialize<'de> for JsonRpcVersion {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        if raw == JSONRPC_VERSION {
            Ok(JsonRpcVersion)
        } else {
            Err(serde::de::Error::custom(format!(
                "jsonrpc must be {JSONRPC_VERSION:?}, got {raw:?}"
            )))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcId {
    String(String),
    Number(i64),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: JsonRpcVersion,
    pub id: JsonRpcId,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl JsonRpcRequest {
    /// TS `jsonrpc: literal("2.0")` + `method: string().min(1)`.
    pub fn validate(&self) -> Result<(), String> {
        validate_jsonrpc_method(&self.method)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcNotification {
    pub jsonrpc: JsonRpcVersion,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl JsonRpcNotification {
    pub fn validate(&self) -> Result<(), String> {
        validate_jsonrpc_method(&self.method)
    }
}

fn validate_jsonrpc_method(method: &str) -> Result<(), String> {
    if method.is_empty() {
        return Err("jsonrpc method must be non-empty".into());
    }
    Ok(())
}

/// Success response. `deny_unknown_fields` rejects a frame that also carries
/// `error` (JSON-RPC forbids both `result` and `error` on one response).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcSuccessResponse {
    pub jsonrpc: JsonRpcVersion,
    pub id: JsonRpcId,
    pub result: Value,
}

/// Error response. `deny_unknown_fields` rejects a frame that also carries
/// `result`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcErrorResponse {
    pub jsonrpc: JsonRpcVersion,
    pub id: Option<JsonRpcId>,
    pub error: JsonRpcError,
}

impl JsonRpcSuccessResponse {
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

impl JsonRpcErrorResponse {
    /// TS `JsonRpcErrorSchema.message` is a plain `string`, so only structural
    /// constraints (literal version, `result` forbidden) apply here.
    pub fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcResponse {
    Success(JsonRpcSuccessResponse),
    Error(JsonRpcErrorResponse),
}

impl JsonRpcResponse {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            JsonRpcResponse::Success(response) => response.validate(),
            JsonRpcResponse::Error(response) => response.validate(),
        }
    }
}

/// Standard JSON-RPC 2.0 error codes plus One Persona plugin codes.
pub mod json_rpc_error_codes {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;

    pub const AUTH_REQUIRED: i64 = -32001;
    pub const PERMISSION_DENIED: i64 = -32002;
    pub const RATE_LIMITED: i64 = -32003;
    pub const TRANSIENT_MIRROR_ERROR: i64 = -32004;
    pub const TARGET_MISMATCH: i64 = -32005;
    pub const UNIMPLEMENTED: i64 = -32006;
    pub const AMBIGUOUS_WRITE: i64 = -32007;
}

/// All standard One Persona plugin error codes (-32001..-32007).
pub const PLUGIN_ERROR_CODES: [i64; 7] = [-32001, -32002, -32003, -32004, -32005, -32006, -32007];

/// Map a standard plugin error code to its machine name.
pub fn plugin_error_name(code: i64) -> Option<&'static str> {
    Some(match code {
        -32001 => "auth_required",
        -32002 => "permission_denied",
        -32003 => "rate_limited",
        -32004 => "transient_mirror_error",
        -32005 => "target_mismatch",
        -32006 => "unimplemented",
        -32007 => "ambiguous_write",
        _ => return None,
    })
}

/// Build a JSON-RPC error payload.
pub fn json_rpc_error(code: i64, message: impl Into<String>, data: Option<Value>) -> JsonRpcError {
    JsonRpcError {
        code,
        message: message.into(),
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::write_permission::RiskLevel;

    fn base_manifest(role: DriverRole, capabilities: Vec<&str>) -> PluginManifest {
        PluginManifest {
            protocol_version: PLUGIN_MANIFEST_PROTOCOL_VERSION.into(),
            id: "im-shadow-wechat-read".into(),
            name: None,
            version: "0.1.0".into(),
            description: None,
            role,
            runtime: PluginRuntime::Stdio {
                command: vec!["im-shadow-wechat-read".into()],
                env: None,
            },
            capabilities: capabilities.into_iter().map(String::from).collect(),
            config_schema: default_config_schema(),
            permissions: vec!["fs.read".into()],
            auth_command: None,
            risk_level: Some(RiskLevel::Low),
            write_policy: None,
            protocol_versions: None,
            ext: None,
        }
    }

    #[test]
    fn read_role_cannot_declare_actions() {
        let ok = base_manifest(DriverRole::Read, vec!["read.conversations.list"]);
        assert!(ok.validate().is_ok());

        let bad = base_manifest(DriverRole::Read, vec!["read.x", "actions.execute"]);
        assert!(bad.validate().is_err());

        let write = base_manifest(DriverRole::Write, vec!["actions.send_message"]);
        assert!(write.validate().is_ok());
    }

    #[test]
    fn stdio_command_must_be_non_empty_without_empty_args() {
        let mut ok = base_manifest(DriverRole::Read, vec!["read.conversations.list"]);
        if let PluginRuntime::Stdio { command, .. } = &mut ok.runtime {
            command.clear();
            command.push("im-shadow-wechat-read".into());
        }
        assert!(ok.validate().is_ok());

        let mut empty = base_manifest(DriverRole::Read, vec!["read.conversations.list"]);
        if let PluginRuntime::Stdio { command, .. } = &mut empty.runtime {
            command.clear();
        }
        assert!(empty.validate().is_err(), "empty command must be rejected");

        let mut empty_arg = base_manifest(DriverRole::Read, vec!["read.conversations.list"]);
        if let PluginRuntime::Stdio { command, .. } = &mut empty_arg.runtime {
            command.push(String::new());
        }
        assert!(empty_arg.validate().is_err(), "empty command arg must be rejected");
    }

    #[test]
    fn stdio_env_is_string_to_string() {
        let json = serde_json::json!({
            "kind": "stdio",
            "command": ["plugin"],
            "env": {"A": "1"}
        });
        let parsed: PluginRuntime = serde_json::from_value(json).unwrap();
        if let PluginRuntime::Stdio { env, .. } = &parsed {
            assert_eq!(env.as_ref().unwrap().get("A").map(String::as_str), Some("1"));
        } else {
            panic!("expected stdio variant");
        }

        // TS Record<string,string> rejects a numeric env value.
        let bad = serde_json::json!({
            "kind": "stdio",
            "command": ["plugin"],
            "env": {"A": 1}
        });
        let parsed: Result<PluginRuntime, _> = serde_json::from_value(bad);
        assert!(parsed.is_err(), "non-string env value must be rejected");
    }

    #[test]
    fn jsonrpc_requires_version_2_0_and_non_empty_method() {
        let ok: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "plugin.health"
        }))
        .unwrap();
        assert!(ok.validate().is_ok());

        let wrong_version: Result<JsonRpcRequest, _> = serde_json::from_value(serde_json::json!({
            "jsonrpc": "1.0", "id": 1, "method": "plugin.health"
        }));
        assert!(wrong_version.is_err(), "jsonrpc != 2.0 must be rejected");

        let empty_method: JsonRpcRequest = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": ""
        }))
        .unwrap();
        assert!(empty_method.validate().is_err(), "empty method must be rejected");

        let notif: JsonRpcNotification = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "method": ""
        }))
        .unwrap();
        assert!(notif.validate().is_err());
    }

    #[test]
    fn jsonrpc_response_cannot_carry_both_result_and_error() {
        let ok_response: JsonRpcResponse = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "result": {"a": 1}
        }))
        .unwrap();
        assert!(ok_response.validate().is_ok());

        let error_response: JsonRpcResponse = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "error": {"code": -32001, "message": "auth"}
        }))
        .unwrap();
        assert!(error_response.validate().is_ok());

        let both = serde_json::json!({
            "jsonrpc": "2.0", "id": 1,
            "result": {"a": 1},
            "error": {"code": -32001, "message": "auth"}
        });
        let parsed: Result<JsonRpcResponse, _> = serde_json::from_value(both);
        assert!(parsed.is_err(), "response with both result and error must be rejected");

        let bad_version: Result<JsonRpcResponse, _> = serde_json::from_value(serde_json::json!({
            "jsonrpc": "2.1", "id": 1, "result": 1
        }));
        assert!(bad_version.is_err(), "response jsonrpc != 2.0 must be rejected");
    }

    #[test]
    fn plugin_error_codes_cover_standard_range() {
        assert_eq!(PLUGIN_ERROR_CODES, [-32001, -32002, -32003, -32004, -32005, -32006, -32007]);
        assert_eq!(plugin_error_name(-32001), Some("auth_required"));
        assert_eq!(plugin_error_name(-32007), Some("ambiguous_write"));
        assert_eq!(plugin_error_name(-32000), None);
    }
}
