//! Bind the queued source to a fresh transfer and guard each transition.
use super::*;
impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Confirm ownership once, including a create racing with a queued rename.
    pub(super) async fn claim_draft(
        &self,
        entry: Id,
        path: &str,
        expected: FileDigest,
        draft: &StateRow,
    ) -> Result<Option<crate::execution::coordinator::UploadClaim>, H::Error> {
        if self.coordinator.recovery_pending(&draft.entry_id) {
            return Ok(None);
        }
        let pending = draft
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing upload draft"))?;
        if !draft.keys_available(self.version)
            || !pending.queued_block()
            || pending.v3.is_none()
            || pending.blocked.is_some()
            || pending.base_revision != draft.base.revision
            || pending.op != Operation::Upsert
            || draft.entry_id != entry.to_string()
        {
            return Err(H::invalid("Incompatible pending mutation"));
        }
        if !match &draft.remote {
            Some(remote) => draft.base.v3.is_some() && draft.base.matches_live_source(remote),
            None => draft.base.revision == 0,
        } {
            return Err(H::invalid("Stale block edit base"));
        }
        let mut resources = Resources {
            entries: vec![entry.to_string()],
            paths: vec![path.to_owned()],
        };
        if let Some(base) = draft.base.path.as_ref().filter(|b| *b != path) {
            resources.paths.push(base.clone());
        }
        let guard = self.coordinator.acquire(&resources).await;
        if self.coordinator.recovery_pending(&draft.entry_id) {
            return Ok(None);
        }
        self.admit(path, Direction::Upload).await?;
        let current = if draft.base.revision == 0 && draft.editable_v3(self.version) {
            let owner = self.ownership(entry, &[path]).await?;
            // A priority save may be selected before the rename. The
            // receipt will request another scan once the name is free.
            if owner.state.as_ref() == Some(draft) {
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
            self.edit_snapshot(entry, path, draft).await?
        };
        if self.coordinator.recovery_pending(&draft.entry_id) {
            return Ok(None);
        }
        if current.as_ref() != Some(draft) {
            return Err(H::invalidated(TransferChange::UploadPlan));
        }
        Ok(Some(guard.release_for_upload()))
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
        let _guard = self.coordinator.acquire(&resources).await;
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
        expected: &StateRow,
    ) -> Result<Option<StateRow>, H::Error> {
        let Some(base) = expected.base.path.as_deref().filter(|&p| p != path) else {
            return self.snapshot(entry, path).await;
        };
        self.admit(base, Direction::Upload).await?;
        let appeared = self.host.writer().exists(base).await?;
        let owner = self.rename_snapshot(entry, base, path).await?;
        if appeared && !owner.recreated_source() {
            return Err(H::invalidated(TransferChange::RenameSource));
        }
        Ok(owner.state)
    }
}
