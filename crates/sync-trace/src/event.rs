use crate::{File, state::*};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

/// Bump on incompatible changes to the evidence or replay semantics.
pub const VERSION: u32 = 1;
pub const MAX_RECORDS: usize = 2048;

/// A prefix may be evicted. The checkpoint always immediately precedes
/// the first retained record. The end detects truncated exports.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trace {
    pub version: u32,
    pub dropped: u64,
    pub end: u64,
    pub initial: State,
    pub records: VecDeque<Record>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct State {
    pub store_epoch: u64,
    pub control: ControlState,
}

/// One complete decision and its resulting state, or an observation of
/// work outside the control plane. Sequence is local to this recording.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub seq: u64,
    pub event: Event,
    pub after: State,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Event {
    Start {
        accepted: bool,
    },
    Stop,
    ReadOnly {
        enter: bool,
    },
    Dispose,
    ReplaceStore,
    Link {
        link: Link,
        notify: bool,
    },
    Observe {
        input: Input,
        reaction: Reaction,
    },
    TakeSaves {
        count: usize,
    },
    Checkpoint {
        paused: bool,
    },
    BeginPoll {
        run: u64,
        accepted: bool,
    },
    EndPoll,
    MayDrain {
        run: u64,
        mode: Drain,
        gates: Gates,
        deferred: bool,
        allowed: bool,
    },
    Complete {
        gates: Gates,
        complete: bool,
    },
    Transferred {
        gates: Gates,
        complete: bool,
    },
    AfterScan {
        scan: Scan,
        deferred_files: bool,
        gates: Gates,
        complete: bool,
    },
    Recheck {
        periodic: bool,
        busy: bool,
        gates: Gates,
        result: Recheck,
    },
    Begin {
        run: u64,
        issued: Option<Turn>,
    },
    Completed {
        delivery: Receipt,
        result: Completion,
        report: Report,
    },
    Failed {
        delivery: Option<Receipt>,
        kind: Failure,
        action: FailureAction,
    },
    Requeue {
        reason: Requeue,
        priority: Option<usize>,
    },
    Settle {
        run: u64,
        gates: Gates,
        deferred: bool,
        result: Settled,
    },
    Retry {
        disconnected: bool,
        gates: Gates,
        deferred: bool,
        delays: Delays,
        plan: RetryPlan,
    },
    Reconnect {
        run: u64,
        delays: Delays,
        plan: Option<Reconnect>,
    },
    Succeeded,
    Handshake,
    /// These observations explain the context of a control decision.
    /// They are never sent to a host during replay.
    Host(HostEvent),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Input {
    Request(Work),
    /// Only equality with a queued save can influence the control plane.
    /// None denotes a new path. No name or stable hash enters a trace.
    Saved {
        matching_slot: Option<usize>,
    },
    LocalChanged {
        deferred: bool,
    },
    RemoteChanged,
    ScanCompleted(Scan),
    Ready(Gates),
    TimerFired(Timer),
    ClaimsPending(bool),
    RulesPending(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Turn {
    Pull,
    Push { priority: usize },
    StopQuota,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub sequence: u64,
    pub worker: TurnWorker,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Completion {
    Pull,
    Push {
        has_more: bool,
        pull_after: bool,
        quota: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Report {
    Stale,
    Next(Turn),
    Complete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Failure {
    Other,
    History,
    Unavailable,
    UpdateRequired,
    Paused,
    Connection,
    Rules,
    Dependencies(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum FailureAction {
    Stale,
    StopHistoryMismatch,
    StopUpdateRequired,
    StopUnavailable,
    StopPaused,
    Retry {
        priority: Option<usize>,
        surface: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Requeue {
    Disconnected,
    Cancelled,
    Explicit,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delays {
    pub base: Option<Millis>,
    pub max: Option<Millis>,
}

/// Non-finite host inputs must neither become JSON null nor capture NaN payloads.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Millis {
    Value(f64),
    Invalid(NonFinite),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NonFinite {
    Nan,
    PositiveInfinity,
    NegativeInfinity,
}

impl From<f64> for Millis {
    fn from(ms: f64) -> Self {
        match ms {
            f64::INFINITY => Self::Invalid(NonFinite::PositiveInfinity),
            f64::NEG_INFINITY => Self::Invalid(NonFinite::NegativeInfinity),
            n if n.is_nan() => Self::Invalid(NonFinite::Nan),
            n => Self::Value(n),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Retry {
    pub attempt: u32,
    pub delay_ms: Millis,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetryPlan {
    Wait,
    Scheduled,
    Arm(Retry),
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reconnect {
    pub retry: Retry,
    pub notify: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum HostEvent {
    Dispatch {
        delivery: u64,
    },
    Recover {
        count: usize,
    },
    Discarded {
        delivery: u64,
    },
    Arm {
        timer: Timer,
        registration: u64,
        delay_ms: Millis,
    },
    Cancel {
        timer: Timer,
        registration: u64,
    },
    Fire {
        timer: Timer,
        registration: u64,
        outcome: Fire,
    },
    File {
        activity: u64,
        window: Option<u64>,
        file: u64,
        command: File,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Fire {
    Accepted,
    Superseded,
    Foreign,
}
