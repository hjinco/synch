//! An accepted revision is the new base even if the file changed while the
//! request was in flight. Receipts and exact authenticated echoes use the
//! same conditional write, including any follow-up edit.
use super::*;
use sync_content::v3::{MAX_BLOCK, MAX_FILE};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Publish the request when the write finishes or is cancelled. An
    // overlapping scan can otherwise consume it while the old journal
    // still protects both names.
    pub(super) fn rescan_after_dispatch(&self) -> impl Drop + '_ {
        self.coordinator.rescan_after_write()
    }

    pub(super) async fn acknowledge(
        &self,
        journal: StateRow,
        row: RemoteRow,
        entry: Id,
        upload: bool,
    ) -> Result<(), H::Error> {
        // An authenticated echo or a receipt on a later head can resolve
        // a rename/delete on pull, before the push queue ever sees it.
        let metadata_replay = !upload
            && journal.dirty.as_ref().is_some_and(|pending| {
                pending
                    .v3
                    .as_deref()
                    .is_some_and(|v| dispatch::metadata_only(&journal, v))
            });
        let old_name = journal
            .base
            .path
            .as_ref()
            .filter(|old| !row.deleted && Some(*old) != row.path.as_ref())
            .cloned();
        let rescan = std::cell::Cell::new(metadata_replay || old_name.is_some());
        let _guard = crate::application::OnDrop(|| {
            if rescan.get() {
                self.coordinator.request_rescan();
            }
        });
        // A scan while the upload was dispatched had to skip this path.
        // Once the receipt releases it, let the normal scanner reconcile
        // a missing source or a save that no longer fits the read grant.
        let unverified = async |journal, row: RemoteRow| {
            rescan.set(true);
            self.persist(Some(journal), installed(row)).await
        };
        let path = row
            .path
            .as_deref()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        // A watcher saw these exact bytes leave the upload source. The
        // file there now may be a replacement. Let one scan reconcile
        // both names against the confirmed revision.
        if self.coordinator.is_replaced(&journal.entry_id, path)
            || row
                .hash
                .as_deref()
                .is_some_and(|hash| self.coordinator.moved_from(&journal.entry_id, path, hash))
        {
            return unverified(journal, row).await;
        }
        let length = row.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        let Some(cost) = self.verification_cost(path, length) else {
            return unverified(journal, row).await;
        };
        if !self.host.writer().exists(path).await? {
            // Only absence confirms a deletion. A file recreated during
            // the commit still needs a new identity if it outgrew the grant.
            if row.deleted {
                return self.persist(Some(journal), installed(row)).await;
            }
            return unverified(journal, row).await;
        }
        let (hash, length) = match self
            .stage(
                ResourceStage::ReadAndHash,
                self.host.upload_digest(path, cost.verification_limit),
            )
            .await
        {
            Ok(file) => file,
            Err(error) => {
                // Leave the live file untouched and editable by the next scan.
                self.check(path, upload)?;
                unverified(journal, row).await?;
                return if self.host.deferred_snapshot(&error) {
                    Ok(())
                } else {
                    Err(error)
                };
            }
        };
        self.check(path, upload)?;
        self.finish_ack(journal, row, entry, (hash, length), upload)
            .await?;
        // Both names were protected until the receipt was stored. Only skip
        // the follow-up scan if the old name is still vacant after that write.
        if let Some(old) = old_name.filter(|_| !metadata_replay)
            && self.admit(&old, upload).await.is_ok()
            && matches!(self.host.writer().exists(&old).await, Ok(false))
        {
            rescan.set(false);
        }
        Ok(())
    }

    pub(super) async fn finish_ack(
        &self,
        journal: StateRow,
        row: RemoteRow,
        entry: Id,
        (hash, length): (String, u64),
        upload: bool,
    ) -> Result<(), H::Error> {
        if row.hash.as_ref() == Some(&hash) || length > MAX_FILE {
            return self.persist(Some(journal), installed(row)).await;
        }
        let file = FileDigest {
            length,
            sha256: crate::mutation::parse_digest(&hash).map_err(H::invalid)?,
        };
        let name = row
            .path
            .clone()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        let path = name.as_str();
        let writes = if row.deleted {
            let create = self.new_draft(self.host.uuid()?, path, file).await?;
            vec![
                PushWrite::observed(Some(journal), installed(row), false),
                create,
            ]
        } else {
            let mut next = installed(row.clone());
            self.draft_edit(&mut next, entry, path, file).await?;
            vec![PushWrite::observed(Some(journal), next, false).queue_block()]
        };
        self.admit(path, upload).await?;
        if !store::run(self.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?
        {
            return Err(H::invalid("Revision journal changed"));
        }
        Ok(())
    }

    pub(super) async fn new_draft(
        &self,
        entry_id: Id,
        path: &str,
        file: FileDigest,
    ) -> Result<PushWrite, H::Error> {
        let mut next = store::Record::empty(entry_id.to_string()).state().into();
        self.draft_edit(&mut next, entry_id, path, file).await?;
        Ok(PushWrite::observed(None, next, false).queue_block())
    }

    pub(super) async fn draft_edit(
        &self,
        next: &mut StateInput,
        entry_id: Id,
        path: &str,
        file: FileDigest,
    ) -> Result<(), H::Error> {
        let root = self.host.uuid()?;
        let target = File {
            path: path.into(),
            version: self.version,
            file,
            revision: Revision {
                entry_id,
                revision: next
                    .base
                    .revision
                    .checked_add(1)
                    .ok_or_else(|| H::invalid("Invalid draft revision"))?,
                op: Operation::Upsert,
                content_ref: Some(if file.length > MAX_BLOCK as u64 {
                    ContentRef::Manifest(root)
                } else {
                    ContentRef::Block(root)
                }),
            },
        };
        let sealed = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .seal_for_commit(target.revision, &target.metadata()),
            )
            .await?;
        self.set_edit(next, &target, self.host.uuid()?, &sealed);
        Ok(())
    }
}
