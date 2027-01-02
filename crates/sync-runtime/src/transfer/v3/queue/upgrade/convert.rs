//! Replace a verified v2 intent with the same editable draft that an offline
//! v3 save would create. The base and the draft change in one transaction.
use super::*;
use crate::execution::mutation::{Edit, EditIntent};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn convert(
        &self,
        state: &StateRow,
        head: Option<&RemoteRow>,
        path: &str,
        file: Option<(&str, u64)>,
    ) -> Result<Outcome, H::Error> {
        let mut next = match head {
            Some(row) => installed(row.clone()),
            None => store::Record::empty(state.entry_id.clone()).state().into(),
        };
        let base = next.remote.clone().map(Row::from);
        let edit = match file {
            Some((hash, length)) => Edit::Upsert {
                local_path: path,
                hash,
                previous: base.as_ref(),
                stat: Some(sync_vault_store::Stat {
                    size: length as f64,
                    mtime: 0.,
                }),
            },
            None => Edit::Delete,
        };
        let mut draft = EditIntent {
            entry_id: &state.entry_id,
            remote_path: path,
            base: base.as_ref(),
            edit,
        }
        .prepare(&self.draft_writer(), None)
        .await?;
        // The digest establishes the length, not a reusable mtime.
        draft.local.local_mtime = None;
        next.local = Some(draft.local);
        next.dirty = Some(draft.dirty.into());
        self.admit(path, Direction::Upload).await?;
        if let Some(name) = state.base.path.as_deref().filter(|name| *name != path) {
            self.admit(name, Direction::Upload).await?;
        }
        if self.coordinator.recovery_pending(&state.entry_id) {
            return Ok(Outcome::Deferred);
        }
        let proposal = PushWrite::queued_edit(state.clone(), next);
        if !proposal.1.editable_v3(crate::VAULT_KEY_VERSION) {
            return Err(H::invalid("Invalid converted v3 edit"));
        }
        let queued = self.advance(proposal).await?;
        Ok(Outcome::Converted(Box::new(queued)))
    }
}
