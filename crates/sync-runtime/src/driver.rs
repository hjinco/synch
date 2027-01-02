//! Execute the planner's commands, track timers and serialize the live socket and drain queues.
pub mod connection;
mod drain;
mod engine;
use engine::Engine;
pub use engine::replay;
/// Identifies the compiled local decision implementation on both hosts.
pub const ENGINE_ID: u64 = include!(concat!(env!("OUT_DIR"), "/engine.rs"));
pub const SCHEDULER: u32 = 1;
pub const LOCAL: u32 = 2;
pub const V3_PUSH: u32 = 4;
pub const V3_PULL: u32 = 8;
pub const EFFECTS: u32 = 16;
pub const LEGACY: u32 = 32;
pub const FEATURES: u32 = SCHEDULER | LOCAL | V3_PUSH | V3_PULL | EFFECTS | LEGACY;
pub mod errors;
pub(crate) mod lifecycle;
pub(crate) mod queue;
mod runner;
mod state;
pub mod status;
mod timers;
pub mod trace;

pub use drain::Driver;
pub use runner::Control;
pub use state::{SESSION_STORE_CHANGED, StoreWatch};
pub use sync_core::scheduler::{
    push::run::{PushResult, Stale},
    turns::StopReason,
};
pub use timers::{CancelTimer, Clock, Tick, Timer};

pub(crate) use state::Scheduler;
pub(crate) use sync_core::planner::control::{Command, Event as Input, Link as Event};
pub(crate) use sync_core::scheduler::turns::{Completed, Settled, Work};

use crate::execution::admission::Admission;
use drain::drain;
use serde::Serialize;
use std::{
    cell::Cell,
    rc::{Rc, Weak},
    task::Waker,
};
use sync_core::planner::control::Connection;
use timers::Timers;

pub(crate) type Action = sync_core::scheduler::turns::Action<String>;

pub(crate) struct Status {
    pub generation: u64,
    pub active: bool,
    #[cfg(test)]
    pub live_and_idle: bool,
    #[cfg(test)]
    pub pending_pull: bool,
    #[cfg(test)]
    pub pending_push: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Retry {
    pub attempt: u32,
    pub delay_ms: f64,
}

impl From<sync_core::planner::control::time::Retry> for Retry {
    fn from(r: sync_core::planner::control::time::Retry) -> Self {
        Self {
            attempt: r.attempt,
            delay_ms: r.delay_ms,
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
pub(crate) struct Schedule {
    engine: Engine,
    consecutive_changes: u8,
    save_signal: Weak<SaveSignal>,
    push_admission: Weak<Admission>,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            engine: Engine::default(),
            consecutive_changes: 0,
            save_signal: Weak::new(),
            push_admission: Weak::new(),
        }
    }
}

impl Schedule {
    pub(crate) fn deferred(schedule: &std::cell::RefCell<Self>, io: &impl Control) -> bool {
        let pending = schedule.borrow().engine.rules_pending();
        pending || io.interval_ms() > 0. || io.defer()
    }

    pub fn active(&self) -> bool {
        self.engine.active()
    }

    pub fn status(&self) -> Status {
        Status {
            generation: self.engine.generation(),
            active: self.active(),
            #[cfg(test)]
            live_and_idle: self.engine.live_and_idle(),
            #[cfg(test)]
            pending_pull: self.engine.pending().pull,
            #[cfg(test)]
            pending_push: self.engine.pending().push,
        }
    }

    pub fn is_current(&self, generation: u64) -> bool {
        self.engine.current(generation)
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
        self.engine.yield_push(generation)
    }

    pub(crate) fn saved(&mut self, path: &str) {
        self.observe(Input::Saved(path));
    }

    pub(crate) fn observe(&mut self, event: Input<'_>) -> Command {
        let reaction = self.engine.observe(event);
        if reaction.interrupt_push {
            self.interrupt_push();
        }
        if reaction.command == Command::WakeSaves
            && let Some(signal) = self.save_signal.upgrade()
        {
            signal.changed.set(true);
            if let Some(waiter) = signal.waiter.take() {
                waiter.wake();
            }
        }
        reaction.command
    }

    pub(crate) fn watch_saves(&mut self) -> Rc<SaveSignal> {
        let signal = Rc::default();
        self.save_signal = Rc::downgrade(&signal);
        signal
    }

    pub(crate) fn has_saves(&self) -> bool {
        self.engine.has_saves()
    }

    pub(crate) fn take_saves(&mut self) -> Vec<String> {
        self.engine.take_saves()
    }

    // Only a scheduled v3 pull can pause, after a complete, gap-free page.
    // Give the foreground edits one push turn before listing from that prefix.
    pub(crate) fn pause_for_saves(&mut self) -> bool {
        self.engine.checkpoint()
    }

    pub(crate) fn pull_paused(&self) -> bool {
        self.engine.pull_paused()
    }

    pub fn dispatch(&mut self, event: Event) -> Option<&'static str> {
        self.engine.link(event)
    }

    pub fn queue(&mut self, work: Work) {
        self.observe(Input::Request(work));
    }

    pub(crate) fn claims_pending(&mut self, pending: bool) {
        self.observe(Input::ClaimsPending(pending));
    }
}

#[cfg(test)]
mod tests;
