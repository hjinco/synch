use super::payload;
use super::{
    Application, AppliedFiles, ApplyFailure, Check, Conflict, DiskExpectation, FileEvent, Locks,
    Row, Write,
};
use crate::store::{
    EntryRow, Invalid, Lookup, Mutation, Op, Query, Record, RemoteRow, Tables, query, run,
};
use crate::vault::VaultContent;
use std::collections::HashMap;
use std::rc::Rc;
use sync_content::ports::{Hash, Stages};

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
            Bytes = <Self::Content as Hash>::Bytes,
            Reservation = <Self::Content as VaultContent>::Reservation,
            Transfer = <Self::Content as Stages<Self::Error>>::Transfer,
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
    async fn install(&self, id: &str, expected: &DiskExpectation) -> Result<bool, Self::Error>;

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
    ) -> Result<bool, Self::Error> {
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

// The base of a pending edit can differ from its remote row. Restore the
// exact locked records together so path swaps and progress counts are atomic.
async fn snapshot<S: Tables>(store: &S, locks: &Locks) -> Result<Vec<Option<Record>>, S::Error> {
    let lookups: Vec<_> = locks.entry_ids.iter().cloned().map(Lookup::Id).collect();
    let rows = crate::store::read_checked(store, &lookups).await?;
    locks
        .entry_ids
        .iter()
        .zip(rows)
        .map(|(id, mut rows)| {
            if rows.len() > 1 || rows.first().is_some_and(|r| r.entry_id != *id) {
                return Err(Invalid("Unexpected pull snapshot entry".into()).into());
            }
            Ok(rows.pop())
        })
        .collect()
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
) -> Result<AppliedFiles, ApplyFailure<A::Error>> {
    let snapshot = async {
        let snapshot = snapshot(io.tables(), &app.locks).await?;
        check("pull")?;
        for file in &app.files {
            io.event(file, crate::FileStatus::FileSyncStarted)?;
        }
        Ok(snapshot)
    }
    .await
    .map_err(ApplyFailure::BeforeWrite)?;

    let mut progress = WriteProgress { started: false };
    let result = async {
        // Start notifications may synchronously save a file or replace the vault.
        check("pull")?;
        let mut changed = Vec::new();
        for (path, expected) in &app.disk {
            if !matches!(expected, super::application::Observation::Hash(hash) if io.hash(path).await? == *hash) {
                changed.push(path.clone());
            }
        }
        if !changed.is_empty() {
            return Err(io.changed(changed));
        }

        let applied = {
            let _hold = io
                .event_gate()
                .hold(app.suppress.iter().map(String::as_str));
            writes(io, &app.writes, check, &mut progress).await?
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
            if progress.started {
                let rows = app.locks.entry_ids.iter().cloned().zip(snapshot).collect();
                run(io.tables(), Op::Restore(rows))
                    .await
                    .map_err(|e| ApplyFailure::Interrupted(e.into()))?;
            }
            let error = match notification {
                Ok(()) => error,
                Err(notification) => io.notification_error(error, notification),
            };
            Err(if progress.started {
                ApplyFailure::Interrupted(error)
            } else {
                ApplyFailure::BeforeWrite(error)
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
            cleanup.map_err(ApplyFailure::AfterCommit)
        }
    }
}

/// A negative conditional result guarantees that the vault was unchanged.
struct WriteProgress {
    started: bool,
}
impl WriteProgress {
    fn conditional<E>(
        &mut self,
        result: Result<bool, E>,
        collision: impl FnOnce() -> E,
    ) -> Result<(), E> {
        if matches!(result, Ok(false)) {
            return Err(collision());
        }
        // An error from the host may follow a partial write.
        self.started = true;
        result.map(drop)
    }
}

async fn writes<A: Apply>(
    io: &A,
    writes: &[Write],
    check: Check<'_, A::Error>,
    progress: &mut WriteProgress,
) -> Result<AppliedFiles, A::Error> {
    let store = io.tables();
    let mut result = AppliedFiles::default();
    let mut paths = HashMap::new();
    // Admit the batch after start callbacks, which may reattach the store.
    // Keep dependent moves together once file names start changing.
    check("pull")?;
    for write in writes {
        // A rejected conditional creation or read-only verification has no
        // effect of its own. Keep any earlier mutation visible to the caller.
        if !matches!(
            write,
            Write::Verify { .. }
                | Write::Install { .. }
                | Write::Remove { .. }
                | Write::Conflict { .. }
                | Write::Replace { .. }
                | Write::Journal { .. }
        ) {
            progress.started = true;
        }
        match write {
            Write::Conflict {
                event,
                mutation_id,
                existing_copy_hash,
            } => {
                if let Some(path) = &event.conflict_path {
                    if let Some(hash) = existing_copy_hash {
                        if io.hash(path).await?.as_ref() != Some(hash)
                            || io.hash(&event.original_path).await?.as_ref() != Some(hash)
                        {
                            return Err(io.changed(vec![event.original_path.clone(), path.clone()]));
                        }
                    } else {
                        progress.conditional(io.conflict_copy(path).await, || {
                            io.changed(vec![path.clone()])
                        })?;
                    }
                }
                progress.started = true;
                run(store, Op::ClearMutation(mutation_id.clone())).await?;
                if existing_copy_hash.is_none() {
                    io.conflict(event)?;
                }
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
            Write::Remove { path, expected } => {
                match expected {
                    DiskExpectation::Replica => (),
                    DiskExpectation::Absent if io.hash(path).await?.is_none() => continue,
                    DiskExpectation::Present(hash)
                        if io.hash(path).await?.as_ref() == Some(hash) =>
                    {
                        ()
                    }
                    _ => return Err(io.changed(vec![path.clone()])),
                }
                progress.started = true;
                result.deleted += u64::from(io.remove(path).await?);
            }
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
            Write::Verify { entry_id, .. } => {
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
                path,
            } => {
                let installed = io
                    .journal(
                        entry_id,
                        expected.as_deref(),
                        pending.as_deref(),
                        paths.get(entry_id.as_str()).map(String::as_str),
                        *text,
                        check,
                    )
                    .await;
                progress.conditional(installed, || io.changed(vec![path.clone()]))?;
            }
            Write::Replace {
                entry_id,
                local,
                path,
            } => {
                let installed = io
                    .payload(entry_id)?
                    .blob(entry_id)?
                    .replace(&io.recovery_host(check)?, *local)
                    .await;
                progress.conditional(installed, || io.changed(vec![path.clone()]))?;
            }
            Write::Install {
                entry_id,
                path,
                expected,
            } => {
                progress.conditional(io.install(entry_id, expected).await, || {
                    io.changed(vec![path.clone()])
                })?;
            }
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
            Write::Clear { mutation_id, .. } => {
                run(store, Op::ClearMutation(mutation_id.clone())).await?;
            }
        }
    }
    Ok(result)
}
