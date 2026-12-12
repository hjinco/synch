use super::*;
use crate::{scheduler::connection::Change, scheduler::queue::SerialQueue};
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
    result: RefCell<Option<Result<(), E>>>,
    invalid: fn(&'static str) -> E,
}
impl<E: Clone> Job<E> {
    pub(super) fn new<H: crate::scheduler::connection::Host<Error = E>>(
        epoch: u64,
        _: &H,
    ) -> Rc<Self> {
        Rc::new(Self {
            epoch,
            start: Cell::new(false),
            force: Cell::new(false),
            done: Default::default(),
            result: Default::default(),
            invalid: H::invalid,
        })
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
    pub(super) fn clear(&self) {
        self.0.take();
    }
    pub(super) fn remove(&self, j: &Rc<Job<E>>) {
        if self.0.borrow().ptr_eq(&Rc::downgrade(j)) {
            self.clear();
        }
    }
}

// A manual request on a polling host needs a listing started after its request.
fn shared_scan<T>(
    running: Option<T>,
    queued: impl FnOnce() -> Option<T>,
    startup: bool,
    polling: impl FnOnce() -> bool,
) -> Option<T> {
    running.filter(|_| startup || !polling()).or_else(queued)
}

impl<E> Session<E> {
    pub(super) fn forget_scans(&self) {
        self.scanning.clear();
        self.queued.clear();
    }
}
impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn start_watching(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let _task = self.core.scheduler.session_task();
        let epoch = self.session.epoch.get();
        h.register_events()?;
        if !self.session.current(epoch) {
            return Ok(());
        }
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
        let job = Job::new(state.epoch.get(), h);
        state.rescan.set(&job);
        let ticket = state.rescans.reserve();
        job.run(async {
            h.yield_turn().await;
            ticket.enter().await;
            state.rescan.remove(&job);
            if !state.current(job.epoch) {
                return Ok(());
            }
            let result = async { queue_scan(h.scan_io())?.await }.await;
            if !state.current(job.epoch) {
                return Ok(());
            }
            // A removed symlink may expose remote files without a local mutation.
            let result = result.and_then(|_| self.core.scheduler.notify_local(h));
            if let Err(e) = result {
                h.failure(e, "reconcile").await?;
            }
            Ok(())
        })
        .await
    }
    pub(crate) async fn wait_rescans(&self) {
        self.session.rescans.reserve().wait().await
    }
    pub(crate) async fn realtime(
        &self,
        h: &impl ApplicationHost<S>,
        startup: bool,
        force: bool,
    ) -> Result<(), S::Error> {
        let _task = self.core.scheduler.session_task();
        let state = &self.session;
        let epoch = state.epoch.get();
        let previous = state.scanning.get();
        let shared = shared_scan(
            previous.clone(),
            || state.queued.get(),
            startup,
            || h.polling(),
        );
        if !state.current(epoch) {
            return Ok(());
        }
        if let Some(job) = shared {
            job.start.set(job.start.get() || startup);
            job.force.set(job.force.get() || force);
            return job.join().await;
        }
        let job = Job::new(epoch, h);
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
                if !self.can_sync(h, job.epoch) {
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
    pub(super) fn clear_subscriptions(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        self.links.change(h, Change::Storage(false))?;
        self.links.change(h, Change::Watching(false))?;
        h.clear_storage()
    }
}

#[cfg(test)]
mod tests {
    use super::shared_scan;

    #[test]
    fn startup_joins_the_running_scan_without_polling_or_reading_the_queue() {
        let scan = shared_scan(
            Some("active"),
            || panic!("joining the running scan should skip the queue lookup"),
            true,
            || panic!("startup should skip the polling check"),
        );
        assert_eq!(scan, Some("active"));
    }

    #[test]
    fn startup_and_watcher_requests_share_a_running_scan_while_manual_polling_uses_the_queue() {
        for (startup, polling, reuse) in [
            (true, false, true),
            (true, true, true),
            (false, false, true),
            (false, true, false),
        ] {
            for (running, queued, expected) in [
                (None, None, None),
                (None, Some("next"), Some("next")),
                (Some("active"), None, reuse.then_some("active")),
                (
                    Some("active"),
                    Some("next"),
                    Some(if reuse { "active" } else { "next" }),
                ),
            ] {
                assert_eq!(
                    shared_scan(running, || queued, startup, || polling),
                    expected
                );
            }
        }
    }
}
