//! Decisions about a local edit after an authenticated head arrives.
//! Receipt replay, durable markers and conditional writes stay in the caller.
use sync_content::{ContentRef, v3::Id};
use sync_vault_store::{PendingRow, RemoteRow, StateRow};

use crate::engine::{self, Publication, direct_successor};
pub(super) use crate::engine::{matches_echo, metadata_only, possible_echo};
pub(super) use sync_core::publication::BeforeRefresh;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Decision {
    /// Let the normal change planner handle the head, including exact echoes.
    Continue,
    Defer,
    Upgrade {
        entry: Id,
    },
    Refresh {
        entry: Id,
        path: String,
        before: BeforeRefresh,
    },
}

pub(super) fn decide(
    state: &StateRow,
    vault: Id,
    row: &RemoteRow,
    envelope: &str,
    marked: impl FnOnce(Id) -> bool,
) -> Result<Decision, &'static str> {
    let Some(pending) = &state.dirty else {
        return Ok(Decision::Continue);
    };
    let Ok(Some(publication)) = engine::publication(state, vault) else {
        return Ok(Decision::Defer);
    };
    if row.revision <= state.base.revision {
        return Ok(Decision::Continue);
    }
    let entry = row.entry_id.parse()?;
    let Publication::Block { phase, .. } = publication else {
        return Ok(Decision::Upgrade { entry });
    };
    if pending.blocked.is_some()
        || pending.queued_block() && !marked(entry)
        || state
            .remote
            .as_ref()
            .is_some_and(|r| !state.base.matches_live_source(r))
    {
        return Ok(Decision::Continue);
    }

    // Probe the post-reopen snapshot without disturbing the original evidence
    // needed for receipt replay and the conditional write.
    let mut draft = state.clone();
    draft.dirty.as_mut().unwrap().reopen();
    if !draft.editable_v3(crate::VAULT_KEY_VERSION) {
        return Ok(Decision::Continue);
    }
    let path = state
        .local
        .as_ref()
        .and_then(|l| l.path.as_ref())
        .or(state.base.path.as_ref())
        .ok_or("Missing pending path")?;
    let Some(before) = phase.before_refresh(
        direct_successor(pending, row.revision),
        envelope == pending.encrypted_metadata,
    ) else {
        return Ok(Decision::Continue);
    };
    Ok(Decision::Refresh {
        entry,
        path: path.clone(),
        before,
    })
}

/// A different root at the very next revision proves a dispatched write lost
/// the race. A later revision cannot.
pub(super) fn can_merge(pending: &PendingRow, revision: u64, root: ContentRef<Id>) -> bool {
    sync_core::incoming::admission::can_merge(
        pending.queued_block(),
        direct_successor(pending, revision),
        pending.v3.as_ref().and_then(|v| v.content_ref) == Some(root),
    )
}
