//! An accepted revision is the new base even if the file changed while the
//! request was in flight. Receipts and exact authenticated echoes use the
//! same conditional write, including any follow-up edit.
use super::*;
use crate::execution::coordinator::UploadWatch;
use crate::execution::observation::{self, FollowUp};
use crate::execution::projection::Cast;
use sync_content::v3::MAX_FILE;
use sync_trace::evidence::{
    Subject,
    push::{Preserved, Push},
};

pub(super) enum Confirmation<'a> {
    Push(Option<&'a UploadWatch<'a>>),
    Pull(Option<&'a RemoteRow>),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Publish the request when the write finishes or is cancelled. An
    // overlapping scan can otherwise consume it while the old journal
    // still protects both names.
    pub(super) fn rescan_after_dispatch(&self) -> impl Drop + '_ {
        self.coordinator.rescan_after_write()
    }

    // A lost reply can be confirmed by either an authenticated echo or a
    // receipt. Report the upload only once its local transaction succeeds.
    pub(super) async fn acknowledge(
        &self,
        journal: StateRow,
        row: RemoteRow,
        entry: Id,
        confirmation: Confirmation<'_>,
    ) -> Result<(), H::Error> {
        let recovered = matches!(confirmation, Confirmation::Pull(_))
            && journal.dirty.as_ref().is_some_and(|p| p.upload_commit());
        let revision = row.revision;
        let path = row.path.as_ref().filter(|_| recovered).cloned();
        self.apply_ack(journal, row, entry, confirmation).await?;
        self.coordinator.clear_rebuild(entry);
        if let Some(path) = path {
            self.host
                .file_completed(Direction::Upload, &path, Operation::Upsert, revision);
        }
        Ok(())
    }

    pub(super) async fn persist_ack(
        &self,
        journal: StateRow,
        next: StateInput,
        preserved: Preserved,
    ) -> Result<(), H::Error> {
        let intent = self.observe_edit(&journal, || Push::Acknowledging);
        let result = self.persist(Some(journal), next).await;
        self.ack_result(intent, preserved, result.is_ok());
        result
    }

    pub(super) fn ack_result(&self, intent: Option<u64>, preserved: Preserved, applied: bool) {
        if intent.is_some() {
            self.push_note(
                Subject::default().because(intent),
                if applied {
                    Push::Acknowledged(preserved)
                } else {
                    Push::AckUnknown
                },
            );
        }
    }

    async fn apply_ack(
        &self,
        journal: StateRow,
        row: RemoteRow,
        entry: Id,
        confirmation: Confirmation<'_>,
    ) -> Result<(), H::Error> {
        let direction = match confirmation {
            Confirmation::Push(_) => Direction::Upload,
            Confirmation::Pull(_) => Direction::Download,
        };
        // An authenticated echo or a receipt on a later head can resolve
        // a rename/delete on pull, before the push queue ever sees it.
        let metadata_replay = direction == Direction::Download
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
        let _guard = crate::execution::OnDrop(|| {
            if rescan.get() {
                self.coordinator.request_rescan();
            }
        });
        // A scan while the upload was dispatched had to skip this path.
        // Once the receipt releases it, let the normal scanner reconcile
        // a missing source or a save that no longer fits the read grant.
        let unverified = async |journal, row: RemoteRow| {
            rescan.set(true);
            self.persist_ack(journal, installed(row), Preserved::Rescan)
                .await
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
        // The uploaded bytes matched the draft. Persist its original stat,
        // never a newer timestamp sampled after sending these bytes. A later
        // scan must detect saves that missed their notification.
        if let Confirmation::Push(Some(upload)) = confirmation
            && !row.deleted
            && old_name.is_none()
            && let Some(mtime) = upload.mtime(path)
        {
            self.check(path, direction)?;
            let mut next = installed(row);
            if let Some(local) = &mut next.local {
                local.local_mtime = Some(mtime);
                local.local_size = Some(length as f64);
            }
            return self.persist_ack(journal, next, Preserved::NoDraft).await;
        }
        let Some(cost) = self.verification_cost(path, length) else {
            return unverified(journal, row).await;
        };
        if !self.host.writer().exists(path).await? {
            // Only absence confirms a deletion. A file recreated during
            // the commit still needs a new identity if it outgrew the grant.
            if row.deleted {
                return self
                    .persist_ack(journal, installed(row), Preserved::NoDraft)
                    .await;
            }
            if let Confirmation::Pull(Some(head)) = confirmation
                && journal.dirty.as_ref().is_some_and(|p| p.upload_commit())
                && !head.deleted
                && head.path.as_deref() == Some(path)
            {
                // The receipt confirms the base, not a local copy. Reserve the
                // newer head for installation before a scan can queue a delete.
                let mut next = installed(row);
                next.local = None;
                next.remote = Some(head.clone());
                return self
                    .persist_ack(journal, next, Preserved::MissingLocal)
                    .await;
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
                self.check(path, direction)?;
                unverified(journal, row).await?;
                return if self.host.deferred_snapshot(&error) {
                    Ok(())
                } else {
                    Err(error)
                };
            }
        };
        self.check(path, direction)?;
        self.finish_ack(journal, row, entry, (hash, length), direction)
            .await?;
        // Both names were protected until the receipt was stored. Only skip
        // the follow-up scan if the old name is still vacant after that write.
        if let Some(old) = old_name.filter(|_| !metadata_replay)
            && self.admit(&old, direction).await.is_ok()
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
        direction: Direction,
    ) -> Result<(), H::Error> {
        if length > MAX_FILE {
            return self
                .persist_ack(journal, installed(row), Preserved::Rescan)
                .await;
        }
        let file = FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(&hash).map_err(H::invalid)?,
        };
        let next = observation::after_install(entry, &row, file.sha256).map_err(H::invalid)?;
        self.observe_edit(&journal, || Push::FollowUp {
            deleted: row.deleted,
            same_content: row
                .hash
                .as_ref()
                .is_some_and(|stored| stored.eq_ignore_ascii_case(&hash)),
            result: next.cast(),
        });
        if next == FollowUp::Settled {
            return self
                .persist_ack(journal, installed(row), Preserved::NoDraft)
                .await;
        }
        let name = row
            .path
            .clone()
            .ok_or_else(|| H::invalid("Missing revision path"))?;
        let path = name.as_str();
        let intent = self.observe_edit(&journal, || Push::Acknowledging);
        let writes = if next == FollowUp::Create {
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
        self.admit(path, direction).await?;
        self.next_edit(intent, writes.last().and_then(|w| w.next.dirty.as_ref()));
        let applied = self.write_set(writes).await;
        self.ack_result(
            intent,
            if next == FollowUp::Create {
                Preserved::Recreated
            } else {
                Preserved::Edited
            },
            matches!(applied, Ok(true)),
        );
        if !applied? {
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
}
