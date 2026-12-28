//! Only redacted actions and outcomes belong in a file record.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Worker {
    Upgrade,
    Apply,
    Defer,
    Seal,
    VerifyMetadata,
    ResolveMetadata,
    ResolveUpload,
}

/// Consuming a worker result and publishing an edit are distinct events.
/// Do not retain cursors, row identities or arbitrary host error codes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Publication {
    Published { deleted: bool },
    Recovered,
    Deferred,
    Interrupted,
    Quota,
    Stale,
    UploadConflict,
    UploadExpired,
    UploadClosed,
    UploadNotFound,
    NotAttempted,
    Failed,
}

impl Publication {
    pub fn failure(code: Option<&str>) -> Self {
        match code {
            Some("upload_conflict") => Self::UploadConflict,
            Some("upload_expired") => Self::UploadExpired,
            Some("upload_closed") => Self::UploadClosed,
            Some("upload_not_found") => Self::UploadNotFound,
            Some("not_attempted") => Self::NotAttempted,
            _ => Self::Failed,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum File {
    Admit {
        delivery: u64,
        worker: Worker,
        interactive: bool,
    },
    Complete {
        delivery: u64,
    },
    /// Joined without accepting the result, for example after a peer failed.
    Ignored {
        delivery: u64,
    },
    /// The journal write returning the edit to the queue succeeded.
    DispatchReopened {
        submitted: bool,
    },
    Publication(Publication),
    AwaitHash,
    VerifyMetadata,
    ReplayMetadata,
    ReplayUpload,
    Seal,
    ContinueHead,
    DeferHead,
    UpgradeHead,
    RefreshQueued,
    RefreshReopen,
    RecoverReceipt,
    ResumeRefresh,
    ResumeReopen,
    ResumeAccepted,
    ResumeRescan,
    ResumeDefer,
    ReopenClaim,
    LookupClaim,
    DeferClaim,
    Download,
    RecoverDownload,
    AcknowledgeDownload,
    Installed,
    VerifyJournal,
    CheckSource,
    RecoverAppend,
    AlreadyInstalled,
    Recheck,
    DeferDownload,
    Unsupported,
    Fetch,
    RecoverMerge,
    RecoverInstall,
    CheckReplacement,
    Defer,
    Done,
    Install,
    AdvanceDeletion,
    Acknowledge {
        same: bool,
    },
    Move,
    CarryEdit,
    KeepName,
    ReplaceMoved,
    Conflict {
        merge: bool,
    },
    Capture,
    Exchange {
        from: usize,
        to: usize,
    },
    Restore {
        captured: usize,
        to: usize,
    },
}
