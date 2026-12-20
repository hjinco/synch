//! A merge may start with prepared bytes or resume from a staged journal.
use super::*;
use crate::recovery::host::merge::{MergeMarker, save_merge};
use base64::{Engine, engine::general_purpose::STANDARD};

struct MergeJournal<B> {
    intent: MergeIntent,
    merged: RefCell<Option<(String, B)>>,
}

type MergeReplay<'a, H> = ReplayFile<'a, H, MergeJournal<<H as Hash>::Bytes>>;

pub(super) async fn run<H: Host>(
    files: Files<'_, H>,
    entries: EntryState,
    intent: MergeIntent,
) -> Result<ReplayOutcome, H::Error> {
    let Some(run) = entries.merge(intent.metadata()) else {
        return Ok(ReplayOutcome::Resolved);
    };
    let io = MergeReplay::new(files, intent, None);
    replay_merge(&io, &io.base, run).await
}

async fn read_base64<H: Host>(
    files: &Files<'_, H>,
    ciphertext: &str,
    blob_id: &str,
    hash: &str,
) -> Result<H::Bytes, H::Error> {
    let bytes = STANDARD
        .decode(ciphertext)
        .map_err(|_| H::invalid("Interrupted write has invalid ciphertext."))?;
    read_staged(files, H::Bytes::from_vec(bytes), blob_id, hash).await
}

pub(crate) async fn preserve_merge<H: Host>(
    host: &H,
    reservation: H::Reservation,
    intent: &MergeIntent,
    bytes: H::Bytes,
) -> Result<bool, H::Error> {
    save_merge(host, intent, MergeMarker::Prepared).await?;
    let hash = &intent.mutation.hash;
    let replay = MergeReplay::new(
        Files { host, reservation },
        intent.clone(),
        Some((hash.clone(), bytes)),
    );
    let source = replay.source(&intent.path).await?;
    crate::recovery::preserve(&replay, &replay.base, &intent.path, hash, source).await
}

#[cfg(test)]
pub(in crate::recovery::host) fn merge_io<H: Host>(
    host: &H,
    reservation: H::Reservation,
    intent: MergeIntent,
) -> impl MergeIo<Error = H::Error> + '_ {
    MergeReplay::new(Files { host, reservation }, intent, None)
}

impl<'a, H: Host> MergeReplay<'a, H> {
    /// `prepared` is the merge pull just computed, when it has one.
    fn new(files: Files<'a, H>, intent: MergeIntent, prepared: Option<(String, H::Bytes)>) -> Self {
        let base = intent.base();
        Self {
            files,
            base,
            disk: RefCell::new(None),
            journal: MergeJournal {
                intent,
                merged: RefCell::new(prepared),
            },
        }
    }

    async fn read_merged(&self) -> Result<(String, H::Bytes), H::Error> {
        if let Some(merged) = self.journal.merged.borrow().clone() {
            return Ok(merged);
        }
        let staged = self
            .journal
            .intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        // Both direct conflict preservation and partial-write recovery can
        // decode this payload. Charge it once, before the first decode.
        self.files
            .reservation
            .retain(staged.merged_ciphertext.len() as f64 * 4.0)?;
        let m = &self.journal.intent.mutation;
        let bytes =
            read_base64(&self.files, &staged.merged_ciphertext, &m.blob_id, &m.hash).await?;
        let merged = (m.hash.clone(), bytes);
        *self.journal.merged.borrow_mut() = Some(merged.clone());
        Ok(merged)
    }
}

impl<H: Host> RepairFile<H> for MergeReplay<'_, H> {
    fn backup_target(&self, _: &str) -> (String, String, f64) {
        let intent = &self.journal.intent;
        (
            intent.entry_id.clone(),
            intent.path.clone(),
            intent.mutation.created_at,
        )
    }
    async fn replacement(&self) -> Result<H::Bytes, H::Error> {
        Ok(self.read_merged().await?.1)
    }
}

impl<H: Host> MergeIo for MergeReplay<'_, H> {
    async fn source(&self, path: &str) -> Result<Option<String>, H::Error> {
        let owner = self.files.host.local_at(path).await?;
        let disk = match owner {
            Some(owner) if owner.entry_id != self.journal.intent.entry_id => None,
            _ => self.files.read_file(path).await?,
        };
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn copy(&self) -> Result<bool, H::Error> {
        let (hash, bytes) = self.read_merged().await?;
        let intent = &self.journal.intent;
        let copy = self
            .files
            .copy(
                &intent.entry_id,
                &intent.path,
                intent.mutation.created_at,
                (&hash, &bytes),
            )
            .await?;
        copy.save().await
    }
    async fn partial_merge(&self, check: bool) -> Result<bool, H::Error> {
        let intent = &self.journal.intent;
        let staged = intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let files = &self.files;
        let (_, received) = self.read_merged().await?;
        let disk = self.disk.borrow().clone();
        let Some((_, disk)) = disk.filter(|_| check) else {
            return Ok(false);
        };
        if !files.host.comparable(&disk, &intent.path)? {
            return Ok(false);
        }
        files
            .reservation
            .retain(staged.source_ciphertext.len() as f64 * 4.0)?;
        let previous = read_base64(
            files,
            &staged.source_ciphertext,
            &staged.source_blob_id,
            &intent.source_hash,
        )
        .await?;
        Ok(sync_vault_io::matches_partial_write(
            &disk, &previous, &received,
        ))
    }
    async fn mark_installed(&self) -> Result<(), H::Error> {
        save_merge(
            self.files.host,
            &self.journal.intent,
            MergeMarker::Installed,
        )
        .await
    }
    async fn commit_merge(&self) -> Result<(), H::Error> {
        commit_merge(self.files.host, &self.journal.intent).await
    }
}
