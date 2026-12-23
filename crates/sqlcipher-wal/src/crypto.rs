//! Pure-Rust SQLCipher page cipher for the two One Persona v2 source profiles.
//!
//! No FFI, no CommonCrypto: AES-256-CBC (no padding), HMAC-SHA512 and
//! PBKDF2-HMAC-SHA512 are all implemented with audited RustCrypto crates so
//! the engine is byte-for-byte portable on macOS and Linux.
//!
//! Layout constants (verified from im-shadow):
//! - `PAGE_SIZE = 4096`, `SALT_SIZE = 16`, `IV_SIZE = 16`, `KEY_SIZE = 32`
//!
//! The WAL container (header + frame headers + frame checksums) is plain
//! SQLite WAL; only the page payload of each frame is SQLCipher-encrypted
//! with the same page cipher as the main database (page number taken from the
//! frame header). That is the layout this engine parses and that the
//! `encrypt_db_and_wal` test helper produces.

use aes::Aes256;
use cbc::cipher::block_padding::NoPadding;
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use hmac::{Hmac, Mac};
use sha2::Sha512;


pub const PAGE_SIZE: usize = 4096;
pub const SALT_SIZE: usize = 16;
pub const IV_SIZE: usize = 16;
pub const KEY_SIZE: usize = 32;

/// The SQLite database file header magic (16 bytes).
pub const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// Cipher profile of a logical source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CipherProfile {
    /// Lark profile (the Demo IM source, "lark"): 16-byte reserve (IV at `page[4080..4096]`,
    /// HMAC disabled).
    Lark,
    /// WeChat 4 profile: 80-byte reserve (IV at `page[4016..4032]`,
    /// HMAC-SHA512 at `page[4032..4096]`).
    WeChat4,
}

impl CipherProfile {
    /// Reserved bytes at the end of every encrypted page (IV + optional HMAC).
    pub fn reserve_size(self) -> usize {
        match self {
            CipherProfile::Lark => 16,
            CipherProfile::WeChat4 => 80,
        }
    }

    /// Offset of the 16-byte IV inside a page.
    pub fn iv_offset(self) -> usize {
        match self {
            CipherProfile::Lark => PAGE_SIZE - 16,
            CipherProfile::WeChat4 => PAGE_SIZE - 80,
        }
    }

    /// Offset of the 64-byte HMAC (WeChat4 only).
    pub fn hmac_offset(self) -> Option<usize> {
        match self {
            CipherProfile::Lark => None,
            CipherProfile::WeChat4 => Some(PAGE_SIZE - 64),
        }
    }

    /// Byte range `[start, end)` of the ciphertext for a page of `page_no`.
    ///
    /// Page 1 keeps the 16-byte SQLite header clear at `[0..16)`; all other
    /// pages have no clear prefix.
    fn cipher_range(self, page_no: u32) -> (usize, usize) {
        let start = if page_no == 1 { SALT_SIZE } else { 0 };
        (start, self.iv_offset())
    }
}

#[cfg(any(test, feature = "test-util"))]
type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;
type HmacSha512 = Hmac<Sha512>;

#[derive(Debug, thiserror::Error)]
pub enum CipherError {
    #[error("invalid key length: expected {KEY_SIZE} bytes, got {0}")]
    InvalidKey(usize),
    #[error("invalid page buffer length: expected {PAGE_SIZE} bytes, got {0}")]
    InvalidPage(usize),
    #[error("page {page_no} failed authentication / header verification")]
    PageVerifyFailed { page_no: u32 },
    #[error("cipher error: {0}")]
    Crypto(String),
}

fn check_key(key: &[u8]) -> Result<[u8; KEY_SIZE], CipherError> {
    if key.len() != KEY_SIZE {
        return Err(CipherError::InvalidKey(key.len()));
    }
    let mut k = [0u8; KEY_SIZE];
    k.copy_from_slice(key);
    Ok(k)
}

fn decrypt_blocks(key: &[u8; KEY_SIZE], iv: &[u8; IV_SIZE], data: &[u8]) -> Result<Vec<u8>, CipherError> {
    let mut buf = data.to_vec();
    let decryptor = Aes256CbcDec::new(key.into(), iv.into());
    let out = decryptor
        .decrypt_padded_mut::<NoPadding>(&mut buf)
        .map_err(|e| CipherError::Crypto(e.to_string()))?;
    Ok(out.to_vec())
}

#[cfg(any(test, feature = "test-util"))]
fn encrypt_blocks(key: &[u8; KEY_SIZE], iv: &[u8; IV_SIZE], plain: &[u8]) -> Result<Vec<u8>, CipherError> {
    let mut buf = plain.to_vec();
    let encryptor = Aes256CbcEnc::new(key.into(), iv.into());
    let out = encryptor
        .encrypt_padded_mut::<NoPadding>(&mut buf, plain.len())
        .map_err(|e| CipherError::Crypto(e.to_string()))?;
    Ok(out.to_vec())
}

/// HMAC-SHA512 (WeChat4 page 1 verification): PBKDF2-HMAC-SHA512(key, salt, 2, 32)
/// then HMAC-SHA512(mac_key, page1[16..hmac_offset] || page_no.to_le_bytes()).
fn wechat4_mac(key: &[u8; KEY_SIZE], page: &[u8], page_no: u32) -> [u8; 64] {
    let hmac_offset = CipherProfile::WeChat4.hmac_offset().unwrap();
    let mut mac_salt = [0u8; SALT_SIZE];
    for i in 0..SALT_SIZE {
        mac_salt[i] = page[i] ^ 0x3a;
    }
    let mut mac_key = [0u8; KEY_SIZE];
    pbkdf2::pbkdf2_hmac::<Sha512>(key, &mac_salt, 2, &mut mac_key);
    let mut mac = <HmacSha512 as Mac>::new_from_slice(&mac_key).expect("HMAC accepts any key length");
    mac.update(&page[SALT_SIZE..hmac_offset]);
    mac.update(&page_no.to_le_bytes());
    let result = mac.finalize().into_bytes();
    let mut out = [0u8; 64];
    out.copy_from_slice(&result);
    out
}

/// Verify page 1 of a SQLCipher database (or WAL frame 1) for a profile.
///
/// - Lark: decrypt `page[16..4080]` with IV `page[4080..4096]` and verify the
///   decrypted header bytes: `plain[0] == 0x10 && plain[1] == 0x00 &&
///   (1..=3).contains(&plain[2]) && (1..=3).contains(&plain[3])`.
/// - WeChat4: verify the HMAC-SHA512 at `page[4032..4096]`.
pub fn verify_page1(profile: CipherProfile, key: &[u8], page: &[u8]) -> bool {
    if key.len() != KEY_SIZE || page.len() != PAGE_SIZE {
        return false;
    }
    let key = match check_key(key) {
        Ok(k) => k,
        Err(_) => return false,
    };
    match profile {
        CipherProfile::Lark => {
            let iv: [u8; IV_SIZE] = page[4080..4096].try_into().unwrap();
            let plain = match decrypt_blocks(&key, &iv, &page[16..4080]) {
                Ok(p) => p,
                Err(_) => return false,
            };
            plain.len() >= 4
                && plain[0] == 0x10
                && plain[1] == 0x00
                && (1..=3).contains(&plain[2])
                && (1..=3).contains(&plain[3])
        }
        CipherProfile::WeChat4 => {
            let expected = wechat4_mac(&key, page, 1);
            let actual = &page[4032..4096];
            // Constant-time compare.
            let mut diff = 0u8;
            for i in 0..64 {
                diff |= expected[i] ^ actual[i];
            }
            diff == 0
        }
    }
}

/// Decrypt one SQLCipher page into a plaintext `PAGE_SIZE` SQLite page.
///
/// - Page 1: `SQLite format 3\0 || plain || [0u8; reserve]`
/// - Page N: `plain || [0u8; reserve]`
pub fn decrypt_page(profile: CipherProfile, key: &[u8], page_no: u32, page: &[u8]) -> Result<Vec<u8>, CipherError> {
    if page.len() != PAGE_SIZE {
        return Err(CipherError::InvalidPage(page.len()));
    }
    let key = check_key(key)?;
    let reserve = profile.reserve_size();
    let iv_offset = profile.iv_offset();
    let (start, end) = profile.cipher_range(page_no);
    if end <= start || end - start > PAGE_SIZE {
        return Err(CipherError::Crypto("invalid cipher range".into()));
    }
    let iv: [u8; IV_SIZE] = page[iv_offset..iv_offset + IV_SIZE].try_into().unwrap();
    let plain = decrypt_blocks(&key, &iv, &page[start..end])?;
    let mut out = vec![0u8; PAGE_SIZE];
    if page_no == 1 {
        out[0..16].copy_from_slice(SQLITE_HEADER);
        let dst_start = 16;
        let dst_end = dst_start + plain.len();
        out[dst_start..dst_end].copy_from_slice(&plain);
        // trailing reserve bytes stay zero
        if dst_end + reserve != PAGE_SIZE {
            return Err(CipherError::Crypto("page 1 layout mismatch".into()));
        }
    } else {
        out[0..plain.len()].copy_from_slice(&plain);
        if plain.len() + reserve != PAGE_SIZE {
            return Err(CipherError::Crypto("page layout mismatch".into()));
        }
    }
    Ok(out)
}

/// Encrypt a plaintext SQLite page into a SQLCipher page (used by tests and
/// the hermetic fixture builders; not used on the read path).
#[cfg(any(test, feature = "test-util"))]
pub fn encrypt_page(profile: CipherProfile, key: &[u8], page_no: u32, plain_page: &[u8]) -> Result<Vec<u8>, CipherError> {
    if plain_page.len() != PAGE_SIZE {
        return Err(CipherError::InvalidPage(plain_page.len()));
    }
    let key = check_key(key)?;
    let iv_offset = profile.iv_offset();
    // Deterministic IV derived from the plaintext so hermetic fixtures are
    // reproducible: first 16 bytes of SHA-512(page_no || plaintext).
    use sha2::Digest;
    let mut hasher = Sha512::new();
    hasher.update(page_no.to_le_bytes());
    hasher.update(plain_page);
    let digest = hasher.finalize();
    let iv: [u8; IV_SIZE] = digest[0..IV_SIZE].try_into().unwrap();

    let mut out = vec![0u8; PAGE_SIZE];
    let (start, end) = profile.cipher_range(page_no);
    let plain = if page_no == 1 {
        &plain_page[SALT_SIZE..SALT_SIZE + (end - start)]
    } else {
        &plain_page[0..(end - start)]
    };
    let cipher = encrypt_blocks(&key, &iv, plain)?;
    if page_no == 1 {
        out[0..16].copy_from_slice(&plain_page[0..16]);
    }
    out[start..end].copy_from_slice(&cipher);
    out[iv_offset..iv_offset + IV_SIZE].copy_from_slice(&iv);
    if profile == CipherProfile::WeChat4 {
        let mac = wechat4_mac(&key, &out, page_no);
        out[4032..4096].copy_from_slice(&mac);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_plain_page1() -> Vec<u8> {
        let mut page = vec![0u8; PAGE_SIZE];
        page[0..16].copy_from_slice(SQLITE_HEADER);
        page[16] = 0x10;
        page[17] = 0x00;
        page[18] = 2; // write version
        page[19] = 2; // read version
        page[20] = 0x00;
        page[21] = 0x10; // page size 4096
        page[100] = 0xAB;
        page[4095] = 0xCD;
        page
    }

    #[test]
    fn lark_roundtrip_and_verify() {
        let key = [0x11u8; KEY_SIZE];
        let plain = make_plain_page1();
        let enc = encrypt_page(CipherProfile::Lark, &key, 1, &plain).unwrap();
        assert_eq!(enc.len(), PAGE_SIZE);
        // Plain page-1 header bytes are copied verbatim.
        assert_eq!(&enc[0..16], SQLITE_HEADER);
        let dec = decrypt_page(CipherProfile::Lark, &key, 1, &enc).unwrap();
        // Page 1 keeps the SQLite header and the [16..4080] payload; the
        // trailing 16-byte reserve is zeroed in the plaintext mirror page.
        assert_eq!(&dec[0..4080], &plain[0..4080]);
        assert_eq!(&dec[4080..], &[0u8; 16][..]);
        assert!(verify_page1(CipherProfile::Lark, &key, &enc));
        // Wrong key fails verify.
        let wrong = [0x22u8; KEY_SIZE];
        assert!(!verify_page1(CipherProfile::Lark, &wrong, &enc));

        // Page N roundtrip
        let mut plain_n = vec![0x55u8; PAGE_SIZE];
        plain_n[0] = 0x99;
        let enc_n = encrypt_page(CipherProfile::Lark, &key, 7, &plain_n).unwrap();
        let dec_n = decrypt_page(CipherProfile::Lark, &key, 7, &enc_n).unwrap();
        assert_eq!(dec_n[..PAGE_SIZE - 16], plain_n[..PAGE_SIZE - 16]);
        assert_eq!(&dec_n[PAGE_SIZE - 16..], &vec![0u8; 16][..]);
        assert!(!verify_page1(CipherProfile::Lark, &key, &enc_n));
    }

    #[test]
    fn wechat4_roundtrip_and_verify() {
        let key = [0x33u8; KEY_SIZE];
        let plain = make_plain_page1();
        let enc = encrypt_page(CipherProfile::WeChat4, &key, 1, &plain).unwrap();
        assert!(verify_page1(CipherProfile::WeChat4, &key, &enc));
        assert!(!verify_page1(CipherProfile::WeChat4, &[0x44u8; KEY_SIZE], &enc));
        let dec = decrypt_page(CipherProfile::WeChat4, &key, 1, &enc).unwrap();
        assert_eq!(&dec[0..4016], &plain[0..4016]);
        assert_eq!(&dec[4016..], &[0u8; 80][..]);

        let plain_n = vec![0x66u8; PAGE_SIZE];
        let enc_n = encrypt_page(CipherProfile::WeChat4, &key, 3, &plain_n).unwrap();
        let dec_n = decrypt_page(CipherProfile::WeChat4, &key, 3, &enc_n).unwrap();
        assert_eq!(dec_n[..PAGE_SIZE - 80], plain_n[..PAGE_SIZE - 80]);
    }

    #[test]
    fn rejects_bad_lengths() {
        assert!(matches!(
            decrypt_page(CipherProfile::Lark, &[0u8; 5], 1, &[0u8; PAGE_SIZE]),
            Err(CipherError::InvalidKey(_))
        ));
        assert!(matches!(
            decrypt_page(CipherProfile::Lark, &[0u8; KEY_SIZE], 1, &[0u8; 100]),
            Err(CipherError::InvalidPage(_))
        ));
    }
}
