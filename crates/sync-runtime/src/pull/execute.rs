use super::payload;
use super::{Application, AppliedFiles, Check, Conflict, FileEvent, Locks, Row, Write};
use crate::store::{EntryRow, Invalid, Mutation, Op, Query, RemoteRow, Tables, query, run};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use sync_platform::Content;

#[derive(serde::Deserialize)]
pub struct ExpectedFile {
    pub path: String,
    pub hash: Option<String>,
}

#[allow(async_fn_in_trait)]
pub trait Apply {
    type Tables: Tables;
    type Error: From<<Self::Tables as Tables>::Error>;

    type Content: payload::Host<Error = Self::Error>;
    type Recovery<'a>: crate::recovery::host::Host<
            Error = Self::Error,
            Bytes = <Self::Content as Content>::Bytes,
            Reservation = <Self::Content as Content>::Reservation,
            Transfer = <Self::Content as Content>::Transfer,
        >
    where
        Self: 'a;

    fn tables(&self) -> &Self::Tables;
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

    fn payload(&self, id: &str) -> Result<Rc<payload::Payload<Self::Content>>, Self::Error>;
    fn recovery_host<'a>(
        &'a self,
        check: Check<'a, Self::Error>,
    ) -> Result<Self::Recovery<'a>, Self::Error>;

    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
        check: Check<'_, Self::Error>,
    ) -> Result<(), Self::Error> {
        self.payload(id)?
            .journal(
                &self.recovery_host(check)?,
                id,
                expected,
                pending,
                local_path,
                text,
            )
            .await
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool, Self::Error>;
    fn destination(&self, id: &str) -> Result<ExpectedFile, Self::Error>;

    fn event_gate(&self) -> &crate::local::events::EventGate;
    fn event(&self, file: &FileEvent, status: crate::FileStatus<'_>) -> Result<(), Self::Error>;
    fn conflict(&self, event: &Conflict) -> Result<(), Self::Error>;

    fn changed(&self, paths: Vec<String>) -> Self::Error;
    fn notification_error(&self, error: Self::Error, notification: Self::Error) -> Self::Error;
    fn invalidate(&self);
    async fn cleanup(&self, id: &str) -> Result<(), Self::Error>;
    fn queued(&self) -> Result<(), Self::Error>;
}

struct EntrySnapshot<'a> {
    id: &'a str,
    remote: Option<RemoteRow>,
    local: Option<Row>,
}

struct Snapshot<'a> {
    entries: Vec<EntrySnapshot<'a>>,
    dirty: Vec<(&'a str, Option<Mutation>)>,
}

impl<'a> Snapshot<'a> {
    async fn capture<S: Tables>(store: &S, locks: &'a Locks) -> Result<Self, S::Error> {
        let mut entries = Vec::with_capacity(locks.entry_ids.len());
        for id in &locks.entry_ids {
            entries.push(EntrySnapshot {
                id,
                remote: query(store, Query::Remote(id.clone())).await?,
                local: query(store, Query::Local(id.clone())).await?,
            });
        }
        let mut seen = HashSet::new();
        let mut dirty = Vec::with_capacity(locks.dirty_entry_ids.len());
        for id in &locks.dirty_entry_ids {
            if seen.insert(id) {
                dirty.push((id.as_str(), mutation(store, id).await?));
            }
        }
        Ok(Self { entries, dirty })
    }

    async fn restore<S: Tables>(self, store: &S) -> Result<(), S::Error> {
        // Release every affected path before reclaiming any, including rename cycles.
        for entry in &self.entries {
            run(store, Op::ClearRemote(entry.id.into())).await?;
            run(store, Op::ClearLocal(entry.id.into())).await?;
        }
        for EntrySnapshot { id, remote, local } in self.entries {
            if remote.is_none() && local.is_none() && mutation(store, id).await?.is_none() {
                run(store, Op::Delete(id.into())).await?;
            }
            if let Some(row) = remote {
                run(store, Op::ApplyRemote(row)).await?;
            }
            if let Some(row) = local {
                run(store, Op::ApplyLocal(row)).await?;
            }
        }
        for (id, dirty) in self.dirty {
            if let Some(mutation) = dirty {
                run(
                    store,
                    Op::MarkDirty {
                        mutation,
                        require_base_blob: false,
                    },
                )
                .await?;
            } else {
                clear_current(store, id).await?;
            }
        }
        Ok(())
    }
}

async fn mutation<S: Tables>(store: &S, id: &str) -> Result<Option<Mutation>, S::Error> {
    query(store, Query::Dirty(id.into())).await
}

async fn clear_current<S: Tables>(store: &S, id: &str) -> Result<(), S::Error> {
    if let Some(row) = mutation(store, id).await? {
        run(store, Op::ClearMutation(row.mutation_id)).await?;
    }
    Ok(())
}

async fn upsert<S: Tables>(
    store: &S,
    row: &Row,
    local_path: Option<String>,
) -> Result<(), S::Error> {
    let entry = EntryRow {
        entry_id: row.entry_id.clone(),
        path: row.path.clone(),
        revision: row
            .revision
            .ok_or_else(|| Invalid("Missing pulled revision".into()))?,
        blob_id: row.blob_id.clone(),
        hash: row.hash.clone(),
        deleted: row.deleted,
        updated_at: row.updated_at,
        local_mtime: row.local_mtime,
        local_size: row.local_size,
    };
    run(
        store,
        Op::Upsert {
            entry,
            local_path,
            with_blob: false,
        },
    )
    .await?;
    Ok(())
}

// The caller owns the path and entry locks throughout revalidation, writes and rollback.
pub async fn execute<A: Apply>(
    io: &A,
    app: &Application,
    check: Check<'_, A::Error>,
) -> Result<AppliedFiles, A::Error> {
    let mut changed = Vec::new();
    for (path, expected) in &app.disk {
        if io.hash(path).await? != *expected {
            changed.push(path.clone());
        }
    }
    if !changed.is_empty() {
        return Err(io.changed(changed));
    }

    let snapshot = Snapshot::capture(io.tables(), &app.locks).await?;
    check("pull")?;
    for file in &app.files {
        io.event(file, crate::FileStatus::FileSyncStarted)?;
    }

    let result = async {
        let applied = {
            let _hold = io
                .event_gate()
                .hold(app.suppress.iter().map(String::as_str));
            writes(io, &app.writes, check).await?
        };
        for conflict in &app.collisions {
            io.conflict(conflict)?;
        }
        for file in &app.files {
            io.event(
                file,
                crate::FileStatus::FileSyncCompleted {
                    revision: file.revision,
                },
            )?;
        }
        Ok(applied)
    }
    .await;

    match result {
        Err(error) => {
            io.invalidate();
            let notification = app.files.iter().try_for_each(|file| {
                io.event(
                    file,
                    crate::FileStatus::FileSyncFailed {
                        reason: "apply_failed",
                    },
                )
            });
            snapshot.restore(io.tables()).await?;
            Err(match notification {
                Ok(()) => error,
                Err(notification) => io.notification_error(error, notification),
            })
        }
        Ok(applied) => {
            // A failed cleanup must be replayed without undoing the committed store updates.
            let cleanup = async {
                for id in &app.cleanup {
                    check("pull")?;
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

async fn writes<A: Apply>(
    io: &A,
    writes: &[Write],
    check: Check<'_, A::Error>,
) -> Result<AppliedFiles, A::Error> {
    let store = io.tables();
    let mut result = AppliedFiles::default();
    let mut paths = HashMap::new();
    // Admit the batch after start callbacks, which may reattach the store.
    // Keep dependent moves together once file names start changing.
    check("pull")?;
    for write in writes {
        match write {
            Write::Conflict { event, mutation_id } => {
                if let Some(path) = &event.conflict_path
                    && !io.conflict_copy(path).await?
                {
                    return Err(io.changed(vec![path.clone()]));
                }
                run(store, Op::ClearMutation(mutation_id.clone())).await?;
                io.conflict(event)?;
            }
            Write::Skip { row } => {
                if let Some(local) =
                    query::<_, Option<Row>>(store, Query::Local(row.entry_id.clone())).await?
                    && let Some(path) = local.path
                    && !path.is_empty()
                    && io.hidden(&path).await?
                {
                    run(store, Op::ClearLocal(row.entry_id.clone())).await?;
                }
                run(store, Op::RecordSkipped(row.clone())).await?;
            }
            Write::Supersede { entry_id, incoming } => {
                clear_current(store, entry_id).await?;
                run(store, Op::ClearLocal(entry_id.clone())).await?;
                if let Some(row) = incoming {
                    run(store, Op::RecordSkipped(row.clone())).await?;
                } else if let Some(mut row) =
                    query::<_, Option<RemoteRow>>(store, Query::Remote(entry_id.clone())).await?
                {
                    // Tombstones retain their historical path.
                    if !row.deleted {
                        row.path = None;
                    }
                    run(store, Op::ApplyRemote(row)).await?;
                }
            }
            Write::Remove { path } => result.deleted += u64::from(io.remove(path).await?),
            Write::Adopt {
                entry_id,
                mutation_id,
            } => {
                if let Some(id) = mutation_id {
                    run(store, Op::ClearMutation(id.clone())).await?;
                }
                run(store, Op::Delete(entry_id.clone())).await?;
            }
            Write::Release { row } => upsert(store, row, None).await?,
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
                    check,
                )
                .await?;
            }
            Write::Replace { entry_id, local } => {
                io.payload(entry_id)?
                    .blob(entry_id)?
                    .replace(&io.recovery_host(check)?, *local)
                    .await?
            }
            Write::Install { entry_id } => io.install(entry_id).await?,
            Write::Preserve { entry_id } => {
                let payload = io.payload(entry_id)?;
                result.copies += u64::from(
                    payload
                        .blob(entry_id)?
                        .preserve(&io.recovery_host(check)?, payload.reservation.clone())
                        .await?,
                )
            }
            Write::CommitMerge { entry_id } => {
                io.payload(entry_id)?
                    .blob(entry_id)?
                    .commit_merge(&io.recovery_host(check)?)
                    .await?
            }
            Write::Upsert { row } => {
                upsert(store, row, paths.get(row.entry_id.as_str()).cloned()).await?
            }
            Write::Clear { mutation_id } => {
                run(store, Op::ClearMutation(mutation_id.clone())).await?;
            }
        }
    }
    Ok(result)
}
