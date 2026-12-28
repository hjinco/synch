//! Commit an authenticated rename or deletion without starting a transfer.
use super::*;
use sync_core::planner::push::{AfterMetadata, Metadata};
use sync_trace::evidence::push::{CheckAt, Push};
use sync_vault_store::PendingRow;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn metadata_only(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        entry: Id,
        info: &RevisionInfo,
        command: Metadata,
    ) -> Result<Option<u64>, H::Error> {
        let invalid = || H::invalid("Invalid metadata-only edit");
        let blocks = &self.blocks;
        let base = &state.base;
        let source = base.path.as_deref().ok_or_else(invalid)?;
        let deleted = pending.op == Operation::Delete;
        let destination = state.local.as_ref().and_then(|l| l.path.as_deref());
        if !state.remote_matches_live_v3_base()
            || deleted != destination.is_none()
            || info.metadata_key_version != blocks.version
            || !deleted
                && (destination == Some(source)
                    || base.hash != pending.hash
                    || base.v3.as_deref() != Some(info))
        {
            return Err(invalid());
        }
        let path = destination.unwrap_or(source);
        let revision = Revision {
            entry_id: entry,
            revision: base.revision.checked_add(1).ok_or_else(invalid)?,
            op: pending.op,
            content_ref: info.content_ref,
        };
        let (sealed, metadata) = blocks
            .crypto(
                blocks
                    .host
                    .cipher()
                    .v3(blocks.vault, blocks.version)
                    .reopen_for_commit(revision, &pending.encrypted_metadata),
            )
            .await?;
        if metadata.path != path
            || metadata.length != info.length
            || metadata.sha256.as_ref().map(digest) != pending.hash
            || metadata.content_key_version != info.content_key_version
        {
            return Err(invalid());
        }
        let first = command == Metadata::Verify;
        let mut resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: vec![source.into()],
        };
        if !deleted {
            resources.paths.push(path.into());
        }
        let length = info.length.unwrap_or(0);
        let purpose = upload_purpose(path);
        let Some(cost) = blocks.verification_cost(path, length) else {
            return Ok(None);
        };
        let reserve = || {
            blocks.reserved(
                path,
                cost.bytes,
                purpose,
                stages::OperationKind::Metadata(Direction::Upload),
            )
        };
        let attempt = reserve().await?;
        let blocks = &attempt;
        let guard = blocks.coordinator.acquire(&resources).await;
        if blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(None);
        }
        // A file can reappear before dispatch, even if it is too large
        // to scan. Only a separate published move can have this name.
        if deleted && first {
            blocks.admit(source, Direction::Upload).await?;
            if blocks.host.writer().exists(source).await?
                && !blocks.ownership(entry, &[source]).await?.replaced_by_move()
            {
                return Ok(None);
            }
        }
        let verify = async |expected: &StateRow| {
            let changed = || H::invalidated(TransferChange::LocalMetadata);
            blocks.admit(source, Direction::Upload).await?;
            if !deleted {
                blocks.admit(path, Direction::Upload).await?;
            }
            // Check the live files on both sides of the first dispatch.
            // Once dispatched, only the journal can identify the request.
            // A later save is reconciled when its receipt is acknowledged.
            let appeared = first && blocks.host.writer().exists(source).await?;
            if first && !deleted {
                if !blocks.host.writer().exists(path).await? {
                    return Err(changed());
                }
                let (hash, _) = blocks
                    .stage(
                        ResourceStage::ReadAndHash,
                        blocks.host.upload_digest(path, length),
                    )
                    .await?;
                if pending.hash.as_ref() != Some(&hash) {
                    return Err(changed());
                }
            }
            let owner = blocks.ownership(entry, &[source, path]).await?;
            if owner.state.as_ref() != Some(expected) {
                return Err(changed());
            }
            // A new draft over an unsent deletion needs reconciliation.
            // A move already has its own identity and waits for the deletion.
            if deleted
                && (owner.replacement().is_some()
                    || owner
                        .replacing_move()
                        .and_then(|s| s.dirty.as_ref())
                        .is_some_and(|p| p.displacing()))
            {
                return Ok(false);
            }
            if !owner.replaced_by_move()
                && (!owner.permits(&[path]) || appeared && !owner.recreated_source())
            {
                return Err(changed());
            }
            self.check()?;
            blocks.check(source, Direction::Upload)?;
            blocks.check(path, Direction::Upload)?;
            Ok(!blocks.coordinator.recovery_pending(&state.entry_id))
        };
        let mut journal = state.clone();
        if !verify(state).await? {
            // A draft over the device limit may not be ready this turn.
            // Only a changed journal warrants an immediate follow-up scan.
            return Ok(None);
        }
        // Never let an offline edit supersede a request that might have reached
        // the server. A retry reuses the dispatched ID and the exact envelope.
        let mut retained = None;
        let after =
            command.verified(|| *retained.insert(blocks.receipt_at(pending, CheckAt::Metadata)));
        blocks.observe_edit(state, || Push::Metadata {
            replay: matches!(command, Metadata::Replay(_)),
            retained,
            result: evidence::metadata(after),
        });
        let mutation = match after {
            AfterMetadata::Dispatch => {
                let mutation = blocks.host.uuid()?;
                let p = journal.dirty.as_mut().ok_or_else(invalid)?;
                p.dispatch(mutation, blocks.host.now());
                let saved = blocks
                    .persist(Some(state.clone()), journal.clone().into())
                    .await;
                blocks.journal_result(state, &journal, saved.is_ok());
                saved?;
                let verified = verify(&journal).await;
                if !matches!(verified, Ok(true)) {
                    // Nothing has been sent yet. Restore editability if the file
                    // changed while the dispatch record was being persisted.
                    // A watcher scan may have skipped the dispatched row.
                    let _rescan = blocks.rescan_after_dispatch();
                    blocks
                        .write_block(
                            PushWrite::observed(Some(journal), state.clone().into(), false)
                                .queue_block(),
                        )
                        .await?;
                    blocks.observe_edit(state, || Push::RestoredBeforeDispatch);
                    return match verified {
                        Ok(_) if blocks.coordinator.recovery_pending(&state.entry_id) => Ok(None),
                        Ok(_) => Err(H::invalid("Metadata journal changed")),
                        Err(error) => Err(error),
                    };
                }
                mutation
            }
            AfterMetadata::Replay(id) => Id::from_bytes(id.0.to_be_bytes()).map_err(H::invalid)?,
            AfterMetadata::Defer => return Ok(None),
        };
        drop(guard);
        let (seq, attempt) = if let Some(commits) = self.blocks.metadata_commits()
            && first
        {
            // The immutable journal is enough to resolve a lost response.
            // Do not pin file buffers or a payload slot across the round trip.
            drop(attempt);
            let result = commits
                .submit(&self.blocks, mutation, sealed, &journal)
                .await?;
            self.blocks.record_rejection(&journal, &result).await?;
            let seq = result.map_err(|e| self.blocks.host.rejected(e))?;
            (seq, reserve().await?)
        } else {
            let seq = blocks
                .commit_journal(mutation, &sealed, &journal)
                .await?
                .map_err(|e| blocks.host.rejected(e))?;
            (seq, attempt)
        };
        let blocks = &attempt;
        let _guard = blocks.coordinator.acquire(&resources).await;
        self.check()?;
        blocks.admit(source, Direction::Upload).await?;
        blocks.admit(path, Direction::Upload).await?;
        let owner = blocks.ownership(entry, &[source, path]).await?;
        if owner.state.as_ref() != Some(&journal) {
            return Err(H::invalid("Metadata journal changed"));
        }
        let row = RemoteRow {
            entry_id: state.entry_id.clone(),
            path: Some(path.into()),
            revision: revision.revision,
            v3: pending.v3.clone(),
            blob_id: None,
            hash: pending.hash.clone(),
            deleted,
            updated_at: blocks.host.now(),
        };
        if deleted && owner.replaced_by_move() {
            // The live file already has its own entry. Persist only the
            // tombstone and wake any move deferred earlier in this turn.
            let _rescan = blocks.rescan_after_dispatch();
            blocks
                .persist_ack(
                    journal,
                    installed(row),
                    sync_trace::evidence::push::Preserved::Rescan,
                )
                .await?;
        } else {
            if !owner.permits(&[path]) {
                return Err(H::invalidated(TransferChange::PathOwner));
            }
            let _rescan = (!first).then(|| blocks.rescan_after_dispatch());
            blocks
                .acknowledge(journal, row, entry, Confirmation::Push(None))
                .await?;
        }
        Ok(Some(seq))
    }
}
