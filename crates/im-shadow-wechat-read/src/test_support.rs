//! Test-only helpers: build hermetic encrypted WeChat-4 account fixtures using
//! the `sqlcipher-wal` page cipher.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sqlcipher_wal::{build_frame, encrypt_page, parse_wal, CipherProfile, WalHeader, PAGE_SIZE, WAL_HEADER_SIZE};

use crate::driver::{msg_table_for, DriverConfig, WeChatDriver};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct FixtureAccount {
    pub account_dir: PathBuf,
    pub keys_path: PathBuf,
    pub workspace: PathBuf,
    pub key: [u8; 32],
    plain_dir: PathBuf,
    root: PathBuf,
}

fn temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("wxsfx-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let _ = nanos;
    dir
}

fn key_for(seed: u8) -> [u8; 32] {
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = seed.wrapping_add(i as u8);
    }
    k
}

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

fn write_encrypted(
    profile: CipherProfile,
    key: &[u8; 32],
    plain_db_path: &Path,
    plain_wal_path: &Path,
    out_db: &Path,
    out_wal: &Path,
) {
    let db_bytes = fs::read(plain_db_path).unwrap_or_default();
    let mut enc_db = Vec::with_capacity(db_bytes.len());
    for (i, page) in db_bytes.chunks(PAGE_SIZE).enumerate() {
        enc_db.extend_from_slice(&encrypt_page(profile, key, (i + 1) as u32, page).unwrap());
    }
    fs::create_dir_all(out_db.parent().unwrap()).unwrap();
    fs::write(out_db, &enc_db).unwrap();
    let wal_bytes = fs::read(plain_wal_path).unwrap_or_default();
    if wal_bytes.len() < WAL_HEADER_SIZE {
        let _ = fs::remove_file(out_wal);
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
    fs::write(out_wal, &enc_wal).unwrap();
}

pub fn fixture_account(tag: &str) -> FixtureAccount {
    let root = temp_root(tag);
    let account_dir = root.join("account");
    let plain_dir = root.join("plain");
    let workspace = root.join("work");
    fs::create_dir_all(account_dir.join("db_storage/session")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/contact")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/message")).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();

    let key = key_for(7);
    let hex_key = hex::encode(key);
    let keys_path = root.join("keys.json");

    // session.db
    let session_plain = plain_dir.join("session.db");
    build_plain_db(
        &session_plain,
        80,
        "CREATE TABLE SessionTable (
            username TEXT PRIMARY KEY,
            alias TEXT,
            nick_name TEXT,
            remark TEXT,
            last_timestamp INTEGER,
            is_muted INTEGER,
            unread_cnt INTEGER,
            is_pinned INTEGER,
            session_type TEXT,
            last_msg_preview TEXT
        );",
        "INSERT INTO SessionTable VALUES
            ('wxid_grp', 'grp_alias', 'Pinned Group Nick', NULL, 1735000005000, 0, 3, 1, 'group', 'hello group');
         INSERT INTO SessionTable VALUES
            ('wxid_bob', NULL, 'Bob', 'Bobby', 1735000001000, 1, 0, 0, 'dm', 'yo');",
    );
    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &session_plain,
        &plain_dir.join("session.db-wal"),
        &account_dir.join("db_storage/session/session.db"),
        &account_dir.join("db_storage/session/session.db-wal"),
    );

    // contact.db
    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        80,
        "CREATE TABLE contact (
            username TEXT PRIMARY KEY,
            alias TEXT,
            nick_name TEXT,
            remark TEXT,
            is_bot INTEGER
        );",
        "INSERT INTO contact VALUES
            ('wxid_alice', 'alice_a', 'Alice', NULL, 0);
         INSERT INTO contact VALUES
            ('wxid_bob', 'bob_b', 'Bob', 'Bobby', 0);
         INSERT INTO contact VALUES
            ('wxid_bot', NULL, 'Helper', NULL, 1);",
    );
    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &contact_plain,
        &plain_dir.join("contact.db-wal"),
        &account_dir.join("db_storage/contact/contact.db"),
        &account_dir.join("db_storage/contact/contact.db-wal"),
    );

    // message_0.db with Msg_<md5(wxid_grp)> and Msg_<md5(wxid_bob)>
    let msg_plain = plain_dir.join("message_0.db");
    let grp_table = msg_table_for("wxid_grp");
    let bob_table = msg_table_for("wxid_bob");
    let schema = format!(
        "CREATE TABLE {grp_table} (
            local_id INTEGER PRIMARY KEY,
            server_id TEXT,
            talker_id TEXT,
            sender_id TEXT,
            sender_name TEXT,
            create_time INTEGER,
            local_type INTEGER,
            content TEXT,
            status TEXT,
            refer_msg_id TEXT,
            voice_ms INTEGER,
            ext_json TEXT
        );
        CREATE TABLE {bob_table} (
            local_id INTEGER PRIMARY KEY,
            server_id TEXT,
            talker_id TEXT,
            sender_id TEXT,
            sender_name TEXT,
            create_time INTEGER,
            local_type INTEGER,
            content TEXT,
            status TEXT,
            refer_msg_id TEXT,
            voice_ms INTEGER,
            ext_json TEXT
        );"
    );
    let seed = format!(
        "INSERT INTO {grp_table} VALUES
            (1, 'srv-1001', 'wxid_grp', 'wxid_alice', 'Alice', 1735000001000, 1, 'hello', 'normal', NULL, NULL, NULL);
         INSERT INTO {grp_table} VALUES
            (2, 'srv-1002', 'wxid_grp', 'wxid_bob', NULL, 1735000002000, 34, '[voice]', 'normal', 'srv-1001', 3200, NULL);
         INSERT INTO {grp_table} VALUES
            (3, 'srv-1003', 'wxid_grp', 'wxid_me', NULL, 1735000003000, 1, 'hello group', 'normal', NULL, NULL, NULL);
         INSERT INTO {bob_table} VALUES
            (1, 'srv-2001', 'wxid_bob', 'wxid_bob', 'Bob', 1735000004000, 1, 'yo', 'normal', NULL, NULL, NULL);"
    );
    build_plain_db(&msg_plain, 80, &schema, &seed);
    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &msg_plain,
        &plain_dir.join("message_0.db-wal"),
        &account_dir.join("db_storage/message/message_0.db"),
        &account_dir.join("db_storage/message/message_0.db-wal"),
    );

    fs::write(
        &keys_path,
        format!(
            "{{\"session.db\":\"{hex_key}\",\"contact.db\":\"{hex_key}\",\"message_0.db\":\"{hex_key}\"}}"
        ),
    )
    .unwrap();

    FixtureAccount {
        account_dir,
        keys_path,
        workspace,
        key,
        plain_dir,
        root,
    }
}

impl FixtureAccount {
    #[allow(dead_code)]
    pub fn config(&self) -> DriverConfig {
        DriverConfig {
            source_dir: Some(self.account_dir.display().to_string()),
            keys_path: Some(self.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("wxid_me".into()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn append_message(
        &self,
        _driver: &WeChatDriver,
        server_id: &str,
        talker: &str,
        sender_id: &str,
        create_time_ms: u64,
        local_type: i64,
        content: &str,
    ) {
        let plain = self.plain_dir.join("message_0.db");
        let table = msg_table_for(talker);
        let conn = Connection::open(&plain).unwrap();
        let next_id: i64 = conn
            .query_row(&format!("SELECT COALESCE(MAX(local_id), 0) + 1 FROM {table}"), [], |r| r.get(0))
            .unwrap();
        conn.execute(
            &format!(
                "INSERT INTO {table} (local_id, server_id, talker_id, sender_id, sender_name, create_time, local_type, content, status)
                 VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, 'normal')"
            ),
            rusqlite::params![next_id, server_id, talker, sender_id, create_time_ms as i64, local_type, content],
        )
        .unwrap();
        drop(conn);
        write_encrypted(
            CipherProfile::WeChat4,
            &self.key,
            &plain,
            &self.plain_dir.join("message_0.db-wal"),
            &self.account_dir.join("db_storage/message/message_0.db"),
            &self.account_dir.join("db_storage/message/message_0.db-wal"),
        );
    }
}

impl Drop for FixtureAccount {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
