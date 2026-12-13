//! Prepare a whole-file upload. Reuse still requires verifying the live bytes.
//! The caller owns the reservation through publication and decides when to send.
mod source;
use crate::memory::Reservation;
use crate::ports::{Hash, Stages};
use crate::{
    blob::{StoredBytes, WholeV2Sizes},
    crypto::Cipher,
};
use source::Snapshot;
pub use source::{ContentSource, SourceData};
use sync_platform::Crypto;

pub trait Host: Hash + Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
}

pub struct Request<'a, R> {
    pub source: ContentSource<'a, R>,
    /// Maximum encrypted bytes. Zero means unlimited.
    pub limit: u64,
    pub mode: Mode<'a>,
}

pub enum Mode<'a> {
    Encrypt { blob_id: &'a str },
    VerifyOnly,
}

#[derive(Debug, PartialEq)]
pub enum Prepared<B> {
    Sealed(B),
    Verified,
    Changed { hash: String, sizes: WholeV2Sizes },
    TooLarge { stored_bytes: StoredBytes },
}

/// Check the hash before the size limit, so callers can replan a changed
/// source. Only the buffer returned by the hashing worker can be encrypted.
pub async fn prepare<H: Host, R>(
    host: &H,
    request: Request<'_, R>,
    reservation: &impl Reservation<Error = H::Error>,
    transfer: &H::Transfer,
) -> Result<Prepared<H::Bytes>, H::Error>
where
    R: AsyncFnOnce() -> Result<SourceData<H::Bytes>, H::Error>,
{
    let (bytes, sizes) = match request
        .source
        .read_verified(host, reservation, transfer)
        .await?
    {
        Snapshot::Verified { bytes, sizes } => (bytes, sizes),
        Snapshot::Changed { hash, sizes } => return Ok(Prepared::Changed { hash, sizes }),
    };
    if !fits(request.limit, Some(sizes.stored())) {
        return Ok(Prepared::TooLarge {
            stored_bytes: sizes.stored(),
        });
    }
    let Mode::Encrypt { blob_id } = request.mode else {
        return Ok(Prepared::Verified);
    };
    let bytes = bytes.ok_or_else(|| H::invalid("Encryption requires source bytes"))?;
    let sealed = host
        .run_stage(
            transfer,
            "encrypt",
            async {
                host.cipher()
                    .encrypt_blob(&bytes, blob_id)
                    .await
                    .map_err(|error| error.into_host(H::invalid))
            },
            |_| true,
        )
        .await?;
    Ok(Prepared::Sealed(sealed))
}

/// Zero means unlimited. A finite limit requires a known encrypted size.
pub fn fits(limit: u64, encrypted_bytes: Option<StoredBytes>) -> bool {
    limit == 0 || encrypted_bytes.is_some_and(|size| size.0 <= limit)
}
