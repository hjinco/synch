use super::{Application, AppliedFiles, Conflict, FileEvent, Locks, Remote, Row, Write};
use std::collections::{HashMap, HashSet};

#[derive(serde::Deserialize)]
pub struct ExpectedFile {
    pub path: String,
    pub hash: Option<String>,
}

#[allow(async_fn_in_trait)]
pub trait Apply {
    type Error;
    type Remote;
    type Local;
    type Dirty;

    async fn remote(&self, id: &str) -> Result<Option<Self::Remote>, Self::Error>;
    async fn local(&self, id: &str) -> Result<Option<Self::Local>, Self::Error>;
    async fn dirty(&self, id: &str) -> Result<Option<Self::Dirty>, Self::Error>;
    async fn restore_remote(&self, row: &Self::Remote) -> Result<(), Self::Error>;
    async fn restore_local(&self, row: &Self::Local) -> Result<(), Self::Error>;
    async fn restore_dirty(&self, row: &Self::Dirty) -> Result<(), Self::Error>;
    fn local_path(&self, row: &Self::Local) -> Result<Option<String>, Self::Error>;
    fn mutation_id(&self, row: &Self::Dirty) -> Result<String, Self::Error>;
    async fn clear_remote(&self, id: &str) -> Result<(), Self::Error>;
    async fn clear_local(&self, id: &str) -> Result<(), Self::Error>;
    async fn clear_dirty(&self, mutation: &str) -> Result<(), Self::Error>;
    async fn delete_entry(&self, id: &str) -> Result<(), Self::Error>;

    async fn save_remote(&self, row: &Remote) -> Result<(), Self::Error>;
    async fn release_remote_path(&self, row: &Self::Remote) -> Result<(), Self::Error>;
    async fn upsert(&self, row: &Row, local_path: Option<&str>) -> Result<(), Self::Error>;
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;

    async fn hash(&self, path: &str) -> Result<Option<String>, Self::Error>;
    async fn remove(&self, path: &str) -> Result<bool, Self::Error>;
    async fn move_file(&self, from: &str, to: &str) -> Result<(), Self::Error>;
    /// Fails when the host must never modify `path`.
    fn writable(&self, path: &str) -> Result<(), Self::Error>;
    async fn only_child(&self, path: &str) -> Result<bool, Self::Error>;
    /// Change the spelling of one existing path in place.
    async fn respell(&self, from: &str, to: &str) -> Result<(), Self::Error>;
    async fn install(&self, id: &str) -> Result<(), Self::Error>;
    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<(), Self::Error>;
    async fn replace(&self, id: &str, local: bool) -> Result<(), Self::Error>;
    async fn preserve(&self, id: &str) -> Result<bool, Self::Error>;
    async fn commit_merge(&self, id: &str) -> Result<(), Self::Error>;
    async fn conflict_copy(&self, path: &str) -> Result<bool, Self::Error>;
    fn destination(&self, id: &str) -> Result<ExpectedFile, Self::Error>;

    fn event_gate(&self) -> &crate::local::events::EventGate;
    fn check(&self) -> Result<(), Self::Error>;
    fn started(&self, file: &FileEvent) -> Result<(), Self::Error>;
    fn completed(&self, file: &FileEvent) -> Result<(), Self::Error>;
    fn conflict(&self, event: &Conflict) -> Result<(), Self::Error>;
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), Self::Error>;
    fn changed(&self, paths: Vec<String>) -> Self::Error;
    fn notification_error(&self, error: Self::Error, notification: Self::Error) -> Self::Error;
    fn invalidate(&self);
    async fn cleanup(&self, id: &str) -> Result<(), Self::Error>;
    fn queued(&self) -> Result<(), Self::Error>;
}

struct EntrySnapshot<'a, A: Apply> {
    id: &'a str,
    remote: Option<A::Remote>,
    local: Option<A::Local>,
}

struct Snapshot<'a, A: Apply> {
    entries: Vec<EntrySnapshot<'a, A>>,
    dirty: Vec<(&'a str, Option<A::Dirty>)>,
}

impl<'a, A: Apply> Snapshot<'a, A> {
    async fn capture(io: &A, locks: &'a Locks) -> Result<Self, A::Error> {
        let mut entries = Vec::with_capacity(locks.entry_ids.len());
        for id in &locks.entry_ids {
            entries.push(EntrySnapshot {
                id,
                remote: io.remote(id).await?,
                local: io.local(id).await?,
            });
        }
        let mut seen = HashSet::new();
        let mut dirty = Vec::with_capacity(locks.dirty_entry_ids.len());
        for id in &locks.dirty_entry_ids {
            if seen.insert(id) {
                dirty.push((id.as_str(), io.dirty(id).await?));
            }
        }
        Ok(Self { entries, dirty })
    }

    async fn restore(self, io: &A) -> Result<(), A::Error> {
        // Release every affected path before reclaiming any, including rename cycles.
        for entry in &self.entries {
            io.clear_remote(entry.id).await?;
            io.clear_local(entry.id).await?;
        }
        for EntrySnapshot { id, remote, local } in self.entries {
            match &remote {
                Some(row) => io.restore_remote(row).await?,
                None => io.clear_remote(id).await?,
            }
            match &local {
                Some(row) => io.restore_local(row).await?,
                None => io.clear_local(id).await?,
            }
            if remote.is_none() && local.is_none() && io.dirty(id).await?.is_none() {
                io.delete_entry(id).await?;
            }
        }
        for (id, dirty) in self.dirty {
            if let Some(row) = dirty {
                io.restore_dirty(&row).await?;
            } else {
                clear_current(io, id).await?;
            }
        }
        Ok(())
    }
}

async fn clear_current<A: Apply>(io: &A, id: &str) -> Result<(), A::Error> {
    if let Some(row) = io.dirty(id).await? {
        io.clear_dirty(&io.mutation_id(&row)?).await?;
    }
    Ok(())
}

// The caller owns the path and entry locks throughout revalidation, writes and rollback.
pub async fn execute<A: Apply>(io: &A, app: &Application) -> Result<AppliedFiles, A::Error> {
    let mut changed = Vec::new();
    for (path, expected) in &app.disk {
        if io.hash(path).await? != *expected {
            changed.push(path.clone());
        }
    }
    if !changed.is_empty() {
        return Err(io.changed(changed));
    }

    let snapshot = Snapshot::capture(io, &app.locks).await?;
    io.check()?;
    for file in &app.files {
        io.started(file)?;
    }

    let result = async {
        let applied = {
            let _hold = io
                .event_gate()
                .hold(app.suppress.iter().map(String::as_str));
            writes(io, &app.writes).await?
        };
        for conflict in &app.collisions {
            io.conflict(conflict)?;
        }
        for file in &app.files {
            io.completed(file)?;
        }
        Ok(applied)
    }
    .await;

    match result {
        Err(error) => {
            io.invalidate();
            let notification = app
                .files
                .iter()
                .try_for_each(|file| io.failed(file, "apply_failed"));
            snapshot.restore(io).await?;
            Err(match notification {
                Ok(()) => error,
                Err(notification) => io.notification_error(error, notification),
            })
        }
        Ok(applied) => {
            // A failed cleanup must be replayed without undoing the committed store updates.
            let cleanup = async {
                for id in &app.cleanup {
                    io.cleanup(id).await?;
                }
                if app.queued {
                    io.queued()?;
                }
                Ok(applied)
            }
            .await;
            if cleanup.is_err() {
                io.invalidate();
            }
            cleanup
        }
    }
}

async fn writes<A: Apply>(io: &A, writes: &[Write]) -> Result<AppliedFiles, A::Error> {
    let mut result = AppliedFiles::default();
    let mut paths = HashMap::new();
    for write in writes {
        match write {
            Write::Conflict { event, mutation_id } => {
                if let Some(path) = &event.conflict_path
                    && !io.conflict_copy(path).await?
                {
                    return Err(io.changed(vec![path.clone()]));
                }
                io.clear_dirty(mutation_id).await?;
                io.conflict(event)?;
            }
            Write::Skip { row } => {
                if let Some(local) = io.local(&row.entry_id).await?
                    && let Some(path) = io.local_path(&local)?
                    && !path.is_empty()
                    && io.hidden(&path).await?
                {
                    io.clear_local(&row.entry_id).await?;
                }
                io.save_remote(row).await?;
            }
            Write::Supersede { entry_id, incoming } => {
                clear_current(io, entry_id).await?;
                io.clear_local(entry_id).await?;
                if let Some(row) = incoming {
                    io.save_remote(row).await?;
                } else if let Some(row) = io.remote(entry_id).await? {
                    io.release_remote_path(&row).await?;
                }
            }
            Write::Remove { path } => result.deleted += u64::from(io.remove(path).await?),
            Write::Adopt {
                entry_id,
                mutation_id,
            } => {
                if let Some(id) = mutation_id {
                    io.clear_dirty(id).await?;
                }
                io.delete_entry(entry_id).await?;
            }
            Write::Release { row } => io.upsert(row, None).await?,
            Write::Move {
                entry_id,
                from,
                to,
                alias,
            } => {
                if *alias {
                    io.writable(from)?;
                    io.writable(to)?;
                    let path = super::alias::respell(
                        from,
                        to,
                        async |path| io.only_child(path).await,
                        async |from, to| io.respell(from, to).await,
                    )
                    .await?;
                    paths.insert(entry_id.as_str(), path);
                } else {
                    io.move_file(from, to).await?;
                }
            }
            Write::Verify { entry_id } => {
                let destination = io.destination(entry_id)?;
                if io.hash(&destination.path).await? != destination.hash {
                    return Err(io.changed(vec![destination.path]));
                }
            }
            Write::Journal {
                entry_id,
                expected,
                pending,
                text,
            } => {
                io.journal(
                    entry_id,
                    expected.as_deref(),
                    pending.as_deref(),
                    paths.get(entry_id.as_str()).map(String::as_str),
                    *text,
                )
                .await?;
            }
            Write::Replace { entry_id, local } => io.replace(entry_id, *local).await?,
            Write::Install { entry_id } => io.install(entry_id).await?,
            Write::Preserve { entry_id } => {
                result.copies += u64::from(io.preserve(entry_id).await?)
            }
            Write::CommitMerge { entry_id } => io.commit_merge(entry_id).await?,
            Write::Upsert { row } => {
                io.upsert(row, paths.get(row.entry_id.as_str()).map(String::as_str))
                    .await?
            }
            Write::Clear { mutation_id } => io.clear_dirty(mutation_id).await?,
        }
    }
    Ok(result)
}
