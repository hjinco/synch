//! Identities are independent. A path slot can change owners, and a file
//! can have a newer edit while a prior submission is still in flight.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evidence {
    pub cause: Option<u64>,
    pub file: Option<u64>,
    pub path: Option<u64>,
    pub edit: Option<u64>,
    pub submission: Option<u64>,
    pub aliases_lost: bool,
    pub detail: Detail,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Detail {
    Local(Local),
    Window(push::Window),
    Push(push::Push),
    Pull(pull::Pull),
    Effect(pull::Effect),
    Legacy(legacy::Legacy),
    Issue { area: Area, reason: Failure },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Local {
    Received(Change),
    Expired,
    InspectionIgnored,
    Failed,
    RenameFrom {
        included: bool,
    },
    Resolved(Change),
    Result {
        decision: Decision,
        schedules: bool,
    },
    DeferredRead,
    Grow,
    Read,
    Wake,
    ScanRequested(Trigger),
    SnapshotDeferred {
        scheduled: bool,
    },
    SnapshotRetry,
    SnapshotExhausted,
    Scanning,
    Scanned {
        deferred_reads: bool,
    },
    ScanFailed,
    Rule {
        included: bool,
    },
    Baseline {
        view: View,
        local: bool,
        remote: bool,
        dirty: bool,
        blocked: Option<bool>,
    },
    ReadSource {
        source: Source,
        cache: Option<bool>,
        capacity: Option<bool>,
        result: Read,
    },
    Hash {
        result: ReadResult,
    },
    Compare {
        same_content: bool,
        same_stat: Option<bool>,
        same_target: bool,
        pending_matches: bool,
        result: Comparison,
    },
    Match {
        deferred: bool,
        unchanged: bool,
        different_spelling: bool,
        reserved: bool,
        owned: bool,
        candidate: bool,
        result: Match,
    },
    Missing {
        reused: bool,
        possible_rename: bool,
        moved: bool,
        published: bool,
        draft: bool,
        result: Absence,
    },
    Batch {
        scan: bool,
    },
    Write {
        scan: bool,
        change: Write,
    },
    Committed,
    CommitFailed,
    Snapshot {
        stage: Stage,
        check: Check,
        same_content: Option<bool>,
    },
}

pub mod legacy;
pub mod pull;
pub mod push;

choices! {
    Area { Store, Startup, Resume, AutoSync, Reconcile, Watcher, Rules, Reset, HiddenFolder }
    Failure { Offline, RemoteUnavailable, Quota, Unexpected, Rollback }
    Change { Create, Modify, Delete, Rename, Watch }
    Decision {
        Queued, QueuedAndRescan, Pending, Rescan, AlreadyRecorded, DraftRemoved,
        UntrackedDelete, Suppressed, Deferred, Excluded, NotApplicable,
    }
    Source { Unowned, Owned, Deleting, Moving }
    Read { Cached, Hash, Defer, DeferPossibleMove }
    View { Watcher, BeforeProtection, Scan }
    Comparison { Edit, Refresh, Duplicate }
    ReadResult { Verified, Deferred, Failed }
    Match { Ignore, Refresh, Upsert, Reserved, CheckDispatch, CheckMissing }
    Absence { Keep, Delete, CancelCreate, ClearPending }
    Write { QueueUpsert, QueueDelete, Remove, Clear, Refresh, FollowLegacy, Other }
    Trigger {
        Startup, Manual, Periodic, SnapshotRetry, LocalChange, Poll, Prerequisite, History,
    }
    Stage { Scan, Event, Upload, Verify, Attachment }
    Check {
        Listing, Missing, ByteCount, Content, AfterRead, ReadLimit, BeforeRead, CreationTime,
        ModifiedTime,
    }
}

/// Borrowed, transient names. This type has no serialization implementation.
#[derive(Default, Clone, Copy)]
pub struct Subject<'a> {
    pub cause: Option<u64>,
    pub file: Option<&'a str>,
    pub path: Option<&'a str>,
    pub edit: Option<&'a str>,
    pub submission: Option<&'a str>,
}

impl<'a> Subject<'a> {
    pub fn path(path: &'a str) -> Self {
        Self::default().at(path)
    }
    pub fn file(file: &'a str) -> Self {
        Self {
            file: Some(file),
            ..Self::default()
        }
    }
    pub fn at(mut self, path: &'a str) -> Self {
        self.path = Some(path);
        self
    }
    pub fn with_edit(mut self, edit: &'a str) -> Self {
        self.edit = Some(edit);
        self
    }
    pub fn with_submission(mut self, submission: &'a str) -> Self {
        self.submission = Some(submission);
        self
    }
    pub fn because(mut self, cause: Option<u64>) -> Self {
        self.cause = cause;
        self
    }
}
