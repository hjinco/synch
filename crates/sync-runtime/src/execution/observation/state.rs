//! Borrow one exact indexed record for planning. Projection never rewrites
//! the row, strips private markers, or turns an unknown into a deletion.
//! Verify per-request proofs independently of digest-based comparison.
use super::{file, metadata_only, mutation, parse_digest, path_id};
use sync_content::{ContentRef, v3::Id};
use sync_core::{
    Digest,
    incoming::admission,
    planner::state::{Image, Pending, Publication, Revision, View},
    publication::{Phase, Proof},
};
use sync_vault_store::{PendingRow, RemoteRow, RevisionInfo, StateRow, UploadPhase};

pub(crate) fn record(row: &sync_vault_store::Record) -> admission::Record {
    admission::Record {
        base: row.base_revision,
        remote: row.remote_revision,
        local_known: row.local_known,
        remote_known: row.remote_known,
        restore_intent: row.restore_intent().is_some(),
        pending: if row.has_pending() {
            admission::Pending::Complete
        } else if row.is_dirty() || row.pending_mutation_id.is_some() || row.pending_op.is_some() {
            admission::Pending::Partial
        } else {
            admission::Pending::Clean
        },
    }
}

fn image(
    deleted: bool,
    path: Option<&str>,
    hash: Option<&str>,
    info: Option<&RevisionInfo>,
) -> Result<Image, &'static str> {
    if deleted {
        return Ok(Image::Deleted);
    }
    Ok(match (path, hash) {
        (Some(path), Some(hash)) => Image::File(file(path, hash)?),
        (Some(path), None)
            if matches!(
                info.and_then(|v| v.content_ref),
                Some(ContentRef::WholeV2(_))
            ) =>
        {
            Image::Whole(path_id(path))
        }
        _ => Image::Unverified {
            path: path.map(path_id),
            digest: hash.map(parse_digest).transpose()?.map(Digest),
        },
    })
}

pub(crate) fn local_image(row: &sync_vault_store::Row) -> Result<Image, &'static str> {
    image(
        row.deleted,
        row.live_path(),
        row.hash.as_deref(),
        row.v3.as_deref(),
    )
}

// A freshly authenticated listing may supersede the stored remote head.
// Never substitute that listing for the actual preimage of a conditional write.
pub(crate) fn view(state: &StateRow, remote: Option<&RemoteRow>) -> Result<View, &'static str> {
    let base = &state.base;
    if state.entry_id != base.entry_id
        || state
            .local
            .as_ref()
            .is_some_and(|l| l.entry_id != state.entry_id)
        || remote.is_some_and(|r| r.entry_id != state.entry_id)
    {
        return Err("Mismatched entry observation");
    }
    let same_root = base.v3.is_some() && remote.is_some_and(|row| base.v3 == row.v3);
    let base = if base.revision == 0 {
        None
    } else {
        Some(Revision {
            revision: base.revision,
            image: image(
                base.deleted,
                base.path.as_deref(),
                base.hash.as_deref(),
                base.v3.as_deref(),
            )?,
        })
    };
    let local = state.local.as_ref().map(local_image).transpose()?;
    let remote = match remote {
        None => None,
        Some(row) => Some(Revision {
            revision: row.revision,
            image: image(
                row.deleted,
                row.path.as_deref(),
                row.hash.as_deref(),
                row.v3.as_deref(),
            )?,
        }),
    };
    Ok(View {
        base,
        local,
        remote,
        same_root,
    })
}

fn publication<'a>(
    state: &StateRow,
    p: &'a PendingRow,
    vault: Id,
) -> Result<Publication<'a>, &'static str> {
    if !state.matches_upload(vault) || p.entry_id != state.entry_id {
        return Err("Upload attempt changed");
    }
    if p.v3.is_none() {
        return Ok(Publication::Legacy {
            operation: &p.mutation_id,
            queued: p.queued_v2(),
            deleted_after: p.deleted_after_v2(),
        });
    }
    let phase = match p.upload_phase() {
        Some(UploadPhase::Planning) => Phase::Queued,
        Some(UploadPhase::Sending) => Phase::Sending,
        Some(UploadPhase::Committing) => Phase::Submitted,
        None if p.queued_block() => Phase::Queued,
        // Pre-phase dispatches can already have reached the server.
        None => Phase::Submitted,
    };
    Ok(Publication::Block {
        operation: mutation(p.mutation_id.parse()?),
        phase,
    })
}

pub(crate) fn pending(state: &StateRow, vault: Id) -> Result<Option<Pending<'_>>, &'static str> {
    let Some(p) = &state.dirty else {
        return Ok(None);
    };
    let publication = publication(state, p, vault)?;
    let matches_source = state.entry_id == state.base.entry_id
        && state
            .local
            .as_ref()
            .is_some_and(|l| state.entry_id == l.entry_id && p.matches_source(l, &state.base));
    let proof = if p.v3.as_deref().is_some_and(|v| metadata_only(state, v)) {
        Proof::Metadata
    } else {
        Proof::Transfer
    };
    Ok(Some(Pending {
        publication,
        blocked: p.blocked.is_some(),
        displaced: p.displacing(),
        matches_source,
        proof,
    }))
}
