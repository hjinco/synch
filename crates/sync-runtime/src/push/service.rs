//! One drain owns its workers, timer and receipt. File handles retain the
//! adapter's reservations until the corresponding local commit has settled.
pub use super::driver::Deferral;
pub use super::run::{PushResult, Stale, StopReason};
use super::{
    Candidate, Completion,
    admission::Admission,
    blocked::{Reason, UploadBlock},
    commit::{Action, Publication, Reply, ServerRejection},
    driver::{Driver, Step},
    prepare,
    progress::Progress,
    queue::Dispatch,
    uploads::{PendingPut, ReadyContent},
};
use crate::blob::StoredBytes;
use futures_util::{
    FutureExt, StreamExt,
    future::{Either, LocalBoxFuture, select},
    stream::FuturesUnordered,
};
use std::{cell::RefCell, collections::HashMap, future::poll_fn, task::Poll};

pub enum Open {
    Deferred,
    Retry,
    Inspect(prepare::Input),
}

pub enum Staged {
    Cancelled,
    Pending(PendingPut),
    Ready(ReadyContent),
    Retry,
    Quota,
    /// The replacement mutation was already saved with its block reason.
    Blocked(Reason),
    /// The original mutation still needs to be marked under its entry lock.
    TooLarge {
        stored_bytes: StoredBytes,
    },
}

enum Outcome {
    Ready(Publication),
    Retry,
    Deferred,
    Blocked(Reason),
    Quota,
}

impl Outcome {
    fn completion(&self) -> Completion {
        match self {
            Self::Ready(_) => Completion::Ready,
            Self::Retry => Completion::Retry,
            Self::Deferred => Completion::Deferred,
            Self::Quota => Completion::Quota,
            Self::Blocked(_) => Completion::Blocked,
        }
    }
}

struct Page<F> {
    pub rows: Vec<(Candidate, F)>,
    pub deferred: Vec<String>,
}

// These futures borrow per-run resources and need no Send bound on Wasm.
#[allow(async_fn_in_trait)]
pub trait Upload {
    type File: Clone;
    type Error;
    fn invalid(message: &str) -> Self::Error;
    async fn authenticate(&self, file: &Self::File) -> Result<(), Self::Error>;
    fn mutation_id(&self, file: &Self::File) -> String;
    async fn open(&self, file: &Self::File) -> Result<Open, Self::Error>;
    async fn size(&self, file: &Self::File) -> Result<Option<StoredBytes>, Self::Error>;
    async fn block(&self, file: &Self::File, block: UploadBlock) -> Result<(), Self::Error>;
    async fn prepare(
        &self,
        file: &Self::File,
        plan: prepare::UploadPlan<'_>,
        admission: &Admission,
    ) -> Result<Staged, Self::Error>;
    async fn upload(&self, file: &Self::File, put: PendingPut) -> Result<Staged, Self::Error>;
    fn failed(&self, file: &Self::File, reason: &str) -> Result<(), Self::Error>;
    fn release(&self, file: &Self::File);
}

/// A prepared file travels with the exact request used to match its reply.
pub struct Submission<'a, F> {
    pub file: &'a F,
    pub(super) publication: &'a Publication,
}

#[allow(async_fn_in_trait)]
pub trait Commit: Upload {
    type Verification;
    async fn verify(
        &self,
        files: &[Submission<'_, Self::File>],
    ) -> Result<(Vec<Option<Deferral>>, Self::Verification), Self::Error>;
    async fn send(
        &self,
        files: &[Submission<'_, Self::File>],
        verification: Self::Verification,
    ) -> Result<Vec<Reply>, Self::Error>;
    fn forget(&self, id: &str) -> Result<(), Self::Error>;
    fn end_transfer(&self, file: &Self::File, accepted: bool) -> Result<(), Self::Error>;
    fn completed(&self, file: &Self::File, revision: u64) -> Result<(), Self::Error>;
    async fn persist(&self, accepted: &[(Self::File, u64)]) -> Result<(), Self::Error>;
    async fn repair(
        &self,
        file: &Self::File,
        error: &ServerRejection,
        action: Action,
    ) -> Result<bool, Self::Error>;
    async fn progress(&self, snapshot: crate::Progress) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait QueueIo: Upload {
    fn interrupted(&self) -> Result<bool, Self::Error>;
    fn memory_waiting(&self) -> Result<bool, Self::Error>;
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, Self::Error>;
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, Self::File)>, Self::Error>;
    async fn page(
        &self,
        exclude: Vec<String>,
        limit: usize,
    ) -> Result<Vec<(Candidate, Self::File)>, Self::Error>;
    fn delay(&self, ms: u32) -> LocalBoxFuture<'_, ()>;
    async fn still_pending(&self, file: &Self::File) -> Result<bool, Self::Error>;
    async fn checkpoint(&self, cursor: u64) -> Result<(), Self::Error>;
    fn stalled(&self) -> Self::Error;
}

// Marker positions correspond to the requested IDs. A short reply cannot
// establish that the remaining files are eligible for upload.
async fn markers<I: QueueIo>(io: &I, ids: &[String]) -> Result<Vec<bool>, I::Error> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let flags = io.markers(ids).await?;
    if flags.len() != ids.len() {
        return Err(I::invalid(
            "Deferred file lookup returned the wrong number of entries",
        ));
    }
    Ok(flags)
}

async fn read<I: QueueIo>(
    io: &I,
    priority: bool,
    ids: Vec<String>,
    limit: usize,
) -> Result<Page<I::File>, I::Error> {
    if priority {
        let mut rows = vec![];
        for id in ids {
            if !markers(io, std::slice::from_ref(&id)).await?[0]
                && let Some(row) = io.pending(&id).await?
            {
                rows.push(row);
            }
        }
        return Ok(Page {
            rows,
            deferred: vec![],
        });
    }
    let rows = io.page(ids, limit).await?;
    let entries: Vec<_> = rows
        .iter()
        .map(|(candidate, _)| candidate.entry_id.clone())
        .collect();
    let flags = markers(io, &entries).await?;
    let deferred = entries
        .into_iter()
        .zip(flags)
        .filter_map(|(id, skip)| skip.then_some(id))
        .collect();
    Ok(Page { rows, deferred })
}

mod batch;
use batch::{Batch, Pending, Work, commit};

type Job<'a, I> = LocalBoxFuture<
    'a,
    (
        String,
        <I as Upload>::File,
        Result<Work, <I as Upload>::Error>,
    ),
>;

struct Workers<'a, I: QueueIo> {
    io: &'a I,
    progress: &'a Progress,
    admission: &'a Admission,
    run: &'a RefCell<Driver>,
    waiting: HashMap<String, I::File>,
    prepared: HashMap<String, (I::File, Pending)>,
    ready: HashMap<String, (I::File, Outcome)>,
    jobs: FuturesUnordered<Job<'a, I>>,
    timer: Option<LocalBoxFuture<'a, ()>>,
    expired: bool,
    failure: Option<I::Error>,
}

impl<'a, I: QueueIo> Workers<'a, I> {
    fn start(&mut self) -> Result<(), I::Error> {
        let io = self.io;
        let progress = self.progress;
        let admission = self.admission;
        let interrupt = io.interrupted()?;
        let run = self.run;
        let dispatch = run.borrow_mut().dispatch(interrupt);
        for action in dispatch {
            let (Dispatch::Upload(id) | Dispatch::Release(id)) = &action;
            let (file, pending) = self
                .prepared
                .remove(id)
                .ok_or_else(|| I::invalid("Missing prepared upload"))?;
            match action {
                Dispatch::Upload(id) => self.jobs.push(
                    async move {
                        let result = batch::upload(io, run, &file, pending).await;
                        (id, file, result)
                    }
                    .boxed_local(),
                ),
                Dispatch::Release(_) => io.release(&file),
            }
        }
        for id in self.run.borrow_mut().workers(interrupt) {
            let file = self
                .waiting
                .remove(&id)
                .ok_or_else(|| I::invalid("Missing push candidate"))?;
            self.jobs.push(
                async move {
                    let result = batch::prepare(io, &id, &file, progress, admission).await;
                    (id, file, result)
                }
                .boxed_local(),
            );
        }
        Ok(())
    }

    async fn event(&mut self, can_commit: bool) -> Result<(), I::Error> {
        poll_fn(|cx| {
            if let Some(timer) = &mut self.timer
                && timer.as_mut().poll(cx).is_ready()
            {
                self.timer = None;
                self.expired = true;
                return Poll::Ready(Ok(()));
            }
            if !self.admission.stopped() && self.io.interrupted()? {
                self.admission.stop();
            }
            let Poll::Ready(Some((id, file, result))) = self.jobs.poll_next_unpin(cx) else {
                // Polling can queue a memory reservation without completing a job.
                // Only the outer driver can commit ready files to unblock it.
                if can_commit && !self.ready.is_empty() && self.io.memory_waiting()? {
                    return Poll::Ready(Ok(()));
                }
                return Poll::Pending;
            };
            match result {
                Ok(Work::Unopened) => self.run.borrow_mut().cancelled(&id).map_err(I::invalid)?,
                Ok(Work::Cancelled) => {
                    self.io.release(&file);
                    self.run.borrow_mut().cancelled(&id).map_err(I::invalid)?;
                }
                Ok(Work::Prepared(pending)) => {
                    self.prepared.insert(id.clone(), (file, pending));
                    self.run.borrow_mut().prepared(&id).map_err(I::invalid)?;
                }
                Ok(Work::Complete(outcome)) => {
                    let completion = outcome.completion();
                    self.ready.insert(id.clone(), (file, outcome));
                    self.run
                        .borrow_mut()
                        .ready(id, completion)
                        .map_err(I::invalid)?;
                    if self.timer.is_none() && !self.expired {
                        self.timer = Some(self.io.delay(100))
                    }
                }
                Err(e) => {
                    self.io.release(&file);
                    self.io.failed(&file, "prepare_failed")?;
                    return Poll::Ready(Err(e));
                }
            }
            Poll::Ready(self.start())
        })
        .await
    }

    // Keep replenishing workers while a store read or commit waits. Never
    // cancel an entered transaction or a JS promise on a sibling failure.
    async fn during<T>(
        &mut self,
        work: impl Future<Output = Result<T, I::Error>>,
    ) -> Result<T, I::Error> {
        let mut work = std::pin::pin!(work);
        loop {
            let error = match select(work.as_mut(), Box::pin(self.event(false))).await {
                Either::Left((result, _)) => return result,
                Either::Right((Ok(()), _)) => continue,
                Either::Right((Err(e), _)) => e,
            };
            self.failure = Some(error);
            self.release_queued();
            return work.await;
        }
    }
    fn release_queued(&mut self) {
        self.timer = None;
        for (_, (file, _)) in self.prepared.drain() {
            self.io.release(&file)
        }
        for (_, (file, _)) in self.ready.drain() {
            self.io.release(&file)
        }
    }
    async fn drain(&mut self) {
        // Joining a lazy future must not start a new request after failure.
        self.admission.stop();
        self.release_queued();
        self.waiting.clear();
        while let Some((_, file, result)) = self.jobs.next().await {
            if !matches!(result, Ok(Work::Unopened)) {
                self.io.release(&file)
            }
        }
    }
}

pub struct PushService {
    driver: Driver,
}
impl PushService {
    pub fn new(cursor: u64, priority: Vec<String>, workers: Option<usize>) -> Self {
        Self {
            driver: Driver::new(cursor, priority, workers),
        }
    }
    pub(super) fn admission(&self) -> std::rc::Rc<Admission> {
        self.driver.admission()
    }

    pub async fn push_pending<I: QueueIo + Commit>(
        self,
        io: &I,
        rescan: impl AsyncFn() -> Result<(), I::Error>,
    ) -> Result<PushResult, I::Error> {
        let admission = self.admission();
        let run = RefCell::new(self.driver);
        let progress = Progress::default();
        let mut workers = Workers {
            io,
            progress: &progress,
            admission: &admission,
            run: &run,
            waiting: HashMap::new(),
            prepared: HashMap::new(),
            ready: HashMap::new(),
            jobs: FuturesUnordered::new(),
            timer: None,
            expired: false,
            failure: None,
        };
        let mut restored = vec![];
        let result = async {
            loop {
                if let Some(error) = workers.failure.take() {
                    return Err(error);
                }
                let interrupt = io.interrupted()?;
                let pressure = !workers.ready.is_empty() && io.memory_waiting()?;
                let step = run
                    .borrow_mut()
                    .advance(interrupt, workers.expired, pressure)
                    .map_err(I::invalid)?;
                match step {
                    Step::Priority | Step::Regular => {
                        let (ids, limit) = {
                            let d = run.borrow();
                            (d.ids(), d.limit())
                        };
                        let page = workers
                            .during(read(io, step == Step::Priority, ids, limit))
                            .await?;
                        if workers.failure.is_some() {
                            continue;
                        }
                        let (headers, files): (Vec<_>, Vec<_>) = page
                            .rows
                            .into_iter()
                            .map(|(row, file)| {
                                let id = row.entry_id.clone();
                                (row, (id, file))
                            })
                            .unzip();
                        let interrupt = io.interrupted()?;
                        let selected = run
                            .borrow_mut()
                            .loaded(headers, page.deferred, interrupt)
                            .map_err(I::invalid)?;
                        for i in selected {
                            workers
                                .waiting
                                .insert(files[i].0.clone(), files[i].1.clone());
                        }
                        workers.start()?;
                    }
                    Step::Wait => workers.event(true).await?,
                    Step::Commit => {
                        workers.timer = None;
                        workers.expired = false;
                        let (ids, prefix) = {
                            let d = run.borrow();
                            (d.ids(), d.prefix())
                        };
                        let mut batch: Batch<I::File> = vec![];
                        for id in ids {
                            let (file, outcome) = workers
                                .ready
                                .remove(&id)
                                .ok_or_else(|| I::invalid("Missing prepared push file"))?;
                            batch.push((file, outcome));
                        }
                        let result = workers
                            .during(async {
                                commit(io, &run, &batch[..prefix], &mut restored, &progress)
                                    .await?;
                                io.progress(progress.snapshot()).await
                            })
                            .await;
                        for (file, _) in batch {
                            io.release(&file)
                        }
                        result?;
                    }
                    Step::Drain => workers.drain().await,
                    Step::Reconcile => {
                        rescan().await?;
                        for file in &restored {
                            if io.still_pending(file).await? {
                                return Err(io.stalled());
                            }
                        }
                    }
                    Step::Checkpoint => {
                        let cursor = run.borrow().checkpoint();
                        io.checkpoint(cursor).await?;
                    }
                    Step::Stalled => return Err(io.stalled()),
                    Step::Done => return Ok(()),
                }
            }
        }
        .await;
        workers.drain().await;
        drop(workers);
        result?;
        progress.seal();
        io.progress(progress.snapshot()).await?;
        Ok(run.into_inner().finish())
    }
}

#[cfg(test)]
mod tests;
