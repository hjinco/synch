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
    ) -> Result<u64, H::Error> {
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
            .host
            .cipher()
            .v3(blocks.vault, blocks.version)
            .reopen_for_commit(revision, &pending.encrypted_metadata)
            .await
            .map_err(|e| e.into_host(H::invalid))?;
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
        let _slot = blocks.host.budget().request_bounded(SLOT).await?;
        let guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        let verify = async |expected: &StateRow| {
            blocks.admit(source, true).await?;
            if !deleted {
                blocks.admit(path, true).await?;
            }
            if blocks.host.writer().exists(source).await?
                || !deleted
                    && (!blocks.host.writer().exists(path).await?
                        || Some(blocks.host.local_hash(path).await?) != pending.hash)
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
            pending.mutation_id.parse().map_err(H::invalid)?
        };
        drop(guard);
        let seq = blocks
            .commit_with_proof(mutation, &sealed, V3Proof::MetadataOnly)
            .await?
            .map_err(|e| blocks.host.rejected(e))?;
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        blocks.admit(source, true).await?;
        blocks.admit(path, true).await?;
        if blocks.owned(entry, &[source, path]).await?.as_ref() != Some(&journal) {
            return Err(H::invalid("Metadata journal changed"));
        }
        self.finish_metadata(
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
        )
        .await?;
        Ok(seq)
    }

    // Both a receipt and an authenticated echo establish the new base.
    // Preserve a save made while the request was in flight in the same write.
    pub(super) async fn finish_metadata(
        &self,
        journal: StateRow,
        row: RemoteRow,
        entry: Id,
    ) -> Result<(), H::Error> {
        let blocks = &self.blocks;
        let path = row
            .path
            .as_deref()
            .ok_or_else(|| H::invalid("Missing metadata path"))?;
        if !blocks.host.writer().exists(path).await? {
            return blocks.persist(Some(journal), installed(row)).await;
        }
        let (hash, length) = match blocks.host.local_digest(path).await {
            Ok(file) => file,
            Err(error) => {
                // A racing save or a file beyond the host read limit must
                // not strand the receipt. Leave the bytes for the next scan.
                blocks.persist(Some(journal), installed(row)).await?;
                return Err(error);
            }
        };
        if row.hash.as_ref() == Some(&hash) {
            return blocks.persist(Some(journal), installed(row)).await;
        }
        let file = FileDigest {
            length,
            sha256: crate::mutation::parse_digest(&hash).map_err(H::invalid)?,
        };
        let writes = if row.deleted {
            let create = self.new_draft(blocks.host.uuid()?, path, file).await?;
            vec![
                PushWrite::observed(Some(journal), installed(row), false),
                create,
            ]
        } else {
            let mut next = installed(row.clone());
            self.draft_edit(&mut next, entry, path, file).await?;
            vec![PushWrite::observed(Some(journal), next, false).queue_block()]
        };
        self.check()?;
        if !store::run(blocks.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?
        {
            return Err(H::invalid("Metadata journal changed"));
        }
        Ok(())
    }
}
