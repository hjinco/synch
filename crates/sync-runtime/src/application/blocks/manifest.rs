//! Transfer one manifest revision. The durable mutation covers receipt replay.
//! Declaration records survive restarts. Retry ciphertext remains evictable.
use super::*;
use sync_content::v3::{
    MAX_INDEX_CIPHER, Manifest, Members, OVERHEAD, Page, SealedRevision,
    plan::{self, Origin, Previous, Scope},
};
mod download;
mod journal;
mod lease;
mod stage;
pub use stage::{BufferedDownload, DownloadBuffer, Sink, Stage, Writes};
mod source;
mod transfer;
pub use source::{Buffered, PagePlan, Reader, Scratch, SnapshotHost, Source};
use transfer::Transfer;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn push_manifest(
        &self,
        target: File,
        old: Option<StateRow>,
        manifest: Manifest,
        origins: Vec<Origin>,
        mut source: impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<u64, H::Error> {
        let path = &target.path;
        let entry = target.revision.entry_id;
        let Some(ContentRef::Manifest(id)) = target.revision.content_ref else {
            return Err(H::invalid("Manifest root required"));
        };
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let transfer = http::Upload {
            transfer: self.host.uuid()?,
            root: id,
        };
        let sealed = self
            .crypto(cipher.seal_for_commit(target.revision, &target.metadata()))
            .await?;
        let resources = target.edit_resources(old.as_ref());
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self.edit_snapshot(entry, path, old.as_ref()).await? != old {
            return Err(H::invalid("Manifest edit changed"));
        }
        self.stage(ResourceStage::Disk, source.check_open()).await?;
        let (pending, fresh) = self
            .journal(&target, old, transfer.transfer, &sealed)
            .await?;
        drop(guard);
        let journal = journal::Journal::new(self, transfer, &sealed);
        let mut upload = Transfer::new(self, &target, transfer, &manifest, journal, &source);
        // Before BEGIN there can be no remote receipt or outstanding PUT.
        let plan = match Box::pin(upload.prepare(origins, &fresh)).await {
            Ok(plan) => plan,
            Err(error) => {
                self.restore_fresh(&target, &pending, fresh).await?;
                return Err(error);
            }
        };
        let result = Box::pin(upload.run(plan)).await;
        source.release_bytes();
        if let Err(error) = result {
            if self
                .stage(ResourceStage::ReadAndHash, source.check())
                .await
                .is_err()
            {
                self.cancel_fresh(&target, transfer, &pending, fresh)
                    .await?;
            }
            return Err(error);
        }
        self.publish_manifest(&target, transfer, &sealed, &pending, &source, Some(fresh))
            .await?
            .map_err(|e| self.host.rejected(e))
    }

    pub(super) async fn recover_manifest(
        &self,
        target: &File,
        transfer: http::Upload,
        pending: &StateRow,
        scope: Scope,
    ) -> Result<Option<u64>, H::Error> {
        let path = &target.path;
        let p = pending
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing manifest journal"))?;
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let (sealed, meta) = self
            .crypto(cipher.reopen_for_commit(target.revision, &p.encrypted_metadata))
            .await?;
        let row = target.row(p.created_at);
        if meta != target.metadata()
            || p.hash != row.hash
            || p.v3 != row.v3
            || !self.receipt_valid(p.created_at)
        {
            return Err(H::invalid("Reconcile pending manifest revision"));
        }
        let request = transfer.status(None, None).map_err(H::invalid)?;
        self.admit(path, true).await?;
        let mut unfinished = None;
        let receipt_only = match self.send(path, true, request, None).await {
            Err(e) if H::transfer_missing(&e) || H::transfer_closed(&e) => true,
            Err(e) => return Err(e),
            Ok(Reply::Json(status)) if transfer::matches_root(&status, transfer) => {
                match status["phase"].as_str() {
                    Some("sealed") if transfer::complete(&status, transfer) => {}
                    Some("open") if transfer::complete(&status, transfer) => {
                        // The manifest PUT completed before the connection closed.
                        let Reply::Json(reply) =
                            self.send(path, true, transfer.seal(), None).await?
                        else {
                            return Err(H::invalid("Missing manifest seal response"));
                        };
                        if reply["phase"] != "sealed" || !transfer::complete(&reply, transfer) {
                            return Err(H::invalid("Unconfirmed manifest seal"));
                        }
                    }
                    Some("open") if status["root"]["state"] == "missing" => {
                        unfinished = Some(status);
                    }
                    _ => return Err(H::invalid("Unresolved manifest transfer")),
                }
                false
            }
            _ => return Err(H::invalid("Wrong manifest transfer")),
        };
        let mut journal = journal::Journal::new(self, transfer, &sealed);
        let saved = if unfinished.is_some() {
            journal.restore(target).await?
        } else {
            None
        };
        // Only a missing root on an open transfer proves we can roll back.
        // Never discard an ambiguous sealed mutation or a receipt lookup.
        let rollback = if unfinished.is_some() {
            journal.rollback(pending).await?
        } else {
            None
        };
        let mut source = match self
            .stage(
                ResourceStage::Disk,
                self.host.upload_source(self.grant()?, path, target.file),
            )
            .await
        {
            Ok(source) => source,
            Err(error) => {
                if let Some(fresh) = rollback {
                    self.cancel_fresh(target, transfer, pending, fresh).await?;
                }
                return Err(error);
            }
        };
        let plan = self
            .stage(ResourceStage::ReadAndHash, source.plan(scope, None))
            .await;
        if !matches!(&plan, Ok(root @ plan::Root::Manifest { .. }) if root.file() == target.file) {
            source.release_bytes();
            if let Some(fresh) = rollback {
                self.cancel_fresh(target, transfer, pending, fresh).await?;
            }
            return Err(plan
                .err()
                .unwrap_or_else(|| H::invalid("Manifest source changed")));
        }
        drop(plan);
        if let Some(status) = unfinished {
            let result = if let Some((manifest, saved)) = saved {
                let upload = Transfer::new(self, target, transfer, &manifest, journal, &source);
                Box::pin(upload.resume(&status, &saved)).await
            } else {
                // An older writer had no per-object cursor.
                Ok(false)
            };
            match result {
                Ok(true) => {}
                Ok(false) => {
                    self.send(path, true, transfer.cancel(), None).await?;
                    return Ok(None);
                }
                Err(error) => {
                    source.release_bytes();
                    if let Some(fresh) = rollback
                        && self
                            .stage(ResourceStage::ReadAndHash, source.check())
                            .await
                            .is_err()
                    {
                        self.cancel_fresh(target, transfer, pending, fresh).await?;
                    }
                    return Err(error);
                }
            }
        }
        source.release_bytes();
        match self
            .publish_manifest(target, transfer, &sealed, pending, &source, rollback)
            .await?
        {
            Ok(cursor) => Ok(Some(cursor)),
            Err(e) if receipt_only && e.code == "invalid_upload" => Ok(None),
            Err(e) => Err(self.host.rejected(e)),
        }
    }

    async fn publish_manifest(
        &self,
        target: &File,
        transfer: http::Upload,
        sealed: &SealedRevision,
        pending: &StateRow,
        source: &impl Source<Error = H::Error>,
        fresh: Option<upload::Fresh>,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let path = &target.path;
        let resources = target.edit_resources(Some(pending));
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self
            .edit_snapshot(target.revision.entry_id, path, Some(pending))
            .await?
            .as_ref()
            != Some(pending)
        {
            return Err(H::invalid("Manifest edit changed"));
        }
        if let Err(e) = self.stage(ResourceStage::ReadAndHash, source.check()).await {
            drop(guard);
            if let Some(fresh) = fresh {
                self.cancel_fresh(target, transfer, pending, fresh).await?;
            }
            return Err(e);
        }
        self.check(path, true)?;
        drop(guard);
        let accepted = self
            .commit_transfer(transfer.transfer, sealed, pending)
            .await?;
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

    pub(super) async fn plan_upload(
        &self,
        path: &str,
        scope: Scope,
        old: Option<&StateRow>,
        source: &mut impl Source<Error = H::Error>,
    ) -> Result<plan::Root, H::Error> {
        let Some(base) = old.map(|s| &s.base).filter(|b| {
            b.v3.as_ref()
                .is_some_and(|v| v.content_key_version == Some(self.version))
        }) else {
            return self
                .stage(ResourceStage::ReadAndHash, source.plan(scope, None))
                .await;
        };
        let info = base.v3.as_ref().unwrap();
        let Some(reference @ (ContentRef::Block(_) | ContentRef::Manifest(_))) = info.content_ref
        else {
            return self
                .stage(ResourceStage::ReadAndHash, source.plan(scope, None))
                .await;
        };
        let invalid = || H::invalid("Invalid previous file digest");
        let sha256 = crate::mutation::parse_digest(base.hash.as_deref().ok_or_else(invalid)?)
            .map_err(H::invalid)?;
        let length = info.length.ok_or_else(invalid)?;
        if let ContentRef::Block(id) = reference {
            return self
                .stage(
                    ResourceStage::ReadAndHash,
                    source.plan(
                        scope,
                        Some(Previous::Block(Block {
                            id,
                            length: length.try_into().map_err(|_| invalid())?,
                            sha256,
                        })),
                    ),
                )
                .await;
        }
        let mut lease = lease::Lease::new(
            self,
            path,
            true,
            *reference.root_id(),
            scope.entry,
            base.revision,
        )?;
        let result = lease.previous(FileDigest { length, sha256 }, source).await;
        let manifest = lease.finish(result).await?;
        self.stage(
            ResourceStage::ReadAndHash,
            source.plan(
                scope,
                manifest
                    .as_ref()
                    .map(|m| Previous::Manifest(*reference.root_id(), m)),
            ),
        )
        .await
    }
}
