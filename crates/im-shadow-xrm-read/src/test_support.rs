//! Test-only helpers: build hermetic encrypted xrm account fixtures using the
//! `sqlcipher-wal` page cipher so driver tests never need real user databases.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sqlcipher_wal::{build_frame, encrypt_page, parse_wal, CipherProfile, WalHeader, PAGE_SIZE, WAL_HEADER_SIZE};

use crate::driver::{DriverConfig, XrmDriver};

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
    let dir = std::env::temp_dir().join(format!("xrmfx-{tag}-{}-{n}", std::process::id()));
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

    // im.db: chats
    let im_plain = plain_dir.join("im.db");
    let im_bytes = build_plain_db(
        &im_plain,
        16,
        "CREATE TABLE chats (
            chat_id TEXT PRIMARY KEY,
            chat_name TEXT,
            chat_type TEXT,
            last_msg_time_ms INTEGER,
            unread_count INTEGER,
            muted INTEGER,
            pinned INTEGER,
            last_msg_preview TEXT,
            avatar_key TEXT,
            is_external INTEGER,
            thread_mode TEXT
        );",
        "INSERT INTO chats VALUES
            ('c-pin', 'Pinned Group', 'group', 1735000005000, 2, 0, 1, 'latest preview', 'av-key', 1, 'threaded');
         INSERT INTO chats VALUES
            ('c-dm', 'Bob', 'dm', 1735000001000, 0, 1, 0, 'hi bob', 'av-bob', 0, NULL);",
    );
    write_encrypted(
        CipherProfile::Xrm,
        &key,
        &im_plain,
        &plain_dir.join("im.db-wal"),
        &account_dir.join("im.db"),
        &account_dir.join("im.db-wal"),
    );
    let _ = im_bytes;

    // messages.db: messages
    let msg_plain = plain_dir.join("messages.db");
    build_plain_db(
        &msg_plain,
        16,
        "CREATE TABLE messages (
            msg_id TEXT PRIMARY KEY,
            chat_id TEXT NOT NULL,
            sender_id TEXT,
            sender_name TEXT,
            is_mine INTEGER,
            ts_ms INTEGER,
            msg_type TEXT,
            text TEXT,
            reply_to_msg_id TEXT,
            thread_id TEXT,
            status TEXT,
            reactions_json TEXT,
            rich_blocks_json TEXT,
            card_json TEXT,
            raw_json TEXT
        );",
        "INSERT INTO messages VALUES
            ('m-1', 'c-pin', 'u-alice', 'Alice', 0, 1735000001000, 'text', 'first message', NULL, NULL, 'normal', NULL, NULL, NULL, NULL);
         INSERT INTO messages VALUES
            ('m-2', 'c-pin', 'u-bob', 'Bob', 0, 1735000002000, 'rich_text', 'rich reply', 'm-1', 't-1', 'normal', '[{\"emoji\":\"like\",\"count\":2}]', '[{\"type\":\"text\",\"text\":\"rich reply\"}]', NULL, NULL);
         INSERT INTO messages VALUES
            ('m-3', 'c-dm', 'u-bob', 'Bob', 0, 1735000003000, 'text', 'hi bob', NULL, NULL, 'normal', NULL, NULL, NULL, NULL);",
    );
    write_encrypted(
        CipherProfile::Xrm,
        &key,
        &msg_plain,
        &plain_dir.join("messages.db-wal"),
        &account_dir.join("messages.db"),
        &account_dir.join("messages.db-wal"),
    );

    // contact.db: chatters
    let contact_plain = plain_dir.join("contact.db");
    build_plain_db(
        &contact_plain,
        16,
        "CREATE TABLE chatters (
            user_id TEXT PRIMARY KEY,
            name TEXT,
            alias TEXT,
            avatar_key TEXT,
            is_bot INTEGER
        );",
        "INSERT INTO chatters VALUES
            ('u-alice', 'Alice', 'ali', 'av-alice', 0);
         INSERT INTO chatters VALUES
            ('u-bob', 'Bob', NULL, 'av-bob', 0);
         INSERT INTO chatters VALUES
            ('u-bot', 'Helper Bot', NULL, NULL, 1);",
    );
    write_encrypted(
        CipherProfile::Xrm,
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
        }
    }

    /// Append a new message to the plaintext `messages.db` and re-encrypt the
    /// source files, so a running driver's next poll sees it.
    #[allow(clippy::too_many_arguments)]
    pub fn append_message(
        &self,
        _driver: &XrmDriver,
        msg_id: &str,
        chat_id: &str,
        sender_id: &str,
        sender_name: &str,
        ts_ms: u64,
        msg_type: &str,
        text: &str,
        status: &str,
    ) {
        let plain = self.plain_dir.join("messages.db");
        let conn = Connection::open(&plain).unwrap();
        conn.execute(
            "INSERT INTO messages (msg_id, chat_id, sender_id, sender_name, is_mine, ts_ms, msg_type, text, status)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8)",
            rusqlite::params![msg_id, chat_id, sender_id, sender_name, ts_ms as i64, msg_type, text, status],
        )
        .unwrap();
        drop(conn);
        // Re-encrypt plain db + WAL into the account dir.
        write_encrypted(
            CipherProfile::Xrm,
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
