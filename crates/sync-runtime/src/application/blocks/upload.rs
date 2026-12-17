use super::*;
use crate::{
    realtime::V3Proof,
    store::{Mutation, Record},
};
use sync_content::v3::{OVERHEAD, SealedRevision, partition};

enum UploadState {
    Sealed,
    ReceiptLookup,
}

struct Prepared<B> {
    target: File,
    mutation: Id,
    sealed: SealedRevision,
    body: Option<B>,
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
        self.push_checked(entry, path, base, expected, None).await
    }

    pub(super) async fn push_checked(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        verified: Option<&StateRow>,
    ) -> Result<u64, H::Error> {
        self.admit(path, true).await?;
        if base >= crate::MAX_SAFE_INTEGER || expected.length > sync_content::v3::MAX_FILE {
            return Err(H::invalid("Invalid upload edit"));
        }
        let _slot = self.host.budget().request_bounded(SLOT).await?;
        let old = self.edit_snapshot(entry, path, verified).await?;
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
        if expected.length > sync_content::v3::MAX_BLOCK as u64 {
            return self
                .push_manifest(entry, path, base, expected, old, migrate)
                .await;
        }
        let mut snapshot = old;
        let mut retry = false;
        loop {
            self.check(path, true)?;
            let source = self.host.source(path).await?;
            let Some(file) = partition::direct_digest(&source).map_err(H::invalid)? else {
                drop(source);
                return self
                    .push_manifest(entry, path, base, expected, snapshot, migrate)
                    .await;
            };
            if file != expected {
                return Err(H::invalid("Block source changed"));
            }
            let Prepared {
                target,
                mutation,
                sealed,
                body,
            } = self
                .prepare(
                    entry,
                    path,
                    base,
                    file,
                    &source,
                    if retry || migrate {
                        None
                    } else {
                        snapshot.as_ref()
                    },
                )
                .await?;
            drop(source);
            let resources = target.edit_resources(snapshot.as_ref());
            let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            self.admit(path, true).await?;
            if self.edit_snapshot(entry, path, snapshot.as_ref()).await? != snapshot {
                return Err(H::invalid("Block edit changed"));
            }
            let fresh = body.is_some();
            let pending = if fresh {
                self.journal(&target, snapshot, mutation, &sealed).await?
            } else {
                snapshot.unwrap()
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
            if FileDigest::from_buffer(&self.host.source(path).await?) != expected {
                drop(guard);
                if fresh {
                    self.cancel_fresh(&target, transfer, &pending).await?;
                }
                return Err(H::invalid("Block source changed before commit"));
            }
            self.admit(path, true).await?;
            drop(guard);
            let cursor = match self.commit_transfer(mutation, &sealed).await? {
                Ok(cursor) => cursor,
                // The server checks receipts and the edit base before checking
                // the transfer. Only this exact rejection permits new IDs.
                Err(e)
                    if matches!(state, UploadState::ReceiptLookup)
                        && e.code == "invalid_upload" =>
                {
                    snapshot = Some(pending);
                    retry = true;
                    continue;
                }
                Err(e) => return Err(self.host.rejected(e)),
            };
            let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            self.admit(path, true).await?;
            self.acknowledge(pending, &target, target.row(self.host.now()), true)
                .await?;
            return Ok(cursor);
        }
    }

    pub(super) async fn commit_transfer(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        self.commit_with_proof(mutation, sealed, V3Proof::Transfer(mutation))
            .await
    }

    pub(super) async fn commit_with_proof(
        &self,
        mutation: Id,
        sealed: &SealedRevision,
        proof: V3Proof,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let item = V3Mutation::new(mutation, sealed, proof).map_err(H::invalid)?;
        let batch = self.host.commit(item).await?;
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
    ) -> Result<(), H::Error> {
        let path = &target.path;
        self.send(path, true, transfer.cancel(), None).await?;
        let resources = target.edit_resources(Some(pending));
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self
            .edit_snapshot(target.revision.entry_id, path, Some(pending))
            .await?
            .as_ref()
            == Some(pending)
        {
            // Clear by mutation ID so a newer edit cannot be removed.
            store::run(
                self.tables,
                Op::ClearMutation(transfer.transfer.to_string()),
            )
            .await
            .map_err(Into::into)?;
        }
        Ok(())
    }

    /// An accepted edit is the new base even if an editor saved while the
    /// acknowledgement was in flight. Queue the next edit in the same write.
    pub(super) async fn acknowledge(
        &self,
        snapshot: StateRow,
        target: &File,
        row: RemoteRow,
        upload: bool,
    ) -> Result<(), H::Error> {
        let path = &target.path;
        let current = self.host.source(path).await?;
        let mut next = installed(row);
        if FileDigest::from_buffer(&current).sha256 == target.file.sha256 {
            self.check(path, upload)?;
            return self.persist(Some(snapshot), next).await;
        }
        let file = partition::single_block(&current).map_err(H::invalid)?;
        let edit = self.edit(
            target.revision.entry_id,
            path,
            target.revision.revision,
            file,
            self.host.uuid()?,
        );
        let sealed = self
            .host
            .cipher()
            .v3(self.vault, self.version)
            .seal_for_commit(edit.revision, &edit.metadata())
            .await
            .map_err(|e| e.into_host(H::invalid))?;
        self.set_edit(&mut next, &edit, self.host.uuid()?, &sealed);
        self.admit(path, upload).await?;
        let write = PushWrite::observed(Some(snapshot), next, false).queue_block();
        self.write_block(write).await
    }

    fn edit(&self, entry: Id, path: &str, base: u64, file: FileDigest, root: Id) -> File {
        File {
            revision: Revision {
                entry_id: entry,
                revision: base + 1,
                op: Operation::Upsert,
                content_ref: Some(ContentRef::Block(root)),
            },
            file,
            path: path.into(),
            version: self.version,
        }
    }

    async fn prepare(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        file: FileDigest,
        source: &H::Bytes,
        old: Option<&StateRow>,
    ) -> Result<Prepared<H::Bytes>, H::Error> {
        let pending = old.and_then(|s| s.dirty.as_ref());
        if let Some(p) = pending
            && (p.blocked.is_some()
                || p.base_revision != base
                || p.op != Operation::Upsert
                || !matches!(
                    p.v3.as_ref().and_then(|v| v.content_ref),
                    Some(ContentRef::Block(_))
                ))
        {
            return Err(H::invalid("Incompatible pending mutation"));
        }
        // Only a never-dispatched edit can be superseded by the current bytes.
        let pending = pending.filter(|p| !p.queued_block);
        let (mutation, root) = if let Some(p) = pending {
            let Some(ContentRef::Block(id)) = p.v3.as_ref().and_then(|v| v.content_ref) else {
                return Err(H::invalid("Unresolved pending mutation"));
            };
            // Once receipt retention expires, only a fresh authenticated
            // revision can resolve the prior attempt.
            if !(0.0..86_400_000.).contains(&(self.host.now() - p.created_at)) {
                return Err(H::invalid("Reconcile the pending block revision"));
            }
            (p.mutation_id.parse().map_err(H::invalid)?, id)
        } else {
            (self.host.uuid()?, self.host.uuid()?)
        };
        let target = self.edit(entry, path, base, file, root);
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let meta = target.metadata();
        let (sealed, body) = if let Some(p) = pending {
            let (sealed, opened) = cipher
                .reopen_for_commit(target.revision, &p.encrypted_metadata)
                .await
                .map_err(|e| e.into_host(H::invalid))?;
            let row = target.row(p.created_at);
            if opened != meta || p.v3 != row.v3 || p.hash != row.hash {
                return Err(H::invalid("Pending block no longer matches the source"));
            }
            (sealed, None)
        } else {
            let sealed = cipher
                .seal_for_commit(target.revision, &meta)
                .await
                .map_err(|e| e.into_host(H::invalid))?;
            let encrypted = cipher
                .seal_block(target.direct().map_err(H::invalid)?, source)
                .await
                .map_err(|e| e.into_host(H::invalid))?;
            (sealed, Some(encrypted))
        };
        Ok(Prepared {
            target,
            mutation,
            sealed,
            body,
        })
    }

    async fn upload(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        body: Option<H::Bytes>,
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
        let bytes = if let Some(bytes) = body {
            cache.put(&vault, &root, sealed.wire(), &bytes);
            bytes
        } else {
            let request = transfer.status(None, None).map_err(H::invalid)?;
            match self.send(path, true, request, None).await {
                Err(error) if H::transfer_missing(&error) => {
                    // A sealed transfer leaves the cache before commit. If the
                    // bytes are gone, only replay the original mutation for
                    // receipt lookup. Never encrypt a second body for this ID.
                    let Some(original) = cache.get(&vault, &root, sealed.wire()) else {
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
                        .get(&vault, &root, sealed.wire())
                        .ok_or_else(|| H::invalid("Original block ciphertext unavailable"))?
                }
                _ => return Err(H::invalid("Unresolved block transfer")),
            }
        };
        let request = transfer
            .begin(
                target.revision.entry_id,
                transfer.transfer,
                target.revision.revision - 1,
                bytes.len(),
                http::Root::Block(FileDigest::from_buffer(&bytes).sha256),
            )
            .map_err(H::invalid)?;
        match self.send(path, true, request, Some(&bytes)).await? {
            // A repeated PUT can also find a receipt. Still require the
            // identity-bound WebSocket acknowledgement before local success.
            Reply::Json(status)
                if (valid_root(&status) && live(&status))
                    || (status["phase"] == "receipt"
                        && status["transferId"] == transfer.transfer.to_string()) =>
            {
                cache.forget(&root);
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
    ) -> Result<StateRow, H::Error> {
        let mut input = old
            .clone()
            .unwrap_or_else(|| Record::empty(file.revision.entry_id.to_string()).state())
            .into();
        self.set_edit(&mut input, file, id, sealed);
        let base = input.base.path.clone();
        self.persist(old, input).await?;
        self.owned(
            file.revision.entry_id,
            &[&file.path, base.as_deref().unwrap_or(&file.path)],
        )
        .await?
        .filter(|s| {
            s.dirty
                .as_ref()
                .is_some_and(|p| p.mutation_id == id.to_string())
        })
        .ok_or_else(|| H::invalid("Missing block journal"))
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
