//! Pure-Rust SQLCipher page decryption + incremental read-only WAL mirror
//! engine for One Persona v2.
//!
//! - [`crypto`] — page cipher for the Demo-IM and WeChat-4 profiles
//! - [`wal`] — SQLite WAL parsing, checksums and hermetic fixture builders
//! - [`mirror`] — `SqlCipherMirror` / `MirrorSet`: private plaintext mirrors,
//!   atomic rebuilds, incremental WAL frame application
//! - [`keys`] — `keys.json` loader (flat or nested shape)

pub mod crypto;
pub mod keys;
pub mod mirror;
pub mod wal;

pub use crypto::{
    decrypt_page, verify_page1, CipherError, CipherProfile, IV_SIZE, KEY_SIZE, PAGE_SIZE,
    SALT_SIZE, SQLITE_HEADER,
};
#[cfg(any(test, feature = "test-util"))]
pub use crypto::encrypt_page;
pub use keys::{KeyError, KeyStore};
pub use mirror::{
    MirrorError, MirrorSet, RefreshOutcome, SqlCipherMirror, TransientMirrorError, WALResetError,
};
pub use wal::{
    parse_frames_from, parse_wal, wal_checksum, ParsedWal, WalError, WalFrame, WalFrameHeader,
    WalHeader, WAL_FRAME_HEADER_SIZE, WAL_HEADER_SIZE, WAL_MAGICS,
};
#[cfg(any(test, feature = "test-util"))]
pub use wal::{build_frame, encrypt_db, make_page1};

/// Hermetic test utility: encrypt a plaintext SQLite database + plaintext WAL
/// into SQLCipher `(db, wal)` bytes for a profile. Intended for tests and
/// fixture builders (`test-util` feature); never used on the read path.
#[cfg(any(test, feature = "test-util"))]
pub fn encrypt_db_and_wal(
    profile: CipherProfile,
    key: &[u8],
    plain_db: &[u8],
    plain_wal: &[u8],
) -> (Vec<u8>, Vec<u8>) {
    let enc_db = encrypt_db(profile, key, plain_db).expect("encrypt_db");
    if plain_wal.len() < WAL_HEADER_SIZE {
        return (enc_db, Vec::new());
    }
    let header = match WalHeader::parse(&plain_wal[..WAL_HEADER_SIZE]) {
        Ok(h) => h,
        Err(_) => return (enc_db, Vec::new()),
    };
    let parsed = match parse_wal(plain_wal) {
        Ok(Some(p)) => p,
        _ => return (enc_db, Vec::new()),
    };
    let mut enc_wal = header.to_bytes().to_vec();
    let mut ck = (header.checksum1, header.checksum2);
    for frame in &parsed.committed {
        match build_frame(
            profile,
            key,
            header.magic,
            frame.header.page_no,
            frame.header.db_size,
            header.salt1,
            header.salt2,
            &frame.page,
            ck,
        ) {
            Ok((fb, next)) => {
                enc_wal.extend_from_slice(&fb);
                ck = next;
            }
            Err(_) => break,
        }
    }
    (enc_db, enc_wal)
}
