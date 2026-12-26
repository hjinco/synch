use super::{mutation, state};
use sync_content::{
    Operation,
    v3::{Id, SealedRevision},
};
use sync_core::publication::{Proof, Work};
use sync_protocol::realtime::V3Proof;
use sync_vault_store::{PendingRow, RemoteRow, RevisionInfo, StateRow};

pub(crate) fn direct_successor(pending: &PendingRow, revision: u64) -> bool {
    pending.base_revision.checked_add(1) == Some(revision)
}

/// Planning can select the install path before comparing encrypted metadata.
/// This alone cannot acknowledge a dispatch.
pub(crate) fn possible_echo(pending: &PendingRow, row: &RemoteRow) -> bool {
    !pending.queued_block()
        && pending.entry_id == row.entry_id
        && direct_successor(pending, row.revision)
        && (pending.op == Operation::Delete) == row.deleted
        && pending.v3 == row.v3
        && pending.hash == row.hash
}

pub(crate) fn matches_echo(pending: &PendingRow, row: &RemoteRow, envelope: &str) -> bool {
    possible_echo(pending, row) && pending.encrypted_metadata == envelope
}

// A transfer can reuse the base root without renaming. It still
// requires a transfer proof.
pub(crate) fn metadata_only(state: &StateRow, info: &RevisionInfo) -> bool {
    // An upload journal already binds a transfer. Reconstruct its proof
    // even if the planner reused the previous root during a move.
    state
        .dirty
        .as_ref()
        .is_none_or(|p| p.upload_attempt().is_none())
        && state.local.as_ref().is_some_and(|local| {
            local.deleted
                || local.path != state.base.path
                    && state
                        .base
                        .v3
                        .as_ref()
                        .is_some_and(|base| base.content_ref == info.content_ref)
        })
}

/// Project the current CAS preimage. A legacy edit must be resolved
/// against the legacy protocol or explicitly converted before this point.
pub(crate) fn outgoing(state: &StateRow, vault: Id) -> Result<Work, &'static str> {
    let invalid = "Unresolved v3 queued edit";
    state::pending(state, vault)?
        .ok_or(invalid)?
        .outgoing()
        .map_err(|_| invalid)
}

/// The same check guards grouped sends, one-off sends and receipt replay.
/// Only the crypto adapter can supply a sealed revision.
pub(crate) fn commit_proof(
    journal: &StateRow,
    vault: Id,
    operation: Id,
    sealed: &SealedRevision,
) -> Result<V3Proof, &'static str> {
    let invalid = "Invalid commit journal";
    let revision = sealed.revision();
    let pending = journal.dirty.as_ref().ok_or(invalid)?;
    if journal.entry_id.parse::<Id>()? != revision.entry_id
        || journal.base.revision.checked_add(1) != Some(revision.revision)
        || pending.op != revision.op
        || pending.v3.as_deref().and_then(|v| v.content_ref) != revision.content_ref
        || pending.encrypted_metadata != sealed.wire()
    {
        return Err(invalid);
    }
    Ok(
        match outgoing(journal, vault)?
            .authorize(mutation(operation))
            .map_err(|_| invalid)?
        {
            Proof::Metadata => V3Proof::MetadataOnly,
            Proof::Transfer => V3Proof::Transfer(operation),
        },
    )
}
