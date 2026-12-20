//! Shared host operations for replaying a locked journal. Keep the bytes
//! observed on disk until any conditional replacement or backup is complete.
mod download;
mod merge;

use super::*;
use crate::recovery::{EntryState, ReplayOutcome};
use std::cell::RefCell;
use sync_vault_store::StateRow;

#[cfg(test)]
pub(super) use merge::merge_io;
pub(crate) use merge::preserve_merge;

impl<H: Host> Files<'_, H> {
    pub(in crate::recovery) async fn replay(
        &self,
        stored: Stored<H::Bytes>,
    ) -> Result<ReplayOutcome, H::Error> {
        let state = self
            .host
            .query(read::state(stored.intent.entry_id().into()))
            .await?;
        if state.as_ref().is_some_and(StateRow::has_v3) {
            return Err(H::invalid("Cannot replay a legacy journal over v3 state"));
        }
        let entries = state.map(EntryState::from).unwrap_or_default();
        let files = Files {
            host: self.host,
            reservation: self.reservation.clone(),
        };
        self.reservation
            .pin()?
            .scope(async {
                match stored.intent {
                    Intent::Download(intent) => {
                        download::run(files, entries, intent, stored.source, stored.target).await
                    }
                    Intent::Merge(intent) => merge::run(files, entries, intent).await,
                }
            })
            .await
    }
}

/// A journal can carry its own ciphertext or refer to an encrypted cache
/// entry. Neither source is trusted until the envelope and digest match.
async fn read_verified<H: Host>(
    files: &Files<'_, H>,
    blob_id: &str,
    hash: &str,
    load: impl AsyncFnOnce(&str) -> Result<H::Bytes, H::Error>,
    mismatch: &str,
) -> Result<H::Bytes, H::Error> {
    let reader = blob::ContentReader {
        host: files.host,
        hold: files.reservation.pin()?,
        cipher: H::cipher,
        invalid: H::invalid,
    };
    let request = blob::ReadRequest {
        reference: sync_content::ContentRef::WholeV2(blob_id),
        expected_hash: Some(hash),
        retain_ciphertext: drop,
    };
    let result = reader.read(request, load, || H::invalid(mismatch)).await?;
    Ok(result.content.into_bytes())
}

async fn read_staged<H: Host>(
    files: &Files<'_, H>,
    ciphertext: H::Bytes,
    blob_id: &str,
    hash: &str,
) -> Result<H::Bytes, H::Error> {
    read_verified(
        files,
        blob_id,
        hash,
        async move |_| Ok(ciphertext),
        "Interrupted write has an invalid content hash.",
    )
    .await
}

struct ReplayFile<'a, H: Host, I> {
    files: Files<'a, H>,
    base: Row,
    disk: RefCell<Option<(String, H::Bytes)>>,
    journal: I,
}

impl<H: Host, I> ReplayFile<'_, H, I> {
    fn disk_bytes(&self) -> Result<(String, H::Bytes), H::Error> {
        self.disk
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing original file during write recovery."))
    }
}

impl<H: Host, I> Writer for ReplayFile<'_, H, I> {
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::invalid(message)
    }
    fn uuid(&self) -> Result<String, H::Error> {
        self.files.host.uuid()
    }
    fn now(&self) -> f64 {
        self.files.host.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, H::Error> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(Into::into),
        };
        self.files
            .host
            .cipher()
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(|error| error.into_host(H::invalid))
    }
}

trait RepairFile<H: Host> {
    fn backup_target(&self, path: &str) -> (String, String, f64);
    async fn replacement(&self) -> Result<H::Bytes, H::Error>;
}

impl<H: Host, I> JournalWrite for ReplayFile<'_, H, I>
where
    Self: RepairFile<H>,
{
    async fn journal_excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.files.host.excluded(path).await
    }
    async fn save_remote(&self) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::ApplyRemote(remote(&self.base)))
            .await
    }
    async fn save_update(&self, change: Update) -> Result<(), H::Error> {
        let writer = self.files.host.for_write()?;
        // A non-finite host clock would become null in a persisted JSON record.
        if change
            .local
            .as_ref()
            .is_some_and(|r| !r.updated_at.is_finite())
            || change
                .dirty
                .as_ref()
                .is_some_and(|d| !d.created_at.is_finite())
        {
            return Err(H::invalid("Invalid sync update"));
        }
        writer.run(crate::mutation::reconcile([change])).await
    }
    async fn installed(&self, path: &str) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::Upsert {
                entry: remote(&self.base).into(),
                local_path: Some(path.into()),
                with_blob: false,
            })
            .await
    }
    async fn notify(&self) -> Result<(), H::Error> {
        self.files.host.queued()
    }
    async fn backup(&self, path: &str) -> Result<(), H::Error> {
        let (hash, bytes) = self.disk_bytes()?;
        let (entry_id, path, timestamp) = self.backup_target(path);
        let copy = self
            .files
            .copy(&entry_id, &path, timestamp, (&hash, &bytes))
            .await?;
        copy.save().await.map(drop)
    }
    async fn replace_disk(&self, path: &str) -> Result<(), H::Error> {
        let (_, disk) = self.disk_bytes()?;
        let replacement = self.replacement().await?;
        if !replace(self.files.host, path, &disk, &replacement).await? {
            return Err(self.files.host.changed(vec![path.into()]));
        }
        Ok(())
    }
}
