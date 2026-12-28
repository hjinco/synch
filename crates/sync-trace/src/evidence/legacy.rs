//! Decisions specific to the whole-file protocol. The suffix boundary and
//! ownership checks are observed, the destination decision is replayable.
use super::pull::ResultKind;
use super::{Deserialize, Serialize};

choices! {
    Destination { Apply, Defer, Rollback, Delete, Supersede, Conflict }
    Applied { Complete, BeforeWrite, Interrupted, AfterCommit }
    Upgrade { Converted, Accepted, Stale, Deferred, Failed }
    Store { Upsert, Clear, Skip, Supersede, Adopt, Release, CommitMerge, Rollback }
    Receipt { Accepted, Rejected, Invalid, Unknown }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Legacy {
    Route {
        deferred: bool,
        rollback: bool,
        deleted: bool,
        external: bool,
        moved: bool,
        managed: bool,
        result: Destination,
    },
    Placement {
        planned: Destination,
        reserved: bool,
        fallback: Destination,
        result: Destination,
    },
    Journal,
    Journaled(ResultKind),
    Cancelled(ResultKind),
    Store(Store),
    Stored(ResultKind),
    Apply,
    Applied(Applied),
    Prepared,
    Dispatched,
    Reply(Receipt),
    Persisted(ResultKind),
    Upgrade {
        queued: bool,
        result: Upgrade,
    },
}
