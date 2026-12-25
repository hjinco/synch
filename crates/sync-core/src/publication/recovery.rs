//! Recover a dispatched transfer from durable journal and server evidence.
//! A missing transfer is ambiguous. Never allocate a new mutation merely
//! because a request timed out or the receipt retention period elapsed.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Journal {
    Sending,
    Committing,
    /// Older dispatches predate the durable pre-commit marker.
    Unmarked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Open,
    Missing,
    Sealed,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resume {
    pub status: Status,
    /// The host must also possess the original rollback material.
    pub rollback: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Block {
    RetryCiphertext,
    Cancel,
    Commit,
    LookupReceipt,
}

impl Journal {
    pub fn resume(self, status: Status) -> Option<Resume> {
        if self == Self::Committing && status == Status::Open {
            return None;
        }
        Some(Resume {
            status,
            rollback: self == Self::Sending || status == Status::Open,
        })
    }

    pub fn changed(self, rollback_available: bool) -> Changed {
        match self {
            Self::Committing => Changed::CancelAndResolve,
            _ if rollback_available => Changed::RollBack,
            _ => Changed::KeepJournal,
        }
    }
}

impl Resume {
    pub fn block(self, cached: bool) -> Block {
        match self.status {
            Status::Open | Status::Missing if cached => Block::RetryCiphertext,
            Status::Open => Block::Cancel,
            Status::Sealed => Block::Commit,
            Status::Closed | Status::Missing => Block::LookupReceipt,
        }
    }

    pub fn receipt_only(self) -> bool {
        matches!(self.status, Status::Missing | Status::Closed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Changed {
    RollBack,
    /// The source changed after the commit fence. Cancel first so that
    /// retrying the same mutation cannot publish the superseded file.
    CancelAndResolve,
    KeepJournal,
}

/// These are authenticated, identity-checked server rejections only.
/// Transport errors and unverified replies must never enter this reducer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    Stale,
    InvalidTransfer,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Context {
    Publish,
    Lookup,
    Cancelled,
    Refresh(Journal),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Resolution {
    Propagate,
    Replan,
    Reopen,
    Rejected,
    Defer,
}

/// Only consult the clock if an unexpired receipt would change the result.
pub struct CheckRetention {
    live: Resolution,
    expired: Resolution,
}

impl CheckRetention {
    pub fn resolve(self, within_retention: bool) -> Resolution {
        if within_retention {
            self.live
        } else {
            self.expired
        }
    }
}

impl Rejection {
    pub fn check(self, context: Context) -> Option<CheckRetention> {
        let (live, expired) = match (self, context) {
            (Self::Stale, Context::Refresh(_)) => (Resolution::Rejected, Resolution::Defer),
            (Self::InvalidTransfer, Context::Lookup) => (Resolution::Replan, Resolution::Propagate),
            (Self::InvalidTransfer, Context::Cancelled) => {
                (Resolution::Reopen, Resolution::Propagate)
            }
            (Self::InvalidTransfer, Context::Refresh(Journal::Committing)) => {
                (Resolution::Rejected, Resolution::Propagate)
            }
            _ => return None,
        };
        Some(CheckRetention { live, expired })
    }
}
