//! Read-only SQLCipher → private plaintext mirror engine.
//!
//! Guarantees:
//! - The source `.db` / `.db-wal` are only ever opened with `std::fs::File::open`
//!   (read-only): never with SQLite, never written or locked, never sidecars.
//! - The decrypted mirror lives in a private workspace directory (`0700`) with
//!   mirror files `0600`.
//! - Full rebuild is atomic (`temp` file + `rename`).
//! - Incremental WAL frame application decrypts only new committed frames
//!   since the last applied offset, patching the mirror under the write guard
//!   of a `std::sync::RwLock`.
//! - Concurrent source modification during a snapshot is detected
//!   (`before_stat != after_stat`) → `MirrorError::Transient` with bounded
//!   retry.
//! - Readers acquire the read guard and open the mirror with
//!   `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` + `PRAGMA query_only = ON`,
//!   so 100 concurrent readers + active WAL refresh never see `DatabaseError`.
//! - Zero-sidecar mirror trick: the mirrored page 1 has SQLite header bytes 18
//!   and 19 set to `1` (rollback journal mode) and any `-wal`/`-shm` sidecars
//!   beside the mirror file are removed, so SQLite never creates stale WAL
//!   sidecars while querying the mirror.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, SystemTime};

use rusqlite::{Connection, OpenFlags};

use crate::crypto::{decrypt_page, verify_page1, CipherError, CipherProfile, PAGE_SIZE};
use crate::wal::{
    parse_frames_from, wal_checksum, WalFrameHeader, WalHeader, WAL_FRAME_HEADER_SIZE,
    WAL_HEADER_SIZE,
};

/// Poll interval between retries when the source is being modified.
const TRANSIENT_RETRIES: u32 = 5;
const TRANSIENT_RETRY_DELAY: Duration = Duration::from_millis(8);

/// The WAL salt generation changed (checkpoint / WAL reset): the mirror must
/// be rebuilt from scratch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("WAL salt generation changed (reset): full rebuild required")]
pub struct WALResetError;

/// The source file changed while we were snapshotting it; bounded retry.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("source changed concurrently during snapshot: {0}")]
pub struct TransientMirrorError(pub String);

#[derive(Debug, thiserror::Error)]
pub enum MirrorError {
    #[error("source database not found: {0}")]
    SourceNotFound(String),
    #[error("crypto error: {0}")]
    Crypto(#[from] CipherError),
    #[error("WAL error: {0}")]
    Wal(#[from] crate::wal::WalError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite error: {0}")]
    Database(#[from] rusqlite::Error),
    /// The WAL salt generation changed (checkpoint / WAL reset): the mirror
    /// must be rebuilt from scratch.
    #[error(transparent)]
    WalReset(#[from] WALResetError),
    /// The source file changed while we were snapshotting it; retry.
    #[error(transparent)]
    Transient(#[from] TransientMirrorError),
    #[error("source database failed verification (wrong key or cipher profile)")]
    VerifyFailed,
}

/// Stat fingerprint of a file used to detect source changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileFingerprint {
    len: u64,
    mtime: Option<SystemTime>,
    inode: u64,
}

#[cfg(unix)]
fn fingerprint(meta: &std::fs::Metadata) -> FileFingerprint {
    use std::os::unix::fs::MetadataExt;
    FileFingerprint {
        len: meta.len(),
        mtime: meta.modified().ok(),
        inode: meta.ino(),
    }
}

#[cfg(not(unix))]
fn fingerprint(meta: &std::fs::Metadata) -> FileFingerprint {
    FileFingerprint {
        len: meta.len(),
        mtime: meta.modified().ok(),
        inode: 0,
    }
}

fn stat_optional(path: &Path) -> Result<Option<FileFingerprint>, std::io::Error> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(Some(fingerprint(&meta))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

#[derive(Debug, Clone, Default)]
struct MirrorState {
    initialized: bool,
    source_fp: Option<FileFingerprint>,
    wal_fp: Option<FileFingerprint>,
    last_wal_offset: u64,
    last_salts: Option<(u32, u32)>,
    last_wal_magic: u32,
    last_wal_checksum: (u32, u32),
    db_size_pages: u32,
}

/// Outcome of a mirror refresh, useful for polling drivers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefreshOutcome {
    /// Nothing changed.
    Unchanged,
    /// Full rebuild happened (first load / source changed / WAL reset).
    Rebuilt,
    /// Incremental WAL frames were applied.
    Applied { frames: usize },
}

/// One read-only SQLCipher database mirrored to a private plaintext file.
pub struct SqlCipherMirror {
    source_db: PathBuf,
    source_wal: PathBuf,
    mirror_path: PathBuf,
    profile: CipherProfile,
    key: [u8; 32],
    /// Coordinates readers (read guard) with the writer/refresh (write guard).
    rw: RwLock<()>,
    state: Mutex<MirrorState>,
}

impl SqlCipherMirror {
    /// Create the mirror handle (does not touch the source until
    /// [`SqlCipherMirror::refresh`] or [`SqlCipherMirror::rebuild`] is called).
    ///
    /// `workspace_dir` must be dedicated to this driver (created `0700`).
    pub fn new(
        workspace_dir: &Path,
        source_db: &Path,
        profile: CipherProfile,
        key: [u8; 32],
    ) -> Result<Self, MirrorError> {
        ensure_private_dir(workspace_dir)?;
        let base = source_db
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("mirror.db");
        let mirror_path = workspace_dir.join(format!("{base}.mirror.db"));
        let source_wal = wal_path_for(source_db);
        Ok(Self {
            source_db: source_db.to_path_buf(),
            source_wal,
            mirror_path,
            profile,
            key,
            rw: RwLock::new(()),
            state: Mutex::new(MirrorState::default()),
        })
    }

    pub fn mirror_path(&self) -> &Path {
        &self.mirror_path
    }

    pub fn source_db(&self) -> &Path {
        &self.source_db
    }

    pub fn profile(&self) -> CipherProfile {
        self.profile
    }

    /// True once a mirror has been built.
    pub fn is_initialized(&self) -> bool {
        self.state.lock().map(|s| s.initialized).unwrap_or(false)
    }

    /// Force a full rebuild (acquires the write guard).
    pub fn rebuild(&self) -> Result<RefreshOutcome, MirrorError> {
        let _write = self.rw.write().map_err(|_| MirrorError::Transient(TransientMirrorError("rwlock poisoned".into())))?;
        let mut state = self.state.lock().map_err(|_| MirrorError::Transient(TransientMirrorError("state poisoned".into())))?;
        self.rebuild_locked(&mut state)?;
        Ok(RefreshOutcome::Rebuilt)
    }

    /// Refresh the mirror: incremental WAL apply if possible, otherwise a full
    /// rebuild. Retries on transient concurrent source modification.
    pub fn refresh(&self) -> Result<RefreshOutcome, MirrorError> {
        let mut last_err: Option<MirrorError> = None;
        for attempt in 0..TRANSIENT_RETRIES {
            match self.refresh_once() {
                Ok(outcome) => return Ok(outcome),
                Err(MirrorError::Transient(TransientMirrorError(msg))) => {
                    last_err = Some(MirrorError::Transient(TransientMirrorError(msg)));
                    if attempt + 1 < TRANSIENT_RETRIES {
                        std::thread::sleep(TRANSIENT_RETRY_DELAY);
                    }
                }
                Err(MirrorError::WalReset(_)) => {
                    // WAL salt reset: atomic full rebuild.
                    return self.rebuild();
                }
                Err(err) => return Err(err),
            }
        }
        Err(last_err.unwrap_or_else(|| MirrorError::Transient(TransientMirrorError("retries exhausted".into()))))
    }

    fn refresh_once(&self) -> Result<RefreshOutcome, MirrorError> {
        let _write = self.rw.write().map_err(|_| MirrorError::Transient(TransientMirrorError("rwlock poisoned".into())))?;
        let mut state = self.state.lock().map_err(|_| MirrorError::Transient(TransientMirrorError("state poisoned".into())))?;

        // Quick "nothing changed" check on both source files.
        let db_fp = stat_optional(&self.source_db)?.ok_or_else(|| {
            MirrorError::SourceNotFound(self.source_db.display().to_string())
        })?;
        let wal_fp = stat_optional(&self.source_wal)?;
        if state.initialized && state.source_fp == Some(db_fp) && state.wal_fp == wal_fp {
            return Ok(RefreshOutcome::Unchanged);
        }

        // Source db changed (size/mtime/inode) -> full rebuild.
        if !state.initialized || state.source_fp != Some(db_fp) {
            self.rebuild_locked(&mut state)?;
            return Ok(RefreshOutcome::Rebuilt);
        }

        // Source db unchanged; WAL changed or disappeared.
        let Some(wal_fp) = wal_fp else {
            // WAL removed (e.g. checkpoint): rebuild is the safe move.
            self.rebuild_locked(&mut state)?;
            return Ok(RefreshOutcome::Rebuilt);
        };
        if wal_fp.len < state.last_wal_offset {
            // WAL shrank -> reset.
            self.rebuild_locked(&mut state)?;
            return Ok(RefreshOutcome::Rebuilt);
        }

        // Read the WAL snapshot (bounded retry if it changes while reading).
        let wal_bytes = self.read_source_consistent(&self.source_wal, wal_fp)?;
        if wal_bytes.len() < WAL_HEADER_SIZE {
            return Ok(RefreshOutcome::Unchanged);
        }
        let header = WalHeader::parse(&wal_bytes[..WAL_HEADER_SIZE])?;
        let current_salts = (header.salt1, header.salt2);
        if let Some(last_salts) = state.last_salts {
            if last_salts != current_salts || header.magic != state.last_wal_magic {
                // Salt generation reset: atomic rebuild.
                self.rebuild_locked(&mut state)?;
                return Ok(RefreshOutcome::Rebuilt);
            }
        }
        // Also check that frames between last offset and now did not get
        // overwritten with a new salt generation: walk new frames from
        // `last_wal_offset` with the running checksum.
        let start = state.last_wal_offset as usize;
        if start < WAL_HEADER_SIZE || start > wal_bytes.len() {
            self.rebuild_locked(&mut state)?;
            return Ok(RefreshOutcome::Rebuilt);
        }
        let (frames, committed_end, db_size_pages, next_checksum, salt_mismatch, _scanned) =
            parse_frames_from(&wal_bytes, &header, start, state.last_wal_checksum)?;
        if frames.is_empty() {
            // In a pre-allocated SQLite WAL (after a checkpoint resets salt1
            // without truncating the file), frames past the current committed
            // tail carry the previous generation's salt. That is the standard
            // SQLite end-of-WAL terminator, NOT a reset. Only fall back to a
            // full rebuild when a frame with the CURRENT header salt failed
            // checksum at `start` (corrupt_frame with zero new commits).
            let corrupt_same_salt_at_start = salt_mismatch
                && start + WAL_FRAME_HEADER_SIZE <= wal_bytes.len()
                && WalFrameHeader::parse(&wal_bytes[start..start + WAL_FRAME_HEADER_SIZE])
                    .map(|fh| fh.salt1 == header.salt1 && fh.salt2 == header.salt2)
                    .unwrap_or(true);
            if corrupt_same_salt_at_start {
                self.rebuild_locked(&mut state)?;
                return Ok(RefreshOutcome::Rebuilt);
            }
            // Nothing committed past our offset yet; remember fingerprint.
            let after_wal = stat_optional(&self.source_wal)?;
            if after_wal != Some(wal_fp) {
                return Err(MirrorError::Transient(TransientMirrorError("WAL changed during refresh".into())));
            }
            state.wal_fp = Some(wal_fp);
            return Ok(RefreshOutcome::Unchanged);
        }

        // Decrypt ALL new committed frames in memory FIRST, then re-verify the
        // source snapshot is unchanged BEFORE opening/mutating the mirror on
        // disk. A decryption error or a mid-refresh source checkpoint/append
        // therefore can never leave the mirror half-patched.
        let mut decoded: Vec<(u32, Vec<u8>)> = Vec::with_capacity(frames.len());
        for frame in &frames {
            let plain = decrypt_page(self.profile, &self.key, frame.header.page_no, &frame.page)?;
            let plain = normalize_mirror_page1(self.profile, frame.header.page_no, plain);
            decoded.push((frame.header.page_no, plain));
        }
        // A zero page number would seek to a negative offset; treat it as a
        // transient (retryable) anomaly rather than corrupting the mirror.
        if decoded.iter().any(|(page_no, _)| *page_no == 0) {
            return Err(MirrorError::Transient(TransientMirrorError(
                "WAL frame references page 0".into(),
            )));
        }
        let after_db = stat_optional(&self.source_db)?;
        let after_wal = stat_optional(&self.source_wal)?;
        if after_db != Some(db_fp) || after_wal != Some(wal_fp) {
            return Err(MirrorError::Transient(TransientMirrorError(
                "source changed while decoding WAL frames".into(),
            )));
        }
        let mut applied = 0usize;
        {
            let mut mirror = OpenOptions::new()
                .read(true)
                .write(true)
                .open(&self.mirror_path)?;
            for (page_no, plain) in &decoded {
                let offset = (*page_no as u64 - 1) * PAGE_SIZE as u64;
                mirror.seek(SeekFrom::Start(offset))?;
                mirror.write_all(plain)?;
                applied += 1;
            }
            if db_size_pages > 0 {
                let target_len = db_size_pages as u64 * PAGE_SIZE as u64;
                mirror.set_len(target_len)?;
            }
            mirror.flush()?;
        }
        remove_mirror_sidecars(&self.mirror_path);
        set_private_file(&self.mirror_path)?;

        // Confirm the source didn't change while we were applying.
        let after_db = stat_optional(&self.source_db)?;
        let after_wal = stat_optional(&self.source_wal)?;
        if after_db != Some(db_fp) || after_wal != Some(wal_fp) {
            return Err(MirrorError::Transient(TransientMirrorError(
                "source changed while applying WAL frames".into(),
            )));
        }
        state.last_wal_offset = committed_end;
        state.last_salts = Some(current_salts);
        state.last_wal_magic = header.magic;
        state.last_wal_checksum = next_checksum;
        state.db_size_pages = db_size_pages;
        state.wal_fp = Some(wal_fp);
        Ok(RefreshOutcome::Applied { frames: applied })
    }

    /// Full rebuild: stream-decrypt the source db page-by-page and stream the
    /// WAL frame-by-frame (buffering at most one uncommitted SQLite transaction
    /// in memory) into a private temp file, then atomically rename over the
    /// mirror. Uses O(1) memory for the database and O(single-tx) for the WAL.
    fn rebuild_locked(&self, state: &mut MirrorState) -> Result<(), MirrorError> {
        let db_fp = stat_optional(&self.source_db)?.ok_or_else(|| {
            MirrorError::SourceNotFound(self.source_db.display().to_string())
        })?;
        let db_len = db_fp.len as usize;
        if db_len < PAGE_SIZE || db_len % PAGE_SIZE != 0 {
            return Err(MirrorError::Crypto(CipherError::InvalidPage(db_len)));
        }
        let page_count = db_len / PAGE_SIZE;

        let tmp_path = self.mirror_path.with_extension("mirror.db.tmp");
        let rebuild_result: Result<(Option<FileFingerprint>, u64, Option<(u32, u32)>, u32, (u32, u32), u32), MirrorError> = (|| {
            let src_file = File::open(&self.source_db)?;
            let mut reader = std::io::BufReader::with_capacity(64 * 1024, src_file);
            let tmp_file = create_private_file(&tmp_path)?;
            let mut writer = std::io::BufWriter::with_capacity(64 * 1024, tmp_file);
            let mut raw = [0u8; PAGE_SIZE];
            for page_no in 1..=page_count {
                reader.read_exact(&mut raw)?;
                if page_no == 1 && !verify_page1(self.profile, &self.key, &raw) {
                    return Err(MirrorError::VerifyFailed);
                }
                let plain = decrypt_page(self.profile, &self.key, page_no as u32, &raw)?;
                let plain = normalize_mirror_page1(self.profile, page_no as u32, plain);
                writer.write_all(&plain)?;
            }
            writer.flush()?;
            let mut tmp = writer.into_inner().map_err(|e| e.into_error())?;

            // Verify source_db did not change while streaming it.
            let after_db_stream = stat_optional(&self.source_db)?;
            if after_db_stream != Some(db_fp) {
                return Err(MirrorError::Transient(TransientMirrorError(
                    "source db changed while streaming full rebuild".into(),
                )));
            }

            // Stream committed WAL frames transaction-by-transaction directly
            // onto `tmp` without loading the full WAL into memory.
            let wal_fp = stat_optional(&self.source_wal)?;
            let mut last_wal_offset = WAL_HEADER_SIZE as u64;
            let mut last_salts = None;
            let mut last_wal_magic = 0u32;
            let mut last_wal_checksum = (0u32, 0u32);
            let mut db_size_pages = page_count as u32;
            let mut current_len = db_len as u64;
            if let Some(wal_fp) = wal_fp {
                if wal_fp.len >= WAL_HEADER_SIZE as u64 {
                    let wal_file = File::open(&self.source_wal)?;
                    let mut wal_reader = std::io::BufReader::with_capacity(64 * 1024, wal_file);
                    let mut hdr_buf = [0u8; WAL_HEADER_SIZE];
                    wal_reader.read_exact(&mut hdr_buf)?;
                    let header = WalHeader::parse(&hdr_buf)?;
                    let frame_size = WAL_FRAME_HEADER_SIZE + PAGE_SIZE;
                    let mut frame_buf = vec![0u8; frame_size];
                    let mut running_ck = (header.checksum1, header.checksum2);
                    let mut committed_ck = running_ck;
                    let mut committed_end = WAL_HEADER_SIZE as u64;
                    let mut wal_db_size = 0u32;
                    let mut pending_tx: Vec<(u32, Vec<u8>)> = Vec::new();
                    let mut pos = WAL_HEADER_SIZE as u64;

                    while pos + frame_size as u64 <= wal_fp.len {
                        match wal_reader.read_exact(&mut frame_buf) {
                            Ok(()) => {}
                            Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => break,
                            Err(err) => return Err(MirrorError::Io(err)),
                        }
                        let fh = WalFrameHeader::parse(&frame_buf[..WAL_FRAME_HEADER_SIZE])?;
                        if fh.salt1 != header.salt1 || fh.salt2 != header.salt2 {
                            break;
                        }
                        let c_hdr = wal_checksum(header.magic, &frame_buf[0..8], running_ck);
                        let (c0, c1) = wal_checksum(
                            header.magic,
                            &frame_buf[WAL_FRAME_HEADER_SIZE..],
                            c_hdr,
                        );
                        if (c0, c1) != (fh.checksum1, fh.checksum2) {
                            // Trailing corrupt/partial frame ends the valid prefix.
                            break;
                        }
                        running_ck = (c0, c1);
                        pending_tx.push((fh.page_no, frame_buf[WAL_FRAME_HEADER_SIZE..].to_vec()));
                        pos += frame_size as u64;
                        if fh.db_size != 0 {
                            for (page_no, enc_page) in pending_tx.drain(..) {
                                let plain = decrypt_page(self.profile, &self.key, page_no, &enc_page)?;
                                let plain = normalize_mirror_page1(self.profile, page_no, plain);
                                let offset = (page_no as u64 - 1) * PAGE_SIZE as u64;
                                tmp.seek(SeekFrom::Start(offset))?;
                                tmp.write_all(&plain)?;
                                if offset + PAGE_SIZE as u64 > current_len {
                                    current_len = offset + PAGE_SIZE as u64;
                                }
                            }
                            committed_end = pos;
                            committed_ck = running_ck;
                            wal_db_size = fh.db_size;
                        }
                    }
                    drop(wal_reader);

                    // Confirm source_wal was not overwritten while streaming it.
                    let after_wal = stat_optional(&self.source_wal)?;
                    if after_wal != Some(wal_fp) {
                        return Err(MirrorError::Transient(TransientMirrorError(
                            "source wal changed while streaming full rebuild".into(),
                        )));
                    }

                    if wal_db_size > 0 {
                        let target = wal_db_size as u64 * PAGE_SIZE as u64;
                        tmp.set_len(target)?;
                        db_size_pages = wal_db_size;
                    } else {
                        db_size_pages = (current_len / PAGE_SIZE as u64) as u32;
                    }
                    last_wal_offset = committed_end;
                    last_salts = Some((header.salt1, header.salt2));
                    last_wal_magic = header.magic;
                    last_wal_checksum = committed_ck;
                }
            }

            // Re-verify source_db is still unchanged before atomic publish.
            let after_db = stat_optional(&self.source_db)?;
            if after_db != Some(db_fp) {
                return Err(MirrorError::Transient(TransientMirrorError(
                    "source db changed during full rebuild".into(),
                )));
            }
            tmp.flush()?;
            tmp.sync_all().ok();
            drop(tmp);
            Ok((wal_fp, last_wal_offset, last_salts, last_wal_magic, last_wal_checksum, db_size_pages))
        })();

        let (wal_fp, last_wal_offset, last_salts, last_wal_magic, last_wal_checksum, db_size_pages) =
            match rebuild_result {
                Ok(v) => v,
                Err(err) => {
                    let _ = std::fs::remove_file(&tmp_path);
                    return Err(err);
                }
            };

        std::fs::rename(&tmp_path, &self.mirror_path)?;
        set_private_file(&self.mirror_path)?;
        remove_mirror_sidecars(&self.mirror_path);

        *state = MirrorState {
            initialized: true,
            source_fp: Some(db_fp),
            wal_fp,
            last_wal_offset: if wal_fp.is_some() {
                last_wal_offset
            } else {
                WAL_HEADER_SIZE as u64
            },
            last_salts,
            last_wal_magic,
            last_wal_checksum,
            db_size_pages,
        };
        Ok(())
    }

    /// Read a source file once, confirming its fingerprint did not change
    /// while reading (`before == after`), else `Transient`.
    fn read_source_consistent(
        &self,
        path: &Path,
        expected: FileFingerprint,
    ) -> Result<Vec<u8>, MirrorError> {
        let mut file = File::open(path)?;
        let mut bytes = Vec::with_capacity(expected.len as usize);
        file.read_to_end(&mut bytes)?;
        drop(file);
        let after = stat_optional(path)?
            .ok_or_else(|| MirrorError::Transient(TransientMirrorError(format!("{} disappeared", path.display()))))?;
        if after != expected || bytes.len() as u64 != expected.len {
            return Err(MirrorError::Transient(TransientMirrorError(format!(
                "{} changed while reading",
                path.display()
            ))));
        }
        Ok(bytes)
    }

    /// Open the private mirror read-only with the given callback while holding
    /// the RwLock read guard. Multiple readers can proceed concurrently; a
    /// refresh (write guard) waits for them and vice versa.
    pub fn with_read_conn<T, F>(&self, f: F) -> Result<T, MirrorError>
    where
        F: FnOnce(&Connection) -> Result<T, MirrorError>,
    {
        let _read = self.rw.read().map_err(|_| MirrorError::Transient(TransientMirrorError("rwlock poisoned".into())))?;
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&self.mirror_path, flags)?;
        conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")?;
        let result = f(&conn);
        drop(conn);
        result
    }
}

/// `foo.db` → `foo.db-wal` (SQLite's WAL sidecar naming).
pub fn wal_path_for(db_path: &Path) -> PathBuf {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

/// Set SQLite header bytes 18/19 (write/read format versions) to 1 on the
/// mirrored page 1 so SQLite treats the mirror as rollback-journal mode and
/// never creates `-wal`/`-shm` sidecars beside it.
fn normalize_mirror_page1(profile: CipherProfile, page_no: u32, mut plain: Vec<u8>) -> Vec<u8> {
    let _ = profile;
    if page_no == 1 && plain.len() >= PAGE_SIZE {
        plain[18] = 1;
        plain[19] = 1;
    }
    plain
}

/// Remove `-wal` / `-shm` sidecars beside a mirror file (zero-sidecar trick).
fn remove_mirror_sidecars(mirror_path: &Path) {
    let mut wal = mirror_path.as_os_str().to_os_string();
    wal.push("-wal");
    let _ = std::fs::remove_file(PathBuf::from(wal));
    let mut shm = mirror_path.as_os_str().to_os_string();
    shm.push("-shm");
    let _ = std::fs::remove_file(PathBuf::from(shm));
}

#[cfg(unix)]
fn ensure_private_dir(dir: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn ensure_private_dir(dir: &Path) -> Result<(), std::io::Error> {
    std::fs::create_dir_all(dir)
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> Result<File, std::io::Error> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .read(true)
        .mode(0o600)
        .open(path)
}

#[cfg(not(unix))]
fn create_private_file(path: &Path) -> Result<File, std::io::Error> {
    OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .read(true)
        .open(path)
}

#[cfg(unix)]
fn set_private_file(path: &Path) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn set_private_file(_path: &Path) -> Result<(), std::io::Error> {
    Ok(())
}

/// A set of mirrors keyed by logical database name (e.g. `messages.db`,
/// `im.db`, `contact.db`), together with their refresh orchestration.
pub struct MirrorSet {
    workspace_dir: PathBuf,
    profile: CipherProfile,
    key: [u8; 32],
    mirrors: Mutex<HashMap<String, std::sync::Arc<SqlCipherMirror>>>,
}

impl MirrorSet {
    pub fn new(workspace_dir: &Path, profile: CipherProfile, key: [u8; 32]) -> Result<Self, MirrorError> {
        ensure_private_dir(workspace_dir)?;
        Ok(Self {
            workspace_dir: workspace_dir.to_path_buf(),
            profile,
            key,
            mirrors: Mutex::new(HashMap::new()),
        })
    }

    pub fn profile(&self) -> CipherProfile {
        self.profile
    }

    pub fn workspace_dir(&self) -> &Path {
        &self.workspace_dir
    }

    /// Get (or create) the mirror for one source db path.
    pub fn mirror_for(&self, source_db: &Path) -> Result<std::sync::Arc<SqlCipherMirror>, MirrorError> {
        let name = source_db
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("db")
            .to_string();
        let mut map = self
            .mirrors
            .lock()
            .map_err(|_| MirrorError::Transient(TransientMirrorError("mirror set poisoned".into())))?;
        if let Some(existing) = map.get(&name) {
            if existing.source_db() == source_db {
                return Ok(existing.clone());
            }
            // A different source path for the same db name: replace.
            let mirror = std::sync::Arc::new(SqlCipherMirror::new(
                &self.workspace_dir,
                source_db,
                self.profile,
                self.key,
            )?);
            map.insert(name, mirror.clone());
            return Ok(mirror);
        }
        let mirror = std::sync::Arc::new(SqlCipherMirror::new(
            &self.workspace_dir,
            source_db,
            self.profile,
            self.key,
        )?);
        map.insert(name, mirror.clone());
        Ok(mirror)
    }

    /// Refresh every mirror in the set.
    pub fn refresh_all(&self) -> Vec<(String, Result<RefreshOutcome, MirrorError>)> {
        let mirrors: Vec<(String, std::sync::Arc<SqlCipherMirror>)> = match self.mirrors.lock() {
            Ok(map) => map.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            Err(_) => return Vec::new(),
        };
        let mut out = Vec::new();
        for (name, mirror) in mirrors {
            out.push((name, mirror.refresh()));
        }
        out
    }

    /// The mirror for a logical db name (e.g. "messages.db"), if created.
    pub fn get(&self, name: &str) -> Option<std::sync::Arc<SqlCipherMirror>> {
        self.mirrors.lock().ok().and_then(|m| m.get(name).cloned())
    }
}
