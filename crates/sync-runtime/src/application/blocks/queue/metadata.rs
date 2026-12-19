//! Commit an authenticated rename or deletion without starting a transfer.
use super::*;
use crate::{realtime::V3Proof, store::PendingRow};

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
        if base.deleted
            || base.v3.is_none()
            || deleted != destination.is_none()
            || info.metadata_key_version != blocks.version
            || state.remote.as_ref().is_none_or(|r| {
                r.deleted
                    || r.revision != base.revision
                    || r.path != base.path
                    || r.hash != base.hash
                    || r.v3 != base.v3
            })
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
        let blocks = &blocks
            .reserved(
                path,
                cost.bytes,
                purpose,
                stages::OperationKind::Metadata { upload: true },
            )
            .await?;
        let guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        // A file may have reappeared but been too large to scan. Leave
        // the deletion queued for reconciliation and drain other entries.
        if deleted && pending.queued_block {
            blocks.admit(source, true).await?;
            if blocks.host.writer().exists(source).await? {
                return Ok(None);
            }
        }
        let verify = async |expected: &StateRow| {
            blocks.admit(source, true).await?;
            if !deleted {
                blocks.admit(path, true).await?;
            }
            if blocks.host.writer().exists(source).await?
                || !deleted
                    && (!blocks.host.writer().exists(path).await?
                        || Some(
                            blocks
                                .stage(
                                    ResourceStage::ReadAndHash,
                                    blocks.host.upload_digest(path, length),
                                )
                                .await?
                                .0,
                        ) != pending.hash)
                || blocks.owned(entry, &[source, path]).await?.as_ref() != Some(expected)
            {
                return Err(H::invalid("Local metadata edit changed"));
            }
            self.check()?;
            blocks.check(source, true)?;
            blocks.check(path, true)
        };
        let mut journal = state.clone();
        verify(state).await?;
        // Never let an offline edit supersede a request that might have reached
        // the server. A retry reuses the dispatched ID and the exact envelope.
        let mutation = if pending.queued_block {
            let mutation = blocks.host.uuid()?;
            let p = journal.dirty.as_mut().ok_or_else(invalid)?;
            p.queued_block = false;
            p.mutation_id = mutation.to_string();
            p.created_at = blocks.host.now();
            blocks
                .persist(Some(state.clone()), journal.clone().into())
                .await?;
            if let Err(error) = verify(&journal).await {
                // Nothing has been sent yet. Restore editability if the file
                // changed while the dispatch record was being persisted.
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
        let seq = blocks
            .commit_with_proof(mutation, &sealed, V3Proof::MetadataOnly, &journal)
            .await?
            .map_err(|e| blocks.host.rejected(e))?;
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        blocks.admit(source, true).await?;
        blocks.admit(path, true).await?;
        if blocks.owned(entry, &[source, path]).await?.as_ref() != Some(&journal) {
            return Err(H::invalid("Metadata journal changed"));
        }
        blocks
            .acknowledge(
                journal,
                RemoteRow {
                    entry_id: state.entry_id.clone(),
                    path: Some(path.into()),
                    revision: revision.revision,
                    v3: pending.v3.clone(),
                    blob_id: None,
                    hash: pending.hash.clone(),
                    deleted,
                    updated_at: blocks.host.now(),
                },
                entry,
                true,
            )
            .await?;
        Ok(Some(seq))
    }
}
