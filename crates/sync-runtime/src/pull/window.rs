use super::run::Totals;
use crate::coordinator::{self, Resources, Watch};

pub(crate) struct Owners<'a, I>(pub(crate) &'a I);
impl<I: Workspace> coordinator::Store for Owners<'_, I> {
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
use super::{selection::Selection, service::Work, *};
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
struct Ready<'a, I: Workspace> {
    _reservation: Reservation<'a, I>,
    ids: Vec<String>,
    count: u64,
    application: Option<Application>,
}

impl<I: Workspace> PullService<'_, I> {
    // Hash only after observe_pull acquires the path lock. A notification
    // can enqueue another edit, so release the lock before calling the host.
    pub(super) async fn record_edits(&self, slot: usize, paths: &[String]) -> Result<(), I::Error> {
        for path in paths {
            let queued = crate::local::events::observe_pull(
                self.coordinator.clone(),
                Owners(self.io),
                self.io.local_events()?,
                path.clone(),
                async {
                    let hash = self.io.hash(slot, path).await?;
                    self.check_pull()?;
                    Ok(hash)
                },
            )
            .await?;
            if queued {
                self.io.local_queued()?;
            }
        }
        Ok(())
    }

    pub(super) async fn window(
        &self,
        selection: &mut Selection,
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
                    let (batches, deferred) =
                        self.plan(selection, &items, last, &completed).await?;
                    self.execute(&watch, batches, &mut completed, &mut totals)
                        .await?;
                    Ok(deferred)
                }
                .await;
                match result {
                    Ok(rest) => {
                        deferred = rest;
                        break;
                    }
                    Err(e) if attempt < 2 && io.local_failure(&e) != LocalFailure::Other => {
                        continue;
                    }
                    Err(e) => return Err(e),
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

    async fn start(
        &self,
        slot: usize,
        batch: Batch,
        estimate: f64,
        stop: &Cell<bool>,
    ) -> Result<Option<Ready<'_, I>>, I::Error> {
        let io = self.io;
        io.reserve(slot, estimate).await?;
        let reservation = Reservation(io, slot);
        if stop.get() {
            return Ok(None);
        }
        let files = batch
            .plans
            .iter()
            .map(|p| p.event(true))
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
            Ok(a) => a,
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

    // Poll preparation while applying in manifest order. A completed reservation
    // still counts toward the cap until the write finishes. On failure drop ready
    // payloads immediately so blocked reservations can drain without deadlocking.
    async fn execute<'a>(
        &'a self,
        watch: &Watch,
        batches: Vec<Batch>,
        completed: &mut HashSet<String>,
        totals: &mut Totals,
    ) -> Result<(), I::Error> {
        let mut queue = vec![];
        for batch in batches {
            let estimate = self.estimate(&batch).await?;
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
            let mut collect = |cx: &mut std::task::Context<'_>,
                               ready: &mut BTreeMap<usize, Ready<'a, I>>,
                               failure: &mut Option<I::Error>| {
                while let Poll::Ready(Some((slot, result))) = jobs.poll_next_unpin(cx) {
                    match result {
                        Ok(Some(item)) => {
                            ready.insert(slot, item);
                        }
                        Ok(None) => (),
                        Err(error) => {
                            stop.set(true);
                            failure.get_or_insert(error);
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
            let Some(ref application) = item.application else {
                replan = true;
                continue;
            };
            let mut apply = std::pin::pin!(async {
                let locks = &application.locks;
                let resources = Resources {
                    entries: locks
                        .entry_ids
                        .iter()
                        .chain(&locks.dirty_entry_ids)
                        .cloned()
                        .collect(),
                    paths: locks.paths.clone(),
                };
                let guard = watch.request(resources).resolve(&Owners(self.io)).await?;
                self.check_pull()?;
                let result = self.io.apply(slot, application, self.check).await;
                // Recording a concurrent local edit takes the same path lock.
                drop(guard);
                if let Err(error) = &result
                    && self.io.local_failure(error) == LocalFailure::FilesChanged
                {
                    let paths = self.io.changed_paths(error)?;
                    self.record_edits(slot, &paths).await?;
                }
                result
            });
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
            return Err(self.io.stale());
        }
        Ok(())
    }
}
