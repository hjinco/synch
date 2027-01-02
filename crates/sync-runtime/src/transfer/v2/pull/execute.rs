//! Apply one locked batch. Store restoration stops at the commit boundary.
mod writes;

use self::writes::WriteProgress;
use super::{
    Application, AppliedFiles, ApplyFailure, Check, Conflict, DiskExpectation, FileEvent, Locks,
    application::Observation, payload,
};
use crate::recovery::host::{FileIo, WriteGuard};
use std::rc::Rc;
use sync_vault_store::{Invalid, Lookup, Op, Record, Tables, run};

#[derive(serde::Deserialize)]
pub struct ExpectedFile {
    pub path: String,
    pub hash: Option<String>,
}

/// Inputs for a journaled download after earlier moves in the batch have
/// resolved the physical spelling of the destination.
pub struct JournalPlan<'a> {
    pub trace: &'a sync_trace::Scope,
    pub entry_id: &'a str,
    pub expected_hash: Option<&'a str>,
    pub pending_mutation_id: Option<&'a str>,
    pub local_path: Option<&'a str>,
    pub text: bool,
    pub capture_id: Option<&'a str>,
}

#[allow(async_fn_in_trait)]
pub trait Apply {
    type Tables: Tables;
    type Error: From<<Self::Tables as Tables>::Error>;

    type Content: payload::Host<Error = Self::Error>;
    type Recovery<'a>: payload::RecoveryFor<Self::Content>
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
        plan: JournalPlan<'_>,
        check: Check<'_, Self::Error>,
    ) -> Result<bool, Self::Error> {
        self.payload(plan.entry_id)?
            .journal(&self.recovery_host(check)?, plan)
            .await
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool, Self::Error>;
    fn destination(&self, id: &str) -> Result<ExpectedFile, Self::Error>;

    fn event_gate(&self) -> &crate::local::events::EventGate;
    fn event(
        &self,
        file: &FileEvent,
        status: crate::transfer::events::FileStatus<'_>,
    ) -> Result<(), Self::Error>;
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
    let rows = sync_vault_store::read_checked(store, &lookups).await?;
    locks
        .entry_ids
        .iter()
        .zip(rows)
        .map(|(id, mut rows)| {
            if rows.len() > 1 || rows.first().is_some_and(|r| r.entry_id != *id) {
                return Err(Invalid("Unexpected pull snapshot entry".into()).into());
            }
            if rows.first().is_some_and(Record::has_v3) {
                return Err(Invalid("Cannot apply a legacy pull over v3 state".into()).into());
            }
            Ok(rows.pop())
        })
        .collect()
}

// The caller owns the path and entry locks throughout revalidation, writes and rollback.
pub async fn execute<A: Apply>(
    io: &A,
    app: &Application,
    check: Check<'_, A::Error>,
) -> Result<AppliedFiles, ApplyFailure<A::Error>> {
    let snapshot = begin(io, app, check)
        .await
        .map_err(ApplyFailure::BeforeWrite)?;
    let mut progress = WriteProgress::default();
    let applied = match apply(io, app, check, &mut progress).await {
        Ok(files) => files,
        Err(error) => return Err(abort(io, app, progress, snapshot, error).await),
    };

    // Cleanup can be replayed. Never restore the snapshot after commit.
    cleanup(io, app, check, progress.captures)
        .await
        .map_err(|error| {
            io.invalidate();
            ApplyFailure::AfterCommit(error)
        })?;
    Ok(applied)
}

async fn begin<A: Apply>(
    io: &A,
    app: &Application,
    check: Check<'_, A::Error>,
) -> Result<Vec<Option<Record>>, A::Error> {
    let snapshot = snapshot(io.tables(), &app.locks).await?;
    check("pull")?;
    for file in &app.files {
        io.event(file, crate::transfer::events::FileStatus::FileSyncStarted)?;
    }
    Ok(snapshot)
}

async fn apply<A: Apply>(
    io: &A,
    app: &Application,
    check: Check<'_, A::Error>,
    progress: &mut WriteProgress,
) -> Result<AppliedFiles, A::Error> {
    // Start notifications may synchronously save a file or replace the vault.
    check("pull")?;
    let mut changed = Vec::new();
    for (path, expected) in &app.disk {
        if !matches!(expected, Observation::Hash(hash) if io.hash(path).await? == *hash) {
            changed.push(path.clone());
        }
    }
    if !changed.is_empty() {
        return Err(io.changed(changed));
    }

    let applied = progress.write(io, app, check).await?;
    for conflict in &app.collisions {
        io.conflict(conflict)?;
    }
    for file in &app.files {
        io.event(
            file,
            crate::transfer::events::FileStatus::FileSyncCompleted {
                revision: file.revision,
            },
        )?;
    }
    Ok(applied)
}

async fn abort<A: Apply>(
    io: &A,
    app: &Application,
    progress: WriteProgress,
    snapshot: Vec<Option<Record>>,
    error: A::Error,
) -> ApplyFailure<A::Error> {
    io.invalidate();
    let notification = app.files.iter().try_for_each(|file| {
        io.event(
            file,
            crate::transfer::events::FileStatus::FileSyncFailed {
                reason: "apply_failed",
            },
        )
    });
    if progress.started {
        // Restore the store only. Recovery owns any partial changes to vault files.
        let rows = app.locks.entry_ids.iter().cloned().zip(snapshot).collect();
        if let Err(error) = writes::saved(
            &app.trace,
            sync_trace::evidence::Subject::default(),
            sync_trace::evidence::legacy::Store::Rollback,
            run(io.tables(), Op::Restore(rows)),
        )
        .await
        {
            return ApplyFailure::Interrupted(error.into());
        }
    }
    let error = match notification {
        Ok(()) => error,
        Err(notification) => io.notification_error(error, notification),
    };
    if progress.started {
        ApplyFailure::Interrupted(error)
    } else {
        ApplyFailure::BeforeWrite(error)
    }
}

async fn cleanup<A: Apply>(
    io: &A,
    app: &Application,
    check: Check<'_, A::Error>,
    captures: Vec<(String, String)>,
) -> Result<(), A::Error> {
    use sync_resources::memory::Reservation;
    for (entry, operation) in captures {
        // Cleanup rechecks the private files after the database commit.
        // A cancelled host promise must keep the batch reservation alive.
        let payload = io.payload(&entry)?;
        let host = io.recovery_host(check)?;
        payload
            .reservation
            .pin()?
            .scope(
                host.for_write()?
                    .finish_replacement(&operation, payload.verification_limit),
            )
            .await?;
    }
    for id in &app.cleanup {
        check("pull")?;
        io.cleanup(id).await?;
    }
    if app.queued {
        io.queued()?;
    }
    Ok(())
}
