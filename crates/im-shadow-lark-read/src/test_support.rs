//! Test-only helpers: build hermetic encrypted lark account fixtures using the
//! `sqlcipher-wal` page cipher so driver tests never need real user databases.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sqlcipher_wal::{build_frame, encrypt_page, parse_wal, CipherProfile, WalHeader, PAGE_SIZE, WAL_HEADER_SIZE};

use crate::driver::{DriverConfig, LarkDriver};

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
    let dir = std::env::temp_dir().join(format!("larkfx-{tag}-{}-{n}", std::process::id()));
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

/// Build a plaintext SQLite db with reserve-aware page layout (so the
/// SQLCipher reserve area never holds cell data), returning its raw bytes.
fn build_plain_db(path: &Path, reserve: u8, schema: &str, seed_sql: &str) -> Vec<u8> {
    let _ = fs::remove_file(path);
    let wal = path.with_extension("db-wal");
    let shm = path.with_extension("db-shm");
    let _ = fs::remove_file(&wal);
    let _ = fs::remove_file(&shm);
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

/// Encrypt a plaintext db image + plaintext WAL into SQLCipher files.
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
    fs::create_dir_all(&account_dir).unwrap();
    fs::create_dir_all(&plain_dir).unwrap();

    let key = key_for(3);
    let keys_path = root.join("keys.json");
    let hex_key = hex::encode(key);

    // im.db: real `chats` schema (id, type_, name, last_message_id,
    // last_message_position, update_time, chatter_id, description, owner_id,
    // chatter_count, user_count, is_archived, is_deleted, is_shortcut,
    // create_time, tenant_id).
    let im_plain = plain_dir.join("im.db");
    build_plain_db(
        &im_plain,
        16,
        "CREATE TABLE chats (
            id TEXT PRIMARY KEY,
            type_ INTEGER,
            name TEXT,
            last_message_id TEXT,
            last_message_position INTEGER,
            last_visible_message_id TEXT,
            update_time INTEGER,
            chatter_id TEXT,
            description TEXT,
            owner_id TEXT,
            chatter_count INTEGER,
            user_count INTEGER,
            is_archived INTEGER DEFAULT 0,
            is_deleted INTEGER DEFAULT 0,
            is_shortcut INTEGER DEFAULT 0,
            create_time INTEGER,
            tenant_id TEXT
        );
        CREATE TABLE feed_channel (id TEXT PRIMARY KEY, new_message_count INTEGER,
                                   is_mute INTEGER, is_remind INTEGER);",
        "INSERT INTO feed_channel VALUES ('c-pin', 7, 0, 0);
         INSERT INTO chats (id, type_, name, update_time, chatter_id, description, is_shortcut, is_deleted, create_time)
            VALUES ('c-pin', 2, 'Pinned Group', 1735000005, 'u-bob', 'latest preview', 1, 0, 1734000000);
         INSERT INTO chats (id, type_, name, update_time, chatter_id, description, is_shortcut, is_deleted, create_time)
            VALUES ('c-dm', 1, '', 1735000001, 'u-bob', 'hi bob', 0, 0, 1734000000);
         INSERT INTO chats (id, type_, name, update_time, chatter_id, is_deleted)
            VALUES ('c-deleted', 1, 'Deleted Chat', 1735000009, 'u-bob', 1);",
    );
    write_encrypted(
        CipherProfile::Lark,
        &key,
        &im_plain,
        &plain_dir.join("im.db-wal"),
        &account_dir.join("im.db"),
        &account_dir.join("im.db-wal"),
    );

    // messages.db: real `messages` schema (id, chat_id, from_id, type_,
    // content, create_time, update_time, is_edited, is_deleted, parent_id,
    // root_id, thread_id). `type_`: 4 text, 14 rich_text, 5 image, 16 system.
    // c-pin gets 5 messages (m-1..m-5, ascending create_time) for pagination
    // tests; c-dm one.
    let msg_plain = plain_dir.join("messages.db");
    build_plain_db(
        &msg_plain,
        16,
        "CREATE TABLE messages (
            id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            from_id TEXT,
            type_ INTEGER,
            content BLOB,
            create_time INTEGER,
            update_time INTEGER,
            is_edited INTEGER DEFAULT 0,
            is_deleted INTEGER DEFAULT 0,
            parent_id TEXT,
            root_id TEXT,
            thread_id TEXT
        );",
        "INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-1', 'c-pin', 'u-alice', 4, 'first message', 1735000001, 1735000001, 0, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-2', 'c-pin', 'u-bob', 14, 'rich reply', 1735000002, 1735000002, 0, 0, 'm-1', 'm-1', 't-1');
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-3', 'c-pin', 'u-alice', 4, 'third message', 1735000003, 1735000003, 1, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-4', 'c-pin', 'u-bob', 4, 'fourth message', 1735000004, 1735000004, 0, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-5', 'c-pin', 'u-bob', 4, 'fifth newest', 1735000005, 1735000005, 0, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-6', 'c-dm', 'u-bob', 4, 'hi bob', 1735000006, 1735000006, 0, 0, NULL, NULL, NULL);
         INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted, parent_id, root_id, thread_id)
            VALUES ('m-deleted', 'c-pin', 'u-bob', 4, 'deleted message', 1735000009, 1735000009, 0, 1, NULL, NULL, NULL);",
    );
    write_encrypted(
        CipherProfile::Lark,
        &key,
        &msg_plain,
        &plain_dir.join("messages.db-wal"),
        &account_dir.join("messages.db"),
        &account_dir.join("messages.db-wal"),
    );

    // contact.db: real `chatters` schema (id, name, en_us_name, alias, email,
    // type_, tenant_id, avatar_key, update_time); type_ == 2 means bot.
    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        16,
        "CREATE TABLE chatters (
            id TEXT PRIMARY KEY,
            name TEXT,
            en_us_name TEXT,
            alias TEXT,
            email TEXT,
            type_ INTEGER DEFAULT 1,
            tenant_id TEXT,
            avatar_key TEXT,
            update_time INTEGER
        );",
        "INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-alice', 'Alice', 'Alice EN', 'ali', 1, 'av-alice', 1735000000);
         INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-bob', 'Bob', NULL, NULL, 1, 'av-bob', 1735000000);
         INSERT INTO chatters (id, name, en_us_name, alias, type_, avatar_key, update_time)
            VALUES ('u-bot', 'Helper Bot', NULL, NULL, 2, NULL, 1735000000);",
    );
    write_encrypted(
        CipherProfile::Lark,
        &key,
        &contact_plain,
        &plain_dir.join("contact.db-wal"),
        &account_dir.join("contact.db"),
        &account_dir.join("contact.db-wal"),
    );

    fs::write(
        &keys_path,
        format!(
            "{{\"messages.db\":\"{hex_key}\",\"im.db\":\"{hex_key}\",\"contact.db\":\"{hex_key}\"}}"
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
            my_user_id: Some("u-me".into()),
            ..Default::default()
        }
    }

    /// Append a new message to the plaintext `messages.db` and re-encrypt the
    /// source files, so a running driver's next poll sees it.
    #[allow(clippy::too_many_arguments)]
    pub fn append_message(
        &self,
        _driver: &LarkDriver,
        msg_id: &str,
        chat_id: &str,
        sender_id: &str,
        sender_name: &str,
        ts_ms: u64,
        msg_type: &str,
        text: &str,
        status: &str,
    ) {
        let type_code: i64 = match msg_type {
            "text" => 4,
            "image" => 5,
            "audio" => 6,
            "file" => 7,
            "rich_text" => 14,
            "system" => 16,
            "card" => 20,
            _ => 99,
        };
        let is_edited = if status == "edited" { 1 } else { 0 };
        let plain = self.plain_dir.join("messages.db");
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            "INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, 0)",
            rusqlite::params![msg_id, chat_id, sender_id, type_code, text, ts_ms as i64, is_edited],
        )
        .unwrap();
        let _ = sender_name;
        drop(conn);
        // Re-encrypt plain db + WAL into the account dir.
        write_encrypted(
            CipherProfile::Lark,
            &self.key,
            &plain,
            &self.plain_dir.join("messages.db-wal"),
            &self.account_dir.join("messages.db"),
            &self.account_dir.join("messages.db-wal"),
        );
    }

    /// Update a chat's `last_message_id` / `last_visible_message_id` pointer in
    /// the plaintext `im.db` and re-encrypt its source files (`None` leaves the
    /// column NULL).
    #[allow(dead_code)]
    pub fn set_chat_last_message_id(
        &self,
        chat_id: &str,
        last_message_id: Option<&str>,
        last_visible_message_id: Option<&str>,
    ) {
        let plain = self.plain_dir.join("im.db");
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            "UPDATE chats SET last_message_id = ?1, last_visible_message_id = ?2 WHERE id = ?3",
            rusqlite::params![last_message_id, last_visible_message_id, chat_id],
        )
        .unwrap();
        drop(conn);
        write_encrypted(
            CipherProfile::Lark,
            &self.key,
            &plain,
            &self.plain_dir.join("im.db-wal"),
            &self.account_dir.join("im.db"),
            &self.account_dir.join("im.db-wal"),
        );
    }

    /// Append a message whose `content` is a protobuf wire BLOB and re-encrypt.
    #[allow(dead_code)]
    pub fn append_blob_message(&self, msg_id: &str, chat_id: &str, from_id: &str, type_: i64, blob: &[u8], create_time_ms: u64) {
        let plain = self.plain_dir.join("messages.db");
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            "INSERT INTO messages (id, chat_id, from_id, type_, content, create_time, update_time, is_edited, is_deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 0, 0)",
            rusqlite::params![msg_id, chat_id, from_id, type_, blob, create_time_ms as i64],
        )
        .unwrap();
        drop(conn);
        write_encrypted(
            CipherProfile::Lark,
            &self.key,
            &plain,
            &self.plain_dir.join("messages.db-wal"),
            &self.account_dir.join("messages.db"),
            &self.account_dir.join("messages.db-wal"),
        );
    }
}

impl Drop for FixtureAccount {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
