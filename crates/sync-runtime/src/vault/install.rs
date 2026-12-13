//! Install verified downloads while the caller holds the application locks.
//! Creating a file needs no local snapshot. Replacement rechecks the local
//! file using the same reservation as the download.
use super::{Expected, VaultContent, Writer, can_replace_text, create_download, replace, write};
use crate::{blob::VerifiedContent, rules};

pub enum Publish<'a> {
    /// Preserve any local file that claimed the destination during staging.
    Create(&'a str),
    /// The caller owns the replica or has checked the v2 local snapshot.
    Overwrite,
}

/// A single prepared write bound to its destination. Dropping it must
/// discard temporary data. A declined create must never retry as overwrite.
#[allow(async_fn_in_trait)]
pub trait StagedWrite {
    type Error;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, Self::Error>;
}

pub(super) struct Buffered<'a, W: Writer> {
    pub writer: &'a W,
    pub path: &'a str,
    pub content: &'a VerifiedContent<W::Bytes>,
}

impl<W: Writer> StagedWrite for Buffered<'_, W> {
    type Error = W::Error;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, W::Error> {
        let bytes = self.content.bytes();
        match mode {
            Publish::Create(operation) => {
                create_download(self.writer, self.path, bytes, operation).await
            }
            Publish::Overwrite => {
                write(self.writer, self.path, bytes).await?;
                Ok(true)
            }
        }
    }
}

pub(crate) struct ContentInstaller<'a, W: Writer> {
    pub writer: &'a W,
    pub path: &'a str,
    pub content: &'a VerifiedContent<W::Bytes>,
}

impl<W: Writer> ContentInstaller<'_, W> {
    pub async fn create(self, operation: &str) -> Result<bool, W::Error> {
        self.writer
            .stage_verified(self.path, self.content)
            .await?
            .publish(Publish::Create(operation))
            .await
    }

    pub async fn replace_if_unchanged<H>(
        self,
        local: &H,
        reservation: &H::Reservation,
        expected_hash: &str,
    ) -> Result<bool, W::Error>
    where
        H: VaultContent<Bytes = W::Bytes, Error = W::Error>,
    {
        if !local.exists(self.path).await? {
            return Ok(false);
        }
        if rules::auto_merge(self.path) {
            let size = local.size(self.path).await?;
            let (hash, current) = local.verified_read(self.path, size, reservation).await?;
            if hash != expected_hash {
                return Ok(false);
            }
            let bytes = self.content.bytes();
            if can_replace_text(local, self.path, &current, bytes)? {
                return replace(self.writer, self.path, Expected::Bytes(&current), bytes).await;
            }
            // The fallback may copy the replacement while staging it. Release
            // the old whole-file buffer before handing off to the host.
            drop(current);
            return self.write_replica().await;
        }
        let staged = self.writer.stage_verified(self.path, self.content).await?;
        if local.hash_file(self.path, reservation).await? != expected_hash {
            return Ok(false);
        }
        // This v2 snapshot check still cannot guarantee atomic comparison.
        staged.publish(Publish::Overwrite).await
    }

    pub async fn write_replica(self) -> Result<bool, W::Error> {
        self.writer
            .stage_verified(self.path, self.content)
            .await?
            .publish(Publish::Overwrite)
            .await
    }
}

#[cfg(test)]
mod tests;
