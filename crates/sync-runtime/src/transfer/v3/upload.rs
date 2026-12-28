use super::*;
use crate::execution::coordinator::{UploadClaim, UploadWatch};
use crate::execution::publication::CommitFailure;
use manifest::Source;
use sync_content::v3::{
    MIN_BLOCK, OVERHEAD, SealedRevision,
    plan::{Origin, Root, Scope},
};
use sync_core::planner::{
    Planner,
    push::{self as plan, Seal},
};
use sync_protocol::realtime::V3Proof;
use sync_trace::evidence::push::{Journal, Push, Reply as CommitReply, Resource, SourceCheck};

impl File {
    fn upload(
        scope: Scope,
        base: u64,
        path: &str,
        file: FileDigest,
        content_ref: ContentRef<Id>,
    ) -> Self {
        Self {
            revision: Revision {
                entry_id: scope.entry,
                revision: base + 1,
                op: Operation::Upsert,
                content_ref: Some(content_ref),
            },
            file,
            path: path.into(),
            version: scope.key_version,
        }
    }
}

struct Draft<'a> {
    entry: Id,
    path: &'a str,
    expected: FileDigest,
    queued: &'a StateRow,
}

impl Draft<'_> {
    fn moved(&self) -> bool {
        self.queued
            .base
            .path
            .as_deref()
            .is_some_and(|base| base != self.path)
    }

    fn mtime(&self) -> Option<f64> {
        self.queued
            .local
            .as_ref()?
            .local_mtime
            .filter(|t| t.is_finite())
    }
}

struct Uploaded {
    target: File,
    sealed: SealedRevision,
    transfer: http::Upload,
    ownership: UploadClaim,
    batch: bool,
}

struct PendingAck {
    target: File,
    journal: StateRow,
    claim: UploadClaim,
}

enum Payload<B> {
    Block(BlockUpload<B>),
    Manifest(sync_content::v3::Manifest, Vec<Origin>),
}

enum BlockUpload<B> {
    New {
        bytes: Charged<B>,
        checksum: Option<[u8; 32]>,
    },
    Reuse,
}

// A file up to the minimum partition size has exactly one block, including
// an empty file. A changed single-block base has nothing to reuse either.
// Leave manifests, moves and unchanged content to the planner.
pub(super) fn fresh_direct(draft: &StateRow, length: u64) -> bool {
    let Some(pending) = &draft.dirty else {
        return false;
    };
    let fresh = pending.queued_block()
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
        self.guarded(async {
            let old = self.snapshot(entry, path).await?;
            if old.as_ref().map_or(0, |s| s.base.revision) != base {
                return Err(H::invalid("Stale block edit base"));
            }
            if base > 0 && old.as_ref().is_some_and(|s| s.base.v3.is_none()) {
                return Err(H::invalid("Verify the legacy base before planning"));
            }
            let mut next: StateInput = old
                .clone()
                .unwrap_or_else(|| store::Record::empty(entry.to_string()).state())
                .into();
            self.draft_edit(&mut next, entry, path, expected).await?;
            self.write_block(PushWrite::observed(old, next, false).queue_block())
                .await?;
            let queued = self.snapshot(entry, path).await?.unwrap();
            self.push_checked(entry, path, expected, &queued, true)
                .await
        })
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
        expected: FileDigest,
        queued: &StateRow,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        self.admit(path, Direction::Upload).await?;
        if queued.base.revision >= sync_platform::MAX_SAFE_INTEGER
            || expected.length > sync_content::v3::MAX_FILE
        {
            return Err(H::invalid("Invalid upload edit"));
        }
        let direct = fresh_direct(queued, expected.length);
        let Some((attempt, cost)) = self
            .reserve_edit(
                queued,
                path,
                self.attempt_cost(path, expected.length, direct),
                stages::OperationKind::Upload {
                    length: expected.length,
                    interactive,
                },
            )
            .await?
        else {
            return Ok(None);
        };
        attempt.admit(path, Direction::Upload).await?;
        if attempt.attempt_cost(path, expected.length, direct) != Some(cost) {
            self.observe_edit(queued, || Push::Resource(Resource::Changed));
            return Ok(None);
        }
        let draft = Draft {
            entry,
            path,
            expected,
            queued,
        };
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(attempt.push_reserved(draft, direct)))
            .await
    }

    async fn push_reserved(&self, draft: Draft<'_>, direct: bool) -> Result<Option<u64>, H::Error> {
        let path = draft.path;
        let Some(claim) = self
            .claim_draft(draft.entry, path, draft.expected, draft.queued)
            .await?
        else {
            return Ok(None);
        };
        let mutation = self.host.uuid()?;
        let mut watch =
            if !draft.moved() && self.host.config_path(path)? == rules::ConfigPath::Ordinary {
                Some(self.coordinator.watch_upload(path, mutation))
            } else {
                None
            };
        let mut source = self
            .stage(
                ResourceStage::Disk,
                self.host
                    .upload_source(self.grant()?, path, draft.expected, watch.is_some()),
            )
            .await?;
        if let Some(watch) = &mut watch {
            watch.observed(source.observed_mtime().or_else(|| draft.mtime()));
        }
        let Some(sent) = self
            .send_upload(&draft, mutation, direct, claim, &mut source)
            .await?
        else {
            return Ok(None);
        };
        let commits = if sent.batch {
            self.commit_queue(&sent.target)?
        } else {
            None
        };
        let slot = || {
            commits
                .and(self.pipeline.as_ref())
                .and_then(|p| p.transfer_slot())
        };
        let ready = {
            let _slot = slot();
            self.prepare_commit(&draft, sent, watch.as_ref(), &source)
                .await?
        };
        let Some((sealed, pending)) = ready else {
            return Ok(None);
        };

        self.check_generation()?;
        let result = if let Some(commits) = commits {
            commits.submit_upload(self, mutation, sealed, path).await?
        } else {
            self.send_commit(mutation, &sealed, V3Proof::Transfer(mutation))
                .await?
        };
        let _slot = slot();
        match result {
            Err(e) if CommitFailure::classify(&e.code).needs_rebuild() => {
                self.rebuild_upload(&pending.journal, path, mutation, e)
                    .await?;
                Ok(None)
            }
            other => self
                .finish_upload(draft, pending, watch.as_ref(), other)
                .await
                .map(Some),
        }
    }

    async fn send_upload(
        &self,
        draft: &Draft<'_>,
        mutation: Id,
        direct: bool,
        ownership: UploadClaim,
        source: &mut impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<Option<Uploaded>, H::Error> {
        let path = draft.path;
        let (target, sealed, payload) = self.seal_upload(draft, direct, source).await?;
        let transfer = http::Upload {
            transfer: mutation,
            root: *target
                .revision
                .content_ref
                .ok_or_else(|| H::invalid("Missing upload root"))?
                .root_id(),
        };
        self.stage(ResourceStage::Disk, source.check_open()).await?;
        self.admit(path, Direction::Upload).await?;
        if !ownership.current() {
            self.coordinator.request_rescan();
            return Ok(None);
        }
        let batch = !draft.moved() && matches!(payload, Payload::Block(BlockUpload::New { .. }));
        let sending = Hold::retain(Coordinator::transfer(self.vault, mutation).await);
        let result = match payload {
            Payload::Block(body) => {
                source.release_bytes();
                self.upload(&target, transfer, body, sending).await
            }
            Payload::Manifest(manifest, origins) => {
                let sent = Box::pin(
                    self.send_manifest(&target, transfer, manifest, origins, &*source, sending),
                )
                .await;
                source.release_bytes();
                sent
            }
        };
        if let Err(error) = result {
            // No commit was issued. Release the reservation if still connected.
            let _ = self.abandon(path, transfer.transfer).await;
            return Err(error);
        }
        Ok(Some(Uploaded {
            target,
            sealed,
            transfer,
            batch,
            ownership,
        }))
    }

    // Reacquire the file after the last PUT. The commit cannot reach the
    // socket until the exact request has been recorded under this lock.
    async fn prepare_commit(
        &self,
        draft: &Draft<'_>,
        sent: Uploaded,
        watch: Option<&UploadWatch<'_>>,
        source: &impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<Option<(SealedRevision, PendingAck)>, H::Error> {
        let Uploaded {
            target,
            sealed,
            transfer,
            ownership,
            ..
        } = sent;
        let Draft {
            entry,
            path,
            queued,
            ..
        } = *draft;
        let (guard, unchanged) = ownership.reacquire().await;
        self.admit(path, Direction::Upload).await?;
        let current = if self.coordinator.recovery_pending(&queued.entry_id)
            || ((!unchanged || draft.moved())
                && self.edit_snapshot(entry, path, queued).await?.as_ref() != Some(queued))
        {
            Ok(false)
        } else if watch.is_some_and(|w| w.mtime(path).is_some()) {
            Ok(true)
        } else {
            self.stage(ResourceStage::ReadAndHash, source.check_current())
                .await
        };
        self.observe_edit(queued, || {
            Push::Source(match current {
                Ok(true) => SourceCheck::Current,
                Ok(false) => SourceCheck::Changed,
                Err(_) => SourceCheck::Error,
            })
        });
        if !matches!(current, Ok(true)) {
            drop(guard);
            self.coordinator.request_rescan();
            self.abandon(path, transfer.transfer).await?;
            return current.map(|_| None);
        }
        let record = |cause, event| {
            if !self.coordinator.trace().enabled() {
                return None;
            }
            self.push_note(
                evidence::state_subject(queued)
                    .with_submission(&transfer.transfer.to_string())
                    .because(cause),
                event,
            )
        };
        let prepared = record(None, Push::Prepared);
        let journal = if let Some(watch) = watch {
            let write = PushWrite::prepare_upload_commit(
                queued,
                transfer.transfer,
                self.host.now(),
                sealed.wire(),
                target.info(),
                watch.mtime(path).or_else(|| draft.mtime()),
            )
            .ok_or_else(|| H::invalid("Missing upload draft"))?;
            let result = self.advance(write).await;
            record(prepared, evidence::journal(result.is_ok()));
            result?
        } else {
            self.submission(
                entry,
                transfer.transfer,
                prepared,
                Push::Journal(Journal::Unprotected),
            );
            queued.clone()
        };
        let pending = PendingAck {
            target,
            journal,
            claim: guard.release_for_upload(),
        };
        Ok(Some((sealed, pending)))
    }

    async fn finish_upload(
        &self,
        draft: Draft<'_>,
        pending: PendingAck,
        watch: Option<&UploadWatch<'_>>,
        result: Result<u64, ServerRejection>,
    ) -> Result<u64, H::Error> {
        let Draft {
            entry,
            path,
            queued,
            ..
        } = draft;
        let PendingAck {
            target,
            journal,
            claim,
        } = pending;
        self.record_rejection(&journal, &result).await?;
        let cursor = result.map_err(|e| self.host.rejected(e))?;
        let (_guard, unchanged) = claim.reacquire().await;
        self.admit(path, Direction::Upload).await?;
        let current = if unchanged {
            journal
        } else {
            // A concurrent scan can replace the draft during the commit.
            // Rebase a save to the same file, never a different owner or head.
            self.coordinator.request_rescan();
            self.edit_snapshot(entry, path, queued)
                .await?
                .filter(|now| {
                    now == &journal
                        || now.base == queued.base
                            && now.remote == queued.remote
                            && now.local.as_ref().and_then(|local| local.live_path()) == Some(path)
                            && now
                                .dirty
                                .as_ref()
                                .is_some_and(|edit| edit.queued_block() && edit.blocked.is_none())
                            && now.keys_available(self.version)
                })
                .ok_or_else(|| H::invalidated(TransferChange::UploadEdit))?
        };
        self.acknowledge(
            current,
            target.row(self.host.now()),
            entry,
            Confirmation::Push(watch.filter(|_| unchanged)),
        )
        .await?;
        Ok(cursor)
    }

    /// A rejected transfer cannot be fixed by replaying its commit. Release
    /// an open writer before making the journal eligible for another PUT.
    pub(super) async fn rebuild_upload(
        &self,
        journal: &StateRow,
        path: &str,
        mutation: Id,
        rejection: ServerRejection,
    ) -> Result<(), H::Error> {
        let entry = journal.entry_id.parse().map_err(H::invalid)?;
        self.check_generation()?;
        if CommitFailure::classify(&rejection.code) == CommitFailure::CancelAndRebuild {
            self.abandon(path, mutation).await?;
            self.check_generation()?;
        }
        if self.coordinator.recovery_pending(&journal.entry_id) {
            return Ok(());
        }
        if journal.dirty.as_ref().is_some_and(|p| p.upload_commit()) {
            self.reopen_dispatch(journal).await?;
        }
        let first = self.coordinator.first_rebuild(entry, journal.base.revision);
        self.observe_edit(journal, || Push::Rebuild { first });
        if !first {
            return Err(self.host.rejected(rejection));
        }
        Ok(())
    }

    async fn abandon(&self, path: &str, transfer: Id) -> Result<(), H::Error> {
        let _guard = Coordinator::transfer(self.vault, transfer).await;
        match self
            .send(
                path,
                Direction::Upload,
                http::Upload::cancel_transfer(transfer),
                None,
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(error) if H::transfer_missing(&error) || H::transfer_closed(&error) => Ok(()),
            Err(error) => Err(error),
        }
    }

    async fn seal_upload(
        &self,
        draft: &Draft<'_>,
        direct: bool,
        source: &mut impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<(File, SealedRevision, Payload<H::Bytes>), H::Error> {
        let scope = Scope {
            vault: self.vault,
            entry: draft.entry,
            key_version: self.version,
        };
        let base = &draft.queued.base;
        let target = |root| File::upload(scope, base.revision, draft.path, draft.expected, root);
        let (file, origin) = if direct {
            let root = ContentRef::Block(self.host.uuid()?);
            if base
                .v3
                .as_ref()
                .is_some_and(|v| v.content_ref == Some(root))
            {
                return Err(H::invalid("Duplicate block ID"));
            }
            (target(root), Origin::Fresh)
        } else {
            let plan = self.plan_upload(draft.path, scope, base, source).await?;
            if plan.file() != draft.expected {
                return Err(H::invalidated(TransferChange::UploadSource));
            }
            let file = target(plan.reference());
            match plan {
                Root::Manifest {
                    manifest, origins, ..
                } => {
                    let cipher = self.host.cipher().v3(self.vault, self.version);
                    let sealed = self
                        .crypto(cipher.seal_for_commit(file.revision, &file.metadata()))
                        .await?;
                    return Ok((file, sealed, Payload::Manifest(manifest, origins)));
                }
                Root::Block(assignment) => (file, assignment.origin),
            }
        };
        let (sealed, body) = self.prepare(&file, origin, source).await?;
        Ok((file, sealed, Payload::Block(body)))
    }

    pub(super) async fn commit_journal(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        journal: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let proof = crate::execution::observation::commit_proof(journal, mutation, sealed);
        self.observe_edit(journal, || Push::RequestChecked {
            same: proof.is_ok(),
        });
        let proof = proof.map_err(H::invalid)?;
        let result = self.send_commit(mutation, sealed, proof).await?;
        self.record_rejection(journal, &result).await?;
        Ok(result)
    }

    pub(super) async fn record_rejection(
        &self,
        journal: &StateRow,
        result: &Result<u64, ServerRejection>,
    ) -> Result<(), H::Error> {
        if let Err(rejection) = result {
            match CommitFailure::classify(&rejection.code) {
                CommitFailure::Stale => self.reject_dispatch(journal).await?,
                CommitFailure::Quota
                    if journal.dirty.as_ref().is_some_and(|p| p.upload_commit()) =>
                {
                    self.reopen_dispatch(journal).await?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    // Apply the same generation fence to single and batched uploads.
    // Only the caller can match replies to individual journal entries.
    pub(super) async fn submit_upload(
        &self,
        request: Submission<'_, '_>,
        cause: Option<u64>,
        record: impl Fn(CommitReply),
    ) -> Result<BatchReply, H::Error> {
        let response = self
            .host
            .submit(request)
            .await
            .map_err(|error| self.submit_error(error, cause, &record))?;
        self.check_generation()
            .inspect_err(|_| record(CommitReply::Ignored))?;
        Ok(response)
    }

    pub(super) async fn send_commit(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        proof: V3Proof,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let item = V3Mutation::new(mutation, sealed, proof).map_err(H::invalid)?;
        self.check_generation()?;
        let revision = sealed.revision();
        let record = |cause, event| self.submission(revision.entry_id, mutation, cause, event);
        let dispatch = record(None, Push::Dispatch { batch: false });
        let batch = self
            .submit_upload(Submission::Single(item), dispatch, |status| {
                record(dispatch, Push::Response(status));
            })
            .await?;
        let matched = (|| {
            let [reply] = batch
                .results
                .try_into()
                .map_err(|_| H::invalid("Invalid transfer commit batch"))?;
            reply
                .single(
                    &revision.entry_id.to_string(),
                    &mutation.to_string(),
                    revision.revision - 1,
                )
                .inspect(|decision| self.observe_commit(decision))
                .map_err(H::invalid)
        })();
        if dispatch.is_some() {
            record(dispatch, evidence::response(&matched));
        }
        matched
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
        body: BlockUpload<H::Bytes>,
        sending: Hold,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let (bytes, checksum) = match body {
            BlockUpload::New { bytes, checksum } => {
                let checksum = match checksum {
                    Some(value) => value,
                    None => {
                        self.stage(ResourceStage::Cpu, async {
                            Ok(FileDigest::from_buffer(&*bytes).sha256)
                        })
                        .await?
                    }
                };
                (Some(bytes), Some(checksum))
            }
            BlockUpload::Reuse => (None, None),
        };
        let entry = target.revision.entry_id;
        let base = target.revision.revision - 1;
        let length = target.file.length;
        let single = async |bytes: Option<Charged<H::Bytes>>| {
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
                .begin_upload(path, request, bytes.as_deref(), sending.clone())
                .await?;
            if !confirmed(reply, transfer, length) {
                return Err(H::invalid("Block transfer is not sealed for this edit"));
            }
            Ok(http::batch::Outcome::Sealed)
        };
        let outcome = if let (Some(bytes), Some(checksum)) = (bytes, checksum) {
            let item = http::batch::Put {
                transfer: transfer.transfer,
                mutation: transfer.transfer,
                root: transfer.root,
                entry,
                base,
                checksum,
            };
            self.send_direct_put(path, item, bytes, sending.clone(), async |bytes| {
                single(Some(bytes)).await
            })
            .await?
        } else {
            single(None).await?
        };
        use http::batch::Outcome;
        match outcome {
            // Neither HTTP status is a local acknowledgement. Only commit
            // with the exact same mutation can advance this edit.
            Outcome::Sealed | Outcome::Receipt => Ok(()),
            Outcome::Pending => {
                // A pending response may still have a live write. Query the
                // current transfer once before deciding whether to commit.
                self.admit(path, Direction::Upload).await?;
                let request = transfer.status(None, None).map_err(H::invalid)?;
                let reply = self.send(path, Direction::Upload, request, None).await?;
                if !confirmed(reply, transfer, length) {
                    return Err(H::invalid("Block upload is still pending"));
                }
                Ok(())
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
    (status["transferId"] == transfer.transfer.to_string()
        && status["root"]["kind"] == "block"
        && status["root"]["blobId"] == transfer.root.to_string()
        && status["root"]["sizeBytes"] == length + OVERHEAD as u64
        && status["phase"] == "sealed"
        && status["root"]["state"] == "live")
        || (status["phase"] == "receipt" && status["transferId"] == transfer.transfer.to_string())
}
