pub mod dispatch;
mod gate;
use super::*;
use crate::mutation::Edit;
use crate::{Operation, coordinator::Coordinator, realtime::SyncProtocol};
pub use gate::EventGate;
use sync_vault_store::{EntryRow, Op, read};

enum Source {
    Edit,
    Pull,
    Rename,
}

#[allow(async_fn_in_trait)]
pub trait Events: Paths {
    /// A v3-capable device can scan while offline, before negotiation.
    /// Keep a possible v2 dispatch until its outcome has been checked.
    fn protect_legacy(&self) -> bool {
        self.local_protocol() != Some(SyncProtocol::V2)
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
    Ignore,
    Rescan,
    Pending,
    Local(Op),
    Queue(Op),
}

pub(super) enum Event {
    Delete {
        local_only: bool,
    },
    Write {
        hash: String,
        stat: Option<Stat>,
        old_path: Option<String>,
        during_pull: bool,
    },
}

async fn deleted<E: Events>(io: &E, path: &str) -> Result<Option<Row>, E::Error> {
    let pending = io.query(read::pending()).await?;
    for pending in pending
        .into_iter()
        .map(Pending::from)
        .filter(|p| p.op == Operation::Delete)
    {
        if pending.v3.is_some() {
            if let Some(state) = io.query(read::state(pending.entry_id)).await?
                && state.base.path.as_deref() == Some(path)
            {
                if !state.editable_v3(crate::VAULT_KEY_VERSION) {
                    return Err(E::invalid("Unresolved v3 deletion"));
                }
                return Ok(state.local);
            }
            continue;
        }
        if io.decrypt(&pending).await? == path {
            return io.query(read::local(pending.entry_id)).await;
        }
    }
    Ok(None)
}

async fn owner<E: Events>(
    io: &E,
    path: &str,
    old: Option<&str>,
    pull: bool,
) -> Result<(Option<Row>, Source), E::Error> {
    if let Some(old) = old {
        // A scan can queue a deletion before the rename event arrives.
        if let Some(row) = io.local_at(old).await? {
            return Ok((Some(row), Source::Rename));
        }
        if let Some(row) = io.local_at(path).await? {
            return Ok((Some(row), Source::Rename));
        }
        if let Some(row) = deleted(io, old).await? {
            return Ok((Some(row), Source::Rename));
        }
    }
    let local = match io.local_at(path).await? {
        Some(row) => Some(row),
        None => deleted(io, path).await?,
    };
    Ok((local, if pull { Source::Pull } else { Source::Edit }))
}

/// The caller holds both event paths through the read and the final store write.
pub(super) async fn record<E: Events>(
    io: &E,
    path: &str,
    event: Event,
    coordinator: &Coordinator,
    check: &dyn Fn() -> Result<(), E::Error>,
) -> Result<bool, E::Error> {
    let protected = io.protect_legacy();
    let mut recording = plan(io, path, &event, protected, coordinator).await?;
    // Losing the socket cannot discard a delete event. Re-plan once under
    // the same path locks, conservatively retaining any prior dispatch.
    check()?;
    if !protected && io.protect_legacy() {
        recording = plan(io, path, &event, true, coordinator).await?;
        check()?;
    }
    let (op, queued) = match recording {
        Recording::Ignore => return Ok(false),
        Recording::Rescan => {
            if let Event::Write { hash, .. } = event {
                coordinator.rescan_path(path, &hash);
            } else {
                coordinator.request_rescan();
            }
            return Ok(true);
        }
        Recording::Pending => return Ok(true),
        Recording::Local(op) => (op, false),
        Recording::Queue(op) => (op, true),
    };
    io.commit(op).await?;
    Ok(queued)
}

enum Base {
    Pending(Recording),
    Editable(Option<Row>),
}

async fn edit_base<E: Events>(
    io: &E,
    id: &str,
    delete_path: Option<&str>,
    protected: bool,
) -> Result<Base, E::Error> {
    let state = io.query(read::state(id.into())).await?;
    if state
        .as_ref()
        .is_some_and(|s| s.has_v3() && !s.editable_v3(crate::VAULT_KEY_VERSION))
    {
        return Err(E::invalid("Unresolved v3 revision"));
    }
    if protected
        && let Some(s) = &state
        && let Some(p) = s
            .dirty
            .as_ref()
            .filter(|p| p.v3.is_none() && !p.queued_v2())
    {
        // Keep the exact request for echo verification. A missing file alone
        // cannot authorize a follow-up deletion after an accepted upsert.
        let deleted = delete_path.is_some();
        if p.op == Operation::Upsert
            && p.deleted_after_v2() != deleted
            && delete_path
                .is_none_or(|path| s.local.as_ref().and_then(|l| l.path.as_deref()) == Some(path))
        {
            return Ok(Base::Pending(Recording::Queue(Op::FollowV2 {
                entry: id.into(),
                mutation: p.mutation_id.clone(),
                deleted,
            })));
        }
        return Ok(Base::Pending(Recording::Pending));
    }
    Ok(Base::Editable(state.and_then(|s| s.remote).map(Into::into)))
}

async fn plan<E: Events>(
    io: &E,
    path: &str,
    event: &Event,
    protected: bool,
    coordinator: &Coordinator,
) -> Result<Recording, E::Error> {
    let (hash, stat, old, pull) = match event {
        Event::Delete { local_only } => {
            let id = if *local_only {
                io.local_at(path).await?.map(|r| r.entry_id)
            } else {
                visible(io, path).await?
            };
            let Some(id) = id else {
                return Ok(Recording::Ignore);
            };
            let base = match edit_base(io, &id, Some(path), protected).await? {
                Base::Pending(result) => return Ok(result),
                Base::Editable(base) => base,
            };
            if !server_backed(base.as_ref()) {
                return Ok(Recording::Local(Op::Delete(id)));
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
            during_pull,
        } => (hash, *stat, old_path, *during_pull),
    };
    let (existing, source) = owner(io, path, old.as_deref(), pull).await?;
    // A save following a deferred move can create a second draft. Moving
    // it back cannot replace the original journal or publish a second ID.
    // Keep both rows intact until a scan can reconcile the two live paths.
    if matches!(source, Source::Rename)
        && let Some(row) = &existing
        && row.v3.is_some()
        && row.path.as_deref() != Some(path)
        && io
            .query(read::OwnersAt(path))
            .await?
            .claimed_by_other(&row.entry_id)
    {
        return Ok(Recording::Rescan);
    }
    let owner_id = match &existing {
        Some(r) => Some(r.entry_id.clone()),
        None => {
            let owners = io.query(read::OwnersAt(path)).await?;
            // Saving at the old name can follow an ignored reverse rename.
            // A new draft here would block resolution of the first receipt.
            if owners.visible.is_none() && owners.remote.is_some_and(|r| r.v3.is_some()) {
                return Ok(Recording::Rescan);
            }
            owners.visible
        }
    };
    let (id, base) = match owner_id {
        Some(id) => {
            let result = edit_base(io, &id, None, protected).await;
            // Another watcher event with identical bytes must wait for
            // the owner's receipt too. A different save is still an edit.
            if result.is_err() && old.is_some() && io.local_protocol() == Some(SyncProtocol::V3) {
                coordinator.rescan_path(path, hash);
            }
            let base = match result? {
                Base::Pending(result) => return Ok(result),
                Base::Editable(base) => base,
            };
            (id, base)
        }
        // An earlier rename can be missing from the store if its watcher
        // was interrupted or its source still awaits a receipt. With no
        // owner for either name, let the V3 scan match the live bytes
        // against missing files before allocating a fresh ID.
        None if io.local_protocol() == Some(SyncProtocol::V3)
            && (old.is_some() || coordinator.awaiting_scan(path, hash)) =>
        {
            return Ok(Recording::Rescan);
        }
        None => (io.uuid()?, None),
    };
    let rename = matches!(source, Source::Rename);
    if let Some(row) = existing.as_ref()
        && row.matches_hash(hash)
        && (!rename || row.path.as_deref() == Some(path))
        && io
            .query(read::dirty(id.clone()))
            .await?
            .is_none_or(|p| p.op == Operation::Upsert && p.hash.as_ref() == Some(hash))
    {
        if let Some(stat) = stat
            && !row.matches_stat(stat)
        {
            return Ok(Recording::Local(Op::ApplyLocal(refresh(row.clone(), stat))));
        }
        return Ok(Recording::Ignore);
    }
    let mut target = path.to_owned();
    if !rename && let Some(remote) = alias(io, path, existing.as_ref(), base.as_ref()).await? {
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
        previous: existing.as_ref(),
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
