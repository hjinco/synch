pub mod dispatch;
mod gate;
pub(crate) mod journal;
mod rename;
use super::*;
use crate::execution::coordinator::Coordinator;
use crate::execution::mutation::{Edit, LocalFormat};
pub use gate::EventGate;
use sync_content::Operation;
use sync_content::v3::Id;
use sync_core::publication::Save;
use sync_vault_store::{EntryRow, Op, PendingRow, StateRow, UploadPhase, read};

#[derive(Clone, Copy)]
pub(super) enum Source {
    Create,
    Edit,
    Pull,
    Rename,
    PossibleMove,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unresolved {
    Revision,
    Deletion,
}

impl Unresolved {
    pub fn message(self) -> &'static str {
        match self {
            Self::Revision => "Unresolved v3 revision",
            Self::Deletion => "Unresolved v3 deletion",
        }
    }
}

#[allow(async_fn_in_trait)]
pub trait Events: Paths {
    fn unresolved(pending: Unresolved) -> Self::Error {
        Self::invalid(pending.message())
    }
    /// A v3-capable device can scan while offline, before negotiation.
    /// Keep a possible v2 dispatch until its outcome has been checked.
    fn protect_legacy(&self) -> bool {
        LocalFormat::current(self).protect_legacy()
    }
    /// Bind interrupted uploads to the current vault before using them
    /// to resolve a move, during either a watcher event or a full scan.
    async fn upload_vault(&self) -> Result<Option<sync_content::v3::Id>, Self::Error> {
        Ok(None)
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, Self::Error>;
    async fn commit(&self, op: Op) -> Result<(), Self::Error>;
}

async fn visible<E: Events>(io: &E, path: &str) -> Result<Option<String>, E::Error> {
    let entry: Option<EntryRow> = io.query(read::EntryAt(path.into())).await?;
    Ok(entry.map(|row| row.entry_id))
}

enum Recording {
    UntrackedDelete,
    AlreadyRecorded,
    Rescan,
    Pending,
    UploadSave { upload: Id, changed: bool },
    Refresh(Op),
    RemoveDraft(Op),
    Queue(Op),
    QueueAndRescan(Op),
}

pub(super) enum Event {
    Delete {
        local_only: bool,
    },
    Write {
        hash: String,
        stat: Option<Stat>,
        old_path: Option<String>,
        source: Source,
    },
}

async fn deleted<E: Events>(
    io: &E,
    path: &str,
    pending: &[read::PendingOwner],
) -> Result<Option<StateRow>, E::Error> {
    for owner in pending.iter().filter(|p| p.edit.op == Operation::Delete) {
        let edit = &owner.edit;
        if edit.v3.is_some() {
            if owner.base_path.as_deref() != Some(path) {
                continue;
            }
            // A legacy delete earlier in the queue may have awaited decryption.
            // Recheck only the owner whose base actually matches this name.
            let state = io
                .query(read::state(edit.entry_id.clone()))
                .await?
                .filter(|s| {
                    s.base.path.as_deref() == Some(path)
                        && s.dirty.as_ref() == Some(edit)
                        && s.editable_v3(crate::VAULT_KEY_VERSION)
                })
                .ok_or_else(|| E::unresolved(Unresolved::Deletion))?;
            return Ok(Some(state));
        }
        let pending = Pending::from(edit.clone());
        if io.decrypt(&pending).await? == path {
            return Ok(io
                .query(read::state(pending.entry_id))
                .await?
                .filter(|s| s.local.is_some()));
        }
    }
    Ok(None)
}

// A dispatched create may already have a server ID. For an unsent
// edit, only an existing base has published history to preserve.
fn possible_move(pending: &PendingRow, hash: &str) -> bool {
    pending.v3.is_some()
        && pending.op == Operation::Upsert
        && (pending.base_revision > 0 || !pending.queued_block())
        && pending.blocked.is_none()
        && pending.hash.as_deref() == Some(hash)
}

async fn owner<E: Events>(
    io: &E,
    path: &str,
    old: Option<&str>,
    source: Source,
    hash: &str,
) -> Result<(Option<StateRow>, Source), E::Error> {
    if let Some(old) = old
        && let Some(row) = io.query(read::LocalStateAt(old)).await?
    {
        return Ok((Some(row), Source::Rename));
    }
    if let Some(row) = io.query(read::LocalStateAt(path)).await? {
        let source = if old.is_some() {
            Source::Rename
        } else {
            source
        };
        return Ok((Some(row), source));
    }
    let check_moves =
        matches!(source, Source::Edit) && old.is_none() && LocalFormat::current(io).blocks();
    let pending = io
        .query(read::PendingOwners {
            path,
            old_path: old,
            hash: check_moves.then_some(hash),
        })
        .await?;
    // Do not assign a new identity to a conflict copy that appeared
    // just before the adapter was interrupted.
    if pending
        .iter()
        .any(|p| p.displacement_path.as_deref() == Some(path))
    {
        return Ok((None, Source::PossibleMove));
    }
    // A scan can queue a deletion before the rename event arrives.
    if let Some(old) = old
        && let Some(row) = deleted(io, old, &pending).await?
    {
        return Ok((Some(row), Source::Rename));
    }
    let local = deleted(io, path, &pending).await?;
    // After startup, a missed move can still be identified by an unsent
    // edit or a dispatch awaiting its receipt. A separate create with the
    // same bytes must not compete for that identity during the scan.
    if check_moves && local.is_none() && pending.iter().any(|p| possible_move(&p.edit, hash)) {
        return Ok((None, Source::PossibleMove));
    }
    Ok((local, source))
}

/// The caller holds both event paths through the read and the final store write.
pub(super) async fn record<E: Events>(
    io: &E,
    path: &str,
    event: Event,
    coordinator: &Coordinator,
    check: &dyn Fn() -> Result<(), E::Error>,
) -> Result<Decision, E::Error> {
    journal::load(io, coordinator).await?;
    let from = match &event {
        Event::Write {
            old_path: Some(from),
            ..
        } => from.as_str(),
        _ => path,
    };
    let before = coordinator.observed_at(from);
    if from != path
        && let Event::Write { hash, .. } = &event
    {
        rename::displace_observation(io, coordinator, from, path, hash, check).await?;
    }
    let protected = io.protect_legacy();
    let recording = plan(io, path, &event, protected, coordinator).await;
    // An unresolved upload deliberately reports an error after recording
    // the rename. Persist that evidence before returning to the caller.
    let after = coordinator.observed_at(path).or_else(|| {
        // A rename with stale bytes cannot revoke an earlier observation.
        (from != path && before.is_some())
            .then(|| coordinator.observed_at(from))
            .flatten()
    });
    if before != after {
        check()?;
        // A create also ends an observed move if the removal was missed.
        // Preserve that fact across restart, even with identical contents.
        let removed = matches!(
            event,
            Event::Delete { .. }
                | Event::Write {
                    source: Source::Create,
                    ..
                }
        );
        journal::save(io, coordinator, before, after, removed).await?;
    }
    let mut recording = recording?;
    // Losing the socket cannot discard a delete event. Re-plan once under
    // the same path locks, conservatively retaining any prior dispatch.
    check()?;
    if !protected && io.protect_legacy() {
        recording = plan(io, path, &event, true, coordinator).await?;
        check()?;
    }
    let (op, decision) = match recording {
        Recording::UntrackedDelete => return Ok(Decision::UntrackedDelete),
        Recording::AlreadyRecorded => return Ok(Decision::AlreadyRecorded),
        Recording::Rescan => {
            if let Event::Write { hash, .. } = event {
                coordinator.rescan_path(path, &hash);
            } else {
                coordinator.request_rescan();
            }
            return Ok(Decision::Rescan);
        }
        Recording::UploadSave { upload, changed } => {
            coordinator.observe_upload_save(upload, changed);
            return Ok(Decision::UploadSave);
        }
        Recording::Pending => return Ok(Decision::Pending),
        Recording::Refresh(op) => (op, Decision::AlreadyRecorded),
        Recording::RemoveDraft(op) => (op, Decision::DraftRemoved),
        Recording::Queue(op) => (op, Decision::Queued),
        Recording::QueueAndRescan(op) => {
            let _rescan = coordinator.rescan_after_write();
            io.commit(op).await?;
            return Ok(Decision::QueuedAndRescan);
        }
    };
    io.commit(op).await?;
    Ok(decision)
}

enum Intent<'a> {
    Delete(&'a str),
    Save,
    Modify(&'a str, &'a str),
    Return,
}

// Keep the dispatched snapshot intact. Cancellation rescans the file,
// and acknowledgement queues newer bytes against the accepted base.
async fn save_during_upload<E: Events>(
    io: &E,
    state: &StateRow,
    path: &str,
    hash: &str,
) -> Result<Option<Recording>, E::Error> {
    let (Some(local), Some(pending)) = (&state.local, &state.dirty) else {
        return Ok(None);
    };
    if !matches!(
        pending.upload_phase(),
        Some(UploadPhase::Sending | UploadPhase::Committing)
    ) || pending.blocked.is_some()
        || pending.displacing()
        || !pending.matches_v3_edit(local, &state.base)
        || !state.keys_available(crate::VAULT_KEY_VERSION)
    {
        return Ok(None);
    }
    let Some(original) = local.live_hash(path) else {
        return Ok(None);
    };
    let Some(vault) = io.upload_vault().await? else {
        return Ok(None);
    };
    let Ok(work) = crate::execution::observation::outgoing(state, vault) else {
        return Ok(None);
    };
    Ok(match work.saved(original != hash) {
        Ok(Save::Stage { changed }) => Some(Recording::UploadSave {
            upload: state.upload_id().map_err(E::invalid)?,
            changed,
        }),
        Ok(Save::AwaitReceipt) => Some(Recording::Pending),
        Err(_) => None,
    })
}

async fn protected_edit<E: Events>(
    io: &E,
    state: &StateRow,
    intent: Intent<'_>,
    protected: bool,
) -> Result<Option<Recording>, E::Error> {
    if state.has_v3() && !state.editable_v3(crate::VAULT_KEY_VERSION) {
        if let Intent::Modify(path, hash) = intent
            && let Some(recording) = save_during_upload(io, state, path, hash).await?
        {
            return Ok(Some(recording));
        }
        // A save at the intermediate name can still be unclaimed. Only
        // defer the move back for an outstanding dispatch. An editable
        // owner must record the observed bytes even if its stat matches.
        if matches!(intent, Intent::Return)
            && state
                .dirty
                .as_ref()
                .is_some_and(|p| p.v3.is_some() && !p.queued_block() && p.blocked.is_none())
        {
            return Ok(Some(Recording::Rescan));
        }
        return Err(E::unresolved(Unresolved::Revision));
    }
    if protected
        && let Some(p) = state
            .dirty
            .as_ref()
            .filter(|p| p.v3.is_none() && !p.queued_v2())
    {
        // Keep the exact request for echo verification. A missing file alone
        // cannot authorize a follow-up deletion after an accepted upsert.
        let delete_path = match intent {
            Intent::Delete(path) => Some(path),
            Intent::Save | Intent::Modify(..) | Intent::Return => None,
        };
        let deleted = delete_path.is_some();
        if p.op == Operation::Upsert
            && p.deleted_after_v2() != deleted
            && delete_path.is_none_or(|path| {
                state.local.as_ref().and_then(|l| l.path.as_deref()) == Some(path)
            })
        {
            return Ok(Some(Recording::Queue(Op::FollowV2 {
                entry: state.entry_id.clone(),
                mutation: p.mutation_id.clone(),
                deleted,
            })));
        }
        return Ok(Some(Recording::Pending));
    }
    Ok(None)
}

async fn plan<E: Events>(
    io: &E,
    path: &str,
    event: &Event,
    protected: bool,
    coordinator: &Coordinator,
) -> Result<Recording, E::Error> {
    let (hash, stat, old, source) = match event {
        Event::Delete { local_only } => {
            let id = if *local_only {
                io.local_at(path).await?.map(|r| r.entry_id)
            } else {
                visible(io, path).await?
            };
            let Some(id) = id else {
                // No local row exists at a deferred destination yet. Its
                // deletion still ends the observed move before a recreate.
                if coordinator.forget_destination(path) {
                    return Ok(Recording::Rescan);
                }
                return Ok(Recording::UntrackedDelete);
            };
            if coordinator.is_replaced(&id, path) {
                coordinator.forget_destination(path);
                return Ok(Recording::Rescan);
            }
            if coordinator.is_move_source(&id, path) {
                return Ok(Recording::Rescan);
            }
            let state = io.query(read::state(id.clone())).await?;
            if let Some(s) = &state
                && let Some(result) = protected_edit(io, s, Intent::Delete(path), protected).await?
            {
                return Ok(result);
            }
            let base = state.and_then(|s| s.remote).map(Into::into);
            if !server_backed(base.as_ref()) {
                return Ok(Recording::RemoveDraft(Op::Delete(id)));
            }
            let update = mutation::EditIntent {
                entry_id: &id,
                remote_path: path,
                base: base.as_ref(),
                edit: Edit::Delete,
            }
            .prepare(io, None)
            .await?
            .into();
            return Ok(Recording::Queue(mutation::reconcile([update])));
        }
        Event::Write {
            hash,
            stat,
            old_path,
            source,
        } => (hash, *stat, old_path, *source),
    };
    let (snapshot, source) = owner(io, path, old.as_deref(), source, hash).await?;
    let existing = snapshot.as_ref().and_then(|s| s.local.as_ref());
    // The last occupied path may be the only one still indexed. A
    // second rename can also pass through an unclaimed intermediate.
    if let Some(row) = existing
        && let Some(at) = row.live_path()
    {
        let replaced = coordinator.is_replaced(&row.entry_id, at);
        if let Some(from) = old.as_deref()
            && from != path
            && ((replaced && from == at)
                || (at == path && coordinator.moving_other(from, hash, &row.entry_id)))
        {
            let occupant = rename::occupant(io, coordinator, path).await?;
            coordinator.follow_move(from, path, hash, occupant);
            return Ok(Recording::Rescan);
        }
        if replaced
            && old.is_none()
            && matches!(source, Source::Edit | Source::PossibleMove)
            && coordinator.save_moved(path, hash)
        {
            return Ok(Recording::Rescan);
        }
    }
    // A save or another move *from* a vacated name belongs to the
    // replacement. Preserve the original snapshot until the scan can
    // assign both identities, even if the upload has just been reopened.
    if let Some(row) = existing
        && let Some(from) = row.live_path()
        && old.as_deref().unwrap_or(path) == from
        && row
            .hash
            .as_deref()
            .is_some_and(|h| coordinator.moved_from(&row.entry_id, from, h))
    {
        return Ok(Recording::Rescan);
    }
    if matches!(source, Source::Rename)
        && let Some(row) = existing
        && row.v3.is_some()
    {
        if row.path.as_deref() == Some(path) {
            if let Some(recording) = rename::after_scan(io, coordinator, row, path, event).await? {
                return Ok(recording);
            }
        } else {
            let owners = io.query(read::OwnersAt(path)).await?;
            if owners.claimed_by_other(&row.entry_id) {
                return rename::over_claim(io, coordinator, row, path, event, owners).await;
            }
        }
    }
    let owner_id = match existing {
        Some(r) => Some(r.entry_id.clone()),
        None => {
            let owners = io.query(read::OwnersAt(path)).await?;
            if owners.visible.is_none() && LocalFormat::current(io).blocks() {
                if let Some(from) = old.as_deref() {
                    coordinator.follow_move(from, path, hash, None);
                } else if matches!(source, Source::Edit | Source::PossibleMove)
                    && coordinator.save_moved(path, hash)
                {
                    return Ok(Recording::Rescan);
                }
            }
            // Saving at the old name can follow an ignored reverse rename.
            // A new draft here would block resolution of the first receipt.
            if owners.visible.is_none() && owners.remote.is_some_and(|r| r.v3.is_some()) {
                if matches!(source, Source::Create) {
                    // A later save belongs to the newly created file.
                    coordinator.forget_destination(path);
                }
                return Ok(Recording::Rescan);
            }
            owners.visible
        }
    };
    let fresh;
    let (id, state) = match owner_id {
        Some(id) => {
            let intent = if let Some(from) = old.as_deref()
                && from != path
                && existing.is_some_and(|r| r.v3.is_some() && r.live_path() == Some(path))
                && coordinator.awaiting_scan(from, hash)
            {
                coordinator.undo_move(&id, from, path, hash);
                Intent::Return
            } else if matches!(source, Source::Edit | Source::PossibleMove) {
                Intent::Modify(path, hash)
            } else {
                Intent::Save
            };
            // Another watcher event with identical bytes must wait for
            // the owner's receipt too. A different save is still an edit.
            let on_error = |_: &E::Error| {
                if let Some(from) = old.as_deref()
                    && LocalFormat::current(io).blocks()
                {
                    if from != path && existing.is_some_and(|r| r.live_hash(from) == Some(hash)) {
                        coordinator.rescan_move(&id, from, path, hash, None);
                    } else {
                        coordinator.rescan_path(path, hash);
                    }
                }
            };
            // A rename may have awaited other owners. Ordinary saves still
            // hold the path guard and have not yielded since the local read.
            let state = if old.is_some() || snapshot.is_none() {
                fresh = io
                    .query(read::state(id.clone()))
                    .await
                    .inspect_err(on_error)?;
                fresh.as_ref()
            } else {
                snapshot.as_ref()
            };
            if let Some(state) = state
                && let Some(recording) = protected_edit(io, state, intent, protected)
                    .await
                    .inspect_err(on_error)?
            {
                return Ok(recording);
            }
            (id, state)
        }
        // An earlier rename can be missing from the store if its watcher
        // was interrupted or its source still awaits a receipt. With no
        // owner for either name, let the V3 scan match the live bytes
        // against missing files before allocating a fresh ID.
        None if LocalFormat::current(io).blocks()
            && (old.is_some()
                || matches!(source, Source::PossibleMove)
                || coordinator.awaiting_scan(path, hash)) =>
        {
            return Ok(Recording::Rescan);
        }
        None => (io.uuid()?, None),
    };
    let rename = matches!(source, Source::Rename);
    if let Some(row) = existing
        && row.matches_hash(hash)
        && (!rename || row.path.as_deref() == Some(path))
        && state
            .and_then(|s| s.dirty.as_ref())
            .is_none_or(|p| p.op == Operation::Upsert && p.hash.as_ref() == Some(hash))
    {
        if let Some(stat) = stat
            && !row.matches_stat(stat)
        {
            return Ok(Recording::Refresh(Op::ApplyLocal(refresh(
                row.clone(),
                stat,
            ))));
        }
        return Ok(Recording::AlreadyRecorded);
    }
    let base = state.and_then(|s| s.remote.clone()).map(Into::into);
    let mut target = path.to_owned();
    if !rename && let Some(remote) = alias(io, path, existing, base.as_ref()).await? {
        // Alias resolution awaited the filesystem. Recheck the authenticated spelling.
        target = spelling(
            io,
            remote,
            io.query(read::dirty(id.clone()))
                .await?
                .map(Into::into)
                .as_ref(),
        )
        .await?;
    }
    let require_base_blob = !matches!(source, Source::Pull) && requires_base(path, base.as_ref());
    let edit = Edit::Upsert {
        local_path: path,
        hash,
        previous: existing,
        stat,
    };
    let update = mutation::EditIntent {
        entry_id: &id,
        remote_path: &target,
        base: base.as_ref(),
        edit,
    }
    .prepare(io, Some(require_base_blob))
    .await?
    .into();
    Ok(Recording::Queue(mutation::reconcile([update])))
}

mod change;
pub use change::*;
