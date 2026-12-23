//! Four-layer permission isolation and the write policy engine.
//!
//! Layers implemented here:
//! 1. **Manifest declaration gate** — a `role: read` plugin that declares any
//!    `actions.*` capability is rejected with `-32002 permission_denied`.
//! 2. **Source binding gate** — a `transport: gui` write driver using
//!    `allow_whitelist` is rejected unless `unsafe_gui_whitelist == true` and
//!    exactly one explicit (non-wildcard) whitelist target is pinned.
//! 3. **Policy gate** — `deny` / `confirm` / `allow_whitelist` with a sliding
//!    1-hour rate limit per source.
//! 4. **Execution gate** — approval state machine, idempotent ledger claim
//!    (`BEGIN IMMEDIATE`), global `gui_mutex`, driver execute + read-back
//!    receipt verification.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use protocol_wire::{
    json_rpc_error_codes, ActionOutcome, ActionPreview, ActionResult, ActionResultError,
    ActionRequest, ApprovalRecord, ApprovalState, ContextItem, DriverRole, JsonObject, PluginManifest,
    RiskLevel, SourceBinding, WhitelistTarget, WritePolicyMode, WriteTransport, WRITE_ERROR_CODES,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{Mutex, RwLock};

use crate::plugin_host::{PluginHost, PluginHostError, PluginInstance};
use crate::storage::{now_ms, StorageError, Store};

/// Errors surfaced to RPC callers (mapped onto JSON-RPC error codes).
#[derive(Debug, Clone)]
pub struct RequestError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RequestError {
    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self {
            code: json_rpc_error_codes::PERMISSION_DENIED,
            message: message.into(),
            data: None,
        }
    }
    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self {
            code: json_rpc_error_codes::INVALID_PARAMS,
            message: message.into(),
            data: None,
        }
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: json_rpc_error_codes::INTERNAL_ERROR,
            message: message.into(),
            data: None,
        }
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: json_rpc_error_codes::INTERNAL_ERROR,
            message: message.into(),
            data: None,
        }
    }
    pub fn rate_limited(message: impl Into<String>) -> Self {
        Self {
            code: json_rpc_error_codes::RATE_LIMITED,
            message: message.into(),
            data: None,
        }
    }
    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

/// Per-source sliding-window rate limiter (1 hour).
#[derive(Default)]
struct RateLimiter {
    hits: HashMap<String, VecDeque<u64>>,
}

impl RateLimiter {
    fn check_and_record(&mut self, source_id: &str, limit_per_hour: u32) -> Result<(), RequestError> {
        let now = now_ms();
        let window_start = now.saturating_sub(3_600_000);
        let queue = self.hits.entry(source_id.to_string()).or_default();
        while queue.front().is_some_and(|ts| *ts < window_start) {
            queue.pop_front();
        }
        if queue.len() as u32 >= limit_per_hour {
            return Err(RequestError::rate_limited(format!(
                "rate_limit_per_hour ({limit_per_hour}) exceeded for source {source_id}"
            )));
        }
        queue.push_back(now);
        Ok(())
    }
}

/// Optional local config loaded from `--config <path>`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct GatewayConfig {
    #[serde(default)]
    pub sources: HashMap<String, SourceConfig>,
    #[serde(default)]
    pub plugins: Vec<PluginConfigEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SourceConfig {
    pub read_driver: Option<String>,
    pub write_driver: Option<String>,
    #[serde(default)]
    pub write_enabled: bool,
    pub write_policy: protocol_wire::WritePolicy,
    #[serde(default)]
    pub write_transport: Option<WriteTransport>,
    #[serde(default)]
    pub read_plugin: Option<PluginLaunch>,
    #[serde(default)]
    pub write_plugin: Option<PluginLaunch>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PluginLaunch {
    /// Path to `one-persona-plugin.json`.
    pub manifest: String,
    #[serde(default)]
    pub config: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PluginConfigEntry {
    pub manifest: String,
    #[serde(default)]
    pub config: Option<Value>,
}

/// Mutable policy registry shared across RPC handlers.
struct Registry {
    sources: HashMap<String, SourceBinding>,
    /// source_id -> bound write plugin id.
    write_driver_for: HashMap<String, String>,
    /// source_id -> bound read plugin id.
    read_driver_for: HashMap<String, String>,
    /// plugin id -> manifest.
    plugins: HashMap<String, PluginManifest>,
    /// source_id -> write transport (from binding / driver manifest).
    write_transport_for: HashMap<String, WriteTransport>,
    rate_limiter: RateLimiter,
}

/// The gateway state: store + plugin host + policy.
pub struct ContextdState {
    pub store: Arc<Store>,
    pub state_dir: PathBuf,
    pub host: Arc<RwLock<PluginHost>>,
    registry: Arc<RwLock<Registry>>,
    /// Global mutex ensuring at most one GUI write action executes at a time.
    pub gui_mutex: Arc<Mutex<()>>,
    /// Serialises the write approval workflow so concurrent requests with the
    /// same idempotency key cannot race.
    write_flow_mutex: Arc<Mutex<()>>,
    /// Set to false during shutdown so plugins don't get restarted.
    running: Arc<AtomicBool>,
}

impl ContextdState {
    pub fn new(store: Arc<Store>, state_dir: PathBuf, host: PluginHost) -> Arc<Self> {
        Arc::new(Self {
            store,
            state_dir,
            host: Arc::new(RwLock::new(host)),
            registry: Arc::new(RwLock::new(Registry {
                sources: HashMap::new(),
                write_driver_for: HashMap::new(),
                read_driver_for: HashMap::new(),
                plugins: HashMap::new(),
                write_transport_for: HashMap::new(),
                rate_limiter: Default::default(),
            })),
            gui_mutex: Arc::new(Mutex::new(())),
            write_flow_mutex: Arc::new(Mutex::new(())),
            running: Arc::new(AtomicBool::new(true)),
        })
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn mark_stopped(&self) {
        self.running.store(false, Ordering::SeqCst);
    }

    /// Validate and register a plugin manifest. Enforces the manifest
    /// declaration gate: `role == read` must not declare `actions.*`.
    pub async fn register_plugin(&self, manifest: PluginManifest) -> Result<(), RequestError> {
        manifest
            .validate()
            .map_err(RequestError::permission_denied)?;
        if manifest.role == DriverRole::Read {
            let illegal: Vec<&String> = manifest
                .capabilities
                .iter()
                .filter(|cap| cap.starts_with("actions."))
                .collect();
            if !illegal.is_empty() {
                return Err(RequestError::permission_denied(format!(
                    "role=read plugin {} must not declare actions.* capabilities (found: {})",
                    manifest.id,
                    illegal
                        .iter()
                        .map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )));
            }
        }
        let mut reg = self.registry.write().await;
        reg.plugins.insert(manifest.id.clone(), manifest);
        Ok(())
    }

    /// Validate and register a source binding. Enforces the GUI write-policy
    /// gate for the bound write driver.
    pub async fn register_source(
        &self,
        binding: SourceBinding,
        write_transport: Option<WriteTransport>,
    ) -> Result<(), RequestError> {
        binding
            .validate()
            .map_err(RequestError::permission_denied)?;
        let effective_transport = binding
            .write_policy
            .transport
            .or(write_transport);
        if effective_transport == Some(WriteTransport::Gui)
            && binding.write_policy.default == WritePolicyMode::AllowWhitelist
        {
            if binding.write_policy.unsafe_gui_whitelist != Some(true) {
                return Err(RequestError::permission_denied(
                    "transport=gui forbids allow_whitelist unless unsafe_gui_whitelist is true",
                ));
            }
            let targets = &binding.write_policy.whitelist_targets;
            if targets.len() != 1
                || matches!(targets[0], WhitelistTarget::Wildcard(_))
            {
                return Err(RequestError::permission_denied(
                    "transport=gui with unsafe_gui_whitelist requires exactly one explicit whitelist target (no wildcard)",
                ));
            }
        }
        let mut reg = self.registry.write().await;
        if let Some(driver) = &binding.write_driver {
            reg.write_driver_for
                .insert(binding.source_id.clone(), driver.clone());
        }
        if let Some(driver) = &binding.read_driver {
            reg.read_driver_for
                .insert(binding.source_id.clone(), driver.clone());
        }
        if let Some(transport) = effective_transport {
            reg.write_transport_for
                .insert(binding.source_id.clone(), transport);
        }
        reg.sources.insert(binding.source_id.clone(), binding);
        Ok(())
    }

    pub async fn sources(&self) -> Vec<SourceBinding> {
        self.registry.write().await.sources.values().cloned().collect()
    }

    pub async fn plugins(&self) -> Vec<PluginManifest> {
        self.registry.write().await.plugins.values().cloned().collect()
    }

    pub async fn plugin_manifests_for_source(
        &self,
        source_id: &str,
    ) -> (Option<String>, Option<String>) {
        let reg = self.registry.read().await;
        (
            reg.read_driver_for.get(source_id).cloned(),
            reg.write_driver_for.get(source_id).cloned(),
        )
    }

    pub async fn read_plugin_ids(&self) -> Vec<String> {
        self.registry
            .read()
            .await
            .plugins
            .values()
            .filter(|m| matches!(m.role, DriverRole::Read | DriverRole::Hybrid))
            .map(|m| m.id.clone())
            .collect()
    }

    /// Optional: apply a loaded `GatewayConfig` (plugin fixtures for tests).
    pub async fn start_plugin_manifest(
        &self,
        manifest: PluginManifest,
        config: Value,
    ) -> Result<Arc<PluginInstance>, RequestError> {
        self.register_plugin(manifest.clone()).await?;
        let data_dir = self.state_dir.join("plugins").join(&manifest.id);
        let manifest_id = manifest.id.clone();
        let store = self.store.clone();
        let sink: crate::plugin_host::EventSink = Arc::new(move |params: Value| {
            // `event.emit` params are a `ContextEvent` without `seq`/driver_id
            // defaults (gateway assigns seq). Parse leniently.
            if let Ok(event) = serde_json::from_value::<protocol_wire::ContextEvent>(params.clone()) {
                let _ = store.append_event(&event);
            } else {
                // Try to enrich: fill missing seq/driver_id with defaults.
                let mut obj = params.clone();
                if let Some(map) = obj.as_object_mut() {
                    map.entry("seq".to_string()).or_insert(json!(0));
                    map.entry("driver_id".to_string())
                        .or_insert(json!(manifest_id));
                    map.entry("event_id".to_string())
                        .or_insert(json!(format!("evt_{}", now_ms())));
                    map.entry("source_id".to_string())
                        .or_insert(json!("unknown"));
                    map.entry("type".to_string())
                        .or_insert(json!("message.created"));
                    map.entry("timestamp_ms".to_string())
                        .or_insert(json!(now_ms()));
                    map.entry("payload".to_string()).or_insert(json!({}));
                }
                if let Ok(event) = serde_json::from_value::<protocol_wire::ContextEvent>(obj) {
                    let _ = store.append_event(&event);
                }
            }
        });
        let instance =
            PluginHost::start_plugin(manifest.clone(), config, &data_dir, sink)
                .await
                .map_err(|e| RequestError::internal(format!("plugin start: {e}")))?;
        self.host.write().await.insert(instance.clone());
        Ok(instance)
    }

    /// Evaluate the write policy and run the request flow.
    ///
    /// Returns a JSON-RPC error for gateway-level rejections (`-32002`,
    /// `-32003`) or an `ActionResult` describing the policy outcome.
    pub async fn request_action(&self, req: ActionRequest) -> Result<ActionResult, RequestError> {
        req.validate()
            .map_err(RequestError::invalid_params)?;
        // Serialise the whole write flow so idempotency-key claims are atomic
        // even under concurrent RPC calls.
        let _flow = self.write_flow_mutex.lock().await;

        let (binding, write_driver_id, transport, rate_limit) = {
            let reg = self.registry.read().await;
            let binding = reg
                .sources
                .get(&req.source_id)
                .cloned()
                .ok_or_else(|| RequestError::invalid_params(format!(
                    "unknown source: {}",
                    req.source_id
                )))?;
            let write_driver = reg.write_driver_for.get(&req.source_id).cloned();
            let write_enabled = binding.write_enabled;
            let transport = reg
                .write_transport_for
                .get(&req.source_id)
                .copied()
                .or(binding.write_policy.transport);
            let rate_limit = binding.write_policy.rate_limit_per_hour;
            drop(reg);
            if !write_enabled || write_driver.is_none() {
                return Ok(ActionResult {
                    outcome: ActionOutcome::Denied,
                    approval_id: None,
                    driver_ref: None,
                    state: None,
                    error: Some(ActionResultError {
                        code: WRITE_ERROR_CODES[1].to_string(), // write_unavailable
                        message: "source has no write driver or write is disabled".into(),
                        details: None,
                    }),
                    executed_at_ms: None,
                    ext: None,
                });
            }
            if let Some(limit) = rate_limit {
                let mut reg = self.registry.write().await;
                reg.rate_limiter.check_and_record(&req.source_id, limit)?;
            }
            (
                binding,
                write_driver.unwrap(),
                transport,
                rate_limit,
            )
        };
        let _ = rate_limit;
        let policy = binding.write_policy.clone();
        let effective_transport = transport.unwrap_or(WriteTransport::Local);

        // ---- Policy evaluation -------------------------------------------
        match policy.default {
            WritePolicyMode::Deny => Ok(ActionResult {
                outcome: ActionOutcome::Denied,
                approval_id: None,
                driver_ref: None,
                state: None,
                error: Some(ActionResultError {
                    code: WRITE_ERROR_CODES[0].to_string(), // policy_denied
                    message: "write policy is deny for this source".into(),
                    details: None,
                }),
                executed_at_ms: None,
                ext: None,
            }),
            WritePolicyMode::AllowWhitelist => {
                let target_urn = extract_target_urn(&req.args);
                let allowed = target_urn
                    .as_deref()
                    .is_some_and(|urn| is_whitelisted(&policy.whitelist_targets, urn));
                if !allowed {
                    // Fall back to confirm when the target is not whitelisted.
                    self.request_confirm(&req, &write_driver_id, effective_transport)
                        .await
                } else {
                    // Idempotent ledger claim decides the single winner.
                    let claimed = self
                        .store
                        .claim_idempotency_key(
                            &req.idempotency_key,
                            &format!("__whitelist__{}", req.requested_by.clone().unwrap_or_default()),
                            &req.source_id,
                            &req.action,
                        )
                        .map_err(|e| RequestError::internal(e.to_string()))?;
                    if !claimed {
                        // Duplicate: return the existing approval state, no re-execute.
                        return self.duplicate_result(&req).await;
                    }
                    let action_spec = self.action_spec_for(&write_driver_id, &req.action).await;
                    let preview = self
                        .build_preview(&write_driver_id, &req, action_spec.as_ref())
                        .await;
                    let approval = self.record_approval(
                        &req,
                        approval_id_for(&req),
                        effective_transport,
                        action_spec.as_ref().map(|s| s.risk_level).unwrap_or(RiskLevel::Medium),
                        &preview,
                        ApprovalState::PendingApproval,
                    );
                    // Save the record, then immediately drive the execute path.
                    self.store
                        .create_approval(&approval)
                        .map_err(|e| RequestError::internal(e.to_string()))?;
                    // transition proposed -> pending_approval was seeded by create
                    self.store
                        .transition_approval(
                            &approval.id,
                            ApprovalState::PendingApproval,
                            "policy",
                            Some("allow_whitelist"),
                            None,
                        )
                        .map_err(|e| RequestError::internal(e.to_string()))?;
                    self.execute_approved(
                        &write_driver_id,
                        &approval.id,
                        effective_transport,
                    )
                    .await
                }
            }
            WritePolicyMode::Confirm => {
                self.request_confirm(&req, &write_driver_id, effective_transport)
                    .await
            }
        }
    }

    async fn request_confirm(
        &self,
        req: &ActionRequest,
        write_driver_id: &str,
        transport: WriteTransport,
    ) -> Result<ActionResult, RequestError> {
        // Idempotency: if this key already has an approval (pending, executed or
        // terminal), return its current state instead of creating a new record.
        // A key already claimed in the ledger with no approval is a duplicate.
        let approvals = self
            .store
            .list_approvals(None)
            .map_err(|e| RequestError::internal(e.to_string()))?;
        if let Some(rec) = approvals
            .into_iter()
            .find(|a| a.idempotency_key == req.idempotency_key)
        {
            return Ok(ActionResult {
                outcome: duplicate_outcome(rec.state),
                approval_id: Some(rec.id),
                driver_ref: rec.driver_ref,
                state: Some(rec.state),
                error: None,
                executed_at_ms: None,
                ext: None,
            });
        }
        if self
            .store
            .ledger_has_key(&req.idempotency_key)
            .map_err(|e| RequestError::internal(e.to_string()))?
        {
            return Ok(ActionResult {
                outcome: ActionOutcome::Denied,
                approval_id: None,
                driver_ref: None,
                state: None,
                error: Some(ActionResultError {
                    code: "duplicate_idempotency_key".into(),
                    message: "idempotency_key already claimed".into(),
                    details: None,
                }),
                executed_at_ms: None,
                ext: None,
            });
        }
        let action_spec = self.action_spec_for(write_driver_id, &req.action).await;
        let preview = self
            .build_preview(write_driver_id, req, action_spec.as_ref())
            .await;
        let approval_id = approval_id_for(req);
        let risk = action_spec
            .as_ref()
            .map(|s| s.risk_level)
            .unwrap_or(RiskLevel::Medium);
        let approval =
            self.record_approval(req, approval_id.clone(), transport, risk, &preview, ApprovalState::Proposed);
        self.store
            .create_approval(&approval)
            .map_err(|e| RequestError::internal(e.to_string()))?;
        let pending = self
            .store
            .transition_approval(
                &approval_id,
                ApprovalState::PendingApproval,
                "policy",
                Some("confirm"),
                None,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        Ok(ActionResult {
            outcome: ActionOutcome::ApprovalRequired,
            approval_id: Some(approval_id),
            driver_ref: None,
            state: Some(pending.state),
            error: None,
            executed_at_ms: None,
            ext: Some(preview_ext(&preview)),
        })
    }

    async fn duplicate_result(&self, req: &ActionRequest) -> Result<ActionResult, RequestError> {
        // Find an approval with this idempotency key, if any.
        let approvals = self
            .store
            .list_approvals(None)
            .map_err(|e| RequestError::internal(e.to_string()))?;
        let existing = approvals
            .into_iter()
            .find(|a| a.idempotency_key == req.idempotency_key);
        Ok(match existing {
            Some(rec) => ActionResult {
                outcome: duplicate_outcome(rec.state),
                approval_id: Some(rec.id),
                driver_ref: rec.driver_ref,
                state: Some(rec.state),
                error: None,
                executed_at_ms: None,
                ext: None,
            },
            None => ActionResult {
                outcome: ActionOutcome::Denied,
                approval_id: None,
                driver_ref: None,
                state: None,
                error: Some(ActionResultError {
                    code: "duplicate_idempotency_key".into(),
                    message: "idempotency_key already claimed".into(),
                    details: None,
                }),
                executed_at_ms: None,
                ext: None,
            },
        })
    }

    fn record_approval(
        &self,
        req: &ActionRequest,
        approval_id: String,
        transport: WriteTransport,
        risk_level: RiskLevel,
        preview: &ActionPreview,
        _initial: ApprovalState,
    ) -> ApprovalRecord {
        let now = now_ms();
        ApprovalRecord {
            id: approval_id,
            source_id: req.source_id.clone(),
            action: req.action.clone(),
            args: req.args.clone(),
            risk_level,
            transport,
            state: ApprovalState::Proposed,
            idempotency_key: req.idempotency_key.clone(),
            preview: Some(preview.clone()),
            requested_by: req
                .requested_by
                .clone()
                .unwrap_or_else(|| "caller".into()),
            created_at_ms: now,
            updated_at_ms: now,
            expires_at_ms: None,
            driver_ref: None,
            history: vec![protocol_wire::ApprovalEvent {
                at_ms: now,
                from: None,
                to: ApprovalState::Proposed,
                actor: req.requested_by.clone(),
                reason: None,
            }],
            ext: None,
        }
    }

    async fn action_spec_for(
        &self,
        write_driver_id: &str,
        action: &str,
    ) -> Option<protocol_wire::ActionSpec> {
        let host = self.host.read().await;
        let instance = host.get(write_driver_id)?;
        let result = instance.call("actions.list", json!({})).await.ok()?;
        let arr = result.as_array()?.clone();
        let spec = arr
            .iter()
            .find(|spec| spec.get("name").and_then(|n| n.as_str()) == Some(action))?;
        serde_json::from_value::<protocol_wire::ActionSpec>(spec.clone()).ok()
    }

    async fn build_preview(
        &self,
        write_driver_id: &str,
        req: &ActionRequest,
        _spec: Option<&protocol_wire::ActionSpec>,
    ) -> ActionPreview {
        let host = self.host.read().await;
        if let Some(instance) = host.get(write_driver_id) {
            let params = json!({ "name": req.action, "args": req.args });
            if let Ok(result) = instance.call("actions.preview", params).await {
                if let Ok(preview) = serde_json::from_value::<ActionPreview>(result) {
                    return preview;
                }
            }
        }
        ActionPreview {
            action: req.action.clone(),
            summary: format!("{} on source {}", req.action, req.source_id),
            target: None,
            warnings: vec![],
            expires_at_ms: None,
            ext: None,
        }
    }

    /// Approve a `pending_approval` record and execute the write.
    pub async fn approve_action(
        &self,
        approval_id: &str,
        actor: &str,
    ) -> Result<ActionResult, RequestError> {
        let _flow = self.write_flow_mutex.lock().await;
        let record = self
            .store
            .get_approval(approval_id)
            .map_err(|e| RequestError::internal(e.to_string()))?
            .ok_or_else(|| RequestError::not_found(format!("approval not found: {approval_id}")))?;
        if record.state != ApprovalState::PendingApproval {
            return Err(RequestError::invalid_params(format!(
                "approval {approval_id} is not pending_approval (state={:?})",
                record.state
            )));
        }
        let claim = self
            .store
            .claim_idempotency_key(
                &record.idempotency_key,
                &record.id,
                &record.source_id,
                &record.action,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        if !claim {
            return Err(RequestError::invalid_params(format!(
                "idempotency_key {} already claimed for approval {}",
                record.idempotency_key, approval_id
            )));
        }
        let (_, write_driver_id) = self.plugin_manifests_for_source(&record.source_id).await;
        let write_driver_id = write_driver_id.ok_or_else(|| {
            RequestError::permission_denied("source has no write driver bound")
        })?;
        // transition pending_approval -> executing
        self.store
            .transition_approval(
                approval_id,
                ApprovalState::Executing,
                actor,
                Some("approved"),
                None,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        self.run_execute(&write_driver_id, approval_id, record.transport)
            .await
    }

    /// Reject a `pending_approval` record.
    pub async fn reject_action(
        &self,
        approval_id: &str,
        actor: &str,
    ) -> Result<ActionResult, RequestError> {
        let _flow = self.write_flow_mutex.lock().await;
        let record = self
            .store
            .get_approval(approval_id)
            .map_err(|e| RequestError::internal(e.to_string()))?
            .ok_or_else(|| RequestError::not_found(format!("approval not found: {approval_id}")))?;
        if record.state != ApprovalState::PendingApproval {
            return Err(RequestError::invalid_params(format!(
                "approval {approval_id} is not pending_approval (state={:?})",
                record.state
            )));
        }
        let rejected = self
            .store
            .transition_approval(
                approval_id,
                ApprovalState::Rejected,
                actor,
                Some("rejected by user"),
                None,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        Ok(ActionResult {
            outcome: ActionOutcome::Denied,
            approval_id: Some(approval_id.to_string()),
            driver_ref: None,
            state: Some(rejected.state),
            error: None,
            executed_at_ms: None,
            ext: None,
        })
    }

    /// Execute a claim-approved action (record already in `executing`).
    async fn execute_approved(
        &self,
        write_driver_id: &str,
        approval_id: &str,
        transport: WriteTransport,
    ) -> Result<ActionResult, RequestError> {
        self.store
            .transition_approval(
                approval_id,
                ApprovalState::Executing,
                "policy",
                Some("allow_whitelist"),
                None,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        self.run_execute(write_driver_id, approval_id, transport)
            .await
    }

    /// Run `actions.execute` on the write driver after `executing` is persisted.
    async fn run_execute(
        &self,
        write_driver_id: &str,
        approval_id: &str,
        transport: WriteTransport,
    ) -> Result<ActionResult, RequestError> {
        let record = self
            .store
            .get_approval(approval_id)
            .map_err(|e| RequestError::internal(e.to_string()))?
            .ok_or_else(|| RequestError::not_found(format!("approval not found: {approval_id}")))?;

        // Global GUI mutex: at most one GUI write executes at a time.
        let _gui_guard = if transport == WriteTransport::Gui {
            Some(self.gui_mutex.lock().await)
        } else {
            None
        };

        let host = self.host.read().await;
        let instance = host
            .get(write_driver_id)
            .ok_or_else(|| RequestError::permission_denied(format!(
                "write driver not running: {write_driver_id}"
            )))?;
        let params = json!({
            "name": record.action,
            "args": record.args,
            "idempotency_key": record.idempotency_key,
            "approval_id": approval_id,
        });
        let result = instance.call("actions.execute", params).await;
        drop(host);
        drop(_gui_guard);

        match result {
            Ok(value) => {
                let driver_ref = value
                    .get("driver_ref")
                    .and_then(|r| r.as_str())
                    .unwrap_or("driver")
                    .to_string();
                let state = if value.get("outcome").and_then(|o| o.as_str()) == Some("failed") {
                    let _ = self.store.transition_approval(
                        approval_id,
                        ApprovalState::Failed,
                        "write_driver",
                        Some("driver failed"),
                        Some(&driver_ref),
                    );
                    ApprovalState::Failed
                } else {
                    let awaiting = self
                        .store
                        .transition_approval(
                            approval_id,
                            ApprovalState::AwaitingReceipt,
                            "write_driver",
                            Some("accepted"),
                            Some(&driver_ref),
                        )
                        .map_err(|e| RequestError::internal(e.to_string()))?;
                    awaiting.state
                };
                let _ = self
                    .store
                    .mark_ledger_executed(&record.idempotency_key, &driver_ref);
                let updated = self
                    .store
                    .get_approval(approval_id)
                    .map_err(|e| RequestError::internal(e.to_string()))?
                    .unwrap_or(record);
                Ok(ActionResult {
                    outcome: if state == ApprovalState::Failed {
                        ActionOutcome::Failed
                    } else {
                        ActionOutcome::Accepted
                    },
                    approval_id: Some(approval_id.to_string()),
                    driver_ref: Some(driver_ref),
                    state: Some(updated.state),
                    error: None,
                    executed_at_ms: Some(now_ms()),
                    ext: None,
                })
            }
            Err(err) => {
                let message = match &err {
                    PluginHostError::Rpc { message, .. } => message.clone(),
                    other => other.to_string(),
                };
                let _ = self.store.transition_approval(
                    approval_id,
                    ApprovalState::Failed,
                    "write_driver",
                    Some(&message),
                    None,
                );
                Ok(ActionResult {
                    outcome: ActionOutcome::Failed,
                    approval_id: Some(approval_id.to_string()),
                    driver_ref: None,
                    state: Some(ApprovalState::Failed),
                    error: Some(ActionResultError {
                        code: "driver_error".into(),
                        message,
                        details: None,
                    }),
                    executed_at_ms: Some(now_ms()),
                    ext: None,
                })
            }
        }
    }

    /// Advance `awaiting_receipt -> verified | unconfirmed`.
    pub async fn verify_receipt(
        &self,
        approval_id: &str,
        verified: bool,
        actor: &str,
    ) -> Result<ActionResult, RequestError> {
        let record = self
            .store
            .get_approval(approval_id)
            .map_err(|e| RequestError::internal(e.to_string()))?
            .ok_or_else(|| RequestError::not_found(format!("approval not found: {approval_id}")))?;
        if record.state != ApprovalState::AwaitingReceipt {
            return Err(RequestError::invalid_params(format!(
                "approval {approval_id} is not awaiting_receipt (state={:?})",
                record.state
            )));
        }
        let next = if verified {
            ApprovalState::Verified
        } else {
            ApprovalState::Unconfirmed
        };
        let updated = self
            .store
            .transition_approval(
                approval_id,
                next,
                actor,
                Some(if verified {
                    "receipt verified by read channel"
                } else {
                    "receipt not observed in window"
                }),
                None,
            )
            .map_err(|e| RequestError::internal(e.to_string()))?;
        Ok(ActionResult {
            outcome: if verified {
                ActionOutcome::Accepted
            } else {
                ActionOutcome::Failed
            },
            approval_id: Some(approval_id.to_string()),
            driver_ref: updated.driver_ref,
            state: Some(updated.state),
            error: None,
            executed_at_ms: Some(now_ms()),
            ext: None,
        })
    }

    pub fn list_approvals(
        &self,
        state: Option<ApprovalState>,
    ) -> Result<Vec<ApprovalRecord>, RequestError> {
        self.store
            .list_approvals(state)
            .map_err(|e| RequestError::internal(e.to_string()))
    }

    pub fn get_approval(&self, id: &str) -> Result<Option<ApprovalRecord>, RequestError> {
        self.store
            .get_approval(id)
            .map_err(|e| RequestError::internal(e.to_string()))
    }
}

/// Map an existing approval's state onto the `ActionResult.outcome` a duplicate
/// idempotent request should report (never triggers a new approval/execution).
fn duplicate_outcome(state: ApprovalState) -> ActionOutcome {
    match state {
        // Not yet confirmed landed: point the caller at the approval record.
        ApprovalState::Proposed
        | ApprovalState::PendingApproval
        | ApprovalState::Executing
        | ApprovalState::AwaitingReceipt => ActionOutcome::ApprovalRequired,
        ApprovalState::Verified => ActionOutcome::Accepted,
        ApprovalState::Denied | ApprovalState::Rejected => ActionOutcome::Denied,
        ApprovalState::Failed | ApprovalState::Unconfirmed => ActionOutcome::Failed,
    }
}

fn approval_id_for(_req: &ActionRequest) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("apr_{nanos}")
}

fn preview_ext(preview: &ActionPreview) -> JsonObject {
    // Return the preview inside ActionResult.ext so callers can render the
    // approval card without a second round trip.
    let mut map = JsonObject::new();
    if let Ok(value) = serde_json::to_value(preview) {
        map.insert("preview".into(), value);
    }
    map
}

fn extract_target_urn(args: &JsonObject) -> Option<String> {
    args.get("conversation_urn")
        .or_else(|| args.get("target"))
        .or_else(|| args.get("conversation_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn is_whitelisted(targets: &[WhitelistTarget], urn: &str) -> bool {
    targets.iter().any(|target| match target {
        WhitelistTarget::Wildcard(_) => true,
        WhitelistTarget::Urn(allowed) => allowed.as_str() == urn,
    })
}

/// Validate a plugin manifest's isolation rules for callers that only need the
/// gate (used by tests).
pub fn validate_manifest_role(manifest: &PluginManifest) -> Result<(), RequestError> {
    if manifest.role == DriverRole::Read
        && manifest.capabilities.iter().any(|cap| cap.starts_with("actions."))
    {
        return Err(RequestError::permission_denied(
            "role=read plugins must not declare actions.* capabilities",
        ));
    }
    Ok(())
}

/// Convenience: parse a `SourceBinding` JSON object and register it.
pub async fn register_source_from_json(
    state: &ContextdState,
    value: Value,
) -> Result<SourceBinding, RequestError> {
    let binding: SourceBinding =
        serde_json::from_value(value).map_err(|e| RequestError::invalid_params(e.to_string()))?;
    state
        .register_source(binding.clone(), binding.write_policy.transport)
        .await?;
    Ok(binding)
}

/// Validate a `ContextItem` from RPC before storing.
pub fn validate_memory_item(item: &ContextItem) -> Result<(), RequestError> {
    item.validate().map_err(RequestError::invalid_params)
}

/// Helper used by server: convert a `StorageError` into a `RequestError`.
pub fn map_storage(err: StorageError) -> RequestError {
    match err {
        StorageError::NotFound(msg) => RequestError::not_found(msg),
        StorageError::IllegalTransition(msg) => {
            RequestError::invalid_params(format!("illegal transition: {msg}"))
        }
        StorageError::Invalid(msg) => RequestError::invalid_params(msg),
        other => RequestError::internal(other.to_string()),
    }
}

#[allow(dead_code)]
fn _timer_guard(_d: Duration) {}
