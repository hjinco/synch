//! Stop new work before draining previously admitted requests and releasing resources.
use super::{ApplicationHost, SyncRuntime};
use crate::{
    SessionStore,
    driver::{Timer, connection::Socket},
};
use std::rc::Rc;

/// Auto-sync can stop while an isolated history request is in progress.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopScope {
    AutoSync,
    All,
}

/// Whether to flush pending sync work before closing the session.
/// Both modes wait for admitted operations before releasing the store.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DrainMode {
    #[default]
    Skip,
    Flush,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn has_in_flight_sync(&self) -> bool {
        self.periodic_busy()
            || self.cycles.rescans.busy()
            || self.cycles.rules.updates.busy()
            || self.session.scheduler.local.busy()
            || self.session.scheduler.sync_busy()
            || self.session.scheduler.timers.armed(Timer::Push)
    }

    pub fn stop_auto_sync(
        &self,
        h: &impl ApplicationHost<S>,
        scope: StopScope,
    ) -> Result<(), S::Error> {
        // A failed subscription callback must not prevent cancellation.
        let cleared = self.clear_subscriptions(h);
        cleared.and(self.stop(h, scope))
    }

    pub async fn stop_watching(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let stopped = self.stop_auto_sync(h, StopScope::All);
        self.wait_rescans().await;
        stopped
    }

    async fn wait_application(&self) -> Result<(), S::Error> {
        let periodic = self.wait_periodic().await;
        self.wait_rescans().await;
        self.cycles.rules.updates.reserve().wait().await;
        periodic
    }

    pub async fn drain(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let (flushed, waited) = futures_util::future::join(
            self.session.scheduler.flush_and_wait(h),
            self.wait_application(),
        )
        .await;
        flushed.and(waited)
    }

    /// Invalidate queued work before waiting. Keep the store attached until all
    /// admitted operations settle, then release both resources even on failure.
    pub async fn dispose<H: ApplicationHost<S>, D: sync_resources::transfer::Host>(
        self: Rc<Self>,
        h: H,
        transfers: sync_resources::transfer::Driver<D>,
        drain: DrainMode,
        close: impl AsyncFnOnce(T) -> Result<(), S::Error>,
        release: impl AsyncFnOnce() -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        let stopped = self.stop_auto_sync(&h, StopScope::All);
        let flushed = if drain == DrainMode::Flush {
            self.drain(&h).await
        } else {
            Ok(())
        };
        let runtime = self.clone();
        let shutdown = self
            .shutdown(h, transfers, async move || {
                let waited = runtime.wait_application().await;
                let closed = match runtime.detach_store() {
                    Some(store) => close(store).await,
                    None => Ok(()),
                };
                waited.and(closed).and(release().await)
            })
            .await;
        stopped.and(flushed).and(shutdown)
    }
}
