//! Install verified downloads while the caller holds the application locks.
use crate::{
    Expected, VaultContent, Writer, can_replace_text, replace,
    staging::{Publish, StagedWrite},
};
use sync_content::blob::VerifiedContent;

/// A verified download and its destination. Creating a file needs no local
/// snapshot. Replacement rechecks the file using the download reservation.
pub struct ContentInstaller<'a, W: Writer> {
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
        if sync_rules::supports_text_replacement(self.path) {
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

    /// Only for a caller-owned replica that permits unconditional replacement.
    pub async fn write_replica(self) -> Result<bool, W::Error> {
        self.writer
            .stage_verified(self.path, self.content)
            .await?
            .publish(Publish::Overwrite)
            .await
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
