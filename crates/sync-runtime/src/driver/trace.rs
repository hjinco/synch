//! Redacted projections at the point the runtime accepts a planner command.
//! The simulator correlates files separately. Never serialize an envelope,
//! path, content hash, operation ID or encryption input here.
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
    publication::{BeforeRefresh, Work},
};
use sync_protocol::realtime::SyncProtocol;
use sync_trace::archive::{Manifest, Platform, Protocol};
pub use sync_trace::{File, Worker};

/// Both clients label the recording with the compiled engine and
/// the protocol negotiated at the time the recording opened.
pub fn manifest(
    session: [u8; 16],
    client: [u32; 3],
    platform: Platform,
    negotiated: Option<SyncProtocol>,
) -> Manifest {
    Manifest {
        session,
        client,
        platform,
        engine: super::ENGINE_ID,
        features: super::FEATURES,
        protocol: match negotiated {
            Some(SyncProtocol::V2) => Protocol::V2,
            Some(SyncProtocol::V3) => Protocol::V3,
            None => Protocol::Unknown,
        },
    }
}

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

pub(crate) fn worker<M>(command: execution::Command<M>) -> Worker {
    use execution::Command::*;
    match command {
        Upgrade => Worker::Upgrade,
        Apply => Worker::Apply,
        Defer => Worker::Defer,
        Publish(Work::ReplayUpload(_)) => Worker::ResolveUpload,
        Publish(Work::Seal) => Worker::Seal,
        Publish(Work::VerifyMetadata) => Worker::VerifyMetadata,
        Publish(Work::ReplayMetadata(_)) => Worker::ResolveMetadata,
    }
}

pub trait Project {
    fn project(self) -> File;
}

impl Project for push::Command {
    fn project(self) -> File {
        use push::{Command, Metadata};
        match self {
            Command::AwaitHash => File::AwaitHash,
            Command::Metadata(Metadata::Verify) => File::VerifyMetadata,
            Command::Metadata(Metadata::Replay(_)) => File::ReplayMetadata,
            Command::ReplayUpload(_) => File::ReplayUpload,
            Command::Body => File::Seal,
        }
    }
}

impl<M> Project for &Plan<M> {
    fn project(self) -> File {
        match self {
            Plan::Finish(finish) => (*finish).project(),
            Plan::AdvanceDeletion => File::AdvanceDeletion,
            Plan::Acknowledge { same } => File::Acknowledge { same: *same },
            Plan::Move => File::Move,
            Plan::CarryEdit => File::CarryEdit,
            Plan::KeepName => File::KeepName,
            Plan::ReplaceMoved => File::ReplaceMoved,
            Plan::Conflict { merge } => File::Conflict {
                merge: merge.is_some(),
            },
        }
    }
}

impl Project for Finish {
    fn project(self) -> File {
        match self {
            Finish::Done => File::Done,
            Finish::Install => File::Install,
            Finish::Defer => File::Defer,
        }
    }
}

pub fn recovery<R, M>(command: &Recover<R, M>) -> Option<File> {
    Some(match command {
        Recover::Defer => File::Defer,
        Recover::Merge(_) => File::RecoverMerge,
        Recover::Install(_) => File::RecoverInstall,
        Recover::CheckReplacement => File::CheckReplacement,
        Recover::Apply => return None, // The incoming plan follows.
    })
}

impl Project for Step {
    fn project(self) -> File {
        match self {
            Step::Capture => File::Capture,
            Step::Move { from, to } => File::Exchange { from, to },
            Step::Restore { captured, to } => File::Restore { captured, to },
        }
    }
}

impl<I> Project for &Decision<I> {
    fn project(self) -> File {
        match self {
            Decision::Continue => File::ContinueHead,
            Decision::Defer => File::DeferHead,
            Decision::Upgrade { .. } => File::UpgradeHead,
            Decision::Refresh { before, .. } => match before {
                BeforeRefresh::Queued => File::RefreshQueued,
                BeforeRefresh::Reopen => File::RefreshReopen,
                BeforeRefresh::RecoverReceipt => File::RecoverReceipt,
            },
        }
    }
}

impl Project for Resume {
    fn project(self) -> File {
        match self {
            Resume::Refresh => File::ResumeRefresh,
            Resume::Reopen => File::ResumeReopen,
            Resume::Accepted => File::ResumeAccepted,
            Resume::Rescan => File::ResumeRescan,
            Resume::Defer => File::ResumeDefer,
        }
    }
}

impl Project for Claim {
    fn project(self) -> File {
        match self {
            Claim::Reopen => File::ReopenClaim,
            Claim::Lookup => File::LookupClaim,
            Claim::Defer => File::DeferClaim,
        }
    }
}

impl Project for Install {
    fn project(self) -> File {
        match self {
            Install::Download => File::Download,
            Install::Recover => File::RecoverDownload,
            Install::Acknowledge => File::AcknowledgeDownload,
            Install::Installed => File::Installed,
        }
    }
}

impl Project for Next {
    fn project(self) -> File {
        match self {
            Next::VerifyJournal => File::VerifyJournal,
            Next::CheckSource => File::CheckSource,
            Next::RecoverAppend => File::RecoverAppend,
            Next::AlreadyInstalled => File::AlreadyInstalled,
            Next::Recheck => File::Recheck,
            Next::Defer => File::DeferDownload,
            Next::Unsupported => File::Unsupported,
            Next::Fetch => File::Fetch,
        }
    }
}
