//! Resolve a stored local intent before admitting a transfer. The current
//! file, edit base and operation must still match when the journal changes.
use super::*;
use crate::execution::observation;
use sync_core::planner::{
    Planner,
    execution::{Command, Input},
    push,
};
use sync_trace::evidence::push::{Image, Push};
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
        mut command: Command,
        delivery: sync_core::Token,
    ) -> Result<Publication, H::Error> {
        // Recovery can also be deferred between admission and the worker's
        // first poll. Never upgrade a legacy request under that fence.
        if self.blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Publication::Deferred);
        }
        // A push may run before pull. Only retry a submitted upload when
        // the server is still at its original base (absent for a create).
        if pending.upload_commit() {
            let same = head.as_ref().map_or(0, |h| h.revision) == pending.base_revision;
            self.blocks.observe_edit(state, || Push::Base { same });
            if !same {
                return Ok(Publication::Stale);
            }
        }
        let converted;
        let (state, pending) = if command != Command::Upgrade {
            (state, pending)
        } else {
            converted = match Box::pin(self.upgrade_for_push(state, head)).await? {
                upgrade::Outcome::Accepted => return Ok(Publication::Recovered),
                upgrade::Outcome::Stale => return Ok(Publication::Stale),
                upgrade::Outcome::Deferred => return Ok(Publication::Deferred),
                upgrade::Outcome::Converted(draft) => draft,
            };
            let journal = observation::pending(&converted)
                .map_err(H::invalid)?
                .ok_or_else(|| H::invalid("Missing converted journal"))?;
            command = Planner::command(Input::from(journal))
                .map_err(|_| H::invalid("Invalid converted journal"))?;
            (&*converted, converted.dirty.as_ref().unwrap())
        };
        let work = match command {
            Command::Publish(work) => work,
            Command::Defer => return Ok(Publication::Deferred),
            _ => return Err(H::invalid("Invalid publication command")),
        };
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let local = state.local.as_ref().ok_or_else(invalid)?;
        let entry = pending.entry_id.parse().map_err(H::invalid)?;
        if observation::entry_id(entry) != delivery.entry {
            return Err(invalid());
        }
        let image = observation::local_image(local).map_err(H::invalid)?;
        let push = Planner::push(delivery, image, work);
        let plan = push.plan().map_err(|_| invalid())?;
        self.blocks.observe_edit(state, || Push::Plan {
            worker: evidence::worker(work),
            image: match push.draft.local {
                sync_core::Local::Verified(None) => Image::Deleted,
                sync_core::Local::Verified(Some(_)) => Image::Verified,
                sync_core::Local::Unverified => Image::Unverified,
            },
            result: evidence::plan(plan),
        });
        #[cfg(feature = "test-support")]
        self.blocks
            .host
            .planned_file(delivery.entry, crate::driver::trace::Project::project(plan));
        if plan != push::Command::AwaitHash && self.blocks.waits_for_destination(state).await? {
            return Ok(Publication::Waiting(Box::new(state.clone())));
        }
        if self.blocks.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Publication::Deferred);
        }
        let result = match plan {
            push::Command::AwaitHash => return Ok(Publication::Deferred),
            push::Command::Metadata(command) => {
                let info = pending.v3.as_ref().ok_or_else(invalid)?;
                self.metadata_only(state, pending, entry, info, command)
                    .await?
            }
            push::Command::ReplayUpload(id) => {
                let path = local.live_path().ok_or_else(invalid)?;
                let mutation = Id::from_bytes(id.0.to_be_bytes()).map_err(H::invalid)?;
                Box::pin(self.blocks.retry_upload_commit(state, path, mutation)).await?
            }
            push::Command::Body => {
                self.execute_body(state, pending, entry, interactive)
                    .await?
            }
        };
        if result.is_some()
            && let Some(path) = state
                .local
                .as_ref()
                .and_then(|l| l.path.as_deref())
                .or(state.base.path.as_deref())
        {
            self.blocks.host.file_completed(
                Direction::Upload,
                path,
                pending.op,
                pending.base_revision + 1,
            );
        }
        Ok(result.map_or(Publication::Deferred, |seq| {
            Publication::Sent(seq, pending.op)
        }))
    }

    async fn execute_body(
        &self,
        state: &StateRow,
        pending: &PendingRow,
        entry: Id,
        interactive: bool,
    ) -> Result<Option<u64>, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let blocks = &self.blocks;
        let local = state.local.as_ref().ok_or_else(invalid)?;
        let path = local
            .path
            .as_deref()
            .filter(|_| !local.deleted)
            .ok_or_else(invalid)?;
        blocks.admit(path, Direction::Upload).await?;
        let expected = self.verify_draft(entry, path, pending).await?;
        // Legacy dispatches without a saved transfer proof cannot be replayed.
        if !pending.queued_block() {
            blocks.reopen_dispatch(state).await?;
            return Ok(None);
        }
        self.check()?;
        // A pending metadata commit must not retain the much larger body
        // upload state machine while awaiting its receipt.
        Box::pin(blocks.push_checked(entry, path, expected, state, interactive)).await
    }

    pub(super) async fn pending_digest(
        &self,
        entry: Id,
        path: &str,
        pending: &PendingRow,
    ) -> Result<FileDigest, H::Error> {
        if pending.queued_block() {
            self.verify_draft(entry, path, pending).await
        } else {
            Self::recorded_digest(pending)
        }
    }

    // Reopening a dispatch requires the same authenticated source as a
    // fresh draft, even though the original journal is still submitted.
    pub(super) async fn verify_draft(
        &self,
        entry: Id,
        path: &str,
        pending: &PendingRow,
    ) -> Result<FileDigest, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let blocks = &self.blocks;
        let info = pending.v3.as_ref().ok_or_else(invalid)?;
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
        Self::recorded_digest(pending)
    }

    fn recorded_digest(pending: &PendingRow) -> Result<FileDigest, H::Error> {
        let invalid = || H::invalid("Unresolved v3 queued edit");
        let info = pending.v3.as_ref().ok_or_else(invalid)?;
        let length = info.length.ok_or_else(invalid)?;
        Ok(FileDigest {
            length,
            sha256: crate::execution::mutation::parse_digest(
                pending.hash.as_deref().ok_or_else(invalid)?,
            )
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
            return Err(H::invalidated(TransferChange::ReplacementPull));
        }
        let pending = draft
            .dirty
            .as_ref()
            .ok_or_else(|| H::invalid("Missing queued create"))?;
        let id = pending.entry_id.parse().map_err(H::invalid)?;
        blocks.admit(path, Direction::Upload).await?;
        let expected = self.pending_digest(id, path, pending).await?;
        self.check()?;
        blocks
            .replace_queued_delete(draft, deletion, path, expected)
            .await
            .map(Some)
    }
}
