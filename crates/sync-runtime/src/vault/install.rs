//! Install verified downloads while the caller holds the application locks.
//! Creating a file needs no local snapshot. Replacement rechecks the local
//! file using the same reservation as the download.
use super::{Expected, VaultContent, Writer, can_replace_text, replace};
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

/// A whole-buffer host can defer both write primitives until installation.
/// Keep the verified bytes borrowed and execute only the selected primitive.
pub(crate) struct Buffered<'a, B, C, W> {
    pub content: &'a VerifiedContent<B>,
    pub create: C,
    pub overwrite: W,
}

impl<'a, B, C, W, E> StagedWrite for Buffered<'a, B, C, W>
where
    C: AsyncFnOnce(&'a B, &str) -> Result<bool, E>,
    W: AsyncFnOnce(&'a B) -> Result<(), E>,
{
    type Error = E;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, E> {
        let bytes = self.content.bytes();
        match mode {
            Publish::Create(operation) => (self.create)(bytes, operation).await,
            Publish::Overwrite => {
                (self.overwrite)(bytes).await?;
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
        if rules::supports_text_replacement(self.path) {
            let size = local.size(self.path).await?;
            let (hash, current) = local.verified_read(self.path, size, reservation).await?;
            if hash != expected_hash {
                return Ok(false);
            }
            let bytes = self.content.bytes();
            if can_replace_text(local, self.path, &current, bytes)? {
                return replace(self.writer, self.path, Expected::Bytes(&current), bytes).await;
            }
            // Release the old buffer before staging a binary replacement.
            // An editor can change the destination during that await.
            drop(current);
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
