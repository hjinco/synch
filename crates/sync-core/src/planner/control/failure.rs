//! The adapter classifies platform errors. The planner chooses whether to
//! stop, surface, retry, or defer to the active connection.
use alloc::{string::String, vec::Vec};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Kind {
    /// This device's sync history is ahead of the server.
    History,
    /// The remote vault was deleted or access was revoked.
    Unavailable,
    UpdateRequired,
    /// The server paused sync for repair.
    Paused,
    /// A permanent commit rejection or exhausted upload recovery.
    CommitRejected,
    /// The realtime connection dropped. Reconnection handles it.
    Connection,
    /// Device file rules changed during sync. A later run picks them up.
    Rules,
    /// A newer file or owner invalidated an in-flight transfer.
    TransferChanged,
    /// Local path owners that must publish their edits before recovery can proceed.
    Dependencies(Vec<String>),
}

/// Why sync stopped for good.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stop {
    HistoryMismatch,
    UpdateRequired,
    Unavailable,
    Paused,
    CommitRejected,
}

impl Stop {
    pub fn name(self) -> &'static str {
        match self {
            Self::UpdateRequired => "update_required",
            Self::HistoryMismatch => "sync_history_mismatch",
            Self::Unavailable => "remote_vault_unavailable",
            Self::CommitRejected => "commit_rejected",
            Self::Paused => "sync_paused",
        }
    }

    /// The error itself reaches the user, except for an unavailable vault,
    /// which the host presents through its own notice.
    pub fn surfaces(self) -> bool {
        self != Self::Unavailable
    }
}

/// The terminal stop an error causes, if any.
pub fn terminal(kind: Option<&Kind>) -> Option<Stop> {
    match kind? {
        Kind::UpdateRequired => Some(Stop::UpdateRequired),
        Kind::History => Some(Stop::HistoryMismatch),
        Kind::Unavailable => Some(Stop::Unavailable),
        Kind::CommitRejected => Some(Stop::CommitRejected),
        Kind::Paused => Some(Stop::Paused),
        Kind::Connection | Kind::Rules | Kind::TransferChanged | Kind::Dependencies(_) => None,
    }
}

#[derive(Debug, PartialEq)]
pub enum Response {
    Stop(Stop),
    /// Expected, and handled elsewhere.
    Ignore,
    /// Show the error to the user.
    Surface,
}

/// A connection or session error outside a sync run.
pub fn report(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::UpdateRequired) => Response::Stop(Stop::UpdateRequired),
        Some(Kind::CommitRejected) => Response::Stop(Stop::CommitRejected),
        Some(Kind::Paused) => Response::Stop(Stop::Paused),
        Some(Kind::Connection) => Response::Ignore,
        _ => Response::Surface,
    }
}

/// Decide once, before changing the queue or notifying a possibly reentrant host.
#[derive(Debug, PartialEq)]
pub enum SyncFailure {
    Stop(Stop),
    Retry {
        priority: Option<Vec<String>>,
        surface: bool,
    },
}

pub fn sync_failure(kind: Option<Kind>, previous_changes: u8) -> SyncFailure {
    if let Some(stop) = terminal(kind.as_ref()) {
        return SyncFailure::Stop(stop);
    }
    // Let normal saves settle. If a drain still cannot finish after three
    // consecutive invalidations, report the underlying change while continuing to retry.
    let surface = match kind {
        Some(Kind::Connection | Kind::Rules) => false,
        Some(Kind::TransferChanged) => previous_changes >= 3,
        _ => true,
    };
    let priority = match kind {
        Some(Kind::Dependencies(ids)) => Some(ids),
        _ => None,
    };
    SyncFailure::Retry { priority, surface }
}

/// An error the realtime session raised. A history mismatch surfaces through
/// the pull that detects it instead.
pub fn realtime(kind: Option<Kind>) -> Response {
    match kind {
        Some(Kind::History) => Response::Ignore,
        kind => report(kind),
    }
}
