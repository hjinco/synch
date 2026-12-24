use super::attempt::EditCheck;
use super::*;
use crate::realtime::V3Proof;
use manifest::Source;
use sync_content::v3::{
    MIN_BLOCK, OVERHEAD, SealedRevision,
    plan::{Origin, Root, Scope},
};
use sync_core::publication::Submission;
use sync_vault_store::{Record, UploadPhase};

#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockStatus {
    Open,
    Missing,
    Sealed,
    Closed,
}

/// Only an attempt that has never sent a commit can be rolled back.
pub(super) struct Fresh {
    pub(super) legacy: Option<Box<Record>>,
}

fn block_status(
    status: &serde_json::Value,
    transfer: http::Upload,
    length: u64,
) -> Option<BlockStatus> {
    if status["transferId"] != transfer.transfer.to_string()
        || status["root"]["kind"] != "block"
        || status["root"]["blobId"] != transfer.root.to_string()
        || status["root"]["sizeBytes"] != length + OVERHEAD as u64
    {
        return None;
    }
    match (status["phase"].as_str()?, status["root"]["state"].as_str()?) {
        ("sealed", "live") => Some(BlockStatus::Sealed),
        ("open", "missing") => Some(BlockStatus::Open),
        _ => None,
    }
}

pub(super) enum UploadOutcome {
    Published(u64),
    // The old transfer is gone, but its verified source can be used again.
    Replan,
    // Cancellation reopened the edit. Wait for a scan to read the new bytes.
    Rescan,
}

enum UploadState {
    Cancelled,
    Sealed,
    ReceiptLookup,
}

/// An interrupted PUT needs the exact same ciphertext for replay. Move
/// it back into the evictable cache on failure or cancellation, and discard
/// it on confirmation. A successful transfer never needs a cache copy.
pub(super) struct RetryBody<B: Bytes + Clone, E> {
    pub(super) cache: Cache<B, E>,
    pub(super) vault: String,
    pub(super) root: String,
    pub(super) metadata: String,
    pub(super) bytes: Option<Charged<B>>,
}

impl<B: Bytes + Clone, E> Drop for RetryBody<B, E> {
    fn drop(&mut self) {
        if let Some(buffer) = self.bytes.take() {
            let (bytes, hold) = buffer.into_parts();
            drop(hold);
            self.cache
                .put_owned(&self.vault, &self.root, &self.metadata, bytes);
        }
    }
}

enum BlockUpload<B> {
    New(Charged<B>),
    Reuse,
    Resume(BlockStatus),
}

// A file up to the minimum partition size has exactly one block, including
// an empty file. A changed single-block base has nothing to reuse either.
// Leave manifests, moves, unchanged content and retries to the planner.
pub(super) fn fresh_direct(draft: &StateRow, length: u64) -> bool {
    let Some(pending) = &draft.dirty else {
        return false;
    };
    if length > MIN_BLOCK as u64
        || !pending.queued_block()
        || pending.upload_attempt().is_some()
        || !matches!(
            pending.v3.as_ref().and_then(|v| v.content_ref),
            Some(ContentRef::Block(_))
        )
    {
        return false;
    }
    if draft.base.revision == 0 {
        return draft.base.v3.is_none() && draft.remote.is_none();
    }
    draft.remote_matches_live_v3_base()
        && draft
            .local
            .as_ref()
            .is_some_and(|l| l.path == draft.base.path)
        && draft.base.hash != pending.hash
        && matches!(
            draft.base.v3.as_ref().and_then(|v| v.content_ref),
            Some(ContentRef::Block(_))
        )
}

impl<'h, H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'h, H, T> {
    /// Publish one stable edit. Never reinterpret an ambiguous v2 request as
    /// a fresh v3 upload. Both the file digest and the edit base are pinned.
    pub async fn push(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
    ) -> Result<u64, H::Error> {
        self.guarded(self.push_checked(entry, path, base, expected, None, true))
            .await?
            .ok_or_else(|| {
                if self.host.reader().is_none() {
                    H::invalid("Upload reader unavailable")
                } else {
                    H::invalid("Upload exceeds the device memory budget")
                }
            })
    }

    pub(super) async fn push_checked(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        verified: Option<&StateRow>,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        self.admit(path, true).await?;
        if base >= crate::MAX_SAFE_INTEGER || expected.length > sync_content::v3::MAX_FILE {
            return Err(H::invalid("Invalid upload edit"));
        }
        let direct = verified.is_some_and(|draft| fresh_direct(draft, expected.length));
        let Some(cost) = self.attempt_cost(path, expected.length, direct) else {
            return Ok(None);
        };
        let attempt = self
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Upload {
                    length: expected.length,
                    interactive,
                },
            )
            .await?;
        attempt.admit(path, true).await?;
        if attempt.attempt_cost(path, expected.length, direct) != Some(cost) {
            return Ok(None);
        }
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(
                attempt.push_reserved(entry, path, base, expected, verified, direct),
            ))
            .await
    }

    async fn push_reserved(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        verified: Option<&StateRow>,
        direct: bool,
    ) -> Result<Option<u64>, H::Error> {
        if self.coordinator.recovery_pending(&entry.to_string()) {
            return Err(H::invalid("Finish local recovery before uploading"));
        }
        // The queue authenticated this draft. start_plan checks the exact
        // entry and path ownership under lock before the first local write.
        let mut old = match verified
            .filter(|s| (direct || s.base.revision == 0) && s.editable_v3(self.version))
        {
            Some(draft) => Some(draft.clone()),
            None => {
                let current = self
                    .edit_snapshot(entry, path, verified, EditCheck::Recover)
                    .await?;
                if verified.is_some() && current.as_ref() != verified {
                    return Err(H::invalidated(TransferChange::Authorization));
                }
                current
            }
        };
        if old
            .as_ref()
            .is_some_and(|s| !s.keys_available(self.version))
        {
            return Err(H::invalid("Upload key version unavailable"));
        }
        if old.as_ref().is_some_and(|s| !s.matches_upload(self.vault)) {
            return Err(H::invalid("Upload attempt changed"));
        }
        if old.as_ref().map_or(0, |s| s.base.revision) != base
            || old.as_ref().is_some_and(|s| match &s.remote {
                Some(remote) => !s.base.matches_live_source(remote),
                None => base != 0,
            })
        {
            return Err(H::invalid("Stale block edit base"));
        }
        let scope = Scope {
            vault: self.vault,
            entry,
            key_version: self.version,
        };
        let target = |content_ref| File {
            revision: Revision {
                entry_id: entry,
                revision: base + 1,
                op: Operation::Upsert,
                content_ref: Some(content_ref),
            },
            file: expected,
            path: path.into(),
            version: self.version,
        };
        let pending = old.as_ref().and_then(|s| s.dirty.as_ref());
        if pending.is_some_and(|p| {
            p.v3.is_none()
                || p.blocked.is_some()
                || p.base_revision != base
                || p.op != Operation::Upsert
        }) {
            return Err(H::invalid("Incompatible pending mutation"));
        }
        // Only a dispatched root is authoritative. Resolve it before
        // allocating new IDs or relying on the source still being readable.
        if let Some(prior) = pending.filter(|p| !p.queued_block()) {
            let reference = prior
                .v3
                .as_ref()
                .and_then(|v| v.content_ref)
                .ok_or_else(|| H::invalid("Missing dispatched root"))?;
            let transfer = http::Upload {
                transfer: prior.mutation_id.parse().map_err(H::invalid)?,
                root: *reference.root_id(),
            };
            let state = old.as_mut().unwrap();
            if state.sending() {
                // A detached begin may still be heading to the server.
                // Wait before interpreting a missing upload as a lost reply.
                drop(Coordinator::transfer(self.vault, transfer.transfer).await);
            }
            let target = target(reference);
            let recovered = match reference {
                ContentRef::Manifest(_) => {
                    self.recover_manifest(&target, transfer, state, scope)
                        .await?
                }
                ContentRef::Block(_) => self.recover_block(&target, transfer, state, scope).await?,
                _ => return Err(H::invalid("Invalid dispatched root")),
            };
            match recovered {
                UploadOutcome::Published(cursor) => return Ok(Some(cursor)),
                UploadOutcome::Rescan => return Ok(None),
                UploadOutcome::Replan => {}
            }
        }
        let Some(mut snapshot) = self
            .start_plan(entry, path, expected, old, verified.is_some())
            .await?
        else {
            return Ok(None);
        };
        let mut source = self
            .stage(
                ResourceStage::Disk,
                self.host.upload_source(self.grant()?, path, expected),
            )
            .await?;
        let (target, origin) = if direct {
            // seal_block checks the actual bytes against the authenticated
            // digest before encryption. Always give the ciphertext a fresh ID.
            let root = ContentRef::Block(self.host.uuid()?);
            if snapshot
                .base
                .v3
                .as_ref()
                .is_some_and(|v| v.content_ref == Some(root))
            {
                return Err(H::invalid("Duplicate block ID"));
            }
            (target(root), Origin::Fresh)
        } else {
            let plan = self
                .plan_upload(path, scope, Some(&snapshot), &mut source)
                .await?;
            if plan.file() != expected {
                return Err(H::invalidated(TransferChange::UploadSource));
            }
            let target = target(plan.reference());
            match plan {
                Root::Manifest {
                    manifest, origins, ..
                } => {
                    return self
                        .push_manifest(target, snapshot, manifest, origins, source)
                        .await;
                }
                Root::Block(assignment) => (target, assignment.origin),
            }
        };
        let (sealed, body) = self.prepare(&target, origin, &source).await?;
        match self
            .push_block(&target, sealed, body, source, &mut snapshot)
            .await?
        {
            UploadOutcome::Published(cursor) => Ok(Some(cursor)),
            UploadOutcome::Rescan => Ok(None),
            UploadOutcome::Replan => Err(H::invalid("Unresolved fresh upload")),
        }
    }

    pub(super) async fn reopen_upload(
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
    pub(super) async fn resume_source<'a>(
        &'a self,
        target: &'a File,
        pending: &StateRow,
        scope: Scope,
    ) -> Result<Option<impl Source<Error = H::Error, Bytes = H::Bytes> + use<'h, 'a, H, T>>, H::Error>
    {
        let path = &target.path;
        if let Some(base) = pending.base.path.as_deref().filter(|&p| p != path) {
            self.admit(base, true).await?;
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
                self.check(path, true)?;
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

    async fn recover_block(
        &self,
        target: &File,
        transfer: http::Upload,
        snapshot: &mut StateRow,
        scope: Scope,
    ) -> Result<UploadOutcome, H::Error> {
        let sealed = self.reopen_upload(target, snapshot).await?;
        let path = &target.path;
        let request = transfer.status(None, None).map_err(H::invalid)?;
        let status = match self.send(path, true, request, None).await {
            Err(e) if H::transfer_closed(&e) => BlockStatus::Closed,
            Err(e) if H::transfer_missing(&e) => BlockStatus::Missing,
            Err(e) => return Err(e),
            Ok(Reply::Json(reply)) => block_status(&reply, transfer, target.file.length)
                .ok_or_else(|| H::invalid("Unresolved block transfer"))?,
            _ => return Err(H::invalid("Unresolved block transfer")),
        };
        if status == BlockStatus::Open && snapshot.committing() {
            return Err(H::invalid("Unexpected open transfer after commit"));
        }
        let Some(source) = self.resume_source(target, snapshot, scope).await? else {
            let fresh = (status == BlockStatus::Open || snapshot.sending())
                .then_some(Fresh { legacy: None });
            return self
                .recover_changed(target, transfer, &sealed, snapshot, fresh)
                .await;
        };
        self.push_block(
            target,
            sealed,
            BlockUpload::Resume(status),
            source,
            snapshot,
        )
        .await
    }

    async fn push_block(
        &self,
        target: &File,
        sealed: SealedRevision,
        body: BlockUpload<H::Bytes>,
        mut source: impl Source<Error = H::Error, Bytes = H::Bytes>,
        snapshot: &mut StateRow,
    ) -> Result<UploadOutcome, H::Error> {
        let mutation = snapshot.upload_id().map_err(H::invalid)?;
        source.release_bytes();
        let sending = Coordinator::transfer(self.vault, mutation).await;
        let resources = target.edit_resources(Some(snapshot));
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.verify_edit(target, snapshot, EditCheck::Publish)
            .await?;
        self.stage(ResourceStage::Disk, source.check_open()).await?;
        let fresh = if let BlockUpload::Resume(status) = &body {
            (*status == BlockStatus::Open || snapshot.sending()).then_some(Fresh { legacy: None })
        } else {
            let (write, pending) = self.dispatch(target, snapshot.clone(), mutation, &sealed);
            self.write_block(write).await?;
            *snapshot = pending;
            Some(Fresh { legacy: None })
        };
        drop(guard);

        let transfer = http::Upload {
            transfer: mutation,
            root: target.direct().map_err(H::invalid)?.id,
        };
        let direct = matches!(body, BlockUpload::New(_))
            && snapshot
                .base
                .path
                .as_ref()
                .is_none_or(|p| p == &target.path);
        let state = self
            .upload(target, transfer, &sealed, body, Hold::retain(sending))
            .await?;
        if matches!(state, UploadState::Cancelled) {
            return Ok(UploadOutcome::Replan);
        }
        let commits = if direct {
            self.commit_queue(target)?
        } else {
            None
        };
        {
            let _slot = commits
                .and(self.pipeline.as_ref())
                .and_then(|p| p.transfer_slot());
            if !self
                .prepare_commit(target, transfer, snapshot, &source, fresh)
                .await?
            {
                return Ok(UploadOutcome::Rescan);
            }
        }
        let published = if let Some(commits) = commits {
            let result = commits.submit(self, mutation, sealed, snapshot).await?;
            let _slot = self.pipeline.as_ref().and_then(|p| p.transfer_slot());
            self.record_rejection(snapshot, &result).await?;
            self.apply_commit(target, snapshot, result).await?
        } else {
            self.finish_upload(target, transfer, &sealed, snapshot)
                .await?
        };
        match published {
            Ok(cursor) => Ok(UploadOutcome::Published(cursor)),
            Err(e)
                if matches!(state, UploadState::ReceiptLookup)
                    && self.rejected_upload(snapshot, &e) =>
            {
                Ok(UploadOutcome::Replan)
            }
            Err(e) => Err(self.host.rejected(e)),
        }
    }

    // False means newer contents superseded a cancellable upload.
    pub(super) async fn prepare_commit(
        &self,
        target: &File,
        transfer: http::Upload,
        pending: &mut StateRow,
        source: &impl Source<Error = H::Error>,
        fresh: Option<Fresh>,
    ) -> Result<bool, H::Error> {
        let path = &target.path;
        let resources = target.edit_resources(Some(pending));
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.verify_edit(target, pending, EditCheck::Publish)
            .await?;
        let work = crate::engine::outgoing(pending, self.vault).map_err(H::invalid)?;
        let submission = work
            .before_submit(
                crate::engine::mutation(transfer.transfer),
                self.coordinator.upload_superseded(transfer.transfer),
            )
            .map_err(|_| H::invalidated(TransferChange::UploadEdit))?;
        // Disk may already contain a save whose watcher is waiting on this lock.
        let current = match submission {
            Submission::Superseded => Ok(false),
            Submission::VerifyAndMark | Submission::VerifyReplay => {
                self.stage(ResourceStage::ReadAndHash, source.check_current())
                    .await
            }
        };
        if !matches!(current, Ok(true)) {
            drop(guard);
            if let Some(fresh) = fresh {
                self.cancel_fresh(target, transfer, pending, fresh).await?;
                return current;
            }
            return Err(current
                .err()
                .unwrap_or_else(|| H::invalidated(TransferChange::UploadSource)));
        }
        self.admit(path, true).await?;
        // After this CAS even a lost reply can only be resolved as this
        // exact commit. Older unmarked dispatches are already ambiguous.
        if submission == Submission::VerifyAndMark {
            let mut input: StateInput = pending.clone().into();
            // The receipt window starts with the first possible commit.
            input.dirty.as_mut().unwrap().created_at = self.host.now();
            let (write, committing) = PushWrite::upload(
                Some(pending.clone()),
                input,
                UploadPhase::Committing,
                self.vault,
            );
            self.write_block(write).await?;
            *pending = committing;
        }
        drop(guard);
        Ok(true)
    }

    pub(super) fn rejected_upload(&self, pending: &StateRow, rejection: &ServerRejection) -> bool {
        matches!(rejection.code.as_str(), "invalid_upload" | "upload_expired")
            && pending
                .dirty
                .as_ref()
                .is_some_and(|p| self.receipt_valid(p.created_at))
    }

    // A crash may fall between persisting the commit and sending it. Once
    // cancellation succeeds the server can only replay a receipt or reject
    // this exact mutation. Never publish the superseded file on a retry.
    pub(super) async fn recover_changed(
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
        if let Some(fresh) = fresh {
            self.cancel_fresh(target, transfer, pending, fresh).await?;
            return if saved {
                Ok(UploadOutcome::Rescan)
            } else {
                Err(error)
            };
        }
        let Some(p) = pending
            .dirty
            .as_ref()
            .filter(|p| p.upload_phase() == Some(UploadPhase::Committing))
        else {
            return Err(error);
        };
        self.verify_edit(target, pending, EditCheck::Recover)
            .await?;
        self.send(&target.path, true, transfer.cancel(), None)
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
            Err(rejection) if self.rejected_upload(pending, &rejection) => {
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

    pub(super) async fn finish_upload(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        pending: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let id = transfer.transfer;
        if !pending
            .dirty
            .as_ref()
            .is_some_and(|p| self.receipt_valid(p.created_at))
        {
            return Err(H::invalid("Reconcile the pending upload revision"));
        }
        let accepted = self.commit_journal(id, sealed, pending).await?;
        self.apply_commit(target, pending, accepted).await
    }

    async fn apply_commit(
        &self,
        target: &File,
        pending: &StateRow,
        accepted: Result<u64, ServerRejection>,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let path = &target.path;
        let resources = target.edit_resources(Some(pending));
        if accepted.is_ok() {
            let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            self.admit(path, true).await?;
            self.acknowledge(
                pending.clone(),
                target.row(self.host.now()),
                target.revision.entry_id,
                true,
            )
            .await?;
        }
        Ok(accepted)
    }

    pub(super) async fn commit_journal(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        journal: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let proof = crate::engine::commit_proof(journal, self.vault, mutation, sealed)
            .map_err(H::invalid)?;
        let result = self.send_commit(mutation, sealed, proof).await?;
        self.record_rejection(journal, &result).await?;
        Ok(result)
    }

    pub(super) async fn record_rejection(
        &self,
        journal: &StateRow,
        result: &Result<u64, ServerRejection>,
    ) -> Result<(), H::Error> {
        // Only an identity-checked rejection proves this request did not
        // commit. A transport error or malformed reply keeps the exact
        // dispatch journal for receipt or authenticated echo recovery.
        if matches!(result, Err(e) if e.code == "stale_revision") {
            self.reject_dispatch(journal).await?;
        }
        Ok(())
    }

    pub(super) async fn send_commit(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        proof: V3Proof,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let item = V3Mutation::new(mutation, sealed, proof).map_err(H::invalid)?;
        self.check_generation()?;
        let batch = self.host.commit(item).await?;
        self.check_generation()?;
        let [reply] = batch
            .results
            .try_into()
            .map_err(|_| H::invalid("Invalid transfer commit batch"))?;
        let revision = sealed.revision();
        reply
            .single(
                &revision.entry_id.to_string(),
                &mutation.to_string(),
                revision.revision - 1,
            )
            .map_err(H::invalid)
    }

    pub(super) async fn cancel_fresh(
        &self,
        target: &File,
        transfer: http::Upload,
        pending: &StateRow,
        fresh: Fresh,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let _guard = Coordinator::transfer(self.vault, transfer.transfer).await;
        match self.send(path, true, transfer.cancel(), None).await {
            Ok(_) => {}
            Err(e) if pending.sending() && (H::transfer_missing(&e) || H::transfer_closed(&e)) => {}
            Err(e) => return Err(e),
        }
        self.restore_fresh(target, pending, fresh).await
    }

    pub(super) async fn restore_fresh(
        &self,
        target: &File,
        pending: &StateRow,
        fresh: Fresh,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let resources = target.edit_resources(Some(pending));
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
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

    async fn prepare(
        &self,
        target: &File,
        origin: Origin,
        source: &impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<(SealedRevision, BlockUpload<H::Bytes>), H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let sealed = self
            .crypto(cipher.seal_for_commit(target.revision, &target.metadata()))
            .await?;
        let block = target.direct().map_err(H::invalid)?;
        let body = match origin {
            Origin::Verified => BlockUpload::Reuse,
            Origin::Fresh => {
                let bytes = self.grant()?.track(
                    self.stage(ResourceStage::Disk, source.read(0, block.length))
                        .await?,
                )?;
                let sealed = self.crypto(cipher.seal_block(block, &bytes)).await?;
                BlockUpload::New(self.grant()?.track(sealed)?)
            }
            Origin::Repeated => return Err(H::invalid("Repeated direct root")),
        };
        Ok((sealed, body))
    }

    async fn upload(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        body: BlockUpload<H::Bytes>,
        sending: Hold,
    ) -> Result<UploadState, H::Error> {
        let path = &target.path;
        let vault = self.vault.to_string();
        let root = transfer.root.to_string();
        let cache = self.host.cache()?;
        let fresh = matches!(body, BlockUpload::New(_));
        let bytes = match body {
            BlockUpload::New(bytes) => Some(bytes),
            BlockUpload::Reuse => None,
            BlockUpload::Resume(status) => {
                match status {
                    BlockStatus::Closed | BlockStatus::Sealed => {
                        cache.forget(&root);
                        return Ok(if status == BlockStatus::Closed {
                            UploadState::ReceiptLookup
                        } else {
                            UploadState::Sealed
                        });
                    }
                    BlockStatus::Open | BlockStatus::Missing => {}
                }
                let Some(original) = cache.take(&vault, &root, sealed.wire()) else {
                    if status == BlockStatus::Missing {
                        // A missing transfer might already have a receipt.
                        return Ok(UploadState::ReceiptLookup);
                    }
                    // Only a confirmed open and missing root permits cancellation.
                    self.send(path, true, transfer.cancel(), None).await?;
                    return Ok(UploadState::Cancelled);
                };
                Some(self.grant()?.track(original)?)
            }
        };
        let retry = RetryBody {
            cache: cache.clone(),
            vault,
            root: root.clone(),
            metadata: sealed.wire().to_owned(),
            bytes,
        };
        let checksum = match retry.bytes.as_deref() {
            Some(b) => Some(
                self.stage(ResourceStage::Cpu, async {
                    Ok(FileDigest::from_buffer(b).sha256)
                })
                .await?,
            ),
            None => None,
        };
        let entry = target.revision.entry_id;
        let base = target.revision.revision - 1;
        let length = target.file.length;
        let single = async |mut retry: RetryBody<H::Bytes, H::Error>| {
            let request = transfer
                .begin(
                    entry,
                    transfer.transfer,
                    base,
                    length as usize + OVERHEAD,
                    checksum.map_or(http::Root::ReuseBlock, http::Root::Block),
                )
                .map_err(H::invalid)?;
            let reply = self
                .begin_upload(path, request, retry.bytes.as_deref(), sending.clone())
                .await?;
            if !confirmed(reply, transfer, length) {
                return Err(H::invalid("Block transfer is not sealed for this edit"));
            }
            retry.bytes = None;
            Ok(http::batch::Outcome::Sealed)
        };
        let outcome = if fresh && let Some(checksum) = checksum {
            let item = http::batch::Put {
                transfer: transfer.transfer,
                mutation: transfer.transfer,
                root: transfer.root,
                entry,
                base,
                checksum,
            };
            self.send_direct_put(path, item, retry, sending.clone(), single)
                .await?
        } else {
            single(retry).await?
        };
        use http::batch::Outcome;
        match outcome {
            // Neither HTTP status is a local acknowledgement. Only commit
            // with the exact same mutation can advance this edit.
            Outcome::Sealed | Outcome::Receipt => Ok(UploadState::Sealed),
            Outcome::Pending => {
                // A pending response may still have a live write. Query the
                // original transfer once and retain the journal if unresolved.
                self.admit(path, true).await?;
                let request = transfer.status(None, None).map_err(H::invalid)?;
                let reply = self.send(path, true, request, None).await?;
                if !confirmed(reply, transfer, length) {
                    return Err(H::invalid("Block upload is still pending"));
                }
                cache.forget(&root);
                Ok(UploadState::Sealed)
            }
            Outcome::Rejected(code) => Err(H::batch_error(code)),
            Outcome::NotAttempted => Err(H::batch_error("not_attempted".into())),
        }
    }
}

fn confirmed<B>(reply: Reply<B>, transfer: http::Upload, length: u64) -> bool {
    let Reply::Json(status) = reply else {
        return false;
    };
    block_status(&status, transfer, length) == Some(BlockStatus::Sealed)
        || (status["phase"] == "receipt" && status["transferId"] == transfer.transfer.to_string())
}
