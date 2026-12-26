//! Recover the original sealed request and source. Both manifest and
//! direct uploads must pass through the same commit and rollback gates.
use super::*;
use sync_core::publication::recovery::{Changed, Journal, Rejection, Resolution};

pub(super) fn reason(rejection: &ServerRejection) -> Rejection {
    match rejection.code.as_str() {
        "invalid_upload" | "upload_expired" => Rejection::InvalidTransfer,
        "stale_revision" => Rejection::Stale,
        _ => Rejection::Other,
    }
}

pub(in crate::transfer::v3) fn journal(state: &StateRow) -> Journal {
    if state.sending() {
        Journal::Sending
    } else if state.committing() {
        Journal::Committing
    } else {
        Journal::Unmarked
    }
}

impl<'h, H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'h, H, T> {
    pub(in crate::transfer::v3) fn resolve_rejection(
        &self,
        state: &StateRow,
        rejection: &ServerRejection,
        context: Context,
    ) -> Resolution {
        let reason = reason(rejection);
        let Some(check) = reason.check(context) else {
            return Resolution::Propagate;
        };
        check.resolve(
            state
                .dirty
                .as_ref()
                .is_some_and(|p| self.receipt_valid(p.created_at)),
        )
    }

    pub(in crate::transfer::v3) fn transfer_result(
        &self,
        state: &StateRow,
        reply: Result<u64, ServerRejection>,
        receipt_only: bool,
    ) -> Result<UploadOutcome, H::Error> {
        let context = if receipt_only {
            Context::Lookup
        } else {
            Context::Publish
        };
        match reply {
            Ok(cursor) => Ok(UploadOutcome::Published(cursor)),
            Err(e) if self.resolve_rejection(state, &e, context) == Resolution::Replan => {
                Ok(UploadOutcome::Replan)
            }
            Err(e) => Err(self.host.rejected(e)),
        }
    }

    pub(in crate::transfer::v3) async fn reopen_upload(
        &self,
        target: &File,
        snapshot: &StateRow,
    ) -> Result<SealedRevision, H::Error> {
        let p = snapshot.dirty.as_ref().unwrap();
        if !snapshot.sending() && !self.receipt_valid(p.created_at) {
            return Err(H::invalid("Reconcile the pending upload revision"));
        }
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let (sealed, opened) = self
            .crypto(cipher.reopen_for_commit(target.revision, &p.encrypted_metadata))
            .await?;
        let row = target.row(p.created_at);
        if opened != target.metadata() || p.v3 != row.v3 || p.hash != row.hash {
            return Err(H::invalid("Pending upload no longer matches the source"));
        }
        Ok(sealed)
    }

    /// Only a confirmed change returns None. Preserve confirmed transfer
    /// progress on a transient read, scratch-space or admission failure.
    pub(in crate::transfer::v3) async fn resume_source<'a>(
        &'a self,
        target: &'a File,
        pending: &StateRow,
        scope: Scope,
    ) -> Result<Option<impl Source<Error = H::Error, Bytes = H::Bytes> + use<'h, 'a, H, T>>, H::Error>
    {
        let path = &target.path;
        if let Some(base) = pending.base.path.as_deref().filter(|&p| p != path) {
            self.admit(base, Direction::Upload).await?;
            if self.host.writer().exists(base).await? {
                let owner = self
                    .rename_snapshot(target.revision.entry_id, base, path)
                    .await?;
                if owner.state.as_ref() != Some(pending) {
                    return Err(H::invalidated(TransferChange::UploadEdit));
                }
                if !owner.recreated_source() {
                    return Ok(None);
                }
            }
        }
        let mut source = match self
            .stage(
                ResourceStage::Disk,
                self.host.upload_source(self.grant()?, path, target.file),
            )
            .await
        {
            Ok(source) => source,
            Err(error) => {
                self.check(path, Direction::Upload)?;
                let changed = match self.host.verification_size(path).await? {
                    Some(size) => size != target.file.length,
                    None => !self.host.writer().exists(path).await?,
                };
                return if changed { Ok(None) } else { Err(error) };
            }
        };
        let root = self
            .stage(ResourceStage::ReadAndHash, source.plan(scope, None))
            .await?;
        if root.file() != target.file {
            return Ok(None);
        }
        if !matches!(
            (&root, target.revision.content_ref),
            (Root::Block(_), Some(ContentRef::Block(_)))
                | (Root::Manifest { .. }, Some(ContentRef::Manifest(_)))
        ) {
            return Err(H::invalid("Upload partition mismatch"));
        }
        Ok(Some(source))
    }

    pub(super) async fn recover_block(
        &self,
        target: &File,
        transfer: http::Upload,
        snapshot: &mut StateRow,
        scope: Scope,
    ) -> Result<UploadOutcome, H::Error> {
        let sealed = self.reopen_upload(target, snapshot).await?;
        let path = &target.path;
        let request = transfer.status(None, None).map_err(H::invalid)?;
        let status = match self.send(path, Direction::Upload, request, None).await {
            Err(e) if H::transfer_closed(&e) => BlockStatus::Closed,
            Err(e) if H::transfer_missing(&e) => BlockStatus::Missing,
            Err(e) => return Err(e),
            Ok(Reply::Json(reply)) => block_status(&reply, transfer, target.file.length)
                .ok_or_else(|| H::invalid("Unresolved block transfer"))?,
            _ => return Err(H::invalid("Unresolved block transfer")),
        };
        let resume = journal(snapshot)
            .resume(status)
            .ok_or_else(|| H::invalid("Unexpected open transfer after commit"))?;
        let Some(source) = self.resume_source(target, snapshot, scope).await? else {
            let fresh = resume.rollback.then_some(Fresh { legacy: None });
            return self
                .recover_changed(target, transfer, &sealed, snapshot, fresh)
                .await;
        };
        self.push_block(
            target,
            sealed,
            BlockUpload::Resume(resume),
            source,
            snapshot,
        )
        .await
    }

    // A crash may fall between persisting the commit and sending it. Once
    // cancellation succeeds the server can only replay a receipt or reject
    // this exact mutation. Never publish the superseded file on a retry.
    pub(in crate::transfer::v3) async fn recover_changed(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        pending: &StateRow,
        fresh: Option<Fresh>,
    ) -> Result<UploadOutcome, H::Error> {
        let error = H::invalidated(TransferChange::UploadSource);
        // A restart loses watcher notifications. Once cancellation or rejection
        // is confirmed, the rescan can pick up a replacement at the same path.
        // Missing files and moves still require ownership recovery.
        let saved = pending
            .base
            .path
            .as_deref()
            .is_none_or(|base| base == target.path)
            && self.host.writer().exists(&target.path).await?;
        match journal(pending).changed(fresh.is_some()) {
            Changed::RollBack => {
                self.cancel_fresh(target, transfer, pending, fresh.unwrap())
                    .await?;
                return if saved {
                    Ok(UploadOutcome::Rescan)
                } else {
                    Err(error)
                };
            }
            Changed::KeepJournal => return Err(error),
            Changed::CancelAndResolve => {}
        }
        let p = pending
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing upload journal"))?;
        self.verify_edit(target, pending, EditCheck::Recover)
            .await?;
        self.send(&target.path, Direction::Upload, transfer.cancel(), None)
            .await?;
        self.verify_edit(target, pending, EditCheck::Recover)
            .await?;
        if !self.receipt_valid(p.created_at) {
            return Err(error);
        }
        match self
            .finish_upload(target, transfer, sealed, pending)
            .await?
        {
            Ok(cursor) => Ok(UploadOutcome::Published(cursor)),
            Err(rejection)
                if self.resolve_rejection(pending, &rejection, Context::Cancelled)
                    == Resolution::Reopen =>
            {
                self.reopen_dispatch(pending).await?;
                if saved {
                    Ok(UploadOutcome::Rescan)
                } else {
                    Err(error)
                }
            }
            Err(rejection) => Err(self.host.rejected(rejection)),
        }
    }

    pub(in crate::transfer::v3) async fn cancel_fresh(
        &self,
        target: &File,
        transfer: http::Upload,
        pending: &StateRow,
        fresh: Fresh,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let _guard = Coordinator::transfer(self.vault, transfer.transfer).await;
        match self
            .send(path, Direction::Upload, transfer.cancel(), None)
            .await
        {
            Ok(_) => {}
            Err(e) if pending.sending() && (H::transfer_missing(&e) || H::transfer_closed(&e)) => {}
            Err(e) => return Err(e),
        }
        self.restore_fresh(target, pending, fresh).await
    }

    pub(in crate::transfer::v3) async fn restore_fresh(
        &self,
        target: &File,
        pending: &StateRow,
        fresh: Fresh,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let resources = target.edit_resources(Some(pending));
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, Direction::Upload).await?;
        if self
            .edit_snapshot(
                target.revision.entry_id,
                path,
                Some(pending),
                EditCheck::Recover,
            )
            .await?
            .as_ref()
            == Some(pending)
        {
            // Clearing just the mutation would orphan an uninstalled local
            // revision. Keep it editable until the next scan replaces it.
            if let Some(legacy) = fresh.legacy {
                // A migrated v2 base needs its original authenticated intent.
                let restore = Op::Restore(vec![(pending.entry_id.clone(), Some(*legacy))]);
                store::run(self.tables, restore).await.map_err(Into::into)?;
            } else {
                self.reopen_dispatch(pending).await?;
            }
        }
        Ok(())
    }
}
