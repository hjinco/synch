//! Commit an authenticated rename or deletion without starting a transfer.
use super::*;
use crate::realtime::V3Proof;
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
                stages::OperationKind::Metadata { upload: true },
            )
        };
        let attempt = reserve().await?;
        let blocks = &attempt;
        let guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        // A file can reappear before dispatch, even if it is too large
        // to scan. Only a separate published move can have this name.
        if deleted && pending.queued_block() {
            blocks.admit(source, true).await?;
            if blocks.host.writer().exists(source).await?
                && !blocks.ownership(entry, &[source]).await?.replaced_by_move()
            {
                return Ok(None);
            }
        }
        let verify = async |expected: &StateRow| {
            let changed = || H::invalidated(TransferChange::LocalMetadata);
            blocks.admit(source, true).await?;
            if !deleted {
                blocks.admit(path, true).await?;
            }
            // Check the live files on both sides of the first dispatch.
            // Once dispatched, only the journal can identify the request.
            // A later save is reconciled when its receipt is acknowledged.
            let appeared = pending.queued_block() && blocks.host.writer().exists(source).await?;
            if pending.queued_block() && !deleted {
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
            blocks.check(source, true)?;
            blocks.check(path, true)?;
            Ok(true)
        };
        let mut journal = state.clone();
        if !verify(state).await? {
            // A draft over the device limit may not be ready this turn.
            // Only a changed journal warrants an immediate follow-up scan.
            return Ok(None);
        }
        // Never let an offline edit supersede a request that might have reached
        // the server. A retry reuses the dispatched ID and the exact envelope.
        let mutation = if pending.queued_block() {
            let mutation = blocks.host.uuid()?;
            let p = journal.dirty.as_mut().ok_or_else(invalid)?;
            p.dispatch_metadata(mutation, blocks.host.now());
            blocks
                .persist(Some(state.clone()), journal.clone().into())
                .await?;
            let verified = verify(&journal).await.and_then(|ready| {
                ready
                    .then_some(())
                    .ok_or_else(|| H::invalid("Metadata journal changed"))
            });
            if let Err(error) = verified {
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
                return Err(error);
            }
            mutation
        } else {
            if !blocks.receipt_valid(pending.created_at) {
                return Ok(None);
            }
            pending.mutation_id.parse().map_err(H::invalid)?
        };
        drop(guard);
        let (seq, attempt) = if let Some(commits) = self.blocks.metadata_commits()
            && pending.queued_block()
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
                .commit_with_proof(mutation, &sealed, V3Proof::MetadataOnly, &journal)
                .await?
                .map_err(|e| blocks.host.rejected(e))?;
            (seq, attempt)
        };
        let blocks = &attempt;
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        blocks.admit(source, true).await?;
        blocks.admit(path, true).await?;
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
            blocks.persist(Some(journal), installed(row)).await?;
        } else {
            if !owner.permits(&[path]) {
                return Err(H::invalidated(TransferChange::PathOwner));
            }
            let _rescan = (!pending.queued_block()).then(|| blocks.rescan_after_dispatch());
            blocks.acknowledge(journal, row, entry, true).await?;
        }
        Ok(Some(seq))
    }
}
