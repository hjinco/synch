//! Decisions about a local edit after an authenticated head arrives.
//! Receipt replay, durable markers and conditional writes stay in the caller.
use sync_content::{ContentRef, Operation, v3::Id};
use sync_vault_store::{PendingRow, RemoteRow, RevisionInfo, StateRow};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum BeforeRefresh {
    /// The edit never left this device.
    Queued,
    /// A competing successor or a pre-commit transfer rules out acceptance.
    Reopen,
    /// A later head could conceal an accepted commit. Only a definitive
    /// rejection of the original request permits reopening the draft.
    RecoverReceipt,
}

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
    if !state.matches_upload(vault) {
        return Ok(Decision::Defer);
    }
    if row.revision <= state.base.revision {
        return Ok(Decision::Continue);
    }
    let entry = row.entry_id.parse()?;
    if pending.v3.is_none() {
        return Ok(Decision::Upgrade { entry });
    }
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
    let before = if pending.queued_block() {
        BeforeRefresh::Queued
    } else if direct_successor(pending, row.revision) {
        if envelope == pending.encrypted_metadata {
            // Do not acknowledge here. The install or move must still verify
            // the complete revision under the entry and path locks.
            return Ok(Decision::Continue);
        }
        BeforeRefresh::Reopen
    } else if state.sending() {
        BeforeRefresh::Reopen
    } else {
        BeforeRefresh::RecoverReceipt
    };
    Ok(Decision::Refresh {
        entry,
        path: path.clone(),
        before,
    })
}

fn direct_successor(pending: &PendingRow, revision: u64) -> bool {
    pending.base_revision.checked_add(1) == Some(revision)
}

/// Planning can select the install path before comparing encrypted metadata.
/// This alone cannot acknowledge a dispatch.
pub(super) fn possible_echo(pending: &PendingRow, row: &RemoteRow) -> bool {
    !pending.queued_block()
        && direct_successor(pending, row.revision)
        && (pending.op == Operation::Delete) == row.deleted
        && pending.v3 == row.v3
        && pending.hash == row.hash
}

pub(super) fn matches_echo(pending: &PendingRow, row: &RemoteRow, envelope: &str) -> bool {
    possible_echo(pending, row) && pending.encrypted_metadata == envelope
}

/// A different root at the very next revision proves a dispatched write lost
/// the race. A later revision cannot.
pub(super) fn can_merge(pending: &PendingRow, revision: u64, root: ContentRef<Id>) -> bool {
    pending.queued_block()
        || direct_successor(pending, revision)
            && pending.v3.as_ref().and_then(|v| v.content_ref) != Some(root)
}

// A bodyless reuseRoot transfer can reference the base block too. Only
// an actual rename or deletion uses a metadata-only proof.
pub(super) fn metadata_only(state: &StateRow, info: &RevisionInfo) -> bool {
    state.local.as_ref().is_some_and(|local| {
        local.deleted
            || local.path != state.base.path
                && state
                    .base
                    .v3
                    .as_ref()
                    .is_some_and(|base| base.content_ref == info.content_ref)
    })
}

pub(super) fn receipt_valid(created_at: f64, now: f64) -> bool {
    (0.0..86_400_000.).contains(&(now - created_at))
}
