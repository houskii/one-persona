//! Test-only helpers: build hermetic encrypted WeChat-4 account fixtures using
//! the `sqlcipher-wal` page cipher with the REAL WeChat 4 SQLite schemas.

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

pub fn test_key(seed: u8) -> [u8; 32] {
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = seed.wrapping_add(i as u8);
    }
    k
}

fn key_for(seed: u8) -> [u8; 32] {
    test_key(seed)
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

/// Build a fixture account encrypted with `key`.
pub fn fixture_account_with_key(tag: &str, key: [u8; 32]) -> FixtureAccount {
    let root = temp_root(tag);
    let account_dir = root.join("account");
    let plain_dir = root.join("plain");
    let workspace = root.join("work");
    fs::create_dir_all(account_dir.join("db_storage/session")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/contact")).unwrap();
    fs::create_dir_all(account_dir.join("db_storage/message")).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();

    let hex_key = hex::encode(key);
    let keys_path = root.join("keys.json");

    // session.db: real `SessionTable` schema (username, type, unread_count,
    // summary, last_timestamp, sort_timestamp, last_msg_sender,
    // last_sender_display_name).
    let session_plain = plain_dir.join("session.db");
    build_plain_db(
        &session_plain,
        80,
        "CREATE TABLE SessionTable (
            username TEXT PRIMARY KEY,
            type INTEGER DEFAULT 0,
            unread_count INTEGER DEFAULT 0,
            summary TEXT,
            last_timestamp INTEGER,
            sort_timestamp INTEGER,
            last_msg_sender TEXT,
            last_sender_display_name TEXT
        );",
        "INSERT INTO SessionTable (username, type, unread_count, summary, last_timestamp, sort_timestamp, last_msg_sender, last_sender_display_name)
            VALUES ('wxid_grp', 2, 3, 'hello group', 1735000005, 1735000005, 'wxid_me', 'Me');
         INSERT INTO SessionTable (username, type, unread_count, summary, last_timestamp, sort_timestamp, last_msg_sender, last_sender_display_name)
            VALUES ('wxid_bob', 0, 0, 'yo', 1735000001, 1735000001, 'wxid_bob', 'Bob');
         INSERT INTO SessionTable (username, type, unread_count, summary, last_timestamp, sort_timestamp, last_msg_sender, last_sender_display_name)
            VALUES ('123@chatroom', 0, 0, 'hi room', 1735000002, 1735000002, 'wxid_alice', 'Alice');",
    );
    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &session_plain,
        &plain_dir.join("session.db-wal"),
        &account_dir.join("db_storage/session/session.db"),
        &account_dir.join("db_storage/session/session.db-wal"),
    );

    // contact.db: real `contact` schema (username, alias, nick_name, remark,
    // description) — NO is_bot column.
    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        80,
        "CREATE TABLE contact (
            username TEXT PRIMARY KEY,
            alias TEXT,
            nick_name TEXT,
            remark TEXT,
            description TEXT
        );",
        "INSERT INTO contact VALUES
            ('wxid_alice', 'alice_a', 'Alice', NULL, NULL);
         INSERT INTO contact VALUES
            ('wxid_bob', 'bob_b', 'Bob', 'Bobby', NULL);
         INSERT INTO contact VALUES
            ('wxid_me', NULL, 'Me', NULL, NULL);
         INSERT INTO contact VALUES
            ('123@chatroom', NULL, 'Room Nick', 'Room Remark', NULL);",
    );
    write_encrypted(
        CipherProfile::WeChat4,
        &key,
        &contact_plain,
        &plain_dir.join("contact.db-wal"),
        &account_dir.join("db_storage/contact/contact.db"),
        &account_dir.join("db_storage/contact/contact.db-wal"),
    );

    // message_0.db: real `Msg_<md5(username)>` schema (local_id, server_id,
    // local_type, sort_seq, create_time, real_sender_id, message_content) +
    // `Name2Id` (rowid -> user_name).
    let msg_plain = plain_dir.join("message_0.db");
    let grp_table = msg_table_for("wxid_grp");
    let bob_table = msg_table_for("wxid_bob");
    let room_table = msg_table_for("123@chatroom");
    let table_schema = |t: &str| {
        format!(
            "CREATE TABLE {t} (
                local_id INTEGER PRIMARY KEY,
                server_id TEXT,
                local_type INTEGER,
                sort_seq INTEGER,
                create_time INTEGER,
                real_sender_id INTEGER,
                message_content TEXT
            );"
        )
    };
    let schema = format!(
        "{} {} {}
        CREATE TABLE Name2Id (user_name TEXT);",
        table_schema(&grp_table),
        table_schema(&bob_table),
        table_schema(&room_table),
    );
    let seed = format!(
        "INSERT INTO Name2Id (rowid, user_name) VALUES (1, 'wxid_alice'), (2, 'wxid_bob'), (3, 'wxid_me');
         INSERT INTO {grp_table} VALUES
            (1, 'srv-1001', 1, 100, 1735000001, 1, 'hello');
         INSERT INTO {grp_table} VALUES
            (2, 'srv-1002', 34, 200, 1735000002, 2, '[voice]');
         INSERT INTO {grp_table} VALUES
            (3, 'srv-1003', 1, 300, 1735000003, 3, 'hello group');
         INSERT INTO {grp_table} VALUES
            (4, 'srv-1004', 1, 400, 1735000004, 2, 'fourth message');
         INSERT INTO {grp_table} VALUES
            (5, 'srv-1005', 1, 500, 1735000005, 2, 'fifth newest');
         INSERT INTO {bob_table} VALUES
            (1, 'srv-2001', 1, 100, 1735000004, 2, 'yo');
         INSERT INTO {room_table} VALUES
            (1, 'srv-3001', 1, 100, 1735000002, 1, 'hi room');",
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
            "{{\"db_storage/session/session.db\":{{\"key_hex\":\"{hex_key}\"}},\"db_storage/contact/contact.db\":{{\"key_hex\":\"{hex_key}\"}},\"db_storage/message/message_0.db\":{{\"key_hex\":\"{hex_key}\"}}}}"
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

pub fn fixture_account(tag: &str) -> FixtureAccount {
    fixture_account_with_key(tag, key_for(7))
}

impl FixtureAccount {
    pub fn config(&self) -> DriverConfig {
        DriverConfig {
            source_dir: Some(self.account_dir.display().to_string()),
            keys_path: Some(self.keys_path.display().to_string()),
            poll_interval_ms: Some(50),
            my_user_id: Some("wxid_me".into()),
        }
    }

    /// Append a message to the plaintext shard and re-encrypt, so a running
    /// driver's next poll sees it.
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
        // Resolve (or insert) the sender's Name2Id rowid.
        let sender_rowid: i64 = conn
            .query_row(
                "SELECT rowid FROM Name2Id WHERE user_name = ?1",
                [sender_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| {
                conn.execute("INSERT INTO Name2Id (user_name) VALUES (?1)", [sender_id]).unwrap();
                conn.last_insert_rowid()
            });
        let next_id: i64 = conn
            .query_row(&format!("SELECT COALESCE(MAX(local_id), 0) + 1 FROM {table}"), [], |r| r.get(0))
            .unwrap();
        let next_sort: i64 = conn
            .query_row(&format!("SELECT COALESCE(MAX(sort_seq), 0) + 100 FROM {table}"), [], |r| r.get(0))
            .unwrap();
        conn.execute(
            &format!(
                "INSERT INTO {table} (local_id, server_id, local_type, sort_seq, create_time, real_sender_id, message_content)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"
            ),
            rusqlite::params![next_id, server_id, local_type, next_sort, create_time_ms as i64, sender_rowid, content],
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

    /// Insert a row with explicit `(local_id, server_id_int, sort_seq)` and re-encrypt.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_raw_row(
        &self,
        talker: &str,
        local_id: i64,
        server_id: i64,
        sort_seq: i64,
        create_time_s: i64,
        sender_rowid: i64,
        content: &str,
    ) {
        let plain = self.plain_dir.join("message_0.db");
        let table = msg_table_for(talker);
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            &format!(
                "INSERT INTO {table} (local_id, server_id, local_type, sort_seq, create_time, real_sender_id, message_content)
                 VALUES (?1, ?2, 1, ?3, ?4, ?5, ?6)"
            ),
            rusqlite::params![local_id, server_id, sort_seq, create_time_s, sender_rowid, content],
        )
        .unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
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
