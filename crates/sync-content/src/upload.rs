//! Prepare a whole-file upload. Reuse still requires verifying the live bytes.
//! The caller owns the reservation through publication and decides when to send.
use crate::memory::Reservation;
use crate::ports::{Read, Stages};
use crate::{
    blob::{LogicalBytes, StoredBytes, WholeV2Sizes},
    crypto::Cipher,
};
use sync_platform::{Bytes, Crypto};

pub trait Host: Read + Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
}

pub struct Request<'a> {
    pub path: &'a str,
    pub hash: &'a str,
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
pub async fn prepare<H: Host>(
    host: &H,
    request: Request<'_>,
    reservation: &impl Reservation<Error = H::Error>,
    transfer: &H::Transfer,
) -> Result<Prepared<H::Bytes>, H::Error> {
    let (bytes, sizes) = host
        .run_stage(
            transfer,
            "read",
            async {
                let bytes = host.read(request.path).await?;
                let sizes = WholeV2Sizes::for_upload(LogicalBytes(bytes.len() as f64));
                host.observe(transfer, sizes.logical().0);
                reservation.retain(sizes.upload_working_bytes().0)?;
                Ok((bytes, sizes))
            },
            |_| true,
        )
        .await?;
    let (hash, bytes) = host
        .run_stage(transfer, "verify", host.hash(bytes), |(h, _)| {
            h == request.hash
        })
        .await?;
    if hash != request.hash {
        return Ok(Prepared::Changed { hash, sizes });
    }
    if !fits(request.limit, Some(sizes.stored())) {
        return Ok(Prepared::TooLarge {
            stored_bytes: sizes.stored(),
        });
    }
    let Mode::Encrypt { blob_id } = request.mode else {
        return Ok(Prepared::Verified);
    };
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
