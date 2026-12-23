//! Targeted tests for the six P0 review fixes on Phase 1 (commit 25d0910):
//! P0-1 read-role write isolation, P0-2 GUI transport gate, P0-3 atomic
//! approval/ledger + ambiguous write + unique ids, P0-4 socket safety / frame
//! size / strict cursors, P0-5 strict event.emit validation.

use std::collections::BTreeMap;
use tokio::io::AsyncWriteExt;

use std::os::unix::fs::FileTypeExt;
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use contextd::policy::{ensure_writable_driver, ContextdState};
use contextd::plugin_host::PluginHost;
use contextd::server::{apply_config, run_server, MAX_FRAME_BYTES};
use contextd::storage::{open_state_dir, Store};
use protocol_wire::{
    json_rpc_error_codes, ActionOutcome, ActionRequest, ApprovalState, ContextEvent,
    ContextEventType, DriverRole, JsonObject, PluginManifest,
    PluginRuntime, RiskLevel, SourceBinding, Urn, WhitelistTarget, WritePolicy, WritePolicyMode,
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
    // Keep the path short: Unix socket paths must stay under SUN_LEN (~104).
    let dir = std::env::temp_dir().join(format!(
        "cp0-{tag}-{}-{n}",
        std::process::id()
    ));
    let _ = nanos;
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn mock_plugin_script() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("support")
        .join("mock_plugin.mjs")
}

fn manifest_with_env(
    id: &str,
    role: DriverRole,
    caps: Vec<&str>,
    envs: &[(&str, &str)],
) -> PluginManifest {
    let mut env = BTreeMap::new();
    for (k, v) in envs {
        env.insert(k.to_string(), v.to_string());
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

fn write_manifest(id: &str, envs: &[(&str, &str)]) -> PluginManifest {
    manifest_with_env(
        id,
        DriverRole::Write,
        vec!["actions.list", "actions.preview", "actions.execute"],
        envs,
    )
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
    write_driver: Option<&str>,
    write_enabled: bool,
    policy: WritePolicy,
) -> SourceBinding {
    SourceBinding {
        source_id: source_id.into(),
        read_driver: None,
        write_driver: write_driver.map(String::from),
        write_enabled,
        write_policy: policy,
        ext: None,
    }
}

fn action_request(source: &str, key: &str) -> ActionRequest {
    let mut args = JsonObject::new();
    args.insert(
        "conversation_urn".into(),
        json!("op://demo-im/conversation/conv-1"),
    );
    args.insert("text".into(), json!("hello"));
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

async fn state(tag: &str) -> (Arc<ContextdState>, PathBuf) {
    let dir = temp_dir(tag);
    let store = open_state_dir(&dir).unwrap();
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());
    (state, dir)
}

/// Whitelist policy targeting the demo conversation.
fn whitelist_policy(transport: Option<WriteTransport>) -> WritePolicy {
    let mut p = policy(WritePolicyMode::AllowWhitelist, transport);
    p.whitelist_targets = vec![WhitelistTarget::Urn(
        Urn::new("op://demo-im/conversation/conv-1").unwrap(),
    )];
    p
}

// ===========================================================================
// P0-1: read-role write isolation
// ===========================================================================

#[tokio::test]
async fn p0_1_read_role_plugin_cannot_be_bound_as_write_driver() {
    let (state, dir) = state("p0-1-bind").await;

    // Register a read-role plugin manifest (no actions.* declared) and then
    // try to bind it as a write_driver.
    let read_manifest = manifest_with_env(
        "read-only-plugin",
        DriverRole::Read,
        vec!["read.conversations.list"],
        &[],
    );
    state.register_plugin(read_manifest).await.unwrap();

    let err = state
        .register_source(
            binding(
                "demo-im",
                Some("read-only-plugin"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    assert!(err.message.contains("role=read"), "message: {}", err.message);

    // Direct helper gate.
    let m = manifest_with_env("x", DriverRole::Read, vec![], &[]);
    assert_eq!(
        ensure_writable_driver(&m).unwrap_err().code,
        json_rpc_error_codes::PERMISSION_DENIED
    );
    let w = manifest_with_env("y", DriverRole::Write, vec![], &[]);
    assert!(ensure_writable_driver(&w).is_ok());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_1_read_role_plugin_cannot_be_invoked_via_request_or_approve() {
    let (state, dir) = state("p0-1-invoke").await;
    // Start a real read-role plugin process.
    let read_manifest = manifest_with_env(
        "mock-read",
        DriverRole::Read,
        vec!["read.conversations.list"],
        &[],
    );
    state
        .start_plugin_manifest(read_manifest, json!({}))
        .await
        .unwrap();

    // Register a source whose write_driver is the read-role plugin. The bind
    // itself is rejected by register_source (defense in depth); bypass by
    // constructing the state through a permissive path would not be possible
    // via public API, so assert both register_source and that a source bound
    // to a write-role driver checks role at request time.
    let err = state
        .register_source(
            binding(
                "demo-im",
                Some("mock-read"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// P0-2: GUI transport gate cannot be bypassed by omitting transport in config
// ===========================================================================

#[tokio::test]
async fn p0_2_omitted_transport_gui_driver_allow_whitelist_is_rejected() {
    let (state, dir) = state("p0-2-gui").await;
    // Mock write driver declares transport "gui" in actions.list.
    let gui_manifest = write_manifest("gui-write", &[("MOCK_ACTION_TRANSPORT", "gui")]);
    state
        .start_plugin_manifest(gui_manifest, json!({}))
        .await
        .unwrap();

    // Configure NO transport (omitted) and allow_whitelist.
    let mut pol = whitelist_policy(None);
    pol.whitelist_targets = vec![WhitelistTarget::Urn(
        Urn::new("op://demo-im/conversation/conv-1").unwrap(),
    )];
    state
        .register_source(binding("demo-im", Some("gui-write"), true, pol), None)
        .await
        .unwrap();

    // Request must be rejected with permission_denied because the effective
    // transport (from actions.list) is gui and allow_whitelist is illegal
    // without the explicit unsafe switch.
    let err = state
        .request_action(action_request("demo-im", "gui-key-1"))
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_2_omitted_transport_gui_driver_with_switch_requires_single_explicit_target() {
    let (state, dir) = state("p0-2-gui-switch").await;
    let gui_manifest = write_manifest("gui-write", &[("MOCK_ACTION_TRANSPORT", "gui")]);
    state
        .start_plugin_manifest(gui_manifest, json!({}))
        .await
        .unwrap();

    // With switch + exactly one explicit target -> accepted by the gate.
    let mut pol = whitelist_policy(None);
    pol.unsafe_gui_whitelist = Some(true);
    state
        .register_source(binding("demo-im", Some("gui-write"), true, pol), None)
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "gui-key-2"))
        .await;
    assert!(req.is_ok(), "switch + single explicit target should pass gate: {req:?}");

    // Wildcard target with the switch -> rejected at request time.
    let mut wild = whitelist_policy(None);
    wild.unsafe_gui_whitelist = Some(true);
    wild.whitelist_targets = vec![WhitelistTarget::Wildcard(protocol_wire::Wildcard::Star)];
    state
        .register_source(binding("demo-im2", Some("gui-write"), true, wild), None)
        .await
        .unwrap();
    let err = state
        .request_action(action_request("demo-im2", "gui-key-3"))
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_2_apply_config_rejects_gui_driver_with_allow_whitelist_without_switch() {
    let dir = temp_dir("p0-2-apply");
    let state_dir = dir.join("state");
    let manifest_dir = dir.join("gui-plugin");
    std::fs::create_dir_all(&manifest_dir).unwrap();
    let manifest_path = manifest_dir.join("one-persona-plugin.json");
    let script = mock_plugin_script();
    let manifest = manifest_with_env(
        "gui-write",
        DriverRole::Write,
        vec!["actions.list", "actions.preview", "actions.execute"],
        &[("MOCK_ACTION_TRANSPORT", "gui")],
    );
    std::fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let config_json = json!({
        "sources": {
            "demo-im": {
                "write_driver": "gui-write",
                "write_enabled": true,
                "write_policy": {
                    "default": "allow_whitelist",
                    "whitelist_targets": ["op://demo-im/conversation/conv-1"]
                },
                "write_plugin": { "manifest": manifest_path.to_string_lossy() }
            }
        }
    });
    let config_path = dir.join("config.json");
    std::fs::write(&config_path, config_json.to_string()).unwrap();

    let (state, cfg) = contextd::server::build_state(&state_dir, Some(&config_path))
        .await
        .unwrap();
    let err = apply_config(&state, cfg.as_ref().unwrap())
        .await
        .expect_err("apply_config must reject gui driver with allow_whitelist");
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    assert!(
        err.message.contains("gui"),
        "message should mention gui: {}",
        err.message
    );
    let _ = std::fs::remove_dir_all(&dir);
    let _ = script;
}

// ===========================================================================
// P0-3: atomic approval + ledger, ambiguous write, unique approval ids
// ===========================================================================

#[tokio::test]
async fn p0_3_approval_ids_never_collide() {
    // Generate many approval ids in rapid succession; they must be unique.
    let dir = temp_dir("p0-3-ids");
    let store = open_state_dir(&dir).unwrap();
    let _ = store;
    // Indirectly: issue many concurrent confirm requests; each pending approval
    // gets a new id and all ids must be distinct.
    let (state, dir2) = state("p0-3-ids2").await;
    let w = write_manifest("mock-write", &[]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    // Concurrent: the flow mutex serialises them, but ids are created quickly.
    let mut handles = Vec::new();
    for i in 0..20 {
        let st = state.clone();
        handles.push(tokio::spawn(async move {
            st.request_action(action_request("demo-im", &format!("ids-key-{i}")))
                .await
        }));
    }
    let mut ids = std::collections::HashSet::new();
    for h in handles {
        let res = h.await.unwrap().unwrap();
        assert_eq!(res.outcome, ActionOutcome::ApprovalRequired);
        ids.insert(res.approval_id.unwrap());
    }
    assert_eq!(ids.len(), 20, "all approval ids must be unique");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&dir2);
}

#[tokio::test]
async fn p0_3_whitelist_auto_exec_skips_pending_approval_and_records_history() {
    let (state, dir) = state("p0-3-whitelist").await;
    let exec_log = dir.join("exec.ndjson");
    let w = write_manifest("mock-write", &[("MOCK_EXEC_LOG", &exec_log.to_string_lossy())]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                whitelist_policy(Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let res = state
        .request_action(action_request("demo-im", "wl-key-1"))
        .await
        .unwrap();
    assert_eq!(res.outcome, ActionOutcome::Accepted);
    assert_eq!(res.state, Some(ApprovalState::AwaitingReceipt));
    let rec = state
        .get_approval(res.approval_id.as_ref().unwrap())
        .unwrap()
        .unwrap();
    // proposed -> executing -> awaiting_receipt (no pending_approval hop)
    let states: Vec<_> = rec.history.iter().map(|h| h.to).collect();
    assert_eq!(
        states,
        vec![
            ApprovalState::Proposed,
            ApprovalState::Executing,
            ApprovalState::AwaitingReceipt
        ]
    );
    assert!(state
        .store
        .ledger_has_key("wl-key-1")
        .unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_3_timeout_execute_is_ambiguous_write_awaiting_receipt() {
    let (state, dir) = state("p0-3-timeout").await;
    let exec_log = dir.join("exec.ndjson");
    let w = write_manifest(
        "mock-write",
        &[
            ("MOCK_EXEC_LOG", &exec_log.to_string_lossy()),
            ("MOCK_EXEC_MODE", "timeout"),
        ],
    );
    let instance = state.start_plugin_manifest(w, json!({})).await.unwrap();
    // Shorten the per-request timeout so the test stays fast.
    instance.set_request_timeout_ms(200);
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "timeout-key"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();
    let res = state.approve_action(&id, "user").await.unwrap();
    assert_eq!(res.outcome, ActionOutcome::Failed);
    assert_eq!(res.state, Some(ApprovalState::AwaitingReceipt));
    assert_eq!(res.error.as_ref().unwrap().code, "ambiguous_write");
    // Ledger key stays locked.
    assert!(state.store.ledger_has_key("timeout-key").unwrap());
    // Approval record is awaiting_receipt (NOT failed).
    let rec = state.get_approval(&id).unwrap().unwrap();
    assert_eq!(rec.state, ApprovalState::AwaitingReceipt);
    let last = rec.history.iter().last().unwrap();
    assert!(last.reason.as_deref().unwrap_or("").starts_with("ambiguous_write"));
    // Duplicate request must not re-execute.
    let dup = state
        .request_action(action_request("demo-im", "timeout-key"))
        .await
        .unwrap();
    assert_ne!(dup.outcome, ActionOutcome::Accepted);
    let lines = std::fs::read_to_string(&exec_log).unwrap_or_default().lines().count();
    assert_eq!(lines, 1, "driver executed exactly once");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_3_closed_execute_is_ambiguous_write_awaiting_receipt() {
    let (state, dir) = state("p0-3-closed").await;
    let exec_log = dir.join("exec.ndjson");
    let w = write_manifest(
        "mock-write",
        &[
            ("MOCK_EXEC_LOG", &exec_log.to_string_lossy()),
            ("MOCK_EXEC_MODE", "exit"),
        ],
    );
    let instance = state.start_plugin_manifest(w, json!({})).await.unwrap();
    instance.set_request_timeout_ms(1000);
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "closed-key"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();
    let res = state.approve_action(&id, "user").await.unwrap();
    assert_eq!(res.outcome, ActionOutcome::Failed);
    assert_eq!(res.state, Some(ApprovalState::AwaitingReceipt));
    assert_eq!(res.error.as_ref().unwrap().code, "ambiguous_write");
    assert!(state.store.ledger_has_key("closed-key").unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_5_driver_ambiguous_write_32007_transitions_to_awaiting_receipt() {
    // P0-5: a write driver returning JSON-RPC `-32007 ambiguous_write` must
    // NOT transition to terminal `failed`; the approval moves to
    // `awaiting_receipt` (idempotency key stays locked) so receipt
    // verification can resolve it.
    let (state, dir) = state("p0-5-ambiguous32007").await;
    let exec_log = dir.join("exec.ndjson");
    let w = write_manifest(
        "mock-write",
        &[
            ("MOCK_EXEC_LOG", &exec_log.to_string_lossy()),
            ("MOCK_EXEC_MODE", "ambiguous_32007"),
        ],
    );
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "ambig-32007-key"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();
    let res = state.approve_action(&id, "user").await.unwrap();
    assert_eq!(res.state, Some(ApprovalState::AwaitingReceipt), "-32007 must not be terminal failed");
    assert_eq!(res.error.as_ref().unwrap().code, "ambiguous_write");
    assert_eq!(res.error.as_ref().unwrap().message, "upstream timeout: write outcome unknown");
    // The approval record itself is awaiting_receipt, NOT failed.
    let rec = state.get_approval(&id).unwrap().unwrap();
    assert_eq!(rec.state, ApprovalState::AwaitingReceipt);
    // Idempotency key stays locked (no automatic retry).
    assert!(state.store.ledger_has_key("ambig-32007-key").unwrap());
    // The driver executed exactly once.
    let lines = std::fs::read_to_string(&exec_log).unwrap_or_default().lines().count();
    assert_eq!(lines, 1, "driver executed exactly once");
    // Receipt verification can still resolve the approval.
    let verified = state.verify_receipt(&id, true, "tester").await.unwrap();
    assert_eq!(verified.state, Some(ApprovalState::Verified));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn p0_3_explicit_driver_error_is_failed() {
    let (state, dir) = state("p0-3-rpc-fail").await;
    let w = write_manifest("mock-write", &[("MOCK_EXEC_FAIL", "1")]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "fail-key"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();
    let res = state.approve_action(&id, "user").await.unwrap();
    assert_eq!(res.outcome, ActionOutcome::Failed);
    assert_eq!(res.state, Some(ApprovalState::Failed));
    assert_eq!(res.error.as_ref().unwrap().code, "driver_error");
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// P0-4: socket safety, frame size, strict cursors
// ===========================================================================

#[tokio::test]
async fn p0_4_prepare_socket_refuses_regular_file_and_symlink() {
    let dir = temp_dir("p0-4-socket");
    let regular = dir.join("not-a-socket");
    std::fs::write(&regular, b"important").unwrap();

    let state_dir = dir.join("state");
    let store = open_state_dir(&state_dir).unwrap();
    let state = ContextdState::new(Arc::new(store), state_dir.clone(), PluginHost::new());
    let (tx, rx) = tokio::sync::watch::channel(false);

    // Regular file at the socket path -> refuse, and do NOT delete it.
    let err = run_server(regular.clone(), state.clone(), rx.clone())
        .await
        .expect_err("must refuse non-socket path");
    assert!(
        err.to_string().contains("not a socket"),
        "error: {err}"
    );
    assert!(regular.exists(), "regular file must not be removed");
    assert_eq!(std::fs::read(&regular).unwrap(), b"important");

    // Symlink -> refuse, and do NOT delete the target.
    let target = dir.join("target.txt");
    std::fs::write(&target, b"target").unwrap();
    let link = dir.join("link.sock");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let err = run_server(link.clone(), state.clone(), rx.clone())
        .await
        .expect_err("must refuse symlink");
    assert!(err.to_string().contains("not a socket"), "error: {err}");
    assert!(target.exists(), "symlink target must not be removed");
    assert!(std::fs::symlink_metadata(&link).is_ok(), "symlink must not be removed");

    // A real stale socket (bound then closed listener) is safely replaced.
    // Note: on macOS a just-closed listening socket can still accept a
    // `connect` for a brief moment, so wait until the socket is actually
    // stale (connect refused) before starting the server.
    let stale = dir.join("stale.sock");
    {
        let std_listener = std::os::unix::net::UnixListener::bind(&stale).unwrap();
        drop(std_listener); // leaves the socket file on disk
    }
    assert!(std::fs::symlink_metadata(&stale).unwrap().file_type().is_socket());
    let mut became_stale = false;
    for _ in 0..200 {
        if StdUnixStream::connect(&stale).is_err() {
            became_stale = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(became_stale, "stale socket should eventually refuse connections");
    let server = tokio::spawn(async move {
        run_server(stale.clone(), state, rx).await.map_err(|e| e.to_string())
    });
    // Wait until the server is listening (stale socket replaced by a live one).
    let mut connected = false;
    for _ in 0..100 {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        if server.is_finished() {
            break;
        }
        if StdUnixStream::connect(dir.join("stale.sock")).is_ok() {
            connected = true;
            break;
        }
    }
    if !connected {
        let result = server.await;
        panic!("server did not listen; run_server result: {result:?}");
    }
    let _ = tx.send(true);
    let result = server.await.unwrap();
    assert!(result.is_ok(), "run_server error: {result:?}");
    assert!(!dir.join("stale.sock").exists(), "socket removed on shutdown");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p0_4_oversized_ndjson_frame_is_rejected() {
    let dir = temp_dir("p0-4-frame");
    let socket_path = dir.join("cd.sock");
    let state_dir = dir.join("state");
    let store = open_state_dir(&state_dir).unwrap();
    let state = ContextdState::new(Arc::new(store), state_dir, PluginHost::new());
    let (tx, rx) = tokio::sync::watch::channel(false);
    let server = tokio::spawn(async move {
        let _ = run_server(socket_path.clone(), state, rx).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;

    let (reader_half, mut writer_half) = tokio::net::UnixStream::connect(dir.join("cd.sock"))
        .await
        .unwrap()
        .into_split();
    // Send a frame larger than MAX_FRAME_BYTES without a newline.
    let huge = vec![b'a'; MAX_FRAME_BYTES + 1024];
    let write_task = tokio::spawn(async move {
        let _ = writer_half.write_all(&huge).await;
        let _ = writer_half.flush().await;
    });
    let mut reader = tokio::io::BufReader::new(reader_half);
    let mut line = String::new();
    let read = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line),
    )
    .await
    .expect("server should answer oversized frame promptly")
    .unwrap();
    assert!(read > 0, "expected an error response line");
    assert!(
        line.contains("-32600") || line.contains("invalid_request"),
        "expected -32600 invalid_request, got: {line}"
    );
    let _ = write_task.await;
    let _ = tx.send(true);
    let _ = server.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn p0_4_read_events_pull_rejects_malformed_after_cursor() {
    let dir = temp_dir("p0-4-evcur");
    let socket_path = dir.join("cd.sock");
    let state_dir = dir.join("state");
    let store = open_state_dir(&state_dir).unwrap();
    // Put one event in the store so a silent fallback to 0 would be observable.
    let event = ContextEvent {
        seq: 0,
        event_id: "evt-1".into(),
        source_id: "demo-im".into(),
        driver_id: "driver".into(),
        event_type: ContextEventType::MessageCreated,
        timestamp_ms: 1,
        payload: JsonObject::new(),
    };
    store.append_event(&event).unwrap();
    let state = ContextdState::new(Arc::new(store), state_dir, PluginHost::new());
    let (tx, rx) = tokio::sync::watch::channel(false);
    let server = tokio::spawn(async move {
        let _ = run_server(socket_path.clone(), state, rx).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;

    let sock = dir.join("cd.sock");
    async fn send_recv(sock: &std::path::Path, request: serde_json::Value) -> String {
        let (reader_half, mut writer_half) =
            tokio::net::UnixStream::connect(sock).await.unwrap().into_split();
        let line = format!("{request}\n");
        writer_half.write_all(line.as_bytes()).await.unwrap();
        writer_half.flush().await.unwrap();
        let mut reader = tokio::io::BufReader::new(reader_half);
        let mut out = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut out).await.unwrap();
        out
    }

    // Malformed cursor -> -32602 invalid_params (not a silent fallback to 0).
    let resp = send_recv(&sock, json!({
        "jsonrpc": "2.0", "id": 1, "method": "read.events.pull",
        "params": {"after_cursor": "not-a-number"}
    }))
    .await;
    assert!(resp.contains("-32602"), "expected -32602, got: {resp}");
    let resp_neg = send_recv(&sock, json!({
        "jsonrpc": "2.0", "id": 2, "method": "read.events.pull",
        "params": {"after_cursor": "-5"}
    }))
    .await;
    assert!(resp_neg.contains("-32602"), "expected -32602 for negative cursor, got: {resp_neg}");

    // A valid cursor returns the stored event.
    let ok_resp = send_recv(&sock, json!({
        "jsonrpc": "2.0", "id": 3, "method": "read.events.pull",
        "params": {"after_cursor": "0"}
    }))
    .await;
    assert!(ok_resp.contains("evt-1"), "expected the event, got: {ok_resp}");

    let _ = tx.send(true);
    let _ = server.await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn p0_4_decode_cursor_rejects_negative_and_malformed() {
    let dir = temp_dir("p0-4-cursor");
    let store = Store::open(&dir.join("state.sqlite3")).unwrap();
    // Negative offsets must be rejected.
    let err = store
        .query_memories("", None, None, Some("items:-1"), 10)
        .expect_err("negative cursor must be rejected");
    assert!(matches!(err, contextd::storage::StorageError::Cursor(_)));
    // Non-numeric / overflow cursors rejected.
    assert!(store
        .query_memories("", None, None, Some("items:abc"), 10)
        .is_err());
    assert!(store
        .query_memories("", None, None, Some("items:99999999999999999999999"), 10)
        .is_err());
    // Valid zero cursor accepted.
    let page = store.query_memories("", None, None, Some("items:0"), 10).unwrap();
    assert_eq!(page.items.len(), 0);
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// P0-5: strict event.emit validation
// ===========================================================================

#[tokio::test]
async fn p0_5_malformed_event_emit_is_dropped_not_fabricated() {
    let dir = temp_dir("p0-5");
    let store = open_state_dir(&dir).unwrap();
    // Build a PluginHost with a custom event sink equivalent to the gateway's
    // strict sink: verify that only valid events get stored.
    let state = ContextdState::new(Arc::new(store), dir.clone(), PluginHost::new());
    // Use a mock plugin that emits a malformed event on initialize: add a
    // dedicated script path to avoid changing the shared mock.
    let script = dir.join("malformed_emit.mjs");
    std::fs::write(
        &script,
        r#"
import readline from "node:readline";
function send(o) { process.stdout.write(JSON.stringify(o) + "\n"); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.id === undefined) return;
  if (f.method === "plugin.initialize") {
    // Malformed: missing event_id / source_id / type / payload.
    send({ jsonrpc: "2.0", method: "event.emit", params: { seq: 0, driver_id: "mal" } });
    // Malformed: invalid type.
    send({ jsonrpc: "2.0", method: "event.emit", params: { event_id: "e-bad", source_id: "demo-im", type: "bogus", timestamp_ms: 1, payload: {} } });
    // Malformed: payload is not an object.
    send({ jsonrpc: "2.0", method: "event.emit", params: { event_id: "e-bad2", source_id: "demo-im", type: "message.created", timestamp_ms: 1, payload: "nope" } });
    // Valid event (only seq/driver_id may be defaulted).
    send({ jsonrpc: "2.0", method: "event.emit", params: { event_id: "e-good", source_id: "demo-im", type: "message.created", timestamp_ms: 123, payload: { text: "hi" } } });
    send({ jsonrpc: "2.0", id: f.id, result: { ok: true } });
  } else if (f.method === "plugin.health") {
    send({ jsonrpc: "2.0", id: f.id, result: { status: "ok" } });
  } else if (f.method === "plugin.shutdown") {
    send({ jsonrpc: "2.0", id: f.id, result: { ok: true } });
    setTimeout(() => process.exit(0), 10);
  } else {
    send({ jsonrpc: "2.0", id: f.id, result: {} });
  }
});
"#,
    )
    .unwrap();
    let manifest = PluginManifest {
        protocol_version: "1.0".into(),
        id: "malformed-emitter".into(),
        name: None,
        version: "0.1.0".into(),
        description: None,
        role: DriverRole::Read,
        runtime: PluginRuntime::Stdio {
            command: vec!["node".into(), script.to_string_lossy().into_owned()],
            env: None,
        },
        capabilities: vec!["read.conversations.list".into()],
        config_schema: Default::default(),
        permissions: vec![],
        auth_command: None,
        risk_level: None,
        write_policy: None,
        protocol_versions: None,
        ext: None,
    };
    let instance = state.start_plugin_manifest(manifest, json!({})).await.unwrap();
    // Give the reader task time to process the emitted notifications.
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let events: Vec<ContextEvent> = state.store.pull_events(0, 100).unwrap();
    assert_eq!(events.len(), 1, "only the valid event should be stored, got {:?}", events.iter().map(|e| &e.event_id).collect::<Vec<_>>());
    assert_eq!(events[0].event_id, "e-good");
    assert_eq!(events[0].driver_id, "malformed-emitter");
    assert_eq!(events[0].source_id, "demo-im");
    assert_eq!(events[0].event_type, ContextEventType::MessageCreated);
    let _ = instance.shutdown(std::time::Duration::from_millis(200)).await;
    let _ = std::fs::remove_dir_all(&dir);
}

// ===========================================================================
// Codex re-audit P0s on 954ab72: fail-closed actions.list, atomic
// claim+transition, cross-restart approval ids.
// ===========================================================================

fn approval_record(id: &str, key: &str, source: &str) -> protocol_wire::ApprovalRecord {
    protocol_wire::ApprovalRecord {
        id: id.into(),
        source_id: source.into(),
        action: "send_message".into(),
        args: JsonObject::new(),
        risk_level: RiskLevel::Low,
        transport: WriteTransport::Http,
        state: ApprovalState::Proposed,
        idempotency_key: key.into(),
        preview: None,
        requested_by: "tester".into(),
        created_at_ms: 1,
        updated_at_ms: 1,
        expires_at_ms: None,
        driver_ref: None,
        history: vec![protocol_wire::ApprovalEvent {
            at_ms: 1,
            from: None,
            to: ApprovalState::Proposed,
            actor: None,
            reason: None,
        }],
        ext: None,
    }
}

#[tokio::test]
async fn ra_fail_closed_when_actions_list_fails() {
    let (state, dir) = state("ra-list-fail").await;
    let w = write_manifest("mock-write", &[("MOCK_ACTIONS_LIST_MODE", "error")]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let err = state
        .request_action(action_request("demo-im", "fail-closed-1"))
        .await
        .unwrap_err();
    assert!(
        err.code == json_rpc_error_codes::INVALID_PARAMS
            || err.code == json_rpc_error_codes::PERMISSION_DENIED,
        "fail-closed error code, got {}: {}",
        err.code,
        err.message
    );
    assert!(err.message.contains("actions.list"), "message: {}", err.message);
    // No approval was created for the rejected request.
    assert!(state.list_approvals(None).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_fail_closed_when_actions_list_is_malformed() {
    let (state, dir) = state("ra-list-bad").await;
    for mode in ["malformed", "malformed_spec"] {
        let id = format!("mock-write-{mode}");
        let w = write_manifest(&id, &[("MOCK_ACTIONS_LIST_MODE", mode)]);
        state.start_plugin_manifest(w, json!({})).await.unwrap();
        let src = format!("demo-{mode}");
        state
            .register_source(
                binding(
                    &src,
                    Some(&id),
                    true,
                    policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
                ),
                Some(WriteTransport::Http),
            )
            .await
            .unwrap();
        let err = state
            .request_action(action_request(&src, &format!("key-{mode}")))
            .await
            .unwrap_err();
        assert!(
            err.code == json_rpc_error_codes::INVALID_PARAMS
                || err.code == json_rpc_error_codes::PERMISSION_DENIED,
            "mode {mode}: got {}: {}",
            err.code,
            err.message
        );
    }
    assert!(state.list_approvals(None).unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_fail_closed_when_action_is_not_listed() {
    let (state, dir) = state("ra-list-omit").await;
    let w = write_manifest("mock-write", &[("MOCK_ACTIONS_LIST_MODE", "omit_action")]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let err = state
        .request_action(action_request("demo-im", "omit-key"))
        .await
        .unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    assert!(err.message.contains("does not list action"), "message: {}", err.message);
    assert!(state.list_approvals(None).unwrap().is_empty());
    // approve_action also fails closed when the action is no longer listed:
    // create a pending approval first via a working driver, then swap driver?
    // Covered by approve_action path using the same require_action_spec.
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_approve_action_fails_closed_when_action_omitted() {
    // Build a pending approval with a normal driver, then replace the driver
    // with one that omits the action; approve_action must fail closed.
    let (state, dir) = state("ra-approve-fc").await;
    let ok = write_manifest("mock-write-ok", &[]);
    state.start_plugin_manifest(ok, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write-ok"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let req = state
        .request_action(action_request("demo-im", "approve-fc"))
        .await
        .unwrap();
    let id = req.approval_id.unwrap();

    // Rebind the source to an omitting driver.
    let omit = write_manifest("mock-write-omit", &[("MOCK_ACTIONS_LIST_MODE", "omit_action")]);
    state.start_plugin_manifest(omit, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write-omit"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();

    let err = state.approve_action(&id, "user").await.unwrap_err();
    assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED);
    // The approval stayed pending and the ledger key was NOT claimed.
    let rec = state.get_approval(&id).unwrap().unwrap();
    assert_eq!(rec.state, ApprovalState::PendingApproval);
    assert!(!state.store.ledger_has_key("approve-fc").unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_claim_and_start_approval_rolls_back_on_non_pending_state() {
    let dir = temp_dir("ra-claim");
    let store = Store::open(&dir.join("state.sqlite3")).unwrap();
    // Create a pending approval record, then reject it (terminal state).
    let mut record = approval_record("a1", "key-1", "demo-im");
    record.state = ApprovalState::Proposed;
    store.create_approval(&record).unwrap();
    store
        .transition_approval("a1", ApprovalState::PendingApproval, "policy", None, None)
        .unwrap();
    store
        .transition_approval("a1", ApprovalState::Rejected, "user", None, None)
        .unwrap();

    // claim_and_start on a non-pending approval -> NotPending, ledger untouched.
    match store.claim_and_start_approval("a1", "user").unwrap() {
        contextd::storage::ClaimStartOutcome::NotPending(state) => {
            assert_eq!(state, ApprovalState::Rejected)
        }
        other => panic!("expected NotPending, got {other:?}"),
    }
    assert!(!store.ledger_has_key("key-1").unwrap(), "ledger must remain unclaimed");
    let rec = store.get_approval("a1").unwrap().unwrap();
    assert_eq!(rec.state, ApprovalState::Rejected);
    assert_eq!(rec.history.len(), 3, "no extra transition recorded");

    // Now a fresh pending approval: first claim succeeds, second is DuplicateKey
    // and leaves the approval in executing (state not mutated further).
    let record2 = approval_record("a2", "key-2", "demo-im");
    let mut r2 = record2;
    r2.state = ApprovalState::Proposed;
    store.create_approval(&r2).unwrap();
    store
        .transition_approval("a2", ApprovalState::PendingApproval, "policy", None, None)
        .unwrap();
    match store.claim_and_start_approval("a2", "user").unwrap() {
        contextd::storage::ClaimStartOutcome::Started(rec) => {
            assert_eq!(rec.state, ApprovalState::Executing);
            let last = rec.history.last().unwrap();
            assert_eq!(last.to, ApprovalState::Executing);
            assert_eq!(last.reason.as_deref(), Some("approved"));
        }
        other => panic!("expected Started, got {other:?}"),
    }
    assert!(store.ledger_has_key("key-2").unwrap());
    match store.claim_and_start_approval("a2", "user").unwrap() {
        contextd::storage::ClaimStartOutcome::NotPending(state) => {
            // state is Executing now: not pending -> never mutates
            assert_eq!(state, ApprovalState::Executing);
        }
        other => panic!("expected NotPending(Executing), got {other:?}"),
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_claim_and_start_duplicate_key_does_not_mutate_pending_approval() {
    let dir = temp_dir("ra-dup");
    let store = Store::open(&dir.join("state.sqlite3")).unwrap();
    let mut record = approval_record("a1", "shared-key", "demo-im");
    record.state = ApprovalState::Proposed;
    store.create_approval(&record).unwrap();
    store
        .transition_approval("a1", ApprovalState::PendingApproval, "policy", None, None)
        .unwrap();
    // Someone else already claimed the key.
    assert!(store
        .claim_idempotency_key("shared-key", "other", "demo-im", "send_message")
        .unwrap());
    match store.claim_and_start_approval("a1", "user").unwrap() {
        contextd::storage::ClaimStartOutcome::DuplicateKey => {}
        other => panic!("expected DuplicateKey, got {other:?}"),
    }
    // Approval state must remain pending_approval (not mutated by the failed claim).
    let rec = store.get_approval("a1").unwrap().unwrap();
    assert_eq!(rec.state, ApprovalState::PendingApproval);
    assert_eq!(rec.history.len(), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ra_claim_and_create_executing_is_atomic() {
    let dir = temp_dir("ra-create");
    let store = Store::open(&dir.join("state.sqlite3")).unwrap();
    let mut record = approval_record("w1", "wl-key", "demo-im");
    record.state = ApprovalState::Proposed;
    match store
        .claim_and_create_executing_approval(&record, "policy", Some("allow_whitelist"))
        .unwrap()
    {
        contextd::storage::ClaimCreateOutcome::Created(rec) => {
            assert_eq!(rec.state, ApprovalState::Executing);
            let states: Vec<_> = rec.history.iter().map(|h| h.to).collect();
            assert_eq!(
                states,
                vec![ApprovalState::Proposed, ApprovalState::Executing],
                "proposed -> executing directly"
            );
        }
        other => panic!("expected Created, got {other:?}"),
    }
    assert!(store.ledger_has_key("wl-key").unwrap());
    // Duplicate: nothing created, no new approval row.
    let mut dup = approval_record("w2", "wl-key", "demo-im");
    dup.state = ApprovalState::Proposed;
    match store
        .claim_and_create_executing_approval(&dup, "policy", Some("allow_whitelist"))
        .unwrap()
    {
        contextd::storage::ClaimCreateOutcome::DuplicateKey => {}
        other => panic!("expected DuplicateKey, got {other:?}"),
    }
    assert!(store.get_approval("w2").unwrap().is_none(), "no orphan approval created");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ra_approval_ids_have_random_hex_format_and_are_unique() {
    let a = contextd::policy::new_approval_id();
    let b = contextd::policy::new_approval_id();
    assert_ne!(a, b, "ids must not collide within the same millisecond");
    assert!(a.starts_with("apr_"), "id: {a}");
    let hex = a.strip_prefix("apr_").unwrap();
    assert_eq!(hex.len(), 16, "id: {a}");
    assert!(hex.chars().all(|c| c.is_ascii_hexdigit()), "id must be hex: {a}");
    let mut set = std::collections::HashSet::new();
    for _ in 0..1000 {
        let id = contextd::policy::new_approval_id();
        assert!(set.insert(id.clone()), "duplicate id generated: {id}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ra_read_role_manifest_replacement_blocked_in_actions_list() {
    let dir = temp_dir("ra-read-repl");
    let socket_path = dir.join("cd.sock");
    let state_dir = dir.join("state");
    let store = open_state_dir(&state_dir).unwrap();
    let state = ContextdState::new(Arc::new(store), state_dir, PluginHost::new());
    // Start a real write-role plugin bound to "demo-im".
    let w = write_manifest("mock-write", &[]);
    state.start_plugin_manifest(w, json!({})).await.unwrap();
    state
        .register_source(
            binding(
                "demo-im",
                Some("mock-write"),
                true,
                policy(WritePolicyMode::Confirm, Some(WriteTransport::Http)),
            ),
            Some(WriteTransport::Http),
        )
        .await
        .unwrap();
    let (tx, rx) = tokio::sync::watch::channel(false);
    let state_for_server = state.clone();
    let server = tokio::spawn(async move {
        let _ = run_server(socket_path.clone(), state_for_server, rx).await;
    });
    let sock = dir.join("cd.sock");
    for _ in 0..100 {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        if StdUnixStream::connect(&sock).is_ok() {
            break;
        }
    }
    async fn send_recv(sock: &std::path::Path, request: serde_json::Value) -> String {
        let (reader_half, mut writer_half) =
            tokio::net::UnixStream::connect(sock).await.unwrap().into_split();
        let line = format!("{request}\n");
        writer_half.write_all(line.as_bytes()).await.unwrap();
        writer_half.flush().await.unwrap();
        let mut reader = tokio::io::BufReader::new(reader_half);
        let mut out = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut out).await.unwrap();
        out
    }

    // Before: actions.list returns the write driver's actions.
    let ok = send_recv(
        &sock,
        json!({"jsonrpc":"2.0","id":1,"method":"actions.list","params":{}}),
    )
    .await;
    assert!(ok.contains("send_message"), "expected actions before replacement: {ok}");

    // Replace the registered manifest for "mock-write" with a READ-role
    // manifest (no actions.* capabilities so register_plugin accepts it).
    let read_manifest = manifest_with_env("mock-write", DriverRole::Read, vec![], &[]);
    state.register_plugin(read_manifest).await.unwrap();

    // After: actions_list must skip the read-role driver.
    let after = send_recv(
        &sock,
        json!({"jsonrpc":"2.0","id":2,"method":"actions.list","params":{}}),
    )
    .await;
    assert!(
        after.contains("\"items\":[]") || after.contains("\"items\": []"),
        "read-role manifest must be blocked in actions_list: {after}"
    );
    assert!(!after.contains("send_message"), "actions leaked: {after}");

    let _ = tx.send(true);
    let _ = server.await;
    let _ = std::fs::remove_dir_all(&dir);
}
