//! Write & Permission Isolation Protocol v1 (§3).
//!
//! Mirrors `packages/protocol/src/write-permission.ts`, including:
//! - `transport == "gui"` must not use `allow_whitelist` unless
//!   `unsafe_gui_whitelist == true` (validated in [`WritePolicy::validate`]);
//! - mandatory non-empty `idempotency_key` on [`ActionRequest`];
//! - approval state machine via [`can_transition`].

use serde::{Deserialize, Serialize};

use crate::context_read::JsonObject;
use crate::urn::Urn;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverRole {
    Read,
    Write,
    Memory,
    Hybrid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteTransport {
    Http,
    Gui,
    Api,
    Local,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WritePolicyMode {
    Deny,
    Confirm,
    AllowWhitelist,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WhitelistTarget {
    Wildcard(Wildcard),
    Urn(Urn),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Wildcard {
    /// The literal `"*"`.
    #[serde(rename = "*")]
    Star,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WritePolicy {
    pub default: WritePolicyMode,
    #[serde(default)]
    pub whitelist_targets: Vec<WhitelistTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limit_per_hour: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transport: Option<WriteTransport>,
    /// Dangerous opt-in required to combine `transport: "gui"` with
    /// `allow_whitelist`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsafe_gui_whitelist: Option<bool>,
}

impl WritePolicy {
    /// Shape-level validation (mirrors the Zod `.superRefine`).
    ///
    /// Rules:
    /// 1. `transport == "gui"` + `default == "allow_whitelist"` is rejected
    ///    unless `unsafe_gui_whitelist == Some(true)`.
    /// 2. Even with the switch, gui whitelist must pin exactly one explicit
    ///    target (no wildcard).
    pub fn validate(&self) -> Result<(), String> {
        if self.transport != Some(WriteTransport::Gui)
            || self.default != WritePolicyMode::AllowWhitelist
        {
            return Ok(());
        }
        if self.unsafe_gui_whitelist != Some(true) {
            return Err(
                "transport=\"gui\" forbids write policy \"allow_whitelist\" unless unsafe_gui_whitelist is explicitly true"
                    .into(),
            );
        }
        let targets = &self.whitelist_targets;
        if targets.len() != 1 || matches!(targets[0], WhitelistTarget::Wildcard(_)) {
            return Err(
                "transport=\"gui\" with unsafe_gui_whitelist requires exactly one explicit whitelist target (no wildcard)"
                    .into(),
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SourceBinding {
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_driver: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write_driver: Option<String>,
    #[serde(default)]
    pub write_enabled: bool,
    pub write_policy: WritePolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<JsonObject>,
}

impl SourceBinding {
    pub fn validate(&self) -> Result<(), String> {
        if self.source_id.is_empty() {
            return Err("source_binding.source_id must be non-empty".into());
        }
        self.write_policy.validate()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionSpec {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub transport: WriteTransport,
    pub risk_level: RiskLevel,
    #[serde(default = "default_args_schema")]
    pub args_schema: JsonObject,
}

fn default_args_schema() -> JsonObject {
    let mut map = JsonObject::new();
    map.insert(
        "type".into(),
        serde_json::Value::String("object".into()),
    );
    map.insert("properties".into(), serde_json::json!({}));
    map
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionPreviewTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_urn: Option<Urn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionPreview {
    pub action: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionPreviewTarget>,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<JsonObject>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalState {
    Proposed,
    Denied,
    PendingApproval,
    Rejected,
    Executing,
    AwaitingReceipt,
    Verified,
    Unconfirmed,
    Failed,
}

/// Allowed approval transitions, mirroring §3.4 and the TS `canTransitionApproval`.
pub fn can_transition(from: ApprovalState, to: ApprovalState) -> bool {
    use ApprovalState::*;
    if from == to {
        return false;
    }
    matches!(
        (from, to),
        (Proposed, Denied)
            | (Proposed, PendingApproval)
            | (Proposed, Executing)
            | (PendingApproval, Rejected)
            | (PendingApproval, Executing)
            | (Executing, Failed)
            | (Executing, AwaitingReceipt)
            | (AwaitingReceipt, Verified)
            | (AwaitingReceipt, Unconfirmed)
    )
}

/// Apply a transition, returning the next state or an error when illegal.
pub fn transition_approval(
    from: ApprovalState,
    to: ApprovalState,
) -> Result<ApprovalState, String> {
    if can_transition(from, to) {
        Ok(to)
    } else {
        Err(format!("illegal approval transition: {from:?} -> {to:?}"))
    }
}

/// Terminal approval states have no outgoing edges.
pub const APPROVAL_TERMINAL_STATES: &[ApprovalState] = &[
    ApprovalState::Denied,
    ApprovalState::Rejected,
    ApprovalState::Failed,
    ApprovalState::Verified,
    ApprovalState::Unconfirmed,
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalEvent {
    pub at_ms: u64,
    pub from: Option<ApprovalState>,
    pub to: ApprovalState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApprovalRecord {
    pub id: String,
    pub source_id: String,
    pub action: String,
    #[serde(default)]
    pub args: JsonObject,
    pub risk_level: RiskLevel,
    pub transport: WriteTransport,
    pub state: ApprovalState,
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<ActionPreview>,
    pub requested_by: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_ref: Option<String>,
    #[serde(default)]
    pub history: Vec<ApprovalEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<JsonObject>,
}

impl ApprovalRecord {
    /// Validate that `history` is a legal walk of the approval state machine
    /// ending in `state`. Returns the list of problems (empty = valid).
    pub fn validate_history(&self) -> Vec<String> {
        let mut problems = Vec::new();
        let mut current: Option<ApprovalState> = None;
        for (i, event) in self.history.iter().enumerate() {
            match (&event.from, &current) {
                (None, _) if i == 0 => {}
                (Some(from), Some(prev)) if from == prev => {}
                (Some(from), _) => problems.push(format!(
                    "history[{i}].from ({from:?}) != previous state ({current:?})"
                )),
                (None, _) => problems.push(format!("history[{i}].from must be null")),
            }
            match &event.from {
                None => {
                    if event.to != ApprovalState::Proposed {
                        problems.push(format!(
                            "history[0].to must be \"proposed\", got {:?}",
                            event.to
                        ));
                    }
                }
                Some(from) => {
                    if !can_transition(*from, event.to) {
                        problems.push(format!(
                            "illegal transition at history[{i}]: {from:?} -> {:?}",
                            event.to
                        ));
                    }
                }
            }
            current = Some(event.to);
        }
        if !self.history.is_empty() && current != Some(self.state) {
            problems.push(format!(
                "history ends in {:?} but record.state is {:?}",
                current, self.state
            ));
        }
        if self.history.is_empty() && self.state != ApprovalState::Proposed {
            problems.push(format!(
                "record.state {:?} requires a non-empty history from \"proposed\"",
                self.state
            ));
        }
        problems
    }

    /// Shape + state-machine validation.
    pub fn validate(&self) -> Result<(), String> {
        if self.id.is_empty() {
            return Err("approval_record.id must be non-empty".into());
        }
        if self.idempotency_key.is_empty() {
            return Err("approval_record.idempotency_key must be non-empty".into());
        }
        let problems = self.validate_history();
        if problems.is_empty() {
            Ok(())
        } else {
            Err(problems.join("; "))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionRequest {
    pub source_id: String,
    pub action: String,
    #[serde(default)]
    pub args: JsonObject,
    /// Must be non-empty: the ledger's dedupe key for exactly-once writes.
    pub idempotency_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<JsonObject>,
}

impl ActionRequest {
    pub fn validate(&self) -> Result<(), String> {
        if self.source_id.is_empty() {
            return Err("action_request.source_id must be non-empty".into());
        }
        if self.action.is_empty() {
            return Err("action_request.action must be non-empty".into());
        }
        if self.idempotency_key.is_empty() {
            return Err("action_request.idempotency_key must be non-empty".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionOutcome {
    Accepted,
    Failed,
    ApprovalRequired,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionResultError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<JsonObject>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionResult {
    pub outcome: ActionOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<ApprovalState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ActionResultError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executed_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<JsonObject>,
}

/// Standard write error codes surfaced by the gateway / write drivers.
pub const WRITE_ERROR_CODES: &[&str] = &[
    "policy_denied",
    "write_unavailable",
    "approval_required",
    "user_active_deferred",
    "target_mismatch",
    "ambiguous_write",
    "duplicate_idempotency_key",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gui_allow_whitelist_is_rejected_without_switch() {
        let policy = WritePolicy {
            default: WritePolicyMode::AllowWhitelist,
            whitelist_targets: vec![WhitelistTarget::Urn(
                Urn::new("op://wechat/conversation/10293847").unwrap(),
            )],
            rate_limit_per_hour: None,
            transport: Some(WriteTransport::Gui),
            unsafe_gui_whitelist: None,
        };
        assert!(policy.validate().is_err());

        let opted_in = WritePolicy {
            unsafe_gui_whitelist: Some(true),
            ..policy.clone()
        };
        assert!(opted_in.validate().is_ok());

        let http = WritePolicy {
            transport: Some(WriteTransport::Http),
            unsafe_gui_whitelist: None,
            ..policy
        };
        assert!(http.validate().is_ok());
    }

    #[test]
    fn state_machine_edges() {
        use ApprovalState::*;
        assert!(can_transition(Proposed, PendingApproval));
        assert!(can_transition(PendingApproval, Executing));
        assert!(!can_transition(Verified, Executing));
        assert!(!can_transition(Unconfirmed, Executing));
        assert!(!can_transition(Proposed, Proposed));
        for terminal in APPROVAL_TERMINAL_STATES {
            for target in [
                Proposed,
                Denied,
                PendingApproval,
                Rejected,
                Executing,
                AwaitingReceipt,
                Verified,
                Unconfirmed,
                Failed,
            ] {
                assert!(!can_transition(*terminal, target));
            }
        }
    }
}
