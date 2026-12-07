use super::*;
use crate::Operation;
use crate::mutation::{Edit, Update};
use mutation::Pending;

enum Source {
    Edit,
    Pull,
    Rename,
}

#[allow(async_fn_in_trait)]
pub trait Events: Paths {
    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn local(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn visible(&self, path: &str) -> Result<Option<String>, Self::Error>;
    async fn remote(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn identify(&self, path: &str) -> Result<String, Self::Error>;
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, Self::Error>;
    async fn deletes(&self) -> Result<Vec<Pending>, Self::Error>;
    async fn forget(&self, id: &str) -> Result<(), Self::Error>;
    async fn refresh(&self, row: Row) -> Result<(), Self::Error>;
    async fn apply(&self, update: Update) -> Result<(), Self::Error>;
}
#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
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
    for pending in io.deletes().await? {
        if io.decrypt(&pending).await? == path {
            return io.local(&pending.entry_id).await;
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
pub async fn record<E: Events>(io: &E, path: &str, event: Event) -> Result<bool, E::Error> {
    let (hash, stat, old, pull) = match event {
        Event::Delete { local_only } => {
            let id = if local_only {
                io.local_at(path).await?.map(|r| r.entry_id)
            } else {
                io.visible(path).await?
            };
            let Some(id) = id else { return Ok(false) };
            let base = io.remote(&id).await?;
            if !server_backed(base.as_ref()) {
                io.forget(&id).await?;
                return Ok(false);
            }
            io.apply(
                mutation::prepare(io, &id, path, base.as_ref(), Edit::Delete, None)
                    .await?
                    .into(),
            )
            .await?;
            return Ok(true);
        }
        Event::Write {
            hash,
            stat,
            old_path,
            during_pull,
        } => (hash, stat, old_path, during_pull),
    };
    let (existing, source) = owner(io, path, old.as_deref(), pull).await?;
    let visible = match &existing {
        Some(r) => Some(r.entry_id.clone()),
        None => io.visible(path).await?,
    };
    let base = match visible {
        Some(id) => io.remote(&id).await?,
        None => None,
    };
    let id = match existing.as_ref().or(base.as_ref()) {
        Some(r) => r.entry_id.clone(),
        None => io.identify(path).await?,
    };
    let rename = matches!(source, Source::Rename);
    if let Some(row) = existing.as_ref()
        && !row.deleted
        && row.hash.as_ref() == Some(&hash)
        && (!rename || row.path.as_deref() == Some(path))
        && io
            .dirty(&id)
            .await?
            .is_none_or(|p| p.op == Operation::Upsert && p.hash.as_ref() == Some(&hash))
    {
        if let Some(stat) = stat
            && !row.matches_stat(stat)
        {
            io.refresh(refresh(row.clone(), stat)).await?;
        }
        return Ok(false);
    }
    let mut target = path.to_owned();
    if !rename && let Some(remote) = alias(io, path, existing.as_ref(), base.as_ref()).await? {
        target = spelling(io, remote, io.dirty(&id).await?.as_ref()).await?;
    }
    let require_base_blob = !matches!(source, Source::Pull) && requires_base(path, base.as_ref());
    let edit = Edit::Upsert {
        local_path: path,
        hash: &hash,
        previous: existing.as_ref(),
        stat,
    };
    io.apply(
        mutation::prepare(
            io,
            &id,
            &target,
            base.as_ref(),
            edit,
            Some(require_base_blob),
        )
        .await?
        .into(),
    )
    .await?;
    Ok(true)
}
