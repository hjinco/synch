//! Resolve a stored local intent before admitting a transfer. The current
//! file, edit base and operation must still match when the journal changes.
use super::*;
use crate::engine;
use sync_core::publication::{Proof, Work};
use sync_vault_store::PendingRow;

pub(super) enum Publication {
    Recovered,
    Stale,
    Deferred,
    Waiting(Box<StateRow>),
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
            converted = match Box::pin(self.upgrade_for_push(state, head)).await? {
                upgrade::Outcome::Accepted => return Ok(Publication::Recovered),
                upgrade::Outcome::Stale => return Ok(Publication::Stale),
                upgrade::Outcome::Deferred => return Ok(Publication::Deferred),
                upgrade::Outcome::Converted(draft) => draft,
            };
            (&*converted, converted.dirty.as_ref().unwrap())
        };
        if pending.displacing() {
            return Ok(Publication::Deferred);
        }
        let work = engine::outgoing(state, self.blocks.vault).map_err(H::invalid)?;
        if work.needs_destination() && self.blocks.waits_for_destination(state).await? {
            return Ok(Publication::Waiting(Box::new(state.clone())));
        }
        let result = self
            .execute_publication(state, pending, work, interactive)
            .await?;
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

    async fn execute_publication(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        work: Work,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let blocks = &self.blocks;
        let local = state.local.as_ref().ok_or_else(invalid)?;
        let entry = pending.entry_id.parse().map_err(H::invalid)?;
        match work {
            Work::VerifyMetadata | Work::Resolve(_, Proof::Metadata) => {
                let info = pending.v3.as_ref().ok_or_else(invalid)?;
                return self.metadata_only(state, pending, entry, info).await;
            }
            Work::Seal | Work::Resume(_) | Work::Resolve(_, Proof::Transfer) => {}
        }
        let path = local
            .path
            .as_deref()
            .filter(|_| !local.deleted)
            .ok_or_else(invalid)?;
        blocks.admit(path, true).await?;
        let expected = self.pending_digest(entry, path, pending).await?;
        self.check()?;
        // A pending metadata commit must not retain the much larger body
        // upload state machine while awaiting its receipt.
        Box::pin(blocks.push_checked(
            entry,
            path,
            pending.base_revision,
            expected,
            Some(state),
            interactive,
        ))
        .await
    }

    pub(super) async fn pending_digest(
        &self,
        entry: Id,
        path: &str,
        pending: &PendingRow,
    ) -> Result<FileDigest, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let blocks = &self.blocks;
        let info = pending.v3.as_ref().ok_or_else(invalid)?;
        if pending.queued_block() {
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
        Ok(FileDigest {
            length,
            sha256: crate::mutation::parse_digest(pending.hash.as_deref().ok_or_else(invalid)?)
                .map_err(H::invalid)?,
        })
    }

    // A pull can reserve the path before either local intent reaches push.
    // Reconcile the two unsent rows before resolving a newer remote head.
    pub(super) async fn replacement_before_pull(
        &self,
        state: &StateRow,
    ) -> Result<Option<StateRow>, H::Error> {
        let blocks = &self.blocks;
        let Some(path) = state.base.path.as_deref() else {
            return Ok(None);
        };
        let entry = state.entry_id.parse().map_err(H::invalid)?;
        let owner = blocks.ownership(entry, &[path]).await?;
        let Some((draft, deletion)) = owner.replacement() else {
            return Ok(None);
        };
        if state != deletion {
            return Err(H::invalid("Replacement changed before pull"));
        }
        let pending = draft
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing queued create"))?;
        let id = pending.entry_id.parse().map_err(H::invalid)?;
        blocks.admit(path, true).await?;
        let expected = self.pending_digest(id, path, pending).await?;
        self.check()?;
        blocks
            .replace_queued_delete(draft, deletion, path, expected)
            .await
            .map(Some)
    }
}
