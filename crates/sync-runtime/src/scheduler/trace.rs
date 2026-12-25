//! Redacted projections at the point the runtime accepts a planner command.
//! The simulator correlates files separately. Never serialize an envelope,
//! path, content hash, operation ID or encryption input here.
use serde::{Deserialize, Serialize};
pub use sync_core::EntryId;
use sync_core::{
    incoming::{Finish, Plan},
    installation::Install,
    planner::{
        execution,
        pull::install::Next,
        push,
        recovery::{
            Recover,
            dispatch::{Claim, Decision, Resume},
            exchange::Step,
        },
    },
    publication::{BeforeRefresh, Proof, Work},
};

/// The observer receives the ordered selection. Only the simulator's
/// anonymized projection of these identities may enter a recording.
pub enum Turn<'a> {
    Pull,
    Push(&'a [String]),
    Stop,
    Recover(&'a [String]),
}

impl<'a> From<&'a super::Action> for Turn<'a> {
    fn from(action: &'a super::Action) -> Self {
        match action {
            super::Action::Pull => Self::Pull,
            super::Action::Push { priority_entry_ids } => Self::Push(priority_entry_ids),
            super::Action::Stop { .. } => Self::Stop,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum Worker {
    Upgrade,
    Apply,
    Defer,
    Seal,
    VerifyMetadata,
    Resume,
    ResolveMetadata,
    ResolveTransfer,
}

impl From<execution::Command> for Worker {
    fn from(command: execution::Command) -> Self {
        use execution::Command::*;
        match command {
            Upgrade => Self::Upgrade,
            Apply => Self::Apply,
            Defer => Self::Defer,
            Publish(Work::Seal) => Self::Seal,
            Publish(Work::VerifyMetadata) => Self::VerifyMetadata,
            Publish(Work::Resume(_)) => Self::Resume,
            Publish(Work::Resolve(_, Proof::Metadata)) => Self::ResolveMetadata,
            Publish(Work::Resolve(_, Proof::Transfer)) => Self::ResolveTransfer,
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
    AwaitHash,
    VerifyMetadata,
    ReplayMetadata,
    Seal,
    Resume,
    Resolve,
    Cancel,
    KeepJournal,
    RecordCommit,
    Replay,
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
    CancelClaim,
    LookupClaim {
        cancel: bool,
    },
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

impl From<push::Command> for File {
    fn from(command: push::Command) -> Self {
        use push::{Body, Command, Metadata};
        match command {
            Command::AwaitHash => Self::AwaitHash,
            Command::Metadata(Metadata::Verify) => Self::VerifyMetadata,
            Command::Metadata(Metadata::Replay(_)) => Self::ReplayMetadata,
            Command::Body(Body::Seal) => Self::Seal,
            Command::Body(Body::Resume(_)) => Self::Resume,
            Command::Body(Body::Resolve(_)) => Self::Resolve,
        }
    }
}

impl From<push::AfterCheck> for File {
    fn from(command: push::AfterCheck) -> Self {
        use push::AfterCheck::*;
        match command {
            Cancel => Self::Cancel,
            KeepJournal => Self::KeepJournal,
            RecordCommit => Self::RecordCommit,
            Replay => Self::Replay,
        }
    }
}

impl<M> From<&Plan<M>> for File {
    fn from(command: &Plan<M>) -> Self {
        match command {
            Plan::Finish(finish) => (*finish).into(),
            Plan::AdvanceDeletion => Self::AdvanceDeletion,
            Plan::Acknowledge { same } => Self::Acknowledge { same: *same },
            Plan::Move => Self::Move,
            Plan::CarryEdit => Self::CarryEdit,
            Plan::KeepName => Self::KeepName,
            Plan::ReplaceMoved => Self::ReplaceMoved,
            Plan::Conflict { merge } => Self::Conflict {
                merge: merge.is_some(),
            },
        }
    }
}

impl From<Finish> for File {
    fn from(finish: Finish) -> Self {
        match finish {
            Finish::Done => Self::Done,
            Finish::Install => Self::Install,
            Finish::Defer => Self::Defer,
        }
    }
}

impl File {
    pub(crate) fn recovery<R, M>(command: &Recover<'_, R, M>) -> Option<Self> {
        Some(match command {
            Recover::Defer => Self::Defer,
            Recover::Merge(_) => Self::RecoverMerge,
            Recover::Install(_) => Self::RecoverInstall,
            Recover::CheckReplacement => Self::CheckReplacement,
            Recover::Apply => return None, // The incoming plan follows.
        })
    }
}

impl From<Step> for File {
    fn from(step: Step) -> Self {
        match step {
            Step::Capture => Self::Capture,
            Step::Move { from, to } => Self::Exchange { from, to },
            Step::Restore { captured, to } => Self::Restore { captured, to },
        }
    }
}

impl<I> From<&Decision<I>> for File {
    fn from(command: &Decision<I>) -> Self {
        match command {
            Decision::Continue => Self::ContinueHead,
            Decision::Defer => Self::DeferHead,
            Decision::Upgrade { .. } => Self::UpgradeHead,
            Decision::Refresh { before, .. } => match before {
                BeforeRefresh::Queued => Self::RefreshQueued,
                BeforeRefresh::Reopen => Self::RefreshReopen,
                BeforeRefresh::RecoverReceipt => Self::RecoverReceipt,
            },
        }
    }
}

impl From<Resume> for File {
    fn from(command: Resume) -> Self {
        match command {
            Resume::Refresh => Self::ResumeRefresh,
            Resume::Reopen => Self::ResumeReopen,
            Resume::Accepted => Self::ResumeAccepted,
            Resume::Rescan => Self::ResumeRescan,
            Resume::Defer => Self::ResumeDefer,
        }
    }
}

impl From<Claim> for File {
    fn from(command: Claim) -> Self {
        match command {
            Claim::Reopen => Self::ReopenClaim,
            Claim::Cancel => Self::CancelClaim,
            Claim::Lookup { cancel } => Self::LookupClaim { cancel },
            Claim::Defer => Self::DeferClaim,
        }
    }
}

impl From<Install> for File {
    fn from(command: Install) -> Self {
        match command {
            Install::Download => Self::Download,
            Install::Recover => Self::RecoverDownload,
            Install::Acknowledge => Self::AcknowledgeDownload,
            Install::Installed => Self::Installed,
        }
    }
}

impl From<Next> for File {
    fn from(command: Next) -> Self {
        match command {
            Next::VerifyJournal => Self::VerifyJournal,
            Next::CheckSource => Self::CheckSource,
            Next::RecoverAppend => Self::RecoverAppend,
            Next::AlreadyInstalled => Self::AlreadyInstalled,
            Next::Recheck => Self::Recheck,
            Next::Defer => Self::DeferDownload,
            Next::Unsupported => Self::Unsupported,
            Next::Fetch => Self::Fetch,
        }
    }
}

#[test]
fn a_claim_lookup_records_whether_rejection_will_cancel_or_reopen() {
    for cancel in [true, false] {
        assert_eq!(
            File::from(Claim::Lookup { cancel }),
            File::LookupClaim { cancel }
        );
    }
    assert_ne!(File::from(Claim::Cancel), File::from(Claim::Reopen));
}
