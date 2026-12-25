//! Consume a worker result only after the window has validated its delivery.
//! Keep accepting in-flight receipts after a soft stop. The persisted
//! checkpoint can trail the highest receipt reported to the caller.
use super::super::turns::StopReason;
use crate::cursor::PushCheckpoint;
use alloc::{string::String, vec::Vec};

pub struct Stale {
    pub entry_id: String,
    pub base_revision: u64,
}

#[derive(Default)]
pub struct PushResult {
    pub cursor: u64,
    pub mutations_pushed: usize,
    pub mutations_requeued: u64,
    pub files_created_or_updated: usize,
    pub files_deleted: usize,
    pub conflicts_created: u64,
    pub should_pull_after_push: bool,
    pub has_more: bool,
    pub stale_mutations: Vec<Stale>,
    pub stop_reason: Option<StopReason>,
}

pub enum Event {
    Published { sequence: u64, deleted: bool },
    Recovered,
    Deferred,
    Interrupted,
    Quota,
    Stale(Stale),
}

#[must_use]
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    ReportAndRecheck,
    ReadSuccessor,
    Stop,
    RefreshSelectionAndStop,
    Continue,
}

pub struct Run {
    checkpoint: PushCheckpoint,
    total: usize,
    result: PushResult,
}

impl Run {
    pub fn new(cursor: u64) -> Self {
        Self {
            checkpoint: PushCheckpoint::new(cursor),
            total: 0,
            result: PushResult::default(),
        }
    }

    pub fn admit(&mut self) {
        self.total += 1;
    }

    pub fn counts(&self) -> (usize, usize) {
        (self.total, self.result.mutations_pushed)
    }

    pub fn resume(&mut self) {
        self.result.has_more = true;
    }

    pub fn quota(&mut self) {
        self.result.stop_reason = Some(StopReason::StorageQuotaExceeded);
    }

    pub fn stale(&mut self, stale: Stale) {
        self.result.stale_mutations.push(stale);
        self.result.should_pull_after_push = true;
        // The pull can produce a merge, conflict copy or a rebased rename.
        self.resume();
    }

    pub fn can_rotate(&self) -> bool {
        !self.result.has_more && self.result.stop_reason.is_none()
    }

    pub fn rotated(&mut self, sequence: u64) {
        self.admit();
        self.acknowledge(sequence, false);
    }

    fn acknowledge(&mut self, sequence: u64, deleted: bool) {
        self.checkpoint.acknowledge(sequence);
        self.result.mutations_pushed += 1;
        self.result.files_deleted += usize::from(deleted);
        self.result.files_created_or_updated += usize::from(!deleted);
    }

    pub fn complete(&mut self, event: Event) -> Command {
        match event {
            Event::Published { sequence, deleted } => {
                self.acknowledge(sequence, deleted);
                Command::ReportAndRecheck
            }
            Event::Recovered => {
                // An old acknowledgement isn't a new write.
                self.total -= 1;
                Command::ReadSuccessor
            }
            Event::Deferred | Event::Interrupted => {
                self.total -= 1;
                if matches!(event, Event::Interrupted) {
                    self.resume();
                }
                Command::Continue
            }
            Event::Quota => {
                self.quota();
                Command::Stop
            }
            Event::Stale(stale) => {
                self.stale(stale);
                Command::RefreshSelectionAndStop
            }
        }
    }

    /// A cancelled legacy create can unblock a restore even without a
    /// local file. A successor still in the store requires another turn.
    pub fn successor(&mut self, pending: Option<bool>, deleted_after_dispatch: bool) {
        self.result.should_pull_after_push |= pending.is_none() && deleted_after_dispatch;
        self.result.has_more |= pending == Some(true);
    }

    pub fn checkpoint(&self) -> u64 {
        self.checkpoint.cursor()
    }

    pub fn finish(mut self, paused: bool) -> PushResult {
        self.result.cursor = self.checkpoint.highest();
        // A paused listing already queued a pull for any sequence gap.
        self.result.should_pull_after_push |= !paused && self.checkpoint.needs_pull();
        self.result
    }
}
