//! Opt-in, ordered evidence for the controlled clock. Operation IDs are
//! positions in this run's stream. I/O ticket numbers restart in each world.
//! No host times, paths, vault identifiers, key material or payloads.
use crate::{
    Error, Fault,
    clock::{Clock, Lane},
    session::Request,
    trace::Kind,
};
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, rc::Rc};
pub use sync_runtime::scheduler::trace::File;
use sync_runtime::scheduler::trace::Turn as Issued;
use sync_runtime::scheduler::{Timer, trace::EntryId};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Event {
    World(usize),
    Polled {
        ready: bool,
    },
    Advance(f64),
    Sync {
        peer: u64,
        source: Trigger,
        step: Report,
    },
    Local {
        peer: u64,
        change: Change,
    },
    Transaction {
        peer: u64,
        rows: Option<usize>,
    },
    Checkpoint {
        peer: u64,
        cursor: u64,
    },
    Joined(u64),
    Restarted(u64),
    Scheduled {
        peer: u64,
        deferred: bool,
    },
    Idle(u64),
    Retry {
        peer: u64,
        attempt: u32,
        delay_ms: f64,
    },
    Arm {
        peer: u64,
        timer: Alarm,
        delay_ms: f64,
    },
    CancelTimer(usize),
    Fire(usize),
    Enqueue {
        peer: u64,
        ticket: u64,
        lane: Lane,
        not_before: f64,
    },
    Grant(u64),
    Delivered(u64),
    Cancelled(u64),
    Queued {
        peer: u64,
        work: Work,
    },
    Started(usize),
    Finished(usize, Status),
    Reply {
        operation: usize,
        status: u16,
    },
    Commit {
        operation: usize,
        server_cursor: u64,
        acknowledged: Option<u64>,
        broadcast: Option<u64>,
        mutations: usize,
    },
    Receipt(usize, Receipt),
    Injected(u64, Fault),
    Surfaced(u64, Problem),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Change {
    Written,
    ChangedDuringWrite,
    Moved,
    Removed,
    Captured,
    Restored,
    SameStat,
    Replaced,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Trigger {
    Startup,
    Manual,
    Periodic,
    SnapshotRetry,
    LocalChange,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Report {
    Started,
    Reconciled {
        scanned: usize,
        upserts: usize,
        deletes: usize,
    },
    Completed,
}

impl Event {
    pub(crate) fn sync(peer: u64, event: sync_runtime::application::Event<'_>) -> Self {
        use sync_runtime::application::{Event::*, Source};
        let (source, step) = match event {
            SyncStarted { source } => (source, Report::Started),
            SyncCompleted { source } => (source, Report::Completed),
            SyncReconciled { source, scan } => (
                source,
                Report::Reconciled {
                    scanned: scan.files_scanned,
                    upserts: scan.files_queued_for_upsert,
                    deletes: scan.files_queued_for_delete,
                },
            ),
        };
        let source = match source {
            Source::Startup => Trigger::Startup,
            Source::Manual => Trigger::Manual,
            Source::Periodic => Trigger::Periodic,
            Source::SnapshotRetry => Trigger::SnapshotRetry,
            Source::LocalChange => Trigger::LocalChange,
        };
        Self::Sync { peer, source, step }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Work {
    Operation(Kind),
    Transfer(Request),
    Scan,
    Watch(Watch),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Receipt {
    Accepted { revision: u64, cursor: u64 },
    Stale,
    Rejected,
    Invalid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Watch {
    Create,
    Modify,
    Delete,
    Rename,
}

impl From<&sync_runtime::local::events::Change> for Watch {
    fn from(event: &sync_runtime::local::events::Change) -> Self {
        use sync_runtime::local::events::Change::*;
        match event {
            Create => Self::Create,
            Modify => Self::Modify,
            Delete => Self::Delete,
            Rename { .. } => Self::Rename,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Alarm {
    Poll,
    Periodic,
    Push,
    SyncRetry,
    SnapshotRetry,
    Reconnect,
}

impl From<Timer> for Alarm {
    fn from(timer: Timer) -> Self {
        match timer {
            Timer::Poll => Self::Poll,
            Timer::Periodic => Self::Periodic,
            Timer::Push => Self::Push,
            Timer::SyncRetry => Self::SyncRetry,
            Timer::SnapshotRetry => Self::SnapshotRetry,
            Timer::Reconnect => Self::Reconnect,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Complete,
    Scanned {
        scanned: usize,
        upserts: usize,
        deletes: usize,
    },
    UntrackedDelete,
    Excluded,
    Failed(Problem),
    /// Dropped before completion, including cancellation and unwind.
    Dropped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Problem {
    Invalidated,
    Unresolved,
    IgnoredEdit,
    MissingFile,
    StaleFile,
    StaleListing,
    SnapshotChanged,
    DeferredSnapshot,
    Allocation,
    Injected(Fault),
    Http,
    Rejected,
    Worker,
    Other,
}

impl From<&Error> for Problem {
    fn from(error: &Error) -> Self {
        match error {
            Error::Invalidated(_) => Self::Invalidated,
            Error::Unresolved(_) => Self::Unresolved,
            Error::IgnoredEdit(_) => Self::IgnoredEdit,
            Error::MissingFile(_) => Self::MissingFile,
            Error::StaleFile => Self::StaleFile,
            Error::StaleListing => Self::StaleListing,
            Error::SnapshotChanged => Self::SnapshotChanged,
            Error::DeferredSnapshot => Self::DeferredSnapshot,
            Error::Allocation => Self::Allocation,
            Error::Injected(fault) => Self::Injected(*fault),
            Error::Http(_) => Self::Http,
            Error::Rejected(_) => Self::Rejected,
            Error::Worker(_) => Self::Worker,
            Error::Other(_) => Self::Other,
        }
    }
}

/// Keep the full ordered selection even when every selected file is
/// already current and no individual worker is needed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Turn {
    Pull,
    Push { priority: Vec<String> },
    Stop,
    Recover { entries: Vec<String> },
}

impl From<Issued<'_>> for Turn {
    fn from(turn: Issued<'_>) -> Self {
        let anonymize = |ids: &[String]| {
            ids.iter()
                .map(|entry| match entry.parse::<sync_content::v3::Id>() {
                    Ok(id) => crate::digest(&id.bytes()),
                    Err(_) => crate::digest(entry.as_bytes()),
                })
                .collect()
        };
        match turn {
            Issued::Pull => Self::Pull,
            Issued::Push(ids) => Self::Push {
                priority: anonymize(ids),
            },
            Issued::Stop => Self::Stop,
            Issued::Recover(ids) => Self::Recover {
                entries: anonymize(ids),
            },
        }
    }
}

/// Number of host events preceding each planner command. Keeping this
/// separate preserves event positions used by receipts, timers and tickets.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Planned {
    pub after: usize,
    pub peer: u64,
    pub command: Command,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Command {
    Turn(Turn),
    File { entry: String, action: File },
}

#[derive(Default)]
struct History {
    events: Vec<Event>,
    commands: Vec<Planned>,
}

/// Scoped to one explorer run. Sharing this across its successive worlds
/// preserves their boundaries even on an assertion or an early return.
#[derive(Clone, Default)]
pub struct Recording(Rc<RefCell<History>>);

impl Recording {
    /// Identify a ready ticket for a peer-priority scheduling experiment.
    /// Ticket numbers are local to a clock. Never cross a world boundary.
    pub fn ticket_peer(&self, ticket: u64) -> Option<u64> {
        self.0
            .borrow()
            .events
            .iter()
            .rev()
            .take_while(|e| !matches!(e, Event::World(_)))
            .find_map(|&e| match e {
                Event::Enqueue {
                    ticket: id, peer, ..
                } if id == ticket => Some(peer),
                _ => None,
            })
    }

    pub fn take(&self) -> Vec<Event> {
        self.0.take().events
    }

    pub fn take_execution(&self) -> (Vec<Event>, Vec<Planned>) {
        let history = self.0.take();
        (history.events, history.commands)
    }

    fn planned(&self, peer: u64, command: Command) {
        let mut history = self.0.borrow_mut();
        let after = history.events.len();
        history.commands.push(Planned {
            after,
            peer,
            command,
        });
    }

    pub(crate) fn push(&self, event: Event) -> usize {
        let events = &mut self.0.borrow_mut().events;
        let id = events.len();
        events.push(event);
        id
    }
}

pub(crate) struct Operation {
    log: Recording,
    id: usize,
    status: Status,
}

impl Operation {
    pub fn start(&self) {
        self.log.push(Event::Started(self.id));
    }

    pub fn finish(mut self, status: Status) {
        self.status = status;
    }

    pub fn reply(&self, status: u16) {
        self.log.push(Event::Reply {
            operation: self.id,
            status,
        });
    }

    pub fn commit(
        &self,
        server_cursor: u64,
        acknowledged: Option<u64>,
        broadcast: Option<u64>,
        mutations: usize,
    ) {
        self.log.push(Event::Commit {
            operation: self.id,
            server_cursor,
            acknowledged,
            broadcast,
            mutations,
        });
    }

    pub fn receipt(&self, receipt: Receipt) {
        self.log.push(Event::Receipt(self.id, receipt));
    }

    pub fn result<T>(self, result: &crate::Result<T>, success: impl FnOnce(&T) -> Status) {
        self.finish(match result {
            Ok(value) => success(value),
            Err(e) => Status::Failed(e.into()),
        });
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        self.log.push(Event::Finished(self.id, self.status));
    }
}

pub(crate) struct Registration(Recording, usize);
impl Registration {
    pub fn fire(&self) {
        self.0.push(Event::Fire(self.1));
    }
    pub fn cancel(&self) {
        self.0.push(Event::CancelTimer(self.1));
    }
}

impl Clock {
    pub(crate) fn planned_turn(&self, turn: Issued<'_>) {
        if let Some(log) = self.recording() {
            log.planned(self.peer_id(), Command::Turn(turn.into()));
        }
    }

    pub(crate) fn planned_file(&self, entry: EntryId, action: File) {
        if let Some(log) = self.recording() {
            // Simulator identities are deterministic across worlds. Hash the
            // synthetic ID, never the filename or the encrypted payload.
            let entry = crate::digest(&entry.0.to_be_bytes());
            log.planned(self.peer_id(), Command::File { entry, action });
        }
    }

    pub(crate) fn event(&self, event: impl FnOnce(u64) -> Event) {
        if let Some(log) = self.recording() {
            log.push(event(self.peer_id()));
        }
    }

    pub(crate) fn local_change(&self, change: Change) {
        self.event(|peer| Event::Local { peer, change });
    }

    pub(crate) fn started(&self, work: Work) -> Option<Operation> {
        let op = self.operation(work)?;
        op.start();
        Some(op)
    }

    pub(crate) fn operation(&self, work: Work) -> Option<Operation> {
        // Record the poll result once instead of three host-only span events.
        if work == Work::Operation(Kind::CpuPoll) {
            return None;
        }
        let log = self.recording()?;
        let id = log.push(Event::Queued {
            peer: self.peer_id(),
            work,
        });
        Some(Operation {
            log,
            id,
            status: Status::Dropped,
        })
    }

    pub(crate) fn register(&self, timer: Timer, delay: f64) -> Option<Registration> {
        let log = self.recording()?;
        let id = log.push(Event::Arm {
            peer: self.peer_id(),
            timer: timer.into(),
            delay_ms: delay,
        });
        Some(Registration(log, id))
    }
}

#[test]
fn turn_selection_preserves_order_and_identity_without_plaintext() {
    let ids = [
        "00000000-0000-4000-8000-000000000002".to_string(),
        "legacy-key".to_string(),
    ];
    let reversed = [ids[1].clone(), ids[0].clone()];
    let replaced = [ids[0].clone(), "another-key".to_string()];
    for command in [Issued::Push, Issued::Recover] {
        let selected = Turn::from(command(&ids));
        assert_ne!(selected, Turn::from(command(&reversed)));
        assert_ne!(selected, Turn::from(command(&replaced)));
        let json = serde_json::to_string(&selected).unwrap();
        assert!(!ids.iter().any(|id| json.contains(id)));
        let entry = ids[0].parse::<sync_content::v3::Id>().unwrap();
        assert!(json.contains(&crate::digest(&entry.bytes())));
    }
}
