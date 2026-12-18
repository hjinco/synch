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
use std::num::NonZeroU64;
use sync_platform::Crypto;

pub trait Host: Hash + Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
}

pub struct Request<'a, R> {
    pub source: ContentSource<'a, R>,
    pub file_limit: V2FileLimit,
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
    if request.file_limit.exceeded_by(sizes.stored()).is_some() {
        return Ok(Prepared::TooLarge {
            stored_bytes: sizes.stored(),
        });
    }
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

/// The plan cap applies to a single v2 envelope. It says nothing about
/// remaining vault quota, object format bounds or working memory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2FileLimit(Option<NonZeroU64>);

impl V2FileLimit {
    /// On the wire a zero maximum means the plan has no file size limit.
    pub fn from_policy(max_file_size_bytes: u64) -> Self {
        Self(NonZeroU64::new(max_file_size_bytes))
    }

    pub fn maximum(self) -> Option<u64> {
        self.0.map(NonZeroU64::get)
    }

    pub fn exceeded_by(self, stored: StoredBytes) -> Option<u64> {
        self.maximum().filter(|&max| stored.0 > max)
    }

    /// Older blocked rows may lack an encrypted length. A finite limit
    /// needs a known size before such a row can be made eligible again.
    pub fn allows_retry(self, stored: Option<StoredBytes>) -> bool {
        match stored {
            Some(bytes) => self.exceeded_by(bytes).is_none(),
            None => self.0.is_none(),
        }
    }
}
