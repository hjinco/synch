//! Exhaustive translations at the boundary between the no_std planner and
//! the portable trace format. Neither crate depends on the other.
use super::*;
use p::{Checkpoint, TurnCheckpoint, failure::Stop};
use sync_core::scheduler::turns::{Execution, Foreground, Requests, StopReason, Work};

use crate::execution::projection::{fields, mirror};

mirror! {
    p::Connection => t::Connection {
        Stopped, ReadOnly, Disposed, Starting, Connecting, Live, Reconnecting
    }
    Execution => t::Execution { Idle, Draining, RetryWait }
    Foreground => t::Foreground { Idle, Listing, Saving }
    p::Worker => t::TurnWorker { Pull, Push, Stop }
    p::Link => t::Link { Connect, Connected, Reconnect }
    p::Notice => t::Notice { Silent, Scheduled, Retrying }
    p::Drain => t::Drain { Immediate, Automatic, Scheduled }
    p::time::Timer => t::Timer { Poll, Periodic, Push, SyncRetry, SnapshotRetry, Reconnect }
    Work => t::Work { Pull, Push, Both }
    Recheck => t::Recheck { Skip, Rearm, Scan }
    Settled => t::Settled { Continue, AwaitLocal, Pending, Idle, Done }
}

fields! {
    Gates => t::Gates { debounce, local, retry, reconnect }
    Scan => t::Scan { upserts, deletes, deferred_reads }
    Requests => t::Requests { pull, push }
    TurnCheckpoint => t::Turns { execution, pending, running, foreground, priority }
    Checkpoint => t::ControlState {
        connection, generation, turns, last_delivery, issued, saves, claims_pending,
        deferred_reads, rules_pending, polling, sync_retry, reconnect
    }
    Delays => t::Delays { base, max }
}

pub(super) fn input(planner: &p::Control, event: p::Event<'_>) -> t::Input {
    use p::Event::*;
    match event {
        Request(w) => t::Input::Request(w.cast()),
        Saved(path) => t::Input::Saved {
            matching_slot: planner.matching_slot(path),
        },
        LocalChanged { deferred } => t::Input::LocalChanged { deferred },
        RemoteChanged => t::Input::RemoteChanged,
        ScanCompleted(s) => t::Input::ScanCompleted(s.cast()),
        Ready(g) => t::Input::Ready(g.cast()),
        TimerFired(timer) => t::Input::TimerFired(timer.cast()),
        ClaimsPending(value) => t::Input::ClaimsPending(value),
        RulesPending(value) => t::Input::RulesPending(value),
    }
}

impl Cast<t::Reaction> for p::Reaction {
    fn cast(self) -> t::Reaction {
        use p::Command::*;
        let command = match self.command {
            Wait => t::Command::Wait,
            AwaitLocal => t::Command::AwaitLocal,
            WakeSaves => t::Command::WakeSaves,
            Debounce => t::Command::Debounce,
            Scheduled => t::Command::Scheduled,
            Changed => t::Command::Changed,
            Run(n) => t::Command::Run(n.cast()),
            Idle => t::Command::Idle,
            Poll => t::Command::Poll,
            Periodic => t::Command::Periodic,
            RetrySnapshots => t::Command::RetrySnapshots,
            Reconnect => t::Command::Reconnect,
        };
        t::Reaction {
            interrupt_push: self.interrupt_push,
            command,
        }
    }
}

impl Cast<t::Turn> for &p::Issued {
    fn cast(self) -> t::Turn {
        use super::super::Action;
        match &self.action {
            Action::Pull => t::Turn::Pull,
            Action::Push { priority_entry_ids } => t::Turn::Push {
                priority: priority_entry_ids.len(),
            },
            Action::Stop {
                reason: StopReason::StorageQuotaExceeded,
            } => t::Turn::StopQuota,
        }
    }
}
impl Cast<t::Report> for &p::Report {
    fn cast(self) -> t::Report {
        match self {
            p::Report::Complete => t::Report::Complete,
            p::Report::Stale => t::Report::Stale,
            p::Report::Next(issued) => t::Report::Next(issued.cast()),
        }
    }
}
impl Cast<t::Receipt> for p::Delivery {
    fn cast(self) -> t::Receipt {
        t::Receipt {
            sequence: self.sequence(),
            worker: self.worker().cast(),
        }
    }
}
impl Cast<p::Delivery> for t::Receipt {
    fn cast(self) -> p::Delivery {
        p::Delivery::from_parts(self.sequence, self.worker.cast())
    }
}
impl Cast<t::Completion> for Completed {
    fn cast(self) -> t::Completion {
        match self {
            Self::Pull => t::Completion::Pull,
            Self::Push {
                has_more,
                should_pull_after_push,
                stop_reason,
            } => t::Completion::Push {
                has_more,
                pull_after: should_pull_after_push,
                quota: matches!(stop_reason, Some(StopReason::StorageQuotaExceeded)),
            },
        }
    }
}
impl Cast<Completed> for t::Completion {
    fn cast(self) -> Completed {
        match self {
            Self::Pull => Completed::Pull,
            Self::Push {
                has_more,
                pull_after,
                quota,
            } => Completed::Push {
                has_more,
                should_pull_after_push: pull_after,
                stop_reason: quota.then_some(StopReason::StorageQuotaExceeded),
            },
        }
    }
}

pub(super) fn failure(kind: Option<&Kind>, previous: u8) -> t::Failure {
    match kind {
        None => t::Failure::Other,
        Some(Kind::History) => t::Failure::History,
        Some(Kind::Unavailable) => t::Failure::Unavailable,
        Some(Kind::UpdateRequired) => t::Failure::UpdateRequired,
        Some(Kind::Paused) => t::Failure::Paused,
        Some(Kind::CommitRejected) => t::Failure::CommitRejected,
        Some(Kind::Connection) => t::Failure::Connection,
        Some(Kind::Rules) => t::Failure::Rules,
        Some(Kind::TransferChanged) => t::Failure::TransferChanged { previous },
        Some(Kind::Dependencies(ids)) => t::Failure::Dependencies(ids.len()),
    }
}

impl Cast<t::FailureAction> for Option<&SyncFailure> {
    fn cast(self) -> t::FailureAction {
        use t::FailureAction::*;
        match self {
            None => Stale,
            Some(SyncFailure::Stop(stop)) => match stop {
                Stop::HistoryMismatch => StopHistoryMismatch,
                Stop::UpdateRequired => StopUpdateRequired,
                Stop::Unavailable => StopUnavailable,
                Stop::Paused => StopPaused,
                Stop::CommitRejected => StopCommitRejected,
            },
            Some(SyncFailure::Retry { priority, surface }) => Retry {
                priority: priority.as_ref().map(Vec::len),
                surface: *surface,
            },
        }
    }
}

impl Cast<t::Millis> for f64 {
    fn cast(self) -> t::Millis {
        self.into()
    }
}

impl Cast<f64> for t::Millis {
    fn cast(self) -> f64 {
        match self {
            t::Millis::Value(n) => n,
            t::Millis::Invalid(t::NonFinite::Nan) => f64::NAN,
            t::Millis::Invalid(t::NonFinite::PositiveInfinity) => f64::INFINITY,
            t::Millis::Invalid(t::NonFinite::NegativeInfinity) => f64::NEG_INFINITY,
        }
    }
}

impl Cast<t::Retry> for Retry {
    fn cast(self) -> t::Retry {
        t::Retry {
            attempt: self.attempt,
            delay_ms: self.delay_ms.into(),
        }
    }
}

impl Cast<t::RetryPlan> for p::RetryPlan {
    fn cast(self) -> t::RetryPlan {
        match self {
            p::RetryPlan::Wait => t::RetryPlan::Wait,
            p::RetryPlan::Scheduled => t::RetryPlan::Scheduled,
            p::RetryPlan::Arm(retry) => t::RetryPlan::Arm(retry.cast()),
        }
    }
}

impl Cast<t::Reconnect> for (Retry, bool) {
    fn cast(self) -> t::Reconnect {
        let (retry, notify) = self;
        t::Reconnect {
            retry: retry.cast(),
            notify,
        }
    }
}
