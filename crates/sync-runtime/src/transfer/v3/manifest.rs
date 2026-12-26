//! Transfer one manifest revision. The durable mutation covers receipt replay.
//! Declaration records survive restarts. Retry ciphertext remains evictable.
use super::attempt::EditCheck;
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
mod window;
pub use source::{Buffered, PagePlan, Reader, Scratch, SnapshotHost, Source};
use sync_core::publication::recovery::Status;
use transfer::Transfer;
use upload::UploadOutcome;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn push_manifest(
        &self,
        target: File,
        old: StateRow,
        manifest: Manifest,
        origins: Vec<Origin>,
        mut source: impl Source<Error = H::Error, Bytes = H::Bytes>,
    ) -> Result<Option<u64>, H::Error> {
        let Some(ContentRef::Manifest(id)) = target.revision.content_ref else {
            return Err(H::invalid("Manifest root required"));
        };
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let transfer = http::Upload {
            transfer: old.upload_id().map_err(H::invalid)?,
            root: id,
        };
        let sealed = self
            .crypto(cipher.seal_for_commit(target.revision, &target.metadata()))
            .await?;
        let resources = target.edit_resources(Some(&old));
        let proposal = self.dispatch(&target, old.clone(), transfer.transfer, &sealed);
        let fresh = upload::Fresh { legacy: None };
        let journal = journal::Journal::new(self, transfer, &sealed, &proposal.1);
        let mut upload = Transfer::new(self, &target, transfer, &manifest, journal, &source);
        // Parts are still owned by an editable draft. Only publish the
        // dispatch marker once the entire declaration is durable.
        let plan = match Box::pin(upload.prepare(origins)).await {
            Ok(plan) => plan,
            Err(error) => {
                self.restore_fresh(&target, &old, fresh).await?;
                return Err(error);
            }
        };
        let sending = Coordinator::transfer(self.vault, transfer.transfer).await;
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.verify_edit(&target, &old, EditCheck::Publish).await?;
        self.stage(ResourceStage::Disk, source.check_open()).await?;
        let mut pending = self.advance(proposal).await?;
        self.upload_command(
            &pending,
            transfer.transfer,
            sync_core::planner::push::Payload::Manifest,
        )?;
        drop(guard);
        let result = Box::pin(upload.run(plan, Hold::retain(sending))).await;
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
        if !self
            .prepare_commit(&target, transfer, &mut pending, &source, Some(fresh))
            .await?
        {
            return Ok(None);
        }
        let reply = self
            .finish_upload(&target, transfer, &sealed, &pending)
            .await?;
        self.transfer_result(&pending, reply, false)?.fresh::<H>()
    }

    pub(super) async fn recover_manifest(
        &self,
        target: &File,
        transfer: http::Upload,
        pending: &mut StateRow,
        scope: Scope,
    ) -> Result<UploadOutcome, H::Error> {
        let path = &target.path;
        let sealed = self.reopen_upload(target, pending).await?;
        let request = transfer.status(None, None).map_err(H::invalid)?;
        self.admit(path, Direction::Upload).await?;
        let mut unfinished = None;
        let phase = upload::journal(pending);
        let status = match self.send(path, Direction::Upload, request, None).await {
            Err(e) if H::transfer_missing(&e) => Status::Missing,
            Err(e) if H::transfer_closed(&e) => Status::Closed,
            Err(e) => return Err(e),
            Ok(Reply::Json(status)) if transfer::matches_root(&status, transfer) => {
                match status["phase"].as_str() {
                    Some("sealed") if transfer::complete(&status, transfer) => {}
                    Some("open") if phase.resume(Status::Open).is_none() => {
                        return Err(H::invalid("Unexpected open transfer after commit"));
                    }
                    Some("open") if transfer::complete(&status, transfer) => {
                        // The manifest PUT completed before the connection closed.
                        let Reply::Json(reply) = self
                            .send(path, Direction::Upload, transfer.seal(), None)
                            .await?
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
                if unfinished.is_some() {
                    Status::Open
                } else {
                    Status::Sealed
                }
            }
            _ => return Err(H::invalid("Wrong manifest transfer")),
        };
        let resume = phase
            .resume(status)
            .ok_or_else(|| H::invalid("Unexpected open transfer after commit"))?;
        let mut journal = journal::Journal::new(self, transfer, &sealed, pending);
        let saved = if unfinished.is_some() {
            journal.restore(target).await?
        } else {
            None
        };
        // Older journals need proof of an open transfer. New journals
        // distinguish a sealed upload from a possibly submitted commit.
        let rollback = if resume.rollback {
            journal.rollback(pending).await?
        } else {
            None
        };
        let Some(mut source) = self.resume_source(target, pending, scope).await? else {
            return self
                .recover_changed(target, transfer, &sealed, pending, rollback)
                .await;
        };
        self.verify_edit(target, pending, EditCheck::Publish)
            .await?;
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
                    self.send(path, Direction::Upload, transfer.cancel(), None)
                        .await?;
                    return Ok(UploadOutcome::Replan);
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
        if !self
            .prepare_commit(target, transfer, pending, &source, rollback)
            .await?
        {
            return Ok(UploadOutcome::Rescan);
        }
        let reply = self
            .finish_upload(target, transfer, &sealed, pending)
            .await?;
        self.transfer_result(pending, reply, resume.receipt_only())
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
        let sha256 =
            crate::execution::mutation::parse_digest(base.hash.as_deref().ok_or_else(invalid)?)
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
        let lease = lease::Lease::new(
            self,
            path,
            Direction::Upload,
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
