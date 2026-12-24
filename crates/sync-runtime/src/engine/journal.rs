use super::mutation;
use crate::realtime::V3Proof;
use sync_content::{
    Operation,
    v3::{Id, SealedRevision},
};
use sync_core::{
    Mutation,
    publication::{Phase, Proof, Work},
};
use sync_vault_store::{PendingRow, RemoteRow, RevisionInfo, StateRow, UploadPhase};

/// An operation handle is meaningful only with the original StateRow.
/// Keep V2 requests in their own receipt domain, even after negotiating V3.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Publication {
    Legacy,
    Block { operation: Mutation, phase: Phase },
}

pub(crate) fn publication(
    state: &StateRow,
    vault: Id,
) -> Result<Option<Publication>, &'static str> {
    let Some(p) = &state.dirty else {
        return Ok(None);
    };
    if !state.matches_upload(vault) || p.entry_id != state.entry_id {
        return Err("Upload attempt changed");
    }
    if p.v3.is_none() {
        return Ok(Some(Publication::Legacy));
    }
    let phase = match p.upload_phase() {
        Some(UploadPhase::Planning) => Phase::Queued,
        Some(UploadPhase::Sending) => Phase::Sending,
        Some(UploadPhase::Committing) => Phase::Submitted,
        None if p.queued_block() => Phase::Queued,
        None => Phase::Submitted,
    };
    Ok(Some(Publication::Block {
        operation: mutation(p.mutation_id.parse()?),
        phase,
    }))
}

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
    let Some(Publication::Block { operation, phase }) = publication(state, vault)? else {
        return Err(invalid);
    };
    let pending = state.dirty.as_ref().ok_or(invalid)?;
    let local = state.local.as_ref().ok_or(invalid)?;
    let info = pending.v3.as_deref().ok_or(invalid)?;
    if pending.blocked.is_some()
        || pending.displacing()
        || !pending.matches_source(local, &state.base)
        || state.entry_id != local.entry_id
        || state.entry_id != state.base.entry_id
    {
        return Err(invalid);
    }
    let proof = if metadata_only(state, info) {
        Proof::Metadata
    } else {
        Proof::Transfer
    };
    phase.plan(operation, proof).map_err(|_| invalid)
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
