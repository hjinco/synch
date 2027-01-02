//! Redacted observations at transfer, filesystem and store boundaries.
//! Image equality is scoped to one three-way comparison, never a path
//! or digest encoding. No cursor, file size or revision is stored.
use super::{Deserialize, Serialize};
use crate::File;

choices! {
    Journal { Missing, Base, ReleasedBase, Replay, Other }
    Head { Versioned, Whole, Deletion, MarkedLegacy, Legacy, RecordedDeletion }
    Slot { Base, Local, Remote }
    Length { NoPrevious, NoIncoming, Equal, Different }
    Base { Earlier, Direct, Same, Later }
    Known { New, Target, Older, SameOrNewer }
    Occupant { Clean, MatchesTarget, EditOfTarget, ExactEcho, OtherEdit }
    Live { Unverified, Target, Prior, Different }
    Displaced { Defer, Retire, CheckVacancy }
    Apply { Defer, FinishPublished, AcceptSame, AcceptDifferent, Move }
    Method { Create, Replace, Remove, Move, Copy, Merge, Capture, Restore, MoveToCopy }
    ResultKind { Applied, Declined, Unknown, Verified }
    PathCheck { Owned, Changed, Occupied, RecoveryPending }
    Availability { Reserved, Unavailable, Failed, DiskPressure, Unsupported }
    SourceCheck { MatchesPrior, MatchesTarget, Changed, Missing, Unverified }
    Outcome { Applied, Deferred, Recheck, Collision, Failed }
    StorePhase { Absent, Clean, Draft, Submitted, Retired }
    Restore {
        Journaled, Dispatch, RequestError, Invalid, Accepted, Rejected, HeadMatch, Unconfirmed,
        Ignored,
    }
    Pending { Clean, Partial, Complete }
    Admission { Inspect, PendingOnReplica, Done, Install, Defer }
    MergeDecision { Recheck, Preserve, Defer, QueueEdit, Accept }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum MergeInput {
    SourceChanged,
    Overlap,
    Capacity,
    Merged {
        same_as_remote: bool,
        writable: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub base: bool,
    pub remote_known: bool,
    pub local_known: bool,
    pub pending: Pending,
    pub restore: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recovery {
    pub checked_merge: bool,
    pub checked_replacement: bool,
    pub below_head: bool,
    pub pending_install: bool,
    pub merge: bool,
    pub editable_delete: bool,
    pub blocked: bool,
}

choices! {
    Version { Whole, Blocks }
    Action { Pull, Push, Recovery, History, Replica }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Image {
    Deleted,
    File { path: Slot, content: Slot },
    Whole(Slot),
    Unverified,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub matches_source: bool,
    pub possible_echo: bool,
    pub queued: bool,
    pub displacing: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub deleted: bool,
    pub has_digest: bool,
    pub same_content_as_base: bool,
    pub same_path_as_base: bool,
    pub legacy_identity_matches: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub has_base: bool,
    pub base_deleted: bool,
    pub base_named: bool,
    pub legacy_base: bool,
    pub journal: Journal,
    pub source: Option<Source>,
    pub edit: Option<Edit>,
    pub head: Head,
    pub direct_successor: bool,
    pub renamed: bool,
    pub rotated_payload: bool,
    pub config_delete: bool,
    pub editable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Comparison {
    pub base: Option<Image>,
    pub local: Option<Image>,
    pub remote: Option<Image>,
    pub same_root: bool,
    pub same_digest: bool,
    pub length: Length,
    pub merge: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Check {
    Inspect { exists: bool, can_verify: bool },
    Observed(Live),
    Checked { fits: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Pull {
    Change {
        snapshot: Snapshot,
        compare: Option<Comparison>,
        result: File,
    },
    Draft {
        same: bool,
        distinct: bool,
        result: File,
    },
    Install {
        base: Base,
        known: Known,
        local: Occupant,
        result: File,
    },
    Download {
        replay: bool,
        installed_source: bool,
        supported: bool,
        read_only: bool,
        check: Check,
        result: File,
    },
    Displacement {
        versioned: bool,
        authorized: bool,
        deleted: bool,
        moved: bool,
        claimed: bool,
        staged: bool,
        ack: bool,
        result: Displaced,
    },
    Replacement {
        replay: bool,
        recorded: bool,
        replacing: bool,
        source_exists: bool,
        ack: Option<bool>,
        published: bool,
        result: Apply,
    },
    Plan(File),
    PlanFailed,
    Owner(PathCheck),
    Source(SourceCheck),
    Resource(Availability),
    Fetching,
    Fetched {
        verified: bool,
    },
    Preserve {
        already_saved: bool,
    },
    Preserved,
    Merge {
        replay: bool,
        input: MergeInput,
        result: MergeDecision,
    },
    Installation(Outcome),
    Result(Outcome),
    Admit {
        record: Option<Record>,
        deleted: bool,
        read_only: bool,
        result: Admission,
    },
    Recover {
        input: Recovery,
        result: Option<File>,
    },
    Restore(Restore),
    // One comparison per position in a bounded rename cycle. Zero ends
    // the list of originals and marks a vacant position on disk.
    Exchange {
        originals: [u8; 12],
        observed: [u8; 12],
        journaled: bool,
        index: u8,
        steps: Option<u8>,
        result: Option<File>,
    },
    ExchangeUnavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Effect {
    Begin {
        version: Version,
        action: Action,
    },
    End {
        completed: bool,
    },
    Cancelled,
    Write(Method),
    Destination,
    Written(ResultKind),
    Transaction {
        members: u32,
    },
    Before {
        phase: StorePhase,
        journal: bool,
    },
    Proposed {
        phase: StorePhase,
        journal: bool,
        advanced: bool,
    },
    Stored(ResultKind),
    Cursor {
        advanced: bool,
    },
    Checkpoint(ResultKind),
}
