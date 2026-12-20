use super::receipt::Receipt;
use super::*;
use crate::{application::pull::PullStore, pull::Marker};

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    async fn protect_dispatch(
        &self,
        replay: &mut selection::Replay,
        entry: Id,
        path: &str,
        revision: u64,
    ) -> Result<(), H::Error> {
        self.check()?;
        if !replay.protected(entry, path, revision) {
            let marker = Marker {
                entry_id: entry.to_string(),
                path: path.to_owned(),
                revision,
            };
            self.store
                .save_selection(std::slice::from_ref(&marker))
                .await?;
            replay.protect(entry, marker);
        }
        self.selection.remember(true);
        Ok(())
    }

    // The incoming revision has already been authenticated. Resolve an
    // outstanding dispatch before choosing which bytes to merge or preserve.
    pub(super) async fn reconcile_dispatch(
        &self,
        record: &store::Record,
        row: &RemoteRow,
        envelope: &str,
        replay: &mut selection::Replay,
    ) -> Result<bool, H::Error> {
        let mut state = record.state();
        let Some(p) = &state.dirty else {
            return Ok(true);
        };
        if !state.matches_upload(self.blocks.vault) {
            return Ok(false);
        }
        if row.revision <= state.base.revision {
            return Ok(true);
        }
        let entry = row.entry_id.parse().map_err(H::invalid)?;
        if p.v3.is_none() {
            // A targeted pull can run behind the cursor. Persist the head
            // before acknowledging a retained reply or converting the draft:
            // either write can survive a crash before the head is installed.
            let path = row
                .path
                .as_deref()
                .ok_or_else(|| H::invalid("Missing pending path"))?;
            self.protect_dispatch(replay, entry, path, row.revision)
                .await?;
            return Ok(matches!(
                self.legacy_outcome(&state, Some((row, envelope))).await?,
                upgrade::Outcome::Accepted | upgrade::Outcome::Converted(_)
            ));
        }
        if p.blocked.is_some()
            || p.queued_block() && !replay.marked(entry)
            || state
                .remote
                .as_ref()
                .is_some_and(|r| !state.base.matches_live_source(r))
        {
            return Ok(true);
        }
        let mut draft = state.clone();
        draft.dirty.as_mut().unwrap().reopen();
        if !draft.editable_v3(crate::VAULT_KEY_VERSION) {
            return Ok(true);
        }
        let path = state
            .local
            .as_ref()
            .and_then(|l| l.path.clone())
            .or_else(|| state.base.path.clone())
            .ok_or_else(|| H::invalid("Missing pending path"))?;
        let mut resources = Resources {
            entries: vec![state.entry_id.clone()],
            paths: vec![path.clone()],
        };
        if let Some(base) = state.base.path.as_ref().filter(|base| **base != path) {
            resources.paths.push(base.clone());
        }
        if !p.queued_block() {
            let direct = row.revision == p.base_revision + 1;
            if direct && envelope == p.encrypted_metadata {
                // The existing echo path compares the complete authenticated
                // revision and queues any save made after dispatch.
                return Ok(true);
            }
            // Remember the authenticated head before retrying the receipt or
            // releasing the old journal. Successful application clears it.
            self.protect_dispatch(replay, entry, &path, row.revision)
                .await?;
            if !direct && !state.sending() {
                // A newer head can hide our accepted revision. A replay is
                // safe only with the original request inside the receipt window.
                match self
                    .blocks
                    .recover_receipt(&state, &path, &resources)
                    .await?
                {
                    Receipt::Accepted => return Ok(true),
                    Receipt::Deferred => return Ok(false),
                    Receipt::Rejected => {}
                }
            }
            // Either a different immediate successor or a checked stale
            // response proves that this dispatch lost the race.
            self.check()?;
            self.blocks.reopen_dispatch(&state).await?;
            state = draft;
        }
        self.blocks.admit(&path, false).await?;
        self.blocks.refresh_edit(state, &path, resources).await?;
        Ok(true)
    }
}
