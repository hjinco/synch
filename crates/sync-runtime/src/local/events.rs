pub mod dispatch;
mod gate;
use super::*;
use crate::Operation;
use crate::mutation::{Edit, Update};
use crate::store::{EntryRow, Op, Query, Reconcile};
pub use gate::EventGate;
use mutation::Pending;

enum Source {
    Edit,
    Pull,
    Rename,
}

#[allow(async_fn_in_trait)]
pub trait Events: Paths {
    async fn query<T: serde::de::DeserializeOwned>(&self, query: Query) -> Result<T, Self::Error>;
    async fn commit(&self, op: Op) -> Result<(), Self::Error>;
}

async fn visible<E: Events>(io: &E, path: &str) -> Result<Option<String>, E::Error> {
    let entry: Option<EntryRow> = io.query(Query::EntryAt(path.into())).await?;
    Ok(entry.map(|row| row.entry_id))
}

pub(crate) fn reconcile_op<'a, E: Events>(
    updates: impl IntoIterator<Item = &'a Update>,
) -> Result<Op, E::Error> {
    let rows = updates
        .into_iter()
        .map(|u| Reconcile::try_from(u).map_err(|_| E::invalid("Invalid sync update")))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Op::Reconcile(rows))
}

enum Recording {
    Ignore,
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
    let pending: Vec<Pending> = io
        .query(Query::Pending {
            limit: None,
            exclude: vec![],
        })
        .await?;
    for pending in pending.into_iter().filter(|p| p.op == Operation::Delete) {
        if io.decrypt(&pending).await? == path {
            return io.query(Query::Local(pending.entry_id)).await;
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
        if let Some(row) = io.query(Query::LocalAt(old.into())).await? {
            return Ok((Some(row), Source::Rename));
        }
        if let Some(row) = io.query::<Option<Row>>(Query::LocalAt(path.into())).await? {
            return Ok((Some(row), Source::Rename));
        }
        if let Some(row) = deleted(io, old).await? {
            return Ok((Some(row), Source::Rename));
        }
    }
    let local = match io.query::<Option<Row>>(Query::LocalAt(path.into())).await? {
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
    check: &dyn Fn() -> Result<(), E::Error>,
) -> Result<bool, E::Error> {
    let (op, queued) = match plan(io, path, event).await? {
        Recording::Ignore => return Ok(false),
        Recording::Local(op) => (op, false),
        Recording::Queue(op) => (op, true),
    };
    check()?;
    io.commit(op).await?;
    Ok(queued)
}

async fn plan<E: Events>(io: &E, path: &str, event: Event) -> Result<Recording, E::Error> {
    let (hash, stat, old, pull) = match event {
        Event::Delete { local_only } => {
            let id = if local_only {
                io.query::<Option<Row>>(Query::LocalAt(path.into()))
                    .await?
                    .map(|r| r.entry_id)
            } else {
                visible(io, path).await?
            };
            let Some(id) = id else {
                return Ok(Recording::Ignore);
            };
            let base: Option<Row> = io.query(Query::Remote(id.clone())).await?;
            if !server_backed(base.as_ref()) {
                return Ok(Recording::Local(Op::Delete(id)));
            }
            let update = mutation::prepare(io, &id, path, base.as_ref(), Edit::Delete, None)
                .await?
                .into();
            return Ok(Recording::Queue(reconcile_op::<E>([&update])?));
        }
        Event::Write {
            hash,
            stat,
            old_path,
            during_pull,
        } => (hash, stat, old_path, during_pull),
    };
    let (existing, source) = owner(io, path, old.as_deref(), pull).await?;
    let owner_id = match &existing {
        Some(r) => Some(r.entry_id.clone()),
        None => visible(io, path).await?,
    };
    let (id, base) = match owner_id {
        Some(id) => {
            let base: Option<Row> = io.query(Query::Remote(id.clone())).await?;
            (id, base)
        }
        None => (io.uuid()?, None),
    };
    let rename = matches!(source, Source::Rename);
    if let Some(row) = existing.as_ref()
        && !row.deleted
        && row.hash.as_ref() == Some(&hash)
        && (!rename || row.path.as_deref() == Some(path))
        && io
            .query::<Option<Pending>>(Query::Dirty(id.clone()))
            .await?
            .is_none_or(|p| p.op == Operation::Upsert && p.hash.as_ref() == Some(&hash))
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
            io.query::<Option<Pending>>(Query::Dirty(id.clone()))
                .await?
                .as_ref(),
        )
        .await?;
    }
    let require_base_blob = !matches!(source, Source::Pull) && requires_base(path, base.as_ref());
    let edit = Edit::Upsert {
        local_path: path,
        hash: &hash,
        previous: existing.as_ref(),
        stat,
    };
    let update = mutation::prepare(
        io,
        &id,
        &target,
        base.as_ref(),
        edit,
        Some(require_base_blob),
    )
    .await?
    .into();
    Ok(Recording::Queue(reconcile_op::<E>([&update])?))
}

mod change;
pub use change::*;
