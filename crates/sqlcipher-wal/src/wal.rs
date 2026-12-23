//! SQLite WAL (write-ahead log) parsing, checksums and hermetic fixture
//! builders for encrypted SQLCipher databases.
//!
//! WAL layout (plain, unencrypted container):
//! - 32-byte header: magic, format version, page size, checkpoint sequence,
//!   salt-1, salt-2, checksum-1, checksum-2 (all big-endian u32).
//! - Frames: 24-byte frame header (page number, db size after commit, salt-1,
//!   salt-2, checksum-1, checksum-2) followed by one encrypted page.
//!
//! Only the page payload of a frame is SQLCipher-encrypted (using the page
//! number from the frame header); the header and frame headers are plain.

#[cfg(any(test, feature = "test-util"))]
use crate::crypto::{encrypt_page, CipherProfile, SQLITE_HEADER};
use crate::crypto::{CipherError, PAGE_SIZE};

pub const WAL_HEADER_SIZE: usize = 32;
pub const WAL_FRAME_HEADER_SIZE: usize = 24;
/// The two SQLite WAL magic numbers (checksum word order: LE / BE words).
pub const WAL_MAGICS: [u32; 2] = [0x377F_0682, 0x377F_0683];
pub const WAL_FORMAT_VERSION: u32 = 3007000;

#[derive(Debug, thiserror::Error)]
pub enum WalError {
    #[error("WAL header invalid: {0}")]
    Header(String),
    #[error("WAL frame {frame} invalid: {msg}")]
    Frame { frame: u64, msg: String },
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("crypto error: {0}")]
    Crypto(#[from] CipherError),
}

/// WAL header parsed from the 32-byte plain header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WalHeader {
    pub magic: u32,
    pub version: u32,
    pub page_size: u32,
    pub checkpoint_seq: u32,
    pub salt1: u32,
    pub salt2: u32,
    pub checksum1: u32,
    pub checksum2: u32,
}

impl WalHeader {
    pub fn parse(bytes: &[u8]) -> Result<Self, WalError> {
        if bytes.len() < WAL_HEADER_SIZE {
            return Err(WalError::Header(format!(
                "too short: {} bytes",
                bytes.len()
            )));
        }
        let be = |off: usize| u32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
        let magic = be(0);
        if !WAL_MAGICS.contains(&magic) {
            return Err(WalError::Header(format!("bad magic {magic:#010x}")));
        }
        let page_size = be(8);
        if page_size as usize != PAGE_SIZE {
            return Err(WalError::Header(format!(
                "unsupported page size {page_size} (expected {PAGE_SIZE})"
            )));
        }
        let header = Self {
            magic,
            version: be(4),
            page_size,
            checkpoint_seq: be(12),
            salt1: be(16),
            salt2: be(20),
            checksum1: be(24),
            checksum2: be(28),
        };
        let (c0, c1) = wal_checksum(header.magic, &bytes[0..24], (0, 0));
        if (c0, c1) != (header.checksum1, header.checksum2) {
            return Err(WalError::Header("header checksum mismatch".into()));
        }
        Ok(header)
    }

    pub fn to_bytes(&self) -> [u8; WAL_HEADER_SIZE] {
        let mut out = [0u8; WAL_HEADER_SIZE];
        let mut put = |off: usize, v: u32| out[off..off + 4].copy_from_slice(&v.to_be_bytes());
        put(0, self.magic);
        put(4, self.version);
        put(8, self.page_size);
        put(12, self.checkpoint_seq);
        put(16, self.salt1);
        put(20, self.salt2);
        put(24, self.checksum1);
        put(28, self.checksum2);
        out
    }

    /// Build a valid header (computing checksums) for the hermetic fixtures.
    pub fn build(magic: u32, page_size: u32, salt1: u32, salt2: u32, checkpoint_seq: u32) -> Self {
        let mut header = Self {
            magic,
            version: WAL_FORMAT_VERSION,
            page_size,
            checkpoint_seq,
            salt1,
            salt2,
            checksum1: 0,
            checksum2: 0,
        };
        let mut raw = header.to_bytes();
        let (c0, c1) = wal_checksum(header.magic, &raw[0..24], (0, 0));
        header.checksum1 = c0;
        header.checksum2 = c1;
        raw[24..28].copy_from_slice(&c0.to_be_bytes());
        raw[28..32].copy_from_slice(&c1.to_be_bytes());
        header
    }
}

/// One parsed WAL frame header (24 plain bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WalFrameHeader {
    pub page_no: u32,
    /// Database size in pages after commit (0 for non-commit frames).
    pub db_size: u32,
    pub salt1: u32,
    pub salt2: u32,
    pub checksum1: u32,
    pub checksum2: u32,
}

impl WalFrameHeader {
    pub fn parse(bytes: &[u8]) -> Result<Self, WalError> {
        if bytes.len() < WAL_FRAME_HEADER_SIZE {
            return Err(WalError::Frame {
                frame: 0,
                msg: format!("frame header too short: {} bytes", bytes.len()),
            });
        }
        let be = |off: usize| u32::from_be_bytes(bytes[off..off + 4].try_into().unwrap());
        Ok(Self {
            page_no: be(0),
            db_size: be(4),
            salt1: be(8),
            salt2: be(12),
            checksum1: be(16),
            checksum2: be(20),
        })
    }

    pub fn to_bytes(&self) -> [u8; WAL_FRAME_HEADER_SIZE] {
        let mut out = [0u8; WAL_FRAME_HEADER_SIZE];
        let mut put = |off: usize, v: u32| out[off..off + 4].copy_from_slice(&v.to_be_bytes());
        put(0, self.page_no);
        put(4, self.db_size);
        put(8, self.salt1);
        put(12, self.salt2);
        put(16, self.checksum1);
        put(20, self.checksum2);
        out
    }
}

/// SQLite WAL checksum over `data` (must be a multiple of 8 bytes), continuing
/// from `init`.
///
/// For magic `0x377F0682` the checksum is computed over little-endian 32-bit
/// words; for `0x377F0683` over big-endian words. Result is `(s0, s1)`.
pub fn wal_checksum(magic: u32, data: &[u8], init: (u32, u32)) -> (u32, u32) {
    debug_assert_eq!(data.len() % 8, 0);
    // Magic 0x377F0682 -> little-endian 32-bit words; 0x377F0683 -> big-endian.
    let big_endian_words = magic == WAL_MAGICS[1];
    let word = |off: usize| -> u32 {
        let bytes: [u8; 4] = data[off..off + 4].try_into().unwrap();
        if big_endian_words {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        }
    };
    let mut s1 = init.0;
    let mut s2 = init.1;
    let mut i = 0;
    while i + 8 <= data.len() {
        // Mirrors SQLite's walChecksumBytes loop:
        //   s1 += w0 + s2;  s2 += w1 + s1;
        s1 = s1.wrapping_add(word(i)).wrapping_add(s2);
        s2 = s2.wrapping_add(word(i + 4)).wrapping_add(s1);
        i += 8;
    }
    (s1, s2)
}

/// A committed frame candidate: one page within the WAL.
#[derive(Debug, Clone)]
pub struct WalFrame {
    /// Byte offset of the frame header inside the WAL file.
    pub offset: u64,
    pub header: WalFrameHeader,
    /// Raw (still encrypted) page bytes.
    pub page: Vec<u8>,
}

/// Parsed WAL state: the committed prefix only.
#[derive(Debug, Clone)]
pub struct ParsedWal {
    pub header: WalHeader,
    pub committed: Vec<WalFrame>,
    /// Size in pages after the last commit frame (0 when there is none).
    pub db_size_pages: u32,
    /// Byte offset just past the last committed frame.
    pub committed_end_offset: u64,
    /// True when frames were ignored because of a salt mismatch (WAL reset).
    pub salt_mismatch: bool,
}

/// Parse frames starting at `start_offset` (a frame boundary) using the WAL
/// `header` and the running `start_checksum` from the previous frame.
///
/// Returns the frames from `start_offset` up to the last commit frame
/// (`db_size != 0`), the byte offset past that commit, the resulting database
/// size in pages, the checksum state **at that commit frame** (so the next
/// incremental refresh resumes from the committed prefix, not from trailing
/// uncommitted frames), whether a salt mismatch (WAL reset) was seen, and the
/// offset scanned up to.
///
/// Trailing frames that fail checksum (a corrupt or partially-written frame
/// after the last commit — SQLite WAL recovery semantics) end the scan: the
/// valid committed prefix before them is returned. If no new committed frame
/// was parsed before the corrupt frame, `salt_mismatch` is set so callers
/// rebuild from scratch. A corrupt frame that is *followed* by a commit is a
/// hard `WalError::Frame` (a mid-log corruption, not a trailing partial write).
#[allow(clippy::type_complexity)]
pub fn parse_frames_from(
    bytes: &[u8],
    header: &WalHeader,
    start_offset: usize,
    start_checksum: (u32, u32),
) -> Result<(Vec<WalFrame>, u64, u32, (u32, u32), bool, usize), WalError> {
    let frame_size = WAL_FRAME_HEADER_SIZE + PAGE_SIZE;
    let mut checksum = start_checksum;
    let mut frames: Vec<WalFrame> = Vec::new();
    let mut committed_len = 0usize;
    let mut committed_end_offset = start_offset as u64;
    let mut db_size_pages = 0u32;
    let mut committed_checksum = start_checksum;
    let mut salt_mismatch = false;
    let mut corrupt_frame = false;
    let mut pos = start_offset;
    while pos + frame_size <= bytes.len() {
        let frame_index = frames.len() as u64;
        let frame_header_bytes = &bytes[pos..pos + WAL_FRAME_HEADER_SIZE];
        let frame_header = WalFrameHeader::parse(frame_header_bytes)?;
        if frame_header.salt1 != header.salt1 || frame_header.salt2 != header.salt2 {
            salt_mismatch = true;
            break;
        }
        let page = &bytes[pos + WAL_FRAME_HEADER_SIZE..pos + frame_size];
        // SQLite checksums the frame header bytes 0..8 (page number + db size)
        // followed by the page data (the salts at 8..16 are NOT covered).
        let mut buffer = Vec::with_capacity(8 + PAGE_SIZE);
        buffer.extend_from_slice(&frame_header_bytes[0..8]);
        buffer.extend_from_slice(page);
        let (c0, c1) = wal_checksum(header.magic, &buffer, checksum);
        if (c0, c1) != (frame_header.checksum1, frame_header.checksum2) {
            // A frame failing checksum ends the valid prefix (partial write).
            // If a later frame is a valid commit, this is mid-log corruption
            // rather than a trailing partial frame -> hard error.
            let later_commit = later_frame_commits(bytes, pos + frame_size, header);
            if later_commit {
                return Err(WalError::Frame {
                    frame: frame_index,
                    msg: "frame checksum mismatch".into(),
                });
            }
            corrupt_frame = true;
            break;
        }
        checksum = (c0, c1);
        frames.push(WalFrame {
            offset: pos as u64,
            header: frame_header,
            page: page.to_vec(),
        });
        if frame_header.db_size != 0 {
            committed_len = frames.len();
            committed_end_offset = (pos + frame_size) as u64;
            db_size_pages = frame_header.db_size;
            committed_checksum = checksum;
        }
        pos += frame_size;
    }
    let scanned_to = pos;
    frames.truncate(committed_len);
    // A corrupt frame with no new committed frame before it: signal a reset so
    // the caller falls back to a full rebuild (the committed prefix did not
    // advance, so incremental application cannot make progress).
    if corrupt_frame && committed_len == 0 {
        salt_mismatch = true;
    }
    Ok((
        frames,
        committed_end_offset,
        db_size_pages,
        committed_checksum,
        salt_mismatch,
        scanned_to,
    ))
}

/// True if any complete frame at or after `from` has the header salt generation
/// and a non-zero `db_size` (a commit marker).
fn later_frame_commits(bytes: &[u8], from: usize, header: &WalHeader) -> bool {
    let frame_size = WAL_FRAME_HEADER_SIZE + PAGE_SIZE;
    let mut pos = from;
    while pos + frame_size <= bytes.len() {
        let fh = match WalFrameHeader::parse(&bytes[pos..pos + WAL_FRAME_HEADER_SIZE]) {
            Ok(fh) => fh,
            Err(_) => return false,
        };
        if fh.salt1 != header.salt1 || fh.salt2 != header.salt2 {
            return false;
        }
        if fh.db_size != 0 {
            return true;
        }
        pos += frame_size;
    }
    false
}

/// Parse a WAL byte slice and return only the committed prefix (frames up to
/// the last frame whose `db_size != 0`).
///
/// Returns `Ok(None)` when the WAL is empty or too short to contain a header.
pub fn parse_wal(bytes: &[u8]) -> Result<Option<ParsedWal>, WalError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() < WAL_HEADER_SIZE {
        return Err(WalError::Header("truncated WAL header".into()));
    }
    let header = WalHeader::parse(&bytes[..WAL_HEADER_SIZE])?;
    let (committed, committed_end_offset, db_size_pages, _checksum, salt_mismatch, _scanned) =
        parse_frames_from(
            bytes,
            &header,
            WAL_HEADER_SIZE,
            (header.checksum1, header.checksum2),
        )?;
    Ok(Some(ParsedWal {
        header,
        committed,
        db_size_pages,
        committed_end_offset,
        salt_mismatch,
    }))
}

/// Encrypt one plaintext page into a WAL frame for the given profile.
#[cfg(any(test, feature = "test-util"))]
pub fn build_frame(
    profile: CipherProfile,
    key: &[u8],
    magic: u32,
    page_no: u32,
    db_size: u32,
    salt1: u32,
    salt2: u32,
    plain_page: &[u8],
    prev_checksum: (u32, u32),
) -> Result<(Vec<u8>, (u32, u32)), WalError> {
    let encrypted = encrypt_page(profile, key, page_no, plain_page)?;
    let mut header = WalFrameHeader {
        page_no,
        db_size,
        salt1,
        salt2,
        checksum1: 0,
        checksum2: 0,
    };
    let header_bytes = header.to_bytes();
    let mut buffer = Vec::with_capacity(8 + PAGE_SIZE);
    buffer.extend_from_slice(&header_bytes[0..8]);
    buffer.extend_from_slice(&encrypted);
    let (c0, c1) = wal_checksum(magic, &buffer, prev_checksum);
    header.checksum1 = c0;
    header.checksum2 = c1;
    let mut frame = Vec::with_capacity(WAL_FRAME_HEADER_SIZE + PAGE_SIZE);
    frame.extend_from_slice(&header.to_bytes());
    frame.extend_from_slice(&encrypted);
    Ok((frame, (c0, c1)))
}

/// Encrypt a whole SQLite database (plaintext pages) into SQLCipher pages for
/// a profile. `plain_pages` are full `PAGE_SIZE` pages, page 1 first.
#[cfg(any(test, feature = "test-util"))]
pub fn encrypt_db(profile: CipherProfile, key: &[u8], plain_db: &[u8]) -> Result<Vec<u8>, WalError> {
    if plain_db.len() % PAGE_SIZE != 0 || plain_db.is_empty() {
        return Err(WalError::Header(format!(
            "database length {} is not a positive multiple of page size",
            plain_db.len()
        )));
    }
    let mut out = Vec::with_capacity(plain_db.len());
    for (idx, page) in plain_db.chunks(PAGE_SIZE).enumerate() {
        out.extend_from_slice(&encrypt_page(profile, key, (idx + 1) as u32, page)?);
    }
    Ok(out)
}

/// Hermetic fixture: build a plaintext page-1 header for a SQLite database.
#[cfg(any(test, feature = "test-util"))]
pub fn make_page1(page_count: u32) -> Vec<u8> {
    let mut page = vec![0u8; PAGE_SIZE];
    page[0..16].copy_from_slice(SQLITE_HEADER);
    page[16] = 0x10; // page size 4096 (high byte)
    page[17] = 0x00;
    page[18] = 2; // write version: WAL
    page[19] = 2; // read version: WAL (the mirror rewrites these to 1)
    page[20] = 0; // reserved space per page
    page[21] = 0x10;
    page[24] = 0x01; // file change counter
    page[28] = (page_count >> 24) as u8;
    page[29] = (page_count >> 16) as u8;
    page[30] = (page_count >> 8) as u8;
    page[31] = page_count as u8;
    page
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_roundtrip_and_checksum() {
        let header = WalHeader::build(WAL_MAGICS[0], PAGE_SIZE as u32, 0x11223344, 0x55667788, 1);
        let bytes = header.to_bytes();
        let parsed = WalHeader::parse(&bytes).unwrap();
        assert_eq!(parsed, header);
        let mut bad = bytes;
        bad[10] = 0; // corrupt page size (4096 -> 0)
        assert!(WalHeader::parse(&bad).is_err());
        let mut bad2 = bytes;
        bad2[24] ^= 0xff; // corrupt the header checksum
        assert!(WalHeader::parse(&bad2).is_err());
    }

    #[test]
    fn parses_committed_prefix_only() {
        let key = [0x42u8; 32];
        let magic = WAL_MAGICS[0];
        let header = WalHeader::build(magic, PAGE_SIZE as u32, 7, 9, 0);
        let mut wal = header.to_bytes().to_vec();
        let mut ck = (header.checksum1, header.checksum2);
        // Two committed frames (commit at frame 2) + an uncommitted frame.
        let p1 = make_page1(4);
        let (f1, c1) = build_frame(CipherProfile::Lark, &key, magic, 1, 0, 7, 9, &p1, ck).unwrap();
        wal.extend_from_slice(&f1);
        ck = c1;
        let p2 = vec![2u8; PAGE_SIZE];
        let (f2, c2) = build_frame(CipherProfile::Lark, &key, magic, 2, 4, 7, 9, &p2, ck).unwrap();
        wal.extend_from_slice(&f2);
        ck = c2;
        let p3 = vec![3u8; PAGE_SIZE];
        let (f3, _) = build_frame(CipherProfile::Lark, &key, magic, 3, 0, 7, 9, &p3, ck).unwrap();
        wal.extend_from_slice(&f3);

        let parsed = parse_wal(&wal).unwrap().unwrap();
        assert_eq!(parsed.committed.len(), 2);
        assert_eq!(parsed.db_size_pages, 4);
        assert!(!parsed.salt_mismatch);
        assert_eq!(parsed.committed[0].header.page_no, 1);
        assert_eq!(parsed.committed[1].header.page_no, 2);
    }

    #[test]
    fn detects_salt_reset() {
        let key = [0x42u8; 32];
        let magic = WAL_MAGICS[0];
        let header = WalHeader::build(magic, PAGE_SIZE as u32, 7, 9, 0);
        let mut wal = header.to_bytes().to_vec();
        let p1 = make_page1(2);
        let (f1, _) = build_frame(
            CipherProfile::Lark,
            &key,
            magic,
            1,
            2,
            7,
            9,
            &p1,
            (header.checksum1, header.checksum2),
        )
        .unwrap();
        wal.extend_from_slice(&f1);
        // Append a frame with a different salt generation.
        let header2 = WalHeader::build(magic, PAGE_SIZE as u32, 10, 11, 0);
        let (f2, _) = build_frame(
            CipherProfile::Lark,
            &key,
            magic,
            1,
            2,
            10,
            11,
            &p1,
            (header2.checksum1, header2.checksum2),
        )
        .unwrap();
        wal.extend_from_slice(&f2);
        let parsed = parse_wal(&wal).unwrap().unwrap();
        assert!(parsed.salt_mismatch);
        assert_eq!(parsed.committed.len(), 1);
    }
}
