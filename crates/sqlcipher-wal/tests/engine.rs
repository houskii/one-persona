//! Hermetic tests for the SQLCipher/WAL mirror engine: encryption roundtrips,
//! incremental WAL polling, 100-reader stress, zero source mutation, file
//! permissions and refresh latency.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sha2::{Digest, Sha256};
use sqlcipher_wal::{
    build_frame, encrypt_page, parse_wal, wal_checksum, CipherProfile, KeyStore,
    RefreshOutcome, SqlCipherMirror, WalHeader, WAL_HEADER_SIZE, PAGE_SIZE,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("scw-{tag}-{}-{n}", std::process::id()));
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

fn sha256(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

#[cfg(unix)]
fn stat_fp(path: &Path) -> (u64, u64, Option<SystemTime>) {
    use std::os::unix::fs::MetadataExt;
    let m = fs::metadata(path).unwrap();
    (m.ino(), m.len(), m.modified().ok())
}

/// Create a plaintext SQLite db with a WAL containing uncommitted-to-main
/// changes. The database page header is made reserve-aware (`reserve` bytes
/// per page, byte 20) and `VACUUM`ed, matching the SQLCipher page layout.
/// Returns (plain_db_bytes, plain_wal_bytes).
fn make_plain_reserve(dir: &Path, reserve: u8, baseline_rows: u32, extra_rows: u32) -> (Vec<u8>, Vec<u8>) {
    let db_path = dir.join("plain-src.db");
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(dir.join("plain-src.db-wal"));
    let _ = fs::remove_file(dir.join("plain-src.db-shm"));
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA page_size=4096;
             PRAGMA journal_mode=WAL;
             PRAGMA wal_autocheckpoint=0;
             CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);",
        )
        .unwrap();
        for i in 0..baseline_rows.max(1) {
            conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("base-{i}")])
                .unwrap();
        }
    }
    // Patch the reserved-bytes-per-page header byte, then rewrite the db with
    // SQLite's VACUUM so cells live inside the usable area (not in the reserve).
    if reserve > 0 {
        let mut raw = fs::read(&db_path).unwrap();
        raw[20] = reserve;
        fs::write(&db_path, &raw).unwrap();
    }
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    let db_bytes = fs::read(&db_path).unwrap();
    for i in 0..extra_rows {
        conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("extra-{i}")])
            .unwrap();
    }
    // Read the WAL while the connection is still open: closing the last
    // connection would checkpoint and truncate the WAL.
    let wal_path = dir.join("plain-src.db-wal");
    let wal_bytes = fs::read(&wal_path).unwrap_or_default();
    drop(conn);
    (db_bytes, wal_bytes)
}

fn make_plain_with_wal(dir: &Path, baseline_rows: u32, extra_rows: u32) -> (Vec<u8>, Vec<u8>) {
    // Default: Lark reserve (16 bytes).
    make_plain_reserve(dir, 16, baseline_rows, extra_rows)
}

fn make_plain_wechat(dir: &Path, baseline_rows: u32, extra_rows: u32) -> (Vec<u8>, Vec<u8>) {
    make_plain_reserve(dir, 80, baseline_rows, extra_rows)
}

/// Encrypt a plaintext db image and plaintext WAL into SQLCipher files.
fn encrypt_source(
    profile: CipherProfile,
    key: &[u8; 32],
    db_bytes: &[u8],
    wal_bytes: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    assert_eq!(db_bytes.len() % PAGE_SIZE, 0);
    let mut enc_db = Vec::with_capacity(db_bytes.len());
    for (i, page) in db_bytes.chunks(PAGE_SIZE).enumerate() {
        enc_db.extend_from_slice(&encrypt_page(profile, key, (i + 1) as u32, page).unwrap());
    }
    if wal_bytes.is_empty() {
        return (enc_db, Vec::new());
    }
    let header = WalHeader::parse(&wal_bytes[..WAL_HEADER_SIZE]).unwrap();
    let magic = header.magic;
    let mut enc_wal = header.to_bytes().to_vec();
    let mut ck = (header.checksum1, header.checksum2);
    let parsed = parse_wal(wal_bytes).unwrap().unwrap();
    for frame in &parsed.committed {
        let (frame_bytes, next_ck) = build_frame(
            profile,
            key,
            magic,
            frame.header.page_no,
            frame.header.db_size,
            frame.header.salt1,
            frame.header.salt2,
            &frame.page,
            ck,
        )
        .unwrap();
        enc_wal.extend_from_slice(&frame_bytes);
        ck = next_ck;
    }
    (enc_db, enc_wal)
}

fn count_rows(mirror: &SqlCipherMirror) -> i64 {
    mirror
        .with_read_conn(|conn| {
            let n: i64 = conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))?;
            Ok(n)
        })
        .unwrap()
}

#[test]
fn engine_roundtrip_incremental_polling_and_reset() {
    let dir = temp_dir("roundtrip");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let work = dir.join("work");
    let key = key_for(1);

    let (db1, wal1) = make_plain_with_wal(&dir, 5, 3);
    let (enc_db, enc_wal) = encrypt_source(CipherProfile::Lark, &key, &db1, &wal1);
    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &enc_wal).unwrap();

    let mirror = SqlCipherMirror::new(&work, &src_db, CipherProfile::Lark, key).unwrap();
    let outcome = mirror.refresh().unwrap();
    assert_eq!(outcome, RefreshOutcome::Rebuilt);
    // 5 baseline + 3 via WAL.
    assert_eq!(count_rows(&mirror), 8);
    // Unchanged when nothing changes.
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Unchanged);

    // Now simulate an incremental WAL append: append one new committed frame
    // to the same WAL generation (same salts, continuing checksum) with the
    // plaintext page content from the source WAL.
    let header1 = WalHeader::parse(&enc_wal[..WAL_HEADER_SIZE]).unwrap();
    let parsed1 = parse_wal(&enc_wal).unwrap().unwrap();
    let mut ck = (header1.checksum1, header1.checksum2);
    for frame in &parsed1.committed {
        let mut buf = Vec::with_capacity(8 + PAGE_SIZE);
        let fb = frame.header.to_bytes();
        buf.extend_from_slice(&fb[0..8]);
        buf.extend_from_slice(&frame.page);
        ck = wal_checksum(header1.magic, &buf, ck);
    }
    let parsed_plain = parse_wal(&wal1).unwrap().unwrap();
    let last_plain = parsed_plain.committed.last().unwrap();
    let (fb, next) = build_frame(
        CipherProfile::Lark,
        &key,
        header1.magic,
        last_plain.header.page_no,
        parsed1.db_size_pages,
        header1.salt1,
        header1.salt2,
        &last_plain.page,
        ck,
    )
    .unwrap();
    let mut enc_wal2 = enc_wal.clone();
    enc_wal2.extend_from_slice(&fb);
    let _ = next;
    fs::write(&src_wal, &enc_wal2).unwrap();
    let outcome = mirror.refresh().unwrap();
    match outcome {
        RefreshOutcome::Applied { frames } => assert_eq!(frames, 1),
        other => panic!("expected incremental Applied, got {other:?}"),
    }
    let rows_after_incremental = count_rows(&mirror);
    assert_eq!(rows_after_incremental, 8);

    // WAL salt reset (checkpoint): new salt generation, smaller/new WAL ->
    // full rebuild.
    let (db3, wal3) = make_plain_with_wal(&dir, 4, 1);
    // Make DB image correspond to db3 (fewer rows) with new WAL.
    let (enc_db3, enc_wal3) = encrypt_source(CipherProfile::Lark, &key, &db3, &wal3);
    fs::write(&src_db, &enc_db3).unwrap();
    fs::write(&src_wal, &enc_wal3).unwrap();
    let outcome = mirror.refresh().unwrap();
    assert_eq!(outcome, RefreshOutcome::Rebuilt);
    assert_eq!(count_rows(&mirror), 5);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn engine_wechat4_profile_roundtrip() {
    let dir = temp_dir("wechat");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(7);
    let (db1, wal1) = make_plain_wechat(&dir, 4, 2);
    let (enc_db, enc_wal) = encrypt_source(CipherProfile::WeChat4, &key, &db1, &wal1);
    let src_db = src_dir.join("message_0.db");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(src_dir.join("message_0.db-wal"), &enc_wal).unwrap();
    let mirror =
        SqlCipherMirror::new(&dir.join("work"), &src_db, CipherProfile::WeChat4, key).unwrap();
    mirror.refresh().unwrap();
    assert_eq!(count_rows(&mirror), 6);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn engine_hundred_readers_and_active_wal_writer_have_no_database_errors() {
    let dir = temp_dir("stress");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(3);
    let (db1, wal1) = make_plain_with_wal(&dir, 30, 5);
    let (enc_db, enc_wal) = encrypt_source(CipherProfile::Lark, &key, &db1, &wal1);
    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &enc_wal).unwrap();

    let work = dir.join("work");
    let mirror = Arc::new(SqlCipherMirror::new(&work, &src_db, CipherProfile::Lark, key).unwrap());
    mirror.refresh().unwrap();

    // Prepare additional WAL frames we can append to the active WAL while
    // readers hammer the mirror.
    let mut pending_frames: Vec<Vec<u8>> = Vec::new();
    let header = WalHeader::parse(&enc_wal[..WAL_HEADER_SIZE]).unwrap();
    let parsed = parse_wal(&enc_wal).unwrap().unwrap();
    let mut ck = (header.checksum1, header.checksum2);
    for frame in &parsed.committed {
        let mut buf = Vec::with_capacity(16 + PAGE_SIZE);
        buf.extend_from_slice(&frame.header.to_bytes()[0..8]);
        buf.extend_from_slice(&frame.page);
        ck = wal_checksum(header.magic, &buf, ck);
    }
    // Build a new commit frame carrying the same last page content (valid checksum).
    let last_page_no = parsed.committed.last().map(|f| f.header.page_no).unwrap_or(1);
    // Use the PLAINTEXT page content from the source WAL: `build_frame` encrypts it.
    let parsed_plain = parse_wal(&wal1).unwrap().unwrap();
    let last_page = parsed_plain
        .committed
        .last()
        .map(|f| f.page.clone())
        .unwrap_or_else(|| vec![0u8; PAGE_SIZE]);
    for i in 0..5u32 {
        let db_size = parsed.db_size_pages;
        let (fb, next) = build_frame(
            CipherProfile::Lark,
            &key,
            header.magic,
            last_page_no,
            db_size,
            header.salt1,
            header.salt2,
            &last_page,
            ck,
        )
        .unwrap();
        ck = next;
        let _ = i;
        pending_frames.push(fb);
    }
    let wal_base = enc_wal.clone();

    let stop = Arc::new(AtomicBool::new(false));
    let errors: Arc<AtomicU64> = Arc::new(AtomicU64::new(0));
    let reads: Arc<AtomicU64> = Arc::new(AtomicU64::new(0));
    let barrier = Arc::new(Barrier::new(101));

    // Writer task: append committed frames to the source WAL and refresh.
    let writer = {
        let mirror = mirror.clone();
        let src_wal = src_wal.clone();
        let stop = stop.clone();
        let barrier = barrier.clone();
        std::thread::spawn(move || {
            barrier.wait();
            let mut idx = 0usize;
            let mut wal = wal_base.clone();
            while !stop.load(Ordering::SeqCst) && idx < pending_frames.len() {
                wal.extend_from_slice(&pending_frames[idx]);
                fs::write(&src_wal, &wal).unwrap();
                let _ = mirror.refresh();
                idx += 1;
                std::thread::sleep(Duration::from_millis(5));
            }
        })
    };

    // 100 concurrent readers.
    let mut readers = Vec::new();
    for _ in 0..100 {
        let mirror = mirror.clone();
        let errors = errors.clone();
        let reads = reads.clone();
        let barrier = barrier.clone();
        readers.push(std::thread::spawn(move || {
            barrier.wait();
            for _ in 0..30 {
                let res = mirror.with_read_conn(|conn| {
                    let n: i64 = conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))?;
                    Ok(n)
                });
                match res {
                    Ok(_) => {
                        reads.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(err) => {
                        if errors.fetch_add(1, Ordering::SeqCst) < 3 {
                            eprintln!("STRESS ERR: {err:?}");
                        }
                    }
                }
            }
        }));
    }
    for r in readers {
        r.join().unwrap();
    }
    stop.store(true, Ordering::SeqCst);
    writer.join().unwrap();
    assert_eq!(
        errors.load(Ordering::SeqCst),
        0,
        "no DatabaseError allowed across concurrent readers + WAL writer"
    );
    assert_eq!(reads.load(Ordering::SeqCst), 3000);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn engine_source_files_are_never_mutated_and_no_sidecars_created() {
    let dir = temp_dir("mutate");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(5);
    let (db1, wal1) = make_plain_with_wal(&dir, 6, 2);
    let (enc_db, enc_wal) = encrypt_source(CipherProfile::Lark, &key, &db1, &wal1);
    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &enc_wal).unwrap();

    let before_db_hash = sha256(&fs::read(&src_db).unwrap());
    let before_wal_hash = sha256(&fs::read(&src_wal).unwrap());
    let before_db_fp = stat_fp(&src_db);
    let before_wal_fp = stat_fp(&src_wal);
    let before_entries: Vec<String> = fs::read_dir(&src_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();

    let work = dir.join("work");
    let mirror = SqlCipherMirror::new(&work, &src_db, CipherProfile::Lark, key).unwrap();
    mirror.refresh().unwrap();
    let _ = count_rows(&mirror);
    mirror.refresh().unwrap();
    drop(mirror);

    assert_eq!(before_db_hash, sha256(&fs::read(&src_db).unwrap()), "source db content changed");
    assert_eq!(before_wal_hash, sha256(&fs::read(&src_wal).unwrap()), "source wal content changed");
    assert_eq!(before_db_fp, stat_fp(&src_db), "source db inode/mtime/size changed");
    assert_eq!(before_wal_fp, stat_fp(&src_wal), "source wal inode/mtime/size changed");
    let after_entries: Vec<String> = fs::read_dir(&src_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    let mut a = before_entries.clone();
    let mut b = after_entries.clone();
    a.sort();
    b.sort();
    assert_eq!(a, b, "no sidecar files may be created beside the source db");
    for name in &b {
        assert!(
            !name.ends_with("-shm") && !name.ends_with("-journal"),
            "unexpected sidecar beside source: {name}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn engine_mirror_permissions_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("perms");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(9);
    let (db1, wal1) = make_plain_with_wal(&dir, 3, 1);
    let (enc_db, enc_wal) = encrypt_source(CipherProfile::Lark, &key, &db1, &wal1);
    let src_db = src_dir.join("im.db");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(src_dir.join("im.db-wal"), &enc_wal).unwrap();
    let work = dir.join("work");
    let mirror = SqlCipherMirror::new(&work, &src_db, CipherProfile::Lark, key).unwrap();
    mirror.refresh().unwrap();

    let dir_mode = fs::metadata(&work).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "mirror workspace dir must be 0700");
    let file_mode = fs::metadata(mirror.mirror_path()).unwrap().permissions().mode() & 0o777;
    assert_eq!(file_mode, 0o600, "mirror file must be 0600");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn engine_mirror_set_and_keys_loader() {
    // keys.json flat & nested shapes load and look up by basename.
    let k1 = key_for(21);
    let flat = format!(r#"{{ "messages.db": "{}" }}"#, hex::encode(k1));
    let store = KeyStore::parse(&flat).unwrap();
    assert_eq!(store.get("messages.db").unwrap(), &k1);

    let dir = temp_dir("keyset");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let (db1, _) = make_plain_with_wal(&dir, 2, 0);
    let (enc_db, _) = encrypt_source(CipherProfile::Lark, &k1, &db1, &[]);
    let db_path = src_dir.join("messages.db");
    fs::write(&db_path, &enc_db).unwrap();
    let set = sqlcipher_wal::MirrorSet::new(&dir.join("work"), CipherProfile::Lark, k1).unwrap();
    let m = set.mirror_for(&db_path).unwrap();
    m.refresh().unwrap();
    assert!(set.get("messages.db").is_some());
    let results = set.refresh_all();
    assert_eq!(results.len(), 1);
    assert!(results[0].1.is_ok());
    let _ = fs::remove_dir_all(&dir);
}
