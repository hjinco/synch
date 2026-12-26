//! Persist the source before planning, then advance the same operation
//! through transfer and commit with conditional entry writes.
use super::*;
use sync_content::v3::SealedRevision;
use sync_vault_store::{Mutation, Record, UploadPhase};

pub(super) enum EditCheck {
    Publish,
    Recover,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) fn set_edit(
        &self,
        input: &mut StateInput,
        file: &File,
        id: Id,
        sealed: &SealedRevision,
    ) {
        let row = file.row(self.host.now());
        let mut local = Row::from(row.clone());
        local.revision = None;
        input.local = Some(local);
        input.dirty = Some(Mutation {
            mutation_id: id.to_string(),
            entry_id: row.entry_id,
            op: Operation::Upsert,
            status: None,
            blocked_reason: None,
            base_revision: input.base.revision,
            base_v3: input.base.v3.clone(),
            base_blob_id: input.base.blob_id.clone(),
            base_hash: input.base.hash.clone(),
            v3: row.v3,
            blob_id: None,
            hash: row.hash,
            encrypted_metadata: sealed.wire().into(),
            created_at: row.updated_at,
        });
    }

    // A queue can postpone one entry. A caller uploading a single file
    // needs to know why its request cannot run yet.
    pub(super) fn defer_upload(&self, entry: &str, queued: bool) -> Result<bool, H::Error> {
        if !self.coordinator.recovery_pending(entry) {
            Ok(false)
        } else if queued {
            Ok(true)
        } else {
            Err(H::invalid("Finish local recovery before uploading"))
        }
    }

    /// A scan has no remote effects. Give each restart a new operation so
    /// incomplete parts and late completions cannot belong to the next plan.
    pub(super) async fn start_plan(
        &self,
        entry: Id,
        path: &str,
        expected: FileDigest,
        old: Option<StateRow>,
        verified: bool,
    ) -> Result<Option<StateRow>, H::Error> {
        if old
            .as_ref()
            .is_some_and(|s| s.base.revision > 0 && s.base.v3.is_none())
        {
            return Err(H::invalid("Verify the legacy base before planning"));
        }
        let mut next: StateInput = old
            .clone()
            .unwrap_or_else(|| Record::empty(entry.to_string()).state())
            .into();
        let previous = old.as_ref().and_then(|s| s.dirty.as_ref());
        if verified && previous.is_some_and(|p| p.queued_block()) {
            // The queue already authenticated the draft against this source.
            let draft = next.dirty.as_mut().unwrap();
            draft.mutation_id = self.host.uuid()?.to_string();
            draft.created_at = self.host.now();
            // On restart even a same-size save with a coarse or preserved
            // timestamp must be hashed before trusting this interrupted scan.
            next.local.as_mut().unwrap().local_mtime = None;
        } else {
            self.draft_edit(&mut next, entry, path, expected).await?;
        }
        let mut resources = Resources {
            entries: vec![entry.to_string()],
            paths: vec![path.to_owned()],
        };
        if let Some(base) = next.base.path.as_ref().filter(|b| *b != path) {
            resources.paths.push(base.clone());
        }
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        if self.defer_upload(&resources.entries[0], verified)? {
            return Ok(None);
        }
        self.admit(path, Direction::Upload).await?;
        let current = if verified
            && old
                .as_ref()
                .is_some_and(|s| s.base.revision == 0 && s.editable_v3(self.version))
        {
            let owner = self.ownership(entry, &[path]).await?;
            // A priority save may be selected before the rename. The
            // receipt will request another scan once the name is free.
            if owner.state == old {
                if owner.waiting_for_rename() {
                    return Ok(None);
                }
                if let Some((draft, deletion)) = owner.replacement() {
                    drop(guard);
                    self.replace_queued_delete(draft, deletion, path, expected)
                        .await?;
                    return Ok(None);
                }
            }
            if !owner.exclusive() {
                return Err(H::invalidated(TransferChange::PathOwner));
            }
            owner.state
        } else {
            self.edit_snapshot(entry, path, old.as_ref(), EditCheck::Publish)
                .await?
        };
        if self.defer_upload(&resources.entries[0], verified)? {
            return Ok(None);
        }
        if current != old {
            return Err(H::invalidated(TransferChange::UploadPlan));
        }
        // Cancelling an unrecoverable transfer can go directly from a
        // dispatch to a fresh plan. A save during cancellation still counts.
        let _rescan = previous
            .is_some_and(|p| !p.queued_block())
            .then(|| self.rescan_after_dispatch());
        self.advance(PushWrite::upload(
            old,
            next,
            UploadPhase::Planning,
            self.vault,
        ))
        .await
        .map(Some)
    }

    // The local move was deleted before dispatch. Its authenticated
    // original name is still live on the server. As on a normal rescan
    // of a recreated file, keep that history and cancel the unsent delete.
    pub(super) async fn replace_queued_delete(
        &self,
        draft: &StateRow,
        deletion: &StateRow,
        path: &str,
        expected: FileDigest,
    ) -> Result<StateRow, H::Error> {
        let resources = Resources {
            entries: vec![draft.entry_id.clone(), deletion.entry_id.clone()],
            paths: vec![path.to_owned()],
        };
        let id = deletion.entry_id.parse().map_err(H::invalid)?;
        let mut next = deletion.clone().into();
        self.draft_edit(&mut next, id, path, expected).await?;
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, Direction::Upload).await?;
        if resources
            .entries
            .iter()
            .any(|id| self.coordinator.recovery_pending(id))
        {
            return Err(H::invalid("Finish local recovery before uploading"));
        }
        // Both snapshots must still match. No bytes are published here.
        // A fresh scan checks any later save, growth or disappearance.
        let (edit, queued) = PushWrite::queued_edit(deletion.clone(), next);
        let writes = vec![PushWrite::retire_draft(draft.clone()), edit];
        let _rescan = self.rescan_after_dispatch();
        if !self.write_set(writes).await? {
            return Err(H::invalid("Replacement changed before planning"));
        }
        Ok(queued)
    }

    pub(super) async fn verify_edit(
        &self,
        target: &File,
        snapshot: &StateRow,
        check: EditCheck,
    ) -> Result<(), H::Error> {
        self.admit(&target.path, Direction::Upload).await?;
        if self
            .edit_snapshot(
                target.revision.entry_id,
                &target.path,
                Some(snapshot),
                check,
            )
            .await?
            .as_ref()
            != Some(snapshot)
        {
            return Err(H::invalidated(TransferChange::UploadEdit));
        }
        Ok(())
    }

    pub(super) fn dispatch(
        &self,
        file: &File,
        plan: StateRow,
        id: Id,
        sealed: &SealedRevision,
    ) -> (PushWrite, StateRow) {
        let mut input = plan.clone().into();
        self.set_edit(&mut input, file, id, sealed);
        PushWrite::upload(Some(plan), input, UploadPhase::Sending, self.vault)
    }
}

impl File {
    pub(super) fn edit_resources(&self, state: Option<&StateRow>) -> Resources {
        let mut resources = self.resources();
        if let Some(base) = state
            .and_then(|s| s.base.path.as_ref())
            .filter(|p| **p != self.path)
        {
            resources.paths.push(base.clone());
        }
        resources
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn rename_snapshot(
        &self,
        entry: Id,
        source: &str,
        path: &str,
    ) -> Result<ownership::Ownership, H::Error> {
        let owner = self.ownership(entry, &[source, path]).await?;
        if !owner.permits(&[path]) {
            return Err(H::invalidated(TransferChange::PathOwner));
        }
        Ok(owner)
    }

    pub(super) async fn edit_snapshot(
        &self,
        entry: Id,
        path: &str,
        expected: Option<&StateRow>,
        check: EditCheck,
    ) -> Result<Option<StateRow>, H::Error> {
        let Some(base) = expected
            .and_then(|s| s.base.path.as_deref())
            .filter(|&p| p != path)
        else {
            return self.snapshot(entry, path).await;
        };
        self.admit(base, Direction::Upload).await?;
        // An unclaimed source invalidates a plan, but must not prevent
        // cancellation or receipt recovery for a known V3 dispatch.
        let recovering = matches!(check, EditCheck::Recover)
            && expected.is_some_and(|s| s.base.v3.is_some() && (s.sending() || s.committing()));
        let appeared = !recovering && self.host.writer().exists(base).await?;
        let owner = self.rename_snapshot(entry, base, path).await?;
        if appeared && !owner.recreated_source() {
            return Err(H::invalidated(TransferChange::RenameSource));
        }
        Ok(owner.state)
    }
}
