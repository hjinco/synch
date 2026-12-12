//! Whole-file v2 reads and sizing shared by sync, preview and recovery.
//! Only remote callers need a fetcher. File bytes stay in host buffers.

mod size;
pub(crate) use size::plaintext_hint;
pub use size::{Sizes, download_working_bytes, sizes};

use sync_platform::Crypto;

use crate::crypto::Cipher;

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

/// Decryption authenticates the envelope and its ID. Keep the plaintext
/// private until the digest also matches the expected revision. These two
/// steps run in separate transfer stages during pull.
pub(crate) struct Unverified<'a, B> {
    plaintext: B,
    expected: Option<&'a str>,
}

pub(crate) async fn decrypt<'a, C: Crypto>(
    cipher: &Cipher<C>,
    encrypted: &C::Bytes,
    blob_id: &str,
    expected: Option<&'a str>,
    invalid: impl FnOnce(&str) -> C::Error,
) -> Result<Unverified<'a, C::Bytes>, C::Error> {
    let plaintext = cipher
        .decrypt_blob(encrypted, blob_id)
        .await
        .map_err(|error| error.into_host(invalid))?;
    Ok(Unverified {
        plaintext,
        expected,
    })
}

impl<B> Unverified<'_, B> {
    /// Hashing can transfer ownership to a worker. Only its returned buffer
    /// is valid for installation.
    pub(crate) async fn verify<E>(
        self,
        hash: impl AsyncFnOnce(B) -> Result<(String, B), E>,
        mismatch: impl FnOnce() -> E,
    ) -> Result<(String, B), E> {
        let (actual, bytes) = hash(self.plaintext).await?;
        if Some(actual.as_str()) != self.expected {
            return Err(mismatch());
        }
        Ok((actual, bytes))
    }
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
    let content = decrypt(fetch.cipher(), &encrypted, blob_id, expected, F::invalid).await?;
    // Drop the envelope before hashing unless the caller keeps it.
    let ciphertext = keep_ciphertext.then_some(encrypted);
    let (hash, bytes) = content
        .verify(|bytes| fetch.hash(bytes), || F::invalid(mismatch))
        .await?;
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
    fn verification_uses_the_worker_buffer_and_preserves_hash_errors() {
        let remote = remote("b", b"body");
        let open = || {
            run(decrypt(
                remote.cipher(),
                &remote.blob,
                "b",
                Some("digest"),
                str::to_owned,
            ))
            .unwrap()
        };
        let returned = b"body".to_vec();
        let ptr = returned.as_ptr();
        let (_, bytes) = run(open().verify(
            async |input| {
                assert_eq!(input, returned);
                Ok(("digest".to_owned(), returned))
            },
            || "mismatch",
        ))
        .unwrap();
        assert_eq!(bytes.as_ptr(), ptr);

        let failed = run(open().verify(async |_| Err("worker closed"), || "mismatch"));
        assert_eq!(failed.unwrap_err(), "worker closed");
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
