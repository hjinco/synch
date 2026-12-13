//! Whole-file v2 reads and sizing shared by sync, preview and recovery.
//! Only remote callers need a fetcher. File bytes stay in host buffers.

mod size;
pub use size::{LogicalBytes, StoredBytes, WholeV2Sizes, WorkingBytes};

use sync_platform::Crypto;

use crate::crypto::Cipher;

#[allow(async_fn_in_trait)]
pub trait Fetch: crate::ports::Hash {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    async fn download(&self, blob_id: &str) -> Result<Self::Bytes, Self::Error>;
}

pub struct Verified<B> {
    pub bytes: B,
    pub hash: String,
    /// The downloaded envelope, kept only when the caller asked for it.
    pub ciphertext: Option<B>,
}

/// Installation requires a verified payload. Its only constructor is the
/// successful digest check on an authenticated envelope.
pub struct VerifiedContent<B>(B);

impl<B> VerifiedContent<B> {
    pub fn bytes(&self) -> &B {
        &self.0
    }

    pub fn into_bytes(self) -> B {
        self.0
    }
}

/// Decryption authenticates the envelope and its ID. Keep the plaintext
/// private until the digest also matches the expected revision. These two
/// steps run in separate transfer stages during pull.
pub struct Unverified<'a, B> {
    plaintext: B,
    expected: Option<&'a str>,
}

pub async fn decrypt<'a, C: Crypto>(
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
    pub async fn verify<E>(
        self,
        hash: impl AsyncFnOnce(B) -> Result<(String, B), E>,
        mismatch: impl FnOnce() -> E,
    ) -> Result<(String, VerifiedContent<B>), E> {
        let (actual, bytes) = hash(self.plaintext).await?;
        if Some(actual.as_str()) != self.expected {
            return Err(mismatch());
        }
        Ok((actual, VerifiedContent(bytes)))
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
    let (hash, verified) = content
        .verify(|bytes| fetch.hash(bytes), || F::invalid(mismatch))
        .await?;
    Ok(Verified {
        bytes: verified.into_bytes(),
        hash,
        ciphertext,
    })
}
