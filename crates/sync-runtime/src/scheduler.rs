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

#[derive(Debug, PartialEq)]
pub(crate) enum Settled {
    Continue,
    Idle,
    Done,
}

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

#[derive(Default, PartialEq)]
enum Execution {
    #[default]
    Idle,
    Draining,
    RetryWait,
}

pub(crate) enum Event {
    Connect,
    Connected,
    Reconnect,
}

pub(crate) enum Work {
    Pull,
    Push,
    Both,
}

#[derive(Default)]
struct Batch {
    pull: bool,
    push: bool,
}

impl Batch {
    fn take_from(&mut self, other: &mut Self) {
        self.pull |= std::mem::take(&mut other.pull);
        self.push |= std::mem::take(&mut other.push);
    }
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

pub(crate) enum Completed {
    Pull,
    Push {
        has_more: bool,
        should_pull_after_push: bool,
        stop_reason: Option<StopReason>,
    },
}

#[derive(Debug, PartialEq)]
pub(crate) enum Action {
    Pull,
    Push { priority_entry_ids: Vec<String> },
    Stop { reason: StopReason },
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

#[derive(Default, PartialEq)]
enum Foreground {
    #[default]
    Idle,
    Listing,
    Saving,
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
    execution: Execution,
    generation: u64,
    pending: Batch,
    running: Batch,
    priority: Vec<String>,
    // Only hints. The store owns the edits, even after a restart or overflow.
    saves: Vec<String>,
    save_signal: Weak<SaveSignal>,
    foreground: Foreground,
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
            live_and_idle: self.connection == Connection::Live && self.execution == Execution::Idle,
            #[cfg(test)]
            pending_pull: self.pending.pull,
            #[cfg(test)]
            pending_push: self.pending.push,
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
        !self.is_current(generation) || self.pending.pull && !self.pull_paused()
    }

    pub(crate) fn saved(&mut self, path: &str) {
        const MAX_SAVES: usize = 32;
        if self.execution == Execution::Draining && !self.saves.iter().any(|p| p == path) {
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
        if self.foreground == Foreground::Listing && self.has_saves() {
            self.running.push = true;
            self.pending.pull = true;
            self.foreground = Foreground::Saving;
        }
        self.pull_paused()
    }

    pub(crate) fn pull_paused(&self) -> bool {
        self.foreground == Foreground::Saving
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
        match work {
            Work::Pull => self.pending.pull = true,
            Work::Push => self.pending.push = true,
            Work::Both => {
                self.pending = Batch {
                    pull: true,
                    push: true,
                }
            }
        }
        if self.pending.pull {
            self.interrupt_push();
        }
    }

    pub fn requeue(&mut self, priority: Option<Vec<String>>) {
        self.foreground = Foreground::Idle;
        if let Some(entries) = priority {
            self.priority = entries;
            self.queue(Work::Push);
        }
        self.pending.take_from(&mut self.running);
    }

    fn next(&self) -> Option<Action> {
        // Recovery may need a local path owner to commit before the pull can proceed.
        if self.running.pull && (!self.running.push || self.priority.is_empty()) {
            Some(Action::Pull)
        } else if self.running.push {
            Some(Action::Push {
                priority_entry_ids: self.priority.clone(),
            })
        } else {
            None
        }
    }

    pub fn begin_batch(&mut self, generation: u64) -> Option<Action> {
        if !self.is_current(generation) || !(self.pending.pull || self.pending.push) {
            return None;
        }
        self.execution = Execution::Draining;
        self.running.take_from(&mut self.pending);
        // Never interrupt a pull needed by stale-base or ownership recovery.
        self.foreground = if self.running.pull && self.priority.is_empty() {
            Foreground::Listing
        } else {
            Foreground::Idle
        };
        self.next()
    }

    pub fn advance_batch(&mut self, generation: u64, completed: Completed) -> Option<Action> {
        if !self.is_current(generation) {
            return None;
        }
        match completed {
            Completed::Pull => self.running.pull = false,
            Completed::Push {
                has_more,
                should_pull_after_push,
                stop_reason,
            } => {
                self.running.push = false;
                self.foreground = Foreground::Idle;
                if !has_more {
                    self.priority.clear();
                }
                if let Some(reason) = stop_reason {
                    return Some(Action::Stop { reason });
                }
                self.pending.push |= has_more;
                self.running.pull |= should_pull_after_push;
            }
        }
        self.next()
    }

    // Notifications can arrive between the last batch and the host observing
    // its completion. Check again before publishing an idle transition.
    pub fn settle(&mut self, run: u64, retrying: bool, blocked: bool, debounced: bool) -> Settled {
        if !self.is_current(run) {
            return Settled::Done;
        }
        let pending = self.pending.pull || self.pending.push;
        if pending && !retrying && !blocked {
            return Settled::Continue;
        }
        self.execution = if retrying {
            Execution::RetryWait
        } else {
            Execution::Idle
        };
        if self.connection == Connection::Live && !pending && !retrying && !debounced {
            Settled::Idle
        } else {
            Settled::Done
        }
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
