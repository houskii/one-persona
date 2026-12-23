//! Cross-language conformance suite (Rust half).
//!
//! Loads the exact same golden fixtures as the TypeScript suite
//! (`tests/conformance/fixtures/`) and asserts:
//!   1. every valid fixture parses into the matching Rust wire type;
//!   2. every invalid fixture is rejected (shape or state-machine rule);
//!   3. `ext` (including unknown namespaces) round-trips losslessly through
//!      `serde_json::Value` equality.

use std::fs;
use std::path::{Path, PathBuf};

use protocol_wire::*;
use serde_json::Value;

fn fixtures_root() -> PathBuf {
    // crates/protocol-wire/tests -> repo root is 3 levels up.
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("tests")
        .join("conformance")
        .join("fixtures")
}

fn read_json(relative: &str) -> Value {
    let path = fixtures_root().join(relative);
    let raw = fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read fixture {}: {e}", path.display()));
    serde_json::from_str(&raw)
        .unwrap_or_else(|e| panic!("fixture {} is not valid JSON: {e}", path.display()))
}

struct Entry {
    file: String,
    schema: String,
    reason: Option<String>,
}

fn manifest() -> (Vec<Entry>, Vec<Entry>, Vec<String>) {
    let doc = read_json("manifest.json");
    let parse = |key: &str| -> Vec<Entry> {
        doc[key]
            .as_array()
            .unwrap_or_else(|| panic!("manifest.{key} must be an array"))
            .iter()
            .map(|item| Entry {
                file: item["file"].as_str().expect("file").to_string(),
                schema: item["schema"].as_str().expect("schema").to_string(),
                reason: item["reason"].as_str().map(str::to_string),
            })
            .collect()
    };
    let valid = parse("valid");
    let invalid = parse("invalid");
    let ext_roundtrip = doc["ext_roundtrip"]
        .as_array()
        .expect("ext_roundtrip")
        .iter()
        .map(|v| v.as_str().expect("string").to_string())
        .collect();
    (valid, invalid, ext_roundtrip)
}

/// Validate a fixture against the named protocol schema/rule, mirroring the
/// TypeScript `getValidator` registry. Returns Ok(()) if accepted, Err(reason)
/// if rejected.
fn validate(schema: &str, value: &Value) -> Result<(), String> {
    match schema {
        "Conversation" => {
            let doc: Conversation =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "Message" => {
            let doc: Message = serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ContextItem" => {
            let doc: ContextItem =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ContextEvent" => {
            let doc: ContextEvent =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ContextEventSequence" => {
            let events: Vec<ContextEvent> =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            validate_events_pull_response(&events)
        }
        "PluginManifest" => {
            let doc: PluginManifest =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ApprovalRecord" => {
            let doc: ApprovalRecord =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ApprovalTransition" => {
            let doc: ApprovalRecord =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            // History must be a legal walk ending in state; every adjacent edge
            // must pass can_transition.
            let problems = doc.validate_history();
            if !problems.is_empty() {
                return Err(problems.join("; "));
            }
            for event in &doc.history {
                if let Some(from) = event.from {
                    if !can_transition(from, event.to) {
                        return Err(format!("illegal transition {from:?} -> {:?}", event.to));
                    }
                }
            }
            Ok(())
        }
        "ActionRequest" => {
            let doc: ActionRequest =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "ActionResult" => serde_json::from_value::<ActionResult>(value.clone())
            .map(|_| ())
            .map_err(|e| e.to_string()),
        "WritePolicy" => {
            let doc: WritePolicy =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "JsonRpcRequest" => {
            let doc: JsonRpcRequest =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        "JsonRpcResponse" => {
            let doc: JsonRpcResponse =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            match &doc {
                JsonRpcResponse::Success(r) => r.validate(),
                JsonRpcResponse::Error(r) => r.validate(),
            }
        }
        "JsonRpcNotification" => {
            let doc: JsonRpcNotification =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            doc.validate()
        }
        other => Err(format!("no Rust validator registered for schema {other:?}")),
    }
}

#[test]
fn valid_fixtures_are_accepted() {
    let (valid, _, _) = manifest();
    assert!(!valid.is_empty(), "manifest lists no valid fixtures");
    for entry in &valid {
        let value = read_json(&entry.file);
        if let Err(err) = validate(&entry.schema, &value) {
            panic!(
                "valid fixture {} rejected as {}: {err}",
                entry.file, entry.schema
            );
        }
    }
}

#[test]
fn invalid_fixtures_are_rejected() {
    let (_, invalid, _) = manifest();
    assert!(!invalid.is_empty(), "manifest lists no invalid fixtures");
    for entry in &invalid {
        let value = read_json(&entry.file);
        let outcome = validate(&entry.schema, &value);
        assert!(
            outcome.is_err(),
            "invalid fixture {} ({}) was ACCEPTED as {} (reason: {})",
            entry.file,
            entry.reason.clone().unwrap_or_default(),
            entry.schema,
            entry.reason.clone().unwrap_or_default()
        );
    }
}

#[test]
fn ext_round_trip_is_lossless() {
    let (valid, _, ext_roundtrip) = manifest();
    let schema_by_file: std::collections::HashMap<String, String> = valid
        .iter()
        .map(|e| (e.file.clone(), e.schema.clone()))
        .collect();

    assert!(!ext_roundtrip.is_empty());
    for file in &ext_roundtrip {
        let schema = schema_by_file
            .get(file)
            .unwrap_or_else(|| panic!("ext_roundtrip file {file} must be listed in valid"));
        let original = read_json(file);

        // Parse into the Rust type (validates shape), serialize back, compare.
        let round_trip: Value = match schema.as_str() {
            "Conversation" => {
                let doc: Conversation = serde_json::from_value(original.clone()).unwrap();
                serde_json::to_value(doc).unwrap()
            }
            "Message" => {
                let doc: Message = serde_json::from_value(original.clone()).unwrap();
                serde_json::to_value(doc).unwrap()
            }
            "ContextItem" => {
                let doc: ContextItem = serde_json::from_value(original.clone()).unwrap();
                serde_json::to_value(doc).unwrap()
            }
            "ContextEvent" => {
                let doc: ContextEvent = serde_json::from_value(original.clone()).unwrap();
                serde_json::to_value(doc).unwrap()
            }
            "ApprovalRecord" => {
                let doc: ApprovalRecord = serde_json::from_value(original.clone()).unwrap();
                serde_json::to_value(doc).unwrap()
            }
            other => panic!("unexpected ext_roundtrip schema {other} for {file}"),
        };

        assert_eq!(
            round_trip, original,
            "round-trip changed fixture {file} (schema {schema})"
        );

        // Explicitly prove unknown ext namespaces survive.
        let orig_ext = original.get("ext").and_then(Value::as_object);
        let rt_ext = round_trip.get("ext").and_then(Value::as_object);
        match (orig_ext, rt_ext) {
            (Some(orig), Some(rt)) => {
                let mut a: Vec<&String> = orig.keys().collect();
                let mut b: Vec<&String> = rt.keys().collect();
                a.sort();
                b.sort();
                assert_eq!(a, b, "ext namespace keys changed for {file}");
                for (ns, val) in orig {
                    assert_eq!(rt.get(ns), Some(val), "ext.{ns} changed for {file}");
                }
            }
            (None, None) => {}
            _ => panic!("ext presence changed for {file}"),
        }
    }
}

#[test]
fn preserves_unknown_ext_namespace_verbatim() {
    let item = read_json("valid/context-item-github.json");
    let doc: ContextItem = serde_json::from_value(item.clone()).unwrap();
    let rt = serde_json::to_value(doc).unwrap();
    let expected = &item["ext"]["custom_future"];
    assert_eq!(&rt["ext"]["custom_future"], expected);
    assert_eq!(expected["anything_unknown"], "must round-trip verbatim");
}

#[test]
fn rejects_non_object_ext_namespace_like_ts() {
    // P0-1: TS ExtBagSchema requires every namespace value to be a JSON
    // object; Rust ExtBag must reject non-object values identically.
    for (file, schema) in [
        ("invalid/ext-non-object-namespace.json", "Message"),
        ("invalid/conversation-ext-array-namespace.json", "Conversation"),
    ] {
        let value = read_json(file);
        assert!(
            validate(schema, &value).is_err(),
            "{file} must be rejected by Rust `{schema}`"
        );
    }
    // Direct serde-level assertion: a non-object namespace fails deserialize.
    let mut message = read_json("valid/message-im-a.json");
    message["ext"]["bad"] = Value::String("not-an-object".into());
    let result: Result<Message, _> = serde_json::from_value(message);
    assert!(result.is_err(), "non-object ext namespace must fail deserialization");

    let mut conv = read_json("valid/conversation-im-a.json");
    conv["ext"]["bad"] = serde_json::json!([1, 2, 3]);
    let result: Result<Conversation, _> = serde_json::from_value(conv);
    assert!(result.is_err(), "array ext namespace must fail deserialization");

    // Control: object values (including unknown namespaces) still parse.
    let mut ok = read_json("valid/message-im-a.json");
    ok["ext"]["unknown_future"] = serde_json::json!({ "kept": true });
    let doc: Message = serde_json::from_value(ok).unwrap();
    assert_eq!(
        doc.ext.unwrap().get("unknown_future").unwrap().get("kept"),
        Some(&Value::Bool(true))
    );
}

#[test]
fn protocol_invariants_beyond_fixtures() {
    // transport=gui + allow_whitelist rejected unless unsafe switch is true.
    let bad = serde_json::json!({
        "default": "allow_whitelist",
        "whitelist_targets": ["op://wechat/conversation/10293847"],
        "transport": "gui"
    });
    assert!(validate("WritePolicy", &bad).is_err());

    let mut good = bad.clone();
    good["unsafe_gui_whitelist"] = Value::Bool(true);
    assert!(validate("WritePolicy", &good).is_ok());

    let non_gui = serde_json::json!({
        "default": "allow_whitelist",
        "whitelist_targets": ["op://demo-im/conversation/123"],
        "transport": "http"
    });
    assert!(validate("WritePolicy", &non_gui).is_ok());

    // read role manifest declaring actions.* rejected.
    let mut manifest = read_json("valid/plugin-manifest-read.json");
    manifest["capabilities"]
        .as_array_mut()
        .unwrap()
        .push(Value::String("actions.send_message".into()));
    assert!(validate("PluginManifest", &manifest).is_err());

    // Unknown capability namespace rejected.
    let mut unknown = read_json("valid/plugin-manifest-read.json");
    unknown["capabilities"]
        .as_array_mut()
        .unwrap()
        .push(Value::String("weird.thing".into()));
    assert!(validate("PluginManifest", &unknown).is_err());
}

#[test]
fn urn_validation_rejects_wrong_scheme() {
    let value = read_json("invalid/urn-malformed.json");
    let result: Result<Message, _> = serde_json::from_value(value);
    assert!(result.is_err(), "malformed URN fixture must not deserialize");

    assert!(protocol_wire::parse_urn("op://demo-im/message/1").is_ok());
    assert!(protocol_wire::parse_urn("http://demo-im/message/1").is_err());
}

#[test]
fn approval_state_machine_edges() {
    use ApprovalState::*;
    assert!(can_transition(Proposed, PendingApproval));
    assert!(can_transition(PendingApproval, Executing));
    assert!(!can_transition(Verified, Executing));
    assert!(!can_transition(Unconfirmed, Executing));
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

#[test]
fn json_rpc_error_codes_match_ts() {
    assert_eq!(
        PLUGIN_ERROR_CODES,
        [-32001, -32002, -32003, -32004, -32005, -32006, -32007]
    );
    assert_eq!(plugin_error_name(-32001), Some("auth_required"));
    assert_eq!(plugin_error_name(-32002), Some("permission_denied"));
    assert_eq!(plugin_error_name(-32003), Some("rate_limited"));
    assert_eq!(plugin_error_name(-32004), Some("transient_mirror_error"));
    assert_eq!(plugin_error_name(-32005), Some("target_mismatch"));
    assert_eq!(plugin_error_name(-32006), Some("unimplemented"));
    assert_eq!(plugin_error_name(-32007), Some("ambiguous_write"));
}

#[test]
fn stream_subscription_contract() {
    let sub = StreamSubscription::parse_query("topics=context,analysis,agent,approval,health&after_seq=42")
        .expect("valid query");
    assert_eq!(sub.topics.len(), 5);
    assert_eq!(sub.after_seq, Some(42));

    let default_all = StreamSubscription::parse_query("").unwrap();
    assert_eq!(default_all.topics.len(), STREAM_TOPICS.len());

    assert!(StreamSubscription::parse_query("topics=context,context").is_err());
    assert!(StreamSubscription::parse_query("topics=bogus").is_err());
}
