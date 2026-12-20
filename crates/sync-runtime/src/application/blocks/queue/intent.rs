//! Resolve a stored local intent before admitting a transfer. The current
//! file, edit base and operation must still match when the journal changes.
use super::*;
use crate::store::PendingRow;

pub(super) enum Publication {
    Recovered,
    Stale,
    Deferred,
    Sent(u64, Operation),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn publish(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        head: Option<Listed>,
        interactive: bool,
    ) -> Result<Publication, H::Error> {
        let converted;
        let (state, pending) = if pending.v3.is_some() {
            (state, pending)
        } else {
            // A preflight listing can discover a competing revision before
            // the incremental pull. Resolve it through the normal stale path.
            if pending.queued_v2
                && pending.base_revision > 0
                && head
                    .as_ref()
                    .is_some_and(|item| item.revision > pending.base_revision)
            {
                return Ok(Publication::Stale);
            }
            converted = match Box::pin(self.upgrade_for_push(state, head)).await? {
                upgrade::Outcome::Accepted => return Ok(Publication::Recovered),
                upgrade::Outcome::Deferred => return Ok(Publication::Deferred),
                upgrade::Outcome::Converted(draft) => draft,
            };
            (&*converted, converted.dirty.as_ref().unwrap())
        };
        let result = self.publish_v3(state, pending, interactive).await?;
        if result.is_some()
            && let Some(path) = state
                .local
                .as_ref()
                .and_then(|l| l.path.as_deref())
                .or(state.base.path.as_deref())
        {
            self.blocks
                .host
                .file_completed(true, path, pending.op, pending.base_revision + 1);
        }
        Ok(result.map_or(Publication::Deferred, |seq| {
            Publication::Sent(seq, pending.op)
        }))
    }

    async fn publish_v3(
        &self,
        state: &StateRow,
        pending: &PendingRow,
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
        let info = pending.v3.as_ref().ok_or_else(invalid)?;
        if receipt::metadata_only(state, info) {
            return self.metadata_only(state, pending, entry, info).await;
        }
        let path = local
            .path
            .as_deref()
            .filter(|_| !local.deleted)
            .ok_or_else(invalid)?;
        blocks.admit(path, true).await?;
        if pending.queued_block {
            let revision = Revision {
                entry_id: entry,
                op: pending.op,
                revision: pending.base_revision.checked_add(1).ok_or_else(invalid)?,
                content_ref: info.content_ref,
            };
            let envelope = sync_content::v3::EncryptedRevision::parse(&pending.encrypted_metadata)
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
        let length = info.length.ok_or_else(invalid)?;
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
}
