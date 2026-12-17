//! Upload one manifest revision. The durable mutation covers receipt replay.
//! Scratch pages and unconfirmed ciphertext belong to a single attempt.
use super::*;
use sync_content::v3::{
    MAX_INDEX_CIPHER, Manifest, Members, OVERHEAD, Page, SealedRevision,
    plan::{self, Origin, Previous, Scope},
};
mod source;
mod transfer;
pub use source::{Buffered, PagePlan, Source};
use transfer::Transfer;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn push_manifest(
        &self,
        entry: Id,
        path: &str,
        base: u64,
        expected: FileDigest,
        old: Option<StateRow>,
    ) -> Result<u64, H::Error> {
        let prior = old.as_ref().and_then(|s| s.dirty.as_ref());
        if prior.is_some_and(|p| {
            p.op != Operation::Upsert
                || p.blocked.is_some()
                || p.base_revision != base
                || !matches!(
                    p.v3.as_ref().and_then(|v| v.content_ref),
                    Some(ContentRef::Manifest(_))
                ) && !p.queued_block
        }) {
            return Err(H::invalid("Incompatible pending mutation"));
        }
        let scope = Scope {
            vault: self.vault,
            entry,
            key_version: self.version,
        };
        let make_file = |root| File {
            revision: Revision {
                entry_id: entry,
                revision: base + 1,
                op: Operation::Upsert,
                content_ref: Some(ContentRef::Manifest(root)),
            },
            file: expected,
            path: path.into(),
            version: self.version,
        };
        let cipher = self.host.cipher().v3(self.vault, self.version);
        if let Some(p) = prior.filter(|p| !p.queued_block) {
            let Some(ContentRef::Manifest(root)) = p.v3.as_ref().and_then(|v| v.content_ref) else {
                return Err(H::invalid("Invalid manifest journal"));
            };
            let target = make_file(root);
            let transfer = http::Upload {
                transfer: p.mutation_id.parse().map_err(H::invalid)?,
                root,
            };
            if let Some(cursor) = self
                .recover_manifest(&target, transfer, old.as_ref().unwrap(), scope)
                .await?
            {
                return Ok(cursor);
            }
        }
        let mut source = self.host.manifest_source(path, expected).await?;
        let plan = self
            .plan_manifest(path, scope, old.as_ref(), &mut source)
            .await?;
        if plan.file() != expected {
            return Err(H::invalid("Manifest source changed"));
        }
        let plan::Root::Manifest {
            id,
            manifest,
            origins,
        } = plan
        else {
            return Err(H::invalid("Direct root required"));
        };
        let target = make_file(id);
        let transfer = http::Upload {
            transfer: self.host.uuid()?,
            root: id,
        };
        let sealed = cipher
            .seal_for_commit(target.revision, &target.metadata())
            .await
            .map_err(|e| e.into_host(H::invalid))?;
        let resources = target.resources();
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self.snapshot(entry, path).await? != old {
            return Err(H::invalid("Manifest edit changed"));
        }
        source.check().await?;
        let pending = self
            .journal(&target, old, transfer.transfer, &sealed)
            .await?;
        drop(guard);
        let upload = Transfer::new(self, &target, transfer, &manifest, &origins, &source);
        if let Err(error) = upload.run().await {
            if source.check().await.is_err() {
                self.cancel_fresh(&target, transfer, &pending).await?;
            }
            return Err(error);
        }
        self.publish_manifest(&target, transfer, &sealed, &pending, &source, true)
            .await?
            .map_err(|e| self.host.rejected(e))
    }

    async fn recover_manifest(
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
        let (sealed, meta) = cipher
            .reopen_for_commit(target.revision, &p.encrypted_metadata)
            .await
            .map_err(|e| e.into_host(H::invalid))?;
        let row = target.row(p.created_at);
        if meta != target.metadata()
            || p.hash != row.hash
            || p.v3 != row.v3
            || !(0.0..86_400_000.).contains(&(self.host.now() - p.created_at))
        {
            return Err(H::invalid("Reconcile pending manifest revision"));
        }
        let request = transfer.status(None, None).map_err(H::invalid)?;
        self.admit(path, true).await?;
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
                        // No ciphertext from this pass survived. Cancel before
                        // replacing the journal with fresh random object IDs.
                        self.send(path, true, transfer.cancel(), None).await?;
                        return Ok(None);
                    }
                    _ => return Err(H::invalid("Unresolved manifest transfer")),
                }
                false
            }
            _ => return Err(H::invalid("Wrong manifest transfer")),
        };
        // Verify the current bytes without depending on a retained base for receipt replay.
        // A rejected receipt must not leave a consumed file handle in the replacement plan.
        let mut source = self.host.manifest_source(path, target.file).await?;
        let plan = source.plan(scope, None).await?;
        if plan.file() != target.file || !matches!(plan, plan::Root::Manifest { .. }) {
            return Err(H::invalid("Manifest source changed"));
        }
        match self
            .publish_manifest(target, transfer, &sealed, pending, &source, false)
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
        fresh: bool,
    ) -> Result<Result<u64, ServerRejection>, H::Error> {
        let path = &target.path;
        let resources = target.resources();
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, true).await?;
        if self
            .snapshot(target.revision.entry_id, path)
            .await?
            .as_ref()
            != Some(pending)
        {
            return Err(H::invalid("Manifest edit changed"));
        }
        if let Err(e) = source.check().await {
            drop(guard);
            if fresh {
                self.cancel_fresh(target, transfer, pending).await?;
            }
            return Err(e);
        }
        self.check(path, true)?;
        drop(guard);
        let accepted = self.commit_transfer(transfer.transfer, sealed).await?;
        if accepted.is_ok() {
            let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            self.admit(path, true).await?;
            // A save in flight must not be marked clean. Leave the exact
            // mutation pending for reconciliation if the source changed.
            source.check().await?;
            self.persist(
                Some(pending.clone()),
                installed(target.row(self.host.now())),
            )
            .await?;
        }
        Ok(accepted)
    }

    async fn plan_manifest(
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
            return source.plan(scope, None).await;
        };
        let info = base.v3.as_ref().unwrap();
        let Some(reference @ (ContentRef::Block(_) | ContentRef::Manifest(_))) = info.content_ref
        else {
            return source.plan(scope, None).await;
        };
        let invalid = || H::invalid("Invalid previous file digest");
        let hash = base
            .hash
            .as_deref()
            .filter(|s| s.len() == 64 && s.is_ascii())
            .ok_or_else(invalid)?;
        let mut sha256 = [0; 32];
        for (i, b) in sha256.iter_mut().enumerate() {
            *b = u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).map_err(|_| invalid())?;
        }
        let length = info.length.ok_or_else(invalid)?;
        if let ContentRef::Block(id) = reference {
            return source
                .plan(
                    scope,
                    Some(Previous::Block(Block {
                        id,
                        length: length.try_into().map_err(|_| invalid())?,
                        sha256,
                    })),
                )
                .await;
        }
        let read = http::Read {
            root: *reference.root_id(),
            read: self.host.uuid()?,
        };
        let acquire = read
            .acquire(scope.entry, base.revision)
            .map_err(H::invalid)?;
        let started = self.host.now();
        self.send(path, true, &acquire, None).await?;
        let result = self
            .previous_manifest(
                path,
                read,
                &acquire,
                started,
                FileDigest { length, sha256 },
                source,
            )
            .await;
        let release = self.send(path, true, read.release(), None).await;
        let manifest = result?;
        release?;
        source
            .plan(scope, Some(Previous::Manifest(read.root, &manifest)))
            .await
    }

    async fn previous_manifest(
        &self,
        path: &str,
        read: http::Read,
        acquire: &http::Request,
        mut started: f64,
        file: FileDigest,
        source: &mut impl Source<Error = H::Error>,
    ) -> Result<Manifest, H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let fetch = async |id| {
            let request = read
                .object(id, None, MAX_INDEX_CIPHER)
                .map_err(H::invalid)?;
            match self.send(path, true, request, None).await? {
                Reply::Ciphertext(bytes) => Ok(bytes),
                _ => Err(H::invalid("Missing manifest object")),
            }
        };
        let opened = cipher
            .open_manifest(read.root, file, &fetch(read.root).await?)
            .await
            .map_err(|e| e.into_host(H::invalid))?;
        if let Members::Pages(pages) = opened.manifest().members() {
            for (i, d) in pages.iter().enumerate() {
                // GETs do not extend the 15-minute read lease. Measure from
                // request dispatch so a slow response counts against the lease.
                const RENEW_AFTER_MS: f64 = 15. * 60_000. / 2.;
                let now = self.host.now();
                if !(0.0..RENEW_AFTER_MS).contains(&(now - started)) {
                    self.send(path, true, acquire, None).await?;
                    started = now;
                }
                let page = cipher
                    .open_page(&opened, i, &fetch(d.id).await?)
                    .await
                    .map_err(|e| e.into_host(H::invalid))?;
                source.remember(d.id, page).await?;
            }
        }
        Ok(opened.manifest().clone())
    }
}
