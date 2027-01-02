//! Whole-file v2 reads and sizing shared by sync, preview and recovery.
//! Only remote callers need a fetcher. File bytes stay in host buffers.

mod reader;
mod size;
pub use reader::{ContentReader, ReadRequest, VerifiedRead};
pub use size::{LogicalBytes, StoredBytes, WholeV2Sizes, WorkingBytes};

use sync_platform::Crypto;

use crate::{
    crypto::Cipher,
    v3::{FileDigest, Id},
};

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

impl<C: Crypto> crate::v3::VaultCipher<'_, C> {
    /// Bind a direct download to the digest authenticated by its revision.
    pub async fn open_direct(
        &self,
        block: crate::v3::Block,
        sealed: &C::Bytes,
    ) -> Result<VerifiedContent<C::Bytes>, crate::crypto::Error<C::Error>> {
        self.open_block(block, sealed).await.map(VerifiedContent)
    }
}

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
        let expected = self.expected;
        self.verify_with(hash, |actual| Some(actual.as_str()) == expected, mismatch)
            .await
    }

    async fn verify_with<D, E>(
        self,
        hash: impl AsyncFnOnce(B) -> Result<(D, B), E>,
        matches: impl FnOnce(&D) -> bool,
        mismatch: impl FnOnce() -> E,
    ) -> Result<(D, VerifiedContent<B>), E> {
        let (actual, bytes) = hash(self.plaintext).await?;
        if !matches(&actual) {
            return Err(mismatch());
        }
        Ok((actual, VerifiedContent(bytes)))
    }
}

/// A whole root in a v3 session carries its own length and optional digest
/// check. Keep the v2 reader's mandatory string hash policy separate.
pub async fn read_retained_whole<C: Crypto>(
    cipher: &Cipher<C>,
    encrypted: &C::Bytes,
    root: Id,
    verifies: impl FnOnce(FileDigest) -> bool,
    invalid: fn(&str) -> C::Error,
) -> Result<(FileDigest, C::Bytes), C::Error> {
    let opened = decrypt(cipher, encrypted, &root.to_string(), None, invalid).await?;
    let (file, content) = opened
        .verify_with(
            async |bytes| Ok((FileDigest::from_buffer(&bytes), bytes)),
            |file| verifies(*file),
            || invalid("Invalid legacy download"),
        )
        .await?;
    Ok((file, content.into_bytes()))
}

/// Fails with `mismatch` unless the plaintext hashes to `expected`.
pub async fn download<F: Fetch>(
    fetch: &F,
    blob_id: &str,
    expected: Option<&str>,
    mismatch: &str,
    keep_ciphertext: bool,
) -> Result<Verified<F::Bytes>, F::Error> {
    let result = ContentReader {
        hold: sync_resources::memory::Hold::current(),
        host: fetch,
        cipher: F::cipher,
        invalid: F::invalid,
    }
    .read(
        ReadRequest {
            reference: crate::ContentRef::WholeV2(blob_id),
            expected_hash: expected,
            retain_ciphertext: |bytes| keep_ciphertext.then_some(bytes),
        },
        async |id| fetch.download(id).await,
        || F::invalid(mismatch),
    )
    .await?;
    Ok(Verified {
        bytes: result.content.into_bytes(),
        hash: result.hash,
        ciphertext: result.ciphertext,
    })
}
