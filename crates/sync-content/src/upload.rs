//! Prepare a whole-file upload. Reuse still requires verifying the live bytes.
//! The caller owns the reservation through publication and decides when to send.
mod source;
use crate::ports::{Hash, Stages};
use crate::{blob::WholeV2Sizes, crypto::Cipher};
use source::Snapshot;
pub use source::{ContentSource, SourceData};
use sync_platform::Crypto;
use sync_resources::memory::Reservation;

pub trait Host: Hash + Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
}

pub struct Request<'a, R> {
    pub source: ContentSource<'a, R>,
    pub mode: Mode<'a>,
}

pub enum Mode<'a> {
    Encrypt { blob_id: &'a str },
    VerifyOnly,
}

#[derive(Debug, PartialEq)]
pub enum Prepared<B> {
    Encrypted(B),
    Verified,
    Changed { hash: String, sizes: WholeV2Sizes },
}

/// Only the buffer returned by the hashing worker can be encrypted.
pub async fn prepare<H: Host, R>(
    host: &H,
    request: Request<'_, R>,
    reservation: &impl Reservation<Error = H::Error>,
    transfer: &H::Transfer,
) -> Result<Prepared<H::Bytes>, H::Error>
where
    R: AsyncFnOnce() -> Result<SourceData<H::Bytes>, H::Error>,
{
    let bytes = match request
        .source
        .read_verified(host, reservation, transfer)
        .await?
    {
        Snapshot::Verified { bytes } => bytes,
        Snapshot::Changed { hash, sizes } => return Ok(Prepared::Changed { hash, sizes }),
    };
    let Mode::Encrypt { blob_id } = request.mode else {
        return Ok(Prepared::Verified);
    };
    let bytes = bytes.ok_or_else(|| H::invalid("Encryption requires source bytes"))?;
    let encrypted = host
        .run_stage(
            transfer,
            "encrypt",
            async {
                reservation
                    .pin()?
                    .scope(host.cipher().encrypt_blob(&bytes, blob_id))
                    .await
                    .map_err(|error| error.into_host(H::invalid))
            },
            |_| true,
        )
        .await?;
    Ok(Prepared::Encrypted(encrypted))
}
