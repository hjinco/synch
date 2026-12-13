//! A v2 source is read as a whole on each attempt, even when the server
//! already has the blob. The reader owns file identity checks during I/O.
use super::Host;
use crate::{
    blob::{LogicalBytes, WholeV2Sizes},
    memory::Reservation,
};
use sync_platform::Bytes;

pub struct ContentSource<'a, R> {
    /// Invoked once after read admission. Only the host needs to implement hashing.
    pub read: R,
    pub expected_hash: &'a str,
}

pub(super) enum Snapshot<B> {
    Verified { bytes: B, sizes: WholeV2Sizes },
    Changed { hash: String, sizes: WholeV2Sizes },
}

impl<R> ContentSource<'_, R> {
    pub(super) async fn read_verified<H: Host>(
        self,
        host: &H,
        reservation: &impl Reservation<Error = H::Error>,
        transfer: &H::Transfer,
    ) -> Result<Snapshot<H::Bytes>, H::Error>
    where
        R: AsyncFnOnce() -> Result<H::Bytes, H::Error>,
    {
        let (bytes, sizes) = host
            .run_stage(
                transfer,
                "read",
                async {
                    let bytes = (self.read)().await?;
                    let sizes = WholeV2Sizes::for_upload(LogicalBytes(bytes.len() as f64));
                    host.observe(transfer, sizes.logical().0);
                    reservation.retain(sizes.upload_working_bytes().0)?;
                    Ok((bytes, sizes))
                },
                |_| true,
            )
            .await?;
        // Hash workers can take ownership of the original buffer. Only
        // the returned buffer is available for encryption.
        let (hash, bytes) = host
            .run_stage(transfer, "verify", host.hash(bytes), |(hash, _)| {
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
