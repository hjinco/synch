//! Watcher and manual scans can share a listing. A polling host may
//! require a fresh listing and one queued follow-up behind the active job.
use super::{Control, Drain, time::Gates};

/// A concurrent listing may replace the baseline during a metadata probe.
/// Probe the new baseline once, then take a FIFO slot under sustained contention.
#[derive(Default)]
pub struct Poll {
    retried: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum AfterProbe {
    Retry,
    Unchanged,
    Scan,
}

impl Poll {
    pub fn observed(&mut self, superseded: bool, unchanged: bool) -> AfterProbe {
        if superseded && !self.retried {
            self.retried = true;
            AfterProbe::Retry
        } else if !superseded && unchanged {
            AfterProbe::Unchanged
        } else {
            AfterProbe::Scan
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Request<T> {
    Join(T),
    Queue { previous: Option<T> },
}

impl<T> Request<T> {
    pub fn select(previous: Option<T>, fresh: bool, queued: impl FnOnce() -> Option<T>) -> Self {
        if !fresh && let Some(job) = previous {
            return Self::Join(job);
        }
        match queued() {
            Some(job) => Self::Join(job),
            None => Self::Queue { previous },
        }
    }
}

/// Joining a scan combines two independent requirements. Starting the
/// session cannot erase a manual request to bypass an existing backoff.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct TransferRequest {
    pub start_session: bool,
    demand: Demand,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Demand {
    #[default]
    IfChanged,
    Always,
    Manual,
}

impl TransferRequest {
    pub const START: Self = Self {
        start_session: true,
        demand: Demand::IfChanged,
    };
    pub const START_AND_SYNC: Self = Self {
        start_session: true,
        demand: Demand::Always,
    };
    pub const AUTOMATIC: Self = Self {
        start_session: false,
        demand: Demand::Always,
    };
    pub const SYNC_NOW: Self = Self {
        start_session: false,
        demand: Demand::Manual,
    };

    pub fn merge(self, other: Self) -> Self {
        Self {
            start_session: self.start_session || other.start_session,
            demand: self.demand.max(other.demand),
        }
    }

    pub fn sync_even_if_clean(self) -> bool {
        self.demand != Demand::IfChanged
    }

    pub fn mode(self) -> Drain {
        match self.demand {
            Demand::Manual => Drain::Immediate,
            Demand::IfChanged | Demand::Always => Drain::Automatic,
        }
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Scan {
    pub upserts: usize,
    pub deletes: usize,
    pub deferred_reads: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next {
    CheckStore,
    Transfer,
    Clean,
}

impl Scan {
    pub fn changed(self) -> bool {
        self.upserts > 0 || self.deletes > 0
    }

    /// Resolve deferred reads independently. Other ready files can transfer.
    pub fn next(self, force: bool, mutations: Option<bool>) -> Next {
        if force || self.changed() {
            return Next::Transfer;
        }
        match mutations {
            None => Next::CheckStore,
            Some(true) => Next::Transfer,
            Some(false) => Next::Clean,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recheck {
    Skip,
    Rearm,
    Scan,
}

impl Control {
    pub fn after_scan(&self, scan: Scan, deferred_files: bool, gates: Gates) -> bool {
        self.complete(gates) && !scan.deferred_reads && !deferred_files
    }

    pub fn recheck(&self, periodic: bool, busy: bool, gates: Gates) -> Recheck {
        if !self.active() || periodic {
            Recheck::Skip
        } else if self.rules_pending() || busy || gates.retry || gates.reconnect || gates.debounce {
            Recheck::Rearm
        } else {
            Recheck::Scan
        }
    }
}
