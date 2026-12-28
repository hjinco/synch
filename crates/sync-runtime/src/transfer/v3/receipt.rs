//! Replay an authenticated dispatch without preparing another transfer.
//! Push has verified the original base. Pull may need to prove acceptance
//! behind a later head, even after the server has discarded its receipt.
use super::*;
use crate::execution::publication::CommitFailure;
use crate::execution::selection::{Marker, PullStore};
use futures_util::future::LocalBoxFuture;
pub(super) use sync_core::planner::recovery::dispatch::Receipt;

enum Recovery<'a> {
    Push(Id),
    Pull(Option<&'a RemoteRow>),
}

enum Resolution {
    Deferred,
    Reopen,
    Accepted { cursor: Option<u64>, moved: bool },
}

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
            .is_some_and(|p| !p.queued_block() && self.receipt_valid(p.created_at))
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
        head: Option<&RemoteRow>,
    ) -> Result<Receipt, H::Error> {
        let result = self
            .resolve_dispatch(state, path, resources, Recovery::Pull(head))
            .await?;
        Ok(match result {
            Resolution::Deferred => Receipt::Deferred,
            Resolution::Reopen => Receipt::Reopen,
            Resolution::Accepted { moved: true, .. } => Receipt::Moved,
            Resolution::Accepted { .. } => Receipt::Accepted,
        })
    }

    /// Only called after a targeted listing confirmed the original base.
    /// Retry the saved envelope even if the local file has changed since then.
    pub(super) async fn retry_upload_commit(
        &self,
        state: &StateRow,
        path: &str,
        mutation: Id,
    ) -> Result<Option<u64>, H::Error> {
        let mut resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: vec![path.into()],
        };
        if let Some(base) = state.base.path.as_ref().filter(|base| *base != path) {
            resources.paths.push(base.clone());
        }
        match self
            .resolve_dispatch(state, path, &resources, Recovery::Push(mutation))
            .await?
        {
            Resolution::Accepted { cursor, .. } => Ok(cursor),
            Resolution::Deferred => Ok(None),
            Resolution::Reopen => {
                if self.coordinator.recovery_pending(&state.entry_id) {
                    return Ok(None);
                }
                self.reopen_dispatch(state).await?;
                Ok(None)
            }
        }
    }

    async fn resolve_dispatch(
        &self,
        state: &StateRow,
        path: &str,
        resources: &Resources,
        recovery: Recovery<'_>,
    ) -> Result<Resolution, H::Error> {
        let invalid = || H::invalid("Invalid v3 receipt journal");
        let p = state.dirty.as_ref().ok_or_else(invalid)?;
        if self.coordinator.recovery_pending(&state.entry_id)
            || !p.upload_commit() && !self.receipt_valid(p.created_at)
        {
            return Ok(Resolution::Deferred);
        }
        let info = p.v3.as_ref().ok_or_else(invalid)?;
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let (mutation, direction) = match recovery {
            Recovery::Push(id) => {
                if !p.upload_commit()
                    || p.op != Operation::Upsert
                    || info.content_key_version != Some(self.version)
                {
                    return Err(invalid());
                }
                (id, Direction::Upload)
            }
            Recovery::Pull(_) => (
                p.mutation_id.parse().map_err(H::invalid)?,
                Direction::Download,
            ),
        };
        let revision = Revision {
            entry_id: entry,
            revision: p.base_revision.checked_add(1).ok_or_else(invalid)?,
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
        let proof = crate::execution::observation::commit_proof(state, mutation, &sealed)
            .map_err(H::invalid)?;
        self.admit(path, direction).await?;
        let length = info.length.unwrap_or_default();
        let Some(cost) = self.verification_cost(path, length) else {
            return Ok(Resolution::Deferred);
        };
        let attempt = self
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Metadata(direction),
            )
            .await?;
        let names: Vec<_> = resources.paths.iter().map(String::as_str).collect();
        let verify = async || {
            let guard = self.coordinator.acquire(resources).await;
            for name in &names {
                attempt.admit(name, direction).await?;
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
        if self.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Resolution::Deferred);
        }
        let cursor = if attempt.receipt_valid(p.created_at) {
            match attempt.send_commit(mutation, &sealed, proof).await? {
                Ok(cursor) => Some(cursor),
                Err(e) if e.code == "stale_revision" && matches!(recovery, Recovery::Push(_)) => {
                    attempt.reject_dispatch(state).await?;
                    return Err(self.host.rejected(e));
                }
                Err(e) if e.code == "stale_revision" => {
                    return Ok(if attempt.receipt_valid(p.created_at) {
                        Resolution::Reopen
                    } else {
                        Resolution::Deferred
                    });
                }
                Err(e)
                    if matches!(recovery, Recovery::Push(_))
                        && CommitFailure::classify(&e.code).needs_rebuild() =>
                {
                    // Recheck the base on the next push if the receipt window
                    // elapsed in flight. Never replace an ambiguous dispatch.
                    if attempt.receipt_valid(p.created_at) {
                        attempt.rebuild_upload(state, path, mutation, e).await?;
                    }
                    return Ok(Resolution::Deferred);
                }
                Err(e) => return Err(self.host.rejected(e)),
            }
        } else if let Recovery::Pull(head) = recovery {
            if !p.upload_commit() {
                return Ok(Resolution::Deferred);
            }
            if !attempt.confirmed_in_history(p, revision, head).await? {
                // No proof remains. Keep the local bytes as an edit against
                // the protected head rather than acknowledging a deletion.
                return Ok(Resolution::Reopen);
            }
            None
        } else {
            // Push already verified the original base with a targeted listing.
            // The transfer has outlived the receipt window.
            return Ok(Resolution::Reopen);
        };
        let (_guard, replaced) = verify().await?;
        if self.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Resolution::Deferred);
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
        let moved = p
            .hash
            .as_deref()
            .is_some_and(|hash| attempt.coordinator.moved_from(&state.entry_id, path, hash));
        if replaced {
            let _rescan = attempt.rescan_after_dispatch();
            attempt.persist(Some(state.clone()), installed(row)).await?;
        } else {
            let confirmation = match recovery {
                Recovery::Push(_) => Confirmation::Push(None),
                Recovery::Pull(head) => Confirmation::Pull(head),
            };
            attempt
                .acknowledge(state.clone(), row, entry, confirmation)
                .await?;
        }
        Ok(Resolution::Accepted { cursor, moved })
    }

    async fn confirmed_in_history(
        &self,
        pending: &sync_vault_store::PendingRow,
        revision: Revision,
        head: Option<&RemoteRow>,
    ) -> Result<bool, H::Error> {
        // A rename can retain the identical encrypted root. For a deletion
        // or edit, verify the exact envelope at the submitted revision.
        if head.is_some_and(|row| {
            row.entry_id == pending.entry_id
                && row.v3 == pending.v3
                && row.hash == pending.hash
                && !row.deleted
        }) {
            return Ok(true);
        }
        let entry = revision.entry_id;
        let version = self
            .find_version(
                entry,
                |v| v.source_revision == revision.revision,
                || self.check_generation(),
            )
            .await?;
        Ok(version.is_some_and(|v| {
            v.revision(entry) == revision && v.encrypted_metadata == pending.encrypted_metadata
        }))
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
