//! Authenticate and verify the same reference for previews, installation
//! and replay. Keep source-specific I/O and admission with the caller.
use super::{VerifiedContent, decrypt};
use crate::{
    ContentRef,
    crypto::Cipher,
    ports::{Hash, Stages},
};
use sync_platform::Crypto;

pub struct ReadRequest<'a, Retain> {
    pub reference: ContentRef<&'a str>,
    pub expected_hash: Option<&'a str>,
    /// Choose which envelope bytes to carry through verification. This runs
    /// before hashing. Only cache the returned bytes after the read succeeds.
    pub retain_ciphertext: Retain,
}

pub struct VerifiedRead<B, T> {
    pub content: VerifiedContent<B>,
    pub hash: String,
    pub ciphertext: T,
}

/// The host owns the buffers. Resolve the cipher only after the source and
/// the optional decrypt stage have both admitted the read.
pub struct ContentReader<'a, H: Hash, C: Crypto> {
    pub host: &'a H,
    /// A host worker may keep the decrypted bytes after the reader is cancelled.
    pub hold: sync_resources::memory::Hold,
    pub cipher: fn(&H) -> &Cipher<C>,
    pub invalid: fn(&str) -> H::Error,
}

impl<H: Hash, C: Crypto<Error = H::Error, Bytes = H::Bytes>> ContentReader<'_, H, C> {
    /// Local caches and journals need only the verified plaintext.
    pub async fn read_verified(
        self,
        id: &str,
        hash: &str,
        load: impl AsyncFnOnce(&str) -> Result<H::Bytes, H::Error>,
        mismatch: &str,
    ) -> Result<H::Bytes, H::Error> {
        let invalid = self.invalid;
        let request = ReadRequest {
            reference: ContentRef::WholeV2(id),
            expected_hash: Some(hash),
            retain_ciphertext: drop,
        };
        let result = self.read(request, load, || invalid(mismatch)).await?;
        Ok(result.content.into_bytes())
    }

    /// Local journals, cache entries and previews need no transfer log.
    pub async fn read<T>(
        self,
        request: ReadRequest<'_, impl FnOnce(H::Bytes) -> T>,
        load: impl AsyncFnOnce(&str) -> Result<H::Bytes, H::Error>,
        mismatch: impl FnOnce() -> H::Error,
    ) -> Result<VerifiedRead<H::Bytes, T>, H::Error> {
        self.read_with_stages(request, load, mismatch, &Untracked, &())
            .await
    }

    /// The source handles I/O, cancellation, size checks and memory admission.
    /// The same ID selects and authenticates the envelope. A hash worker may
    /// take ownership of the plaintext, so keep only its returned buffer.
    pub async fn read_with_stages<T, S: Stages<H::Error>>(
        self,
        request: ReadRequest<'_, impl FnOnce(H::Bytes) -> T>,
        load: impl AsyncFnOnce(&str) -> Result<H::Bytes, H::Error>,
        mismatch: impl FnOnce() -> H::Error,
        stages: &S,
        transfer: &S::Transfer,
    ) -> Result<VerifiedRead<H::Bytes, T>, H::Error> {
        let ContentRef::WholeV2(id) = request.reference else {
            return Err((self.invalid)("Expected a whole-file v2 reference"));
        };
        let encrypted = load(id).await?;
        let open = async {
            decrypt(
                (self.cipher)(self.host),
                &encrypted,
                id,
                request.expected_hash,
                self.invalid,
            )
            .await
        };
        let unverified = stages
            .run_stage(transfer, "decrypt", self.hold.scope(open), |_| true)
            .await?;
        // Release unneeded ciphertext before allocating or transferring a hash buffer.
        let ciphertext = (request.retain_ciphertext)(encrypted);
        let verify = unverified.verify(|bytes| self.host.hash_held(bytes, self.hold), mismatch);
        let (hash, content) = stages
            .run_stage(transfer, "verify", verify, |_| true)
            .await?;
        Ok(VerifiedRead {
            content,
            hash,
            ciphertext,
        })
    }
}

struct Untracked;
impl<E> Stages<E> for Untracked {
    type Transfer = ();
    async fn begin(&self, _: &(), _: &str) -> Result<(), E> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> Result<(), E> {
        Ok(())
    }
}
