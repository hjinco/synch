//! Public sync commands. A runtime owns one session across starts, stops and vault changes.
pub mod activity;
mod connection;
mod events;
mod lifecycle;
mod local;
mod lookup;
mod periodic;
mod requests;
mod rules;
mod scan;
mod snapshots;
mod vault;

pub use connection::SessionHost;
pub use events::Handshake;
pub use lifecycle::{DrainMode, StopScope};

use crate::{
    driver::connection::{Connections, Socket},
    execution::coordinator::Coordinator,
    session::{ScanHost, ScanResult, SessionState},
};
use requests::{Rescans, ScanRequests, Slot};
use std::cell::{Cell, RefCell};
use sync_core::planner::control::snapshots::SnapshotRetries;

/// One session owns its queues and socket across starts, stops and store changes.
/// An attached store stays with the session until close or disposal.
pub struct SyncRuntime<S: Socket, T> {
    cycles: SyncCycles<S::Error>,
    pub(crate) session: SessionState,
    pub(crate) links: Connections<S>,
    activities: RefCell<activity::Activities>,
    store: RefCell<Option<(T, Coordinator)>>,
}

impl<S: Socket, T> Default for SyncRuntime<S, T> {
    fn default() -> Self {
        Self {
            cycles: Default::default(),
            session: SessionState::default(),
            links: Connections::default(),
            activities: RefCell::default(),
            store: RefCell::new(None),
        }
    }
}

impl<S: Socket, T> SyncRuntime<S, T> {
    /// Recording is local to this runtime. It must never affect scheduling or recovery.
    pub fn set_recording(&self, enabled: bool) {
        self.session.scheduler.set_recording(enabled);
    }

    pub fn snapshot_trace(&self) -> Option<sync_trace::Trace> {
        self.session.scheduler.snapshot_trace()
    }

    pub fn trace_observer(&self) -> sync_trace::Observer {
        self.session.scheduler.observer()
    }

    pub fn recording(&self) -> bool {
        self.trace_observer().is_enabled()
    }
}

struct SyncCycles<E> {
    snapshots: RefCell<SnapshotRetries>,
    periodic: Slot<E>,
    periodic_due: Cell<Option<f64>>,
    last_periodic_scan: Cell<Option<f64>>,
    enabled: Cell<bool>,
    rules: rules::RuleUpdates,
    scans: ScanRequests<E>,
    rescans: Rescans<E>,
    epoch: Cell<u64>,
}
impl<E> Default for SyncCycles<E> {
    fn default() -> Self {
        Self {
            snapshots: Default::default(),
            periodic: Default::default(),
            periodic_due: Cell::default(),
            last_periodic_scan: Cell::default(),
            enabled: Default::default(),
            rules: Default::default(),
            epoch: Default::default(),
            scans: Default::default(),
            rescans: Default::default(),
        }
    }
}
impl<E> SyncCycles<E> {
    fn invalidate(&self) {
        self.snapshots.take();
        self.enabled.set(false);
        self.periodic_due.take();
        self.last_periodic_scan.take();
        self.scans.forget();
        self.rescans.forget();
        self.epoch.set(self.epoch.get().wrapping_add(1));
    }
    fn current(&self, epoch: u64) -> bool {
        self.epoch.get() == epoch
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
    /// Optional hint for coalescing timers. Never used to fire a timer.
    fn timer_now_ms(&self) -> Option<f64> {
        None
    }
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
    fn report(&self, _event: Event<'_>) -> Result<(), S::Error> {
        Ok(())
    }
}

#[derive(serde::Serialize)]
pub struct SyncResult {
    pub scan: ScanResult,
    pub complete: bool,
}
