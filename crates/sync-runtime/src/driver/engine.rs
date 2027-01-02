//! All mutations of the live control plane and offline replay go through
//! this adapter. Keep observation synchronous, lazy and free of host calls.
mod project;
mod replay;
use crate::execution::projection::Cast;
pub use replay::replay;

use super::{Completed, Settled};
use sync_core::planner::control::{
    self as p,
    failure::{Kind, SyncFailure},
    scan::{Recheck, Scan},
    time::{Delays, Gates, Retry},
};
use sync_trace::{self as t, Event};

#[derive(Default)]
pub(super) struct Engine {
    planner: p::Control,
    epoch: u64,
    recorder: Option<t::Recorder>,
}

// Pure queries can borrow Control. No DerefMut, so new mutations cannot
// accidentally bypass the trace.
impl std::ops::Deref for Engine {
    type Target = p::Control;
    fn deref(&self) -> &Self::Target {
        &self.planner
    }
}

impl Engine {
    fn state(&self) -> t::State {
        t::State {
            store_epoch: self.epoch,
            control: self.planner.snapshot().cast(),
        }
    }

    pub(super) fn recording(&mut self, enabled: bool) -> t::Observer {
        self.recorder = enabled.then(|| t::Recorder::new(self.state()));
        self.observer()
    }
    pub(super) fn observer(&self) -> t::Observer {
        self.recorder
            .as_ref()
            .map(t::Recorder::observer)
            .unwrap_or_default()
    }
    pub(super) fn snapshot_trace(&self) -> Option<t::Trace> {
        self.recorder.as_ref().map(t::Recorder::snapshot)
    }
    fn record(&self, project: impl FnOnce() -> Event) {
        if let Some(recorder) = &self.recorder {
            recorder.record(project(), self.state());
        }
    }
    pub(super) fn read_only(&mut self, enter: bool) {
        self.planner.read_only(enter);
        self.record(|| Event::ReadOnly { enter });
    }
    pub(super) fn replace_store(&mut self) {
        self.planner.replace_store();
        self.epoch = self.epoch.wrapping_add(1);
        self.record(|| Event::ReplaceStore);
    }
    pub(super) fn link(&mut self, event: p::Link) -> Option<&'static str> {
        let result = self.planner.link(event);
        self.record(|| Event::Link {
            link: event.cast(),
            notify: result.is_some(),
        });
        result
    }
    pub(super) fn observe(&mut self, event: p::Event<'_>) -> p::Reaction {
        let input = self
            .recorder
            .as_ref()
            .map(|_| project::input(&self.planner, event));
        let reaction = self.planner.observe(event);
        if let Some(input) = input {
            self.record(|| Event::Observe {
                input,
                reaction: reaction.cast(),
            });
        }
        reaction
    }
    pub(super) fn take_saves(&mut self) -> Vec<String> {
        let saves = self.planner.take_saves();
        self.record(|| Event::TakeSaves { count: saves.len() });
        saves
    }
    pub(super) fn failed(
        &mut self,
        delivery: Option<p::Delivery>,
        kind: Option<Kind>,
        previous_changes: u8,
    ) -> Option<SyncFailure> {
        let cause = self
            .recorder
            .as_ref()
            .map(|_| project::failure(kind.as_ref(), previous_changes));
        let result = self.planner.failed(delivery, kind, previous_changes);
        if let Some(kind) = cause {
            self.record(|| Event::Failed {
                delivery: delivery.map(Cast::cast),
                kind,
                action: result.as_ref().cast(),
            });
        }
        result
    }
    pub(super) fn requeue(&mut self, reason: t::Requeue, priority: Option<Vec<String>>) {
        let count = priority.as_ref().map(Vec::len);
        self.planner.requeue(priority);
        self.record(|| Event::Requeue {
            reason,
            priority: count,
        });
    }
}

// A direct planner call names its arguments once. Capture projects them
// lazily and replay calls the same adapter with only those arguments.
// Calls that consume private data or change the epoch stay explicit above.
macro_rules! planner_calls {
    (
        signals { $($signal:ident => $unit:ident),+ $(,)? }
        $($receiver:ty {
            $($method:ident($($arg:ident: $ty:ty),*) -> $ret:ty =>
                $variant:ident { $out:ident $(: $project:expr)? };)+
        })+
    ) => {
        impl Engine {
            $(
                pub(super) fn $signal(&mut self) {
                    self.planner.$signal();
                    self.record(|| Event::$unit);
                }
            )+
            $($(
                pub(super) fn $method(self: $receiver, $($arg: $ty),*) -> $ret {
                    let $out = self.planner.$method($($arg),*);
                    self.record(|| Event::$variant {
                        $($arg: $arg.cast(),)*
                        $out $(: $project)?,
                    });
                    $out
                }
            )+)+

            fn step(&mut self, op: t::Operation, serial: usize) -> Option<()> {
                use t::Operation::*;
                match op {
                    $($unit => self.$signal(),)+
                    $($($variant { $($arg),* } => { self.$method($($arg.cast()),*); })+)+
                    ReadOnly { enter } => self.read_only(enter),
                    ReplaceStore => self.replace_store(),
                    Link { link } => { self.link(link.cast()); }
                    Observe { input } => self.replay_input(input, serial)?,
                    TakeSaves => { self.take_saves(); }
                    Failed { delivery, kind } => {
                        let (kind, previous) = replay::failure(kind)?;
                        self.failed(delivery.cast(), kind, previous);
                    }
                    Requeue { reason, priority } => self.requeue(reason, replay::priority(priority)?),
                }
                Some(())
            }
        }
    };
}

planner_calls! {
    signals {
        stop => Stop,
        dispose => Dispose,
        end_poll => EndPoll,
        succeeded => Succeeded,
        handshake => Handshake,
    }
    &Self {
        may_drain(run: u64, mode: p::Drain, gates: Gates, deferred: bool)
            -> bool => MayDrain { allowed };
        complete(gates: Gates) -> bool => Complete { complete };
        transferred(gates: Gates) -> bool => Transferred { complete };
        after_scan(scan: Scan, deferred_files: bool, gates: Gates) -> bool => AfterScan { complete };
        recheck(periodic: bool, busy: bool, gates: Gates)
            -> Recheck => Recheck { result: result.cast() };
    }
    &mut Self {
        start() -> bool => Start { accepted };
        checkpoint() -> bool => Checkpoint { paused };
        begin_poll(run: u64) -> bool => BeginPoll { accepted };
        begin(run: u64) -> Option<p::Issued> => Begin { issued: issued.as_ref().cast() };
        completed(delivery: p::Delivery, result: Completed)
            -> p::Report => Completed { report: report.cast() };
        settle(run: u64, gates: Gates, deferred: bool)
            -> Settled => Settle { result: result.cast() };
        retry(disconnected: bool, gates: Gates, deferred: bool, delays: Delays)
            -> p::RetryPlan => Retry { plan: plan.cast() };
        reconnect(run: u64, delays: Delays)
            -> Option<(Retry, bool)> => Reconnect { plan: plan.cast() };
    }
}
