//! Own the active and queued scan requests until callers receive the same result.
use super::{ApplicationHost, Event, Source, SyncRuntime};
use crate::{
    SessionStore,
    driver::{
        connection::{Change, Socket},
        queue::SerialQueue,
    },
    execution::OnDrop,
};
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};
use sync_core::planner::control::scan::{Request as ScanRequest, TransferRequest};

// Hold the first ticket until the caller publishes its result. Followers wait
// for that same result, including errors from the host's error reporter.
pub(super) struct Job<E> {
    pub(super) epoch: u64,
    pub(super) transfer: Cell<TransferRequest>,
    scanned: Cell<bool>,
    done: SerialQueue,
    result: RefCell<Option<Result<(), E>>>,
    invalid: fn(&'static str) -> E,
}
impl<E: Clone> Job<E> {
    pub(super) fn new<H: crate::driver::connection::Host<Error = E>>(
        epoch: u64,
        _: &H,
    ) -> Rc<Self> {
        Rc::new(Self {
            epoch,
            transfer: Cell::default(),
            scanned: Cell::new(false),
            done: Default::default(),
            result: Default::default(),
            invalid: H::invalid,
        })
    }
    pub(super) fn request(&self, request: TransferRequest) {
        self.transfer.set(self.transfer.get().merge(request));
    }
    pub(super) async fn join(&self) -> Result<(), E> {
        self.done.reserve().wait().await;
        self.result
            .borrow()
            .clone()
            .unwrap_or_else(|| Err((self.invalid)("Sync request was cancelled.")))
    }
    pub(super) async fn run(&self, work: impl Future<Output = Result<(), E>>) -> Result<(), E> {
        let _owner = self.done.reserve();
        let result = work.await;
        self.result.replace(Some(result.clone()));
        result
    }
}
pub(super) struct Slot<E>(RefCell<Weak<Job<E>>>);
impl<E> Default for Slot<E> {
    fn default() -> Self {
        Self(Default::default())
    }
}
impl<E> Slot<E> {
    pub(super) fn get(&self) -> Option<Rc<Job<E>>> {
        self.0.borrow().upgrade().filter(|j| j.done.busy())
    }
    pub(super) fn set(&self, j: &Rc<Job<E>>) {
        self.0.replace(Rc::downgrade(j));
    }
    // A cancelled owner can still have followers holding the job and waiting
    // on its queue. Stop admitting new followers as soon as this scope ends.
    fn track<'a>(&'a self, job: &'a Rc<Job<E>>) -> impl Drop + 'a {
        self.set(job);
        OnDrop(|| self.remove(job))
    }
    fn clear(&self) {
        self.0.take();
    }
    fn holds(&self, job: &Rc<Job<E>>) -> bool {
        self.0.borrow().ptr_eq(&Rc::downgrade(job))
    }
    pub(super) fn remove(&self, j: &Rc<Job<E>>) {
        if self.holds(j) {
            self.clear();
        }
    }
}

fn select_scan<T>(
    running: impl Fn() -> Option<T>,
    queued: impl FnOnce() -> Option<T>,
    request: TransferRequest,
    polling: impl FnOnce() -> bool,
) -> ScanRequest<T> {
    // Manual polling needs a fresh listing. Reading host settings can change
    // the rules or cancel a scan, so select from the slots after the callback.
    let fresh = !request.start_session && running().is_some() && polling();
    ScanRequest::select(running(), fresh, queued)
}

// A polling host can have both a running listing and a queued follow-up.
// A rule change stops sharing both jobs without cancelling their owners.
pub(super) struct ScanRequests<E> {
    queued: Slot<E>,
    running: Slot<E>,
}
impl<E> Default for ScanRequests<E> {
    fn default() -> Self {
        Self {
            queued: Slot::default(),
            running: Slot::default(),
        }
    }
}
impl<E> ScanRequests<E> {
    pub(super) fn running(&self) -> bool {
        self.running.get().is_some()
    }

    pub(super) fn forget(&self) {
        self.running.clear();
        self.queued.clear();
    }

    fn select(
        &self,
        request: TransferRequest,
        polling: impl FnOnce() -> bool,
    ) -> ScanRequest<Rc<Job<E>>> {
        select_scan(
            || self.running.get(),
            || self.queued.get(),
            request,
            polling,
        )
    }

    async fn begin<'a>(
        &'a self,
        job: &'a Rc<Job<E>>,
        previous: Option<Rc<Job<E>>>,
        turn: impl AsyncFnOnce(),
    ) -> Option<impl Drop + 'a>
    where
        E: Clone,
    {
        let _queued = self.queued.track(job);
        turn().await;
        if let Some(previous) = previous {
            let _ = previous.join().await;
        }
        // An older job must never replace a newer listing after forget().
        self.queued.holds(job).then(|| self.running.track(job))
    }
}

// Watcher notifications only coalesce until their scan enters the FIFO.
// Keep the FIFO across session changes so drain still covers earlier work.
pub(super) struct Rescans<E> {
    pending: Slot<E>,
    queue: SerialQueue,
}
impl<E> Default for Rescans<E> {
    fn default() -> Self {
        Self {
            pending: Slot::default(),
            queue: SerialQueue::default(),
        }
    }
}
impl<E> Rescans<E> {
    pub(super) fn forget(&self) {
        self.pending.clear();
    }
    pub(super) fn busy(&self) -> bool {
        self.queue.busy()
    }
    async fn run(
        &self,
        job: &Rc<Job<E>>,
        turn: impl AsyncFnOnce(),
        work: impl Future<Output = Result<(), E>>,
    ) -> Result<(), E>
    where
        E: Clone,
    {
        let ticket = self.queue.reserve();
        job.run(async {
            {
                let _pending = self.pending.track(job);
                turn().await;
                ticket.enter().await;
            }
            work.await
        })
        .await
    }
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn start_watching(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let _task = self.session.scheduler.session_task();
        let epoch = self.cycles.epoch.get();
        h.register_events()?;
        if !self.cycles.current(epoch) {
            return Ok(());
        }
        let scan = self.scan_cycle(h, Source::Startup).await?;
        if self
            .transfer_cycle(h, epoch, &scan, TransferRequest::START_AND_SYNC)
            .await?
        {
            h.report(Event::SyncCompleted {
                source: Source::Startup,
            })?;
        }
        Ok(())
    }
    pub async fn request_reconcile(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let state = &self.cycles;
        if let Some(job) = state.rescans.pending.get() {
            return job.join().await;
        }
        let job = Job::new(state.epoch.get(), h);
        state
            .rescans
            .run(&job, async || h.yield_turn().await, async {
                if !state.current(job.epoch) {
                    return Ok(());
                }
                let watch = self.session.scheduler.watch_store();
                let result = self.scan_files(h, &watch, Source::LocalChange).await;
                if !state.current(job.epoch) {
                    return Ok(());
                }
                // A removed symlink may expose remote files without a local mutation.
                let result = result.and_then(|scan| {
                    self.session.scheduler.scanned((&scan).into());
                    self.session.scheduler.notify_local(h)
                });
                if let Err(e) = result {
                    h.failure(e, "reconcile").await?;
                }
                Ok(())
            })
            .await
    }
    pub(crate) async fn wait_rescans(&self) {
        self.cycles.rescans.queue.reserve().wait().await
    }
    pub(super) async fn realtime(
        &self,
        h: &impl ApplicationHost<S>,
        transfer: TransferRequest,
        source: Source,
    ) -> Result<bool, S::Error> {
        let _task = self.session.scheduler.session_task();
        let state = &self.cycles;
        let epoch = state.epoch.get();
        // A pass already in progress may have visited a deferred path
        // before this request marked it for verification.
        let retry = state.snapshots.borrow().running();
        let request = state
            .scans
            .select(transfer, || retry || h.needs_fresh_listing());
        if !state.current(epoch) {
            return Ok(false);
        }
        let previous = match request {
            ScanRequest::Join(job) => {
                job.request(transfer);
                job.join().await?;
                return Ok(job.scanned.get());
            }
            ScanRequest::Queue { previous } => previous,
        };
        let job = Job::new(epoch, h);
        job.request(transfer);
        job.run(async {
            let running = state
                .scans
                .begin(&job, previous, async || h.yield_turn().await)
                .await;
            if !state.current(job.epoch) {
                return Ok(());
            }
            let result = async {
                let scan = {
                    let _running = running;
                    self.scan_cycle(h, source).await?
                };
                job.scanned.set(true);
                if !self.can_sync(h, job.epoch) {
                    return Ok(());
                }
                let requested = job.transfer.get();
                if requested.start_session {
                    self.links.change(h, Change::Storage(true))?;
                }
                if self.transfer_cycle(h, job.epoch, &scan, requested).await? {
                    h.report(Event::SyncCompleted { source })?;
                }
                Ok(())
            }
            .await;
            if let Err(e) = result
                && state.current(job.epoch)
            {
                let phase = if job.transfer.get().start_session {
                    self.clear_subscriptions(h)?;
                    "auto_sync_initialization"
                } else {
                    "auto_sync"
                };
                h.failure(e, phase).await?;
            }
            Ok(())
        })
        .await?;
        Ok(job.scanned.get())
    }
    pub(super) fn clear_subscriptions(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        self.links.change(h, Change::Storage(false))?;
        self.links.change(h, Change::Presence(None))?;
        h.clear_storage()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ScanRequest::{Join, Queue},
        TransferRequest, select_scan,
    };

    #[test]
    fn startup_joins_the_running_scan_without_polling_or_reading_the_queue() {
        let scan = select_scan(
            || Some("active"),
            || panic!("joining the running scan should skip the queue lookup"),
            TransferRequest::START,
            || panic!("startup should skip the polling check"),
        );
        assert_eq!(scan, Join("active"));
    }

    #[test]
    fn polling_cannot_join_or_wait_on_a_forgotten_listing() {
        for polling in [true, false] {
            let running = std::cell::Cell::new(Some("obsolete"));
            let scan = select_scan(
                || running.get(),
                || None,
                TransferRequest::SYNC_NOW,
                || {
                    running.set(None);
                    polling
                },
            );
            assert_eq!(scan, Queue { previous: None });
        }
    }

    #[test]
    fn startup_and_watcher_requests_share_a_running_scan_while_manual_polling_uses_the_queue() {
        for (request, polling, reuse) in [
            (TransferRequest::START, false, true),
            (TransferRequest::START, true, true),
            (TransferRequest::START_AND_SYNC, true, true),
            (TransferRequest::SYNC_NOW, false, true),
            (TransferRequest::SYNC_NOW, true, false),
        ] {
            for (running, queued, expected) in [
                (None, None, Queue { previous: None }),
                (None, Some("next"), Join("next")),
                (
                    Some("active"),
                    None,
                    if reuse {
                        Join("active")
                    } else {
                        Queue {
                            previous: Some("active"),
                        }
                    },
                ),
                (
                    Some("active"),
                    Some("next"),
                    Join(if reuse { "active" } else { "next" }),
                ),
            ] {
                assert_eq!(
                    select_scan(|| running, || queued, request, || polling),
                    expected
                );
            }
        }
    }
}
