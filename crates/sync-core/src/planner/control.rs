//! Per-vault control. Each observation is applied synchronously. A host
//! executes the returned commands after releasing its borrow, then submits
//! the next observation. Never hold a worker or wall clock in this state.
mod checkpoint;
pub mod failure;
pub mod scan;
pub mod snapshots;
pub mod time;
mod turns;
pub use checkpoint::{Checkpoint, TurnCheckpoint};
pub use turns::{Delivery, Issued, Recovery, Report, Worker};

use super::Planner;
use crate::scheduler::{
    push::Saves,
    turns::{Requests, Settled, Turns, Work},
};
use alloc::{string::String, vec::Vec};
use time::{Backoff, Delays, Gates, Retry, Timer};

#[derive(Default, Debug, PartialEq, Eq, Clone, Copy)]
pub enum Connection {
    #[default]
    Stopped,
    ReadOnly,
    Disposed,
    Starting,
    Connecting,
    Live,
    Reconnecting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Link {
    Connect,
    Connected,
    Reconnect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Drain {
    /// An explicit request may reconnect before the alarm fires.
    Immediate,
    /// Startup and periodic scans may run during an outage. Keep their
    /// transfers queued behind the connection attempt already in progress.
    Automatic,
    Scheduled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Notice {
    Silent,
    Scheduled,
    Retrying,
}

/// Local hints affect admission only inside a drain. The durable edit and
/// any subsequent request to drain it are separate facts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event<'a> {
    Request(Work),
    Saved(&'a str),
    LocalChanged { deferred: bool },
    RemoteChanged,
    ScanCompleted(scan::Scan),
    Ready(Gates),
    TimerFired(Timer),
    ClaimsPending(bool),
    RulesPending(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Command {
    Wait,
    AwaitLocal,
    WakeSaves,
    Debounce,
    Scheduled,
    Changed,
    Run(Notice),
    Idle,
    Poll,
    Periodic,
    RetrySnapshots,
    Reconnect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reaction {
    pub interrupt_push: bool,
    pub command: Command,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RetryPlan {
    Wait,
    Scheduled,
    Arm(Retry),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Control {
    connection: Connection,
    generation: u64,
    turns: Turns<String>,
    last_delivery: u64,
    issued: Option<Delivery>,
    saves: Saves,
    claims_pending: bool,
    deferred_reads: bool,
    rules_pending: bool,
    polling: bool,
    sync_retry: Backoff,
    reconnect: Backoff,
}

impl Planner {
    pub fn control() -> Control {
        Control::default()
    }
}

impl Control {
    pub fn connection(&self) -> Connection {
        self.connection
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn active(&self) -> bool {
        !matches!(
            self.connection,
            Connection::Stopped | Connection::ReadOnly | Connection::Disposed
        )
    }

    pub fn current(&self, run: u64) -> bool {
        self.active() && self.generation == run
    }

    pub fn start(&mut self) -> bool {
        if self.connection != Connection::Stopped {
            return false;
        }
        self.generation = self.generation.checked_add(1).expect("generation overflow");
        self.connection = Connection::Starting;
        true
    }

    pub fn read_only(&mut self, enter: bool) {
        match (self.connection, enter) {
            (Connection::Stopped, true) => self.connection = Connection::ReadOnly,
            (Connection::ReadOnly, false) => self.connection = Connection::Stopped,
            _ => {}
        }
    }

    pub fn stop(&mut self) {
        self.deferred_reads = false;
        if self.active() {
            self.connection = Connection::Stopped;
            self.replace_store();
        }
    }

    pub fn dispose(&mut self) {
        self.stop();
        self.connection = Connection::Disposed;
    }

    /// Never reuse a delivery number, including across a same-run store
    /// replacement. A successful handshake alone resets connection backoff.
    pub fn replace_store(&mut self) {
        // The run can outlive its attachment. Only a handshake using the
        // new store can establish Live for completion and idle reports.
        if self.active() {
            self.connection = Connection::Starting;
        }
        self.turns = Turns::default();
        self.issued = None;
        self.claims_pending = false;
        self.deferred_reads = false;
        self.saves = Saves::default();
        self.succeeded();
    }

    pub fn link(&mut self, event: Link) -> Option<&'static str> {
        if !self.active() {
            return None;
        }
        let (connection, notification) = match event {
            Link::Connect => (Connection::Connecting, "connecting"),
            Link::Connected => (Connection::Live, "live"),
            Link::Reconnect => (Connection::Reconnecting, "reconnecting"),
        };
        if self.connection == connection {
            return None;
        }
        self.connection = connection;
        Some(notification)
    }

    pub fn pending(&self) -> Requests {
        self.turns.pending()
    }
    pub fn rules_pending(&self) -> bool {
        self.rules_pending
    }
    pub fn yield_push(&self, run: u64) -> bool {
        !self.current(run) || self.turns.yield_push()
    }
    pub fn has_saves(&self) -> bool {
        !self.saves.is_empty()
    }
    pub fn take_saves(&mut self) -> Vec<String> {
        self.saves.take()
    }
    pub fn checkpoint(&mut self) -> bool {
        self.turns.checkpoint(self.has_saves())
    }
    pub fn pull_paused(&self) -> bool {
        self.turns.pull_paused()
    }

    pub fn begin_poll(&mut self, run: u64) -> bool {
        if !self.current(run) || self.polling {
            return false;
        }
        self.polling = true;
        true
    }

    pub fn end_poll(&mut self) {
        self.polling = false;
    }

    pub fn observe(&mut self, event: Event<'_>) -> Reaction {
        let mut request = None;
        let command = match event {
            Event::Request(work) => {
                request = Some(work);
                Command::Wait
            }
            Event::ClaimsPending(pending) => {
                self.claims_pending = pending;
                Command::Wait
            }
            Event::RulesPending(pending) => {
                self.rules_pending = pending;
                Command::Wait
            }
            Event::ScanCompleted(scan) => {
                self.deferred_reads = scan.deferred_reads;
                if scan.changed() {
                    Command::Changed
                } else {
                    Command::Wait
                }
            }
            // Periodic scans can be armed while a manual cycle is still
            // starting its first connection. Stopping invalidates the alarm.
            Event::TimerFired(Timer::Periodic) if self.connection == Connection::Stopped => {
                Command::Periodic
            }
            _ if !self.active() => Command::Wait,
            Event::Saved(path) => {
                if self.turns.draining() && self.saves.record(path) {
                    Command::WakeSaves
                } else {
                    Command::Wait
                }
            }
            Event::LocalChanged { deferred: true } => {
                request = Some(Work::Push);
                Command::Scheduled
            }
            Event::LocalChanged { deferred: false } => Command::Debounce,
            Event::RemoteChanged => {
                request = Some(Work::Pull);
                Command::Run(Notice::Scheduled)
            }
            Event::Ready(gates) => {
                if self.pending().any() {
                    Command::Run(Notice::Silent)
                } else {
                    self.resting(gates)
                }
            }
            Event::TimerFired(timer) => match timer {
                Timer::Push => {
                    request = Some(Work::Push);
                    Command::Run(Notice::Silent)
                }
                Timer::SyncRetry if self.pending().any() => Command::Run(Notice::Retrying),
                Timer::SyncRetry => Command::Wait,
                Timer::Poll => Command::Poll,
                Timer::Periodic => Command::Periodic,
                Timer::SnapshotRetry => Command::RetrySnapshots,
                Timer::Reconnect => Command::Reconnect,
            },
        };
        if let Some(work) = request {
            self.turns.request(work);
        }
        Reaction {
            interrupt_push: request.is_some() && self.turns.yield_push(),
            command,
        }
    }

    pub fn may_drain(&self, run: u64, mode: Drain, gates: Gates, deferred: bool) -> bool {
        self.current(run)
            && self.pending().any()
            && self.issued.is_none()
            && match mode {
                Drain::Immediate => true,
                Drain::Automatic => !gates.reconnect,
                Drain::Scheduled => {
                    !gates.reconnect && !gates.retry && !deferred && !self.rules_pending
                }
            }
    }

    pub fn live_and_idle(&self) -> bool {
        self.complete(Gates::default())
    }

    fn resting(&self, gates: Gates) -> Command {
        if self.connection == Connection::Live {
            self.quiet(gates)
        } else {
            Command::Wait
        }
    }

    fn quiet(&self, gates: Gates) -> Command {
        if !self.turns.idle()
            || self.pending().any()
            || self.issued.is_some()
            || gates.retry
            || gates.reconnect
            || gates.debounce
        {
            Command::Wait
        } else if gates.local {
            Command::AwaitLocal
        } else if self.claims_pending || self.rules_pending || self.deferred_reads {
            Command::Scheduled
        } else {
            Command::Idle
        }
    }

    /// A transfer driver may finish before session initialization reports
    /// Live. Only the verified session can announce application completion.
    pub fn transferred(&self, gates: Gates) -> bool {
        self.active() && self.quiet(gates) == Command::Idle
    }

    pub fn complete(&self, gates: Gates) -> bool {
        self.resting(gates) == Command::Idle
    }

    pub fn settle(&mut self, run: u64, gates: Gates, deferred: bool) -> Settled {
        if !self.current(run) || self.issued.is_some() {
            return Settled::Done;
        }
        match self.turns.settle(
            self.connection == Connection::Live,
            gates.retry,
            gates.reconnect || deferred,
            gates.debounce,
        ) {
            Settled::Idle => match self.resting(gates) {
                Command::Idle => Settled::Idle,
                Command::AwaitLocal => Settled::AwaitLocal,
                Command::Scheduled => Settled::Pending,
                _ => Settled::Done,
            },
            next => next,
        }
    }

    pub fn retry(
        &mut self,
        disconnected: bool,
        gates: Gates,
        deferred: bool,
        delays: Delays,
    ) -> RetryPlan {
        if !self.active() || !gates.can_retry(disconnected) {
            RetryPlan::Wait
        } else if deferred {
            RetryPlan::Scheduled
        } else {
            RetryPlan::Arm(self.sync_retry.next(delays, 1_000.))
        }
    }

    pub fn reconnect(&mut self, run: u64, delays: Delays) -> Option<(Retry, bool)> {
        if !self.current(run) {
            return None;
        }
        Some((
            self.reconnect.next(delays, 3_000.),
            self.link(Link::Reconnect).is_some(),
        ))
    }

    pub fn succeeded(&mut self) {
        self.sync_retry = Backoff::default();
    }
    pub fn handshake(&mut self) {
        self.reconnect = Backoff::default();
    }
}
