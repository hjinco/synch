//! Retry unstable reads through normal reconciliation. A path is a hint to
//! recheck a file, never permission to replay a write or reuse old bytes.
use super::{ApplicationHost, SessionHost, Source, SyncRuntime};
use crate::{
    SessionStore,
    driver::{Timer, connection::Socket},
    execution::OnDrop,
};
use sync_core::planner::control::scan::{Recheck, TransferRequest};
use sync_trace::evidence::{Local, Subject};

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn defer_snapshot(&self, host: &impl ApplicationHost<S>, path: String, reason: String) {
        // Startup scans precede the connection. Periodic sync already has a
        // fresh scan scheduled; stopped and read-only sessions must stay so.
        let scheduled =
            !(host.interval_ms() > 0. || (!self.active() && !self.cycles.scans.running()));
        self.trace_observer()
            .scope()
            .local(Subject::path(&path), Local::SnapshotDeferred { scheduled });
        if !scheduled {
            return;
        }
        self.cycles.snapshots.borrow_mut().defer(path, reason);
        self.arm_snapshots(host);
    }

    pub fn snapshots_pending(&self) -> bool {
        self.cycles.snapshots.borrow().pending()
    }

    pub fn recheck_snapshot(&self, path: &str) -> bool {
        self.cycles.snapshots.borrow().checking(path)
    }

    pub(super) fn arm_snapshots(&self, host: &impl SessionHost<S>) {
        let timers = &self.session.scheduler.timers;
        if !self.active() || timers.armed(Timer::SnapshotRetry) {
            return;
        }
        let delay = self.cycles.snapshots.borrow().delay();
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
        let epoch = self.cycles.epoch.get();
        let transfer = if matches!(source, Source::Manual) {
            TransferRequest::SYNC_NOW
        } else {
            TransferRequest::AUTOMATIC
        };
        let retries = &self.cycles.snapshots;
        if !retries.borrow().can_begin() {
            return self.realtime(host, transfer, source).await.map(drop);
        }
        self.session.scheduler.timers.cancel(Timer::SnapshotRetry);
        if !self.cycles.current(epoch) {
            return Ok(());
        }
        if !retries.borrow_mut().begin() {
            return self.realtime(host, transfer, source).await.map(drop);
        }
        let scope = self.trace_observer().scope();
        scope.local(Subject::default(), Local::SnapshotRetry);
        // If a caller drops this future during I/O, keep the unverified
        // paths in the original session and release the in-progress marker.
        let restore = OnDrop(|| {
            if self.cycles.current(epoch) {
                let mut state = retries.borrow_mut();
                if state.cancel() {
                    drop(state);
                    self.arm_snapshots(host);
                }
            }
        });
        let result = self.realtime(host, transfer, source).await;
        if !self.cycles.current(epoch) {
            return Ok(());
        }
        let exhausted = retries.borrow_mut().finish(
            matches!(source, Source::SnapshotRetry),
            matches!(result, Ok(true)),
        );
        drop(restore);
        self.arm_snapshots(host);
        result?;
        if !exhausted.is_empty() && self.cycles.current(epoch) {
            if scope.enabled() {
                for item in &exhausted {
                    scope.local(Subject::path(&item.0), Local::SnapshotExhausted);
                }
            }
            host.snapshot_failures(&exhausted).await?;
        }
        Ok(())
    }

    pub(super) async fn retry_snapshots(
        &self,
        host: &impl ApplicationHost<S>,
    ) -> Result<(), S::Error> {
        let epoch = self.cycles.epoch.get();
        let scheduler = &self.session.scheduler;
        if !self.active() || !self.can_sync(host, epoch) {
            return Ok(());
        }
        let periodic = host.interval_ms() > 0.;
        let busy =
            !periodic && (self.has_in_flight_sync() || scheduler.rules_pending() || host.defer());
        if !self.cycles.current(epoch) {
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
