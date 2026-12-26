use super::attempt::EditCheck;
use super::*;
use manifest::Source;
use sync_content::v3::{
    MIN_BLOCK, OVERHEAD, SealedRevision,
    plan::{Origin, Root, Scope},
};
use sync_core::{
    planner::{
        Planner,
        push::{self as plan, AfterCheck, Body, Seal, SourceCheck},
    },
    publication::Submission,
};
use sync_protocol::realtime::V3Proof;
use sync_vault_store::{Record, UploadPhase};

mod recovery;
pub(super) use recovery::journal;
use sync_core::publication::recovery::{Block, Context, Resume, Status as BlockStatus};

/// Only an attempt that has never sent a commit can be rolled back.
pub(super) struct Fresh {
    pub(super) legacy: Option<Box<Record>>,
}

fn finish(result: &Result<u64, ServerRejection>) -> plan::Finish {
    Planner::published(result.as_ref().map(|_| ()).map_err(recovery::reason))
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

impl UploadOutcome {
    pub(super) fn fresh<H: Host>(self) -> Result<Option<u64>, H::Error> {
        match self {
            Self::Published(cursor) => Ok(Some(cursor)),
            Self::Rescan => Ok(None),
            Self::Replan => Err(H::invalid("Unresolved fresh upload")),
        }
    }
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
    New {
        bytes: Charged<B>,
        checksum: Option<[u8; 32]>,
    },
    Reuse,
    Resume(Resume),
}

// A file up to the minimum partition size has exactly one block, including
// an empty file. A changed single-block base has nothing to reuse either.
// Leave manifests, moves, unchanged content and retries to the planner.
pub(super) fn fresh_direct(draft: &StateRow, length: u64) -> bool {
    let Some(pending) = &draft.dirty else {
        return false;
    };
    let fresh = pending.queued_block()
        && pending.upload_attempt().is_none()
        && matches!(
            pending.v3.as_ref().and_then(|v| v.content_ref),
            Some(ContentRef::Block(_))
        );
    let base = if draft.base.revision == 0 && draft.base.v3.is_none() && draft.remote.is_none() {
        plan::Base::New
    } else if draft.remote_matches_live_v3_base()
        && matches!(
            draft.base.v3.as_ref().and_then(|v| v.content_ref),
            Some(ContentRef::Block(_))
        )
    {
        plan::Base::Block {
            same_name: draft
                .local
                .as_ref()
                .is_some_and(|l| l.path == draft.base.path),
            same_digest: draft.base.hash == pending.hash,
        }
    } else {
        plan::Base::Other
    };
    Planner::seal(base, fresh, length, MIN_BLOCK as u64) == Seal::Direct
}

impl<'h, H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'h, H, T> {
    /// Publish one stable edit. Never reinterpret an ambiguous v2 request as
    /// a fresh v3 upload. Both the file digest and the edit base are pinned.
    #[cfg(test)]
    pub(super) async fn push(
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
        queued: Option<(&StateRow, Body)>,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        self.admit(path, Direction::Upload).await?;
        if base >= sync_platform::MAX_SAFE_INTEGER || expected.length > sync_content::v3::MAX_FILE {
            return Err(H::invalid("Invalid upload edit"));
        }
        let direct = queued.is_some_and(|(draft, body)| {
            body == Body::Seal && fresh_direct(draft, expected.length)
        });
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
        attempt.admit(path, Direction::Upload).await?;
        if attempt.attempt_cost(path, expected.length, direct) != Some(cost) {
            return Ok(None);
        }
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(
                attempt.push_reserved(entry, path, base, expected, queued, direct),
            ))
            .await
    }

    async fn push_reserved(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        queued: Option<(&StateRow, Body)>,
        direct: bool,
    ) -> Result<Option<u64>, H::Error> {
        let verified = queued.map(|(state, _)| state);
        if self.defer_upload(&entry.to_string(), verified.is_some())? {
            return Ok(None);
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
        let body = match queued {
            Some((_, body)) => body,
            None => {
                let work = old
                    .as_ref()
                    .filter(|state| state.dirty.is_some())
                    .map(|state| crate::execution::observation::outgoing(state, self.vault))
                    .transpose()
                    .map_err(H::invalid)?;
                Body::restore(work).map_err(|_| H::invalid("Incompatible pending mutation"))?
            }
        };
        // Only a dispatched root is authoritative. Resolve it before
        // allocating new IDs or relying on the source still being readable.
        if let Some(previous) = body.previous() {
            let prior = pending.ok_or_else(|| H::invalid("Missing dispatched upload"))?;
            let reference = prior
                .v3
                .as_ref()
                .and_then(|v| v.content_ref)
                .ok_or_else(|| H::invalid("Missing dispatched root"))?;
            let transfer = http::Upload {
                transfer: prior.mutation_id.parse().map_err(H::invalid)?,
                root: *reference.root_id(),
            };
            if previous != crate::execution::observation::mutation(transfer.transfer) {
                return Err(H::invalid("Upload operation changed"));
            }
            let state = old.as_mut().unwrap();
            if matches!(body, Body::Resume(_)) {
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
        let (sealed, body) = self.prepare(&target, origin, &mut source).await?;
        self.push_block(&target, sealed, body, source, &mut snapshot)
            .await?
            .fresh::<H>()
    }

    pub(super) fn upload_command(
        &self,
        snapshot: &StateRow,
        operation: Id,
        payload: plan::Payload,
    ) -> Result<plan::Upload, H::Error> {
        crate::execution::observation::outgoing(snapshot, self.vault)
            .map_err(H::invalid)?
            .upload(crate::execution::observation::mutation(operation), payload)
            .map_err(|_| H::invalidated(TransferChange::UploadEdit))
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
        let fresh = if let BlockUpload::Resume(resume) = &body {
            resume.rollback.then_some(Fresh { legacy: None })
        } else {
            *snapshot = self
                .advance(self.dispatch(target, snapshot.clone(), mutation, &sealed))
                .await?;
            Some(Fresh { legacy: None })
        };
        drop(guard);

        let transfer = http::Upload {
            transfer: mutation,
            root: target.direct().map_err(H::invalid)?.id,
        };
        let payload = match &body {
            BlockUpload::New { .. } => plan::Payload::Block {
                moved: snapshot
                    .base
                    .path
                    .as_ref()
                    .is_some_and(|p| p != &target.path),
            },
            BlockUpload::Reuse => plan::Payload::Reused,
            BlockUpload::Resume(_) => plan::Payload::Retry,
        };
        let command = self.upload_command(snapshot, mutation, payload)?;
        let state = self
            .upload(target, transfer, &sealed, body, Hold::retain(sending))
            .await?;
        if matches!(state, UploadState::Cancelled) {
            return Ok(UploadOutcome::Replan);
        }
        let commits = if command == plan::Upload::Batchable {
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
        self.transfer_result(
            snapshot,
            published,
            matches!(state, UploadState::ReceiptLookup),
        )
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
        let work =
            crate::execution::observation::outgoing(pending, self.vault).map_err(H::invalid)?;
        let submission = work
            .before_submit(
                crate::execution::observation::mutation(transfer.transfer),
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
        let source = match current {
            Ok(true) => SourceCheck::Current,
            Ok(false) => SourceCheck::Changed,
            Err(_) => SourceCheck::Unreadable,
        };
        let next = submission.checked(source, fresh.is_some());
        #[cfg(feature = "test-support")]
        self.host.planned_file(
            crate::execution::observation::entry_id(target.revision.entry_id),
            next.into(),
        );
        match next {
            AfterCheck::Cancel => {
                drop(guard);
                self.cancel_fresh(target, transfer, pending, fresh.unwrap())
                    .await?;
                return current.map(|_| false);
            }
            AfterCheck::KeepJournal => {
                return Err(current
                    .err()
                    .unwrap_or_else(|| H::invalidated(TransferChange::UploadSource)));
            }
            AfterCheck::RecordCommit | AfterCheck::Replay => {}
        }
        self.admit(path, Direction::Upload).await?;
        // After this CAS even a lost reply can only be resolved as this
        // exact commit. Older unmarked dispatches are already ambiguous.
        if next == AfterCheck::RecordCommit {
            let mut input: StateInput = pending.clone().into();
            // The receipt window starts with the first possible commit.
            input.dirty.as_mut().unwrap().created_at = self.host.now();
            *pending = self
                .advance(PushWrite::upload(
                    Some(pending.clone()),
                    input,
                    UploadPhase::Committing,
                    self.vault,
                ))
                .await?;
        }
        drop(guard);
        Ok(true)
    }

    pub(super) async fn finish_upload(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        pending: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        // A direct commit may bypass the collector. Revalidate after
        // the committing journal write, before submitting to the socket.
        self.admit(&target.path, Direction::Upload).await?;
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
        if finish(&accepted) == plan::Finish::Acknowledge {
            let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            self.admit(path, Direction::Upload).await?;
            self.acknowledge(
                pending.clone(),
                target.row(self.host.now()),
                target.revision.entry_id,
                Direction::Upload,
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
        let proof =
            crate::execution::observation::commit_proof(journal, self.vault, mutation, sealed)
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
        if finish(result) == plan::Finish::Reopen {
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
        let batch = self
            .host
            .commit(item)
            .await
            .inspect_err(|error| self.observe_upload_error(error))?;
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
            .inspect(|decision| self.observe_commit(decision))
            .map_err(H::invalid)
    }

    async fn prepare(
        &self,
        target: &File,
        origin: Origin,
        source: &mut impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<(SealedRevision, BlockUpload<H::Bytes>), H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let block = target.direct().map_err(H::invalid)?;
        let metadata = target.metadata();
        match origin {
            Origin::Verified => {
                let sealed = self
                    .crypto(cipher.seal_for_commit(target.revision, &metadata))
                    .await?;
                return Ok((sealed, BlockUpload::Reuse));
            }
            Origin::Repeated => return Err(H::invalid("Repeated direct root")),
            Origin::Fresh => {}
        }
        let grant = self.grant()?;
        let plain = match source.take_direct() {
            Some(snapshot) => snapshot,
            None => grant.track(
                self.stage(ResourceStage::Disk, source.read(0, block.length))
                    .await?,
            )?,
        };
        // Release the reader before crypto. For a compact note, share one
        // CPU turn for metadata, digest verification, sealing and checksum.
        let (sealed, bytes, checksum) = if u64::from(block.length) <= pricing::BATCH_BYTES {
            self.crypto(async {
                let sealed = cipher.seal_for_commit(target.revision, &metadata).await?;
                self.check_generation()
                    .map_err(sync_content::crypto::Error::Host)?;
                let bytes = cipher.seal_block(block, &plain).await?;
                let checksum = FileDigest::from_buffer(&bytes).sha256;
                Ok((sealed, bytes, Some(checksum)))
            })
            .await?
        } else {
            let sealed = self
                .crypto(cipher.seal_for_commit(target.revision, &metadata))
                .await?;
            let bytes = self.crypto(cipher.seal_block(block, &plain)).await?;
            (sealed, bytes, None)
        };
        drop(plain);
        Ok((
            sealed,
            BlockUpload::New {
                bytes: grant.track(bytes)?,
                checksum,
            },
        ))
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
        let fresh = matches!(body, BlockUpload::New { .. });
        let mut checksum = None;
        let bytes = match body {
            BlockUpload::New {
                bytes,
                checksum: ready,
            } => {
                checksum = ready;
                Some(bytes)
            }
            BlockUpload::Reuse => None,
            BlockUpload::Resume(resume) => {
                let original = match resume.status {
                    BlockStatus::Closed | BlockStatus::Sealed => {
                        cache.forget(&root);
                        None
                    }
                    BlockStatus::Open | BlockStatus::Missing => {
                        cache.take(&vault, &root, sealed.wire())
                    }
                };
                match resume.block(original.is_some()) {
                    Block::RetryCiphertext => Some(self.grant()?.track(original.unwrap())?),
                    Block::Commit => return Ok(UploadState::Sealed),
                    Block::LookupReceipt => return Ok(UploadState::ReceiptLookup),
                    Block::Cancel => {
                        self.send(path, Direction::Upload, transfer.cancel(), None)
                            .await?;
                        return Ok(UploadState::Cancelled);
                    }
                }
            }
        };
        let retry = RetryBody {
            cache: cache.clone(),
            vault,
            root: root.clone(),
            metadata: sealed.wire().to_owned(),
            bytes,
        };
        // Large blocks yield between CPU stages. Retries always hash the
        // exact cached ciphertext, protected by RetryBody on cancellation.
        if checksum.is_none()
            && let Some(bytes) = retry.bytes.as_deref()
        {
            checksum = Some(
                self.stage(ResourceStage::Cpu, async {
                    Ok(FileDigest::from_buffer(bytes).sha256)
                })
                .await?,
            );
        }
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
                self.admit(path, Direction::Upload).await?;
                let request = transfer.status(None, None).map_err(H::invalid)?;
                let reply = self.send(path, Direction::Upload, request, None).await?;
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
