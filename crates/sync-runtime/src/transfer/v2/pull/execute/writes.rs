//! Execute the ordered effects while suppressing watcher events for this batch.
//! Track the first possible mutation even when a later precondition fails.
use super::{Apply, JournalPlan};
use crate::execution::effects::{self, Write as Attempt};
use crate::recovery::host::FileIo;
use crate::transfer::v2::pull::{
    Application, AppliedFiles, Check, Conflict, DiskExpectation, Write, alias,
};
use std::collections::HashMap;
use sync_resources::memory::Reservation;
use sync_trace::evidence::{
    Detail, Subject,
    legacy::{Legacy, Store},
    pull::Method,
};
use sync_vault_store::{EntryRow, Invalid, Op, RemoteRow, Row, Tables, query, read, run};

// A completed store operation can still be rolled back if a later
// precondition fails. Record that restoration independently.
pub(super) async fn saved<T, E>(
    scope: &sync_trace::Scope,
    subject: Subject<'_>,
    operation: Store,
    write: impl Future<Output = Result<T, E>>,
) -> Result<T, E> {
    let cause = scope.note(subject, || Detail::Legacy(Legacy::Store(operation)));
    let result = write.await;
    if cause.is_some() {
        scope.note(Subject::default().because(cause), || {
            Detail::Legacy(Legacy::Stored(effects::completion(&result)))
        });
    }
    result
}

async fn clear<S: Tables>(
    scope: &sync_trace::Scope,
    store: &S,
    subject: Subject<'_>,
    mutation: &str,
) -> Result<(), S::Error> {
    saved(
        scope,
        subject.with_edit(mutation),
        Store::Clear,
        run(store, Op::ClearMutation(mutation.into())),
    )
    .await
    .map(drop)
}

/// Only a guaranteed no-op before the first mutation can be retried in this window.
#[derive(Default)]
pub(super) struct WriteProgress {
    pub(super) started: bool,
    pub(super) captures: Vec<(String, String)>,
}

impl WriteProgress {
    fn begin(&mut self, write: &Write) {
        // Conditional operations mark progress after their preconditions pass.
        // Every other mutation may already have taken effect when the host fails.
        match write {
            Write::Verify { .. }
            | Write::Install { .. }
            | Write::Remove { .. }
            | Write::Conflict { .. }
            | Write::Replace { .. }
            | Write::Journal { .. } => (),
            _ => self.started = true,
        }
    }

    fn conditional<A: Apply>(
        &mut self,
        io: &A,
        path: &str,
        result: Result<bool, A::Error>,
    ) -> Result<(), A::Error> {
        if matches!(result, Ok(false)) {
            return Err(io.changed(vec![path.into()]));
        }
        self.started = true;
        result.map(drop)
    }

    async fn conflict<A: Apply>(
        &mut self,
        io: &A,
        scope: &sync_trace::Scope,
        store: &A::Tables,
        event: &Conflict,
        mutation_id: &str,
        existing_copy_hash: Option<&str>,
    ) -> Result<(), A::Error> {
        if let Some(path) = &event.conflict_path {
            if let Some(hash) = existing_copy_hash {
                if io.hash(path).await?.as_deref() != Some(hash)
                    || io.hash(&event.original_path).await?.as_deref() != Some(hash)
                {
                    return Err(io.changed(vec![event.original_path.clone(), path.clone()]));
                }
            } else {
                let write = Attempt::begin(
                    scope,
                    Subject::file(&event.entry_id)
                        .at(&event.original_path)
                        .with_edit(mutation_id),
                    Method::Copy,
                    Some(path),
                );
                self.conditional(io, path, write.conditional(io.conflict_copy(path).await))?;
            }
        }
        self.started = true;
        clear(scope, store, Subject::file(&event.entry_id), mutation_id).await?;
        if existing_copy_hash.is_none() {
            io.conflict(event)?;
        }
        Ok(())
    }

    pub(super) async fn write<A: Apply>(
        &mut self,
        io: &A,
        app: &Application,
        check: Check<'_, A::Error>,
    ) -> Result<AppliedFiles, A::Error> {
        let _hold = io
            .event_gate()
            .hold(app.suppress.iter().map(String::as_str));
        let store = io.tables();
        let scope = &app.trace;
        let begin = |id: &str, path: &str, method| {
            Attempt::begin(scope, Subject::file(id).at(path), method, None)
        };
        let mut result = AppliedFiles::default();
        let mut paths = HashMap::new();
        // Admit the batch after start callbacks, which may reattach the store.
        // Keep dependent moves together once file names start changing.
        check("pull")?;
        for write in &app.writes {
            self.begin(write);
            match write {
                Write::Conflict {
                    event,
                    mutation_id,
                    existing_copy_hash,
                } => {
                    self.conflict(
                        io,
                        scope,
                        store,
                        event,
                        mutation_id,
                        existing_copy_hash.as_deref(),
                    )
                    .await?;
                }
                Write::Skip { row } => {
                    saved(
                        scope,
                        Subject::file(&row.entry_id),
                        Store::Skip,
                        record_skipped(io, store, row),
                    )
                    .await?
                }
                Write::Supersede { entry_id, incoming } => {
                    saved(
                        scope,
                        Subject::file(entry_id),
                        Store::Supersede,
                        supersede(store, entry_id, incoming.as_ref()),
                    )
                    .await?;
                }
                Write::Remove { path, expected } => {
                    match expected {
                        DiskExpectation::Replica => (),
                        DiskExpectation::Absent if io.hash(path).await?.is_none() => continue,
                        DiskExpectation::Present(hash)
                            if io.hash(path).await?.as_ref() == Some(hash) => {}
                        _ => return Err(io.changed(vec![path.clone()])),
                    }
                    self.started = true;
                    let step = Attempt::begin(scope, Subject::path(path), Method::Remove, None);
                    result.deleted += u64::from(step.conditional(io.remove(path).await)?);
                }
                Write::Adopt {
                    entry_id,
                    mutation_id,
                } => {
                    if let Some(id) = mutation_id {
                        clear(scope, store, Subject::file(entry_id), id).await?;
                    }
                    saved(
                        scope,
                        Subject::file(entry_id),
                        Store::Adopt,
                        run(store, Op::Delete(entry_id.clone())),
                    )
                    .await?;
                }
                Write::Release { row } => {
                    saved(
                        scope,
                        Subject::file(&row.entry_id),
                        Store::Release,
                        upsert(store, row, None),
                    )
                    .await?
                }
                Write::Move {
                    entry_id,
                    from,
                    to,
                    alias,
                } => {
                    // A spelling change can be a no-op, or several
                    // successful directory changes before a file error.
                    let movement = |source: &str, target: &str| {
                        Attempt::begin(
                            scope,
                            Subject::file(entry_id).at(source),
                            Method::Move,
                            Some(target),
                        )
                    };
                    if *alias {
                        io.writable(from)?;
                        io.writable(to)?;
                        let path = alias::respell(
                            from,
                            to,
                            async |path| io.only_child(path).await,
                            async |from, to| {
                                movement(from, to).completed(io.respell(from, to).await)
                            },
                        )
                        .await?;
                        paths.insert(entry_id.as_str(), path);
                    } else {
                        movement(from, to).completed(io.move_file(from, to).await)?;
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
                    capture,
                    path,
                } => {
                    let operation = capture
                        .then(|| io.recovery_host(check)?.uuid())
                        .transpose()?;
                    let plan = JournalPlan {
                        trace: scope,
                        entry_id,
                        expected_hash: expected.as_deref(),
                        pending_mutation_id: pending.as_deref(),
                        local_path: paths.get(entry_id.as_str()).map(String::as_str),
                        text: *text,
                        capture_id: operation.as_deref(),
                    };
                    self.conditional(io, path, io.journal(plan, check).await)?;
                    if let Some(operation) = operation {
                        self.captures.push((entry_id.clone(), operation));
                    }
                }
                Write::Replace {
                    entry_id,
                    local,
                    path,
                } => {
                    let payload = io.payload(entry_id)?;
                    let step = begin(entry_id, path, Method::Replace);
                    let installed = payload
                        .reservation
                        .pin()?
                        .scope(
                            payload
                                .blob(entry_id)?
                                .replace(&io.recovery_host(check)?, *local),
                        )
                        .await;
                    self.conditional(io, path, step.conditional(installed))?;
                }
                Write::Install {
                    entry_id,
                    path,
                    expected,
                } => {
                    let step = begin(
                        entry_id,
                        path,
                        if matches!(expected, DiskExpectation::Present(_)) {
                            Method::Replace
                        } else {
                            Method::Create
                        },
                    );
                    self.conditional(
                        io,
                        path,
                        step.conditional(io.install(entry_id, expected).await),
                    )?;
                }
                Write::Preserve { entry_id } => {
                    let payload = io.payload(entry_id)?;
                    let step = Attempt::begin(scope, Subject::file(entry_id), Method::Copy, None);
                    result.copies += u64::from(
                        step.conditional(
                            payload
                                .reservation
                                .pin()?
                                .scope(payload.blob(entry_id)?.preserve(
                                    &io.recovery_host(check)?,
                                    payload.reservation.clone(),
                                ))
                                .await,
                        )?,
                    )
                }
                Write::CommitMerge { entry_id } => {
                    saved(
                        scope,
                        Subject::file(entry_id),
                        Store::CommitMerge,
                        io.payload(entry_id)?
                            .blob(entry_id)?
                            .commit_merge(&io.recovery_host(check)?),
                    )
                    .await?
                }
                Write::Upsert { row } => {
                    saved(
                        scope,
                        Subject::file(&row.entry_id),
                        Store::Upsert,
                        upsert(store, row, paths.get(row.entry_id.as_str()).cloned()),
                    )
                    .await?
                }
                Write::Clear { mutation_id, .. } => {
                    clear(scope, store, Subject::default(), mutation_id).await?;
                }
            }
        }
        Ok(result)
    }
}

async fn record_skipped<A: Apply>(
    io: &A,
    store: &A::Tables,
    row: &RemoteRow,
) -> Result<(), A::Error> {
    if let Some(local) = query(store, read::local(row.entry_id.clone())).await?
        && let Some(path) = local.path
        && !path.is_empty()
        && io.hidden(&path).await?
    {
        run(store, Op::ClearLocal(row.entry_id.clone())).await?;
    }
    run(store, Op::RecordSkipped(row.clone())).await?;
    Ok(())
}

async fn supersede<S: Tables>(
    store: &S,
    entry_id: &str,
    incoming: Option<&RemoteRow>,
) -> Result<(), S::Error> {
    let dirty = query(store, read::dirty(entry_id.into())).await?;
    if let Some(row) = dirty {
        run(store, Op::ClearMutation(row.mutation_id)).await?;
    }
    run(store, Op::ClearLocal(entry_id.into())).await?;
    if let Some(row) = incoming {
        run(store, Op::RecordSkipped(row.clone())).await?;
    } else if let Some(mut row) = query(store, read::remote(entry_id.into())).await? {
        // Tombstones retain their historical path.
        if !row.deleted {
            row.path = None;
        }
        run(store, Op::ApplyRemote(row)).await?;
    }
    Ok(())
}

async fn upsert<S: Tables>(
    store: &S,
    row: &Row,
    local_path: Option<String>,
) -> Result<(), S::Error> {
    let entry = EntryRow {
        v3: None,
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
