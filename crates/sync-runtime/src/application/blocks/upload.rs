use super::*;
use crate::{
    realtime::V3Proof,
    store::{Mutation, PendingRow, Record},
};
use manifest::Source;
use sync_content::v3::{
    OVERHEAD, SealedRevision,
    plan::{Origin, Root, Scope},
};

enum BlockResult {
    Committed(u64),
    Replan(Box<StateRow>),
}

/// Only an attempt that has never sent a commit can be rolled back.
pub(super) struct Fresh {
    pub(super) legacy: Option<Box<Record>>,
}

enum UploadState {
    Sealed,
    ReceiptLookup,
}

/// An interrupted PUT needs the exact same ciphertext for replay. Move
/// it back into the evictable cache on failure or cancellation, and discard
/// it on confirmation. A successful transfer never needs a cache copy.
pub(super) struct RetryBody<'a, B: Bytes + Clone, E> {
    pub(super) cache: &'a crate::memory::RetryCache<B, E>,
    pub(super) vault: &'a str,
    pub(super) root: &'a str,
    pub(super) metadata: &'a str,
    pub(super) bytes: Option<Charged<B>>,
}

impl<B: Bytes + Clone, E> Drop for RetryBody<'_, B, E> {
    fn drop(&mut self) {
        if let Some(buffer) = self.bytes.take() {
            let (bytes, hold) = buffer.into_parts();
            drop(hold);
            self.cache
                .put_owned(self.vault, self.root, self.metadata, bytes);
        }
    }
}

enum BlockUpload<B> {
    New(Charged<B>),
    Reuse,
    Resume,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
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
        let Some(cost) = self.upload_cost(path, expected.length) else {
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
        if attempt.upload_cost(path, expected.length) != Some(cost) {
            return Ok(None);
        }
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(
                attempt.push_reserved(entry, path, base, expected, verified),
            ))
            .await
            .map(Some)
    }

    async fn push_reserved(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        verified: Option<&StateRow>,
    ) -> Result<u64, H::Error> {
        if self.coordinator.recovery_pending(&entry.to_string()) {
            return Err(H::invalid("Finish local recovery before uploading"));
        }
        let old = self.edit_snapshot(entry, path, verified).await?;
        if old
            .as_ref()
            .is_some_and(|s| !s.keys_available(self.version))
        {
            return Err(H::invalid("Upload key version unavailable"));
        }
        if verified.is_some() && old.as_ref() != verified {
            return Err(H::invalid("Queued edit changed during authorization"));
        }
        // Only the queue can supply an authenticated legacy intent whose
        // current server base has been checked. Keep it in the CAS snapshot.
        let migrate = verified
            .and_then(|s| s.dirty.as_ref())
            .is_some_and(|p| p.v3.is_none());
        if old.as_ref().map_or(0, |s| s.base.revision) != base
            || old
                .as_ref()
                .and_then(|s| s.remote.as_ref())
                .map_or(0, |r| r.revision)
                != base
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
        let mut pending = old
            .as_ref()
            .filter(|_| !migrate)
            .and_then(|s| s.dirty.as_ref());
        if pending.is_some_and(|p| {
            p.blocked.is_some() || p.base_revision != base || p.op != Operation::Upsert
        }) {
            return Err(H::invalid("Incompatible pending mutation"));
        }
        // Resolve a dispatched manifest before starting a new plan. A draft's
        // provisional root kind is not authoritative, even for small files.
        pending = pending.filter(|p| !p.queued_block);
        if let Some(prior) = pending
            && let Some(ContentRef::Manifest(root)) = prior.v3.as_ref().and_then(|v| v.content_ref)
        {
            let transfer = http::Upload {
                transfer: prior.mutation_id.parse().map_err(H::invalid)?,
                root,
            };
            if let Some(cursor) = self
                .recover_manifest(
                    &target(ContentRef::Manifest(root)),
                    transfer,
                    old.as_ref().unwrap(),
                    scope,
                )
                .await?
            {
                return Ok(cursor);
            }
            pending = None;
        }
        let mut resume = pending.is_some();
        let mut snapshot = old;
        loop {
            self.check(path, true)?;
            let mut source = self
                .stage(
                    ResourceStage::Disk,
                    self.host.upload_source(self.grant()?, path, expected),
                )
                .await?;
            let plan = self
                .plan_upload(
                    path,
                    scope,
                    snapshot.as_ref().filter(|_| !resume),
                    &mut source,
                )
                .await?;
            if plan.file() != expected {
                return Err(H::invalid("Upload source changed"));
            }
            let target = target(plan.reference());
            let assignment = match plan {
                Root::Manifest {
                    manifest, origins, ..
                } => {
                    if resume {
                        return Err(H::invalid("Unresolved pending block"));
                    }
                    return self
                        .push_manifest(target, snapshot, manifest, origins, source)
                        .await;
                }
                Root::Block(assignment) => assignment,
            };
            match self
                .push_block(target, assignment.origin, source, snapshot, resume)
                .await?
            {
                BlockResult::Committed(cursor) => return Ok(cursor),
                BlockResult::Replan(pending) => {
                    snapshot = Some(*pending);
                    resume = false;
                }
            }
        }
    }

    async fn push_block(
        &self,
        mut target: File,
        origin: Origin,
        mut source: impl Source<Error = H::Error, Bytes = H::Bytes>,
        snapshot: Option<StateRow>,
        resume: bool,
    ) -> Result<BlockResult, H::Error> {
        let entry = target.revision.entry_id;
        let prior = snapshot
            .as_ref()
            .and_then(|s| s.dirty.as_ref())
            .filter(|_| resume);
        let (mutation, sealed, body) = self.prepare(&mut target, origin, &source, prior).await?;
        source.release_bytes();
        let path = &target.path;
        let resources = target.edit_resources(snapshot.as_ref());
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self.edit_snapshot(entry, path, snapshot.as_ref()).await? != snapshot {
            return Err(H::invalid("Block edit changed"));
        }
        let (pending, fresh) = if matches!(body, BlockUpload::Resume) {
            (snapshot.unwrap(), None)
        } else {
            let (pending, fresh) = self.journal(&target, snapshot, mutation, &sealed).await?;
            (pending, Some(fresh))
        };
        drop(guard);

        let transfer = http::Upload {
            transfer: mutation,
            root: target.direct().map_err(H::invalid)?.id,
        };
        let state = self.upload(&target, transfer, &sealed, body).await?;
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self
            .edit_snapshot(entry, path, Some(&pending))
            .await?
            .as_ref()
            != Some(&pending)
        {
            return Err(H::invalid("Block edit changed"));
        }
        if let Err(error) = self.stage(ResourceStage::ReadAndHash, source.check()).await {
            drop(guard);
            if let Some(fresh) = fresh {
                self.cancel_fresh(&target, transfer, &pending, fresh)
                    .await?;
            }
            return Err(error);
        }
        self.admit(path, true).await?;
        drop(guard);
        let cursor = match self.commit_transfer(mutation, &sealed, &pending).await? {
            Ok(cursor) => cursor,
            // The server checks receipts and the edit base before checking
            // the transfer. Only this exact rejection permits new IDs.
            Err(e) if matches!(state, UploadState::ReceiptLookup) && e.code == "invalid_upload" => {
                return Ok(BlockResult::Replan(Box::new(pending)));
            }
            Err(e) => return Err(self.host.rejected(e)),
        };
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        self.acknowledge(pending, target.row(self.host.now()), entry, true)
            .await?;
        Ok(BlockResult::Committed(cursor))
    }

    pub(super) async fn commit_transfer(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        journal: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        self.commit_with_proof(mutation, sealed, V3Proof::Transfer(mutation), journal)
            .await
    }

    pub(super) async fn commit_with_proof(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        proof: V3Proof,
        journal: &StateRow,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let result = self.send_commit(mutation, sealed, proof).await?;
        // Only an identity-checked rejection proves this request did not
        // commit. A transport error or malformed reply keeps the exact
        // dispatch journal for receipt or authenticated echo recovery.
        if matches!(&result, Err(e) if e.code == "stale_revision") {
            self.reject_dispatch(journal).await?;
        }
        Ok(result)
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
        self.send(path, true, transfer.cancel(), None).await?;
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
            .edit_snapshot(target.revision.entry_id, path, Some(pending))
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
                let write =
                    PushWrite::observed(Some(pending.clone()), pending.clone().into(), false);
                self.write_block(write.queue_block()).await?;
            }
        }
        Ok(())
    }

    async fn prepare(
        &self,
        target: &mut File,
        origin: Origin,
        source: &impl Source<Error = H::Error, Bytes = H::Bytes>,
        pending: Option<&PendingRow>,
    ) -> Result<(Id, SealedRevision, BlockUpload<H::Bytes>), H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        if let Some(p) = pending {
            let Some(ContentRef::Block(id)) = p.v3.as_ref().and_then(|v| v.content_ref) else {
                return Err(H::invalid("Unresolved pending mutation"));
            };
            if !self.receipt_valid(p.created_at) {
                return Err(H::invalid("Reconcile the pending block revision"));
            }
            target.revision.content_ref = Some(ContentRef::Block(id));
            let (sealed, opened) = self
                .crypto(cipher.reopen_for_commit(target.revision, &p.encrypted_metadata))
                .await?;
            let row = target.row(p.created_at);
            if opened != target.metadata() || p.v3 != row.v3 || p.hash != row.hash {
                return Err(H::invalid("Pending block no longer matches the source"));
            }
            return Ok((
                p.mutation_id.parse().map_err(H::invalid)?,
                sealed,
                BlockUpload::Resume,
            ));
        }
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
        Ok((self.host.uuid()?, sealed, body))
    }

    async fn upload(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        body: BlockUpload<H::Bytes>,
    ) -> Result<UploadState, H::Error> {
        let path = &target.path;
        let vault = self.vault.to_string();
        let root = transfer.root.to_string();
        let cache = self.host.cache()?;
        let valid_root = |status: &serde_json::Value| {
            status["transferId"] == transfer.transfer.to_string()
                && status["root"]["kind"] == "block"
                && status["root"]["blobId"] == root
                && status["root"]["sizeBytes"] == target.file.length + OVERHEAD as u64
        };
        let live = |status: &serde_json::Value| {
            status["phase"] == "sealed" && status["root"]["state"] == "live"
        };
        let bytes = match body {
            BlockUpload::New(bytes) => Some(bytes),
            BlockUpload::Reuse => None,
            BlockUpload::Resume => {
                let request = transfer.status(None, None).map_err(H::invalid)?;
                let original = match self.send(path, true, request, None).await {
                    Err(error) if H::transfer_closed(&error) => {
                        cache.forget(&root);
                        return Ok(UploadState::ReceiptLookup);
                    }
                    Err(error) if H::transfer_missing(&error) => {
                        // A sealed transfer leaves the cache before commit. If the
                        // bytes are gone, only replay the original mutation for
                        // receipt lookup. Never encrypt a second body for this ID.
                        let Some(original) = cache.take(&vault, &root, sealed.wire()) else {
                            return Ok(UploadState::ReceiptLookup);
                        };
                        original
                    }
                    Err(error) => return Err(error),
                    Ok(Reply::Json(status)) if valid_root(&status) && live(&status) => {
                        cache.forget(&root);
                        return Ok(UploadState::Sealed);
                    }
                    Ok(Reply::Json(status))
                        if valid_root(&status)
                            && status["phase"] == "open"
                            && status["root"]["state"] == "missing" =>
                    {
                        cache
                            .take(&vault, &root, sealed.wire())
                            .ok_or_else(|| H::invalid("Original block ciphertext unavailable"))?
                    }
                    _ => return Err(H::invalid("Unresolved block transfer")),
                };
                Some(self.grant()?.track(original)?)
            }
        };
        let mut retry = RetryBody {
            cache: &cache,
            vault: &vault,
            root: &root,
            metadata: sealed.wire(),
            bytes,
        };
        let bytes = retry.bytes.as_deref();
        let root_kind = match bytes {
            Some(b) => http::Root::Block(
                self.stage(ResourceStage::Cpu, async {
                    Ok(FileDigest::from_buffer(b).sha256)
                })
                .await?,
            ),
            None => http::Root::ReuseBlock,
        };
        let request = transfer
            .begin(
                target.revision.entry_id,
                transfer.transfer,
                target.revision.revision - 1,
                target.file.length as usize + OVERHEAD,
                root_kind,
            )
            .map_err(H::invalid)?;
        match self.send(path, true, request, bytes).await? {
            // A repeated PUT can also find a receipt. Still require the
            // identity-bound WebSocket acknowledgement before local success.
            Reply::Json(status)
                if (valid_root(&status) && live(&status))
                    || (status["phase"] == "receipt"
                        && status["transferId"] == transfer.transfer.to_string()) =>
            {
                retry.bytes = None;
                Ok(UploadState::Sealed)
            }
            _ => Err(H::invalid("Block transfer is not sealed for this edit")),
        }
    }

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
            blocked_encrypted_size_bytes: None,
            blocked_max_file_size_bytes: None,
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

    pub(super) async fn journal(
        &self,
        file: &File,
        old: Option<StateRow>,
        id: Id,
        sealed: &SealedRevision,
    ) -> Result<(StateRow, Fresh), H::Error> {
        let legacy = if let Some(previous) = old
            .as_ref()
            .filter(|s| s.base.revision > 0 && s.base.v3.is_none())
        {
            let record = store::by_id(self.tables, &previous.entry_id)
                .await
                .map_err(Into::into)?
                .filter(|r| &r.state() == previous)
                .ok_or_else(|| H::invalid("Legacy edit changed"))?;
            Some(Box::new(record))
        } else {
            None
        };
        let mut input = old
            .clone()
            .unwrap_or_else(|| Record::empty(file.revision.entry_id.to_string()).state())
            .into();
        self.set_edit(&mut input, file, id, sealed);
        let base = input.base.path.clone();
        self.persist(old, input).await?;
        let pending = self
            .owned(
                file.revision.entry_id,
                &[&file.path, base.as_deref().unwrap_or(&file.path)],
            )
            .await?
            .filter(|s| {
                s.dirty
                    .as_ref()
                    .is_some_and(|p| p.mutation_id == id.to_string())
            })
            .ok_or_else(|| H::invalid("Missing block journal"))?;
        Ok((pending, Fresh { legacy }))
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
    pub(super) async fn edit_snapshot(
        &self,
        entry: Id,
        path: &str,
        expected: Option<&StateRow>,
    ) -> Result<Option<StateRow>, H::Error> {
        let Some(base) = expected
            .and_then(|s| s.base.path.as_deref())
            .filter(|&p| p != path)
        else {
            return self.snapshot(entry, path).await;
        };
        self.admit(base, true).await?;
        if self.host.writer().exists(base).await? {
            return Err(H::invalid("Rename source reappeared"));
        }
        self.owned(entry, &[base, path]).await
    }
}
