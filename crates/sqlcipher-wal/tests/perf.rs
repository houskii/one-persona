//! Latency benchmark (its own test binary so concurrent stress tests do not
//! perturb the measurement): incremental WAL refresh P99 < 50 ms.

use std::fs;
use std::path::Path;
use std::time::Instant;

use rusqlite::Connection;
use sqlcipher_wal::{
    build_frame, encrypt_page, parse_wal, CipherProfile, RefreshOutcome,
    SqlCipherMirror, WalHeader, PAGE_SIZE, WAL_HEADER_SIZE,
};

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("scw-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn key_for(seed: u8) -> [u8; 32] {
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = seed.wrapping_add(i as u8);
    }
    k
}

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
        for i in 0..baseline_rows {
            conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("base-{i}")])
                .unwrap();
        }
    }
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
    let wal_bytes = fs::read(dir.join("plain-src.db-wal")).unwrap_or_default();
    drop(conn);
    (db_bytes, wal_bytes)
}

#[test]
fn incremental_refresh_p99_under_50ms() {
    let dir = temp_dir("perf");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(11);
    let (db1, wal1) = make_plain_reserve(&dir, 16, 200, 10);

    // Encrypt the db + plaintext WAL.
    let mut enc_db = Vec::with_capacity(db1.len());
    for (i, page) in db1.chunks(PAGE_SIZE).enumerate() {
        enc_db.extend_from_slice(&encrypt_page(CipherProfile::Lark, &key, (i + 1) as u32, page).unwrap());
    }
    let header = WalHeader::parse(&wal1[..WAL_HEADER_SIZE]).unwrap();
    let parsed = parse_wal(&wal1).unwrap().unwrap();
    let mut enc_wal = header.to_bytes().to_vec();
    let mut ck = (header.checksum1, header.checksum2);
    for frame in &parsed.committed {
        let (fb, next) = build_frame(
            CipherProfile::Lark,
            &key,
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
    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &enc_wal).unwrap();

    let mirror = SqlCipherMirror::new(&dir.join("work"), &src_db, CipherProfile::Lark, key).unwrap();
    mirror.refresh().unwrap();

    // Prebuild 30 one-frame commits so each measured refresh applies one frame.
    let page_no = parsed.committed.last().map(|f| f.header.page_no).unwrap_or(1);
    let last_page = parsed
        .committed
        .last()
        .map(|f| f.page.clone())
        .unwrap_or_else(|| vec![0u8; PAGE_SIZE]);
    let db_size = parsed.db_size_pages;
    let mut frames = Vec::new();
    for _ in 0..30 {
        let (fb, next) = build_frame(
            CipherProfile::Lark,
            &key,
            header.magic,
            page_no,
            db_size,
            header.salt1,
            header.salt2,
            &last_page,
            ck,
        )
        .unwrap();
        ck = next;
        frames.push(fb);
    }

    // Warm-up (2 refreshes) so page-cache effects don't skew the measurement.
    let mut wal = enc_wal.clone();
    for frame in frames.iter().take(2) {
        wal.extend_from_slice(frame);
        fs::write(&src_wal, &wal).unwrap();
        mirror.refresh().unwrap();
    }
    let mut latencies_ms = Vec::new();
    for frame in frames.iter().skip(2) {
        wal.extend_from_slice(frame);
        fs::write(&src_wal, &wal).unwrap();
        let start = Instant::now();
        let outcome = mirror.refresh().unwrap();
        let elapsed = start.elapsed();
        assert!(
            matches!(outcome, RefreshOutcome::Applied { .. }),
            "expected incremental apply, got {outcome:?}"
        );
        latencies_ms.push(elapsed.as_secs_f64() * 1000.0);
    }
    let n = latencies_ms.len();
    assert!(n >= 20, "need >= 20 measured refreshes, got {n}");
    latencies_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let idx = (((n as f64) * 0.99).ceil() as usize).saturating_sub(1).min(n - 1);
    let p99 = latencies_ms[idx];
    let median = latencies_ms[n / 2];
    println!(
        "incremental WAL refresh: n={n} median={median:.3} ms P99={p99:.3} ms max={:.3} ms",
        latencies_ms[n - 1]
    );
    assert!(p99 < 50.0, "P99 latency {p99:.3} ms must be < 50 ms");
    let _ = fs::remove_dir_all(&dir);
}
