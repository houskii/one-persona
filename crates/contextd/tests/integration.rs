//! Integration tests for the `op-contextd` core: permission isolation, the
//! 50-way idempotency guarantee, approval state machine and event/FTS5 stores.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use contextd::policy::{ContextdState, RequestError};
use contextd::plugin_host::PluginHost;
use contextd::storage::{open_state_dir, now_ms};
use protocol_wire::{
    json_rpc_error_codes, ActionOutcome, ActionRequest, ApprovalState, ContextEvent,
    ContextEventType, ContextItem, ContextItemKind, DriverRole, ExtBag, JsonObject, PluginManifest,
    PluginRuntime, RiskLevel, SourceBinding, Urn, WriteMode, WritePolicy, WritePolicyMode,
    WriteTransport,
};
use serde_json::json;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
        "contextd-it-{tag}-{}-{nanos}-{n}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn mock_plugin_script() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("support")
        .join("mock_plugin.mjs")
}

fn mock_manifest(id: &str, role: DriverRole, caps: Vec<&str>, exec_log: Option<&str>) -> PluginManifest {
    let mut env = BTreeMap::new();
    if let Some(log) = exec_log {
        env.insert("MOCK_EXEC_LOG".to_string(), log.to_string());
    }
    PluginManifest {
        protocol_version: "1.0".into(),
        id: id.into(),
        name: None,
        version: "0.1.0".into(),
        description: None,
        role,
        runtime: PluginRuntime::Stdio {
            command: vec![
                "node".into(),
                mock_plugin_script().to_string_lossy().into_owned(),
            ],
            env: Some(env),
        },
        capabilities: caps.into_iter().map(String::from).collect(),
        config_schema: Default::default(),
        permissions: vec![],
        auth_command: None,
        risk_level: Some(RiskLevel::Low),
        write_policy: None,
        protocol_versions: None,
        ext: None,
    }
}

fn policy(default: WritePolicyMode, transport: Option<WriteTransport>) -> WritePolicy {
    WritePolicy {
        default,
        whitelist_targets: vec![],
        rate_limit_per_hour: None,
        transport,
        unsafe_gui_whitelist: None,
    }
}

fn binding(
    source_id: &str,
    read_driver: Option<&str>,
    write_driver: Option<&str>,
    write_enabled: bool,
    policy: WritePolicy,
) -> SourceBinding {
    SourceBinding {
        source_id: source_id.into(),
        read_driver: read_driver.map(String::from),
        write_driver: write_driver.map(String::from),
        write_enabled,
        write_policy: policy,
        ext: None,
    }
}

async fn state_with_mock(exec_log: Option<&str>) -> (Arc<ContextdState>, PathBuf) {
    let dir = temp_dir("state");
    let store = open_state_dir(&dir).unwrap();
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());
    let manifest = mock_manifest(
        "mock-write",
        DriverRole::Write,
        vec!["actions.list", "actions.preview", "actions.execute"],
        exec_log,
    );
    state
        .start_plugin_manifest(manifest, json!({}))
        .await
        .expect("start mock write plugin");
    (state, dir)
}

fn action_request(source: &str, key: &str) -> ActionRequest {
    let mut args = JsonObject::new();
    args.insert(
        "conversation_urn".into(),
        json!("op://demo-im/conversation/conv-1"),
    );
    args.insert("text".into(), json!("hello from test"));
    ActionRequest {
        source_id: source.into(),
        action: "send_message".into(),
        args,
        idempotency_key: key.into(),
        requested_by: Some("tester".into()),
        approval_id: None,
        ext: None,
    }
}

#[tokio::test]
async fn fifty_concurrent_requests_with_same_idempotency_key_execute_once() {
    let exec_log = temp_dir("exec").join("exec.ndjson");
    let log = exec_log.to_string_lossy().into_owned();
    let (state, dir) = state_with_mock(Some(&log)).await;

    let mut pol = policy(WritePolicyMode::AllowWhitelist, Some(WriteTransport::Http));
    pol.whitelist_targets = vec![protocol_wire::WhitelistTarget::Urn(
        Urn::new("op://demo-im/conversation/conv-1").unwrap(),
    )];
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();

    let mut handles = Vec::new();
    for _ in 0..50 {
        let state = state.clone();
        handles.push(tokio::spawn(async move {
            state
                .request_action(action_request("demo-im", "shared-key-1"))
                .await
        }));
    }
    let mut accepted = 0;
    for handle in handles {
        let result = handle.await.unwrap().expect("request_action ok");
        if result.outcome == ActionOutcome::Accepted {
            accepted += 1;
        }
    }
    let lines = std::fs::read_to_string(&exec_log)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    assert_eq!(
        lines, 1,
        "write driver must execute exactly once for 50 concurrent same-key requests (accepted={accepted})"
    );
    assert_eq!(accepted, 1, "exactly one caller should observe Accepted");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_gate_rejects_read_role_with_actions() {
    let dir = temp_dir("gate-read");
    let store = open_state_dir(&dir).unwrap();
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());
    let manifest = mock_manifest(
        "bad-read",
        DriverRole::Read,
        vec!["read.conversations.list", "actions.execute"],
        None,
    );
    let err = state.register_plugin(manifest).await.unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    assert!(err.message.contains("actions.*"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_gate_rejects_gui_allow_whitelist_without_switch_or_wildcard() {
    let dir = temp_dir("gate-gui");
    let store = open_state_dir(&dir).unwrap();
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());

    // gui + allow_whitelist, no unsafe switch -> permission_denied
    let mut pol = policy(WritePolicyMode::AllowWhitelist, Some(WriteTransport::Gui));
    let err = state
        .register_source(
            binding("wechat", None, Some("wx-write"), true, pol.clone()),
            Some(WriteTransport::Gui),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);

    // unsafe switch but wildcard target -> still rejected
    pol.unsafe_gui_whitelist = Some(true);
    pol.whitelist_targets = vec![protocol_wire::WhitelistTarget::Urn(
        Urn::new("op://wechat/conversation/c1").unwrap(),
    )];
    state
        .register_source(
            binding("wechat", None, Some("wx-write"), true, pol.clone()),
            Some(WriteTransport::Gui),
        )
        .await
        .expect("single explicit target with switch is allowed");

    // wildcard -> rejected (use another source id to avoid duplicate)
    let mut wild = pol.clone();
    wild.whitelist_targets = vec![protocol_wire::WhitelistTarget::Wildcard(
        protocol_wire::Wildcard::Star,
    )];
    let err = state
        .register_source(
            binding("wechat2", None, Some("wx-write2"), true, wild),
            Some(WriteTransport::Gui),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn write_disabled_returns_write_unavailable() {
    let (state, dir) = state_with_mock(None).await;
    let pol = policy(WritePolicyMode::Confirm, Some(WriteTransport::Http));
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), false, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let result = state
        .request_action(action_request("demo-im", "key-disabled"))
        .await
        .unwrap();
    assert_eq!(result.outcome, ActionOutcome::Denied);
    let err = result.error.expect("error present");
    assert_eq!(err.code, "write_unavailable");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn deny_policy_returns_policy_denied() {
    let (state, dir) = state_with_mock(None).await;
    let pol = policy(WritePolicyMode::Deny, Some(WriteTransport::Http));
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let result = state
        .request_action(action_request("demo-im", "key-deny"))
        .await
        .unwrap();
    assert_eq!(result.outcome, ActionOutcome::Denied);
    assert_eq!(result.error.unwrap().code, "policy_denied");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn confirm_policy_full_approval_state_machine() {
    let exec_log = temp_dir("exec-confirm").join("exec.ndjson");
    let log = exec_log.to_string_lossy().into_owned();
    let (state, dir) = state_with_mock(Some(&log)).await;
    let pol = policy(WritePolicyMode::Confirm, Some(WriteTransport::Http));
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();

    let req = state
        .request_action(action_request("demo-im", "key-confirm"))
        .await
        .unwrap();
    assert_eq!(req.outcome, ActionOutcome::ApprovalRequired);
    let approval_id = req.approval_id.expect("approval id");
    assert_eq!(req.state, Some(ApprovalState::PendingApproval));

    // Driver must not have executed yet.
    assert!(!exec_log.exists() || std::fs::read_to_string(&exec_log).unwrap().trim().is_empty());

    let approved = state.approve_action(&approval_id, "user").await.unwrap();
    assert_eq!(approved.outcome, ActionOutcome::Accepted);
    assert_eq!(approved.state, Some(ApprovalState::AwaitingReceipt));

    // Receipt verified -> verified
    let verified = state.verify_receipt(&approval_id, true, "read").await.unwrap();
    assert_eq!(verified.state, Some(ApprovalState::Verified));

    // Illegal: verified -> executing must be rejected.
    assert!(state.approve_action(&approval_id, "user").await.is_err());

    let record = state.get_approval(&approval_id).unwrap().unwrap();
    assert_eq!(record.state, ApprovalState::Verified);
    let history_states: Vec<_> = record.history.iter().map(|h| h.to).collect();
    assert_eq!(
        history_states,
        vec![
            ApprovalState::Proposed,
            ApprovalState::PendingApproval,
            ApprovalState::Executing,
            ApprovalState::AwaitingReceipt,
            ApprovalState::Verified
        ]
    );

    let exec_lines = std::fs::read_to_string(&exec_log).unwrap().lines().count();
    assert_eq!(exec_lines, 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn approval_reject_and_unconfirmed_paths() {
    let exec_log = temp_dir("exec-reject").join("exec.ndjson");
    let log = exec_log.to_string_lossy().into_owned();
    let (state, dir) = state_with_mock(Some(&log)).await;
    let pol = policy(WritePolicyMode::Confirm, Some(WriteTransport::Http));
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();

    // reject path
    let req = state
        .request_action(action_request("demo-im", "key-reject"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();
    let rejected = state.reject_action(&id, "user").await.unwrap();
    assert_eq!(rejected.state, Some(ApprovalState::Rejected));
    // rejected -> executing illegal
    assert!(state.approve_action(&id, "user").await.is_err());

    // unconfirmed path
    let req2 = state
        .request_action(action_request("demo-im", "key-unconfirmed"))
        .await
        .unwrap();
    let id2 = req2.approval_id.unwrap();
    let awaiting = state.approve_action(&id2, "user").await.unwrap();
    assert_eq!(awaiting.state, Some(ApprovalState::AwaitingReceipt));
    let unconfirmed = state.verify_receipt(&id2, false, "read").await.unwrap();
    assert_eq!(unconfirmed.state, Some(ApprovalState::Unconfirmed));
    // unconfirmed -> executing illegal
    assert!(state.approve_action(&id2, "user").await.is_err());

    // Only the first reject-path action never executed; the second did.
    let exec_lines = std::fs::read_to_string(&exec_log).unwrap().lines().count();
    assert_eq!(exec_lines, 1);

    // Listing approvals by state.
    let listed = state.list_approvals(Some(ApprovalState::Unconfirmed)).unwrap();
    assert_eq!(listed.len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn events_seq_dedup_replay_and_memory_ft5() {
    let dir = temp_dir("store");
    let store = open_state_dir(&dir).unwrap();

    let mut payload = JsonObject::new();
    payload.insert("message_urn".into(), json!("op://demo-im/message/1"));
    for i in 1..=5u64 {
        let ev = ContextEvent {
            seq: 0,
            event_id: format!("evt-{i}"),
            source_id: "demo-im".into(),
            driver_id: "mock-read".into(),
            event_type: ContextEventType::MessageCreated,
            timestamp_ms: now_ms() + i,
            payload: payload.clone(),
        };
        let (seq, inserted) = store.append_event(&ev).unwrap();
        assert!(inserted);
        assert_eq!(seq, i, "seq is strictly monotonic");
    }
    // duplicate event_id returns existing seq, no new row
    let dup = ContextEvent {
        seq: 0,
        event_id: "evt-3".into(),
        source_id: "demo-im".into(),
        driver_id: "mock-read".into(),
        event_type: ContextEventType::MessageCreated,
        timestamp_ms: now_ms(),
        payload: payload.clone(),
    };
    let (dup_seq, inserted) = store.append_event(&dup).unwrap();
    assert!(!inserted);
    assert_eq!(dup_seq, 3);
    assert_eq!(store.event_count().unwrap(), 5);

    // after_seq replay
    let after = store.pull_events(3, 100).unwrap();
    assert_eq!(after.len(), 2);
    assert_eq!(after[0].seq, 4);
    assert_eq!(after[1].seq, 5);
    let all = store.pull_events(0, 100).unwrap();
    assert!(all.windows(2).all(|w| w[0].seq < w[1].seq));

    // Memory FTS5 + cursor pagination + ext round-trip
    let mut ext: ExtBag = Default::default();
    ext.insert(
        "custom_future".into(),
        serde_json::json!({"flags": ["a", "b"], "count": 2})
            .as_object()
            .unwrap()
            .clone(),
    );
    for i in 0..7u64 {
        let item = ContextItem {
            urn: Urn::new(format!("op://memory-local/item/mem-{i}")).unwrap(),
            source_id: "memory-local".into(),
            kind: ContextItemKind::Memory,
            title: Some(format!("memory {i}")),
            text: format!("project milestone note {i}"),
            timestamp_ms: 10_000 + i,
            actors: vec![],
            parent_urn: protocol_wire::NullableUrn::Absent,
            tags: Some(vec!["milestone".into()]),
            ext: Some(ext.clone()),
        };
        store.upsert_memory(&item).unwrap();
    }
    let page1 = store.query_memories("milestone", None, None, None, 3).unwrap();
    assert_eq!(page1.items.len(), 3);
    assert!(page1.has_more);
    let page2 = store
        .query_memories("milestone", None, None, page1.next_cursor.as_deref(), 3)
        .unwrap();
    assert_eq!(page2.items.len(), 3);
    let page3 = store
        .query_memories("milestone", None, None, page2.next_cursor.as_deref(), 3)
        .unwrap();
    assert_eq!(page3.items.len(), 1);
    assert!(!page3.has_more);
    // Unknown ext namespace preserved verbatim
    let ext_rt = page1.items[0].ext.as_ref().unwrap();
    assert_eq!(ext_rt["custom_future"]["count"], 2);
    assert_eq!(ext_rt["custom_future"]["flags"], json!(["a", "b"]));

    // Empty query -> chronological, since filter
    let chronological = store.query_memories("", None, Some(10_004), None, 50).unwrap();
    assert_eq!(chronological.items.len(), 3);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn unknown_source_returns_invalid_params() {
    let dir = temp_dir("unknown");
    let store = open_state_dir(&dir).unwrap();
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());
    let err: RequestError = state
        .request_action(action_request("does-not-exist", "k"))
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::INVALID_PARAMS);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rate_limit_enforced_per_source() {
    let exec_log = temp_dir("exec-rate").join("exec.ndjson");
    let log = exec_log.to_string_lossy().into_owned();
    let (state, dir) = state_with_mock(Some(&log)).await;
    let mut pol = policy(WritePolicyMode::Deny, Some(WriteTransport::Http));
    pol.rate_limit_per_hour = Some(2);
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    // Two requests pass the limiter (they are denied by policy, but counted).
    assert!(state.request_action(action_request("demo-im", "r1")).await.is_ok());
    assert!(state.request_action(action_request("demo-im", "r2")).await.is_ok());
    let err = state
        .request_action(action_request("demo-im", "r3"))
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::RATE_LIMITED);
    let _ = std::fs::remove_dir_all(&dir);
}

#[allow(dead_code)]
fn _assert_unused_types_in_scope(_: WriteMode) {}

#[tokio::test]
async fn explicit_mark_read_still_waits_for_approval_on_a_whitelisted_chat() {
    let dir = temp_dir("manual-read");
    let log = dir.join("exec.ndjson");
    let state = ContextdState::new(
        Arc::new(open_state_dir(&dir).unwrap()),
        dir.clone(),
        PluginHost::new(),
    );
    let manifest = mock_manifest(
        "mock-write",
        DriverRole::Write,
        vec!["actions.list", "actions.preview", "actions.execute"],
        log.to_str(),
    );
    state
        .start_plugin_manifest(manifest, json!({"manual_read": true}))
        .await
        .unwrap();
    let mut pol = policy(WritePolicyMode::AllowWhitelist, Some(WriteTransport::Http));
    pol.whitelist_targets = vec![protocol_wire::WhitelistTarget::Urn(
        Urn::new("op://demo-im/conversation/conv-1").unwrap(),
    )];
    state
        .register_source(
            binding("demo-im", None, Some("mock-write"), true, pol),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let mut req = action_request("demo-im", "read-once");
    req.action = "mark_read".into();
    req.args.remove("text");
    req.args.insert("position".into(), json!(15));
    req.args.insert("manual".into(), json!(true));
    let result = state.request_action(req).await.unwrap();
    assert_eq!(result.outcome, ActionOutcome::ApprovalRequired);
    assert!(result.approval_id.is_some());
    assert!(!log.exists());
    let _ = std::fs::remove_dir_all(&dir);
}
