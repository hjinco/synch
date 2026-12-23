//! Application operations shared by native and Wasm hosts.
use crate::{
    SessionStore,
    operations::{ScanHost, ScanResult, queue_scan},
    scheduler::{StoreWatch, connection::Socket},
};
use std::cell::Cell;
pub mod activity;
pub mod blocks;
mod transfers;
pub use transfers::{Downloads, UploadContent};
mod driver;
mod events;
mod isolated;
pub use isolated::AuxiliaryHost;
pub mod pull;
pub use driver::{LegacyHost, LegacyTransfers, TransferHost, Upload};
pub use events::{Handshake, SessionFiles};
mod resources;
pub use resources::LiveSession;
mod runtime;
pub use runtime::{Replica, SessionHost, SyncRuntime};
mod command;
mod lifecycle;
mod local;
mod vault;
pub use command::{CommandHost, sync_once};
pub use resources::JournalSource;
mod periodic;
mod requests;
mod rules;
mod snapshots;
use crate::scheduler::queue::SerialQueue;
use requests::{Rescans, ScanRequests, Slot};

// Native executors can drop a suspended future. Restore timer and queue state
// on cancellation as well as on normal completion.
struct OnDrop<F: Fn()>(F);
impl<F: Fn()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

pub(crate) struct Session<E> {
    snapshots: std::cell::RefCell<snapshots::SnapshotRetries>,
    periodic: Slot<E>,
    enabled: Cell<bool>,
    rules: rules::RuleUpdates,
    scans: ScanRequests<E>,
    rescans: Rescans<E>,
    epoch: Cell<u64>,
}
impl<E> Default for Session<E> {
    fn default() -> Self {
        Self {
            snapshots: Default::default(),
            periodic: Default::default(),
            enabled: Default::default(),
            rules: Default::default(),
            epoch: Default::default(),
            scans: Default::default(),
            rescans: Default::default(),
        }
    }
}
impl<E> Session<E> {
    pub(crate) fn invalidate(&self) {
        self.snapshots.take();
        self.enabled.set(false);
        self.scans.forget();
        self.rescans.forget();
        self.epoch.set(self.epoch.get().wrapping_add(1));
    }
    fn current(&self, epoch: u64) -> bool {
        self.epoch.get() == epoch
    }
}

// A shared listing must honor both a startup and a manual request, even on
// a clean device. The original caller still determines the reported source.
#[derive(Clone, Copy, Default)]
struct TransferRequest {
    start_session: bool,
    sync_even_if_clean: bool,
}

impl TransferRequest {
    const START: Self = Self {
        start_session: true,
        sync_even_if_clean: false,
    };
    const SYNC_NOW: Self = Self {
        start_session: false,
        sync_even_if_clean: true,
    };
    const START_AND_SYNC: Self = Self {
        start_session: true,
        sync_even_if_clean: true,
    };

    fn merge(self, other: Self) -> Self {
        Self {
            start_session: self.start_session || other.start_session,
            sync_even_if_clean: self.sync_even_if_clean || other.sync_even_if_clean,
        }
    }
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Startup,
    Manual,
    Periodic,
    SnapshotRetry,
    LocalChange,
}

#[derive(serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event<'a> {
    SyncStarted {
        source: Source,
    },
    SyncReconciled {
        source: Source,
        #[serde(flatten)]
        scan: &'a ScanResult,
    },
    SyncCompleted {
        source: Source,
    },
}

#[allow(async_fn_in_trait)]
pub trait ApplicationHost<S: Socket>: SessionHost<S> {
    /// Let requests from the same event turn join before listing files.
    async fn yield_turn(&self) {}
    fn register_events(&self) -> Result<(), S::Error>;
    async fn failure(&self, error: S::Error, phase: &'static str) -> Result<(), S::Error>;
    async fn snapshot_failures(&self, _files: &[(String, String)]) -> Result<(), S::Error> {
        Ok(())
    }
    fn clear_storage(&self) -> Result<(), S::Error> {
        Ok(())
    }
    fn syncing(&self) -> Result<(), S::Error> {
        Ok(())
    }
    fn can_sync(&self) -> bool;
    fn scan_io(&self) -> impl ScanHost<Error = S::Error> + '_;
    fn report(&self, event: Event<'_>) -> Result<(), S::Error>;
}

#[derive(serde::Serialize)]
pub struct SyncResult {
    pub scan: ScanResult,
    pub complete: bool,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    // Opening the host's scan I/O may itself replace the attachment. Do not
    // reserve a local queue slot for the replacement on behalf of this scan.
    async fn scan_files(
        host: &impl ApplicationHost<S>,
        watch: &StoreWatch,
    ) -> Result<ScanResult, S::Error> {
        let io = watch.call(T::changed, || Ok(host.scan_io()))?;
        watch
            .during(T::changed, async || queue_scan(io)?.await)
            .await
    }

    async fn scan_cycle(
        &self,
        host: &impl ApplicationHost<S>,
        source: Source,
    ) -> Result<ScanResult, S::Error> {
        let watch = self.core.scheduler.watch_store();
        watch.call(T::changed, || host.report(Event::SyncStarted { source }))?;
        if !matches!(source, Source::Startup) {
            watch.call(T::changed, || host.syncing())?;
        }
        let scan = Self::scan_files(host, &watch).await?;
        watch.call(T::changed, || {
            host.report(Event::SyncReconciled {
                source,
                scan: &scan,
            })
        })?;
        if let Some(wait) = self.core.local_barrier() {
            wait.await;
            watch.check(T::changed)?;
        }
        Ok(scan)
    }

    pub async fn sync_once(
        &self,
        host: &impl ApplicationHost<S>,
        scanned: impl FnOnce(&ScanResult) -> Result<(), S::Error>,
    ) -> Result<SyncResult, S::Error> {
        let _task = self.core.scheduler.session_task();
        let epoch = self.session.epoch.get();
        let result = async {
            let scan = self.scan_cycle(host, Source::Manual).await?;
            scanned(&scan)?;
            let complete = self
                .transfer_cycle(host, epoch, &scan, TransferRequest::START_AND_SYNC)
                .await?
                && !self.has_pending_mutations().await?
                && self.session.current(epoch);
            if complete {
                host.report(Event::SyncCompleted {
                    source: Source::Manual,
                })?;
            }
            Ok(SyncResult { scan, complete })
        }
        .await;
        if self.session.current(epoch) {
            self.stop_auto_sync(host, true)?;
        }
        result
    }

    fn can_sync(&self, host: &impl ApplicationHost<S>, epoch: u64) -> bool {
        self.session.current(epoch) && host.can_sync() && self.session.current(epoch)
    }

    async fn transfer_cycle(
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
        let needed = request.sync_even_if_clean
            || scan.files_queued_for_upsert > 0
            || scan.files_queued_for_delete > 0
            || self.has_pending_mutations().await?;
        // A deferred read must not short-circuit transfers for other files.
        Ok(current()
            && (!needed || self.core.scheduler.sync_now(host).await?)
            && current()
            && !scan.deferred_reads
            && !self.snapshots_pending())
    }
}
