//! Install verified downloads while the caller holds the application locks.
//! Creating a file needs no local snapshot. Replacement rechecks the local
//! file using the same reservation as the download.
use super::{Expected, VaultContent, Writer, can_replace_text, create_download, replace, write};
use crate::{blob::VerifiedContent, rules};

pub(crate) struct ContentInstaller<'a, W: Writer> {
    pub writer: &'a W,
    pub path: &'a str,
    pub content: &'a VerifiedContent<W::Bytes>,
}

impl<W: Writer> ContentInstaller<'_, W> {
    pub async fn create(self, operation: &str) -> Result<bool, W::Error> {
        create_download(self.writer, self.path, self.content.bytes(), operation).await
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
        let bytes = self.content.bytes();
        if rules::auto_merge(self.path) {
            let size = local.size(self.path).await?;
            let (hash, current) = local.verified_read(self.path, size, reservation).await?;
            if hash != expected_hash {
                return Ok(false);
            }
            if can_replace_text(local, self.path, &current, bytes)? {
                return replace(self.writer, self.path, Expected::Bytes(&current), bytes).await;
            }
        } else if local.hash_file(self.path, reservation).await? != expected_hash {
            return Ok(false);
        }
        // Preserve v2's existing whole-file write after the snapshot check.
        // This fallback cannot provide atomic compare-and-replace for v3.
        write(self.writer, self.path, bytes).await?;
        Ok(true)
    }

    pub async fn write_replica(self) -> Result<bool, W::Error> {
        write(self.writer, self.path, self.content.bytes()).await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests;
