//! Admission uses the durable record before projecting it into an editable
//! snapshot. A partial legacy mutation must never look like a clean entry.
use super::Finish;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pending {
    Clean,
    Partial,
    Complete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Record {
    pub base: u64,
    pub remote: u64,
    pub remote_known: bool,
    pub local_known: bool,
    pub pending: Pending,
    pub restore_intent: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Admission {
    Finish(Finish),
    PendingOnReplica,
    Inspect,
}

/// Admission needs presence only. Exact revisions stay in Record for
/// the separate progress check after replaying a pending installation.
#[derive(Clone, Copy)]
pub struct Input {
    pub base: bool,
    pub remote_known: bool,
    pub local_known: bool,
    pub pending: Pending,
    pub restore: bool,
}

impl Record {
    pub fn input(self) -> Input {
        Input {
            base: self.base > 0,
            remote_known: self.remote_known,
            local_known: self.local_known,
            pending: self.pending,
            restore: self.restore_intent,
        }
    }
}

pub fn admit(record: Option<Input>, deleted: bool, read_only: bool) -> Admission {
    // An unknown ID cannot authorize removing a file at the same spelling.
    let Some(record) = record else {
        return Admission::Finish(if deleted {
            Finish::Done
        } else {
            Finish::Install
        });
    };
    match record.pending {
        Pending::Partial => Admission::Finish(Finish::Defer),
        Pending::Complete if read_only => Admission::PendingOnReplica,
        // The tombstone can precede a requested restore. Consume it without
        // clearing the request or assuming this replica installed a file.
        Pending::Clean
            if deleted
                && !record.base
                && !record.remote_known
                && !record.local_known
                && record.restore =>
        {
            Admission::Finish(Finish::Done)
        }
        _ => Admission::Inspect,
    }
}

impl Record {
    /// A recovery that kept the same journal must at least have vacated
    /// the old path. Otherwise another iteration cannot make progress.
    pub fn recovered(self, journal: u64, had_source: bool, read_only: bool) -> bool {
        if self.pending == Pending::Partial || read_only && self.pending != Pending::Clean {
            return false;
        }
        self.remote != journal
            || self.base >= journal
            || had_source && !self.local_known && self.pending == Pending::Clean
    }
}

/// A submitted edit can still have been accepted before a later change.
/// Only a different root at the direct successor proves it lost the race.
pub fn can_merge(queued: bool, direct_successor: bool, same_root: bool) -> bool {
    queued || direct_successor && !same_root
}
