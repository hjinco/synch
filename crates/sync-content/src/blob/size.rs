//! File lengths, encrypted object lengths and transient memory have separate
//! consumers. Keep host numbers at the edges and v2 envelope math here.
use crate::crypto::encrypted_blob_size;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LogicalBytes(pub f64);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredBytes(pub u64);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WorkingBytes(pub f64);

impl std::ops::AddAssign for WorkingBytes {
    fn add_assign(&mut self, rhs: Self) {
        self.0 += rhs.0;
    }
}

/// Store only the logical length so a v2 estimate cannot pair it with an
/// unrelated ciphertext size.
#[derive(Clone, Debug, PartialEq)]
pub struct WholeV2Sizes(LogicalBytes);

impl WholeV2Sizes {
    pub fn for_upload(plaintext: LogicalBytes) -> Self {
        Self(plaintext)
    }

    pub fn logical(&self) -> LogicalBytes {
        self.0
    }

    /// File metadata can describe more than 4 GiB even on 32-bit Wasm.
    pub fn stored(&self) -> StoredBytes {
        let overhead = encrypted_blob_size(0) as u64;
        StoredBytes((self.logical().0 as u64).saturating_add(overhead))
    }

    /// Allow for plaintext, ciphertext, the envelope and an HTTP body copy.
    pub fn upload_working_bytes(&self) -> WorkingBytes {
        WorkingBytes(self.logical().0 + 3.0 * self.stored().0 as f64)
    }

    /// A progress hint only. A short header still fails authentication.
    pub fn plaintext_hint(stored: StoredBytes) -> LogicalBytes {
        LogicalBytes(stored.0.saturating_sub(encrypted_blob_size(0) as u64) as f64)
    }

    const DOWNLOAD_COPIES: u64 = 3;

    /// A batch may already own earlier envelopes in the same grant.
    pub fn download_limit(remaining: u64) -> StoredBytes {
        StoredBytes(remaining / Self::DOWNLOAD_COPIES)
    }

    /// Reserve for the envelope, plaintext and a copy.
    pub fn download_working_bytes(stored: StoredBytes) -> WorkingBytes {
        WorkingBytes(Self::DOWNLOAD_COPIES as f64 * stored.0 as f64)
    }

    /// Download replay keeps the original journal envelope while reading a copy.
    pub fn journal_read_working_bytes(stored: StoredBytes) -> WorkingBytes {
        WorkingBytes(4.0 * stored.0 as f64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v2_estimates_agree_for_empty_small_and_large_envelopes() {
        for plaintext in [0, 1, 2 << 20, (2 << 20) + 1, (1u64 << 32) + 17, 1 << 40] {
            let logical = LogicalBytes(plaintext as f64);
            let size = WholeV2Sizes::for_upload(logical);
            let stored = StoredBytes(plaintext + 33);
            assert_eq!(size.stored(), stored);
            assert_eq!(WholeV2Sizes::download_limit(3 * stored.0 + 2), stored);
            assert_eq!(WholeV2Sizes::plaintext_hint(stored), logical);
            assert_eq!(
                WholeV2Sizes::download_working_bytes(stored),
                WorkingBytes(3.0 * stored.0 as f64)
            );
            assert_eq!(
                WholeV2Sizes::journal_read_working_bytes(stored),
                WorkingBytes(4.0 * stored.0 as f64)
            );
            assert_eq!(
                size.upload_working_bytes(),
                WorkingBytes(logical.0 + 3.0 * stored.0 as f64)
            );
        }
        assert_eq!(
            WholeV2Sizes::plaintext_hint(StoredBytes(32)),
            LogicalBytes(0.0)
        );
    }
}
