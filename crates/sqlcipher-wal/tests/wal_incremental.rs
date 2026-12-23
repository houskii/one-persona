//! P0-1: incremental WAL checksum state and atomic frame application.
//!
//! - Committed frame + trailing uncommitted frame: `refresh()` succeeds and a
//!   subsequent commit appended to the WAL is picked up incrementally (0
//!   checksum errors) with the new row readable.
//! - Trailing corrupt / partial frame after committed frames: the committed
//!   prefix is still recovered cleanly.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use sqlcipher_wal::{
    build_frame, encrypt_page, parse_wal, CipherProfile, RefreshOutcome, SqlCipherMirror, WalError,
    WalHeader, PAGE_SIZE, WAL_HEADER_SIZE,
};

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("scw-wal-{tag}-{}-{nanos}", std::process::id()));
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

fn encrypt_db(plain: &[u8], key: &[u8; 32]) -> Vec<u8> {
    let mut enc = Vec::with_capacity(plain.len());
    for (i, page) in plain.chunks(PAGE_SIZE).enumerate() {
        enc.extend_from_slice(&encrypt_page(CipherProfile::Lark, key, (i + 1) as u32, page).unwrap());
    }
    enc
}

/// Create a plaintext WAL-mode db with `baseline` rows (no WAL yet), returning
/// (db bytes, open connection, path).
fn fresh_db(dir: &Path, reserve: u8, baseline: i64) -> (Vec<u8>, Connection, PathBuf) {
    let db_path = dir.join("plain.db");
    for p in [&db_path, &dir.join("plain.db-wal"), &dir.join("plain.db-shm")] {
        let _ = fs::remove_file(p);
    }
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);",
        )
        .unwrap();
        for i in 0..baseline {
            conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("base-{i}")]).unwrap();
        }
    }
    if reserve > 0 {
        let mut raw = fs::read(&db_path).unwrap();
        raw[20] = reserve;
        fs::write(&db_path, &raw).unwrap();
    }
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    }
    let db_bytes = fs::read(&db_path).unwrap();
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch("PRAGMA wal_autocheckpoint=0;").unwrap();
    (db_bytes, conn, db_path)
}

/// Generate the plaintext WAL bytes for one new commit on `conn`: insert
/// `rows` rows and return the newly appended WAL suffix (the full frames).
fn commit_wal_suffix(conn: &Connection, dir: &Path, next_row: &mut i64, rows: i64) -> Vec<u8> {
    let wal_path = dir.join("plain.db-wal");
    let before = fs::read(&wal_path).unwrap_or_default();
    for _ in 0..rows {
        conn.execute("INSERT INTO t (v) VALUES (?1)", [format!("row-{next_row}")]).unwrap();
        *next_row += 1;
    }
    let after = fs::read(&wal_path).unwrap();
    assert!(after.len() >= before.len() && after.starts_with(&before));
    after[before.len()..].to_vec()
}

/// Encrypt plaintext WAL frames (`plain_frames` = raw plaintext WAL frames from
/// the source writer: header + page items) into encrypted frames chained from
/// `(header, prev_ck)`. Returns the appended encrypted bytes and the new ck.
fn encrypt_plain_wal_frames(
    plain_wal: &[u8],
    header: &WalHeader,
    key: &[u8; 32],
    prev_ck: (u32, u32),
) -> (Vec<u8>, (u32, u32)) {
    // Parse the plaintext frames to get their (page_no, db_size, page) fields.
    let parsed = parse_wal(plain_wal).unwrap().unwrap();
    let mut out = Vec::new();
    let mut ck = prev_ck;
    for frame in &parsed.committed {
        let (fb, next) = build_frame(
            CipherProfile::Lark,
            key,
            header.magic,
            frame.header.page_no,
            frame.header.db_size,
            header.salt1,
            header.salt2,
            &frame.page,
            ck,
        )
        .unwrap();
        out.extend_from_slice(&fb);
        ck = next;
    }
    (out, ck)
}

fn count_rows(mirror: &SqlCipherMirror) -> i64 {
    mirror
        .with_read_conn(|conn| {
            let n: i64 = conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))?;
            Ok(n)
        })
        .unwrap()
}

fn row_exists(mirror: &SqlCipherMirror, v: &str) -> bool {
    mirror
        .with_read_conn(|conn| {
            let n: i64 = conn.query_row("SELECT COUNT(*) FROM t WHERE v = ?1", [v], |r| r.get(0))?;
            Ok(n)
        })
        .unwrap()
        > 0
}

#[test]
fn committed_plus_trailing_uncommitted_then_new_commit_incremental_refresh_succeeds() {
    let dir = temp_dir("uncommitted");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(1);

    let (plain_db, conn, _db_path) = fresh_db(&dir, 16, 3);
    let enc_db = encrypt_db(&plain_db, &key);
    let mut next_row = 3i64;

    // Commit 1: real rows through the sqlite connection -> plaintext WAL.
    let suffix1 = commit_wal_suffix(&conn, &dir, &mut next_row, 2);
    let plain_wal_after_1 = fs::read(dir.join("plain.db-wal")).unwrap();
    let header = WalHeader::parse(&plain_wal_after_1[..WAL_HEADER_SIZE]).unwrap();
    // Encrypt the plaintext WAL: this chains the checksums exactly as SQLite.
    let (enc_batch1, ck_after_batch1) = encrypt_plain_wal_frames(&plain_wal_after_1, &header, &key, (header.checksum1, header.checksum2));
    let _ = suffix1;

    let mut enc_wal = header.to_bytes().to_vec();
    enc_wal.extend_from_slice(&enc_batch1);

    // Commit 2 (the one whose frames we build manually): one committed frame.
    // We need the next page's plaintext; insert 1 more row through conn into
    // the plaintext WAL, then take the new plaintext frames.
    let suffix2 = commit_wal_suffix(&conn, &dir, &mut next_row, 1);
    let plain_wal_after_2 = fs::read(dir.join("plain.db-wal")).unwrap();
    let parsed_plain2 = parse_wal(&plain_wal_after_2).unwrap().unwrap();
    let n1 = parse_wal(&plain_wal_after_1).unwrap().unwrap().committed.len();
    let plain_frames_2 = parsed_plain2.committed[n1..].to_vec();
    assert_eq!(plain_frames_2.len(), 1, "one new page frame for one row");

    // Compose the source WAL:
    //  - committed frames of batch 1
    //  - a trailing UNCOMMITTED valid frame (db_size=0, correct checksum)
    //  - the trailing uncommitted frame carries a unique page content
    let uncommitted_page = vec![0xABu8; PAGE_SIZE];
    let (fb_uncommitted, ck_after_uncommitted) = build_frame(
        CipherProfile::Lark,
        &key,
        header.magic,
        2,
        0,
        header.salt1,
        header.salt2,
        &uncommitted_page,
        ck_after_batch1,
    )
    .unwrap();
    enc_wal.extend_from_slice(&fb_uncommitted);
    let _ = suffix2;

    //  - then the batch-2 commit frame, chained from the last valid frame
    //    (the uncommitted one, as a real writer would)
    let f2 = &plain_frames_2[0];
    let (fb2, _) = build_frame(
        CipherProfile::Lark,
        &key,
        header.magic,
        f2.header.page_no,
        f2.header.db_size,
        header.salt1,
        header.salt2,
        &f2.page,
        ck_after_uncommitted,
    )
    .unwrap();
    let mut enc_wal_with_commit2 = enc_wal.clone();
    enc_wal_with_commit2.extend_from_slice(&fb2);

    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    // First refresh sees: batch1 committed + uncommitted tail (no commit 2).
    fs::write(&src_wal, &enc_wal).unwrap();

    let mirror = SqlCipherMirror::new(&dir.join("work"), &src_db, CipherProfile::Lark, key).unwrap();
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Rebuilt);
    assert_eq!(count_rows(&mirror), 5, "3 baseline + 2 committed; uncommitted frame ignored");

    // Incremental refresh sees the appended commit.
    fs::write(&src_wal, &enc_wal_with_commit2).unwrap();
    let outcome = mirror.refresh().unwrap();
    match outcome {
        // The incremental apply runs from the last committed offset, so it
        // re-applies the valid uncommitted frame and the new commit frame (the
        // uncommitted page is a valid prefix page before the commit marker),
        // finishing exactly at the new committed end.
        RefreshOutcome::Applied { frames } => assert_eq!(frames, 2, "uncommitted + new committed frame"),
        other => panic!("expected incremental Applied, got {other:?}"),
    }
    assert_eq!(count_rows(&mirror), 6, "3 baseline + 2 committed + 1 new");
    assert!(row_exists(&mirror, "row-5"), "new row from the appended commit is visible");
    // And the next refresh is a no-op: the committed checksum state is exact.
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Unchanged);
    drop(conn);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn trailing_corrupt_frame_after_committed_prefix_is_ignored() {
    let dir = temp_dir("corrupt");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(2);

    let (plain_db, conn, _db_path) = fresh_db(&dir, 16, 2);
    let enc_db = encrypt_db(&plain_db, &key);
    let mut next_row = 2i64;
    let _ = commit_wal_suffix(&conn, &dir, &mut next_row, 1);
    let plain_wal = fs::read(dir.join("plain.db-wal")).unwrap();
    let header = WalHeader::parse(&plain_wal[..WAL_HEADER_SIZE]).unwrap();
    let (enc_batch1, ck_after_batch1) =
        encrypt_plain_wal_frames(&plain_wal, &header, &key, (header.checksum1, header.checksum2));

    let mut enc_wal = header.to_bytes().to_vec();
    enc_wal.extend_from_slice(&enc_batch1);
    let committed_end = enc_wal.len();
    let parsed = parse_wal(&enc_wal).unwrap().unwrap();
    assert!(!parsed.committed.is_empty());

    // A full-size trailing frame whose bytes are garbage: the page data no
    // longer matches the checksum recorded in the frame header.
    let mut corrupt = build_frame(
        CipherProfile::Lark,
        &key,
        header.magic,
        2,
        0,
        header.salt1,
        header.salt2,
        &vec![0x11u8; PAGE_SIZE],
        ck_after_batch1,
    )
    .unwrap()
    .0;
    let flip = corrupt.len() - 100;
    corrupt[flip] ^= 0xFF;
    let mut wal_corrupt = enc_wal.clone();
    wal_corrupt.extend_from_slice(&corrupt);

    // A trailing PARTIAL frame (bytes cut mid-frame).
    let mut wal_partial = enc_wal.clone();
    wal_partial.extend_from_slice(&[0x55u8; 400]);

    // 1. parse_wal (full scan) recovers the committed prefix, no error.
    let parsed_c = parse_wal(&wal_corrupt).unwrap().unwrap();
    assert_eq!(parsed_c.committed.len(), parsed.committed.len());
    assert_eq!(parsed_c.committed_end_offset, committed_end as u64);
    assert!(!parsed_c.salt_mismatch);
    let parsed_p = parse_wal(&wal_partial).unwrap().unwrap();
    assert_eq!(parsed_p.committed.len(), parsed.committed.len());
    assert_eq!(parsed_p.committed_end_offset, committed_end as u64);

    // 2. Full mirror rebuild with the corrupt tail still serves the prefix.
    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &wal_corrupt).unwrap();
    let mirror = SqlCipherMirror::new(&dir.join("work"), &src_db, CipherProfile::Lark, key).unwrap();
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Rebuilt);
    assert_eq!(count_rows(&mirror), 3, "2 baseline + 1 committed before the corrupt tail");

    // 3. Incremental refresh with a still-present corrupt tail must not error
    //    and must keep the committed rows (rebuild or unchanged).
    let outcome = mirror.refresh().unwrap();
    assert!(
        matches!(outcome, RefreshOutcome::Applied { .. } | RefreshOutcome::Unchanged | RefreshOutcome::Rebuilt),
        "unexpected outcome {outcome:?}"
    );
    assert_eq!(count_rows(&mirror), 3);

    // 4. A corrupt frame FOLLOWED by a valid commit is mid-log corruption ->
    //    hard WalError::Frame, never a silent partial apply.
    let batch2_suffix = commit_wal_suffix(&conn, &dir, &mut next_row, 1);
    let plain_wal2 = fs::read(dir.join("plain.db-wal")).unwrap();
    let parsed_plain2 = parse_wal(&plain_wal2).unwrap().unwrap();
    // Count the frames in the plaintext WAL before batch 2: the parser already
    // gave us the committed prefix length; the new commit is the tail.
    let n_before = parse_wal(&plain_wal).unwrap().unwrap().committed.len();
    let f2 = parsed_plain2.committed[n_before..]
        .last()
        .unwrap_or_else(|| parsed_plain2.committed.last().unwrap());
    // The corrupt frame's header checksum is the state a later writer would
    // chain from.
    let corrupt_header = sqlcipher_wal::WalFrameHeader::parse(&corrupt[..24]).unwrap();
    let (fb2, _) = build_frame(
        CipherProfile::Lark,
        &key,
        header.magic,
        f2.header.page_no,
        f2.header.db_size,
        header.salt1,
        header.salt2,
        &f2.page,
        (corrupt_header.checksum1, corrupt_header.checksum2),
    )
    .unwrap();
    let mut mid_log = enc_wal.clone();
    mid_log.extend_from_slice(&corrupt);
    mid_log.extend_from_slice(&fb2);
    // The checksum of the frame after the corrupt one must be computed off
    // the corrupt frame's checksum for this to be "valid": build_frame already
    // did exactly that.
    let _ = batch2_suffix;
    let res = parse_wal(&mid_log);
    assert!(
        matches!(res, Err(WalError::Frame { .. })),
        "mid-log corruption must be a hard error, got {res:?}"
    );

    drop(conn);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn incremental_refresh_with_corrupt_trailing_frame_recovers_committed_prefix() {
    // A corrupt trailing frame with no commit after it after the mirror has
    // already applied a committed prefix: refresh rebuilds/recovers and the
    // committed rows stay readable.
    let dir = temp_dir("corrupt-first");
    let src_dir = dir.join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let key = key_for(3);

    let (plain_db, conn, _db_path) = fresh_db(&dir, 16, 2);
    let enc_db = encrypt_db(&plain_db, &key);
    let mut next_row = 2i64;
    let _ = commit_wal_suffix(&conn, &dir, &mut next_row, 1);
    let plain_wal = fs::read(dir.join("plain.db-wal")).unwrap();
    let header = WalHeader::parse(&plain_wal[..WAL_HEADER_SIZE]).unwrap();
    let (enc_batch1, ck_after_batch1) =
        encrypt_plain_wal_frames(&plain_wal, &header, &key, (header.checksum1, header.checksum2));
    let mut enc_wal = header.to_bytes().to_vec();
    enc_wal.extend_from_slice(&enc_batch1);

    let src_db = src_dir.join("messages.db");
    let src_wal = src_dir.join("messages.db-wal");
    fs::write(&src_db, &enc_db).unwrap();
    fs::write(&src_wal, &enc_wal).unwrap();

    let mirror = SqlCipherMirror::new(&dir.join("work"), &src_db, CipherProfile::Lark, key).unwrap();
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Rebuilt);
    assert_eq!(count_rows(&mirror), 3);
    assert_eq!(mirror.refresh().unwrap(), RefreshOutcome::Unchanged);

    // Append a corrupt uncommitted frame (no commit after it).
    let mut corrupt = build_frame(
        CipherProfile::Lark,
        &key,
        header.magic,
        2,
        0,
        header.salt1,
        header.salt2,
        &vec![0x22u8; PAGE_SIZE],
        ck_after_batch1,
    )
    .unwrap()
    .0;
    corrupt[2500] ^= 0xFF;
    enc_wal.extend_from_slice(&corrupt);
    fs::write(&src_wal, &enc_wal).unwrap();

    // Must not error. Result is either Unchanged (the scanner drops the
    // corrupt tail without touching the mirror) or Rebuilt (full recovery).
    let outcome = mirror.refresh().unwrap();
    assert!(
        matches!(outcome, RefreshOutcome::Unchanged | RefreshOutcome::Rebuilt | RefreshOutcome::Applied { .. }),
        "unexpected outcome {outcome:?}"
    );
    assert_eq!(count_rows(&mirror), 3, "committed prefix intact");

    // Sanity: the committed prefix's checksum state equals the header's for an
    // empty WAL — the returned checksum must be the committed one, not the
    // post-uncommitted one.
    let res = sqlcipher_wal::parse_frames_from(&enc_wal, &header, WAL_HEADER_SIZE, (header.checksum1, header.checksum2)).unwrap();
    let (frames, committed_end, _db_size, ck, _salt_mismatch, _scanned) = res;
    assert_eq!(frames.len(), 1, "one committed frame before the corrupt tail");
    assert_eq!(ck, ck_after_batch1, "committed checksum returned, not a post-tail checksum");
    assert_eq!(committed_end, WAL_HEADER_SIZE as u64 + (24 + PAGE_SIZE) as u64);

    drop(conn);
    let _ = fs::remove_dir_all(&dir);
}
