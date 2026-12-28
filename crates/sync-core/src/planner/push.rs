//! Decisions between the local scan, durable publication phases and the
//! authenticated receipt. A transfer has a stronger proof requirement than
//! an edit inferred from two plaintext digests, even for identical bytes.
use super::{Planner, state::Image};
use crate::{
    Action, Draft, Entry, EntryId, Error, File, Head, Local, Mutation, Policy, Token,
    publication::Work, scan::Source,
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
    Body,
    ReplayUpload(Mutation),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Metadata {
    Verify,
    Replay(Mutation),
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
            (Work::ReplayUpload(id), _) => Ok(Command::ReplayUpload(id)),
            (Work::ReplayMetadata(id), _) => Ok(Command::Metadata(Metadata::Replay(id))),
            (Work::Seal, Local::Verified(None)) => Err(Error::Invariant),
            (Work::Seal, Local::Verified(Some(_))) => Ok(Command::Body),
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
