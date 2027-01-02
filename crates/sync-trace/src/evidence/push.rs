//! V3 transfer decisions. These fields express comparisons made on private
//! data, never the request, revision, proof, digest or on-disk name itself.
use super::*;
use crate::{Publication, Worker};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Window {
    Start {
        upload: bool,
    },
    Admit {
        delivery: u64,
        input: Input,
        worker: Worker,
        interactive: bool,
    },
    Complete {
        delivery: u64,
    },
    Ignored {
        delivery: u64,
    },
    End(End),
}
choices! {
    End { Completed, Failed, Cancelled }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Input {
    RecoveryPending,
    Listed,
    Legacy,
    Block {
        submitted: bool,
        blocked: bool,
        displaced: bool,
        matches_source: bool,
        proof: Proof,
    },
}

choices! {
    Proof { Metadata, SubmittedUpload, Transfer }
    Image { Deleted, Verified, Unverified }
    Plan { AwaitHash, VerifyMetadata, ReplayMetadata, ReplayUpload, Seal }
    Selection {
        Selected, Skipped, Held, Excluded, Missing, Occupied, NoCapacity, Blocked, Paused,
    }
    Resource { Reserved, Unavailable, Changed, Failed }
    SourceCheck { Current, Changed, Error }
    Rejection { Stale, Quota, Retry, Rebuild, CancelAndRebuild, Permanent }
    Reply { Accepted, Invalid, Unobserved, NoMemberResult, Ignored }
    CheckAt { Dispatch, Start, Retry, AfterReject, Batch, Metadata, Rotation, Claim }
    Recovery { Retry, History, Reopen, Defer }
    History { HeadMatch, Exact, Missing, Different }
    Receipt { Accepted, Moved, Reopen, Deferred }
    Before { Queued, Reopen, RecoverReceipt }
    Resume { Refresh, Reopen, Accepted, Rescan, Defer }
    FollowUp { Settled, Edit, Create }
    Metadata { Dispatch, Replay, Defer }
    Journal { Committed, Unknown, Unprotected }
    Preserved { NoDraft, Edited, Recreated, Rescan, MissingLocal }
    Claim { Lookup, Reopen, Defer }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Push {
    Selection {
        result: Selection,
        submitted: bool,
        upload: bool,
        deleted: bool,
    },
    Base {
        same: bool,
    },
    Plan {
        worker: Worker,
        image: Image,
        result: Plan,
    },
    Resource(Resource),
    Source(SourceCheck),
    Prepared,
    Batch,
    Journal(Journal),
    RequestChecked {
        same: bool,
    },
    Dispatch {
        batch: bool,
    },
    Response(Reply),
    Rejected(Rejection),
    RequestFailure(Rejection),
    ExactEcho,
    ReceiptWindow {
        at: CheckAt,
        retained: bool,
    },
    Recover {
        upload: bool,
        push: bool,
        retained: bool,
        result: Recovery,
    },
    History {
        observed: Option<History>,
        confirmed: Option<bool>,
    },
    Metadata {
        replay: bool,
        retained: Option<bool>,
        result: Metadata,
    },
    Claim {
        worker: Worker,
        retained: Option<bool>,
        result: Claim,
    },
    Resume {
        before: Before,
        receipt: Option<Receipt>,
        result: Resume,
    },
    Reopened {
        submitted: bool,
    },
    RestoredBeforeDispatch,
    Rebuild {
        first: bool,
    },
    FollowUp {
        deleted: bool,
        same_content: bool,
        result: FollowUp,
    },
    Acknowledging,
    NextEdit,
    Acknowledged(Preserved),
    // A failed store guard can follow a successful transaction.
    AckUnknown,
    Refresh,
    Refreshed,
    RefreshUnknown,
    Publication(Publication),
}
