//! Retry unstable reads through normal reconciliation. A path is a hint to
//! recheck a file, never permission to replay a write or reuse old bytes.
use super::*;
use crate::scheduler::Timer;
use sync_core::planner::control::scan::Recheck;
pub(super) use sync_core::planner::control::snapshots::SnapshotRetries;

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn defer_snapshot(&self, host: &impl ApplicationHost<S>, path: String, reason: String) {
        // Startup scans precede the connection. Periodic sync already has a
        // fresh scan scheduled; stopped and read-only sessions must stay so.
        if host.interval_ms() > 0. || (!self.active() && !self.session.scans.running()) {
            return;
        }
        self.session.snapshots.borrow_mut().defer(path, reason);
        self.arm_snapshots(host);
    }

    pub fn snapshots_pending(&self) -> bool {
        self.session.snapshots.borrow().pending()
    }

    pub fn recheck_snapshot(&self, path: &str) -> bool {
        self.session.snapshots.borrow().checking(path)
    }

    pub(super) fn arm_snapshots(&self, host: &impl SessionHost<S>) {
        let timers = &self.core.scheduler.timers;
        if !self.active() || timers.armed(Timer::SnapshotRetry) {
            return;
        }
        let delay = self.session.snapshots.borrow().delay();
        if delay.is_some() {
            timers.set(host, Timer::SnapshotRetry, delay);
        }
    }

    // An explicit sync can satisfy a waiting retry before its timer fires.
    pub(super) async fn sync_snapshots(
        &self,
        host: &impl ApplicationHost<S>,
        source: Source,
    ) -> Result<(), S::Error> {
        let epoch = self.session.epoch.get();
        let transfer = if matches!(source, Source::Manual) {
            TransferRequest::SYNC_NOW
        } else {
            TransferRequest::AUTOMATIC
        };
        let retries = &self.session.snapshots;
        if !retries.borrow().can_begin() {
            return self.realtime(host, transfer, source).await.map(drop);
        }
        self.core.scheduler.timers.cancel(Timer::SnapshotRetry);
        if !self.session.current(epoch) {
            return Ok(());
        }
        if !retries.borrow_mut().begin() {
            return self.realtime(host, transfer, source).await.map(drop);
        }
        // If a caller drops this future during I/O, keep the unverified
        // paths in the original session and release the in-progress marker.
        let restore = OnDrop(|| {
            if self.session.current(epoch) {
                let mut state = retries.borrow_mut();
                if state.cancel() {
                    drop(state);
                    self.arm_snapshots(host);
                }
            }
        });
        let result = self.realtime(host, transfer, source).await;
        if !self.session.current(epoch) {
            return Ok(());
        }
        let exhausted = retries.borrow_mut().finish(
            matches!(source, Source::SnapshotRetry),
            matches!(result, Ok(true)),
        );
        drop(restore);
        self.arm_snapshots(host);
        result?;
        if !exhausted.is_empty() && self.session.current(epoch) {
            host.snapshot_failures(&exhausted).await?;
        }
        Ok(())
    }

    pub(super) async fn retry_snapshots(
        &self,
        host: &impl ApplicationHost<S>,
    ) -> Result<(), S::Error> {
        let epoch = self.session.epoch.get();
        let scheduler = &self.core.scheduler;
        if !self.active() || !self.can_sync(host, epoch) {
            return Ok(());
        }
        let periodic = host.interval_ms() > 0.;
        let busy =
            !periodic && (self.has_in_flight_sync() || scheduler.rules_pending() || host.defer());
        if !self.session.current(epoch) {
            return Ok(());
        }
        match scheduler.recheck(periodic, busy) {
            Recheck::Skip => Ok(()),
            Recheck::Rearm => {
                self.arm_snapshots(host);
                Ok(())
            }
            Recheck::Scan => self.sync_snapshots(host, Source::SnapshotRetry).await,
        }
    }
}
