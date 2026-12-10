use super::*;
use crate::{operations::queue::SerialQueue, scheduler::connection::Change};
use std::{
    cell::RefCell,
    rc::{Rc, Weak},
};

// Hold the first ticket until the caller publishes its result. Followers wait
// for that same result, including errors from the host's error reporter.
pub(super) struct Job<E> {
    pub(super) epoch: u64,
    start: Cell<bool>,
    force: Cell<bool>,
    done: SerialQueue,
    error: RefCell<Option<E>>,
}
impl<E: Clone> Job<E> {
    pub(super) fn new(epoch: u64) -> Rc<Self> {
        Rc::new(Self {
            epoch,
            start: Cell::new(false),
            force: Cell::new(false),
            done: Default::default(),
            error: Default::default(),
        })
    }
    pub(super) async fn join(&self) -> Result<(), E> {
        self.done.reserve().wait().await;
        match self.error.borrow().clone() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
    pub(super) async fn run(&self, work: impl Future<Output = Result<(), E>>) -> Result<(), E> {
        let _owner = self.done.reserve();
        let result = work.await;
        if let Err(e) = &result {
            self.error.replace(Some(e.clone()));
        }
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
    pub(super) fn clear(&self) {
        self.0.take();
    }
    pub(super) fn remove(&self, j: &Rc<Job<E>>) {
        if self.0.borrow().ptr_eq(&Rc::downgrade(j)) {
            self.clear();
        }
    }
}

impl<E> Session<E> {
    pub(super) fn forget_scans(&self) {
        self.scanning.clear();
        self.queued.clear();
    }
}
impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn start_watching(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let _task = self.core.session_task();
        let epoch = self.session.epoch.get();
        let scan = self.scan_cycle(h, Source::Startup).await?;
        if self.transfer_cycle(h, epoch, &scan, true, true).await? {
            h.report(Event::SyncCompleted {
                source: Source::Startup,
            })?;
        }
        Ok(())
    }
    pub async fn request_reconcile(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let state = &self.session;
        if let Some(job) = state.rescan.get() {
            return job.join().await;
        }
        let job = Job::new(state.epoch.get());
        state.rescan.set(&job);
        let ticket = state.rescans.reserve();
        job.run(async {
            h.yield_turn().await;
            ticket
                .run(
                    false,
                    async || Ok(()),
                    async || {
                        state.rescan.remove(&job);
                        if !state.current(job.epoch) {
                            return Ok(());
                        }
                        let result = h.scan_files_for_sync().await;
                        if !state.current(job.epoch) {
                            return Ok(());
                        }
                        // A removed symlink may expose remote files without a local mutation.
                        let result = result.and_then(|_| self.core.notify_local(h));
                        if let Err(e) = result {
                            h.failure(e, "reconcile").await?;
                        }
                        Ok(())
                    },
                )
                .await
        })
        .await
    }
    pub async fn wait_rescans(&self) {
        self.session.rescans.reserve().wait().await
    }
    pub fn forget_scans(&self) {
        self.session.forget_scans();
    }
    pub async fn realtime(
        &self,
        h: &impl ApplicationHost<S>,
        startup: bool,
        force: bool,
    ) -> Result<(), S::Error> {
        let _task = self.core.session_task();
        let state = &self.session;
        let previous = state.scanning.get();
        // A late manual request needs another listing for sources without events.
        let shared = previous
            .as_ref()
            .filter(|_| startup || !h.polling())
            .cloned()
            .or_else(|| state.queued.get());
        if let Some(job) = shared {
            job.start.set(job.start.get() || startup);
            job.force.set(job.force.get() || force);
            return job.join().await;
        }
        let job = Job::new(state.epoch.get());
        job.start.set(startup);
        job.force.set(force);
        state.queued.set(&job);
        job.run(async {
            h.yield_turn().await;
            if let Some(previous) = previous {
                let _ = previous.join().await;
            }
            if !state.current(job.epoch) {
                return Ok(());
            }
            if state.queued.get().is_some_and(|q| Rc::ptr_eq(&q, &job)) {
                state.queued.clear();
                state.scanning.set(&job);
            }
            let source = if startup {
                Source::Startup
            } else {
                Source::Manual
            };
            let result = async {
                let scan = self.scan_cycle(h, source).await?;
                state.scanning.remove(&job);
                if !state.current(job.epoch) || !h.can_sync() {
                    return Ok(());
                }
                if job.start.get() {
                    self.links.change(h, Change::Storage(true))?;
                }
                if self
                    .transfer_cycle(h, job.epoch, &scan, job.start.get(), job.force.get())
                    .await?
                {
                    h.report(Event::SyncCompleted { source })?;
                }
                Ok(())
            }
            .await;
            state.scanning.remove(&job);
            if let Err(e) = result
                && state.current(job.epoch)
            {
                if job.start.get() {
                    self.clear_subscriptions(h)?;
                }
                h.failure(
                    e,
                    if job.start.get() {
                        "auto_sync_initialization"
                    } else {
                        "auto_sync"
                    },
                )
                .await?;
            }
            Ok(())
        })
        .await
    }
    pub fn clear_subscriptions(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        self.links.change(h, Change::Storage(false))?;
        self.links.change(h, Change::Watching(false))?;
        h.clear_storage()
    }
}
