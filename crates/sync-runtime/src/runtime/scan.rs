//! A scan and its transfer belong to the same application epoch and store.
use super::{ApplicationHost, Event, Source, StopScope, SyncResult, SyncRuntime};
use crate::{
    SessionStore,
    driver::{StoreWatch, connection::Socket},
    session::{ScanResult, queue_scan_for},
};
use sync_core::planner::control::scan::{Next as AfterScan, Scan, TransferRequest};

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    // Opening the host's scan I/O may itself replace the attachment. Do not
    // reserve a local queue slot for the replacement on behalf of this scan.
    pub(super) async fn scan_files(
        &self,
        host: &impl ApplicationHost<S>,
        watch: &StoreWatch,
        source: Source,
    ) -> Result<ScanResult, S::Error> {
        let epoch = self.cycles.epoch.get();
        let io = watch.call(T::changed, || Ok(host.scan_io()))?;
        if !self.cycles.current(epoch) {
            return Err(T::changed());
        }
        use sync_trace::evidence::Trigger;
        let trigger = match source {
            Source::Startup => Trigger::Startup,
            Source::Manual => Trigger::Manual,
            Source::Periodic => Trigger::Periodic,
            Source::SnapshotRetry => Trigger::SnapshotRetry,
            Source::LocalChange => Trigger::LocalChange,
        };
        watch
            .during(T::changed, async || queue_scan_for(io, trigger)?.await)
            .await
    }

    pub(super) async fn scan_cycle(
        &self,
        host: &impl ApplicationHost<S>,
        source: Source,
    ) -> Result<ScanResult, S::Error> {
        // Reporting progress can synchronously stop and restart the same
        // store. A fresh attachment watch alone cannot detect that restart.
        let epoch = self.cycles.epoch.get();
        let watch = self.session.scheduler.watch_store();
        let check = || {
            self.cycles
                .current(epoch)
                .then_some(())
                .ok_or_else(T::changed)
        };
        watch.call(T::changed, || host.report(Event::SyncStarted { source }))?;
        check()?;
        if !matches!(source, Source::Startup) {
            watch.call(T::changed, || host.syncing())?;
            check()?;
        }
        let scan = self.scan_files(host, &watch, source).await?;
        check()?;
        self.session.scheduler.scanned((&scan).into());
        watch.call(T::changed, || {
            host.report(Event::SyncReconciled {
                source,
                scan: &scan,
            })
        })?;
        check()?;
        if let Some(wait) = self.session.local_barrier() {
            wait.await;
            watch.check(T::changed)?;
            check()?;
        }
        Ok(scan)
    }

    pub async fn sync_once(
        &self,
        host: &impl ApplicationHost<S>,
        scanned: impl FnOnce(&ScanResult) -> Result<(), S::Error>,
    ) -> Result<SyncResult, S::Error> {
        let _task = self.session.scheduler.session_task();
        let epoch = self.cycles.epoch.get();
        let result = async {
            let scan = self.scan_cycle(host, Source::Manual).await?;
            scanned(&scan)?;
            let complete = self
                .transfer_cycle(host, epoch, &scan, TransferRequest::START_AND_SYNC)
                .await?
                && !self.has_pending_mutations().await?
                && self.cycles.current(epoch)
                && self.scan_complete(&scan);
            if complete {
                host.report(Event::SyncCompleted {
                    source: Source::Manual,
                })?;
            }
            Ok(SyncResult { scan, complete })
        }
        .await;
        if self.cycles.current(epoch) {
            self.stop_auto_sync(host, StopScope::All)?;
        }
        result
    }

    pub(super) fn can_sync(&self, host: &impl ApplicationHost<S>, epoch: u64) -> bool {
        self.cycles.current(epoch) && host.can_sync() && self.cycles.current(epoch)
    }

    pub(super) fn scan_complete(&self, scan: &ScanResult) -> bool {
        self.session
            .scheduler
            .after_scan(scan.into(), self.snapshots_pending())
    }

    pub(super) async fn transfer_cycle(
        &self,
        host: &impl ApplicationHost<S>,
        epoch: u64,
        scan: &ScanResult,
        request: TransferRequest,
    ) -> Result<bool, S::Error> {
        let current = || self.can_sync(host, epoch);
        if !current() {
            return Ok(false);
        }
        if request.start_session {
            self.start(host).await?;
        }
        if !current() {
            return Ok(false);
        }
        self.arm_snapshots(host);
        let observed = Scan::from(scan);
        let mut next = observed.next(request.sync_even_if_clean(), None);
        if next == AfterScan::CheckStore {
            let pending = self.has_pending_mutations().await?;
            next = observed.next(false, Some(pending));
        }
        Ok(current()
            && (next == AfterScan::Clean
                || self
                    .session
                    .scheduler
                    .sync_after_scan(host, request.mode())
                    .await?)
            && current()
            && self.scan_complete(scan))
    }
}
