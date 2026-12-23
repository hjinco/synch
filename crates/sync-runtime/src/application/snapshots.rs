//! Retry unstable reads through normal reconciliation. A path is a hint to
//! recheck a file, never permission to replay a write or reuse old bytes.
use super::*;
use crate::scheduler::Timer;
use std::collections::BTreeMap;

const DELAYS_MS: [u32; 4] = [1_000, 3_000, 10_000, 30_000];

#[derive(Default)]
pub(super) struct SnapshotRetries {
    pending: BTreeMap<String, Pending>,
    checking: Option<BTreeMap<String, Pending>>,
}

#[derive(Default)]
struct Pending {
    attempt: usize,
    reason: String,
}

impl SnapshotRetries {
    fn defer(&mut self, path: String, reason: String) {
        self.pending.entry(path).or_default().reason = reason;
    }

    fn delay(&self) -> Option<f64> {
        if self.checking.is_some() {
            return None;
        }
        self.pending
            .values()
            .filter_map(|file| DELAYS_MS.get(file.attempt))
            .min()
            .copied()
            .map(f64::from)
    }

    // Only paths deferred again during this pass need another retry. Multiple
    // failures of one path cost one attempt. New paths get their own budget.
    fn finish(&mut self, source: Source) -> Vec<(String, String)> {
        let previous = self.checking.take().unwrap_or_default();
        let mut exhausted = Vec::new();
        if !matches!(source, Source::SnapshotRetry) {
            return exhausted;
        }
        for (path, old) in previous {
            let Some(file) = self.pending.get_mut(&path) else {
                continue;
            };
            file.attempt = old.attempt + 1;
            if file.attempt == DELAYS_MS.len() {
                exhausted.push((path, file.reason.clone()));
            }
        }
        exhausted
    }
}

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
        !self.session.snapshots.borrow().pending.is_empty()
    }

    pub fn recheck_snapshot(&self, path: &str) -> bool {
        let snapshots = self.session.snapshots.borrow();
        snapshots
            .checking
            .as_ref()
            .is_some_and(|files| files.contains_key(path))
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
        let retries = &self.session.snapshots;
        if !self.snapshots_pending() || retries.borrow().checking.is_some() {
            return self.realtime(host, TransferRequest::SYNC_NOW, source).await;
        }
        self.core.scheduler.timers.cancel(Timer::SnapshotRetry);
        if !self.session.current(epoch) {
            return Ok(());
        }
        {
            let mut state = retries.borrow_mut();
            state.checking = Some(std::mem::take(&mut state.pending));
        }
        // If a caller drops this future during I/O, keep the unverified
        // paths in the original session and release the in-progress marker.
        let restore = OnDrop(|| {
            if self.session.current(epoch) {
                let mut state = retries.borrow_mut();
                if let Some(previous) = state.checking.take() {
                    state.pending.extend(previous);
                    drop(state);
                    self.arm_snapshots(host);
                }
            }
        });
        let result = self.realtime(host, TransferRequest::SYNC_NOW, source).await;
        if !self.session.current(epoch) {
            return Ok(());
        }
        let exhausted = retries.borrow_mut().finish(source);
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
        if !self.active() || !self.can_sync(host, epoch) || host.interval_ms() > 0. {
            return Ok(());
        }
        if self.has_in_flight_sync()
            || scheduler.rules_pending()
            || host.defer()
            || scheduler.timers.armed(Timer::SyncRetry)
            || scheduler.timers.armed(Timer::Reconnect)
        {
            self.arm_snapshots(host);
            return Ok(());
        }
        self.sync_snapshots(host, Source::SnapshotRetry).await
    }
}
