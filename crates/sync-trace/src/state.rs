//! Portable scheduler snapshots. No store handles, paths or priority IDs.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Link {
    Connect,
    Connected,
    Reconnect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Drain {
    Immediate,
    Automatic,
    Scheduled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Notice {
    Silent,
    Scheduled,
    Retrying,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Timer {
    Poll,
    Periodic,
    Push,
    SyncRetry,
    SnapshotRetry,
    Reconnect,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Work {
    Pull,
    Push,
    Both,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Settled {
    Continue,
    AwaitLocal,
    Pending,
    Idle,
    Done,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Execution {
    #[default]
    Idle,
    Draining,
    RetryWait,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Foreground {
    #[default]
    Idle,
    Listing,
    Saving,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TurnWorker {
    Pull,
    Push,
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Recheck {
    Skip,
    Rearm,
    Scan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Scan {
    pub upserts: usize,
    pub deletes: usize,
    pub deferred_reads: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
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

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reaction {
    pub interrupt_push: bool,
    pub command: Command,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Gates {
    pub debounce: bool,
    pub local: bool,
    pub retry: bool,
    pub reconnect: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Requests {
    pub pull: bool,
    pub push: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Turns {
    pub execution: Execution,
    pub pending: Requests,
    pub running: Requests,
    pub foreground: Foreground,
    pub priority: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ControlState {
    pub connection: Connection,
    pub generation: u64,
    pub turns: Turns,
    pub last_delivery: u64,
    pub issued: Option<TurnWorker>,
    pub saves: usize,
    pub claims_pending: bool,
    pub deferred_reads: bool,
    pub rules_pending: bool,
    pub polling: bool,
    pub sync_retry: u32,
    pub reconnect: u32,
}
