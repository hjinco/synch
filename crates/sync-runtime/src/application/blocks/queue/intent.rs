//! Resolve a stored local intent before admitting a transfer. The current
//! file, edit base and operation must still match when the journal changes.
use super::*;
use crate::store::PendingRow;
use std::collections::HashMap;

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    // One current snapshot per page. Never send a legacy mutation to probe
    // its outcome. The server still checks the original base at publication.
    pub(super) async fn legacy_bases(
        &self,
        edits: &[StateRow],
        cursor: u64,
    ) -> Result<HashMap<String, Remote>, H::Error> {
        let mut ids = vec![];
        for state in edits {
            if state
                .dirty
                .as_ref()
                .is_some_and(|p| p.v3.is_none() && p.op == Operation::Upsert)
            {
                let key: Id = state.entry_id.parse().map_err(H::invalid)?;
                ids.push(key.to_string());
            }
        }
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let request = Request {
            since_cursor: 0,
            target_cursor: None,
            after: None,
            limit: PAGE,
            entry_ids: Some(ids),
        };
        let page = self.list(&request, cursor).await?;
        if page.has_more {
            return Err(H::invalid("Incomplete legacy base snapshot"));
        }
        page.entries
            .into_iter()
            .map(|item| {
                // A tombstone must never be mistaken for an unused entry ID.
                let remote = item
                    .live()
                    .ok_or_else(|| H::invalid("Deleted legacy base"))?;
                Ok((remote.entry_id.to_string(), remote))
            })
            .collect()
    }

    pub(super) async fn publish(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        remote: Option<&Remote>,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let blocks = &self.blocks;
        let local = state.local.as_ref().ok_or_else(invalid)?;
        let entry = pending.entry_id.parse().map_err(H::invalid)?;
        if local.deleted != (pending.op == Operation::Delete)
            || local.hash != pending.hash
            || local.v3 != pending.v3
            || local.blob_id != pending.blob_id
            || state.base.revision != pending.base_revision
            || state.base.hash != pending.base_hash
            || state.base.blob_id != pending.base_blob_id
            || state.base.v3 != pending.base_v3
        {
            return Err(invalid());
        }
        // A bodyless reuseRoot upload can also reference the base block.
        // Only an actual path change is a metadata-only upsert.
        if let Some(info) = &pending.v3
            && (local.deleted
                || local.path != state.base.path
                    && pending
                        .base_v3
                        .as_ref()
                        .is_some_and(|b| info.content_ref == b.content_ref))
        {
            return self.metadata_only(state, pending, entry, info).await;
        }
        let path = local
            .path
            .as_deref()
            .filter(|_| !local.deleted)
            .ok_or_else(invalid)?;
        blocks.admit(path, true).await?;
        let length = if let Some(info) = &pending.v3 {
            if pending.queued_block {
                let revision = Revision {
                    entry_id: entry,
                    op: pending.op,
                    revision: pending.base_revision.checked_add(1).ok_or_else(invalid)?,
                    content_ref: info.content_ref,
                };
                let envelope =
                    sync_content::v3::EncryptedRevision::parse(&pending.encrypted_metadata)
                        .map_err(H::invalid)?;
                let draft = blocks
                    .crypto(
                        blocks
                            .host
                            .cipher()
                            .v3(blocks.vault, blocks.version)
                            .open_revision(revision, &envelope),
                    )
                    .await?;
                if draft.path != path
                    || draft.length != info.length
                    || info.metadata_key_version != blocks.version
                    || info.content_key_version != Some(blocks.version)
                    || draft.content_key_version != info.content_key_version
                    || draft.sha256.as_ref().map(digest) != pending.hash
                {
                    return Err(invalid());
                }
            }
            info.length.ok_or_else(invalid)?
        } else {
            // Offline scans can predate negotiation. A v2 intent may already
            // have reached the server, so verify the original base first.
            self.check_legacy_base(state, pending, path, remote).await?;
            local
                .local_size
                .filter(|n| crate::is_safe_size(*n))
                .ok_or_else(invalid)? as u64
        };
        let expected = FileDigest {
            length,
            sha256: crate::mutation::parse_digest(pending.hash.as_deref().ok_or_else(invalid)?)
                .map_err(H::invalid)?,
        };
        self.check()?;
        blocks
            .push_checked(
                entry,
                path,
                pending.base_revision,
                expected,
                Some(state),
                interactive,
            )
            .await
    }

    async fn check_legacy_base(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        path: &str,
        remote: Option<&Remote>,
    ) -> Result<(), H::Error> {
        let invalid = || H::invalid("Reconcile pending legacy upload");
        let legacy = crate::mutation::Pending::from(pending.clone());
        let cipher = self.blocks.host.cipher();
        let meta = self
            .blocks
            .crypto(cipher.decrypt_metadata(
                &legacy.encrypted_metadata,
                &legacy.context().ok_or_else(invalid)?,
            ))
            .await?;
        if meta.path != path
            || meta.hash != pending.hash
            || pending.base_v3.is_some()
            || pending.blob_id.is_none()
        {
            return Err(invalid());
        }
        if pending.base_revision == 0 {
            return if remote.is_none() && state.remote.is_none() {
                Ok(())
            } else {
                Err(invalid())
            };
        }
        let remote = remote.ok_or_else(invalid)?;
        let ContentRef::WholeV2(root) = remote.content_ref else {
            return Err(invalid());
        };
        let blob = root.to_string();
        if state.remote.as_ref().is_none_or(|r| {
            r.revision != state.base.revision
                || r.deleted
                || r.v3.is_some()
                || r.path != state.base.path
                || r.hash != state.base.hash
                || r.blob_id != state.base.blob_id
        }) || remote.deleted
            || remote.revision != pending.base_revision
            || state.base.path.as_deref() != Some(path)
            || state.base.deleted
            || state.base.blob_id.as_ref() != Some(&blob)
        {
            return Err(invalid());
        }
        let context = crate::mutation::Context {
            entry_id: &pending.entry_id,
            op: Operation::Upsert,
            revision: remote.revision,
            blob_id: Some(&blob),
        };
        let base = self
            .blocks
            .crypto(cipher.decrypt_metadata(&remote.encrypted_metadata, &context))
            .await?;
        if base.path != path || base.hash != state.base.hash {
            return Err(invalid());
        }
        Ok(())
    }
}
