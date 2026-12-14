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
use std::rc::{Rc, Weak};
pub(crate) use timers::Timer;
use timers::Timers;
pub use timers::{CancelTimer, Clock, Tick};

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

/// One per runtime. Notifications arriving during I/O stay pending for the next batch.
#[derive(Default)]
pub(crate) struct Schedule {
    connection: Connection,
    execution: Execution,
    generation: u64,
    pending: Batch,
    running: Batch,
    priority: Vec<String>,
    push_admission: Weak<Admission>,
    sync_retry: Backoff,
    reconnect: Backoff,
    polling: bool,
    rules_pending: bool,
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
        !self.is_current(generation) || self.pending.pull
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
