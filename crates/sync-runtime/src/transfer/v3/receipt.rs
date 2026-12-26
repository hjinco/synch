//! A stale reply rules out the submitted revision. Never drop the dispatch
//! identity before a durable marker prevents another push on the same base.
use super::*;
use crate::execution::selection::{Marker, PullStore};
use futures_util::future::LocalBoxFuture;
use sync_core::publication::recovery::{Context, Resolution};

pub(super) use sync_core::planner::recovery::dispatch::Receipt;

pub(super) trait Rejections<E> {
    fn hold(&self, marker: Marker) -> LocalBoxFuture<'_, Result<(), E>>;
}

impl<S: PullStore> Rejections<S::Error> for S {
    fn hold(&self, marker: Marker) -> LocalBoxFuture<'_, Result<(), S::Error>> {
        Box::pin(async move { self.save_selection(&[marker]).await })
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) fn receipt_valid(&self, created_at: f64) -> bool {
        crate::execution::mutation::receipt_valid(created_at, self.host.now())
    }

    pub(super) async fn reject_dispatch(&self, journal: &StateRow) -> Result<(), H::Error> {
        let path = journal
            .base
            .path
            .clone()
            .or_else(|| journal.local.as_ref()?.path.clone())
            .ok_or_else(|| H::invalid("Missing rejected edit path"))?;
        self.check_generation()?;
        self.rejections
            .hold(Marker {
                entry_id: journal.entry_id.clone(),
                path,
                // A lower bound for the next listing, never an installed base.
                revision: journal.base.revision + 1,
            })
            .await?;
        // A replay may have crossed the server's receipt expiry while in
        // flight. Without proof of rejection leave the dispatch intact.
        if journal
            .dirty
            .as_ref()
            .is_some_and(|p| self.receipt_valid(p.created_at))
        {
            self.reopen_dispatch(journal).await?;
        }
        Ok(())
    }

    pub(super) async fn recover_receipt(
        &self,
        state: &StateRow,
        path: &str,
        resources: &Resources,
    ) -> Result<Receipt, H::Error> {
        let invalid = || H::invalid("Invalid v3 receipt journal");
        let p = state.dirty.as_ref().ok_or_else(invalid)?;
        if self.coordinator.recovery_pending(&state.entry_id) || !self.receipt_valid(p.created_at) {
            return Ok(Receipt::Deferred);
        }
        let info = p.v3.as_ref().ok_or_else(invalid)?;
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let mutation = p.mutation_id.parse().map_err(H::invalid)?;
        let revision = Revision {
            entry_id: entry,
            revision: p.base_revision + 1,
            op: p.op,
            content_ref: info.content_ref,
        };
        let (sealed, meta) = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .reopen_for_commit(revision, &p.encrypted_metadata),
            )
            .await?;
        if meta.path != path
            || meta.length != info.length
            || meta.sha256.as_ref().map(digest) != p.hash
            || meta.content_key_version != info.content_key_version
            || info.metadata_key_version != self.version
        {
            return Err(invalid());
        }
        let deleted = p.op == Operation::Delete;
        let proof =
            crate::execution::observation::commit_proof(state, self.vault, mutation, &sealed)
                .map_err(H::invalid)?;
        self.admit(path, Direction::Download).await?;
        let length = info.length.unwrap_or_default();
        let Some(cost) = self.verification_cost(path, length) else {
            return Ok(Receipt::Deferred);
        };
        let attempt = self
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Metadata(Direction::Download),
            )
            .await?;
        let names: Vec<_> = resources.paths.iter().map(String::as_str).collect();
        let verify = async || {
            let guard = self.coordinator.acquire(resources, &[]).await.unwrap();
            for name in &names {
                attempt.admit(name, Direction::Download).await?;
            }
            let owner = attempt.ownership(entry, &names).await?;
            attempt.check_generation()?;
            let replaced = deleted && owner.replaced_by_move();
            if owner.state.as_ref() != Some(state) || !(replaced || owner.permits(&[path])) {
                return Err(H::invalid("Receipt journal changed"));
            }
            Ok((guard, replaced))
        };
        drop(verify().await?);
        if self.coordinator.recovery_pending(&state.entry_id)
            || !attempt.receipt_valid(p.created_at)
        {
            return Ok(Receipt::Deferred);
        }
        match attempt.send_commit(mutation, &sealed, proof).await? {
            Ok(_) => {
                let (_guard, replaced) = verify().await?;
                if self.coordinator.recovery_pending(&state.entry_id) {
                    return Ok(Receipt::Deferred);
                }
                let row = RemoteRow {
                    entry_id: state.entry_id.clone(),
                    revision: revision.revision,
                    path: Some(path.into()),
                    hash: p.hash.clone(),
                    v3: p.v3.clone(),
                    deleted,
                    blob_id: None,
                    updated_at: p.created_at,
                };
                if replaced {
                    let _rescan = attempt.rescan_after_dispatch();
                    attempt.persist(Some(state.clone()), installed(row)).await?;
                } else {
                    attempt
                        .acknowledge(state.clone(), row, entry, Direction::Download)
                        .await?;
                }
                let moved = p.hash.as_deref().is_some_and(|hash| {
                    attempt.coordinator.moved_from(&state.entry_id, path, hash)
                });
                Ok(if moved {
                    Receipt::Moved
                } else {
                    Receipt::Accepted
                })
            }
            Err(e) => {
                match attempt.resolve_rejection(state, &e, Context::Refresh(upload::journal(state)))
                {
                    Resolution::Rejected => Ok(Receipt::Rejected),
                    Resolution::Defer => Ok(Receipt::Deferred),
                    _ => Err(self.host.rejected(e)),
                }
            }
        }
    }

    pub(super) async fn reopen_dispatch(&self, journal: &StateRow) -> Result<(), H::Error> {
        // A scan can skip edits and removals while a dispatch owns the
        // source. Reconcile them once it becomes editable again. Rolling
        // back an unsent manifest plan never needs this extra pass.
        let dispatched = journal.dirty.as_ref().is_some_and(|p| !p.queued_block());
        let _rescan = dispatched.then(|| self.rescan_after_dispatch());
        let write = PushWrite::observed(Some(journal.clone()), journal.clone().into(), false);
        self.write_block(write.queue_block()).await
    }
}
