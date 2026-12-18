//! Every attempt rechecks the live source. Hosts may compute the digest
//! while reading when the upload already has its ciphertext.
use super::Host;
use crate::{
    blob::{LogicalBytes, WholeV2Sizes},
    memory::Reservation,
};
use sync_platform::Bytes;

pub struct ContentSource<'a, R> {
    /// Invoked once after read admission. The reader checks file identity during I/O.
    pub read: R,
    pub expected_hash: &'a str,
}

pub enum SourceData<B> {
    Bytes(B),
    /// Digest and byte count of the same stable read, never a cached stat.
    Digest {
        hash: String,
        len: u64,
    },
}

pub(super) enum Snapshot<B> {
    Verified {
        bytes: Option<B>,
        sizes: WholeV2Sizes,
    },
    Changed {
        hash: String,
        sizes: WholeV2Sizes,
    },
}

impl<R> ContentSource<'_, R> {
    pub(super) async fn read_verified<H: Host>(
        self,
        host: &H,
        reservation: &impl Reservation<Error = H::Error>,
        transfer: &H::Transfer,
    ) -> Result<Snapshot<H::Bytes>, H::Error>
    where
        R: AsyncFnOnce() -> Result<SourceData<H::Bytes>, H::Error>,
    {
        let (data, sizes) = host
            .run_stage(
                transfer,
                "read",
                async {
                    let data = (self.read)().await?;
                    let len = match &data {
                        SourceData::Bytes(bytes) => bytes.len() as u64,
                        SourceData::Digest { len, .. } => *len,
                    };
                    if len > sync_platform::MAX_SAFE_INTEGER {
                        return Err(H::invalid("Invalid source length"));
                    }
                    let sizes = WholeV2Sizes::for_upload(LogicalBytes(len as f64));
                    host.observe(transfer, sizes.logical().0);
                    let charge = match data {
                        SourceData::Bytes(ref bytes) => {
                            sizes.upload_working_bytes().0
                                + bytes.capacity_bytes().saturating_sub(len) as f64
                        }
                        SourceData::Digest { .. } => 0.,
                    };
                    reservation.retain(charge)?;
                    Ok((data, sizes))
                },
                |_| true,
            )
            .await?;
        // Hash workers can take ownership of the original buffer. Only
        // the returned buffer is available for encryption.
        let verify = async {
            match data {
                SourceData::Bytes(bytes) => {
                    let (hash, bytes) = host.hash_held(bytes, reservation.pin()?).await?;
                    Ok((hash, Some(bytes)))
                }
                SourceData::Digest { hash, .. } => Ok((hash, None)),
            }
        };
        let (hash, bytes) = host
            .run_stage(transfer, "verify", verify, |(hash, _)| {
                hash == self.expected_hash
            })
            .await?;
        Ok(if hash == self.expected_hash {
            Snapshot::Verified { bytes, sizes }
        } else {
            Snapshot::Changed { hash, sizes }
        })
    }
}
