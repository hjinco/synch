//! Decisions between the local scan, durable publication phases and the
//! authenticated receipt. A transfer has a stronger proof requirement than
//! an edit inferred from two plaintext digests, even for identical bytes.
use super::{Planner, state::Image};
use crate::{
    Action, Draft, Entry, EntryId, Error, File, Head, Local, Mutation, Policy, Token,
    publication::{Proof, Submission, Work, recovery::Rejection},
    scan::Source,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Read {
    Cached,
    Hash,
    Defer { possible_move: bool },
}

impl Planner {
    /// Only consult the host's budget when a read is actually necessary.
    pub fn read_source(
        source: Source,
        clean_cache: impl FnOnce() -> bool,
        can_read: impl FnOnce() -> bool,
    ) -> Read {
        if source.can_reuse_hash() && clean_cache() {
            Read::Cached
        } else if can_read() {
            Read::Hash
        } else {
            Read::Defer {
                possible_move: source.could_hide_move(),
            }
        }
    }
}

/// An exact observation is scoped to the current delivery. The durable CAS
/// preimage and operation ID remain authoritative across restarts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Push {
    pub draft: Draft,
    request: Work,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Command {
    /// Wait for the next external observation. A scan can legitimately
    /// leave an unreadable file unchanged, so do not schedule one here.
    AwaitHash,
    Metadata(Metadata),
    Body(Body),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Metadata {
    Verify,
    Replay(Mutation),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Body {
    Seal,
    Resume(Mutation),
    Resolve(Mutation),
}

impl Body {
    /// A one-file caller without a queue still has to honor the same
    /// durable operation before it can plan new bytes.
    pub fn restore(work: Option<Work>) -> Result<Self, Error> {
        match work {
            None | Some(Work::Seal) => Ok(Self::Seal),
            Some(Work::Resume(id)) => Ok(Self::Resume(id)),
            Some(Work::Resolve(id, Proof::Transfer)) => Ok(Self::Resolve(id)),
            _ => Err(Error::WrongOutcome),
        }
    }

    pub fn previous(self) -> Option<Mutation> {
        match self {
            Self::Seal => None,
            Self::Resume(id) | Self::Resolve(id) => Some(id),
        }
    }
}

impl Planner {
    pub fn push(delivery: Token, image: Image, request: Work) -> Push {
        let local = match image {
            Image::Deleted => Local::Verified(None),
            Image::File(file) => Local::Verified(Some(file)),
            Image::Unverified { .. } | Image::Whole(_) => Local::Unverified,
        };
        Push {
            draft: Draft {
                generation: delivery.sequence,
                local,
            },
            request,
        }
    }
}

impl Push {
    pub fn plan(self) -> Result<Command, Error> {
        match (self.request, self.draft.local) {
            (Work::VerifyMetadata | Work::Seal, Local::Unverified) => Ok(Command::AwaitHash),
            (Work::VerifyMetadata, _) => Ok(Command::Metadata(Metadata::Verify)),
            (Work::Resolve(id, Proof::Metadata), _) => Ok(Command::Metadata(Metadata::Replay(id))),
            (Work::Seal, Local::Verified(None)) => Err(Error::Invariant),
            // Look up a dispatched mutation before requiring a readable file.
            (work, _) => Body::restore(Some(work)).map(Command::Body),
        }
    }
}

/// A new, one-block transfer can seal directly. Planning, retries and
/// potential reuse must inspect the original descriptor and partition.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Base {
    New,
    Block { same_name: bool, same_digest: bool },
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seal {
    Direct,
    Partition,
}

impl Planner {
    pub fn seal(base: Base, fresh_block: bool, length: u64, maximum: u64) -> Seal {
        if fresh_block
            && length <= maximum
            && matches!(
                base,
                Base::New
                    | Base::Block {
                        same_name: true,
                        same_digest: false
                    }
            )
        {
            Seal::Direct
        } else {
            Seal::Partition
        }
    }
}

/// Actual output of sealing. A cached retry may resend only the exact
/// ciphertext bound to the durable dispatch. A reused root still needs
/// the transfer proof, even when the two plaintext digests agree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payload {
    Block { moved: bool },
    Reused,
    Manifest,
    Retry,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Upload {
    Batchable,
    Individual,
}

impl Work {
    /// Only the post-CAS work can release this effect. An old worker may
    /// not turn a completed or replaced dispatch into a fresh upload.
    pub fn upload(self, operation: Mutation, payload: Payload) -> Result<Upload, Error> {
        let bound = match self {
            Self::Resume(saved) => saved == operation,
            Self::Resolve(saved, Proof::Transfer) => {
                saved == operation && payload == Payload::Retry
            }
            _ => false,
        };
        if !bound {
            return Err(Error::WrongOutcome);
        }
        Ok(match payload {
            Payload::Block { moved: false } => Upload::Batchable,
            _ => Upload::Individual,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceCheck {
    Current,
    Changed,
    Unreadable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AfterCheck {
    Cancel,
    KeepJournal,
    RecordCommit,
    Replay,
}

impl Submission {
    /// The source is checked under the path guard. An authenticated
    /// rollback capability is required to abandon even a failed read.
    pub fn checked(self, source: SourceCheck, rollback: bool) -> AfterCheck {
        match (self, source) {
            (Self::VerifyAndMark, SourceCheck::Current) => AfterCheck::RecordCommit,
            (Self::VerifyReplay, SourceCheck::Current) => AfterCheck::Replay,
            _ if rollback => AfterCheck::Cancel,
            _ => AfterCheck::KeepJournal,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AfterMetadata {
    Dispatch,
    Replay(Mutation),
    Defer,
}

impl Metadata {
    pub fn verified(self, receipt_valid: impl FnOnce() -> bool) -> AfterMetadata {
        match self {
            Self::Verify => AfterMetadata::Dispatch,
            Self::Replay(id) if receipt_valid() => AfterMetadata::Replay(id),
            Self::Replay(_) => AfterMetadata::Defer,
        }
    }
}

/// An untrusted transport error is never a rejection. Only validated
/// replies enter this transition. Keep an ambiguous dispatch intact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Finish {
    Acknowledge,
    Reopen,
    KeepJournal,
}

impl Planner {
    pub fn published(reply: Result<(), Rejection>) -> Finish {
        match reply {
            Ok(()) => Finish::Acknowledge,
            Err(Rejection::Stale) => Finish::Reopen,
            Err(Rejection::InvalidTransfer | Rejection::Other) => Finish::KeepJournal,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FollowUp {
    Settled,
    Edit,
    Create,
}

impl Planner {
    /// Both a confirmed installation and an acknowledged upload can leave
    /// newer local bytes behind. Reconcile against the newly accepted head.
    pub fn after_install(id: EntryId, head: Head, current: File) -> Result<FollowUp, Error> {
        let entry = Entry::reconcile(id, head, Some(current), head, Policy::default())?;
        match entry.checkpoint().attempt {
            None => Ok(FollowUp::Settled),
            Some(Action::Seal(_)) => Ok(FollowUp::Edit),
            Some(Action::Recreate(_)) => Ok(FollowUp::Create),
            _ => Err(Error::Invariant),
        }
    }
}
