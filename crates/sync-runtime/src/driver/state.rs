use super::{Schedule, Timers, queue};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

/// One set of queues per runtime. Replacing a store invalidates outstanding
/// work but must not let new work bypass a previous socket or file write.
#[derive(Default)]
pub(crate) struct Scheduler {
    pub timers: Timers,
    pub schedule: Rc<RefCell<Schedule>>,
    pub local: queue::SerialQueue,
    // A device may have only one socket per vault. History holds its place
    // until close. Automatic sync holds it through handshake and initialization.
    pub sockets: queue::SerialQueue,
    pub(crate) drains: queue::SerialQueue,
    session_tasks: queue::SerialQueue,
    store_epoch: Rc<Cell<u64>>,
}
pub const SESSION_STORE_CHANGED: &str = "Sync store changed during session.";

/// Queued socket and replica work can outlive the call that reserved it.
/// Retain only the generation counter, never the old store or the runtime.
#[derive(Clone)]
pub struct StoreWatch {
    current: Rc<Cell<u64>>,
    started: u64,
}

impl StoreWatch {
    pub(crate) fn current(&self) -> bool {
        self.current.get() == self.started
    }

    /// Synchronous host callbacks can re-enter the runtime and replace the
    /// store. As with `during`, keep the callback's own error on failure.
    pub(crate) fn call<T, E>(
        &self,
        changed: impl Fn() -> E,
        work: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        self.check(&changed)?;
        let value = work()?;
        self.check(changed)?;
        Ok(value)
    }

    /// Never publish a successful result to a replacement store. Preserve
    /// transport failures, including the original JavaScript exception.
    pub(crate) async fn during<T, E>(
        &self,
        changed: impl Fn() -> E,
        work: impl AsyncFnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        self.check(&changed)?;
        let value = work().await?;
        self.check(changed)?;
        Ok(value)
    }

    pub(crate) fn check<E>(&self, changed: impl FnOnce() -> E) -> Result<(), E> {
        if self.current() {
            Ok(())
        } else {
            Err(changed())
        }
    }
}

impl Scheduler {
    pub(crate) fn set_recording(&self, enabled: bool) {
        let observer = self.schedule.borrow_mut().engine.recording(enabled);
        self.timers.set_observer(observer);
    }

    pub(crate) fn observer(&self) -> sync_trace::Observer {
        self.schedule.borrow().engine.observer()
    }

    pub(crate) fn snapshot_trace(&self) -> Option<sync_trace::Trace> {
        self.schedule.borrow().engine.snapshot_trace()
    }

    pub fn active(&self) -> bool {
        self.schedule.borrow().active()
    }
    pub fn disposed(&self) -> bool {
        self.schedule.borrow().disposed()
    }
    pub(crate) fn rules_pending(&self) -> bool {
        self.schedule.borrow().engine.rules_pending()
    }
    pub(crate) fn set_rules_pending(&self, pending: bool) {
        self.schedule
            .borrow_mut()
            .observe(super::Input::RulesPending(pending));
    }

    pub fn watch_store(&self) -> StoreWatch {
        StoreWatch {
            current: self.store_epoch.clone(),
            started: self.store_epoch(),
        }
    }

    /// A socket can reconnect within a run, and a store can be replaced
    /// without stopping auto-sync. Both lifetimes must match a transfer.
    pub(super) fn transfer_current(&self, run: u64) -> impl Fn() -> bool + '_ {
        let store = self.watch_store();
        move || store.current() && self.schedule.borrow().is_current(run)
    }

    pub fn store_epoch(&self) -> u64 {
        self.store_epoch.get()
    }

    pub(crate) fn change_store(&self) {
        self.store_epoch.set(self.store_epoch.get().wrapping_add(1));
        self.schedule.borrow_mut().reset_transfers();
        self.timers.cancel_store_work();
    }
}

impl Scheduler {
    pub(crate) fn session_task(&self) -> queue::Ticket {
        self.session_tasks.reserve()
    }

    /// Hold a place ahead of shutdown before the first host callback. Tasks
    /// run concurrently. Only shutdown waits at the front of this queue.
    pub fn track_session<F: Future>(&self, work: F) -> impl Future<Output = F::Output> + use<F> {
        let ticket = self.session_task();
        async move {
            let result = work.await;
            drop(ticket);
            result
        }
    }

    /// Close admission before aborting sockets. Session work may enqueue local
    /// writes during cancellation, so take the queue barrier after it settles.
    pub fn shutdown<E, F, S, R>(
        &self,
        stop: S,
        release: R,
    ) -> impl Future<Output = Result<(), E>> + use<E, F, S, R>
    where
        F: Future<Output = Result<(), E>>,
        S: FnOnce() -> F,
        R: AsyncFnOnce() -> Result<(), E>,
    {
        self.schedule.borrow_mut().dispose();
        let stopped = stop();
        let drains = self.drains.clone();
        let tasks = self.session_tasks.clone();
        let sockets = self.sockets.clone();
        let local = self.local.clone();
        async move {
            let result = stopped.await;
            drains.reserve().wait().await;
            tasks.reserve().wait().await;
            sockets.reserve().wait().await;
            local.reserve().wait().await;
            result.and(release().await)
        }
    }
}

#[test]
fn store_watch_skips_stale_callbacks_and_preserves_host_errors() {
    let scheduler = Scheduler::default();
    let watch = scheduler.watch_store();
    let changed = || "changed";
    let failed: Result<(), _> = watch.call(changed, || {
        scheduler.change_store();
        Err("host failed")
    });
    assert_eq!(failed, Err("host failed"));
    let stale: Result<(), _> = watch.call(changed, || panic!("called stale host"));
    assert_eq!(stale, Err("changed"));
    assert_eq!(scheduler.watch_store().call(changed, || Ok(42)), Ok(42));
}
