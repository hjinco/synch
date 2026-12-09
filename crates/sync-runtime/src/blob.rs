//! Downloads one remote blob and verifies it against its authenticated hash.
//! Used where no window or transfer log is involved, such as vault config
//! restores and version previews. Bytes stay in host buffers.

use sync_platform::Crypto;

use crate::crypto::{self, Cipher};

#[allow(async_fn_in_trait)]
pub trait Fetch {
    type Error;
    type Bytes: sync_platform::Bytes + Clone;
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    async fn download(&self, blob_id: &str) -> Result<Self::Bytes, Self::Error>;
    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;
}

pub struct Verified<B> {
    pub bytes: B,
    pub hash: String,
    /// The downloaded envelope, kept only when the caller asked for it.
    pub ciphertext: Option<B>,
}

/// Fails with `mismatch` unless the plaintext hashes to `expected`.
pub async fn download<F: Fetch>(
    fetch: &F,
    blob_id: &str,
    expected: Option<&str>,
    mismatch: &str,
    keep_ciphertext: bool,
) -> Result<Verified<F::Bytes>, F::Error> {
    let encrypted = fetch.download(blob_id).await?;
    let plaintext = fetch
        .cipher()
        .decrypt_blob(&encrypted, blob_id)
        .await
        .map_err(|error| match error {
            crypto::Error::Host(error) => error,
            crypto::Error::Format(message) => F::invalid(&message),
        })?;
    // Drop the envelope before hashing unless the caller keeps it.
    let ciphertext = keep_ciphertext.then_some(encrypted);
    let (hash, bytes) = fetch.hash(plaintext).await?;
    if Some(hash.as_str()) != expected {
        return Err(F::invalid(mismatch));
    }
    Ok(Verified {
        bytes,
        hash,
        ciphertext,
    })
}

#[cfg(test)]
pub(crate) mod test_support;

#[cfg(test)]
mod tests {
    use super::{test_support::remote, *};
    use futures_util::FutureExt;

    fn run<F: std::future::Future>(f: F) -> F::Output {
        f.now_or_never().unwrap()
    }

    #[test]
    fn returns_verified_plaintext_and_keeps_the_envelope_only_on_request() {
        let remote = remote("b", b"config");
        let hash = remote
            .hash(b"config".to_vec())
            .now_or_never()
            .unwrap()
            .unwrap()
            .0;
        let kept = run(download(&remote, "b", Some(&hash), "bad", true)).unwrap();
        assert_eq!(kept.bytes, b"config");
        assert_eq!(kept.ciphertext.as_deref(), Some(remote.blob.as_slice()));
        let dropped = run(download(&remote, "b", Some(&hash), "bad", false)).unwrap();
        assert!(dropped.ciphertext.is_none());
    }

    #[test]
    fn rejects_a_hash_mismatch_a_missing_hash_and_another_blob_identity() {
        let remote = remote("b", b"config");
        assert_eq!(
            run(download(&remote, "b", Some("other"), "bad hash", false)).err(),
            Some("bad hash".into())
        );
        assert_eq!(
            run(download(&remote, "b", None, "bad hash", false)).err(),
            Some("bad hash".into())
        );
        assert!(run(download(&remote, "other blob", None, "bad hash", false)).is_err());
    }
}
