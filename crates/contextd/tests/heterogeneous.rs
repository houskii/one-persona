//! Phase 2 heterogeneous E2E:
//!
//! - source `lark`: Rust `im-shadow-lark-read` (read) + TS `lark-cookie-write`
//!   (write over a local mock HTTP server with cookie auth)
//! - source `wechat`: Rust `im-shadow-wechat-read` (read) + Rust
//!   `wechat-gui-write` (reserved GUI write skeleton)
//!
//! Proves:
//! 1. `wechat` with `allow_whitelist` is rejected at startup (`-32002`) because
//!    `wechat-gui-write` declares `transport: "gui"`.
//! 2. With `confirm`, reads from `im-shadow-wechat-read` work (`Conversation` +
//!    `Message` + `ext.wechat` + `event.emit`), `wechat-gui-write` reports
//!    `health.status == "unimplemented"`, and `actions.execute` returns
//!    `-32006 unimplemented`.
//! 3. `lark` reads from synthetic encrypted lark databases, writes via
//!    `lark-cookie-write` to the local mock HTTP server, and verifies the
//!    receipt (`awaiting_receipt -> verified`).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use contextd::policy::{ContextdState, GatewayConfig};
use contextd::plugin_host::PluginHost;
use contextd::server::{apply_config, run_server};
use contextd::storage::open_state_dir;
use protocol_wire::json_rpc_error_codes;
use rusqlite::Connection;
use serde_json::{json, Value};
use sqlcipher_wal::{
    build_frame, encrypt_page, parse_wal, CipherProfile, WalHeader, PAGE_SIZE, WAL_HEADER_SIZE,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let _ = SystemTime::now().duration_since(UNIX_EPOCH);
    let dir = std::env::temp_dir().join(format!("hete-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn key_for(seed: u8) -> [u8; 32] {
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = seed.wrapping_add(i as u8);
    }
    k
}

// ---------------------------------------------------------------------------
// Fixture builders (hermetic encrypted SQLCipher DBs)
// ---------------------------------------------------------------------------

fn build_plain_db(path: &Path, reserve: u8, schema: &str, seed_sql: &str) -> Vec<u8> {
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(format!("{}{}", path.display(), suffix));
    }
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        conn.execute_batch(schema).unwrap();
        if !seed_sql.trim().is_empty() {
            conn.execute_batch(seed_sql).unwrap();
        }
    }
    if reserve > 0 {
        let mut raw = fs::read(path).unwrap();
        raw[20] = reserve;
        fs::write(path, &raw).unwrap();
    }
    let conn = Connection::open(path).unwrap();
    conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    drop(conn);
    fs::read(path).unwrap()
}

fn write_encrypted(profile: CipherProfile, key: &[u8; 32], plain_db: &Path, out_db: &Path) {
    let db_bytes = fs::read(plain_db).unwrap_or_default();
    let mut enc_db = Vec::with_capacity(db_bytes.len());
    for (i, page) in db_bytes.chunks(PAGE_SIZE).enumerate() {
        enc_db.extend_from_slice(&encrypt_page(profile, key, (i + 1) as u32, page).unwrap());
    }
    fs::create_dir_all(out_db.parent().unwrap()).unwrap();
    fs::write(out_db, &enc_db).unwrap();
    let wal_path = PathBuf::from(format!("{}-wal", plain_db.display()));
    let wal_bytes = fs::read(&wal_path).unwrap_or_default();
    let out_wal = PathBuf::from(format!("{}-wal", out_db.display()));
    if wal_bytes.len() < WAL_HEADER_SIZE {
        let _ = fs::remove_file(&out_wal);
        return;
    }
    let header = WalHeader::parse(&wal_bytes[..WAL_HEADER_SIZE]).unwrap();
    let parsed = parse_wal(&wal_bytes).unwrap().unwrap();
    let mut enc_wal = header.to_bytes().to_vec();
    let mut ck = (header.checksum1, header.checksum2);
    for frame in &parsed.committed {
        let (fb, next) = build_frame(
            profile,
            key,
            header.magic,
            frame.header.page_no,
            frame.header.db_size,
            frame.header.salt1,
            frame.header.salt2,
            &frame.page,
            ck,
        )
        .unwrap();
        enc_wal.extend_from_slice(&fb);
        ck = next;
    }
    fs::write(&out_wal, &enc_wal).unwrap();
}

struct LarkFixture {
    account_dir: PathBuf,
    keys_path: PathBuf,
    key: [u8; 32],
    plain_dir: PathBuf,
}

fn build_lark_fixture(root: &Path) -> LarkFixture {
    let account_dir = root.join("lark-account");
    let plain_dir = root.join("lark-plain");
    fs::create_dir_all(&account_dir).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();
    let key = key_for(3);
    let hex_key = hex::encode(key);

    let im_plain = plain_dir.join("im.db");
    build_plain_db(
        &im_plain,
        16,
        "CREATE TABLE chats (
            id TEXT PRIMARY KEY, type_ INTEGER, name TEXT, last_message_id TEXT,
            last_message_position INTEGER, update_time INTEGER, chatter_id TEXT,
            description TEXT, owner_id TEXT, chatter_count INTEGER, user_count INTEGER,
            is_archived INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0,
            is_shortcut INTEGER DEFAULT 0, create_time INTEGER, tenant_id TEXT
        );",
        "INSERT INTO chats (id, type_, name, update_time, chatter_id, description, is_shortcut, is_deleted, create_time)
            VALUES ('ch-pin', 2, 'Pinned Group', 1735000005, 'u-bob', 'latest preview', 1, 0, 1734000000);
         INSERT INTO chats (id, type_, name, update_time, chatter_id, description, is_shortcut, is_deleted, create_time)
            VALUES ('ch-dm', 1, '', 1735000001, 'u-bob', 'hi bob', 0, 0, 1734000000);",
    );
    write_encrypted(CipherProfile::Lark, &key, &im_plain, &account_dir.join("im.db"));

    let msg_plain = plain_dir.join("messages.db");
    build_plain_db(
        &msg_plain,
        16,
        "CREATE TABLE messages (
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, from_id TEXT, type_ INTEGER,
            content BLOB, create_time INTEGER, update_time INTEGER,
            is_edited INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0,
            parent_id TEXT, root_id TEXT, thread_id TEXT
        );",
        "INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-1', 'ch-pin', 'u-alice', 4, 'first message', 1735000001, 1735000001, 0, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-2', 'ch-pin', 'u-bob', 14, 'rich reply', 1735000002, 1735000002, 0, 0, 'm-1', 'm-1', 't-1');
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-3', 'ch-dm', 'u-bob', 4, 'hi bob', 1735000003, 1735000003, 0, 0, NULL, NULL, NULL);",
    );
    write_encrypted(CipherProfile::Lark, &key, &msg_plain, &account_dir.join("messages.db"));

    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        16,
        "CREATE TABLE chatters (
            id TEXT PRIMARY KEY, name TEXT, en_us_name TEXT, alias TEXT, email TEXT,
            type_ INTEGER DEFAULT 1, tenant_id TEXT, avatar_key TEXT, update_time INTEGER
        );",
        "INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-alice', 'Alice', 'Alice EN', 'ali', 1, 'av-alice', 1735000000);
         INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-bob', 'Bob', NULL, NULL, 1, 'av-bob', 1735000000);
         INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-bot', 'Helper Bot', NULL, NULL, 2, NULL, 1735000000);",
    );
    write_encrypted(CipherProfile::Lark, &key, &contact_plain, &account_dir.join("contact.db"));

    let keys_path = root.join("lark-keys.json");
    fs::write(
        &keys_path,
        format!(
            "{{\"messages.db\":\"{hex_key}\",\"im.db\":\"{hex_key}\",\"contact.db\":\"{hex_key}\"}}"
        ),
    )
    .unwrap();
    LarkFixture { account_dir, keys_path, key, plain_dir }
}

impl LarkFixture {
    /// Simulate the read channel observing a newly sent message: append it to
    /// the plaintext messages db and re-encrypt the source files.
    fn append_observed_message(&self, msg_id: &str, chat_id: &str, sender_id: &str, text: &str) {
        let plain = self.plain_dir.join("messages.db");
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            "INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted)
             VALUES (?1, ?2, ?3, 4, ?4, 1735000999, 1735000999, 0, 0)",
            rusqlite::params![msg_id, chat_id, sender_id, text],
        )
        .unwrap();
        drop(conn);
        write_encrypted(
            CipherProfile::Lark,
            &self.key,
            &plain,
            &self.account_dir.join("messages.db"),
        );
    }
}

fn md5_hex(s: &str) -> String {
    use md5::{Digest, Md5};
    let mut h = Md5::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())
}

struct WeChatFixture {
    account_dir: PathBuf,
    keys_path: PathBuf,
}

fn build_wechat_fixture(root: &Path) -> WeChatFixture {
    let account_dir = root.join("wechat-account");
    let plain_dir = root.join("wechat-plain");
    fs::create_dir_all(account_dir.join("db_storage/session")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/contact")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/message")).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();
    let key = key_for(7);
    let hex_key = hex::encode(key);

    let session_plain = plain_dir.join("session.db");
    build_plain_db(
        &session_plain,
        80,
        "CREATE TABLE SessionTable (
            username TEXT PRIMARY KEY, type INTEGER DEFAULT 0, unread_count INTEGER DEFAULT 0,
            summary TEXT, last_timestamp INTEGER, sort_timestamp INTEGER,
            last_msg_sender TEXT, last_sender_display_name TEXT
        );",
        "INSERT INTO SessionTable (username, type, unread_count, summary, last_timestamp, sort_timestamp, last_msg_sender, last_sender_display_name)
            VALUES ('wxid_grp', 2, 3, 'hello group', 1735000005, 1735000005, 'wxid_me', 'Me');
         INSERT INTO SessionTable (username, type, unread_count, summary, last_timestamp, sort_timestamp, last_msg_sender, last_sender_display_name)
            VALUES ('wxid_bob', 0, 0, 'yo', 1735000001, 1735000001, 'wxid_bob', 'Bob');",
    );

    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &session_plain,
        &account_dir.join("db_storage/session/session.db"),
    );

    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        80,
        "CREATE TABLE contact (
            username TEXT PRIMARY KEY, alias TEXT, nick_name TEXT, remark TEXT, description TEXT
        );",
        "INSERT INTO contact VALUES ('wxid_alice', 'alice_a', 'Alice', NULL, NULL);
         INSERT INTO contact VALUES ('wxid_bob', 'bob_b', 'Bob', 'Bobby', NULL);
         INSERT INTO contact VALUES ('wxid_me', NULL, 'Me', NULL, NULL);",
    );

    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &contact_plain,
        &account_dir.join("db_storage/contact/contact.db"),
    );

    let grp_table = format!("Msg_{}", md5_hex("wxid_grp"));
    let bob_table = format!("Msg_{}", md5_hex("wxid_bob"));
    let msg_plain = plain_dir.join("message_0.db");
    let tbl = |t: &str| {
        format!(
            "CREATE TABLE {t} (
                local_id INTEGER PRIMARY KEY, server_id TEXT, local_type INTEGER,
                sort_seq INTEGER, create_time INTEGER, real_sender_id INTEGER,
                message_content TEXT
            );"
        )
    };
    let schema = format!(
        "{} {} CREATE TABLE Name2Id (user_name TEXT);",
        tbl(&grp_table),
        tbl(&bob_table),
    );
    let seed = format!(
        "INSERT INTO Name2Id (rowid, user_name) VALUES (1, 'wxid_alice'), (2, 'wxid_bob'), (3, 'wxid_me');
         INSERT INTO {grp_table} VALUES (1, 'srv-1001', 1, 100, 1735000001, 1, 'hello');
         INSERT INTO {grp_table} VALUES (2, 'srv-1002', 34, 200, 1735000002, 2, '[voice]');
         INSERT INTO {grp_table} VALUES (3, 'srv-1003', 1, 300, 1735000003, 3, 'hello group');
         INSERT INTO {bob_table} VALUES (1, 'srv-2001', 1, 100, 1735000004, 2, 'yo');"
    );
    build_plain_db(&msg_plain, 80, &schema, &seed);

    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &msg_plain,
        &account_dir.join("db_storage/message/message_0.db"),
    );

    let keys_path = root.join("wechat-keys.json");
    fs::write(
        &keys_path,
        format!(
            "{{\"found\":{{\"db_storage/session/session.db\":{{\"key_hex\":\"{hex_key}\"}},\"db_storage/contact/contact.db\":{{\"key_hex\":\"{hex_key}\"}},\"db_storage/message/message_0.db\":{{\"key_hex\":\"{hex_key}\"}}}}}}"
        ),
    )
    .unwrap();
    WeChatFixture { account_dir, keys_path }
}

// ---------------------------------------------------------------------------
// Driver binaries + manifests
// ---------------------------------------------------------------------------

fn ensure_bin(package: &str, name: &str) -> PathBuf {
    let root = workspace_root();
    let bin = root.join("target").join("debug").join(name);
    if !bin.is_file() {
        let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
        let mut cmd = std::process::Command::new(cargo);
        cmd.args(["build", "-p", package]).current_dir(&root);
        let cargo_home = root.join(".cargo-home");
        if cargo_home.is_dir() {
            cmd.env("CARGO_HOME", &cargo_home);
        }
        let status = cmd.status().expect("cargo build");
        assert!(status.success(), "cargo build -p {package} failed");
    }
    assert!(bin.is_file(), "binary not built: {}", bin.display());
    bin
}

fn ensure_ts_plugin_built() -> (PathBuf, PathBuf) {
    let root = workspace_root();
    let cli = root.join("plugins").join("lark-cookie-write").join("dist").join("cli.js");
    if !cli.is_file() {
        let status = std::process::Command::new("pnpm")
            .args(["--filter", "@one-persona/lark-cookie-write", "build"])
            .current_dir(&root)
            .status()
            .expect("pnpm build lark-cookie-write");
        assert!(status.success(), "pnpm build lark-cookie-write failed");
    }
    assert!(cli.is_file(), "lark-cookie-write dist/cli.js missing: {}", cli.display());
    let manifest = root.join("plugins").join("lark-cookie-write").join("one-persona-plugin.json");
    (cli, manifest)
}

/// Write a copy of a shipped manifest with `runtime.command` overridden.
fn manifest_with_command(
    shipped: &Path,
    out_dir: &Path,
    command: Vec<String>,
) -> PathBuf {
    let mut manifest: Value = serde_json::from_str(&fs::read_to_string(shipped).unwrap()).unwrap();
    manifest["runtime"] = json!({ "kind": "stdio", "command": command });
    fs::create_dir_all(out_dir).unwrap();
    let out = out_dir.join("one-persona-plugin.json");
    fs::write(&out, serde_json::to_string_pretty(&manifest).unwrap()).unwrap();
    out
}

fn shipped_manifest(rel: &str) -> PathBuf {
    workspace_root().join(rel)
}

// ---------------------------------------------------------------------------
// Minimal local mock HTTP server for lark-cookie-write
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct HttpRequest {
    method: String,
    path: String,
    cookie: Option<String>,
    idempotency_key: Option<String>,
    body: Value,
}

struct MockHttp {
    addr: String,
    requests: Arc<Mutex<Vec<HttpRequest>>>,
    shutdown: tokio::sync::oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

async fn start_mock_http() -> MockHttp {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let requests_clone = requests.clone();
    let (shutdown, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut stream, _)) = accepted else { break };
                    let requests = requests_clone.clone();
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut tmp = [0u8; 4096];
                        // Read until headers complete.
                        let header_end;
                        loop {
                            let n = match stream.read(&mut tmp).await { Ok(0) | Err(_) => return, Ok(n) => n };
                            buf.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                                header_end = pos + 4;
                                break;
                            }
                        }
                        let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
                        let mut lines = head.split("\r\n");
                        let request_line = lines.next().unwrap_or("");
                        let mut parts = request_line.split_whitespace();
                        let method = parts.next().unwrap_or("").to_string();
                        let path = parts.next().unwrap_or("").to_string();
                        let mut content_length = 0usize;
                        let mut cookie = None;
                        let mut idem = None;
                        for line in lines {
                            let Some((k, v)) = line.split_once(':') else { continue };
                            let kl = k.trim().to_ascii_lowercase();
                            let val = v.trim().to_string();
                            if kl == "content-length" { content_length = val.parse().unwrap_or(0); }
                            if kl == "cookie" { cookie = Some(val.clone()); }
                            if kl == "idempotency-key" { idem = Some(val); }
                        }
                        while buf.len() < header_end + content_length {
                            let n = match stream.read(&mut tmp).await { Ok(0) | Err(_) => break, Ok(n) => n };
                            buf.extend_from_slice(&tmp[..n]);
                        }
                        let body_bytes = &buf[header_end..buf.len().min(header_end + content_length)];
                        let body: Value = serde_json::from_slice(body_bytes).unwrap_or(Value::Null);
                        let idem = idem.or_else(|| body.get("idempotency_key").and_then(|v| v.as_str()).map(str::to_string));
                        // A text of "slow-timeout" is not needed here; the gateway's
                        // write path needs a response.
                        let message_id = format!(
                            "srv-{}",
                            body.get("idempotency_key").and_then(|v| v.as_str()).unwrap_or("x")
                        );
                        requests.lock().unwrap().push(HttpRequest {
                            method: method.clone(),
                            path: path.clone(),
                            cookie,
                            idempotency_key: idem,
                            body: body.clone(),
                        });
                        let payload = json!({ "ok": true, "message_id": message_id }).to_string();
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            payload.len(),
                            payload
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    });
                }
            }
        }
    });
    MockHttp { addr: addr.to_string(), requests, shutdown, task }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

impl MockHttp {
    fn take_requests(&self) -> Vec<HttpRequest> {
        std::mem::take(&mut *self.requests.lock().unwrap())
    }
    fn len(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
    fn close(self) {
        let _ = self.shutdown.send(());
        self.task.abort();
    }
}

// ---------------------------------------------------------------------------
// Socket RPC helper
// ---------------------------------------------------------------------------

async fn rpc(sock: &Path, request: Value) -> Value {
    use tokio::io::AsyncWriteExt;
    let (reader_half, mut writer_half) = tokio::net::UnixStream::connect(sock).await.unwrap().into_split();
    let line = format!("{request}\n");
    writer_half.write_all(line.as_bytes()).await.unwrap();
    writer_half.flush().await.unwrap();
    let mut reader = tokio::io::BufReader::new(reader_half);
    let mut out = String::new();
    tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut out).await.unwrap();
    serde_json::from_str(&out).unwrap_or(Value::Null)
}

async fn wait_for_socket(sock: &Path) {
    for _ in 0..200 {
        if sock.exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("socket did not appear: {}", sock.display());
}

/// Poll `gateway.plugins.list` until all expected plugins are running, or
/// until timeout (returns the last response).
async fn wait_plugins_running(sock: &Path, expected: &[&str]) -> Value {
    let start = Instant::now();
    loop {
        let resp = rpc(sock, json!({"jsonrpc":"2.0","id":1,"method":"gateway.plugins.list","params":{}})).await;
        let items = resp["result"]["items"].as_array().cloned().unwrap_or_default();
        let all = expected.iter().all(|id| {
            items.iter().any(|it| it["manifest"]["id"] == *id && it["running"] == json!(true))
        }) && items.len() >= expected.len();
        if all || start.elapsed() > Duration::from_secs(20) {
            return resp;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// ---------------------------------------------------------------------------
// Config builder
// ---------------------------------------------------------------------------

struct ManifestPaths {
    lark_read: PathBuf,
    wechat_read: PathBuf,
    wechat_gui_write: PathBuf,
    lark_cookie_write: PathBuf,
    lark_cookie_cli: PathBuf,
}

fn make_manifests(root: &Path) -> ManifestPaths {
    let lark_bin = ensure_bin("im-shadow-lark-read", "im-shadow-lark-read");
    let wechat_bin = ensure_bin("im-shadow-wechat-read", "im-shadow-wechat-read");
    let gui_bin = ensure_bin("wechat-gui-write", "wechat-gui-write");
    let (cookie_cli, cookie_manifest_src) = ensure_ts_plugin_built();
    let base = root.join("manifests");
    let lark_read = manifest_with_command(
        &shipped_manifest("crates/im-shadow-lark-read/one-persona-plugin.json"),
        &base.join("lark-read"),
        vec![lark_bin.display().to_string()],
    );
    let wechat_read = manifest_with_command(
        &shipped_manifest("crates/im-shadow-wechat-read/one-persona-plugin.json"),
        &base.join("wechat-read"),
        vec![wechat_bin.display().to_string()],
    );
    let wechat_gui_write = manifest_with_command(
        &shipped_manifest("crates/wechat-gui-write/one-persona-plugin.json"),
        &base.join("wechat-gui-write"),
        vec![gui_bin.display().to_string()],
    );
    let lark_cookie_write = manifest_with_command(
        &cookie_manifest_src,
        &base.join("lark-cookie-write"),
        vec!["node".into(), cookie_cli.display().to_string()],
    );
    ManifestPaths { lark_read, wechat_read, wechat_gui_write, lark_cookie_write, lark_cookie_cli: cookie_cli }
}

fn build_config(
    root: &Path,
    mp: &ManifestPaths,
    lark: &LarkFixture,
    wechat: &WeChatFixture,
    wechat_policy: &str,
    cookie_path: &Path,
    gateway_base_url: &str,
) -> GatewayConfig {
    let cfg_value = json!({
        "sources": {
            "lark": {
                "read_driver": "im-shadow-lark-read",
                "write_driver": "lark-cookie-write",
                "write_enabled": true,
                "write_policy": { "default": "confirm", "whitelist_targets": [], "rate_limit_per_hour": 100 },
                "write_transport": "http",
                "read_plugin": {
                    "manifest": mp.lark_read.display().to_string(),
                    "config": {
                        "source_dir": lark.account_dir.display().to_string(),
                        "keys_path": lark.keys_path.display().to_string(),
                        "poll_interval_ms": 100,
                        "my_user_id": "u-me"
                    }
                },
                "write_plugin": {
                    "manifest": mp.lark_cookie_write.display().to_string(),
                    "config": {
                        "cookie_path": cookie_path.display().to_string(),
                        "gateway_base_url": gateway_base_url
                    }
                }
            },
            "wechat": {
                "read_driver": "im-shadow-wechat-read",
                "write_driver": "wechat-gui-write",
                "write_enabled": true,
                "write_policy": { "default": wechat_policy, "whitelist_targets": [], "rate_limit_per_hour": 100 },
                "read_plugin": {
                    "manifest": mp.wechat_read.display().to_string(),
                    "config": {
                        "source_dir": wechat.account_dir.display().to_string(),
                        "keys_path": wechat.keys_path.display().to_string(),
                        "poll_interval_ms": 100,
                        "my_user_id": "wxid_me"
                    }
                },
                "write_plugin": { "manifest": mp.wechat_gui_write.display().to_string(), "config": {} }
            }
        }
    });
    let _ = root;
    serde_json::from_value(cfg_value).expect("valid GatewayConfig")
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn heterogeneous_wechat_allow_whitelist_rejected_and_lark_e2e() {
    let root = temp_dir("het");
    let lark = build_lark_fixture(&root);
    let wechat = build_wechat_fixture(&root);
    let mp = make_manifests(&root);
    let _ = &mp.lark_cookie_cli;
    let cookie_path = root.join("web-cookies.json");
    fs::write(&cookie_path, r#"{"cookie":"sid=het-cookie; csrf=het-csrf"}"#).unwrap();
    let mock = start_mock_http().await;
    let gateway_base_url = format!("http://{}", mock.addr);

    // ---------------------------------------------------------------------
    // 1. wechat with allow_whitelist is rejected at startup (-32002).
    // ---------------------------------------------------------------------
    {
        let state_dir = root.join("state-reject");
        let store = open_state_dir(&state_dir).unwrap();
        let state = ContextdState::new(Arc::new(store), state_dir.clone(), PluginHost::new());
        let cfg = build_config(
            &root,
            &mp,
            &lark,
            &wechat,
            "allow_whitelist",
            &cookie_path,
            &gateway_base_url,
        );
        let err = apply_config(&state, &cfg).await.expect_err("wechat allow_whitelist must be rejected");
        assert_eq!(err.code, json_rpc_error_codes::PERMISSION_DENIED, "err: {err:?}");
        assert!(
            err.message.contains("gui") || err.message.contains("allow_whitelist") || err.message.contains("whitelist"),
            "rejection message should mention the GUI/allow_whitelist rule: {}",
            err.message
        );
        // Tear down any plugins started before the rejection.
        let instances = state.host.read().await.instances().to_vec();
        for inst in instances {
            let _ = inst.shutdown(Duration::from_millis(300)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // ---------------------------------------------------------------------
    // 2. Start the gateway with confirm for wechat and confirm for lark.
    // ---------------------------------------------------------------------
    let state_dir = root.join("state");
    let socket_path = root.join("cd.sock");
    let store = open_state_dir(&state_dir).unwrap();
    let state = ContextdState::new(Arc::new(store), state_dir.clone(), PluginHost::new());
    let cfg = build_config(&root, &mp, &lark, &wechat, "confirm", &cookie_path, &gateway_base_url);
    apply_config(&state, &cfg).await.expect("apply_config");
    let (tx, rx) = tokio::sync::watch::channel(false);
    let server_state = state.clone();
    let server_socket = socket_path.clone();
    let server = tokio::spawn(async move {
        let _ = run_server(server_socket, server_state, rx).await;
    });
    wait_for_socket(&socket_path).await;

    let expected_plugins = [
        "im-shadow-lark-read",
        "lark-cookie-write",
        "im-shadow-wechat-read",
        "wechat-gui-write",
    ];
    let plugins = wait_plugins_running(&socket_path, &expected_plugins).await;
    let items = plugins["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(items.len(), 4, "four plugins expected: {items:?}");
    for id in expected_plugins {
        let item = items
            .iter()
            .find(|it| it["manifest"]["id"] == *id)
            .unwrap_or_else(|| panic!("missing plugin {id}"));
        assert_eq!(item["running"], json!(true), "plugin {id} not running");
    }

    // ---------------------------------------------------------------------
    // 2a. wechat-gui-write reports health.status == "unimplemented".
    // ---------------------------------------------------------------------
    let gui_plugin = items
        .iter()
        .find(|it| it["manifest"]["id"] == "wechat-gui-write")
        .unwrap();
    assert_eq!(
        gui_plugin["health"]["status"],
        "unimplemented",
        "wechat-gui-write health: {}",
        gui_plugin["health"]
    );
    assert!(gui_plugin["health"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("reserved"));

    // ---------------------------------------------------------------------
    // 2b. wechat reads work: Conversation + Message + ext.wechat + event.emit.
    // ---------------------------------------------------------------------
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":10,"method":"read.conversations.list","params":{"source_id":"wechat"}}),
    )
    .await;
    let convs = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(convs.len(), 2, "wechat conversations: {resp}");
    let pinned = convs.iter().find(|c| c["native_id"] == "wxid_grp").unwrap();
    assert_eq!(pinned["source_id"], "wechat");
    assert_eq!(pinned["urn"], "op://wechat/conversation/wxid_grp");
    assert_eq!(pinned["kind"], "group");
    assert_eq!(pinned["capabilities"]["can_read"], true);
    assert_eq!(pinned["capabilities"]["can_write"], false);
    assert_eq!(pinned["capabilities"]["write_mode"], "none");
    assert_eq!(pinned["ext"]["wechat"]["session_type"], "group");
    // sort_timestamp DESC: wxid_grp (..05) before wxid_bob (..01).
    assert_eq!(convs[0]["native_id"], "wxid_grp");
    assert_eq!(convs[1]["native_id"], "wxid_bob");
    for filter in [json!({"source_id":"wechat","limit":1}), json!({"limit":1})] {
        let first = rpc(&socket_path, json!({"jsonrpc":"2.0","id":100,"method":"read.conversations.list","params":filter})).await;
        let mut second = filter;
        second["cursor"] = first["result"]["next_cursor"].clone();
        assert!(second["cursor"].is_string(), "{first}");
        let more = rpc(&socket_path, json!({"jsonrpc":"2.0","id":101,"method":"read.conversations.list","params":second})).await;
        assert!(more["result"]["items"].as_array().unwrap().iter().any(|c| c["native_id"] == "wxid_bob"));
        assert_eq!(more["result"]["has_more"], false);
    }
    let missing = rpc(&socket_path, json!({"jsonrpc":"2.0","id":102,"method":"read.conversations.list","params":{"source_id":"absent"}})).await;
    assert!(missing["error"].is_object(), "{missing}");

    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":11,"method":"read.messages.list","params":{"source_id":"wechat","conversation_id":"wxid_grp","limit":10}}),
    )
    .await;
    let msgs = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(msgs.len(), 3, "wechat messages: {resp}");
    let newest = &msgs[0];
    assert_eq!(newest["urn"], "op://wechat/message/srv-1003");
    assert_eq!(newest["source_id"], "wechat");
    assert_eq!(newest["conversation_urn"], "op://wechat/conversation/wxid_grp");
    assert_eq!(newest["content_type"], "text");
    assert_eq!(newest["text"], "hello group");
    assert_eq!(newest["ext"]["wechat"]["local_type"], 1);
    assert_eq!(newest["is_mine"], true, "Name2Id resolves to wxid_me");
    // audio message: sender resolved via Name2Id to wxid_bob → contact remark.
    let voice = msgs.iter().find(|m| m["content_type"] == "audio").unwrap();
    assert_eq!(voice["ext"]["wechat"]["local_type"], 34);
    assert_eq!(voice["sender"]["id"], "wxid_bob");
    assert_eq!(voice["sender"]["name"], "Bobby");
    // oldest message is last (newest-first ordering).
    assert_eq!(msgs[2]["native_id"], "srv-1001");

    // event.emit: the wechat read driver's poller emits message.created for
    // newly committed messages after its startup baseline. Append a message
    // to the plaintext WeChat message shard and re-encrypt the source.
    {
        // Reuse the WeChat fixture builder's plaintext dir.
        let plain_dir = root.join("wechat-plain");
        let plain = plain_dir.join("message_0.db");
        let table = format!("Msg_{}", md5_hex("wxid_grp"));
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            &format!("INSERT INTO {table} (local_id, server_id, local_type, sort_seq, create_time, real_sender_id, message_content) VALUES (10, 'srv-new-1', 1, 1000, 1735000200, 1, 'wechat event message')"),
            [],
        )
        .unwrap();
        drop(conn);
        let key = key_for(7);
        let account_msg = root.join("wechat-account/db_storage/message/message_0.db");
        write_encrypted(CipherProfile::WeChat4, &key, &plain, &account_msg);
    }
    // Poll pullEvents until the message.created event appears.
    let mut found_event = None;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        let resp = rpc(&socket_path, json!({"jsonrpc":"2.0","id":12,"method":"read.events.pull","params":{}})).await;
        let events = resp["result"].as_array().cloned().unwrap_or_default();
        // The result may be an object with items; handle both shapes.
        let events = if events.is_empty() {
            resp["result"]["items"].as_array().cloned().unwrap_or_default()
        } else {
            events
        };
        if let Some(ev) = events.iter().find(|e| {
            e["type"] == "message.created"
                && e["source_id"] == "wechat"
                && e["payload"]["native_id"] == "srv-new-1"
        }) {
            found_event = Some(ev.clone());
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let ev = found_event.expect("wechat message.created event not emitted within timeout");
    assert_eq!(ev["driver_id"], "im-shadow-wechat-read");
    assert_eq!(ev["payload"]["text"], "wechat event message");
    assert_eq!(ev["payload"]["ext"]["wechat"]["local_type"], 1);

    // ---------------------------------------------------------------------
    // 2c. actions.list shows wechat-gui-write send_message over gui transport.
    // ---------------------------------------------------------------------
    let resp = rpc(&socket_path, json!({"jsonrpc":"2.0","id":13,"method":"actions.list","params":{"source_id":"wechat"}})).await;
    let action_items = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(action_items.len(), 1, "actions.list wechat: {resp}");
    assert_eq!(action_items[0]["actions"][0]["name"], "send_message");
    assert_eq!(action_items[0]["actions"][0]["transport"], "gui");

    // ---------------------------------------------------------------------
    // 2d. actions.execute on wechat-gui-write returns -32006 unimplemented.
    // ---------------------------------------------------------------------
    {
        let host = state.host.read().await;
        let gui = host.get("wechat-gui-write").expect("wechat-gui-write running");
        let res = gui.call("actions.execute", json!({"name": "send_message", "args": {"conversation_urn": "op://wechat/conversation/wxid_grp", "text": "hi"}, "idempotency_key": "k-gui-1"})).await;
        match res {
            Err(contextd::plugin_host::PluginHostError::Rpc { code, message }) => {
                assert_eq!(code, -32006, "expected -32006 unimplemented, got {code}: {message}");
            }
            other => panic!("expected RPC error -32006 from wechat-gui-write actions.execute, got {other:?}"),
        }
    }
    // And through the gateway approval flow: request -> approve -> failed with driver error.
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":14,"method":"actions.request","params":{
            "source_id":"wechat","action":"send_message",
            "args":{"conversation_urn":"op://wechat/conversation/wxid_grp","text":"hi via gateway"},
            "idempotency_key":"wechat-gui-idem-1","requested_by":"tester"
        }}),
    )
    .await;
    assert_eq!(resp["result"]["outcome"], "approval_required", "wechat request: {resp}");
    let approval_id = resp["result"]["approval_id"].as_str().unwrap().to_string();
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":15,"method":"actions.approve","params":{"approval_id":approval_id,"actor":"tester"}}),
    )
    .await;
    assert_eq!(resp["result"]["outcome"], "failed", "wechat approve: {resp}");
    assert_eq!(resp["result"]["state"], "failed");
    assert!(resp["result"]["error"]["message"]
        .as_str()
        .unwrap_or("")
        .contains("not yet implemented"));

    // ---------------------------------------------------------------------
    // 3. lark: read from synthetic encrypted DBs, write via lark-cookie-write
    //    to the local mock HTTP server, verify receipt.
    // ---------------------------------------------------------------------
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":20,"method":"read.conversations.list","params":{"source_id":"lark"}}),
    )
    .await;
    let convs = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(convs.len(), 2, "lark conversations: {resp}");
    let pinned = convs.iter().find(|c| c["native_id"] == "ch-pin").unwrap();
    assert_eq!(pinned["source_id"], "lark");
    assert_eq!(pinned["urn"], "op://lark/conversation/ch-pin");
    assert_eq!(pinned["kind"], "group");
    assert_eq!(pinned["pinned"], true, "is_shortcut maps to pinned");
    assert_eq!(pinned["title"], "Pinned Group");
    assert_eq!(pinned["capabilities"]["can_write"], true);
    // ch-dm has an empty name → chatter display name from contact.db.
    let dm = convs.iter().find(|c| c["native_id"] == "ch-dm").unwrap();
    assert_eq!(dm["title"], "Bob", "empty name falls back to chatter display name");
    assert_eq!(dm["kind"], "dm");

    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":21,"method":"read.messages.list","params":{"source_id":"lark","conversation_id":"ch-pin","limit":10}}),
    )
    .await;
    let msgs = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert_eq!(msgs.len(), 2, "lark messages: {resp}");
    // Newest first: m-2 then m-1.
    let newest = &msgs[0];
    assert_eq!(newest["native_id"], "m-2");
    assert_eq!(newest["source_id"], "lark");
    assert_eq!(newest["content_type"], "rich_text");
    assert_eq!(newest["text"], "rich reply");
    assert_eq!(newest["ext"]["lark"]["msg_type"], "rich_text");
    assert_eq!(newest["ext"]["lark"]["root_id"], "m-1");
    assert_eq!(newest["reply_to_urn"], "op://lark/message/m-1");
    assert_eq!(newest["thread_urn"], "op://lark/thread/t-1");
    assert_eq!(msgs[1]["native_id"], "m-1");

    // lark write: request -> approval_required -> approve -> awaiting_receipt
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":22,"method":"actions.request","params":{
            "source_id":"lark","action":"send_message",
            "args":{"conversation_urn":"op://lark/conversation/ch-pin","text":"hello from heterogeneous lark test"},
            "idempotency_key":"lark-het-idem-1","requested_by":"tester"
        }}),
    )
    .await;
    assert_eq!(resp["result"]["outcome"], "approval_required", "lark request: {resp}");
    assert_eq!(resp["result"]["state"], "pending_approval");
    let approval_id = resp["result"]["approval_id"].as_str().unwrap().to_string();
    assert!(approval_id.starts_with("apr_"));

    // The write driver must not have been called yet.
    assert_eq!(mock.len(), 0);

    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":23,"method":"actions.approve","params":{"approval_id":approval_id,"actor":"tester"}}),
    )
    .await;
    assert_eq!(resp["result"]["outcome"], "accepted", "lark approve: {resp}");
    assert_eq!(resp["result"]["state"], "awaiting_receipt");

    // The TS lark-cookie-write plugin POSTed to the local mock HTTP server
    // with the cookie + idempotency key.
    let reqs = mock.take_requests();
    assert_eq!(reqs.len(), 1, "mock HTTP requests: {reqs:?}");
    let req = &reqs[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/messages");
    assert_eq!(req.cookie.as_deref(), Some("sid=het-cookie; csrf=het-csrf"));
    assert_eq!(req.idempotency_key.as_deref(), Some("lark-het-idem-1"));
    assert_eq!(req.body["conversation_id"], "ch-pin");
    assert_eq!(req.body["text"], "hello from heterogeneous lark test");
    assert_eq!(req.body["idempotency_key"], "lark-het-idem-1");

    // The read channel observes the new message: append it to the encrypted
    // lark messages.db and wait until the driver serves it.
    lark.append_observed_message("m-observed-1", "ch-pin", "u-me", "hello from heterogeneous lark test");
    let mut observed = false;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) {
        let resp = rpc(
            &socket_path,
            json!({"jsonrpc":"2.0","id":24,"method":"read.messages.get","params":{"source_id":"lark","conversation_id":"ch-pin","message_id":"m-observed-1"}}),
        )
        .await;
        if resp["result"]["message"]["text"] == "hello from heterogeneous lark test" {
            observed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    assert!(observed, "lark read driver did not observe the sent message");

    // verifyReceipt(true) -> verified.
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":25,"method":"actions.receipt.verify","params":{"approval_id":approval_id,"verified":true,"actor":"tester"}}),
    )
    .await;
    assert_eq!(resp["result"]["state"], "verified", "verifyReceipt: {resp}");
    let resp = rpc(
        &socket_path,
        json!({"jsonrpc":"2.0","id":26,"method":"actions.approvals.list","params":{"state":"verified"}}),
    )
    .await;
    let verified_items = resp["result"]["items"].as_array().cloned().unwrap_or_default();
    assert!(verified_items.iter().any(|a| a["id"] == approval_id), "approval not verified: {resp}");

    // ---------------------------------------------------------------------
    // Tear down.
    // ---------------------------------------------------------------------
    let _ = tx.send(true);
    let _ = server.await;
    {
        let host = state.host.read().await;
        for inst in host.instances() {
            let _ = inst.shutdown(Duration::from_millis(300)).await;
        }
    }
    mock.close();
    tokio::time::sleep(Duration::from_millis(150)).await;
    let _ = fs::remove_dir_all(&root);
}
