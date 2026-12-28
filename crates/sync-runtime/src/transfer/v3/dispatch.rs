//! Decisions about a local edit after an authenticated head arrives.
//! Receipt replay, durable markers and conditional writes stay in the caller.
use sync_content::{ContentRef, v3::Id};
use sync_vault_store::{PendingRow, RemoteRow, StateRow};

use crate::execution::observation::{self, direct_successor};
pub(super) use crate::execution::observation::{matches_echo, metadata_only, possible_echo};
use sync_core::planner::recovery::dispatch::{self, Successor};
pub(super) use sync_core::publication::BeforeRefresh;

pub(super) type Decision = dispatch::Decision<Id>;

pub(super) fn decide(
    state: &StateRow,
    vault: Id,
    row: &RemoteRow,
    envelope: &str,
    marked: impl FnOnce(Id) -> bool,
) -> Result<Decision, &'static str> {
    let request = match observation::pending(state, vault) {
        Ok(Some(request)) => request,
        Ok(None) => return Ok(Decision::Continue),
        Err(_) => return Ok(Decision::Defer),
    };
    if row.revision <= state.base.revision {
        return Ok(Decision::Continue);
    }
    let pending = state.dirty.as_ref().unwrap();
    let head = Successor {
        entry: row.entry_id.parse()?,
        path: state
            .local
            .as_ref()
            .and_then(|l| l.path.as_deref())
            .or(state.base.path.as_deref()),
        direct: direct_successor(pending, row.revision),
        same_envelope: envelope == pending.encrypted_metadata,
    };
    request.refresh(head, marked, || {
        state
            .remote
            .as_ref()
            .is_none_or(|r| state.base.matches_live_source(r))
            && state.editable_after_reopen(crate::VAULT_KEY_VERSION)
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
