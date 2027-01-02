use super::run::Totals;
use crate::execution::coordinator::{self, Watch};

pub(crate) struct Owners<'a, I>(pub(crate) &'a I);
impl<I: Preparation> coordinator::Store for Owners<'_, I> {
    type Error = I::Error;
    async fn owner(&self, path: &str) -> Result<Option<String>, Self::Error> {
        Ok(self.0.owner(path).await?.map(|row| row.entry_id))
    }
    async fn path(&self, id: &str) -> Result<Option<String>, Self::Error> {
        Ok(self.0.entry(id).await?.and_then(|row| row.path))
    }
    fn stale(&self) -> Self::Error {
        self.0.stale()
    }
    fn changed(&self, error: &Self::Error) -> bool {
        self.0.local_failure(error) != LocalFailure::Other
    }
}
use super::{service::Work, *};
use futures_util::{StreamExt, stream::FuturesUnordered};
use std::{
    cell::Cell,
    collections::{BTreeMap, HashSet},
    future::poll_fn,
    task::Poll,
};

struct Reservation<'a, I: Workspace>(&'a I, usize);
impl<I: Workspace> Drop for Reservation<'_, I> {
    fn drop(&mut self) {
        self.0.release(self.1)
    }
}
enum Prepared {
    Apply(Box<Application>),
    Replan,
    Defer,
}

struct Ready<'a, I: Workspace> {
    _reservation: Reservation<'a, I>,
    ids: Vec<String>,
    count: u64,
    application: Prepared,
}

impl<I: Preparation> PullService<'_, I> {
    // Hash only after observe_pull acquires the path lock. A notification
    // can enqueue another edit, so release the lock before calling the host.
    pub(super) async fn record_edits(&self, slot: usize, paths: &[String]) -> Result<(), I::Error> {
        for path in paths {
            let queued = crate::local::events::observe_pull(
                self.coordinator.clone(),
                Owners(self.io),
                self.io.local_events()?,
                path.clone(),
                self.io.hash(slot, path),
                || self.check_pull(),
            )
            .await?;
            if queued {
                self.check_pull()?;
                self.io.local_queued()?;
            }
        }
        Ok(())
    }
}
impl<I: Workspace> PullService<'_, I> {
    pub(super) async fn window(
        &self,
        selection: &mut DeferredFiles,
        items: Vec<Entry>,
        last: bool,
        work: &mut Work,
    ) -> Result<(Totals, Vec<Entry>), I::Error> {
        let io = self.io;
        let mut completed = HashSet::new();
        let mut totals = Totals::default();
        work.completed
            .extend(items.iter().filter(|e| e.context_only).map(Entry::key));
        let items = if self.options.selection {
            selection
                .filter(io, items, &mut completed, &mut work.completed, self.check)
                .await?
        } else {
            items
        };
        let mut deferred = vec![];
        if !items.is_empty() {
            for attempt in 0..3 {
                if !self.options.read_only {
                    self.recover_writes().await?
                }
                self.reset_claims();
                let watch = self.coordinator.watch();
                let result = async {
                    let (batches, mut deferred) = self
                        .plan(selection, &items, last, &completed)
                        .await
                        .map_err(ApplyFailure::BeforeWrite)?;
                    // Keep the content read and install futures off the enclosing
                    // history and sync stacks. Allocate once per window attempt.
                    let held = Box::pin(self.execute(&watch, batches, &mut completed, &mut totals))
                        .await?;
                    // Keep dependent paths together and pin the cursor at the
                    // first gap, just as for an unresolved move.
                    if !held.is_empty() {
                        deferred.extend(items.iter().filter(|e| held.contains(e.id())).cloned());
                        deferred.sort_by_key(|e| e.state.updated_seq);
                    }
                    Ok(deferred)
                }
                .await;
                match result {
                    Ok(rest) => {
                        deferred = rest;
                        break;
                    }
                    Err(ApplyFailure::BeforeWrite(e))
                        if attempt < 2 && io.local_failure(&e) != LocalFailure::Other =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e.into_error()),
                }
            }
        }
        // Remove markers only after every allowed write succeeds.
        if self.options.selection {
            selection.finish(io, &completed, self.check).await?
        }
        work.completed.extend(
            items
                .iter()
                .filter(|e| completed.contains(e.id()))
                .map(Entry::key),
        );
        Ok((totals, deferred))
    }

    fn defer_snapshot(&self, error: &I::Error) -> bool {
        !self.options.read_only && self.io.local_failure(error) == LocalFailure::Snapshot
    }

    async fn start(
        &self,
        slot: usize,
        batch: Batch,
        estimate: preparation::BatchCost,
        stop: &Cell<bool>,
    ) -> Result<Option<Ready<'_, I>>, I::Error> {
        let io = self.io;
        match estimate {
            preparation::BatchCost::Snapshot {
                bytes,
                verification_limit,
            } => io.reserve_snapshot(slot, bytes, verification_limit).await?,
            preparation::BatchCost::Standard(bytes) => io.reserve(slot, bytes).await?,
        }
        let reservation = Reservation(io, slot);
        if stop.get() {
            return Ok(None);
        }
        let files = batch
            .plans
            .iter()
            .map(|p| p.item.event(None))
            .collect::<Vec<_>>();
        let count = (batch.plans.len() + batch.superseded.len()) as u64;
        let ids = batch
            .plans
            .iter()
            .map(|p| &p.item)
            .chain(&batch.superseded)
            .chain(&batch.skipped)
            .map(|e| e.id().into())
            .collect();
        let application = match self.prepare(slot, batch).await {
            Ok(Some(mut application)) => {
                if self.coordinator.trace().enabled() {
                    application.trace = self.coordinator.trace().clone();
                }
                Prepared::Apply(Box::new(application))
            }
            Ok(None) => Prepared::Replan,
            Err(e) if self.defer_snapshot(&e) => Prepared::Defer,
            Err(e) => {
                // A local edit invalidates preparation and triggers replanning.
                if io.local_failure(&e) != LocalFailure::FilesChanged {
                    for file in &files {
                        io.failed(file, "prepare_failed")?;
                    }
                }
                return Err(e);
            }
        };
        Ok(Some(Ready {
            _reservation: reservation,
            ids,
            count,
            application,
        }))
    }

    /// Hold the entry and path locks through commit or rollback. Recording
    /// a concurrent edit needs the same locks, so do that after releasing them.
    async fn apply_locked(
        &self,
        watch: &Watch,
        slot: usize,
        application: &Application,
    ) -> Result<AppliedFiles, ApplyFailure<I::Error>> {
        let guard = watch
            .request(application.locks.resources())
            .resolve(&Owners(self.io))
            .await
            .map_err(ApplyFailure::BeforeWrite)?;
        self.check_pull().map_err(ApplyFailure::BeforeWrite)?;
        use sync_trace::evidence::{
            Detail, Subject,
            legacy::{Applied, Legacy},
        };
        let cause = application
            .trace
            .note(Subject::default(), || Detail::Legacy(Legacy::Apply));
        let result = self.io.apply(slot, application, self.check).await;
        application
            .trace
            .note(Subject::default().because(cause), || {
                Detail::Legacy(Legacy::Applied(match &result {
                    Ok(_) => Applied::Complete,
                    Err(ApplyFailure::BeforeWrite(_)) => Applied::BeforeWrite,
                    Err(ApplyFailure::Interrupted(_)) => Applied::Interrupted,
                    Err(ApplyFailure::AfterCommit(_)) => Applied::AfterCommit,
                }))
            });
        drop(guard);
        if let Err(ApplyFailure::BeforeWrite(error)) = &result
            && self.io.local_failure(error) == LocalFailure::FilesChanged
        {
            let paths = self
                .io
                .changed_paths(error)
                .map_err(ApplyFailure::BeforeWrite)?;
            self.record_edits(slot, &paths)
                .await
                .map_err(ApplyFailure::BeforeWrite)?;
        }
        result
    }

    // Poll preparation while applying in manifest order. A completed reservation
    // still counts toward the cap until the write finishes. On failure drop ready
    // payloads immediately so blocked reservations can drain without deadlocking.
    async fn execute<'a>(
        &'a self,
        watch: &Watch,
        batches: Vec<Batch>,
        completed: &mut HashSet<String>,
        totals: &mut Totals,
    ) -> Result<HashSet<String>, ApplyFailure<I::Error>> {
        let mut held = HashSet::new();
        let mut queue = vec![];
        for batch in batches {
            let estimate = self
                .estimate(&batch)
                .await
                .map_err(ApplyFailure::BeforeWrite)?;
            queue.push((batch, estimate))
        }
        let mut queue = queue.into_iter().enumerate();
        let stop = Cell::new(false);
        let mut jobs = FuturesUnordered::new();
        let mut ready = BTreeMap::new();
        let mut next = 0;
        let mut replan = false;
        let mut failure = None;
        loop {
            while jobs.len() + ready.len() < self.options.concurrency.max(1) {
                let Some((slot, (batch, estimate))) = queue.next() else {
                    break;
                };
                let stop = &stop;
                jobs.push(async move { (slot, self.start(slot, batch, estimate, stop).await) });
            }
            if jobs.is_empty() && ready.is_empty() {
                break;
            }
            let mut collect =
                |cx: &mut std::task::Context<'_>,
                 ready: &mut BTreeMap<usize, Ready<'a, I>>,
                 failure: &mut Option<ApplyFailure<I::Error>>| {
                    while let Poll::Ready(Some((slot, result))) = jobs.poll_next_unpin(cx) {
                        match result {
                            Ok(Some(item)) => {
                                ready.insert(slot, item);
                            }
                            Ok(None) => (),
                            Err(error) => {
                                stop.set(true);
                                failure.get_or_insert(ApplyFailure::BeforeWrite(error));
                            }
                        }
                    }
                };
            // Observe every already-settled failure before starting another write.
            poll_fn(|cx| {
                collect(cx, &mut ready, &mut failure);
                if failure.is_some() || ready.contains_key(&next) {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
            .await;
            if failure.is_some() {
                break;
            }
            let item = ready.remove(&next).expect("ordered result");
            let slot = next;
            next += 1;
            let application = match &item.application {
                Prepared::Apply(application) => application,
                Prepared::Replan => {
                    replan = true;
                    continue;
                }
                Prepared::Defer => {
                    held.extend(item.ids);
                    continue;
                }
            };
            let mut apply = std::pin::pin!(self.apply_locked(watch, slot, application));
            let result = poll_fn(|cx| {
                collect(cx, &mut ready, &mut failure);
                apply.as_mut().poll(cx)
            })
            .await;
            match result {
                Ok(files) => {
                    totals.entries_applied += item.count;
                    totals.files_written += application.written;
                    totals.files_deleted += files.deleted;
                    totals.conflicts_created += application.conflicts + files.copies;
                    completed.extend(item.ids);
                }
                // An interrupted write must still go through journal recovery.
                Err(ApplyFailure::BeforeWrite(error)) if self.defer_snapshot(&error) => {
                    held.extend(item.ids);
                }
                Err(error) => failure = Some(error),
            }
            if failure.is_some() {
                break;
            }
        }
        stop.set(true);
        drop(ready);
        while let Some(result) = jobs.next().await {
            drop(result)
        }
        if let Some(error) = failure {
            return Err(error);
        }
        if replan {
            return Err(ApplyFailure::BeforeWrite(self.io.stale()));
        }
        Ok(held)
    }
}
