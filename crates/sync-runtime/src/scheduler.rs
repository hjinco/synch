pub(crate) mod queue;
mod state;
pub(crate) use state::Scheduler;
pub use state::{SESSION_STORE_CHANGED, StoreWatch};
pub mod connection;
mod drain;
pub mod errors;
pub(crate) mod lifecycle;
mod runner;
pub mod status;
mod timers;
use crate::push::admission::Admission;
pub use crate::push::service::{PushResult, Stale, StopReason};
use drain::drain;
pub use drain::{Driver, Runtime};
pub use runner::Control;
use serde::Serialize;
use std::{
    cell::Cell,
    rc::{Rc, Weak},
    task::Waker,
};
use timers::Timers;
pub use timers::{CancelTimer, Clock, Tick, Timer};

use sync_core::scheduler::turns::Turns;
pub(crate) use sync_core::scheduler::turns::{Completed, Settled, Work};
pub(crate) type Action = sync_core::scheduler::turns::Action<String>;

#[derive(Default, PartialEq, Clone, Copy)]
enum Connection {
    #[default]
    Stopped,
    ReadOnly,
    Disposed,
    Starting,
    Connecting,
    Live,
    Reconnecting,
}

pub(crate) enum Event {
    Connect,
    Connected,
    Reconnect,
}

pub(crate) struct Status {
    pub generation: u64,
    pub active: bool,
    pub live_and_idle: bool,
    #[cfg(test)]
    pub pending_pull: bool,
    #[cfg(test)]
    pub pending_push: bool,
}

#[derive(Default)]
struct Backoff(u32);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Retry {
    pub attempt: u32,
    pub delay_ms: f64,
}

impl Backoff {
    fn next(&mut self, base_ms: f64, max_ms: f64) -> Retry {
        let delay_ms = if base_ms == 0.0 {
            0.0
        } else {
            (base_ms * 2_f64.powi(self.0.min(1024) as i32)).min(max_ms)
        };
        self.0 = self.0.saturating_add(1);
        Retry {
            attempt: self.0,
            delay_ms,
        }
    }
}

// A push may have a free slot and only a slow file left. Wake it even
// when no transfer is completing. A cancelled window drops its own waker.
#[derive(Default)]
pub(crate) struct SaveSignal {
    changed: Cell<bool>,
    waiter: Cell<Option<Waker>>,
}

impl SaveSignal {
    pub(crate) fn changed(&self, waker: &Waker) -> bool {
        if self.changed.take() {
            return true;
        }
        self.waiter.set(Some(waker.clone()));
        false
    }
}

/// One per runtime. Notifications arriving during I/O stay pending for the next batch.
#[derive(Default)]
pub(crate) struct Schedule {
    connection: Connection,
    generation: u64,
    turns: Turns<String>,
    // Only hints. The store owns the edits, even after a restart or overflow.
    saves: Vec<String>,
    save_signal: Weak<SaveSignal>,
    push_admission: Weak<Admission>,
    sync_retry: Backoff,
    reconnect: Backoff,
    polling: bool,
    rules_pending: bool,
    pub(crate) claims_pending: bool,
}

impl Schedule {
    pub(crate) fn deferred(schedule: &std::cell::RefCell<Self>, io: &impl Control) -> bool {
        let pending = schedule.borrow().rules_pending;
        pending || io.interval_ms() > 0. || io.defer()
    }

    pub fn active(&self) -> bool {
        !matches!(
            self.connection,
            Connection::Stopped | Connection::ReadOnly | Connection::Disposed
        )
    }

    pub fn status(&self) -> Status {
        Status {
            generation: self.generation,
            active: self.active(),
            live_and_idle: self.connection == Connection::Live && self.turns.idle(),
            #[cfg(test)]
            pending_pull: self.turns.pending().pull,
            #[cfg(test)]
            pending_push: self.turns.pending().push,
        }
    }

    pub fn is_current(&self, generation: u64) -> bool {
        self.active() && self.generation == generation
    }

    // Scheduled drains are serialized. If every reader is waiting for memory,
    // a pull or stop can be the only event capable of waking the current push.
    pub fn watch_push(&mut self, generation: u64, admission: &Rc<Admission>) {
        if self.should_yield_push(generation) {
            admission.stop();
        } else {
            self.push_admission = Rc::downgrade(admission);
        }
    }

    fn interrupt_push(&mut self) {
        if let Some(admission) = std::mem::take(&mut self.push_admission).upgrade() {
            admission.stop();
        }
    }

    pub fn should_yield_push(&self, generation: u64) -> bool {
        !self.is_current(generation) || self.turns.yield_push()
    }

    pub(crate) fn saved(&mut self, path: &str) {
        const MAX_SAVES: usize = 32;
        if self.turns.draining() && !self.saves.iter().any(|p| p == path) {
            if self.saves.len() == MAX_SAVES {
                self.saves.remove(0);
            }
            self.saves.push(path.into());
            if let Some(signal) = self.save_signal.upgrade() {
                signal.changed.set(true);
                if let Some(waiter) = signal.waiter.take() {
                    waiter.wake();
                }
            }
        }
    }

    pub(crate) fn watch_saves(&mut self) -> Rc<SaveSignal> {
        let signal = Rc::default();
        self.save_signal = Rc::downgrade(&signal);
        signal
    }

    pub(crate) fn has_saves(&self) -> bool {
        !self.saves.is_empty()
    }

    pub(crate) fn take_saves(&mut self) -> Vec<String> {
        std::mem::take(&mut self.saves)
    }

    // Only a scheduled v3 pull can pause, after a complete, gap-free page.
    // Give the foreground edits one push turn before listing from that prefix.
    pub(crate) fn pause_for_saves(&mut self) -> bool {
        self.turns.checkpoint(self.has_saves())
    }

    pub(crate) fn pull_paused(&self) -> bool {
        self.turns.pull_paused()
    }

    pub fn dispatch(&mut self, event: Event) -> Option<&'static str> {
        let (connection, notification) = match event {
            _ if !self.active() => return None,
            Event::Connect => (Connection::Connecting, "connecting"),
            Event::Connected => (Connection::Live, "live"),
            Event::Reconnect => (Connection::Reconnecting, "reconnecting"),
        };
        if self.connection == connection {
            return None;
        }
        self.connection = connection;
        Some(notification)
    }

    pub fn queue(&mut self, work: Work) {
        self.turns.request(work);
        if self.turns.pending().pull {
            self.interrupt_push();
        }
    }

    pub fn requeue(&mut self, priority: Option<Vec<String>>) {
        self.turns.requeue(priority);
    }

    pub fn begin_batch(&mut self, generation: u64) -> Option<Action> {
        if !self.is_current(generation) {
            return None;
        }
        self.turns.begin()
    }

    pub fn advance_batch(&mut self, generation: u64, completed: Completed) -> Option<Action> {
        if !self.is_current(generation) {
            return None;
        }
        self.turns.advance(completed)
    }

    pub fn settle(&mut self, run: u64, retrying: bool, blocked: bool, debounced: bool) -> Settled {
        if !self.is_current(run) {
            return Settled::Done;
        }
        self.turns.settle(
            self.connection == Connection::Live,
            retrying,
            blocked,
            debounced,
        )
    }

    pub fn next_retry(&mut self, base_ms: f64, max_ms: f64) -> Retry {
        self.sync_retry.next(base_ms, max_ms)
    }
    pub fn reset_retry(&mut self) {
        self.sync_retry = Backoff::default();
    }
    pub fn next_reconnect(&mut self, base_ms: f64, max_ms: f64) -> f64 {
        self.reconnect.next(base_ms, max_ms).delay_ms
    }
    pub fn reset_reconnect(&mut self) {
        self.reconnect = Backoff::default();
    }
}

#[cfg(test)]
mod tests;
