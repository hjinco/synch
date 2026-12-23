//! A missed removal can leave an unpublished create at a rename destination.
//! An exact path match on the next scan would give that draft the moved
//! file's contents, then delete the published owner and its history.
use super::*;
use crate::VAULT_KEY_VERSION;
use sync_vault_store::{PushWrite, StateInput, StateRow};

// Confirm the vault binding even during planning, before a block is sent.
async fn editable<E: Events>(io: &E, state: &StateRow) -> Result<bool, E::Error> {
    if !state.editable_v3(VAULT_KEY_VERSION) {
        return Ok(false);
    }
    if state
        .dirty
        .as_ref()
        .is_some_and(|edit| edit.upload_attempt().is_some())
    {
        return Ok(io
            .upload_vault()
            .await?
            .is_some_and(|vault| state.matches_upload(vault)));
    }
    Ok(true)
}

async fn retire<E: Events>(io: &E, draft: &StateRow) -> Result<Option<PushWrite>, E::Error> {
    if !draft.sending() {
        return Ok(editable(io, draft)
            .await?
            .then(|| PushWrite::retire_draft(draft.clone())));
    }
    let Some(vault) = io.upload_vault().await? else {
        return Ok(None);
    };
    if !draft.matches_upload(vault) {
        return Ok(None);
    }
    // Sending has not issued a commit. Check an editable projection,
    // but compare the original attempt when retiring and scheduling DELETE.
    let mut reopened = draft.clone();
    reopened.dirty.as_mut().unwrap().reopen();
    Ok(reopened
        .editable_v3(VAULT_KEY_VERSION)
        .then(|| PushWrite::retire_sending(draft.clone(), vault)))
}

fn occupying(previous: &StateRow, path: &str, owners: &read::PathOwners) -> bool {
    owners.visible.as_ref() == Some(&previous.entry_id)
        && previous.local.as_ref().and_then(Row::live_path) == Some(path)
        && previous.remote_matches_live_v3_base()
        && owners
            .remote
            .as_ref()
            .is_none_or(|r| previous.remote.as_ref() == Some(r))
}

// A different file can arrive after a missed removal. End the earlier
// move before recording the incoming one, even if its bytes match. A
// delayed rename without a matching live source proves no displacement.
pub(super) async fn displace_observation<E: Events>(
    io: &E,
    coordinator: &Coordinator,
    from: &str,
    path: &str,
    hash: &str,
    check: &dyn Fn() -> Result<(), E::Error>,
) -> Result<(), E::Error> {
    if let Some(earlier) = coordinator.observed_at(path)
        && earlier.source != from
        && let Some(incoming) = io.local_at(from).await?
        && incoming.entry_id != earlier.entry
        && incoming.live_hash(from) == Some(hash)
        && !coordinator.moved_from(&incoming.entry_id, from, hash)
    {
        check()?;
        journal::save(io, coordinator, Some(earlier), None, true).await?;
        coordinator.forget_destination(path);
    }
    Ok(())
}

// The incoming file may move several times before any scan. Confirm
// the last occupant independently at each destination.
pub(super) async fn occupant<E: Events>(
    io: &E,
    coordinator: &Coordinator,
    path: &str,
) -> Result<Option<String>, E::Error> {
    let owners = io.query(read::OwnersAt(path)).await?;
    if let Some(id) = &owners.visible
        && !coordinator.recovery_pending(id)
        && let Some(previous) = io.query(read::state(id.clone())).await?
        && occupying(&previous, path, &owners)
    {
        return Ok(Some(id.clone()));
    }
    Ok(None)
}

/// The watcher holds both names. A deleted destination can retain its
/// remote claim until its receipt arrives, without owning the moved file.
pub(super) async fn over_claim<E: Events>(
    io: &E,
    coordinator: &Coordinator,
    source: &Row,
    path: &str,
    event: &Event,
    owners: read::PathOwners,
) -> Result<Recording, E::Error> {
    let Event::Write {
        hash,
        old_path: Some(from),
        ..
    } = event
    else {
        return Ok(Recording::Rescan);
    };
    let Some(before) = source.live_hash(from) else {
        return Ok(Recording::Rescan);
    };
    let id = match (&owners.visible, &owners.remote) {
        // A live occupant or independent draft still requires a content
        // match. If only a remote claim remains, validate its pending
        // deletion below. An edit before rename replay can change the hash.
        (Some(_), _) if before != hash => return Ok(Recording::Rescan),
        (Some(id), None) => id,
        (Some(id), Some(remote)) if id == &remote.entry_id => id,
        (None, Some(remote)) => &remote.entry_id,
        _ => return Ok(Recording::Rescan),
    };
    if id == &source.entry_id
        || io.local_protocol() != Some(SyncProtocol::V3)
        || coordinator.recovery_pending(&source.entry_id)
        || coordinator.recovery_pending(id)
    {
        return Ok(Recording::Rescan);
    }
    let states = io.query(read::States(&[&source.entry_id, id])).await?;
    let [Some(published), Some(previous)] = states.as_slice() else {
        return Ok(Recording::Rescan);
    };
    if published.local.as_ref() != Some(source)
        || !published.remote_matches_live_v3_base()
        || !editable(io, published).await?
    {
        return Ok(Recording::Rescan);
    }
    // A missed removal (or another missed rename) can leave a published
    // occupant here. Let the scan find it at another name or queue its
    // deletion. Never retire an in-flight edit on the watcher's word.
    // A move awaiting its receipt may only retain the remote claim here.
    let pending_move = owners.visible.is_none()
        && before == hash
        && previous.remote == owners.remote
        && previous.dirty.is_some()
        && previous.local.as_ref().is_some_and(|local| {
            matches!((local.live_path(), local.hash.as_deref()), (Some(old), Some(digest))
                if old != path && coordinator.moved_from(id, old, digest))
        });
    if occupying(previous, path, &owners) || pending_move {
        coordinator.rescan_move(&source.entry_id, from, path, hash, Some(id));
        return Ok(Recording::Rescan);
    }
    // A queued rename already vacated this local name. Record the
    // following move while both identities are known. A later save can
    // change the digest before a scan has a chance to infer the move.
    if owners.visible.is_none()
        && previous.remote == owners.remote
        && previous.remote_matches_live_v3_base()
        && previous
            .local
            .as_ref()
            .and_then(Row::live_path)
            .is_some_and(|p| p != path)
        && previous
            .dirty
            .as_ref()
            .is_some_and(|p| p.queued_block() && p.upload_attempt().is_none() && !p.displacing())
        && previous.merge_output().is_none()
        && previous.editable_v3(VAULT_KEY_VERSION)
    {
        let keep = PushWrite::observed(Some(previous.clone()), previous.clone().into(), false)
            .queue_block();
        return transfer(io, published, path, event, keep).await;
    }
    let destination = if owners.remote.is_some() {
        if previous.remote != owners.remote || !previous.deleting_v3_path(path, VAULT_KEY_VERSION) {
            return Ok(Recording::Rescan);
        }
        // Compare the deletion in the same transaction. Its original
        // mutation and dispatch state are still needed for replay.
        PushWrite::observed(Some(previous.clone()), previous.clone().into(), false)
    } else {
        if previous.base.revision != 0
            || previous.base.path.is_some()
            || previous.local.as_ref().and_then(Row::live_path) != Some(path)
        {
            return Ok(Recording::Rescan);
        }
        let Some(retirement) = retire(io, previous).await? else {
            return Ok(Recording::Rescan);
        };
        retirement
    };

    transfer(io, published, path, event, destination).await
}

/// An edited file cannot be paired by digest during the scan. Use only
/// a subsequent explicit rename and the exact delete/create observations
/// from that scan. Never merge an independent draft or a committed upload.
pub(super) async fn after_scan<E: Events>(
    io: &E,
    coordinator: &Coordinator,
    draft: &Row,
    path: &str,
    event: &Event,
) -> Result<Option<Recording>, E::Error> {
    let Event::Write {
        hash,
        old_path: Some(from),
        ..
    } = event
    else {
        return Ok(None);
    };
    if io.local_protocol() != Some(SyncProtocol::V3)
        || from == path
        || draft.live_hash(path) != Some(hash)
        || coordinator.recovery_pending(&draft.entry_id)
    {
        return Ok(None);
    }
    let Some(deletion) = coordinator.scanned_deletion(&draft.entry_id, path, hash) else {
        return Ok(None);
    };
    let owners = io.query(read::OwnersAt(from)).await?;
    let Some(base) = owners.remote.filter(|_| owners.visible.is_none()) else {
        return Ok(None);
    };
    if base.entry_id == draft.entry_id || coordinator.recovery_pending(&base.entry_id) {
        return Ok(None);
    }
    let states = io
        .query(read::States(&[&base.entry_id, &draft.entry_id]))
        .await?;
    let [Some(published), Some(created)] = states.as_slice() else {
        return Ok(None);
    };
    if published.remote.as_ref() != Some(&base)
        || !published.deleting_v3_path(from, VAULT_KEY_VERSION)
        || !published
            .dirty
            .as_ref()
            .is_some_and(|p| p.queued_block() && p.mutation_id.parse().ok() == Some(deletion))
        || created.local.as_ref() != Some(draft)
        || created.base.revision != 0
        || created.base.path.is_some()
        || created.remote.is_some()
    {
        return Ok(None);
    }
    let claims = io.query(read::OwnersAt(path)).await?;
    if claims.visible.as_deref() != Some(&draft.entry_id) || claims.remote.is_some() {
        return Ok(None);
    }
    let Some(retirement) = retire(io, created).await? else {
        return Ok(None);
    };
    transfer(io, published, path, event, retirement)
        .await
        .map(Some)
}

async fn transfer<E: Events>(
    io: &E,
    published: &StateRow,
    path: &str,
    event: &Event,
    destination: PushWrite,
) -> Result<Recording, E::Error> {
    let Event::Write { hash, stat, .. } = event else {
        return Ok(Recording::Rescan);
    };
    let base = published.remote.clone().map(Into::into);
    let edit = mutation::EditIntent {
        entry_id: &published.entry_id,
        remote_path: path,
        base: base.as_ref(),
        edit: Edit::Upsert {
            local_path: path,
            hash,
            previous: published.local.as_ref(),
            stat: *stat,
        },
    }
    .prepare(io, None)
    .await?;
    let mut next = StateInput::from(published.clone());
    next.local = Some(edit.local);
    next.dirty = Some(edit.dirty.into());
    // Compare both snapshots and transfer the name atomically. A stale
    // upload task cannot commit after its draft has been retired.
    // A late watcher may also have missed a new file at the old name.
    Ok(Recording::QueueAndRescan(Op::CommitPush(vec![
        destination,
        PushWrite::observed(Some(published.clone()), next, false).queue_block(),
    ])))
}
