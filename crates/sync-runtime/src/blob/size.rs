//! Byte counts for a single v2 envelope. Keep the file limit, transfer
//! progress and memory reservation independent of the host buffer width.
use crate::crypto::encrypted_blob_size;
use serde::Deserialize;

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sizes {
    pub stored_bytes: u64,
    pub plaintext_bytes: f64,
}

/// File metadata may describe more than 4 GiB even on 32-bit Wasm.
pub fn sizes(plaintext_bytes: f64) -> Sizes {
    Sizes {
        plaintext_bytes,
        stored_bytes: plaintext_bytes as u64 + encrypted_blob_size(0) as u64,
    }
}

impl Sizes {
    /// Allow for plaintext, ciphertext, the envelope and an HTTP body copy.
    pub(crate) fn upload_working_bytes(&self) -> f64 {
        self.plaintext_bytes + 3.0 * self.stored_bytes as f64
    }
}

/// Progress only. A short header still fails authentication in the decoder.
pub(crate) fn plaintext_hint(stored: f64) -> f64 {
    (stored - encrypted_blob_size(0) as f64).max(0.0)
}

/// Reserve for the envelope, plaintext and a copy.
pub fn download_working_bytes(stored: f64) -> f64 {
    3.0 * stored
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_file_estimates_agree_in_both_directions() {
        for plaintext in [0, 1, 64, (1u64 << 32) + 17] {
            let size = sizes(plaintext as f64);
            assert_eq!(size.stored_bytes, plaintext + 33);
            let stored = size.stored_bytes as f64;
            assert_eq!(plaintext_hint(stored), size.plaintext_bytes);
            assert_eq!(download_working_bytes(stored), 3.0 * stored);
            assert_eq!(
                size.upload_working_bytes(),
                size.plaintext_bytes + 3.0 * stored
            );
        }
        assert_eq!(plaintext_hint(32.0), 0.0);
    }
}
